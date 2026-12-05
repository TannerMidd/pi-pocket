/**
 * A throwaway Pi Pocket server with a rich scripted model and seeded demo sessions, for manual TUI exploration and the
 * screenshot harness (`test/tui-shots.ts`). Costs nothing; deletes its temporary data on exit.
 *
 *   node test/tui-demo.ts [port] [host] [--manifest PATH]
 *
 * Defaults: port 18800, host 127.0.0.2 (127.0.0.1 on macOS).
 *
 * Keywords handled by the scripted model:
 *   markdown   rich Markdown (headings, lists, quote, table, inline code, links, 3 fenced languages)
 *   long       a ~155-line structured response
 *   thinking   multi-paragraph thinking block followed by an answer
 *   tools      multi-step tool run (read, bash, edit) plus a failing bash tool call
 *   approval   requests an interactive owner approval before answering
 *   ask        calls the `ask` tool to show a multi-question card
 *   error      returns a model error response
 *   slow [sec] pauses before answering (default 4s) so the working state and queue can be exercised
 *   subagent      spawns two subagents (`audit-auth` and `perf-check`)
 *   background    starts a background shell watcher task
 *   heavy         realistic ~45-tool working turn (long piped bash, read, browser, 3 failures, thoughts, 2 prose blocks)
 *   heavy-working same heavy turn paused halfway while Pi is still running a bash step
 */
// helpers.ts first: it points Pi's folder at a temporary one before anything from src/ loads.
import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    loadTools,
    loopback,
    newSession,
    openApp,
    owner,
    recordCost,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxText,
    fauxThinking,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../src/server/http.ts";

// Show demo folders as `~/dev/...` relative to the isolated temporary home folder.
process.env.HOME = home;

// ─── CLI args ────────────────────────────────────────────────────────────────

function parseCli(argv: readonly string[]): {
    port: number;
    host: string;
    manifest?: string;
    empty: boolean;
} {
    let port = 18850;
    let host = loopback;
    let manifest: string | undefined;
    let empty = false;
    const positional: string[] = [];

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;

        if (arg === "--empty") {
            empty = true;
            continue;
        }

        if (arg === "--manifest" && i + 1 < argv.length) {
            manifest = argv[++i]!;
            continue;
        }

        if (!arg.startsWith("-")) {
            positional.push(arg);
        }
    }

    if (positional[0] !== undefined) {
        port = Number(positional[0]);
    }

    if (positional[1] !== undefined) {
        host = positional[1];
    }

    return { port, host, empty, ...(manifest === undefined ? {} : { manifest }) };
}

// ─── Demo repositories & files ───────────────────────────────────────────────

function git(cwd: string, ...args: string[]): void {
    execFileSync(
        "git",
        [
            "-c",
            "user.name=Demo Owner",
            "-c",
            "user.email=demo@pocket.local",
            "-c",
            "commit.gpgsign=false",
            ...args,
        ],
        { cwd, stdio: "ignore" },
    );
}

function initRepo(dir: string, branch: string, files: Record<string, string>): string {
    mkdirSync(dir, { recursive: true });

    for (const [rel, body] of Object.entries(files)) {
        const full = join(dir, rel);

        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, body, "utf8");
    }

    git(dir, "init", "-b", branch);
    git(dir, "add", ".");
    git(dir, "commit", "-m", "Initial demo commit");

    return dir;
}

const SESSION_TS = `export interface CookieOptions {
    name: string;
    value: string;
    httpOnly: boolean;
    sameSite: "strict" | "lax" | "none";
    secure: boolean;
    maxAge: number;
}

const WEEK_SECONDS = 60 * 60 * 24 * 7;

/** Build the signed session cookie for storefront shoppers. */
export function sessionCookie(token: string): CookieOptions {
    return {
        name: "shop_sid",
        value: token,
        httpOnly: true,
        sameSite: "strict",
        secure: true,
        maxAge: WEEK_SECONDS,
    };
}

/** Validate redirect targets so open redirects are never followed. */
export function safeRedirect(next: string | undefined): string {
    if (next !== undefined && next.startsWith("/") && !next.startsWith("//")) {
        return next;
    }

    return "/account";
}
`;

const CHECKOUT_TS = `export interface LineItem {
    sku: string;
    qty: number;
    unitCents: number;
}

export function subtotalCents(items: readonly LineItem[]): number {
    return items.reduce((sum, item) => sum + item.qty * item.unitCents, 0);
}
`;

const SESSION_TEST_TS = `import assert from "node:assert/strict";
import { test } from "node:test";
import { safeRedirect, sessionCookie } from "../src/session.ts";

test("session cookie is httpOnly and lasts a week", () => {
    const cookie = sessionCookie("tok_123");

    assert.equal(cookie.httpOnly, true);
    assert.equal(cookie.maxAge, 604_800);
});

test("safeRedirect rejects protocol-relative URLs", () => {
    assert.equal(safeRedirect("/cart"), "/cart");
    assert.equal(safeRedirect("//evil.example"), "/account");
});
`;

