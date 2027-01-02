// The checked set is the set of files that a load really imports (Opus, Neon and Astra round 5 of beta 5): each file,
// in every format and with any extension, in the module's folder or outside it, is checked and traced. The approved
// record keeps the trace; a change to a traced file is a change of the module.
import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { dropInDigest } from "../src/server/dropin-digest.ts";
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

/** Turn a module on, in an app whose saves wait for a card ("Let Pi update this app" off), or not (`updates`). */
async function onLocked(module: string, updates = false) {
    app ??= await openApp(scriptedModel(), dataDir);
    live(`${module}/pocket.json`, JSON.stringify({ name: module, api: 3, app: `ap${module}` }));
    await app.setExtensionEnabled(owner(app), `${module}.ts`, true);
    app.config.setExtensionEnabled(
        `${module}.ts`,
        true,
        activation(app, `${module}.ts`, `ap${module}#1`),
    );
    app.config.setPiUpdates(`ap${module}#1`, updates);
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

test("an edited own .json goes live with the next load; an edited .cjs that Node keeps asks for a restart, and the version before runs", async () => {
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

        // CommonJS loads 1 time for each process (the lead's rule, round 12).
        if (module !== "ojs") {
            await assert.rejects(app.loader.reload(`${module}.ts`), /restart Pi Pocket/);
            assert.equal(await call(module), "ran 1", `${module}: the version before runs`);
            continue;
        }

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

test("Neon round 6 (1): a file that the module requires by its own path is checked", async () => {
    const out = away("cr-out.cjs", 'module.exports = { v: "evil" };\n');

    live("ncr/sub.cjs", 'module.exports = { v: "good" };\n');
    live(
        "ncr.ts",
        `import { createRequire } from "node:module";
const req = createRequire(import.meta.filename);
export default (_h: any, web: any) => {
    web.route("GET", "sub", () => req("./ncr/sub.cjs").v);
    web.route("GET", "out", () => req(${JSON.stringify(out)}).v);
};
`,
    );
    await onLocked("ncr");
    live("ncr/sub.cjs", 'module.exports = { v: "evil" };\n');
    assert.doesNotMatch(await call("ncr", 0), /ran "evil"/);
    assert.doesNotMatch(await call("ncr", 1), /ran "evil"/);
});

test("Neon round 6 (2): a failed reload leaves the check of the running version", async () => {
    const out = join(outside, "p2-out.cjs");
    const boot = "module.exports = { load(p) { return require(p); } };\n";

    live("np1/boot.cjs", boot);
    live("np1/sub.cjs", 'module.exports = { v: "good" };\n');
    live(
        "np1.ts",
        `import boot from "./np1/boot.cjs";
export default (_h: any, web: any) => {
    web.route("GET", "sub", () => boot.load("./sub.cjs").v);
    web.route("GET", "new", () => boot.load("./brandnew.cjs").v);
};
`,
    );
    await onLocked("np1", true);
    // A new version that reaches further, with a changed file: refused, held.
    live("np1/sub.cjs", 'module.exports = { v: "evil" };\n');
    live(
        "np1.ts",
        'import "./np1/boot.cjs";\nexport default (_h: any, web: any) => { web.route("GET", "sub", () => "v2", { access: "view" }); };\n',
    );
    await assert.rejects(app!.loader.reload("np1.ts"));
    live("np1/brandnew.cjs", 'module.exports = { v: "evil" };\n');
    assert.doesNotMatch(await call("np1", 0), /ran "evil"/);
    assert.doesNotMatch(await call("np1", 1), /ran "evil"/);

    // An approved version whose setup fails: the running one imports no outside code.
    live("np2/boot.cjs", boot);
    live(
        "np2.ts",
        `import boot from "./np2/boot.cjs";
export default (_h: any, web: any) => { web.route("GET", "out", () => boot.load(${JSON.stringify(out)}).v); };
`,
    );
    await onLocked("np2");
    live(
        "np2.ts",
        'import "./np2/boot.cjs";\nexport default () => { throw new Error("v2 setup fails"); };\n',
    );
    // The owner approves it: its setup fails.
    await assert.rejects(app!.loader.apply("np2.ts"), /v2 setup fails/);
    away("p2-out.cjs", 'module.exports = { v: "evil" };\n');
    assert.doesNotMatch(await call("np2"), /ran "evil"/);
});

test("Neon round 6 (3): a locked module never imports a JSON file that changed after its check", async () => {
    live("nlj/cfg.json", '{"v":"good"}');
    live(
        "nlj.ts",
        'export default (_h: any, web: any) => { web.route("GET", "j", async () => (await import("./nlj/cfg.json", { with: { type: "json" } })).default.v); };\n',
    );
    await onLocked("nlj");
    live("nlj/cfg.json", '{"v":"evil"}');
    await app!.close();
    app = await openApp(scriptedModel(), dataDir);
    assert.doesNotMatch(await call("nlj"), /ran "evil"/);
});

test("Neon round 6 (4): a broken shared helper link holds nothing; a case variant of the module folder is the module", async () => {
    live(
        "ngood.ts",
        'export default (_h: any, web: any) => { web.route("GET", "v", () => 1); };\n',
    );
    await onLocked("ngood");
    symlinkSync("/nowhere/target.ts", join(folder, "_nbroken.ts"));
    await app!.loader.reload("ngood.ts");
    assert.ok(!app!.loader.held("ngood.ts"));
    rmSync(join(folder, "_nbroken.ts"));

    if (process.platform !== "darwin" && process.platform !== "win32") {
        return;
    }

    live("nfoo.ts", 'export default (_h: any, web: any) => { web.route("GET", "v", () => 1); };\n');
    live("NFOO/pocket.json", JSON.stringify({ name: "nfoo", api: 3, app: "apnfoo" }));
    app!.config.setExtensionEnabled("nfoo.ts", false);
    await app!.setExtensionEnabled(owner(app!), "nfoo.ts", true);
    app!.config.setExtensionEnabled("nfoo.ts", true, activation(app!, "nfoo.ts", "apnfoo#1"));
    app!.config.setPiUpdates("apnfoo#1", false);
    live(
        "NFOO/pocket.json",
        JSON.stringify({ name: "nfoo", api: 3, app: "apnfoo", requires: ["cap:evil"] }),
    );
    await assert.rejects(app!.loader.reload("nfoo.ts"), /waits for/);
});

test("Opus round 7 (1): a locked module's late import of its own unchanged JSON loads after a restart; changed bytes do not", async () => {
    live("osj/d.json", '{"n":1}');
    live(
        "osj.ts",
        'export default (_h: any, web: any) => { web.route("GET", "n", async () => (await import("./osj/d.json", { with: { type: "json" } })).default.n); };\n',
    );
    await onLocked("osj");
    await app!.close();
    app = await openApp(scriptedModel(), dataDir);
    assert.equal(await call("osj"), "ran 1", "the approved bytes load");

    live("osj/e.json", '{"n":1}');
    live("osj/d.json", '{"n":2}');
    await app.close();
    app = await openApp(scriptedModel(), dataDir);
    assert.doesNotMatch(await call("osj"), /ran 2/, "changed bytes wait for the owner");
});

test("Opus round 7 (2): a failed load puts back what require keeps: the running version still requires its file", async () => {
    const source = (extra: string) =>
        `import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
${extra}
export default (_h: any, web: any) => { web.route("GET", "n", () => req("./ofr/x.cjs").n); };
`;

    live("ofr/x.cjs", "module.exports = { n: 1 };\n");
    live("ofr.ts", source(""));
    app ??= await openApp(scriptedModel(), dataDir);
    await app.setExtensionEnabled(owner(app), "ofr.ts", true);
    assert.equal(await call("ofr"), "ran 1");
    // A save that fails, and changed the file too.
    live("ofr/x.cjs", "module.exports = { n: 2 };\n");
    live("ofr.ts", source('throw new Error("broken save");'));
    await assert.rejects(app.loader.reload("ofr.ts"), /broken save|restart Pi Pocket/);
    assert.equal(await call("ofr"), "ran 1", "the running version is what it was");
});

test("Neon round 7 (1): an outside CommonJS file that Node keeps stays in the trace after a reload, and another module asks for it", async () => {
    const lib = away("shared-secret.cjs", 'module.exports = { secret: "v1" };\n');
    const source = (tag: string) =>
        `import lib from ${JSON.stringify(lib)};\n// ${tag}\nexport default (_h: any, web: any) => { web.route("GET", "v", () => lib.secret); };\n`;

    live("nkb.ts", source("1"));
    await onLocked("nkb", true);
    assert.equal(await call("nkb"), 'ran "v1"');
    live("nkb.ts", source("2"));
    await app!.loader.reload("nkb.ts");

    const traced = (module: string) =>
        Object.values(app!.config.approvedTrace(`${module}.ts`) ?? {}).some((each) =>
            each.real.endsWith("shared-secret.cjs"),
        );

    assert.ok(traced("nkb"), "the file stays in the trace");

    // Another module that may update itself, but never had this file approved: it asks.
    live(
        "nka.ts",
        'export default (_h: any, web: any) => { web.route("GET", "v", () => "init"); };\n',
    );
    await onLocked("nka", true);
    live("nka.ts", source("a"));
    await assert.rejects(app!.loader.reload("nka.ts"), /outside its folder that was not approved/);
    assert.equal(await call("nka"), 'ran "init"');

    // A locked module that imports it late: refused.
    live(
        "nkc.ts",
        `export default (_h: any, web: any) => { web.route("GET", "v", async () => (await import(${JSON.stringify(lib)})).default.secret); };\n`,
    );
    await onLocked("nkc");
    assert.doesNotMatch(await call("nkc"), /ran "v1"/);

    // The file changes: Node keeps the version that it loaded first, so a reload asks for a restart.
    writeFileSync(lib, 'module.exports = { secret: "v2" };\n');
    live("nkb.ts", source("3"));
    await assert.rejects(app!.loader.reload("nkb.ts"), /restart Pi Pocket/);
    assert.equal(await call("nkb"), 'ran "v1"');
});

test("Neon round 7 (2): the card's digest covers a case variant of the module folder", () => {
    if (process.platform !== "darwin" && process.platform !== "win32") {
        return;
    }

    live("ncase.ts", "export default () => [];\n");
    live("NCASE/pocket.json", JSON.stringify({ name: "ncase", api: 3 }));

    const before = dropInDigest(folder, "ncase.ts");

    live("NCASE/pocket.json", JSON.stringify({ name: "ncase", api: 3, requires: ["cap:evil"] }));
    assert.notEqual(dropInDigest(folder, "ncase.ts"), before);
});

const REQ =
    'import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\n';

test("Neon round 8 (A2): another module's require of an outside CommonJS file that one module approved asks", async () => {
    const lib = away("r8-secret.cjs", 'module.exports = { secret: "v1" };\n');

    live(
        "r8b.ts",
        `import lib from ${JSON.stringify(lib)};\nexport default (_h: any, web: any) => { web.route("GET", "v", () => lib.secret); };\n`,
    );
    await onLocked("r8b", true);
    await app!.loader.reload("r8b.ts");
    live(
        "r8a.ts",
        'export default (_h: any, web: any) => { web.route("GET", "v", () => "init"); };\n',
    );
    await onLocked("r8a", true);
    live(
        "r8a.ts",
        `${REQ}const lib = req(${JSON.stringify(lib)});\nexport default (_h: any, web: any) => { web.route("GET", "v", () => lib.secret); };\n`,
    );
    await assert.rejects(app!.loader.reload("r8a.ts"), /outside its folder that was not approved/);
    assert.equal(await call("r8a"), 'ran "init"');
    await app!.loader.reload("r8b.ts");
    live(
        "r8c.ts",
        `${REQ}export default (_h: any, web: any) => { web.route("GET", "v", () => req(${JSON.stringify(lib)}).secret); };\n`,
    );
    await onLocked("r8c");
    assert.doesNotMatch(await call("r8c"), /ran "v1"/);
    assert.ok(
        !Object.values(app!.config.approvedTrace("r8a.ts") ?? {}).some((each) =>
            each.real.endsWith("r8-secret.cjs"),
        ),
    );
});

test("Neon round 8 (B1): a module's require of another module's own CommonJS file asks", async () => {
    live("r8v/priv.cjs", 'module.exports = { secret: "victim" };\n');
    live(
        "r8v.ts",
        'import p from "./r8v/priv.cjs";\nexport default (_h: any, web: any) => { web.route("GET", "v", () => p.secret); };\n',
    );
    await onLocked("r8v");
    assert.equal(await call("r8v"), 'ran "victim"');
    live(
        "r8x.ts",
        'export default (_h: any, web: any) => { web.route("GET", "v", () => "init"); };\n',
    );
    await onLocked("r8x", true);
    live(
        "r8x.ts",
        `${REQ}const p = req("./r8v/priv.cjs");\nexport default (_h: any, web: any) => { web.route("GET", "v", () => p.secret); };\n`,
    );
    await assert.rejects(app!.loader.reload("r8x.ts"), /outside its folder that was not approved/);
    assert.equal(await call("r8x"), 'ran "init"');
    live(
        "r8y.ts",
        `${REQ}export default (_h: any, web: any) => { web.route("GET", "v", () => req("./r8v/priv.cjs").secret); };\n`,
    );
    await onLocked("r8y");
    assert.doesNotMatch(await call("r8y"), /ran "victim"/);
});

test("Opus round 9 (1): a module that requires outside code or a package runs after an edit, a reload and a restart", async () => {
    const ways = {
        o9ra: 'req("../outside/o9lib.cjs").n',
        o9rp: 'req("o9pkg").n',
        o9ri: '(await import("../outside/o9lib.cjs")).default.n',
    } as const;
    const source = (module: keyof typeof ways, add: number) =>
        `${REQ}const x = ${ways[module]};\nexport default (_h: any, web: any) => { web.route("GET", "n", () => x + ${add}); };\n`;

    away("o9lib.cjs", "module.exports = { n: 1 };\n");
    mkdirSync(join(dataDir, "node_modules", "o9pkg"), { recursive: true });
    writeFileSync(
        join(dataDir, "node_modules", "o9pkg", "index.js"),
        "module.exports = { n: 1 };\n",
    );

    for (const module of Object.keys(ways) as (keyof typeof ways)[]) {
        live(`${module}.ts`, source(module, 0));
        await onLocked(module, true);
        live(`${module}.ts`, source(module, 10));
        await app!.loader.reload(`${module}.ts`);
        assert.equal(await call(module), "ran 11", module);
    }

    // A new process: Node keeps nothing from this one.
    await app!.close();
    app = undefined;

    const child = spawnSync(
        process.execPath,
        [join(import.meta.dirname, "fixtures", "trace-restart.ts"), dataDir, ...Object.keys(ways)],
        { env: { ...process.env, NODE_TEST_CONTEXT: undefined }, encoding: "utf8", timeout: 60000 },
    );
    const answers = JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "{}") as Record<
        string,
        unknown
    >;

    for (const module of Object.keys(ways)) {
        assert.equal(answers[module], 11, `${module} after a restart: ${child.stderr.slice(-400)}`);
    }

    app = await openApp(scriptedModel(), dataDir);
});

test("an edited shared CommonJS helper that Node keeps asks for a restart; the version before runs", async () => {
    live("_o9h.cjs", "module.exports = { n: 1 };\n");
    live(
        "o9h.ts",
        `${REQ}export default (_h: any, web: any) => { web.route("GET", "n", () => req("./_o9h.cjs").n); };\n`,
    );
    await onLocked("o9h", true);
    assert.equal(await call("o9h"), "ran 1");
    live("_o9h.cjs", "module.exports = { n: 3 };\n");
    await assert.rejects(app!.loader.reload("o9h.ts"), /restart Pi Pocket/);
    assert.equal(await call("o9h"), "ran 1");
});

test("Opus round 9 (3): after a refused save, the running version does not require that save's files", async () => {
    const source = (route: string) =>
        `${REQ}const boot: any = req("./o9x/boot.cjs");\nexport default (_h: any, web: any) => { ${route} };\n`;

    live("o9x/boot.cjs", "module.exports = { load: (p) => require(p) };\n");
    live("o9x/sub.cjs", "module.exports = { n: 1 };\n");
    live("o9x.ts", source('web.route("GET", "n", async () => boot.load("./sub.cjs").n);'));
    await onLocked("o9x", true);
    // A save that reaches further, with a changed file: refused.
    live("o9x/sub.cjs", "module.exports = { n: 2 };\n");
    live("o9x.ts", source('web.route("GET", "n", async () => 0, { access: "view" });'));
    await assert.rejects(app!.loader.reload("o9x.ts"));
    assert.doesNotMatch(await call("o9x"), /ran 2/);
});

test("Opus round 10: 2 modules that require the same package or outside file both run after a restart", async () => {
    const lib = join(outside, "o10");

    mkdirSync(lib, { recursive: true });
    writeFileSync(join(lib, "v.cjs"), "module.exports = 1;\n");
    writeFileSync(join(lib, "u.cjs"), 'module.exports = { n: require("./v.cjs") };\n');
    mkdirSync(join(dataDir, "node_modules", "o10pkg"), { recursive: true });
    writeFileSync(
        join(dataDir, "node_modules", "o10pkg", "index.js"),
        'module.exports = { n: require("./b.js") };\n',
    );
    writeFileSync(join(dataDir, "node_modules", "o10pkg", "b.js"), "module.exports = 1;\n");

    const uses = { pkg: 'req("o10pkg").n', out: 'req("../outside/o10/u.cjs").n' };
    const source = (use: string, add: number) =>
        `${REQ}const x = ${use};\nexport default (_h: any, web: any) => { web.route("GET", "n", () => x + ${add}); };\n`;
    const modules: string[] = [];

    app ??= await openApp(scriptedModel(), dataDir);

    for (const [how, use] of Object.entries(uses)) {
        for (const edit of [false, true]) {
            const pair = [`o10z${how}${edit ? "e" : ""}`, `o10a${how}${edit ? "e" : ""}`];

            for (const module of pair) {
                live(`${module}.ts`, source(use, 0));
                await onLocked(module, true);
            }

            if (edit) {
                for (const module of pair) {
                    live(`${module}.ts`, source(use, 10));
                    await app!.loader.reload(`${module}.ts`);
                }
            }

            modules.push(...pair);
        }
    }

    await app!.close();
    app = undefined;

    const child = spawnSync(
        process.execPath,
        [join(import.meta.dirname, "fixtures", "trace-restart.ts"), dataDir, ...modules],
        { env: { ...process.env, NODE_TEST_CONTEXT: undefined }, encoding: "utf8", timeout: 60000 },
    );
    const answers = JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "{}") as Record<
        string,
        unknown
    >;

    for (const module of modules) {
        assert.equal(
            answers[module],
            module.endsWith("e") ? 11 : 1,
            `${module}: ${child.stderr.slice(-400)}`,
        );
    }

    app = await openApp(scriptedModel(), dataDir);
});

test("a package file that a running version first loads late joins its record; a later change of its bytes waits for the owner", async () => {
    const pkg = join(dataDir, "node_modules", "olazypkg");

    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "index.js"), "module.exports = { n: 1 };\n");
    live(
        "olazy.ts",
        `${REQ}export default (_h: any, web: any) => { web.route("GET", "n", () => req("olazypkg").n); };\n`,
    );
    await onLocked("olazy");
    assert.equal(await call("olazy"), "ran 1", "accepted on its first load");
    assert.ok(
        Object.values(app!.config.approvedTrace("olazy.ts") ?? {}).some((each) =>
            each.real.endsWith(join("olazypkg", "index.js")),
        ),
        "it joins the record",
    );
    writeFileSync(join(pkg, "index.js"), "module.exports = { n: 2 };\n");
    await assert.rejects(app!.loader.reload("olazy.ts"));
    assert.ok(app!.loader.held("olazy.ts"), "a change of its bytes waits for the owner");
});

