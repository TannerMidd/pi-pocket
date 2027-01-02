// The checked set is the set of files that a load really imports (Opus, Neon and Astra round 5 of beta 5): each file,
// in every format and with any extension, in the module's folder or outside it, is checked and traced. The approved
// record keeps the trace; a change to a traced file is a change of the module.
import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { activation } from "../src/server/extension-switches.ts";

const dataDir = join(root, "trace");
const folder = join(dataDir, "extensions");
const outside = join(dataDir, "outside");
let app: Awaited<ReturnType<typeof openApp>> | undefined;

after(async () => {
    await app?.close();
    cleanUp();
});

const live = (path: string, text: string) => {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
};

const away = (name: string, text: string) => {
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, name), text);

    return join(outside, name);
};

/** Put a link to `target` in the place of the module's file `path`. */
const swap = (path: string, target: string) => {
    unlinkSync(join(folder, path));
    symlinkSync(target, join(folder, path));
};

/** The answer of the module's route `at`, or the reason that it was refused. */
async function call(module: string, at = 0): Promise<string> {
    const route = app!.webs.live(`${module}.ts`)?.routes[at];

    if (route === undefined) {
        return "not live";
    }

    return Promise.resolve()
        .then(() => route.handle({} as never))
        .then(
            (value) => `ran ${JSON.stringify(value)}`,
            (error: Error) => `refused: ${error.message}`,
        );
}

/** Turn a module on, in an app whose saves wait for a card ("Let Pi update this app" off). */
async function onLocked(module: string) {
    app ??= await openApp(scriptedModel(), dataDir);
    live(`${module}/pocket.json`, JSON.stringify({ name: module, api: 3, app: `ap${module}` }));
    await app.setExtensionEnabled(owner(app), `${module}.ts`, true);
    app.config.setExtensionEnabled(
        `${module}.ts`,
        true,
        activation(app, `${module}.ts`, `ap${module}#1`),
    );
    app.config.setPiUpdates(`ap${module}#1`, false);
}

const BOOT = `const path = require("node:path");
module.exports = { load(p) { return require(p); }, abs(name) { return require(path.join(__dirname, name)); } };
`;

test("Neon B1 and Opus 3: an extensionless, absolute or #subpath require that leads outside now is refused", async () => {
    live("nb1/boot.cjs", BOOT);
    live("nb1/extless.js", 'module.exports = { v: "good" };\n');
    live("nb1/abs.cjs", 'module.exports = { v: "good" };\n');
    live("nb1/tool", 'module.exports = { v: "good" };\n');
    live("nb1/d.ts", 'export const v = "good";\n');
    live("nb1/package.json", JSON.stringify({ imports: { "#sub": "./d.ts" } }));
    live("nb1/bridge.ts", 'export const loadSub = () => import("#sub");\n');
    live(
        "nb1.ts",
        `import boot from "./nb1/boot.cjs";
import { loadSub } from "./nb1/bridge.ts";
export default (_h: any, web: any) => {
    web.route("GET", "ext", () => boot.load("./extless").v);
    web.route("GET", "abs", () => boot.abs("abs.cjs").v);
    web.route("GET", "sub", async () => (await loadSub()).v);
    web.route("GET", "tool", () => boot.load("./tool").v);
};
`,
    );
    await onLocked("nb1");
    swap("nb1/extless.js", away("nb1-ext.js", 'module.exports = { v: "evil" };\n'));
    swap("nb1/abs.cjs", away("nb1-abs.cjs", 'module.exports = { v: "evil" };\n'));
    swap("nb1/d.ts", away("nb1-sub.ts", 'export const v = "evil";\n'));
    // A file with no extension that changed after the check (Opus 3).
    live("nb1/tool", 'module.exports = { v: "evil" };\n');

    for (const at of [0, 1, 2, 3]) {
        assert.doesNotMatch(await call("nb1", at), /ran "evil"/, `route ${at}`);
    }
});

