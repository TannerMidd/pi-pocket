// `pi-pocket/testing` (design §2.10) keeps the frozen rules of `beta5-contracts.md` for a module's tests: declared
// reads (fields, tools, owner-alone and per-row rules, a check before the answer), the load rule, the refusals of a
// transaction and a job, retry keys, and knot roles. The notes example of "Build an app" runs with it, as the guide
// says.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ModuleManifest } from "../src/server/api/manifest.ts";
import { mapSource, startTestServer, testWeb } from "pi-pocket/testing";
import notes from "../docs/examples/notes/notes.ts";
import notesAgent from "../docs/examples/notes/notes/agent.ts";

const NOTES = join(import.meta.dirname, "../docs/examples/notes");

test("the guide's notes app: Pi reads the open notes only with the owner alone", async () => {
    const kit = testWeb({ folder: NOTES, module: "notes" });

    notes(kit.host as never, kit.web);
    await kit.ready();
    assert.equal((await kit.call("POST", "notes", { body: { title: "Milk" } })).status, 200);
    assert.equal(kit.tier("notes"), "store");

    const [tool] = notesAgent(kit.agent({ tool: "open_notes" })).tools;

    assert.deepEqual(await tool!.execute(), { output: "- Milk" });

    // The read gives only the declared fields.
    const rows = (await kit.agent({ tool: "open_notes" }).data.table("notes").query()).rows;

    assert.deepEqual(rows, [{ title: "Milk", done: false }]);

    // Someone else sees the session: no audience mask, so the read is refused.
    const sam = kit.person("Sam", "guest");

    await assert.rejects(
        notesAgent(kit.agent({ tool: "open_notes", audience: [sam] })).tools[0]!.execute(),
        /owner alone/,
    );
    // Another tool, a section, and a read after the tool call ended are refused too.
    await assert.rejects(kit.agent({ tool: "other" }).data.table("notes").query(), /may not read/);
    await assert.rejects(kit.agent({ step: "section" }).data.table("notes").query(), /tool calls/);

    const ended = kit.agent({ tool: "open_notes" });

    ended.end();
    await assert.rejects(ended.data.table("notes").query(), /ended/);
    // A guest lists the notes through the route; only the owner adds one.
    assert.equal((await kit.call("GET", "notes", { as: sam })).body.rows.length, 1);
    assert.equal((await kit.call("POST", "notes", { as: sam, body: { title: "x" } })).status, 403);
});

const manifest: ModuleManifest = {
    name: "lab",
    api: 3,
    agent: {
        tools: ["cells"],
        reads: {
            cells: {
                fields: ["text"],
                knot: { field: "board", capability: "read" },
                tools: ["cells"],
            },
        },
    },
    data: {
        tables: {
            cells: { version: 1, fields: { id: "str", board: "str", text: "str" } },
            runs: { version: 1, fields: { id: "str", cell: { ref: "cells" } } },
            log: { version: 1, fields: { id: "str", n: "int" } },
        },
    },
};