const shopWeb = initRepo(join(home, "dev", "shop-web"), "feat/checkout-v2", {
    "package.json": JSON.stringify({ name: "shop-web", version: "2.4.0", type: "module" }, null, 4),
    "README.md": "# shop-web\n\nStorefront web client and checkout flow.\n",
    "src/session.ts": SESSION_TS,
    "src/checkout.ts": CHECKOUT_TS,
    "src/pricing.ts": "export const TAX_RATE = 0.0825;\n",
    "test/session.test.ts": SESSION_TEST_TS,
});

const apiCore = initRepo(join(home, "dev", "api-core"), "main", {
    "README.md": "# api-core\n\nCore order, inventory, and rate-limit service.\n",
    "src/server.ts": "export const PORT = 8080;\n",
    "src/rate-limit.ts": "export const WINDOW_MS = 60_000;\nexport const MAX_REQUESTS = 120;\n",
});

const pocketOps = initRepo(join(home, "dev", "pocket-ops"), "ops/canary", {
    "README.md": "# pocket-ops\n\nRelease automation and canary rollout scripts.\n",
    Makefile: "release:\n\t@echo 'Running canary release checks'\n",
    "deploy/release.sh": "#!/usr/bin/env bash\nset -euo pipefail\necho 'canary ok'\n",
});

// ─── Rich demo content ───────────────────────────────────────────────────────

const RICH_MARKDOWN =
    `# Checkout v2 Architecture Review

Here is the summary of the \`shop-web\` session & checkout rollout, with benchmarks and rollout guidance. See the [runbook](https://docs.pocket.example/checkout-v2) for on-call steps.

## Key Changes

- Switched session cookies to \`sameSite: "lax"\` for OAuth return paths while keeping \`httpOnly: true\`.
- Added idempotency keys via \`X-Idempotency-Key\` on \`POST /api/orders\`.
- Trimmed bundle size by **38%** using lazy payment element hydration.

1. Run \`node --test test/session.test.ts\` in CI.
2. Promote canary to **10%** traffic for 15 minutes.
3. Verify \`p99\` latency stays under \`180ms\`.

> Note: Keep \`safeRedirect()\` strict against \`//host\` protocol-relative paths. A relaxed check here would reopen the OAuth callback redirect vector.

## Service Budget

| Endpoint | p50 | p99 | Error Budget | Status |
| --- | ---: | ---: | ---: | --- |
| \`POST /api/cart\` | 18ms | 64ms | 99.95% | Ready |
| \`POST /api/orders\` | 42ms | 148ms | 99.99% | Ready |
| \`GET /api/session\` | 7ms | 22ms | 99.99% | Ready |

## Implementation Snippets

### TypeScript (` +
    "`src/session.ts`" +
    `)

\`\`\`typescript
export function safeRedirect(next: string | undefined): string {
    if (next !== undefined && next.startsWith("/") && !next.startsWith("//")) {
        return next;
    }

    return "/account";
}
\`\`\`

### Python (canary verification script)

\`\`\`python
def check_slo(latencies_ms: list[float], budget_ms: float = 180.0) -> bool:
    p99 = sorted(latencies_ms)[int(len(latencies_ms) * 0.99)]
    return p99 <= budget_ms
\`\`\`

### SQL (idempotency audit query)

\`\`\`sql
SELECT status, COUNT(*) AS orders, AVG(duration_ms)::int AS avg_ms
FROM checkout_orders
WHERE created_at >= NOW() - INTERVAL '15 minutes'
GROUP BY status
ORDER BY orders DESC;
\`\`\`
`;

