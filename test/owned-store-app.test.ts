// Owned stores through the real loader (depth design §1(b), acceptance test 2): a staged version whose migration fails
// at the eager probe is refused and the store stays as it was, a good one migrates after a fenced snapshot, and its
// Undo puts the store back before the old version runs again.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { cleanUp, openApp, owner, root, scriptedModel, until } from "./helpers.ts";

process.env.PI_POCKET_DEPTH_OWNED_STORES = "1";

const { beginStage } = await import("../src/server/staged-dropins.ts");
const { createHandler } = await import("../src/server/http.ts");

const data = join(root, "owned-store-app");
const dropIns = join(data, "extensions");

/** A drop-in with an owned store. `v2`: the table's next version, whose data step throws at `throwAt`. */
const source = (v2?: { throwAt?: string }) => `
import { evolveTable, int, str, table } from "pi-pocket/store";

const EventsV1 = table("events", {
    version: 1,
    columns: { id: str(), at: int() },
    key: ["id"],
});
${
    v2 === undefined
        ? "const Events = EventsV1;"
        : `const Events = evolveTable(EventsV1, (t) =>
    t.add("weight", int({ default: 0 })).rows((row) => {
        if (row.id === ${JSON.stringify(v2.throwAt ?? "")}) {
            throw new Error("the data step threw");
        }

        return { weight: row.at };
    }),
);`
}

export default (_host, web) => {
    const store = web.store({ optIn: true, purpose: "Events for the test.", tables: [Events] });

    (globalThis.ownedStoreTest ??= {})[${v2 === undefined ? 1 : 2}] = { store, Events };
    web.onDispose(() => {});

    return [];
};
`;

type Probe = {
    store: {
        tx(
            fn: (tx: { put(table: unknown, row: unknown): void }) => Promise<unknown>,
        ): Promise<unknown>;
        get(table: unknown, key: unknown): Promise<unknown>;
        stats(): Promise<{ tables: Record<string, number> }>;
    };
    Events: unknown;
};

/** The handle that version 1 or 2 of the module got (a refused version's setup ran too). */
const probe = (version = 1) =>
    (globalThis as { ownedStoreTest?: Record<number, Probe> }).ownedStoreTest![version]!;

/** Puts `text` in the drop-in's draft: a refused draft stays, and is changed in place. */
function stage(text: string, again = false): void {
    const draft = again
        ? join(dropIns, ".staged", "events", "files")
        : // The native path, as `customizations.ts` stages it: on Windows the test root can be a short path.
          beginStage(realpathSync.native(dropIns), "events.ts").folder;

    writeFileSync(join(draft, "events.ts"), text);
}

test("a staged migration that fails its probe is refused with the store intact; Undo of a good one restores the store", async (t) => {
    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "events.ts"), source());

    const app = await openApp(scriptedModel(), data);

    t.after(async () => {
        await app.close();
        cleanUp();
    });

    const stores = app.depth.ownedStores!;

    assert.ok(stores, "the flag is on");
    await app.setExtensionEnabled(owner(app), "events.ts", true);
    await until(() => stores.liveBinding("events") !== undefined, "the store binding");
    await probe().store.tx(async (tx) => {
        for (let at = 0; at < 250; at++) {
            tx.put(probe().Events, { id: `e${String(at).padStart(4, "0")}`, at });
        }
    });

    stage(source({ throwAt: "e0180" }));
    await assert.rejects(
        app.loader.applyStaged("events.ts", { approved: true, still: () => {} }),
        /migration of the store of events failed/,
    );
    const served = () => stores.liveBinding("events")?.spec.tables[0]?.version;

    assert.equal(served(), 1, "the version before keeps running");
    assert.deepEqual((await probe().store.stats()).tables, { events: 1 });
    await probe().store.tx(async (tx) => tx.put(probe().Events, { id: "after", at: 1 }));

    stage(source({}), true);
    await app.loader.applyStaged("events.ts", { approved: true, still: () => {} });
    assert.equal(served(), 2);
    assert.deepEqual((await probe(2).store.stats()).tables, { events: 2 });
    await probe(2).store.tx(async (tx) =>
        tx.put(probe(2).Events, { id: "v2-row", at: 2, weight: 9 }),
    );

    await app.loader.applyStaged("events.ts", { undo: true, still: () => {} });
    assert.equal(served(), 1);
    assert.deepEqual((await probe().store.stats()).tables, { events: 1 });
    assert.equal(await probe().store.get(probe().Events, { id: "v2-row" }), undefined);
    assert.ok(await probe().store.get(probe().Events, { id: "after" }));

    // The owner's routes: no one else reaches them, and an export is a whole SQLite file.
    const server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));

    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/extension-stores/`;
    const guest = app.config.addUser("Guest", "guest").token;
    const call = (path: string, token = app.config.ownerToken, method = "GET") =>
        fetch(base + path, {
            method,
            headers: { authorization: `Bearer ${token}`, "X-Pocket": "1" },
        });

    assert.equal((await call("events", guest)).status, 403);
    assert.equal((await call("events/export", guest)).status, 403);

    const state = (await (await call("events")).json()) as { tables: object; on: boolean };

    assert.deepEqual(state.tables, { events: 1 });
    assert.equal(state.on, true);
    assert.equal((await call("events/snapshot", undefined, "POST")).status, 200);

    const exported = await call("events/export");

    assert.equal(exported.status, 200);
    assert.equal(
        Buffer.from(await exported.arrayBuffer())
            .subarray(0, 15)
            .toString(),
        "SQLite format 3",
    );
    assert.equal((await call("events/data", undefined, "DELETE")).status, 409);
});
