// `web.data` (beta 5 design §2.1, Track A1): the tier pins at the first declaration and never moves, a table call
// during load rejects at once, declared reads give only what the manifest declares to whom it allows, and jobs write only
// plain tables and their own knots' summaries, once for each key.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import {
    fauxAssistantMessage,
    fauxText,
    fauxToolCall,
    type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import { cleanUp, lastText, loadTools, newSession, say, scriptedModel } from "./helpers.ts";
import { type DepthWorld, openWorld } from "./fixtures/depth-kit.ts";

const { TIER_PINS_FILE } = await import("../src/server/data-web.ts");

after(cleanUp);

type Probe = {
    early?: Promise<string>;
    ready?: number;
    readyLive?: boolean;
};

const probe = () => ((globalThis as { dataTest?: Probe }).dataTest ??= {});

/** The server entry of the test module `notes`: routes over its tables, and a tool that reads as the agent entry. */
const NOTES = `
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

export default (_host: any, web: any) => {
    const tables: Record<string, any> = {};

    web.defineKnotType({
        name: "board",
        schemaVersion: 1,
        title: "Board",
        description: "A board of cards.",
        category: "content",
        summaryFields: { cards: "number" },
        capabilities: { read: { label: "Read", atLeast: "viewer" } },
        actions: {},
        storage: { mode: "store" },
    });

    for (const name of ["notes", "feed", "tags", "cards"]) {
        tables[name] = web.data.table(name);
    }

    const probe = ((globalThis as any).dataTest ??= {});

    probe.early = Promise.race([
        tables.notes.query(undefined).then(() => "read", (error: Error) => error.message),
        new Promise((resolve) => setImmediate(() => resolve("waited"))),
    ]);
    probe.tables = tables;
    probe.web = web;
    web.data.onReady(() => {
        probe.ready = (probe.ready ?? 0) + 1;
    });
    web.route("POST", "put/:table", (request: any) => tables[request.params.table].put(request, request.body));
    web.route("GET", "get/:table/:id", async (request: any) => ({ row: (await tables[request.params.table].get(request, request.params.id)) ?? null }));
    web.route("GET", "list/:table", (request: any) => tables[request.params.table].query(request, {}));
    web.route("POST", "mixed", (request: any) =>
        web.data.transaction(request, (tx: any) => {
            tx.put(tables.notes, { id: "m1", title: "mixed", secret: "s", at: 1 });
            tx.put(tables.tags, { name: "mixed", note: "m1" });
        }),
    );
    web.route("POST", "job/:key", (request: any) =>
        web.data.job(request.params.key, (tx: any) => {
            (globalThis as any).dataTest.jobRuns = ((globalThis as any).dataTest.jobRuns ?? 0) + 1;
            tx.put(tables.notes, request.body);
        }),
    );
    web.route("POST", "jobref", () =>
        web.data.job("ref", (tx: any) => tx.put(tables.tags, { name: "job", note: "x" })),
    );
    web.route("POST", "summary/:knot", (request: any) =>
        web.data.job(undefined, (tx: any) => {
            const board = tx.knot(request.body.type ?? "notes.board");

            (globalThis as any).dataTest.knotMembers = Object.keys(board);
            tx.put(tables.notes, { id: "s-" + request.params.knot, title: "summary", secret: "", at: 0 });
            board.summary(request.params.knot, { cards: 2 });
        }),
    );
    web.client("notes.js");

    return defineExtension({
        name: "notes",
        tools: [
            defineTool({
                name: "notes_peek",
                description: "Peek at a table.",
                parameters: obj({ table: str() }),
                execute: async (input: any, api: any) => {
                    const out = await (globalThis as any).dataPeek(api, input.table);

                    return { output: [{ type: "text", text: JSON.stringify(out) }] };
                },
            }),
        ],
    });
};
`;

