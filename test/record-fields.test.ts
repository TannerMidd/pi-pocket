// A drop-in adds fields to its stored records, goes back to the version before, and returns. The version before builds
// each record again from the fields it knows, and removes some. Real loader, routes, people, and Pi Durable storage.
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
} from "./helpers.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
    type ConversationId,
    defineDoc,
    defineDocFamily,
    StorageRequestError,
} from "@earendil-works/pi-durable";
import { arr, map, obj, opt, str, unknown, unsafe } from "@earendil-works/pi-schema";
import { FieldsError, recordFields } from "../contrib/record-fields/record-fields.ts";
import { createHandler } from "../src/server/http.ts";
import readings from "./record-fields/readings-v2.ts";

const FILE = "readings.ts";
const data = join(root, "data");
const dropIns = join(data, "extensions");
const model = scriptedModel();

type Row = { id: string; name: string; value: number } & Record<string, unknown>;

/** The second document as any code can write it: Pi Durable does not check its shape. */
const raw = (version = 1) =>
    defineDoc<{ rows: Record<string, any> }>({
        kind: "x.readings.extra.v1",
        version,
        scope: "conversation",
        history: "latest",
        fork: "current",
        checkpointWhen: () => false,
        migrate: (value) => value as { rows: Record<string, any> },
        initial: () => ({ rows: {} }),
    });

let app: App;
let server: Server;
let base = "";
let people: Record<"owner" | "guest" | "viewer" | "invited", string>;

async function start() {
    app = await openApp(model, data);
    server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/x/readings/`;
}

async function stop() {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
}

/** Put a version's source in the drop-in's place, as an edit or its reversal does. */
async function run(version: 1 | 2) {
    copyFileSync(
        new URL(`./record-fields/readings-v${version}.ts`, import.meta.url),
        join(dropIns, FILE),
    );
    await app.loader.reload(FILE);
}

before(async () => {
    mkdirSync(join(dropIns, "readings"), { recursive: true });
    copyFileSync(
        new URL("../contrib/record-fields/record-fields.ts", import.meta.url),
        join(dropIns, "readings", "record-fields.ts"),
    );
    copyFileSync(new URL("./record-fields/readings-v1.ts", import.meta.url), join(dropIns, FILE));
    await start();
    people = {
        owner: app.config.ownerToken,
        guest: app.config.addUser("Gale", "guest").token,
        viewer: app.config.addUser("Vic", "viewer").token,
        invited: app.config.addUser("Sid", "guest", ["999"]).token,
    };
    await app.setExtensionEnabled(owner(app), FILE, true);
});

after(async () => {
    await stop();
    cleanUp();
});

async function call(
    method: string,
    path: string,
    body?: unknown,
    who: keyof typeof people = "owner",
) {
    const response = await fetch(base + path, {
        method,
        headers: {
            authorization: `Bearer ${people[who]}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const json = response.ok ? JSON.parse(text) : {};

    return { status: response.status, text, rows: json.rows as Row[], extras: json.extras };
}

const list = (id: ConversationId, who?: keyof typeof people) =>
    call("GET", `list/${id}`, undefined, who);
const save = (id: ConversationId, rows: Partial<Row>[], who?: keyof typeof people) =>
    call("POST", `list/${id}`, { rows }, who);

const change = (id: ConversationId, body: unknown, who?: keyof typeof people) =>
    call("POST", `row/${id}`, body, who);
const byName = async (id: ConversationId) =>
    Object.fromEntries((await list(id)).rows.map(({ name, id: _, ...row }) => [name, row]));
const stored = (id: ConversationId) => app.harness.snapshot(raw(), id, context);

