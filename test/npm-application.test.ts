/** The same packed graph feeds author checks, approval and the staged loader. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { browserSummary } from "../src/server/browser-review.ts";
import { checkNpmArchive, receipt } from "../src/server/npm-package.ts";
import { tar } from "./npm-tar.ts";

const server = `import { format } from './studio.mjs'; export default (_,web)=>web.client('studio');`;
const application = { browser: "application", server: "bundle", bundled: { formatter: "1.2.0" } };
const pack = (extra = {}, options = {}) =>
    tar({
        "studio.ts": server,
        "studio.mjs": `import { format } from 'node:util'; export { format };`,
        "studio/index.js": `export default () => new Worker(new URL('./workers/go.js',import.meta.url),{type:'module'});`,
        "studio/workers/go.js": `import('../chunks/math.js');`,
        "studio/chunks/math.js": "export const add = (a,b)=>a+b;",
        ...extra,
        "package.json": JSON.stringify({
            name: "@studio/app",
            version: "1.0.0",
            dependencies: { formatter: "^1.0.0" },
            piPocket: { module: "studio", api: 2, ...application, ...options },
        }),
    });

test("application budget follows declared browser assets, not server imports or unused registrations", async () => {
    const asset = Buffer.alloc(1024 * 1024);
    const assets = { "studio/f.woff2": asset };
    const many = Object.fromEntries(
        Array.from({ length: 52 }, (_, i) => [`studio/page${i}.ts`, "export {}"]),
    );

    await assert.rejects(checkNpmArchive(pack(many)), /application budget.*50 files/);
    const checked = await checkNpmArchive(pack(assets));
    const lines = browserSummary(checked.browser, undefined, false).join(" ");

    assert.match(lines, /Server ESM bundle.*application tier.*workers/);
    assert.match(checked.provided.join(" "), /formatter@1\.2\.0/);
    assert.deepEqual(receipt(Buffer.from(JSON.stringify(checked.entry))), checked.entry);
    await assert.rejects(checkNpmArchive(pack(assets, { browser: "large" })), /524288 bytes/);
    await assert.rejects(
        checkNpmArchive(
            pack({
                ...assets,
                "studio.ts": `new URL('./studio/f.woff2',import.meta.url);${server}`,
            }),
        ),
        /imported by the server/,
    );
    await assert.rejects(
        checkNpmArchive(
            pack({
                ...assets,
                "studio.ts": `import {format} from './studio.mjs'; export default () => format('ok');`,
            }),
        ),
        /web.client/,
    );
});

test("workers cannot use the page import map in any tier, even through lazy imports", async () => {
    for (const browser of [undefined, "large", "application"]) {
        const page = `import { h } from 'preact'; export default () => new Worker(new URL('./workers/go.js', import.meta.url), {type:'module'});`;
        const files = { "studio/index.js": page, "studio.mjs": `export {format} from 'util';` };

        await checkNpmArchive(pack(files, { browser }));
        await assert.rejects(
            checkNpmArchive(
                pack(
                    { ...files, "studio/chunks/math.js": `export { h } from 'preact';` },
                    { browser },
                ),
            ),
            /workers cannot use the page import map/,
        );
    }
});

test("declaring bundled libraries cannot make a host-local package, ambiguous sibling or browser entry eligible", async () => {
    await assert.rejects(
        checkNpmArchive(pack({}, { bundled: { formatter: "2.0.0" } })),
        /must satisfy/,
    );
    await assert.rejects(
        checkNpmArchive(pack({ "studio.ts": `import 'formatter';${server}` })),
        /outside its drop-in/,
    );
    await assert.rejects(
        checkNpmArchive(pack({ "studio.mjs": `export { format } from 'formatter';` })),
        /Node.js built-ins/,
    );
    await assert.rejects(
        checkNpmArchive(pack({ "studio.mjs": `import 'node:not-a-builtin';` })),
        /Node.js built-ins/,
    );
    await assert.rejects(
        checkNpmArchive(pack({ "studio.mjs": `export const format = require('util').format;` })),
        /without require/,
    );
    await assert.rejects(
        checkNpmArchive(pack({ "studio.mjs": `export const format = require('formatter');` })),
        /without require/,
    );
    await assert.rejects(checkNpmArchive(pack({ "studio.js": "" })), /only server bundle sibling/);
    await assert.rejects(
        checkNpmArchive(pack({ "studio.mjs": " ".repeat(512 * 1024 + 1) })),
        /imported by the server/,
    );
    await assert.rejects(
        checkNpmArchive(
            pack({ "studio.ts": server.replace("client('studio')", "client('studio.mjs')") }),
        ),
        /use web.client/,
    );
    await assert.rejects(
        checkNpmArchive(pack({ "studio.ts": "export default () => {}" })),
        /static import/,
    );
});