const MANIFEST = {
    name: "notes",
    api: 3,
    data: {
        tables: {
            notes: { version: 1, fields: { title: "str", secret: "str", at: "int" } },
            feed: { version: 1, fields: { title: "str", secret: "str" }, live: "deltas" },
            tags: { version: 1, fields: { name: "str", note: { ref: "feed" } } },
            cards: { version: 1, fields: { board: "str", text: "str" } },
        },
    },
    agent: {
        // The agent entry's tools (Track D runs it; the test reads as one of its tools would).
        entry: "notes/agent.ts",
        tools: ["peek", "other"],
        reads: {
            notes: { fields: ["title", "at"], tools: ["peek"] },
            feed: ["title"],
            cards: { fields: ["text"], knot: { field: "board", capability: "read" } },
        },
    },
    browser: { reads: { notes: ["title"] } },
};

const files = (manifest: object = MANIFEST, code = NOTES) => ({
    "notes.ts": code,
    "notes.js": "export default () => {};\n",
    "notes/pocket.json": JSON.stringify(manifest),
    "notes/agent.ts": "export default () => ({ tools: [] });\n",
});

/** The scripted Pi: "PEEK <table>" calls the test tool once. */
const route: FauxResponseStep = (request) => {
    const { role, text: said } = lastText(request as never);
    const text = said.replace(/^\[from: [^\]]*\] /, "");

    if (role === "user" && text.startsWith("PEEK ")) {
        return fauxAssistantMessage([fauxToolCall("notes_peek", { table: text.slice(5) })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText("done")]);
};

async function world(): Promise<DepthWorld> {
    return openWorld(["ownedStores", "recordsV2", "universalKnots"], scriptedModel(route));
}

test("the tier pins at the first declaration and never moves; a call during load rejects at once", async () => {
    const it = await world();

    try {
        await it.dropIn(files(), "notes.ts");
        assert.equal(it.error("notes.ts"), undefined);

        // Called while the module loaded: refused at once, not after a wait.
        assert.match(await probe().early!, /opens when the module is live/);

        const pins = () =>
            JSON.parse(readFileSync(join(it.data, TIER_PINS_FILE), "utf8")).modules.notes;

        assert.deepEqual(pins(), {
            notes: "store",
            feed: "records",
            tags: "records",
            cards: "store",
        });

        // onReady ran once the version was live, and the tables work from routes now.
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(probe().ready, 1);

        const put = await it.call("x/notes/put/notes", {
            body: { id: "n1", title: "One", secret: "hidden", at: 3 },
        });

        assert.equal(put.status, 200, put.text);
        assert.equal((put.body as { outcome: string }).outcome, "applied");
        assert.deepEqual((await it.call<{ row: unknown }>("x/notes/get/notes/n1")).body.row, {
            id: "n1",
            title: "One",
            secret: "hidden",
            at: 3,
        });

        const fed = await it.call("x/notes/put/feed", { body: { title: "First", secret: "x" } });

        assert.equal(fed.status, 200, fed.text);

        const feed = (await it.call<{ rows: { title: string }[] }>("x/notes/list/feed")).body;

        assert.deepEqual(
            feed.rows.map((row) => row.title),
            ["First"],
        );

        // A new schema that the rule would put on the other tier: the store table is refused, not moved.
        const moved = structuredClone(MANIFEST);

        (moved.data.tables.notes as Record<string, unknown>).live = "deltas";
        await it.dropIn(files(moved));
        await it.enable("notes.ts", false);
        await it.enable("notes.ts", true).catch(() => {});
        assert.match(it.error("notes.ts") ?? "", /store tier for good/);

        // A records table whose schema no longer needs records stays records, with its rows.
        const plain = structuredClone(MANIFEST);

        delete (plain.data.tables.feed as Record<string, unknown>).live;
        plain.data.tables.tags = { version: 1, fields: { name: "str", note: "str" } } as never;
        await it.dropIn(files(plain));
        await it.enable("notes.ts", false);
        await it.enable("notes.ts", true);
        assert.equal(it.error("notes.ts"), undefined);
        assert.deepEqual(pins(), {
            notes: "store",
            feed: "records",
            tags: "records",
            cards: "store",
        });
        assert.deepEqual(
            (await it.call<{ rows: { title: string }[] }>("x/notes/list/feed")).body.rows.map(
                (row) => row.title,
            ),
            ["First"],
        );
    } finally {
        await it.close();
    }
});

