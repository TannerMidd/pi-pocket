/** Tier A records v2 (`recordsV2`): the shared schema width and history budget, multi-join queries and live deltas. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
    QueryDeltaOp,
    RecordQueryDeltaEvent,
    RecordQueryResultV2,
} from "../src/server/api/records-v2.ts";
import { HttpError } from "../src/server/errors.ts";
import { createHandler } from "../src/server/http.ts";
import { MaterializedWatch } from "../src/server/record-delta.ts";
import { BaseTable, SPLICE_ROWS, sortSliced } from "../src/server/record-index.ts";
import type { SavedRows } from "../src/server/record-rows.ts";
import { recordApplyChangesExecutor } from "../src/server/record-stores.ts";
import { cleanUp, fakeTab, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import {
    HISTORY_BYTES,
    LEGACY_LIMITS,
    recordLimits,
    useRecordsV2,
    WIDTH,
} from "../src/server/record-fields.ts";
import { checkOps } from "../src/server/record-ops.ts";
import { history } from "../src/server/record-schema.ts";
import type { RecordField, RecordVersion } from "../types/pocket.d.ts";

const field = (n: number) => `field_${String(n).padStart(2, "0")}_with_a_long_descriptive_name`;
const text = { type: "string", optional: true } as const;

/** `count` versions; the last has `count` fields, each version adds one optional field. */
function widest(count: number): RecordVersion[] {
    const versions: RecordVersion[] = [];
    const fields: Record<string, RecordField> = {};

    for (let version = 1; version <= count; version++) {
        fields[field(version)] = text;
        versions.push(
            version === 1
                ? { version, fields: { ...fields } }
                : { version, fields: { ...fields }, migrate: {}, earlier: "project" },
        );
    }

    return versions;
}

/** One version step of `count` ops: rename the one field and add the rest. */
function wideOps(count: number) {
    const prior = { [field(0)]: text };
    const next: Record<string, RecordField> = { renamed: text };
    const ops: object[] = [{ rename: field(0), to: "renamed" }];

    for (let n = 1; n < count; n++) {
        next[field(n)] = text;
        ops.push({ add: field(n) });
    }

    return { prior, next, ops };
}

const refused = (run: () => unknown) =>
    assert.throws(run, (error) => error instanceof HttpError && error.status === 409);

test("a maximal 48-field, 48-version schema passes the schema and its ops and fits the history budget", () => {
    try {
        useRecordsV2(true);
        assert.equal(recordLimits().width, WIDTH);
        assert.equal(WIDTH, 48);
        assert.equal(HISTORY_BYTES, 128 * 1024);

        const checked = history("tasks", widest(WIDTH));
        const bytes = Buffer.byteLength(JSON.stringify(checked));

        assert.equal(checked.versions.length, 48);
        assert.equal(Object.keys(checked.versions.at(-1)!.fields).length, 48);
        assert.ok(bytes <= HISTORY_BYTES, `${bytes} bytes`);
        assert.ok(bytes > LEGACY_LIMITS.historyBytes, "the old budget could not hold it");

        // record-ops.ts takes the same width as record-schema.ts: 48 ops in one step.
        const { prior, next, ops } = wideOps(WIDTH);

        assert.equal(checkOps(ops, prior, next, "project").length, 48);
        assert.equal(
            history("ops", [
                { version: 1, fields: prior },
                { version: 2, fields: next, ops, earlier: "project" } as RecordVersion,
            ]).versions.length,
            2,
        );
        refused(() => history("tasks", widest(WIDTH + 1)));
        refused(() => checkOps(wideOps(WIDTH + 1).ops, prior, wideOps(WIDTH + 1).next, "project"));
    } finally {
        useRecordsV2(false);
    }

    // With the flag off, the beta 3 bounds hold exactly.
    assert.equal(recordLimits(), LEGACY_LIMITS);
    refused(() => history("tasks", widest(33)));
    refused(() => checkOps(wideOps(33).ops, wideOps(33).prior, wideOps(33).next, "project"));
    assert.equal(history("tasks", widest(32)).versions.length, 32);
    assert.equal(
        checkOps(wideOps(32).ops, wideOps(32).prior, wideOps(32).next, "project").length,
        32,
    );
});

after(cleanUp);

