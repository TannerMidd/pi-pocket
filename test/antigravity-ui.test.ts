// Chromium acceptance tests for session-local Antigravity UX: per-chat isolation, one-tap virtual terminal, Back,
// older completed run reports, owner-wide defaults deduplication, idle chat cleanliness, mobile layout, and guest gate.
import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { BackgroundDoc } from "../src/server/docs.ts";
import { shellQuote } from "../src/server/extensions/antigravity.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip:
        chromium === undefined
            ? "no Chromium-based browser on this machine"
            : existsSync("/proc/self/stat") ||
                (process.platform === "darwin" && !process.env.NIX_BUILD_TOP)
              ? false
              : "no /proc on this machine",
} as const;

const route: FauxResponseStep = async (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text.slice(0, 200)}`)]);
    }

    const matched = /^(?:\[from: [^\]]+\] )?ag (\{.*\})$/s.exec(text)?.[1];

    if (matched !== undefined) {
        return fauxAssistantMessage([fauxToolCall("antigravity", JSON.parse(matched))], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`noted: ${text.slice(0, 120)}`)]);
};

const fakeDir = join(root, "fake-agy-ui");
const fake = join(fakeDir, "agy");
const convCountFile = join(fakeDir, "conv-count");
const argvFile = join(fakeDir, "argv");
const catalogCountFile = join(fakeDir, "catalog-count");

const reportBlock = [
    "```agy-report",
    JSON.stringify({
        status: "done",
        summary: "Verified middleware token expiry and refreshed fixture coverage.",
        files_changed: [{ path: "src/auth/middleware.ts", change: "Tightened expiry guard" }],
        verification: [
            {
                claim: "auth unit tests pass",
                level: "unit_tested",
                command: "npm test -- test/auth.test.ts",
                exit_code: 0,
                observed: "12 pass, 0 fail",
            },
        ],
    }),
    "```",
    "All checks passed.",
].join("\n");

const resultTemplate = JSON.stringify({
    event: "result",
    result: {
        conversation_id: "__CONV__",
        status: "SUCCESS",
        response: reportBlock,
        duration_seconds: 12.4,
        num_turns: 2,
        usage: {
            input_tokens: 4200,
            output_tokens: 680,
            thinking_tokens: 1150,
            cache_read_tokens: 18400,
            total_tokens: 24430,
        },
    },
});

function writeFake(): void {
    mkdirSync(fakeDir, { recursive: true });
    writeFileSync(
        fake,
        [
            "#!/bin/bash",
            'if [ "$1" = "models" ] || [ "$1" = "agents" ]; then',
            `  count=0; [ -f ${shellQuote(catalogCountFile)} ] && count=$(cat ${shellQuote(catalogCountFile)})`,
            `  count=$((count + 1)); printf '%s' "$count" > ${shellQuote(catalogCountFile)}`,
            '  if [ "$1" = "models" ]; then',
            `    printf 'gemini-4-neon-high\\tGemini 4 Neon (High)\\n'`,
            `    printf 'gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)\\n'`,
            `    printf 'nova\\tNova\\n'`,
            "  else",
            `    printf 'pi-worker\\tPocket steering and structured report worker\\n'`,
            "  fi",
            "  exit 0",
            "fi",
            `printf '%s\\0' "$@" > ${shellQuote(argvFile)}`,
            `conv=; agent=; prev=; for a in "$@"; do [ "$prev" = "--conversation" ] && conv=$a; [ "$prev" = "--agent" ] && agent=$a; prev=$a; done`,
            `if [ -z "$conv" ]; then n=0; [ -f ${shellQuote(convCountFile)} ] && n=$(cat ${shellQuote(convCountFile)}); n=$((n + 1)); printf '%s' "$n" > ${shellQuote(convCountFile)}; conv=$(printf '00000000-0000-4000-8000-%012d' "$n"); fi`,
            `printf '{"event":"init","conversation_id":"%s","init":{"cwd":".","model":"gemini-4-neon-high","agent":"%s","permission_mode":"accept-edits"}}\\n' "$conv" "$agent"`,
            `printf '{"event":"step_update","step_update":{"conversation_id":"%s","step_index":1,"state":"DONE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"src/auth/middleware.ts"}}}}\\n' "$conv"`,
            `case "$*" in *WAIT*)`,
            `  printf '{"event":"step_update","step_update":{"conversation_id":"%s","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"npm test -- test/auth.test.ts"}}}}\\n' "$conv"`,
            `  exec sleep 300`,
            `  ;; esac`,
            `printf '{"event":"step_update","step_update":{"conversation_id":"%s","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"Middleware tests verified cleanly."}}\\n' "$conv"`,
            `line=${shellQuote(resultTemplate)}`,
            `printf '%s\\n' "\${line/__CONV__/$conv}"`,
            "",
        ].join("\n"),
    );
    chmodSync(fake, 0o755);
}

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let chatA: ConversationId;
let chatB: ConversationId;
let chatC: ConversationId;
let runADone = "";
let runALive = "";
let runBLive = "";
let guestToken = "";