test("records keep old and new work while the version before builds them again and removes some", async () => {
    await run(1);
    const id = await newSession(app);

    await say(app, id, "hello");
    const first = await save(
        id,
        ["a", "b", "c", "d"].map((name, at) => ({ name, value: at + 1 })),
    );
    const [a, b, c, d] = first.rows as [Row, Row, Row, Row];

    // The new version reads the records as they are, with nothing converted.
    await run(2);
    assert.deepEqual((await list(id, "viewer")).rows, first.rows);
    assert.equal(await stored(id), undefined, "a read stores nothing");

    // 2 people change different fields of 1 record at once.
    const both = await Promise.all([
        change(id, { row: a.id, unit: "V", corrected: { value: 1.5, of: 1 } }),
        change(id, { row: a.id, note: "warm" }, "guest"),
    ]);

    assert.deepEqual(
        both.map(({ status }) => status),
        [200, 200],
    );
    await change(id, { row: b.id, unit: "A" });
    await change(id, { row: c.id, unit: "K" }, "guest");
    await change(id, { row: d.id, unit: "m" });
    assert.equal((await change(id, { row: d.id, remove: true })).status, 200);
    assert.equal((await change(id, { name: "n", value: 9, unit: "s" })).status, 200);
    assert.equal(d.id in (await stored(id))!.rows, false, "removed here: both documents");
    assert.deepEqual((await byName(id)).a, {
        value: 1,
        unit: "V",
        note: "warm",
        corrected: { value: 1.5, of: 1, stale: false },
    });

    // People without a right to it get no further.
    assert.notEqual((await change(id, { row: a.id, note: "no" }, "viewer")).status, 200);
    assert.equal((await list(id, "invited")).status, 404);

    // Back to the version before. The measurements are the original ones, with no field that it does not know.
    await run(1);
    const old = (await list(id)).rows;

    assert.deepEqual(old, [a, b, c, { id: old[3]!.id, name: "n", value: 9 }]);
    // It builds all rows again, changes a, removes b, and adds e.
    await save(id, [{ ...a, value: 2 }, c, old[3]!, { name: "e", value: 5 }], "guest");

    // A fork made by the version before has the fields too.
    const last = (await app.transcripts.allEntries(id, false)).at(-1)!;
    const fork = (await app.commands.fork(id, owner(app), { entryId: last.id })).id;

    await stop();
    await start();
    assert.equal((await list(id)).rows.length, 4);

    await run(2);
    const returned = {
        a: { value: 2, unit: "V", note: "warm", corrected: { value: 1.5, of: 1, stale: true } },
        c: { value: 3, unit: "K" },
        n: { value: 9, unit: "s" },
        e: { value: 5 },
    };

    assert.deepEqual(await byName(id), returned);
    assert.deepEqual(await byName(fork), returned);
    assert.deepEqual((await stored(id))!.rows[b.id], { unit: "A" }, "kept, and never shown");
    assert.equal((await change(id, { row: b.id, note: "gone" })).status, 404);

    // A correction from a page that still shows the measurement of before.
    const late = await change(id, {
        row: a.id,
        note: "late",
        corrected: { value: 1.6, of: 1 },
    });

    assert.equal(late.status, 409);
    assert.deepEqual(await byName(id), returned);
    assert.equal((await change(id, { row: a.id, corrected: { value: 2.5, of: 2 } })).status, 200);

    await stop();
    await start();
    returned.a.corrected = { value: 2.5, of: 2, stale: false };
    assert.deepEqual(await byName(id), returned);
});

