import {
    type App,
    cleanUp,
    context,
    home,
    newSession,
    offerSubagents,
    openApp,
    owner,
    oldProfile,
    root,
    say,
    until,
    work,
} from "./helpers.ts";
import {
    allRawEntries,
    appendTurns,
    assistantTurn,
    compactAndWait,
    compactionTurn,
    compactionUserPrompt,
    entryText,
    fillerTurns,
    isCompactionPrompt,
    recallSession,
    toolResultTurn,
    userTurn,
} from "./recall-helpers.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import { CompactionAnchorsDoc, RecallIndexDoc, SubagentsDoc } from "../src/server/docs.ts";
import { FROM_PI_ENTRY } from "../src/server/entry-format.ts";
import { serializeSessionEntriesWithSources } from "../src/server/session-compact.ts";
import {
    RECALL_INDEX_STEP_ENTRIES,
    RECALL_MAX_SCAN_ENTRIES,
    TRANSCRIPT_RECALL_EXTENSION,
    TRANSCRIPT_RECALL_FILE,
} from "../src/server/transcript-recall.ts";

const openApps: App[] = [];
/** More than the 64 entries `#persist` waits for. */
const PERSIST_DELTA_FILLER = 80;

after(async () => {
    for (const instance of openApps) {
        await instance.close();
    }

    cleanUp();
});

function makeSimpleProvider(providerName = "faux", modelId = "faux-1") {
    const faux = fauxProvider({
        provider: providerName,
        tokensPerSecond: 100_000,
        models: [{ id: modelId, contextWindow: 200_000, maxTokens: 16_384 }],
    });

    faux.setResponses(Array.from({ length: 100 }, () => fauxAssistantMessage([fauxText("ok")])));

    return faux;
}

async function appendSyntheticFiller(
    app: App,
    id: ConversationId,
    count: number,
    options: {
        readonly provider?: string;
        readonly prefix?: string;
        readonly withImagesEvery?: number;
        readonly imageCount?: number;
    } = {},
): Promise<number> {
    const prefix = options.prefix ?? "filler";
    const every = options.withImagesEvery ?? 0;
    let images = options.imageCount ?? 0;
    const turns = fillerTurns(count, prefix, options.provider).map((turn, at) => {
        if (every === 0 || images === 0 || (at + 1) % every !== 0) {
            return turn;
        }

        images--;

        return userTurn([
            { type: "text", text: `${prefix}-image-${String(at + 1)}` },
            { type: "image", mimeType: "image/png", data: "A".repeat(100_000) },
        ]);
    });

    return (await appendTurns(app, id, turns)).at(-1)!;
}

test("transcript_read reopens target + neighbors >5,500 entries back in O(1) work (with base64 blobs) and survives restart", async () => {
    const dataDir = join(root, "depth-read-5500");
    const { app, id } = await recallSession(openApps, "depth-read-5500");

    await say(app, id, "BOOTSTRAP_TURN");

    let beforeNeighborId = 0;
    let targetId = 0;
    let afterNeighborId = 0;

    await app.harness.commit(async (tx) => {
        const b = await tx.appendEntry(id, userTurn("NEIGHBOR_BEFORE_5500"));
        const t = await tx.appendEntry(
            id,
            userTurn("DEEP_TARGET_5500: Exact retained original citation.", Date.now() + 1),
        );
        const a = await tx.appendEntry(id, userTurn("NEIGHBOR_AFTER_5500", Date.now() + 2));

        beforeNeighborId = Number(b.id);
        targetId = Number(t.id);
        afterNeighborId = Number(a.id);
    }, context);

    const fillerTail = await appendSyntheticFiller(app, id, 5_600, {
        withImagesEvery: 500,
        imageCount: 10,
    });

    const t0 = performance.now();
    const res = await app.transcriptRecall.read(
        id,
        { entryId: targetId, before: 1, after: 1 },
        { turnKey: "deep-read-live" },
    );
    const liveMs = performance.now() - t0;

    assert.ok(res.text.includes("DEEP_TARGET_5500"), res.text);
    assert.ok(res.text.includes("NEIGHBOR_BEFORE_5500"), res.text);
    assert.ok(res.text.includes("NEIGHBOR_AFTER_5500"), res.text);
    assert.deepEqual(
        res.details.entries.map((entry) => entry.entryId),
        [beforeNeighborId, targetId, afterNeighborId],
    );
    assert.ok(liveMs < 1_000, `Expected fast live deep read, got ${String(liveMs)}ms`);

    await app.close();
    openApps.pop();

    const reopened = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(reopened);

    const { id: forkedId } = await reopened.commands.fork(id, owner(reopened), {
        entryId: fillerTail,
    });

    await say(reopened, forkedId, "FORK_AFTER_RESTART");
    const forkRead = await reopened.transcriptRecall.read(
        forkedId,
        { entryId: targetId, before: 0, after: 0 },
        { turnKey: "deep-read-fork" },
    );

    assert.ok(forkRead.text.includes("DEEP_TARGET_5500"), forkRead.text);
    assert.notEqual(forkRead.details.incomplete, true);

    const t1 = performance.now();
    const afterRestart = await reopened.transcriptRecall.read(
        id,
        { entryId: targetId, before: 1, after: 1 },
        { turnKey: "deep-read-restart" },
    );
    const restartMs = performance.now() - t1;

    assert.ok(afterRestart.text.includes("DEEP_TARGET_5500"), afterRestart.text);
    assert.ok(afterRestart.text.includes("NEIGHBOR_BEFORE_5500"), afterRestart.text);
    assert.ok(afterRestart.text.includes("NEIGHBOR_AFTER_5500"), afterRestart.text);
    assert.ok(
        restartMs < 1_000,
        `Expected fast post-restart deep read, got ${String(restartMs)}ms`,
    );
});

