// Depth, control-metadata, restart, legacy-continuation, compaction-carry, and post-I/O control tests for recall.
import {
    type App,
    cleanUp,
    context,
    home,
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
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, Cursor, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import { CompactionAnchorsDoc, RecallIndexDoc } from "../src/server/docs.ts";
import { FROM_PI_ENTRY } from "../src/server/entry-format.ts";
import { serializeSessionEntriesWithSources } from "../src/server/session-compact.ts";
import {
    RECALL_INDEX_STEP_ENTRIES,
    RECALL_MAX_SCAN_ENTRIES,
    TRANSCRIPT_RECALL_FILE,
} from "../src/server/transcript-recall.ts";

const openApps: App[] = [];

after(async () => {
    for (const instance of openApps) {
        await instance.close();
    }

    cleanUp();
});

const FAST_USAGE = {
    input: 4,
    output: 4,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 8,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeSimpleProvider(providerName = "faux", modelId = "faux-1") {
    const faux = fauxProvider({
        provider: providerName,
        tokensPerSecond: 100_000,
        models: [{ id: modelId, contextWindow: 200_000, maxTokens: 16_384 }],
    });

    faux.setResponses(Array.from({ length: 100 }, () => fauxAssistantMessage([fauxText("ok")])));

    return faux;
}

/** Cheaply append `count` real Durable user/assistant entries in batched SQLite transactions. */
async function appendSyntheticFiller(
    app: App,
    id: ConversationId,
    count: number,
    options?: {
        readonly provider?: string;
        readonly model?: string;
        readonly prefix?: string;
        readonly withImagesEvery?: number;
        readonly imageCount?: number;
    },
): Promise<number> {
    const provider = options?.provider ?? "faux";
    const model = options?.model ?? "faux-1";
    const prefix = options?.prefix ?? "filler";
    const withImagesEvery = options?.withImagesEvery ?? 0;
    const maxImages = options?.imageCount ?? 0;
    const base64Blob = maxImages > 0 ? "A".repeat(100_000) : "";
    const batchSize = 1_000;
    const now = Date.now();
    let lastId = 0;
    let imagesAdded = 0;

    for (let offset = 0; offset < count; offset += batchSize) {
        const chunk = Math.min(batchSize, count - offset);

        await app.harness.commit(async (tx) => {
            for (let i = 0; i < chunk; i++) {
                const n = offset + i + 1;
                const addImage =
                    withImagesEvery > 0 && imagesAdded < maxImages && n % withImagesEvery === 0;

                if (addImage) {
                    imagesAdded++;
                    const entry = await tx.appendEntry(id, {
                        kind: "pi.user",
                        model: [
                            {
                                role: "user",
                                content: [
                                    { type: "text", text: `${prefix}-image-${String(n)}` },
                                    { type: "image", mimeType: "image/png", data: base64Blob },
                                ],
                                timestamp: now + n,
                            },
                        ],
                    });

                    lastId = Number(entry.id);
                    continue;
                }

                if (n % 2 === 1) {
                    const entry = await tx.appendEntry(id, {
                        kind: "pi.user",
                        model: [
                            {
                                role: "user",
                                content: `${prefix}-u-${String(n)}`,
                                timestamp: now + n,
                            },
                        ],
                    });

                    lastId = Number(entry.id);
                } else {
                    const entry = await tx.appendEntry(id, {
                        kind: "pi.assistant",
                        model: [
                            {
                                role: "assistant",
                                content: [{ type: "text", text: `${prefix}-a-${String(n)}` }],
                                api: provider,
                                provider,
                                model,
                                usage: FAST_USAGE,
                                stopReason: "stop",
                                timestamp: now + n,
                            },
                        ],
                    });

                    lastId = Number(entry.id);
                }
            }
        }, context);
    }

    return lastId;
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

async function allRawEntries(app: App, id: ConversationId): Promise<EntryRecord[]> {
    const conversation = await app.conversation(id);
    const items: EntryRecord[] = [];
    let cursor: Cursor | undefined;

    do {
        const page = await conversation.entries({}, 256, cursor, context);

        items.push(...page.items);
        cursor = page.next;
    } while (cursor !== undefined);

    return items.reverse();
}

async function compactAndWait(app: App, id: ConversationId): Promise<EntryRecord> {
    const before = (await allRawEntries(app, id)).filter((entry) => entry.kind === "pi.compaction");

    await app.commands.compact(id, owner(app), undefined);
    await until(
        async () =>
            (await allRawEntries(app, id)).filter((entry) => entry.kind === "pi.compaction")
                .length > before.length,
        `compaction #${String(before.length + 1)}`,
        15_000,
    );

    return (await allRawEntries(app, id)).filter((entry) => entry.kind === "pi.compaction").at(-1)!;
}

// ============================================================================
// 1. Deep transcript_read beyond original 4k cap + neighbors + base64 blobs + restart
// ============================================================================

test("transcript_read reopens target + neighbors >5,500 entries back in O(1) work (with base64 blobs) and survives restart", async () => {
    const dataDir = join(root, "depth-read-5500");
    const app = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);

    const id = await newSession(app, work);

    await say(app, id, "BOOTSTRAP_TURN");

    let beforeNeighborId = 0;
    let targetId = 0;
    let afterNeighborId = 0;

    await app.harness.commit(async (tx) => {
        const b = await tx.appendEntry(id, {
            kind: "pi.user",
            model: [{ role: "user", content: "NEIGHBOR_BEFORE_5500", timestamp: Date.now() }],
        });
        const t = await tx.appendEntry(id, {
            kind: "pi.user",
            model: [
                {
                    role: "user",
                    content: "DEEP_TARGET_5500: Exact retained original citation.",
                    timestamp: Date.now() + 1,
                },
            ],
        });
        const a = await tx.appendEntry(id, {
            kind: "pi.user",
            model: [{ role: "user", content: "NEIGHBOR_AFTER_5500", timestamp: Date.now() + 2 }],
        });

        beforeNeighborId = Number(b.id);
        targetId = Number(t.id);
        afterNeighborId = Number(a.id);
    }, context);

    // Append 5,500+ newer turns (well beyond the old MAX_READ_SCAN_ENTRIES=4000) including 10x 100KB base64 images.
    await appendSyntheticFiller(app, id, 5_600, { withImagesEvery: 500, imageCount: 10 });

    app.transcriptRecall.resetStats();
    const t0 = performance.now();
    const res = await app.transcriptRecall.read(
        id,
        { entryId: targetId, before: 1, after: 1 },
        { turnKey: "deep-read-live" },
    );
    const liveMs = performance.now() - t0;
    const liveStats = app.transcriptRecall.stats();

    assert.ok(res.text.includes("DEEP_TARGET_5500"), res.text);
    assert.ok(res.text.includes("NEIGHBOR_BEFORE_5500"), res.text);
    assert.ok(res.text.includes("NEIGHBOR_AFTER_5500"), res.text);
    assert.deepEqual(
        res.details.entries.map((entry) => entry.entryId),
        [beforeNeighborId, targetId, afterNeighborId],
    );
    // Bounded O(1) work: never walks the 5,600 newer entry bodies or base64 blobs!
    assert.equal(liveStats.indexCatchupEntries, 0);
    assert.ok(liveStats.entriesScanned <= 10, JSON.stringify(liveStats));
    assert.ok(liveStats.entryPageScans <= 6, JSON.stringify(liveStats));
    assert.ok(liveStats.entryLookups <= 3, JSON.stringify(liveStats));
    assert.ok(liveMs < 1_000, `Expected fast live deep read, got ${String(liveMs)}ms`);

    // Close and reopen PocketApp (graceful restart flushes RecallIndexDoc).
    await app.close();
    openApps.pop();

    const reopened = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(reopened);
    reopened.transcriptRecall.resetStats();
    const t1 = performance.now();
    const afterRestart = await reopened.transcriptRecall.read(
        id,
        { entryId: targetId, before: 1, after: 1 },
        { turnKey: "deep-read-restart" },
    );
    const restartMs = performance.now() - t1;
    const restartStats = reopened.transcriptRecall.stats();

    assert.ok(afterRestart.text.includes("DEEP_TARGET_5500"), afterRestart.text);
    assert.ok(afterRestart.text.includes("NEIGHBOR_BEFORE_5500"), afterRestart.text);
    assert.ok(afterRestart.text.includes("NEIGHBOR_AFTER_5500"), afterRestart.text);
    assert.equal(restartStats.indexCatchupEntries, 0);
    assert.ok(restartStats.entriesScanned <= 10, JSON.stringify(restartStats));
    assert.ok(restartStats.entryPageScans <= 6, JSON.stringify(restartStats));
    assert.ok(
        restartMs < 1_000,
        `Expected fast post-restart deep read, got ${String(restartMs)}ms`,
    );
});

// ============================================================================
// 2. Later edit/reset and fork isolation across >10k gap (read + verifyCompactionSources)
// ============================================================================

test("later omit/replace edit, pi.reset, and fork isolation hold across >11,000-entry gaps for read and verifyCompactionSources", async () => {
    const dataDir = join(root, "depth-gap-11k");
    const app = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);

    const id = await newSession(app, work);

    await say(app, id, "BOOTSTRAP_11K");

    let keepId = 0;
    let omitId = 0;
    let replaceId = 0;

    await app.harness.commit(async (tx) => {
        const k = await tx.appendEntry(id, {
            kind: "pi.user",
            model: [{ role: "user", content: "KEEP_11K_ORIGIN", timestamp: Date.now() }],
        });
        const o = await tx.appendEntry(id, {
            kind: "pi.user",
            model: [{ role: "user", content: "OMIT_11K_SECRET", timestamp: Date.now() + 1 }],
        });
        const r = await tx.appendEntry(id, {
            kind: "pi.user",
            model: [
                { role: "user", content: "ORIGINAL_BEFORE_REPLACE_11K", timestamp: Date.now() + 2 },
            ],
        });

        keepId = Number(k.id);
        omitId = Number(o.id);
        replaceId = Number(r.id);
    }, context);

    // Push 11,000+ entries beyond old MAX_VERIFY_SCAN_ENTRIES (10,000).
    const fillerTail = await appendSyntheticFiller(app, id, 11_000, { prefix: "gap11k" });

    // Late edit >11,000 entries after the targets.
    await app.harness.commit(async (tx) => {
        await tx.appendEntry(id, {
            kind: FROM_PI_ENTRY,
            data: {},
            edits: [
                { target: omitId as unknown as EntryId, action: "omit" },
                {
                    target: replaceId as unknown as EntryId,
                    action: "replace",
                    messages: [
                        {
                            role: "user",
                            content: "REPLACED_AFTER_11K_GAP",
                            timestamp: Date.now(),
                        },
                    ],
                },
            ],
        });
    }, context);

    // 2a. verifyCompactionSources across the 11k gap honors omit/replace with O(candidates) work.
    app.transcriptRecall.resetStats();
    const verified = await app.transcriptRecall.verifyCompactionSources(id, [
        keepId,
        omitId,
        replaceId,
    ]);
    const verifyStats = app.transcriptRecall.stats();

    assert.equal(verified.incomplete, undefined);
    assert.equal(verified.valid.has(keepId), true);
    assert.equal(verified.valid.has(omitId), false, "omitted entry >11k back must NEVER verify");
    assert.equal(verified.valid.has(replaceId), true);
    assert.equal(verifyStats.indexCatchupEntries, 0);
    assert.ok(verifyStats.entryPageScans <= 4, JSON.stringify(verifyStats));
    assert.ok(verifyStats.entryLookups <= 5, JSON.stringify(verifyStats));

    // 2b. transcript_read across the 11k gap matches verifyCompactionSources exactly.
    await assert.rejects(
        () =>
            app.transcriptRecall.read(
                id,
                { entryId: omitId, before: 0, after: 0 },
                { turnKey: "g1" },
            ),
        /Entry not found/,
    );
    const replacedRead = await app.transcriptRecall.read(
        id,
        { entryId: replaceId, before: 0, after: 0 },
        { turnKey: "g1" },
    );

    assert.ok(replacedRead.text.includes("REPLACED_AFTER_11K_GAP"), replacedRead.text);
    assert.ok(!replacedRead.text.includes("ORIGINAL_BEFORE_REPLACE_11K"), replacedRead.text);

    // 2c. Fork at the assistant entry BEFORE a later parent pi.reset; parent resets, fork stays isolated!
    const forkAtAssistant = fillerTail; // even count -> last filler is pi.assistant
    const { id: forkedId } = await app.commands.fork(id, owner(app), { entryId: forkAtAssistant });

    await say(app, forkedId, "FORK_OWN_TURN");

    // Now reset the parent AFTER 11,000+ entries!
    await app.commands.reset(id, owner(app), "PARENT_RESET_AFTER_11K");
    await say(app, id, "PARENT_POST_RESET_TURN");

    // Parent must reject ALL pre-reset entries across the 11k gap in BOTH verifyCompactionSources and read.
    const verifiedAfterReset = await app.transcriptRecall.verifyCompactionSources(id, [
        keepId,
        omitId,
        replaceId,
    ]);

    assert.equal(verifiedAfterReset.valid.size, 0);
    assert.ok(verifiedAfterReset.latestResetId > fillerTail);
    await assert.rejects(
        () =>
            app.transcriptRecall.read(
                id,
                { entryId: keepId, before: 0, after: 0 },
                { turnKey: "g2" },
            ),
        /Entry not found/,
    );

    // Fork forked BEFORE the late edit and BEFORE the parent's reset:
    // it still sees keepId AND omitId (which wasn't omitted at forkAtAssistant!), and NEVER sees parent's post-fork turns.
    const forkVerified = await app.transcriptRecall.verifyCompactionSources(forkedId, [
        keepId,
        omitId,
    ]);

    assert.equal(forkVerified.valid.has(keepId), true);
    assert.equal(forkVerified.valid.has(omitId), true);
    const forkRead = await app.transcriptRecall.read(
        forkedId,
        { entryId: keepId, before: 0, after: 0 },
        { turnKey: "fork-g1" },
    );

    assert.ok(forkRead.text.includes("KEEP_11K_ORIGIN"), forkRead.text);

    // Parent's post-reset entry must not be readable from the fork.
    const parentEntries = await allRawEntries(app, id);
    const parentPostResetId = Number(
        parentEntries.find((entry) => entryText(entry).includes("PARENT_POST_RESET_TURN"))!.id,
    );

    await assert.rejects(
        () =>
            app.transcriptRecall.read(
                forkedId,
                { entryId: parentPostResetId, before: 0, after: 0 },
                { turnKey: "fork-g1" },
            ),
        /Entry not found/,
    );
});

// ============================================================================
// 3. Forward-progressing transcript_search pagination beyond old 20k header cap
// ============================================================================

test("transcript_search paginates strictly forward past 22,500 entries anchored to the same snapshot without head-restart", async () => {
    const dataDir = join(root, "depth-search-22k");
    const app = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);

    const id = await newSession(app, work);

    await say(app, id, "DEEP_SEARCH_NEEDLE_22K: Must remain reachable via bounded pagination.");

    // Append 22,500+ newer entries (well beyond the old MAX_HEADER_WALK_ENTRIES=20,000 wall!).
    await appendSyntheticFiller(app, id, 22_500, { prefix: "s22k" });

    app.transcriptRecall.resetStats();
    let beforeEntryId: number | undefined;
    let snapshotEntryId: number | undefined;
    let pages = 0;
    let foundHitId: number | undefined;

    while (pages < 20) {
        pages++;
        const turnKey = `search-22k-turn-${String(Math.floor(pages / 4))}`;
        const page = await app.transcriptRecall.search(
            id,
            {
                query: "DEEP_SEARCH_NEEDLE_22K",
                role: "user",
                ...(beforeEntryId === undefined ? {} : { beforeEntryId }),
                ...(snapshotEntryId === undefined ? {} : { snapshotEntryId }),
            },
            { turnKey },
        );

        if (snapshotEntryId === undefined) {
            snapshotEntryId = page.details.snapshotEntryId;
            assert.ok(snapshotEntryId !== undefined && snapshotEntryId > 22_000);
        } else {
            assert.equal(page.details.snapshotEntryId, snapshotEntryId);
        }

        if (page.details.hits.length > 0) {
            foundHitId = page.details.hits[0]!.entryId;
            break;
        }

        assert.equal(page.details.truncated, true, `page ${String(pages)} should report truncated`);
        assert.ok(
            page.details.nextBeforeEntryId !== undefined,
            `page ${String(pages)} must return nextBeforeEntryId`,
        );

        if (beforeEntryId !== undefined) {
            assert.ok(
                page.details.nextBeforeEntryId < beforeEntryId,
                `cursor must strictly decrease: ${String(page.details.nextBeforeEntryId)} < ${String(beforeEntryId)}`,
            );
        }

        beforeEntryId = page.details.nextBeforeEntryId;
    }

    assert.ok(foundHitId !== undefined, "must reach DEEP_SEARCH_NEEDLE_22K beyond 22,500 entries");
    assert.ok(
        pages >= 11 && pages <= 14,
        `expected ~12 bounded pages of 2,000, got ${String(pages)}`,
    );

    // Total entries scanned must be linear O(N) (~22.5k), NEVER O(N^2) head-restarting (~140k)!
    const searchStats = app.transcriptRecall.stats();

    assert.equal(searchStats.indexCatchupEntries, 0);
    assert.ok(
        searchStats.entriesScanned <= 23_500,
        `expected linear total scan <= 23,500 (no head restart), got ${String(searchStats.entriesScanned)}`,
    );
    assert.ok(
        searchStats.entriesScanned >= 22_000,
        `expected full linear traversal across 22.5k entries, got ${String(searchStats.entriesScanned)}`,
    );
    assert.ok(RECALL_MAX_SCAN_ENTRIES === 2_000);
});