function buildLongAnswer(): string {
    const lines: string[] = [
        "# Release Readiness Audit (150+ lines)",
        "",
        "Comprehensive checklist covering every subsystem touched in the v2.4 release candidate.",
        "",
    ];

    const sections = [
        {
            title: "1. Authentication & Session Cookies",
            items: [
                "Verify `shop_sid` always sets `httpOnly: true` and `secure: true` in production.",
                'Confirm `sameSite: "lax"` preserves OAuth callback state across identity providers.',
                "Check clock skew tolerance on rotating signing keys (grace window: 120s).",
                "Audit `safeRedirect` against `//evil.example`, `\\evil.example`, and encoded slashes.",
                "Validate guest-to-shopper cart merge preserves promotional discount codes.",
                "Confirm expired tokens return `401` with `WWW-Authenticate` and zero body leaks.",
            ],
        },
        {
            title: "2. Checkout Pipeline & Idempotency",
            items: [
                "Ensure duplicate `X-Idempotency-Key` retries return the original `201` payload.",
                "Confirm mismatched payload with a reused key returns `409 Conflict`.",
                "Verify tax rounding uses half-even cents across multi-item orders.",
                "Test partial inventory reservation rollback when payment capture fails.",
                "Check webhook signature verification handles rotated Stripe secrets.",
                "Confirm order confirmation emails enqueue asynchronously outside the HTTP transaction.",
            ],
        },
        {
            title: "3. Rate Limiting & Backpressure",
            items: [
                "Token bucket refills at 120 req/min per IP with burst capacity of 30.",
                "Authenticated API keys receive dedicated 600 req/min quotas.",
                "Verify `Retry-After` header is present on every `429 Too Many Requests` response.",
                "Confirm circuit breaker trips after 5 consecutive upstream timeouts.",
                "Check graceful shedding keeps `/healthz` and `/readyz` responsive under load.",
                "Validate Prometheus histograms export `http_request_duration_seconds` buckets.",
            ],
        },
        {
            title: "4. Observability & Rollback",
            items: [
                "Trace IDs propagate from edge ingress through `api-core` and worker queues.",
                "Structured JSON logs redact `Authorization`, `Cookie`, and card fields.",
                "Canary alert fires if `5xx` rate exceeds `0.5%` over any 2-minute window.",
                "Database migrations are strictly expand-and-contract (zero destructive drops).",
                "Rollback script restores previous container digest in under 45 seconds.",
                "Post-deploy smoke test runs synthetic checkout against staging merchant account.",
            ],
        },
        {
            title: "5. Terminal & Mobile Client Verification",
            items: [
                "Check 44-column iPhone pane layout renders without clipped placeholders.",
                "Verify 80x24 classic terminal width keeps status bar and footer legible.",
                "Inspect 120x40 wide desktop layout for balanced spacing and code blocks.",
                "Test light and dark terminal themes for WCAG AA contrast on muted hints.",
                "Confirm paged history scrolling anchors viewport position cleanly.",
                "Validate OSC 7501 program status transitions across working, waiting, and done.",
                "Ensure OSC 2 terminal title updates on session switch and clears on quit.",
            ],
        },
        {
            title: "6. Security, Permissions & Subagent Isolation",
            items: [
                "Confirm subagents inherit read-only guardrails when scoped to audit tasks.",
                "Verify owner-only approval rules reject guest attempts with 403 Forbidden.",
                "Ensure uploaded attachments are size-checked and stored outside the git repo.",
                "Check invite links expire after a single redemption with zero token logging.",
                "Validate saved TUI credentials enforce mode 0600 inside a 0700 config folder.",
            ],
        },
    ];

    let step = 1;

    for (const section of sections) {
        lines.push(`## ${section.title}`, "");

        for (const item of section.items) {
            lines.push(`- **Check #${String(step).padStart(2, "0")}**: ${item}`);
            lines.push(`  - Owner: platform-eng · Target: \`v2.4.0-rc3\` · Gate: automated`);
            lines.push(`  - Verification note: confirmed in staging replay suite #${100 + step}.`);
            lines.push("");
            step++;
        }
    }

    lines.push("## Final Sign-Off", "");
    lines.push("All 36 release checks are green. Ready to proceed with the 10% canary rollout.");

    return lines.join("\n");
}

const LONG_ANSWER = buildLongAnswer();

const THINKING_TEXT = `Let's trace why the checkout session intermittently dropped after the OAuth callback.

1. The browser returns from the identity provider via a top-level GET redirect to \`/auth/callback\`.
2. Because \`shop_sid\` was configured with \`sameSite: "strict"\`, the browser omitted the cookie on that cross-site top-level navigation.
3. Our middleware saw no cookie, minted an empty guest cart, and overwrote the shopper's items.

Switching \`sameSite\` from \`"strict"\` to \`"lax"\` fixes top-level GET navigations while still blocking cross-site POST CSRF requests. We should also verify \`safeRedirect()\` so no open-redirect vector is introduced.`;

const THINKING_ANSWER = `The intermittent cart reset happens because \`shop_sid\` uses \`sameSite: "strict"\`. On the top-level redirect back from the OAuth provider, the browser withholds strict cookies, so the callback creates a fresh anonymous cart.

**Recommended fix:**
1. Change \`sameSite\` to \`"lax"\` in \`src/session.ts\`.
2. Keep \`httpOnly: true\` and \`secure: true\` unchanged.
3. Add a regression test in \`test/session.test.ts\` covering the OAuth callback redirect.`;

const ASK_QUESTIONS = [
    {
        header: "Rollout",
        question: "How should we roll out checkout-v2?",
        options: [
            { label: "Canary 10%", description: "Route 10% of traffic for 15 minutes first" },
            { label: "Shadow mode", description: "Mirror traffic without affecting responses" },
            { label: "Full deploy", description: "Promote directly to 100% of regions" },
        ],
        multiSelect: false,
    },
    {
        header: "Telemetry",
        question: "Which diagnostics should stay enabled during rollout?",
        options: [
            { label: "Slow SQL", description: "Log queries slower than 50ms" },
            { label: "Trace sampling", description: "Sample 25% of checkout traces" },
            { label: "Cookie audit", description: "Record missing session cookies on callback" },
        ],
        multiSelect: true,
    },
];

const HEAVY_MID_PROSE =
    "Now I'll build a preview harness: a separate preview session with a copy of the config, rendered to HTML so I can inspect it. Next I'll capture screenshots and audit each surface token.";

const HEAVY_FINAL_PROSE =
    "Updated the theme palette and verified the preview output across both dark and light backgrounds. Every surface, accent, and muted label now meets contrast targets cleanly.";