test("declared reads: only declared tables, fields and tools, only for the owner alone on a table with no row rule", async () => {
    const it = await world();
    const app = () => it.app;
    const peeks: { table: string; tool: string; answer?: unknown; error?: string }[] = [];
    let tool = "peek";

    (globalThis as { dataPeek?: unknown }).dataPeek = async (api: unknown, table: string) => {
        const peek: (typeof peeks)[number] = { table, tool };

        peeks.push(peek);

        try {
            peek.answer = await app().data!.agentRead({
                module: "notes",
                request: api as never,
                tool,
                table,
                op: { kind: "query", query: {} },
            });
        } catch (error) {
            peek.error = (error as Error).message;
        }

        return peek;
    };

    try {
        await it.dropIn(files(), "notes.ts");
        await it.call("x/notes/put/notes", {
            body: { id: "n1", title: "One", secret: "hidden", at: 3 },
        });
        await it.call("x/notes/put/feed", { body: { title: "First", secret: "x" } });

        const id = await newSession(app());

        await loadTools(app(), id, "notes_peek");

        // The owner alone sees the session: the declared fields, and never an undeclared one.
        await say(app(), id, "PEEK notes");
        assert.deepEqual(peeks.at(-1)?.answer, { rows: [{ title: "One", at: 3 }] });
        assert.doesNotMatch(JSON.stringify(peeks.at(-1)), /hidden/);

        await say(app(), id, "PEEK feed");
        assert.equal((peeks.at(-1)?.answer as { rows: object[] }).rows.length, 1);
        assert.deepEqual(
            Object.keys((peeks.at(-1)?.answer as { rows: object[] }).rows[0]!).sort(),
            ["id", "title"],
        );

        // A table that the manifest does not declare for the agent, and a tool outside the table's list.
        await say(app(), id, "PEEK tags");
        assert.match(peeks.at(-1)?.error ?? "", /does not declare reads of tags/);
        tool = "other";
        await say(app(), id, "PEEK notes");
        assert.match(peeks.at(-1)?.error ?? "", /may not read notes/);
        tool = "peek";

        // A filter on an undeclared field would tell of it: refused.
        await assert.rejects(
            app().data!.agentRead({
                module: "notes",
                request: { conversationId: id, taskId: 1, callId: "c" } as never,
                tool,
                table: "notes",
                op: { kind: "query", query: { where: { secret: "hidden" } } },
            }),
            /secret is not a field that this side may read/,
        );

        // A section or a hook has no tool call: refused.
        await assert.rejects(
            app().data!.agentRead({
                module: "notes",
                request: { conversationId: id, taskId: 0, callId: "" } as never,
                tool,
                table: "notes",
                op: { kind: "query" },
            }),
            /only in a tool call/,
        );

        // `pocket.data` in a tab: the owner's tabs alone read a table with no row rule, and only its declared fields.
        const tab = (who: string, table: string) =>
            it.call<{ rows: object[] }>("data/notes/read", {
                who,
                body: { table, op: { kind: "query", query: {} } },
            });

        assert.deepEqual((await tab("owner", "notes")).body, { rows: [{ title: "One" }] });
        assert.equal((await tab("owner", "feed")).status, 403);
        it.person("Gus", "guest");
        assert.equal((await tab("Gus", "notes")).status, 403);

        // Someone else sees the session now: a table with no row rule is refused, also a declared one.
        it.person("Vic", "viewer");
        await say(app(), id, "PEEK notes");
        assert.match(peeks.at(-1)?.error ?? "", /only when the owner alone sees the session/);
        assert.equal(peeks.at(-1)?.answer, undefined);
    } finally {
        delete (globalThis as { dataPeek?: unknown }).dataPeek;
        await it.close();
    }
});

