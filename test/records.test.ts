/** Drop-in records through actual routes, staged cutover and Undo, cold loader and SQLite. */
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    ownerApproves,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { type ConversationId, defineDoc, type Storage } from "@earendil-works/pi-durable";
import { createHandler } from "../src/server/http.ts";
import { beginStage, readFirst, versionOf } from "../src/server/staged-dropins.ts";
import type { RecordSharingView, RecordSnapshot } from "../types/pocket.d.ts";
import { sidecar } from "../src/server/record-adoption.ts";
import { checkpointDocuments } from "../src/server/record-checkpoint.ts";
import { digest, type SavedRows } from "../src/server/record-rows.ts";
import { recordHistory } from "../src/server/record-stores.ts";
import { history, compatible } from "../src/server/record-schema.ts";
import { conversationTree } from "../src/server/sharing-docs.ts";
import { placedList, placedRecords } from "./records/recovery.ts";

const v1 = readFileSync(new URL("./records/checklist-v1.ts", import.meta.url), "utf8");
const v2 = readFileSync(new URL("./records/checklist-v2.ts", import.meta.url), "utf8");
const ledgerFor = (module: string) =>
    defineDoc({
        kind: `pocket.record-history.${module}`,
        version: 1,
        scope: "session",
        initial: () => ({ schema: "" }),
        checkpointWhen: () => true,
    });
const rowsFor = (module: string) =>
    defineDoc<SavedRows>({
        kind: `pocket.record-rows.${module}`,
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
        initial: () => ({ version: 0, revision: "", schema: "", rows: {} }),
        checkpointWhen: () => true,
    });

after(cleanUp);

