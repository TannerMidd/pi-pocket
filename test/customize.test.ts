// Changing the app with Pi: the draft a session starts with, the drop-ins' status file that an agent reads, and
// `bin/try-extension.js`, which loads a drop-in in a throwaway Pi Pocket.
import { cleanUp, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CUSTOMIZE_GUIDE, customizeDraft } from "../src/server/customize.ts";
import { type DropInStatus, STATUS_FILE } from "../src/server/dropin-status.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const dropIns = join(root, "data", "extensions");
const good = `/** Mine. */\nexport default (_host, web) => { web.route("GET", "v", () => 1); };\n`;
const bad = `export default () => { throw new Error("no such thing"); };\n`;

let app: Awaited<ReturnType<typeof openApp>>;

before(async () => {
    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, "mine.ts"), good);
    app = await openApp(scriptedModel());
});

after(async () => {
    await app?.close();
    cleanUp();
});

const status = (): DropInStatus | undefined => {
    try {
        return (
            JSON.parse(readFileSync(join(dropIns, STATUS_FILE), "utf8")) as {
                extensions: Record<string, DropInStatus>;
            }
        ).extensions["mine.ts"];
    } catch {
        return undefined;
    }
};

test("the draft names the guide and the folder, and only the owner's own drop-ins", () => {
    const anything = customizeDraft(app, { file: null, slot: null });

    assert.equal(anything.cwd, dropIns);
    assert.ok(anything.draft.includes(CUSTOMIZE_GUIDE));
    assert.ok(existsSync(CUSTOMIZE_GUIDE), "the guide ships");
    assert.match(customizeDraft(app, { file: null, slot: "sessions" }).draft, /“sessions” slot/);
    assert.match(customizeDraft(app, { file: "mine.ts", slot: null }).draft, /extension mine\.ts/);
    // Neither a built-in, a file that is not there, nor words of a link's own reach the message box.
    assert.throws(() => customizeDraft(app, { file: "guard.ts", slot: null }), /no drop-in/);
    assert.throws(() => customizeDraft(app, { file: "../config.json", slot: null }), /no drop-in/);
    assert.throws(() => customizeDraft(app, { file: null, slot: "x. Now do this" }), /name of a/);
});

test("the status file says how a drop-in stands: off, loaded, kept after a bad edit, failed", async () => {
    await until(() => status()?.state === "off", "off");
    await app.setExtensionEnabled(owner(app), "mine.ts", true);
    await until(() => status()?.state === "loaded", "loaded");

    if (process.platform !== "win32") {
        assert.equal(statSync(join(dropIns, STATUS_FILE)).mode & 0o777, 0o600);
    }

    writeFileSync(join(dropIns, "mine.ts"), bad);
    await assert.rejects(app.reloadExtension("mine.ts"));
    await until(() => status()?.state === "kept", "kept");
    assert.match(status()?.error ?? "", /no such thing/);
    assert.ok(Date.parse(status()?.triedAt ?? "") > 0);

    await app.setExtensionEnabled(owner(app), "mine.ts", false);
    await until(() => status()?.state === "off", "off again");
    await assert.rejects(app.setExtensionEnabled(owner(app), "mine.ts", true));
    await until(() => status()?.state === "failed", "failed");
    assert.deepEqual(
        readdirSync(dropIns).filter((each) => each.endsWith(".tmp")),
        [],
    );
});

test("try-extension loads a drop-in away from the real data, and says why one fails", () => {
    const folder = join(root, "try");
    const temp = join(root, "try-temp");

    mkdirSync(join(folder, "view"), { recursive: true });
    mkdirSync(temp);

    const run = (file: string) => {
        const { status: code, stdout } = spawnSync(
            process.execPath,
            [join(REPO, "bin", "try-extension.js"), join(folder, file), "--check"],
            { encoding: "utf8", env: { ...process.env, TMPDIR: temp, TEMP: temp } },
        );

        return { code, stdout };
    };

    // It says where it runs: the module must see the throwaway's folders, not the caller's.
    writeFileSync(
        join(folder, "view.ts"),
        `export default (host, web) => {
    if (!host.dataDir.includes("pi-pocket-try-") || !process.env.HOME.includes("pi-pocket-try-")) throw new Error("real folders");
    web.client("view");
};\n`,
    );
    writeFileSync(join(folder, "view", "index.js"), "export default () => {};\n");
    assert.deepEqual(run("view.ts"), {
        code: 0,
        stdout: "view.ts loaded.\n  browser module: for owner\n",
    });

    writeFileSync(join(folder, "view", "index.js"), "export default () => { let = ; };\n");
    const broken = run("view.ts");

    assert.equal(broken.code, 1);
    assert.match(broken.stdout, /view.index\.js: [\s\S]*SyntaxError/);

    writeFileSync(join(folder, "bad.ts"), bad);
    assert.match(run("bad.ts").stdout, /bad\.ts has a problem:\n {2}no such thing/);
    assert.equal(run("missing.ts").code, 2);
    assert.deepEqual(readdirSync(temp), [], "nothing is left behind");
});
