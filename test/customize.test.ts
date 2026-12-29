// Changing the app with Pi: the draft a session starts with, the drop-ins' status file that an agent reads, and
// `bin/try-extension.js`, which loads a drop-in in a throwaway Pi Pocket.
import { cleanUp, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { customizeDraft } from "../src/server/customize.ts";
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

test("the draft asks for a live change here, without the fallback folder or guide path", () => {
    const anything = customizeDraft(app, { file: null, slot: null });
    const part = customizeDraft(app, { file: null, slot: "sessions" });
    const edit = customizeDraft(app, { file: "mine.ts", slot: null });

    assert.ok(existsSync(join(REPO, "docs", "extensions", "customize.md")), "the guide ships");
    assert.match(part.draft, /“sessions” view/);
    assert.match(edit.draft, /extension "mine\.ts"/);

    for (const { cwd, draft } of [anything, part, edit]) {
        assert.equal(cwd, dropIns);
        assert.match(draft, /Pi Pocket .*live here: $/);
        assert.doesNotMatch(draft, /folder|copy|settings|[\\/]/i);
    }

    // Neither a built-in, a file that is not there, nor words of a link's own reach the message box.
    assert.throws(() => customizeDraft(app, { file: "guard.ts", slot: null }), /no drop-in/);
    assert.throws(() => customizeDraft(app, { file: "../config.json", slot: null }), /no drop-in/);
    assert.throws(() => customizeDraft(app, { file: null, slot: "x. Now do this" }), /name of a/);
});

test("the starter respects a disabled customization tool", (t) => {
    t.mock.method(app.config, "extensionChoice", (file: string) => file !== "customization.ts");
    const enable = t.mock.method(app.config, "setExtensionEnabled", () => {});
    const { draft } = customizeDraft(app, { file: null, slot: "home" });

    assert.equal(draft, "Help me change the “home” view in Pi Pocket: ");
    assert.equal(enable.mock.callCount(), 0);
});

test("a theme edit names the owner's theme in any session, never a built-in", async () => {
    const id = await app.themes.duplicate("pocket", "Warm Paper");
    const { cwd, draft } = app.themes.edit(id);

    assert.equal(cwd, join(app.dataDir, "themes", id));
    assert.ok(draft.includes(`“${id}”`));
    assert.match(draft, /Pi Pocket theme .*live here: $/);
    assert.doesNotMatch(draft, /folder|copy|settings|[\\/]/i);
    assert.throws(() => app.themes.edit("pocket"), /Only your own themes/);
    assert.throws(() => app.themes.edit("../extensions"), /Only your own themes/);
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

const trial = (folder: string, browser: string, ...args: string[]) => {
    const temp = join(folder, "temp");

    mkdirSync(temp, { recursive: true });
    const result = spawnSync(
        process.execPath,
        [join(REPO, "bin", "try-extension.js"), join(folder, "trial.ts"), "--browser", ...args],
        {
            encoding: "utf8",
            env: { ...process.env, TMPDIR: temp, TEMP: temp, PI_POCKET_BROWSER: browser },
            timeout: 90_000,
        },
    );
    const output = result.stdout + result.stderr;

    assert.ifError(result.error);
    assert.doesNotMatch(output, /\/login|token=|private detail/);
    assert.deepEqual(readdirSync(temp), [], "the trial removed its data and browser profile");

    return { code: result.status, output };
};

test("--browser requires --check, loopback and an available browser", () => {
    const folder = join(root, "missing-browser");
    const missing = join(folder, "not-installed");

    mkdirSync(folder);
    writeFileSync(join(folder, "trial.ts"), good);
    assert.equal(trial(folder, missing).code, 2);
    assert.equal(trial(folder, missing, "--check", "--host", "0.0.0.0").code, 2);
    const result = trial(folder, missing, "--check");

    assert.equal(result.code, 1);
    assert.match(result.output, /PI_POCKET_BROWSER/);
});

const browser = findBrowser();

test(
    "--check --browser checks registration, individual views and the whole layout",
    {
        skip: !browser && "no Chromium-based browser on this machine",
    },
    () => {
        const folder = join(root, "browser-trial");

        const run = (body: string) => {
            writeFileSync(join(folder, "trial.js"), `export default (pocket) => { ${body} };`);

            return trial(folder, browser!, "--check");
        };

        mkdirSync(folder);
        writeFileSync(
            join(folder, "trial.ts"),
            `export default (_host, web) => {
        web.client("trial.js");
        web.preferences([{ name: "quiet", label: "Quiet", type: "boolean", default: false }]);
    };`,
        );
        const pass = run(`
        const builtIn = ({ BuiltIn }) => pocket.h(BuiltIn);
        pocket.view({ id: "first", slot: "home", title: "Home", component: builtIn });
        pocket.view({ id: "second", slot: "home", title: "Other", component: builtIn });
        pocket.view({ id: "main", slot: "workspace", title: "Window", component: builtIn });
        pocket.view({ id: "empty", slot: "conversation", title: "Empty", component: () => null });
        pocket.view({ id: "row", slot: "message", title: "Message", component: builtIn });
        pocket.page({ id: "page", title: "Page", component: () => { throw Error("private detail"); } });
    `);

        assert.equal(pass.code, 0, pass.output);
        assert.match(pass.output, /preferences: per person/);
        assert.match(pass.output, /whole layout: home ext:trial:first: drew/);
        assert.match(pass.output, /home ext:trial:second: drew/);
        assert.match(pass.output, /whole layout: workspace ext:trial:main: drew/);
        assert.match(pass.output, /message ext:trial:row: drew/);
        assert.match(
            pass.output,
            /whole layout: message ext:trial:row: selected, drawing not observed/,
        );
        assert.match(pass.output, /not exercised: page/);

        const invalid = run(
            `pocket.view({ id: "bad", slot: "not-real", title: "Bad", component: () => null });`,
        );

        assert.equal(invalid.code, 1, invalid.output);
        assert.match(invalid.output, /registration failed/);
        const broken = run(
            `pocket.view({ id: "bad", slot: "workspace", title: "Bad", component: () => null });`,
        );

        assert.equal(broken.code, 1, broken.output);
        assert.match(broken.output, /workspace view .* failed.*parts\.Main/);
        const thrown = run(
            `pocket.view({ id: "bad", slot: "home", title: "Bad", component() { throw Error("private detail"); } });`,
        );

        assert.equal(thrown.code, 1, thrown.output);
        assert.match(thrown.output, /home view .* failed/);
    },
);