test("fields that cannot be read stop only the changes that need them, and nothing changes in part", async () => {
    await run(2);
    const id = await newSession(app);

    await change(id, { name: "a", value: 1, unit: "V" });
    await change(id, { name: "b", value: 2 });
    const row = (await list(id)).rows[0]!.id;
    const good = { [row]: { unit: "V" } };
    let value = 1;

    const refuses = async (version: number, rows: Record<string, unknown>) => {
        await app.harness.commit(async (tx) => {
            (await tx.doc(raw(version), id)).rows = structuredClone(rows);
        }, context);

        const before = await list(id, "viewer");

        assert.equal(before.status, 200);
        assert.equal(before.extras, "unavailable");
        assert.deepEqual(before.rows[0], { id: row, name: "a", value });

        for (const body of [
            { row, value: 77, unit: "A" },
            { row, remove: true },
            { name: "x", value: 1, note: "n" },
        ]) {
            const refused = await change(id, body);

            assert.equal(refused.status, 409, refused.text);
        }

        assert.deepEqual((await list(id)).rows, before.rows);

        // A change of a measurement alone does not need the fields.
        value += 1;
        assert.equal((await change(id, { row, value }, "guest")).status, 200);
        assert.equal((await list(id)).rows[0]!.value, value);
        assert.deepEqual((await app.harness.snapshot(raw(version), id, context))!.rows, rows);
    };

    await refuses(1, { [row]: ["not an object"] });
    await refuses(1, { ...good, other: { unit: 5 } });
    // Later code stored a field that this version does not know. It is refused, not dropped.
    await refuses(1, { [row]: { unit: "V", scale: 2 } });
    await app.harness.commit(async (tx) => {
        (await tx.doc(raw(), id)).rows = good;
    }, context);
    assert.equal((await list(id)).rows[0]!.unit, "V", "readable again, with nothing lost");
    // Later code gave the document itself a new version.
    await refuses(2, good);
    await run(1);
    assert.equal((await save(id, (await list(id)).rows)).status, 200);
});

test("an error that is not about the shape of the fields goes through unchanged", async () => {
    const id = await newSession(app);
    const failure = (message: string) => Object.assign(new Error(message), { status: 409 });
    const routes = new Map<string, (request: never) => Promise<unknown>>();
    let fault: unknown;

    // The example's own handlers on the real storage. Only access to the second document fails.
    readings(
        {} as never,
        {
            error: (_status: number, message: string) => failure(message),
            route: (method: string, _path: string, handle: never) => routes.set(method, handle),
        } as never,
    );

    const refuse = (token: { definition: { kind: string } }) => {
        if (fault !== undefined && token.definition.kind === "x.readings.extra.v1") {
            throw fault;
        }
    };

    const request = (body: unknown = {}) =>
        ({
            params: { id: String(id) },
            body,
            context,
            sessions: () => [{ id }],
            snapshot: async (token: any, ...rest: [any, any]) => {
                refuse(token);

                return app.harness.snapshot(token, ...rest);
            },
            commit: (work: (tx: unknown) => Promise<unknown>) =>
                app.harness.commit(
                    (tx) =>
                        work({
                            doc: async (token: any, owner: any) => {
                                refuse(token);

                                return tx.doc(token, owner);
                            },
                        }),
                    context,
                ),
        }) as never;
    const get = () => routes.get("GET")!(request());
    const post = (body: unknown) => routes.get("POST")!(request(body));

    const { row } = (await post({ name: "a", value: 1, unit: "V" })) as { row: string };
    const before = await get();
    const words = (kind: string, rest: string) => new Error(`Document 7 (${kind}) ${rest}`);

    for (const unrelated of [
        new StorageRequestError("bad read"),
        new DOMException("The request ended", "AbortError"),
        new TypeError("a bug"),
        "not an error object",
        new FieldsError("value", "of another call"),
        words("x.readings.list", "has newer version 2 than 1"),
        words("x.readings.extra.v1", "has newer version 1 than 1"),
        words("x.readings.extra.v1", "has newer version 3 than 2"),
        words("x.readings.extra.v1", "has newer version 2 than 1, and more"),
        words("x.readings.extra.v1", "requires migration from version 1"),
    ]) {
        fault = unrelated;

        for (const work of [
            get,
            () => post({ row, value: 5, unit: "A" }),
            () => post({ row, remove: true }),
        ]) {
            await assert.rejects(work, (error) => error === unrelated);
        }

        fault = undefined;
        assert.deepEqual(await get(), before);
    }

    // The old document from later code is not a fault of the fields either.
    await app.harness.commit(async (tx) => {
        await tx.doc(
            defineDoc<{ rows: any[] }>({
                kind: "x.readings.list",
                version: 2,
                scope: "conversation",
                history: "latest",
                fork: "current",
                checkpointWhen: () => false,
                migrate: (value) => value as { rows: any[] },
                initial: () => ({ rows: [] }),
            }),
            id,
        );
    }, context);
    await assert.rejects(get, /\(x\.readings\.list\) has newer version 2 than 1/);
    await assert.rejects(post({ row, note: "n" }), /\(x\.readings\.list\) has newer version 2/);
});

