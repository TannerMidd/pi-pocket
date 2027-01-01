// Undo of an app change (design §2.4 rule 8): an Undo that puts a store back to its snapshot asks with the store's card,
// for Pi and for the notice; it works after a schema step; a refused Undo changes nothing and can be tried again.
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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";
import { snapshotsFolder } from "../src/server/owned-store-paths.ts";
import { beginGroup } from "../src/server/staged-groups.ts";

process.env.PI_POCKET_DEPTH_OWNED_STORES = "1";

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

type Session = Awaited<ReturnType<typeof session>>;
type Hint = { file: string; undo: string; restoresStore?: boolean };

/** 1 version of a module goes live as an app change, with the owner's tap when it asks. Gives the notice's hint. */
async function change(pi: Session, module: string, files: Record<string, string>): Promise<Hint> {
    await pi.send({ action: "begin", file: `${module}.ts` });
    await pi.done();
    draft(module, files);

    const card = await pi.ask({ action: "apply", file: `${module}.ts`, summary: "A version" });

    if (card !== undefined) {
        const reply = await pi.tap(card);

        assert.equal(reply.status, 200, JSON.stringify(reply.body));
        await pi.done();

        return reply.body.customization as Hint;
    }

    await pi.done();

    return pi.tab.events.findLast((each) => each.event === "customization")!
        .data as unknown as Hint;
}

/** Version `version` of a module whose manifest declares a store table: version 2 adds an optional field. */
const shelf = (module: string, version: 1 | 2) => ({
    [`${module}.ts`]: `export default (_host: any, web: any) => {
    const books = web.data.table("books");

    web.route("POST", "put", (request: any) => books.put(request, request.body));
    web.route("GET", "list", async (request: any) => (await books.query(request, {})).rows);
    web.route("GET", "version", () => ${version});
};
`,
    [`${module}/pocket.json`]: JSON.stringify({
        name: module,
        app: module,
        api: 3,
        data: {
            tables: {
                books: {
                    version,
                    fields: {
                        id: "str",
                        title: "str",
                        ...(version === 2 ? { isbn: { type: "str", optional: true } } : {}),
                    },
                },
            },
        },
    }),
});

/** The same rows with the beta 4 `web.store`: its version 1 loads beside a version 2 store, until it opens it. */
const events = (module: string, version: 1 | 2) => ({
    [`${module}.ts`]: `import { evolveTable, int, str, table } from "pi-pocket/store";

const First = table("books", { version: 1, columns: { id: str(), title: str() }, key: ["id"] });
const Books = ${version === 1 ? "First" : 'evolveTable(First, (t) => t.add("weight", int({ default: 0 })))'};

export default (_host: any, web: any) => {
    const store = web.store({ optIn: true, purpose: "Books for the test.", tables: [Books] });

    web.route("POST", "put", (request: any) => store.tx((tx: any) => tx.put(Books, ${version === 1 ? "request.body" : "{ weight: 0, ...request.body }"})));
    web.route("GET", "list", async () => {
        const ids = ["old", "new"];
        const rows = await Promise.all(ids.map((id) => store.get(Books, { id })));

        return rows.filter(Boolean);
    });
    web.route("GET", "version", () => ${version});
};
`,
    [`${module}/pocket.json`]: JSON.stringify({
        name: module,
        app: module,
        api: 3,
        data: {
            tables: {
                books: {
                    version,
                    key: ["id"],
                    fields: {
                        id: "str",
                        title: "str",
                        ...(version === 2 ? { weight: "int" } : {}),
                    },
                },
            },
        },
    }),
});

const put = async (module: string, id: string) => {
    const reply = await post(`x/${module}/put`, { id, title: id });

    assert.equal(reply.status, 200, JSON.stringify(reply.body));
};

const rows = async (module: string) =>
    ((await post(`x/${module}/list`, undefined)).body as unknown as { id: string }[])
        .map(({ id }) => id)
        .sort();
const version = async (module: string) =>
    (await post(`x/${module}/version`, undefined)).body as unknown as number;

/** Version 1 with a row, then version 2, which migrates the store, with a row saved after it. */
async function migrated(pi: Session, module: string, files: typeof shelf) {
    await change(pi, module, files(module, 1));
    await put(module, "old");

    const hint = await change(pi, module, files(module, 2));

    await put(module, "new");
    assert.deepEqual(await rows(module), ["new", "old"]);

    return hint;
}

/** The notice's Undo, as the tab sends it. */
const undo = (hint: Hint) => post(`extensions/${hint.file}`, { npmUndo: hint.undo });

