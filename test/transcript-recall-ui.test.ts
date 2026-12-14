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
import {
    appendTurns,
    assistantTurn,
    compactionTurn,
    fillerTurns,
    toolResultTurn,
    userTurn,
} from "./recall-helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep, Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import type { Viewport } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { TRANSCRIPT_RECALL_FILE } from "../src/server/transcript-recall.ts";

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

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

function assertNoPageErrors(contextLabel: string): void {
    const errors = page.logs().filter((entry) => entry.level === "error");

    assert.deepEqual(
        errors,
        [],
        `${contextLabel}: expected zero console/page errors, got ${JSON.stringify(errors)}`,
    );
}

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

async function tapBackToCurrentContext(): Promise<void> {
    await page.evaluate(`
        [...document.querySelectorAll(".history-gap button")]
            .find((el) => /Back to current context/i.test(el.textContent ?? ""))
            ?.click();
    `);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".history-gap") === null)`,
            )) === true,
        "archived window cleared",
        10_000,
    );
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
    "Extensions sheet: Total Recall starts ON with both settings on, describes model re-sending, and the owner can turn it off",
    real,
    async () => {
        const initialModule = app.loader
            .list()
            .find((each) => each.file === TRANSCRIPT_RECALL_FILE);

        assert.ok(initialModule !== undefined, "transcript-recall.ts module is registered");
        assert.equal(initialModule.enabled, true, "Total Recall starts ON by default");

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
            "Total Recall row in Extensions sheet",
            15_000,
        );

        const rowInfo = await inPage<{ title: string; state: string }>(`
            const row = document.querySelector(${JSON.stringify(recallRowSelector)});

            return JSON.stringify({
                title: row.querySelector(".library-name")?.textContent?.trim() ?? "",
                state: row.querySelector(".library-state")?.textContent?.trim() ?? "",
            });
        `);

        assert.equal(rowInfo.title, "Total Recall");
        assert.equal(rowInfo.state, "On", "Extensions list shows Total Recall as On");

        await tap(recallRowSelector, "Total Recall row");

        await until(
            async () =>
                (await inPage<boolean>(`
                    const heading = document.querySelector(".ext-inspector h3")?.textContent?.trim();
                    const settings = document.querySelectorAll('.ext-settings [role="switch"]');

                    return JSON.stringify(heading === "Total Recall" && settings.length >= 2);
                `)) === true,
            "Total Recall inspector with its settings",
            15_000,
        );

        const settingsSwitch = (label: string) => `
            document.querySelector('.ext-settings [role="switch"][aria-label="${label}"]')
                ?.getAttribute("aria-checked") ?? null`;
        const inspector = await inPage<{
            description: string;
            checked: string | null;
            citations: string | null;
            crossProvider: string | null;
        }>(`
            return JSON.stringify({
                description: document.querySelector(".ext-inspector-hero p")?.textContent?.trim() ?? "",
                checked: document.querySelector('.ext-inspector-toggle [role="switch"]')?.getAttribute("aria-checked") ?? null,
                citations: ${settingsSwitch("Per-point summary citations")},
                crossProvider: ${settingsSwitch("Allow cross-provider recall")},
            });
        `);

        assert.match(
            inspector.description,
            /re-sent to the session['’]s current model/i,
            "description warns that recalled excerpts are re-sent to the current model",
        );
        assert.equal(inspector.checked, "true", "switch starts ON");
        assert.equal(inspector.citations, "true", "Per-point summary citations defaults ON");
        assert.equal(inspector.crossProvider, "true", "Allow cross-provider recall defaults ON");
        await assertNoHorizontalOverflow("Extensions sheet with Total Recall ON");

        await tap('.ext-inspector-toggle [role="switch"]', "Total Recall switch");
        await until(
            async () =>
                (await inPage<boolean>(`
                    const toggle = document.querySelector('.ext-inspector-toggle [role="switch"]');

                    return JSON.stringify(
                        toggle?.getAttribute("aria-checked") === "false" &&
                            document.querySelector(".ext-settings") === null,
                    );
                `)) === true,
            "Total Recall turned OFF with its settings hidden",
            15_000,
        );
        assert.equal(app.config.extensionChoice(TRANSCRIPT_RECALL_FILE), false);
        assert.equal(app.transcriptRecall.enabled(), false);

        await tap('.ext-inspector-toggle [role="switch"]', "Total Recall switch");
        await until(
            async () => app.transcriptRecall.enabled(),
            "Total Recall turned ON again",
            15_000,
        );
        await assertNoHorizontalOverflow("Extensions sheet after toggling Total Recall");
        assertNoPageErrors("Extensions sheet Total Recall settings UX");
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
    "Deep archived-window jump (>4,400 entries): user and toolResult chips, clipped badge, inline link, Load earlier, Back to current context",
    real,
    async () => {
        const id = await newSession(app, work);
        const [originId, , toolResultId] = await appendTurns(app, id, [
            userTurn(
                "DEEP_ORIGIN_INVARIANT: Keep billing webhooks strictly idempotent across retries.",
            ),
            assistantTurn([
                {
                    type: "toolCall",
                    id: "deep-read",
                    name: "read",
                    arguments: { path: "README.md" },
                },
            ]),
            toolResultTurn("deep-read", "read", "RELEASE_MARKER_ALPHA: canary stage is 10%."),
            assistantTurn("Read the manifest."),
        ]);
        const filler = await appendTurns(app, id, fillerTurns(4_400, "deep"));

        await appendTurns(app, id, [
            compactionTurn(
                filler.at(-1)!,
                [
                    "## Goal",
                    `- Keep billing webhooks idempotent [src: e#${String(originId)}]`,
                    "## Critical Context",
                    `- Manifest read before release [src: e#${String(toolResultId)} (clipped)]`,
                ].join("\n"),
            ),
            userTurn("Current turn after compaction"),
        ]);
        await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
        await openCompactedSession(id, MOBILE_VIEWPORT);
        await expandCompactionDivider();
        await clickCompactionChip(originId!);
        await waitForEntryInView(originId!, `deep jump to #entry-${String(originId)}`);

        const deep = await inPage<{
            entryText: string;
            gapLabel: string;
            hasBackButton: boolean;
            hasLoadEarlier: boolean;
            renderedHistoryRows: number;
        }>(`
            const gap = document.querySelector(".history-gap");

            return JSON.stringify({
                entryText: document.getElementById("entry-${String(originId)}")?.textContent ?? "",
                gapLabel: gap?.querySelector(".history-gap-label")?.textContent ?? "",
                hasBackButton: [...document.querySelectorAll(".history-gap button")]
                    .some((el) => /Back to current context/i.test(el.textContent ?? "")),
                hasLoadEarlier: [...document.querySelectorAll(".history-controls button")]
                    .some((el) => /Load earlier messages/i.test(el.textContent ?? "")),
                renderedHistoryRows: document.querySelectorAll(".history .row, .history .user-row, .history .activity").length,
            });
        `);

        assert.match(deep.entryText, /DEEP_ORIGIN_INVARIANT/);
        assert.match(deep.gapLabel, new RegExp(`Archived context around e#${String(originId)}`));
        assert.equal(deep.hasBackButton, true);
        assert.equal(deep.hasLoadEarlier, true);
        assert.ok(deep.renderedHistoryRows <= 60, String(deep.renderedHistoryRows));
        await assertNoHorizontalOverflow("Mobile 390x844 deep archived citation jump");
        await tapBackToCurrentContext();
        await clickCompactionChip(toolResultId!);
        await waitForOpenToolStepInView(
            "deep-read",
            `deep jump to toolResult e#${String(toolResultId)}`,
        );
        assertNoPageErrors("Mobile 390x844 deep archived jump");

        await openCompactedSession(id, DESKTOP_VIEWPORT);
        await expandCompactionDivider();
        assert.equal(
            await inPage<boolean>(`
                const badge = document.querySelector(".divider-body .evidence-badge");

                return JSON.stringify(/clipped/i.test(badge?.textContent ?? ""));
            `),
            true,
            "the clipped citation shows a badge",
        );
        await page.evaluate(`
            const link = document.querySelector('.divider-body a[href="#pocket-entry-${String(originId)}"]');

            link.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
            link.click();
        `);
        await waitForEntryInView(
            originId!,
            `inline citation link jump to #entry-${String(originId)}`,
        );
        await assertNoHorizontalOverflow("Desktop 1280x800 deep citation");
        assertNoPageErrors("Desktop 1280x800 deep citation");
    },
);

