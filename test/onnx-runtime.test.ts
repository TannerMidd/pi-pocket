import assert from "node:assert/strict";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import { installStagedNpmPackages, type StagedNpmInstall } from "../src/server/onnx-runtime.ts";

const root = mkdtempSync(join(tmpdir(), "staged-npm-"));

after(() => rmSync(root, { recursive: true, force: true }));

/**
 * A stand-in for npm: `install fake-ok@1` writes the package into the working folder, and the
 * environment it ran with; `install fake-fail@1` prints an error and exits 3. No network.
 */
const fakeNpm = join(root, "fake-npm.cjs");

writeFileSync(
    fakeNpm,
    `const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const [, , command, ...rest] = process.argv;
if (command !== "install") { process.exit(2); }
for (const spec of rest.filter((arg) => !arg.startsWith("--"))) {
    const name = spec.slice(0, spec.lastIndexOf("@"));
    if (name === "fake-fail") { console.error("npm error 404 fake-fail is not in this registry"); process.exit(3); }
    const folder = join(process.cwd(), "node_modules", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version: "1.0.0", main: "index.js" }));
    writeFileSync(join(folder, "index.js"), "module.exports = 1;\\n");
}
writeFileSync(join(process.cwd(), "ran.json"), JSON.stringify({ args: rest, path: process.env.PATH ?? process.env.Path, ort: process.env.ONNXRUNTIME_NODE_INSTALL }));
`,
);

let count = 0;

/** A fresh models folder and the options to install into `<it>/runtime`. */
function setup(extra: Partial<StagedNpmInstall> = {}): StagedNpmInstall {
    const models = join(root, `models-${(count += 1)}`);

    return {
        target: join(models, "runtime"),
        packageName: "pocket-test-runtime",
        packages: ["fake-ok@1"],
        signal: new AbortController().signal,
        failure: "Installing the test runtime",
        parentIsLink: "parent is a link",
        targetIsLink: "target is a link",
        verify(staging) {
            createRequire(join(staging, "package.json")).resolve("fake-ok");
        },
        npmCli: fakeNpm,
        ...extra,
    };
}

/** An installed runtime with a marker file, to tell the old folder from the new. */
function oldRuntime(target: string): void {
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "old"), "old");
}

test("a staged install replaces the old folder, and leaves no staging or retired folder", async () => {
    const options = setup();

    oldRuntime(options.target);
    await installStagedNpmPackages(options);

    assert.equal(existsSync(join(options.target, "old")), false);
    assert.ok(existsSync(join(options.target, "node_modules", "fake-ok", "index.js")));
    assert.deepEqual(readdirSync(dirname(options.target)), ["runtime"]);

    const own = JSON.parse(readFileSync(join(options.target, "package.json"), "utf8"));
    const ran = JSON.parse(readFileSync(join(options.target, "ran.json"), "utf8"));

    assert.deepEqual(own, { name: "pocket-test-runtime", private: true });
    assert.deepEqual(ran.args, [
        "fake-ok@1",
        "--save-exact",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--no-update-notifier",
    ]);
    assert.equal(ran.ort, "skip");
    assert.equal(ran.path.split(delimiter)[0], dirname(process.execPath));
});

test("a staged install that fails its check keeps the old folder", async () => {
    const options = setup({
        verify() {
            throw new Error("the runtime does not resolve");
        },
    });

    oldRuntime(options.target);
    await assert.rejects(installStagedNpmPackages(options), /the runtime does not resolve/);

    assert.equal(readFileSync(join(options.target, "old"), "utf8"), "old");
    assert.deepEqual(readdirSync(dirname(options.target)), ["runtime"]);
});

test("an npm failure names the caller's step, its exit code, and npm's last words", async () => {
    const options = setup({ packages: ["fake-fail@1"] });

    oldRuntime(options.target);
    await assert.rejects(
        installStagedNpmPackages(options),
        (error: Error) =>
            error.message.startsWith("Installing the test runtime failed (exit 3): ") &&
            error.message.includes("fake-fail is not in this registry"),
    );

    assert.equal(readFileSync(join(options.target, "old"), "utf8"), "old");
    assert.deepEqual(readdirSync(dirname(options.target)), ["runtime"]);
});

test("the old folder comes back when the new one cannot be renamed in", async () => {
    const options = setup({
        verify(staging) {
            // The staged folder is lost after its check: the rename into place fails.
            rmSync(staging, { recursive: true, force: true });
        },
    });

    oldRuntime(options.target);
    await assert.rejects(installStagedNpmPackages(options), /ENOENT/);

    assert.equal(readFileSync(join(options.target, "old"), "utf8"), "old");
    assert.deepEqual(readdirSync(dirname(options.target)), ["runtime"]);
});

test("a target or a parent folder that is a symbolic link is never replaced", async () => {
    const target = setup();
    const real = join(root, "real-runtime");

    oldRuntime(real);
    mkdirSync(dirname(target.target), { recursive: true });
    symlinkSync(real, target.target, "dir");
    await assert.rejects(installStagedNpmPackages(target), /target is a link/);

    assert.ok(lstatSync(target.target).isSymbolicLink());
    assert.deepEqual(readdirSync(real), ["old"]);
    assert.deepEqual(readdirSync(dirname(target.target)), ["runtime"]);

    const parent = setup();
    const realModels = join(root, "real-models");

    mkdirSync(realModels);
    symlinkSync(realModels, dirname(parent.target), "dir");
    await assert.rejects(installStagedNpmPackages(parent), /parent is a link/);
    assert.deepEqual(readdirSync(realModels), []);
});
