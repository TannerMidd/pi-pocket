// The owner's edits of Pi Pocket's own modules, in place: Session tags has no point, service, or setting for others, and
// real stored tags. The requests go through the real routes, and Pi's call through its real tool.
import {
    type App,
    cleanUp,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { EDIT_LOCKED, editRefusal } from "../src/server/api/module-edits.ts";
import { ConfigStore, type ModuleReach, type User } from "../src/server/config.ts";
import type { CustomizationHint } from "../src/server/customizations.ts";
import { createHandler } from "../src/server/http.ts";
import { ModuleEdits, wider } from "../src/server/module-edits.ts";
import type { ExtensionInfo } from "../src/server/reload.ts";

const shipped = fileURLToPath(new URL("../src/server/extensions/", import.meta.url));
const data = join(root, "data");
const edits = join(data, "extensions", ".edits");
const FILE = "session-tags.ts";
const source = readFileSync(join(shipped, FILE), "utf8");
const browser = readFileSync(join(shipped, "session-tags", "index.js"), "utf8");

const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const call = role === "user" ? /(\w+) (\{.*\})$/.exec(text) : null;

    return call === null
        ? fauxAssistantMessage([fauxText(`echo: ${text}`)])
        : fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))], {
              stopReason: "toolUse",
          });
});

let app: App;
let server: Server;
let base = "";
/** The tokens of an owner, a guest and a viewer of all sessions, and a guest of one. */
let people: Record<"owner" | "guest" | "viewer" | "invited", string>;
let session: ConversationId;

async function start() {
    app = await openApp(model, data);
    app.customizations.reportMs = 50;
    server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
}

async function stop() {
    server.closeAllConnections();
    server.close();
    await app.close();
}

before(async () => {
    await start();
    session = await newSession(app);
    people = {
        owner: app.config.ownerToken,
        guest: app.config.addUser("Gale", "guest").token,
        viewer: app.config.addUser("Vic", "viewer").token,
        invited: app.config.addUser("Sid", "guest", [String(session)]).token,
    };
    await app.setExtensionEnabled(owner(app), FILE, true);
});

after(async () => {
    await stop();
    cleanUp();
});