const cardOf = async (pi: Session) => {
    await until(() => app.approvals.forConversation(pi.id).length > 0, "the Undo card", 5000);

    return app.approvals.forConversation(pi.id)[0]!;
};

/** The card of an Undo that puts a store back: what it says, and its tap. */
async function answer(card: Awaited<ReturnType<typeof cardOf>>, module: string, allow: boolean) {
    assert.equal(card.ownerOnly, true);
    assert.equal(card.customization?.title, `Undo the last change of ${module}`);
    assert.match(
        card.customization.summary,
        new RegExp(
            `Undo puts the owned store of ${module} back to its snapshot from before this change: store writes saved since then are lost\\.`,
        ),
    );

    const reply = await post(`approvals/${encodeURIComponent(card.id)}`, {
        source: "app",
        allow,
        ...(allow && {
            customization: true,
            group: { schema: "store-undo", digest: card.customization.storeUndo!.digest },
        }),
    });

    assert.equal(reply.status, 200, JSON.stringify(reply.body));
}

test("Pi's Undo of an app change that migrated a store waits for the owner's tap", async () => {
    const pi = await session();

    await migrated(pi, "ledger", events);

    const first = await pi.ask({ action: "undo", app: "ledger" });

    assert.ok(first, "a card before store writes are lost");
    assert.equal(await version("ledger"), 2, "nothing is undone before the tap");
    await answer(first, "ledger", false);
    assert.match(await pi.done(), /The owner declined the Undo/);
    assert.equal(await version("ledger"), 2);
    assert.deepEqual(await rows("ledger"), ["new", "old"]);

    // A decline keeps the Undo: the owner can ask for it again.
    await answer((await pi.ask({ action: "undo", app: "ledger" }))!, "ledger", true);
    assert.match(
        await pi.done(),
        /The last change of the app ledger is taken back: ledger\.ts\..*The owned store of ledger is back at its snapshot/,
    );
    assert.equal(await version("ledger"), 1);
    assert.deepEqual(await rows("ledger"), ["old"]);
});

test("the notice's Undo of an app change that migrated a store waits for the same card", async () => {
    const pi = await session();
    const hint = await migrated(pi, "diary", events);

    assert.equal(hint.restoresStore, true, "the notice says what its Undo does to the store");
    assert.deepEqual(await undo(hint), { status: 200, body: { asks: true } });

    const first = await cardOf(pi);

    assert.deepEqual(await rows("diary"), ["new", "old"], "nothing is undone before the tap");
    await answer(first, "diary", false);
    await until(() => app.approvals.forConversation(pi.id).length === 0, "the decline");
    assert.equal(await version("diary"), 2);

    // The same Undo again, and the tap. Then the tab hears that it is done.
    assert.equal((await undo(hint)).status, 200);
    await answer(await cardOf(pi), "diary", true);
    await until(
        () =>
            pi.tab.events.some(
                ({ event, data: said }) =>
                    event === "customization" &&
                    said.kind === "app_undone" &&
                    said.undo === hint.undo &&
                    said.error === undefined,
            ),
        "the tab hears of the Undo",
    );
    assert.equal(await version("diary"), 1);
    assert.deepEqual(await rows("diary"), ["old"]);

    // Done: the token is used.
    assert.equal((await undo(hint)).status, 409);
});

test("an Undo after a schema step (an optional field at version 2) puts the store and version 1 back", async () => {
    const pi = await session();
    const hint = await migrated(pi, "shelf", shelf);

    assert.equal((await undo(hint)).status, 200);
    await answer(await cardOf(pi), "shelf", true);
    await until(async () => (await version("shelf")) === 1, "version 1 back", 10_000);
    assert.deepEqual(await rows("shelf"), ["old"]);
    await put("shelf", "later");
    assert.deepEqual(await rows("shelf"), ["later", "old"], "version 1 writes to its store");

    // Pi's Undo, from a version 2 again.
    await change(pi, "shelf", shelf("shelf", 2));
    await put("shelf", "new");
    await answer((await pi.ask({ action: "undo", file: "shelf.ts" }))!, "shelf", true);
    assert.match(await pi.done(), /is taken back/);
    assert.equal(await version("shelf"), 1);
    assert.deepEqual(await rows("shelf"), ["later", "old"]);
});

