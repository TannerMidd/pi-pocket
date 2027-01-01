// `web.data` gaps that the showcase ports hit (beta 5, `PORT-NOTES.md`): a job reads the module's own tables with no
// request (a runner after a restart), only on an index; and in the deprecation period a module mixes `web.store` and
// `web.records` with `data.tables`, 1 API for each name, in 1 store.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanUp, root } from "./helpers.ts";
import { dataWorld } from "./fixtures/data-kit.ts";

after(cleanUp);

type Probe = { ready?: Promise<unknown> };

const probe = () => ((globalThis as { jobsTest?: Probe }).jobsTest ??= {});

/** `runner`: a queue (store), a log (plain records) and tags (a `ref`: a job may not read it). */
const RUNNER = `
export default (_host: any, web: any) => {
    const queue = web.data.table("queue");
    const log = web.data.table("log");
    const tags = web.data.table("tags");

    /** A read with no request: the job's function runs the reads, and writes nothing. */
    const read = async (fn: (tx: any) => Promise<unknown>) => {
        let out: unknown;
        const result = await web.data.job(undefined, async (tx: any) => {
            out = await fn(tx);
        });

        return { out, result };
    };

    // After a restart: the runner reads its queue with no request.
    web.data.onReady(() => {
        (globalThis as any).jobsTest.ready = read((tx) =>
            tx.query(queue, { where: { state: "ready" }, orderBy: ["order"] }),
        ).then(({ out }) => (out as any).rows.map((row: any) => row.id));
    });

    web.route("POST", "seed", () =>
        web.data.job("seed", (tx: any) => {
            tx.put(queue, { id: "j1", state: "ready", order: 2 });
            tx.put(queue, { id: "j2", state: "ready", order: 1 });
            tx.put(queue, { id: "j3", state: "done", order: 0 });
            tx.put(log, { text: "seeded" });
        }),
    );
    web.route("POST", "get/:id", async (request: any) => {
        const { out, result } = await read((tx) => tx.get(queue, request.params.id));

        return { row: out ?? null, result };
    });
    web.route("POST", "next", async () => (await read((tx) =>
        tx.query(queue, { where: { state: "ready" }, orderBy: ["order"] }),
    )).out);
    web.route("POST", "log", async () => (await read((tx) => tx.query(log, {}))).out);
    web.route("POST", "bump/:id", (request: any) =>
        web.data.job(undefined, async (tx: any) => {
            const row = await tx.get(queue, request.params.id);

            tx.put(queue, { ...row, state: "done" });
        }),
    );
    web.route("POST", "scan", async () => (await read((tx) => tx.query(queue, { orderBy: ["order"] }))).out);
    web.route("POST", "tags", async () => (await read((tx) => tx.query(tags, {}))).out);
    web.route("POST", "late", async () => {
        let late: any;

        await web.data.job(undefined, (tx: any) => {
            late = tx;
        });

        return late.get(queue, "j1");
    });
};
`;

const RUNNER_MANIFEST = {
    name: "runner",
    api: 3,
    data: {
        tables: {
            queue: {
                version: 1,
                fields: { id: "str", state: "str", order: "int" },
                indexes: { by_state: ["state", "order"] },
            },
            log: { version: 1, fields: { text: "str" }, live: "deltas" },
            notes: { version: 1, fields: { text: "str" } },
            tags: { version: 1, fields: { name: "str", note: { ref: "notes" } } },
        },
    },
};

test("a job reads its own tables with no request, only on an index, also after a restart", async () => {
    const world = await dataWorld(join(root, "data-jobs-read"));
    const post = <T>(path: string) => world.call<T>(`x/runner/${path}`, { method: "POST" });

    try {
        await world.dropIn(
            { "runner.ts": RUNNER, "runner/pocket.json": JSON.stringify(RUNNER_MANIFEST) },
            "runner.ts",
        );
        assert.equal(world.error("runner.ts"), undefined);
        assert.equal((await post("seed")).status, 200);

        // get and an indexed query; a job with reads alone and no key writes nothing.
        const got = await post<{ row: unknown; result: { outcome: string } }>("get/j1");

        assert.deepEqual(got.body.row, { id: "j1", state: "ready", order: 2 });
        assert.equal(got.body.result.outcome, "applied");
        assert.deepEqual(
            (await post<{ rows: { id: string }[] }>("next")).body.rows.map((row) => row.id),
            ["j2", "j1"],
        );
        assert.deepEqual(
            (await post<{ rows: { text: string }[] }>("log")).body.rows.map((row) => row.text),
            ["seeded"],
        );

        // A read, then a write of the same job.
        assert.equal((await post("bump/j1")).status, 200);
        assert.deepEqual((await post<{ row: unknown }>("get/j1")).body.row, {
            id: "j1",
            state: "done",
            order: 2,
        });

        // Not on an index, a table a job may not write, and a read after the job's function: refused.
        const scan = await post("scan");

        assert.equal(scan.status, 400, scan.text);
        assert.match(scan.text, /only on an index/);

        const tags = await post("tags");

        assert.equal(tags.status, 400, tags.text);
        assert.match(tags.text, /A job writes only tables with no row grants and no references/);
        assert.match((await post("late")).text, /This transaction has ended/);

        // A restart: the runner reads its queue in onReady, with no request.
        delete probe().ready;
        await world.restart();
        assert.deepEqual(await probe().ready, ["j2"]);
    } finally {
        await world.close();
    }
});

