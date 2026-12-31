// Pi Pocket installed from npm: it lands in a node_modules folder, where Node strips no types, and an npx or local
// install puts its packages in a node_modules folder above it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { modulesWith } from "../src/server/config.ts";
import { prepareDropInFolder } from "../src/server/reload.ts";

const ROOT = new URL("..", import.meta.url);

/** Pi Pocket as npm installs it: packed, in a node_modules folder, with this checkout's packages. */
function installed(temp: string): string {
    const windows = process.platform === "win32";
    const app = join(temp, "node_modules", "pi-pocket");
    // Without the scripts, which write in the checkout.
    const pack = spawnSync(
        "npm",
        ["pack", "--ignore-scripts", "--silent", "--pack-destination", temp],
        { cwd: fileURLToPath(ROOT), encoding: "utf8", shell: windows },
    );

    assert.equal(pack.status, 0, pack.stderr);
    mkdirSync(app, { recursive: true });
    const unpack = spawnSync(
        "tar",
        ["-xzf", pack.stdout.trim().split("\n").at(-1)!, "-C", app, "--strip-components=1"],
        { cwd: temp, encoding: "utf8" },
    );

    assert.equal(unpack.status, 0, unpack.stderr);
    symlinkSync(
        fileURLToPath(new URL("node_modules", ROOT)),
        join(app, "node_modules"),
        windows ? "junction" : "dir",
    );

    return app;
}

test("the processes that the server starts run from an installed package", (t) => {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), "pocket-npm-")));

    t.after(() => rmSync(temp, { recursive: true, force: true }));

    const app = installed(temp);
    const project = join(temp, "project");
    const probe = join(temp, "probe.mjs");
    const module = (path: string) => JSON.stringify(pathToFileURL(join(app, path)).href);

    mkdirSync(project);
    writeFileSync(join(project, "notes.txt"), "one\n");
    writeFileSync(
        probe,
        `const { folders } = await import(${module("src/server/folders.ts")} + "?v=1");
const project = ${JSON.stringify(project)};
const { AgentProcesses, toolRunner } = await import(${module("src/server/agent-process.ts")});
const { BACKGROUND_CONTEXT: context } = await import(${module("node_modules/@earendil-works/chord/dist/context/index.js")});
const out = { read: await folders.read(project, "text", project + "/notes.txt") };
const agents = new AgentProcesses(${JSON.stringify(join(temp, "data"))}, (line) => console.error(line));
const env = agents.env(1, project);
let printed = "";
const ran = await env.exec("echo from a command", { onOutput: (text) => (printed += text) }, context);
out.command = [ran.ok, printed.trim()];
await toolRunner(env)("edit", { path: "notes.txt", edits: [{ oldText: "one", newText: "two" }] }, context);
out.edited = await folders.read(project, "text", project + "/notes.txt");
await agents.close();
console.log(JSON.stringify(out));
process.exit();
`,
    );

    const run = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(join(app, "bin", "strip-types.js")).href, probe],
        { encoding: "utf8", cwd: temp, timeout: 60_000 },
    );

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), {
        read: "one\n",
        command: [true, "from a command"],
        edited: "two\n",
    });
});

// `files` in package.json says what npm packs. Read here, not with `npm pack`, which tests in a sandbox may not run.
test("the npm package has what Pi Pocket runs and reads, and not its tests", () => {
    const { files } = JSON.parse(readFileSync(new URL("package.json", ROOT), "utf8")) as {
        files: string[];
    };
    const packed = (path: string) =>
        files.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));

    for (const needed of [
        "bin/pi-pocket.js",
        "bin/strip-types.js",
        "src/launcher/main.ts",
        "src/server/main.ts",
        "web/index.html",
        "types/pocket.d.ts",
        "docs/index.md",
        "AGENTS.md",
        // The lockfile that prepack copies, so npm installs the very packages the checkout has.
        "npm-shrinkwrap.json",
    ]) {
        assert.ok(packed(needed), `${needed} is missing from the package`);
    }

    for (const left of ["test/app.test.ts", "site/index.html", "docs-site/package.json"]) {
        assert.ok(!packed(left), `${left} is in the package`);
    }
});

test("drop-ins can import dependencies split between nested and hoisted folders", (t) => {
    const temp = mkdtempSync(join(tmpdir(), "pocket-npm-"));

    t.after(() => rmSync(temp, { recursive: true, force: true }));

    const hoisted = join(temp, "project", "node_modules");
    const app = join(hoisted, "pi-pocket");
    const own = join(app, "node_modules");
    const dropIn = join(temp, "data", "extensions");
    const packages = [
        ["@review/nested", own, "nested"],
        ["@review/hoisted", hoisted, "hoisted"],
    ] as const;

    for (const [name, modules, value] of packages) {
        const folder = join(modules, name);

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            join(folder, "package.json"),
            JSON.stringify({ name, type: "module", exports: "./index.js" }),
        );
        writeFileSync(join(folder, "index.js"), `export const value = "${value}";`);
    }

    assert.equal(modulesWith("missing", app), own);

    prepareDropInFolder(
        dropIn,
        own,
        Object.fromEntries(packages.map(([name]) => [name, modulesWith(name, app)])),
    );

    const entry = join(dropIn, "probe.mjs");

    writeFileSync(
        entry,
        'import { value as a } from "@review/nested";\n' +
            'import { value as b } from "@review/hoisted";\nconsole.log(a, b);\n',
    );

    const run = spawnSync(process.execPath, [entry], { encoding: "utf8" });

    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "nested hoisted\n");
});