test("an Undo whose snapshot is gone changes nothing, shows no card, and keeps its token", async () => {
    const pi = await session();
    const hint = await migrated(pi, "atlas", events);
    const applied = JSON.parse(
        readFileSync(join(dropIns, ".staged", "atlas", "applied", "change.json"), "utf8"),
    ) as { extra: { "owned-stores": { snapshotId: string } } };
    const snapshot = join(
        snapshotsFolder(data, "atlas"),
        `${applied.extra["owned-stores"].snapshotId}.sqlite`,
    );

    renameSync(snapshot, `${snapshot}.away`);

    const refused = await undo(hint);

    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.match(String(refused.body.error), /snapshot/);
    assert.equal(app.approvals.forConversation(pi.id).length, 0);
    assert.equal(await version("atlas"), 2);
    assert.deepEqual(await rows("atlas"), ["new", "old"]);

    renameSync(`${snapshot}.away`, snapshot);
    assert.equal((await undo(hint)).status, 200, "the token was not used");
    await answer(await cardOf(pi), "atlas", true);
    await until(async () => (await version("atlas")) === 1, "version 1 back", 10_000);
    assert.deepEqual(await rows("atlas"), ["old"]);
});

test("a tap on an Undo card after a newer change of the app undoes nothing", async () => {
    const pi = await session();
    const hint = await migrated(pi, "novel", events);

    assert.equal((await undo(hint)).status, 200);

    const card = await cardOf(pi);
    const other = await session();
    const files = events("novel", 2);

    await change(other, "novel", { ...files, "novel.ts": `${files["novel.ts"]}// newer\n` });
    await answer(card, "novel", true);
    await until(
        () =>
            pi.tab.events.some(
                ({ event, data: said }) =>
                    event === "customization" && said.kind === "app_undone" && said.error,
            ),
        "the tab hears why not",
    );
    assert.equal(await version("novel"), 2);
    assert.deepEqual(await rows("novel"), ["new", "old"]);
});

test("Pi's Undo after 2 changes takes back the newest one, with no card when no store goes back", async () => {
    const pi = await session();
    const setups = () => said("steps").filter((line) => line.startsWith("setup"));

    for (const each of ["1", "2", "3"]) {
        await change(pi, "steps", moduleFiles("steps", "steps", "", each));
    }

    assert.deepEqual(setups(), ["setup 1", "setup 2", "setup 3"]);
    assert.equal(await pi.ask({ action: "undo", app: "steps" }), undefined);
    assert.match(await pi.done(), /The last change of the app steps is taken back/);
    assert.deepEqual(setups(), ["setup 1", "setup 2", "setup 3", "setup 2"]);
});

/** The npm registry has version `version` of `@orchard/<module>`, with these files. */
function publish(
    module: string,
    version: string,
    files: Record<string, string>,
    piPocket: object = { module, api: 2 },
) {
    const name = `@orchard/${module}`;
    const bytes = tar({
        "package.json": JSON.stringify({ name, version, piPocket }),
        ...files,
    });
    const tarball = `https://registry.npmjs.org/${name}/-/${module}-${version}.tgz`;
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    const metadata = JSON.stringify({ name, version, dist: { tarball, integrity } });
    const registry = new Map<string, Buffer>([
        [
            `https://registry.npmjs.org/${name.replace("/", "%2f")}/${version}`,
            Buffer.from(metadata),
        ],
        [tarball, bytes],
    ]);

    app.gallery.fetch = async (address: string) =>
        registry.has(address)
            ? new Response(new Uint8Array(registry.get(address)!))
            : new Response("not found", { status: 404 });

    return `${name}@${version}`;
}

/** Pi installs or updates the package, and the owner taps its card. Gives the notice's hint. */
async function npm(pi: Session, action: "install" | "update", spec: string) {
    const card = await pi.ask({ kind: "npm", action, package: spec });

    assert.ok(card, "a card");

    const reply = await post(`approvals/${encodeURIComponent(card.id)}`, {
        source: "app",
        allow: true,
        customization: true,
        group: {
            schema: "npm",
            digest: (card.customization as unknown as { npm: { digest: string } }).npm.digest,
        },
    });

    assert.equal(reply.status, 200, JSON.stringify(reply.body));

    const text = await pi.done();

    assert.match(text, /is on\. Its server part loaded/);

    return pi.tab.events.findLast((each) => each.event === "customization")!
        .data as unknown as Hint & { npmUndo: string };
}

