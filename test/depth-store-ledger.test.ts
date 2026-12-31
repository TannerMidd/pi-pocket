// Part 1, acceptance test 3 (Tier B, Track 2): restoring a snapshot never applies an op a second time, also when the op
// aged out of the 1,024-op window of `pocket.store-op-ledger.<module>` long before, and also when its Step 2 committed
// while the snapshot was being taken (the capture-vs-registration race). An untracked backup's aged-out op is
// quarantined, never applied. `withDurable` commits in strict `opSeq` order.
import { cleanUp, until } from "./helpers.ts";
import { gate, openWorld, type OwnedStoresSeam } from "./fixtures/depth-kit.ts";
import type { DepthWorld } from "./fixtures/depth-kit.ts";
import type { OwnedStoreSnapshotManifest } from "../src/server/api/owned-store.ts";
import {
    durable,
    restore,
    snapshot,
    startEvents,
    STORE_MODULE,
    storeSeam,
} from "./fixtures/depth-store.ts";
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";

after(cleanUp);

const WINDOW = 1024;
/** Enough ops after the old ones to push them out of the window. */
const AFTER = 1050;

async function setUp(t: TestContext): Promise<{ world: DepthWorld; seam?: OwnedStoresSeam }> {
    const world = await openWorld(["ownedStores"]);

    if (!(await startEvents(t, world))) {
        return { world };
    }

    return { world, seam: storeSeam(t, world) };
}

/**
 * Take a snapshot while `op` is pending: its Step 1 commits before the snapshot starts, and Step 3 waits until the
 * snapshot captured it, so the op is in the snapshot's `_pocket_intents`. Its Step 2 commits `after-capture` (after
 * `VACUUM INTO`, before the pins register) or `during-capture` (while the snapshot is in flight). The FIFO queue puts
 * the pin registration after Step 2 in both cases, so the op is pinned through `recent`; `awaitingPin` is only a
 * defensive path (lead decision) and the tests do not assert it.
 */
async function snapshotAround(
    world: DepthWorld,
    seam: OwnedStoresSeam,
    op: string,
    step2: "after-capture" | "during-capture",
): Promise<OwnedStoreSnapshotManifest> {
    const reached = gate();
    const go = gate();
    const committed = gate();
    const captured = gate();
    const out = [
        seam.pauseAt(STORE_MODULE, "after-step-1", async (at) => {
            if (at.op === op) {
                reached.open();
                await go.promise;
            }
        }),
        seam.pauseAt(STORE_MODULE, "after-step-2", (at) => {
            if (at.op === op) {
                committed.open();
            }
        }),
        seam.pauseAt(STORE_MODULE, "before-step-3", async (at) => {
            if (at.op === op) {
                await captured.promise;
            }
        }),
        seam.pauseAt(STORE_MODULE, "snapshot-captured", async () => {
            captured.open();

            if (step2 === "after-capture") {
                go.open();
                await committed.promise;
            }
        }),
    ];

    try {
        const done = durable(world, [op]);

        await reached.promise;

        const taking = snapshot(world);

        if (step2 === "during-capture") {
            go.open();
            await committed.promise;
        }

        const manifest = await taking;

        await done;

        return manifest;
    } finally {
        out.forEach((take) => take());
    }
}

/**
 * `count` more ops through `withDurable`, in batches. `recent` may keep more than 1,024 while ops wait for Step 3, so
 * wait until none does, then one more op trims it.
 */
async function many(world: DepthWorld, seam: OwnedStoresSeam, prefix: string, count: number) {
    for (let start = 0; start < count; start += 150) {
        const ops = Array.from(
            { length: Math.min(150, count - start) },
            (_, index) => `${prefix}-${start + index}`,
        );

        await durable(world, ops);
    }

    await until(
        async () => (await seam.state(STORE_MODULE)).pendingIntents.length === 0,
        "every Step 3",
    );
    await durable(world, [`${prefix}-tail`]);
}

