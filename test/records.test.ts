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
} from "./helpers.ts";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { type ConversationId, defineDoc, type Storage } from "@earendil-works/pi-durable";
import { createHandler } from "../src/server/http.ts";
import { beginStage } from "../src/server/staged-dropins.ts";
import type { RecordSnapshot } from "../types/pocket.d.ts";
import { sidecar } from "../src/server/record-adoption.ts";
import type { SavedRows } from "../src/server/record-rows.ts";
import { recordHistory } from "../src/server/record-stores.ts";
import { history, compatible } from "../src/server/record-schema.ts";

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
        async boot(next: string) {
            await stop();
            writeFileSync(path, next);
            await start();
        },
        async load(next: string) {
            writeFileSync(path, next);
            await app.loader.reload(file);
        },
        disk: () => readFileSync(path, "utf8"),
        stage: () => {
            const draft = join(beginStage(folder, file).folder, file);

            return (next: string) => writeFileSync(draft, next);
        },
        apply: (undo = false, still = () => {}) => app.loader.applyStaged(file, { undo, still }),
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