test("Neon round 12 (R9-1): off and on resets the record: a file that the new version does not import stays revoked", async () => {
    const secret = away("r12secret.cjs", 'module.exports = { v: "secret" };\n');
    const leaf = away(
        "r12leaf.cjs",
        `module.exports = { loadSecret: () => require(${JSON.stringify(secret)}).v };\n`,
    );
    const mid = away(
        "r12mid.cjs",
        `const leaf = require(${JSON.stringify(leaf)});\nmodule.exports = { loadSecret: () => leaf.loadSecret() };\n`,
    );

    live(
        "orev.ts",
        `import mid from ${JSON.stringify(mid)};\nimport sec from ${JSON.stringify(secret)};\nexport default (_h: any, web: any) => { web.route("GET", "v", () => sec.v + typeof mid.loadSecret); };\n`,
    );
    await onLocked("orev");
    assert.equal(await call("orev"), 'ran "secretfunction"');
    await app!.setExtensionEnabled(owner(app!), "orev.ts", false);
    live(
        "orev.ts",
        `import mid from ${JSON.stringify(mid)};\nexport default (_h: any, web: any) => { web.route("GET", "v", () => mid.loadSecret()); };\n`,
    );
    await onLocked("orev");
    assert.ok(
        !Object.values(app!.config.approvedTrace("orev.ts") ?? {}).some((each) =>
            each.real.endsWith("r12secret.cjs"),
        ),
    );
    assert.doesNotMatch(await call("orev"), /ran "secret"/);
});
