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
import {
    activeTools,
    allRawEntries,
    compactAndWait,
    compactionUserPrompt,
    entryText,
    isCompactionPrompt,
} from "./recall-helpers.ts";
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
import type { EntryRecord } from "@earendil-works/pi-durable";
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
import { FROM_PI_ENTRY } from "../src/server/entry-format.ts";
import { TRANSCRIPT_RECALL_MODULE } from "../src/server/transcript-recall.ts";

const openApps: App[] = [];

after(async () => {
    for (const instance of openApps) {
        await instance.close();
    }

    cleanUp();
});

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

        assert.equal(stripHistoryFooter(current), baseSummary);
        assert.equal(stripHistoryFooter(stripHistoryFooter(current)), baseSummary);

        const wrapped = `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${current}\n</summary>`;

        assert.equal(
            stripHistoryFooter(wrapped),
            `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${baseSummary}\n</summary>`,
        );

        epochs.push({ compactionId: i * 100, firstKept: i * 10 + 5, at: 1_700_000_000_000 + i });
    }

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

    let epochs = upsertCompactionAnchor([], mk(10, 20, 2), 0);

    epochs = upsertCompactionAnchor(epochs, mk(10, 20, 5), 0);
    assert.equal(epochs.length, 1);
    assert.equal(epochs[0]!.sourceCount, 5);

    epochs = upsertCompactionAnchor(epochs, mk(11, 40), 0);
    epochs = upsertCompactionAnchor(epochs, mk(12, 60), 35);
    assert.deepEqual(
        epochs.map((epoch) => epoch.taskId),
        [11, 12],
    );

    const afterStale = upsertCompactionAnchor(epochs, mk(13, 30), 35);

    assert.deepEqual(
        afterStale.map((epoch) => epoch.taskId),
        [11, 12],
    );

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

const CITED_POINTS = [
    { label: "keep billing idempotent", sources: ["REWORDED_ORIGIN_FACT"] },
    { label: "Combined decision from two turns", sources: ["PAIR_SOURCE_A", "PAIR_SOURCE_B"] },
    {
        label: "Early plan superseded by later correction",
        sources: ["EARLY_PLAN_TOKEN", "CORRECTION_TOKEN"],
    },
    { label: "Local commit verified", sources: ["LOCAL_TEST_TOKEN"] },
    { label: "Hosted CI failure observed after push", sources: ["HOSTED_CI_TOKEN"] },
    { label: "Command output was large and truncated", sources: ["CLIPPED_BASH"] },
];

