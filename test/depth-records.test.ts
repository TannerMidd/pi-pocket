// Part 1, acceptance test 1 (Tier A, Track 1): a live multi-join query sends each audience exact deltas, and never a
// row, a joined row, or a field that the audience may not see. Revoking a row grant sends `remove` with no field data.
// The design's timing bounds (16 ms at 50,000 rows) are Track 1's benchmarks, not this test.
import { cleanUp, fakeTab, owner } from "./helpers.ts";
import { type DepthWorld, landed, openWorld } from "./fixtures/depth-kit.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { RecordQueryDeltaEvent, RecordQueryResultV2 } from "../src/server/api/records-v2.ts";
import type { User } from "../src/server/config.ts";
import { withV2Limits } from "../src/server/record-fields.ts";
import { history } from "../src/server/record-schema.ts";
import { decode, encode } from "../src/server/record-stores.ts";

after(cleanUp);

const TRACKER = `export default (_host: any, web: any) => {
    const app = (versions: any[]) => ({ versions, scope: "app", grants: true });
    const all: Record<string, any> = {
        people: web.records("people", app([{ version: 1, fields: { name: "string" } }])),
        projects: web.records("projects", app([
            { version: 1, fields: { name: "string", leadId: { ref: "people" } } },
        ])),
        tasks: web.records("tasks", app([
            {
                version: 1,
                fields: {
                    title: "string",
                    status: { enum: ["open", "done"] },
                    priority: "number",
                    projectId: { ref: "projects" },
                    assigneeId: { ref: "people", optional: true },
                },
            },
        ])),
    };

    web.client("tracker.js", { access: "view" });
    web.route("POST", "save/:name", async (request: any) => {
        const records = all[request.params.name];
        const { revision } = await records.read(request);

        return records.save(request, revision, request.body.changes);
    });
};
`;

const SECRET_PROJECT = "Project Hidden-Pelican";
const SECRET_TASK = "Task Hidden-Osprey";

interface Tab {
    readonly events: { event: string; data: Record<string, unknown> }[];
    readonly connection: string;
    readonly who: string;
}

async function tab(world: DepthWorld, user: User, who: string): Promise<Tab> {
    const { client, events } = fakeTab(undefined, user);

    await world.app.attach(client);

    return { events, connection: client.connection, who };
}

/** The `records.delta` events of one watch. */
function deltas(tab: Tab, watchId: string): RecordQueryDeltaEvent[] {
    return tab.events
        .filter(({ event }) => event === "records.delta")
        .map(({ data }) => data as unknown as RecordQueryDeltaEvent)
        .filter((data) => data?.watchId === watchId);
}