// ============================================================================
// 4. Cold pre-upgrade unindexed gap: honest bounded continuation & fail-closed verify
// ============================================================================

test("cold unindexed legacy gap returns explicit bounded continuation (never false Entry not found) and fails closed on verify until indexed", async () => {
    const dataDir = join(root, "depth-legacy-cold");
    const app = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);

    const id = await newSession(app, work);

    await say(app, id, "BOOTSTRAP_LEGACY");

    let targetId = 0;
    let omittedId = 0;

    await app.harness.commit(async (tx) => {
        const t = await tx.appendEntry(id, {
            kind: "pi.user",
            model: [{ role: "user", content: "LEGACY_KEPT_ENTRY", timestamp: Date.now() }],
        });
        const o = await tx.appendEntry(id, {
            kind: "pi.user",
            model: [{ role: "user", content: "LEGACY_LATE_OMITTED", timestamp: Date.now() + 1 }],
        });

        targetId = Number(t.id);
        omittedId = Number(o.id);
    }, context);

    await appendSyntheticFiller(app, id, RECALL_INDEX_STEP_ENTRIES * 2 + 400, { prefix: "leg" });
    await app.harness.commit(async (tx) => {
        await tx.appendEntry(id, {
            kind: FROM_PI_ENTRY,
            data: {},
            edits: [{ target: omittedId as unknown as EntryId, action: "omit" }],
        });
    }, context);

    // Wipe RecallIndexDoc to simulate upgrading a pre-existing DB with 4,400+ unindexed entries.
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(RecallIndexDoc, id);

        doc.conversationId = 0;
        doc.watermark = 0;
        doc.latestResetId = 0;
        doc.edits = [];
        doc.providers = [];
        delete doc.switchCalls;
        delete doc.tailClampedAt;
        delete doc.overflowed;
    }, context);

    // verifyCompactionSources must FAIL CLOSED while unindexed (never certifying LEGACY_LATE_OMITTED!).
    const partialVerify = await app.transcriptRecall.verifyCompactionSources(id, [
        targetId,
        omittedId,
    ]);

    assert.equal(partialVerify.incomplete, true);
    assert.equal(partialVerify.valid.size, 0);

    // transcript_read advances bounded indexing forward with explicit `incomplete: true`, never "Entry not found."
    let prevThrough = 0;
    let finalRead: Awaited<ReturnType<typeof app.transcriptRecall.read>> | undefined;
    let sawIncomplete = false;

    for (let step = 0; step < 6; step++) {
        const res = await app.transcriptRecall.read(
            id,
            { entryId: targetId, before: 0, after: 0 },
            { turnKey: "legacy-step" },
        );

        if (res.details.incomplete === true) {
            sawIncomplete = true;
            assert.ok(
                (res.details.indexedThrough ?? 0) > prevThrough,
                `indexedThrough must advance: ${String(res.details.indexedThrough)} > ${String(prevThrough)}`,
            );
            prevThrough = res.details.indexedThrough ?? 0;
            continue;
        }

        finalRead = res;
        break;
    }

    assert.equal(
        sawIncomplete,
        true,
        "expected at least one bounded continuation step on cold gap",
    );
    assert.ok(finalRead !== undefined && finalRead.text.includes("LEGACY_KEPT_ENTRY"));

    // Once indexed, omitted entry is rejected and verifyCompactionSources certifies ONLY targetId!
    await assert.rejects(
        () =>
            app.transcriptRecall.read(
                id,
                { entryId: omittedId, before: 0, after: 0 },
                { turnKey: "legacy-done" },
            ),
        /Entry not found/,
    );
    const completeVerify = await app.transcriptRecall.verifyCompactionSources(id, [
        targetId,
        omittedId,
    ]);

    assert.equal(completeVerify.incomplete, undefined);
    assert.equal(completeVerify.valid.has(targetId), true);
    assert.equal(completeVerify.valid.has(omittedId), false);
});

