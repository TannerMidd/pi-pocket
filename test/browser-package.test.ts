// Checks run on the actual archive, with no Node imports or WebAssembly instantiation from it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync, gunzipSync } from "node:zlib";
import { checkNpmArchive } from "../src/server/npm-package.ts";
import { tar } from "./npm-tar.ts";

const MiB = 1024 ** 2;
const header = Buffer.from("0061736d01000000", "hex");
const server = `export default (_, web) => { web.client('scope'); };`;
const index = `export default () => {};`;
const large = { browser: "large" };
const manifest = (fields = {}) =>
    JSON.stringify({
        name: "scope",
        version: "1.0.0",
        piPocket: { module: "scope", api: 2, ...fields },
    });
const pack = (files = {}, fields = {}) =>
    tar({
        "scope.ts": server,
        "scope/index.js": index,
        ...files,
        "package.json": manifest(fields),
    });
const check = (files = {}, fields = {}) => checkNpmArchive(pack(files, fields));

// One custom section with an empty name and a 4-byte ULEB length. No executable code.
function wasm(size: number) {
    const section = size - header.length - 5;

    return Buffer.concat([
        header,
        Buffer.from([
            0,
            128 | (section & 127),
            128 | ((section >> 7) & 127),
            128 | ((section >> 14) & 127),
            section >> 21,
            0,
        ]),
        Buffer.alloc(section - 1),
    ]);
}

test("only opted-in browser code gets the large budget, to the byte, including tar padding", async () => {
    const assets = {
        "scope/code.wasm": wasm(4 * MiB),
        "scope/chunk.js": " ".repeat(4 * MiB - Buffer.byteLength(server + index)),
    };
    const checked = await check(assets, large);

    assert.equal(checked.browser.bytes, 8 * MiB - Buffer.byteLength(server));
    assert.ok(checked.browser.wasm && checked.browser.large);
    await assert.rejects(check(assets), /expanded npm archive exceeds 4194304.*piPocket.browser/);
    await assert.rejects(
        check({ "scope/chunk.js": " ".repeat(2 * MiB) }),
        /2097152.*piPocket.browser/,
    );
    await assert.rejects(check({ ...assets, "scope/a.css": " " }, large), /8388609.*8388608/);
    await assert.rejects(
        check({ "scope/chunk.js": " ".repeat(4 * MiB + 1) }, large),
        /4194304 bytes per file/,
    );
    await assert.rejects(
        check({ "scope/code.wasm": wasm(4 * MiB + 1) }, large),
        /4194304 bytes per file/,
    );
    await assert.rejects(check({}, { browser: "huge" }), /piPocket.browser/);
    const expanded = gunzipSync(pack({}, large));
    const atLimit = Buffer.concat([expanded, Buffer.alloc(16 * MiB - expanded.byteLength)]);

    await checkNpmArchive(gzipSync(atLimit));
    await assert.rejects(
        checkNpmArchive(gzipSync(Buffer.concat([atLimit, Buffer.alloc(1)]))),
        /expanded npm archive exceeds 16777216/,
    );
});

test("the large opt-in cannot promote server code, assets, or an unused client declaration", async () => {
    const over = " ".repeat(512 * 1024 + 1);

    for (const name of ["scope.ts", "scope/file.ts", "scope/font.woff2", "scope/style.css"]) {
        await assert.rejects(check({ [name]: over }, large), /524288 bytes/);
    }

    await assert.rejects(
        check(
            {
                "scope.ts": `import './scope/file.ts'; ${server}`,
                "scope/file.ts": `export * from './chunk.js'`,
                "scope/chunk.js": over,
            },
            large,
        ),
        /imported by the server/,
    );
    await assert.rejects(
        check(
            {
                "scope.ts": "export default () => {}",
                "scope/file.ts": server,
                "scope/chunk.js": over,
            },
            large,
        ),
        /web.client/,
    );
    await assert.rejects(
        check(
            {
                "scope.ts": `require /* helper */ ('./scope/chunk'); ${server}`,
                "scope/chunk.js": over,
            },
            large,
        ),
        /imported by the server/,
    );
    const files = Object.fromEntries(
        Array.from({ length: 4 }, (_, i) => [`scope/${i}.ts`, over.slice(1)]),
    );

    await assert.rejects(check(files, large), /extra browser budget/);
});

test("a real client folder owns its chunks, CSS, fonts, workers and WebAssembly", async () => {
    const files = {
        "scope/index.js": `${index} import './assets/a.mjs'; new Worker(new URL('./worker.js', import.meta.url));`,
        "scope/worker.js": `fetch(new URL('./image.wasm', import.meta.url));`,
        "scope/assets/a.mjs": `export const a = 1;`,
        "scope/image.wasm": header,
        "scope/index.css": `@font-face {font-family:test;src:url('./assets/test.woff2') format('woff2')}`,
        "scope/assets/test.woff2": Buffer.from("wOF2"),
    };
    const result = await check(files);

    assert.ok(result.browser.wasm && result.browser.workers && !result.browser.large);
    assert.equal(
        result.browser.bytes,
        Object.values(files).reduce((sum, file) => sum + Buffer.byteLength(file), 0),
    );
    await assert.rejects(
        check({ ...files, "scope/index.css": "p{background:url(../lost.png)}" }),
        /browser folder/,
    );
    await assert.rejects(
        check({ ...files, "scope/index.css": "p{background:url(./lost.png)}" }),
        /browser folder/,
    );
    await assert.rejects(check({ "scope.wasm": header }), /Cannot install/);
    await assert.rejects(
        check({
            "scope.ts": `export default (_,web)=>web.client('scope.js')`,
            "scope.js": index,
            "scope/hidden.wasm": header,
        }),
        /web.client folder/,
    );
    await assert.rejects(
        check({ ...files, "scope.ts": `import './scope/image.wasm'; ${server}` }),
        /imported by the server/,
    );

    await assert.rejects(
        check({
            ...files,
            "scope.ts": `new URL('./scope/image.wasm', import.meta.url); ${server}`,
        }),
        /imported by the server/,
    );
    await assert.rejects(
        check({
            ...files,
            "scope.ts": `import './scope/worker.js'; ${server}`,
        }),
        /imported by the server/,
    );
    const guessed = await check({
        "scope.ts": "export default (_,web)=>web.client('scope', { ...options });",
        "scope/index.js": `${index} const make = globalThis.Worker, compile = WebAssembly.compile`,
    });

    assert.equal(guessed.browser.client, "unknown");
    assert.ok(guessed.browser.workers && guessed.browser.wasm);

    for (const corrupt of [
        Buffer.alloc(0),
        header.subarray(0, 7),
        Buffer.from("0061736d02000000", "hex"),
        Buffer.concat([header, Buffer.from([255])]),
    ]) {
        await assert.rejects(check({ "scope/image.wasm": corrupt }), /invalid WebAssembly/);
    }
});
