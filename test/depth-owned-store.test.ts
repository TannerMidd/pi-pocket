// Part 1, acceptance test 2 (Tier B, Track 2): an owned store refuses a write past its quota and stays healthy; a
// migration that fails is caught at activation and nothing is lost, even writes made meanwhile; Undo across a finished
// migration brings the store back; an op cut off by a crash inside `withDurable` is finished by the host alone, with the
// extension off, and applied exactly once. The design's timings (indexed page < 5 ms) are Track 2's benchmarks.
import { cleanUp, root } from "./helpers.ts";
import {
    gate,
    openWorld,
    OWNED_STORES_SEAM,
    type OwnedStoresSeam,
    seamOf,
    type StorePause,
} from "./fixtures/depth-kit.ts";
import {
    durable,
    eventsModule,
    durableRecord,
    logCounts,
    ok,
    rowIds,
    startEvents,
    STORE_FILE,
    STORE_MODULE,
    storeSeam,
} from "./fixtures/depth-store.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

after(cleanUp);

const ids = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${prefix}-${String(index).padStart(4, "0")}`);

test("a write past the quota is refused before it commits, and the store stays open", async (t) => {
    const world = await openWorld(["ownedStores"]);

    try {
        if (!(await startEvents(t, world))) {
            return;
        }

        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ids("a", 20), pad: 1024 } }));
        await ok(
            world.call(`extension-stores/${STORE_MODULE}/quota`, {
                method: "PATCH",
                body: { quotaMiB: 4 },
            }),
        );

        const big = await world.call(`x/${STORE_MODULE}/put`, {
            body: { ids: ids("big", 64), pad: 128 * 1024 },
        });

        assert.equal(big.status, 507, big.text);
        // Nothing of the refused write landed; reads and deletes still work, and so does a small write.
        assert.deepEqual(await rowIds(world), ids("a", 20));
        await ok(world.call(`x/${STORE_MODULE}/delete`, { body: { ids: ids("a", 10) } }));
        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ["small"] } }));
        assert.deepEqual(await rowIds(world), [...ids("a", 20).slice(10), "small"]);
    } finally {
        await world.close();
    }
});

test("a failing migration rolls back at activation with no write lost; Undo reverts a finished one", async (t) => {
    const world = await openWorld(["ownedStores"]);

    try {
        if (!(await startEvents(t, world))) {
            return;
        }

        // The table version is read through Track 2's test seam; without it, only that part skips.
        const seam = seamOf<OwnedStoresSeam>(world.app.depth.ownedStores, OWNED_STORES_SEAM);
        const version = (expected: number, when: string) =>
            t.test(`the store's table is at v${expected} ${when}`, async (part) => {
                if (seam === undefined) {
                    part.skip("Track 2 has not landed OwnedStores.state (depth-kit.ts)");

                    return;
                }

                assert.equal((await seam.state(STORE_MODULE)).tableVersions.events, expected);
            });

        const before = ids("v1", 200);

        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: before } }));

        // Writes keep coming while v2 activates: the fence holds them, and the rollback drops none.
        const applying = world.applyStaged(STORE_FILE, {
            [STORE_FILE]: eventsModule({ version: 2, fails: true }),
        });
        const meanwhile = ids("live", 20).map(async (id) => {
            const reply = await world.call(`x/${STORE_MODULE}/put`, { body: { ids: [id] } });

            return reply.status === 200 ? id : undefined;
        });

        await assert.rejects(applying, /row 180|migrat/i);

        const landedMeanwhile = (await Promise.all(meanwhile)).filter((id) => id !== undefined);

        assert.equal(
            (await world.call<{ version: number }>(`x/${STORE_MODULE}/version`)).body.version,
            1,
        );
        await version(1, "after the rollback");
        assert.deepEqual(await rowIds(world), [...before, ...landedMeanwhile].sort());

        // A good v2: the probe has migrated every table before the first request.
        await world.applyStaged(STORE_FILE, { [STORE_FILE]: eventsModule({ version: 2 }) });
        await version(2, "before the first request");

        const migrated = await rowIds(world);

        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ids("v2", 10) } }));

        // Undo: the store is the snapshot from before v2, and v1 opens it.
        await world.undo(STORE_FILE);
        assert.equal(
            (await world.call<{ version: number }>(`x/${STORE_MODULE}/version`)).body.version,
            1,
        );
        await version(1, "after Undo");
        assert.deepEqual(await rowIds(world), migrated);
        await ok(world.call(`x/${STORE_MODULE}/put`, { body: { ids: ["after-undo"] } }));
    } finally {
        await world.close();
    }
});

