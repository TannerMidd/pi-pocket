// The normal flows of the trace rule (beta 5), as 1 matrix: 1 or 2 approved modules use the same package, the same
// outside file, or the same shared `_*` helper, by a top-level `require`, a late `require` in a route, or a late
// `import()`. Each library also calls `require` again inside a function. After an edit of another module, a reload,
// a restart in a new process and off then on, every approved module runs, and none waits for a card.
import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { activation } from "../src/server/extension-switches.ts";

const dataDir = join(root, "trace-flows");
const folder = join(dataDir, "extensions");
let app: Awaited<ReturnType<typeof openApp>> | undefined;

after(async () => {
    await app?.close();
    cleanUp();
});

const save = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
};

/** A library that requires a second file at once and again inside a function. */
const LIBRARY = (next: string) =>
    `const b = require("${next}");\nmodule.exports = { n: b.n, lazy: () => require("${next}").n };\n`;

/** Where each kind of shared file lives, and how a module names it. */
const kinds = {
    pkg: (id: string) => {
        save(join(dataDir, "node_modules", `fp${id}`, "index.js"), LIBRARY("./b.js"));
        save(join(dataDir, "node_modules", `fp${id}`, "b.js"), "module.exports = { n: 1 };\n");

        return `fp${id}`;
    },
    out: (id: string) => {
        save(join(dataDir, "outside", `fo${id}`, "u.cjs"), LIBRARY("./v.cjs"));
        save(join(dataDir, "outside", `fo${id}`, "v.cjs"), "module.exports = { n: 1 };\n");

        return `../outside/fo${id}/u.cjs`;
    },
    // A package in the module's own `node_modules` folder, which a file of its folder requires by its name (Opus and
    // Neon round 12). Only for 1 module: another module's folder is outside code.
    ownpkg: (id: string) => {
        const pkg = join(folder, `f${id}0`, "node_modules", `fq${id}`);

        save(join(pkg, "index.js"), LIBRARY("./b.js"));
        save(join(pkg, "b.js"), "module.exports = { n: 1 };\n");
        // Not `module.exports = require(…)`: see the round 12 report (Node's re-export cache after a reload).
        save(
            join(folder, `f${id}0`, "bridge.cjs"),
            `const p = require("fq${id}");\nmodule.exports = { n: p.n, lazy: p.lazy };\n`,
        );

        return `./f${id}0/bridge.cjs`;
    },
    // A file that is `module.exports = require(X)` (the round 12 re-export case): a package, and an outside file.
    repkg: (id: string) => {
        save(
            join(dataDir, "node_modules", `fr${id}`, "index.js"),
            'module.exports = require("./lib.js");\n',
        );
        save(join(dataDir, "node_modules", `fr${id}`, "lib.js"), LIBRARY("./b.js"));
        save(join(dataDir, "node_modules", `fr${id}`, "b.js"), "module.exports = { n: 1 };\n");

        return `fr${id}`;
    },
    reout: (id: string) => {
        save(
            join(dataDir, "outside", `fs${id}`, "u.cjs"),
            'module.exports = require("./lib.cjs");\n',
        );
        save(join(dataDir, "outside", `fs${id}`, "lib.cjs"), LIBRARY("./v.cjs"));
        save(join(dataDir, "outside", `fs${id}`, "v.cjs"), "module.exports = { n: 1 };\n");

        return `../outside/fs${id}/u.cjs`;
    },
    // The module's own `.cjs` that re-exports another own file. Only for 1 module.
    reown: (id: string) => {
        save(join(folder, `f${id}0`, "re.cjs"), 'module.exports = require("./lib.cjs");\n');
        save(join(folder, `f${id}0`, "lib.cjs"), LIBRARY("./b.cjs"));
        save(join(folder, `f${id}0`, "b.cjs"), "module.exports = { n: 1 };\n");

        return `./f${id}0/re.cjs`;
    },
    // A `require` of a folder: Node loads its `index.js`. Outside the module, and in its own folder (1 module only).
    dirout: (id: string) => {
        save(join(dataDir, "outside", `fd${id}`, "index.js"), LIBRARY("./b.js"));
        save(join(dataDir, "outside", `fd${id}`, "b.js"), "module.exports = { n: 1 };\n");

        return `../outside/fd${id}`;
    },
    dirown: (id: string) => {
        save(join(folder, `f${id}0`, "dirmod", "sub", "index.js"), LIBRARY("./b.js"));
        save(join(folder, `f${id}0`, "dirmod", "sub", "b.js"), "module.exports = { n: 1 };\n");

        return `./f${id}0/dirmod/sub`;
    },
    helper: (id: string) => {
        save(join(folder, `_fh${id}.cjs`), LIBRARY(`./_fh${id}b.cjs`));
        save(join(folder, `_fh${id}b.cjs`), "module.exports = { n: 1 };\n");

        return `./_fh${id}.cjs`;
    },
} as const;

