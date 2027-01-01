// The intent journal of owned stores: step 3 waits for the checkpoint barrier, recovery at open runs no module code and
// applies no op twice, and a restore past the 1,024-op ledger window decides each intent by the 4-case rule
// (depth design §1(b), acceptance tests 2 and 3).
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { DurableIntentOp } from "../src/server/api/owned-store.ts";
import { int, str, table } from "../src/server/api/owned-store-entry.ts";
import { storeMirrorDoc, storeOpLedgerDoc } from "../src/server/owned-store-docs.ts";
import type { JournalPause, StorePause } from "../src/server/owned-store-intents.ts";
import { OwnedStoreRegistry, type StoreEntry } from "../src/server/owned-store-registry.ts";
import { childSnapshotWorker, type SnapshotWorker } from "../src/server/owned-store-snapshot.ts";
import { context, openFixture, spec, type Fixture } from "./owned-store-fixture.ts";

const Items = table("items", {
    version: 1,
    columns: { id: str(), amount: int() },
    key: ["id"],
});
const checked = spec("ledger", { tables: [Items], durableIntents: true });
const patch = (op: string): DurableIntentOp => ({
    kind: "kv.patch",
    namespace: "ops",
    patch: { [op]: true },
});

const ledger = (f: Fixture) => f.harness.snapshot(storeOpLedgerDoc("ledger"), context);
const mirror = (f: Fixture) => f.harness.snapshot(storeMirrorDoc("ledger"), context);

async function intents(entry: StoreEntry): Promise<string[]> {
    const ops: string[] = [];

    for await (const row of entry
        .live()
        .reserved.intents.rows(
            (await import("@earendil-works/chord")).query(
                (await import("../src/server/owned-store-intents.ts")).IntentsTable,
            ),
            context,
        )) {
        ops.push(row.op);
    }

    return ops;
}

/** Writes an intent row as step 1 does, with no Durable commit: what a crash right after step 1 leaves. */
async function leaveIntent(entry: StoreEntry, op: string, opSeq: number): Promise<void> {
    await entry.live().self.tx(async (tx) => {
        tx.put(entry.live().tables.get("items")!.table as never, { id: op, amount: 1 } as never);
        tx.put(entry.live().reserved.intents, {
            op,
            opSeq,
            at: Date.now(),
            opKind: "kv.patch",
            payload: patch(op) as never,
        });
    }, context);
}

/** Pauses the journal at one point of one op until `release()`. */
function gate(point: JournalPause, op: string) {
    let release!: () => void;
    let reached!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const arrived = new Promise<void>((resolve) => (reached = resolve));

    return {
        pause: async (at: JournalPause, which: StorePause) => {
            if (at === point && which.op === op) {
                reached();
                await released;
            }
        },
        release,
        arrived,
    };
}

