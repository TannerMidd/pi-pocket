// The tables' schemas and tiers over time (beta 5 design §2.1, Track A1): only additive steps (a new optional field, a
// new index) on both tiers, built from the stored schema; a rename is refused. A beta 4 records collection that a port
// declares with no records-only option stays on the records tier, with its rows. The pins come back the same from the
// stored data when their file is lost.
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanUp, root } from "./helpers.ts";
import { dataWorld } from "./fixtures/data-kit.ts";

after(cleanUp);

const { TIER_PINS_FILE } = await import("../src/server/data-web.ts");

/** `shelf`: `books` (store) and `notes` (records); routes that write and read both. */
const SHELF = `
export default (_host: any, web: any) => {
    const tables: Record<string, any> = { books: web.data.table("books"), notes: web.data.table("notes") };

    web.route("POST", "put/:table", (request: any) => tables[request.params.table].put(request, request.body));
    web.route("GET", "get/:table/:id", async (request: any) => ({
        row: (await tables[request.params.table].get(request, request.params.id)) ?? null,
    }));
    web.route("GET", "list/:table", async (request: any) => (await tables[request.params.table].query(request, {})).rows);
};
`;

const shelf = (books: object, notes: object) => ({
    "shelf.ts": SHELF,
    "shelf/pocket.json": JSON.stringify({
        name: "shelf",
        api: 3,
        data: { tables: { books, notes } },
    }),
});

const BOOKS_1 = { version: 1, fields: { id: "str", title: "str" } };
const NOTES_1 = { version: 1, fields: { text: "str" }, live: "deltas" };

test("additive steps load on both tiers with their old rows; a rename is refused", async () => {
    const world = await dataWorld(join(root, "data-schema"));

    try {
        await world.dropIn(shelf(BOOKS_1, NOTES_1), "shelf.ts");
        assert.equal(world.error("shelf.ts"), undefined);
        assert.equal(
            (await world.call("x/shelf/put/books", { body: { id: "b1", title: "Old" } })).status,
            200,
        );
        assert.equal(
            (await world.call("x/shelf/put/notes", { body: { text: "old" } })).status,
            200,
        );

        // Version 2: a new optional field and a new index on each table.
        const reload = async (files: Record<string, string>) => {
            await world.dropIn(files);
            await world.enable("shelf.ts", false);
            await world.enable("shelf.ts", true).catch(() => {});

            return world.error("shelf.ts");
        };

        assert.equal(
            await reload(
                shelf(
                    {
                        version: 2,
                        fields: { ...BOOKS_1.fields, isbn: { type: "str", optional: true } },
                        indexes: { by_title: ["title"] },
                    },
                    {
                        ...NOTES_1,
                        version: 2,
                        fields: { ...NOTES_1.fields, mood: { type: "str", optional: true } },
                        indexes: { by_text: ["text"] },
                    },
                ),
            ),
            undefined,
        );

        // The old rows read with the new field absent; new rows carry it.
        assert.deepEqual((await world.call<{ row: unknown }>("x/shelf/get/books/b1")).body.row, {
            id: "b1",
            title: "Old",
        });
        assert.equal(
            (await world.call("x/shelf/put/books", { body: { id: "b2", title: "New", isbn: "9" } }))
                .status,
            200,
        );
        assert.deepEqual((await world.call<{ row: unknown }>("x/shelf/get/books/b2")).body.row, {
            id: "b2",
            title: "New",
            isbn: "9",
        });

        const notes = (await world.call<Record<string, unknown>[]>("x/shelf/list/notes")).body;

        assert.deepEqual(
            notes.map(({ text, mood }) => ({ text, mood })),
            [{ text: "old", mood: undefined }],
        );
        assert.equal(
            (await world.call("x/shelf/put/notes", { body: { text: "new", mood: "glad" } })).status,
            200,
        );

        // Version 3 renames a field: refused, and the version before stays.
        const renamed = await reload(
            shelf(
                {
                    version: 3,
                    fields: { id: "str", name: "str", isbn: { type: "str", optional: true } },
                },
                NOTES_1,
            ),
        );

        assert.match(
            renamed ?? "",
            /feature_unavailable: web\.data\.table: table books: the removal or rename of field title/,
        );
    } finally {
        await world.close();
    }
});

/** Beta 4: a store table that `evolveTable` raised to version 2 with defaults, as Data Lab's `calls`. */
const CALLS_BETA4 = (version: 1 | 2) => `
import { evolveTable, int, str, table } from "pi-pocket/store";

const V1 = table("calls", { version: 1, columns: { id: str(), at: int() }, key: ["id"], indexes: { by_at: ["at"] } });
const Calls = ${version === 1 ? "V1" : 'evolveTable(V1, (t: any) => t.add("ms", int({ default: 0 })).add("tools", int({ default: 0 })))'};

export default (_host: any, web: any) => {
    const store = web.store({ optIn: true, purpose: "Calls.", tables: [Calls], durableIntents: true });

    web.route("POST", "add", (request: any) => store.tx(async (tx: any) => tx.put(Calls, request.body)));
    web.route("GET", "get/:id", async (request: any) => ({ row: (await store.get(Calls, { id: request.params.id })) ?? null }));
};
`;

/** The port of `CALLS_BETA4`: the same table from the manifest, through `web.data`. */
const CALLS_PORT = `
export default (_host: any, web: any) => {
    const calls = web.data.table("calls");

    web.route("POST", "add", (request: any) => calls.put(request, request.body));
    web.route("GET", "get/:id", async (request: any) => ({ row: (await calls.get(request, request.params.id)) ?? null }));
    web.route("GET", "list", async (request: any) => (await calls.query(request, { orderBy: ["at"] })).rows);
};
`;