const HEAVY_THOUGHT_1 = `Checking the existing theme configuration and palette keys.
Comparing surface0, surface1, and accent tokens against Tokyo Night defaults.
Two config probes failed as expected on fresh hosts; continuing with the bundled defaults.`;

const HEAVY_THOUGHT_2 = `Preview screenshots captured cleanly in the temporary harness.
1. Panel background and border tokens align with the terminal surface.
2. Muted status text stays legible on both dark and light palettes.
3. Red error badges stand out only when a step actually fails.
4. Command previews drop noisy prefixes and pipes cleanly.
5. Header already names the active model so status stays single-line.
6. Ready to finish the final token audit and wrap up.`;

function heavyGroup1Batch1() {
    return fauxAssistantMessage(
        [
            fauxThinking(""),
            fauxToolCall("bash", {
                command:
                    "cat /tmp/nonexistent-theme-sync 2>/dev/null; ls -la /tmp | grep -v '/$' | head -30; echo 'missing sync file' >&2; exit 1",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'theme config --help' 2>&1; ls /tmp 2>/dev/null | head -30",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'config check ok' 2>&1 | head -20",
            }),
            fauxThinking(""),
            fauxToolCall("read", { path: "src/session.ts", offset: 1, limit: 35 }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command:
                    "cd /tmp; printf 'surface0\\nsurface1\\naccent\\n' | grep -n 'surface' | head -60",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; printf 'a\\nb\\nc\\n' | sed -n 1,20p 2>&1 | head -30",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'check dark tokens' 2>&1 | tail -5",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'check light tokens' 2>&1 | tail -5",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'audit sidebar palette' 2>&1 | head -20",
            }),
        ],
        { stopReason: "toolUse" },
    );
}

function heavyGroup1Batch2() {
    return fauxAssistantMessage(
        [
            fauxThinking(HEAVY_THOUGHT_1),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'palette diff failed: unknown key' >&2; exit 2",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'inspect default-config' 2>&1 | sed -n 1,40p | head -30",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'verify accent contrast' 2>&1 | head -20",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'verify border contrast' 2>&1 | head -20",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'verify muted contrast' 2>&1 | head -20",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'verify faint contrast' 2>&1 | head -20",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'verify warning contrast' 2>&1 | head -20",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'verify danger contrast' 2>&1 | head -20",
            }),
            fauxThinking(""),
            fauxToolCall("read", { path: "src/checkout.ts", offset: 1, limit: 20 }),
        ],
        { stopReason: "toolUse" },
    );
}

function heavyGroup2Batch1() {
    return fauxAssistantMessage(
        [
            fauxText(HEAVY_MID_PROSE),
            fauxThinking(""),
            fauxToolCall("bash", {
                command:
                    "cd /tmp; cat > /tmp/preview-scene.sh <<'EOF'\n#!/bin/sh\n# Build a realistic preview scene\necho 'palette preview ready'\nEOF",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command:
                    "export PREVIEW_SESSION=theme PREVIEW_CONFIG=/tmp/preview.toml; echo 'pane layout ok' 2>&1 | sed -n 1,40p",
            }),
            fauxThinking(""),
            fauxToolCall("browser", { action: "viewport", viewport: "1440x900" }),
            fauxThinking(""),
            fauxToolCall("browser", { action: "navigate", url: "file:///tmp/hp/shot.html" }),
            fauxThinking(""),
            fauxToolCall("browser", { action: "screenshot" }),
            fauxThinking(HEAVY_THOUGHT_2),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'scan theme.rs structs' 2>&1 | head -60",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'scan state.rs palette' 2>&1 | head -60",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'scan sidebar.rs colors' 2>&1 | head -60",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'scan panes.rs surface_dim' 2>&1 | head -60",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'tree query failed: missing key' >&2; exit 1",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'check header chip contrast' 2>&1 | head -30",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'check status line width 44' 2>&1 | head -30",
            }),
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; echo 'check footer link wrap' 2>&1 | head -30",
            }),
        ],
        { stopReason: "toolUse" },
    );
}

