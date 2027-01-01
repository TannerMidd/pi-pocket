// Exercise only the public command and the project it writes, outside Pi Pocket's source tree.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/pi-pocket.js", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "author-"));
const temp = join(root, "tmp");
const untouched = join(root, "not-the-trial");

mkdirSync(temp);
after(() => rmSync(root, { recursive: true, force: true }));

function run(exit: number, ...args: string[]) {
    const result = spawnSync(process.execPath, [cli, "plugin", ...args], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: temp, TEMP: temp, PI_POCKET_DIR: untouched },
        timeout: 90000,
    });
    const output = result.stdout + result.stderr;

    assert.ifError(result.error);
    assert.equal(result.status, exit, output);
    assert.doesNotMatch(output, /\/login|token=|Bearer /);
    assert.deepEqual(readdirSync(temp), [], "no trial data left");
    assert.ok(!existsSync(untouched));

    return output;
}

test("check never runs the plugin, rejects private imports and reports missing dependencies", () => {
    run(1, "new", "pocket-private");
    run(0, "new", "my-check");
    const source = join(root, "my-check", "my-check.ts");

    writeFileSync(source, `/** Check only. */\nthrow new Error("must not load");`);
    run(0, "check", "my-check");
    run(1, "new", "my-check");
    assert.match(readFileSync(source, "utf8"), /must not load/);
    writeFileSync(
        source,
        `/** Bad imports. */\nimport "pi-pocket/src/server/app.ts";\nimport "unshipped-help";`,
    );
    const errors = run(1, "check", "my-check");

    assert.match(errors, /pi-pocket\/src\/server/);
    assert.match(errors, /unshipped-help/);
    writeFileSync(source, `/** Future. */\nexport const pocketApi = 999;`);
    assert.match(run(1, "check", "my-check"), /pocketApi 999/);
});

test("new writes a manifest; check prints it, refuses a bad one, and derives one with no code run", () => {
    run(0, "new", "my-shape");
    const folder = join(root, "my-shape");
    const manifest = join(folder, "my-shape", "pocket.json");

    assert.deepEqual(JSON.parse(readFileSync(manifest, "utf8")), {
        name: "my-shape",
        app: "my-shape",
        api: 3,
        server: "my-shape.ts",
        browser: { entry: "my-shape.js", access: "owner" },
    });
    assert.match(
        run(0, "check", "my-shape"),
        /my-shape\/pocket\.json:\n\{\n {4}"name": "my-shape"/,
    );
    writeFileSync(manifest, JSON.stringify({ name: "other", api: 3, surprise: true }));
    const bad = run(1, "check", "my-shape");

    assert.match(bad, /Unknown key "surprise"/);
    assert.match(bad, /"name" is "my-shape"/);
    rmSync(join(folder, "my-shape"), { recursive: true });
    // With no manifest, the module's beta 4 literals give one. The module's code never runs.
    const source = join(folder, "my-shape.ts");

    writeFileSync(
        source,
        readFileSync(source, "utf8").replace(
            "export default",
            `web.use("cap:clock");\nthrow new Error("must not load");\nexport default`,
        ),
    );
    const derived = JSON.parse(
        /manifest, to save there:\n(\{[\s\S]*?\n\})/.exec(run(0, "check", "my-shape"))![1]!,
    );

    assert.deepEqual(derived, {
        name: "my-shape",
        app: "my-shape",
        api: 2,
        server: "my-shape.ts",
        browser: { entry: "my-shape.js", access: "owner" },
        requires: ["cap:clock"],
    });
});

test("test the starter, pack only checked files, update then restore through the same server", () => {
    run(0, "new", "my-title");
    const folder = join(root, "my-title");
    const source = join(folder, "my-title.ts");
    const original = readFileSync(source, "utf8");
    const tests = join(folder, "plugin.test.mjs");
    const assertions = readFileSync(tests, "utf8");

    run(0, "test", "my-title", "--pack", "first");
    assert.deepEqual(readdirSync(join(root, "first")).sort(), [
        "entry.json",
        "my-title",
        "my-title.js",
        "my-title.ts",
    ]);
    assert.deepEqual(readdirSync(join(root, "first", "my-title")), ["pocket.json"]);
    assert.match(readFileSync(join(root, "first", "entry.json"), "utf8"), /GET latest/);
    writeFileSync(
        source,
        original
            .replace(
                "web.client(",
                `web.use<{ read(): void }>("cap:no-such-peer");\n    web.client(`,
            )
            .replace("snippet(last", `"New: " + snippet(last`),
    );
    writeFileSync(
        tests,
        assertions
            .replace("{ request, declares }", "{ phase, request, declares, provider }")
            .replace(
                "assert.equal(declares.client",
                `assert.equal(provider("cap:no-such-peer"), undefined);\n    assert.equal(declares.client`,
            )
            .replace(
                `title: "Water schedule"`,
                `title: phase === "current" ? "New: Water schedule" : "Water schedule"`,
            ),
    );
    const updated = run(0, "test", "my-title", "--from", "first", "--pack", "second");

    assert.match(updated, /before:.*passed[\s\S]*current:.*passed[\s\S]*restored:.*passed/);
    assert.match(updated, /cap:no-such-peer: no provider/);
    writeFileSync(
        source,
        `/** Broken. */\nexport default () => { throw new Error("bad setup"); };`,
    );
    const failed = run(1, "test", "my-title", "--from", "first", "--pack", "bad");

    assert.match(failed, /bad setup/);
    assert.match(failed, /restored: plugin\.test\.mjs passed/);
    assert.equal(existsSync(join(root, "bad")), false);
    writeFileSync(join(root, "first", "my-title.ts"), original + "\n");
    assert.match(run(1, "test", "my-title", "--from", "first"), /do not match entry.json/);
});
