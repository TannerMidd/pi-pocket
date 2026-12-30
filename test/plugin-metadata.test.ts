// What Pi Pocket's own modules declare (`extensions/<name>/plugin.json`): that it reads, that the loader and
// the library go by it, that each installed tool is declared, and that a declaration grants nothing.
import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRegistry } from "@earendil-works/pi-durable";
import { ConfigStore } from "../src/server/config.ts";
import type { PocketHost } from "../src/server/host.ts";
import { parsePluginMetadata, PLUGIN_FILE, PluginCatalog } from "../src/server/plugin-metadata.ts";
import { BUILT_IN_MODULES, BUILT_IN_TOOLS, ExtensionLoader } from "../src/server/reload.ts";
// @ts-expect-error: browser module without declarations.
import * as details from "../web/feature-details.js";
// @ts-expect-error: browser module without declarations.
import * as library from "../web/sheets/extension-library-model.js";

after(cleanUp);

const directory = fileURLToPath(new URL("../src/server/extensions/", import.meta.url));
const files = readdirSync(directory).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("_"),
);
const catalog = new PluginCatalog(directory, files);

/** Pi's own tools, which core installs and no module declares. */
const CORE_TOOLS = ["read", "write", "edit", "bash"];

/** The modules as the loader lists them, in a profile where the owner has not chosen. */
const listed = (choice: () => boolean | undefined) =>
    new ExtensionLoader(createRegistry(), {} as PocketHost, { builtIn: directory }, choice).list();

const valid = {
    title: "Desk",
    order: 10,
    default: "off",
    library: { group: "Work & safety", icon: "grid", line: "A desk.", order: 10 },
};

let folders = 0;

/** A catalog of made-up modules: each name with its declaration, as text or as an object, or none. */
function made(entries: Record<string, unknown>): PluginCatalog {
    const folder = join(root, `plugins-${++folders}`);

    for (const [name, entry] of Object.entries(entries)) {
        mkdirSync(join(folder, name), { recursive: true });

        if (entry !== undefined) {
            writeFileSync(
                join(folder, name, PLUGIN_FILE),
                typeof entry === "string" ? entry : JSON.stringify(entry),
            );
        }
    }

    return new PluginCatalog(
        folder,
        Object.keys(entries).map((name) => `${name}.ts`),
    );
}

test("each module of the app declares itself, and no declaration is without its module", () => {
    assert.deepEqual([...catalog.problems], []);

    for (const file of files) {
        assert.ok(catalog.get(file) !== undefined, `${file} has a ${PLUGIN_FILE}`);
    }

    const declared = readdirSync(directory).filter((name) =>
        existsSync(join(directory, name, PLUGIN_FILE)),
    );

    assert.deepEqual(declared.map((name) => `${name}.ts`).sort(), [...files].sort());
});

test("the loader takes a module's title, place, and first state from its declaration, and a saved choice wins", () => {
    const folder = join(root, "declared");
    const dropIn = join(root, "declared-drop-ins");

    const declare = (at: string, name: string, entry?: object) => {
        mkdirSync(join(at, name), { recursive: true });
        writeFileSync(join(at, `${name}.ts`), `/** ${name}. */\nthrow new Error("${name} ran");\n`);

        if (entry !== undefined) {
            writeFileSync(join(at, name, PLUGIN_FILE), JSON.stringify({ ...valid, ...entry }));
        }
    };

    declare(folder, "last", { title: "Last", order: 30, default: "on" });
    declare(folder, "first", { title: "First", order: 10, default: "off" });
    declare(folder, "bad", { order: "20" });
    declare(folder, "bare");
    // A drop-in says it starts on, and first: nobody reads that.
    declare(dropIn, "mine", { title: "Theirs", order: 0, default: "on" });

    const choices = new Map<string, boolean>();
    const notices: string[] = [];
    const loader = new ExtensionLoader(
        createRegistry(),
        {} as PocketHost,
        { builtIn: folder, dropIn },
        (file) => choices.get(file),
        { notify: (_level, message) => notices.push(message) },
    );
    const rows = () => loader.list().map(({ title, enabled }) => [title, enabled]);

    assert.deepEqual(rows(), [
        ["First", false],
        ["Last", true],
        ["bad", false],
        ["bare", true],
        ["mine", false],
    ]);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /bad\.ts/);

    choices.set("first.ts", true).set("last.ts", false).set("bad.ts", true).set("bare.ts", false);
    assert.deepEqual(
        rows().map(([, enabled]) => enabled),
        [true, false, true, false, false],
    );
    assert.equal(notices.length, 1, "a declaration is read once, not for each list");
});