test("live joined queries send each audience exact deltas and no hidden data", async (t) => {
    const world = await openWorld(["recordsV2"]);

    try {
        const { app } = world;
        const jay = world.person("Jay", "guest");

        // The route is there once Track 1 lands: then an empty body is a 400, not a 404.
        const probe = await world.call("extension-records/watch-query", { body: {} });

        if (
            !landed(
                t,
                1,
                probe.status !== 404,
                "POST /api/extension-records/watch-query (design §1(a).4)",
            )
        ) {
            return;
        }

        await world.dropIn(
            { "tracker.ts": TRACKER, "tracker.js": "export default () => {};\n" },
            "tracker.ts",
        );

        const save = async (name: string, changes: unknown[]) => {
            const reply = await world.call<{
                rows: { id: string; fields: Record<string, unknown> }[];
            }>(`x/tracker/save/${name}`, { body: { changes } });

            assert.equal(reply.status, 200, reply.text);

            return reply.body.rows;
        };

        const idOf = (
            rows: { id: string; fields: Record<string, unknown> }[],
            key: string,
            value: string,
        ) => rows.find((row) => row.fields[key] === value)!.id;

        const people = await save("people", [{ add: { name: "Ada" } }, { add: { name: "Bo" } }]);
        const ada = idOf(people, "name", "Ada");

        await save(
            "people",
            people.map((row) => ({ grant: row.id, user: jay, access: "read" })),
        );

        const projects = await save("projects", [
            { add: { name: "Mobile", leadId: ada } },
            { add: { name: SECRET_PROJECT, leadId: ada } },
        ]);
        const mobile = idOf(projects, "name", "Mobile");
        const hidden = idOf(projects, "name", SECRET_PROJECT);

        await save("projects", [{ grant: mobile, user: jay, access: "read" }]);

        const tasks = await save("tasks", [
            {
                add: {
                    title: "T1",
                    status: "open",
                    priority: 3,
                    projectId: mobile,
                    assigneeId: ada,
                },
            },
            { add: { title: "T2", status: "open", priority: 2, projectId: mobile } },
            { add: { title: "T3", status: "open", priority: 1, projectId: hidden } },
            { add: { title: SECRET_TASK, status: "open", priority: 0, projectId: mobile } },
        ]);
        const [t1, t2] = ["T1", "T2"].map((title) => idOf(tasks, "title", title));

        // Beta 3 refuses to share a row whose linked row the person cannot see, so Jay gets T1 and T2 only.
        await save(
            "tasks",
            [t1, t2].map((id) => ({ grant: id, user: jay, access: "read" })),
        );

        const tabs = {
            owner: await tab(world, owner(app), "owner"),
            jay: await tab(world, app.config.userById(jay)!, "Jay"),
        };
        const query = {
            where: { status: "open" },
            orderBy: ["priority"],
            limit: 20,
            joins: {
                project: { via: "projectId", kind: "left" },
                assignee: { via: "assigneeId", kind: "left" },
                lead: { via: "leadId", from: "project", kind: "left" },
            },
        };

        const watch = async (who: Tab) => {
            const watchId = `w-${who.who}`;
            const reply = await world.call<{
                watchId: string;
                seq: number;
                result: RecordQueryResultV2;
            }>("extension-records/watch-query", {
                who: who.who,
                body: {
                    connection: who.connection,
                    watchId,
                    consumer: "tracker",
                    module: "tracker",
                    collection: "tasks",
                    query,
                },
            });

            return { watchId, reply };
        };

        const first = await watch(tabs.owner);

        assert.equal(first.reply.status, 200, first.reply.text);

        const second = await watch(tabs.jay);

        assert.equal(second.reply.status, 200, second.reply.text);

        const titles = (result: RecordQueryResultV2) => result.rows.map((row) => row.fields.title);
        const mine = first.reply.body.result;
        const theirs = second.reply.body.result;

        assert.deepEqual(titles(mine), [SECRET_TASK, "T3", "T2", "T1"]);
        assert.deepEqual(titles(theirs), ["T2", "T1"]);

        const row = (result: RecordQueryResultV2, title: string) =>
            result.rows.find((each) => each.fields.title === title)!;

        // Exact joined rows, chained through an alias; a hidden target is null, as if it did not exist.
        assert.equal(row(mine, "T1").joined?.project?.fields.name, "Mobile");
        assert.equal(row(mine, "T1").joined?.lead?.fields.name, "Ada");
        assert.equal(row(mine, "T1").joined?.assignee?.fields.name, "Ada");
        assert.equal(row(mine, "T3").joined?.project?.fields.name, SECRET_PROJECT);
        assert.equal(row(theirs, "T1").joined?.lead?.fields.name, "Ada");
        assert.equal(row(theirs, "T2").joined?.assignee, null);
        assert.ok(first.reply.body.result.linkedRevisions);

        // One field changes, and one joined row: patches for both audiences, no reset.
        await save("tasks", [
            {
                replace: t1,
                fields: {
                    title: "T1",
                    status: "open",
                    priority: 9,
                    projectId: mobile,
                    assigneeId: ada,
                },
            },
        ]);
        await save("projects", [{ replace: mobile, fields: { name: "Mobile 2", leadId: ada } }]);

        const settled = async (who: Tab, watchId: string, count: number) => {
            const started = Date.now();

            while (deltas(who, watchId).length < count) {
                assert.ok(Date.now() - started < 10_000, `${who.who} got ${count} deltas`);
                await new Promise((resolve) => setTimeout(resolve, 20));
            }

            return deltas(who, watchId);
        };

        for (const [who, watchId] of [
            [tabs.owner, first.watchId],
            [tabs.jay, second.watchId],
        ] as const) {
            const events = await settled(who, watchId, 2);

            assert.ok(
                events.every((event) => event.kind === "delta"),
                `${who.who}: deltas, not a refetch`,
            );

            const ops = events.flatMap((event) => (event.kind === "delta" ? event.ops : []));

            assert.ok(ops.some((op) => op.op === "patch" && op.id === t1));
            assert.ok(
                ops.some(
                    (op) =>
                        op.op === "patch" &&
                        op.id === t2 &&
                        op.joined?.project?.fields.name === "Mobile 2",
                ),
            );
        }

        // Revoking a row grant: Jay gets a bare remove, with no field data.
        const before = deltas(tabs.jay, second.watchId).length;

        await save("tasks", [{ grant: t2, user: jay, access: null }]);

        const revoked = (await settled(tabs.jay, second.watchId, before + 1)).slice(before);
        const removes = revoked.flatMap((event) =>
            event.kind === "delta" ? event.ops.filter((op) => op.op === "remove") : [],
        );

        assert.deepEqual(removes, [{ op: "remove", id: t2 }]);

        // Each watch's events come in order, with no gap: seq goes up by 1 from the first answer's 1.
        for (const [who, watchId] of [
            [tabs.owner, first.watchId],
            [tabs.jay, second.watchId],
        ] as const) {
            assert.deepEqual(
                deltas(who, watchId).map((event) => event.seq),
                deltas(who, watchId).map((_, index) => index + 2),
                who.who,
            );
        }

        // A stopped watch sends nothing more.
        const stop = await world.call(
            `extension-records/watch-query/${first.watchId}?connection=${tabs.owner.connection}`,
            { method: "DELETE" },
        );

        assert.equal(stop.status, 200, stop.text);

        const stopped = deltas(tabs.owner, first.watchId).length;
        const jaySaw = deltas(tabs.jay, second.watchId).length;

        await save("tasks", [
            {
                replace: t1,
                fields: {
                    title: "T1",
                    status: "open",
                    priority: 8,
                    projectId: mobile,
                    assigneeId: ada,
                },
            },
        ]);
        await settled(tabs.jay, second.watchId, jaySaw + 1);
        assert.equal(deltas(tabs.owner, first.watchId).length, stopped);

        // Nothing Jay may not see ever reached Jay's tab.
        const told = JSON.stringify(tabs.jay.events);

        assert.equal(told.includes(SECRET_PROJECT), false);
        assert.equal(told.includes(SECRET_TASK), false);
    } finally {
        await world.close();
    }
});