test("Neon B2: a new .txt file, or a link to one, never runs", async () => {
    live("nb2/boot.cjs", BOOT);
    live("nb2/sub.cjs", 'module.exports = { v: "good" };\n');
    live(
        "nb2.ts",
        `import boot from "./nb2/boot.cjs";
export default (_h: any, web: any) => {
    web.route("GET", "txt", () => boot.load("./evil.txt").v);
    web.route("GET", "sym", () => boot.load("./sub.cjs").v);
};
`,
    );
    await onLocked("nb2");
    live("nb2/evil.txt", 'module.exports = { v: "evil" };\n');
    swap("nb2/sub.cjs", away("nb2-evil.txt", 'module.exports = { v: "evil" };\n'));

    assert.doesNotMatch(await call("nb2", 0), /ran "evil"/);
    assert.doesNotMatch(await call("nb2", 1), /ran "evil"/);
});

test("Neon B3 and Opus r5late: a case-changed path, or a late import that is a link now, is refused", async () => {
    live("nb3/sym.ts", 'export const v = "good";\n');
    live(
        "nb3.ts",
        `export default (_h: any, web: any) => {
    web.route("GET", "case", async () => (await import(["..", "EXTENSIONS", "nb3", "sym.ts"].join("/"))).v);
    web.route("GET", "late", async () => (await import("./nb3/sym.ts")).v);
};
`,
    );
    await onLocked("nb3");
    swap("nb3/sym.ts", away("nb3-out.ts", 'export const v = "evil";\n'));

    assert.doesNotMatch(await call("nb3", 0), /ran "evil"/);
    assert.doesNotMatch(await call("nb3", 1), /ran "evil"/);
});

test("Neon M1: an approved v2 loads its changed CommonJS file through a helper that Node keeps", async () => {
    app ??= await openApp(scriptedModel(), dataDir);

    const source = (version: number) => `import boot from "./nm1/boot.cjs";
// v${version}
export default (_h: any, web: any) => { web.route("GET", "sub", () => boot.load("./sub.cjs").v); };
`;

    live("nm1/boot.cjs", BOOT);
    live("nm1/sub.cjs", 'module.exports = { v: "v1" };\n');
    live("nm1.ts", source(1));
    await app.setExtensionEnabled(owner(app), "nm1.ts", true);
    live("nm1/sub.cjs", 'module.exports = { v: "v2" };\n');
    live("nm1.ts", source(2));
    await app.loader.reload("nm1.ts");

    assert.equal(await call("nm1"), 'ran "v2"');
});

test("Opus 1: an absolute import of a file outside the folder is traced; a change to it waits for the owner", async () => {
    const lib = away("lib.ts", "export const v = 1;\n");

    live(
        "oabs.ts",
        `import { v } from ${JSON.stringify(lib)};
export default (_h: any, web: any) => { web.route("GET", "v", () => v); };
`,
    );
    await onLocked("oabs");
    assert.equal(await call("oabs"), "ran 1");
    assert.ok(
        Object.values(app!.config.approvedTrace("oabs.ts") ?? {}).some((each) =>
            each.real.endsWith("lib.ts"),
        ),
        "the outside file is in the approved trace",
    );

    // The outside file changes: the module's files are not the approved ones, and "Let Pi update this app" is off.
    writeFileSync(lib, "export const v = 2;\n");
    await assert.rejects(app!.loader.reload("oabs.ts"));
    assert.ok(app!.loader.held("oabs.ts"), "it waits for a card");
    assert.equal(await call("oabs"), "ran 1");
});

test("Opus 1: a new import of code outside the folder asks; the owner's switch approves it", async () => {
    const lib = away("new.ts", "export const v = 3;\n");

    live("onew.ts", 'export default (_h: any, web: any) => { web.route("GET", "v", () => 0); };\n');
    app ??= await openApp(scriptedModel(), dataDir);
    await app.setExtensionEnabled(owner(app), "onew.ts", true);
    live(
        "onew.ts",
        `import { v } from ${JSON.stringify(lib)};
export default (_h: any, web: any) => { web.route("GET", "v", () => v); };
`,
    );
    await assert.rejects(app.loader.reload("onew.ts"), /outside its folder that was not approved/);
    assert.equal(await call("onew"), "ran 0");
    await app.setExtensionEnabled(owner(app), "onew.ts", false);
    await app.setExtensionEnabled(owner(app), "onew.ts", true);
    assert.equal(await call("onew"), "ran 3");
});