// ============================================================================
// 5. Deep provider-switch & secret redaction guards at 5,000+ depth
// ============================================================================

test("provider-switch withholding and pre-match secret redaction hold across 5,000+ entry depth", async () => {
    const providerA = makeSimpleProvider("faux", "faux-1");
    const providerB = makeSimpleProvider("faux-b", "faux-b-1");
    const app = await PocketApp.open({
        dataDir: join(root, "depth-provider-5k"),
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => {
            models.registerNativeProvider(providerA.provider);
            models.registerNativeProvider(providerB.provider);
        },
        home,
    });

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);

    const id = await newSession(app, work);

    await say(app, id, "PROV_A_EARLY_USER_FACT");

    let provAToolResultId = 0;
    let provAUserId = 0;

    await app.harness.commit(async (tx) => {
        const u = await tx.appendEntry(id, {
            kind: "pi.user",
            model: [
                {
                    role: "user",
                    content: "PROV_A_SECRET_CONTAINER: DEEP_SECRET_TOKEN_987654",
                    timestamp: Date.now(),
                },
            ],
        });

        provAUserId = Number(u.id);
        await tx.appendEntry(id, {
            kind: "pi.assistant",
            model: [
                {
                    role: "assistant",
                    content: [
                        {
                            type: "toolCall",
                            id: "deep-call-a-1",
                            name: "bash",
                            arguments: { command: "echo a" },
                        },
                    ],
                    api: "faux",
                    provider: "faux",
                    model: "faux-1",
                    usage: FAST_USAGE,
                    stopReason: "toolUse",
                    timestamp: Date.now() + 1,
                },
            ],
        });
        const tr = await tx.appendEntry(id, {
            kind: "pi.tool-result",
            model: [
                {
                    role: "toolResult",
                    toolCallId: "deep-call-a-1",
                    toolName: "bash",
                    content: [{ type: "text", text: "PROV_A_DEEP_TOOL_OUTPUT" }],
                    isError: false,
                    timestamp: Date.now() + 2,
                },
            ],
        });

        provAToolResultId = Number(tr.id);
    }, context);

    await appendSyntheticFiller(app, id, 4_600, {
        provider: "faux",
        model: "faux-1",
        prefix: "pa",
    });

    // Switch session to Provider B and add turns.
    await app.commands.configure(id, owner(app), {
        model: { provider: "faux-b", modelId: "faux-b-1" },
        thinkingLevel: "off",
    });
    await say(app, id, "PROV_B_TURN");
    await appendSyntheticFiller(app, id, 600, {
        provider: "faux-b",
        model: "faux-b-1",
        prefix: "pb",
    });

    // Register secret AFTER the deep turn was committed.
    app.hidden.add({ label: "deep-secret", value: "DEEP_SECRET_TOKEN_987654" });

    // Cross-provider recall OFF by default -> both deep Provider A user turn and toolResult withheld!
    const withheldUser = await app.transcriptRecall.read(
        id,
        { entryId: provAUserId, before: 0, after: 0 },
        { turnKey: "dp1" },
    );
    const withheldTool = await app.transcriptRecall.read(
        id,
        { entryId: provAToolResultId, before: 0, after: 0 },
        { turnKey: "dp1" },
    );

    assert.match(withheldUser.text, /different model provider/i);
    assert.ok(!withheldUser.text.includes("PROV_A_SECRET_CONTAINER"));
    assert.match(withheldTool.text, /different model provider/i);
    assert.ok(!withheldTool.text.includes("PROV_A_DEEP_TOOL_OUTPUT"));

    // Enable cross-provider recall -> deep Provider A turn opens, WITH late-registered secret redacted!
    app.setExtensionSettings(owner(app), "transcript-recall", { crossProviderRecall: true });
    const allowedUser = await app.transcriptRecall.read(
        id,
        { entryId: provAUserId, before: 0, after: 0 },
        { turnKey: "dp2" },
    );

    assert.ok(allowedUser.text.includes("PROV_A_SECRET_CONTAINER"), allowedUser.text);
    assert.ok(allowedUser.text.includes("[deep-secret]"), allowedUser.text);
    assert.ok(!allowedUser.text.includes("DEEP_SECRET_TOKEN_987654"), allowedUser.text);
    assert.ok(allowedUser.text.includes("provider_at_time=faux"), allowedUser.text);
});