async function setup(dir: string, source = v1, module = "trip") {
    const file = `${module}.ts`;
    const ledger = ledgerFor(module);
    const saved = rowsFor(module);
    const data = join(root, dir);
    const folder = join(data, "extensions");
    const path = join(folder, file);
    const model = scriptedModel();
    let server: Server;
    let app!: App;
    let base = "";

    async function start() {
        app = await openApp(model, data);
        server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/x/${module}/list/`;
    }

    async function stop() {
        server.closeAllConnections();
        server.close();
        await app.close();
    }

    mkdirSync(folder, { recursive: true });

    if (source.includes('web.client("trip.js")')) {
        writeFileSync(join(folder, "trip.js"), "export default function setup() {}\n");
    }

    writeFileSync(path, source);
    await start();
    const first = await newSession(app);
    const second = await newSession(app);
    const people = {
        owner: app.config.ownerToken,
        guest: app.config.addUser("Jay", "guest").token,
        viewer: app.config.addUser("Lee", "viewer").token,
        limited: app.config.addUser("Sid", "guest", [String(first)]).token,
    };

    await app.setExtensionEnabled(owner(app), file, true);

    const call = async <T = RecordSnapshot>(
        body?: unknown,
        who: keyof typeof people = "owner",
        status = 200,
        id: ConversationId = first,
    ) => {
        const response = await fetch(base + id, {
            headers: {
                authorization: `Bearer ${people[who]}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        });
        const text = await response.text();

        assert.equal(response.status, status, text);

        return JSON.parse(text) as T;
    };

    return {
        file,
        ledger,
        saved,
        call,
        first,
        second,
        stop,
        get app() {
            return app;
        },
        async spaces(change: object) {
            const path = new URL("/api/extension-records/spaces", base);
            const headers = {
                authorization: `Bearer ${people.owner}`,
                "x-pocket": "1",
                "content-type": "application/json",
            };
            const { revision } = (await (
                await fetch(path, { headers })
            ).json()) as RecordSharingView;
            const response = await fetch(path, {
                method: "POST",
                headers,
                body: JSON.stringify({ revision, change }),
            });
            const text = await response.text();

            assert.equal(response.status, 200, text);

            return JSON.parse(text) as RecordSharingView;
        },
        async recover(body: object, status = 200, who: keyof typeof people = "owner") {
            const response = await fetch(
                new URL(`/api/extension-records/${module}/recovery`, base),
                {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${people[who]}`,
                        "x-pocket": "1",
                        "content-type": "application/json",
                    },
                    body: JSON.stringify(body),
                },
            );
            const text = await response.text();

            assert.equal(response.status, status, text);

            return JSON.parse(text);
        },
        enabled: (on: boolean) => app.setExtensionEnabled(owner(app), file, on),
        point: (id = first) =>
            app.harness.snapshot(checkpointDocuments(module).records, id, context),
        async boot(next: string) {
            await stop();
            writeFileSync(path, next);
            await start();

            // The owner approves the new files, as the card would.
            if (app.loader.held(file)) {
                await ownerApproves(app, file);
            }
        },
        async load(next: string) {
            writeFileSync(path, next);
            await ownerApproves(app, file);
        },
        disk: () => readFileSync(path, "utf8"),
        async activate() {
            const change = readFirst(folder, file);

            await app.loader.applyStaged(file, {
                first: {
                    change,
                    turnOn: () => {
                        app.config.setExtensionEnabled(file, true);

                        return () => app.config.setExtensionEnabled(file, false);
                    },
                },
                still: () => {},
            });

            return versionOf(change);
        },
        withdraw: (expected?: string) =>
            app.loader.withdrawStaged(file, {
                ...(expected === undefined ? {} : { expected }),
                still: () => {},
                turnOff: () => app.setExtensionEnabled(owner(app), file, false),
            }),
        stage: () => {
            const draft = join(beginStage(folder, file).folder, file);

            return (next: string) => writeFileSync(draft, next);
        },
        // The owner's tap on the card of the staged change.
        apply: (undo = false, still = () => {}) =>
            app.loader.applyStaged(file, { undo, still, approved: true }),
        raw: async () => ({
            meta: await app.harness.snapshot(ledger, context),
            a: await app.harness.snapshot(saved, first, context),
            b: await app.harness.snapshot(saved, second, context),
        }),
    };
}

test("staging is read-only; the older writer preserves added fields through Undo and restart", async (t) => {
    const s = await setup("departure");

    t.after(s.stop);
    const { call, raw } = s;
    const empty = await call();
    const kit = { title: "First aid", packed: false };

    await call(undefined, "limited", 404);
    await call({ revision: empty.revision, ...kit }, "viewer", 405); // The GET on this path is visible.
    await call({ revision: empty.revision, ...kit }, "guest", 409, s.second);
    assert.deepEqual(await raw(), { meta: undefined, a: undefined, b: undefined });

    const one = await call({ revision: empty.revision, ...kit }, "guest");
    const id = one.rows[0]!.id;
    const other = await call(undefined, "owner", 200, s.second);

    await call({ revision: other.revision, title: "Map", packed: true }, "owner", 200, s.second);
    const before = await raw();
    const write = s.stage();

    write(v2.replace('migrate: { carrier: "" },', ""));
    await assert.rejects(s.apply(), /migrate/);
    write(v2);
    let checks = 0;

    await assert.rejects(
        s.apply(false, () => {
            if (++checks > 1) {
                throw new Error("no longer approved");
            }
        }),
        /no longer approved/,
    );
    assert.equal(s.disk(), v1);
    assert.deepEqual(await raw(), before);
    await s.apply();
    const two = await call(undefined, "viewer");

    assert.deepEqual(two.rows, [{ id, fields: { ...kit, carrier: "" } }]);
    await call({ revision: one.revision, id, carrier: "old" }, "guest", 409);
    assert.deepEqual(await raw(), before);
    const updated = await call({ revision: two.revision, id, carrier: "Gia" }, "guest");
    const more = await call({
        revision: updated.revision,
        title: "Tent",
        packed: false,
        carrier: "Joe",
    });
    const bound = await raw();

    assert.equal(bound.a?.version, 2);
    assert.deepEqual(bound.b, before.b);
    await s.apply(true);
    assert.deepEqual(await raw(), bound);
    await s.boot(v1);
    const older = await call();

    assert.deepEqual(older.rows[0], { id, fields: kit });
    await call({ revision: older.revision, remove: [id, id] }, "owner", 409);
    assert.deepEqual(await raw(), bound, "failure of the second removal rolls back the first");
    const changed = await call({ revision: older.revision, id, ...kit, packed: true });

    await call({ revision: older.revision, id, ...kit }, "guest", 409);
    const remaining = await call({
        revision: changed.revision,
        id: more.rows[1]!.id,
        remove: true,
    });

    await call({ revision: remaining.revision, title: "Compass", packed: true });
    assert.deepEqual((await raw()).meta, bound.meta);
    await say(s.app, s.first, "Ready?");
    const last = (await s.app.transcripts.allEntries(s.first, false)).at(-1)!;
    const fork = await s.app.commands.fork(s.first, owner(s.app), { entryId: last.id });

    await s.load(v2);
    assert.deepEqual((await call(undefined, "owner", 200, fork.id)).rows, (await call()).rows);
    assert.deepEqual(
        (await call()).rows.map((row) => row.fields),
        [
            { ...kit, packed: true, carrier: "Gia" },
            { title: "Compass", packed: true, carrier: "" },
        ],
    );
    assert.deepEqual((await call(undefined, "guest", 200, s.second)).rows[0]!.fields, {
        title: "Map",
        packed: true,
        carrier: "",
    });
});

test("a committed newer history stops incompatible Undo, edits, omissions and rewrites at boot", async (t) => {
    const s = await setup("refuse");
    const { file } = s;
    const next = v2.replace('earlier: "project"', 'earlier: "refuse"');

    t.after(s.stop);
    s.stage()(next);
    await s.apply();
    const { revision } = await s.call();

    await s.call({ revision, title: "Radio", carrier: "Meg", packed: false });
    const bound = await s.raw();

    await assert.rejects(s.apply(true), /version 2 needs newer code/);
    assert.equal(s.disk(), next);
    await assert.rejects(s.load(v1), /version 2 needs newer code/);
    assert.equal((await s.call()).rows[0]!.fields.carrier, "Meg");
    await s.boot(next.replace('migrate: { carrier: "" }', 'migrate: { carrier: "changed" }'));
    await s.call(undefined, "owner", 404);
    assert.match(
        s.app.loader.list().find((row) => row.file === file)!.error!,
        /version 2 changed in place/,
    );
    await s.boot('export default (_, web) => web.route("GET", "list/:id", () => ({}));');
    await s.call(undefined, "owner", 404);
    assert.match(
        s.app.loader.list().find((row) => row.file === file)!.error!,
        /restore the declaration/,
    );
    assert.deepEqual(await s.raw(), bound);
    await s.load(next);
    assert.equal((await s.call()).rows[0]!.fields.carrier, "Meg");
});

test("a stale request and a forged conversation cannot write; future rows fail only their conversation", async (t) => {
    const s = await setup("guards");

    t.after(s.stop);
    const { app, first, second, file, ledger, saved } = s;
    const hit = app.webs.match("trip", "POST", ["list", String(first)], owner(app));

    assert.ok(hit && "route" in hit);
    const handle = hit.route.handle;

    hit.route.handle = (request: Parameters<typeof handle>[0]) => {
        Object.assign(request, {
            conversation: { id: second },
            commit: () => assert.fail("mutable method"),
        });

        return handle(request as never);
    };

    const body = { title: "Water", packed: false, revision: (await s.call()).revision };
    const { revision } = await s.call(body);
    const snapshot = await s.raw();

    assert.equal(snapshot.b, undefined);

    hit.route.handle = async (request: Parameters<typeof handle>[0]) => {
        await s.load(v2);

        return handle(request as never);
    };

    await s.call({ ...body, revision }, "guest", 403);
    assert.deepEqual(await s.raw(), snapshot);
    await app.harness.commit(async (tx) => {
        (await tx.doc(saved, first)).version = 2; // newer than the *committed* history, even though this code knows v2
    }, context);
    const corrupt = await s.raw();

    await s.call(undefined, "owner", 409);
    await s.call({ ...body, revision, carrier: "Pat" }, "guest", 409);
    assert.deepEqual((await s.call(undefined, "guest", 200, second)).rows, []);
    assert.deepEqual(await s.raw(), corrupt);
    await app.harness.commit(async (tx) => {
        (await tx.doc(ledger)).schema = "do-not-repeat";
    }, context);
    const broken = await s.raw();

    await s.boot(v2);
    const problem = s.app.loader.list().find((row) => row.file === file)!.error!;

    assert.match(problem, /cannot verify stored history/);
    assert.doesNotMatch(problem, /do-not-repeat/);
    await s.call(undefined, "owner", 404);
    assert.deepEqual(await s.raw(), broken);
});

test("a first write while the staged Undo waits for a tab invalidates the earlier preflight", async (t) => {
    const client = (source: string) =>
        source.replace(
            "    if (typeof web.records",
            '    web.client("trip.js");\n    if (typeof web.records',
        );
    const s = await setup("fence", client(v1));
    const next = client(v2.replace('earlier: "project"', 'earlier: "refuse"'));

    t.after(s.stop);
    s.stage()(next);
    await s.apply();
    const { revision } = await s.call();
    let written: Awaited<ReturnType<typeof s.raw>> | undefined;

    await assert.rejects(
        s.app.loader.applyStaged(s.file, {
            undo: true,
            still: () => {},
            attempt: async () => {
                await s.call({ revision, title: "Rope", carrier: "Lou", packed: true }, "guest");
                written = await s.raw();
            },
        }),
        /version 2 needs newer code/,
    );
    assert.ok(written?.a);
    assert.deepEqual(await s.raw(), written);
    assert.equal(s.disk(), next);
});

test("a staged project rename preserves the new fields on old reads and writes after Undo", async (t) => {
    const s = await setup("rename");

    t.after(s.stop);
    const named = v2
        .replace(
            'fields: { title: "string", packed: "boolean", carrier: "string" }',
            'fields: { label: "string", packed: "boolean", carrier: "string" }',
        )
        .replace(
            'migrate: { carrier: "" }',
            'ops: [{rename:"title", to:"label"}, {add:"carrier", default:""}]',
        )
        .replace("add: { title, packed, carrier }", "add: { label: title, packed, carrier }");
    const one = await s.call({ revision: (await s.call()).revision, title: "Bag", packed: false });
    const id = one.rows[0]!.id;
    const before = await s.raw();

    s.stage()(named);
    await s.apply();
    const two = await s.call();

    assert.deepEqual(two.rows, [{ id, fields: { label: "Bag", packed: false, carrier: "" } }]);
    assert.deepEqual(await s.raw(), before);
    await s.call({ revision: two.revision, id, carrier: "Leo" });
    const bound = await s.raw();

    await s.apply(true);
    assert.deepEqual(await s.raw(), bound);
    assert.deepEqual((await s.call()).rows, one.rows);
    await s.call({ revision: one.revision, id, title: "Stale", packed: true }, "owner", 409);
    const changed = await s.call(
        { revision: (await s.call()).revision, id, title: "Pack", packed: true },
        "guest",
    );

    await s.call({ revision: changed.revision, title: "Key", packed: false });
    await s.boot(named);
    const reopened = await s.call();

    assert.deepEqual(reopened.rows[0], {
        id,
        fields: { label: "Pack", packed: true, carrier: "Leo" },
    });
    assert.deepEqual(reopened.rows[1]!.fields, { label: "Key", packed: false, carrier: "" });
    assert.equal(await s.point(), undefined);
});

test("only manual first-activation Undo is fenced after committing a refused step", async (t) => {
    const s = await setup("first-undo");
    const code = v2.replace('earlier: "project"', 'earlier: "refuse"');

    t.after(s.stop);
    await s.enabled(false);
    s.stage()(code);
    await s.activate();
    await s.withdraw(); // Just declaring a refusal does not block Undo.
    assert.equal(s.disk(), v1);
    s.stage()(code);
    const expected = await s.activate();
    const result = await s.call({
        revision: (await s.call()).revision,
        title: "Ticket",
        packed: false,
        carrier: "Sam",
    });
    const before = await s.raw();
    const point = await s.point();

    await assert.rejects(s.withdraw(), /Recover records in Extensions/);
    assert.equal(s.disk(), code);
    assert.equal(s.app.loader.enabled(s.file), true);
    assert.deepEqual(await s.call(), result);
    assert.deepEqual(await s.raw(), before);
    assert.deepEqual(await s.point(), point);
    await s.withdraw(expected); // Failed startup still withdraws the exact candidate and leaves data intact.
    assert.equal(s.disk(), v1);
    assert.equal(s.app.loader.enabled(s.file), false);
    assert.deepEqual(await s.raw(), before);
    assert.deepEqual(await s.point(), point);
});

const batch = (revision: string, ...changes: unknown[]) => ({ revision, changes });
const protectedLists = (upgrade = false) => `export default (_,web) => {
    const versions = [{version:1, fields:{pair:"string",cost:"string",note:"string"}}];
    ${
        upgrade
            ? `versions.push({version:2,fields:{name:"string",surname:"string",cost:"number"},earlier:"refuse",
        ops:[{split:"pair",to:["name","surname"],separator:" "},{convert:"cost",fallback:0},{drop:"note"}]});`
            : ""
    }
    const items = web.records("items", {versions,grants:true});
    const tags = web.records("tags",{versions:[{version:1, fields:{item:{ref:"items"},title:"string"}}],grants:true});
    web.conversationRoute("GET","list/:id",async r => ({items:await items.read(r),tags:await tags.read(r)}),{conversation:"id"});
    web.conversationRoute("POST","list/:id",r=>web.saveRecords(r,r.body),{conversation:"id"});
}`;

type Lists = { items: RecordSnapshot; tags: RecordSnapshot };
const item = { pair: "Ann Brown", cost: "4", note: "private" };
const upgraded = { name: "Anne", surname: "Brown", cost: 8 };

test("owner recovery restores the exact batch, grants and ledger after restart; stale and cross-scope confirmations cannot write", async (t) => {
    const s = await setup("recover", protectedLists());

    t.after(s.stop);
    const read = (id = s.first) => s.call<Lists>(undefined, "owner", 200, id);
    const guest = s.app.config.users.find((user) => user.name === "Jay")!.id;
    const empty = await read();
    const created = await s.call<Lists>({
        items: batch(empty.items.revision, { add: item, as: "one" }),
        tags: batch(empty.tags.revision, { add: { item: "@one", title: "early" } }),
    });
    const id = created.items.rows[0]!.id;
    const tag = created.tags.rows[0]!.id;
    const grant = (access: "edit" | null) => ({ grant: id, user: guest, access });
    const edit = (name: string) => ({ replace: id, fields: { ...upgraded, name } });
    const changeTag = { replace: tag, fields: { item: id, title: "later" } };
    const target = { conversationId: s.first };

    await s.call({ items: batch(created.items.revision, grant("edit")) });
    await s.call(
        { items: batch((await read(s.second)).items.revision, { add: item }) },
        "owner",
        200,
        s.second,
    );
    const old = await read();
    const tags = () => s.app.harness.snapshot(rowsFor("trip.tags"), s.first, context);
    const oldTags = await tags();
    const before = await s.raw();

    s.stage()(protectedLists(true));
    await s.apply();
    const page = await read();

    assert.deepEqual(page.items.rows[0]!.fields, { name: "Ann", surname: "Brown", cost: 4 });
    assert.deepEqual(await s.raw(), before);
    await s.call(
        {
            items: batch(page.items.revision, edit("Bad")),
            tags: batch(old.tags.revision, changeTag),
        },
        "owner",
        409,
    );
    await s.call(
        {
            items: batch(page.items.revision, edit("Bad")),
            tags: batch(
                page.tags.revision,
                { ...changeTag, fields: { item: id, title: "bad" } },
                { remove: id },
            ),
        },
        "owner",
        404,
    );
    assert.equal(await s.point(), undefined);
    assert.deepEqual(await s.raw(), before);
    await s.call({
        items: batch(page.items.revision, edit("Anne"), grant(null)),
        tags: batch(page.tags.revision, changeTag),
    });
    const point = await s.point();

    assert.ok(point?.seal);
    assert.equal(await s.point(s.second), undefined);
    await assert.rejects(s.apply(true), /needs newer code/);
    assert.equal(s.disk(), protectedLists(true));
    await s.recover(target, 409);
    await s.enabled(false);
    await s.recover(target, 403, "guest");
    await s.recover(target, 403, "viewer");
    await s.recover({ ...target, confirm: true }, 400);
    const first = await s.recover(target);

    assert.equal(first.available, true);
    assert.equal(first.changes.length, 2);
    assert.equal(
        first.changes.find((entry: { collection: string }) => entry.collection === "items")
            .sharing[0].edit,
        1,
    );
    assert.doesNotMatch(JSON.stringify(first), /Ann Brown|private|later/);
    await s.recover({ conversationId: s.second, confirm: first.revision }, 409);
    await s.recover({ confirm: first.revision }, 409);
    await s.enabled(true);
    await s.call({ items: batch((await read()).items.revision, edit("Later")) });
    assert.deepEqual(await s.point(), point);
    await s.enabled(false);
    const changed = await s.raw();
    const changedTags = await tags();

    assert.notDeepEqual(changedTags, oldTags);
    await s.recover({ ...target, confirm: first.revision }, 409);
    assert.deepEqual(await s.raw(), changed);
    assert.deepEqual(await tags(), changedTags);
    await s.boot(protectedLists(true));
    const preview = await s.recover(target);

    assert.deepEqual(await s.point(), point);
    assert.ok((await s.recover({ ...target, confirm: preview.revision })).restored);
    assert.deepEqual(await s.raw(), before);
    assert.deepEqual(await tags(), oldTags);
    assert.equal(await s.point(), undefined);
    await s.recover({ ...target, confirm: preview.revision }, 409);
    assert.equal(s.disk(), protectedLists(true));
    await s.boot(protectedLists());
    await s.enabled(true);
    const recovered = await read();

    assert.deepEqual(recovered.items.rows, old.items.rows);
    assert.deepEqual(recovered.tags.rows, old.tags.rows);
    await s.call({ items: batch(old.items.revision, grant(null)) }, "owner", 409);
});

const orchardCode = (version: number, fruitVersion = version) => `export default (_, web) => {
    const list = (name, extra, end) => web.records(name, {grants:true, versions:[
        {version:1, fields:{name:"string",legacy:"string",...extra}},
        {version:2, fields:{name:"string",...extra},earlier:"refuse",ops:[{drop:"legacy"}]},
        {version:3, fields:{name:"string",...extra,note:{type:"string",optional:true}},earlier:"project",migrate:{}},
    ].slice(0,end)});
    const orchards = list("orchards", {}, ${version});
    const fruit = list("fruit", {orchard:{ref:"orchards"}}, ${fruitVersion});
    const bound = {conversation:"id"};
    web.conversationRoute("GET","list/:id",async r=>({orchards:await orchards.read(r),fruit:await fruit.read(r)}),bound);
    web.conversationRoute("POST","list/:id",r=>web.saveRecords(r,r.body),bound);
}`;

type Garden = { orchards: RecordSnapshot; fruit: RecordSnapshot };

test("separate incompatible saves restore both orchards and fruit before reopening version 1", async (t) => {
    const s = await setup("separate", orchardCode(1));

    t.after(s.stop);
    const read = () => s.call<Garden>();
    const target = { conversationId: s.first };
    const user = s.app.config.users.find((each) => each.name === "Jay")!.id;
    const empty = await read();
    const created = await s.call<Garden>({
        orchards: batch(empty.orchards.revision, {
            add: { name: "Hill", legacy: "East" },
            as: "hill",
        }),
        fruit: batch(empty.fruit.revision, {
            add: { name: "Pear", legacy: "Green", orchard: "@hill" },
        }),
    });
    const orchard = created.orchards.rows[0]!.id;
    const pear = created.fruit.rows[0]!.id;
    const grant = (id: string) => ({ grant: id, user, access: "read" });
    const original = await s.call<Garden>({
        orchards: batch(created.orchards.revision, grant(orchard)),
        fruit: batch(created.fruit.revision, grant(pear)),
    });
    const other = await s.call<Garden>(undefined, "owner", 200, s.second);

    await s.call(
        { orchards: batch(other.orchards.revision, { add: { name: "River", legacy: "North" } }) },
        "owner",
        200,
        s.second,
    );
    const rows = () => s.app.harness.snapshot(rowsFor("trip.fruit"), s.first, context);
    const before = await s.raw();
    const fruit = await rows();

    await s.load(orchardCode(2));
    await s.call({
        orchards: batch((await read()).orchards.revision, {
            replace: orchard,
            fields: { name: "West" },
        }),
    });
    await s.enabled(false);
    const first = await s.recover(target);

    await s.enabled(true);
    await s.call({
        fruit: batch((await read()).fruit.revision, { grant: pear, user, access: null }),
    });
    await s.enabled(false);
    const combined = await s.point();

    await s.recover({ ...target, confirm: first.revision }, 409);
    assert.deepEqual(await s.point(), combined);
    assert.equal(await s.point(s.second), undefined);
    const preview = await s.recover(target);

    assert.equal(preview.at, first.at);
    assert.equal(preview.changes[1].sharing[0].read, 1);

    await s.recover({ ...target, confirm: preview.revision });
    await s.boot(orchardCode(1));
    await s.enabled(true);
    const restored = await read();

    assert.deepEqual(
        preview.changes.map((item: { collection: string }) => item.collection),
        ["orchards", "fruit"],
    );
    assert.deepEqual(restored.orchards.rows, original.orchards.rows);
    assert.deepEqual(restored.fruit.rows, original.fruit.rows);
    assert.deepEqual(await s.raw(), before);
    assert.deepEqual(await rows(), fruit);
    assert.equal(await s.point(), undefined);
});

test("an overlapping batch keeps the first absence across restart and a project step", async (t) => {
    const s = await setup("overlap", orchardCode(2));

    t.after(s.stop);
    const read = () => s.call<Garden>();
    const target = { conversationId: s.first };
    const before = await s.raw();
    const created = await s.call<Garden>({
        orchards: batch((await read()).orchards.revision, { add: { name: "Hill" } }),
    });
    const orchard = created.orchards.rows[0]!.id;
    const original = await s.point();
    const one = await s.raw();

    await s.boot(orchardCode(3));
    const page = await read();
    const change = (id: string) => ({
        orchards: batch(page.orchards.revision, { replace: orchard, fields: { name: "Lake" } }),
        fruit: batch(page.fruit.revision, { add: { name: "Pear", orchard: id } }),
    });

    await s.call(change("00000000-0000-4000-8000-000000000000"), "owner", 409);
    assert.deepEqual(await s.point(), original);
    assert.deepEqual(await s.raw(), one);
    await s.call(change(orchard));
    const point = JSON.parse((await s.point())!.payload);
    const initial = JSON.parse(original!.payload);

    assert.equal(point.generation, initial.generation);
    assert.deepEqual(point.entries[0], initial.entries[0]);
    assert.equal(point.entries.length, 2);
    await s.enabled(false);
    const preview = await s.recover(target);

    assert.deepEqual(
        preview.changes.map((change: { ledgerVersion: number }) => change.ledgerVersion),
        [0, 0],
    );
    await s.recover({ ...target, confirm: preview.revision });
    assert.deepEqual(await s.raw(), before);
    assert.equal(await s.app.harness.snapshot(rowsFor("trip.fruit"), s.first, context), undefined);
});

test("a refusal first declared in a later upgrade replaces the earlier point even on a different list", async (t) => {
    const s = await setup("later", orchardCode(2, 1));

    t.after(s.stop);
    const read = () => s.call<Garden>();
    const target = { conversationId: s.first };
    const created = await s.call<Garden>({
        orchards: batch((await read()).orchards.revision, { add: { name: "Hill" } }),
    });
    const orchard = created.orchards.rows[0]!.id;
    const earlier = JSON.parse((await s.point())!.payload);
    const before = await s.raw();

    await s.load(orchardCode(2));
    await s.call({
        fruit: batch((await read()).fruit.revision, { add: { name: "Pear", orchard } }),
    });
    assert.notEqual(JSON.parse((await s.point())!.payload).generation, earlier.generation);
    await s.enabled(false);
    const preview = await s.recover(target);

    assert.equal(preview.changes.length, 1);
    assert.equal(preview.changes[0].collection, "fruit");
    await s.recover({ ...target, confirm: preview.revision });
    assert.deepEqual(await s.raw(), before);
    assert.equal(await s.point(), undefined);
});

test("a sealed point from before target tracking can still grow and recover", async (t) => {
    const s = await setup("legacy-point", orchardCode(2));

    t.after(s.stop);
    const read = () => s.call<Garden>();
    const target = { conversationId: s.first };
    const before = await s.raw();
    const created = await s.call<Garden>({
        orchards: batch((await read()).orchards.revision, { add: { name: "Hill" } }),
    });
    const orchard = created.orchards.rows[0]!.id;

    await s.app.harness.commit(async (tx) => {
        const doc = await tx.doc(checkpointDocuments("trip").records, s.first);
        const { generation, at, origin, entries } = JSON.parse(doc.payload);

        doc.payload = JSON.stringify({ generation, at, origin, entries });
        doc.seal = digest(["trip", doc.payload]);
    }, context);
    await s.call({
        fruit: batch((await read()).fruit.revision, { add: { name: "Fig", orchard } }),
    });
    await s.enabled(false);
    const preview = await s.recover(target);

    assert.equal(preview.changes.length, 2);
    await s.recover({ ...target, confirm: preview.revision });
    assert.deepEqual(await s.raw(), before);
});

test("app-wide recovery ignores session confirmations and leaves the session collection unchanged", async (t) => {
    const code = (upgrade: boolean) => `export default (_,web) => {
        const versions = [{version:1,fields:{label:"string",text:"string"}}];
        const local = web.records("local", versions);
        ${upgrade ? `versions.push({version:2,fields:{line:"string"},earlier:"refuse",ops:[{join:["label","text"],to:"line",separator:": "}]});` : ""}
        const shared = web.records("shared", {versions,scope:"app"});
        const bound = {conversation:"id"};
        web.conversationRoute("GET","list/:id",async r=>({items:await shared.read(r),tags:await local.read(r)}),bound);
        web.conversationRoute("POST","list/:id", r=>web.saveRecords(r,r.body),bound);
    }`;
    const s = await setup("app-recovery", code(false));

    t.after(s.stop);
    const read = (id = s.first) => s.call<Lists>(undefined, "owner", 200, id);
    const add = { add: { label: "Shelf", text: "Blue" } };
    const original = await read();

    await s.call({ local: batch(original.tags.revision, add) });
    await s.call({ shared: batch(original.items.revision, add) });
    const before = await read();
    const old = await s.raw();

    await s.load(code(true));
    const joined = await read();

    assert.equal(joined.items.rows[0]!.fields.line, "Shelf: Blue");
    await s.call({ shared: batch(joined.items.revision, { add: { line: "Another" } }) });
    assert.equal((await read(s.second)).items.rows.length, 2);
    await s.enabled(false);
    const preview = await s.recover({});

    assert.equal(preview.changes[0].collection, "shared");
    assert.equal((await s.recover({ conversationId: s.first })).available, false);
    await s.recover({ conversationId: s.first, confirm: preview.revision }, 409);
    await s.recover({ confirm: preview.revision });
    assert.deepEqual(await s.raw(), old);
    await s.boot(code(false));
    await s.enabled(true);
    assert.deepEqual((await read()).tags.rows, before.tags.rows);
    assert.deepEqual((await read(s.second)).items.rows, before.items.rows);
});

test("app recovery uses the current native binding and limits, not checkpoint-era rights", async (t) => {
    const code = (v: number) => placedList(v).replace("grants:true", 'grants:true,scope:"app"');
    const s = await setup("recover-bound", code(1));

    t.after(s.stop);
    const { save, edit, read } = placedRecords(s.call);
    const user = s.app.config.users.find((each) => each.name === "Jay")!.id;
    const crew = (await s.spaces({ create: "group", name: "Crew" })).groups[0]!.id;
    const place = (await s.spaces({ create: "project", name: "Show" })).places[0]!.id;
    const local = (await edit({ create: "workspace", name: "Inventory" })).places[0]!.id;
    const cap = (access: string | null) => s.spaces({ limit: place, user, access });

    await s.spaces({ member: crew, user, include: true });
    await s.spaces({ grant: place, group: crew, access: "edit" });
    await edit({ bind: local, source: { kind: "place", id: place, access: "edit" } });
    const row = (await save({ add: { title: "Map" }, place: local })).rows[0]!.id;

    await s.load(code(2));
    await save({ place: row, parent: null });
    await s.enabled(false);
    const before = await s.recover({});

    assert.deepEqual(before.changes[0].sharing, [{ name: "Jay", read: 0, edit: 1, removed: 0 }]);
    await cap("read");
    await s.recover({ confirm: before.revision }, 409);
    const reduced = await s.recover({});

    assert.deepEqual(reduced.changes[0].sharing, [{ name: "Jay", read: 1, edit: 0, removed: 0 }]);
    await cap("none");
    await s.recover({ confirm: reduced.revision }, 409);
    const denied = await s.recover({});

    assert.deepEqual(denied.changes[0].sharing, []);
    await s.spaces({ member: crew, user, include: false });
    await s.recover({ confirm: denied.revision }, 409);
    await cap(null);
    const removed = await s.recover({});

    assert.deepEqual(removed.changes[0].sharing, []);
    assert.ok((await s.recover({ confirm: removed.revision })).restored);
    await s.boot(code(1));
    await s.enabled(true);
    const restored = await read();

    assert.equal(restored.list.rows[0]?.place, local);
    assert.equal(restored.tree.places[0]?.controls?.source?.id, place);
    assert.deepEqual(restored.tree.places[0]?.controls?.effective, []);
});

test("recovery drops only missing places and invalid group grants, leaving rows movable", async (t) => {
    const s = await setup("recover-tree", placedList(1));

    t.after(s.stop);
    const { save, edit } = placedRecords(s.call);
    const target = { conversationId: s.first };
    const user = s.app.config.users.find((each) => each.name === "Jay")!.id;
    const old = (await edit({ create: "project", name: "Old" })).places[0]!.id;
    const kept = (await edit({ create: "project", name: "Kept" })).places[1]!.id;
    const gone = (await edit({ create: "group", name: "Team" })).groups[0]!.id;
    const global = (await edit({ create: "group", name: "All" })).groups[1]!.id;
    const scoped = (await edit({ create: "group", name: "Local", parent: kept })).groups[2]!.id;
    const moved = (await edit({ create: "group", name: "Moved", parent: old })).groups[3]!.id;
    const { rows } = await save(
        { add: { title: "Key" }, place: old },
        { add: { title: "Map" }, place: kept },
    );
    const a = rows[0]!.id;
    const b = rows[1]!.id;

    await save(
        { grant: a, group: gone, access: "read" },
        { grant: a, group: moved, access: "edit" },
        { grant: a, group: global, access: "edit" },
        { grant: a, user, access: "read" },
        { grant: b, group: gone, access: "edit" },
        { grant: b, group: scoped, access: "read" },
    );
    const before = await s.raw();

    await s.load(placedList(2));
    await save(
        { grant: a, group: gone, access: null },
        { grant: a, group: moved, access: null },
        { grant: a, user, access: null },
        { place: a, parent: null },
        { grant: b, group: gone, access: null },
    );
    await edit({ remove: gone });
    await edit({ create: "group", name: "Team" });
    await s.enabled(false);
    const first = await s.recover(target);
    const point = await s.point();
    const live = await s.raw();

    // The current editor only moves places. Simulate an existing group with a different scope.
    const tree = conversationTree("trip");

    await s.app.harness.commit(async (tx) => {
        (await tx.doc(tree, s.first)).groups[moved]!.parent = kept;
    }, context);
    await s.enabled(true);
    await edit({ remove: old });
    await edit({ rename: kept, name: "Renamed" });
    await s.enabled(false);
    const current = () => s.app.harness.snapshot(tree, s.first, context);
    const unchanged = await current();

    await s.recover({ ...target, confirm: first.revision }, 409);
    assert.deepEqual(await s.raw(), live);
    assert.deepEqual(await s.point(), point);
    const preview = await s.recover(target);

    assert.deepEqual(await s.point(), point);
    assert.ok((await s.recover({ ...target, confirm: preview.revision })).restored);
    const restored = await s.raw();

    await s.load(placedList(1));
    await s.enabled(true);
    const result = await save({ place: a, parent: kept });

    assert.equal(result.rows[0]!.place, kept);
    assert.deepEqual(preview.changes[0].removedAccess, [
        { row: a, place: old },
        { row: a, group: gone, access: "read", reason: "missing" },
        { row: a, group: moved, access: "edit", reason: "scope" },
        { row: b, group: gone, access: "edit", reason: "missing" },
    ]);
    assert.deepEqual(preview.changes[0].sharing, [{ name: "Jay", read: 1, edit: 0, removed: 0 }]);
    assert.doesNotMatch(JSON.stringify(preview), /Key|Map|Lee|Sid|Renamed|Team/);
    const expected = structuredClone(before);
    const grants = expected.a!.grants!;

    delete grants[a]!.place;
    delete grants[a]!.groups![gone];
    delete grants[a]!.groups![moved];
    delete grants[b]!.groups![gone];
    assert.deepEqual(restored, expected);
    assert.deepEqual(await current(), unchanged);
    assert.equal(await s.point(), undefined);
});

test("a saved grant that no longer has a recipient leaves every document and the checkpoint alone", async (t) => {
    const s = await setup("lost-recipient", protectedLists());

    t.after(s.stop);
    const read = () => s.call<Lists>();
    const user = s.app.config.users.find((each) => each.name === "Jay")!.id;
    const first = await s.call<Lists>({
        items: batch((await read()).items.revision, { add: item }),
    });
    const grant = first.items.rows[0]!.id;

    await s.call({ items: batch(first.items.revision, { grant, user, access: "edit" }) });
    await s.load(protectedLists(true));
    await s.call({ items: batch((await read()).items.revision, { grant, user, access: null }) });
    await s.enabled(false);
    const target = { conversationId: s.first };
    const preview = await s.recover(target);
    const before = await s.raw();
    const saved = await s.point();

    s.app.config.removeUser(user);
    const refused = await s.recover({ ...target, confirm: preview.revision }, 409);

    assert.match(refused.error, /no longer receive/);
    assert.deepEqual(await s.raw(), before);
    assert.deepEqual(await s.point(), saved);
    assert.equal(s.disk(), protectedLists(true));
});

test("an absent first binding and absent rows return to absence; a damaged seal blocks replacement and restore", async (t) => {
    const code = v2.replace('earlier: "project"', 'earlier: "refuse"');
    const s = await setup("absent", code);

    t.after(s.stop);
    const target = { conversationId: s.first };
    const before = await s.raw();
    const write = async () =>
        s.call({
            revision: (await s.call()).revision,
            title: "Rope",
            packed: true,
            carrier: "Kai",
        });

    await write();
    await s.enabled(false);
    const preview = await s.recover(target);

    assert.equal(preview.changes[0].ledgerVersion, 0);
    await s.recover({ ...target, confirm: preview.revision });
    assert.deepEqual(await s.raw(), before);
    await s.enabled(true);
    await write();
    await s.app.harness.commit(async (tx) => {
        const point = await tx.doc(checkpointDocuments("trip").records, s.first);

        point.payload += " ";
    }, context);
    const damaged = await s.point();
    const live = await s.raw();
    const next = code.replace(
        "    ]);",
        `        { version: 3, fields: { title:"string",packed:"boolean",carrier:"string",n:"number" },migrate:{n:0},earlier:"refuse" },\n    ]);`,
    );

    await s.load(next);
    await s.call(
        {
            revision: (await s.call()).revision,
            id: live.a && Object.keys(live.a.rows)[0],
            carrier: "Lee",
        },
        "owner",
        409,
    );
    await s.enabled(false);
    await s.recover(target, 409);
    assert.deepEqual(await s.point(), damaged);
    assert.deepEqual(await s.raw(), live);
});

test("an empty scope keeps the earlier ledger, a project step keeps its point and the next refusal replaces it", async (t) => {
    const s = await setup("generations");
    const target = { conversationId: s.first };
    const two = v2.replace('earlier: "project"', 'earlier: "refuse"');
    const append = (code: string, version: number, extra: string, earlier: string) =>
        code.replace(
            "    ]);",
            `        {version:${version},fields:{title:"string",packed:"boolean",carrier:"string",${extra}},migrate:{v${version}:0},earlier:"${earlier}"},\n    ]);`,
        );
    const three = append(two, 3, 'v3:"number"', "project");
    const four = append(three, 4, 'v3:"number",v4:"number"', "refuse");
    const add = async () =>
        s.call({ revision: (await s.call()).revision, title: "Hat", packed: true, carrier: "Kai" });

    t.after(s.stop);
    await s.call(
        {
            revision: (await s.call(undefined, "owner", 200, s.second)).revision,
            title: "Other",
            packed: true,
        },
        "owner",
        200,
        s.second,
    );
    const before = await s.raw();

    await s.load(two);
    const added = await add();
    const id = added.rows[0]!.id;
    const older = await s.point();

    await s.enabled(false);
    const preview = await s.recover(target);

    assert.equal(preview.changes[0].ledgerVersion, 1);
    assert.equal(preview.changes[0].restoreVersion, 0);
    await s.enabled(true);
    await s.load(three);
    await s.call({ revision: (await s.call()).revision, id, carrier: "Eve" });
    assert.deepEqual(await s.point(), older);
    const middle = await s.raw();

    await s.load(four);
    await s.call({ revision: (await s.call()).revision, id, carrier: "Lee" });
    const current = await s.raw();
    const point = await s.point();

    assert.notDeepEqual(point, older);
    await s.enabled(false);
    await s.recover({ ...target, confirm: preview.revision }, 409);
    const latest = await s.recover(target);

    assert.equal(latest.changes[0].restoreVersion, 3);
    await s.app.harness.commit(async (tx) => {
        const ledger = await tx.doc(s.ledger);

        ledger.schema = before.meta!.schema;
    }, context);
    await s.recover({ ...target, confirm: latest.revision }, 409);
    assert.deepEqual(await s.raw(), { ...current, meta: before.meta });
    assert.deepEqual(await s.point(), point);
    await s.app.harness.commit(async (tx) => {
        const ledger = await tx.doc(s.ledger);

        ledger.schema = current.meta!.schema;
    }, context);
    await s.recover({ ...target, confirm: (await s.recover(target)).revision });
    assert.deepEqual(await s.raw(), middle);
    assert.deepEqual((await s.raw()).b, before.b);
});

test("later links prevent recovery from removing their target; forks and other scopes keep their ledger floor", async (t) => {
    const s = await setup("links", protectedLists());

    t.after(s.stop);
    const read = (id = s.first) => s.call<Lists>(undefined, "owner", 200, id);
    const saveOne = async (id = s.first) =>
        s.call<Lists>(
            { items: batch((await read(id)).items.revision, { add: upgraded }) },
            "owner",
            200,
            id,
        );

    const restore = async (id = s.first) => {
        const target = { conversationId: id };
        const preview = await s.recover(target);

        await s.recover({ ...target, confirm: preview.revision });

        return preview.changes[0];
    };

    await s.call({ items: batch((await read()).items.revision, { add: item }) });
    await s.load(protectedLists(true));
    const added = await saveOne();
    const link = await s.call<Lists>({
        tags: batch((await read()).tags.revision, {
            add: { item: added.items.rows[1]!.id, title: "hold" },
        }),
    });

    await s.enabled(false);
    const original = await s.raw();

    await s.recover({ conversationId: s.first }, 409);
    assert.deepEqual(await s.raw(), original);
    await s.enabled(true);
    await s.call({ tags: batch((await read()).tags.revision, { remove: link.tags.rows[0]!.id }) });
    await saveOne(s.second);
    await say(s.app, s.first, "Ready?");
    const last = (await s.app.transcripts.allEntries(s.first, false)).at(-1)!;
    const fork = await s.app.commands.fork(s.first, owner(s.app), { entryId: last.id });

    await s.enabled(false);
    assert.equal((await restore()).pinned, true);
    assert.equal((await restore(s.second)).pinned, true);
    assert.equal((await restore(fork.id)).ledgerVersion, 1);
    await s.boot(protectedLists());
    await s.enabled(true);
    assert.deepEqual((await read()).items.rows[0]!.fields, item);
    assert.equal((await read(s.second)).items.rows.length, 0);
    assert.deepEqual((await read(fork.id)).items.rows, (await read()).items.rows);
});

// This unmodified drop-in predates web.records. Only its route creates the original data.
const legacy = readFileSync(new URL("./record-fields/readings-v1.ts", import.meta.url), "utf8");
const bridge = readFileSync(new URL("../docs/examples/readings.ts", import.meta.url), "utf8");
const earlier = bridge.replace(/        \{\n +version: 2,[\s\S]*?\n        \},\n/, "");
const extras = sidecar("readings", "unused");
const save = (revision: string, ...changes: unknown[]) => ({ action: "save", revision, changes });

type Measurements = { rows: { id: string; name: string; value: number }[] };
const measurements = defineDoc<Measurements>({
    kind: "x.readings.list",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ rows: [] }),
    checkpointWhen: () => false,
});

async function readings(t: TestContext, dir: string) {
    const s = await setup(dir, legacy, "readings");

    t.after(s.stop);
    const source = (id = s.first) => s.app.harness.snapshot(measurements, id, context);
    const first = await s.call<Measurements>(
        {
            rows: [
                { name: "Cold", value: 7 },
                { name: "Warm", value: 22 },
            ],
        },
        "guest",
    );
    const second = await s.call<Measurements>(
        { rows: [{ name: "Hot", value: 48 }] },
        "owner",
        200,
        s.second,
    );

    await s.boot(legacy);
    assert.deepEqual(await s.call<Measurements>(undefined, "viewer"), first);
    assert.deepEqual(await source(), first);
    assert.deepEqual(await source(s.second), second);
    assert.deepEqual(await s.raw(), { meta: undefined, a: undefined, b: undefined });

    const stored = async () => ({
        ...(await s.raw()),
        list: await source(),
        other: await source(s.second),
        extra: await s.app.harness.snapshot(extras, s.first, context),
        otherExtra: await s.app.harness.snapshot(extras, s.second, context),
    });

    return { s, stored, source, first, second };
}

test("adopt: preview and failed saves leave the original usable; the first save binds only its source and the module history", async (t) => {
    const { s, stored, first, second } = await readings(t, "upgrade");
    const before = await stored();
    const [cold, warm] = first.rows as [Measurements["rows"][number], Measurements["rows"][number]];
    const edit = { replace: cold.id, fields: { name: cold.name, value: 8, note: "bench" } };

    s.stage()(bridge);
    await s.apply();
    const preview = await s.call(undefined, "viewer");

    assert.deepEqual(
        preview.rows,
        first.rows.map(({ id, ...fields }) => ({ id, fields: { ...fields, note: "" } })),
    );
    await s.call(undefined, "limited", 404);
    await s.call(save(preview.revision, edit), "viewer", 405);
    await s.call(save(preview.revision, edit), "guest", 409, s.second);
    await s.call(
        save(preview.revision, edit, { remove: warm.id }, { remove: warm.id }),
        "guest",
        409,
    );
    assert.deepEqual(await stored(), before);
    await s.apply(true);
    assert.equal(s.disk(), legacy);
    assert.deepEqual(await s.call<Measurements>(), first);
    s.stage()(bridge);
    await s.apply();
    await s.call(save(preview.revision, edit), "guest", 409);
    const { revision } = await s.call();
    const add = { add: { name: "Dry", value: 5, note: "shelf" } };
    const saved = await s.call(save(revision, edit, add), "guest");
    const bound = await stored();

    assert.equal(bound.a, undefined);
    assert.equal(bound.b, undefined);
    assert.equal(bound.otherExtra, undefined);
    assert.deepEqual(bound.other, second);
    assert.ok(bound.meta);
    assert.equal(JSON.parse(bound.meta.schema).mode, "adopt");
    assert.deepEqual(bound.list!.rows, [
        { ...cold, value: 8 },
        warm,
        { id: saved.rows[2]!.id, name: "Dry", value: 5 },
    ]);
    assert.deepEqual(bound.extra?.extras, {
        [cold.id]: { note: "bench" },
        [warm.id]: { note: "" },
        [saved.rows[2]!.id]: { note: "shelf" },
    });
    assert.deepEqual(await s.call(), saved);
    await s.call(save(revision, edit, add), "owner", 409);
    await assert.rejects(s.apply(true), /restore the declaration/);
    assert.equal(s.disk(), bridge);
    await assert.rejects(
        s.load(bridge.replace('web.adoptRecords("list", Readings,', 'web.records("list",')),
        /web\.adoptRecords: restore the declaration with its original name and primary document kind/,
    );
    assert.deepEqual(await stored(), bound);
    await s.boot(legacy);
    await s.call(undefined, "owner", 404);
    assert.deepEqual(await stored(), bound);
    await s.load(earlier);
    const projected = await s.call();

    assert.deepEqual(
        projected.rows,
        bound.list!.rows.map(({ id, ...fields }) => ({ id, fields })),
    );
    const changed = await s.call(
        save(
            projected.revision,
            { replace: cold.id, fields: { name: "Cool", value: 9 } },
            { remove: saved.rows[2]!.id },
            { add: { name: "Wet", value: 10 } },
        ),
    );

    assert.deepEqual((await stored()).meta, bound.meta);
    assert.deepEqual((await stored()).extra?.extras, {
        [cold.id]: { note: "bench" },
        [warm.id]: { note: "" },
        [changed.rows[2]!.id]: { note: "" },
    });
    await say(s.app, s.first, "measurements");
    const last = (await s.app.transcripts.allEntries(s.first, false)).at(-1)!;
    const fork = await s.app.commands.fork(s.first, owner(s.app), { entryId: last.id });

    s.stage()(bridge);
    await s.apply();
    const restored = await s.call();

    assert.deepEqual(restored.rows[0], {
        id: cold.id,
        fields: { name: "Cool", value: 9, note: "bench" },
    });
    assert.deepEqual((await s.call(undefined, "guest", 200, fork.id)).rows, restored.rows);
    await s.apply(true);
    assert.equal(s.disk(), earlier);
    await s.boot(bridge);
    assert.deepEqual((await s.call()).rows, restored.rows);
    assert.equal((await s.call(undefined, "viewer", 200, s.second)).rows[0]!.fields.note, "");
    assert.equal((await stored()).otherExtra, undefined);
});

test("adopt: only explicit revision-bound reconciliation preserves compatible drift; never remove orphan fields", async (t) => {
    const { s, first, stored, source } = await readings(t, "drift");
    const id = first.rows[0]!.id;
    const edit = { replace: id, fields: { name: "Cold", value: 7, note: "keep" } };
    const raw = (rows: Measurements["rows"]) =>
        s.app.harness.commit(async (tx) => {
            (await tx.doc(measurements, s.first)).rows = rows;
        }, context);

    await s.load(bridge);
    const stale = await s.call();
    const newer = first.rows.map((row) => ({ ...row, value: row.value + 1 }));

    await raw(newer);
    await s.call(save(stale.revision, edit), "guest", 409);
    assert.equal((await stored()).meta, undefined);
    const saved = await s.call(save((await s.call()).revision, edit));

    await raw(newer);
    const { drift } = await s.call<{ drift: string }>();

    assert.ok(drift);
    const next = [...newer, { id: crypto.randomUUID(), name: "New", value: 1 }];

    await raw(next);
    const before = await stored();

    await s.call(save(saved.revision, edit), "owner", 409);
    await s.call({ action: "reconcile", drift }, "guest", 409);
    const live = await s.call<{ drift: string }>();

    assert.deepEqual(Object.keys(live), ["drift"]);
    await s.call(save(live.drift, edit), "guest", 409);
    assert.deepEqual(await stored(), before);
    const repaired = await s.call({ action: "reconcile", drift: live.drift }, "guest");

    assert.deepEqual(
        repaired.rows,
        next.map(({ id: rowId, ...fields }) => ({
            id: rowId,
            fields: { ...fields, note: rowId === id ? "keep" : "" },
        })),
    );
    assert.deepEqual(await source(), before.list);
    assert.deepEqual((await stored()).meta, before.meta);
    await s.call({ action: "reconcile", drift: live.drift }, "owner", 409);
    await raw(next.slice(1));
    const orphan = await stored();

    await s.call(undefined, "guest", 409);
    await s.call({ action: "reconcile", drift: live.drift }, "owner", 409);
    assert.deepEqual(await stored(), orphan);
    await raw(next);
    assert.deepEqual(await s.call(), repaired);
    await s.app.harness.commit(async (tx) => {
        (await tx.doc(extras, s.first)).version = 3;
    }, context);
    const corrupt = await stored();

    await s.call(undefined, "owner", 409);
    await s.call(save(repaired.revision, edit), "guest", 409);
    assert.deepEqual(await stored(), corrupt);
});

test("adopt: reconciliation never adopts a pending version; a missing sidecar cannot be recreated on a stale save", async (t) => {
    const { s, stored, first } = await readings(t, "pending");
    const id = first.rows[0]!.id;
    const edit = { replace: id, fields: { name: "South", value: 1 } };
    const refuse = bridge.replace('earlier: "project"', 'earlier: "refuse"');

    await s.load(earlier);
    await s.call(save((await s.call()).revision, edit));
    const v1 = await stored();

    assert.equal(v1.extra?.version, 1);
    await s.app.harness.commit(async (tx) => {
        (await tx.doc(measurements, s.first)).rows.reverse();
    }, context);
    await s.load(refuse);
    const { drift } = await s.call<{ drift: string }>();
    const fixed = await s.call({ action: "reconcile", drift }, "guest");
    const corrected = await stored();

    assert.equal(fixed.rows[1]!.id, id);
    assert.equal(fixed.rows[1]!.fields.note, "");
    assert.deepEqual(corrected.meta, v1.meta);
    assert.equal(corrected.extra?.version, 1);
    await s.load(earlier);
    s.stage()(refuse);
    await s.apply();
    const next = { replace: id, fields: { ...edit.fields, note: "protected" } };
    const upgraded = await s.call(save((await s.call()).revision, next));

    await assert.rejects(s.apply(true), /needs newer code/);
    assert.equal(s.disk(), refuse);
    assert.equal((await stored()).extra?.version, 2);
    // External removal is unsupported. A token issued for a present sidecar must never treat it as fresh.
    await s.app.harness.commit(async (tx) => {
        await tx.retireDoc(extras, s.first);
    }, context);
    const missing = await stored();

    assert.equal(missing.extra, undefined);
    await s.call(save(upgraded.revision, next), "guest", 409);
    assert.deepEqual(await stored(), missing);
});

test("adopt: reject unsupported definitions, forged data, malformed ids and disappearing documents; distinguish absent and empty lists", async (t) => {
    const { s, first, stored } = await readings(t, "provenance");
    const before = await stored();

    // A managed operation must not run against the original token or sidecar.
    await assert.rejects(
        s.load(bridge.replace('migrate: { note: "" }', 'ops: [{ add: "note", default: "" }]')),
        /web.adoptRecords: use only additive/,
    );
    assert.deepEqual(await stored(), before);
    assert.equal(await s.point(), undefined);

    for (const bad of [
        bridge.replace("x.readings.list", "x.other.list"),
        bridge.replace('fork: "current"', 'fork: "initial"'),
        bridge.replace('history: "latest"', 'history: "rewindable"'),
        bridge.replace("version: 1", "version: 2"),
        bridge.replace("scope:", "family: true, scope:"),
        bridge.replace("initial:", "migrate: () => ({}), initial:"),
        earlier.replace("fields: { name:", 'fields: { id: "string", name:'),
    ]) {
        await assert.rejects(s.load(bad), /original|v1|primary/);
    }

    await s.load(
        bridge.replace(
            "list.read(request, await original(request))",
            "list.read(request, structuredClone(await original(request)))",
        ),
    );
    await s.call(undefined, "owner", 409);
    const fresh = await newSession(s.app);

    await s.load(
        bridge.replace(
            "list.read(request, await original(request))",
            "list.read(request, (await original(request)) ?? {rows:[]})",
        ),
    );
    await s.call(undefined, "owner", 409, fresh);
    await s.load(bridge.replace("request.snapshot(Readings,", "request.snapshot({...Readings},"));
    await s.call(undefined, "owner", 409);
    assert.deepEqual(await stored(), before);
    await s.load(bridge);
    const empty = await s.call(undefined, "guest", 200, fresh);

    assert.deepEqual(empty.rows, []);
    assert.equal(await s.app.harness.snapshot(measurements, fresh, context), undefined);
    const created = await s.call(
        save(empty.revision, { add: { name: "New", value: 1, note: "new" } }),
        "guest",
        200,
        fresh,
    );
    const gone = await s.call(
        save(created.revision, { remove: created.rows[0]!.id }),
        "guest",
        200,
        fresh,
    );

    assert.deepEqual(gone.rows, []);
    assert.deepEqual(await s.app.harness.snapshot(measurements, fresh, context), { rows: [] });
    assert.deepEqual((await s.app.harness.snapshot(extras, fresh, context))?.extras, {});
    await s.app.harness.commit(async (tx) => {
        (await tx.doc(measurements, s.first)).rows = [first.rows[0]!, first.rows[0]!];
        await tx.retireDoc(measurements, fresh);
    }, context);
    const malformed = await stored();

    await s.call(undefined, "guest", 409);
    await s.call(undefined, "owner", 409, fresh);
    assert.deepEqual(await stored(), malformed);
});

test("adopt: drain admitted legacy raw commits; later calls of superseded handlers cannot write", async (t) => {
    const { s, source, first } = await readings(t, "cutover");
    const admitted = Promise.withResolvers<void>();
    const later = Promise.withResolvers<void>();
    const paused = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const barrier = channel("readings.test");

    const wait = (event: unknown) => {
        const { when, resume } = event as { when: string; resume: () => void };

        if (when === "before") {
            later.resolve();
            void release.promise.then(resume);
        } else {
            admitted.resolve();
            void paused.promise.then(resume);
        }
    };

    barrier.subscribe(wait);
    t.after(() => {
        barrier.unsubscribe(wait);
    });
    const delay = (when: string) =>
        `if (request.body.when === "${when}") await new Promise(resume => channel("readings.test").publish({when:"${when}",resume}));`;

    // Both calls use the unmodified public commit. Pause one on each side of admission.
    await s.load(
        'import {channel} from "node:diagnostics_channel";\n' +
            legacy.replace(
                "return request.commit(async (tx) => {",
                `${delay("before")} return request.commit(async (tx) => { ${delay("inside")}`,
            ),
    );
    const old = s.app.webs.match("readings", "POST", ["list", String(s.first)], owner(s.app));

    assert.ok(old && "route" in old);
    const late = s.call({ when: "before", rows: [] }, "owner", 409);

    await later.promise;
    const rows = first.rows.map((row) => ({ ...row, value: 10 }));
    const held = s.call({ when: "inside", rows }, "guest");

    await admitted.promise;
    s.stage()(bridge);
    const apply = s.apply();

    try {
        await until(() => old.part.writes?.closed === true, "raw write admission to close");
        assert.notEqual(s.disk(), bridge);
        paused.resolve();
        await held;
        await apply;
    } finally {
        paused.resolve();
        release.resolve();
    }

    await late;
    assert.deepEqual(await source(), { rows });
    assert.equal((await s.call()).rows[0]!.fields.value, 10);
});

test("an indexed ledger is never fresh if its materialization is missing, future or fails", async () => {
    const record = { kind: "pocket.record-history.trip", scope: { kind: "session" }, id: 1 };
    const read = (document: () => Promise<unknown>) =>
        recordHistory({ findDocument: async () => record, document } as unknown as Storage, "trip");

    await assert.rejects(
        read(async () => undefined),
        /cannot verify stored history/,
    );
    await assert.rejects(
        read(async () => ({ record, version: 2 })),
        /cannot verify stored history/,
    );
    const cause = new Error("private diagnostic");

    await assert.rejects(
        read(async () => {
            throw cause;
        }),
        (error) =>
            error instanceof Error &&
            error.cause === cause &&
            !error.message.includes(cause.message),
    );
});

test("the contract is closed and migrations cannot narrow, skip or rewrite any prefix", () => {
    const one = { version: 1, fields: { title: "string" } };
    const two = {
        version: 2,
        fields: { title: "string", done: "boolean" },
        migrate: { done: false },
        earlier: "project",
    };

    for (const bad of [
        { version: 3 },
        { fields: { done: "boolean" } },
        { fields: { ...two.fields, title: "number" } },
        { migrate: { done: 0 } },
        { migrate: () => true },
        { migrate: { done: false, title: "" } },
        { extra: true },
    ]) {
        assert.throws(() => history("packing", [one, { ...two, ...bad }]), /web.records/);
    }

    const prior = history("packing", [one, two]);

    assert.throws(() => compatible(history("other", [one]), prior), /original record set/);
    assert.throws(
        () => history("packing", [{ version: 1, fields: { constructor: "string" } }]),
        /name/,
    );
});