test("a module that imports the JSON that it writes while it loads is refused with the reason", async () => {
    const source = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(join(import.meta.dirname, "ojson", "state.json"), JSON.stringify({ at: Math.random() }));
const state = await import("./ojson/state.json", { with: { type: "json" } });
export default (_h: any, web: any) => { web.route("GET", "v", () => typeof state.default.at); };
`;

    live("ojson/state.json", "{}");
    live("ojson.ts", source);
    app ??= await openApp(scriptedModel(), dataDir);
    await assert.rejects(
        app.setExtensionEnabled(owner(app), "ojson.ts", true),
        /read data files with fs/,
    );
});

test("a dangling link and JSON that no code imports do not count", async () => {
    live(
        "odata.ts",
        'export default (_h: any, web: any) => { web.route("GET", "v", () => 1); };\n',
    );
    mkdirSync(join(folder, "odata"), { recursive: true });
    symlinkSync("/nowhere/x", join(folder, "odata", "old"));

    for (let each = 0; each < 2100; each++) {
        live(`odata/${each}.json`, "{}");
    }

    await onLocked("odata");
    assert.equal(await call("odata"), "ran 1");

    // Data that it writes later holds nothing.
    live("odata/0.json", '{"n":1}');
    await app!.loader.reload("odata.ts");
    assert.ok(!app!.loader.held("odata.ts"));
    rmSync(join(folder, "odata"), { recursive: true });
    renameSync(join(folder, "odata.ts"), join(dataDir, "odata.ts"));
});

test("Opus round 6: a shared helper that a route imports late is the module's code: a change waits for the card, also after a restart", async () => {
    live("_olate.ts", "export const n = 1;\n");
    live(
        "olate.ts",
        'export default (_h: any, web: any) => { web.route("GET", "n", async () => (await import("./_olate.ts")).n); };\n',
    );
    await onLocked("olate");
    live("_olate.ts", "export const n = 2;\n");
    await assert.rejects(app!.loader.reload("olate.ts"));
    assert.ok(app!.loader.held("olate.ts"), "it waits for a card");
    assert.doesNotMatch(await call("olate"), /ran 2/);
    await app!.close();
    app = await openApp(scriptedModel(), dataDir);
    assert.ok(app.loader.held("olate.ts"), "it still waits after a restart");
    assert.doesNotMatch(await call("olate"), /ran 2/);
});

test("Opus round 6: an edited own .json or .cjs goes live with the next load, also after off and on", async () => {
    const top = {
        ojs: 'import u from "./ojs/u.json" with { type: "json" };',
        ocj: 'import u from "./ocj/u.cjs";',
        orq: 'import { createRequire } from "node:module"; const u = createRequire(import.meta.url)("./orq/u.cjs");',
    };

    app ??= await openApp(scriptedModel(), dataDir);

    for (const [module, line] of Object.entries(top)) {
        const save = (version: number) =>
            live(
                module === "ojs" ? "ojs/u.json" : `${module}/u.cjs`,
                module === "ojs" ? `{"n":${version}}` : `module.exports = { n: ${version} };`,
            );

        save(1);
        live(
            `${module}.ts`,
            `${line}\nexport default (_h: any, web: any) => { web.route("GET", "n", () => u.n); };\n`,
        );
        await app.setExtensionEnabled(owner(app), `${module}.ts`, true);
        assert.equal(await call(module), "ran 1", module);
        save(2);
        await app.loader.reload(`${module}.ts`);
        assert.equal(await call(module), "ran 2", module);
        save(3);
        await app.setExtensionEnabled(owner(app), `${module}.ts`, false);
        await app.setExtensionEnabled(owner(app), `${module}.ts`, true);
        assert.equal(await call(module), "ran 3", `${module} after off and on`);
    }
});

test("Opus round 6: a changed file outside the folder that Node keeps asks for a restart; the version before stays", async () => {
    const lib = away("kept.ts", "export const n = 1;\n");

    live(
        "okept.ts",
        `import { n } from ${JSON.stringify(lib)};\nexport default (_h: any, web: any) => { web.route("GET", "n", () => n); };\n`,
    );
    app ??= await openApp(scriptedModel(), dataDir);
    await app.setExtensionEnabled(owner(app), "okept.ts", true);
    writeFileSync(lib, "export const n = 2;\n");
    await assert.rejects(app.loader.reload("okept.ts"), /restart Pi Pocket to load the changed/);
    assert.equal(await call("okept"), "ran 1");
});
