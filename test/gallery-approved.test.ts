// The approved baseline of gallery and browser saves (the re-reviews of 2e0ccf0a): an update of a gallery extension
// that the owner approved goes live as the approved bytes (Opus R4, Neon R2), and a browser save that went live within
// the approved powers is the approved version (Opus R5).
import { cleanUp, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { noDirectoryWatch } from "./directory-watch.ts";

process.env.PI_POCKET_DEPTH_OWNED_STORES = "1";

const dataDir = join(root, "gallery-approved");
const served = new Map<string, string>();
const INDEX = "https://raw.githubusercontent.com/TannerMidd/pi-pocket-extensions/HEAD/index.json";
let app: Awaited<ReturnType<typeof openApp>> | undefined;

after(async () => {
    await app?.close();
    cleanUp();
});

const entry = (name: string, files: Record<string, string>, commit: string, version: string) => {
    for (const [file, text] of Object.entries(files)) {
        served.set(
            `https://raw.githubusercontent.com/someone/pocket-${name}/${commit}/${file}`,
            text,
        );
    }

    return {
        name,
        title: name,
        description: "x",
        tags: ["test"],
        author: { name: "S" },
        version,
        source: { repo: `someone/pocket-${name}`, commit },
        files: Object.entries(files).map(([file, text]) => ({
            name: file,
            sha256: createHash("sha256").update(text).digest("hex"),
            size: Buffer.byteLength(text),
        })),
        pocketApi: 1,
        minPocket: "0.14.0",
        declares: {
            extensions: [],
            tools: [],
            readOnlyTools: [],
            hooks: [],
            sections: [],
            wraps: [],
            routes: ["POST put"],
            client: null,
            access: "owner",
        },
    };
};

const code = (version: number) => `/** Notes. */
export default (_h: any, web: any) => {
    const notes = web.data.table("notes");

    (globalThis as any).galleryVersion = ${version};
    web.route("POST", "put", (r: any) => notes.put(r, { id: "a", title: "first" }));
};
`;
const manifest = (version: number) =>
    JSON.stringify({
        name: "gs",
        api: 3,
        data: {
            tables: {
                notes: {
                    version,
                    fields: {
                        title: "str",
                        ...(version > 1 && { body: { type: "str", optional: true } }),
                    },
                },
            },
        },
    });
const running = () => (globalThis as { galleryVersion?: number }).galleryVersion;

test("an approved gallery update goes live, and runs after a restart", async () => {
    app = await openApp(scriptedModel(), dataDir);
    app.loader.watch();
    app.gallery.fetch = async (url: string) =>
        served.has(url) ? new Response(served.get(url)) : new Response("", { status: 404 });

    const publish = (version: number) =>
        served.set(
            INDEX,
            JSON.stringify({
                format: 1,
                extensions: [
                    entry(
                        "gs",
                        { "gs.ts": code(version), "gs/pocket.json": manifest(version) },
                        String(version).repeat(40),
                        `${version}.0.0`,
                    ),
                ],
            }),
        );

    publish(1);
    await app.gallery.install("gs", (await app.gallery.listing(true)).entries[0]!.pin);
    await app.setExtensionEnabled(owner(app), "gs.ts", true);
    assert.equal(running(), 1);

    publish(2);
    await app.gallery.listing(true);

    const preview = await app.gallery.updatePreview("gs");

    await app.gallery.update("gs", preview.to.pin, preview.enabled);
    assert.equal(running(), 2, "the approved update runs");
    assert.equal(app.loader.held("gs.ts"), false);

    await app.close();
    app = await openApp(scriptedModel(), dataDir);
    assert.ok(app.loader.runningVersion("gs.ts") !== undefined, "it runs after a restart");
    assert.equal(app.loader.held("gs.ts"), false);
});

test("a gallery update approves exactly the previewed files: a file added since waits for a card", async () => {
    app ??= await openApp(scriptedModel(), dataDir);
    app.gallery.fetch = async (url: string) =>
        served.has(url) ? new Response(served.get(url)) : new Response("", { status: 404 });

    const publish = (version: number) =>
        served.set(
            INDEX,
            JSON.stringify({
                format: 1,
                extensions: [
                    entry(
                        "gx",
                        {
                            "gx.ts": `/** X. */\nexport default () => { (globalThis as any).gx = ${version}; };\n`,
                        },
                        String(version + 4).repeat(40),
                        `${version}.0.0`,
                    ),
                ],
            }),
        );

    publish(1);
    await app.gallery.install(
        "gx",
        (await app.gallery.listing(true)).entries.find((each) => each.name === "gx")!.pin,
    );
    await app.setExtensionEnabled(owner(app), "gx.ts", true).catch(() => {});

    publish(2);
    await app.gallery.listing(true);

    const preview = await app.gallery.updatePreview("gx");

    // A manifest that asks for a read is added after the preview: it is not one of the update's files.
    mkdirSync(join(dataDir, "extensions", "gx"), { recursive: true });
    writeFileSync(
        join(dataDir, "extensions", "gx", "pocket.json"),
        JSON.stringify({
            name: "gx",
            api: 3,
            agent: { reads: { notes: ["title"] } },
            data: { tables: { notes: { version: 1, fields: { title: "str" } } } },
        }),
    );
    await app.gallery.update("gx", preview.to.pin, preview.enabled);
    assert.ok(
        !(app.config.approvedPowers("gx.ts") ?? []).some((power) => power.includes("notes.title")),
        "the added read is not approved",
    );
});

test("a browser save that went live within the approved powers is the approved version", async (t) => {
    if (noDirectoryWatch) {
        t.skip("this file system has no directory watch");

        return;
    }

    app ??= await openApp(scriptedModel(), dataDir);
    app.loader.watch();

    const folder = join(dataDir, "extensions");

    mkdirSync(join(folder, "dd"), { recursive: true });
    writeFileSync(
        join(folder, "dd", "pocket.json"),
        JSON.stringify({ name: "dd", app: "apd", api: 3, browser: { entry: "dd.js" } }),
    );
    writeFileSync(join(folder, "dd.js"), "export const pocketApi = 2; export default () => {};\n");
    writeFileSync(
        join(folder, "dd.ts"),
        '/** D. */\nexport default (_h: any, web: any) => { web.client("dd.js"); };\n',
    );

    const { activation } = await import("../src/server/extension-switches.ts");

    await app.setExtensionEnabled(owner(app), "dd.ts", true);
    app.config.setExtensionEnabled("dd.ts", true, activation(app, "dd.ts", "apd#1"));

    const before = app.config.approvedDigest("dd.ts");

    writeFileSync(
        join(folder, "dd.js"),
        "export const pocketApi = 2; export default () => {}; // 2\n",
    );
    await until(
        () => app!.config.approvedDigest("dd.ts") !== before,
        "the browser save to be approved",
    );
    assert.equal(app.loader.held("dd.ts"), false);

    // With the switch off now, a restart still runs it: its files are the approved ones.
    app.config.setPiUpdates("apd#1", false);
    await app.close();
    app = await openApp(scriptedModel(), dataDir);
    assert.equal(app.loader.held("dd.ts"), false);
    assert.ok(app.loader.runningVersion("dd.ts") !== undefined);
});

test("a gallery module that writes its own data files can update (Opus round 4)", async () => {
    app ??= await openApp(scriptedModel(), dataDir);
    app.gallery.fetch = async (url: string) =>
        served.has(url) ? new Response(served.get(url)) : new Response("", { status: 404 });

    const publish = (version: number) =>
        served.set(
            INDEX,
            JSON.stringify({
                format: 1,
                extensions: [
                    entry(
                        "gd",
                        {
                            "gd.ts": `/** D. */\nexport default () => { (globalThis as any).gd = ${version}; };\n`,
                        },
                        String(version + 7).repeat(40),
                        `${version}.0.0`,
                    ),
                ],
            }),
        );

    publish(1);
    await app.gallery.install(
        "gd",
        (await app.gallery.listing(true)).entries.find((each) => each.name === "gd")!.pin,
    );
    await app.setExtensionEnabled(owner(app), "gd.ts", true);
    assert.equal((globalThis as { gd?: number }).gd, 1);

    // The module writes a log and a cache: no code, so no reason to hold its approved update.
    mkdirSync(join(dataDir, "extensions", "gd", "cache"), { recursive: true });
    writeFileSync(join(dataDir, "extensions", "gd", "cache.log"), "x");
    writeFileSync(join(dataDir, "extensions", "gd", "cache", "data.json"), "{}");
    publish(2);
    await app.gallery.listing(true);

    const preview = await app.gallery.updatePreview("gd");

    await app.gallery.update("gd", preview.to.pin, preview.enabled);
    assert.equal((globalThis as { gd?: number }).gd, 2, "the update runs");
    assert.equal(app.loader.held("gd.ts"), false);
});

test("a case variant of pocket.json added since the preview is not approved (Astra round 5)", async () => {
    app ??= await openApp(scriptedModel(), dataDir);
    app.gallery.fetch = async (url: string) =>
        served.has(url) ? new Response(served.get(url)) : new Response("", { status: 404 });

    const publish = (version: number) =>
        served.set(
            INDEX,
            JSON.stringify({
                format: 1,
                extensions: [
                    entry(
                        "gc",
                        {
                            "gc.ts": `/** C. */\nexport default () => { (globalThis as any).gc = ${version}; };\n`,
                        },
                        String(version + 2).repeat(40),
                        `${version}.0.0`,
                    ),
                ],
            }),
        );

    publish(1);
    await app.gallery.install(
        "gc",
        (await app.gallery.listing(true)).entries.find((each) => each.name === "gc")!.pin,
    );
    await app.setExtensionEnabled(owner(app), "gc.ts", true);
    publish(2);
    await app.gallery.listing(true);

    const preview = await app.gallery.updatePreview("gc");

    mkdirSync(join(dataDir, "extensions", "gc"), { recursive: true });
    writeFileSync(
        join(dataDir, "extensions", "gc", "Pocket.json"),
        JSON.stringify({
            name: "gc",
            api: 3,
            agent: { reads: { notes: ["title"] } },
            data: { tables: { notes: { version: 1, fields: { title: "str" } } } },
        }),
    );
    await app.gallery.update("gc", preview.to.pin, preview.enabled);
    assert.ok(
        !(app.config.approvedPowers("gc.ts") ?? []).some((power) => power.includes("notes.title")),
        "the read in the case variant is not approved",
    );
});