function heavyGroup2Batch2(working: boolean) {
    const calls = [
        fauxThinking(""),
        fauxToolCall("bash", {
            command: "cd /tmp; echo 'verify prose blank lines' 2>&1 | head -20",
        }),
        fauxThinking(""),
        fauxToolCall("bash", {
            command: "cd /tmp; echo 'verify group summary text' 2>&1 | head -20",
        }),
        fauxThinking(""),
        fauxToolCall("bash", {
            command: "cd /tmp; echo 'verify empty thoughts hidden' 2>&1 | head -20",
        }),
        fauxThinking(""),
        fauxToolCall("bash", {
            command: "cd /tmp; echo 'verify error badge color' 2>&1 | head -20",
        }),
        fauxThinking(""),
        fauxToolCall("bash", {
            command: "cd /tmp; echo 'verify open group steps' 2>&1 | head -20",
        }),
        fauxThinking(""),
        fauxToolCall("bash", {
            command: "cd /tmp; echo 'verify detail overlay args' 2>&1 | head -20",
        }),
        fauxThinking(""),
        fauxToolCall("bash", {
            command: "cd /tmp; echo 'verify find jump to step' 2>&1 | head -20",
        }),
        fauxThinking(""),
        fauxToolCall("bash", {
            command: "cd /tmp; echo 'verify NO_COLOR output' 2>&1 | head -20",
        }),
        fauxThinking(""),
        fauxToolCall("bash", {
            command: "cd /tmp; echo 'verify 40 col narrow fit' 2>&1 | head -20",
        }),
        fauxThinking(""),
        fauxToolCall("bash", {
            command: "cd /tmp; echo 'verify 120 col desktop fit' 2>&1 | head -20",
        }),
        fauxThinking(""),
        fauxToolCall("bash", {
            command: "cd /tmp; echo 'verify 200 col ultrawide' 2>&1 | head -20",
        }),
        fauxThinking(""),
        fauxToolCall("bash", {
            command: "cd /tmp; echo 'verify keyboard fold/open' 2>&1 | head -20",
        }),
        fauxThinking(""),
        fauxToolCall("read", { path: "README.md", offset: 1, limit: 20 }),
    ];

    if (!working) {
        calls.push(
            fauxThinking(""),
            fauxToolCall("bash", {
                command: "cd /tmp; grep -n 'palette' /tmp/preview-scene.sh 2>&1 | head -30",
            }),
        );
    }

    return fauxAssistantMessage(calls, { stopReason: "toolUse" });
}

// ─── Scripted model router ───────────────────────────────────────────────────

interface DemoContext {
    app?: App;
    lastSubmitId?: ConversationId;
    approvalSeq: number;
    pendingApprovals: string[];
    editToggled: boolean;
}

const demo: DemoContext = {
    approvalSeq: 0,
    pendingApprovals: [],
    editToggled: false,
};

function userMessages(request: {
    messages: readonly { role: string; content: unknown }[];
}): string[] {
    return request.messages
        .filter((m) => m.role === "user")
        .map((m) => {
            if (typeof m.content === "string") {
                return m.content;
            }

            return (m.content as { type: string; text?: string }[])
                .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
                .join("");
        });
}

function countToolResultsSinceLastUser(request: {
    messages: readonly { role: string; content: unknown }[];
}): number {
    let count = 0;

    for (let i = request.messages.length - 1; i >= 0; i--) {
        const role = request.messages[i]!.role;

        if (role === "user") {
            break;
        }

        if (role === "toolResult") {
            count++;
        }
    }

    return count;
}

