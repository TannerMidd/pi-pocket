// `web.records` and `web.store` stay, as thin aliases over the same engine (beta 5 design §2.1 and §6, Track A1): a
// beta 4 module's rows are the rows that `web.data` and `pocket.data` give, and a port of the module to `web.data`
// serves the same rows from the same stored tables.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanUp, root } from "./helpers.ts";
import { dataWorld } from "./fixtures/data-kit.ts";

after(cleanUp);

/** Beta 4: a records collection and a store, with no manifest tables; the manifest declares only the tabs' reads. */
const BETA4 = `
import { int, str, table } from "pi-pocket/store";

const Events = table("events", { version: 1, columns: { id: str(), at: int() }, key: ["id"] });

export default (_host: any, web: any) => {
    const log = web.records("log", { versions: [{ version: 1, fields: { text: "string" } }], scope: "app" });
    const store = web.store({ optIn: true, purpose: "Beta 4 rows.", tables: [Events], durableIntents: true });

    web.route("POST", "add", async (request: any) => {
        const { revision } = await log.read(request);

        await log.save(request, revision, [{ add: { text: request.body.text } }]);
        await store.tx(async (tx: any) => tx.put(Events, { id: request.body.id, at: request.body.at }));

        return { ok: true };
    });
    web.route("GET", "log", async (request: any) => (await log.read(request)).rows);
    web.route("GET", "event/:id", async (request: any) => ({ row: (await store.get(Events, { id: request.params.id })) ?? null }));
    web.client("legacy.js");
};
`;

/** The port: the same store table from the manifest, through \`web.data\`. */
const PORT = `
export default (_host: any, web: any) => {
    const events = web.data.table("events");

    web.route("GET", "event/:id", async (request: any) => ({ row: (await events.get(request, request.params.id)) ?? null }));
    web.client("legacy.js");
};
`;

const EVENTS = { version: 1, fields: { id: "str", at: "int" } };

/** Beta 4 declares both tables (its code declares them with web.records and web.store); the port retires log. */
const manifest = (port = false) =>
    JSON.stringify({
        name: "legacy",
        api: 3,
        data: port
            ? { tables: { events: EVENTS }, retired: ["log"] }
            : {
                  tables: {
                      log: { version: 1, fields: { text: "str" }, live: "deltas" },
                      events: EVENTS,
                  },
              },
        browser: {
            reads: port ? { events: ["id", "at"] } : { log: ["text"], events: ["id", "at"] },
        },
    });

test("beta 4 web.records and web.store rows are the rows of web.data and pocket.data", async () => {
    const world = await dataWorld(join(root, "data-compat"));

    try {
        await world.dropIn(
            {
                "legacy.ts": BETA4,
                "legacy.js": "export default () => {};\n",
                "legacy/pocket.json": manifest(),
            },
            "legacy.ts",
        );
        assert.equal(world.error("legacy.ts"), undefined);

        for (const [id, at, text] of [
            ["e1", 1, "first"],
            ["e2", 2, "second"],
        ] as const) {
            const added = await world.call("x/legacy/add", { body: { id, at, text } });

            assert.equal(added.status, 200, added.text);
        }

        const read = (table: string, op: object) =>
            world.call<{ rows?: Record<string, unknown>[]; row?: unknown }>("data/legacy/read", {
                body: { table, op },
            });

        // The records collection: the same rows, with their ids, through pocket.data.
        const log = (await world.call<{ id: string; fields: { text: string } }[]>("x/legacy/log"))
            .body;
        const viaData = (await read("log", { kind: "query", query: {} })).body.rows!;

        const byId = (rows: Record<string, unknown>[]) =>
            [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)));

        assert.equal(viaData.length, 2);
        assert.deepEqual(
            byId(viaData),
            byId(log.map((row) => ({ id: row.id, text: row.fields.text }))),
        );

        // The store table: the same row.
        assert.deepEqual((await read("events", { kind: "get", key: "e2" })).body.row, {
            id: "e2",
            at: 2,
        });
        assert.deepEqual((await world.call<{ row: unknown }>("x/legacy/event/e2")).body.row, {
            id: "e2",
            at: 2,
        });

        // Ported to web.data, with the same table: the same stored rows. The port retires log (beta 4 reads it no more).
        await world.dropIn({
            "legacy.ts": PORT,
            "legacy/pocket.json": manifest(true),
        });
        await world.enable("legacy.ts", false);
        await world.enable("legacy.ts", true);
        assert.equal(world.error("legacy.ts"), undefined);
        assert.deepEqual((await world.call<{ row: unknown }>("x/legacy/event/e1")).body.row, {
            id: "e1",
            at: 1,
        });
    } finally {
        await world.close();
    }
});
