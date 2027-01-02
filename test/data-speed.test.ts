// F bug 5 (beta 5 design §4, Track A1; a release gate on Windows): 150 journaled ops in 1 turn take less than 500 ms, and
// no step holds the event loop for 50 ms or more. The journal groups the ops of 1 turn into 1 store transaction, 1
// Durable commit and 1 step-3 transaction, and the Durable checkpoint runs on a thread of its own.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanUp, root } from "./helpers.ts";
import { OWNED_STORES_SEAM, type OwnedStoresSeam, seamOf } from "./fixtures/depth-kit.ts";
import { dataWorld, LEDGER_FILE, LEDGER_MODULE, ledgerFiles } from "./fixtures/data-kit.ts";

const { storeTesting } = await import("../src/server/owned-store.ts");

after(cleanUp);

test("150 journaled ops take less than 500 ms and never block the event loop for 50 ms", async (t) => {
    const world = await dataWorld(join(root, "data-speed"));

    try {
        await world.dropIn(ledgerFiles(join(root, "speed-loads")), LEDGER_FILE);
        // A first op opens the store.
        assert.equal((await world.call(`x/${LEDGER_MODULE}/many/1`, { body: {} })).status, 200);

        const seam = seamOf<OwnedStoresSeam>(world.app.depth.ownedStores, OWNED_STORES_SEAM)!;
        const before = (await seam.state(LEDGER_MODULE)).appliedOps.length;
        // The longest turn of the event loop: the time between 2 turns of a chain of `setImmediate`. A histogram of
        // `monitorEventLoopDelay` samples only in the timer phase: it saw nothing of a 27 ms block on macOS.
        const turns = { longest: 0, last: performance.now(), on: true };

        const turn = () => {
            const now = performance.now();

            turns.longest = Math.max(turns.longest, now - turns.last);
            turns.last = now;

            if (turns.on) {
                setImmediate(turn);
            }
        };

        // Each store commit holds the thread 20 ms, as a Windows sync does (about 20 ms for each op in beta 4). On Windows
        // the commit's own sync holds it: a stand-in there would count the sync twice.
        storeTesting.syncMs = process.platform === "win32" ? 0 : 20;
        t.after(() => {
            storeTesting.syncMs = 0;
        });

        setImmediate(turn);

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

        // 2 turns more: the turn that ends last is counted too.
        for (let at = 0; at < 2; at++) {
            await new Promise((resolve) => setImmediate(resolve));
        }

        turns.on = false;
        storeTesting.syncMs = 0;

        assert.equal(reply.status, 200, reply.text);
        assert.equal(reply.body.applied, 150);
        assert.ok(reply.body.ms < 500, `150 ops took ${Math.round(reply.body.ms)} ms`);

        const longest = turns.longest;

        assert.ok(longest < 50, `the event loop was held ${Math.round(longest)} ms`);
    } finally {
        await world.close();
    }
});