test("a cached sorted index splices a small save in place, goes dirty past the budget, and rebuilds in slices", async () => {
    const random = Array.from({ length: 50_000 }, (_, at) => (at * 7919) % 50_021);

    assert.deepEqual(
        await sortSliced(random, (a, b) => a - b),
        random.toSorted((a, b) => a - b),
    );

    const reader = history("tasks", [
        { version: 1, large: true, fields: { rank: "number" }, indexes: { byRank: ["rank"] } },
    ]);
    const ids = Array.from({ length: 2000 }, (_, at) => crypto.randomUUID());
    const data = (ranks: (at: number) => number): SavedRows => ({
        revision: crypto.randomUUID(),
        version: 1,
        schema: "",
        rows: Object.fromEntries(ids.map((id, at) => [id, { rank: ranks(at) }])),
    });
    const sorted = (table: BaseTable) => table.ordered.get("byRank")!.map((row) => row.fields.rank);
    const table = new BaseTable(
        { module: "m", collection: "tasks", source: undefined, load: "l", reader, full: reader },
        data((at) => at),
    );

    await table.fill();
    const index = await table.ensure("byRank", ["rank"]);
    const replaced = (count: number) => ({
        added: new Set<string>(),
        replaced: new Set(ids.slice(0, count)),
        removed: new Set<string>(),
        grantChanged: new Set<string>(),
    });

    // One touched row: spliced into the same array, still in order.
    table.apply(
        data((at) => (at === 0 ? 5000 : at)),
        replaced(1),
    );
    assert.equal(table.ordered.get("byRank"), index);
    assert.deepEqual(
        sorted(table),
        sorted(table).toSorted((a, b) => Number(a) - Number(b)),
    );
    assert.equal(sorted(table).at(-1), 5000);

    // More than SPLICE_ROWS touched rows: the index goes dirty and the next query rebuilds it.
    table.apply(
        data((at) => (at < 64 ? -at : at)),
        replaced(SPLICE_ROWS * 4),
    );
    assert.equal(table.ordered.has("byRank"), false);
    const rebuilt = (await table.ensure("byRank", ["rank"])).map((row) => row.fields.rank);

    assert.deepEqual(rebuilt.slice(0, 3), [-63, -62, -61]);
    assert.equal(rebuilt.length, 2000);
});

const work = `export const pocketApi = 2;
export default (_, web) => {
    const o = { grants: true, scope: "app" };
    const people = web.records("people", { ...o, versions: [{ version: 1, fields: { name: "string" } }] });
    const projects = web.records("projects", { ...o, versions: [{ version: 1, fields: { label: "string", lead: { ref: "people" } } }] });
    const tasks = web.records("tasks", { ...o, versions: [{
        version: 1, large: true,
        fields: {
            title: "string", status: { enum: ["open", "done"] }, priority: "number",
            project: { ref: "projects" }, assignee: { ref: "people", optional: true },
        },
        indexes: { byStatus: ["status", "priority"], byPriority: ["priority"] },
    }] });
    web.client("work.js", { access: "view" });
    web.route("POST", "batch", async (r) => web.saveRecords(r, r.body));
    web.route("GET", "revisions", async (r) => ({
        people: (await people.read(r)).revision,
        projects: (await projects.read(r)).revision,
        tasks: (await tasks.read(r)).revision,
    }));
    web.route("POST", "query", (r) => tasks.query(r, r.body), { access: "view" });
};`;

type Row = RecordQueryResultV2["rows"][number];

/** The browser's way to apply a delta (`web/record-watch.js`). */
function applyOps(rows: Row[], ops: readonly QueryDeltaOp[]) {
    const next = [...rows];

    for (const op of ops) {
        if (op.op === "insert") {
            next.splice(op.index, 0, op.row);
            continue;
        }

        const at = next.findIndex((row) => row.id === op.id);

        assert.ok(at >= 0, `${op.op} of a row the tab has`);

        if (op.op !== "patch") {
            next.splice(at, 1);
            continue;
        }

        const row = {
            ...next[at]!,
            fields: { ...next[at]!.fields, ...op.fields },
            ...(op.joined ? { joined: { ...next[at]!.joined, ...op.joined } } : {}),
        } as Row;

        next.splice(at, 1);
        next.splice(op.toIndex ?? at, 0, row);
    }

    return next;
}

