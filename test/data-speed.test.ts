// F bug 5 (beta 5 design §4, Track A1; a release gate on Windows): 150 journaled ops in 1 turn take less than 500 ms, and
// no step holds the event loop for 50 ms or more. The journal groups the ops of 1 turn into 1 store transaction, 1
// Durable commit and 1 step-3 transaction, and the Durable checkpoint runs on a thread of its own.
import assert from "node:assert/strict";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanUp, root } from "./helpers.ts";
import { OWNED_STORES_SEAM, type OwnedStoresSeam, seamOf } from "./fixtures/depth-kit.ts";
import {
    dataWorld,
    LEDGER_FILE,
    LEDGER_MODULE,
    ledgerFiles,
    readTestManifests,
} from "./fixtures/data-kit.ts";

const restore = readTestManifests();
const { storeTesting } = await import("../src/server/owned-store.ts");

after(() => {
    restore();
    cleanUp();
});

test("150 journaled ops take less than 500 ms and never block the event loop for 50 ms", async (t) => {
    const world = await dataWorld(join(root, "data-speed"));

    try {
        await world.dropIn(ledgerFiles(join(root, "speed-loads")), LEDGER_FILE);
        // A first op opens the store.
        assert.equal((await world.call(`x/${LEDGER_MODULE}/many/1`, { body: {} })).status, 200);

        const seam = seamOf<OwnedStoresSeam>(world.app.depth.ownedStores, OWNED_STORES_SEAM)!;
        const before = (await seam.state(LEDGER_MODULE)).appliedOps.length;
        const delay = monitorEventLoopDelay({ resolution: 5 });

        // Each store commit holds the thread 20 ms, as a Windows sync does (about 20 ms for each op in beta 4).
        storeTesting.syncMs = 20;
        t.after(() => {
            storeTesting.syncMs = 0;
        });

        delay.enable();

        const reply = await world.call<{ ms: number; applied: number }>(
            `x/${LEDGER_MODULE}/many/150`,
            { body: {} },
        );

        // Step 3 and the checkpoint run after the answer: wait for them too.
        const started = Date.now();

        while ((await seam.state(LEDGER_MODULE)).appliedOps.length < before + 150) {
            assert.ok(Date.now() - started < 10_000, "step 3 of every op");
            await new Promise((resolve) => setTimeout(resolve, 50));
        }

        delay.disable();
        storeTesting.syncMs = 0;

        assert.equal(reply.status, 200, reply.text);
        assert.equal(reply.body.applied, 150);
        assert.ok(reply.body.ms < 500, `150 ops took ${Math.round(reply.body.ms)} ms`);

        const longest = delay.max / 1e6;

        assert.ok(longest < 50, `the event loop was held ${Math.round(longest)} ms`);
    } finally {
        await world.close();
    }
});