test("12 successive compactions preserve original citations, handle errors/clipping/invalid refs, avoid recursion, and survive restart", async () => {
    const dataDir = join(root, "compaction-12-integration");
    const observedTools: string[][] = [];
    const compactionPrompts: string[] = [];
    let compactionIndex = 0;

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

                // IDs come from the prompt the server sent, never from the test's own variables.
                const earlier =
                    /\[Earlier summary\]:[\s\S]*?(?=\n\n\[(?:User|Assistant|Tool|Recalled)|<\/conversation>)/.exec(
                        promptText,
                    )?.[0];
                const cited = CITED_POINTS.map(({ label, sources }) => {
                    const ids =
                        earlier === undefined
                            ? sources.map(
                                  (source) =>
                                      new RegExp(
                                          source === "CLIPPED_BASH"
                                              ? String.raw`\[Tool result e#(\d+) \(bash, ok\)\]:[\s\S]*?Full output:`
                                              : String.raw`\[User e#(\d+)\]:[^\n]*${source}`,
                                      ).exec(promptText)?.[1],
                              )
                            : [
                                  ...(
                                      new RegExp(`${label} \\[src: ([^\\]]+)\\]`).exec(
                                          earlier,
                                      )?.[1] ?? ""
                                  ).matchAll(/e#(\d+)/g),
                              ].map((match) => match[1]);

                    assert.ok(
                        ids.length === sources.length && ids.every((each) => each !== undefined),
                        `round ${String(compactionIndex)}: ${label}`,
                    );

                    return `- ${label} [src: ${ids.map((each) => `e#${each!}`).join(", ")}]`;
                });

                const badCompactionRef = observedCompactionEntryIds[0] ?? 999_991;
                const recallResRef = seededIds.recallResultEntry ?? 999_992;
                const recallAsstRef = seededIds.recallAssistantEntry ?? 999_993;
                const foreignRef = seededIds.foreignNonExistent ?? 999_999;

                const lines = [
                    "## Goal",
                    `- Round ${String(compactionIndex)} goal.`,
                    ...cited,
                    "- Legacy unreferenced note with no citation stays intact.",
                    "## Critical Context",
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

    const siblingId = await newSession(app, work);

    await say(app, siblingId, "SIBLING_PRIVATE_FACT_NEVER_VISIBLE");

    const id = await newSession(app, work);

    for (const text of [
        "REWORDED_ORIGIN_FACT: Keep billing webhooks strictly idempotent.",
        "PAIR_SOURCE_A: Use exponential backoff with jitter.",
        "PAIR_SOURCE_B: Cap retries at 5 attempts.",
        "EARLY_PLAN_TOKEN: Initially deploy directly to us-east-1 without canary.",
        "CORRECTION_TOKEN: Revoke direct deploy; require canary rollout first.",
        "LOCAL_TEST_TOKEN: Locally tested commit abc1234 passed unit tests.",
        "HOSTED_CI_TOKEN: Pushed commit abc1234 failed hosted CI lint job.",
        "RUN_FAILING_BASH",
        "RUN_CLIPPED_BASH",
        `OMITTED_CANARY_ZETA: Detailed migration checklist.\n${"STEP_LINE_DETAIL ".repeat(320)}END_OF_LONG_OMITTED_ENTRY`,
    ]) {
        await say(app, id, text);
    }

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

    const clippedEntry = seeded.find((entry) => Number(entry.id) === seededIds.clippedTool)!;

    assert.equal(
        detectClippedSource(clippedEntry).clipped,
        true,
        `expected clipped bash output, got: ${entryText(clippedEntry).slice(-300)}`,
    );

    for (let round = 1; round <= 12; round++) {
        await say(app, id, `Round ${String(round)} work update ${"detail ".repeat(35)}`);

        if (round === 2) {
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

            for (const expected of [
                `[src: e#${String(seededIds.reworded)}]`,
                `[src: e#${String(seededIds.pairA)}, e#${String(seededIds.pairB)}]`,
                `[src: e#${String(seededIds.earlyPlan)}, e#${String(seededIds.correction)}]`,
                `[src: e#${String(seededIds.localTest)}]`,
                `[src: e#${String(seededIds.hostedCi)}]`,
                `[src: e#${String(seededIds.clippedTool)} (clipped)]`,
                "Legacy unreferenced note with no citation stays intact.",
                "_History index:",
            ]) {
                assert.ok(summaryText.includes(expected), `round ${String(round)}: ${expected}`);
            }

            for (const stripped of [
                "999998",
                String(seededIds.foreignNonExistent),
                "invalid-syntax",
            ]) {
                assert.ok(!summaryText.includes(stripped), `round ${String(round)}: ${stripped}`);
            }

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

    const clippedRead = await app.transcriptRecall.read(id, {
        entryId: seededIds.clippedTool,
        before: 0,
        after: 0,
    });

    assert.equal(clippedRead.details.entries[0]!.clipped, true);
    assert.ok(clippedRead.text.includes("clipped=true"));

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

    const recursiveSearch = await app.transcriptRecall.search(id, {
        query: "archived_non_authoritative",
        role: "all",
    });

    assert.equal(recursiveSearch.details.totalHits, 0);

    await app.close();
    openApps.pop();

    observedTools.length = 0;
    const restarted = await openApp(makeProvider() as never, dataDir);

    openApps.push(restarted);
    assert.equal(restarted.transcriptRecall.enabled(), true);

    await say(restarted, id, "RESTART_RECALL_CHECK");

    assert.ok(observedTools.length >= 2);
    assert.ok(observedTools[0]!.includes("transcript_search"));
    assert.ok(observedTools[0]!.includes("transcript_read"));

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

test("reviewer regressions: code spans preserved, prose not falsely clipped, /reset handoff & pruned refs rejected, subagents excluded", async () => {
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
                    const m = /\[User e#(\d+)\]:[^\n]*PRUNE_ME_LATER/.exec(prompt);

                    assert.ok(m !== null, "round 1 should see PRUNE_ME_LATER");
                    firstTurnId = Number(m[1]);

                    return fauxAssistantMessage([
                        fauxText(`## Goal\n- Early fact [src: e#${String(firstTurnId)}]`),
                    ]);
                }

                if (compactRound === 2) {
                    return fauxAssistantMessage([fauxText("## Goal\n- Pruned early fact.")]);
                }

                if (compactRound === 3) {
                    return fauxAssistantMessage([
                        fauxText(
                            `## Goal\n- Hallucinated pruned ref [src: e#${String(firstTurnId)}]`,
                        ),
                    ]);
                }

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

    await say(app, id, `Filler turn 2 ${"y ".repeat(40)}`);
    await compactAndWait(app, id);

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

test("with citations off, a summary keeps no [src: e#id] the model writes, also of an omitted entry", async () => {
    let compactRound = 0;
    let citedId = 0;
    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
    });

    faux.setResponses(
        Array.from({ length: 100 }, () => (req) => {
            if (!isCompactionPrompt(req)) {
                return fauxAssistantMessage([fauxText("ok")]);
            }

            compactRound++;
            const prompt = compactionUserPrompt(req);

            if (compactRound === 1) {
                citedId = Number(/\[User e#(\d+)\]:[^\n]*OMIT_ME_LATER/.exec(prompt)![1]);

                return fauxAssistantMessage([
                    fauxText(`## Goal\n- Early fact [src: e#${String(citedId)}]`),
                ]);
            }

            // The prompt no longer shows the earlier citation, but a model can still write one: here, the omitted
            // entry's ID, which nothing checks with citations off.
            assert.ok(!prompt.includes(`[src: e#${String(citedId)}]`), prompt);

            return fauxAssistantMessage([
                fauxText(`## Goal\n- Early fact [src: e#${String(citedId)}]`),
            ]);
        }),
    );

    const app = await openApp(faux as never, join(root, "citations-off-carried"));

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), "transcript-recall.ts", true);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 15 } });

    const id = await newSession(app, work);

    await say(app, id, "OMIT_ME_LATER: temporary note.");
    await say(app, id, `Filler turn 1 ${"x ".repeat(40)}`);
    assert.ok(entryText(await compactAndWait(app, id)).includes(`[src: e#${String(citedId)}]`));

    await app.harness.commit(async (tx) => {
        await tx.appendEntry(id, {
            kind: FROM_PI_ENTRY,
            data: {},
            edits: [{ target: citedId as never, action: "omit" }],
        });
    }, context);
    app.setExtensionSettings(owner(app), TRANSCRIPT_RECALL_MODULE, { compactionCitations: false });
    assert.equal(app.transcriptRecall.compactionCitationsEnabled(), false);

    await say(app, id, `Filler turn 2 ${"y ".repeat(40)}`);
    const second = entryText(await compactAndWait(app, id));

    assert.equal(compactRound, 2);
    assert.ok(second.includes("- Early fact"), second);
    assert.deepEqual(extractInlineSourceRefs(second), [], second);
});

test("with citations off, the summarizer reads an earlier summary without its [src: e#id] and history index", async () => {
    let compactRound = 0;
    let citedId = 0;
    let secondPrompt = "";
    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
    });

    faux.setResponses(
        Array.from({ length: 100 }, () => (req) => {
            if (!isCompactionPrompt(req)) {
                return fauxAssistantMessage([fauxText("ok")]);
            }

            compactRound++;
            const prompt = compactionUserPrompt(req);

            if (compactRound === 1) {
                citedId = Number(/\[User e#(\d+)\]:[^\n]*EARLY_FACT/.exec(prompt)![1]);

                return fauxAssistantMessage([
                    fauxText(`## Goal\n- Early fact [src: e#${String(citedId)}]`),
                ]);
            }

            secondPrompt = prompt;

            return fauxAssistantMessage([fauxText("## Goal\n- Early fact")]);
        }),
    );

    const app = await openApp(faux as never, join(root, "citations-off-input"));

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), "transcript-recall.ts", true);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 15 } });

    const id = await newSession(app, work);

    await say(app, id, "EARLY_FACT: a note.");
    await say(app, id, `Filler turn 1 ${"x ".repeat(40)}`);
    const first = entryText(await compactAndWait(app, id));

    assert.ok(first.includes(`[src: e#${String(citedId)}]`), first);
    assert.ok(first.includes("_History index:"), first);

    app.setExtensionSettings(owner(app), TRANSCRIPT_RECALL_MODULE, { compactionCitations: false });
    await say(app, id, `Filler turn 2 ${"y ".repeat(40)}`);
    await compactAndWait(app, id);

    assert.equal(compactRound, 2);
    const earlier = /\[Earlier summary\]:[\s\S]*/.exec(secondPrompt)?.[0] ?? "";

    assert.ok(earlier.includes("- Early fact"), secondPrompt);
    assert.deepEqual(extractInlineSourceRefs(earlier), [], earlier);
    assert.ok(!earlier.includes("_History index:"), earlier);
});