test(
    "Deep archived-window jump to a toolResult from an assistant with >24 tool calls retains that result and opens its step with output",
    real,
    async () => {
        const wideSession = await newSession(app, work);
        const calls = Array.from({ length: 30 }, (_, at) => `wide-call-${String(at + 1)}`);
        const [, , ...resultIds] = await appendTurns(app, wideSession, [
            userTurn("Run 30 diagnostic checks"),
            assistantTurn(
                calls.map((callId, at) => ({
                    type: "toolCall" as const,
                    id: callId,
                    name: "bash",
                    arguments: { command: `echo wide-check-${String(at + 1)}` },
                })),
            ),
            ...calls.map((callId, at) =>
                toolResultTurn(callId, "bash", `WIDE_TOOL_OUTPUT_${String(at + 1)}_VERIFIED_LINE`),
            ),
        ]);
        const result27Id = resultIds[26]!;
        const result30Id = resultIds[29]!;
        const filler = await appendTurns(app, wideSession, fillerTurns(1_000, "wide"));

        await appendTurns(app, wideSession, [
            compactionTurn(
                filler.at(-1)!,
                [
                    "## Goal",
                    `- Check #27 output retained [src: e#${String(result27Id)}]`,
                    `- Check #30 output retained [src: e#${String(result30Id)}]`,
                ].join("\n"),
            ),
            userTurn("Current turn after compaction"),
        ]);
        await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
        await openCompactedSession(wideSession, MOBILE_VIEWPORT);
        await expandCompactionDivider();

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

        await tapBackToCurrentContext();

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

test(
    "a recall chip below more active entries than the client loads (TRANSCRIPT_ROWS = 60) jumps to an entry before the compaction",
    real,
    async () => {
        const id = await newSession(app, work);
        const [originId] = await appendTurns(app, id, [
            userTurn("NEAR_ORIGIN_REQUIREMENT: keep the audit read-only."),
            assistantTurn("Noted."),
        ]);
        const older = await appendTurns(app, id, fillerTurns(20, "near-old"));
        const [compactionId] = await appendTurns(app, id, [
            compactionTurn(
                older.at(-1)!,
                `## Goal\n- Keep the audit read-only [src: e#${String(originId)}]`,
            ),
        ]);

        await appendTurns(app, id, [
            ...fillerTurns(140, "near-active"),
            userTurn("Recall the audit rule."),
            assistantTurn([
                {
                    type: "toolCall",
                    id: "near-read",
                    name: "transcript_read",
                    arguments: { entryId: originId! },
                },
            ]),
            toolResultTurn("near-read", "transcript_read", "NEAR_ORIGIN_REQUIREMENT", {
                details: {
                    kind: "transcript_read",
                    targetEntryId: originId!,
                    entries: [{ entryId: originId!, role: "user", isTarget: true }],
                },
            }),
            assistantTurn("The audit stays read-only."),
        ]);
        await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
        await page.setViewport(MOBILE_VIEWPORT);
        page.clearLogs();
        await page.navigate(`${base}/s/${String(id)}`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.step[data-call-id="near-read"], .activity') !== null)`,
                )) === true,
            "recall tool card at the bottom",
            20_000,
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.getElementById("entry-${String(compactionId)}") !== null)`,
            ),
            false,
            "the compaction divider is not loaded yet",
        );

        const card = await expandAndInspectRecallToolCard("near-read");

        assert.deepEqual(card.chips, [`e#${String(originId)}· user`]);
        await page.evaluate(`
            const step = [...document.querySelectorAll(".step.open[data-call-id]")]
                .find((el) => el.dataset.callId === "near-read");

            step.querySelector(".recall-sources .evidence-chip").click();
        `);
        await waitForEntryInView(originId!, `jump to #entry-${String(originId)}`);
        assertNoPageErrors("recall chip jump past unloaded active rows");
    },
);