test("later omit/replace edit, pi.reset, and fork isolation hold across >11,000-entry gaps for read and verifyCompactionSources", async () => {
    const { app, id } = await recallSession(openApps, "depth-gap-11k");

    await say(app, id, "BOOTSTRAP_11K");

    let keepId = 0;
    let omitId = 0;
    let replaceId = 0;

    await app.harness.commit(async (tx) => {
        const k = await tx.appendEntry(id, userTurn("KEEP_11K_ORIGIN"));
        const o = await tx.appendEntry(id, userTurn("OMIT_11K_SECRET", Date.now() + 1));
        const r = await tx.appendEntry(id, userTurn("ORIGINAL_BEFORE_REPLACE_11K", Date.now() + 2));

        keepId = Number(k.id);
        omitId = Number(o.id);
        replaceId = Number(r.id);
    }, context);

    const fillerTail = await appendSyntheticFiller(app, id, 11_000, { prefix: "gap11k" });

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

    const verified = await app.transcriptRecall.verifyCompactionSources(id, [
        keepId,
        omitId,
        replaceId,
    ]);

    assert.equal(verified.incomplete, undefined);
    assert.equal(verified.valid.has(keepId), true);
    assert.equal(verified.valid.has(omitId), false, "omitted entry >11k back must NEVER verify");
    assert.equal(verified.valid.has(replaceId), true);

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

    const forkAtAssistant = fillerTail; // even count -> last filler is pi.assistant
    const { id: forkedId } = await app.commands.fork(id, owner(app), { entryId: forkAtAssistant });

    await say(app, forkedId, "FORK_OWN_TURN");

    await app.commands.reset(id, owner(app), "PARENT_RESET_AFTER_11K");
    await say(app, id, "PARENT_POST_RESET_TURN");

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

test("transcript_search paginates strictly forward past 22,500 entries anchored to the same snapshot without head-restart", async () => {
    const { app, id } = await recallSession(openApps, "depth-search-22k");

    await say(app, id, "DEEP_SEARCH_NEEDLE_22K: Must remain reachable via bounded pagination.");

    await appendSyntheticFiller(app, id, 22_500, { prefix: "s22k" });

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

    assert.ok(RECALL_MAX_SCAN_ENTRIES === 2_000);
});

test("cold unindexed legacy gap returns explicit bounded continuation (never false Entry not found) and fails closed on verify until indexed", async () => {
    const { app, id } = await recallSession(openApps, "depth-legacy-cold");

    await say(app, id, "BOOTSTRAP_LEGACY");

    let targetId = 0;
    let omittedId = 0;

    await app.harness.commit(async (tx) => {
        const t = await tx.appendEntry(id, userTurn("LEGACY_KEPT_ENTRY"));
        const o = await tx.appendEntry(id, userTurn("LEGACY_LATE_OMITTED", Date.now() + 1));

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

    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(RecallIndexDoc, id);

        doc.conversationId = 0;
        doc.watermark = 0;
        doc.latestResetId = 0;
        doc.edits = [];
        doc.providers = [];
        delete doc.overflowed;
    }, context);

    const partialVerify = await app.transcriptRecall.verifyCompactionSources(id, [
        targetId,
        omittedId,
    ]);

    assert.equal(partialVerify.incomplete, true);
    assert.equal(partialVerify.valid.size, 0);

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

test("provider-switch withholding and pre-match secret redaction hold across 5,000+ entry depth", async () => {
    const providerA = makeSimpleProvider("faux", "faux-1");
    const providerB = makeSimpleProvider("faux-b", "faux-b-1");
    const dataDir = join(root, "depth-provider-5k");

    await oldProfile(dataDir);
    const app = await PocketApp.open({
        dataDir,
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
    app.setExtensionSettings(owner(app), "transcript-recall", { crossProviderRecall: false });

    const id = await newSession(app, work);

    await say(app, id, "PROV_A_EARLY_USER_FACT");

    let provAToolResultId = 0;
    let provAUserId = 0;

    await app.harness.commit(async (tx) => {
        const u = await tx.appendEntry(
            id,
            userTurn("PROV_A_SECRET_CONTAINER: DEEP_SECRET_TOKEN_987654"),
        );

        provAUserId = Number(u.id);
        await tx.appendEntry(
            id,
            assistantTurn(
                [
                    {
                        type: "toolCall",
                        id: "deep-call-a-1",
                        name: "bash",
                        arguments: { command: "echo a" },
                    },
                ],
                { timestamp: Date.now() + 1 },
            ),
        );
        const tr = await tx.appendEntry(
            id,
            toolResultTurn("deep-call-a-1", "bash", "PROV_A_DEEP_TOOL_OUTPUT", {
                timestamp: Date.now() + 2,
            }),
        );

        provAToolResultId = Number(tr.id);
    }, context);

    await appendSyntheticFiller(app, id, 4_600, {
        provider: "faux",
        prefix: "pa",
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux-b", modelId: "faux-b-1" },
        thinkingLevel: "off",
    });
    await say(app, id, "PROV_B_TURN");
    await appendSyntheticFiller(app, id, 600, {
        provider: "faux-b",
        prefix: "pb",
    });

    app.hidden.add({ label: "deep-secret", value: "DEEP_SECRET_TOKEN_987654" });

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

test("compaction carry blocks legacy ID-syntax resurrection, enforces sent-and-visible-now, and honors control toggles after awaiting I/O", async () => {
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

    // Step 1, the legacy summary, is seeded as an entry below, not summarized.
    let compactStep = 1;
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

                if (compactStep === 2) {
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
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, false);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 20 } });

    const id = await newSession(app, work);

    await say(app, id, "LEGACY_PROSE_TARGET: created before citations were enabled.");
    const seeded1 = await allRawEntries(app, id);

    legacyTargetId = Number(
        seeded1.find((entry) => entryText(entry).includes("LEGACY_PROSE_TARGET"))!.id,
    );
    await say(app, id, `Legacy filler ${"x ".repeat(40)}`);

    // A summary from before compaction anchors: it carries ID syntax, but no anchor epoch vouches for it.
    const legacyHead = (await allRawEntries(app, id)).at(-1)!.id;
    const [c1Id] = await appendTurns(app, id, [
        compactionTurn(
            Number(legacyHead),
            `The conversation history before this point was compacted into the following summary:\n\n<summary>\n## Goal\n- Legacy uncited summary mentioning [src: e#${String(legacyTargetId)}]\n</summary>`,
        ),
    ]);
    const c1 = (await allRawEntries(app, id)).find((entry) => Number(entry.id) === c1Id)!;

    assert.equal(c1.kind, "pi.compaction");
    assert.ok(entryText(c1).includes(`[src: e#${String(legacyTargetId)}]`), entryText(c1));
    assert.equal(
        (await app.harness.snapshot(CompactionAnchorsDoc, id, context))?.epochs.length ?? 0,
        0,
    );

    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
    await say(app, id, "OMIT_BETWEEN_COMPACTIONS: temporary note.");
    await say(app, id, "KEEP_BETWEEN_COMPACTIONS: permanent rule.");
    await say(app, id, `New filler ${"y ".repeat(40)}`);

    const c2 = await compactAndWait(app, id);
    const c2Text = entryText(c2);

    assert.ok(
        !c2Text.includes(`e#${String(legacyTargetId)}`),
        `legacy summary ref must not be resurrected: ${c2Text}`,
    );
    assert.ok(c2Text.includes(`[src: e#${String(omitBetweenId)}]`), c2Text);
    assert.ok(c2Text.includes(`[src: e#${String(keepBetweenId)}]`), c2Text);

    await app.harness.commit(async (tx) => {
        await tx.appendEntry(id, {
            kind: FROM_PI_ENTRY,
            data: {},
            edits: [{ target: omitBetweenId as unknown as EntryId, action: "omit" }],
        });
    }, context);
    await say(app, id, `Round 3 filler ${"z ".repeat(40)}`);

    const c3 = await compactAndWait(app, id);
    const c3Text = entryText(c3);

    assert.ok(!c3Text.includes(`e#${String(omitBetweenId)}`), c3Text);
    assert.ok(c3Text.includes(`[src: e#${String(keepBetweenId)}]`), c3Text);

    const anchorsBeforeC4 = (await app.harness.snapshot(CompactionAnchorsDoc, id, context))?.epochs
        .length;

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

function countRecallDocRows(dataDir: string): {
    recallIndex: number;
    compactionAnchors: number;
    liveRecallIndex: number;
    liveCompactionAnchors: number;
} {
    const db = new DatabaseSync(join(dataDir, "pocket.sqlite"), { readOnly: true });

    try {
        const recallIndex = Number(
            (
                db
                    .prepare("SELECT COUNT(*) AS count FROM documents WHERE kind = ?")
                    .get(RecallIndexDoc.definition.kind) as { count: number }
            ).count,
        );
        const compactionAnchors = Number(
            (
                db
                    .prepare("SELECT COUNT(*) AS count FROM documents WHERE kind = ?")
                    .get(CompactionAnchorsDoc.definition.kind) as { count: number }
            ).count,
        );
        const liveRecallIndex = Number(
            (
                db
                    .prepare(
                        "SELECT COUNT(*) AS count FROM documents WHERE kind = ? AND retired_at IS NULL",
                    )
                    .get(RecallIndexDoc.definition.kind) as { count: number }
            ).count,
        );
        const liveCompactionAnchors = Number(
            (
                db
                    .prepare(
                        "SELECT COUNT(*) AS count FROM documents WHERE kind = ? AND retired_at IS NULL",
                    )
                    .get(CompactionAnchorsDoc.definition.kind) as { count: number }
            ).count,
        );

        return { recallIndex, compactionAnchors, liveRecallIndex, liveCompactionAnchors };
    } finally {
        db.close();
    }
}

test("a profile where the owner turned Total Recall off writes zero recall docs and stays off; a legacy profile with no choice turns on", async () => {
    const dataDir = join(root, "optin-never-enabled");
    const app = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(app);
    assert.equal(app.transcriptRecall.enabled(), true);
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, false);
    assert.equal(app.transcriptRecall.enabled(), false);
    assert.equal(app.loader.extensionNames().includes(TRANSCRIPT_RECALL_EXTENSION), false);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 20 } });

    const id = await newSession(app, work);

    await say(app, id, "OFF_PROFILE_FACT_ONE");
    await say(app, id, `OFF_PROFILE_FILLER ${"a ".repeat(40)}`);

    const rawEntries = await allRawEntries(app, id);
    const firstUser = rawEntries.find((entry) => entryText(entry).includes("OFF_PROFILE_FACT_ONE"));
    const lastAssistant = [...rawEntries].reverse().find((entry) => entry.kind === "pi.assistant");

    assert.ok(firstUser !== undefined);
    assert.ok(lastAssistant !== undefined);

    await app.harness.commit(async (tx) => {
        await tx.appendEntry(id, {
            kind: FROM_PI_ENTRY,
            data: {},
            edits: [
                {
                    target: firstUser.id,
                    action: "replace",
                    messages: [
                        { role: "user", content: "EDITED_WHILE_OFF", timestamp: Date.now() },
                    ],
                },
            ],
        });
    }, context);
    await compactAndWait(app, id);

    const { id: forkedId } = await app.commands.fork(id, owner(app), {
        entryId: Number(lastAssistant.id),
    });

    await say(app, forkedId, "OFF_FORK_TURN");

    const pipId = await app.pip.ensure(owner(app));

    await say(app, pipId, "OFF_PIP_TURN");
    const worker = await app.harness.createConversation(
        { ownership: { kind: "ownerless" } },
        context,
    );

    await app.harness.commit(async (tx) => {
        await tx.appendEntry(worker.id, userTurn("OFF_WORKER_TURN"));
    }, context);

    const verifiedWhileOff = await app.transcriptRecall.verifyCompactionSources(id, [
        Number(firstUser.id),
    ]);

    assert.equal(verifiedWhileOff.valid.size, 0);
    await app.transcriptRecall.flushDirty();

    await app.close();
    openApps.pop();

    assert.deepEqual(countRecallDocRows(dataDir), {
        recallIndex: 0,
        compactionAnchors: 0,
        liveRecallIndex: 0,
        liveCompactionAnchors: 0,
    });

    const reopened = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(reopened);
    assert.equal(reopened.transcriptRecall.enabled(), false);
    await say(reopened, id, "OFF_AFTER_REOPEN");
    await reopened.commands.fork(id, owner(reopened), {});
    await reopened.close();
    openApps.pop();

    assert.deepEqual(countRecallDocRows(dataDir), {
        recallIndex: 0,
        compactionAnchors: 0,
        liveRecallIndex: 0,
        liveCompactionAnchors: 0,
    });

    const configPath = join(dataDir, "config.json");
    const legacyConfig = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;

    delete legacyConfig.enabledExtensions;
    delete legacyConfig.disabledExtensions;
    writeFileSync(configPath, `${JSON.stringify(legacyConfig, null, "\t")}\n`);

    const legacyApp = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(legacyApp);
    assert.equal(legacyApp.config.extensionChoice(TRANSCRIPT_RECALL_FILE), undefined);
    assert.equal(legacyApp.transcriptRecall.enabled(), true);
    assert.equal(legacyApp.loader.extensionNames().includes(TRANSCRIPT_RECALL_EXTENSION), true);
    await say(legacyApp, id, "LEGACY_ON_TURN");

    const legacySearch = await legacyApp.transcriptRecall.search(
        id,
        { query: "LEGACY_ON_TURN" },
        { turnKey: "legacy-on" },
    );

    assert.equal(legacySearch.details.totalHits, 1);
});

test("on -> off -> edits, reset, fork, and scheduled flush -> on writes nothing while off and converges accurately via bounded catch-up", async () => {
    const dataDir = join(root, "optin-toggle-cycle");
    const app = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(app);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 20 } });
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
    assert.equal(app.transcriptRecall.enabled(), true);
    assert.equal(app.loader.extensionNames().includes(TRANSCRIPT_RECALL_EXTENSION), true);

    const id = await newSession(app, work);

    await say(app, id, "TOGGLE_BOOTSTRAP");

    let keepId = 0;
    let omitId = 0;
    let replaceId = 0;

    await app.harness.commit(async (tx) => {
        const k = await tx.appendEntry(id, userTurn("TOGGLE_KEEP_FACT"));
        const o = await tx.appendEntry(id, userTurn("TOGGLE_OMIT_SECRET", Date.now() + 1));
        const r = await tx.appendEntry(id, userTurn("TOGGLE_ORIGINAL_TEXT", Date.now() + 2));

        keepId = Number(k.id);
        omitId = Number(o.id);
        replaceId = Number(r.id);
    }, context);

    const preToggleAssistant = await appendSyntheticFiller(app, id, 80, { prefix: "pre" });

    await compactAndWait(app, id);
    await app.transcriptRecall.flushDirty();
    const persistedBeforeOff = await app.harness.snapshot(RecallIndexDoc, id, context);
    const anchorsBeforeOff = await app.harness.snapshot(CompactionAnchorsDoc, id, context);

    assert.ok(
        persistedBeforeOff !== undefined && persistedBeforeOff.watermark >= preToggleAssistant,
    );
    assert.ok(anchorsBeforeOff !== undefined && anchorsBeforeOff.epochs.length > 0);
    const watermarkBeforeOff = persistedBeforeOff.watermark;
    const anchorCountBeforeOff = anchorsBeforeOff.epochs.length;

    const idReset = await newSession(app, work);

    await say(app, idReset, "RESET_SESSION_BEFORE_OFF");
    const resetPreEntry = (await allRawEntries(app, idReset)).find((entry) =>
        entryText(entry).includes("RESET_SESSION_BEFORE_OFF"),
    )!;

    assert.equal(await app.harness.snapshot(RecallIndexDoc, idReset, context), undefined);

    const racingFlush = app.transcriptRecall.flushDirty();

    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, false);
    await racingFlush;

    assert.equal(app.transcriptRecall.enabled(), false);
    assert.equal(app.loader.extensionNames().includes(TRANSCRIPT_RECALL_EXTENSION), false);
    await assert.rejects(
        () => app.transcriptRecall.read(id, { entryId: keepId, before: 0, after: 0 }),
        /turned off/,
    );
    await assert.rejects(
        () => app.transcriptRecall.search(id, { query: "TOGGLE_KEEP_FACT" }),
        /turned off/,
    );

    const afterOffS = await app.harness.snapshot(RecallIndexDoc, id, context);
    const afterOffAnchors = await app.harness.snapshot(CompactionAnchorsDoc, id, context);

    assert.equal(afterOffS?.watermark, watermarkBeforeOff);
    assert.equal(afterOffAnchors?.epochs.length, anchorCountBeforeOff);
    assert.equal(await app.harness.snapshot(RecallIndexDoc, idReset, context), undefined);

    const { id: forkEarlyId } = await app.commands.fork(id, owner(app), {
        entryId: preToggleAssistant,
    });

    assert.equal(
        await app.harness.snapshot(RecallIndexDoc, forkEarlyId, context),
        undefined,
        "fork while off must not inherit stale live RecallIndexDoc",
    );
    assert.equal(
        await app.harness.snapshot(CompactionAnchorsDoc, forkEarlyId, context),
        undefined,
        "fork while off must not create or inherit live CompactionAnchorsDoc",
    );

    await appendSyntheticFiller(app, id, RECALL_INDEX_STEP_ENTRIES + 300, { prefix: "offgap" });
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
                            content: "TOGGLE_REPLACED_WHILE_OFF",
                            timestamp: Date.now(),
                        },
                    ],
                },
            ],
        });
    }, context);
    const postEditAssistant = await appendSyntheticFiller(app, id, 2, { prefix: "postoff" });
    const { id: forkLateId } = await app.commands.fork(id, owner(app), {
        entryId: postEditAssistant,
    });

    assert.equal(await app.harness.snapshot(RecallIndexDoc, forkLateId, context), undefined);

    await app.commands.reset(idReset, owner(app), "RESET_WHILE_OFF");
    await say(app, idReset, "RESET_SESSION_AFTER_OFF");

    await app.transcriptRecall.flushDirty();
    assert.equal(
        (await app.harness.snapshot(RecallIndexDoc, id, context))?.watermark,
        watermarkBeforeOff,
    );
    assert.equal(await app.harness.snapshot(RecallIndexDoc, idReset, context), undefined);
    assert.equal(await app.harness.snapshot(RecallIndexDoc, forkEarlyId, context), undefined);
    assert.equal(await app.harness.snapshot(RecallIndexDoc, forkLateId, context), undefined);

    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
    await say(app, id, "POST_REENABLE_TURN");

    let sawIncomplete = false;
    let prevThrough = watermarkBeforeOff;
    let finalKeepRead: Awaited<ReturnType<typeof app.transcriptRecall.read>> | undefined;

    for (let step = 0; step < 5; step++) {
        const res = await app.transcriptRecall.read(
            id,
            { entryId: keepId, before: 0, after: 0 },
            { turnKey: "reenable-catchup" },
        );

        if (res.details.incomplete === true) {
            sawIncomplete = true;
            assert.ok(
                (res.details.indexedThrough ?? 0) > prevThrough,
                `indexedThrough must advance past ${String(prevThrough)}, got ${String(res.details.indexedThrough)}`,
            );
            prevThrough = res.details.indexedThrough ?? 0;
            continue;
        }

        finalKeepRead = res;
        break;
    }

    assert.equal(sawIncomplete, true, "expected bounded catch-up step across disabled gap");
    assert.ok(finalKeepRead !== undefined && finalKeepRead.text.includes("TOGGLE_KEEP_FACT"));

    await assert.rejects(
        () =>
            app.transcriptRecall.read(
                id,
                { entryId: omitId, before: 0, after: 0 },
                { turnKey: "reenable-check" },
            ),
        /Entry not found/,
    );
    const replacedRead = await app.transcriptRecall.read(
        id,
        { entryId: replaceId, before: 0, after: 0 },
        { turnKey: "reenable-check" },
    );

    assert.ok(replacedRead.text.includes("TOGGLE_REPLACED_WHILE_OFF"), replacedRead.text);
    assert.ok(!replacedRead.text.includes("TOGGLE_ORIGINAL_TEXT"), replacedRead.text);

    await assert.rejects(
        () =>
            app.transcriptRecall.read(
                idReset,
                { entryId: Number(resetPreEntry.id), before: 0, after: 0 },
                { turnKey: "reenable-reset" },
            ),
        /Entry not found/,
    );
    const resetSearch = await app.transcriptRecall.search(
        idReset,
        { query: "RESET_SESSION_AFTER_OFF" },
        { turnKey: "reenable-reset" },
    );

    assert.equal(resetSearch.details.totalHits, 1);

    await say(app, forkEarlyId, "EARLY_FORK_OWN_TURN");
    await say(app, forkLateId, "LATE_FORK_OWN_TURN");

    const earlyForkOmitRead = await app.transcriptRecall.read(
        forkEarlyId,
        { entryId: omitId, before: 0, after: 0 },
        { turnKey: "reenable-fork-early" },
    );

    assert.ok(earlyForkOmitRead.text.includes("TOGGLE_OMIT_SECRET"), earlyForkOmitRead.text);

    let lateForkRejected = false;

    for (let step = 0; step < 5; step++) {
        try {
            const res = await app.transcriptRecall.read(
                forkLateId,
                { entryId: omitId, before: 0, after: 0 },
                { turnKey: "reenable-fork-late" },
            );

            assert.equal(res.details.incomplete, true);
        } catch (error) {
            assert.match(String(error), /Entry not found/);
            lateForkRejected = true;
            break;
        }
    }

    assert.equal(lateForkRejected, true, "late fork must honor omit made before its fork point");

    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(RecallIndexDoc, forkEarlyId);

        doc.overflowed = true;
    }, context);
    const { id: forkFromOverflowId } = await app.commands.fork(forkEarlyId, owner(app), {
        entryId: preToggleAssistant,
    });
    const prunedOverflowDoc = await app.harness.snapshot(
        RecallIndexDoc,
        forkFromOverflowId,
        context,
    );

    assert.equal(prunedOverflowDoc?.overflowed, undefined);
    await say(app, forkFromOverflowId, "OVERFLOW_FORK_OWN_TURN");
    const overflowForkRead = await app.transcriptRecall.read(
        forkFromOverflowId,
        { entryId: keepId, before: 0, after: 0 },
        { turnKey: "overflow-fork-read" },
    );

    assert.ok(overflowForkRead.text.includes("TOGGLE_KEEP_FACT"), overflowForkRead.text);

    const watermarkBeforeSecondOff = (await app.harness.snapshot(RecallIndexDoc, id, context))!
        .watermark;

    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, false);
    await say(app, id, "AFTER_SECOND_OPT_OUT");
    await app.close();
    openApps.pop();

    const reopenedOff = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(reopenedOff);
    assert.equal(reopenedOff.transcriptRecall.enabled(), false);
    assert.equal(
        (await reopenedOff.harness.snapshot(RecallIndexDoc, id, context))?.watermark,
        watermarkBeforeSecondOff,
    );
});

