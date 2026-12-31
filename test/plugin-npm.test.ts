/** The npm CLI path, with no registry, project install, lifecycle scripts or live Pi Pocket. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { checkNpmCode } from "../src/server/npm-code.ts";
import { npmPackage, packageSpec, receipt } from "../src/server/npm-package.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "npm-author-")));
const temp = join(root, "tmp");
const home = join(root, "home");
const untouched = join(root, "not-the-trial");
const source = join(import.meta.dirname, "..");
const installed = join(root, "node_modules", "pi-pocket");
const cli = join(installed, "bin", "pi-pocket.js");

mkdirSync(temp);
mkdirSync(home);
after(() => rmSync(root, { recursive: true, force: true }));

// Only production dependencies are visible to the installed package. tsc is an author's tool on PATH.
for (const file of ["bin", "package.json", "src", "types", "web", "docs"]) {
    cpSync(join(source, file), join(installed, file), { recursive: true });
}

const { dependencies } = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));

for (const name of Object.keys(dependencies)) {
    const folder = join(installed, "node_modules", name);

    mkdirSync(join(folder, ".."), { recursive: true });
    symlinkSync(realpathSync(join(source, "node_modules", name)), folder, "junction");
}

function run(code: number, ...args: string[]) {
    const result = spawnSync(process.execPath, [cli, "plugin", ...args], {
        cwd: root,
        encoding: "utf8",
        env: {
            ...process.env,
            PATH: join(source, "node_modules", ".bin") + delimiter + process.env.PATH,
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
    assert.equal(result.status, code, output);
    assert.deepEqual(readdirSync(temp), [], "no trial data or compiler inputs left");
    assert.ok(!existsSync(untouched));

    return output;
}

/** Offer the exact tested tarball as registry bytes, never a hand-selected subset of the source tree. */
async function preview(archive: string, name: string) {
    const bytes = readFileSync(join(root, archive));
    const tarball = `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-1.0.0.tgz`;
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    const meta = { name, version: "1.0.0", dist: { tarball, integrity } };

    return npmPackage(async (url) => {
        if (url === tarball) {
            return new Response(new Uint8Array(bytes));
        }

        assert.equal(url, `https://registry.npmjs.org/${name.replace("/", "%2f")}/latest`);

        return Response.json(meta);
    }, packageSpec(name));
}

test("scaffold, type-check, run and pack an npm browser extension without installing or building it", async () => {
    const folder = join(root, "my-title");
    const path = join(folder, "package.json");
    const packageName = "@orchard/my-title";

    assert.ok(!existsSync(join(installed, "node_modules", "typescript")));
    run(1, "new", "my-title", "--npm", "invalid@1.0.0");
    run(0, "new", "my-title", "--npm", packageName);
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    const marker = join(root, "script-ran");
    const script = `node -e "require('fs').writeFileSync('${marker.replaceAll("\\", "/")}', 'bad')"`;

    manifest.scripts = { prepack: script, prepare: script, postpack: script, install: script };
    manifest.devDependencies = { "build-only-library": "1.0.0" };
    writeFileSync(path, JSON.stringify(manifest));
    assert.match(run(0, "check", "my-title"), /TypeScript passed/);
    const client = join(folder, "my-title.js");
    const bundle = `var v=2;function setup(p){p.launcher({id:'latest',label:'Title',run:()=>p.notify('info','Title')})}export{v as pocketApi,setup as default};`;

    writeFileSync(
        client,
        `// @ts-check\n/** @type {number} */\nconst wrong = 'text';\nexport default () => wrong;`,
    );
    assert.match(run(1, "check", "my-title"), /my-title.js.*TS2322/);
    writeFileSync(client, bundle);
    assert.match(run(0, "test", "my-title", "--pack", "release.tgz"), /plugin.test.mjs passed/);
    const { files } = await preview("release.tgz", packageName);

    assert.equal(files.get("my-title.js")?.toString(), bundle);
    assert.deepEqual([...files.keys()].sort(), ["my-title.js", "my-title.npm.json", "my-title.ts"]);
    assert.equal(receipt(files.get("my-title.npm.json")!).name, packageName);
    assert.ok(!existsSync(join(folder, "node_modules")) && !existsSync(marker));

    writeFileSync(path, JSON.stringify({ ...manifest, dependencies: manifest.devDependencies }));
    assert.match(run(1, "check", "my-title"), /does not supply the library build-only-library/);
    writeFileSync(path, JSON.stringify({ ...manifest, files: ["my-title.ts"] }));
    assert.match(run(1, "check", "my-title"), /my-title.js/);
    writeFileSync(
        path,
        JSON.stringify({ ...manifest, piPocket: { ...manifest.piPocket, extra: true } }),
    );
    assert.match(run(1, "check", "my-title"), /piPocket fields/);
    writeFileSync(path, JSON.stringify(manifest));
    writeFileSync(client, `import"missing-library";${bundle}`);
    assert.match(run(1, "check", "my-title"), /outside its drop-in/);
    assert.ok(!existsSync(marker));
});

