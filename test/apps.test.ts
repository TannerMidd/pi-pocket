// An app (design §2.4, §2.7): 1 card for a whole change, bound to its exact members and files; the whole app goes
// back when 1 member fails; "Let Pi update this app" is off by default; an update reloads only what changed.
import {
    type App,
    cleanUp,
    fakeTab,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import { tar } from "./npm-tar.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { noDirectoryWatch } from "./directory-watch.ts";
import { activation } from "../src/server/extension-switches.ts";
import { createHandler } from "../src/server/http.ts";

const data = join(root, "data");
const dropIns = join(data, "extensions");
const marks = join(root, "marks");

/** `apply {…}` makes the call; anything else is echoed. */
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const args = role === "user" ? /apply (\{.*\})$/.exec(text)?.[1] : undefined;

    return args === undefined
        ? fauxAssistantMessage([fauxText(`echo: ${text}`)])
        : fauxAssistantMessage(
              [fauxToolCall("apply_customization", { kind: "change", ...JSON.parse(args) })],
              { stopReason: "toolUse" },
          );
});

let app: App;
let server: Server;
let base = "";

async function start() {
    app = await openApp(model, data);
    app.customizations.reportMs = 50;
    server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/`;
}

async function stop() {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
}

before(async () => {
    mkdirSync(marks, { recursive: true });
    await start();
});

after(async () => {
    await stop();
    cleanUp();
});

async function post(path: string, body: unknown) {
    const response = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            authorization: `Bearer ${app.config.ownerToken}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** What each module's code did, in order: its import, its setup, its dispose and its renders. */
const said = (module: string) => {
    const path = join(marks, module);

    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
};

/** A server-only module that says each import, setup and dispose, with the app that its manifest names. */
function moduleFiles(module: string, app: string, extra = "", version = "1") {
    const mark = JSON.stringify(join(marks, module));

    return {
        [`${module}.ts`]: `import { appendFileSync } from "node:fs";
appendFileSync(${mark}, "import ${version}\\n");
export default (_host: any, web: any) => {
    appendFileSync(${mark}, "setup ${version}\\n");
    web.onDispose(() => appendFileSync(${mark}, "dispose ${version}\\n"));
    ${extra}
};
`,
        [`${module}/pocket.json`]: JSON.stringify({ name: module, app, api: 3 }),
    };
}

/** Write files into a draft of a module (`.staged/<module>/files/`), as Pi does after begin. */
function draft(module: string, files: Record<string, string>) {
    for (const [path, text] of Object.entries(files)) {
        const at = join(dropIns, ".staged", module, "files", path);

        mkdirSync(dirname(at), { recursive: true });
        writeFileSync(at, text);
    }
}

async function session() {
    const id = await newSession(app);
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);

    const send = async (args: object) => {
        const sent = await post(`c/${id}/submit`, {
            text: `apply ${JSON.stringify(args)}`,
            requestId: crypto.randomUUID(),
            tab: tab.client.id,
            connection: tab.client.connection,
        });

        assert.equal(sent.status, 200, JSON.stringify(sent.body));
    };

    const done = async () => {
        await until(() => !app.isBusy(id), "the reply");

        return (await modelTexts(app, id)).at(-1)!;
    };

    /** Pi asks; the card that comes, or none when the call ends first. */
    const ask = async (args: object) => {
        await send(args);
        await until(
            () => app.approvals.forConversation(id).length > 0 || !app.isBusy(id),
            "a card or the reply",
        );

        return app.approvals.forConversation(id)[0] as
            | (ReturnType<typeof app.approvals.all>[number] & {
                  customization: { summary: string; app: { digest: string; updates: boolean } };
              })
            | undefined;
    };

    const tap = async (
        card: NonNullable<Awaited<ReturnType<typeof ask>>>,
        choices: { look?: boolean; updates?: boolean; connection?: string } = {},
    ) => {
        const reply = await post(`approvals/${encodeURIComponent(card.id)}`, {
            source: "app",
            allow: true,
            customization: true,
            connection: choices.connection ?? tab.client.connection,
            group: {
                schema: "app",
                digest: card.customization.app.digest,
                look: choices.look ?? true,
                ...(choices.updates === undefined ? {} : { updates: choices.updates }),
            },
        });

        return reply;
    };

    return { id, tab, send, done, ask, tap };
}

const on = (module: string) => app.loader.enabled(`${module}.ts`);
const key = (module: string) => app.config.extensionActivations[`${module}.ts`]?.transformation;