test("the notice's Undo of an npm update that migrated a store waits for the store's card", async () => {
    const pi = await session();

    await npm(pi, "install", publish("stock", "1.0.0", events("stock", 1)));
    await put("stock", "old");

    const hint = await npm(pi, "update", publish("stock", "2.0.0", events("stock", 2)));
    const press = () => undo({ file: hint.file, undo: hint.npmUndo });

    await put("stock", "new");
    assert.equal(hint.restoresStore, true);
    assert.equal((await press()).body.asks, true, "a card before store writes are lost");

    const first = await cardOf(pi);

    assert.deepEqual(await rows("stock"), ["new", "old"], "nothing is undone before the tap");
    await answer(first, "stock", false);
    await until(() => app.approvals.forConversation(pi.id).length === 0, "the decline");
    assert.equal(await version("stock"), 2);
    assert.deepEqual(await rows("stock"), ["new", "old"]);

    assert.equal((await press()).status, 200, "a decline keeps the Undo");
    await answer(await cardOf(pi), "stock", true);
    await until(
        () =>
            pi.tab.events.some(
                ({ event, data: said }) =>
                    event === "customization" &&
                    said.kind === "app_undone" &&
                    said.undo === hint.npmUndo &&
                    said.error === undefined,
            ),
        "the tab hears of the Undo",
    );
    assert.equal(await version("stock"), 1);
    assert.deepEqual(await rows("stock"), ["old"]);
    assert.equal((await press()).status, 409, "the token is used");
});

for (const args of [
    { kind: "extension_staged", action: "undo" },
    { kind: "change", action: "undo" },
]) {
    test(`Pi's Undo (${args.kind}) of an npm update that migrated a store waits for the same card`, async () => {
        const pi = await session();
        const module = args.kind === "change" ? "barrel" : "crate";

        await npm(pi, "install", publish(module, "1.0.0", events(module, 1)));
        await put(module, "old");
        await npm(pi, "update", publish(module, "2.0.0", events(module, 2)));
        await put(module, "new");

        const card = await pi.ask({ ...args, file: `${module}.ts` });

        assert.ok(card, "a card");
        assert.deepEqual(await rows(module), ["new", "old"]);
        await answer(card, module, true);
        await pi.done();
        assert.equal(await version(module), 1);
        assert.deepEqual(await rows(module), ["old"]);
    });
}

test("the Undo of a held save that migrated a store waits for the card, and puts the snapshot back", async () => {
    const pi = await session();

    await change(pi, "cellar", shelf("cellar", 1));
    await put("cellar", "old");
    app.config.setPiUpdates(app.config.extensionActivations["cellar.ts"]!.transformation!, false);

    // The owner's own save of both files: it waits, and version 1 runs on.
    for (const [path, text] of Object.entries(shelf("cellar", 2))) {
        writeFileSync(join(dropIns, path), text);
    }

    await until(() => app.loader.held("cellar.ts"), "the save to be held");
    assert.equal(await version("cellar"), 1);

    const card = await pi.ask({ action: "apply", file: "cellar.ts", summary: "Saved" });

    assert.ok(card, "a held save asks");

    const reply = await pi.tap(card);

    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    await pi.done();
    assert.equal(await version("cellar"), 2);
    await put("cellar", "new");

    const hint = reply.body.customization as Hint;

    assert.equal(hint.restoresStore, true);
    assert.deepEqual(await undo(hint), { status: 200, body: { asks: true } });

    const store = await cardOf(pi);

    assert.deepEqual(await rows("cellar"), ["new", "old"]);
    await answer(store, "cellar", true);
    await until(async () => (await version("cellar")) === 1, "version 1 back", 10_000);
    assert.deepEqual(await rows("cellar"), ["old"]);
    assert.equal(
        readFileSync(join(dropIns, "cellar.ts"), "utf8"),
        shelf("cellar", 1)["cellar.ts"],
        "the files from before the save are back",
    );
});

