// The package can change between requests. Only the exact preview the owner saw can go live.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { writeRunning } from "../src/launcher/desktop.ts";
import { createHandler } from "../src/server/http.ts";
import { applyNpm, npmDetails, npmSource, prepareNpm } from "../src/server/npm-extensions.ts";
import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import { tar } from "./npm-tar.ts";

const name = "paint";
const data = join(root, "data");
const file = (path: string) => join(data, "extensions", path);
const wasm = Buffer.from("0061736d01000000", "hex");

function release(version: string, access: string, content = "1", hidden = "") {
    const tarball = `https://registry.npmjs.org/paint/-/paint-${version}.tgz`;
    const large = version !== "1.0.0";
    const packed = tar({
        "package.json": JSON.stringify({
            name,
            version,
            piPocket: { module: name, api: 2, ...(large && { browser: "large" }) },
        }),
        "paint.ts": `export default (_,web) => {
            web.client('paint', { access: '${access}' });
            web.route('GET', 'data', () => ({}), { access: '${access}' });
            ${hidden}
        }`,
        "paint/index.js": `export default () => {}; new Worker(new URL('./worker.js', import.meta.url));`,
        "paint/worker.js": `export default ${content}`.padEnd(large ? 2 * 1024 * 1024 : 20),
        "paint/work.wasm": wasm,
    });
    const integrity = `sha512-${createHash("sha512").update(packed).digest("base64")}`;

    return async (url: string) => {
        if (url === tarball) {
            return new Response(new Uint8Array(packed));
        }

        assert.equal(url, "https://registry.npmjs.org/paint/latest");

        return Response.json({ name, version, dist: { tarball, integrity } });
    };
}

test("terminal and chat previews bind size, workers, Wasm and access to the staged bytes; Undo restores the receipt", async (t) => {
    const app = await openApp(scriptedModel(), data);
    const server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));

    t.after(async () => {
        server.closeAllConnections();
        server.close();
        await app.close();
        cleanUp();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const guest = app.config.addUser("Guest", "guest").token;
    const get = (path: string, token = app.config.ownerToken) =>
        fetch(new URL(path, base), { headers: { authorization: `Bearer ${token}` } });
    const page = await get("/");
    const policy = page.headers.get("content-security-policy")!;

    assert.match(policy, /script-src 'self' 'wasm-unsafe-eval'/);
    assert.match(policy, /worker-src 'self'/);
    assert.doesNotMatch(policy, /'unsafe-eval'/);
    writeRunning(data, { pid: process.pid, url: base, desktop: false, version: 1 });
    app.gallery.fetch = release("1.0.0", "owner");
    const first = await prepareNpm(app, "install", name);

    assert.match(first.preview.summary, /Browser: \d+ bytes · WebAssembly · web workers/);
    assert.match(first.preview.summary, /Browser access: owner only/);
    await applyNpm(app, owner(app), first, first.preview.digest);
    const receipt = readFileSync(file("paint.npm.json"));
    const live = () => app.webs.clients(owner(app)).find((client) => client.module === name)!.url;
    const asset = (url: string) => url.replace("index.js", "work.wasm");

    assert.equal((await get(asset(live()), guest)).status, 404);
    app.gallery.fetch = release("1.1.0", "view");
    const next = await prepareNpm(app, "update", name);
    const { stdout } = await promisify(execFile)(
        process.execPath,
        ["bin/pi-pocket.js", "plugin", "update", name, "--preview"],
        { env: { ...process.env, PI_POCKET_DIR: data } },
    );

    assert.ok(stdout.includes(next.preview.summary), stdout);
    assert.match(stdout, /Browser: 2097\d+ bytes · large tier .*WebAssembly · web workers/);
    assert.match(stdout, /Browser access expands from owner only to owner, guests and viewers/);
    assert.match(stdout, /Route access expands: owner, guests and viewers/);
    app.gallery.fetch = release("1.1.0", "view", "2");
    const changed = await prepareNpm(app, "update", name);

    assert.equal(changed.preview.summary, next.preview.summary);
    await assert.rejects(applyNpm(app, owner(app), changed, next.preview.digest), /changed/);
    assert.deepEqual(readFileSync(file("paint.npm.json")), receipt);

    // An aliased call cannot publish a wider route than the one the owner saw.
    app.gallery.fetch = release(
        "1.1.0",
        "owner",
        "2",
        `const add = web.route; add('GET','other',()=>({}),{access:'view'});`,
    );
    const hidden = await prepareNpm(app, "update", name);

    await assert.rejects(
        applyNpm(app, owner(app), hidden, hidden.preview.digest),
        /outside its preview/,
    );
    assert.deepEqual(readFileSync(file("paint.npm.json")), receipt);
    app.gallery.fetch = release("1.1.0", "view", "2");
    let tried = false;

    await applyNpm(app, owner(app), changed, changed.preview.digest, {
        still: () => {},
        published: () => {},
        attempt: async ({ url }) => {
            const response = await get(asset(url));

            assert.equal(response.headers.get("content-type"), "application/wasm");
            assert.equal(response.headers.get("cache-control"), "private, no-store");
            assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
            assert.deepEqual(Buffer.from(await response.arrayBuffer()), wasm);
            assert.equal((await get(asset(url), guest)).status, 404);
            assert.deepEqual(readFileSync(file("paint.npm.json")), receipt);
            tried = true;
        },
    });
    assert.ok(tried);
    const published = asset(live());

    assert.equal((await get(published, guest)).status, 200);
    assert.notDeepEqual(readFileSync(file("paint.npm.json")), receipt);
    await app.loader.applyStaged("paint.ts", { undo: true, still: () => {} });
    assert.deepEqual(readFileSync(file("paint.npm.json")), receipt);
    assert.ok(existsSync(file("paint/work.wasm")));
    assert.equal((await get(published)).status, 404);
    assert.equal((await get(asset(live()), guest)).status, 404);
    assert.equal((await get(asset(live()))).headers.get("content-type"), "application/wasm");
    await app.setExtensionEnabled(owner(app), "paint.ts", false);
    const review = npmDetails(app).get("paint.ts")!.browserReview!;

    assert.match(review, /WebAssembly · web workers.*Browser access: owner only/);
    assert.ok(npmSource(file(""), "paint.ts")!.includes(review));
});
