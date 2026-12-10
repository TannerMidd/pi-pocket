import {
    type App,
    cleanUp,
    context,
    lastText,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import { clickNavigation } from "./navigation-click.ts";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep, Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, type EntryId, LiveDoc } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import type { Viewport } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { TRANSCRIPT_RECALL_FILE } from "../src/server/transcript-recall.ts";

const DEMO_USAGE = {
    input: 8,
    output: 8,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 16,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type FauxContext = {
    messages: readonly { role: string; content: unknown }[];
};

function promptTextOf(req: FauxContext): string {
    const user = req.messages.find((message) => message.role === "user");

    if (user === undefined) {
        return "";
    }

    if (typeof user.content === "string") {
        return user.content;
    }

    if (!Array.isArray(user.content)) {
        return "";
    }

    return (user.content as { type?: string; text?: string }[])
        .flatMap((block) =>
            block.type === "text" && typeof block.text === "string" ? [block.text] : [],
        )
        .join("\n");
}

function buildDemoCitedSummary(promptText: string): string {
    const earlier =
        /\[Earlier summary\]:[\s\S]*?(?=\n\n\[(?:User|Assistant|Tool|Recalled)|<\/conversation>)/.exec(
            promptText,
        )?.[0];
    const carried = earlier
        ? [...earlier.matchAll(/\[src:\s*([^\]]+)\]/g)]
              .flatMap((m) => [...m[1]!.matchAll(/e#(\d+)/g)].map((id) => Number(id[1])))
              .filter((id, idx, arr) => id > 0 && arr.indexOf(id) === idx)
        : [];

    const userRefs = [...promptText.matchAll(/\[User e#(\d+)\]:\s*([^\n]+)/g)].map((m) => ({
        id: Number(m[1]),
        text: m[2]!.trim(),
    }));
    const toolRefs = [
        ...promptText.matchAll(/\[Tool result e#(\d+) \(([^)]+)\)\]:\s*([^\n]+)/g),
    ].map((m) => ({
        id: Number(m[1]),
        meta: m[2]!,
        text: m[3]!.trim(),
    }));

    const canaryUser = userRefs.find((u) => u.text.includes("DEPLOY_CANARY_POLICY"));
    const deepUser = userRefs.find((u) => u.text.includes("DEEP_ORIGIN_INVARIANT"));
    const readTool = toolRefs.find((t) => t.meta.startsWith("read,"));
    const clippedBash = toolRefs.find((t) => t.meta.startsWith("bash,"));

    const goalBullets: string[] = [];

    if (canaryUser !== undefined) {
        goalBullets.push(
            `- Require 10% canary rollout before production cutover [src: e#${String(canaryUser.id)}]`,
        );
    }

    if (deepUser !== undefined) {
        goalBullets.push(
            `- Keep billing webhooks strictly idempotent across retries [src: e#${String(deepUser.id)}]`,
        );
    }

    if (carried.length > 0 && goalBullets.length === 0) {
        goalBullets.push(
            `- Carried original requirements across compaction [src: ${carried
                .slice(0, 3)
                .map((id) => `e#${String(id)}`)
                .join(", ")}]`,
        );
    }

    if (goalBullets.length === 0 && userRefs.length > 0) {
        const first = userRefs[0]!;

        goalBullets.push(`- Summarized session goal [src: e#${String(first.id)}]`);
    }

    const contextBullets: string[] = [];

    if (readTool !== undefined) {
        contextBullets.push(`- Inspected fixture release manifest [src: e#${String(readTool.id)}]`);
    }

    if (clippedBash !== undefined) {
        contextBullets.push(
            `- Large command output truncated before storage [src: e#${String(clippedBash.id)}]`,
        );
    }

    if (carried.length > 1 && readTool === undefined && clippedBash === undefined) {
        contextBullets.push(`- Retained earlier tool evidence [src: e#${String(carried[1]!)}]`);
    }

    return [
        "## Goal",
        ...(goalBullets.length > 0 ? goalBullets : ["- Demonstrate compaction evidence recall."]),
        "",
        "## Constraints & Preferences",
        "- Demo uses deterministic fauxProvider responses (mechanics proof, not live-LLM eval).",
        "",
        "## Progress",
        "### Done",
        "- [x] Seeded pre-compaction turns and verified server-side citations.",
        "### In Progress",
        "- [ ] Interactive inspection in the browser UI.",
        "### Blocked",
        "- (none)",
        "",
        "## Key Decisions",
        ...(goalBullets.slice(0, 1).length > 0
            ? goalBullets.slice(0, 1)
            : ["- **Citations**: Keep original entry IDs across repeated compactions."]),
        "",
        "## Next Steps",
        "1. Tap any [e#id] citation chip to jump directly to its original entry.",
        "",
        "## Critical Context",
        ...(contextBullets.length > 0 ? contextBullets : ["- (none)"]),
    ].join("\n");
}

/** Deterministic scripted model supporting cited compaction, tool calls, and recall tools. */
function recallDemoModel() {
    let deepTargetForRead = 0;

    const model = scriptedModel((req) => {
        const system = req.messages.find((m) => m.role === "system");
        const systemText = typeof system?.content === "string" ? system.content : "";

        if (systemText.includes("context summarization assistant")) {
            const prompt = promptTextOf(req);

            if (prompt.includes("Source citations:")) {
                return fauxAssistantMessage([fauxText(buildDemoCitedSummary(prompt))]);
            }

            return fauxAssistantMessage([
                fauxText("## Goal\n- Plain compaction summary (citations turned off)."),
            ]);
        }

        const last = lastText(req);

        if (last.role === "user" && last.text.includes("DEMO_READ_README")) {
            return fauxAssistantMessage([fauxToolCall("read", { path: "README.md" })], {
                stopReason: "toolUse",
            });
        }

        if (last.role === "user" && last.text.includes("DEMO_CLIPPED_BASH")) {
            return fauxAssistantMessage(
                [fauxToolCall("bash", { command: "echo 'CLIPPED_DEMO_START'; seq 1 2500" })],
                { stopReason: "toolUse" },
            );
        }

        if (last.role === "user" && last.text.includes("DEMO_RUN_RECALL")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("transcript_search", {
                        query: "DEPLOY_CANARY_POLICY",
                        role: "user",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (last.role === "user" && last.text.includes("DEMO_DEEP_READ")) {
            const target = deepTargetForRead > 0 ? deepTargetForRead : 1;

            return fauxAssistantMessage(
                [fauxToolCall("transcript_read", { entryId: target, before: 1, after: 1 })],
                { stopReason: "toolUse" },
            );
        }

        if (last.role === "toolResult" && last.text.includes("DEPLOY_CANARY_POLICY")) {
            const m = /e#(\d+)/.exec(last.text);

            if (m !== null && last.text.includes("Search query=")) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("transcript_read", {
                            entryId: Number(m[1]),
                            before: 0,
                            after: 1,
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([
                fauxText(
                    "Recalled original canary rollout policy from pre-compaction history via transcript_search + transcript_read.",
                ),
            ]);
        }

        if (last.role === "toolResult" && last.text.includes("DEEP_ORIGIN_INVARIANT")) {
            return fauxAssistantMessage([
                fauxText(
                    "Reopened the 4,500+ entry deep original citation directly via transcript_read.",
                ),
            ]);
        }

        if (last.role === "toolResult") {
            return fauxAssistantMessage([fauxText("Tool step complete.")]);
        }

        return fauxAssistantMessage([
            fauxText(
                `Demo reply (scripted fauxProvider): received "${last.text.slice(0, 80)}". Run /compact to test live citation validation.`,
            ),
        ]);
    });

    return {
        model,
        setDeepTarget(entryId: number) {
            deepTargetForRead = entryId;
        },
    };
}

async function compactDemoAndWait(app: App, id: ConversationId): Promise<void> {
    const before = (await app.transcripts.allEntries(id, true)).filter(
        (entry) => entry.kind === "compaction",
    ).length;

    await app.commands.compact(id, owner(app), undefined);
    await until(
        async () => {
            const live = await app.harness.snapshot(LiveDoc, id, context);
            const count = (await app.transcripts.allEntries(id, true)).filter(
                (entry) => entry.kind === "compaction",
            ).length;

            return count > before && (live?.compactions ?? []).length === 0;
        },
        "demo compaction",
        20_000,
    );
}

/** Seed two disposable demo sessions (standard + 4,500+ entry deep citation) for manual or Chromium verification. */
async function seedRecallDemo(
    app: App,
    setDeepTarget: (entryId: number) => void,
    options?: { readonly deepFillerCount?: number },
): Promise<{
    readonly standardSession: ConversationId;
    readonly deepSession: ConversationId;
    readonly deepOriginEntryId: number;
    readonly deepToolResultEntryId: number;
}> {
    const deepFillerCount = options?.deepFillerCount ?? 4_400;

    writeFileSync(
        join(work, "README.md"),
        "# Recall Demo Fixture\n\nRELEASE_MARKER_ALPHA: Canary stage is 10% for 30 minutes.\n",
    );

    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 40 } });

    // Session 1: Standard cited compaction + clipped tool output + recall tool cards.
    const standardSession = await newSession(app, work);

    await app.commands.updateSession(standardSession, owner(app), {
        title: "Recall demo · citations & tool jump",
    });
    await say(
        app,
        standardSession,
        "DEPLOY_CANARY_POLICY: Require 10% canary rollout before production cutover.",
    );
    await say(app, standardSession, "DEMO_READ_README");
    await say(app, standardSession, "DEMO_CLIPPED_BASH");
    await say(app, standardSession, `Work log batch 1 ${"notes ".repeat(40)}`);
    await compactDemoAndWait(app, standardSession);
    await say(app, standardSession, `Work log batch 2 ${"progress ".repeat(40)}`);
    await compactDemoAndWait(app, standardSession);
    await say(app, standardSession, "DEMO_RUN_RECALL");

    // Session 2: Deep citation (4,400+ entries behind head) exercising direct archived-window UI jump & O(1) read.
    const deepSession = await newSession(app, work);

    await app.commands.updateSession(deepSession, owner(app), {
        title: `Recall demo · deep citation (${String(deepFillerCount)}+ turns)`,
    });
    await say(
        app,
        deepSession,
        "DEEP_ORIGIN_INVARIANT: Keep billing webhooks strictly idempotent across retries.",
    );
    await say(app, deepSession, "DEMO_READ_README");

    const initialEntries = await app.transcripts.allEntries(deepSession, true);
    const deepOriginEntryId = initialEntries.find(
        (e) => e.kind === "user" && e.text.includes("DEEP_ORIGIN_INVARIANT"),
    )!.id;
    const deepToolResultEntryId = initialEntries.find((e) => e.kind === "toolResult")!.id;

    setDeepTarget(deepOriginEntryId);

    await say(app, deepSession, `Early deep batch ${"detail ".repeat(40)}`);
    await compactDemoAndWait(app, deepSession);

    // Insert batched synthetic Durable turns so the original citations sit >4,000 entries behind the tail.
    const batchSize = 500;
    const now = Date.now();

    for (let offset = 0; offset < deepFillerCount; offset += batchSize) {
        const count = Math.min(batchSize, deepFillerCount - offset);

        await app.harness.commit(async (tx) => {
            for (let i = 0; i < count; i++) {
                const n = offset + i + 1;

                if (n % 2 === 1) {
                    await tx.appendEntry(deepSession, {
                        kind: "pi.user",
                        model: [
                            {
                                role: "user",
                                content: `Synthetic filler turn #${String(n)}`,
                                timestamp: now + n,
                            },
                        ],
                    });
                } else {
                    await tx.appendEntry(deepSession, {
                        kind: "pi.assistant",
                        model: [
                            {
                                role: "assistant",
                                content: [{ type: "text", text: `Filler ack #${String(n)}` }],
                                api: "faux",
                                provider: "faux",
                                model: "faux-1",
                                usage: DEMO_USAGE,
                                stopReason: "stop",
                                timestamp: now + n,
                            },
                        ],
                    });
                }
            }
        }, context);
    }

    await say(
        app,
        deepSession,
        `Latest batch after ${String(deepFillerCount)} turns ${"x ".repeat(40)}`,
    );
    await compactDemoAndWait(app, deepSession);
    await say(app, deepSession, "DEMO_DEEP_READ");

    return { standardSession, deepSession, deepOriginEntryId, deepToolResultEntryId };
}

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

const MOBILE_VIEWPORT: Viewport = { width: 390, height: 844, scale: 2, mobile: true };
const DESKTOP_VIEWPORT: Viewport = { width: 1280, height: 800, scale: 1, mobile: false };

const REQUIREMENT_TOKEN = "RETENTION_SPEC_ALPHA";
const CHECKSUM_TOKEN = "CHECK-9482";

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let seedSession: ConversationId;
let trackedUserId = 0;

/** Run a script in the browser page and parse its JSON return value. */
async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

/** Assert that the page logged zero console errors or uncaught page exceptions since the last clear. */
function assertNoPageErrors(contextLabel: string): void {
    const errors = page.logs().filter((entry) => entry.level === "error");

    assert.deepEqual(
        errors,
        [],
        `${contextLabel}: expected zero console/page errors, got ${JSON.stringify(errors)}`,
    );
}

/** Assert that the document does not overflow the viewport horizontally. */
async function assertNoHorizontalOverflow(contextLabel: string): Promise<void> {
    const metrics = await inPage<{ scrollWidth: number; innerWidth: number }>(`
        return JSON.stringify({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
        });
    `);

    assert.ok(
        metrics.scrollWidth <= metrics.innerWidth + 1,
        `${contextLabel}: horizontal overflow (${metrics.scrollWidth}px > ${metrics.innerWidth}px)`,
    );
}

/** Wait for an element matching `selector` to exist and click it. */
async function tap(selector: string, label = selector): Promise<void> {
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
            )) === true,
        label,
        15_000,
    );
    await page.evaluate(`
        const el = document.querySelector(${JSON.stringify(selector)});

        el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        el.click();
    `);
}

/** Build a 6-section cited compaction summary from the serialized source prompt. */
function buildCitedSummary(promptText: string): string {
    const userMatch =
        new RegExp(`\\[User e#(\\d+)\\][^\\n]*${REQUIREMENT_TOKEN}`).exec(promptText) ??
        /\[User e#(\d+)\]/.exec(promptText);
    const toolResultMatch = /\[Tool result e#(\d+)/.exec(promptText);
    const userId = userMatch !== null ? Number(userMatch[1]) : trackedUserId;
    const toolResultId = toolResultMatch !== null ? Number(toolResultMatch[1]) : 0;

    const userCite = userId > 0 ? ` [src: e#${userId}]` : "";
    const toolCite = toolResultId > 0 ? ` [src: e#${toolResultId}]` : "";

    return [
        "## Goal",
        `Deliver the quarterly retention audit dashboard with strict read-only verification${userCite}.`,
        "",
        "## Constraints & Preferences",
        `- Never mutate production backups; verify checksums from README manifest before release (${REQUIREMENT_TOKEN})${userCite}.`,
        "",
        "## Progress",
        "### Done",
        `- [x] Inspected workspace manifest README.md and confirmed checksum token \`${CHECKSUM_TOKEN}\`${toolCite}.`,
        "",
        "### In Progress",
        "- [ ] Drafting the post-compaction audit verification report.",
        "",
        "### Blocked",
        "- (none)",
        "",
        "## Key Decisions",
        `- **Read-only manifest verification**: Verified \`README.md\` contents via tool read before proceeding${toolCite}.`,
        "",
        "## Next Steps",
        `1. Re-verify cited requirements and publish the final report${userCite}.`,
        "",
        "## Critical Context",
        `- Manifest checksum marker \`${CHECKSUM_TOKEN}\` observed in \`README.md\`${toolCite}.`,
    ].join("\n");
}

/** Build a legacy 6-section compaction summary with zero inline citations. */
function buildLegacySummary(): string {
    return [
        "## Goal",
        "Prepare the legacy migration notes without source citations.",
        "",
        "## Constraints & Preferences",
        "- Keep backwards compatibility for older compacted sessions.",
        "",
        "## Progress",
        "### Done",
        "- [x] Reviewed initial workspace notes.",
        "",
        "### In Progress",
        "- [ ] Finalizing migration checklist.",
        "",
        "### Blocked",
        "- (none)",
        "",
        "## Key Decisions",
        "- **Plain summary**: Store a standard summary with no inline citations.",
        "",
        "## Next Steps",
        "1. Continue work after compaction.",
        "",
        "## Critical Context",
        "- Legacy session compacted while transcript recall was disabled.",
    ].join("\n");
}

const route: FauxResponseStep = (request) => {
    const messages = (request as { messages: Message[] }).messages;
    const system = JSON.stringify(messages.filter((message) => message.role === "system"));
    const last = messages.findLast((message) => message.role !== "system");
    const { role, text } = lastText(request as never);

    if (system.includes("context summarization assistant")) {
        if (text.includes("Source citations:")) {
            return fauxAssistantMessage([fauxText(buildCitedSummary(text))]);
        }

        return fauxAssistantMessage([fauxText(buildLegacySummary())]);
    }

    if (role === "toolResult") {
        const toolName = (last as { toolName?: string } | undefined)?.toolName;

        if (toolName === "read") {
            return fauxAssistantMessage([
                fauxText(`Verified README.md checksum token ${CHECKSUM_TOKEN}.`),
            ]);
        }

        if (toolName === "transcript_search") {
            const found = /e#(\d+)/.exec(text);
            const targetId = found !== null ? Number(found[1]) : trackedUserId;

            return fauxAssistantMessage(
                [fauxToolCall("transcript_read", { entryId: targetId, before: 0, after: 0 })],
                { stopReason: "toolUse" },
            );
        }

        if (toolName === "transcript_read") {
            return fauxAssistantMessage([
                fauxText(
                    `Recalled the original ${REQUIREMENT_TOKEN} requirement and verified the archived excerpt.`,
                ),
            ]);
        }

        return fauxAssistantMessage([fauxText(`Tool completed: ${text.slice(0, 120)}`)]);
    }

    if (text.includes("READ_MANIFEST_STEP")) {
        return fauxAssistantMessage([fauxToolCall("read", { path: "README.md" })], {
            stopReason: "toolUse",
        });
    }

    if (text.includes("RECALL_EVIDENCE_TURN")) {
        return fauxAssistantMessage(
            [fauxToolCall("transcript_search", { query: REQUIREMENT_TOKEN, role: "user" })],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([fauxText(`Acknowledged: ${text.slice(0, 120)}`)]);
};

/** Trigger manual compaction on `id` and wait until the compaction task settles. */
async function compactAndWait(id: ConversationId): Promise<void> {
    await app.commands.compact(id, owner(app), undefined);
    await until(
        async () => {
            const entries = await app.transcripts.allEntries(id, true);
            const live = await app.harness.snapshot(LiveDoc, id, context);

            return (
                entries.some((entry) => entry.kind === "compaction") &&
                (live?.compactions ?? []).length === 0
            );
        },
        "compaction to finish",
        20_000,
    );
}

/** Navigate to a session and wait for its compaction divider to render. */
async function openCompactedSession(id: ConversationId, viewport: Viewport): Promise<void> {
    await page.setViewport(viewport);
    page.clearLogs();
    await page.navigate(`${base}/s/${id}`);
    await until(
        async () =>
            (await inPage<boolean>(`
                const button = [...document.querySelectorAll(".divider button.link")]
                    .find((el) => /Context compacted/.test(el.textContent ?? ""));

                return JSON.stringify(Boolean(button));
            `)) === true,
        "compaction divider in session",
        20_000,
    );
}

/** Expand the compaction divider and wait for `.divider-body` to appear. */
async function expandCompactionDivider(): Promise<void> {
    await page.evaluate(`
        const button = [...document.querySelectorAll(".divider button.link")]
            .find((el) => /Context compacted/.test(el.textContent ?? ""));

        if (!button) {
            throw new Error("Compaction divider button not found");
        }

        button.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        button.click();
    `);
    await until(
        async () =>
            (await inPage<boolean>(`
                return JSON.stringify(document.querySelector(".divider .divider-body") !== null);
            `)) === true,
        "expanded compaction divider body",
        10_000,
    );
}

/** Click a specific `e#<id>` chip inside `.divider-body .evidence-footer`. */
async function clickCompactionChip(entryId: number): Promise<void> {
    const clicked = await inPage<boolean>(`
        const chip = [...document.querySelectorAll(".divider-body .evidence-footer .evidence-chip")]
            .find((el) => (el.textContent ?? "").includes(${JSON.stringify(`e#${entryId}`)}));

        if (!chip) {
            return JSON.stringify(false);
        }

        chip.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        chip.click();

        return JSON.stringify(true);
    `);

    assert.equal(clicked, true, `expected compaction citation chip for e#${entryId}`);
}

/** Wait until `#entry-<entryId>` is in the DOM and visible inside the viewport. */
async function waitForEntryInView(entryId: number, what: string): Promise<void> {
    await until(
        async () =>
            (await inPage<boolean>(`
                const el = document.getElementById(${JSON.stringify(`entry-${entryId}`)});

                if (!el) {
                    return JSON.stringify(false);
                }

                const rect = el.getBoundingClientRect();

                return JSON.stringify(
                    rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight,
                );
            `)) === true,
        what,
        15_000,
    );
}

/** Wait until a tool call step `[data-call-id]` is open and scrolled into view. */
async function waitForOpenToolStepInView(callId: string, what: string): Promise<void> {
    await until(
        async () =>
            (await inPage<boolean>(`
                const step = [...document.querySelectorAll(".step.open[data-call-id]")]
                    .find((el) => el.dataset.callId === ${JSON.stringify(callId)});

                if (!step) {
                    return JSON.stringify(false);
                }

                const head = step.querySelector(".step-head");
                const body = step.querySelector(".step-body");
                const rect = step.getBoundingClientRect();

                return JSON.stringify(
                    head?.getAttribute("aria-expanded") === "true" &&
                        body !== null &&
                        rect.height > 0 &&
                        rect.bottom > 0 &&
                        rect.top < window.innerHeight,
                );
            `)) === true,
        what,
        15_000,
    );
}

/** Ensure a tool call step is rendered (opening its parent activity group if folded), expand it, and inspect it. */
async function expandAndInspectRecallToolCard(callId: string): Promise<{
    label: string;
    outcome: string;
    chips: string[];
}> {
    await page.evaluate(`
        const findStep = () =>
            [...document.querySelectorAll(".step[data-call-id]")]
                .find((el) => el.dataset.callId === ${JSON.stringify(callId)});

        if (!findStep()) {
            for (const head of document.querySelectorAll(".activity:not(.open) > .activity-head")) {
                head.click();
            }
        }
    `);

    await until(
        async () =>
            (await inPage<boolean>(`
                const step = [...document.querySelectorAll(".step[data-call-id]")]
                    .find((el) => el.dataset.callId === ${JSON.stringify(callId)});

                return JSON.stringify(step !== undefined);
            `)) === true,
        `tool step ${callId}`,
        15_000,
    );

    await page.evaluate(`
        const step = [...document.querySelectorAll(".step[data-call-id]")]
            .find((el) => el.dataset.callId === ${JSON.stringify(callId)});
        const head = step.querySelector(".step-head");

        step.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });

        if (head.getAttribute("aria-expanded") !== "true") {
            head.click();
        }
    `);

    await until(
        async () =>
            (await inPage<boolean>(`
                const step = [...document.querySelectorAll(".step.open[data-call-id]")]
                    .find((el) => el.dataset.callId === ${JSON.stringify(callId)});

                return JSON.stringify(
                    Boolean(step?.querySelector(".step-body .recall-sources .evidence-chip")),
                );
            `)) === true,
        `expanded recall tool card ${callId} with source chips`,
        10_000,
    );

    return inPage<{ label: string; outcome: string; chips: string[] }>(`
        const step = [...document.querySelectorAll(".step.open[data-call-id]")]
            .find((el) => el.dataset.callId === ${JSON.stringify(callId)});
        const label = step.querySelector(".step-label")?.textContent?.trim() ?? "";
        const outcome = step.querySelector(".step-meta")?.textContent?.trim() ?? "";
        const chips = [...step.querySelectorAll(".step-body .recall-sources .evidence-chip")]
            .map((el) => el.textContent.replace(/\\s+/g, " ").trim());

        return JSON.stringify({ label, outcome, chips });
    `);
}

before(async () => {
    if (chromium === undefined) {
        return;
    }

    writeFileSync(
        join(work, "README.md"),
        `# Retention Audit Manifest\n\nChecksum token: ${CHECKSUM_TOKEN}\nRead-only verification required.\n`,
    );

    app = await openApp(scriptedModel(route));
    app.settings.getCompactionSettings = () =>
        ({ enabled: true, reserveTokens: 16384, keepRecentTokens: 50 }) as never;

    server = createServer(
        createHandler({ app, listen: { host: loopback, port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, loopback, resolve));
    base = `http://${loopback}:${(server.address() as { port: number }).port}`;

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "transcript-recall-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    seedSession = await newSession(app);
    page = await browsers.open(1);
    await page.setViewport(MOBILE_VIEWPORT);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(`.home-list .session-row[data-id="${seedSession}"]`)}) !== null)`,
            )) === true,
        "authenticated home session list",
        20_000,
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "Owner opt-in & settings UX: Transcript recall starts OFF, describes model re-sending, and exposes both settings when toggled ON",
    real,
    async () => {
        const initialModule = app.loader
            .list()
            .find((each) => each.file === TRANSCRIPT_RECALL_FILE);

        assert.ok(initialModule !== undefined, "transcript-recall.ts module is registered");
        assert.equal(initialModule.enabled, false, "Transcript recall starts OFF by default");

        await page.setViewport(MOBILE_VIEWPORT);
        page.clearLogs();
        await page.navigate(`${base}/s/${seedSession}`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.topbar [aria-label="Menu"]') !== null)`,
                )) === true,
            "topbar Menu button",
            15_000,
        );

        await clickNavigation(page, { selector: '.topbar [aria-label="Menu"]' });
        await clickNavigation(page, { row: "App settings" });
        await clickNavigation(page, { row: "Extensions and integrations" });
        await clickNavigation(page, { label: "Extensions" });

        const recallRowSelector = `.library-row[data-file="${TRANSCRIPT_RECALL_FILE}"]`;

        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(${JSON.stringify(recallRowSelector)}) !== null)`,
                )) === true,
            "Transcript recall row in Extensions sheet",
            15_000,
        );

        const rowInfo = await inPage<{ title: string; state: string }>(`
            const row = document.querySelector(${JSON.stringify(recallRowSelector)});

            return JSON.stringify({
                title: row.querySelector(".library-name")?.textContent?.trim() ?? "",
                state: row.querySelector(".library-state")?.textContent?.trim() ?? "",
            });
        `);

        assert.equal(rowInfo.title, "Transcript recall");
        assert.equal(rowInfo.state, "Off", "Extensions list shows Transcript recall as Off");

        await tap(recallRowSelector, "Transcript recall row");

        await until(
            async () =>
                (await inPage<boolean>(`
                    const heading = document.querySelector(".ext-inspector h3")?.textContent?.trim();

                    return JSON.stringify(heading === "Transcript recall");
                `)) === true,
            "Transcript recall inspector",
            15_000,
        );

        const inspectorBefore = await inPage<{
            description: string;
            checked: string | null;
            hasSettings: boolean;
        }>(`
            const hero = document.querySelector(".ext-inspector-hero");
            const toggle = document.querySelector('.ext-inspector-toggle [role="switch"]');

            return JSON.stringify({
                description: hero?.querySelector("p")?.textContent?.trim() ?? "",
                checked: toggle?.getAttribute("aria-checked") ?? null,
                hasSettings: document.querySelector(".ext-settings") !== null,
            });
        `);

        assert.match(
            inspectorBefore.description,
            /re-sent to the session['’]s current model/i,
            "description warns that recalled excerpts are re-sent to the current model",
        );
        assert.equal(inspectorBefore.checked, "false", "switch starts OFF");
        assert.equal(inspectorBefore.hasSettings, false, "settings hidden while OFF");
        await assertNoHorizontalOverflow("Extensions sheet before toggling Transcript recall");

        await tap('.ext-inspector-toggle [role="switch"]', "Transcript recall enable switch");

        await until(
            async () =>
                (await inPage<boolean>(`
                    const toggle = document.querySelector('.ext-inspector-toggle [role="switch"]');
                    const labels = [...document.querySelectorAll(".ext-settings label")]
                        .map((el) => el.textContent.trim());

                    return JSON.stringify(
                        toggle?.getAttribute("aria-checked") === "true" &&
                            labels.includes("Per-point summary citations") &&
                            labels.includes("Allow cross-provider recall"),
                    );
                `)) === true,
            "Transcript recall toggled ON with both settings visible",
            15_000,
        );

        const settingsInfo = await inPage<{
            citationsChecked: string | null;
            crossProviderChecked: string | null;
        }>(`
            const citations = document.querySelector(
                '.ext-settings [role="switch"][aria-label="Per-point summary citations"]',
            );
            const cross = document.querySelector(
                '.ext-settings [role="switch"][aria-label="Allow cross-provider recall"]',
            );

            return JSON.stringify({
                citationsChecked: citations?.getAttribute("aria-checked") ?? null,
                crossProviderChecked: cross?.getAttribute("aria-checked") ?? null,
            });
        `);

        assert.equal(
            settingsInfo.citationsChecked,
            "true",
            "Per-point summary citations defaults ON",
        );
        assert.equal(
            settingsInfo.crossProviderChecked,
            "false",
            "Allow cross-provider recall defaults OFF",
        );

        const enabledModule = app.loader
            .list()
            .find((each) => each.file === TRANSCRIPT_RECALL_FILE);

        assert.equal(enabledModule?.enabled, true, "server enabled transcript-recall.ts");
        await assertNoHorizontalOverflow("Extensions sheet after toggling Transcript recall ON");
        assertNoPageErrors("Extensions sheet opt-in & settings UX");
    },
);

test(
    "Compacted session with validated per-point citations and recall tool cards renders and jumps cleanly at Mobile (390x844) and Desktop (1280x800)",
    real,
    async () => {
        if (
            app.loader.list().find((each) => each.file === TRANSCRIPT_RECALL_FILE)?.enabled !== true
        ) {
            await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
        }

        const id = await newSession(app);

        await say(
            app,
            id,
            `Requirement ${REQUIREMENT_TOKEN}: never mutate production backups and verify README manifest checksums before release.`,
        );
        await say(app, id, "READ_MANIFEST_STEP: inspect README.md to verify the checksum token.");
        await say(
            app,
            id,
            `Recent follow-up turn to keep post-compaction window populated: ${"checkpoint-note ".repeat(35)}`,
        );

        const preCompaction = await app.transcripts.allEntries(id, true);
        const userEntry = preCompaction.find(
            (entry) => entry.kind === "user" && entry.text.includes(REQUIREMENT_TOKEN),
        );
        const readResultEntry = preCompaction.find(
            (entry) => entry.kind === "toolResult" && entry.name === "read",
        );

        assert.ok(userEntry !== undefined, "earlier user requirement entry exists");
        assert.ok(
            readResultEntry !== undefined && readResultEntry.kind === "toolResult",
            "earlier read toolResult entry exists",
        );

        const readAssistantEntry = preCompaction.find(
            (entry) =>
                entry.kind === "assistant" &&
                entry.blocks.some(
                    (block) => block.type === "toolCall" && block.id === readResultEntry.callId,
                ),
        );

        assert.ok(readAssistantEntry !== undefined, "owning assistant toolCall entry exists");

        const userId = userEntry.id;
        const toolResultId = readResultEntry.id;
        const earlierCallId = readResultEntry.callId;
        const earlierAssistantId = readAssistantEntry.id;

        trackedUserId = userId;

        await compactAndWait(id);

        const afterCompact = await app.transcripts.allEntries(id, true);
        const compactionEntry = afterCompact.find((entry) => entry.kind === "compaction");

        assert.ok(
            compactionEntry !== undefined && compactionEntry.kind === "compaction",
            "compaction summary entry created",
        );
        assert.ok(
            compactionEntry.summary.includes(`[src: e#${userId}]`),
            `compaction summary retains validated user citation e#${userId}`,
        );
        assert.ok(
            compactionEntry.summary.includes(`[src: e#${toolResultId}]`),
            `compaction summary retains validated toolResult citation e#${toolResultId}`,
        );

        await say(
            app,
            id,
            "RECALL_EVIDENCE_TURN: search and read the earlier retention requirement from history.",
        );

        const allEntries = await app.transcripts.allEntries(id, true);
        const searchResult = allEntries.find(
            (entry) => entry.kind === "toolResult" && entry.name === "transcript_search",
        );
        const readRecallResult = allEntries.find(
            (entry) => entry.kind === "toolResult" && entry.name === "transcript_read",
        );

        assert.ok(
            searchResult !== undefined && searchResult.kind === "toolResult",
            "post-compaction transcript_search toolResult recorded",
        );
        assert.ok(
            readRecallResult !== undefined && readRecallResult.kind === "toolResult",
            "post-compaction transcript_read toolResult recorded",
        );
        assert.equal(searchResult.isError, false, "transcript_search succeeded");
        assert.equal(readRecallResult.isError, false, "transcript_read succeeded");

        const searchCallId = searchResult.callId;
        const readCallId = readRecallResult.callId;

        // ─── Mobile viewport (390 × 844) ───────────────────────────────────────
        await openCompactedSession(id, MOBILE_VIEWPORT);
        await assertNoHorizontalOverflow("Mobile 390x844 initial compacted session");
        assertNoPageErrors("Mobile 390x844 initial compacted session");

        const userBeforeJump = await inPage<boolean>(
            `return JSON.stringify(document.getElementById(${JSON.stringify(`entry-${userId}`)}) !== null)`,
        );

        assert.equal(
            userBeforeJump,
            false,
            "pre-compaction user entry is not in the DOM until history is loaded",
        );

        await expandCompactionDivider();

        const mobileDividerCheck = await inPage<{
            hasUserLink: boolean;
            hasToolLink: boolean;
            footerChips: string[];
            maxChipRight: number;
            innerWidth: number;
        }>(`
            const body = document.querySelector(".divider-body");
            const chips = [...body.querySelectorAll(".evidence-footer .evidence-chip")];
            const maxChipRight = chips.reduce(
                (max, el) => Math.max(max, el.getBoundingClientRect().right),
                0,
            );

            return JSON.stringify({
                hasUserLink: body.querySelector(${JSON.stringify(`a[href="#pocket-entry-${userId}"]`)}) !== null,
                hasToolLink: body.querySelector(${JSON.stringify(`a[href="#pocket-entry-${toolResultId}"]`)}) !== null,
                footerChips: chips.map((el) => el.textContent.replace(/\\s+/g, " ").trim()),
                maxChipRight,
                innerWidth: window.innerWidth,
            });
        `);

        assert.equal(mobileDividerCheck.hasUserLink, true, "inline link to user citation exists");
        assert.equal(
            mobileDividerCheck.hasToolLink,
            true,
            "inline link to toolResult citation exists",
        );
        assert.ok(
            mobileDividerCheck.footerChips.some((text) => text.includes(`e#${userId}`)),
            `evidence footer lists e#${userId}`,
        );
        assert.ok(
            mobileDividerCheck.footerChips.some((text) => text.includes(`e#${toolResultId}`)),
            `evidence footer lists e#${toolResultId}`,
        );
        assert.ok(
            mobileDividerCheck.maxChipRight <= mobileDividerCheck.innerWidth + 1,
            `mobile citation chips fit within 390px (${mobileDividerCheck.maxChipRight}px <= ${mobileDividerCheck.innerWidth}px)`,
        );
        await assertNoHorizontalOverflow("Mobile 390x844 expanded compaction divider");

        // Tap e#<userId> chip -> loads earlier history automatically and scrolls #entry-<userId> into view.
        await clickCompactionChip(userId);
        await waitForEntryInView(userId, `mobile jump to #entry-${userId}`);

        const jumpedUserText = await inPage<string>(`
            return JSON.stringify(
                document.getElementById(${JSON.stringify(`entry-${userId}`)})?.textContent ?? "",
            );
        `);

        assert.ok(
            jumpedUserText.includes(REQUIREMENT_TOKEN),
            "loaded historical user entry contains the original requirement text",
        );

        // Tap e#<toolResultId> chip -> resolves to owning assistant toolCall entry and opens [data-call-id].
        await clickCompactionChip(toolResultId);
        await waitForOpenToolStepInView(
            earlierCallId,
            `mobile jump to toolResult e#${toolResultId} opening call ${earlierCallId}`,
        );

        const resolvedOwner = await inPage<boolean>(`
            const anchor = document.getElementById(${JSON.stringify(`entry-${earlierAssistantId}`)});
            const activity = anchor?.closest(".activity.open");
            const step = [...(activity?.querySelectorAll(".step.open[data-call-id]") ?? [])]
                .find((el) => el.dataset.callId === ${JSON.stringify(earlierCallId)});

            return JSON.stringify(Boolean(anchor && activity && step));
        `);

        assert.equal(
            resolvedOwner,
            true,
            `toolResult citation e#${toolResultId} resolved to owning assistant entry #entry-${earlierAssistantId} and opened step ${earlierCallId}`,
        );

        // Expand post-compaction transcript_search and transcript_read tool cards at mobile 390x844.
        const mobileSearchCard = await expandAndInspectRecallToolCard(searchCallId);

        assert.match(
            mobileSearchCard.label,
            /^search history$/i,
            "transcript_search readable label",
        );
        assert.match(mobileSearchCard.outcome, /\d+\s+hits?/i, "transcript_search outcome text");
        assert.ok(
            mobileSearchCard.chips.some((chip) => chip.includes(`e#${userId}`)),
            `transcript_search card renders tappable e#${userId} pill`,
        );

        const mobileReadCard = await expandAndInspectRecallToolCard(readCallId);

        assert.match(mobileReadCard.label, /^read history$/i, "transcript_read readable label");
        assert.match(
            mobileReadCard.outcome,
            /e#\d+|\d+\s+entries/i,
            "transcript_read outcome text",
        );
        assert.ok(
            mobileReadCard.chips.some((chip) => chip.includes(`e#${userId}`)),
            `transcript_read card renders tappable e#${userId} pill`,
        );

        // Tap the .recall-sources .evidence-chip pill inside the transcript_read card to verify it jumps cleanly.
        const tappedRecallChip = await inPage<boolean>(`
            const step = [...document.querySelectorAll(".step.open[data-call-id]")]
                .find((el) => el.dataset.callId === ${JSON.stringify(readCallId)});
            const chip = [...(step?.querySelectorAll(".step-body .recall-sources .evidence-chip") ?? [])]
                .find((el) => (el.textContent ?? "").includes(${JSON.stringify(`e#${userId}`)}));

            if (!chip) {
                return JSON.stringify(false);
            }

            chip.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
            chip.click();

            return JSON.stringify(true);
        `);

        assert.equal(
            tappedRecallChip,
            true,
            `tapped recall tool card .evidence-chip for e#${userId}`,
        );
        await waitForEntryInView(
            userId,
            `mobile jump from transcript_read pill to #entry-${userId}`,
        );

        await assertNoHorizontalOverflow("Mobile 390x844 expanded recall tool cards");
        assertNoPageErrors("Mobile 390x844 citations and recall tool cards");

        // ─── Desktop viewport (1280 × 800) ─────────────────────────────────────
        await openCompactedSession(id, DESKTOP_VIEWPORT);
        await assertNoHorizontalOverflow("Desktop 1280x800 initial compacted session");
        assertNoPageErrors("Desktop 1280x800 initial compacted session");

        await expandCompactionDivider();

        const desktopDividerCheck = await inPage<{
            hasUserLink: boolean;
            hasToolLink: boolean;
            chipCount: number;
        }>(`
            const body = document.querySelector(".divider-body");

            return JSON.stringify({
                hasUserLink: body.querySelector(${JSON.stringify(`a[href="#pocket-entry-${userId}"]`)}) !== null,
                hasToolLink: body.querySelector(${JSON.stringify(`a[href="#pocket-entry-${toolResultId}"]`)}) !== null,
                chipCount: body.querySelectorAll(".evidence-footer .evidence-chip").length,
            });
        `);

        assert.equal(desktopDividerCheck.hasUserLink, true, "desktop inline user citation link");
        assert.equal(desktopDividerCheck.hasToolLink, true, "desktop inline toolResult link");
        assert.ok(desktopDividerCheck.chipCount >= 2, "desktop evidence footer chips render");

        const desktopSearchCard = await expandAndInspectRecallToolCard(searchCallId);
        const desktopReadCard = await expandAndInspectRecallToolCard(readCallId);

        assert.match(desktopSearchCard.label, /^search history$/i);
        assert.match(desktopSearchCard.outcome, /\d+\s+hits?/i);
        assert.ok(desktopSearchCard.chips.some((chip) => chip.includes(`e#${userId}`)));
        assert.match(desktopReadCard.label, /^read history$/i);
        assert.match(desktopReadCard.outcome, /e#\d+|\d+\s+entries/i);
        assert.ok(desktopReadCard.chips.some((chip) => chip.includes(`e#${userId}`)));

        await clickCompactionChip(userId);
        await waitForEntryInView(userId, `desktop jump to #entry-${userId}`);

        await clickCompactionChip(toolResultId);
        await waitForOpenToolStepInView(
            earlierCallId,
            `desktop jump to toolResult e#${toolResultId} opening call ${earlierCallId}`,
        );

        await assertNoHorizontalOverflow("Desktop 1280x800 citations and recall tool cards");
        assertNoPageErrors("Desktop 1280x800 citations and recall tool cards");
    },
);

test(
    "Backwards compatibility: legacy compaction summaries without citations render cleanly with no .evidence-footer clutter",
    real,
    async () => {
        await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, false);

        const id = await newSession(app);

        await say(app, id, "Legacy task: write plain migration notes before compaction.");
        await say(
            app,
            id,
            `Recent legacy follow-up turn to allow compaction: ${"legacy-note ".repeat(35)}`,
        );

        await compactAndWait(id);

        const entries = await app.transcripts.allEntries(id, true);
        const compaction = entries.find((entry) => entry.kind === "compaction");

        assert.ok(
            compaction !== undefined && compaction.kind === "compaction",
            "legacy compaction summary recorded",
        );
        assert.equal(
            compaction.summary.includes("[src:"),
            false,
            "legacy summary contains zero [src: ...] citations",
        );

        await openCompactedSession(id, MOBILE_VIEWPORT);
        await expandCompactionDivider();

        const legacyDom = await inPage<{
            text: string;
            evidenceFooterCount: number;
            citationLinkCount: number;
        }>(`
            const body = document.querySelector(".divider-body");

            return JSON.stringify({
                text: body?.textContent ?? "",
                evidenceFooterCount: document.querySelectorAll(".evidence-footer").length,
                citationLinkCount: body?.querySelectorAll('a[href^="#pocket-entry-"]').length ?? 0,
            });
        `);

        assert.match(
            legacyDom.text,
            /legacy migration notes/i,
            "legacy compaction summary body renders cleanly",
        );
        assert.equal(
            legacyDom.evidenceFooterCount,
            0,
            "legacy compaction renders NO .evidence-footer clutter",
        );
        assert.equal(
            legacyDom.citationLinkCount,
            0,
            "legacy compaction renders zero citation links",
        );

        await assertNoHorizontalOverflow("Mobile 390x844 legacy compaction summary");
        assertNoPageErrors("Legacy compaction summary");
    },
);

test(
    "Seeded recall demo & deep archived-window jump (>4,400 entries): user + toolResult chips, Load earlier, Back to current context",
    real,
    async () => {
        const demo = recallDemoModel();
        const demoApp = await openApp(demo.model, join(root, "recall-demo-ui-verify"));
        const demoServer = createServer(
            createHandler({ app: demoApp, listen: { host: loopback, port: 0 }, restart: () => {} }),
        );

        await new Promise<void>((resolve) => demoServer.listen(0, loopback, resolve));

        try {
            const addr = demoServer.address();

            assert.ok(addr !== null && typeof addr === "object");
            const demoBase = `http://${loopback}:${String(addr.port)}`;
            const seeded = await seedRecallDemo(demoApp, demo.setDeepTarget, {
                deepFillerCount: 4_400,
            });

            // Sign into the disposable demo instance.
            await page.setViewport(MOBILE_VIEWPORT);
            await page.navigate(
                `${demoBase}/login?token=${encodeURIComponent(demoApp.config.ownerToken)}`,
            );
            await until(
                async () =>
                    (await inPage<boolean>(`
                        return JSON.stringify(document.querySelector(".composer, .session-list, .rail") !== null);
                    `)) === true,
                "demo owner sign-in",
                15_000,
            );

            // 1. Open the 4,400+ entry deep session at Mobile 390x844.
            page.clearLogs();
            await page.navigate(`${demoBase}/s/${String(seeded.deepSession)}`);
            await until(
                async () =>
                    (await inPage<boolean>(`
                        const button = [...document.querySelectorAll(".divider button.link")]
                            .find((el) => /Context compacted/.test(el.textContent ?? ""));

                        return JSON.stringify(Boolean(button));
                    `)) === true,
                "deep demo compaction divider",
                20_000,
            );

            await expandCompactionDivider();
            await clickCompactionChip(seeded.deepOriginEntryId);
            await waitForEntryInView(
                seeded.deepOriginEntryId,
                `deep jump to #entry-${String(seeded.deepOriginEntryId)} (>4,400 entries back)`,
            );

            const deepUiState = await inPage<{
                entryText: string;
                gapLabel: string;
                hasBackButton: boolean;
                hasLoadEarlier: boolean;
                renderedHistoryRows: number;
            }>(`
                const target = document.getElementById(${JSON.stringify(`entry-${String(seeded.deepOriginEntryId)}`)});
                const gap = document.querySelector(".history-gap");
                const backBtn = [...document.querySelectorAll(".history-gap button")]
                    .find((el) => /Back to current context/i.test(el.textContent ?? ""));
                const loadBtn = [...document.querySelectorAll(".history-controls button")]
                    .find((el) => /Load earlier messages/i.test(el.textContent ?? ""));

                return JSON.stringify({
                    entryText: target?.textContent ?? "",
                    gapLabel: gap?.querySelector(".history-gap-label")?.textContent ?? "",
                    hasBackButton: Boolean(backBtn),
                    hasLoadEarlier: Boolean(loadBtn),
                    renderedHistoryRows: document.querySelectorAll(".history .row, .history .user-row, .history .activity").length,
                });
            `);

            assert.match(deepUiState.entryText, /DEEP_ORIGIN_INVARIANT/);
            assert.match(
                deepUiState.gapLabel,
                new RegExp(`Archived context around e#${String(seeded.deepOriginEntryId)}`),
            );
            assert.equal(deepUiState.hasBackButton, true);
            assert.equal(deepUiState.hasLoadEarlier, true);
            assert.ok(
                deepUiState.renderedHistoryRows <= 60,
                `expected bounded archived window DOM, got ${String(deepUiState.renderedHistoryRows)} rows`,
            );
            await assertNoHorizontalOverflow("Mobile 390x844 deep archived citation jump");

            // Click "Back to current context" and verify detached window clears cleanly.
            await page.evaluate(`
                const backBtn = [...document.querySelectorAll(".history-gap button")]
                    .find((el) => /Back to current context/i.test(el.textContent ?? ""));

                backBtn?.click();
            `);
            await until(
                async () =>
                    (await inPage<boolean>(`
                        return JSON.stringify(document.querySelector(".history-gap") === null);
                    `)) === true,
                "detached archived window cleared",
                10_000,
            );

            // Jump to the deep toolResult citation (>4,400 entries back) and verify owning tool step opens.
            const deepEntries = await demoApp.transcripts.allEntries(seeded.deepSession, true);
            const deepToolEntry = deepEntries.find(
                (entry) => entry.id === seeded.deepToolResultEntryId,
            );

            assert.ok(
                deepToolEntry !== undefined && deepToolEntry.kind === "toolResult",
                "deep toolResult entry exists",
            );

            await clickCompactionChip(seeded.deepToolResultEntryId);
            await waitForOpenToolStepInView(
                deepToolEntry.callId,
                `deep jump to toolResult e#${String(seeded.deepToolResultEntryId)}`,
            );
            assertNoPageErrors("Mobile 390x844 deep archived jump");

            // 2. Open the standard seeded demo session at Desktop 1280x800 and verify clipped badge + inline link click.
            await page.setViewport(DESKTOP_VIEWPORT);
            page.clearLogs();
            await page.navigate(`${demoBase}/s/${String(seeded.standardSession)}`);
            await until(
                async () =>
                    (await inPage<boolean>(`
                        const button = [...document.querySelectorAll(".divider button.link")]
                            .find((el) => /Context compacted/.test(el.textContent ?? ""));

                        return JSON.stringify(Boolean(button));
                    `)) === true,
                "standard demo compaction divider",
                20_000,
            );

            await expandCompactionDivider();
            const stdState = await inPage<{
                hasClippedBadge: boolean;
                inlineHref: string | null;
            }>(`
                const badge = document.querySelector(".divider-body .evidence-badge");
                const inlineLink = document.querySelector('.divider-body a[href^="#pocket-entry-"]');

                return JSON.stringify({
                    hasClippedBadge: Boolean(badge && /clipped/i.test(badge.textContent ?? "")),
                    inlineHref: inlineLink?.getAttribute("href") ?? null,
                });
            `);

            assert.equal(
                stdState.hasClippedBadge,
                true,
                "standard demo shows (clipped) citation badge",
            );
            assert.ok(stdState.inlineHref !== null, "standard demo renders inline citation link");

            const inlineEntryId = Number(stdState.inlineHref.replace("#pocket-entry-", ""));

            await page.evaluate(`
                const link = document.querySelector('.divider-body a[href^="#pocket-entry-"]');

                link?.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
                link?.click();
            `);
            await waitForEntryInView(
                inlineEntryId,
                `inline citation link jump to #entry-${String(inlineEntryId)}`,
            );
            await assertNoHorizontalOverflow("Desktop 1280x800 standard demo");
            assertNoPageErrors("Desktop 1280x800 standard demo");
        } finally {
            demoServer.closeAllConnections();
            demoServer.close();
            await demoApp.close();
        }
    },
);

test(
    "Deep archived-window jump to a toolResult from an assistant with >24 tool calls retains that result and opens its step with output",
    real,
    async () => {
        const wideSession = await newSession(app, work);
        const now = Date.now();
        const TOTAL_CALLS = 30;

        let wideAssistantId = 0;
        let result27Id = 0;
        let result30Id = 0;
        let lastFillerId = 0;

        await app.harness.commit(async (tx) => {
            await tx.appendEntry(wideSession, {
                kind: "pi.user",
                model: [{ role: "user", content: "Run 30 diagnostic checks", timestamp: now }],
            });

            const assistantEntry = await tx.appendEntry(wideSession, {
                kind: "pi.assistant",
                model: [
                    {
                        role: "assistant",
                        content: Array.from({ length: TOTAL_CALLS }, (_, i) => ({
                            type: "toolCall" as const,
                            id: `wide-call-${String(i + 1)}`,
                            name: "bash",
                            arguments: { command: `echo wide-check-${String(i + 1)}` },
                        })),
                        api: "faux",
                        provider: "faux",
                        model: "faux-1",
                        usage: {
                            input: 10,
                            output: 10,
                            cacheRead: 0,
                            cacheWrite: 0,
                            totalTokens: 20,
                            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                        },
                        stopReason: "toolUse",
                        timestamp: now + 10,
                    },
                ],
            });

            wideAssistantId = Number(assistantEntry.id);

            for (let i = 1; i <= TOTAL_CALLS; i++) {
                const res = await tx.appendEntry(wideSession, {
                    kind: "pi.tool-result",
                    model: [
                        {
                            role: "toolResult",
                            toolCallId: `wide-call-${String(i)}`,
                            toolName: "bash",
                            content: [
                                {
                                    type: "text",
                                    text: `WIDE_TOOL_OUTPUT_${String(i)}_VERIFIED_LINE`,
                                },
                            ],
                            isError: false,
                            timestamp: now + 100 + i,
                        },
                    ],
                });

                if (i === 27) {
                    result27Id = Number(res.id);
                } else if (i === 30) {
                    result30Id = Number(res.id);
                }
            }

            // Push past the 2 contiguous 400-entry history pages so deep historyAround runs.
            for (let i = 1; i <= 1_000; i++) {
                const filler = await tx.appendEntry(wideSession, {
                    kind: i % 2 === 1 ? "pi.user" : "pi.assistant",
                    model:
                        i % 2 === 1
                            ? [
                                  {
                                      role: "user",
                                      content: `wide-filler-${String(i)}`,
                                      timestamp: now + 10_000 + i,
                                  },
                              ]
                            : [
                                  {
                                      role: "assistant",
                                      content: [{ type: "text", text: `wide-reply-${String(i)}` }],
                                      api: "faux",
                                      provider: "faux",
                                      model: "faux-1",
                                      usage: {
                                          input: 4,
                                          output: 4,
                                          cacheRead: 0,
                                          cacheWrite: 0,
                                          totalTokens: 8,
                                          cost: {
                                              input: 0,
                                              output: 0,
                                              cacheRead: 0,
                                              cacheWrite: 0,
                                              total: 0,
                                          },
                                      },
                                      stopReason: "stop",
                                      timestamp: now + 10_000 + i,
                                  },
                              ],
                });

                lastFillerId = Number(filler.id);
            }

            await tx.appendEntry(wideSession, {
                kind: "pi.compaction",
                head: lastFillerId as unknown as EntryId,
                model: [
                    {
                        role: "user",
                        content: [
                            "## Goal",
                            `- Check #27 output retained [src: e#${String(result27Id)}]`,
                            `- Check #30 output retained [src: e#${String(result30Id)}]`,
                        ].join("\n"),
                        timestamp: now + 90_000,
                    },
                ],
            });
            await tx.appendEntry(wideSession, {
                kind: "pi.user",
                model: [
                    {
                        role: "user",
                        content: "Current turn after compaction",
                        timestamp: now + 91_000,
                    },
                ],
            });
        }, context);

        assert.ok(wideAssistantId > 0 && result27Id > 0 && result30Id > 0);

        await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
        await page.setViewport(MOBILE_VIEWPORT);
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await until(
            async () =>
                (await inPage<boolean>(`
                    return JSON.stringify(document.querySelector(".composer, .session-list, .rail") !== null);
                `)) === true,
            "owner re-sign-in for wide tool-call test",
            15_000,
        );
        page.clearLogs();
        await page.navigate(`${base}/s/${String(wideSession)}`);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const button = [...document.querySelectorAll(".divider button.link")]
                        .find((el) => /Context compacted/.test(el.textContent ?? ""));

                    return JSON.stringify(Boolean(button));
                `)) === true,
            "wide tool-call compaction divider",
            20_000,
        );

        await expandCompactionDivider();

        // 1. Click citation for the 30th toolResult (historyAround must fetch older page for owner + retain result30).
        await clickCompactionChip(result30Id);
        await waitForOpenToolStepInView(
            "wide-call-30",
            `deep jump to 30th toolResult e#${String(result30Id)}`,
        );

        const step30Text = await inPage<string>(`
            const step = [...document.querySelectorAll(".step.open[data-call-id]")]
                .find((el) => el.dataset.callId === "wide-call-30");

            return JSON.stringify(step?.textContent ?? "");
        `);

        assert.ok(
            step30Text.includes("WIDE_TOOL_OUTPUT_30_VERIFIED_LINE"),
            `expected 30th tool result output in open step, got: ${step30Text}`,
        );

        // Clear archived window via "Back to current context".
        await page.evaluate(`
            const backBtn = [...document.querySelectorAll(".history-gap button")]
                .find((el) => /Back to current context/i.test(el.textContent ?? ""));

            backBtn?.click();
        `);
        await until(
            async () =>
                (await inPage<boolean>(`
                    return JSON.stringify(document.querySelector(".history-gap") === null);
                `)) === true,
            "wide archived window cleared",
            10_000,
        );

        // 2. Click citation for the 27th toolResult (owner is already inside historyAround's 30-entry before window,
        //    but >24 entries before result27).
        await clickCompactionChip(result27Id);
        await waitForOpenToolStepInView(
            "wide-call-27",
            `deep jump to 27th toolResult e#${String(result27Id)}`,
        );

        const step27Text = await inPage<string>(`
            const step = [...document.querySelectorAll(".step.open[data-call-id]")]
                .find((el) => el.dataset.callId === "wide-call-27");

            return JSON.stringify(step?.textContent ?? "");
        `);

        assert.ok(
            step27Text.includes("WIDE_TOOL_OUTPUT_27_VERIFIED_LINE"),
            `expected 27th tool result output in open step, got: ${step27Text}`,
        );

        await assertNoHorizontalOverflow("Mobile 390x844 wide >24 tool-call deep jump");
        assertNoPageErrors("Mobile 390x844 wide >24 tool-call deep jump");
    },
);