// Review finding 1: the host runs a live query, so no route rule of the module applies. A guest must never read a
// plain collection (no `grants: true`) through a join from a protected root: not live, and not through a service.
const CRM = `export default (_host: any, web: any) => {
    const notes = web.records("notes", {
        versions: [{ version: 1, fields: { text: "string" } }],
        scope: "app",
        services: "read",
    });
    const tasks = web.records("tasks", {
        versions: [{ version: 1, fields: { title: "string", noteId: { ref: "notes" } } }],
        scope: "app",
        grants: true,
        services: "read",
    });
    const all: Record<string, any> = { notes, tasks };

    web.client("crm.js", { access: "view" });
    web.route("POST", "save/:name", async (request: any) => {
        const records = all[request.params.name];
        const { revision } = await records.read(request);

        return records.save(request, revision, request.body.changes);
    });
    web.provide({ query: (request: any, query: any) => tasks.query(request, query) });
};
`;

const DESK = `export default (_host: any, web: any) => {
    web.client("desk.js", { access: "view" });
    web.route(
        "GET",
        "ask",
        (request: any) => web.use("crm").query(request, JSON.parse(request.query.get("q"))),
        { access: "view" },
    );
};
`;

const SECRET_NOTE = "Note Hidden-Heron";

test("a guest never reads a plain collection through a join, live or one-shot", async (t) => {
    const world = await openWorld(["recordsV2"]);

    try {
        const { app } = world;
        const jay = world.person("Jay", "guest");
        const probe = await world.call("extension-records/watch-query", { body: {} });

        if (
            !landed(
                t,
                1,
                probe.status !== 404,
                "POST /api/extension-records/watch-query (design §1(a).4)",
            )
        ) {
            return;
        }

        await world.dropIn({ "crm.ts": CRM, "crm.js": "export default () => {};\n" }, "crm.ts");
        await world.dropIn({ "desk.ts": DESK, "desk.js": "export default () => {};\n" }, "desk.ts");

        const save = async (name: string, changes: unknown[]) => {
            const reply = await world.call<{
                rows: { id: string; fields: Record<string, unknown> }[];
            }>(`x/crm/save/${name}`, { body: { changes } });

            assert.equal(reply.status, 200, reply.text);

            return reply.body.rows;
        };

        const [note] = await save("notes", [{ add: { text: SECRET_NOTE } }]);
        const [task] = await save("tasks", [{ add: { title: "Call", noteId: note!.id } }]);

        await save("tasks", [{ grant: task!.id, user: jay, access: "read" }]);

        const query = { limit: 20, joins: { note: { via: "noteId", kind: "left" } } };
        const jayTab = await tab(world, app.config.userById(jay)!, "Jay");
        const ownerTab = await tab(world, owner(app), "owner");

        const watch = (who: Tab) =>
            world.call<{ result: RecordQueryResultV2 }>("extension-records/watch-query", {
                who: who.who,
                body: {
                    connection: who.connection,
                    watchId: `w-${who.who}`,
                    consumer: "crm",
                    module: "crm",
                    collection: "tasks",
                    query,
                },
            });

        // The owner reads the join; this is what a guest must not get.
        const mine = await watch(ownerTab);

        assert.equal(mine.status, 200, mine.text);
        assert.equal(mine.body.result.rows[0]?.joined?.note?.fields.text, SECRET_NOTE);

        // Live: the guest's watch is refused, and a later write sends the guest nothing.
        const live = await watch(jayTab);

        assert.equal(live.status, 403, live.text);

        // A refused tab learns no field or join names: it gets 403 before the query is read.
        const unread = await world.call("extension-records/watch-query", {
            who: jayTab.who,
            body: {
                connection: jayTab.connection,
                watchId: "w-unread",
                consumer: "crm",
                module: "crm",
                collection: "notes",
                query: { limit: 5, joins: { probe: { via: "secretField", kind: "left" } } },
            },
        });

        assert.equal(unread.status, 403, unread.text);
        assert.equal(unread.text.includes("secretField"), false);
        await save("notes", [{ replace: note!.id, fields: { text: `${SECRET_NOTE} 2` } }]);
        await new Promise((resolve) => setTimeout(resolve, 100));

        // One-shot, through another module's service: refused too.
        const once = await world.call(`x/desk/ask?q=${encodeURIComponent(JSON.stringify(query))}`, {
            who: "Jay",
        });

        assert.equal(once.status, 403, once.text);

        for (const text of [live.text, once.text, JSON.stringify(jayTab.events)]) {
            assert.equal(text.includes(SECRET_NOTE), false);
        }
    } finally {
        await world.close();
    }
});

