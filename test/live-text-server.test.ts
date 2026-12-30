// The server half of a live text field (contrib/live-text): 2 independent drop-ins with their own copies of the file, on
// the real loader, routes, people, turns and Pi Durable storage. The browser half has its own test.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, test } from "node:test";
import { type ConversationId, defineDoc } from "@earendil-works/pi-durable";
import { registerLiveText } from "../contrib/live-text/live-text-server.ts";
import { TurnsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

const data = join(root, "data");
const dropIns = join(data, "extensions");
const model = scriptedModel();
const ALPHA = {
    docKind: "x.alpha.live-note",
    routePrefix: "note",
    limit: 400,
    scope: { access: "steer", ping: true },
} as const;
const BETA = {
    docKind: "x.beta.brief",
    routePrefix: "brief",
    limit: 12,
    scope: { access: "steer" },
} as const;

type Point = "arrived" | "changed" | "answered";

/** Where a request stops, for a test. `changed` is inside the transaction. The helper itself knows nothing of it. */
const hooks = globalThis as unknown as { liveTextAt?: (point: Point) => unknown };

const plugin = (name: string, options: object) => `
import { registerLiveText } from "./${name}/live-text-server.ts";
export const pocketApi = 2;
const at = (point) => globalThis.liveTextAt?.(point);
export default function setup(_host, web) {
    web.client("${name}", { access: "steer" });
    registerLiveText({ ...web, conversationRoute: (method, path, handle, options) =>
        web.conversationRoute(method, path, async (request) => {
            if (method === "GET") return handle(request);
            await at("arrived");
            const answer = await handle({ ...request, commit: (change) => request.commit(async (tx) => {
                const result = await change(tx);
                await at("changed");
                return result;
            }) });
            await at("answered");
            return answer;
        }, options),
    }, ${JSON.stringify(options)});
}
`;

type Who = "owner" | "guest" | "viewer" | "invited";
type Field = typeof ALPHA | typeof BETA;
type Json = Record<string, any>;

let app: App;
let server: Server;
let base = "";
let tokens: Record<Who, string>;
let ids: Record<Who, string>;
const logged: string[] = [];

for (const level of ["error", "warn", "log"] as const) {
    console[level] = (...args: unknown[]) => {
        logged.push(args.map((arg) => (arg instanceof Error ? arg.stack : String(arg))).join(" "));
    };
}

async function start() {
    app = await openApp(model, data);
    server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/x/`;
}

async function stop() {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
}

before(async () => {
    for (const [name, options] of Object.entries({ alpha: ALPHA, beta: BETA })) {
        mkdirSync(join(dropIns, name), { recursive: true });
        copyFileSync(
            new URL("../contrib/live-text/live-text-server.ts", import.meta.url),
            join(dropIns, name, "live-text-server.ts"),
        );
        writeFileSync(join(dropIns, `${name}.ts`), plugin(name, options));
        writeFileSync(
            join(dropIns, name, "index.js"),
            "export const pocketApi = 2;\nexport default function setup() {}\n",
        );
    }

    await start();
    const guest = app.config.addUser("Gale", "guest");
    const viewer = app.config.addUser("Vic", "viewer");
    const invited = app.config.addUser("Sid", "guest", ["999"]);

    tokens = {
        owner: app.config.ownerToken,
        guest: guest.token,
        viewer: viewer.token,
        invited: invited.token,
    };
    ids = {
        owner: owner(app).id,
        guest: guest.user.id,
        viewer: viewer.user.id,
        invited: invited.user.id,
    };
    await app.setExtensionEnabled(owner(app), "alpha.ts", true);
    await app.setExtensionEnabled(owner(app), "beta.ts", true);
});

beforeEach(() => {
    delete hooks.liveTextAt;
    logged.length = 0;
});

after(async () => {
    await stop();
    cleanUp();
});

async function send(who: Who, path: string, body?: object, signal?: AbortSignal) {
    const response = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            authorization: `Bearer ${tokens[who]}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal === undefined ? {} : { signal }),
    });
    const text = await response.text();

    return { status: response.status, text, data: JSON.parse(text) as Json };
}

const mount = randomUUID();

