// What Pi Pocket's own modules declare (`extensions/<name>/plugin.json`): that it reads, that it says what the loader
// and the library say today, that each installed tool is declared, and that a declaration grants nothing.
import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRegistry } from "@earendil-works/pi-durable";
import type { PocketHost } from "../src/server/host.ts";
import { parsePluginMetadata, PLUGIN_FILE, PluginCatalog } from "../src/server/plugin-metadata.ts";
import { BUILT_IN_TOOLS, ExtensionLoader } from "../src/server/reload.ts";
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

test("the declarations give the order, titles, and first state that the loader gives", () => {
    const old = listed(() => undefined);
    const fresh = listed(() => false);

    assert.deepEqual(
        catalog.inOrder(files),
        old.map((module) => module.file),
    );

    for (const [at, module] of old.entries()) {
        const { file, required } = module;

        assert.equal(catalog.get(file)?.title, module.title, `${file}: title`);

        // What is always on is core's to say, so no declaration decides it.
        if (!required) {
            assert.equal(catalog.startsOn(file, false), module.enabled, `${file}: old profile`);
            assert.equal(catalog.startsOn(file, true), fresh[at]!.enabled, `${file}: new profile`);
        }
    }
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

test("the declared tools are the names a drop-in cannot take", () => {
    const kept = [...catalog.tools()].filter((tool) => tool !== "sandbox");

    // `BUILT_IN_TOOLS`, kept by hand, misses Gondolin's `sandbox`: its declaration closes that.
    assert.deepEqual([...kept, ...CORE_TOOLS].sort(), [...BUILT_IN_TOOLS].sort());
    assert.ok(!BUILT_IN_TOOLS.has("sandbox"), "the list has it now: compare it as the others");
});

test("each tool that a module installs is one that it declares", async () => {
    const app = await openApp(scriptedModel(), join(root, "all-on"));

    try {
        for (const module of app.loader.list()) {
            if (!module.enabled) {
                await app.setExtensionEnabled(owner(app), module.file, true);
            }
        }

        const modules = app.loader.list();
        const unused = catalog.tools();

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

            assert.deepEqual(
                installed.filter((tool) => !declared.includes(tool)),
                [],
                `${file} installs only what it declares`,
            );
        }

        // Old sessions hold calls of this one, so its name stays taken (`legacyInline`).
        assert.deepEqual([...unused], ["artifact_inline"]);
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