async function call(path: string, body?: unknown, who: keyof typeof people = "owner") {
    const response = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            authorization: `Bearer ${people[who]}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json: Record<string, unknown> = {};

    try {
        json = JSON.parse(text) as typeof json;
    } catch {
        // A file.
    }

    return { status: response.status, text, body: json };
}

const tags = (who?: keyof typeof people) => call("api/x/session-tags/tags", undefined, who);
const tag = (add: string[], who?: keyof typeof people) =>
    call("api/x/session-tags/tags", { ids: [session], add }, who);

/** Write files of a draft, as Pi does: only those that change. */
function draft(files: Record<string, string>, module = "session-tags") {
    for (const [path, text] of Object.entries(files)) {
        const to = join(edits, module, "draft", path);

        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, text);
    }
}

/** The server part, with `GET tags` saying which version answers. */
const says = (word: string) =>
    source.replace(
        "            return {\n                tags:",
        `            return {\n                word: "${word}",\n                tags:`,
    );

const waiting = (id: ConversationId) => app.approvals.forConversation(id)[0];
const info = () => app.loader.list().find((each) => each.file === FILE)!;
const entry = (user: User = owner(app)) =>
    app.webs.clients(user).find((each) => each.module === "session-tags");

async function submit(id: ConversationId, text: string, who: keyof typeof people = "owner") {
    const sent = await call(`api/c/${id}/submit`, { text, requestId: crypto.randomUUID() }, who);

    assert.equal(sent.status, 200, sent.text);
}

const change = (file = FILE, action?: string) =>
    `apply_customization ${JSON.stringify({ kind: "extension", file, action, summary: "says a word" })}`;

async function hears(id: ConversationId, words: RegExp) {
    await until(
        async () => (await modelTexts(app, id)).some((text) => words.test(text)),
        `Pi to hear ${words}`,
    );
}

async function card(id: ConversationId) {
    await until(() => waiting(id) !== undefined, "the card");

    return waiting(id)!;
}

async function allow(approval: string, who?: keyof typeof people) {
    const said = await call(
        `api/approvals/${encodeURIComponent(approval)}`,
        { source: "app", allow: true, customization: true },
        who,
    );

    return {
        status: said.status,
        hint: said.body.customization as Extract<CustomizationHint, { kind: "extension" }>,
    };
}

const report = (body: Record<string, unknown>) =>
    call(`api/extensions/${FILE}/browser`, { url: entry()!.url, ...body });
const back = (edit: string, revision?: string, who?: keyof typeof people) =>
    call(`api/extensions/${FILE}`, { edit, revision }, who);

/** Apply the draft with a call that needs no card, and wait for what Pi hears. */
async function apply(words = /took the place|does not run any more|did not load/) {
    const id = await newSession(app);

    await submit(id, change());
    await until(() => !app.isBusy(id) || waiting(id) !== undefined, "the call to end");
    assert.equal(waiting(id), undefined, "no new card");
    await hears(id, words);

    return id;
}

test("an unhooked module changes in place: same address, people, stored tags and switch", async () => {
    const id = await newSession(app);

    assert.equal((await tag(["before"])).status, 200);
    const installed = entry()!;

    draft({
        [FILE]: says("one"),
        "session-tags/index.js": `${browser}\n// one\n`,
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal((await tags()).body.word, undefined, "a saved draft runs nothing");
    await submit(id, change());
    const request = await card(id);

    assert.deepEqual(request.customization, {
        file: FILE,
        title: "Session tags",
        summary: "says a word",
        edit: { files: [FILE, "session-tags/index.js"] },
    });
    assert.equal(request.ownerOnly, true);
    assert.equal((await tags()).body.word, undefined, "a card runs nothing");
    assert.equal((await allow(request.id, "guest")).status, 403);

    // What runs is what the card was for: a draft that changed meanwhile ends it.
    draft({ [FILE]: says("later") });
    assert.equal((await allow(request.id)).status, 409);
    assert.equal((await tags()).body.word, undefined);
    await until(() => !app.isBusy(id), "Pi to end");
    draft({ [FILE]: says("one") });
    await submit(id, change());
    const { status, hint } = await allow((await card(id)).id);

    assert.equal(status, 200);
    assert.equal(hint.error, undefined);
    assert.equal(hint.edit?.first, true);
    await hears(id, /The owner allowed it/);

    // Its behavior is new. Everything that others hold on to is not.
    assert.deepEqual((await tags()).body, { word: "one", tags: { [session]: ["before"] } });
    assert.equal((await tag(["after"], "guest")).status, 200);
    assert.deepEqual((await tags("viewer")).body.tags, { [session]: ["after", "before"] });
    assert.equal((await tag(["no"], "viewer")).status, 405);
    assert.equal((await tags("invited")).status, 404);
    assert.equal(info().source, "built-in");
    assert.equal(app.loader.list().filter((each) => /tags/.test(each.file)).length, 1, "no copy");

    const now = entry()!;

    assert.equal(now.shipped, true);
    assert.notEqual(now.url, installed.url);
    assert.deepEqual(now.edit, { revision: hint.edit!.revision });
    assert.match((await call(now.url.slice(1))).text, /\/\/ one\n$/);
    assert.equal((await call(now.url.slice(1), undefined, "invited")).status, 404);

    // The owner's tabs report on it, and nobody else's do.
    const { ui } = (await app.hello(owner(app))).server as unknown as {
        ui: { module: string; reports?: boolean }[];
    };

    assert.equal(ui.find((each) => each.module === "session-tags")?.reports, true);
    assert.equal(info().edit?.trial, true);
    assert.equal((await report({ problem: "loaded" })).body.current, true);
    assert.equal(info().edit?.trial, undefined);
    assert.equal(readFileSync(join(shipped, FILE), "utf8"), source, "the installed files stay");
});