/** 1 field of 1 session, as a page uses it. `extra` replaces or adds names. */
function note(id: ConversationId, field: Field = ALPHA) {
    const address = `${field.docKind.split(".")[1]}/${field.routePrefix}`;
    const guards = (who: Who) => ({
        v: 1,
        source: Number(id),
        field: field.docKind,
        actor: ids[who],
    });
    const self = {
        noteId: "",
        read(who: Who = "owner", extra: Json = {}) {
            const query = new URLSearchParams({ ...guards(who), mount, ...extra } as never);

            return send(who, `${address}/${id}?${query}`);
        },
        async create(who: Who = "owner", extra: Json = {}) {
            const made = await send(who, `${address}/create/${id}`, { ...guards(who), ...extra });

            self.noteId ||= made.data.noteId ?? "";

            return made;
        },
        body: (who: Who, baseRev: number, start: number, end: number, insert: string) => ({
            ...guards(who),
            mount,
            noteId: self.noteId,
            baseRev,
            opId: randomUUID() as string,
            start,
            end,
            insert,
            mode: "edit",
        }),
        post: (who: Who, body: object, signal?: AbortSignal) =>
            send(who, `${address}/${id}`, body, signal),
        edit: (who: Who, ...span: [number, number, number, string]) =>
            self.post(who, self.body(who, ...span)),
        /** Replace `was` in `text`, the text of `baseRev`. */
        swap(who: Who, baseRev: number, text: string, was: string, now: string) {
            const at = text.indexOf(was);

            return self.edit(who, baseRev, at, at + was.length, now);
        },
        async text() {
            const { data } = await self.read();

            return [data.rev, data.text];
        },
        /** Refused, with fixed words, and nothing stored. */
        async refused(answer: Promise<{ status: number; text: string }>, status = 409) {
            const got = await answer;

            assert.equal(got.status, status, got.text);

            return got.text;
        },
    };

    return self;
}

async function written(text: string, field: Field = ALPHA) {
    const id = await newSession(app);
    const made = note(id, field);

    assert.equal((await made.create()).status, 200);
    assert.equal((await made.edit("owner", 0, 0, 0, text)).data.result, "direct");

    return { id, ...made, self: made };
}

/** Hold the next change at `point`. `held` settles when it is there; `go` lets it on. */
function hold(point: Point) {
    let go = () => {};

    let here = () => {};

    const held = new Promise<void>((done) => (here = done));
    const open = new Promise<void>((done) => (go = done));

    hooks.liveTextAt = (at) => {
        if (at === point) {
            delete hooks.liveTextAt;
            here();

            return open;
        }

        return undefined;
    };

    return { held, go };
}

const LINE = "Route: north | Dock: Cedar | Shift: dawn | Lead: Mira";
const BOTH = "Route: harbor road | Dock: Oak | Shift: dawn | Lead: Mira";

test("a read makes nothing, and only a create makes the note, once", async () => {
    const id = await newSession(app);
    const a = note(id);
    const empty = { mount, noteId: null, rev: 0, text: "", last: null };

    assert.deepEqual((await a.read("guest")).data, empty);
    // A change before the note exists has nothing to name, and leaves no empty document.
    a.noteId = randomUUID();
    await a.refused(a.edit("owner", 0, 0, 0, "x"));
    assert.equal(await app.harness.snapshot(raw(1), id, context), undefined);

    a.noteId = "";
    const made = await Promise.all([a.create("owner"), a.create("guest")]);

    assert.deepEqual(made[0].data, { noteId: a.noteId });
    assert.deepEqual(made[1].data, made[0].data);
    assert.deepEqual((await a.read("owner", { noteId: a.noteId })).data, {
        ...empty,
        noteId: a.noteId,
    });
});