test("use the table's packed public contract and both live services; reject incompatible use before setup", async () => {
    cpSync(join(source, "docs/extensions/npm"), join(root, "pair"), { recursive: true });
    const chart = join(root, "pair/chart");
    const table = join(root, "pair/table");
    const module = join(chart, "fruit-chart.ts");
    const original = readFileSync(module, "utf8");

    assert.match(run(1, "check", chart), /@orchard\/table/);
    assert.match(run(0, "test", chart, table, "--pack", "chart.tgz"), /plugin.test.mjs passed/);
    const { entry } = await preview("chart.tgz", "@terrace/chart");

    assert.deepEqual(entry.requires["@orchard/table"], {
        version: "^1.0.0",
        contract: { capability: "fruit-table", version: "^1.0.0" },
    });
    writeFileSync(
        module,
        original + `\ndeclare const bad: import("@orchard/table/contract").Table; bad.counts(42);`,
    );
    assert.match(run(1, "test", chart, table, "--pack", "bad.tgz"), /TS2345.*WebRequest/);
    assert.ok(!existsSync(join(root, "bad.tgz")));
    writeFileSync(module, original);
    const path = join(table, "package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));

    manifest.piPocket.contract.version = "2.0.0";
    writeFileSync(path, JSON.stringify(manifest));
    assert.match(run(1, "check", chart, table), /compatible required extension/);
    delete manifest.exports;
    writeFileSync(path, JSON.stringify(manifest));
    assert.match(run(1, "check", table), /contract.d.ts/);
});

test("parse imports, re-exports and nested dynamic loads even in minified browser bundles", () => {
    const code = (js: string) =>
        checkNpmCode(
            "probe",
            2,
            new Map([
                [
                    "probe.ts",
                    Buffer.from(`export default function setup(_,web){web.client('probe')}`),
                ],
                ["probe/index.js", Buffer.from(`export default function setup(){};${js}`)],
                ["probe/helper.js", Buffer.from("export const ok = true;")],
            ]),
            new Set(),
        );

    code(`import{ok}from'./helper.js';import('preact/hooks');const label='import("unknown")';`);
    code(`new Worker(new URL('./helper.js', import.meta.url), { type: 'module' })`);
    code(`if (false) { require('fs') } else { import('./helper.js') }`);
    code(`!1 && require('fs'); !0 || require('path'); const a = 0 ? require('node:fs') : 1;`);
    code(`const b = !0 ? 1 : require('./node-only.js'); if (1) {} else require('./missing.js');`);

    for (const uncertain of [
        `if (typeof module === 'object' && module.exports) require('fs')`,
        `typeof require === 'function' && require('node:fs')`,
        `const flag = false; if (flag) require('fs')`,
        `if (window.enable) require('preact')`,
        `if (require('fs') && false) {}`,
        `if (false) {} else require('preact')`,
        `!0 && require('fs')`,
        `!1 || require('fs')`,
        `true ? require('fs') : null`,
        `if (false) require('dead'); require('live')`,
        `if (false) require(name)`,
        `module['require']('fs')`,
    ]) {
        assert.throws(
            () => code("\n" + uncertain),
            /index\.js:2:\d+: browser require\(\).*Bundle.*ESM/,
            uncertain,
        );
    }

    for (const source of [
        `import"unknown"`,
        `System.import('https://invalid.test/plugin.js')`,
        `export*from"https://invalid.test/library.js"`,
        `import(/*build*/'node:fs')`,
        `import(\`./missing.js\`)`,
        `import('../probe/helper.js')`,
        `const nested = \`value: \${import(source)}\``,
        `require('preact')`,
        `if (false) import('missing')`,
        `if (false) require('prefix' + name)`,
        `if (false) importScripts('./helper.js')`,
        `if (false) new Worker('https://invalid.test/w.js')`,
        `false && import(name)`,
        `false || require('live')`,
        `import('./helper.js'); export*from'./missing.js'`,
        `importScripts('https://example.invalid/lib.js')`,
        `new Worker('https://example.invalid/lib.js')`,
        `new Worker(new URL('./missing.js', import.meta.url))`,
        `import('preact' + '/hooks')`,
        `import('\\x68ttps://invalid.test/script.js')`,
        `export const pocketApi=1`,
        `var v=3;export{v as pocketApi}`,
        `broken syntax`,
    ]) {
        assert.throws(() => code(source), source);
    }
});