test("fresh opt-in profile keeps O(1) deep recall across restart while doing zero recall indexing for PiP and subagents", async () => {
    const dataDir = join(root, "optin-fresh-and-workers");
    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
    });

    let spawnedSubagent = false;

    faux.setResponses(
        Array.from({ length: 40 }, () => (req) => {
            const lastUser = [...req.messages].reverse().find((message) => message.role === "user");
            const text =
                typeof lastUser?.content === "string"
                    ? lastUser.content
                    : (lastUser?.content
                          .flatMap((block) => (block.type === "text" ? [block.text] : []))
                          .join("\n") ?? "");

            if (!spawnedSubagent && text.includes("SPAWN_EXCLUDED_SUBAGENT")) {
                spawnedSubagent = true;

                return fauxAssistantMessage(
                    [
                        fauxToolCall("subagent", {
                            action: "spawn",
                            name: "worker",
                            message: "WORKER_TASK_PING",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );

    const app = await openApp(faux as never, dataDir);

    openApps.push(app);
    offerSubagents(app);
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);

    const id = await newSession(app, work);

    await say(app, id, "OPTIN_FRESH_BOOTSTRAP");

    let targetId = 0;

    await app.harness.commit(async (tx) => {
        const t = await tx.appendEntry(id, userTurn("OPTIN_DEEP_TARGET_4500"));

        targetId = Number(t.id);
    }, context);
    await appendSyntheticFiller(app, id, 4_500, { prefix: "optin" });

    const pipId = await app.pip.ensure(owner(app));

    await say(app, pipId, "OPTIN_PIP_TURN");

    const parentForSub = await newSession(app, work);

    await say(app, parentForSub, "SPAWN_EXCLUDED_SUBAGENT");
    let subId: ConversationId | undefined;

    await until(async () => {
        const subDoc = await app.harness.snapshot(SubagentsDoc, parentForSub, context);
        const rec = subDoc?.agents.worker;

        if (rec !== undefined) {
            subId = rec.conversationId;
        }

        return subId !== undefined && rec?.answeredAt !== undefined;
    }, "excluded subagent to finish");

    const workerConv = await app.harness.createConversation(
        { ownership: { kind: "ownerless" } },
        context,
    );

    await app.harness.commit(async (tx) => {
        await tx.appendEntry(workerConv.id, userTurn("RAW_WORKER_ENTRY"));
    }, context);

    const liveRead = await app.transcriptRecall.read(
        id,
        { entryId: targetId, before: 0, after: 0 },
        { turnKey: "optin-live" },
    );

    assert.ok(liveRead.text.includes("OPTIN_DEEP_TARGET_4500"), liveRead.text);
    assert.notEqual(liveRead.details.incomplete, true);

    await app.close();
    openApps.pop();

    const reopened = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(reopened);
    assert.equal(await reopened.harness.snapshot(RecallIndexDoc, pipId, context), undefined);
    assert.equal(await reopened.harness.snapshot(RecallIndexDoc, subId!, context), undefined);
    assert.equal(
        await reopened.harness.snapshot(RecallIndexDoc, workerConv.id, context),
        undefined,
    );

    const afterRestart = await reopened.transcriptRecall.read(
        id,
        { entryId: targetId, before: 0, after: 0 },
        { turnKey: "optin-restart" },
    );

    assert.ok(afterRestart.text.includes("OPTIN_DEEP_TARGET_4500"), afterRestart.text);
    assert.notEqual(afterRestart.details.incomplete, true);
});

test("saved snapshotEntryId and verifyCompactionSources({ at }) enforce later omit, replace, redaction, provider switch, and pi.reset", async () => {
    const dataDir = join(root, "privacy-snapshot-controls");
    const faux = fauxProvider({
        provider: "faux",
        tokensPerSecond: 100_000,
        models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 16_384 }],
    });

    faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage([fauxText("ok")])));

    const app = await openApp(faux as never, dataDir);

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);
    app.setExtensionSettings(owner(app), "transcript-recall", { crossProviderRecall: false });

    const id = await newSession(app, work);

    await say(app, id, "seed requester for snapshot privacy");

    let omitId = 0;
    let replaceId = 0;
    let secretId = 0;
    let keepId = 0;
    let newestId = 0;

    await app.harness.commit(async (tx) => {
        const a = await tx.appendEntry(id, userTurn("SNAP_CTRL_NEEDLE alpha-to-omit-later"));
        const b = await tx.appendEntry(
            id,
            userTurn("SNAP_CTRL_NEEDLE beta-original-before-replace"),
        );
        const c = await tx.appendEntry(
            id,
            userTurn("SNAP_CTRL_NEEDLE gamma-with-SYNTH_SECRET_MARKER_42"),
        );
        const d = await tx.appendEntry(id, userTurn("SNAP_CTRL_NEEDLE delta-kept"));
        const e = await tx.appendEntry(id, userTurn("SNAP_CTRL_NEEDLE epsilon-page1-hit"));

        omitId = Number(a.id);
        replaceId = Number(b.id);
        secretId = Number(c.id);
        keepId = Number(d.id);
        newestId = Number(e.id);
    }, context);

    const page1 = await app.transcriptRecall.search(
        id,
        { query: "SNAP_CTRL_NEEDLE", limit: 1 },
        { turnKey: "snap-priv-1" },
    );

    assert.equal(page1.details.hits.length, 1);
    assert.equal(page1.details.hits[0]!.entryId, newestId);
    const savedSnapshot = page1.details.snapshotEntryId;
    const savedBefore = page1.details.nextBeforeEntryId;

    assert.ok(savedSnapshot !== undefined && savedBefore !== undefined);

    await app.harness.commit(async (tx) => {
        await tx.appendEntry(id, {
            kind: "pi.user",
            model: [{ role: "user", content: "later control edit entry", timestamp: Date.now() }],
            edits: [
                { target: omitId as unknown as EntryId, action: "omit" },
                {
                    target: replaceId as unknown as EntryId,
                    action: "replace",
                    messages: [
                        {
                            role: "user",
                            content: "SNAP_CTRL_NEEDLE beta-replaced-text",
                            timestamp: Date.now(),
                        },
                    ],
                },
            ],
        });
    }, context);

    const removeHidden = app.hidden.add({
        label: "synthetic-secret",
        value: "SYNTH_SECRET_MARKER_42",
    });

    try {
        const page2 = await app.transcriptRecall.search(
            id,
            {
                query: "SNAP_CTRL_NEEDLE",
                beforeEntryId: savedBefore,
                snapshotEntryId: savedSnapshot,
                limit: 10,
            },
            { turnKey: "snap-priv-2" },
        );
        const page2Ids = page2.details.hits.map((hit) => hit.entryId);

        assert.equal(page2.details.snapshotEntryId, savedSnapshot);
        assert.equal(page2Ids.includes(omitId), false, "later-omitted entry must not surface");
        assert.equal(page2Ids.includes(replaceId), true);
        assert.equal(page2Ids.includes(secretId), true);
        assert.equal(page2Ids.includes(keepId), true);
        assert.ok(page2.text.includes("beta-replaced-text"), page2.text);
        assert.ok(
            !page2.text.includes("beta-original-before-replace"),
            "pre-replace text must never surface via saved snapshotEntryId",
        );
        assert.ok(
            !page2.text.includes("SYNTH_SECRET_MARKER_42"),
            "later-registered secret must be redacted on saved snapshotEntryId",
        );

        const origProbe = await app.transcriptRecall.search(
            id,
            { query: "beta-original-before-replace", snapshotEntryId: savedSnapshot },
            { turnKey: "snap-priv-2" },
        );

        assert.equal(origProbe.details.totalHits, 0);

        const secretProbe = await app.transcriptRecall.search(
            id,
            { query: "SYNTH_SECRET_MARKER_42", snapshotEntryId: savedSnapshot },
            { turnKey: "snap-priv-2" },
        );

        assert.equal(secretProbe.details.totalHits, 0);

        const verifiedAtOld = await app.transcriptRecall.verifyCompactionSources(
            id,
            [omitId, replaceId, keepId],
            { at: savedSnapshot as unknown as EntryId },
        );

        assert.equal(verifiedAtOld.incomplete, undefined);
        assert.equal(
            verifiedAtOld.valid.has(omitId),
            false,
            "verifyCompactionSources({ at }) must reject later-omitted entry",
        );
        assert.equal(verifiedAtOld.valid.has(replaceId), true);
        assert.equal(verifiedAtOld.valid.has(keepId), true);

        await app.harness.commit(async (tx) => {
            await tx.appendEntry(id, assistantTurn("faux answer for saved page"));
        }, context);
        const origAgentState = app.agentState.bind(app);
        let mockedProvider: string | undefined = "other-provider";

        app.agentState = (async (convId: ConversationId) => {
            const state = await origAgentState(convId);

            if (convId !== id || mockedProvider === undefined || state === undefined) {
                return state;
            }

            return {
                ...state,
                model: { ...state.model, provider: mockedProvider },
            };
        }) as typeof app.agentState;

        try {
            const switchedPage = await app.transcriptRecall.search(
                id,
                {
                    query: "SNAP_CTRL_NEEDLE",
                    beforeEntryId: savedBefore,
                    snapshotEntryId: savedSnapshot,
                    limit: 10,
                },
                { turnKey: "snap-priv-prov" },
            );

            assert.equal(switchedPage.details.totalHits, 0);
            assert.equal(switchedPage.details.hits.length, 0);
            assert.equal(switchedPage.details.providerWithheld, true);
            assert.ok(!switchedPage.text.includes("delta-kept"), switchedPage.text);
        } finally {
            mockedProvider = undefined;
            app.agentState = origAgentState;
        }

        let resetId = 0;

        await app.harness.commit(async (tx) => {
            const reset = await tx.appendEntry(id, {
                kind: "pi.reset",
                head: 0 as unknown as EntryId,
            });

            resetId = Number(reset.id);
        }, context);

        const afterResetPage = await app.transcriptRecall.search(
            id,
            {
                query: "SNAP_CTRL_NEEDLE",
                beforeEntryId: savedBefore,
                snapshotEntryId: savedSnapshot,
                limit: 10,
            },
            { turnKey: "snap-priv-3" },
        );

        assert.equal(afterResetPage.details.totalHits, 0);
        assert.equal(afterResetPage.details.hits.length, 0);
        assert.ok(!afterResetPage.text.includes("delta-kept"), afterResetPage.text);
        assert.ok(!afterResetPage.text.includes("beta-replaced-text"), afterResetPage.text);

        const verifiedAfterReset = await app.transcriptRecall.verifyCompactionSources(
            id,
            [keepId, replaceId, newestId],
            { at: savedSnapshot as unknown as EntryId },
        );

        assert.equal(verifiedAfterReset.valid.size, 0);
        assert.equal(verifiedAfterReset.latestResetId, resetId);

        await assert.rejects(
            () =>
                app.transcriptRecall.read(
                    id,
                    { entryId: keepId, before: 0, after: 0 },
                    { turnKey: "snap-priv-3" },
                ),
            /Entry not found/,
        );
    } finally {
        removeHidden();
    }
});