test("2 people change 1 line from the same text, in both orders, and each answer says exactly what happened", async () => {
    for (const first of ["guest", "owner"] as const) {
        const { self: a } = await written(LINE);
        const gate = hold("arrived");
        const [late, early] =
            first === "guest"
                ? [() => a.swap("owner", 1, LINE, "north", "harbor road"), ["Cedar", "Oak"]]
                : [() => a.swap("guest", 1, LINE, "Cedar", "Oak"), ["north", "harbor road"]];
        const waiting = late();

        await gate.held;
        const direct = await a.swap(first, 1, LINE, early[0]!, early[1]!);

        gate.go();
        const disjoint = (await waiting).data;
        const road = { start: 7, end: 12, insertLen: 11 };
        const oak = { start: 21, end: 26, insertLen: 3 };

        assert.deepEqual(direct.data, {
            mount,
            rev: 2,
            result: "direct",
            applied: first === "guest" ? oak : road,
        });
        assert.deepEqual(disjoint, {
            mount,
            rev: 3,
            result: "disjoint",
            intervening: first === "guest" ? oak : road,
            applied: first === "guest" ? road : { start: 27, end: 32, insertLen: 3 },
            text: BOTH,
        });
        const { data } = await a.read("guest", { noteId: a.noteId });

        assert.deepEqual(data, {
            mount,
            noteId: a.noteId,
            rev: 3,
            text: BOTH,
            last: { fromRev: 2, toRev: 3, ...disjoint.applied },
        });
    }

    // With nothing held: whichever commits first, both are in.
    const { self: a } = await written(LINE);
    const both = await Promise.all([
        a.swap("owner", 1, LINE, "north", "harbor road"),
        a.swap("guest", 1, LINE, "Cedar", "Oak"),
    ]);

    assert.deepEqual(both.map(({ data }) => data.result).sort(), ["direct", "disjoint"]);
    assert.deepEqual(await a.text(), [3, BOTH]);
});

test("random pairs from 1 text: apart gives both changes, overlap or touch gives none of the second", async () => {
    let seed = 20261230;

    const random = (below: number) => {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;

        return (seed >>> 8) % below;
    };

    const pieces = ["a", "a", "ab", " ", "\n", "🌊", "e\u0301", "| "];
    const some = (most: number) =>
        Array.from({ length: random(most + 1) }, () => pieces[random(pieces.length)]).join("");
    const { self: a } = await written("start");
    let [rev, text] = [1, "start"];
    const seen = { apart: 0, touch: 0, same: 0 };

    for (let round = 0; round < 60; round++) {
        const line = `${round}${some(12)}`;

        assert.equal((await a.edit("owner", rev, 0, text.length, line)).status, 200);
        rev++;
        // Places between whole characters.
        const places = [...line].reduce((all, each) => [...all, all.at(-1)! + each.length], [0]);

        const pick = () => {
            const ends = [0, 0].map(() => places[random(places.length)]!).sort((x, y) => x - y);
            let insert = some(3);

            if (line.slice(ends[0], ends[1]) === insert) {
                insert += "z";
            }

            return { start: ends[0]!, end: ends[1]!, insert };
        };

        const [one, two] = [pick(), pick()];
        const with1 = line.slice(0, one.start) + one.insert + line.slice(one.end);

        assert.equal((await a.edit("guest", rev, one.start, one.end, one.insert)).status, 200);
        const second = await a.edit("owner", rev, two.start, two.end, two.insert);

        rev++;
        text = with1;

        if (two.end < one.start || two.start > one.end) {
            // The oracle never shifts: it applies the later place in the original text first.
            text = [one, two]
                .sort((x, y) => y.start - x.start)
                .reduce((now, e) => now.slice(0, e.start) + e.insert + now.slice(e.end), line);
            rev++;
            seen.apart++;
            assert.equal(second.data.result, "disjoint");
            assert.equal(second.data.text, text);
        } else {
            seen[two.end === one.start || two.start === one.end ? "touch" : "same"]++;
            assert.equal(second.status, 409);
        }

        assert.deepEqual(await a.text(), [rev, text]);
    }

    assert.ok(Math.min(...Object.values(seen)) > 5, JSON.stringify(seen));
});