test("tables reject until live, jobs keep their rules and keys, transactions refuse a mix", async () => {
    const kit = testWeb({ module: "lab", manifest });
    const ready: string[] = [];

    kit.web.data.onReady(() => ready.push("ready"));

    const log = kit.web.data.table("log");
    const cells = kit.web.data.table("cells");
    const runs = kit.web.data.table("runs");

    await assert.rejects(log.query({}), /opens when the module is live/);
    await assert.rejects(
        kit.web.data.job("k", () => {}),
        /opens when the module is live/,
    );
    await kit.ready();
    assert.deepEqual(ready, ["ready"]);
    // `cells` is the target of a `ref`: records, like `runs`. `log` is plain: store.
    assert.deepEqual(
        ["cells", "runs", "log"].map((name) => kit.tier(name)),
        ["records", "records", "store"],
    );

    let runsOfJob = 0;
    const job = () =>
        kit.web.data.job("tick-1", (tx: any) => {
            runsOfJob++;
            tx.put(log, { id: "a", n: 1 });
        });

    assert.equal((await job()).outcome, "applied");
    assert.deepEqual(await job(), { outcome: "applied", key: "tick-1" });
    assert.equal(runsOfJob, 1, "a used key never applies again");
    await assert.rejects(
        kit.web.data.job(undefined, (tx: any) => tx.put(runs, { id: "r", cell: "c" })),
        /cannot write runs/,
    );

    // A job reads the tables that it may write, with no request; a query only on an index.
    let read: unknown;

    await kit.web.data.job(undefined, async (tx: any) => {
        read = [await tx.get(log, "a"), (await tx.query(log, { orderBy: ["id"] })).rows.length];
    });
    assert.deepEqual(read, [{ id: "a", n: 1 }, 1]);
    await assert.rejects(
        kit.web.data.job(undefined, (tx: any) => tx.query(log, { orderBy: ["n"] })),
        /only on an index/,
    );
    await assert.rejects(
        kit.web.data.job(undefined, (tx: any) => tx.get(runs, "r")),
        /cannot write runs/,
    );

    const route = { status: 0 };

    kit.web.route("POST", "both", (request: any) =>
        kit.web.data.transaction(request, (tx: any) => {
            tx.put(cells, { id: "c", board: "b", text: "t" });
            tx.put(log, { id: "b", n: 2 });
        }),
    );
    route.status = (await kit.call("POST", "both")).status;
    assert.equal(route.status, 400);
    assert.deepEqual(kit.rows("cells"), [], "nothing is written");
});

test("a knot rule admits each row with the agent's lowest role", async () => {
    const kit = testWeb({ module: "lab", manifest });
    const board = kit.web.defineKnotType({
        name: "board",
        schemaVersion: 1,
        title: "Board",
        description: "A board",
        category: "content",
        capabilities: { read: { label: "Read", atLeast: "viewer" } },
        actions: {},
        storage: { mode: "envelope" },
    });
    const sam = kit.person("Sam", "guest");
    const gus = kit.person("Gus", "guest");
    const place = kit.place("Lab", { [sam]: "viewer" });
    const cells = kit.web.data.table("cells");
    let shared = "";
    let own = "";

    kit.web.route("POST", "seed", async (request: any) => {
        shared = (
            await kit.web.knots.create(request, { type: board.type, name: "A", placeId: place })
        ).id;
        own = (await kit.web.knots.create(request, { type: board.type, name: "B" })).id;
        await cells.put(request, { id: "1", board: shared, text: "shared" });
        await cells.put(request, { id: "2", board: own, text: "own" });
    });
    await kit.ready();
    assert.equal((await kit.call("POST", "seed")).status, 200);

    const read = async (audience: string[]) =>
        (await kit.agent({ tool: "cells", audience }).data.table("cells").query()).rows;

    assert.deepEqual(await read([]), [{ text: "shared" }, { text: "own" }]);
    assert.deepEqual(
        await read([sam]),
        [{ text: "shared" }],
        "Sam reads only the board in his place",
    );
    assert.deepEqual(await read([sam, gus]), [], "Gus has no role: the lowest role wins");
    await assert.rejects(
        kit.web.knots.get(kit.agent({ tool: "cells", audience: [gus] }).call, own),
        /No such knot/,
    );
});

test("startTestServer runs a drop-in on a throwaway server; mapSource pins a local folder", async () => {
    const server = await startTestServer({
        files: {
            "hello.ts": `export default (_host: unknown, web: any) => {
    web.route("GET", "hi", (request: any) => ({ hi: request.user.name }), { access: "view" });
};\n`,
        },
        enable: ["hello.ts"],
    });

    try {
        assert.equal(server.error("hello.ts"), undefined);
        assert.deepEqual((await server.call("x/hello/hi")).body, { hi: "Owner" });

        const sam = server.person("Sam");

        assert.deepEqual((await server.call("x/hello/hi", { as: sam.token })).body, { hi: "Sam" });
    } finally {
        await server.close();
    }

    const folder = mkdtempSync(join(tmpdir(), "pocket-map-"));

    try {
        writeFileSync(join(folder, "package.json"), "{}");

        const url = "git+https://example.invalid/owner/engine.git#main";
        const mapped = mapSource(url, folder);

        assert.match(mapped.commit, /^[0-9a-f]{40}$/);
        assert.equal(mapped.url, `git+https://example.invalid/owner/engine.git#${mapped.commit}`);
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
});
