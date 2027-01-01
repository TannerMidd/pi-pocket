// Part 1, acceptance test 2 (Tier B, Track 2): an owned store refuses a write past its quota and stays healthy; a
// migration that fails is caught at activation and nothing is lost, even writes made meanwhile; Undo across a finished
// migration brings the store back; an op cut off by a crash inside `withDurable` is finished by the host alone, with the
// extension off, and applied exactly once. The design's timings (indexed page < 5 ms) are Track 2's benchmarks.
import { cleanUp, root, until } from "./helpers.ts";
import { gate, openWorld, type StorePause } from "./fixtures/depth-kit.ts";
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
        await startEvents(t, world);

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
        await startEvents(t, world);

        const seam = storeSeam(t, world);
        const version = async (expected: number, when: string) =>
            assert.equal(
                (await seam.state(STORE_MODULE)).tableVersions.events,
                expected,
                `the store's table is at v${expected} ${when}`,
            );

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

        // When an assert below fails, the world closes under these calls: the failure, not their refused fetch, is
        // what the test reports.
        for (const each of meanwhile) {
            each.catch(() => {});
        }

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
        await startEvents(t, world);

        const seam = storeSeam(t, world);

        const seen: StorePause[] = [];
        const applied = (await seam.state(STORE_MODULE)).ledger.lastDurableSeq;

        seam.pauseAt(STORE_MODULE, "before-step-3", (at) => {
            seen.push(at);
        });
        await durable(world, ["op-barrier"]);
        // Step 3 runs after the call returned: the caller has its answer once Step 2 committed.
        await until(
            async () => (await seam.state(STORE_MODULE)).pendingIntents.length === 0,
            "Step 3",
        );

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
        await startEvents(t, world, eventsModule({ marker }));

        const seam = storeSeam(t, world);

        const applied = (await seam.state(STORE_MODULE)).ledger.lastDurableSeq;
        const config = join(data, "config.json");
        const loads = () =>
            existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n").length : 0;

        // Each crash point twice: with a `kv.patch`, and with a Tier A row through the records executor.
        for (const [index, [point, op, record]] of (
            [
                ["after-step-1", "op-crash-1", false],
                ["after-step-2", "op-crash-2", false],
                ["after-step-1", "op-crash-3", true],
                ["after-step-2", "op-crash-4", true],
            ] as const
        ).entries()) {
            await world.close();
            open = false;

            const tmp = join(root, `child-${op}`);

            mkdirSync(tmp, { recursive: true });

            const child = spawn(
                process.execPath,
                [
                    join(import.meta.dirname, "fixtures", "depth-store-child.ts"),
                    data,
                    point,
                    op,
                    record ? "record" : "kv",
                ],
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

            const state = await storeSeam(t, world).state(STORE_MODULE);

            assert.equal(loads(), loadsBefore, `${point}: no extension code ran during recovery`);
            assert.deepEqual(state.pendingIntents, [], point);
            assert.deepEqual(state.quarantinedIntents, [], point);
            assert.ok(state.appliedOps.includes(op), point);
            assert.ok(
                state.ledger.recent.some((entry) => entry.op === op),
                point,
            );

            // The Durable side was applied exactly once: rolled forward after Step 1, not again after Step 2.
            if (!record) {
                assert.equal(state.mirror.namespaces.ops?.[op], true, point);
            }

            assert.equal(
                state.ledger.lastDurableSeq,
                applied + index + 1,
                `${point}: applied once`,
            );
            await world.enable(STORE_FILE, true);
            assert.ok((await rowIds(world)).includes(`d-${op}`), point);

            if (record) {
                assert.equal((await logCounts(world))[op], 1, `${point}: one Tier A row`);
            }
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
        await startEvents(t, world);

        const reply = await durableRecord(world, ["op-record"]);

        assert.equal(reply.status, 200, reply.text);
        assert.deepEqual(await logCounts(world), { "op-record": 1 });
    } finally {
        await world.close();
    }
});