test("the intent is kept until the Durable commit is checkpointed", async (t) => {
    const world = await openWorld(["ownedStores"]);

    try {
        if (!(await startEvents(t, world))) {
            return;
        }

        const seam = storeSeam(t, world);

        if (seam === undefined) {
            return;
        }

        const seen: StorePause[] = [];
        const applied = (await seam.state(STORE_MODULE)).ledger.lastDurableSeq;

        seam.pauseAt(STORE_MODULE, "before-step-3", (at) => {
            seen.push(at);
        });
        await durable(world, ["op-barrier"]);

        const at = seen.find((each) => each.op === "op-barrier");

        assert.ok(at, "Step 3 ran");
        assert.ok(at.checkpointedSeq! >= at.durableSeq!, JSON.stringify(at));

        const state = await seam.state(STORE_MODULE);

        assert.deepEqual(state.pendingIntents, []);
        assert.ok(state.appliedOps.includes("op-barrier"));
        assert.equal(state.mirror.namespaces.ops?.["op-barrier"], true);
        assert.equal(state.ledger.lastDurableSeq, applied + 1, "applied once");
    } finally {
        await world.close();
    }
});

test("an op cut off by a crash is finished by the host alone, with the extension off, once", async (t) => {
    const world = await openWorld(["ownedStores"]);
    const marker = join(root, "events-loaded");
    const data = world.data;
    let open = true;

    try {
        if (!(await startEvents(t, world, eventsModule({ marker })))) {
            return;
        }

        const seam = storeSeam(t, world);

        if (seam === undefined) {
            return;
        }

        const applied = (await seam.state(STORE_MODULE)).ledger.lastDurableSeq;
        const config = join(data, "config.json");
        const loads = () =>
            existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n").length : 0;

        for (const [index, [point, op]] of (
            [
                ["after-step-1", "op-crash-1"],
                ["after-step-2", "op-crash-2"],
            ] as const
        ).entries()) {
            await world.close();
            open = false;

            const tmp = join(root, `child-${op}`);

            mkdirSync(tmp, { recursive: true });

            const child = spawn(
                process.execPath,
                [join(import.meta.dirname, "fixtures", "depth-store-child.ts"), data, point, op],
                { env: { ...process.env, TMPDIR: tmp }, stdio: ["ignore", "pipe", "inherit"] },
            );
            const paused = gate();
            let said = "";

            child.stdout.on("data", (chunk) => {
                said += chunk;

                if (said.includes("paused")) {
                    paused.open();
                }
            });

            const exited = new Promise((done) => child.once("exit", done));

            await Promise.race([
                paused.promise,
                exited.then(() => assert.fail(`the child ended before ${point}`)),
            ]);
            child.kill("SIGKILL");
            await exited;

            // The owner turns the extension off before the restart: recovery must not need its code.
            const saved = JSON.parse(readFileSync(config, "utf8"));

            saved.enabledExtensions = (saved.enabledExtensions ?? []).filter(
                (file: string) => file !== STORE_FILE,
            );
            saved.disabledExtensions = [...(saved.disabledExtensions ?? []), STORE_FILE];
            writeFileSync(config, JSON.stringify(saved, null, 2), { mode: 0o600 });

            const loadsBefore = loads();

            await world.restart(["ownedStores"]);
            open = true;

            const state = await storeSeam(t, world)!.state(STORE_MODULE);

            assert.equal(loads(), loadsBefore, `${point}: no extension code ran during recovery`);
            assert.deepEqual(state.pendingIntents, [], point);
            assert.deepEqual(state.quarantinedIntents, [], point);
            assert.ok(state.appliedOps.includes(op), point);
            assert.ok(
                state.ledger.recent.some((entry) => entry.op === op),
                point,
            );

            // The Durable side was applied exactly once: rolled forward after Step 1, not again after Step 2.
            assert.equal(state.mirror.namespaces.ops?.[op], true, point);
            assert.equal(
                state.ledger.lastDurableSeq,
                applied + index + 1,
                `${point}: applied once`,
            );
            await world.enable(STORE_FILE, true);
            assert.ok((await rowIds(world)).includes(`d-${op}`), point);
        }
    } finally {
        if (open) {
            await world.close();
        }
    }
});

test("a record.applyChanges op is applied once in Tier A", async (t) => {
    const world = await openWorld(["ownedStores", "recordsV2"]);

    try {
        if (!(await startEvents(t, world))) {
            return;
        }

        const reply = await durableRecord(world, ["op-record"]);

        if (reply.status === 501) {
            t.skip("Track 1 executor: record.applyChanges has no host records executor yet");

            return;
        }

        assert.equal(reply.status, 200, reply.text);
        assert.deepEqual(await logCounts(world), { "op-record": 1 });
    } finally {
        await world.close();
    }
});
