// The host loads exactly the bytes that it checked, and records an approval only after a version goes live (Astra
// round 3 of beta 5): an import of a file that changed since the check fails; a first version that fails records
// nothing, so a later save that reaches further waits for a card.
import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, renameSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

const dataDir = join(root, "approval-bytes");
let app: Awaited<ReturnType<typeof openApp>> | undefined;

after(async () => {
    await app?.close();
    cleanUp();
});

const state = globalThis as {
    firstPause?: () => Promise<void>;
    secondPause?: () => Promise<void>;
    lastLabel?: number;
};

test("an own file that changes during a load is not imported: the version before stays", async () => {
    app = await openApp(scriptedModel(), dataDir);

    const folder = join(dataDir, "extensions");
    const helper = join(folder, "waiter", "label.ts");
    const save = (version: number) => writeFileSync(helper, `export const label = ${version};\n`);

    mkdirSync(join(folder, "waiter"), { recursive: true });
    save(1);
    writeFileSync(
        join(folder, "waiter.ts"),
        `await (globalThis as any).firstPause?.();
const { label } = await import("./waiter/label.ts");
await (globalThis as any).secondPause?.();
export default (_h: any, web: any) => { (globalThis as any).lastLabel = label; web.route("GET", "label", () => ({ label })); };
`,
    );
    writeFileSync(
        join(folder, "waiter", "pocket.json"),
        JSON.stringify({ name: "waiter", api: 3, app: "wait" }),
    );

    const { activation } = await import("../src/server/extension-switches.ts");

    await app.setExtensionEnabled(owner(app), "waiter.ts", true);
    app.config.setExtensionEnabled("waiter.ts", true, activation(app, "waiter.ts", "wait#1"));
    app.config.setPiUpdates("wait#1", false);
    assert.equal(state.lastLabel, 1);

    const before = app.loader.runningVersion("waiter.ts");
    const first = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();

    state.firstPause = () => {
        first.resolve();

        return go.promise;
    };

    const loading = app.loader.reload("waiter.ts").then(
        () => "loaded",
        (error: Error) => error.message,
    );

    // The helper changes after the check and before its import, and goes back before the setup ends.
    await first.promise;
    save(2);
    state.secondPause = async () => save(1);
    go.resolve();

    assert.match(await loading, /changed since it was checked/);
    delete state.firstPause;
    delete state.secondPause;
    assert.equal(app.loader.runningVersion("waiter.ts"), before, "the version before runs");
    assert.equal(state.lastLabel, 1);
});

test("a first version that fails records nothing; a later save that reaches further waits for a card", async () => {
    app ??= await openApp(scriptedModel(), dataDir);

    const folder = join(dataDir, "extensions");

    mkdirSync(join(folder, "bad"), { recursive: true });
    writeFileSync(
        join(folder, "bad.ts"),
        'export default () => { throw new Error("setup failed"); };\n',
    );
    writeFileSync(join(folder, "bad", "pocket.json"), JSON.stringify({ name: "bad", api: 3 }));

    const before = app.config.approvalOf("bad.ts");

    await assert.rejects(app.setExtensionEnabled(owner(app), "bad.ts", true), /setup failed/);
    assert.equal(app.loader.runningVersion("bad.ts"), undefined);
    assert.deepEqual(app.config.approvalOf("bad.ts"), before, "nothing recorded");

    // A save opens a route to viewers: no reach was approved, so it waits for a card.
    writeFileSync(
        join(folder, "bad.ts"),
        'export default (_h: any, web: any) => { web.route("GET", "data", () => ({}), { access: "view" }); };\n',
    );
    await assert.rejects(
        app.loader.reload("bad.ts"),
        /waits for the owner's card|no reach of it was approved yet/,
    );
    assert.equal(app.loader.runningVersion("bad.ts"), undefined);
    assert.equal(app.config.approvedReach("bad.ts"), undefined);
});