async function inPage<T>(target: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await target.evaluate(script)) as T;
}

async function say(id: ConversationId, text: string): Promise<void> {
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

const runsOf = async (id: ConversationId) =>
    Object.values((await app.harness.snapshot(BackgroundDoc, id, context))?.items ?? {});

const catalogCalls = () =>
    existsSync(catalogCountFile) ? Number(readFileSync(catalogCountFile, "utf8").trim()) : 0;

before(async () => {
    if (real.skip !== false) {
        return;
    }

    writeFake();
    writeFileSync(join(work, "README.md"), "# Synthetic Test Workspace\n");
    app = await openApp(scriptedModel(route));
    app.background.timing = { look: 50, grace: 400, starting: 300, sweep: 60_000 };
    await app.setExtensionEnabled(owner(app), "antigravity.ts", true);
    await app.setExtensionSettings(owner(app), "antigravity", {
        binary: fake,
        approve: false,
        agent: "pi-worker",
        mode: "accept-edits",
    });

    chatA = await newSession(app);
    chatB = await newSession(app);
    chatC = await newSession(app);
    await loadTools(app, chatA, "antigravity");
    await loadTools(app, chatB, "antigravity");

    const addedGuest = app.config.addUser("Guest Reader", "guest", [String(chatA)]);

    guestToken = addedGuest.token;

    await say(chatA, "API Refactor — auth middleware");
    await say(chatB, "Frontend Polish — auth UI");
    await say(chatC, "Idle Notes — release checklist");

    // Chat A: 1 completed run + 1 active run with similar title to Chat B.
    await say(
        chatA,
        `ag ${JSON.stringify({ action: "start", task: "Verify auth middleware tests — initial baseline pass" })}`,
    );
    await until(
        async () => (await runsOf(chatA)).some((item) => item.status === "exited"),
        "Chat A completed run",
    );
    runADone = (await runsOf(chatA)).find((item) => item.status === "exited")!.id;

    await say(
        chatA,
        `ag ${JSON.stringify({ action: "start", task: "WAIT Verify auth middleware tests — chat A live worker" })}`,
    );
    await until(
        async () => (await runsOf(chatA)).some((item) => item.status === "running"),
        "Chat A active run",
    );
    runALive = (await runsOf(chatA)).find((item) => item.status === "running")!.id;

    // Chat B: 1 active run with a similarly named task.
    await say(
        chatB,
        `ag ${JSON.stringify({ action: "start", task: "WAIT Verify auth middleware tests — chat B live worker" })}`,
    );
    await until(
        async () => (await runsOf(chatB)).some((item) => item.status === "running"),
        "Chat B active run",
    );
    runBLive = (await runsOf(chatB)).find((item) => item.status === "running")!.id;

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: join(root, "antigravity-ui-browser"),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
});

after(async () => {
    await browsers?.closeAll({ final: true });

    if (app !== undefined) {
        for (const id of [chatA, chatB]) {
            if (id === undefined) {
                continue;
            }

            for (const item of await app.background.list(id).catch(() => [])) {
                if (item.status === "running" || item.status === "starting") {
                    await app.background.stop(id, item.id).catch(() => undefined);
                }
            }
        }
    }

    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "session-local Antigravity: one-tap terminal, steer isolation, Back, completed report, and chat B isolation",
    real,
    async () => {
        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await page.navigate(`${base}/s/${chatA}`);

        // Wait for Chat A's status pill and topbar button.
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(
                        (document.querySelector('.status-line')?.innerText ?? '').includes('Antigravity · 1 running') &&
                        document.querySelector('.topbar [title^="Antigravity runs"]') !== null
                    )`,
                ),
            "Chat A in-session Antigravity affordances",
            15_000,
        );

        // No CLI catalog discovery (`agy models` / `agy agents`) was run while browsing session runs.
        assert.equal(catalogCalls(), 0, "opening session does not spawn agy models/agents");

        // 1-tap from status pill opens Chat A's active run virtual terminal directly!
        await page.evaluate(`
            const pill = [...document.querySelectorAll('.status-line button')].find((b) =>
                b.innerText.includes('Antigravity · 1 running'),
            );
            pill.click();
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify((document.querySelector('.agt-banner')?.innerText ?? '').includes(${JSON.stringify(runALive)}))`,
                ),
            "Chat A active run terminal opened in one tap",
            10_000,
        );
        assert.equal(
            catalogCalls(),
            0,
            "opening virtual terminal does not spawn agy models/agents",
        );

        const bannerA = await inPage<string>(
            page,
            `return JSON.stringify(document.querySelector('.agt-banner')?.innerText ?? '')`,
        );

        assert.match(bannerA, new RegExp(runALive));
        assert.match(bannerA, /work\//, "banner shows real workspace folder instead of ./");
        assert.match(bannerA, /All runs \(2\)/);

        // Keyboard shortcut `e` toggles expand inside the terminal.
        await page.press("e");
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('.agt-key[aria-pressed="true"]')?.innerText.includes('Collapse') ?? false)`,
                ),
            "keyboard e expands steps",
        );

        // Benign steer inside Chat A's active virtual terminal goes ONLY to Chat A's inbox.
        await page.type({ selector: ".agt-prompt input" }, "Focus on expiry edge case in Chat A", {
            submit: true,
        });
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.body.innerText.includes('Focus on expiry edge case in Chat A'))`,
                ),
            "queued steer appears in Chat A terminal",
        );

        // Verify inbox on disk has 1 steer envelope and belongs strictly to Chat A's conversation.
        const inboxRoot = join(app.dataDir, "antigravity", "inbox");
        const convDirs = existsSync(inboxRoot) ? readdirSync(inboxRoot) : [];

        assert.equal(convDirs.length, 1, "only Chat A's conversation inbox received a steer");

        // Back returns straight to Chat A with no sheet open.
        await page.evaluate(`history.back()`);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `const { store } = await import("/store.js"); return JSON.stringify(location.pathname === ${JSON.stringify(`/s/${chatA}`)} && store.state.sheet === null);`,
                ),
            "Back returns to Chat A",
        );

        // Open Chat A's session runs sheet via desktop topbar button: verify ONLY Chat A's 2 runs show.
        await page.evaluate(
            `document.querySelector('.topbar [title^="Antigravity runs"]').click()`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelectorAll('[data-part="agy-run-row"]').length === 2)`,
                ),
            "Chat A runs sheet shows 2 runs",
        );

        const chatARunIds = await inPage<string[]>(
            page,
            `return JSON.stringify([...document.querySelectorAll('[data-part="agy-run-row"]')].map((el) => el.dataset.runId))`,
        );

        assert.deepEqual(chatARunIds.sort(), [runADone, runALive].sort());
        assert.equal(
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector('[data-part="agy-runs-sheet"]').innerText.includes('chat B live worker'))`,
            ),
            false,
            "Chat A runs sheet never shows Chat B's run",
        );

        // Open older completed run's report inside Chat A and verify report + per-run usage + terminal history.
        await page.evaluate(
            `document.querySelector('[data-run-id="${runADone}"] [data-part="agy-open-run"]').click()`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('[data-part="agy-report"]') !== null)`,
                ),
            "completed run report opened",
        );

        const reportCheck = await inPage<{
            hasUsage: boolean;
            hasHistory: boolean;
            hasRunUsageLabel: boolean;
            hasZeroContradiction: boolean;
            footerText: string;
        }>(
            page,
            `return JSON.stringify({
                hasUsage: (document.querySelector('[data-part="agy-usage"]')?.innerText ?? '').includes('4,200'),
                hasHistory: (document.querySelector('.agt-screen')?.innerText ?? '').includes('src/auth/middleware.ts'),
                hasRunUsageLabel: (document.querySelector('[data-part="agy-report"]')?.innerText ?? '').includes('run usage (tokens)'),
                hasZeroContradiction: (document.querySelector('[data-part="agy-report"]')?.innerText ?? '').includes('This run: 0 tok'),
                footerText: document.querySelector('[data-part="agy-status"]')?.innerText ?? '',
            })`,
        );

        assert.equal(reportCheck.hasUsage, true, "completed report shows per-run token usage");
        assert.equal(reportCheck.hasHistory, true, "completed report keeps terminal history");
        assert.equal(reportCheck.hasRunUsageLabel, true, "usage clearly labeled as run tokens");
        assert.equal(
            reportCheck.hasZeroContradiction,
            false,
            "completed report does not print contradictory This run: 0 tok.",
        );
        assert.match(reportCheck.footerText, /24\.4k tok/, "footer status shows real token count");

        // Switch to Chat B: verify ONLY Chat B's run appears and Chat A's run stays untouched.
        await page.evaluate(`(await import("/store.js")).navigate(${Number(chatB)})`);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(
                        location.pathname === ${JSON.stringify(`/s/${chatB}`)} &&
                        (document.querySelector('.status-line')?.innerText ?? '').includes('Antigravity · 1 running')
                    )`,
                ),
            "Chat B active pill",
            15_000,
        );
        await page.evaluate(
            `document.querySelector('.topbar [title^="Antigravity runs"]').click()`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelectorAll('[data-part="agy-run-row"]').length === 1)`,
                ),
            "Chat B runs sheet has only Chat B's run",
        );

        const chatBText = await inPage<string>(
            page,
            `return JSON.stringify(document.querySelector('[data-part="agy-runs-sheet"]').innerText)`,
        );

        assert.match(chatBText, /chat B live worker/);
        assert.doesNotMatch(chatBText, /chat A live worker|initial baseline pass/);

        // Two-tap armed Stop on Chat B stops ONLY Chat B's run; Chat A's similarly named run stays alive!
        await page.evaluate(`document.querySelector('[data-part="agy-stop-run"]').click()`);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('[data-part="agy-stop-confirm"]') !== null)`,
                ),
            "first Stop click arms confirmation",
        );
        await page.evaluate(`document.querySelector('[data-part="agy-stop-confirm"]').click()`);
        await until(
            async () =>
                (await runsOf(chatB)).find((item) => item.id === runBLive)?.status === "stopped",
            "Chat B run stopped",
            10_000,
        );
        assert.equal(
            (await runsOf(chatA)).find((item) => item.id === runALive)?.status,
            "running",
            "stopping Chat B's run never stops Chat A's similarly named run",
        );

        // Once Chat B has 0 active and 1 finished/stopped run, its muted status pill stays discoverable
        // and its topbar icon drops the urgent numeric badge!
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(
                        (document.querySelector('.status-line')?.innerText ?? '').includes('Antigravity · 1 run') &&
                        document.querySelector('.topbar [title^="Antigravity runs"] .badge') === null
                    )`,
                ),
            "Chat B retains muted finished-run pill without urgent topbar badge",
            10_000,
        );

        // Idle Chat C shows ZERO Antigravity chrome (no status pill, no topbar button).
        await page.evaluate(`(await import("/store.js")).navigate(${Number(chatC)})`);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(
                        location.pathname === ${JSON.stringify(`/s/${chatC}`)} &&
                        !(document.querySelector('.status-line')?.innerText ?? '').includes('Antigravity') &&
                        document.querySelector('.topbar [title^="Antigravity runs"]') === null
                    )`,
                ),
            "Idle Chat C has zero Antigravity chrome",
            10_000,
        );
    },
);

test(
    "canonical owner-wide defaults persist, deduplicate Extensions inspector, and fit cleanly at 390x844",
    real,
    async () => {
        // Extensions inspector deduplicates raw settings form into the single Owner-wide defaults button.
        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await page.navigate(`${base}/s/${chatA}`);
        await page.evaluate(`
            const { openSheet } = await import("/store.js");
            openSheet({ type: "extensions", tab: "installed" });
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('.library-row[data-file="antigravity.ts"]') !== null)`,
                ),
            "Antigravity row appears in Extensions",
            10_000,
        );
        await page.evaluate(
            `document.querySelector('.library-row[data-file="antigravity.ts"]').click()`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('[data-part="ext-open-settings"]') !== null)`,
                ),
            "Extensions inspector shows single canonical defaults button",
            10_000,
        );

        const inspectorCheck = await inPage<{
            hasDuplicateRawForm: boolean;
            defaultsButtons: number;
        }>(
            page,
            `const buttons = [...document.querySelectorAll('.ext-inspector button')].filter((b) =>
                /Antigravity defaults/i.test(b.innerText),
            );
            return JSON.stringify({
                hasDuplicateRawForm: document.querySelector('.ext-inspector .ext-settings') !== null,
                defaultsButtons: buttons.length,
            });`,
        );

        assert.equal(
            inspectorCheck.hasDuplicateRawForm,
            false,
            "Extensions inspector does not render a duplicate raw settings form when defaults sheet is ready",
        );
        assert.equal(
            inspectorCheck.defaultsButtons,
            1,
            "Extensions inspector shows exactly one Open Antigravity defaults button (no duplicate top button)",
        );

        // Open canonical defaults sheet from Extensions, test invalid autoCompact rejection, then valid save.
        await page.evaluate(`document.querySelector('[data-part="ext-open-settings"]').click()`);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('#agy-limit-input') !== null)`,
                ),
            "Antigravity defaults sheet opened",
            10_000,
        );

        // Reject invalid auto-compact value before sending to server.
        await page.evaluate(`
            document.querySelector('.agy-advanced').open = true;
            const input = document.querySelector('#agy-compact-input');
            input.value = '10%';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        `);
        await page.evaluate(`
            const save = [...document.querySelectorAll('[data-part="agy-defaults-sheet"] button')].find((b) =>
                b.innerText.includes('Save defaults'),
            );
            save.click();
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify((document.querySelector('[data-part="agy-defaults-sheet"] [role="alert"]')?.innerText ?? '').includes('20%'))`,
                ),
            "invalid auto-compact threshold rejected client-side",
        );
        await page.evaluate(`
            const input = document.querySelector('#agy-compact-input');
            input.value = '';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        `);

        await page.evaluate(`
            const input = document.querySelector('#agy-limit-input');
            input.value = '45';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        `);
        await page.evaluate(`
            const save = [...document.querySelectorAll('[data-part="agy-defaults-sheet"] button')].find((b) =>
                b.innerText.includes('Save defaults'),
            );
            save.click();
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify((document.querySelector('[data-part="agy-defaults-sheet"]')?.innerText ?? '').includes('Saved.'))`,
                ),
            "defaults saved",
            10_000,
        );

        // Close and reopen defaults sheet: value 45 must persist.
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await page.evaluate(`
            const { openModuleSheet } = await import("/extension-ui.js");
            openModuleSheet("antigravity", "models");
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('#agy-limit-input')?.value === '45')`,
                ),
            "saved timeLimitMinutes persisted on reopen",
            10_000,
        );

        // Phone 390x844 checks: zero horizontal overflow on Chat A, Runs sheet, and Virtual Terminal.
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
        await page.setViewport(VIEWPORTS.mobile);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.documentElement.scrollWidth <= window.innerWidth)`,
                ),
            "no horizontal spill on phone chat",
        );

        // Tap AGY · 1 pill on phone -> opens virtual terminal with zero overflow.
        await page.evaluate(`
            const pill = [...document.querySelectorAll('.status-line button')].find((b) =>
                /Antigravity|AGY/.test(b.innerText),
            );
            pill.click();
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('.agt-banner') !== null)`,
                ),
            "phone 1-tap virtual terminal opened",
            10_000,
        );
        assert.equal(
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.documentElement.scrollWidth <= window.innerWidth)`,
            ),
            true,
            "no horizontal spill in phone virtual terminal",
        );

        // Tap All runs (2) inside phone terminal -> opens session runs bottom sheet with zero overflow.
        await page.evaluate(`document.querySelector('[data-part="agy-all-runs"]').click()`);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('[data-part="agy-runs-sheet"]') !== null)`,
                ),
            "phone runs bottom sheet opened",
            10_000,
        );
        assert.equal(
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.documentElement.scrollWidth <= window.innerWidth)`,
            ),
            true,
            "no horizontal spill in phone runs sheet",
        );
    },
);

test(
    "guest and disabled-extension paths expose no Antigravity UI or API access",
    real,
    async () => {
        const guestBrowsers = new Browsers({
            dataDir: join(root, "antigravity-ui-guest"),
            load: async () => undefined,
            save: () => {},
        });

        try {
            const guestPage = await guestBrowsers.open(1);

            await guestPage.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
            await guestPage.navigate(`${base}/login?token=${encodeURIComponent(guestToken)}`);
            await guestPage.navigate(`${base}/s/${chatA}`);
            await until(
                async () =>
                    await inPage<boolean>(
                        guestPage,
                        `const { store } = await import("/store.js"); return JSON.stringify(store.state.view.conversation?.id === ${Number(chatA)})`,
                    ),
                "guest loaded Chat A",
                15_000,
            );

            const guestCheck = await inPage<{
                hasPill: boolean;
                hasTopbar: boolean;
                apiStatus: number;
            }>(
                guestPage,
                `const res = await fetch('/api/x/antigravity/runs/${Number(chatA)}', { headers: { 'X-Pocket': '1' } });
            return JSON.stringify({
                hasPill: (document.querySelector('.status-line')?.innerText ?? '').includes('Antigravity'),
                hasTopbar: document.querySelector('.topbar [title^="Antigravity runs"]') !== null,
                apiStatus: res.status,
            });`,
            );

            assert.equal(guestCheck.hasPill, false, "guest sees no Antigravity status pill");
            assert.equal(guestCheck.hasTopbar, false, "guest sees no Antigravity topbar button");
            assert.equal(guestCheck.apiStatus, 404, "guest gets 404 on Antigravity runs route");
        } finally {
            await guestBrowsers.closeAll({ final: true });
        }

        // Disabling Background tasks while Antigravity stays enabled hides stale live pills and marks runs ineligible.
        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await page.navigate(`${base}/s/${chatA}`);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify((document.querySelector('.status-line')?.innerText ?? '').includes('Antigravity'))`,
                ),
            "owner sees Antigravity pill on Chat A before disabling background",
            10_000,
        );
        await app.setExtensionEnabled(owner(app), "background.ts", false);
        await page.navigate(`${base}/s/${chatA}`);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `const res = await fetch('/api/x/antigravity/runs/${Number(chatA)}', { headers: { 'X-Pocket': '1' } });
                    const data = await res.json();
                    return JSON.stringify(
                        data.eligible === false &&
                        data.reason === 'background-off' &&
                        !(document.querySelector('.status-line')?.innerText ?? '').includes('Antigravity')
                    );`,
                ),
            "disabling Background tasks marks Antigravity runs ineligible and clears pill",
            10_000,
        );
        await app.setExtensionEnabled(owner(app), "background.ts", true);

        // Safe mode (?noext=1) falls back cleanly to generic ModuleSettings in Extensions inspector.
        await page.navigate(`${base}/s/${chatA}?noext=1`);
        await page.evaluate(`
            const { openSheet } = await import("/store.js");
            openSheet({ type: "extensions", tab: "installed" });
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('.library-row[data-file="antigravity.ts"]') !== null)`,
                ),
            "Antigravity row appears in safe mode Extensions",
            10_000,
        );
        await page.evaluate(
            `document.querySelector('.library-row[data-file="antigravity.ts"]').click()`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('.ext-inspector .ext-settings') !== null)`,
                ),
            "safe mode falls back to generic ModuleSettings form",
            10_000,
        );

        // Leave safe mode and verify disabling Antigravity unloads its UI and closes any open sheet.
        await page.navigate(`${base}/s/${chatA}`);
        await app.setExtensionEnabled(owner(app), "antigravity.ts", false);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(
                    !(document.querySelector('.status-line')?.innerText ?? '').includes('Antigravity') &&
                    document.querySelector('.topbar [title^="Antigravity runs"]') === null
                )`,
                ),
            "disabling Antigravity removes all in-session chrome",
            10_000,
        );
        await app.setExtensionEnabled(owner(app), "antigravity.ts", true);
    },
);