test("a retry of the last change is a repeat, also after a lost answer; an older or altered one is refused", async () => {
    const { self: a } = await written("one two three");
    const first = a.body("owner", 1, 0, 3, "ONE");

    // The change commits, and the answer never gets there.
    let gate = hold("answered");
    let lost = new AbortController();
    let sent = a.post("owner", first, lost.signal);

    await gate.held;
    lost.abort();
    await assert.rejects(sent);
    gate.go();
    assert.deepEqual((await a.post("owner", first)).data, {
        mount,
        rev: 2,
        result: "repeat",
        applied: { start: 0, end: 3, insertLen: 3 },
        directRepeat: true,
        text: "ONE two three",
    });

    // The same for one that was moved: sent for revision 2, applied to revision 3.
    const second = a.body("guest", 2, 8, 13, "3");

    assert.equal((await a.edit("owner", 2, 0, 3, "1")).data.rev, 3);
    gate = hold("answered");
    lost = new AbortController();
    sent = a.post("guest", second, lost.signal);
    await gate.held;
    lost.abort();
    await assert.rejects(sent);
    gate.go();
    const repeat = {
        mount,
        rev: 4,
        result: "repeat",
        applied: { start: 6, end: 11, insertLen: 1 },
        directRepeat: false,
        text: "1 two 3",
    };

    assert.deepEqual((await a.post("guest", second)).data, repeat);

    // Known by the person, the base, the span, the words and the mode, not by the id alone.
    for (const altered of [
        { insert: "4" },
        { mode: "resolve" },
        { start: 9 },
        { end: 12 },
        { baseRev: 3 },
        { baseRev: 4, start: 0, end: 1 },
    ]) {
        await a.refused(a.post("guest", { ...second, ...altered }));
    }

    await a.refused(a.post("owner", { ...second, actor: ids.owner }));
    await a.refused(a.post("owner", first));
    assert.deepEqual(await a.text(), [4, "1 two 3"]);

    // A restart keeps the receipt. The next change takes its place, and then the retry is refused for good.
    await stop();
    await start();
    assert.deepEqual((await a.post("guest", second)).data, repeat);
    assert.equal((await a.edit("owner", 4, 0, 1, "I")).data.rev, 5);
    await a.refused(a.post("guest", second));
    assert.deepEqual(await a.text(), [5, "I two 3"]);
});

test("a request that ends before its commit writes nothing, and its retry is then a first time", async () => {
    const { self: a } = await written("abc");
    const body = a.body("owner", 1, 1, 2, "B");
    const gate = hold("arrived");
    const gone = new AbortController();
    const sent = a.post("owner", body, gone.signal);

    await gate.held;
    gone.abort();
    await assert.rejects(sent);
    // The server hears of it on its own socket, after the browser does.
    await new Promise((done) => setTimeout(done, 100));
    gate.go();
    await new Promise((done) => setTimeout(done, 100));
    assert.deepEqual(await a.text(), [1, "abc"]);
    assert.equal((await a.post("owner", body)).data.result, "direct");
});

test("stale, overlapping, split, too long and empty changes are refused, and a resolve needs the latest revision", async () => {
    const text = "abc 🌊 YES XYZ";
    const { self: a } = await written(text);
    const refuse = (...span: Parameters<typeof a.edit>) => a.refused(a.edit(...span));

    await refuse("owner", 1, 5, 5, "!"); // inside the wave
    await refuse("owner", 1, 4, 5, ""); // half of it
    await refuse("owner", 1, 0, 0, "\ud83d");
    await refuse("owner", 1, 0, 0, "a\r\nb");
    await refuse("owner", 1, 0, 99, "");
    await refuse("owner", 1, 3, 2, "x");
    await refuse("owner", 1, 0, 3, "abc");
    await refuse("owner", 1, 0, 0, "");
    await refuse("owner", 2, 0, 3, "x"); // a revision that is not there yet
    await refuse("owner", 1, 0, 0, "x".repeat(ALPHA.limit - text.length + 1));
    assert.equal((await a.edit("owner", 1, 0, 3, "LONGER")).data.rev, 2);

    await refuse("guest", 1, 3, 3, "!"); // touches its end
    await refuse("guest", 1, 0, 0, "!"); // touches its start
    await refuse("guest", 1, 1, 5, "!");
    await refuse("guest", 1, 5, 5, "!"); // half of the wave, in the older text
    await refuse("guest", 1, 14, 15, ""); // past the end of the older text, not of this one
    await a.refused(a.post("guest", { ...a.body("guest", 1, 7, 10, "NO"), mode: "resolve" }));
    assert.equal((await a.edit("guest", 1, 7, 10, "NO")).data.result, "disjoint");
    // Counted where the change landed, [10, 13), not where it was sent, [7, 10).
    await refuse("owner", 2, 12, 13, "!");
    await refuse("owner", 1, 13, 13, "!"); // 2 changes behind, though apart from both
    assert.deepEqual(await a.text(), [3, "LONGER 🌊 NO XYZ"]);

    const whole = { ...a.body("owner", 3, 0, 16, "Settled 🌊"), mode: "resolve" };

    assert.equal(whole.end, (await a.text())[1].length);
    assert.equal((await a.post("owner", whole)).data.result, "direct");
    assert.deepEqual(await a.text(), [4, "Settled 🌊"]);
    assert.equal((await a.edit("owner", 4, 0, 10, "")).data.rev, 5);
    assert.deepEqual(await a.text(), [5, ""]);
});