const CALLS_2 = {
    version: 2,
    fields: { id: "str", at: "int", ms: "int", tools: "int" },
    indexes: { by_at: ["at"] },
};

test("a beta 4 store table that evolveTable raised to version 2 opens with its manifest, unchanged", async () => {
    const world = await dataWorld(join(root, "data-evolved"));
    const port = (calls: object) => ({
        "meter.ts": CALLS_PORT,
        "meter/pocket.json": JSON.stringify({ name: "meter", api: 3, data: { tables: { calls } } }),
    });

    const reload = async (files: Record<string, string>) => {
        await world.dropIn(files);
        await world.enable("meter.ts", false);
        await world.enable("meter.ts", true).catch(() => {});

        return world.error("meter.ts");
    };

    const row = async (id: string) =>
        (await world.call<{ row: unknown }>(`x/meter/get/${id}`)).body.row;

    try {
        // Beta 4: version 1, then version 2 adds 2 columns with defaults; a row on each.
        await world.dropIn({ "meter.ts": CALLS_BETA4(1) }, "meter.ts");
        assert.equal(world.error("meter.ts"), undefined);
        assert.equal((await world.call("x/meter/add", { body: { id: "c1", at: 1 } })).status, 200);
        assert.equal(await reload({ "meter.ts": CALLS_BETA4(2) }), undefined);
        assert.equal(
            (await world.call("x/meter/add", { body: { id: "c2", at: 2, ms: 40, tools: 3 } }))
                .status,
            200,
        );

        // The port declares the stored schema at the stored version: it opens, and reads the same rows.
        assert.equal(await reload(port(CALLS_2)), undefined);
        assert.deepEqual(await row("c1"), { id: "c1", at: 1, ms: 0, tools: 0 });
        assert.deepEqual(await row("c2"), { id: "c2", at: 2, ms: 40, tools: 3 });
        assert.deepEqual(
            (await world.call<{ id: string }[]>("x/meter/list")).body.map((each) => each.id),
            ["c1", "c2"],
        );

        // Nothing moved: the beta 4 code opens the same store again.
        assert.equal(await reload({ "meter.ts": CALLS_BETA4(2) }), undefined);
        assert.deepEqual(await row("c1"), { id: "c1", at: 1, ms: 0, tools: 0 });

        // An additive step on top of the evolved version: version 3 adds an optional field.
        assert.equal(
            await reload(
                port({
                    ...CALLS_2,
                    version: 3,
                    fields: { ...CALLS_2.fields, model: { type: "str", optional: true } },
                }),
            ),
            undefined,
        );
        assert.equal(
            (
                await world.call("x/meter/add", {
                    body: { id: "c3", at: 3, ms: 1, tools: 0, model: "m" },
                })
            ).status,
            200,
        );
        assert.deepEqual(await row("c2"), { id: "c2", at: 2, ms: 40, tools: 3 });
        assert.deepEqual(await row("c3"), { id: "c3", at: 3, ms: 1, tools: 0, model: "m" });
    } finally {
        await world.close();
    }
});

/** Beta 4: a records collection, with no records-only option. */
const LOG_BETA4 = `
export default (_host: any, web: any) => {
    const log = web.records("log", { versions: [{ version: 1, fields: { text: "string" } }], scope: "app" });

    web.route("POST", "add", async (request: any) => {
        const { revision } = await log.read(request);

        return log.save(request, revision, [{ add: { text: request.body.text } }]);
    });
};
`;

/** The port: the same name with no `live`, `ref` or `share`, which the rule alone would put on the store tier. */
const LOG_PORT = `
export default (_host: any, web: any) => {
    const log = web.data.table("log");

    web.route("GET", "list", async (request: any) => (await log.query(request, {})).rows);
};
`;

test("a ported beta 4 collection stays on the records tier with its rows; lost pins come back the same", async () => {
    const world = await dataWorld(join(root, "data-port"));

    try {
        await world.dropIn({ "diary.ts": LOG_BETA4 }, "diary.ts");

        for (const text of ["one", "two"]) {
            assert.equal((await world.call("x/diary/add", { body: { text } })).status, 200);
        }

        await world.dropIn({
            "diary.ts": LOG_PORT,
            "diary/pocket.json": JSON.stringify({
                name: "diary",
                api: 3,
                data: { tables: { log: { version: 1, fields: { text: "str" } } } },
            }),
        });
        await world.enable("diary.ts", false);
        await world.enable("diary.ts", true);
        assert.equal(world.error("diary.ts"), undefined);

        const rows = (await world.call<{ text: string }[]>("x/diary/list")).body;

        assert.deepEqual(rows.map((row) => row.text).sort(), ["one", "two"]);

        const pins = () => JSON.parse(readFileSync(join(world.data, TIER_PINS_FILE), "utf8"));

        assert.equal(pins().modules.diary.log, "records");

        // Another module with a store table, so both tiers have pins.
        await world.dropIn(shelf(BOOKS_1, NOTES_1), "shelf.ts");
        assert.equal(
            (await world.call("x/shelf/put/books", { body: { id: "b1", title: "Kept" } })).status,
            200,
        );

        const before = pins();

        // The pins' file is lost: the next start rebuilds it from the stored data, the same.
        rmSync(join(world.data, TIER_PINS_FILE));
        await world.restart();
        assert.deepEqual(pins(), before);
        assert.deepEqual(
            (await world.call<{ text: string }[]>("x/diary/list")).body
                .map((row) => row.text)
                .sort(),
            ["one", "two"],
        );
        assert.deepEqual((await world.call<{ row: unknown }>("x/shelf/get/books/b1")).body.row, {
            id: "b1",
            title: "Kept",
        });
    } finally {
        await world.close();
    }
});