test("dense-match transcript_search pagination visits every eligible hit once across >12 hits and scan-cap boundaries", async () => {
    const { app, id } = await recallSession(openApps, "dense-match-paging");

    await say(app, id, "seed dense-match paging");

    const expectedHitIds: number[] = [];
    const now = Date.now();

    await app.harness.commit(async (tx) => {
        for (let i = 1; i <= 15; i++) {
            const roleKind = i % 3;

            if (roleKind === 1) {
                const entry = await tx.appendEntry(
                    id,
                    userTurn(`DENSE_PAGING_TOKEN old-user-${String(i)}`, now + i),
                );

                expectedHitIds.push(Number(entry.id));
            } else if (roleKind === 2) {
                const entry = await tx.appendEntry(
                    id,
                    assistantTurn(`DENSE_PAGING_TOKEN old-assistant-${String(i)}`, {
                        timestamp: now + i,
                    }),
                );

                expectedHitIds.push(Number(entry.id));
            } else {
                const entry = await tx.appendEntry(
                    id,
                    toolResultTurn(
                        `dense-old-${String(i)}`,
                        "bash",
                        `DENSE_PAGING_TOKEN old-tool-${String(i)}`,
                        { timestamp: now + i },
                    ),
                );

                expectedHitIds.push(Number(entry.id));
            }
        }
    }, context);

    await appendSyntheticFiller(app, id, RECALL_MAX_SCAN_ENTRIES + 300, { prefix: "dense-gap" });

    await app.harness.commit(async (tx) => {
        for (let i = 1; i <= 20; i++) {
            const roleKind = i % 3;

            if (roleKind === 1) {
                const entry = await tx.appendEntry(
                    id,
                    userTurn(`DENSE_PAGING_TOKEN new-user-${String(i)}`, now + 50_000 + i),
                );

                expectedHitIds.push(Number(entry.id));
            } else if (roleKind === 2) {
                const entry = await tx.appendEntry(
                    id,
                    assistantTurn(`DENSE_PAGING_TOKEN new-assistant-${String(i)}`, {
                        timestamp: now + 50_000 + i,
                    }),
                );

                expectedHitIds.push(Number(entry.id));
            } else {
                const entry = await tx.appendEntry(
                    id,
                    toolResultTurn(
                        `dense-new-${String(i)}`,
                        "bash",
                        `DENSE_PAGING_TOKEN new-tool-${String(i)}`,
                        { timestamp: now + 50_000 + i },
                    ),
                );

                expectedHitIds.push(Number(entry.id));
            }
        }
    }, context);

    const expectedDesc = [...expectedHitIds].sort((a, b) => b - a);
    const collected: number[] = [];
    let beforeEntryId: number | undefined;
    let snapshotEntryId: number | undefined;
    let pages = 0;

    while (pages < 20) {
        pages++;
        const res = await app.transcriptRecall.search(
            id,
            {
                query: "DENSE_PAGING_TOKEN",
                role: "all",
                limit: 8,
                ...(beforeEntryId === undefined ? {} : { beforeEntryId }),
                ...(snapshotEntryId === undefined ? {} : { snapshotEntryId }),
            },
            { turnKey: `dense-page-${String(pages)}` },
        );

        snapshotEntryId ??= res.details.snapshotEntryId;
        assert.equal(res.details.snapshotEntryId, snapshotEntryId);

        for (const hit of res.details.hits) {
            collected.push(hit.entryId);
        }

        if (res.details.nextBeforeEntryId === undefined) {
            assert.equal(res.details.truncated, undefined);
            break;
        }

        if (beforeEntryId !== undefined) {
            assert.ok(
                res.details.nextBeforeEntryId < beforeEntryId,
                `cursor must strictly decrease: ${String(res.details.nextBeforeEntryId)} < ${String(beforeEntryId)}`,
            );
        }

        beforeEntryId = res.details.nextBeforeEntryId;
    }

    assert.deepEqual(
        collected,
        expectedDesc,
        `every one of the ${String(expectedDesc.length)} dense hits must be visited exactly once in descending order`,
    );
});