test("a single edit has one disclosure and its result remains a jump target", real, async () => {
    const id = await newSession(app);
    const call = fauxToolCall("edit", { path: "routes/distance.js" });
    const [, , result] = await appendTurns(app, id, [
        userTurn("Use kilometres at the cutoff."),
        assistantTurn([call]),
        toolResultTurn(call.id, "edit", "Updated", {
            details: { diff: "-1 if (m > 1000)\n+1 if (m >= 1000)" },
        }),
        assistantTurn("Updated the cutoff."),
    ]);

    await page.setViewport(MOBILE_VIEWPORT);
    await page.navigate(`${base}/s/${String(id)}`);
    const head = '.activity-head[aria-expanded="false"]';

    await tap(head);
    assert.ok(await page.waitFor({ selector: ".step.open .dv-row" }));
    await tap('.activity-head[aria-expanded="true"]');
    assert.ok(await page.waitFor({ selector: head }));
    await page.evaluate(
        `await (await import("/chat.js")).jumpToHistoricalEntry(${Number(result)})`,
    );
    assert.ok(await page.waitFor({ selector: ".step.open .step-copy" }));
});

test("showing an earlier prompt keeps its reply in place with reduced motion", real, async () => {
    const id = await newSession(app);

    // An odd number of rows puts a reply first in the 60-row window.
    const ids = await appendTurns(app, id, fillerTurns(181, "inspection"));
    const first = `#entry-${String(ids.at(-60))}`;

    await page.setViewport({ ...MOBILE_VIEWPORT, width: 320 });
    await page.navigate(`${base}/s/${String(id)}`);
    assert.ok(await page.waitFor({ selector: `.transcript > .divider + ${first}` }));
    const before = await inPage<number>(`
        (await import("/theme.js")).setPrefs({ motion: "reduced" });
        const frame = () => new Promise(requestAnimationFrame);
        const reply = document.querySelector(".transcript > .divider + .reply");
        document.querySelector(".scroller").scrollTop = 0;
        await document.fonts.ready;
        await frame();
        await frame();
        const before = reply.getBoundingClientRect().top;
        reply.previousElementSibling.querySelector("button").click();
        return JSON.stringify(before);
    `);

    assert.ok(await page.waitFor({ selector: `.user-row + ${first}` }));
    const after = await inPage<number>(`
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        return JSON.stringify(document.querySelector("${first}").getBoundingClientRect().top);
    `);

    assert.ok(Math.abs(after - before) <= 1, `the first reply moved ${after - before}px`);
});