test("a knot rule is checked for each row before the read and again before the answer", async () => {
    const it = await world();
    const app = () => it.app;
    let beforeAnswer: (() => Promise<void>) | undefined;
    const answers: unknown[] = [];

    (globalThis as { dataPeek?: unknown }).dataPeek = async (api: unknown, table: string) => {
        const answer = await app().data!.agentRead({
            module: "notes",
            request: api as never,
            tool: "peek",
            table,
            op: { kind: "query", query: {} },
            live: async (check) => {
                if (check === "before-answer") {
                    await beforeAnswer?.();
                }
            },
        });

        answers.push(answer);

        return answer;
    };

    try {
        await it.dropIn(files(), "notes.ts");

        const board = async (name: string) => {
            const made = await it.call<{ id: string }>("knots", {
                body: { type: "notes.board", name },
            });

            assert.equal(made.status, 201, made.text);

            return made.body.id;
        };

        const shared = await board("Shared");
        const secret = await board("Secret");

        for (const [id, text] of [
            [shared, "in shared"],
            [secret, "in secret"],
        ]) {
            const put = await it.call("x/notes/put/cards", { body: { board: id, text } });

            assert.equal(put.status, 200, put.text);
        }

        // A viewer sees the session and may read only the shared board: the agent acts with the lowest role.
        const vic = it.person("Vic", "viewer");
        const grant = (role: string) =>
            it.call(`knots/${shared}/grants`, { method: "PUT", body: { userId: vic, role } });

        assert.equal((await grant("viewer")).status, 200);

        const id = await newSession(app());

        await loadTools(app(), id, "notes_peek");
        await say(app(), id, "PEEK cards");
        assert.deepEqual(answers.at(-1), { rows: [{ text: "in shared" }] });

        // The grant goes between the read and the answer: the row does not go back.
        beforeAnswer = async () => {
            beforeAnswer = undefined;
            assert.equal((await grant("none")).status, 200);
        };

        await say(app(), id, "PEEK cards");
        assert.deepEqual(answers.at(-1), { rows: [] });
        assert.doesNotMatch(JSON.stringify(answers), /in secret/);
    } finally {
        delete (globalThis as { dataPeek?: unknown }).dataPeek;
        await it.close();
    }
});

test("jobs: plain tables and their own knots' summaries only, once for each key; a mixed transaction writes nothing", async () => {
    const it = await world();

    try {
        await it.dropIn(files(), "notes.ts");
        await it.dropIn(
            {
                "other.ts": `export default (_host: any, web: any) => {
                web.defineKnotType({
                    name: "thing", schemaVersion: 1, title: "Thing", description: "Another module's.",
                    category: "content", summaryFields: { cards: "number" },
                    capabilities: { read: { label: "Read", atLeast: "viewer" } }, actions: {},
                    storage: { mode: "store" },
                });
            };`,
            },
            "other.ts",
        );

        // A used key answers with its first outcome, and its writes do not run again.
        const first = await it.call("x/notes/job/k1", {
            body: { id: "j1", title: "job", secret: "", at: 1 },
        });

        assert.equal(first.status, 200, first.text);
        assert.deepEqual(first.body, { outcome: "applied", key: "k1" });

        const again = await it.call("x/notes/job/k1", {
            body: { id: "j2", title: "again", secret: "", at: 2 },
        });

        assert.deepEqual(again.body, { outcome: "applied", key: "k1" });
        assert.equal((probe() as { jobRuns?: number }).jobRuns, 1);
        assert.equal((await it.call<{ row: unknown }>("x/notes/get/notes/j2")).body.row, null);

        // A job cannot write a table with references (or row grants): refused, nothing written.
        const ref = await it.call("x/notes/jobref", { body: {} });

        assert.equal(ref.status, 400, ref.text);
        assert.match(ref.text, /only tables with no row grants and no references/);

        // Its own knot type's summary, with its rows, in 1 step; the handle offers nothing but the summary.
        const own = await it.call<{ id: string }>("knots", {
            body: { type: "notes.board", name: "B" },
        });
        const summary = await it.call(`x/notes/summary/${own.body.id}`, { body: {} });

        assert.equal(summary.status, 200, summary.text);
        assert.deepEqual((probe() as { knotMembers?: string[] }).knotMembers, ["summary"]);
        assert.equal(
            (await it.call<{ summary: { cards: number } }>(`knots/${own.body.id}`)).body.summary
                .cards,
            2,
        );
        assert.equal(
            (await it.call<{ row: { id: string } }>(`x/notes/get/notes/s-${own.body.id}`)).body.row
                .id,
            `s-${own.body.id}`,
        );

        // Another module's knot: refused before any write.
        const theirs = await it.call<{ id: string }>("knots", {
            body: { type: "other.thing", name: "T" },
        });
        const refused = await it.call(`x/notes/summary/${theirs.body.id}`, {
            body: { type: "other.thing" },
        });

        assert.equal(refused.status, 403, refused.text);
        assert.equal(
            (await it.call<{ row: unknown }>(`x/notes/get/notes/s-${theirs.body.id}`)).body.row,
            null,
        );

        // A transaction that mixes a table with references and a store table: 400 before any write.
        const mixed = await it.call("x/notes/mixed", { body: {} });

        assert.equal(mixed.status, 400, mixed.text);
        assert.equal((await it.call<{ row: unknown }>("x/notes/get/notes/m1")).body.row, null);

        // The owner's Data tab: the tables and their tiers, nothing waits or was set aside; no one else reads it.
        const tab = await it.call<{
            tables: { name: string; tier: string }[];
            waiting: unknown[];
            setAside: unknown[];
        }>("data/notes");

        assert.equal(tab.status, 200, tab.text);
        assert.deepEqual(
            Object.fromEntries(tab.body.tables.map((table) => [table.name, table.tier])),
            { notes: "store", feed: "records", tags: "records", cards: "store" },
        );
        assert.deepEqual([tab.body.waiting, tab.body.setAside], [[], []]);
        it.person("Gus", "guest");
        assert.equal((await it.call("data/notes", { who: "Gus" })).status, 403);
    } finally {
        await it.close();
    }
});