test("Antigravity approval edits one launch on desktop and mobile", real, async () => {
    const id = await newSession(app);

    await loadTools(app, id, "antigravity");
    await app.setExtensionSettings(owner(app), "antigravity", {
        approve: true,
        model: "nova",
        effort: "medium",
    });

    for (const mobile of [false, true]) {
        await page.setViewport(
            mobile
                ? { ...VIEWPORTS.mobile, width: 340 }
                : { width: 1280, height: 800, scale: 1, mobile: false },
        );
        await page.navigate(`${base}/s/${id}`);
        const task = {
            action: "start",
            task: mobile ? "mobile defaults" : "desktop named run",
            ...(mobile ? {} : { model: "gemini-4-neon-high" }),
        };
        const { submissionId } = await app.commands.submit(id, owner(app), {
            text: `ag ${JSON.stringify(task)}`,
            requestId: crypto.randomUUID(),
        });

        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(!!document.querySelector('.approval-picker select'))`,
                ),
            "model approval",
            15_000,
        );
        const picker = () =>
            inPage<{ values: string[]; overflow: boolean; model: string }>(
                page,
                `
            const card = document.querySelector('.approval');
            const fields = [...card.querySelectorAll('select')];
            const box = card.getBoundingClientRect();
            return JSON.stringify({
                model: fields[0].selectedOptions[0].textContent,
                values: fields.map((field) => field.value),
                overflow: box.left < 0 || box.right > innerWidth + 1 || card.scrollWidth > card.clientWidth + 1,
            });`,
            );
        const choose = async (index: number, value: string) =>
            page.evaluate(`
            const field = document.querySelectorAll('.approval-picker select')[${index}];
            field.value = ${JSON.stringify(value)};
            field.dispatchEvent(new Event('change', {bubbles: true}));`);

        assert.deepEqual(
            await picker(),
            mobile
                ? { values: ["nova", "medium"], model: "Nova", overflow: false }
                : {
                      values: ["gemini-4-neon-high"],
                      model: "Gemini 4 Neon (High)",
                      overflow: false,
                  },
        );
        await choose(0, mobile ? "gemini-4-neon-xhigh" : "nova");

        if (!mobile) {
            await choose(1, "max");
        }

        assert.deepEqual(
            await picker(),
            mobile
                ? {
                      values: ["gemini-4-neon-xhigh"],
                      model: "Gemini 4 Neon (XHigh)",
                      overflow: false,
                  }
                : { values: ["nova", "max"], model: "Nova", overflow: false },
        );
        await page.evaluate(`document.querySelector('.approval .button.primary').click()`);
        await (await app.harness.submission(submissionId, context))!.wait(context);
        await until(
            async () =>
                (await runsOf(id)).filter((item) => item.status === "exited").length ===
                (mobile ? 2 : 1),
            "approved fake agy run",
        );
        const argv = readFileSync(argvFile, "utf8").split("\0");

        assert.equal(argv[argv.indexOf("--model") + 1], mobile ? "gemini-4-neon-xhigh" : "nova");
        assert.equal(
            argv.includes("--effort") ? argv[argv.indexOf("--effort") + 1] : null,
            mobile ? null : "max",
        );
        assert.ok(argv.includes(task.task));
    }
});