const route: FauxResponseStep = async (request) => {
    const req = request as { messages: readonly { role: string; content: unknown }[] };
    const all = JSON.stringify(req.messages);
    const { role, text: rawText } = lastText(req);
    const stripped = rawText.replace(/^\[from: [^\]]+\] /, "").trim();
    const subagent = /You are the subagent \\"([^\\]+)\\"/.exec(all)?.[1];

    // Subagent turns
    if (subagent !== undefined) {
        if (role === "toolResult") {
            return fauxAssistantMessage([
                fauxText(
                    `Subagent **${subagent}** finished inspecting \`src/session.ts\`: no regressions found, all checks green.`,
                ),
            ]);
        }

        if (subagent === "audit-auth") {
            return fauxAssistantMessage(
                [fauxToolCall("read", { path: "src/session.ts", offset: 1, limit: 35 })],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([
            fauxText(
                `Subagent **${subagent}** benchmarked checkout serialization: median 0.42ms, p99 1.18ms across 5,000 samples.`,
            ),
        ]);
    }

    const lastUser = (userMessages(req).at(-1) ?? "").replace(/^\[from: [^\]]+\] /, "").trim();
    const lower = lastUser.toLowerCase();

    // Multi-step tool run ("heavy", "heavy-working", "tools" / "debug")
    if (role === "toolResult") {
        if (lower.startsWith("turn ")) {
            const label = lastUser.split(":")[0] ?? "Turn";

            return fauxAssistantMessage([
                fauxText(
                    `${label} findings verified across the workspace:\n\n` +
                        `- Checked configuration defaults and strict validation guards.\n` +
                        `- Confirmed unit coverage and boundary behavior under load.\n` +
                        `- Audited error paths, retry headers, and timeout limits.\n` +
                        `- Verified staging metrics stay inside the p99 budget.\n` +
                        `- Confirmed rollback toggles and feature flags cleanly.\n` +
                        `- Recorded clean latency and zero regressions for the rollout.`,
                ),
            ]);
        }

        if (lower.includes("heavy-working") || lower.includes("heavy")) {
            const working = lower.includes("heavy-working");
            const resultsSoFar = countToolResultsSinceLastUser(req);

            if (resultsSoFar <= 9) {
                return heavyGroup1Batch2();
            }

            if (resultsSoFar <= 18) {
                return heavyGroup2Batch1();
            }

            if (resultsSoFar <= 31) {
                return heavyGroup2Batch2(working);
            }

            if (working && resultsSoFar <= 44) {
                return fauxAssistantMessage(
                    [
                        fauxThinking(""),
                        fauxToolCall("bash", {
                            command:
                                "cd /tmp; grep -n 'palette' /tmp/preview-scene.sh 2>&1 | head -30 && sleep 25",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([fauxText(HEAVY_FINAL_PROSE)]);
        }

        if (lower.includes("tools") || lower.includes("debug")) {
            const resultsSoFar = countToolResultsSinceLastUser(req);

            if (resultsSoFar <= 2) {
                // Include trailing comma so the edit uniquely matches `sessionCookie()` (not the union type above).
                const oldText = demo.editToggled ? 'sameSite: "lax",' : 'sameSite: "strict",';
                const newText = demo.editToggled ? 'sameSite: "strict",' : 'sameSite: "lax",';

                demo.editToggled = !demo.editToggled;

                return fauxAssistantMessage(
                    [
                        fauxToolCall("edit", {
                            path: "src/session.ts",
                            edits: [{ oldText, newText }],
                        }),
                        fauxToolCall("bash", {
                            command:
                                "echo 'FAIL test/checkout.test.ts:42 — expected status 200, received 502 Bad Gateway' >&2; exit 1",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([
                fauxText(
                    "Updated `src/session.ts` and ran the suite. Unit tests passed, but the checkout integration check exited with status `1` (`502 Bad Gateway`). Expand the failed `bash` call above to inspect stderr.",
                ),
            ]);
        }

        if (lower.includes("ask") || lower.includes("question")) {
            return fauxAssistantMessage([
                fauxText(`Recorded your rollout choices:\n\n${stripped}`),
            ]);
        }

        if (lower.includes("subagent")) {
            return fauxAssistantMessage([
                fauxText(
                    "Spawned `audit-auth` and `perf-check` subagents. Press `Alt+S` (or `/subagents`) to watch them or read their transcripts.",
                ),
            ]);
        }

        if (lower.includes("background") || lower === "bg") {
            return fauxAssistantMessage([
                fauxText(
                    "Started background test watcher. Press `Alt+G` (or `/bg`) to inspect live output or stop it.",
                ),
            ]);
        }

        return fauxAssistantMessage([fauxText(`Tool finished: ${stripped.slice(0, 200)}`)]);
    }

    // Direct user keywords
    if (lower.startsWith("log entry #")) {
        const num = stripped.slice("log entry #".length);

        return fauxAssistantMessage([
            fauxText(`Checkpoint #${num}: verified worker pool health and flushed batch metrics.`),
        ]);
    }

    if (lower.includes("markdown") || lower === "md") {
        return fauxAssistantMessage([fauxText(RICH_MARKDOWN)]);
    }

    if (lower.includes("long") || lower.includes("150")) {
        return fauxAssistantMessage([fauxText(LONG_ANSWER)]);
    }

    if (lower.includes("thinking") || lower.includes("reason")) {
        return fauxAssistantMessage([fauxThinking(THINKING_TEXT), fauxText(THINKING_ANSWER)]);
    }

    if (lower.includes("heavy-working") || lower.includes("heavy")) {
        return heavyGroup1Batch1();
    }

    if (lower.includes("tools") || lower.includes("debug")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("read", { path: "src/session.ts", offset: 1, limit: 35 }),
                fauxToolCall("bash", { command: "node --test test/session.test.ts" }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (lower.includes("ask") || lower.includes("question")) {
        return fauxAssistantMessage([fauxToolCall("ask", { questions: ASK_QUESTIONS })], {
            stopReason: "toolUse",
        });
    }

    if (lower.includes("approval") || lower.includes("approve")) {
        if (demo.app !== undefined && demo.lastSubmitId !== undefined) {
            const id = `demo-approval-${++demo.approvalSeq}`;

            demo.pendingApprovals.push(id);
            const decision = await demo.app.approvals.request(
                {
                    id,
                    conversationId: demo.lastSubmitId,
                    taskId: demo.approvalSeq as never,
                    callId: `call-approval-${demo.approvalSeq}`,
                    tool: "bash",
                    subject: "rm -rf dist && git push origin release/v2.4 --force-with-lease",
                    reason: "Destructive cleanup and remote force-push requires owner approval",
                    requestedBy: owner(demo.app).id,
                    createdAt: Date.now(),
                },
                context,
            );

            return fauxAssistantMessage([
                fauxText(
                    decision.allow
                        ? `Approved by ${decision.by}: deployed \`release/v2.4\` cleanly.`
                        : `Declined by ${decision.by}: cancelled remote push.`,
                ),
            ]);
        }

        return fauxAssistantMessage([fauxText("Approval request unavailable in this context.")]);
    }

    if (lower.includes("error") || lower.includes("fail")) {
        return fauxAssistantMessage([], {
            stopReason: "error",
            errorMessage:
                "Invalid request (400): context length exceeded maximum window (200,000 tokens). Start a new session or switch models with Ctrl+L.",
        });
    }

    const slowMatch = /^(?:slow|busy|hold)(?:\s+(\d+(?:\.\d+)?))?/.exec(lower);

    if (slowMatch !== null) {
        const seconds = Math.min(30, Math.max(0.5, Number(slowMatch[1] ?? "4")));

        await new Promise((resolve) => setTimeout(resolve, seconds * 1000));

        return fauxAssistantMessage([
            fauxText(`Completed slow task after ${seconds}s of simulated work.`),
        ]);
    }

    if (lower.includes("subagent")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("subagent", {
                    action: "spawn",
                    name: "audit-auth",
                    message: "Review src/session.ts for cookie and redirect edge cases.",
                }),
                fauxToolCall("subagent", {
                    action: "spawn",
                    name: "perf-check",
                    message: "Benchmark checkout payload serialization latency.",
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (lower.includes("background") || lower === "bg") {
        return fauxAssistantMessage(
            [
                fauxToolCall("background", {
                    action: "start",
                    command:
                        "sh -c 'i=1; while [ $i -le 120 ]; do echo \"[watch] tick $i — 42/42 tests green (18ms)\"; sleep 1; i=$((i+1)); done'",
                    notify: false,
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (lower.startsWith("turn ")) {
        return fauxAssistantMessage(
            [fauxToolCall("read", { path: "src/session.ts", offset: 1, limit: 24 })],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([
        fauxText(
            `Echo: ${stripped}\n\nTry a demo keyword: \`markdown\`, \`long\`, \`thinking\`, \`tools\`, \`heavy\`, \`heavy-working\`, \`approval\`, \`ask\`, \`error\`, \`slow 4\`, \`subagent\`, or \`background\`.`,
        ),
    ]);
};

// ─── Server startup & seeding ────────────────────────────────────────────────

const { port, host, manifest, empty } = parseCli(process.argv.slice(2));
const model = scriptedModel(route);
const app = await openApp(model);

// Stub `app.browsers.open` in the throwaway demo server so `browser` calls succeed in <1ms without launching Chromium.
const TINY_PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
let demoBrowserUrl = "file:///tmp/hp/shot.html";

let demoBrowserViewport = { width: 1440, height: 900 };

app.browsers.open = (async () => ({
    logSeq: 0,
    get url() {
        return demoBrowserUrl;
    },
    get viewport() {
        return demoBrowserViewport;
    },
    title: "Theme Preview",
    navigate: async (url: string) => {
        demoBrowserUrl = url;

        return { status: 200 };
    },
    setViewport: async (vp: { width: number; height: number }) => {
        demoBrowserViewport = vp;
    },
    screenshot: async () => ({
        data: TINY_PNG,
        mimeType: "image/png",
        width: 1440,
        height: 900,
        scale: 1,
    }),
    logs: () => [],
    clearLogs: () => {},
    snapshot: async () => ({
        lines: "",
        scrollY: 0,
        scrollHeight: 900,
        innerHeight: 900,
        truncated: false,
    }),
})) as unknown as typeof app.browsers.open;

demo.app = app;
const baseCreateSession = app.commands.createSession.bind(app.commands);

app.commands.createSession = async (...args: Parameters<typeof baseCreateSession>) => {
    const created = await baseCreateSession(...args);

    await loadTools(app, created.id, "subagent", "browser");

    return created;
};

app.background.timing = { look: 50, grace: 400, starting: 300, sweep: 60_000 };

// Track the last submitted conversation so keyword `approval` knows where to attach its waiting card.
const originalSubmit = app.commands.submit.bind(app.commands);

app.commands.submit = async (id, user, input) => {
    demo.lastSubmitId = id;

    return originalSubmit(id, user, input);
};

for (const folder of [shopWeb, apiCore, pocketOps]) {
    await app.folderFavorites.set(owner(app), { path: folder, starred: true });
}

async function createTitledSession(cwd: string, title: string): Promise<ConversationId> {
    const id = await newSession(app, cwd);

    await app.commands.updateSession(id, owner(app), { title });

    return id;
}

const seededBgIds: ConversationId[] = [];
let sessions: Record<string, number> = {};

if (!empty) {
    // 1. Long session (hundreds of entries for protocol-5 paging; oldest so newer showcase sessions appear on top)
    const longPagingId = await createTitledSession(apiCore, "Long session (paging)");

    for (let i = 1; i <= 110; i++) {
        await say(app, longPagingId, `log entry #${i}`);
    }

    await recordCost(app, longPagingId, 0.48);

    // 1b. Five short turns session (showcases turn-anchor bands, sticky turn line, and turn jumping)
    const turnsId = await createTitledSession(shopWeb, "Five short turns");

    for (const prompt of [
        "Turn 1: Audit the session cookie flags in shop-web.",
        "Turn 2: Check idempotency keys on POST /api/orders.",
        "Turn 3: Tune the rate limiter burst window in api-core.",
        "Turn 4: Verify canary rollout scripts and alert thresholds.",
        "Turn 5: Summarize the v2.4 deployment checklist.",
    ]) {
        await say(app, turnsId, prompt);
    }

    await recordCost(app, turnsId, 0.19);

    // 2. Long 150-line answer session
    const longAnswerId = await createTitledSession(shopWeb, "Release readiness audit");

    await say(app, longAnswerId, "Show me the long 150-line release readiness audit.");
    await recordCost(app, longAnswerId, 0.14);

    // 3. Model error session
    const errorId = await createTitledSession(apiCore, "Model error (400)");

    await say(app, errorId, "Check upstream latency budget.");
    await say(app, errorId, "Trigger an error response.");

    // 4. Background task session
    const bgId = await createTitledSession(pocketOps, "Canary watcher (bg)");

    await loadTools(app, bgId, "background");
    await say(app, bgId, "Start the background watcher.");
    await until(
        async () => (await app.background.list(bgId)).length > 0,
        "background task started",
    );

    // 5. Subagents session
    const subagentsId = await createTitledSession(shopWeb, "Auth & perf subagents");

    await say(app, subagentsId, "Delegate to subagents for auth and perf.");
    await until(() => {
        const subs = app.subagents(owner(app));

        return subs.length >= 2 && subs.every((s) => !s.busy);
    }, "subagents finished");

    // 6. Ask card waiting session
    const askId = await createTitledSession(apiCore, "Rollout strategy (ask)");

    void app.commands.submit(askId, owner(app), {
        text: "Please ask about rollout strategy.",
        requestId: crypto.randomUUID(),
    });
    await until(() => app.approvals.forConversation(askId).length === 1, "ask card waiting");

    // 7. Pending approval session
    const approvalId = await createTitledSession(pocketOps, "Deploy v2.4 (approval)");

    await say(app, approvalId, "Prepare the v2.4 release build.");
    const seededApprovalId = `demo-approval-${++demo.approvalSeq}`;

    demo.pendingApprovals.push(seededApprovalId);
    void app.approvals
        .request(
            {
                id: seededApprovalId,
                conversationId: approvalId,
                taskId: demo.approvalSeq as never,
                callId: `call-approval-${demo.approvalSeq}`,
                tool: "bash",
                subject: "rm -rf dist && git push origin release/v2.4 --force-with-lease",
                reason: "Destructive cleanup and remote force-push requires owner approval",
                createdAt: Date.now(),
            },
            context,
        )
        .catch(() => undefined);

    // 8. Tool calls & failure session
    const toolsId = await createTitledSession(shopWeb, "Debug checkout tools");

    await say(app, toolsId, "Run tools to inspect session.ts, edit sameSite, and run tests.");
    await recordCost(app, toolsId, 0.23);

    // 8b. Heavy 45-tool working turn session (folded activity groups showcase)
    const heavyId = await createTitledSession(shopWeb, "Polish theme (heavy)");

    await say(app, heavyId, "Run heavy theme polish and preview harness.");
    await recordCost(app, heavyId, 0.77);

    // 9. Rich Markdown & Thinking session (newest, first in Recent picker)
    const markdownId = await createTitledSession(shopWeb, "Checkout v2 architecture");

    await say(app, markdownId, "Give me the rich markdown architecture review.");
    await say(app, markdownId, "Now use thinking to analyze the OAuth cookie drop.");
    await recordCost(app, markdownId, 0.37);

    seededBgIds.push(bgId, subagentsId, markdownId, toolsId, heavyId);
    sessions = {
        markdown: Number(markdownId),
        tools: Number(toolsId),
        heavy: Number(heavyId),
        approval: Number(approvalId),
        ask: Number(askId),
        subagents: Number(subagentsId),
        background: Number(bgId),
        error: Number(errorId),
        longAnswer: Number(longAnswerId),
        longPaging: Number(longPagingId),
        turns: Number(turnsId),
    };
}

const guest = app.config.addUser("Maya", "guest");
const server = createServer(createHandler({ app, listen: { host, port }, restart: () => {} }));

await new Promise<void>((resolve) => server.listen(port, host, resolve));

const base = `http://${host}:${port}`;

if (manifest !== undefined) {
    writeFileSync(
        manifest,
        JSON.stringify(
            {
                base,
                token: app.config.ownerToken,
                guestToken: guest.token,
                folders: { shopWeb, apiCore, pocketOps },
                sessions,
                pid: process.pid,
            },
            null,
            2,
        ),
        "utf8",
    );
}

console.log(`Pi Pocket TUI demo copy running in ${root}`);
console.log(`  url:   ${base}`);
console.log(`  owner: ${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
console.log(`  guest: ${base}/login?token=${encodeURIComponent(guest.token)}`);
console.log(`  sessions: ${JSON.stringify(sessions)}`);
console.log(`Ctrl+C, or kill ${process.pid}, stops it and deletes its data.`);

let stopping = false;

const stop = async () => {
    if (stopping) {
        return;
    }

    stopping = true;

    for (const approval of app.approvals.all()) {
        await app.answerApproval(approval.id, false, owner(app)).catch(() => undefined);
    }

    for (const id of seededBgIds) {
        for (const item of await app.background.list(id).catch(() => [])) {
            if (item.status === "running" || item.status === "starting") {
                await app.background.stop(id, item.id).catch(() => undefined);
            }
        }
    }

    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
    process.exit(0);
};

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