test("the wrong person, note, field, session, protocol or name is refused before anything else", async () => {
    const { self: a, id } = await written("private words");
    const b = note(id, BETA);
    const other = await written("other");
    const good = () => a.body("owner", 1, 0, 0, "x");

    assert.equal((await b.create()).status, 200);
    assert.notEqual(b.noteId, a.noteId);

    const wrong: Json[] = [
        { v: 2 },
        { v: "1" },
        { source: Number(other.id) },
        { source: String(id) },
        { field: BETA.docKind },
        { field: ALPHA.routePrefix },
        { actor: ids.guest },
        { actor: "" },
        { mount: "here" },
        { mount: undefined },
        { noteId: b.noteId },
        { noteId: other.noteId },
        { noteId: a.noteId.toUpperCase() },
        { opId: "1" },
        { baseRev: "1" },
        { baseRev: 0.5 },
        { start: -1 },
        { insert: ["x"] },
        { mode: "force" },
        { extra: 1 },
        { constructor: 1 },
        { prototype: 1 },
    ];

    for (const names of wrong) {
        await a.refused(a.post("owner", { ...good(), ...names }));
    }

    // JSON can name `__proto__`, which an object literal cannot.
    const sneaky = JSON.parse(`{"__proto__":{"insert":"y"},${JSON.stringify(good()).slice(1)}`);

    assert.ok(Object.hasOwn(sneaky, "__proto__"));
    await a.refused(a.post("owner", sneaky));
    await a.refused(b.post("owner", good()));

    for (const names of [
        { v: "2" },
        { v: "01" },
        { source: String(other.id) },
        { source: `0${id}` },
        { field: BETA.docKind },
        { actor: ids.guest },
        { mount: "" },
        { noteId: b.noteId },
        { noteId: "" },
        { extra: "1" },
    ]) {
        await a.refused(a.read("owner", names));
    }

    await a.refused(send("owner", `alpha/note/${id}`));
    await a.refused(a.create("owner", { actor: ids.guest }));
    await a.refused(a.create("owner", { mount }));

    // Who may use it at all.
    for (const [who, status] of [
        ["viewer", 404],
        ["invited", 404],
    ] as const) {
        assert.equal((await a.read(who)).status, status);
        assert.equal((await a.post(who, a.body(who, 1, 0, 0, "x"))).status, status);
    }

    assert.equal((await note(4242 as unknown as ConversationId).read()).status, 404);
    assert.deepEqual(await a.text(), [1, "private words"]);
    assert.equal((await a.post("owner", good())).status, 200, "only the names were wrong");
    assert.equal((await b.read()).data.rev, 0);
    assert.deepEqual(await other.text(), [1, "other"]);
});

test("a turn or a grant that goes while a change waits stops that change", async () => {
    const { self: a, id } = await written("abc");
    const turn = (change: object) =>
        app.harness.commit(
            async (tx) => Object.assign(await tx.doc(TurnsDoc, id), { asks: [], ...change }),
            context,
        );
    const words = /^\{"error":"[^"]+"\}$/;

    // It had the turn when it arrived.
    await turn({ on: true, driver: ids.owner });
    const body = a.body("owner", 1, 1, 2, "B");
    let gate = hold("arrived");
    let sent = a.post("owner", body);

    await gate.held;
    await turn({ on: true, driver: ids.guest });
    gate.go();
    assert.match(await a.refused(sent), words);
    // And without it. A read needs no turn.
    await a.refused(a.post("owner", body));
    await a.refused(note(id, BETA).create());
    assert.deepEqual(await a.text(), [1, "abc"]);

    // A change that is stored already is not known as a repeat to a person without the turn.
    const mine = a.body("guest", 1, 0, 1, "A");

    assert.equal((await a.post("guest", mine)).status, 200);
    await turn({ on: true, driver: ids.owner });
    await a.refused(a.post("guest", mine));
    await turn({ on: false });
    assert.equal((await a.post("guest", mine)).data.result, "repeat");

    // The role goes inside the transaction, after the text was changed there: all of it is undone.
    gate = hold("changed");
    sent = a.edit("guest", 2, 1, 2, "B");
    await gate.held;
    app.config.updateUser(ids.guest, { role: "viewer" });
    gate.go();
    await a.refused(sent, 403);
    assert.equal((await a.read("guest")).status, 404);
    app.config.updateUser(ids.guest, { role: "guest" });
    assert.deepEqual(await a.text(), [2, "Abc"]);
    assert.equal((await a.edit("guest", 2, 1, 2, "B")).data.rev, 3);
});