test("a page cursor tells nothing of a hidden row or an undeclared key, and only its own reader can use it", async () => {
    const it = await world();
    const app = () => it.app;
    const answers: unknown[] = [];
    let after: string | undefined;

    (globalThis as { dataPeek?: unknown }).dataPeek = async (api: unknown, table: string) => {
        try {
            const answer = await app().data!.agentRead({
                module: "notes",
                request: api as never,
                tool: "peek",
                table,
                op: { kind: "query", query: { limit: 1, ...(after && { after }) } },
            });

            answers.push(answer);

            return answer;
        } catch (error) {
            answers.push((error as Error).message);

            return (error as Error).message;
        }
    };

    /** What a cursor holds when it is read as the store's own cursor (base64url JSON). */
    const decoded = (cursor: string) => Buffer.from(cursor, "base64url").toString("latin1");

    try {
        await it.dropIn(files(), "notes.ts");

        const board = async (name: string) =>
            (await it.call<{ id: string }>("knots", { body: { type: "notes.board", name } })).body
                .id;
        const shared = await board("Shared");
        const secret = await board("Secret");

        // In key order, the hidden row comes first.
        for (const [id, on, text] of [
            ["a-hidden-key", secret, "in secret"],
            ["b-shown-key", shared, "in shared"],
        ]) {
            const put = await it.call("x/notes/put/cards", { body: { id, board: on, text } });

            assert.equal(put.status, 200, put.text);
        }

        const vic = it.person("Vic", "viewer");

        await it.call(`knots/${shared}/grants`, {
            method: "PUT",
            body: { userId: vic, role: "viewer" },
        });

        const id = await newSession(app());

        await loadTools(app(), id, "notes_peek");

        // Page 1 holds only the hidden row: no row goes back, and its cursor tells nothing of it.
        await say(app(), id, "PEEK cards");

        const first = answers.at(-1) as { rows: object[]; after?: string };

        assert.deepEqual(first.rows, []);
        assert.equal(typeof first.after, "string");
        assert.doesNotMatch(decoded(first.after!), /hidden|a-hidden-key/);
        assert.doesNotMatch(JSON.stringify(first), /hidden|secret/);

        // The cursor goes on to the row that the reader sees.
        after = first.after;
        await say(app(), id, "PEEK cards");
        assert.deepEqual((answers.at(-1) as { rows: object[] }).rows, [{ text: "in shared" }]);

        // A tab reads `notes` with only `title` declared: its cursor holds no key of the table.
        after = undefined;

        for (const [key, title] of [
            ["n-undeclared-1", "One"],
            ["n-undeclared-2", "Two"],
        ]) {
            await it.call("x/notes/put/notes", {
                body: { id: key, title, secret: "hidden", at: 1 },
            });
        }

        const tab = (query: object) =>
            it.call<{ rows: object[]; after?: string }>("data/notes/read", {
                body: { table: "notes", op: { kind: "query", query } },
            });
        const page = (await tab({ limit: 1 })).body;

        assert.deepEqual(page.rows, [{ title: "One" }]);
        assert.doesNotMatch(decoded(page.after!), /n-undeclared/);
        assert.deepEqual((await tab({ limit: 1, after: page.after })).body.rows, [
            { title: "Two" },
        ]);

        // Another reader's cursor, or a store cursor made by hand, is refused.
        after = page.after;
        await say(app(), id, "PEEK cards");
        assert.match(String(answers.at(-1)), /not one of this read/);

        const forged = Buffer.from(
            JSON.stringify({ t: "notes", o: ["id"], d: "asc", v: ["n-undeclared-1"] }),
        ).toString("base64url");

        assert.equal((await tab({ limit: 1, after: forged })).status, 409);
    } finally {
        delete (globalThis as { dataPeek?: unknown }).dataPeek;
        await it.close();
    }
});