test("a live query with one join sends the join's new revision with the change of a joined row", () => {
    const result = (label: string, linkedRevision: string) =>
        ({
            revision: "tasks-1",
            linkedRevision,
            rows: [
                {
                    id: "t1",
                    fields: { title: "Task", project: "p1" },
                    linked: { id: "p1", fields: { label } },
                },
            ],
            plan: { index: "$id", probes: 0, examined: 1, sorted: 0 },
        }) as unknown as RecordQueryResultV2;
    const watch = new MaterializedWatch(20);

    watch.adopt(result("Alpha", "projects-1"));

    const event = watch.diff(result("Alpha 2", "projects-2"), "tasks", 2);

    assert.ok(event?.kind === "delta");
    assert.ok(event.ops.length > 0);
    assert.equal(event.linkedRevision, "projects-2");
});

test("multi-join queries and live query deltas for the owner and a guest with row grants", async (t) => {
    const data = join(root, "records-v2");
    const folder = join(data, "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "work.ts"), work);
    writeFileSync(join(folder, "work.js"), "export default () => {};\n");
    process.env.PI_POCKET_DEPTH_RECORDS_V2 = "1";
    useRecordsV2(true);
    t.after(() => {
        delete process.env.PI_POCKET_DEPTH_RECORDS_V2;
        useRecordsV2(false);
    });

    const app = await openApp(scriptedModel(), data);
    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));

    await new Promise<void>((done) => server.listen(listen, done));
    t.after(async () => {
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    assert.equal(app.depth.flags.recordsV2, true);
    await app.setExtensionEnabled(owner(app), "work.ts", true);
    const guest = app.config.addUser("Lee", "guest");
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const api = async <T = RecordQueryResultV2>(
        route: string,
        body?: object,
        token = app.config.ownerToken,
        status = 200,
    ) => {
        const response = await fetch(`${base}/api/${route}`, {
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        });
        const text = await response.text();

        assert.equal(response.status, status, `${route}: ${text.slice(0, 400)}`);

        return JSON.parse(text) as T;
    };

    // 9,000 tasks: more than one synchronous sort, so a cold index rebuilds in slices.
    const count = 9000;
    const names = ["Ana", "Ben", "Cy"];
    const empty = await api<Record<string, string>>("x/work/revisions");
    const saved = await api<Record<string, { rows: Row[]; revision: string }>>("x/work/batch", {
        people: {
            revision: empty.people,
            changes: names.map((name) => ({ add: { name }, as: name })),
        },
        projects: {
            revision: empty.projects,
            changes: [
                { add: { label: "Alpha", lead: "@Ana" }, as: "alpha" },
                { add: { label: "Beta", lead: "@Ben" }, as: "beta" },
            ],
        },
        tasks: {
            revision: empty.tasks,
            changes: Array.from({ length: count }, (_, at) => ({
                add: {
                    title: `Task ${at}`,
                    status: at % 3 ? "open" : "done",
                    priority: at,
                    project: at % 2 ? "@alpha" : "@beta",
                    ...(at % 4 ? { assignee: `@${names[at % 3]}` } : {}),
                },
            })),
        },
    });
    const person = new Map(saved.people!.rows.map((row) => [row.id, row.fields.name]));
    const project = new Map(saved.projects!.rows.map((row) => [row.id, row]));
    const joins = {
        project: { via: "project" },
        assignee: { via: "assignee", kind: "left" },
        lead: { via: "lead", from: "project" },
    };
    const joined = await api("x/work/query", {
        where: { status: "open" },
        orderBy: ["priority"],
        limit: 20,
        joins,
    });

    assert.equal(joined.rows.length, 20);
    assert.equal(joined.plan.index, "byStatus");
    assert.deepEqual(Object.keys(joined.linkedRevisions!).sort(), ["assignee", "lead", "project"]);

    for (const row of joined.rows) {
        const at = Number(row.fields.priority);
        const target = project.get(String(row.fields.project))!;

        assert.ok(at % 3);
        assert.equal(row.joined!.project!.fields.label, at % 2 ? "Alpha" : "Beta");
        assert.equal(row.joined!.lead!.fields.name, person.get(String(target.fields.lead)));
        assert.equal(row.joined!.assignee?.fields.name ?? null, at % 4 ? names[at % 3] : null);
    }

    for (const bad of [
        { joins, join: { via: "project" } },
        { joins: { ...joins, a: { via: "project" }, b: { via: "project" } } },
        { joins: { a: { via: "project", from: "b" }, b: { via: "project", from: "a" } } },
        { joins: { a: { via: "lead" } } },
    ]) {
        await api("x/work/query", bad, undefined, 400);
    }

    // The guest reads the 50 tasks of the lowest priority, their projects and people.
    const lowest = saved.tasks!.rows.filter((row) => Number(row.fields.priority) < 50);
    const grant = (id: string) => ({ grant: id, user: guest.user.id, access: "read" });

    await api("x/work/batch", {
        people: { revision: saved.people!.revision, changes: [...person.keys()].map(grant) },
        projects: { revision: saved.projects!.revision, changes: [...project.keys()].map(grant) },
        tasks: { revision: saved.tasks!.revision, changes: lowest.map((row) => grant(row.id)) },
    });

    const live = {
        where: { status: "open" },
        orderBy: ["priority"],
        limit: 20,
        joins: { project: { via: "project" } },
    };
    const tabs = [
        { user: owner(app), token: app.config.ownerToken },
        { user: guest.user, token: guest.token },
    ].map(({ user, token }) => ({
        ...fakeTab(undefined, user),
        token,
        rows: [] as Row[],
        revision: "",
    }));

    for (const tab of tabs) {
        await app.attach(tab.client);
        t.after(() => app.detach(tab.client));
        const answer = await api<{ watchId: string; seq: number; result: RecordQueryResultV2 }>(
            "extension-records/watch-query",
            {
                connection: tab.client.connection,
                watchId: "tasks",
                consumer: "work",
                module: "work",
                collection: "tasks",
                query: live,
            },
            tab.token,
        );

        assert.equal(answer.seq, 1);
        tab.rows = answer.result.rows;
        tab.revision = answer.result.revision;
    }

    const [mine, theirs] = tabs as [(typeof tabs)[0], (typeof tabs)[0]];
    const deltas = (tab: typeof mine) =>
        tab.events
            .filter((each) => each.event === "records.delta")
            .map((each) => each.data as unknown as RecordQueryDeltaEvent);

    /** Wait for one more event on each tab, apply it, and check it against a fresh query. */
    const settle = async (expect: number[]) => {
        for (const [at, tab] of tabs.entries()) {
            await until(() => deltas(tab).length >= expect[at]!, "a live delta");
        }

        await new Promise((done) => setTimeout(done, 50));
        const events: RecordQueryDeltaEvent[] = [];

        for (const [at, tab] of tabs.entries()) {
            const all = deltas(tab);

            assert.equal(all.length, expect[at]);
            const event = all.at(-1)!;

            assert.equal(event.kind, "delta");
            assert.ok(event.kind === "delta");
            assert.equal(event.seq, all.length + 1);
            assert.equal(event.baseRevision, tab.revision);
            tab.rows = applyOps(tab.rows, event.ops);
            tab.revision = event.revision;
            const fresh = await api("x/work/query", live, tab.token);

            assert.deepEqual(tab.rows, fresh.rows);
            assert.equal(tab.revision, fresh.revision);
            events.push(event);
        }

        return events;
    };

    // One task's priority: the same task moves to the top of both windows, with only its changed field.
    const moved = theirs.rows[5]!;
    const current = await api("x/work/query", { id: moved.id });
    const [ownerMove, guestMove] = await (async () => {
        await api("x/work/batch", {
            tasks: {
                revision: current.revision,
                changes: [{ replace: moved.id, fields: { ...moved.fields, priority: -1 } }],
            },
        });

        return settle([1, 1]);
    })();

    for (const event of [ownerMove!, guestMove!]) {
        assert.ok(event.kind === "delta");
        assert.deepEqual(event.ops, [
            { op: "patch", id: moved.id, fields: { priority: -1 }, toIndex: 0 },
        ]);
    }

    // A project's name: each row of it gets a patch of only that join.
    const alpha = [...project.values()].find((row) => row.fields.label === "Alpha")!;
    const projects = await api<{ revision: string }>("x/work/batch", {
        projects: {
            revision: (
                await api("x/work/query", { id: moved.id, joins: { project: { via: "project" } } })
            ).linkedRevisions!.project!,
            changes: [{ replace: alpha.id, fields: { ...alpha.fields, label: "Alpha 2" } }],
        },
    });

    assert.ok(projects);

    for (const event of await settle([2, 2])) {
        assert.ok(event.kind === "delta");
        assert.ok(event.ops.length > 0);

        for (const op of event.ops) {
            assert.equal(op.op, "patch");
            assert.ok(op.op === "patch");
            assert.deepEqual(Object.keys(op).sort(), ["id", "joined", "op"]);
            assert.equal(op.joined!.project!.fields.label, "Alpha 2");
        }
    }

    // The guest loses one task: a remove with no field data, and the next visible task enters.
    const lost = theirs.rows[2]!;
    const tasks = await api("x/work/query", { id: lost.id });

    await api("x/work/batch", {
        tasks: {
            revision: tasks.revision,
            changes: [{ grant: lost.id, user: guest.user.id, access: null }],
        },
    });
    const [, guestLoss] = await settle([3, 3]);

    assert.ok(guestLoss!.kind === "delta");
    assert.deepEqual(guestLoss!.ops[0], { op: "remove", id: lost.id });
    assert.doesNotMatch(JSON.stringify(guestLoss), new RegExp(String(lost.fields.title)));
    assert.equal(
        theirs.rows.some((row) => row.id === lost.id),
        false,
    );

    // A 64-row save past the splice budget: the indexes rebuild, and the windows still match a fresh query.
    const page = await api("x/work/query", {
        where: { status: "open" },
        orderBy: ["priority"],
        limit: 64,
    });

    await api("x/work/batch", {
        tasks: {
            revision: page.revision,
            changes: page.rows.map((row) => ({
                replace: row.id,
                fields: { ...row.fields, priority: Number(row.fields.priority) + 100_000 },
            })),
        },
    });
    await settle([4, 4]);

    // Without the flag, `joins` is refused, as in beta 3.
    useRecordsV2(false);
    await api("x/work/query", { joins }, undefined, 400);
    useRecordsV2(true);
});

const notes = `export const pocketApi = 2;
export default (_, web) => {
    const notes = web.records("notes", { scope: "app", versions: [{ version: 1, fields: { text: "string" } }] });
    web.records("secret", { scope: "app", grants: true, versions: [{ version: 1, fields: { text: "string" } }] });
    web.route("POST", "add", async (r) => notes.save(r, (await notes.read(r)).revision, [{ add: { text: r.body.text } }]));
    web.route("GET", "read", (r) => notes.read(r));
};`;

test("record.applyChanges applies host-only changes with the module off, against the stored history", async (t) => {
    const data = join(root, "record-intents");
    const folder = join(data, "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "notes.ts"), notes);
    const app = await openApp(scriptedModel(), data);

    t.after(() => app.close());
    const enabled = (on: boolean) => app.setExtensionEnabled(owner(app), "notes.ts", on);

    await enabled(true);

    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));

    await new Promise<void>((done) => server.listen(listen, done));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const call = async (path: string, body?: object) => {
        const response = await fetch(`${base}/api/x/notes/${path}`, {
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        });

        assert.equal(response.status, 200);

        return (await response.json()) as { rows: { id: string; fields: { text: string } }[] };
    };

    const [kept] = (await call("add", { text: "kept" })).rows;

    await call("add", { text: "gone" });
    const gone = (await call("read")).rows.find((row) => row.fields.text === "gone")!;

    await enabled(false);
    const executor = recordApplyChangesExecutor(app.webs.stores);
    const op = {
        kind: "record.applyChanges",
        collection: "notes",
        changes: [
            { add: { text: "from the host" } },
            { replace: kept!.id, fields: { text: "kept, changed" } },
            { remove: gone.id },
        ],
    };

    executor.check("notes", op);
    await executor.precheck(app.harness, "notes", op);
    await app.harness.commit((tx) => executor.apply(tx, "notes", op), BACKGROUND_CONTEXT);
    executor.committed("notes", op);

    // A protected collection needs a person's sharing decision; a bad change refuses the op before any write.
    for (const bad of [
        { ...op, collection: "secret" },
        { ...op, changes: [{ add: { text: 1 } }] },
        { ...op, conversationId: 1 },
    ]) {
        await assert.rejects(executor.precheck(app.harness, "notes", bad), HttpError);
    }

    await enabled(true);
    const texts = (await call("read")).rows.map((row) => row.fields.text).sort();

    assert.deepEqual(texts, ["from the host", "kept, changed"]);
});