test("Undo to snapshots past the 1,024-op window never applies an op again", async (t) => {
    const { world, seam } = await setUp(t);

    try {
        if (seam === undefined) {
            return;
        }

        // S0: op-old-1's Step 1 commits before the capture, its Step 2 after it. S1, the race: op-race-1's Step 2
        // commits while the snapshot is in flight. Both are in the snapshot pending, and both end pinned at once.
        const s0 = await snapshotAround(world, seam, "op-old-1", "after-capture");
        const s1 = await snapshotAround(world, seam, "op-race-1", "during-capture");
        let ledger = (await seam.state(STORE_MODULE)).ledger;

        for (const [manifest, op] of [
            [s0, "op-old-1"],
            [s1, "op-race-1"],
        ] as const) {
            assert.deepEqual(
                manifest.pendingIntentOps.map((each) => each.op),
                [op],
            );
            assert.ok(
                ledger.pinned[manifest.id]?.some((each) => each.op === op),
                `${op} pinned`,
            );
        }

        // Both ops leave the window.
        await many(world, seam, "op", AFTER);
        ledger = (await seam.state(STORE_MODULE)).ledger;

        const seqOf = (op: string) =>
            [...Object.values(ledger.pinned).flat()].find((entry) => entry.op === op)!.opSeq;

        assert.ok(ledger.recent.length <= WINDOW, String(ledger.recent.length));
        assert.ok(ledger.evictedThroughOpSeq >= seqOf("op-old-1"));
        assert.ok(ledger.evictedThroughOpSeq >= seqOf("op-race-1"));
        assert.equal(
            ledger.recent.some(({ op }) => op === "op-old-1" || op === "op-race-1"),
            false,
        );

        // Case 1 on both restores: found in pinned, never applied again, and the intent is gone.
        const applied = ledger.lastDurableSeq;

        for (const [id, op] of [
            [s0.id, "op-old-1"],
            [s1.id, "op-race-1"],
        ] as const) {
            const result = await restore(world, id);

            assert.deepEqual(result.alreadyAppliedOps, [op], id);
            assert.deepEqual(result.rolledForwardOps, [], id);
            assert.deepEqual(result.skippedAgedOutOps, [], id);

            const state = await seam.state(STORE_MODULE);

            assert.deepEqual(state.pendingIntents, [], id);
            assert.deepEqual(state.quarantinedIntents, [], id);
            assert.equal(state.ledger.lastDurableSeq, applied, `${op} not applied again`);
        }
    } finally {
        await world.close();
    }
});

test("an untracked backup's aged-out op is quarantined and never applied again", async (t) => {
    const { world, seam } = await setUp(t);

    try {
        if (seam === undefined) {
            return;
        }

        const backup = await snapshotAround(world, seam, "op-lost-1", "after-capture");

        // Without its pins the snapshot is like a backup that the owner copied in from elsewhere (Case 4).
        await seam.forgetPins(STORE_MODULE, backup.id);
        await many(world, seam, "op", AFTER);

        const applied = (await seam.state(STORE_MODULE)).ledger.lastDurableSeq;
        const result = await restore(world, backup.id);
        const state = await seam.state(STORE_MODULE);

        assert.deepEqual(result.skippedAgedOutOps, ["op-lost-1"]);
        assert.deepEqual(result.rolledForwardOps, []);
        assert.deepEqual(state.pendingIntents, []);
        assert.deepEqual(
            state.quarantinedIntents.map(({ op, reason }) => ({ op, reason })),
            [{ op: "op-lost-1", reason: "aged_out" }],
        );
        assert.equal(state.ledger.lastDurableSeq, applied, "not applied again");
    } finally {
        await world.close();
    }
});

test("concurrent withDurable calls commit in strict opSeq order", async (t) => {
    const { world, seam } = await setUp(t);

    try {
        if (seam === undefined) {
            return;
        }

        const ops = Array.from({ length: 8 }, (_, index) => `op-par-${index}`);

        const applied = (await seam.state(STORE_MODULE)).ledger.lastDurableSeq;

        await Promise.all(ops.map((op) => durable(world, [op])));

        const { recent, lastDurableSeq } = (await seam.state(STORE_MODULE)).ledger;
        const ours = recent.filter(({ op }) => ops.includes(op));

        assert.equal(ours.length, ops.length);

        for (let index = 1; index < ours.length; index++) {
            assert.ok(ours[index]!.opSeq > ours[index - 1]!.opSeq, "opSeq rises");
            assert.ok(
                ours[index]!.durableSeq > ours[index - 1]!.durableSeq,
                "Step 2 in opSeq order",
            );
        }

        assert.equal(lastDurableSeq, applied + ops.length, "each op applied once");
    } finally {
        await world.close();
    }
});

/** Track 2's pure restore rule (`owned-store-intents.ts`), asked for by Track 6: one of the 4 cases of design §1(b). */
type RestoreCase = (input: {
    inLedger: boolean;
    applied: boolean;
    opSeq: number;
    evictedThroughOpSeq: number;
}) => 1 | 2 | 3 | 4;

test("the restore rule: ledger first, then applied ops, then the window; out of order fails closed", async (t) => {
    const path = "../src/server/owned-store-intents.ts";
    const intents: { restoreCase?: RestoreCase } | undefined = await import(path).catch(
        () => undefined,
    );
    const restoreCase = intents?.restoreCase;

    if (restoreCase === undefined) {
        t.skip("Track 2 has not landed restoreCase in owned-store-intents.ts");

        return;
    }

    const c = (inLedger: boolean, applied: boolean, opSeq: number, evictedThroughOpSeq: number) =>
        restoreCase({ inLedger, applied, opSeq, evictedThroughOpSeq });

    assert.equal(c(true, false, 5, 10), 1);
    assert.equal(c(true, true, 50, 0), 1);
    assert.equal(c(false, true, 5, 10), 2);
    assert.equal(c(false, false, 11, 10), 3);
    assert.equal(c(false, false, 10, 10), 4);
    // opE (opSeq 100) aged out while opL (opSeq 50) is still in `recent`: opE fails closed, opL is found.
    assert.equal(c(false, false, 100, 100), 4);
    assert.equal(c(true, false, 50, 100), 1);
});