test("control ceilings return truthful terminal limitExceeded without looping or weakening privacy, and recover after reset", async () => {
    const dataDir = join(root, "control-ceilings");
    const app = await openApp(makeSimpleProvider() as never, dataDir);

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);

    const editsSession = await newSession(app, work);

    await say(app, editsSession, "seed edits ceiling");
    let editsTargetId = 0;

    await app.harness.commit(async (tx) => {
        const target = await tx.appendEntry(
            editsSession,
            userTurn("CEILING_EDITS_NEEDLE EDITS_BODY_MUST_NOT_LEAK"),
        );

        editsTargetId = Number(target.id);
        const edits = Array.from({ length: 2_050 }, (_, idx) => ({
            target: (900_000 + idx) as unknown as EntryId,
            action: "omit" as const,
        }));

        await tx.appendEntry(editsSession, {
            kind: "pi.user",
            model: [{ role: "user", content: "bulk edits", timestamp: Date.now() }],
            edits,
        });
    }, context);

    const editsSearch1 = await app.transcriptRecall.search(
        editsSession,
        { query: "CEILING_EDITS_NEEDLE" },
        { turnKey: "ceil-edits-1" },
    );

    assert.equal(editsSearch1.details.limitExceeded, true);
    assert.equal(editsSearch1.details.limitReason, "edits");
    assert.equal(editsSearch1.details.indexingInProgress, undefined);
    assert.equal(editsSearch1.details.nextBeforeEntryId, undefined);
    assert.equal(editsSearch1.details.hits.length, 0);
    assert.ok(!editsSearch1.text.includes("EDITS_BODY_MUST_NOT_LEAK"));
    assert.match(editsSearch1.text, /limitExceeded=true|do not loop/i);

    const editsSearch2 = await app.transcriptRecall.search(
        editsSession,
        { query: "CEILING_EDITS_NEEDLE" },
        { turnKey: "ceil-edits-1" },
    );

    assert.equal(editsSearch2.details.limitExceeded, true);
    assert.equal(editsSearch2.details.limitReason, "edits");
    assert.equal(editsSearch2.details.nextBeforeEntryId, undefined);

    const editsRead = await app.transcriptRecall.read(
        editsSession,
        { entryId: editsTargetId, before: 0, after: 0 },
        { turnKey: "ceil-edits-1" },
    );

    assert.equal(editsRead.details.limitExceeded, true);
    assert.equal(editsRead.details.limitReason, "edits");
    assert.equal(editsRead.details.incomplete, undefined);
    assert.equal(editsRead.details.entries.length, 0);
    assert.ok(!editsRead.text.includes("EDITS_BODY_MUST_NOT_LEAK"));

    const editsVerify = await app.transcriptRecall.verifyCompactionSources(editsSession, [
        editsTargetId,
    ]);

    assert.equal(editsVerify.incomplete, true);
    assert.equal(editsVerify.limitExceeded, true);
    assert.equal(editsVerify.limitReason, "edits");
    assert.equal(editsVerify.valid.size, 0);

    let postResetId = 0;

    await app.harness.commit(async (tx) => {
        await tx.appendEntry(editsSession, { kind: "pi.reset", head: 0 as unknown as EntryId });
        const fresh = await tx.appendEntry(editsSession, userTurn("AFTER_CEILING_RESET_TOKEN"));

        postResetId = Number(fresh.id);
    }, context);

    const afterResetSearch = await app.transcriptRecall.search(
        editsSession,
        { query: "AFTER_CEILING_RESET_TOKEN" },
        { turnKey: "ceil-edits-2" },
    );

    assert.equal(afterResetSearch.details.limitExceeded, undefined);
    assert.deepEqual(
        afterResetSearch.details.hits.map((h) => h.entryId),
        [postResetId],
    );
    await assert.rejects(
        () =>
            app.transcriptRecall.read(
                editsSession,
                { entryId: editsTargetId, before: 0, after: 0 },
                { turnKey: "ceil-edits-2" },
            ),
        /Entry not found/,
    );

    const providersSession = await newSession(app, work);

    await say(app, providersSession, "seed providers ceiling");
    let provTargetId = 0;

    await app.harness.commit(async (tx) => {
        const target = await tx.appendEntry(
            providersSession,
            userTurn("CEILING_PROVIDERS_SENSITIVE_TOKEN"),
        );

        provTargetId = Number(target.id);

        for (let i = 0; i < 1_026; i++) {
            const prov = i % 2 === 0 ? "faux" : "other-provider";

            await tx.appendEntry(
                providersSession,
                assistantTurn(`p${String(i)}`, { provider: prov }),
            );
        }
    }, context);

    const provSearch = await app.transcriptRecall.search(
        providersSession,
        { query: "CEILING_PROVIDERS_SENSITIVE_TOKEN" },
        { turnKey: "ceil-prov-1" },
    );

    assert.equal(provSearch.details.limitExceeded, true);
    assert.equal(provSearch.details.limitReason, "provider_spans");
    assert.equal(provSearch.details.indexingInProgress, undefined);
    assert.equal(provSearch.details.nextBeforeEntryId, undefined);
    assert.equal(provSearch.details.hits.length, 0);

    const provRead = await app.transcriptRecall.read(
        providersSession,
        { entryId: provTargetId, before: 0, after: 0 },
        { turnKey: "ceil-prov-1" },
    );

    assert.equal(provRead.details.limitExceeded, true);
    assert.equal(provRead.details.limitReason, "provider_spans");
    assert.equal(provRead.details.entries.length, 0);

    const markersSession = await newSession(app, work);

    await say(app, markersSession, "seed head markers ceiling");
    let markerTargetId = 0;

    await app.harness.commit(async (tx) => {
        const target = await tx.appendEntry(
            markersSession,
            userTurn("CEILING_MARKERS_NEEDLE MARKERS_BODY_MUST_NOT_LEAK"),
        );

        markerTargetId = Number(target.id);

        for (let i = 0; i < 514; i++) {
            await tx.appendEntry(markersSession, {
                kind: "pi.compaction",
                head: target.id,
                model: [
                    {
                        role: "user",
                        content: `compaction summary #${String(i)}`,
                        timestamp: Date.now() + i,
                    },
                ],
            });
        }
    }, context);

    const markerSearch = await app.transcriptRecall.search(
        markersSession,
        { query: "CEILING_MARKERS_NEEDLE" },
        { turnKey: "ceil-mark-1" },
    );

    assert.equal(markerSearch.details.limitExceeded, true);
    assert.equal(markerSearch.details.limitReason, "head_markers");
    assert.equal(markerSearch.details.indexingInProgress, undefined);
    assert.equal(markerSearch.details.nextBeforeEntryId, undefined);
    assert.equal(markerSearch.details.hits.length, 0);
    assert.ok(!markerSearch.text.includes("MARKERS_BODY_MUST_NOT_LEAK"));

    const markerRead = await app.transcriptRecall.read(
        markersSession,
        { entryId: markerTargetId, before: 0, after: 0 },
        { turnKey: "ceil-mark-1" },
    );

    assert.equal(markerRead.details.limitExceeded, true);
    assert.equal(markerRead.details.limitReason, "head_markers");
    assert.equal(markerRead.details.incomplete, undefined);
    assert.equal(markerRead.details.entries.length, 0);

    const markerVerify = await app.transcriptRecall.verifyCompactionSources(markersSession, [
        markerTargetId,
    ]);

    assert.equal(markerVerify.incomplete, true);
    assert.equal(markerVerify.limitExceeded, true);
    assert.equal(markerVerify.limitReason, "head_markers");
    assert.equal(markerVerify.valid.size, 0);
});