// Review finding 5: `pocket.onRecords` replaces the tab's list of invalidation watches. That must not end the tab's live
// queries without a word.
test("a new onRecords list keeps the tab's live queries", async (t) => {
    const world = await openWorld(["recordsV2"]);

    try {
        const { app } = world;
        const probe = await world.call("extension-records/watch-query", { body: {} });

        if (
            !landed(
                t,
                1,
                probe.status !== 404,
                "POST /api/extension-records/watch-query (design §1(a).4)",
            )
        ) {
            return;
        }

        await world.dropIn({ "crm.ts": CRM, "crm.js": "export default () => {};\n" }, "crm.ts");

        const save = async (name: string, changes: unknown[]) => {
            const reply = await world.call(`x/crm/save/${name}`, { body: { changes } });

            assert.equal(reply.status, 200, reply.text);
        };

        await save("notes", [{ add: { text: "First" } }]);

        const mine = await tab(world, owner(app), "owner");
        const live = await world.call("extension-records/watch-query", {
            body: {
                connection: mine.connection,
                watchId: "notes",
                consumer: "crm",
                module: "crm",
                collection: "notes",
                query: { limit: 20 },
            },
        });

        assert.equal(live.status, 200, live.text);

        const list = await world.call("extension-records/watch", {
            body: {
                connection: mine.connection,
                seq: 1,
                watches: [{ consumer: "crm", module: "crm", collection: "tasks" }],
            },
        });

        assert.equal(list.status, 200, list.text);
        await save("notes", [{ add: { text: "Second" } }]);

        const started = Date.now();

        while (!deltas(mine, "notes").length) {
            assert.ok(Date.now() - started < 10_000, "the live query still sends its changes");
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        const [event] = deltas(mine, "notes");

        assert.equal(event?.kind, "delta");
        assert.equal(event?.seq, 2);
    } finally {
        await world.close();
    }
});

// Review finding 8: a collection that uses the wider `recordsV2` limits cannot go back to the beta 3 limits. With the
// flag off, its module does not load and says why; its rows stay, and come back with the flag on.
const WIDE = `export default (_host: any, web: any) => {
    const fields: Record<string, any> = {};

    for (let at = 0; at < 40; at++) {
        fields[\`f\${at}\`] = { type: "string", optional: true };
    }

    const wide = web.records("wide", { versions: [{ version: 1, fields }], scope: "app" });

    web.route("GET", "rows", async (request: any) => (await wide.read(request)).rows.length);
    web.route("POST", "add", async (request: any) => {
        const { revision } = await wide.read(request);

        return (await wide.save(request, revision, [{ add: { f39: "kept" } }])).rows.length;
    });
};
`;

test("a collection with the wider recordsV2 limits says why it does not load with the flag off", async () => {
    const world = await openWorld(["recordsV2"]);

    try {
        await world.dropIn({ "wide.ts": WIDE }, "wide.ts");

        const added = await world.call("x/wide/add", { body: {} });

        assert.equal(added.status, 200, added.text);

        await world.restart([]);
        assert.match(world.error("wide.ts") ?? "", /recordsV2/);

        // The stored ledger says the same, also for code that no longer declares the wide version.
        const fields = Object.fromEntries(
            Array.from({ length: 40 }, (_, at) => [`f${at}`, { type: "string", optional: true }]),
        );
        const ledger = {
            schema: encode([
                withV2Limits(() =>
                    history("wide", [{ version: 1, fields }], undefined, {
                        scope: "app",
                    }),
                ),
            ]),
        };

        assert.throws(() => decode(ledger, "wide"), /wider limits of the depth feature recordsV2/);

        await world.restart(["recordsV2"]);
        assert.equal(world.error("wide.ts"), undefined);

        const rows = await world.call("x/wide/rows");

        assert.equal(rows.status, 200, rows.text);
        assert.equal(rows.body, 1);
    } finally {
        await world.close();
    }
});