test("later versions are hot, a bad one changes nothing, and Undo is exact", async () => {
    const one = info().edit!.revision!;

    draft({ [FILE]: says("two") });
    await apply();
    assert.equal((await tags()).body.word, "two");
    await report({ problem: "loaded" });
    const two = info().edit!.revision!;

    // It does not parse, then it throws, and then it would make data that the version before cannot read.
    for (const [bad, why] of [
        ["export default (", /did not load/],
        ["export default () => { throw new Error('no'); };", /did not load: no/],
        [says("three").replace("version: 1", "version: 2"), /could not read it after an Undo/],
        [says("three").replace("x.session-tags.tags", "pocket.sessions"), /is not this module's/],
        [`import "../../../src/server/app.ts";\n${source}`, /not one of its own files/],
    ] as const) {
        draft({ [FILE]: bad });
        await apply(why);
        assert.equal((await tags()).body.word, "two");
        assert.equal(info().edit!.revision, two);
    }

    assert.equal((await back("undo", one)).status, 409, "not the version that runs");
    assert.equal((await back("undo")).status, 409);
    assert.equal((await back("undo", two, "guest")).status, 403);
    assert.equal((await back("undo", two)).status, 200);
    assert.equal((await tags()).body.word, "one");
    assert.equal(info().edit!.revision, one);
    assert.match(
        readFileSync(join(edits, "session-tags", "draft", FILE), "utf8"),
        /word: "one"/,
        "the next edit starts from what runs",
    );

    // Both survive a restart, with the tags of all versions.
    await stop();
    await start();
    assert.equal((await tags()).body.word, "one");
    assert.deepEqual((await tags()).body.tags, { [session]: ["after", "before"] });
});

test("a browser part that never starts takes its server part back, and only its own report does", async () => {
    const one = info().edit!.revision!;
    const stale = entry()!.url;

    draft({
        [FILE]: says("broken"),
        "session-tags/index.js": "export default () => { nope(); };\n",
    });
    await apply();
    assert.equal((await tags()).body.word, "broken");
    assert.equal((await report({ problem: "unsupported" })).body.current, true);
    assert.equal(info().edit?.trial, true, "a native client says nothing about the web app");

    // Of the version before, or from someone else: neither says anything about this one.
    assert.equal((await report({ url: stale, problem: "setup" })).body.current, false);
    assert.equal(
        (await call(`api/extensions/${FILE}/browser`, { problem: "setup" }, "guest")).status,
        403,
    );
    assert.equal((await tags()).body.word, "broken");

    await report({ problem: "setup", error: "ReferenceError", file: "index.js", line: 1 });
    await until(async () => (await tags()).body.word === "one", "both parts to go back");
    assert.equal(info().edit!.revision, one);
    const failure = info().edit!.error;

    assert.ok(failure);
    assert.ok(readFileSync(join(edits, ".status.json"), "utf8").includes(JSON.stringify(failure)));

    // Once it started, a view that throws has the app's own guard: nothing goes back.
    draft({ [FILE]: says("fine"), "session-tags/index.js": `${browser}\n// fine\n` });
    await apply();
    await report({ problem: "loaded" });
    await report({ problem: "setup" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await tags()).body.word, "fine");
});

test("a version that reaches more people or adds a tool does not load, whatever the owner allowed before", async () => {
    const at = '        { access: "view" },\n    );\n\n    // Add and remove';
    const route = '    web.route("GET", "all", () => ({ all: true }), { access: "view" });\n';

    for (const [bad, why] of [
        [
            says("wide").replace(
                at,
                `        { access: "view" },\n    );\n${route}\n    // Add and remove`,
            ),
            /everyone who can see all sessions can call GET all/,
        ],
        [says("wide").replace('{ access: "steer" }', '{ access: "view" }'), /can call POST tags/],
        [`${says("wide")}\nexport const pip = true;\n`, /PiP gets its tools/],
        [
            says("wide").replace('web.client("session-tags", { access: "view" });', ""),
            /browser module/,
        ],
    ] as const) {
        assert.notEqual(bad, says("wide"));
        draft({ [FILE]: bad });
        await apply(why);
        assert.equal((await tags()).body.word, "fine");
        assert.equal(info().edit?.state, "failed");
    }

    assert.equal((await call("api/x/session-tags/all", undefined, "viewer")).status, 404);
    // A new route for the owner alone reaches nobody new.
    draft({
        [FILE]: says("wide").replace(
            at,
            `        { access: "view" },\n    );\n${route.replace('"view"', '"owner"')}\n    // Add and remove`,
        ),
    });
    await apply();
    assert.equal((await call("api/x/session-tags/all")).status, 200);
    assert.equal((await call("api/x/session-tags/all", undefined, "viewer")).status, 404);
    assert.equal(info().edit?.state, "running");
});

test("only the owner's own request changes a module, and the locked ones never do", async () => {
    const id = await newSession(app);

    draft({ [FILE]: says("guest") });
    await submit(id, change(), "guest");
    await hears(id, /Only the owner can change the app/);
    assert.equal((await tags()).body.word, "wide");

    for (const file of EDIT_LOCKED) {
        assert.ok(existsSync(join(shipped, file)), file);
        draft({ [file]: "export default () => {};\n" }, file.replace(".ts", ""));
        assert.throws(() => app.moduleEdits.prepare(file, "x"), { status: 403 });
        assert.equal(app.loader.list().find((each) => each.file === file)?.editLocked, true);
    }

    assert.equal(editRefusal("session-tags.ts"), undefined);
    assert.ok(editRefusal("../x.ts"));
    // A drop-in with a built-in's name still never loads: this is the only way in.
    writeFileSync(join(data, "extensions", FILE), says("squat"));
    assert.deepEqual(
        app.loader
            .list()
            .filter((each) => each.file === FILE)
            .map((each: ExtensionInfo) => each.source),
        ["built-in"],
    );
    rmSync(join(data, "extensions", FILE));
});

test("a start that did not finish, and files that are not what was allowed, run the installed version", async () => {
    const { revision } = info().edit!;

    assert.equal((await tags()).body.word, "wide");
    await stop();
    writeFileSync(join(edits, ".starting"), JSON.stringify([FILE]));
    await start();
    assert.equal((await tags()).body.word, undefined);
    assert.deepEqual((await tags()).body.tags, { [session]: ["after", "before"] });
    assert.equal(info().edit?.state, "held");
    assert.match(info().edit!.error!, /stopped soon after/);

    // Applying it again is the way on, with no new card.
    draft({
        [FILE]: readFileSync(join(edits, "session-tags", "revisions", revision!, FILE), "utf8"),
    });
    await apply();
    assert.equal((await tags()).body.word, "wide");
    await stop();

    const kept = join(edits, "session-tags", "revisions", revision!, FILE);

    chmodSync(kept, 0o600);
    writeFileSync(kept, says("swapped"));
    await start();
    assert.equal((await tags()).body.word, undefined);
    assert.match(info().edit!.error!, /changed since the owner allowed/);
});

test("Pi takes an edit back when the owner says so, and the next one has a card again", async () => {
    draft({ [FILE]: says("again") });
    await apply();
    assert.equal((await tags()).body.word, "again");
    const id = await newSession(app);

    await submit(id, change(FILE, "original"));
    await hears(id, /runs as installed again/);
    assert.equal((await tags()).body.word, undefined);
    assert.deepEqual((await tags()).body.tags, { [session]: ["after", "before"] });
    assert.equal(info().edit, undefined);
    assert.equal(entry()!.edit, undefined);
    assert.equal(existsSync(join(edits, "session-tags", "draft")), false);
    assert.ok(
        readdirSync(join(edits, "session-tags", "aside")).length > 0,
        "what was there is kept",
    );

    // A change of the screen alone, and then the first one of what the server runs: a card for each.
    for (const [files, reason] of [
        [{ "session-tags/index.js": `${browser}\n// screen\n` }, /^It changes the screens/],
        [{ [FILE]: says("server") }, /^It changes what the server runs/],
    ] as const) {
        const next = await newSession(app);

        draft(files);
        await submit(next, change());
        const request = await card(next);

        assert.match(request.reason, reason);
        assert.equal((await allow(request.id)).hint.error, undefined);
        await hears(next, /The owner allowed it/);
    }

    assert.equal((await tags()).body.word, "server");
    await back("original", info().edit!.revision);
});

test("an edit of a module that is off turns it on, and Undo turns it off again", async () => {
    await app.setExtensionEnabled(owner(app), FILE, false);
    draft({ [FILE]: says("on") });
    const id = await newSession(app);

    await submit(id, change());
    const { hint } = await allow((await card(id)).id);

    assert.equal((await tags()).body.word, "on");
    assert.equal((await back("undo", hint.edit!.revision)).status, 200);
    assert.equal(app.loader.enabled(FILE), false);
    await app.setExtensionEnabled(owner(app), FILE, true);
    assert.equal((await tags()).body.word, undefined);
});

test("a call at work ends on the version it began on, and the next one uses the new one, on the same data", async () => {
    const id = await newSession(app);
    const other = await newSession(app);
    const file = "memory.ts";
    const text = readFileSync(join(shipped, file), "utf8");
    const at = "                const lessons = await memory.list(api, context);\n";
    const version = (word: string, wait = "") =>
        text
            .replace(at, `${wait}${at}`)
            .replaceAll("[${lesson.id}] (${where(lesson)})", `${word}: [\${lesson.id}]`);
    const installed = () => app.loader.list().find((each) => each.file === file)!.extensions;
    const gate = Promise.withResolvers<void>();
    let began = false;

    assert.notEqual(version("x"), text);
    Object.assign(globalThis, {
        editGate: () => {
            began = true;

            return gate.promise;
        },
    });
    await app.setExtensionEnabled(owner(app), file, true);
    const names = installed();

    await submit(id, 'memory {"action":"add","scope":"session","text":"kept across versions"}');
    await hears(id, /Saved \[/);
    await until(() => !app.isBusy(id), "Pi to end");
    draft({ [file]: version("first", "await (globalThis as any).editGate();\n") }, "memory");
    await submit(other, change(file));
    assert.equal((await allow((await card(other)).id)).hint.error, undefined);
    await until(() => !app.isBusy(other), "Pi to end");
    assert.deepEqual(installed(), names, "the same extension, tool and hooks");

    await submit(id, 'memory {"action":"list"}');
    await until(() => began, "the call");
    draft({ [file]: version("second") }, "memory");
    await submit(other, change(file));
    await hears(other, /took the place/);
    gate.resolve();
    await hears(id, /first: \[.*kept across versions/);
    await until(() => !app.isBusy(id), "Pi to end");
    await submit(id, 'memory {"action":"list"}');
    await hears(id, /second: \[.*kept across versions/);
});

test("every module that is not locked loads from its own folder, and goes back", async (t) => {
    const reach: ModuleReach = {
        routes: {},
        page: false,
        pip: false,
        commands: [],
        extensions: [],
        tools: [],
        server: true,
    };
    const failed: string[] = [];

    for (const { file, enabled } of app.loader.list()) {
        if (editRefusal(file) !== undefined || info().file === file) {
            continue;
        }

        const name = file.replace(".ts", "");

        rmSync(join(edits, name), { recursive: true, force: true });
        draft({ [file]: `${readFileSync(join(shipped, file), "utf8")}\n// edited\n` }, name);

        try {
            if (!enabled) {
                await app.setExtensionEnabled(owner(app), file, true);
            }

            const before = app.moduleEdits.running(file)?.revision;
            const edit = app.moduleEdits.prepare(file, "same");
            const allowed = app.moduleEdits.allowed(file) ?? reach;

            await app.loader.edit(file, edit, {
                expected: before,
                allowed: { ...allowed, server: true },
                choose: () => app.moduleEdits.select(file, edit, allowed, "x"),
            });
            await app.customizations.back(owner(app), file, "original", edit.revision);
        } catch (error) {
            failed.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
        }

        if (!enabled) {
            await app.setExtensionEnabled(owner(app), file, false);
        }
    }

    t.diagnostic(failed.join("\n"));
    assert.deepEqual(failed, []);
});

test("an update moves an edit to the new files, or holds it when both changed the same one", () => {
    const folder = join(root, "update");
    const builtIn = join(folder, "built-in");
    const store = join(folder, "edits");

    const write = (path: string, text: string) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
    };

    const open = () => {
        const next = new ModuleEdits(store, builtIn, new ConfigStore(join(folder, "data")), false);

        next.open();

        return next;
    };

    write(join(builtIn, "notes.ts"), "export default 1;\n");
    write(join(builtIn, "notes", "index.js"), "1;\n");
    write(join(store, "notes", "draft", "notes", "index.js"), "mine;\n");

    const first = open();
    const edit = first.prepare("notes.ts", "mine");

    assert.equal(edit.server, false);
    first.select("notes.ts", edit, {} as ModuleReach, "x");
    first.settle();

    write(join(builtIn, "notes.ts"), "export default 2;\n");
    const second = open();
    const moved = second.running("notes.ts")!;

    second.settle();
    assert.notEqual(moved.revision, edit.revision);
    assert.equal(readFileSync(join(moved.directory, "notes.ts"), "utf8"), "export default 2;\n");
    assert.equal(readFileSync(join(moved.directory, "notes", "index.js"), "utf8"), "mine;\n");

    write(join(builtIn, "notes", "index.js"), "2;\n");
    const third = open();

    third.settle();
    assert.equal(third.running("notes.ts"), undefined);
    assert.equal(third.info("notes.ts")?.state, "held");
    assert.match(third.info("notes.ts")!.error!, /changed notes\/index\.js too/);
    assert.equal(existsSync(moved.directory), true, "the owner's work stays");
});

test("reach can narrow but wider routes, clients, pages, PiP, commands and tools are flagged", () => {
    const reach: ModuleReach = {
        routes: { "GET a": "steer" },
        client: "steer",
        page: false,
        pip: false,
        commands: [],
        extensions: [],
        tools: ["one"],
        server: true,
    };

    assert.deepEqual(
        wider(reach, { ...reach, routes: { "GET a": "owner", "POST b": "owner" } }),
        [],
    );
    assert.equal(
        wider(reach, {
            ...reach,
            routes: { "GET a": "view" },
            client: "view",
            page: true,
            pip: true,
            commands: ["/x"],
            tools: ["one", "two"],
        }).length,
        6,
    );
});