test("a ping is empty, only for a new change, and only for people whom the module lets in", async () => {
    const tabs = Object.fromEntries(
        Object.entries(ids).map(([who, id]) => [who, fakeTab(undefined, app.config.userById(id)!)]),
    );

    for (const tab of Object.values(tabs)) {
        await app.attach(tab.client);
    }

    const pings = (who: Who) =>
        tabs[who]!.events.filter(({ event }) => event === "ext").map(({ data }) => data);
    const ping = { module: "alpha", event: "changed", data: {} };
    const { self: a, id } = await written("abc");
    const body = a.body("owner", 1, 0, 1, "X");

    assert.deepEqual(pings("guest"), [ping, ping]);
    await a.post("owner", body);
    await a.post("owner", body);
    await a.create();
    await a.read();
    await a.refused(a.edit("owner", 1, 0, 1, "Y"));
    assert.deepEqual(pings("guest"), [ping, ping, ping]);
    assert.deepEqual(pings("owner"), pings("guest"));
    assert.deepEqual([...pings("viewer"), ...pings("invited")], []);

    const b = note(id, BETA);

    await b.create();
    assert.equal((await b.edit("guest", 0, 0, 0, "quiet")).status, 200);
    assert.equal(pings("guest").length, 3, "beta did not ask for it");

    for (const tab of Object.values(tabs)) {
        app.detach(tab.client);
    }
});

/** The document as any code can write it: Pi Durable does not check its shape. */
const raw = (version: number) =>
    defineDoc<Json>({
        kind: ALPHA.docKind,
        version,
        scope: "conversation",
        history: "latest",
        fork: "initial",
        checkpointWhen: () => true,
        migrate: (value) => value,
        initial: () => ({ noteId: "", rev: 0, text: "", last: null }),
    });

test("stored data that this file did not write stops reads and changes, and no answer or log quotes any text", async () => {
    const secret = "PRIVATE-WORDS";
    const { self: a, id } = await written(`${secret} a`);

    assert.equal((await a.edit("owner", 1, 14, 15, "bb")).data.rev, 2);
    const good = structuredClone(await app.harness.snapshot(raw(1), id, context)) as Json;
    const put = (value: Json, version = 1) =>
        app.harness.commit(async (tx) => {
            const doc = await tx.doc(raw(version), id);

            for (const name of Object.keys(doc)) {
                delete doc[name];
            }

            Object.assign(doc, structuredClone(value));
        }, context);
    const last = (change: Json) => ({ ...good, last: { ...good.last, ...change } });
    const receipt = (change: Json) => last({ receipt: { ...good.last.receipt, ...change } });
    const answers: string[] = [];

    for (const bad of [
        { ...good, extra: 1 },
        { ...good, rev: 3 },
        { ...good, rev: 0 },
        { ...good, last: null },
        { ...good, noteId: "" },
        { ...good, text: `${good.text}\r` },
        { ...good, text: secret.repeat(60) },
        last({ start: 17 }),
        last({ insertLen: 99 }),
        last({ fromRev: 0 }),
        last({ removed: secret }),
        receipt({ actorId: "" }),
        receipt({ opId: "x" }),
        receipt({ submittedBaseRev: 2 }),
        receipt({ reqHash: "0" }),
    ] as Json[]) {
        await put(bad);
        answers.push(await a.refused(a.read()));
        answers.push(await a.refused(a.edit("owner", bad.rev, 0, 1, "Q")));
        answers.push(await a.refused(a.create()));
        assert.deepEqual(await app.harness.snapshot(raw(1), id, context), bad, "left as it was");
    }

    await put(good);
    assert.equal((await a.read()).data.text, `${secret} bb`);

    // An error from below that quotes the text, with or without a status of its own.
    for (const [status, says] of [
        [undefined, 500],
        [401, 500],
        [403, 403],
    ] as const) {
        hooks.liveTextAt = (point) => {
            if (point === "changed") {
                throw Object.assign(new RangeError(`bad row: ${secret} Q`), { status });
            }
        };

        answers.push(await a.refused(a.edit("owner", 2, 0, 1, "Q"), says));
        delete hooks.liveTextAt;
        assert.deepEqual(await a.text(), [2, `${secret} bb`]);
    }

    // Later code gave the document another version.
    await put(good, 2);
    answers.push(await a.refused(a.read(), 500));
    answers.push(await a.refused(a.edit("owner", 2, 0, 1, "Q"), 500));

    assert.ok(logged.some((line) => line.includes("Live text could not answer (RangeError)")));
    assert.equal([...answers, ...logged].filter((line) => line.includes("PRIVATE")).length, 0);
});

