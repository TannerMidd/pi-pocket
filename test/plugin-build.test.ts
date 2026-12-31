/** No downloads: set PI_POCKET_TEST_ESBUILD to an installed esbuild package directory for the real builds. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { checkNpmArchive } from "../src/server/npm-package.ts";

const source = join(import.meta.dirname, "..");
const cli = join(source, "bin/pi-pocket.js");
const root = mkdtempSync(join(tmpdir(), "pb-"));
const temp = join(root, "t");
const home = join(root, "home");
const untouched = join(root, "data");
const esbuild = process.env.PI_POCKET_TEST_ESBUILD || join(source, "node_modules/esbuild");
const skip =
    !process.env.PI_POCKET_TEST_ESBUILD &&
    !existsSync(esbuild) &&
    "set PI_POCKET_TEST_ESBUILD to a local esbuild package";

mkdirSync(temp);
mkdirSync(home);
after(() => rmSync(root, { recursive: true, force: true }));

function run(exit: number, ...args: string[]) {
    const result = spawnSync(process.execPath, [cli, "plugin", ...args], {
        cwd: root,
        encoding: "utf8",
        env: {
            ...process.env,
            PATH: join(source, "node_modules/.bin") + delimiter + process.env.PATH,
            HOME: home,
            USERPROFILE: home,
            TMPDIR: temp,
            TEMP: temp,
            TMP: temp,
            PI_POCKET_DIR: untouched,
        },
        timeout: 90000,
    });
    const output = result.stdout + result.stderr;

    assert.ifError(result.error);
    assert.equal(result.status, exit, output);
    assert.deepEqual(readdirSync(temp), []);
    assert.ok(!existsSync(untouched));

    return output;
}

function linkBuilder(folder: string) {
    const modules = join(folder, "node_modules");

    mkdirSync(modules);
    symlinkSync(realpathSync(esbuild), join(modules, "esbuild"), "junction");
}

test("build requires a declared npm client and project-local esbuild; check never loads it", () => {
    const folder = join(root, "missing");
    const client = join(folder, "missing");
    const marker = join(root, "ran");
    const trap = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'bad')`;
    const parent = join(root, "node_modules/esbuild");

    mkdirSync(parent, { recursive: true });
    writeFileSync(join(parent, "index.js"), trap);
    run(2, "new", "missing", "--bundle");
    run(0, "new", "missing", "--npm", "@example/missing", "--bundle");
    const file = join(folder, "package.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));

    assert.ok(manifest.devDependencies.esbuild);
    assert.match(run(1, "build", folder), /install .*esbuild/);
    assert.ok(!existsSync(client));
    writeFileSync(file, JSON.stringify({ ...manifest, files: ["missing.ts"] }));
    assert.match(run(1, "build", folder), /Declare .*missing\//);
    writeFileSync(file, JSON.stringify({ ...manifest, piPocket: { module: "../outside" } }));
    assert.match(run(1, "build", folder), /non-reserved/);
    writeFileSync(file, JSON.stringify(manifest));
    const server = join(folder, "missing.ts");
    const original = readFileSync(server, "utf8");

    writeFileSync(server, `// web.client("missing")\nexport default () => {};`);
    assert.match(run(1, "build", folder), /web\.client/);
    writeFileSync(server, original);
    mkdirSync(client);
    writeFileSync(join(client, "index.js"), "export default () => {};");
    mkdirSync(join(folder, "node_modules"));
    symlinkSync(parent, join(folder, "node_modules/esbuild"), "junction");
    writeFileSync(join(folder, "esbuild.config.cjs"), trap);
    run(0, "check", folder);
    assert.ok(!existsSync(marker));
});

test(
    "a linked project parent keeps canonical inputs local but cannot admit escaped sources",
    { skip },
    () => {
        const base = join(root, "projects");
        const alias = join(root, "linked");
        const folder = join(alias, "mixed");
        const entry = join(folder, "src/client.js");

        mkdirSync(base);
        symlinkSync(realpathSync(base), alias, "junction");
        run(0, "new", folder, "--bundle", "--npm", "@example/mixed");
        linkBuilder(folder);
        const source = join(realpathSync(folder), "src/value.js");

        // Force esbuild to report a canonical path even on hosts where tmpdir() has no link.
        writeFileSync(source, "export default 42;");
        writeFileSync(entry, `export {default} from ${JSON.stringify(source)};`);
        run(0, "build", folder, "--lock");
        run(0, "build", realpathSync(folder), "--locked");

        const outside = join(root, "outside");

        mkdirSync(outside);
        writeFileSync(join(outside, "value.js"), "export default 99;");
        symlinkSync(realpathSync(outside), join(folder, "src/link"), "junction");
        writeFileSync(entry, `export {default} from './link/value.js';`);
        assert.match(
            run(1, "build", folder),
            /keep source files inside the project|Bundle only project files/,
        );
    },
);

test(
    "real esbuild preserves host imports and packs only the last good client",
    { skip },
    async () => {
        const folder = join(root, "bundle");
        const out = join(folder, "bundle");
        const src = join(folder, "src");
        const entry = join(src, "client.js");

        run(0, "new", folder, "--bundle", "--npm", "@example/bundle");
        linkBuilder(folder);
        const manifest = join(folder, "package.json");
        const project = JSON.parse(readFileSync(manifest, "utf8"));
        const trap = `node -e "require('node:fs').writeFileSync('ran','bad')"`;

        project.scripts = { build: trap, prepare: trap, prepack: trap, install: trap };
        writeFileSync(manifest, JSON.stringify(project));
        writeFileSync(join(folder, "esbuild.config.mjs"), `throw Error("never load this")`);
        const starter = readFileSync(entry, "utf8");
        const client = `${starter}
        import './font.css';
        export {h} from 'preact'; export {useState} from 'preact/hooks';
        export const lazy = () => import('./lazy.ts');`;

        writeFileSync(entry, client);
        writeFileSync(
            join(src, "font.css"),
            `@import url('/vendor/katex.css');@font-face{font-family:test;src:url('./type.woff2')}`,
        );
        const font = readFileSync(
            join(source, "node_modules/katex/dist/fonts/KaTeX_Main-Regular.woff2"),
        );

        writeFileSync(join(src, "type.woff2"), font);
        writeFileSync(join(src, "lazy.ts"), `export const text: string = 'initial';`);
        run(0, "build", folder);
        const chunk = () => readdirSync(out).find((file) => file.startsWith("chunk-"));
        const first = chunk();

        assert.ok(first);
        writeFileSync(join(src, "lazy.ts"), `export const text: string = 'second';`);
        run(0, "build", folder);
        assert.ok(chunk() && !existsSync(join(out, first)));
        const index = join(out, "index.js");
        const good = readFileSync(index, "utf8");
        const asset = readdirSync(out).find((file) => file.endsWith(".woff2"));

        const css = readFileSync(join(out, "index.css"), "utf8");

        assert.ok(asset && css.includes(asset));
        assert.match(css, /\/vendor\/katex\.css/);
        assert.deepEqual(readFileSync(join(out, asset)), font);
        assert.match(good, /"preact"/);
        assert.match(good, /"preact\/hooks"/);
        assert.ok(good.includes(`./${chunk()}`));
        assert.equal(readFileSync(entry, "utf8"), client);
        writeFileSync(entry, `import "preact/not-supplied";\n${client}`);
        assert.match(run(1, "build", folder), /preact\/not-supplied/);
        writeFileSync(entry, `import "https://example.invalid/lib.js";\n${client}`);
        assert.match(run(1, "build", folder), /example\.invalid/);
        writeFileSync(entry, `export default (module) => import(module)`);
        assert.match(run(1, "build", folder), /import/);
        assert.equal(readFileSync(index, "utf8"), good);
        writeFileSync(entry, client);
        writeFileSync(index, good + "// manual edit");
        assert.match(run(1, "build", folder), /Move your files/);
        assert.equal(readFileSync(index, "utf8"), good + "// manual edit");
        writeFileSync(index, good);
        renameSync(out, join(folder, "saved"));
        symlinkSync(src, out, "junction");
        assert.match(run(1, "build", folder), /Move your files/);
        assert.ok(!existsSync(join(src, "index.js")));
        renameSync(out, join(folder, "link"));
        renameSync(join(folder, "saved"), out);
        renameSync(join(folder, "node_modules"), join(folder, "unused"));
        run(0, "test", folder, "--pack", "bundle.tgz");
        const { files } = await checkNpmArchive(readFileSync(join(root, "bundle.tgz")));

        assert.deepEqual(
            [...files.keys()].sort(),
            ["bundle.ts", ...readdirSync(out).map((s) => `bundle/${s}`)].sort(),
        );
        assert.equal(files.get("bundle/index.js")?.toString(), good);
        assert.ok(!existsSync(join(folder, "ran")));
    },
);

test(
    "one optional worker shares the build stamp but cannot rely on the page import map",
    { skip },
    () => {
        const folder = join(root, "compute");
        const out = join(folder, "compute");
        const src = join(folder, "src");
        const worker = join(src, "worker.ts");
        const built = join(out, "worker.js");
        const client = join(src, "client.js");

        run(0, "new", folder, "--bundle", "--npm", "@example/compute");
        linkBuilder(folder);
        const original = readFileSync(client, "utf8");

        writeFileSync(
            client,
            `${original}
        export { h } from "preact";
        export const start = () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" });`,
        );
        const math = join(src, "math.ts");
        const extra = join(src, "worker.js");

        mkdirSync(worker);
        assert.match(run(1, "build", folder), /at most one regular worker/);
        renameSync(worker, join(src, "not-an-entry"));
        writeFileSync(
            worker,
            `self.onmessage = async () => postMessage((await import("./math")).answer);`,
        );
        writeFileSync(math, `export const answer: number = 42;`);
        writeFileSync(extra, "");
        assert.match(run(1, "build", folder), /at most one regular worker/);
        rmSync(extra);
        run(0, "build", folder);
        const good = readFileSync(built, "utf8");
        const chunk = readdirSync(out).find((file) => file.startsWith("chunk-"));

        assert.ok(chunk && good.includes(`./${chunk}`));
        assert.match(readFileSync(join(out, "index.js"), "utf8"), /"preact"/);
        writeFileSync(math, `export { h as answer } from "preact";`);
        assert.match(run(1, "build", folder), /worker.*import map.*preact/);
        assert.equal(readFileSync(built, "utf8"), good);
        writeFileSync(worker, `import "./extra.css";`);
        writeFileSync(join(src, "extra.css"), `body { margin: 0; }`);
        assert.match(run(1, "build", folder), /Import CSS from src\/client/);
        rmSync(worker);
        writeFileSync(built, "// manual edit");
        assert.match(run(1, "build", folder), /Move your files/);
        writeFileSync(built, good);
        run(0, "build", folder);
        assert.ok(!existsSync(built) && !existsSync(join(out, chunk)));
        assert.match(run(1, "check", folder), /worker\.js|not one of its own files/);
    },
);

test(
    "Chromium runs a packed module worker with Photon's lazy JS chunk and package-relative Wasm",
    {
        skip: skip || (!findBrowser() && "no Chromium-based browser"),
    },
    async () => {
        const folder = join(root, "color-pair");
        const scope = join(folder, "node_modules/@silvia-odwyer");
        const photon = realpathSync(join(source, "node_modules/@silvia-odwyer/photon"));

        cpSync(join(source, "docs/extensions/npm/color-pair"), folder, { recursive: true });
        linkBuilder(folder);
        mkdirSync(scope);
        symlinkSync(photon, join(scope, "photon"), "junction");
        const manifest = join(folder, "package.json");
        const project = JSON.parse(readFileSync(manifest, "utf8"));

        project.piPocket.browser = "large";
        writeFileSync(manifest, JSON.stringify(project));
        run(0, "build", folder);
        assert.equal(readFileSync(manifest, "utf8"), JSON.stringify(project));
        const output = run(0, "test", folder, "--browser", "--pack", "pair.tgz");

        assert.match(output, /TypeScript passed[\s\S]*Browser actions passed/);
        const {
            files,
            manifest: packed,
            browser,
        } = await checkNpmArchive(readFileSync(join(root, "pair.tgz")));

        assert.deepEqual(packed.piPocket, project.piPocket);
        assert.equal(browser.workers, true);
        assert.equal(browser.wasm, true);
        assert.equal(browser.client, "owner");
        assert.match(
            files.get("color-pair/index.js")!.toString(),
            /new Worker\(new URL\("\.\/worker\.js",import\.meta\.url\)/,
        );
        assert.match(files.get("color-pair/worker.js")!.toString(), /import\("\.\/chunk-/);
        const wasm = [...files.keys()].find((file) => file.endsWith(".wasm"));

        assert.ok(wasm);
        assert.deepEqual(files.get(wasm), readFileSync(join(photon, "photon_rs_bg.wasm")));
        assert.ok(files.has("color-pair/index.css"));
    },
);