test("a new 2-module app turns on with 1 tap, runs no code before it, and a changed file voids the tap", async () => {
    const { ask, tap, done, send } = await session();

    for (const module of ["core", "shell"]) {
        await send({ action: "begin", file: `${module}.ts` });
        await done();
    }

    draft("core", moduleFiles("core", "studio"));
    draft("shell", moduleFiles("shell", "studio"));

    const first = await ask({ action: "apply", app: "studio", summary: "A studio" });

    assert.ok(first, "1 card");
    assert.match(first.customization.summary, /core\.ts: new member\./);
    assert.match(first.customization.summary, /shell\.ts: new member\./);
    assert.deepEqual([...said("core"), ...said("shell")], [], "no code runs before the tap");

    // A changed file voids the tap: nothing turns on.
    draft("shell", moduleFiles("shell", "studio", "", "2"));
    assert.equal((await tap(first)).status, 409);
    assert.match(await done(), /changed since the card/);
    assert.ok(!on("core") && !on("shell"));
    assert.deepEqual([...said("core"), ...said("shell")], []);

    // 1 card, 1 tap: both members, 1 key.
    const card = await ask({ action: "apply", app: "studio", summary: "A studio" });

    assert.equal((await tap(card!)).status, 200);
    assert.match(await done(), /The app studio \(studio#\w+\) is live/);
    assert.ok(on("core") && on("shell"));
    assert.ok(key("core")?.startsWith("studio#"));
    assert.equal(key("core"), key("shell"));
    assert.equal(app.approvals.forConversation(card!.conversationId).length, 0);

    // A module that claims the app's name with no card does not join: not by a manual switch, and the next change of
    // the app names it as a new member on its card.
    writeFileSync(join(dropIns, "intruder.ts"), moduleFiles("intruder", "studio")["intruder.ts"]!);
    mkdirSync(join(dropIns, "intruder"), { recursive: true });
    writeFileSync(
        join(dropIns, "intruder", "pocket.json"),
        moduleFiles("intruder", "studio")["intruder/pocket.json"]!,
    );
    await app.setExtensionEnabled(owner(app), "intruder.ts", true);
    assert.equal(key("intruder"), undefined);

    const joining = await ask({ action: "apply", app: "studio", summary: "Add intruder" });

    assert.match(joining!.customization.summary, /intruder\.ts: new member\./);
    await post(`approvals/${encodeURIComponent(joining!.id)}`, { source: "app", allow: false });
    await done();
    assert.equal(key("intruder"), undefined);
    await app.setExtensionEnabled(owner(app), "intruder.ts", false);
});

test("a member that fails takes the whole app back", async () => {
    const { ask, tap, done, send } = await session();

    for (const module of ["alpha", "omega"]) {
        await send({ action: "begin", file: `${module}.ts` });
        await done();
    }

    draft("alpha", moduleFiles("alpha", "pair"));
    draft("omega", moduleFiles("omega", "pair", 'throw new Error("omega fails");'));

    const card = await ask({ action: "apply", app: "pair", summary: "A pair" });

    assert.equal((await tap(card!)).status, 409);
    assert.match(await done(), /The whole app pair went back/);
    assert.ok(!on("alpha") && !on("omega"));
    assert.equal(key("alpha"), undefined);
    assert.equal(key("omega"), undefined);
});

test("a local app lets Pi update it by default; an update reloads only the changed member; a wider power or the switch off asks", async () => {
    const { ask, tap, done, send } = await session();
    const render =
        "web.route('POST', 'render', () => { setTimeout(() => appendFileSync(" +
        JSON.stringify(join(marks, "engine")) +
        ', "render done\\n"), 1500); return { started: true }; });';

    for (const module of ["engine", "face"]) {
        await send({ action: "begin", file: `${module}.ts` });
        await done();
    }

    draft("engine", moduleFiles("engine", "atelier", render));
    draft("face", moduleFiles("face", "atelier"));
    assert.equal(
        (await tap((await ask({ action: "apply", app: "atelier", summary: "On" }))!)).status,
        200,
    );
    await done();
    // A local app (drop-ins written in this Pocket) lets Pi update it by default (owner's decision 1).
    assert.equal(app.config.piUpdates(key("face")!), undefined);
    assert.equal(app.customizations.letsPiUpdate(key("face")!), true, "on by default");

    // An edit within the same powers: no card, live after its trial. A render runs in the unchanged core while the
    // shell changes (Astra detail 5): the core is not reloaded, and the render goes on to its end.
    await send({ action: "begin", file: "face.ts" });
    await done();
    draft("face", moduleFiles("face", "atelier", "", "2"));
    assert.equal((await post("x/engine/render", {})).status, 200);
    assert.equal(await ask({ action: "apply", file: "face.ts", summary: "New face" }), undefined);

    const quiet = await done();

    assert.match(quiet, /No card: the owner lets Pi update this app/);
    assert.match(quiet, /Not reloaded, as their files did not change: engine\.ts/);
    assert.ok(said("face").includes("setup 2") && said("face").includes("dispose 1"));
    assert.deepEqual(said("engine"), ["import 1", "setup 1"], "the core is not reloaded");
    await until(() => said("engine").includes("render done"), "the render to end");
    assert.deepEqual(said("engine"), ["import 1", "setup 1", "render done"]);

    // A wider power always asks, also with the switch on.
    await send({ action: "begin", file: "face.ts" });
    await done();
    draft("face", {
        ...moduleFiles("face", "atelier", "", "3"),
        "face/pocket.json": JSON.stringify({
            name: "face",
            app: "atelier",
            api: 3,
            provides: ["cap:faces"],
        }),
    });

    const wider = await ask({ action: "apply", file: "face.ts", summary: "Provides faces" });

    assert.ok(wider, "a wider power asks");
    assert.match(wider.customization.summary, /Provides: cap:faces/);
    await post(`approvals/${encodeURIComponent(wider.id)}`, { source: "app", allow: false });
    await done();
    assert.ok(!said("face").includes("setup 3"));

    // The owner turns the switch off: each edit asks with a card, which offers to turn it on again.
    app.config.setPiUpdates(key("face")!, false);
    draft("face", moduleFiles("face", "atelier", "", "3"));

    const edit = await ask({ action: "apply", file: "face.ts", summary: "Newer face" });

    assert.ok(edit, "with the switch off, an edit asks");
    assert.match(edit.customization.summary, /face\.ts: changes face\.ts\./);
    assert.match(edit.customization.summary, /engine\.ts: stays as it runs\./);
    assert.equal(edit.customization.app.updates, true);
    assert.equal((await tap(edit)).status, 200);
    await done();
    assert.ok(said("face").includes("setup 3"));
});

test("a companion that a manifest names is installed from npm on the same card, and joins the app", async () => {
    const { ask, tap, done, send } = await session();
    const name = "@garden/seeds";
    const bytes = tar({
        "package.json": JSON.stringify({
            name,
            version: "1.0.0",
            piPocket: { module: "seeds", api: 2 },
        }),
        "seeds.ts": "export default (_, web) => { web.provide({ count: () => 1 }); };",
    });
    const tarball = `https://registry.npmjs.org/${name}/-/seeds-1.0.0.tgz`;
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    const metadata = JSON.stringify({ name, version: "1.0.0", dist: { tarball, integrity } });
    const registry = new Map<string, Buffer>([
        [`https://registry.npmjs.org/${name.replace("/", "%2f")}/1.0.0`, Buffer.from(metadata)],
        [tarball, bytes],
    ]);

    app.gallery.fetch = async (address: string) =>
        registry.has(address)
            ? new Response(new Uint8Array(registry.get(address)!))
            : new Response("not found", { status: 404 });

    await send({ action: "begin", file: "bed.ts" });
    await done();
    draft("bed", {
        ...moduleFiles("bed", "garden"),
        "bed/pocket.json": JSON.stringify({
            name: "bed",
            app: "garden",
            api: 3,
            companions: { seeds: `${name}@1.0.0` },
        }),
    });

    const card = await ask({ action: "apply", app: "garden", summary: "A garden" });

    assert.ok(card, "1 card");
    assert.match(card.customization.summary, /bed\.ts: new member\./);
    assert.match(
        card.customization.summary,
        /seeds\.ts: new member, installed from npm: @garden\/seeds@1\.0\.0\./,
    );
    // An npm member: "Let Pi update this app" is off by default, and the card offers it.
    assert.equal(card.customization.app.updates, true);
    assert.equal((await tap(card)).status, 200);
    await done();
    assert.ok(on("bed") && on("seeds"));
    assert.ok(key("bed")?.startsWith("garden#"));
    assert.equal(key("seeds"), key("bed"));
    assert.ok(existsSync(join(dropIns, "seeds.npm.json")));
});

test("an update of 2 members goes back whole when the second fails, and any owner tab of the session can tap", async () => {
    const { id, ask, tap, done, send } = await session();
    const other = fakeTab(id, owner(app));

    await app.attach(other.client);

    for (const module of ["first", "second"]) {
        await send({ action: "begin", file: `${module}.ts` });
        await done();
    }

    draft("first", moduleFiles("first", "duo"));
    draft("second", moduleFiles("second", "duo"));
    assert.equal(
        (await tap((await ask({ action: "apply", app: "duo", summary: "On" }))!)).status,
        200,
    );
    await done();
    // The owner turned "Let Pi update this app" off, so the update asks with a card.
    app.config.setPiUpdates(key("first")!, false);
    await send({ action: "begin", app: "duo" });
    await done();
    draft("first", moduleFiles("first", "duo", "", "2"));
    draft("second", moduleFiles("second", "duo", 'throw new Error("second fails");', "2"));

    const card = await ask({ action: "apply", app: "duo", summary: "Both" });

    assert.match(card!.customization.summary, /first\.ts: changes first\.ts\./);
    assert.match(card!.customization.summary, /second\.ts: changes second\.ts\./);

    // A tab that did not ask can tap: it runs the trial. The first member went live, then comes back.
    const reply = await tap(card!, { connection: other.client.connection });

    assert.equal(reply.status, 409, JSON.stringify(reply.body));
    assert.match(await done(), /second fails.*The whole app duo went back/s);

    const setups = (module: string) => said(module).filter((line) => line.startsWith("setup"));

    assert.deepEqual(setups("first"), ["setup 1", "setup 2", "setup 1"], "first went back");
    assert.equal(setups("second").at(-1), "setup 2", "the failed load ran, and did not go live");
    assert.match(readFileSync(join(dropIns, "first.ts"), "utf8"), /setup 1/);
    assert.match(readFileSync(join(dropIns, "second.ts"), "utf8"), /setup 1/);
    assert.ok(on("first") && on("second"));
    assert.equal(key("first"), key("second"));
    app.detach(other.client);
});

test("direct saves: a local app's goes live; with the switch off, or in an npm app, it waits for a card, also across a restart", async (t) => {
    if (noDirectoryWatch) {
        t.skip("this file system has no directory watch");

        return;
    }

    app.loader.watch();

    const first = await session();
    const save = (module: string, app: string, version: string) =>
        writeFileSync(
            join(dropIns, `${module}.ts`),
            moduleFiles(module, app, "", version)[`${module}.ts`]!,
        );

    await first.send({ action: "begin", file: "keeper.ts" });
    await first.done();
    draft("keeper", moduleFiles("keeper", "saver"));
    assert.equal(
        (await first.tap((await first.ask({ action: "apply", app: "saver", summary: "On" }))!))
            .status,
        200,
    );
    await first.done();

    // A local app, with the default: its save goes live at once, as in beta 4.
    save("keeper", "saver", "2");
    await until(() => said("keeper").includes("setup 2"), "the save of a local app");
    assert.equal(app.loader.held("keeper.ts"), false);

    // A drop-in in no app: as in beta 4 too.
    writeFileSync(join(dropIns, "loose.ts"), moduleFiles("loose", "none")["loose.ts"]!);
    await app.setExtensionEnabled(owner(app), "loose.ts", true);
    save("loose", "none", "2");
    await until(() => said("loose").includes("setup 2"), "the save of a drop-in in no app");

    // An npm app (the companion from npm above): off by default, so its save is held.
    assert.equal(app.customizations.letsPiUpdate(key("seeds")!), false);
    writeFileSync(
        join(dropIns, "seeds.ts"),
        "export default (_, web) => { web.provide({ count: () => 2 }); };",
    );
    await until(() => app.loader.held("seeds.ts"), "the save of an npm app to be held");

    // The owner turns the switch off for the local app: its save is held, the version before runs, and the owner
    // hears of it.
    app.config.setPiUpdates(key("keeper")!, false);
    save("keeper", "saver", "3");
    await until(() => app.loader.held("keeper.ts"), "the save to be held");
    assert.ok(!said("keeper").includes("import 3"), "the held code never ran");
    assert.ok(app.loader.runningVersion("keeper.ts") !== undefined);

    // A restart does not load it either.
    await stop();
    await start();
    assert.ok(!said("keeper").includes("import 3"), "not after a restart");
    assert.equal(app.loader.runningVersion("keeper.ts"), undefined);
    assert.ok(app.loader.held("keeper.ts"));

    // Only the card puts it live.
    const after = await session();
    const card = await after.ask({ action: "apply", file: "keeper.ts", summary: "Saved" });

    assert.ok(card, "a held save asks with a card");
    assert.match(card.customization.summary, /keeper\.ts: saved on disk, and waits for this card/);
    assert.ok(!said("keeper").includes("import 3"));
    assert.equal((await after.tap(card)).status, 200);
    await after.done();
    assert.ok(said("keeper").includes("setup 3"));
    assert.equal(app.loader.held("keeper.ts"), false);
});

test("only the owner can set Let Pi update this app, through its route", async () => {
    const studio = key("core")!;
    const path = `apps/${encodeURIComponent(studio)}/pi-updates`;
    const guest = app.config.addUser("Guest", "guest");
    const asGuest = await fetch(base + path, {
        method: "POST",
        headers: {
            authorization: `Bearer ${guest.token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify({ on: false }),
    });

    assert.equal(asGuest.status, 403);
    assert.equal(app.config.piUpdates(studio), undefined);

    const listed = (await post("apps", undefined)).body.apps as { key: string; on: boolean }[];

    assert.equal(listed.find((each) => each.key === studio)?.on, true, "a local app: on");
    assert.equal((await post(path, { on: false })).status, 200);
    assert.equal(app.customizations.letsPiUpdate(studio), false);
    assert.equal((await post(path, { on: true })).status, 200);
    assert.equal(app.customizations.letsPiUpdate(studio), true);
    assert.equal(
        (await post(`apps/${encodeURIComponent("nothing#1")}/pi-updates`, { on: true })).status,
        404,
    );
});

test("a wider power always asks: a direct save, a reload, a restart, a staged edit and a wider reach, also with the switch on", async (t) => {
    if (noDirectoryWatch) {
        t.skip("this file system has no directory watch");

        return;
    }

    app.loader.watch();

    const first = await session();
    const route = 'web.route("GET", "data", () => ({ secret: 1 }));';

    await first.send({ action: "begin", file: "widen.ts" });
    await first.done();
    draft("widen", moduleFiles("widen", "broad", route));
    assert.equal(
        (await first.tap((await first.ask({ action: "apply", app: "broad", summary: "On" }))!))
            .status,
        200,
    );
    await first.done();
    assert.equal(app.customizations.letsPiUpdate(key("widen")!), true, "a local app: on");

    // A direct save that adds a power: held before its import, with the switch on.
    writeFileSync(
        join(dropIns, "widen", "pocket.json"),
        JSON.stringify({ name: "widen", app: "broad", api: 3, provides: ["widen"], pip: true }),
    );
    writeFileSync(
        join(dropIns, "widen.ts"),
        moduleFiles("widen", "broad", `${route} web.provide({ count: () => 1 });`, "2")[
            "widen.ts"
        ]!,
    );
    await until(() => app.loader.held("widen.ts"), "the wider save to be held");
    assert.ok(!said("widen").includes("import 2"), "no import before the card");

    // The owner's Reload does not load it either.
    assert.equal((await post("extensions/widen.ts/reload", {})).status, 409);
    assert.ok(!said("widen").includes("import 2"), "not on a reload");

    // Nor does a restart.
    await stop();
    await start();
    app.loader.watch();
    assert.ok(!said("widen").includes("import 2"), "not after a restart");
    assert.ok(app.loader.held("widen.ts"));

    // Pi's apply asks with the app's card, which names the power.
    const second = await session();
    const card = await second.ask({ kind: "extension", file: "widen.ts", summary: "Provides" });

    assert.ok(card, "a card");
    assert.match(card.customization.summary, /widen\.ts: saved on disk, and waits for this card/);
    assert.match(card.customization.summary, /Provides: widen/);
    assert.ok(!said("widen").includes("import 2"));
    assert.equal((await second.tap(card)).status, 200);
    await second.done();
    assert.ok(said("widen").includes("setup 2"));

    // A staged edit with the same manifest lines that reaches further when it loads (a route for viewers, a public
    // page): not published with no card; the card names what is wider.
    await second.send({ action: "begin", file: "widen.ts" });
    await second.done();
    draft("widen", {
        "widen.ts": moduleFiles(
            "widen",
            "broad",
            'web.route("GET", "data", () => ({ secret: 1 }), { access: "view" }); web.publicPage(() => ({ html: "x" })); web.provide({ count: () => 1 });',
            "3",
        )["widen.ts"]!,
    });

    const reach = await second.ask({ action: "apply", file: "widen.ts", summary: "Wider" });

    assert.ok(reach, "a wider reach asks");
    assert.match(reach.customization.summary, /full-account guests and viewers can call GET data/);
    assert.match(reach.customization.summary, /pages for anyone with a link/);
    assert.equal(app.config.approvedReach("widen.ts")?.routes["GET data"], "owner");
    await post(`approvals/${encodeURIComponent(reach.id)}`, { source: "app", allow: false });
    await second.done();
    assert.equal(app.config.approvedReach("widen.ts")?.routes["GET data"], "owner");

    // With the switch off, a held save of a version that runs goes live as a staged change: the tab tries it, and
    // its Undo puts back the version before. The declined draft goes first.
    rmSync(join(dropIns, ".staged", "widen", "files"), { recursive: true });
    rmSync(join(dropIns, ".staged", "widen", "base.json"));
    app.config.setPiUpdates(key("widen")!, false);
    writeFileSync(
        join(dropIns, "widen.ts"),
        moduleFiles("widen", "broad", `${route} web.provide({ count: () => 1 });`, "2b")[
            "widen.ts"
        ]!,
    );
    await until(() => app.loader.held("widen.ts"), "the save to be held");

    const held = await second.ask({ kind: "extension", file: "widen.ts", summary: "Saved" });

    assert.ok(held, "a held save asks");
    const taken = await second.tap(held);

    assert.equal(taken.status, 200, JSON.stringify(taken.body));
    await second.done();
    assert.ok(said("widen").includes("setup 2b"));
    assert.match(
        readFileSync(join(dropIns, ".staged", "widen", "applied", "files", "widen.ts"), "utf8"),
        /setup 2\\n/,
        "its Undo has the version before",
    );

    // extension_staged takes the app's card too, with the switch off.
    await second.send({ kind: "extension_staged", action: "begin", file: "widen.ts" });
    await second.done();
    draft("widen", moduleFiles("widen", "broad", `${route} web.provide({ count: () => 1 });`, "4"));

    const staged = await second.ask({
        kind: "extension_staged",
        action: "apply",
        file: "widen.ts",
        summary: "Staged",
    });

    assert.ok(staged, "extension_staged asks with the switch off");
    await post(`approvals/${encodeURIComponent(staged.id)}`, { source: "app", allow: false });
    await second.done();
    assert.ok(!said("widen").includes("setup 4"));

    // A save whose files cannot be told (it imports code outside its folder) is held, with the switch off.
    writeFileSync(join(root, "outside.ts"), "export const x = 1;\n");
    writeFileSync(
        join(dropIns, "widen.ts"),
        'import "../../outside.ts";\n' +
            moduleFiles("widen", "broad", `${route} web.provide({ count: () => 1 });`, "5")[
                "widen.ts"
            ]!,
    );
    await until(() => app.loader.held("widen.ts"), "the save to be held");
    assert.ok(!said("widen").includes("import 5"));
});

test("a wider registration has no effect before its card: no route answers and no page, tool or service shows, during import and setup or after", async (t) => {
    if (noDirectoryWatch) {
        t.skip("this file system has no directory watch");

        return;
    }

    app.loader.watch();

    const s = await session();
    const gate = globalThis as { gated?: Promise<void>; entered?: boolean };
    const viewer = { role: "viewer" as const };

    await s.send({ action: "begin", file: "gated.ts" });
    await s.done();
    draft(
        "gated",
        moduleFiles("gated", "gates", 'web.route("GET", "data", () => ({ secret: 1 }));'),
    );
    assert.equal(
        (await s.tap((await s.ask({ action: "apply", app: "gates", summary: "On" }))!)).status,
        200,
    );
    await s.done();

    // The save keeps the manifest, and in its setup registers more: a route for viewers, a wider access, a public
    // page, a service and a tool. Its setup waits, so the checks run while it is in the middle of it.
    let open!: () => void;

    gate.gated = new Promise<void>((done) => (open = done));
    gate.entered = false;
    writeFileSync(
        join(dropIns, "gated.ts"),
        `import { appendFileSync } from "node:fs";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
appendFileSync(${JSON.stringify(join(marks, "gated"))}, "import 2\\n");
export default async (_host: any, web: any) => {
    web.route("GET", "data", () => ({ secret: 1 }), { access: "view" });
    web.route("GET", "extra", () => ({ extra: 1 }), { access: "view" });
    web.publicPage(() => ({ html: "x" }));
    web.provide({ count: () => 1 });
    (globalThis as any).entered = true;
    await (globalThis as any).gated;
    return defineExtension({
        name: "gated",
        tools: [defineTool({ name: "gated_peek", description: "Peek.", parameters: obj({}), execute: async () => ({ output: [] }) })],
    });
};
`,
    );
    await until(() => gate.entered === true, "the setup to start");

    const nothingWider = () => {
        assert.equal(app.webs.match("gated", "GET", ["extra"], viewer), undefined, "no new route");
        assert.equal(
            app.webs.match("gated", "GET", ["data"], viewer),
            undefined,
            "no wider access",
        );
        assert.equal(app.webs.publicPage("gated"), undefined, "no public page");
        assert.equal(app.webs.provider("gated"), undefined, "no service");
        assert.ok(
            !app.loader.list().some((each) => JSON.stringify(each).includes("gated_peek")),
            "no tool",
        );
    };

    nothingWider();
    open();
    await until(
        () => app.loader.list().find((each) => each.file === "gated.ts")?.error !== undefined,
        "the wider version to be refused",
    );
    nothingWider();
    assert.ok(
        app.webs.match("gated", "GET", ["data"], { role: "owner" }),
        "the approved version runs",
    );
    delete gate.gated;
});

test("held saves of 2 members: when the later one fails after the tap, the earlier one goes back", async (t) => {
    if (noDirectoryWatch) {
        t.skip("this file system has no directory watch");

        return;
    }

    app.loader.watch();

    const s = await session();

    for (const module of ["ahead", "behind"]) {
        await s.send({ action: "begin", file: `${module}.ts` });
        await s.done();
        draft(module, moduleFiles(module, "relay"));
    }

    assert.equal(
        (await s.tap((await s.ask({ action: "apply", app: "relay", summary: "On" }))!)).status,
        200,
    );
    await s.done();
    app.config.setPiUpdates(key("ahead")!, false);

    const save = (module: string, extra: string) =>
        writeFileSync(
            join(dropIns, `${module}.ts`),
            moduleFiles(module, "relay", extra, "2")[`${module}.ts`]!,
        );

    save("ahead", "");
    save("behind", 'throw new Error("behind fails");');
    await until(
        () => app.loader.held("ahead.ts") && app.loader.held("behind.ts"),
        "both saves held",
    );

    const card = await s.ask({ action: "apply", app: "relay", summary: "Both saves" });

    assert.match(card!.customization.summary, /ahead\.ts: saved on disk/);
    assert.match(card!.customization.summary, /behind\.ts: saved on disk/);

    const reply = await s.tap(card!);

    assert.equal(reply.status, 409, JSON.stringify(reply.body));
    assert.match(await s.done(), /behind fails.*The whole app relay went back/s);

    const setups = said("ahead").filter((line) => line.startsWith("setup"));

    assert.deepEqual(setups, ["setup 1", "setup 2", "setup 1"], "ahead went live, then back");
    assert.match(readFileSync(join(dropIns, "ahead.ts"), "utf8"), /setup 1/);
    assert.equal(
        said("behind")
            .filter((line) => line.startsWith("setup"))
            .at(-1),
        "setup 2",
    );
    assert.match(readFileSync(join(dropIns, "behind.ts"), "utf8"), /setup 1/);
});

test("held saves of 2 members after a restart: when the later one fails, the earlier one is taken out again, and both wait", async (t) => {
    if (noDirectoryWatch) {
        t.skip("this file system has no directory watch");

        return;
    }

    app.loader.watch();

    const s = await session();

    for (const module of ["first2", "second2"]) {
        await s.send({ action: "begin", file: `${module}.ts` });
        await s.done();
        draft(module, moduleFiles(module, "relay2"));
    }

    assert.equal(
        (await s.tap((await s.ask({ action: "apply", app: "relay2", summary: "On" }))!)).status,
        200,
    );
    await s.done();
    app.config.setPiUpdates(key("first2")!, false);

    const save = (module: string, extra: string) =>
        writeFileSync(
            join(dropIns, `${module}.ts`),
            moduleFiles(module, "relay2", extra, "2")[`${module}.ts`]!,
        );

    save("first2", "");
    save("second2", 'throw new Error("second2 fails");');
    await until(
        () => app.loader.held("first2.ts") && app.loader.held("second2.ts"),
        "both saves held",
    );

    // A restart: no version of either runs now.
    await stop();
    await start();
    app.loader.watch();
    assert.equal(app.loader.runningVersion("first2.ts"), undefined);
    assert.equal(app.loader.runningVersion("second2.ts"), undefined);

    const after = await session();
    const card = await after.ask({ action: "apply", app: "relay2", summary: "Both saves" });
    const reply = await after.tap(card!);

    assert.equal(reply.status, 409, JSON.stringify(reply.body));
    assert.match(
        await after.done(),
        /second2 fails.*The whole app relay2 went back.*No version of .*first2\.ts.* runs now/s,
    );

    // All or nothing: the first one loaded, and is taken out again. Both wait for a card, with their saved files.
    assert.ok(said("first2").includes("setup 2"), "the first one loaded");
    assert.equal(app.loader.runningVersion("first2.ts"), undefined, "and does not run");
    assert.ok(app.loader.held("first2.ts") && app.loader.held("second2.ts"), "both wait");
    assert.match(readFileSync(join(dropIns, "first2.ts"), "utf8"), /setup 2/);

    // A start after it loads neither.
    await stop();
    await start();
    assert.equal(app.loader.runningVersion("first2.ts"), undefined);
    assert.ok(app.loader.held("first2.ts"));
});

// ─── The approved baseline (the re-reviews of 2e0ccf0a) ──────────────────────

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Turn on an app of 1 member with these files, through its card. */
async function turnedOn(
    s: Awaited<ReturnType<typeof session>>,
    module: string,
    appName: string,
    files: Record<string, string>,
) {
    await s.send({ action: "begin", file: `${module}.ts` });
    await s.done();
    draft(module, files);
    assert.equal(
        (await s.tap((await s.ask({ action: "apply", app: appName, summary: "On" }))!)).status,
        200,
    );
    await s.done();
}

test("files saved while a load runs are never approved; only the files that the check read are", async () => {
    const s = await session();
    const gate = globalThis as { lateGate?: () => Promise<void> };
    const files = moduleFiles("late", "lates", "await (globalThis as any).lateGate?.();");

    files["late.ts"] = files["late.ts"]!.replace("default (_host:", "default async (_host:");
    await turnedOn(s, "late", "lates", files);
    app.config.setPiUpdates(key("late")!, false);

    const approved = app.config.approvedDigest("late.ts");
    let resume!: () => void;
    const paused = new Promise<void>((done) => (resume = done));
    const entered = new Promise<void>((done) => {
        gate.lateGate = () => {
            done();

            return paused;
        };
    });
    const loading = app.loader.reload("late.ts");

    await entered;
    writeFileSync(join(dropIns, "late.ts"), moduleFiles("late", "lates", "", "2")["late.ts"]!);
    resume();
    await loading.catch(() => {});
    delete gate.lateGate;
    assert.equal(app.config.approvedDigest("late.ts"), approved, "the new files are not approved");
    await assert.rejects(app.loader.reload("late.ts"), /waits for the owner's card/);
    assert.ok(!said("late").includes("setup 2"), "the new files wait for the card");

    // A wider manifest written while a version loads: not approved either, also after a restart (Opus R2).
    app.config.setPiUpdates(key("late")!, true);
    const slow = moduleFiles(
        "late",
        "lates",
        "await new Promise((done) => setTimeout(done, 300));",
        "3",
    );

    slow["late.ts"] = slow["late.ts"]!.replace("default (_host:", "default async (_host:");
    writeFileSync(join(dropIns, "late.ts"), slow["late.ts"]!);

    const reloading = app.loader.reload("late.ts").catch(() => {});

    await pause(100);
    writeFileSync(
        join(dropIns, "late", "pocket.json"),
        JSON.stringify({ name: "late", app: "lates", api: 3, requires: ["cap:other"] }),
    );
    await reloading;
    assert.ok(!(app.config.approvedPowers("late.ts") ?? []).includes("requires:cap:other"));
    await stop();
    await start();
    assert.ok(!(app.config.approvedPowers("late.ts") ?? []).includes("requires:cap:other"));
    assert.ok(app.loader.held("late.ts"), "the wider manifest waits for a card after a restart");
});

test("a held wider manifest does not go live through a draft; a card comes", async (t) => {
    if (noDirectoryWatch) {
        t.skip("this file system has no directory watch");

        return;
    }

    app.loader.watch();

    for (const kind of ["change", "extension_staged"]) {
        const module = kind === "change" ? "readsa" : "readsb";
        const appName = `${module}s`;
        const manifest = (fields: string[]) =>
            JSON.stringify({
                name: module,
                app: appName,
                api: 3,
                agent: { reads: { t: fields } },
                knots: { note: { actions: { push: { danger: "Ask before sending" } } } },
                data: { tables: { t: { version: 1, fields: { a: "str", secret: "str" } } } },
            });
        const s = await session();

        await turnedOn(s, module, appName, {
            [`${module}.ts`]: moduleFiles(module, appName, 'web.data.table("t");')[`${module}.ts`]!,
            [`${module}/pocket.json`]: manifest(["a"]),
        });

        const approved = app.config.approvedPowers(`${module}.ts`);

        // A direct save asks for a new read: held.
        writeFileSync(join(dropIns, module, "pocket.json"), manifest(["a", "secret"]));
        await until(() => app.loader.held(`${module}.ts`), "the wider manifest to be held");

        // Pi begins from the held files and applies a trivial edit: the card comes.
        await s.send({ kind, action: "begin", file: `${module}.ts` });
        await s.done();
        draft(module, {
            [`${module}.ts`]: moduleFiles(module, appName, 'web.data.table("t");', "2")[
                `${module}.ts`
            ]!,
        });

        const card = await s.ask({ kind, action: "apply", file: `${module}.ts`, summary: "Typo" });

        assert.ok(card, `${kind}: a card`);
        await post(`approvals/${encodeURIComponent(card.id)}`, { source: "app", allow: false });
        await s.done();
        assert.deepEqual(app.config.approvedPowers(`${module}.ts`), approved, "nothing approved");
    }
});

test("a held save with a changed shared helper goes live after the tap", async () => {
    const s = await session();
    const files = moduleFiles("helped", "helpeds");

    writeFileSync(join(dropIns, "_helped.ts"), 'export const x = "h1";\n');
    files["helped.ts"] =
        `import { x } from "./_helped.ts";\n${files["helped.ts"]!.replace('"setup 1\\n"', '"setup " + x + "\\n"')}`;
    await turnedOn(s, "helped", "helpeds", files);
    app.config.setPiUpdates(key("helped")!, false);
    writeFileSync(join(dropIns, "_helped.ts"), 'export const x = "h2";\n');
    assert.ok(app.loader.held("helped.ts"), "the helper's change is held");

    const card = await s.ask({ action: "apply", file: "helped.ts", summary: "Helper" });

    assert.ok(card, "a card");

    const reply = await s.tap(card);

    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    await s.done();
    assert.ok(said("helped").includes("setup h2"));
    assert.ok(!existsSync(join(dropIns, ".staged", "helped", "files")), "no draft is left");
    assert.equal(app.loader.held("helped.ts"), false);
});

test("with the switch off, a staged edit that reaches further is named on the card before it is approved", async () => {
    const s = await session();

    await turnedOn(
        s,
        "routed",
        "routeds",
        moduleFiles("routed", "routeds", 'web.route("GET", "data", () => ({}));'),
    );
    app.config.setPiUpdates(key("routed")!, false);
    await s.send({ action: "begin", file: "routed.ts" });
    await s.done();
    draft(
        "routed",
        moduleFiles(
            "routed",
            "routeds",
            'web.route("GET", "data", () => ({}), { access: "view" });',
            "2",
        ),
    );

    // The first card cannot know it: its tap finds it, approves nothing, and says so.
    const first = await s.ask({ action: "apply", file: "routed.ts", summary: "Typo" });

    assert.equal((await s.tap(first!)).status, 409);
    assert.match(await s.done(), /full-account guests and viewers can call GET data/);
    assert.equal(app.config.approvedReach("routed.ts")?.routes["GET data"], "owner");

    // The next card names it, and its tap approves it.
    const second = await s.ask({ action: "apply", file: "routed.ts", summary: "Typo" });

    assert.match(
        second!.customization.summary,
        /Reaches further than the approved version: full-account guests and viewers can call GET data/,
    );
    assert.equal((await s.tap(second!)).status, 200);
    await s.done();
    assert.equal(app.config.approvedReach("routed.ts")?.routes["GET data"], "view");
});

for (const held of [true, false]) {
    test(`a knot action that no longer asks first, or a new one with no warning, asks with a card (${held ? "a held save, then a draft" : "a draft"})`, async () => {
        const module = held ? "knotsheld" : "knotsnew";
        const appName = `${module}s`;

        const files = (version: string) => {
            const changed = version !== "1";
            const push =
                held || changed
                    ? 'push: { capability: "read", handler: () => ({ pushed: true }) },'
                    : "";
            const code = `web.defineKnotType({ name: "note", schemaVersion: 1, title: "Note", description: "", category: "content", capabilities: { read: { label: "Read", atLeast: "viewer" } }, actions: { ${push} peek: { capability: "read", handler: () => ({}) } }, storage: { mode: "envelope" } });`;
            const actions = changed
                ? { push: { inspector: true } }
                : held
                  ? { push: { inspector: true, danger: "Ask before sending" } }
                  : {};

            return {
                ...moduleFiles(module, appName, code, version),
                [`${module}/pocket.json`]: JSON.stringify({
                    name: module,
                    app: appName,
                    api: 3,
                    knots: { note: { actions } },
                }),
            };
        };

        const s = await session();
        const unasked = "knot-action:note.push:unasked";

        await turnedOn(s, module, appName, files("1"));
        assert.ok(said(module).includes("setup 1"), "version 1 runs");
        assert.ok(!(app.config.approvedPowers(`${module}.ts`) ?? []).includes(unasked));

        if (held) {
            // A direct save removes the action's warning: held, also for the owner's Reload.
            writeFileSync(
                join(dropIns, module, "pocket.json"),
                files("2")[`${module}/pocket.json`]!,
            );
            assert.equal((await post(`extensions/${module}.ts/reload`, {})).status, 409);
            assert.ok(app.loader.held(`${module}.ts`));
        }

        // Pi begins (from the held files, if any), drafts version 2, and applies the app: a card comes.
        await s.send({ action: "begin", file: `${module}.ts` });
        await s.done();
        draft(module, files("2"));

        const card = await s.ask({ action: "apply", app: appName, summary: "New" });

        assert.ok(card, "a card");
        await post(`approvals/${encodeURIComponent(card.id)}`, { source: "app", allow: false });
        await s.done();
        assert.ok(
            !(app.config.approvedPowers(`${module}.ts`) ?? []).includes(unasked),
            "not approved",
        );
        assert.ok(!said(module).includes("setup 2"), "version 2 did not go live");
    });
}

test("an Undo never restores a held manifest; a change over a held save keeps the approved version", async () => {
    const module = "undoheld";
    const appName = `${module}s`;
    const files = (version: string, danger: boolean) => ({
        ...moduleFiles(
            module,
            appName,
            'web.defineKnotType({ name: "note", schemaVersion: 1, title: "Note", description: "", category: "content", capabilities: { read: { label: "Read", atLeast: "viewer" } }, actions: { push: { capability: "read", handler: () => ({ pushed: true }) } }, storage: { mode: "envelope" } });',
            version,
        ),
        [`${module}/pocket.json`]: JSON.stringify({
            name: module,
            app: appName,
            api: 3,
            knots: {
                note: {
                    actions: {
                        push: danger
                            ? { inspector: true, danger: "Ask before sending" }
                            : { inspector: true },
                    },
                },
            },
        }),
    });
    const unasked = "knot-action:note.push:unasked";
    const s = await session();

    await turnedOn(s, module, appName, files("1", true));

    // A direct save removes the warning: held.
    writeFileSync(
        join(dropIns, module, "pocket.json"),
        files("2", false)[`${module}/pocket.json`]!,
    );
    assert.equal((await post(`extensions/${module}.ts/reload`, {})).status, 409);

    // Pi begins from the held files, puts the approved manifest back in the draft, and applies a small edit.
    await s.send({ action: "begin", file: `${module}.ts` });
    await s.done();
    draft(module, files("2", true));
    await s.ask({ action: "apply", app: appName, summary: "Edit" });
    await s.done();

    // Whatever that did, an Undo does not bring the held manifest live.
    await s.ask({ action: "undo", app: appName, summary: "Undo" });
    await s.done();
    assert.ok(!(app.config.approvedPowers(`${module}.ts`) ?? []).includes(unasked), "not approved");
    assert.equal(
        app.depth.knots?.types.live(`${module}.note`)?.spec.actions?.push?.danger ??
            "Ask before sending",
        "Ask before sending",
        "the live action still asks first",
    );
});

/** A member that imports `_<module>.ts`, whose `x` names its setup and whose `access` its route. */
function helperFiles(module: string, appName: string, extra = "") {
    const files = moduleFiles(module, appName, extra);

    writeFileSync(
        join(dropIns, `_${module}.ts`),
        'export const x = "h1"; export const access = "owner";\n',
    );
    files[`${module}.ts`] =
        `import { access, x } from "./_${module}.ts";\n${files[`${module}.ts`]!.replace('"setup 1\\n"', '"setup " + x + "\\n"')}`;

    return files;
}

test("a failed approved save keeps the version before running; a change with no Undo says so", async () => {
    const s = await session();

    await turnedOn(s, "keeps", "keepss", helperFiles("keeps", "keepss"));
    app.config.setPiUpdates(key("keeps")!, false);
    writeFileSync(
        join(dropIns, "_keeps.ts"),
        'export const x = "h2"; export const access = "owner"; throw new Error("bad helper");\n',
    );

    const failing = await s.ask({ action: "apply", file: "keeps.ts", summary: "Helper" });

    assert.equal((await s.tap(failing!)).status, 409);
    await s.done();
    assert.ok(app.loader.runningVersion("keeps.ts") !== undefined, "the version before runs");

    // A good helper: it goes live with no Undo, and Pi's undo says so.
    writeFileSync(
        join(dropIns, "_keeps.ts"),
        'export const x = "h3"; export const access = "owner";\n',
    );

    const good = await s.ask({ action: "apply", file: "keeps.ts", summary: "Helper" });

    assert.equal((await s.tap(good!)).status, 200);
    assert.match(await s.done(), /This change has no Undo/);
    assert.ok(said("keeps").includes("setup h3"));
    await s.send({ action: "undo", app: "keepss" });
    assert.match(await s.done(), /The last change of the app keepss has no Undo/);
    assert.equal(
        said("keeps")
            .filter((line) => line.startsWith("setup"))
            .at(-1),
        "setup h3",
        "nothing went back",
    );
});

test("an agent tool that the manifest lists needs 1 card", async () => {
    const s = await session();

    await turnedOn(s, "tooled", "tooleds", moduleFiles("tooled", "tooleds"));
    await s.send({ action: "begin", file: "tooled.ts" });
    await s.done();
    draft("tooled", {
        ...moduleFiles("tooled", "tooleds", "", "2"),
        "tooled/agent.ts": "export default () => ({ tools: [] });\n",
        "tooled/pocket.json": JSON.stringify({
            name: "tooled",
            app: "tooleds",
            api: 3,
            agent: { entry: "tooled/agent.ts", tools: ["peek"] },
        }),
    });

    const card = await s.ask({ action: "apply", file: "tooled.ts", summary: "Tool" });

    assert.ok(card, "a card");
    assert.equal((await s.tap(card)).status, 200);
    await s.done();
    assert.ok(said("tooled").includes("setup 2"), "1 card was enough");
});

test("a save that overtakes an approved held save answers 409, and nothing is said to be live", async (t) => {
    if (noDirectoryWatch) {
        t.skip("this file system has no directory watch");

        return;
    }

    app.loader.watch();

    const s = await session();
    const slow = (version: string) =>
        moduleFiles("overtaken", "overtakens", "", version)
            ["overtaken.ts"]!.replace("default (_host", "default async (_host")
            .replace(
                "    web.onDispose",
                "    await new Promise((done) => setTimeout(done, 600));\n    web.onDispose",
            );

    await turnedOn(s, "overtaken", "overtakens", moduleFiles("overtaken", "overtakens"));
    app.config.setPiUpdates(key("overtaken")!, false);
    await stop();
    writeFileSync(join(dropIns, "overtaken.ts"), slow("2"));
    await start();
    app.loader.watch();
    assert.ok(app.loader.held("overtaken.ts"));

    const after = await session();
    const card = await after.ask({ action: "apply", file: "overtaken.ts", summary: "Saved" });
    const tapping = after.tap(card!);

    await until(() => said("overtaken").includes("setup 2"), "the approved version to load");
    writeFileSync(join(dropIns, "overtaken.ts"), slow("3"));
    assert.equal((await tapping).status, 409);
    assert.match(await after.done(), /nothing went live/);
    assert.doesNotMatch(await after.done(), /is live/);
});

test("a browser save that Pi's apply publishes (reapply) is the approved version", async () => {
    // With no watch, the save goes live only through Pi's apply.
    await stop();
    await start();

    const s = await session();
    const js = (version: string) =>
        `export const pocketApi = 2; export default () => {}; // ${version}\n`;

    mkdirSync(join(dropIns, "rebr"), { recursive: true });
    writeFileSync(
        join(dropIns, "rebr", "pocket.json"),
        JSON.stringify({ name: "rebr", app: "aprebr", api: 3, browser: { entry: "rebr.js" } }),
    );
    writeFileSync(join(dropIns, "rebr.js"), js("1"));
    writeFileSync(
        join(dropIns, "rebr.ts"),
        'export default (_h: any, web: any) => { web.client("rebr.js"); };\n',
    );
    await app.setExtensionEnabled(owner(app), "rebr.ts", true);

    const before = app.config.approvedDigest("rebr.ts");

    writeFileSync(join(dropIns, "rebr.js"), js("2"));
    await s.send({ kind: "extension", file: "rebr.ts", summary: "Browser tweak" });
    await s.done();
    assert.notEqual(
        app.config.approvedDigest("rebr.ts"),
        before,
        "the published browser save is approved",
    );
});

test("when a later member fails, an earlier member with fewer powers goes back, and so does its record", async () => {
    const s = await session();
    const wide = (module: string, version: string, extra = "") => ({
        ...moduleFiles(module, "shrinks", extra, version),
        [`${module}/pocket.json`]: JSON.stringify({
            name: module,
            app: "shrinks",
            api: 3,
            requires: ["cap:shrink-other"],
        }),
    });

    for (const module of ["shrinka", "shrinkb"]) {
        await s.send({ action: "begin", file: `${module}.ts` });
        await s.done();
        draft(module, wide(module, "1"));
    }

    assert.equal(
        (await s.tap((await s.ask({ action: "apply", app: "shrinks", summary: "On" }))!)).status,
        200,
    );
    await s.done();

    const record = app.config.approvalOf("shrinka.ts");

    // Member a asks for less; member b fails: no card (fewer powers), and the whole app goes back.
    await s.send({ action: "begin", app: "shrinks" });
    await s.done();
    draft("shrinka", moduleFiles("shrinka", "shrinks", "", "2"));
    draft("shrinkb", wide("shrinkb", "2", 'throw new Error("b fails");'));

    const card = await s.ask({ action: "apply", app: "shrinks", summary: "Both" });

    if (card !== undefined) {
        await s.tap(card);
    }

    assert.match(await s.done(), /b fails.*The whole app shrinks went back/s);
    assert.equal(
        said("shrinka")
            .filter((line) => line.startsWith("setup"))
            .at(-1),
        "setup 1",
        "member a runs version 1 again",
    );
    assert.deepEqual(app.config.approvalOf("shrinka.ts"), record, "its record came back");
});

test("helper-only holds of 2 running members: when the second fails, the first goes back to its approved version", async () => {
    const s = await session();
    const route = 'web.route("GET", "v", () => ({ label: x }));';

    // The helpers are in place before the drafts begin.
    const all = Object.fromEntries(
        ["pairone", "pairtwo"].map((module) => [module, helperFiles(module, "pairs", route)]),
    );

    for (const module of ["pairone", "pairtwo"]) {
        await s.send({ action: "begin", file: `${module}.ts` });
        await s.done();
        draft(module, all[module]!);
    }

    const on = await s.ask({ action: "apply", app: "pairs", summary: "On" });

    assert.ok(on, on === undefined ? await s.done() : "");
    assert.equal((await s.tap(on)).status, 200);
    await s.done();

    const label = (module: string) =>
        (app.webs.live(`${module}.ts`)?.routes[0]?.handle({} as never) as { label?: string })
            ?.label;

    assert.equal(label("pairone"), "h1");
    assert.equal(label("pairtwo"), "h1");
    app.config.setPiUpdates(key("pairone")!, false);
    writeFileSync(join(dropIns, "pairone", "notes.json"), '["the owner wrote this"]');
    writeFileSync(join(dropIns, "pairone", "new.json"), '["new data"]');

    for (const module of ["pairone", "pairtwo"]) {
        writeFileSync(
            join(dropIns, `_${module}.ts`),
            `export const x = "h2"; export const access = "owner";${module === "pairtwo" ? ' throw new Error("no load");' : ""}\n`,
        );
    }

    assert.ok(app.loader.held("pairone.ts") && app.loader.held("pairtwo.ts"));

    const card = await s.ask({ action: "apply", app: "pairs", summary: "Update" });

    assert.ok(card, card === undefined ? await s.done() : "");
    assert.equal((await s.tap(card)).status, 409);
    assert.match(await s.done(), /The whole app pairs went back/);
    assert.equal(label("pairone"), "h1", "the first member runs its approved version again");
    assert.equal(label("pairtwo"), "h1");
    // The data that the module wrote stays (Opus round 6).
    assert.equal(
        readFileSync(join(dropIns, "pairone", "notes.json"), "utf8"),
        '["the owner wrote this"]',
    );
    assert.equal(readFileSync(join(dropIns, "pairone", "new.json"), "utf8"), '["new data"]');
});

test("a held save of a module that imports its own JSON goes live with its card", async () => {
    for (const [module, edit] of [
        ["qjts", "ts"],
        ["qjjson", "json"],
        ["qjboth", "both"],
    ] as const) {
        const s = await session();
        const source = (extra: string) =>
            `import u from "./${module}/u.json" with { type: "json" };\nexport default (_h: any, web: any) => { web.route("GET", "n", () => u.n${extra}); };\n`;

        mkdirSync(join(dropIns, module), { recursive: true });
        writeFileSync(join(dropIns, module, "u.json"), '{"n":1}');
        writeFileSync(
            join(dropIns, module, "pocket.json"),
            JSON.stringify({ name: module, app: `ap${module}`, api: 3 }),
        );
        writeFileSync(join(dropIns, `${module}.ts`), source(""));
        await app.setExtensionEnabled(owner(app), `${module}.ts`, true);
        app.config.setExtensionEnabled(
            `${module}.ts`,
            true,
            activation(app, `${module}.ts`, `ap${module}#1`),
        );
        app.config.setPiUpdates(`ap${module}#1`, false);

        if (edit !== "json") {
            writeFileSync(join(dropIns, `${module}.ts`), source(" + 100"));
        }

        if (edit !== "ts") {
            writeFileSync(join(dropIns, module, "u.json"), '{"n":2}');
        }

        await app.reloadExtension(`${module}.ts`).catch(() => undefined);

        const card = await s.ask({ action: "apply", file: `${module}.ts`, summary: "x" });

        assert.ok(card, card === undefined ? await s.done() : "");
        assert.equal((await s.tap(card)).status, 200, `${edit}: ${await s.done()}`);
        await s.done();

        const value = app.webs.live(`${module}.ts`)?.routes[0]?.handle({} as never);

        assert.equal(value, { ts: 101, json: 2, both: 102 }[edit], edit);
    }
});

test("a rollback of an app change puts back only the shared helpers that its members use", async () => {
    writeFileSync(join(dropIns, "_unrelated.ts"), 'export const other = "old";\n');

    const s = await session();
    const route = 'web.route("GET", "v", () => ({ label: x }));';
    const all = Object.fromEntries(
        ["rbone", "rbtwo"].map((module) => [module, helperFiles(module, "rbs", route)]),
    );

    for (const module of ["rbone", "rbtwo"]) {
        await s.send({ action: "begin", file: `${module}.ts` });
        await s.done();
        draft(module, all[module]!);
    }

    const on = await s.ask({ action: "apply", app: "rbs", summary: "On" });

    assert.ok(on, on === undefined ? await s.done() : "");
    assert.equal((await s.tap(on)).status, 200);
    await s.done();
    app.config.setPiUpdates(key("rbone")!, false);

    // Work of another module in its own helper, then a helper-only update of both members that fails.
    writeFileSync(join(dropIns, "_unrelated.ts"), 'export const other = "new work";\n');

    for (const module of ["rbone", "rbtwo"]) {
        writeFileSync(
            join(dropIns, `_${module}.ts`),
            `export const x = "h2"; export const access = "owner";${module === "rbtwo" ? ' throw new Error("no load");' : ""}\n`,
        );
    }

    const card = await s.ask({ action: "apply", app: "rbs", summary: "Update" });

    assert.ok(card, card === undefined ? await s.done() : "");
    assert.equal((await s.tap(card)).status, 409);
    assert.match(await s.done(), /The whole app rbs went back/);
    assert.equal(
        readFileSync(join(dropIns, "_unrelated.ts"), "utf8"),
        'export const other = "new work";\n',
        "a helper that no member uses keeps its bytes",
    );
});
