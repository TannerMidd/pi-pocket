// Unit, integration, auto-compaction, restart, and 3-arm comparison tests for compaction evidence citations and recall.
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, Cursor, EntryRecord } from "@earendil-works/pi-durable";
import {
    type CompactionEpochMarker,
    detectClippedSource,
    extractInlineSourceRefs,
    formatHistoryFooter,
    MAX_ANCHOR_EPOCHS,
    MAX_FOOTER_EPOCHS,
    MAX_REFS_PER_POINT,
    MAX_TOTAL_REFS_PER_SUMMARY,
    stripHistoryFooter,
    upsertCompactionAnchor,
    validateAndNormalizeSummary,
    type VerifiedSourceInfo,
} from "../src/server/compaction-evidence.ts";
import { CompactionAnchorsDoc, type CompactionEpochAnchor } from "../src/server/docs.ts";

const openApps: App[] = [];

after(async () => {
    for (const instance of openApps) {
        await instance.close();
    }

    cleanUp();
});

async function allRawEntries(app: App, id: ConversationId): Promise<EntryRecord[]> {
    const conversation = await app.conversation(id);
    const items: EntryRecord[] = [];
    let cursor: Cursor | undefined;

    do {
        const page = await conversation.entries({}, 200, cursor, context);

        items.push(...page.items);
        cursor = page.next;
    } while (cursor !== undefined);

    return items.reverse();
}

function entryText(entry: EntryRecord): string {
    if (entry.model === undefined) {
        return "";
    }

    const parts: string[] = [];

    for (const message of entry.model) {
        if (typeof message.content === "string") {
            parts.push(message.content);
            continue;
        }

        for (const block of message.content) {
            if (block.type === "text") {
                parts.push(block.text);
            }
        }
    }

    return parts.join("\n");
}

function activeTools(req: TranscriptContext): string[] {
    const tools = new Set<string>();

    for (const message of req.messages as {
        role: string;
        toolsAdded?: { name: string }[];
        toolsRemoved?: ({ name: string } | string)[];
    }[]) {
        if (message.role !== "system") {
            continue;
        }

        for (const tool of message.toolsRemoved ?? []) {
            tools.delete(typeof tool === "string" ? tool : tool.name);
        }

        for (const tool of message.toolsAdded ?? []) {
            tools.add(tool.name);
        }
    }

    return [...tools];
}

function isCompactionPrompt(req: TranscriptContext): boolean {
    return req.messages.some(
        (message) =>
            message.role === "system" &&
            typeof message.content === "string" &&
            message.content.includes("context summarization assistant"),
    );
}