test("pi.system omit edits do not count toward the control edit ceiling", async () => {
    const app = await openApp(makeSimpleProvider() as never, join(root, "system-edits"));

    openApps.push(app);
    await app.setExtensionEnabled(owner(app), TRANSCRIPT_RECALL_FILE, true);

    const id = await newSession(app, work);

    await say(app, id, "SYSTEM_EDITS_NEEDLE");
    await app.harness.commit(async (tx) => {
        await tx.appendEntry(id, {
            kind: "pi.system",
            data: {},
            edits: Array.from({ length: 3_000 }, () => ({
                target: 1 as unknown as EntryId,
                action: "omit" as const,
            })),
        });
    }, context);

    const res = await app.transcriptRecall.search(
        id,
        { query: "SYSTEM_EDITS_NEEDLE" },
        { turnKey: "system-edits" },
    );

    assert.equal(res.details.limitExceeded, undefined);
    assert.equal(res.details.totalHits, 1);
});

test("a reset committed while search persists the index keeps that call's omit edits and provider spans", async () => {
    const { app, id } = await recallSession(openApps, "depth-persist-reset-race");

    app.setExtensionSettings(owner(app), "transcript-recall", { crossProviderRecall: false });
    await say(app, id, "RACE_BOOT");

    const [omitId] = await appendTurns(app, id, [
        userTurn("RACE_OMITTED_SECRET"),
        assistantTurn("RACE_OTHER_PROVIDER_TEXT", { provider: "faux-b" }),
    ]);

    await app.harness.commit(async (tx) => {
        await tx.appendEntry(id, {
            kind: FROM_PI_ENTRY,
            data: {},
            edits: [{ target: omitId as unknown as EntryId, action: "omit" }],
        });
    }, context);

    const search = (query: string, turnKey: string) =>
        app.transcriptRecall.search(id, { query }, { turnKey });

    await search("RACE_BOOT", "race-0");
    // Past the persist delta, so the next search writes the index and waits for it.
    await appendTurns(app, id, fillerTurns(PERSIST_DELTA_FILLER, "race"));

    const commit = app.harness.commit.bind(app.harness);
    let resets = 0;

    app.harness.commit = (async (...args: Parameters<typeof commit>) => {
        app.harness.commit = commit;
        resets += 1;
        await app.commands.reset(id, owner(app), "RACE_RESET");

        return commit(...args);
    }) as typeof commit;

    const omitted = await search("RACE_OMITTED_SECRET", "race-1");
    const hits = (text: string) =>
        text
            .split("\n")
            .filter((line) => !line.startsWith("Search query="))
            .join("\n");

    app.harness.commit = commit;
    assert.equal(resets, 1, "the reset ran during the call");
    assert.ok(!hits(omitted.text).includes("RACE_OMITTED_SECRET"), omitted.text);

    const { app: app2, id: id2 } = await recallSession(openApps, "depth-persist-reset-race-b");

    app2.setExtensionSettings(owner(app2), "transcript-recall", { crossProviderRecall: false });
    await say(app2, id2, "RACE_BOOT");
    await appendTurns(app2, id2, [
        userTurn("RACE_QUESTION_ANSWERED_BY_B"),
        assistantTurn("RACE_OTHER_PROVIDER_TEXT", { provider: "faux-b" }),
    ]);
    await app2.transcriptRecall.search(id2, { query: "RACE_BOOT" }, { turnKey: "rb-0" });
    await appendTurns(app2, id2, fillerTurns(PERSIST_DELTA_FILLER, "raceb"));

    const commit2 = app2.harness.commit.bind(app2.harness);

    app2.harness.commit = (async (...args: Parameters<typeof commit2>) => {
        app2.harness.commit = commit2;
        await app2.commands.reset(id2, owner(app2), "RACE_RESET_B");

        return commit2(...args);
    }) as typeof commit2;

    const other = await app2.transcriptRecall.search(
        id2,
        { query: "RACE_QUESTION_ANSWERED_BY_B" },
        { turnKey: "rb-1" },
    );

    app2.harness.commit = commit2;
    // The user turn takes the provider of the run that answered it.
    assert.ok(!hits(other.text).includes("RACE_QUESTION_ANSWERED_BY_B"), other.text);
});