/** How a module uses the library: the route answers `n + lazy()`, so 2. */
const uses = {
    top: (name: string) => ({
        top: `const lib = req(${JSON.stringify(name)});`,
        route: "lib.n + lib.lazy()",
    }),
    require: (name: string) => ({
        top: "",
        route: `req(${JSON.stringify(name)}).n + req(${JSON.stringify(name)}).lazy()`,
    }),
    import: (name: string) => ({
        top: "",
        route: `(await import(${JSON.stringify(name)})).default.n + (await import(${JSON.stringify(name)})).default.lazy()`,
    }),
} as const;

function source(use: { top: string; route: string }, version: number): string {
    return `import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
${use.top}
// version ${version}
export default (_h: any, web: any) => { web.route("GET", "n", async () => ${use.route}); };
`;
}

/** Turn a module on, in an app whose edits go live with no card ("Let Pi update this app" on). */
async function turnOn(module: string) {
    save(
        join(folder, module, "pocket.json"),
        JSON.stringify({ name: module, api: 3, app: `ap${module}` }),
    );
    await app!.setExtensionEnabled(owner(app!), `${module}.ts`, true);
    app!.config.setExtensionEnabled(
        `${module}.ts`,
        true,
        activation(app!, `${module}.ts`, `ap${module}#1`),
    );
    app!.config.setPiUpdates(`ap${module}#1`, true);
}

async function answer(module: string): Promise<unknown> {
    const route = app!.webs.live(`${module}.ts`)?.routes[0];

    if (route === undefined) {
        return `not live: ${app!.loader.list().find((each) => each.file === `${module}.ts`)?.error ?? ""}`;
    }

    return Promise.resolve()
        .then(() => route.handle({} as never))
        .catch((error: Error) => `refused: ${error.message}`);
}

/** Every module runs, answers 2, and waits for no card. Code outside its own files is trusted (the beta 5 rule). */
async function allRun(modules: readonly string[], step: string) {
    for (const module of modules) {
        assert.equal(await answer(module), 2, `${module} ${step}`);
        assert.ok(app!.webs.live(`${module}.ts`), `${module} ${step}: it runs`);
        assert.ok(!app!.loader.held(`${module}.ts`), `${module} ${step}: no card`);
    }
}

for (const [kind, place] of Object.entries(kinds)) {
    for (const [how, use] of Object.entries(uses)) {
        // An ES `import` of a folder is no Node feature.
        if (kind.startsWith("dir") && how === "import") {
            continue;
        }

        for (const count of ["ownpkg", "reown", "dirown"].includes(kind) ? [1] : [1, 2]) {
            test(`${count} module(s), ${kind}, ${how}`, async () => {
                app ??= await openApp(scriptedModel(), dataDir);

                const id = `${kind}${how}${count}`;
                const name = place(id);
                const modules = Array.from({ length: count }, (_, at) => `f${id}${at}`);
                const other = `f${id}other`;
                const versions = new Map<string, number>();
                const write = (module: string, text: string) =>
                    save(join(folder, `${module}.ts`), text);

                write(
                    other,
                    'export default (_h: any, web: any) => { web.route("GET", "n", () => 2); };\n',
                );
                await turnOn(other);

                for (const module of modules) {
                    write(module, source(use(name), 0));
                    versions.set(module, 0);
                    await turnOn(module);
                }

                await allRun(modules, "on");

                // Pi edits another module: the others keep running.
                write(
                    other,
                    `export default (_h: any, web: any) => { web.route("GET", "n", () => 2); };\n// 1\n`,
                );
                await app.loader.reload(`${other}.ts`);
                await allRun(modules, "after an edit of another module");

                // Pi edits each module: a reload.
                for (const module of modules) {
                    versions.set(module, versions.get(module)! + 1);
                    write(module, source(use(name), versions.get(module)!));
                    await app.loader.reload(`${module}.ts`);
                }

                await allRun(modules, "after a reload");

                // A restart in a new process: Node keeps nothing from this one.
                await app.close();
                app = undefined;

                const child = spawnSync(
                    process.execPath,
                    [
                        join(import.meta.dirname, "fixtures", "trace-restart.ts"),
                        dataDir,
                        ...modules,
                    ],
                    {
                        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
                        encoding: "utf8",
                        timeout: 60000,
                    },
                );
                const answers = JSON.parse(
                    child.stdout.trim().split("\n").at(-1) ?? "{}",
                ) as Record<string, unknown>;

                for (const module of modules) {
                    assert.equal(
                        answers[module],
                        2,
                        `${module} after a restart: ${child.stderr.slice(-300)}`,
                    );
                }

                app = await openApp(scriptedModel(), dataDir);
                await allRun(modules, "after a restart");

                // Off, then on.
                for (const module of modules) {
                    await app.setExtensionEnabled(owner(app), `${module}.ts`, false);
                    await app.setExtensionEnabled(owner(app), `${module}.ts`, true);
                }

                await allRun(modules, "after off and on");
            });
        }
    }
}