test("step 3 waits for the checkpoint barrier, and recovery at open finishes leftover intents once with no module code", async () => {
    const f = await openFixture();

    try {
        let entry = await f.bind(checked);
        const store = f.handle(checked);

        // A reader holds the Durable WAL: the barrier cannot prove step 2, so the intent stays.
        const reader = new DatabaseSync(join(f.dataDir, "pocket.sqlite"), { readOnly: true });

        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM documents").get();
        await store.withDurable(
            "op-1",
            async (tx) => tx.put(Items, { id: "a", amount: 5 }),
            patch("op-1"),
        );
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.deepEqual(await intents(entry), ["op-1"]);
        assert.equal((await mirror(f))?.namespaces.ops?.["op-1"], true);
        reader.exec("COMMIT");
        reader.close();

        for (let wait = 0; wait < 100 && (await intents(entry)).length > 0; wait++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        assert.deepEqual(await intents(entry), []);
        assert.ok(await entry.live().reserved.applied.get({ op: "op-1" }, context));

        // A crash after step 1 (op-2: rows and intent, no Durable) and after step 2 (op-3: Durable has it too).
        const seq = (await ledger(f))!.lastOpSeq;

        await leaveIntent(entry, "op-2", seq + 1);
        await leaveIntent(entry, "op-3", seq + 2);
        await f.harness.commit(async (tx) => {
            const doc = await tx.doc(storeOpLedgerDoc("ledger"));

            doc.lastDurableSeq += 1;
            doc.recent.push({ op: "op-3", opSeq: seq + 2, durableSeq: doc.lastDurableSeq });
            doc.lastOpSeq = seq + 2;
        }, context);

        const durableBefore = (await ledger(f))!.lastDurableSeq;

        // The module is off: the store opens with the host's own object only, and its intents are decided first.
        await f.restart();
        entry = f.registry.entry("ledger");
        await entry.gate.exclusive(() => entry.openFiles());
        assert.deepEqual(entry.spec, undefined);
        assert.deepEqual(entry.lastReconcile, {
            rolledForwardOps: ["op-2"],
            alreadyAppliedOps: ["op-3"],
            skippedAgedOutOps: [],
        });
        assert.deepEqual(await intents(entry), []);
        assert.equal(
            (await ledger(f))!.lastDurableSeq,
            durableBefore + 1,
            "op-2 applied once, op-3 not again",
        );
        assert.equal((await mirror(f))?.namespaces.ops?.["op-2"], true);
        assert.equal((await mirror(f))?.namespaces.ops?.["op-3"], undefined);

        // A second open finds nothing to do.
        await f.restart();
        entry = f.registry.entry("ledger");
        await entry.gate.exclusive(() => entry.openFiles());
        assert.equal(entry.lastReconcile?.rolledForwardOps.length, 0);
        assert.equal(entry.lastReconcile?.alreadyAppliedOps.length, 0);
    } finally {
        await f.close();
    }
});

test("a restore past the 1,024-op window never applies an op twice: pins, the capture race, FIFO, and the 4 cases", async () => {
    const old = gate("before-step-3", "op-old-1");
    const race = gate("after-step-1", "op-race-1");
    let raced: (() => Promise<void>) | undefined;

    // The copy of S1 ends, then op-race-1's step 2 commits, then S1 registers its pins: the race of §9 item 12.
    const worker: SnapshotWorker = async (...args) => {
        const facts = await childSnapshotWorker(...args);

        await raced?.();

        return facts;
    };

    const f = await openFixture({
        worker,
        pause: async (point, op) => {
            await old.pause(point, op);
            await race.pause(point, op);
        },
    });

    try {
        const entry = await f.bind(checked);
        const store = f.handle(checked);
        const write = (op: string) =>
            store.withDurable(op, async (tx) => tx.put(Items, { id: op, amount: 1 }), patch(op));

        // S0 copies op-old-1 while its intent is still there (step 3 held back).
        await write("op-old-1");
        await old.arrived;

        const { id: s0Id, manifest: m0 } = await f.snapshots.take(entry);

        old.release();

        assert.deepEqual(
            m0.pendingIntentOps.map(({ op }) => op),
            ["op-old-1"],
        );

        // S1: op-race-1's step 2 commits after the copy and before the pins register.
        const raceOp = write("op-race-1");

        await race.arrived;

        let raceDone!: Promise<unknown>;

        raced = async () => {
            raced = undefined;
            race.release();
            raceDone = raceOp;
            await new Promise((resolve) => setTimeout(resolve, 50));
        };

        const { id: s1Id, manifest: m1 } = await f.snapshots.take(entry);

        await raceDone;
        assert.deepEqual(
            m1.pendingIntentOps.map(({ op }) => op),
            ["op-race-1"],
        );

        let doc = (await ledger(f))!;

        assert.deepEqual(
            doc.pinned[s0Id]?.map(({ op }) => op),
            ["op-old-1"],
        );
        assert.deepEqual(
            doc.pinned[s1Id]?.map(({ op }) => op),
            ["op-race-1"],
        );

        // FIFO: concurrent calls commit step 2 in op order.
        await Promise.all([write("op-fifo-a"), write("op-fifo-b")]);
        doc = (await ledger(f))!;

        const a = doc.recent.find(({ op }) => op === "op-fifo-a")!;
        const b = doc.recent.find(({ op }) => op === "op-fifo-b")!;

        assert.ok(a.opSeq < b.opSeq && a.durableSeq < b.durableSeq);

        // 1,050 more ops push op-old-1 and op-race-1 out of the window.
        for (let n = 2; n <= 1051; n++) {
            await write(`op-${n}`);
        }

        // A loop of awaits never lets a timer run: the ops wait for step 3 meanwhile, and the window keeps them.
        for (let wait = 0; wait < 200 && entry.journal.awaitingStep3 > 0; wait++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        assert.equal(entry.journal.awaitingStep3, 0);
        await write("op-1052");

        doc = (await ledger(f))!;
        assert.equal(doc.recent.length, 1024);
        assert.equal(
            doc.recent.some(({ op }) => op === "op-old-1" || op === "op-race-1"),
            false,
        );
        assert.ok(doc.evictedThroughOpSeq >= doc.pinned[s1Id]![0]!.opSeq);

        // Case 1 on both snapshots: pinned, so applied already; Durable's count does not move.
        const durableSeq = doc.lastDurableSeq;

        for (const [id, op] of [
            [s0Id, "op-old-1"],
            [s1Id, "op-race-1"],
        ] as const) {
            const preview = await f.recovery.preview("ledger", id);
            const result = await f.recovery.restore("ledger", id, preview.confirm);

            assert.deepEqual(result.alreadyAppliedOps, [op]);
            assert.deepEqual(result.rolledForwardOps, []);
            assert.deepEqual(result.skippedAgedOutOps, []);
            assert.deepEqual(await intents(entry), []);
        }

        assert.equal((await ledger(f))!.lastDurableSeq, durableSeq);

        // Case 2: an intent beside its own applied row is removed, never applied.
        doc = (await ledger(f))!;

        const below = doc.evictedThroughOpSeq;

        await leaveIntent(entry, "op-case-2", below);
        await entry.live().self.tx(async (tx) => {
            tx.put(entry.live().reserved.applied, {
                op: "op-case-2",
                opSeq: below,
                appliedAt: 1,
                durableSeq: 1,
            });
        }, context);
        // Case 3: never applied, above every op dropped from the window: applied once.
        await leaveIntent(entry, "op-case-3", doc.lastOpSeq + 1);
        // Case 4: never seen, at or below the highest op dropped (an untracked backup, or opE of an out-of-order
        // replay whose op was dropped while an older op stayed): quarantined, never applied.
        await leaveIntent(entry, "op-case-4", below);

        const report = await entry.journal.reconcile();

        assert.deepEqual(report, {
            rolledForwardOps: ["op-case-3"],
            alreadyAppliedOps: ["op-case-2"],
            skippedAgedOutOps: ["op-case-4"],
        });
        assert.equal((await ledger(f))!.lastDurableSeq, durableSeq + 1);
        assert.equal((await mirror(f))?.namespaces.ops?.["op-case-4"], undefined);
        assert.ok(await entry.live().reserved.quarantined.get({ op: "op-case-4" }, context));
        assert.equal((await store.stats()).quarantinedIntents, 1);
        assert.equal((await store.stats()).pendingIntents, 0);
    } finally {
        await f.close();
    }
});

test("an open whose reconcile fails closes the store again, and the next open decides the intents", async () => {
    const f = await openFixture();

    try {
        const entry = await f.bind(checked);
        const seq = (await ledger(f))?.lastOpSeq ?? 0;

        // A crash after step 1: rows and intent, no Durable commit.
        await leaveIntent(entry, "op-left", seq + 1);
        await f.restart();

        // Durable is not there for the first open's reconcile.
        let down = 1;
        const registry = new OwnedStoreRegistry({
            ...f.registry.options,
            durable: {
                harness: async () => {
                    if (down-- > 0) {
                        throw new Error("Durable is not open yet");
                    }

                    return f.harness;
                },
            },
        });
        const again = registry.entry("ledger");

        try {
            await assert.rejects(
                again.gate.exclusive(() => again.openFiles()),
                /Durable is not open yet/,
            );
            assert.equal(again.open, false, "a store with undecided intents does not stay open");

            await again.gate.exclusive(() => again.openFiles());
            assert.deepEqual(again.lastReconcile?.rolledForwardOps, ["op-left"]);
            assert.deepEqual(await intents(again), []);
            assert.equal((await mirror(f))?.namespaces.ops?.["op-left"], true);
        } finally {
            await registry.closeAll();
        }
    } finally {
        await f.close();
    }
});

test("step 3 never runs beside an exclusive turn of the store (a migration, a restore)", async () => {
    const held = gate("before-step-3", "op-1");
    const f = await openFixture({ pause: held.pause });

    try {
        const entry = await f.bind(checked);
        const store = f.handle(checked);

        await store.withDurable(
            "op-1",
            async (tx) => tx.put(Items, { id: "a", amount: 1 }),
            patch("op-1"),
        );
        await held.arrived;

        // Step 3 may go on now, but the store is in an exclusive turn: it waits for its end.
        const during = await entry.gate.exclusive(async () => {
            held.release();
            await new Promise((resolve) => setTimeout(resolve, 300));

            return intents(entry);
        });

        assert.deepEqual(during, ["op-1"]);

        for (let wait = 0; wait < 100 && (await intents(entry)).length > 0; wait++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        assert.deepEqual(await intents(entry), []);
        assert.ok(await entry.live().reserved.applied.get({ op: "op-1" }, context));
    } finally {
        await f.close();
    }
});

test("a Case 1 intent goes only after a checkpoint proves its ledger entry on disk", async () => {
    const f = await openFixture();

    try {
        let entry = await f.bind(checked);
        const seq = (await ledger(f))?.lastOpSeq ?? 0;

        // A crash after step 2: the store has the intent, and Durable has the op, in its WAL only.
        await leaveIntent(entry, "op-wal", seq + 1);
        await f.harness.commit(async (tx) => {
            (await tx.doc(storeOpLedgerDoc("ledger"))).lastOpSeq = seq;
        }, context);

        // A reader holds the Durable WAL: no checkpoint can prove a commit made after it began.
        const reader = new DatabaseSync(join(f.dataDir, "pocket.sqlite"), { readOnly: true });

        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM documents").get();
        await f.harness.commit(async (tx) => {
            const doc = await tx.doc(storeOpLedgerDoc("ledger"));

            doc.lastDurableSeq += 1;
            doc.recent.push({ op: "op-wal", opSeq: seq + 1, durableSeq: doc.lastDurableSeq });
            doc.lastOpSeq = seq + 1;
        }, context);
        await f.restart();
        entry = f.registry.entry("ledger");

        // Case 1 at open: Durable has the op. A power cut now would lose the ledger entry: the intent must stay.
        let opened = false;
        const open = entry.gate.exclusive(() => entry.openFiles()).then(() => (opened = true));

        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(opened, false, "the open waits for the checkpoint before the intent goes");
        reader.exec("COMMIT");
        reader.close();
        await open;
        assert.deepEqual(entry.lastReconcile?.alreadyAppliedOps, ["op-wal"]);
        assert.deepEqual(await intents(entry), []);
        assert.ok(f.barrier.checkpointed > 0);
    } finally {
        await f.close();
    }
});

test("an op id that is pending, applied, or quarantined is refused before any row is written", async () => {
    const f = await openFixture();

    try {
        const entry = await f.bind(checked);
        const store = f.handle(checked);

        const rows = async () => {
            const { storeFile } = await import("../src/server/owned-store-paths.ts");
            const db = new DatabaseSync(storeFile(f.dataDir, "ledger"), { readOnly: true });

            try {
                return (
                    db
                        .prepare(`SELECT id FROM "pocket.ext.ledger.store:items" ORDER BY id`)
                        .all() as {
                        id: string;
                    }[]
                ).map(({ id }) => id);
            } finally {
                db.close();
            }
        };

        const save = (op: string, id: string) =>
            store.withDurable(op, async (tx) => tx.put(Items, { id, amount: 1 }), patch(op));

        // Pending: a reader holds the Durable WAL, so the first op waits for step 3.
        const reader = new DatabaseSync(join(f.dataDir, "pocket.sqlite"), { readOnly: true });

        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM documents").get();
        await save("save-text", "a");
        await assert.rejects(save("save-text", "b"), { status: 409 });
        reader.exec("COMMIT");
        reader.close();

        for (let wait = 0; wait < 100 && (await intents(entry)).length > 0; wait++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        // Applied: the same id again writes nothing, and Durable and the store agree.
        await assert.rejects(save("save-text", "c"), {
            status: 409,
            message: /save-text is the id of an earlier op of ledger/,
        });
        assert.deepEqual(await rows(), ["a"]);
        assert.deepEqual(await intents(entry), []);
        assert.equal((await ledger(f))!.lastOpSeq, 1);
        // A new id goes on.
        await save("save-text-2", "d");
        assert.deepEqual(await rows(), ["a", "d"]);
    } finally {
        await f.close();
    }
});