test("a fork starts with no note, and repeated changes leave 1 stored revision with no removed text", async () => {
    const { self: a, id } = await written("Keep this. ");
    const marker = "REMOVED-LATER";

    await say(app, id, "hello");
    assert.equal((await a.edit("owner", 1, 11, 11, marker)).data.rev, 2);

    // The same changes on a document that only says `latest`, to show that the count below can see a chain.
    const chain = defineDoc<Json>({
        kind: "x.alpha.control",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
        checkpointWhen: () => false,
        initial: () => ({ text: "" }),
    });

    for (let turn = 0; turn < 40; turn++) {
        const [rev, text] = await a.text();
        const who = turn % 2 ? "guest" : "owner";
        const insert = turn === 0 ? "" : String.fromCharCode(97 + (turn % 26)).repeat(3);

        assert.equal((await a.edit(who, rev, 11, text.length, insert)).status, 200);
        await app.harness.commit(async (tx) => {
            (await tx.doc(chain, id)).text = `${turn}`;
        }, context);
    }

    const at = (await app.transcripts.allEntries(id, false)).at(-1)!;
    const fork = (await app.commands.fork(id, owner(app), { entryId: at.id })).id;

    assert.equal((await note(fork).read()).data.noteId, null);
    const [rev, text] = await a.text();

    assert.equal(rev, 42);
    await stop();

    const db = new DatabaseSync(join(data, "pocket.sqlite"), { readOnly: true });
    const rows = (kind: string) =>
        db
            .prepare(
                `SELECT r.kind, r.content FROM document_revisions r JOIN documents d ON d.id = r.document_id
                 WHERE d.kind = ? AND d.owner_id = ? ORDER BY r.seq`,
            )
            .all(kind, Number(id)) as { kind: string; content: string }[];
    const kept = rows(ALPHA.docKind);
    const control = rows("x.alpha.control");

    db.close();
    assert.deepEqual(
        kept.map((row) => row.kind),
        ["base"],
    );
    assert.ok(control.length >= 40, `the control keeps ${control.length}`);
    assert.ok(!kept[0]!.content.includes(marker));
    const stored = JSON.parse(kept[0]!.content);

    assert.deepEqual(Object.keys(stored).sort(), ["last", "noteId", "rev", "text"]);
    assert.equal(stored.text, text);
    assert.deepEqual(Object.keys(stored.last).sort(), [
        "end",
        "fromRev",
        "insertLen",
        "receipt",
        "start",
        "toRev",
    ]);
    assert.deepEqual(Object.keys(stored.last.receipt).sort(), [
        "actorId",
        "opId",
        "reqHash",
        "submittedBaseRev",
    ]);

    await start();
    assert.deepEqual(await a.text(), [rev, text]);
});

test("options that WIRE.md does not allow stop the module at its load", () => {
    const web = { module: "alpha" } as never;

    for (const wrong of [
        { docKind: "x.beta.note" },
        { docKind: "pocket.turns" },
        { docKind: "x.alpha.a.b" },
        { docKind: "x.alpha." },
        { routePrefix: "a/b" },
        { routePrefix: "" },
        { limit: 0 },
        { limit: Infinity },
        { scope: { access: "view" } },
        { scope: {} },
        { scope: { access: "steer", ping: "yes" } },
    ]) {
        assert.throws(() => registerLiveText(web, { ...ALPHA, ...wrong } as never), TypeError);
    }
});