test("the helper refuses other documents, open shapes, and values that are not plain JSON", async () => {
    const common = { version: 3, checkpointWhen: () => true, initial: () => ({ rows: [] }) };
    const latest = { scope: "conversation", history: "latest", fork: "initial" } as const;
    const past = { scope: "conversation", history: "rewindable", fork: "asOf" } as const;
    const fields = recordFields(
        obj({ unit: opt(str()), any: opt(unsafe<string>(unknown())), list: opt(arr(str())) }),
        { most: 2, size: 60 },
    );

    const own = (token: { definition: object }) => {
        const { initial, checkpointWhen, ...rest } = token.definition as Record<string, any>;

        assert.deepEqual([initial(), checkpointWhen()], [{ rows: {} }, false]);

        return rest;
    };

    for (const semantics of [latest, past, { scope: "session" } as const]) {
        const base = defineDoc({ ...common, ...semantics, kind: "x.t.base" } as never);

        assert.deepEqual(own(fields.document("x.t.extra.v1", base)), {
            kind: "x.t.extra.v1",
            version: 1,
            ...semantics,
        });
        assert.throws(() => fields.document("x.t.base", base), TypeError);
    }

    for (const base of [
        defineDocFamily({ ...common, kind: "x.t.f", family: true, scope: "session" }),
        defineDoc({ ...common, kind: "x.t.t", scope: "task" }),
        { definition: { ...common, ...latest, kind: "x.t.h", history: "later" } },
        { definition: { ...common, ...latest, kind: "x.t.k", fork: "asOf" } },
    ]) {
        assert.throws(() => fields.document("x.t.extra.v1", base as never), TypeError);
    }

    assert.throws(() => recordFields(obj({}, { open: true })), TypeError);
    assert.throws(
        () => recordFields(obj({ in: arr(obj({}, { open: true })) }) as never),
        TypeError,
    );
    assert.throws(() => recordFields(map(str())), TypeError);

    const Extra = fields.document(
        "x.t.values.v1",
        defineDoc({ ...common, kind: "x.t.values", scope: "session" }),
    );

    await app.harness.commit(async (tx) => {
        const extra = fields.edit(await tx.doc(Extra));
        const refused = (reason: string, id: string, value: unknown) =>
            assert.throws(
                () => extra.set(id, value as never),
                (error) => error instanceof FieldsError && error.reason === reason,
            );
        const cycle: unknown[] = [];

        cycle.push(cycle);

        for (const any of [NaN, Infinity, 1n, new Uint8Array(1), new Date(), () => 0, cycle]) {
            refused("value", "a", { any });
        }

        refused("value", "a", { any: JSON.parse('{"__proto__":{}}') });
        refused("value", "a", { any: { constructor: 1 } });
        refused("value", "a", { any: [undefined] });
        refused("value", "a", { other: 1 });
        refused("value", "__proto__", {});
        refused("value", "", {});
        refused("full", "a", { unit: "x".repeat(60) });

        const list = ["one"];

        extra.set("a", { unit: undefined, list });
        extra.set("b", {});
        refused("full", "c", {});
        list.push("two");
        extra.get("a")!.list!.push("three");
        assert.deepEqual(extra.get("a"), { list: ["one"] });
        assert.equal(extra.get("toString"), undefined);
        extra.delete("b");
        assert.deepEqual(extra.ids(), ["a"]);
    }, context);

    const saved = await app.harness.snapshot(Extra, context);

    assert.deepEqual(saved, { rows: { a: { list: ["one"] } } });
    fields.read(saved).get("a")!.list!.push("two");
    assert.deepEqual([...fields.read(saved)], [["a", { list: ["one"] }]]);
    assert.equal(fields.read(undefined).size, 0);
});