test("an empty page that stops at the scan budget says older entries were not searched, and its next call finds the match", async () => {
    const { app, id } = await recallSession(openApps, "depth-empty-truncated");

    await say(app, id, "EMPTY_PAGE_BOOT");

    const [oldId] = await appendTurns(app, id, [userTurn("ASTRA_OLD_USER_FACT")]);

    await appendSyntheticFiller(app, id, RECALL_MAX_SCAN_ENTRIES + 100, { prefix: "astra-gap" });

    const first = await app.transcriptRecall.search(
        id,
        { query: "ASTRA_OLD_USER_FACT", role: "user" },
        { turnKey: "empty-1" },
    );
    const { nextBeforeEntryId, snapshotEntryId } = first.details;

    assert.equal(first.details.hits.length, 0);
    assert.ok(nextBeforeEntryId !== undefined && snapshotEntryId !== undefined);
    assert.ok(!first.text.includes("No matching entries found."), first.text);
    assert.match(first.text, /not searched yet/);

    const call = `transcript_search({"query":"ASTRA_OLD_USER_FACT","role":"user","beforeEntryId":${String(nextBeforeEntryId)},"snapshotEntryId":${String(snapshotEntryId)}})`;

    assert.ok(first.text.includes(call), first.text);

    const next = await app.transcriptRecall.search(
        id,
        {
            query: "ASTRA_OLD_USER_FACT",
            role: "user",
            beforeEntryId: nextBeforeEntryId,
            snapshotEntryId,
        },
        { turnKey: "empty-2" },
    );

    assert.equal(next.details.hits[0]?.entryId, oldId);

    const fenced = "</relay-message> ASTRA_FENCE_QUERY";
    const page = await app.transcriptRecall.search(id, { query: fenced }, { turnKey: "empty-3" });
    const suggested = /Continue with transcript_search\((\{.*\})\)\./.exec(page.text)?.[1];

    assert.ok(suggested !== undefined, page.text);
    assert.equal((JSON.parse(suggested) as { query: string }).query, fenced);
});

