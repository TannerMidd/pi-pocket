// The Gallery keeps its own 2 MiB cap. A declaration is not proof that the code is browser-only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { shareDraft } from "../src/server/gallery/share.ts";
import { createHandler } from "../src/server/http.ts";
import { cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";

const MiB = 1024 ** 2;
const wasm = "\0asm\x01\0\0\0";
const client = "export default () => {}; new Worker(new URL('./worker.js', import.meta.url));";
const server = (access: string) =>
    `/** A photo editor. */\nexport default (_,web)=>{web.client('photo',{access:'${access}'})}`;
const base = join(root, "data");

test("Gallery accepts checked browser code within 2 MiB but not misplaced Wasm, oversized server imports or misleading access", async (t) => {
    const app = await openApp(scriptedModel(), base);

    t.after(async () => {
        await app.close();
        cleanUp();
    });
    const files = {
        "photo.ts": server("owner"),
        "photo/index.js": client,
        "photo/worker.js": " ".repeat(2 * MiB - Buffer.byteLength(server("owner") + client + wasm)),
        "photo/math.wasm": wasm,
    };

    const offer = async (change = {}, access = "owner", id = "a") => {
        const contents: Record<string, string> = { ...files, ...change };
        const entry = {
            name: "photo",
            title: "Photo",
            description: "A photo editor.",
            version: "1.0.0",
            tags: [],
            author: { name: "Someone" },
            source: { repo: "someone/photo", commit: id.repeat(40) },
            files: Object.entries(contents).map(([name, text]) => ({
                name,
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
                routes: [],
                client: access,
                access,
            },
        };

        app.gallery.fetch = async (url) =>
            url.endsWith("/index.json")
                ? Response.json({ format: 1, extensions: [entry] })
                : new Response(contents[url.split(`/${entry.source.commit}/`)[1]!]);

        return app.gallery.listing(true);
    };

    const tryInstall = async (change = {}) => {
        const listing = await offer(change);

        assert.equal(listing.entries.length, 1, JSON.stringify(listing.hidden));

        return app.gallery.install("photo", listing.entries[0]!.pin);
    };

    const tooBig = await offer({ "photo/worker.js": files["photo/worker.js"] + " " });

    assert.deepEqual(tooBig.entries, []);
    assert.match(tooBig.hidden.invalid[0]!.problem, /2097152/);
    await assert.rejects(tryInstall({ "photo/math.wasm": "no" }), /invalid WebAssembly/);
    await assert.rejects(tryInstall({ "photo.ts": server("view") }), /browser access/);
    await assert.rejects(
        tryInstall({
            "photo.ts": "import './photo/worker.js';" + server("owner"),
            "photo/worker.js": " ".repeat(MiB),
        }),
        /imported by the server/,
    );
    await assert.rejects(
        tryInstall({ "photo.ts": "export default () => {};", "photo/worker.js": "" }),
        /web.client folder/,
    );
    assert.equal(existsSync(join(base, "extensions", "photo.ts")), false);
    const listing = await offer();
    const preview = await app.gallery.source("photo");

    assert.ok("browser" in preview && "pin" in preview);
    assert.equal(preview.pin, listing.entries[0]!.pin);
    assert.match(
        preview.browser.join(" "),
        /Browser: 2097\d+ bytes · WebAssembly · web workers.*owner only/,
    );
    await t.test(
        "the owner sees the verified files before Install and turn on",
        { skip: !findBrowser() },
        async (t) => {
            const http = createServer(
                createHandler({ app, listen: {}, restart: () => {} } as never),
            );
            const tabs = new Browsers({
                dataDir: join(root, "gallery-ui"),
                load: async () => undefined,
                save: () => {},
            });

            t.after(async () => {
                await tabs.closeAll({ final: true });
                http.closeAllConnections();
                http.close();
            });
            await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
            const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
            const id = await newSession(app);
            const tab = await tabs.open(1, {
                viewport: { width: 390, height: 844, mobile: true, scale: 1 },
            });
            const see = (condition: string) =>
                until(
                    async () => (await tab.evaluate(`Boolean(${condition})`)) === "true",
                    condition,
                    15000,
                );

            await tab.navigate(
                `${url}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
            );
            await see(
                `document.querySelector('.composer textarea') && (await import('/store.js')).viewSynced(${id})`,
            );
            await tab.evaluate(
                `(await import('/store.js')).openSheet({type:'gallery-entry', id:'photo'})`,
            );
            const button = `[...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Install and turn on')`;

            await see(button);
            await tab.evaluate(`${button}.click()`);
            await see(
                `document.querySelector('.ext-dialog')?.innerText.includes('WebAssembly · web workers')`,
            );
            await see(
                `document.querySelector('.ext-dialog')?.innerText.includes('Browser access: owner only')`,
            );
            assert.equal(existsSync(join(base, "extensions", "photo.ts")), false);
        },
    );
    const installed = await tryInstall();

    assert.ok("enabled" in installed && !installed.enabled);
    const local = await app.gallery.source("photo");

    assert.ok("browser" in local);
    assert.deepEqual(local.browser, preview.browser);
    const next = await offer({ "photo.ts": server("view") }, "view", "b");
    const update = await app.gallery.updatePreview("photo");

    assert.ok("browser" in update);
    assert.match(update.browser.join(" "), /access expands .*viewers/);
    await app.gallery.update("photo", next.entries[0]!.pin, false);
    assert.ok(existsSync(join(base, "extensions", "photo", "math.wasm")));

    const author = join(root, "author");

    mkdirSync(join(author, "photo"), { recursive: true });

    for (const [name, content] of Object.entries(files)) {
        writeFileSync(join(author, name), content);
    }

    const draft = await shareDraft({
        root: author,
        module: app.loader.list().find((item) => item.file === "photo.ts")!,
        owner: "Author",
        repoUrl: null,
        packages: new Set(),
        version: "1.0.0",
    });

    assert.deepEqual(draft.problems, []);
    assert.equal(draft.entry.declares.client, "owner");
});