test("a drop-in that was never approved waits for its first card, also when it asks for no power", async () => {
    app ??= await openApp(scriptedModel(), dataDir);

    const folder = join(dataDir, "extensions");

    // On in the config, as after an upgrade or a copy into the folder, but never approved: no record.
    mkdirSync(join(folder, "empty"), { recursive: true });
    writeFileSync(
        join(folder, "empty.ts"),
        'export default (_h: any, web: any) => { web.route("GET", "pub", () => ({ ok: 1 }), { access: "view" }); };\n',
    );
    writeFileSync(join(folder, "empty", "pocket.json"), JSON.stringify({ name: "empty", api: 3 }));
    app.config.setExtensionEnabled("empty.ts", true);
    assert.deepEqual(app.config.approvalOf("empty.ts"), {
        digest: undefined,
        powers: undefined,
        reach: undefined,
        trace: undefined,
    });

    await assert.rejects(app.loader.reload("empty.ts"), /waits for the owner's card/);
    assert.ok(app.loader.held("empty.ts"), "it waits for a card");
    assert.equal(app.webs.live("empty.ts"), undefined, "no route of it answers");
    assert.equal(app.customizations.holdSave("empty.ts"), "empty");

    // After a restart too.
    await app.close();
    app = await openApp(scriptedModel(), dataDir);
    assert.ok(app.loader.held("empty.ts"));
    assert.equal(app.webs.live("empty.ts"), undefined);
});

test("a turn-on that a newer save overtakes answers 409, and nothing of it is approved", async () => {
    app ??= await openApp(scriptedModel(), dataDir);
    app.loader.watch();

    const folder = join(dataDir, "extensions");
    const gate = globalThis as { raceGate?: () => Promise<void> };
    const entered = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();

    gate.raceGate = () => {
        entered.resolve();

        return go.promise;
    };

    writeFileSync(
        join(folder, "race.ts"),
        'export default async (_h: any, web: any) => { await (globalThis as any).raceGate?.(); web.route("GET", "v", () => 1); };\n',
    );

    const turning = app.setExtensionEnabled(owner(app), "race.ts", true).then(
        () => "on",
        (error: Error) => error.message,
    );

    await entered.promise;
    writeFileSync(
        join(folder, "race.ts"),
        'export default (_h: any, web: any) => { web.route("GET", "v", () => 2, { access: "view" }); };\n',
    );
    go.resolve();
    assert.match(await turning, /changed on disk while it turned on, so nothing went live/);
    delete gate.raceGate;
    assert.equal(app.config.approvedDigest("race.ts"), undefined, "nothing approved");
    assert.equal(app.config.approvedReach("race.ts"), undefined);
});

test("a restart never approves a save that a reload refused", async () => {
    app ??= await openApp(scriptedModel(), dataDir);

    const folder = join(dataDir, "extensions");

    mkdirSync(join(folder, "mend"), { recursive: true });
    writeFileSync(
        join(folder, "mend.ts"),
        'export default () => { throw new Error("setup failed"); };\n',
    );
    writeFileSync(join(folder, "mend", "pocket.json"), JSON.stringify({ name: "mend", api: 3 }));

    const before = app.config.approvalOf("mend.ts");

    await assert.rejects(app.setExtensionEnabled(owner(app), "mend.ts", true), /setup failed/);
    writeFileSync(
        join(folder, "mend.ts"),
        'export default (_h: any, web: any) => { web.route("GET", "new", () => ({ added: true }), { access: "view" }); };\n',
    );
    await assert.rejects(
        app.loader.reload("mend.ts"),
        /waits for the owner's card|no reach of it was approved yet/,
    );
    assert.equal(app.webs.live("mend.ts"), undefined);

    await app.close();
    app = await openApp(scriptedModel(), dataDir);
    assert.equal(app.webs.live("mend.ts"), undefined, "the refused save does not go live");
    assert.deepEqual(app.config.approvalOf("mend.ts"), before, "nothing approved");
    assert.ok(app.loader.held("mend.ts"), "it waits for a card");
});

// A late dynamic import of a file that changed after the check, in each form (Astra and Opus round 4): the check fails
// closed, by real path, for ESM, CommonJS and JSON, for links, and beside large files that are not code.
for (const [module, what] of [
    ["inner", "local"],
    ["outer", "shared"],
    ["largelog", "big"],
    ["alias", "link"],
    ["legacy", "cjs"],
    ["more", "sharedmjs"],
    ["folder", "dirlink"],
    ["mtscase", "mts"],
    ["jsoned", "json"],
] as const) {
    test(`a late import of changed code is refused: ${what}`, async () => {
        app ??= await openApp(scriptedModel(), dataDir);

        const folder = join(dataDir, "extensions");
        const sub = join(folder, module);
        const file = `${module}.ts`;
        const kind =
            what === "cjs"
                ? "cjs"
                : what === "sharedmjs"
                  ? "mjs"
                  : what === "mts"
                    ? "mts"
                    : what === "json"
                      ? "json"
                      : "ts";
        const path = what.startsWith("shared") ? `_${module}.${kind}` : `${module}/label.${kind}`;
        const helper = join(folder, path);
        const save = (to: string, version: number) =>
            writeFileSync(
                to,
                kind === "cjs"
                    ? `module.exports = { label: ${version} };`
                    : kind === "json"
                      ? JSON.stringify({ label: version })
                      : `export const label = ${version};`,
            );

        mkdirSync(sub, { recursive: true });
        save(helper, 1);

        if (what === "big") {
            const log = join(sub, "debug.log");

            writeFileSync(log, "");
            truncateSync(log, 40 * 1024 * 1024);
        }

        const importOf =
            kind === "json"
                ? `await import("./${path}", { with: { type: "json" } })`
                : `await import("./${path}")`;

        writeFileSync(
            join(folder, file),
            `export default (_h: any, web: any) => { web.route("GET", "label", async () => { const found: any = ${importOf}; return found.label ?? found.default.label; }); };\n`,
        );
        writeFileSync(
            join(sub, "pocket.json"),
            JSON.stringify({ name: module, api: 3, app: module }),
        );
        await app.setExtensionEnabled(owner(app), file, true);

        const route = app.webs.live(file)!.routes[0]!;

        // The change comes after the check and before the late import.
        if (what === "link") {
            const other = join(dataDir, `${module}-another.ts`);

            save(other, 2);
            renameSync(helper, join(dataDir, `${module}-former.ts`));
            symlinkSync(other, helper);
        } else if (what === "dirlink") {
            const other = join(dataDir, `${module}-another`);

            mkdirSync(other);
            save(join(other, "label.ts"), 2);
            renameSync(sub, join(dataDir, `${module}-former`));
            symlinkSync(other, sub);
        } else {
            save(helper, 2);
        }

        const result = await Promise.resolve()
            .then(() => route.handle({} as never))
            .then(
                (value) => `ran ${JSON.stringify(value)}`,
                (error: Error) => error.message,
            );

        assert.doesNotMatch(result, /ran 2/, "the changed code did not run");
        assert.match(
            result,
            /changed since it was checked|not one of the files that were checked|leads to another file|ran 1/,
        );
    });
}

test("a manifest swapped during setup is never read: the load checks the manifest that the check read", async () => {
    app ??= await openApp(scriptedModel(), dataDir);

    const folder = join(dataDir, "extensions");
    const narrow = JSON.stringify({ name: "swapm", api: 3, app: "swapms" });
    const wide = JSON.stringify({
        name: "swapm",
        api: 3,
        app: "swapms",
        browser: {
            entry: "swapm.js",
            access: "view",
            transcript: true,
            editor: true,
            screens: true,
        },
    });
    const manifestPath = join(folder, "swapm", "pocket.json");

    mkdirSync(join(folder, "swapm"), { recursive: true });
    writeFileSync(
        join(folder, "swapm.js"),
        "export const pocketApi = 2; export default () => {};\n",
    );
    writeFileSync(manifestPath, narrow);
    writeFileSync(
        join(folder, "swapm.ts"),
        `import { writeFileSync } from "node:fs";
export default async (_h: any, web: any) => {
    web.client("swapm.js", { access: "view", transcript: true, editor: true, screens: true });
    writeFileSync(${JSON.stringify(manifestPath)}, ${JSON.stringify(wide)});
    setImmediate(() => writeFileSync(${JSON.stringify(manifestPath)}, ${JSON.stringify(narrow)}));
};
`,
    );

    await assert.rejects(app.setExtensionEnabled(owner(app), "swapm.ts", true), /declare browser/);
    assert.equal(app.webs.live("swapm.ts"), undefined, "the wider browser part is not live");
    assert.ok(!(app.config.approvedPowers("swapm.ts") ?? []).includes("browser:view"));
});

test("after a failed turn-on, a save runs no code before its card", async () => {
    app ??= await openApp(scriptedModel(), dataDir);

    const folder = join(dataDir, "extensions");
    const ran = globalThis as { pendRan?: number };

    mkdirSync(join(folder, "pend"), { recursive: true });
    writeFileSync(
        join(folder, "pend", "pocket.json"),
        JSON.stringify({
            name: "pend",
            api: 3,
            data: { tables: { t: { version: 1, fields: { secret: "str" } } } },
        }),
    );
    writeFileSync(
        join(folder, "pend.ts"),
        'export default () => { throw new Error("v1 fail"); };\n',
    );
    await assert.rejects(app.setExtensionEnabled(owner(app), "pend.ts", true), /v1 fail/);

    ran.pendRan = 0;
    writeFileSync(
        join(folder, "pend.ts"),
        "export default () => { (globalThis as any).pendRan = ((globalThis as any).pendRan ?? 0) + 1; };\n",
    );
    await assert.rejects(app.loader.reload("pend.ts"), /waits for the owner's card/);
    assert.equal(ran.pendRan, 0, "no code of the save ran");
    delete ran.pendRan;
});

// A path is bound to its target and bytes at the check (Astra round 5): a link that points to another checked file, a
// hard link, a file that appears, a CommonJS require, import.meta.resolve, and a case variant are refused.
for (const what of [
    "hard",
    "hardreplace",
    "appears",
    "cjsreq",
    "resolve",
    "linklocal",
    "linkshared",
    "uncased",
] as const) {
    test(`a path bound at the check: ${what}`, async () => {
        app ??= await openApp(scriptedModel(), dataDir);

        const folder = join(dataDir, "extensions");
        const module = `edge${what}`;
        const sub = join(folder, module);
        const ext = what === "cjsreq" ? "cjs" : "ts";
        const file = join(sub, `label.${ext}`);
        const other = join(sub, `other.${ext}`);
        const save = (path: string, version: number) =>
            writeFileSync(
                path,
                ext === "cjs"
                    ? `module.exports = { label: ${version} };`
                    : `export const label = ${version};`,
            );

        mkdirSync(sub, { recursive: true });

        if (what !== "appears") {
            save(file, 1);
        }

        if (what === "hard") {
            linkSync(file, other);
        }

        if (what === "linklocal" || what === "hardreplace") {
            save(other, 2);
        }

        if (what === "linkshared") {
            save(join(folder, `_${module}.ts`), 2);
        }

        if (what === "cjsreq") {
            writeFileSync(
                join(sub, "reader.cjs"),
                "module.exports = () => require('./label.cjs').label;",
            );
        }

        const target = `./${module}/label.ts`;
        const reader =
            what === "cjsreq"
                ? "read()"
                : `(await import(${what === "resolve" ? `import.meta.resolve('${target}')` : `'${target}'`})).label`;

        writeFileSync(
            join(folder, `${module}.ts`),
            `${what === "cjsreq" ? `import read from './${module}/reader.cjs';\n` : ""}export default (_h: any, web: any) => web.route("GET", "v", async () => ${reader});\n`,
        );
        writeFileSync(
            join(sub, "pocket.json"),
            JSON.stringify({ name: module, app: module, api: 3 }),
        );
        await app.setExtensionEnabled(owner(app), `${module}.ts`, true);

        const route = app.webs.live(`${module}.ts`)!.routes[0]!;

        if (what === "hard") {
            save(other, 2);
        } else if (what === "linklocal" || what === "linkshared" || what === "hardreplace") {
            renameSync(file, join(dataDir, `${module}-old.ts`));

            if (what === "hardreplace") {
                linkSync(other, file);
            } else {
                symlinkSync(what === "linkshared" ? join(folder, `_${module}.ts`) : other, file);
            }
        } else if (what === "uncased") {
            renameSync(file, join(sub, "Label.ts"));
            save(join(sub, "Label.ts"), 2);
        } else {
            save(file, 2);
        }

        const result = await Promise.resolve()
            .then(() => route.handle({} as never))
            .then(
                (value) => `ran ${JSON.stringify(value)}`,
                (error: Error) => error.message,
            );

        assert.doesNotMatch(result, /ran 2/, "the changed code did not run");
    });
}