test("declared commands are words for people: they say which module, and whether it runs", () => {
    const folder = join(root, "commands");
    const dropIn = join(root, "commands-drop-ins");

    for (const [at, name, commands] of [
        [folder, "desk", ["desk", "tidy"]],
        [folder, "plain", undefined],
        [dropIn, "mine", ["until"]],
    ] as const) {
        mkdirSync(join(at, name), { recursive: true });
        writeFileSync(join(at, `${name}.ts`), "export default () => [];\n");
        writeFileSync(
            join(at, name, PLUGIN_FILE),
            JSON.stringify({ ...valid, order: name === "desk" ? 1 : 2, title: name, commands }),
        );
    }

    const loader = new ExtensionLoader(
        createRegistry(),
        {} as PocketHost,
        { builtIn: folder, dropIn },
        () => true,
    );

    // None is installed yet. A drop-in's own declaration says nothing.
    assert.deepEqual(loader.declaredCommands(), [
        { name: "desk", module: "desk", title: "desk", on: false },
        { name: "tidy", module: "desk", title: "desk", on: false },
    ]);
    assert.throws(() => parsePluginMetadata(JSON.stringify({ ...valid, commands: ["/desk"] })));
    assert.throws(() =>
        parsePluginMetadata(
            JSON.stringify({ ...valid, commands: Array.from({ length: 21 }, (_, at) => `c${at}`) }),
        ),
    );
});

test("a new profile starts only what is declared on, and a choice from before wins", () => {
    const config = new ConfigStore(join(root, "fresh"));
    const on = () => files.filter((file) => config.extensionChoice(file) !== false).sort();

    // Always on, or chosen for a new profile (`updates.ts`), or declared on.
    assert.deepEqual(on(), [
        "customization.ts",
        "pocket-artifact-views.ts",
        "pocket-automations.ts",
        "pocket-composer.ts",
        "pocket-diff-fences.ts",
        "pocket-files.ts",
        "pocket-home.ts",
        "pocket-navigation.ts",
        "pocket-peeks.ts",
        "pocket-progress.ts",
        "pocket-running.ts",
        "pocket-session-menu.ts",
        "pocket-sessions.ts",
        "pocket-topbar.ts",
        "pocket-transcript.ts",
        "pocket-widget-views.ts",
        "pocket-workspace.ts",
        "updates.ts",
    ]);
    assert.equal(config.extensionChoice("somebodys.ts"), false);

    config.setExtensionEnabled("customization.ts", false);
    config.setExtensionEnabled("goals.ts", true);
    assert.deepEqual(on(), [
        "goals.ts",
        "pocket-artifact-views.ts",
        "pocket-automations.ts",
        "pocket-composer.ts",
        "pocket-diff-fences.ts",
        "pocket-files.ts",
        "pocket-home.ts",
        "pocket-navigation.ts",
        "pocket-peeks.ts",
        "pocket-progress.ts",
        "pocket-running.ts",
        "pocket-session-menu.ts",
        "pocket-sessions.ts",
        "pocket-topbar.ts",
        "pocket-transcript.ts",
        "pocket-widget-views.ts",
        "pocket-workspace.ts",
        "updates.ts",
    ]);
});

test("the declarations give the library's rows and the features' needs", () => {
    const { featureDetails } = details as { featureDetails: Map<string, { needs?: string[] }> };
    const { libraryRows, iconOf } = library as {
        libraryRows(modules: unknown[]): { file: string; group: string; line: string }[];
        iconOf(module: unknown): string;
    };
    const modules = listed(() => undefined);
    const rows = libraryRows(modules);

    assert.deepEqual(
        [...files].sort((a, b) => catalog.get(a)!.library.order - catalog.get(b)!.library.order),
        rows.map((row) => row.file),
    );

    for (const { file, group, line } of rows) {
        const row = catalog.get(file)!.library;
        const icon = iconOf(modules.find((module) => module.file === file));

        assert.deepEqual([row.group, row.line, row.icon], [group, line, icon], file);
        assert.deepEqual(catalog.needs(file), featureDetails.get(file)?.needs ?? [], file);
    }
});

test("the declared tools and Pi's own are the names a drop-in cannot take", () => {
    assert.deepEqual([...BUILT_IN_TOOLS].sort(), [...catalog.tools(), ...CORE_TOOLS].sort());
    assert.deepEqual([...BUILT_IN_MODULES].map((name) => `${name}.ts`).sort(), [...files].sort());
});