test("a group's Undo after a schema step of web.data puts the store and version 1 back", async () => {
    const pi = await session();
    const spec = { helper: "_words.ts", members: ["north.ts", "south.ts"] };

    const files = (module: string, step: 1 | 2) => {
        const made = shelf(module, step);

        return {
            ...made,
            [`${module}.ts`]: `import { word } from "./_words.ts";\n\nexport { word };\n${made[`${module}.ts`]}`,
        };
    };

    const write = (folder: string, all: Record<string, string>) => {
        for (const [path, text] of Object.entries(all)) {
            mkdirSync(dirname(join(folder, path)), { recursive: true });
            writeFileSync(join(folder, path), text);
        }
    };

    write(dropIns, {
        "_words.ts": "export const word = 1;\n",
        ...files("north", 1),
        ...files("south", 1),
    });

    for (const file of spec.members) {
        await until(() => app.loader.list().some((each) => each.file === file), file);
        await app.setExtensionEnabled(owner(app), file, true);
    }

    await put("north", "old");
    await put("south", "old");
    write(beginGroup(dropIns, spec).folder, {
        "_words.ts": "export const word = 2;\n",
        ...files("north", 2),
    });

    const group = async (action: "apply" | "undo") => {
        const card = await pi.ask({
            kind: "extension_group",
            file: spec.helper,
            action,
            summary: "Words",
        });

        assert.ok(card, "a card");

        const reply = await post(`approvals/${encodeURIComponent(card.id)}`, {
            source: "app",
            allow: true,
            customization: true,
            connection: pi.tab.client.connection,
            group: {
                schema: "group-2",
                digest: (card.customization as unknown as { group: { digest: string } }).group
                    .digest,
            },
        });

        assert.equal(reply.status, 200, JSON.stringify(reply.body));

        return { card: card.customization.summary, said: await pi.done() };
    };

    await group("apply");
    assert.deepEqual([await version("north"), await version("south")], [2, 1]);
    await put("north", "new");
    await put("south", "new");

    const undone = await group("undo");

    assert.match(
        undone.card,
        /Undo puts the owned store of north back to its snapshot from before this change: store writes saved since then are lost\./,
    );
    assert.deepEqual([await version("north"), await version("south")], [1, 1], undone.said);
    assert.deepEqual(await rows("north"), ["old"]);
    assert.deepEqual(await rows("south"), ["new", "old"], "a store with no step keeps its rows");
});

test(
    "in the browser, the notice says that the Undo loses store writes, and its card does the Undo",
    { skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false },
    async () => {
        const pi = await session();
        const hint = await migrated(pi, "garden", events);
        const browsers = new Browsers({
            dataDir: join(root, "app-undo-browser"),
            load: async () => undefined,
            save: () => {},
        });

        try {
            const page = await browsers.open(1);
            const address = base.replace(/\/api\/$/, "");
            const see = (expression: string) =>
                until(
                    async () =>
                        page.evaluate(`return String(Boolean(${expression}))`).then(
                            (answer) => answer === "true",
                            () => false,
                        ),
                    expression,
                    15_000,
                );
            const notice = `[...document.querySelectorAll(".notice:not(.leaving)")].find((each) => each.innerText.includes("garden changed."))`;

            await page.navigate(`${address}/manifest.webmanifest`);
            await page.evaluate(
                `await fetch("/login", { method: "POST", body: new URLSearchParams({ token: ${JSON.stringify(app.config.ownerToken)} }) })`,
            );
            await page.navigate(`${address}/?c=${pi.id}`);
            await see('(await import("/store.js")).store.state.me');
            await page.evaluate(`(await import("/store.js")).navigate(${pi.id})`);
            await see(`(await import("/store.js")).viewSynced(${pi.id})`);
            await page.evaluate(
                `await (await import("/live-apply.js")).applyCustomization(${JSON.stringify(hint)})`,
            );
            await see(notice);

            const text = await page.evaluate(`return ${notice}.innerText`);

            assert.doesNotMatch(text, /not data/);
            assert.match(text, /store writes saved since then are lost/);

            await page.evaluate(`${notice}.click()`);
            await see('document.querySelector(".approval .primary")');
            assert.match(
                await page.evaluate('return document.querySelector(".approval").innerText'),
                /Undo the last change of garden\?[^]*store writes saved since then are lost/,
            );
            assert.deepEqual(await rows("garden"), ["new", "old"]);
            await page.evaluate('document.querySelector(".approval .primary").focus()');
            await page.press("Enter");
            await until(async () => (await version("garden")) === 1, "version 1 back", 10_000);
            assert.deepEqual(await rows("garden"), ["old"]);
            await see('!document.querySelector(".approval")');
            await see(`!${notice}`);
        } finally {
            await browsers.closeAll();
        }
    },
);

test("an npm package whose manifest declares web.data store tables installs with 1 card", async () => {
    const pi = await session();
    const module = "ledgerly";
    const code = `export default (_host: any, web: any) => {
    const notes = web.data.table("notes");

    web.route("POST", "put", (request: any) => notes.put(request, { id: "a", title: "first" }));
    web.route("GET", "get", async (request: any) => ({ row: (await notes.get(request, "a")) ?? null }));
};
`;
    const manifest = {
        name: module,
        api: 3,
        data: { tables: { notes: { version: 1, fields: { title: "str" } } } },
    };

    await npm(pi, "install", publish(module, "1.0.0", { [`${module}.ts`]: code }, manifest));
    assert.equal((await post(`x/${module}/put`, {})).status, 200);
    assert.deepEqual((await post(`x/${module}/get`, undefined)).body, {
        row: { id: "a", title: "first" },
    });
});
