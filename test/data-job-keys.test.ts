// A used key of `web.data.job` answers again for good (contract 2): also after more than 1,024 later ops, the window of
// `pocket.store-op-ledger.<module>`, after a restart, in a module that gets a store later, and after a restore of the
// store to a snapshot from before the job.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
    ledgerEntry,
    recordLedgerOp,
    STORE_OP_WINDOW,
    storeOpLedgerDoc,
} from "../src/server/owned-store-docs.ts";
import { dataWorld } from "./fixtures/data-kit.ts";
import type { DepthWorld } from "./fixtures/depth-kit.ts";
import { cleanUp, root, until } from "./helpers.ts";

after(cleanUp);

/** `keys`: a log in the records tier, and with `store` a table in the store. A job adds 1 row to each. */
const files = (store: boolean) => ({
    "keys.ts": `
export default (_host: any, web: any) => {
    const log = web.data.table("log");
    ${store ? 'const rows = web.data.table("rows");' : ""}

    web.route("POST", "job/:key", (request: any) =>
        web.data.job(request.params.key, (tx: any) => {
            tx.put(log, { key: request.params.key });
            ${store ? "tx.put(rows, { id: request.params.key, n: 1 });" : ""}
        }),
    );
    web.route("POST", "empty/:key", async (request: any) => {
        let ran = false;
        const result = await web.data.job(request.params.key, () => {
            ran = true;
        });

        return { ...result, ran };
    });
    web.route("GET", "log", async (request: any) =>
        (await log.query(request, { limit: 1000 })).rows.map((row: any) => row.key),
    );
};
`,
    "keys/pocket.json": JSON.stringify({
        name: "keys",
        api: 3,
        data: {
            tables: {
                log: { version: 1, fields: { key: "str" }, live: "deltas" },
                ...(store && { rows: { version: 1, fields: { id: "str", n: "int" } } }),
            },
        },
    }),
});

const job = (world: DepthWorld, key: string) =>
    world.call<{ outcome: string }>(`x/keys/job/${key}`, { method: "POST" });
const log = async (world: DepthWorld) => (await world.call<string[]>("x/keys/log")).body;

/** More ops than the window holds, in 1 commit, as later jobs record them: `op` is no longer in the ledger. */
async function evict(world: DepthWorld, op: string) {
    await world.app.harness.commit(async (tx) => {
        const ledger = await tx.doc(storeOpLedgerDoc("keys"));

        for (let at = 0; at <= STORE_OP_WINDOW; at++) {
            recordLedgerOp(
                ledger,
                { op: `tx:later-${ledger.lastOpSeq + 1}`, opSeq: ledger.lastOpSeq + 1 },
                { deferTrim: false, keep: new Set() },
            );
        }
    }, context);

    const ledger = (await world.app.harness.snapshot(storeOpLedgerDoc("keys"), context))!;

    assert.equal(ledgerEntry(ledger, op), undefined, `${op} left the window`);
}

test("a records-only job's key answers again after 1,025 later ops, a restart, and a store that came later", async () => {
    const world = await dataWorld(join(root, "job-keys"));

    try {
        await world.dropIn(files(false), "keys.ts");
        assert.equal(world.error("keys.ts"), undefined);
        assert.deepEqual((await job(world, "once")).body, { outcome: "applied", key: "once" });
        assert.equal(
            (await world.call<{ ran: boolean }>("x/keys/empty/none", { method: "POST" })).body.ran,
            true,
        );

        await evict(world, "job:once");
        assert.deepEqual((await job(world, "once")).body, { outcome: "applied", key: "once" });
        assert.deepEqual(await log(world), ["once"], "the evicted key did not run again");
        assert.deepEqual(
            (await world.call("x/keys/empty/none", { method: "POST" })).body,
            { outcome: "applied", key: "none", ran: false },
            "a job with no writes used its key too",
        );

        await world.restart();
        assert.equal((await job(world, "once")).body.outcome, "applied");
        assert.deepEqual(await log(world), ["once"], "nor after a restart");

        // A new key still runs.
        assert.equal((await job(world, "twice")).body.outcome, "applied");
        assert.deepEqual((await log(world)).sort(), ["once", "twice"]);

        // The module gets a store: its journal never saw the key.
        await world.applyStaged("keys.ts", files(true));
        assert.equal(world.error("keys.ts"), undefined);
        assert.equal((await job(world, "once")).body.outcome, "applied");
        assert.deepEqual((await log(world)).sort(), ["once", "twice"], "nor with a store");
    } finally {
        await world.close();
    }
});

test("a job's key answers again after a restore of the store to before it, and 1,025 later ops", async () => {
    const world = await dataWorld(join(root, "job-keys-restore"));

    try {
        await world.dropIn(files(true), "keys.ts");
        assert.equal(world.error("keys.ts"), undefined);
        assert.equal((await job(world, "first")).body.outcome, "applied");

        const taken = await world.call<{ id: string }>("extension-stores/keys/snapshot", {
            body: {},
        });

        assert.equal(taken.status, 200, taken.text);
        assert.equal((await job(world, "once")).body.outcome, "applied");

        const stores = world.app.depth.ownedStores as unknown as {
            state(module: string): Promise<{ pendingIntents: unknown[] }>;
        };

        await until(
            async () => (await stores.state("keys")).pendingIntents.length === 0,
            "the jobs to settle",
        );

        const snapshotId = taken.body.id;
        const path = "extension-stores/keys/recover";
        const { confirm } = (await world.call<{ confirm: string }>(path, { body: { snapshotId } }))
            .body;
        const restored = await world.call(path, { body: { snapshotId, confirm } });

        assert.equal(restored.status, 200, restored.text);
        await evict(world, "job:once");

        // Durable has the log row of the job already: a second run would add it again.
        assert.equal((await job(world, "once")).body.outcome, "applied");
        assert.deepEqual((await log(world)).sort(), ["first", "once"]);
    } finally {
        await world.close();
    }
});