test("a row grant revoked between the read and the answer takes the row out of Pi's answer", async () => {
    const it = await world();
    const manifest = structuredClone(MANIFEST);

    (manifest.data.tables.feed as Record<string, unknown>).share = "rows";
    (manifest.data.tables.tags as Record<string, unknown>).share = "rows";

    const source = NOTES.replace(
        'web.client("notes.js");',
        `web.client("notes.js");
    web.route("POST", "share", async (request: any) => {
        const feed = (globalThis as any).dataTest.feed;
        const { rows, revision } = await feed.query(request, { limit: 1 });

        return web.saveRecords(request, {
            feed: { revision, changes: [{ grant: rows[0].id, user: request.body.id, access: request.body.access }] },
        });
    });`,
    );
    const answers: unknown[] = [];
    let revoke: (() => Promise<void>) | undefined;

    (globalThis as { dataPeek?: unknown }).dataPeek = async (api: unknown, table: string) => {
        const answer = await it.app.data!.agentRead({
            module: "notes",
            request: api as never,
            tool: "peek",
            table,
            op: { kind: "query" },
            live: async (check) => {
                if (check === "before-answer" && revoke !== undefined) {
                    const once = revoke;

                    revoke = undefined;
                    await once();
                }
            },
        });

        answers.push(answer);

        return answer;
    };

    try {
        await it.dropIn(files(manifest, source), "notes.ts");
        (probe() as { feed?: unknown }).feed = (
            it.app.data as unknown as {
                version(module: string): {
                    tables: Map<string, { records: { handle: unknown } }>;
                };
            }
        )
            .version("notes")
            .tables.get("feed")!.records.handle;

        const put = await it.call("x/notes/put/feed", {
            body: { title: "shared row", secret: "no" },
        });

        assert.equal(put.status, 200, put.text);

        const vic = it.person("Vic", "viewer");

        const grant = async (access: string | null) => {
            const shared = await it.call("x/notes/share", { body: { id: vic, access } });

            assert.equal(shared.status, 200, shared.text);
        };

        await grant("read");

        // Pi, with Vic in the session: the grant goes between the read and the answer.
        const id = await newSession(it.app);

        await loadTools(it.app, id, "notes_peek");
        revoke = () => grant(null);
        await say(it.app, id, "PEEK feed");
        assert.deepEqual(answers.at(-1), { rows: [] });
        assert.doesNotMatch(JSON.stringify(answers), /shared row/);
    } finally {
        delete (globalThis as { dataPeek?: unknown }).dataPeek;
        await it.close();
    }
});

test("a version that fails its manifest check pins no tier (Neon N5)", async () => {
    const it = await world();

    try {
        // The code provides a service that the manifest does not list: the check refuses it after setup.
        const code = NOTES.replace(
            'web.client("notes.js");',
            'web.client("notes.js"); web.provide({ ping: () => 1 });',
        );

        await it.dropIn(files(MANIFEST, code), "notes.ts").catch(() => {});
        assert.match(it.error("notes.ts") ?? "", /provides/);

        let pins: unknown;

        try {
            pins = JSON.parse(readFileSync(join(it.data, TIER_PINS_FILE), "utf8")).modules?.notes;
        } catch {
            pins = undefined;
        }

        assert.equal(pins, undefined, "no pin for a version that never went live");
    } finally {
        await it.close();
    }
});