test("each tool that a module installs is one that it keeps, but for the one written down", async () => {
    const app = await openApp(scriptedModel(), join(root, "all-on"));

    try {
        for (const module of app.loader.list()) {
            if (!module.enabled) {
                await app.setExtensionEnabled(owner(app), module.file, true);
            }
        }

        const modules = app.loader.list();
        const unused = catalog.tools();
        const notKept: Record<string, string[]> = {};

        assert.deepEqual(
            modules.filter((module) => module.error !== undefined).map((module) => module.file),
            [],
        );

        for (const { file, extensions } of modules) {
            const installed = extensions.flatMap((extension) => extension.tools);
            // Freehand puts its own `bash` in the place of Pi's: the one module that replaces a tool of core's.
            const declared = [
                ...(catalog.get(file)?.tools ?? []),
                ...(file === "freehand.ts" ? ["bash"] : []),
            ];

            for (const tool of installed) {
                unused.delete(tool);
            }

            const others = installed.filter((tool) => !declared.includes(tool));

            if (others.length > 0) {
                notKept[file] = others;
            }
        }

        // Free for a drop-in while Gondolin is off, as before there were declarations. Add no more here.
        assert.deepEqual(notKept, { "gondolin.ts": ["sandbox"] });

        // Old sessions hold calls of this one, so its name stays taken (`legacyInline`).
        assert.deepEqual([...unused], ["artifact_inline"]);
    } finally {
        await app.close();
    }
});

test("a drop-in can use a tool name no module keeps, until the module with that tool runs", async () => {
    const dataDir = join(root, "same-tool");

    mkdirSync(join(dataDir, "extensions"), { recursive: true });
    writeFileSync(
        join(dataDir, "extensions", "mine.ts"),
        `import { defineExtension, defineTool } from "@earendil-works/pi-durable";
export default () => defineExtension({ name: "mine", tools: [defineTool({
    name: "sandbox", description: "Mine.", parameters: { type: "object", properties: {} }, execute: async () => ({ output: [] }),
})] });
`,
    );

    const app = await openApp(scriptedModel(), dataDir);
    const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);

    try {
        await turn("mine.ts", true);
        assert.deepEqual(
            app.loader
                .list()
                .find((module) => module.file === "mine.ts")
                ?.extensions.flatMap((extension) => extension.tools),
            ["sandbox"],
        );
        await turn("mine.ts", false);
        await turn("gondolin.ts", true);
        await assert.rejects(
            turn("mine.ts", true),
            /gondolin\.ts already has a tool named sandbox/,
        );
    } finally {
        await app.close();
    }
});

test("a declaration cannot make its module required, open it to more people, or say anything else unknown", () => {
    parsePluginMetadata(JSON.stringify(valid));

    for (const extra of [
        { required: true },
        { access: "view" },
        { invited: true },
        { safeMode: true },
        { default: "required" },
        { tools: ["Not A Name"] },
        { needs: ["../guard"] },
        { order: -1 },
    ]) {
        assert.throws(
            () => parsePluginMetadata(JSON.stringify({ ...valid, ...extra })),
            JSON.stringify(extra),
        );
    }
});

test("a module without a declaration starts as a new file always did, and one that does not read stays off", () => {
    const some = made({
        zebra: undefined,
        apple: undefined,
        desk: { ...valid, default: "on" },
        broken: "{",
        large: `${JSON.stringify(valid)}${" ".repeat(20_000)}`,
    });

    assert.deepEqual(some.inOrder(["zebra.ts", "desk.ts", "apple.ts"]), [
        "desk.ts",
        "apple.ts",
        "zebra.ts",
    ]);
    assert.deepEqual([...some.problems.keys()], ["broken.ts", "large.ts"]);

    for (const [file, old, fresh] of [
        ["apple.ts", true, false],
        ["desk.ts", true, true],
        ["broken.ts", false, false],
        ["large.ts", false, false],
    ] as const) {
        assert.equal(some.startsOn(file, false), old, `${file}: old profile`);
        assert.equal(some.startsOn(file, true), fresh, `${file}: new profile`);
    }
});

test("two modules cannot have one place or one tool, or need what is not there, or need themselves", () => {
    const entry = (order: number, more: object = {}) => ({ ...valid, order, ...more });
    const { problems } = made({
        a: entry(1, { tools: ["look"] }),
        b: entry(1),
        c: entry(2, { tools: ["look"] }),
        d: entry(3, { needs: ["nobody"] }),
        e: entry(4, { needs: ["f"] }),
        f: entry(5, { needs: ["e"] }),
        g: entry(6, { needs: ["f"] }),
    });

    assert.deepEqual([...problems.keys()].sort(), ["b.ts", "c.ts", "d.ts", "e.ts", "f.ts"]);
});

test("a link in the declaration's place is not followed", (t) => {
    const folder = join(root, "linked");

    mkdirSync(join(folder, "desk"), { recursive: true });
    writeFileSync(join(folder, "elsewhere.json"), JSON.stringify(valid));

    try {
        symlinkSync(join(folder, "elsewhere.json"), join(folder, "desk", PLUGIN_FILE));
    } catch {
        t.skip("this system makes no links");

        return;
    }

    const linked = new PluginCatalog(folder, ["desk.ts"]);

    assert.equal(linked.get("desk.ts"), undefined);
    assert.ok(linked.problems.has("desk.ts"));
});