test("a match after characters that lowercase longer (İ) gives an offset and snippet in the original text", async () => {
    const { app, id } = await recallSession(openApps, "depth-unicode-offset");

    await say(app, id, "UNICODE_BOOT");

    const [entryId] = await appendTurns(app, id, [
        userTurn(`${"İ".repeat(1_000)} NEEDLE_AFTER_DOTTED tail`),
    ]);
    const found = await app.transcriptRecall.search(
        id,
        { query: "NEEDLE_AFTER_DOTTED" },
        { turnKey: "uni-1" },
    );
    const hit = found.details.hits[0]!;

    assert.equal(hit.entryId, entryId);
    assert.ok(hit.snippet.includes("NEEDLE_AFTER_DOTTED"), hit.snippet);

    const read = await app.transcriptRecall.read(
        id,
        { entryId: entryId!, offset: hit.offset },
        { turnKey: "uni-2" },
    );

    assert.ok(read.text.includes("NEEDLE_AFTER_DOTTED"), read.text);
});

test("a message behind a long fixed preamble: read shows its fenced body, and a deep search hit gives the read offset", async () => {
    const { app, id } = await recallSession(openApps, "depth-preamble-read");
    const preamble = `[via relay] ${"Fixed relay instructions that repeat on every message. ".repeat(35)}`;
    const neighbor = (name: string) => `${name} ${"neighbor context ".repeat(80)}`;

    assert.ok(preamble.length > 1_900);
    await say(app, id, "PREAMBLE_BOOT");

    const [, shortId, , deepId] = await appendTurns(app, id, [
        userTurn(neighbor("NEIGHBOR_BEFORE")),
        userTurn(
            `${preamble}\n<relay-message from="owner">${"Body text. ".repeat(60)}RELAY_BODY_END</relay-message>`,
        ),
        userTurn(neighbor("NEIGHBOR_AFTER")),
        userTurn(
            `${preamble}\n<relay-message from="owner">${"Long body. ".repeat(600)}DEEP_RELAY_NEEDLE tail</relay-message>`,
        ),
    ]);

    const short = await app.transcriptRecall.read(id, { entryId: shortId! }, { turnKey: "pre-1" });

    assert.ok(short.text.includes("RELAY_BODY_END"), short.text);
    assert.equal(short.details.hasMore, undefined);

    const found = await app.transcriptRecall.search(
        id,
        { query: "DEEP_RELAY_NEEDLE" },
        { turnKey: "pre-2" },
    );
    const hit = found.details.hits[0]!;

    assert.equal(hit.entryId, deepId);
    assert.ok(hit.offset !== undefined && hit.offset > 4_000, JSON.stringify(hit));
    assert.ok(found.text.includes(`read offset=${String(hit.offset)}`), found.text);

    const deep = await app.transcriptRecall.read(
        id,
        { entryId: deepId!, offset: hit.offset },
        { turnKey: "pre-3" },
    );

    assert.ok(deep.text.includes("DEEP_RELAY_NEEDLE"), deep.text);
});