/** `mixed`: `legacy` with `web.store`, `old` with `web.records`, `fresh` and `feed` with `web.data`. */
const MIXED = (extra = "") => `
import { int, str, table } from "pi-pocket/store";

const Legacy = table("legacy", { version: 1, columns: { id: str(), n: int() }, key: ["id"] });

export default (_host: any, web: any) => {
    ${extra}
    const store = web.store({ optIn: true, purpose: "Old rows.", tables: [Legacy] });
    const old = web.records("old", { versions: [{ version: 1, fields: { text: "string" } }], scope: "app" });
    const fresh = web.data.table("fresh");
    const feed = web.data.table("feed");

    web.route("POST", "legacy", (request: any) => store.tx(async (tx: any) => tx.put(Legacy, request.body)));
    web.route("GET", "legacy/:id", async (request: any) => ({ row: (await store.get(Legacy, { id: request.params.id })) ?? null }));
    web.route("POST", "old", async (request: any) => {
        const { revision } = await old.read(request);

        return old.save(request, revision, [{ add: { text: request.body.text } }]);
    });
    web.route("GET", "old", async (request: any) => (await old.read(request)).rows.map((row: any) => row.fields.text));
    web.route("POST", "both", (request: any) =>
        web.data.transaction(request, (tx: any) => {
            tx.put(fresh, { id: request.body.id, n: request.body.n });
            tx.put(feed, { text: request.body.id });
        }),
    );
    web.route("GET", "fresh/:id", async (request: any) => ({ row: (await fresh.get(request, request.params.id)) ?? null }));
    web.route("GET", "feed", async (request: any) => (await feed.query(request, {})).rows.map((row: any) => row.text));
};
`;

const MIXED_MANIFEST = JSON.stringify({
    name: "mixed",
    api: 3,
    data: {
        tables: {
            legacy: { version: 1, fields: { id: "str", n: "int" } },
            old: { version: 1, fields: { text: "str" }, live: "deltas" },
            fresh: { version: 1, fields: { id: "str", n: "int" } },
            feed: { version: 1, fields: { text: "str" }, live: "deltas" },
        },
    },
});

test("a module mixes web.store and web.records with data.tables: 1 API for each name, 1 store", async () => {
    const world = await dataWorld(join(root, "data-jobs-mixed"));

    try {
        await world.dropIn(
            { "mixed.ts": MIXED(), "mixed/pocket.json": MIXED_MANIFEST },
            "mixed.ts",
        );
        assert.equal(world.error("mixed.ts"), undefined);

        assert.equal(
            (await world.call("x/mixed/legacy", { body: { id: "l1", n: 1 } })).status,
            200,
        );
        assert.equal((await world.call("x/mixed/old", { body: { text: "o1" } })).status, 200);

        const both = await world.call<{ outcome: string }>("x/mixed/both", {
            body: { id: "f1", n: 2 },
        });

        assert.equal(both.status, 200, both.text);
        assert.equal(both.body.outcome, "applied");
        assert.deepEqual((await world.call<{ row: unknown }>("x/mixed/legacy/l1")).body.row, {
            id: "l1",
            n: 1,
        });
        assert.deepEqual((await world.call("x/mixed/old")).body, ["o1"]);
        assert.deepEqual((await world.call<{ row: unknown }>("x/mixed/fresh/f1")).body.row, {
            id: "f1",
            n: 2,
        });
        assert.deepEqual((await world.call("x/mixed/feed")).body, ["f1"]);

        // A restart: the same rows on each side.
        await world.restart();
        assert.equal(world.error("mixed.ts"), undefined);
        assert.deepEqual((await world.call<{ row: unknown }>("x/mixed/legacy/l1")).body.row, {
            id: "l1",
            n: 1,
        });
        assert.deepEqual((await world.call<{ row: unknown }>("x/mixed/fresh/f1")).body.row, {
            id: "f1",
            n: 2,
        });

        // A name that both sides claim does not load, in either order; the version before stays.
        const claim = async (extra: string) => {
            await world.dropIn({ "mixed.ts": MIXED(extra) });
            await world.enable("mixed.ts", false);
            await world.enable("mixed.ts", true).catch(() => {});

            return world.error("mixed.ts") ?? "";
        };

        assert.match(
            await claim('web.data.table("old");'),
            /table old is taken by web\.records too: a name has 1 API/,
        );
        assert.match(
            await claim(
                'web.records("fresh", { versions: [{ version: 1, fields: { n: "string" } }], scope: "app" });',
            ),
            /fresh is taken by web\.records already: a name has 1 API/,
        );
    } finally {
        await world.close();
    }
});