function compactionUserPrompt(req: TranscriptContext): string {
    const user = req.messages.find((message) => message.role === "user");

    if (user === undefined) {
        return "";
    }

    if (typeof user.content === "string") {
        return user.content;
    }

    return user.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

async function compactAndWait(
    app: App,
    id: ConversationId,
    instructions?: string,
): Promise<EntryRecord> {
    const before = (await allRawEntries(app, id)).filter((entry) => entry.kind === "pi.compaction");

    await app.commands.compact(id, owner(app), instructions);
    await until(
        async () =>
            (await allRawEntries(app, id)).filter((entry) => entry.kind === "pi.compaction")
                .length > before.length,
        `compaction #${String(before.length + 1)}`,
        15_000,
    );

    const afterEntries = (await allRawEntries(app, id)).filter(
        (entry) => entry.kind === "pi.compaction",
    );

    return afterEntries.at(-1)!;
}

// ============================================================================
// 1. Unit tests for compaction-evidence.ts
// ============================================================================

test("validateAndNormalizeSummary handles valid, clipped, dedup, bounds, invalid, and legacy points", () => {
    const allowed = new Map<number, VerifiedSourceInfo>();

    for (let id = 1; id <= 80; id++) {
        allowed.set(id, {
            entryId: id,
            role: id % 3 === 0 ? "toolResult" : id % 2 === 0 ? "assistant" : "user",
            clipped: id === 12 || id === 24,
            ...(id === 12 || id === 24 ? { clipReason: "truncated before storage" } : {}),
        });
    }

    const input = [
        "## Goal",
        "- Migrate billing pipeline [src: e#12, e#34, e#12] and keep [docs](https://example.com).",
        "- Legacy unreferenced bullet stays intact without guessed refs.",
        "## Constraints & Preferences",
        "- Never drop prod tables [ref: e#5] [src: invalid] [src: e#999999].",
        "- Mixed valid and invalid [src: e#7, e#888888, e#24].",
        "- Too many refs on one point [src: e#1, e#2, e#3, e#4, e#6, e#8, e#9].",
        "- Empty/malformed brackets [src: not-an-id] [src: e#0] stay clean.",
    ].join("\n");

    const normalized = validateAndNormalizeSummary(input, allowed);

    assert.ok(
        normalized.summary.includes(
            "- Migrate billing pipeline [src: e#12 (clipped), e#34] and keep [docs](https://example.com).",
        ),
        normalized.summary,
    );
    assert.ok(
        normalized.summary.includes(
            "- Legacy unreferenced bullet stays intact without guessed refs.",
        ),
    );
    assert.ok(normalized.summary.includes("- Never drop prod tables [src: e#5]."));
    assert.ok(!normalized.summary.includes("[src: invalid]"));
    assert.ok(!normalized.summary.includes("999999"));
    assert.ok(!normalized.summary.includes("888888"));
    assert.ok(!normalized.summary.includes("not-an-id"));
    assert.ok(!normalized.summary.includes("e#0"));
    assert.ok(normalized.summary.includes("- Mixed valid and invalid [src: e#7, e#24 (clipped)]."));
    // Per-point cap: MAX_REFS_PER_POINT === 5.
    assert.ok(
        normalized.summary.includes("- Too many refs on one point [src: e#1, e#2, e#3, e#4, e#6]."),
        normalized.summary,
    );
    assert.ok(!normalized.summary.includes("e#8"));
    assert.ok(!normalized.summary.includes("e#9"));
    assert.equal(normalized.clippedRefCount, 2);
    assert.equal(normalized.validRefCount, 2 + 1 + 2 + MAX_REFS_PER_POINT);
    assert.ok(normalized.droppedRefCount >= 6);
    assert.equal(normalized.points.length, 4);
    assert.deepEqual(normalized.points[0], {
        section: "Goal",
        index: 0,
        sources: [12, 34],
        clipped: [12],
    });
    assert.deepEqual(
        extractInlineSourceRefs(normalized.summary),
        [12, 34, 5, 7, 24, 1, 2, 3, 4, 6],
    );

    // Per-summary total cap (MAX_TOTAL_REFS_PER_SUMMARY = 60).
    const manyLines = Array.from(
        { length: 70 },
        (_, index) => `- Point ${String(index + 1)} [src: e#${String(index + 1)}]`,
    ).join("\n");
    const capped = validateAndNormalizeSummary(manyLines, allowed);

    assert.equal(capped.validRefCount, MAX_TOTAL_REFS_PER_SUMMARY);
    assert.equal(capped.droppedRefCount, 10);
    assert.ok(capped.summary.includes("[src: e#60]"));
    assert.ok(!capped.summary.includes("[src: e#61]"));
});

test("stripHistoryFooter and formatHistoryFooter are idempotent and O(1)-bounded across 30 compactions", () => {
    const baseSummary = "## Goal\n- Ship feature [src: e#4]\n\n## Next Steps\n1. Run tests";
    const epochs: CompactionEpochMarker[] = [];
    let current = baseSummary;
    let footerAt10 = "";
    let footerAt30 = "";

    for (let i = 1; i <= 30; i++) {
        const footer = formatHistoryFooter({
            epochs,
            currentSpanMin: i * 10,
            currentSpanMax: i * 10 + 9,
            citedCount: 4,
            clippedCount: 1,
        });

        current = `${stripHistoryFooter(current)}${footer}`;

        if (i === 10) {
            footerAt10 = footer;
        }

        if (i === 30) {
            footerAt30 = footer;
        }

        // Idempotent stripping on bare and <summary>-wrapped payloads.
        assert.equal(stripHistoryFooter(current), baseSummary);
        assert.equal(stripHistoryFooter(stripHistoryFooter(current)), baseSummary);

        const wrapped = `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${current}\n</summary>`;

        assert.equal(
            stripHistoryFooter(wrapped),
            `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${baseSummary}\n</summary>`,
        );

        epochs.push({ compactionId: i * 100, firstKept: i * 10 + 5, at: 1_700_000_000_000 + i });
    }

    // After 30 compactions (29 prior epochs in the 30th call -> 29 - 6 = 23 earlier; next call with 30 prior -> +24 earlier).
    const footer31 = formatHistoryFooter({
        epochs,
        currentSpanMin: 310,
        currentSpanMax: 319,
        citedCount: 4,
        clippedCount: 0,
    });

    assert.ok(footer31.includes(`(+${String(30 - MAX_FOOTER_EPOCHS)} earlier)`), footer31);
    assert.ok(footer31.includes("(+24 earlier)"), footer31);
    assert.ok(footer31.includes("31 compactions"), footer31);
    assert.ok(footerAt30.includes("30 compactions"), footerAt30);
    // O(1) bounded footer growth: compaction 30 footer is roughly the same length as compaction 10 footer.
    assert.ok(
        Math.abs(footerAt30.length - footerAt10.length) < 40,
        `${footerAt10}\nvs\n${footerAt30}`,
    );
});

test("upsertCompactionAnchor enforces retry idempotency, pre-reset pruning, and MAX_ANCHOR_EPOCHS cap", () => {
    const mk = (taskId: number, tail: number, sourceCount = 2): CompactionEpochAnchor => ({
        taskId,
        firstKept: tail,
        tail,
        spanMin: Math.max(1, tail - 5),
        spanMax: tail - 1,
        sourceCount,
        points: [{ section: "Goal", index: 0, sources: [Math.max(1, tail - 2)] }],
        at: 1_700_000_000_000 + taskId,
    });

    // Retry idempotency by taskId.
    let epochs = upsertCompactionAnchor([], mk(10, 20, 2), 0);

    epochs = upsertCompactionAnchor(epochs, mk(10, 20, 5), 0);
    assert.equal(epochs.length, 1);
    assert.equal(epochs[0]!.sourceCount, 5);

    // Pre-reset pruning: drop epochs with tail < minEntryId.
    epochs = upsertCompactionAnchor(epochs, mk(11, 40), 0);
    epochs = upsertCompactionAnchor(epochs, mk(12, 60), 35);
    assert.deepEqual(
        epochs.map((epoch) => epoch.taskId),
        [11, 12],
    );

    // Incoming anchor below minEntryId is ignored.
    const afterStale = upsertCompactionAnchor(epochs, mk(13, 30), 35);

    assert.deepEqual(
        afterStale.map((epoch) => epoch.taskId),
        [11, 12],
    );

    // Cap at MAX_ANCHOR_EPOCHS (64).
    let capped: CompactionEpochAnchor[] = [];

    for (let i = 1; i <= MAX_ANCHOR_EPOCHS + 16; i++) {
        capped = upsertCompactionAnchor(capped, mk(100 + i, i * 10), 0);
    }

    assert.equal(capped.length, MAX_ANCHOR_EPOCHS);
    assert.equal(capped[0]!.taskId, 117);
    assert.equal(capped.at(-1)!.taskId, 100 + MAX_ANCHOR_EPOCHS + 16);
});

test("detectClippedSource identifies pre-storage clipping without false positives on normal prose", () => {
    const dummy = (kind: string, text: string, data?: unknown): EntryRecord =>
        ({
            id: 1,
            conversationId: 1,
            kind,
            data,
            model: [{ role: "user", content: [{ type: "text", text }], timestamp: 1 }],
        }) as unknown as EntryRecord;

    assert.equal(detectClippedSource(dummy("pocket.shell", "ok", { clipped: true })).clipped, true);
    assert.equal(
        detectClippedSource(dummy("pi.tool-result", "line 1\nFull output: /tmp/out.txt")).clipped,
        true,
    );
    assert.equal(
        detectClippedSource(dummy("pi.tool-result", "Showing lines 1-50 of 400\nfoo")).clipped,
        true,
    );
    assert.equal(
        detectClippedSource(dummy("pi.tool-result", "... (120 more lines)")).clipped,
        true,
    );
    assert.equal(
        detectClippedSource(
            dummy("pi.user", '<file name="a.ts">\n(the rest of the file is left out)\n</file>'),
        ).clipped,
        true,
    );
    assert.equal(
        detectClippedSource(
            dummy(
                "pi.user",
                "[subagent a] ... middle characters omitted: open the subagent transcript",
            ),
        ).clipped,
        true,
    );
    assert.equal(
        detectClippedSource(
            dummy(
                "pi.user",
                "Please refactor the retry loop in src/server/worker.ts so errors preserve context.",
            ),
        ).clipped,
        false,
    );
});

// ============================================================================
// 2. Real 12+ successive compaction integration fixture + Restart persistence
// ============================================================================

test("12 successive compactions preserve original citations, handle errors/clipping/invalid refs, avoid recursion, and survive restart", async () => {
    const dataDir = join(root, "compaction-12-integration");
    const observedTools: string[][] = [];
    const compactionPrompts: string[] = [];
    let compactionIndex = 0;

    // Shared ids discovered dynamically after seeding.
    const seededIds: {
        reworded?: number;
        pairA?: number;
        pairB?: number;
        earlyPlan?: number;
        correction?: number;
        localTest?: number;
        hostedCi?: number;
        failedBash?: number;
        clippedTool?: number;
        omittedLong?: number;
        foreignNonExistent?: number;
        recallResultEntry?: number;
        recallAssistantEntry?: number;
    } = {};

    const observedCompactionEntryIds: number[] = [];

    const makeProvider = () => {
        const faux = fauxProvider({
            tokensPerSecond: 100_000,
            models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
        });

        const route = (req: TranscriptContext) => {
            if (isCompactionPrompt(req)) {
                compactionIndex++;
                const promptText = compactionUserPrompt(req);

                compactionPrompts.push(promptText);

                // Parse e#id values directly from the server-submitted prompt (never from outer closures!):
                // Round 1 parses `[User e#id]: ...` and `[Tool result e#id ...]`; rounds 2..12 parse carried
                // `[src: e#...]` markers out of `[Earlier summary]`.
                const parseFromPrompt = (pattern: RegExp, label: string): number => {
                    const match = pattern.exec(promptText);

                    if (match === null) {
                        throw new Error(
                            `Expected ${label} in compaction round ${String(compactionIndex)} prompt`,
                        );
                    }

                    return Number(match[1]);
                };

                let rewordedId: number;
                let pairAId: number;
                let pairBId: number;
                let earlyPlanId: number;
                let correctionId: number;
                let localTestId: number;
                let hostedCiId: number;
                let clippedToolId: number;

                if (compactionIndex === 1) {
                    rewordedId = parseFromPrompt(
                        /\[User e#(\d+)\]:[^\n]*REWORDED_ORIGIN_FACT/,
                        "REWORDED_ORIGIN_FACT",
                    );
                    pairAId = parseFromPrompt(
                        /\[User e#(\d+)\]:[^\n]*PAIR_SOURCE_A/,
                        "PAIR_SOURCE_A",
                    );
                    pairBId = parseFromPrompt(
                        /\[User e#(\d+)\]:[^\n]*PAIR_SOURCE_B/,
                        "PAIR_SOURCE_B",
                    );
                    earlyPlanId = parseFromPrompt(
                        /\[User e#(\d+)\]:[^\n]*EARLY_PLAN_TOKEN/,
                        "EARLY_PLAN_TOKEN",
                    );
                    correctionId = parseFromPrompt(
                        /\[User e#(\d+)\]:[^\n]*CORRECTION_TOKEN/,
                        "CORRECTION_TOKEN",
                    );
                    localTestId = parseFromPrompt(
                        /\[User e#(\d+)\]:[^\n]*LOCAL_TEST_TOKEN/,
                        "LOCAL_TEST_TOKEN",
                    );
                    hostedCiId = parseFromPrompt(
                        /\[User e#(\d+)\]:[^\n]*HOSTED_CI_TOKEN/,
                        "HOSTED_CI_TOKEN",
                    );
                    clippedToolId = parseFromPrompt(
                        /\[Tool result e#(\d+) \(bash, ok\)\]:[\s\S]*?Full output:/,
                        "CLIPPED_BASH toolResult",
                    );
                } else {
                    const earlierBlock =
                        /\[Earlier summary\]:[\s\S]*?(?=\n\n\[(?:User|Assistant|Tool|Recalled)|<\/conversation>)/.exec(
                            promptText,
                        )?.[0] ?? "";

                    const parseCarried = (pattern: RegExp, label: string): number => {
                        const match = pattern.exec(earlierBlock);

                        if (match === null) {
                            throw new Error(
                                `Expected carried ${label} in [Earlier summary] on round ${String(compactionIndex)}`,
                            );
                        }

                        return Number(match[1]);
                    };

                    rewordedId = parseCarried(
                        /keep billing idempotent \[src: e#(\d+)\]/,
                        "rewordedId",
                    );
                    const pairMatch =
                        /Combined decision from two turns \[src: e#(\d+), e#(\d+)\]/.exec(
                            earlierBlock,
                        );

                    if (pairMatch === null) {
                        throw new Error(
                            `Expected carried pair refs in [Earlier summary] on round ${String(compactionIndex)}`,
                        );
                    }

                    pairAId = Number(pairMatch[1]);
                    pairBId = Number(pairMatch[2]);

                    const planMatch =
                        /Early plan superseded by later correction \[src: e#(\d+), e#(\d+)\]/.exec(
                            earlierBlock,
                        );

                    if (planMatch === null) {
                        throw new Error(
                            `Expected carried plan/correction refs in [Earlier summary] on round ${String(compactionIndex)}`,
                        );
                    }

                    earlyPlanId = Number(planMatch[1]);
                    correctionId = Number(planMatch[2]);
                    localTestId = parseCarried(
                        /Local commit verified \[src: e#(\d+)\]/,
                        "localTestId",
                    );
                    hostedCiId = parseCarried(
                        /Hosted CI failure observed after push \[src: e#(\d+)\]/,
                        "hostedCiId",
                    );
                    clippedToolId = parseCarried(
                        /Command output was large and truncated \[src: e#(\d+) \(clipped\)\]/,
                        "clippedToolId",
                    );
                }

                const badCompactionRef = observedCompactionEntryIds[0] ?? 999_991;
                const recallResRef = seededIds.recallResultEntry ?? 999_992;
                const recallAsstRef = seededIds.recallAssistantEntry ?? 999_993;
                const foreignRef = seededIds.foreignNonExistent ?? 999_999;

                const lines = [
                    "## Goal",
                    `- Reworded invariant v${String(compactionIndex)}: keep billing idempotent [src: e#${String(rewordedId)}]`,
                    `- Combined decision from two turns [src: e#${String(pairAId)}, e#${String(pairBId)}]`,
                    "- Legacy unreferenced note with no citation stays intact.",
                    "## Constraints & Preferences",
                    `- Early plan superseded by later correction [src: e#${String(earlyPlanId)}, e#${String(correctionId)}]`,
                    "## Progress",
                    "### Done",
                    `- [x] Local commit verified [src: e#${String(localTestId)}]`,
                    `- [x] Hosted CI failure observed after push [src: e#${String(hostedCiId)}]`,
                    "### Blocked",
                    `- Command output was large and truncated [src: e#${String(clippedToolId)}]`,
                    "## Critical Context",
                    // Intentionally emit fabricated, foreign, compaction-summary, recall-result, and malformed refs.
                    `- Fabricated ref should be stripped [src: e#999998] [src: e#${String(foreignRef)}] [src: invalid-syntax].`,
                    `- Compaction summary ref must never survive [src: e#${String(badCompactionRef)}].`,
                    `- Recall entries must never be citable [src: e#${String(recallResRef)}, e#${String(recallAsstRef)}].`,
                ];

                return fauxAssistantMessage([fauxText(lines.join("\n"))]);
            }

            observedTools.push(activeTools(req));
            const last = lastText(req as never);

            if (last.role === "user" && last.text.includes("RUN_FAILING_BASH")) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("bash", {
                            command: "echo 'ERR_CODE_42_EXACT_LINE' >&2; exit 1",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (last.role === "user" && last.text.includes("RUN_CLIPPED_BASH")) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("bash", {
                            command: "echo 'CLIPPED_HEAD_TOKEN'; seq 1 2500",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (last.role === "user" && last.text.includes("RECALL_ERROR_AND_OMITTED")) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("transcript_search", {
                            query: "ERR_CODE_42_EXACT_LINE",
                            role: "toolResult",
                        }),
                        fauxToolCall("transcript_search", {
                            query: "OMITTED_CANARY_ZETA",
                            role: "user",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (last.role === "user" && last.text.includes("RESTART_RECALL_CHECK")) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("transcript_read", {
                            entryId: seededIds.reworded!,
                            before: 1,
                            after: 1,
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (last.role === "toolResult") {
                return fauxAssistantMessage([fauxText("tool-done")]);
            }

            return fauxAssistantMessage([fauxText(`ack: ${last.text.slice(0, 60)}`)]);
        };

        faux.setResponses(Array.from({ length: 500 }, () => route));

        return faux;
    };

    const app = await openApp(makeProvider() as never, dataDir);

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), "transcript-recall.ts", true);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 20 } });

    // Create a sibling session in the same workspace so we also have a foreign session id/entry.
    const siblingId = await newSession(app, work);

    await say(app, siblingId, "SIBLING_PRIVATE_FACT_NEVER_VISIBLE");

    const id = await newSession(app, work);

    // Seed all required scenarios as real committed entries.
    await say(app, id, "REWORDED_ORIGIN_FACT: Keep billing webhooks strictly idempotent.");
    await say(app, id, "PAIR_SOURCE_A: Use exponential backoff with jitter.");
    await say(app, id, "PAIR_SOURCE_B: Cap retries at 5 attempts.");
    await say(app, id, "EARLY_PLAN_TOKEN: Initially deploy directly to us-east-1 without canary.");
    await say(app, id, "CORRECTION_TOKEN: Revoke direct deploy; require canary rollout first.");
    await say(app, id, "LOCAL_TEST_TOKEN: Locally tested commit abc1234 passed unit tests.");
    await say(app, id, "HOSTED_CI_TOKEN: Pushed commit abc1234 failed hosted CI lint job.");
    await say(app, id, "RUN_FAILING_BASH");
    await say(app, id, "RUN_CLIPPED_BASH");
    await say(
        app,
        id,
        `OMITTED_CANARY_ZETA: Detailed migration checklist.\n${"STEP_LINE_DETAIL ".repeat(320)}END_OF_LONG_OMITTED_ENTRY`,
    );

    const seeded = await allRawEntries(app, id);

    const findUserId = (needle: string): number => {
        const found = seeded.find(
            (entry) => entry.kind === "pi.user" && entryText(entry).includes(needle),
        );

        assert.ok(found !== undefined, `missing user entry for ${needle}`);

        return Number(found.id);
    };

    const findToolResultId = (needle: string): number => {
        const found = seeded.find(
            (entry) => entry.kind === "pi.tool-result" && entryText(entry).includes(needle),
        );

        assert.ok(found !== undefined, `missing toolResult entry for ${needle}`);

        return Number(found.id);
    };

    seededIds.reworded = findUserId("REWORDED_ORIGIN_FACT");
    seededIds.pairA = findUserId("PAIR_SOURCE_A");
    seededIds.pairB = findUserId("PAIR_SOURCE_B");
    seededIds.earlyPlan = findUserId("EARLY_PLAN_TOKEN");
    seededIds.correction = findUserId("CORRECTION_TOKEN");
    seededIds.localTest = findUserId("LOCAL_TEST_TOKEN");
    seededIds.hostedCi = findUserId("HOSTED_CI_TOKEN");
    seededIds.failedBash = findToolResultId("ERR_CODE_42_EXACT_LINE");
    seededIds.clippedTool = findToolResultId("2500");
    seededIds.omittedLong = findUserId("OMITTED_CANARY_ZETA");
    seededIds.foreignNonExistent = 777_777;

    // Confirm the bash clipped entry actually carries a pre-storage truncation marker.
    const clippedEntry = seeded.find((entry) => Number(entry.id) === seededIds.clippedTool)!;

    assert.equal(
        detectClippedSource(clippedEntry).clipped,
        true,
        `expected clipped bash output, got: ${entryText(clippedEntry).slice(-300)}`,
    );

    // Run 12 successive compactions (with a recall turn between compaction 2 and 3 to test non-recursion).
    for (let round = 1; round <= 12; round++) {
        await say(app, id, `Round ${String(round)} work update ${"detail ".repeat(35)}`);

        if (round === 2) {
            // Invoke transcript_search during a real turn so compaction #3 sees recall entries.
            await say(app, id, "RECALL_ERROR_AND_OMITTED");
            const afterRecall = await allRawEntries(app, id);
            const recallResult = afterRecall.find(
                (entry) =>
                    entry.kind === "pi.tool-result" &&
                    entry.model?.some(
                        (message) =>
                            message.role === "toolResult" &&
                            message.toolName === "transcript_search",
                    ),
            );
            const recallAssistant = afterRecall.find(
                (entry) =>
                    entry.kind === "pi.assistant" &&
                    entry.model?.some(
                        (message) =>
                            message.role === "assistant" &&
                            message.content.some(
                                (block) =>
                                    block.type === "toolCall" && block.name === "transcript_search",
                            ),
                    ),
            );

            assert.ok(recallResult !== undefined, "expected transcript_search toolResult entry");
            assert.ok(recallAssistant !== undefined, "expected transcript_search assistant entry");
            seededIds.recallResultEntry = Number(recallResult.id);
            seededIds.recallAssistantEntry = Number(recallAssistant.id);
        }

        const compEntry = await compactAndWait(app, id);
        const compId = Number(compEntry.id);

        observedCompactionEntryIds.push(compId);

        if (round === 1 || round === 10 || round === 12) {
            const summaryText = entryText(compEntry);
            const anchors = await app.harness.snapshot(CompactionAnchorsDoc, id, context);

            // Original reworded source survives with ORIGINAL e#id.
            assert.ok(
                summaryText.includes(`[src: e#${String(seededIds.reworded)}]`),
                `round ${String(round)} missing reworded origin ref:\n${summaryText}`,
            );
            // Two sources for one point preserved.
            assert.ok(
                summaryText.includes(
                    `[src: e#${String(seededIds.pairA)}, e#${String(seededIds.pairB)}]`,
                ),
                `round ${String(round)} missing paired refs`,
            );
            // Early plan + later correction both traceable.
            assert.ok(
                summaryText.includes(
                    `[src: e#${String(seededIds.earlyPlan)}, e#${String(seededIds.correction)}]`,
                ),
            );
            // Local test vs hosted CI distinct & preserved.
            assert.ok(summaryText.includes(`[src: e#${String(seededIds.localTest)}]`));
            assert.ok(summaryText.includes(`[src: e#${String(seededIds.hostedCi)}]`));
            // Clipped tool result explicitly marked (clipped).
            assert.ok(
                summaryText.includes(`[src: e#${String(seededIds.clippedTool)} (clipped)]`),
                `round ${String(round)} missing clipped badge:\n${summaryText}`,
            );
            // Legacy unreferenced bullet untouched.
            assert.ok(
                summaryText.includes("Legacy unreferenced note with no citation stays intact."),
            );
            // Fabricated, malformed, compaction, and recall refs all stripped cleanly.
            assert.ok(!summaryText.includes("999998"));
            assert.ok(!summaryText.includes(String(seededIds.foreignNonExistent)));
            assert.ok(!summaryText.includes("invalid-syntax"));
            assert.ok(summaryText.includes("_History index:"));

            const inlineRefs = extractInlineSourceRefs(summaryText);

            for (const priorCompId of observedCompactionEntryIds) {
                assert.ok(
                    !inlineRefs.includes(priorCompId),
                    `round ${String(round)} leaked pi.compaction id e#${String(priorCompId)}`,
                );
            }

            if (seededIds.recallResultEntry !== undefined) {
                assert.ok(!inlineRefs.includes(seededIds.recallResultEntry));
            }

            if (seededIds.recallAssistantEntry !== undefined) {
                assert.ok(!inlineRefs.includes(seededIds.recallAssistantEntry));
            }

            // Anchors doc records original refs and zero compaction/recall/invalid IDs.
            assert.ok(anchors !== undefined && anchors.epochs.length >= round);
            const latestAnchor = anchors.epochs.at(-1)!;
            const anchorSources = latestAnchor.points.flatMap((point) => point.sources);

            assert.ok(anchorSources.includes(seededIds.reworded));
            assert.ok(anchorSources.includes(seededIds.pairA));
            assert.ok(anchorSources.includes(seededIds.pairB));
            assert.ok(
                latestAnchor.points.some((point) =>
                    point.clipped?.includes(seededIds.clippedTool!),
                ),
            );

            for (const priorCompId of observedCompactionEntryIds) {
                assert.ok(!anchorSources.includes(priorCompId));
            }

            if (round === 10 || round === 12) {
                assert.ok(
                    summaryText.includes(`(+${String(round - 1 - MAX_FOOTER_EPOCHS)} earlier)`),
                    `round ${String(round)} footer should fold earlier epochs:\n${summaryText}`,
                );
            }
        }
    }

    // Verify compaction prompt for round 3 labeled recall excerpt as non-primary and gave no e#id to recall entries.
    const recallPrompt = compactionPrompts.find((prompt) =>
        prompt.includes(
            "[Recalled history excerpt (not a primary source; cite original e#id only)]",
        ),
    );

    assert.ok(recallPrompt !== undefined, "expected recall excerpt marker in compaction prompt");
    assert.ok(
        !recallPrompt.includes(`e#${String(seededIds.recallResultEntry!)}`),
        "recall toolResult must not be labeled with citable e#id",
    );
    assert.ok(
        !recallPrompt.includes(`e#${String(seededIds.recallAssistantEntry!)}`),
        "recall-only assistant call must not be labeled with citable e#id",
    );

    // Recover failed bash command exact error line via transcript_search + transcript_read.
    const errSearch = await app.transcriptRecall.search(id, {
        query: "ERR_CODE_42_EXACT_LINE",
        role: "toolResult",
    });

    assert.equal(errSearch.details.totalHits, 1);
    assert.equal(errSearch.details.hits[0]!.entryId, seededIds.failedBash);

    const errRead = await app.transcriptRecall.read(id, {
        entryId: seededIds.failedBash,
        before: 0,
        after: 0,
    });

    assert.ok(errRead.text.includes("ERR_CODE_42_EXACT_LINE"));

    // Clipped tool result shows clipped: true on transcript_read.
    const clippedRead = await app.transcriptRecall.read(id, {
        entryId: seededIds.clippedTool,
        before: 0,
        after: 0,
    });

    assert.equal(clippedRead.details.entries[0]!.clipped, true);
    assert.ok(clippedRead.text.includes("clipped=true"));

    // Omitted fact recovered via transcript_search and paged via offset/nextOffset on transcript_read.
    const omittedSearch = await app.transcriptRecall.search(id, {
        query: "OMITTED_CANARY_ZETA",
        role: "user",
    });

    assert.equal(omittedSearch.details.totalHits, 1);
    assert.equal(omittedSearch.details.hits[0]!.entryId, seededIds.omittedLong);

    const page1 = await app.transcriptRecall.read(id, {
        entryId: seededIds.omittedLong,
        before: 0,
        after: 0,
        maxChars: 800,
    });

    assert.equal(page1.details.hasMore, true);
    assert.ok(typeof page1.details.nextOffset === "number" && page1.details.nextOffset > 0);
    assert.ok(page1.text.includes("OMITTED_CANARY_ZETA"));

    let cursorOffset: number | undefined = page1.details.nextOffset;
    let combined = page1.text;

    while (cursorOffset !== undefined) {
        const nextPage = await app.transcriptRecall.read(
            id,
            {
                entryId: seededIds.omittedLong,
                before: 0,
                after: 0,
                offset: cursorOffset,
                maxChars: 2_500,
            },
            { turnKey: `paging-${String(cursorOffset)}` },
        );

        combined += nextPage.text;
        cursorOffset = nextPage.details.nextOffset;
    }

    assert.ok(combined.includes("END_OF_LONG_OMITTED_ENTRY"));

    // No recursive recall: searching for historical-transcript-evidence wrapper never matches recall tool outputs.
    const recursiveSearch = await app.transcriptRecall.search(id, {
        query: "archived_non_authoritative",
        role: "all",
    });

    assert.equal(recursiveSearch.details.totalHits, 0);

    // Close and reopen PocketApp on the exact same dataDir (real restart persistence!).
    await app.close();
    openApps.pop();

    observedTools.length = 0;
    const restarted = await openApp(makeProvider() as never, dataDir);

    openApps.push(restarted);
    assert.equal(restarted.transcriptRecall.enabled(), true);

    await say(restarted, id, "RESTART_RECALL_CHECK");

    // Restored parent session still sees transcript_search and transcript_read in its real model tools list.
    assert.ok(observedTools.length >= 2);
    assert.ok(observedTools[0]!.includes("transcript_search"));
    assert.ok(observedTools[0]!.includes("transcript_read"));

    // Verify the post-restart tool call reopened the pre-compaction/pre-restart entry and adjacent visible turn
    // without leaking the sibling session.
    const postRestartEntries = await allRawEntries(restarted, id);
    const readToolResult = postRestartEntries.findLast(
        (entry) =>
            entry.kind === "pi.tool-result" &&
            entry.model?.some(
                (message) =>
                    message.role === "toolResult" && message.toolName === "transcript_read",
            ),
    );

    assert.ok(readToolResult !== undefined, "expected post-restart transcript_read toolResult");
    const readOutput = entryText(readToolResult);

    assert.ok(readOutput.includes("REWORDED_ORIGIN_FACT"));
    assert.ok(readOutput.includes(`--- e#${String(seededIds.reworded)} [target] ---`));
    assert.ok(!readOutput.includes("SIBLING_PRIVATE_FACT_NEVER_VISIBLE"));
});

// ============================================================================
// 3. Automatic threshold compaction path test (proving shared pipeline)
// ============================================================================

test("automatic threshold compaction shares the SessionCompaction citation pipeline", async () => {
    const dataDir = join(root, "compaction-auto-threshold");
    const sawLabeledPrompt: string[] = [];
    let autoAnchorEntryId: number | undefined;

    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 32_768 }],
    });

    faux.setResponses(
        Array.from({ length: 80 }, () => (req) => {
            if (isCompactionPrompt(req)) {
                const prompt = compactionUserPrompt(req);

                sawLabeledPrompt.push(prompt);
                const match = /\[User e#(\d+)\]:[^\n]*AUTO_COMPACT_ORIGIN_FACT/.exec(prompt);
                const refId = match !== null ? Number(match[1]) : autoAnchorEntryId;

                return fauxAssistantMessage([
                    fauxText(
                        `## Goal\n- Auto-compacted fact preserved [src: e#${String(refId ?? 1)}]\n## Next Steps\n1. Continue`,
                    ),
                ]);
            }

            return fauxAssistantMessage([
                fauxText(`ok: ${String(lastText(req as never).text.length)}`),
            ]);
        }),
    );

    const app = await openApp(faux as never, dataDir);

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), "transcript-recall.ts", true);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 50 } });

    const id = await newSession(app, work);

    await say(app, id, `AUTO_COMPACT_ORIGIN_FACT ${"alpha ".repeat(5_000)}`);
    const initial = await allRawEntries(app, id);

    autoAnchorEntryId = Number(
        initial.find(
            (entry) =>
                entry.kind === "pi.user" && entryText(entry).includes("AUTO_COMPACT_ORIGIN_FACT"),
        )!.id,
    );

    for (const label of ["second", "third", "fourth", "fifth", "sixth"]) {
        await say(app, id, `${label} bulk turn `.repeat(5_000));
    }

    await until(
        async () => (await allRawEntries(app, id)).some((entry) => entry.kind === "pi.compaction"),
        "automatic threshold compaction",
        20_000,
    );

    assert.ok(sawLabeledPrompt.length >= 1, "expected auto-compaction request");
    assert.ok(
        sawLabeledPrompt[0]!.includes(`[User e#${String(autoAnchorEntryId)}]`),
        "auto-compaction must receive labeled [User e#id] source entries",
    );

    const compEntry = (await allRawEntries(app, id)).find(
        (entry) => entry.kind === "pi.compaction",
    )!;
    const summaryText = entryText(compEntry);

    assert.ok(summaryText.includes(`[src: e#${String(autoAnchorEntryId)}]`), summaryText);
    assert.ok(summaryText.includes("_History index:"), summaryText);

    const anchors = await app.harness.snapshot(CompactionAnchorsDoc, id, context);

    assert.ok(anchors !== undefined && anchors.epochs.length >= 1);
    assert.ok(
        anchors.epochs.at(-1)!.points.some((point) => point.sources.includes(autoAnchorEntryId!)),
    );
});

// ============================================================================
// 4. Scripted 15-compaction 3-Arm Mechanics Comparison Harness
//    NOTE: Scripted mechanics proof using deterministic fauxProvider responses,
//    NOT measured live-LLM behavior.
// ============================================================================

test("scripted 15-compaction 3-arm mechanics comparison (Arm 0 vs Arm 1a vs Arm 1b; scripted proof, not live-LLM eval)", async () => {
    type ArmResult = {
        arm: string;
        toolsOfferedOnContinue: string[];
        continueContextText: string;
        hasInlineCitationOnContinue: boolean;
        hasHistoryFooterOnContinue: boolean;
        hasEarlierFoldOnContinue: boolean;
        reopenedOriginalDirectly: boolean;
        recoveredOmittedViaSearch: boolean;
        originalEntryId: number;
    };

    const runArm = async (
        arm: "arm0-status-quo" | "arm1a-tools-only" | "arm1b-citations-and-tools",
    ): Promise<ArmResult> => {
        const dataDir = join(root, `mechanics-${arm}`);
        let originId = 0;
        let roundNum = 0;
        let continueTools: string[] = [];
        let continueContextText = "";
        let directReadText = "";
        let searchReadText = "";

        const faux = fauxProvider({
            tokensPerSecond: 100_000,
            models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
        });

        faux.setResponses(
            Array.from({ length: 400 }, () => (req) => {
                if (isCompactionPrompt(req)) {
                    roundNum++;
                    const prompt = compactionUserPrompt(req);
                    const hasCitationInstructions = prompt.includes("Source citations:");

                    if (hasCitationInstructions) {
                        // Parse the original entry ID directly from the submitted prompt (round 1) or
                        // from the carried `[src: e#id]` inside `[Earlier summary]` (rounds 2..15).
                        const parsed =
                            roundNum === 1
                                ? /\[User e#(\d+)\]:[^\n]*ORIGINAL_API_WORDING_EXACT/.exec(prompt)
                                : /\[Earlier summary\]:[\s\S]*?preserve strict API compatibility \[src: e#(\d+)\]/.exec(
                                      prompt,
                                  );

                        if (parsed === null) {
                            throw new Error(
                                `Expected prompt-carried origin ID on arm1b round ${String(roundNum)}`,
                            );
                        }

                        return fauxAssistantMessage([
                            fauxText(
                                `## Goal\n- Reworded constraint round ${String(roundNum)}: preserve strict API compatibility [src: e#${parsed[1]!}]\n## Next Steps\n1. Continue`,
                            ),
                        ]);
                    }

                    return fauxAssistantMessage([
                        fauxText(
                            `## Goal\n- Reworded constraint round ${String(roundNum)}: preserve strict API compatibility\n## Next Steps\n1. Continue`,
                        ),
                    ]);
                }

                const last = lastText(req as never);
                const toolNames = activeTools(req);

                if (last.role === "user" && last.text === "continue") {
                    continueTools = toolNames;
                    continueContextText = JSON.stringify(
                        req.messages.filter((message) => message.role !== "system"),
                    );

                    // Arm 1b can directly reopen the cited [src: e#<id>] present in active context without searching.
                    const cited = /\[src:\s*e#(\d+)\]/.exec(continueContextText);

                    if (cited !== null && toolNames.includes("transcript_read")) {
                        return fauxAssistantMessage(
                            [
                                fauxToolCall("transcript_read", {
                                    entryId: Number(cited[1]),
                                    before: 0,
                                    after: 0,
                                }),
                            ],
                            { stopReason: "toolUse" },
                        );
                    }

                    // Arm 1a has recall tools (no citations), so it searches for the omitted detail.
                    if (toolNames.includes("transcript_search")) {
                        return fauxAssistantMessage(
                            [
                                fauxToolCall("transcript_search", {
                                    query: "OMITTED_SLA_NUMBER_9995",
                                    role: "user",
                                }),
                            ],
                            { stopReason: "toolUse" },
                        );
                    }

                    return fauxAssistantMessage([fauxText("continuing without recall")]);
                }

                if (last.role === "toolResult") {
                    if (last.text.includes("ORIGINAL_API_WORDING_EXACT")) {
                        directReadText = last.text;
                    }

                    if (last.text.includes("OMITTED_SLA_NUMBER_9995")) {
                        searchReadText = last.text;
                    }

                    return fauxAssistantMessage([fauxText("recovered")]);
                }

                return fauxAssistantMessage([fauxText("ok")]);
            }),
        );

        const app = await openApp(faux as never, dataDir);

        openApps.push(app);
        app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 20 } });

        if (arm === "arm1a-tools-only") {
            await app.setExtensionEnabled(owner(app), "transcript-recall.ts", true);
            app.setExtensionSettings(owner(app), "transcript-recall", {
                compactionCitations: false,
            });
        } else if (arm === "arm1b-citations-and-tools") {
            await app.setExtensionEnabled(owner(app), "transcript-recall.ts", true);
            app.setExtensionSettings(owner(app), "transcript-recall", {
                compactionCitations: true,
            });
        }

        const id = await newSession(app, work);

        await say(
            app,
            id,
            "ORIGINAL_API_WORDING_EXACT: Keep /v1/charges backwards compatible. OMITTED_SLA_NUMBER_9995.",
        );
        const seeded = await allRawEntries(app, id);

        originId = Number(
            seeded.find(
                (entry) =>
                    entry.kind === "pi.user" &&
                    entryText(entry).includes("ORIGINAL_API_WORDING_EXACT"),
            )!.id,
        );

        for (let i = 1; i <= 15; i++) {
            await say(app, id, `Work batch ${String(i)} ${"payload ".repeat(30)}`);
            await compactAndWait(app, id);
        }

        // Uncued "continue" prompt after 15 compactions.
        await say(app, id, "continue");

        return {
            arm,
            toolsOfferedOnContinue: continueTools,
            continueContextText,
            hasInlineCitationOnContinue: continueContextText.includes(
                `[src: e#${String(originId)}]`,
            ),
            hasHistoryFooterOnContinue: continueContextText.includes("_History index:"),
            hasEarlierFoldOnContinue: continueContextText.includes(
                `(+${String(14 - MAX_FOOTER_EPOCHS)} earlier)`,
            ),
            reopenedOriginalDirectly: directReadText.includes("ORIGINAL_API_WORDING_EXACT"),
            recoveredOmittedViaSearch: searchReadText.includes("OMITTED_SLA_NUMBER_9995"),
            originalEntryId: originId,
        };
    };

    const arm0 = await runArm("arm0-status-quo");
    const arm1a = await runArm("arm1a-tools-only");
    const arm1b = await runArm("arm1b-citations-and-tools");

    // Arm 0 (Status Quo): no recall tools, no citations, no footer, omitted detail absent.
    assert.ok(!arm0.toolsOfferedOnContinue.includes("transcript_search"));
    assert.ok(!arm0.toolsOfferedOnContinue.includes("transcript_read"));
    assert.equal(arm0.hasInlineCitationOnContinue, false);
    assert.equal(arm0.hasHistoryFooterOnContinue, false);
    assert.ok(!arm0.continueContextText.includes("OMITTED_SLA_NUMBER_9995"));
    assert.ok(!arm0.continueContextText.includes("ORIGINAL_API_WORDING_EXACT"));

    // Arm 1a (Tools Only): recall tools offered & recover omitted detail, but no per-point citations or epoch footer.
    assert.ok(arm1a.toolsOfferedOnContinue.includes("transcript_search"));
    assert.ok(arm1a.toolsOfferedOnContinue.includes("transcript_read"));
    assert.equal(arm1a.hasInlineCitationOnContinue, false);
    assert.equal(arm1a.hasHistoryFooterOnContinue, false);
    assert.equal(arm1a.recoveredOmittedViaSearch, true);

    // Arm 1b (Per-Point Citations + Tools): recall tools offered, surviving original [src: e#id] & folded epoch footer
    // are directly in the active context on the uncued "continue" turn, and direct transcript_read reopens original wording.
    assert.ok(arm1b.toolsOfferedOnContinue.includes("transcript_search"));
    assert.ok(arm1b.toolsOfferedOnContinue.includes("transcript_read"));
    assert.equal(arm1b.hasInlineCitationOnContinue, true);
    assert.equal(arm1b.hasHistoryFooterOnContinue, true);
    assert.equal(arm1b.hasEarlierFoldOnContinue, true);
    assert.equal(arm1b.reopenedOriginalDirectly, true);
});

// ============================================================================
// 8. Reviewer regression checks: code blocks, prose clipping, /reset handoff,
//    pruned-ref non-widening, and subagent compaction exclusion
// ============================================================================

test("reviewer regressions: code spans preserved, prose not falsely clipped, /reset handoff & pruned refs rejected, subagents excluded", async () => {
    // 8a. Code fences and inline code spans keep literal `[src: ...]` / `[ref: ...]` intact.
    const allowed = new Map<number, VerifiedSourceInfo>([
        [7, { entryId: 7, role: "user", clipped: false }],
    ]);
    const summaryWithCode = [
        "## Critical Context",
        "- Keep literal `[src: e#999]` and `[ref: RFC 9110]` inside inline code [src: e#7]",
        "```ts",
        "// Example format: [src: e#999] and [ref: example]",
        "```",
    ].join("\n");
    const normCode = validateAndNormalizeSummary(summaryWithCode, allowed);

    assert.ok(normCode.summary.includes("`[src: e#999]`"), normCode.summary);
    assert.ok(normCode.summary.includes("`[ref: RFC 9110]`"), normCode.summary);
    assert.ok(
        normCode.summary.includes("// Example format: [src: e#999] and [ref: example]"),
        normCode.summary,
    );
    assert.ok(normCode.summary.includes("[src: e#7]"), normCode.summary);
    assert.equal(normCode.validRefCount, 1);

    // 8b. Ordinary user prose mentioning "10 more lines" or "characters omitted" is NOT falsely flagged clipped.
    const proseEntry = {
        id: 20,
        conversationId: 1,
        kind: "pi.user",
        model: [
            {
                role: "user",
                content: "Please add 10 more lines of tests; no characters omitted in docs.",
                timestamp: 1,
            },
        ],
    } as unknown as EntryRecord;

    assert.equal(detectClippedSource(proseEntry).clipped, false);

    // 8c. /reset <handoff> entry is never citable, and pruned refs from earlier CompactionAnchorsDoc
    // cannot be hallucinated back onto later summaries.
    let compactRound = 0;
    let firstTurnId = 0;
    let resetEntryId = 0;

    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
    });

    faux.setResponses(
        Array.from({ length: 100 }, () => (req) => {
            if (isCompactionPrompt(req)) {
                compactRound++;
                const prompt = compactionUserPrompt(req);

                if (compactRound === 1) {
                    // Round 1 cites firstTurnId (submitted now).
                    const m = /\[User e#(\d+)\]:[^\n]*PRUNE_ME_LATER/.exec(prompt);

                    assert.ok(m !== null, "round 1 should see PRUNE_ME_LATER");
                    firstTurnId = Number(m[1]);

                    return fauxAssistantMessage([
                        fauxText(`## Goal\n- Early fact [src: e#${String(firstTurnId)}]`),
                    ]);
                }

                if (compactRound === 2) {
                    // Round 2 deliberately drops firstTurnId from the summary prose.
                    return fauxAssistantMessage([fauxText("## Goal\n- Pruned early fact.")]);
                }

                if (compactRound === 3) {
                    // Round 3 tries to hallucinate the pruned firstTurnId back into the summary!
                    return fauxAssistantMessage([
                        fauxText(
                            `## Goal\n- Hallucinated pruned ref [src: e#${String(firstTurnId)}]`,
                        ),
                    ]);
                }

                // Round 4 (after /reset <handoff>): tries to cite the pi.reset handoff entry id!
                return fauxAssistantMessage([
                    fauxText(
                        `## Goal\n- Attempted reset handoff ref [src: e#${String(resetEntryId)}]`,
                    ),
                ]);
            }

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );

    const app = await openApp(faux as never, join(root, "reviewer-regressions"));

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), "transcript-recall.ts", true);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 15 } });

    const id = await newSession(app, work);

    await say(app, id, "PRUNE_ME_LATER: temporary note.");
    await say(app, id, `Filler turn 1 ${"x ".repeat(40)}`);
    await compactAndWait(app, id);

    // Round 2: drops firstTurnId from summary prose (still persisted in CompactionAnchorsDoc epoch 1).
    await say(app, id, `Filler turn 2 ${"y ".repeat(40)}`);
    await compactAndWait(app, id);

    // Round 3: hallucinated pruned firstTurnId MUST be stripped (not widened from CompactionAnchorsDoc!).
    await say(app, id, `Filler turn 3 ${"z ".repeat(40)}`);
    await compactAndWait(app, id);

    const afterRound3 = (await allRawEntries(app, id)).filter(
        (entry) => entry.kind === "pi.compaction",
    );
    const round3Text = entryText(afterRound3.at(-1)!);

    assert.ok(
        !round3Text.includes(`e#${String(firstTurnId)}`),
        `pruned ref e#${String(firstTurnId)} must not be resurrected: ${round3Text}`,
    );

    // Round 4: /reset <handoff> entry must never be citable.
    await app.commands.reset(id, owner(app), "HANDOFF_NOTE_AFTER_RESET");
    const afterResetEntries = await allRawEntries(app, id);

    resetEntryId = Number(afterResetEntries.findLast((entry) => entry.kind === "pi.reset")!.id);
    await say(app, id, `Post-reset turn 1 ${"w ".repeat(40)}`);
    await say(app, id, `Post-reset turn 2 ${"v ".repeat(40)}`);
    await compactAndWait(app, id);

    const round4Compaction = (await allRawEntries(app, id))
        .filter((entry) => entry.kind === "pi.compaction")
        .at(-1)!;
    const round4Text = entryText(round4Compaction);

    assert.ok(
        !round4Text.includes(`e#${String(resetEntryId)}`),
        `pi.reset handoff e#${String(resetEntryId)} must never be cited: ${round4Text}`,
    );
});