// ============================================================================
// 6. Compaction carry: legacy non-resurrection, existed-then vs sent-now, post-I/O controls
// ============================================================================

test("compaction carry blocks legacy ID-syntax resurrection, enforces sent-and-visible-now, and honors control toggles after awaiting I/O", async () => {
    // 6a. Unit check: serializeSessionEntriesWithSources tracks `carriedSent` vs `priorValidSources` under clipping.
    const priorEntry = {
        id: 50,
        conversationId: 1,
        kind: "pi.compaction",
        head: 40,
        model: [
            {
                role: "user",
                content: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n## Goal\n- Keep alpha [src: e#2]\n${"padding detail line ".repeat(600)}\n- Middle fact [src: e#3]\n${"trailing detail line ".repeat(600)}\n- Keep omega [src: e#4]\n</summary>`,
                timestamp: 1,
            },
        ],
    } as unknown as EntryRecord;
    const priorValid = new Map([
        [2, { entryId: 2, role: "user" as const, clipped: false }],
        [3, { entryId: 3, role: "user" as const, clipped: false }],
        [4, { entryId: 4, role: "user" as const, clipped: false }],
    ]);
    const tight = serializeSessionEntriesWithSources([priorEntry], [priorEntry.model!], {
        maxTotalChars: 12_000,
        priorValidSources: priorValid,
    });

    assert.equal(tight.carriedSent.has(2), true, "head ref sent to summarizer");
    assert.equal(tight.carriedSent.has(4), true, "tail ref sent to summarizer");
    assert.equal(
        tight.carriedSent.has(3),
        false,
        "middle ref clipped out of prompt must NOT be in carriedSent",
    );

    // 6b/6c/6d. Integration: legacy non-resurrection, omitted-since-last-compaction, and mid-I/O control toggle.
    let compactStep = 0;
    let legacyTargetId = 0;
    let omitBetweenId = 0;
    let keepBetweenId = 0;
    let appRef: App | undefined;

    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
    });

    faux.setResponses(
        Array.from({ length: 80 }, () => (req) => {
            if (isCompactionPrompt(req)) {
                compactStep++;
                const prompt = compactionUserPrompt(req);

                if (compactStep === 1) {
                    // Compaction 1 runs while compactionCitations is OFF (legacy summary!),
                    // yet its prose happens to contain `[src: e#<legacyTargetId>]` syntax.
                    return fauxAssistantMessage([
                        fauxText(
                            `## Goal\n- Legacy uncited summary mentioning [src: e#${String(legacyTargetId)}]`,
                        ),
                    ]);
                }

                if (compactStep === 2) {
                    // Compaction 2 (citations ON): tries to resurrect legacyTargetId AND cites omitBetweenId & keepBetweenId.
                    const om = /\[User e#(\d+)\]:[^\n]*OMIT_BETWEEN_COMPACTIONS/.exec(prompt);
                    const kp = /\[User e#(\d+)\]:[^\n]*KEEP_BETWEEN_COMPACTIONS/.exec(prompt);

                    omitBetweenId = Number(om?.[1] ?? 0);
                    keepBetweenId = Number(kp?.[1] ?? 0);

                    return fauxAssistantMessage([
                        fauxText(
                            [
                                "## Goal",
                                `- Attempted legacy resurrection [src: e#${String(legacyTargetId)}]`,
                                `- Will be omitted later [src: e#${String(omitBetweenId)}]`,
                                `- Will stay visible [src: e#${String(keepBetweenId)}]`,
                            ].join("\n"),
                        ),
                    ]);
                }

                if (compactStep === 3) {
                    // Compaction 3 (after omitBetweenId was omitted by entry.edits): tries to carry both!
                    return fauxAssistantMessage([
                        fauxText(
                            [
                                "## Goal",
                                `- Omitted source should drop [src: e#${String(omitBetweenId)}]`,
                                `- Visible source should stay [src: e#${String(keepBetweenId)}]`,
                            ].join("\n"),
                        ),
                    ]);
                }

                // Compaction 4: simulate owner toggling compactionCitations OFF while awaiting the model!
                if (appRef !== undefined) {
                    appRef.setExtensionSettings(owner(appRef), "transcript-recall", {
                        compactionCitations: false,
                    });
                }

                return fauxAssistantMessage([
                    fauxText(
                        `## Goal\n- Mid-IO disabled citations should be stripped [src: e#${String(keepBetweenId)}]`,
                    ),
                ]);
            }

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );

    const app = await openApp(faux as never, join(root, "carry-hardening"));

    appRef = app;
    openApps.push(app);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 20 } });

    const id = await newSession(app, work);

    await say(app, id, "LEGACY_PROSE_TARGET: created before citations were enabled.");
    const seeded1 = await allRawEntries(app, id);

    legacyTargetId = Number(
        seeded1.find((entry) => entryText(entry).includes("LEGACY_PROSE_TARGET"))!.id,
    );
    await say(app, id, `Legacy filler ${"x ".repeat(40)}`);

    // Compaction 1: transcript-recall is OFF (legacy summary containing `[src: e#id]` prose, no anchor).
    const c1 = await compactAndWait(app, id);

    assert.ok(entryText(c1).includes(`[src: e#${String(legacyTargetId)}]`), entryText(c1));

    // Turn Transcript recall + citations ON.
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
    await say(app, id, "OMIT_BETWEEN_COMPACTIONS: temporary note.");
    await say(app, id, "KEEP_BETWEEN_COMPACTIONS: permanent rule.");
    await say(app, id, `New filler ${"y ".repeat(40)}`);

    // Compaction 2: legacyTargetId MUST NOT be resurrected from mere syntax in c1!
    const c2 = await compactAndWait(app, id);
    const c2Text = entryText(c2);

    assert.ok(
        !c2Text.includes(`e#${String(legacyTargetId)}`),
        `legacy summary ref must not be resurrected: ${c2Text}`,
    );
    assert.ok(c2Text.includes(`[src: e#${String(omitBetweenId)}]`), c2Text);
    assert.ok(c2Text.includes(`[src: e#${String(keepBetweenId)}]`), c2Text);

    // Omit `omitBetweenId` via entry.edits before Compaction 3.
    await app.harness.commit(async (tx) => {
        await tx.appendEntry(id, {
            kind: FROM_PI_ENTRY,
            data: {},
            edits: [{ target: omitBetweenId as unknown as EntryId, action: "omit" }],
        });
    }, context);
    await say(app, id, `Round 3 filler ${"z ".repeat(40)}`);

    // Compaction 3: omitted entry MUST drop while visible entry carries forward!
    const c3 = await compactAndWait(app, id);
    const c3Text = entryText(c3);

    assert.ok(!c3Text.includes(`e#${String(omitBetweenId)}`), c3Text);
    assert.ok(c3Text.includes(`[src: e#${String(keepBetweenId)}]`), c3Text);

    const anchorsBeforeC4 = (await app.harness.snapshot(CompactionAnchorsDoc, id, context))?.epochs
        .length;

    // Compaction 4: compactionCitations toggled OFF during model I/O -> citations & footer stripped, no anchor added!
    await say(app, id, `Round 4 filler ${"w ".repeat(40)}`);
    const c4 = await compactAndWait(app, id);
    const c4Text = entryText(c4);

    assert.ok(!c4Text.includes(`e#${String(keepBetweenId)}`), c4Text);
    assert.ok(!c4Text.includes("_History index:"), c4Text);
    const anchorsAfterC4 = (await app.harness.snapshot(CompactionAnchorsDoc, id, context))?.epochs
        .length;

    assert.equal(
        anchorsAfterC4,
        anchorsBeforeC4,
        "no anchor written after citations disabled mid-IO",
    );
});
