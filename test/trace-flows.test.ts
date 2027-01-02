// The normal flows of the trace rule (beta 5), as 1 matrix: 1 or 2 approved modules use the same package, the same
// outside file, or the same shared `_*` helper, by a top-level `require`, a late `require` in a route, or a late
// `import()`. Each library also calls `require` again inside a function. After an edit of another module, a reload,
// a restart in a new process and off then on, every approved module runs, and none waits for a card.
import { cleanUp, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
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

/**
 * Every module runs and waits for no card. Its route answers 2; or, for an outside file (not a package) that it first
 * imports after it went live, it is refused: new outside code asks the owner (the trace rule), and the module runs on.
 * A package file that it first loads late is accepted: package bytes are trusted on their first load.
 */
async function allRun(modules: readonly string[], late: boolean, step: string) {
    for (const module of modules) {
        expectAnswer(await answer(module), late, `${module} ${step}`);
        assert.ok(app!.webs.live(`${module}.ts`), `${module} ${step}: it runs`);
        assert.ok(!app!.loader.held(`${module}.ts`), `${module} ${step}: no card`);
    }
}

function expectAnswer(got: unknown, late: boolean, what: string) {
    if (late) {
        assert.match(String(got), /outside its folder that was not approved/, what);
    } else {
        assert.equal(got, 2, what);
    }
}

for (const [kind, place] of Object.entries(kinds)) {
    for (const [how, use] of Object.entries(uses)) {
        for (const count of kind === "ownpkg" || kind === "reown" ? [1] : [1, 2]) {
            test(`${count} module(s), ${kind}, ${how}`, async () => {
                app ??= await openApp(scriptedModel(), dataDir);

                const id = `${kind}${how}${count}`;
                // A first late load of an outside file asks; of a package file, it is accepted.
                const late = (kind === "out" || kind === "reout") && how !== "top";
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

                await allRun(modules, late, "on");

                // Pi edits another module: the others keep running.
                write(
                    other,
                    `export default (_h: any, web: any) => { web.route("GET", "n", () => 2); };\n// 1\n`,
                );
                await app.loader.reload(`${other}.ts`);
                await allRun(modules, late, "after an edit of another module");

                // Pi edits each module: a reload.
                for (const module of modules) {
                    versions.set(module, versions.get(module)! + 1);
                    write(module, source(use(name), versions.get(module)!));
                    await app.loader.reload(`${module}.ts`);
                }

                await allRun(modules, late, "after a reload");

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
                    expectAnswer(
                        answers[module],
                        late,
                        `${module} after a restart: ${child.stderr.slice(-300)}`,
                    );
                }

                app = await openApp(scriptedModel(), dataDir);
                await allRun(modules, late, "after a restart");

                // Off, then on.
                for (const module of modules) {
                    await app.setExtensionEnabled(owner(app), `${module}.ts`, false);
                    await app.setExtensionEnabled(owner(app), `${module}.ts`, true);
                }

                await allRun(modules, late, "after off and on");
            });
        }
    }
}

// A module that may not load a file that an approved module uses tries it, and is refused: the approved module keeps
// working, before and after its reload (Neon round 11). By a Pi edit with a top-level `require`, or by a late `require`.
/**
 * A library that requires a second file at once, and again inside a function by another name: so Node asks the hooks
 * which module that later `require` is for.
 */
const VICTIM_LIBRARY = (next: string) =>
    `const b = require("./${next}");\nmodule.exports = { n: b.n, lazy: () => require(require("node:path").join(__dirname, "${next}")).n };\n`;

// A shared helper (`_*`) is shared by design: any module may use it. So it is no case here.
const victimKinds = {
    pkg: (id: string) => {
        save(join(dataDir, "node_modules", `fp${id}`, "index.js"), VICTIM_LIBRARY("b.js"));
        save(join(dataDir, "node_modules", `fp${id}`, "b.js"), "module.exports = { n: 1 };\n");

        return `fp${id}`;
    },
    out: (id: string) => {
        save(join(dataDir, "outside", `fo${id}`, "u.cjs"), VICTIM_LIBRARY("v.cjs"));
        save(join(dataDir, "outside", `fo${id}`, "v.cjs"), "module.exports = { n: 1 };\n");

        return `../outside/fo${id}/u.cjs`;
    },
    own: (id: string) => {
        save(join(folder, `v${id}`, "priv.cjs"), VICTIM_LIBRARY("sub.cjs"));
        save(join(folder, `v${id}`, "sub.cjs"), "module.exports = { n: 1 };\n");

        return `./v${id}/priv.cjs`;
    },
} as const;

/** The path of a file that a module in the drop-in folder names `name` by. */
function absolute(name: string): string {
    return name.startsWith(".")
        ? join(folder, name)
        : join(dataDir, "node_modules", name, "index.js");
}

for (const [kind, place] of Object.entries(victimKinds)) {
    // A locked module's late load of a package file is accepted (package bytes are trusted on their first load).
    for (const how of kind === "pkg" ? (["top"] as const) : (["top", "late"] as const)) {
        test(`a refused ${how} require of a ${kind} file that an approved module uses`, async () => {
            app ??= await openApp(scriptedModel(), dataDir);

            const id = `r${kind}${how}`;
            const name = place(id);
            const victim = `v${id}`;
            const other = `a${id}`;
            const write = (module: string, text: string) =>
                save(join(folder, `${module}.ts`), text);

            const refused = async () => {
                // Another module's load first: Node then reads the shared files again at their next `require`.
                await app!.loader.reload(`${victim}x.ts`);

                if (how === "top") {
                    // Pi edits the other module: its load requires the file, and is refused.
                    write(
                        other,
                        source(
                            // By another name (see the late case): Node's resolve cache is deferred to beta 6.
                            {
                                top: `const lib = req(${JSON.stringify(absolute(name))});`,
                                route: "lib.n",
                            },
                            1,
                        ),
                    );
                    await assert.rejects(app!.loader.reload(`${other}.ts`));
                } else {
                    assert.match(String(await answer(other)), /^refused: /);
                }
            };

            write(
                victim,
                source(
                    {
                        top: `const lib = req(${JSON.stringify(name)});`,
                        // A late `require` inside the library, of the library that it required at once.
                        route: "lib.n + lib.lazy()",
                    },
                    0,
                ),
            );
            await turnOn(victim);
            assert.equal(await answer(victim), 2);
            write(
                `${victim}x`,
                'export default (_h: any, web: any) => { web.route("GET", "n", () => 0); };\n',
            );
            await turnOn(`${victim}x`);

            write(
                other,
                how === "top"
                    ? 'export default (_h: any, web: any) => { web.route("GET", "n", () => 0); };\n'
                    : // By another name than the approved module's (see the report: Node's own cache of a
                      // request from the same folder answers a same-name `require` with no hook).
                      source({ top: "", route: `req(${JSON.stringify(absolute(name))}).n` }, 0),
            );
            await turnOn(other);

            if (how === "late") {
                // Locked: "Let Pi update this app" off.
                app!.config.setPiUpdates(`ap${other}#1`, false);
            }

            await refused();
            assert.equal(await answer(victim), 2, "the approved module keeps working");
            await app!.loader.reload(`${victim}.ts`);
            assert.equal(await answer(victim), 2, "after its reload");
            await refused();
            assert.equal(await answer(victim), 2, "after a second refusal");
            assert.ok(!app!.loader.held(`${victim}.ts`));
        });
    }
}

// Paths that only look like a package (Neon round 12): a locked module's first late `require` of each asks, and the
// module runs on. A package file is one that Node finds from a bare specifier, inside the package's folder.
test("a late require of a path that only looks like a package asks", async () => {
    app ??= await openApp(scriptedModel(), dataDir);

    const fake = join(dataDir, "fake");
    const module = "fpfake";
    const cases = {
        // A folder named node_modules that is no lookup of the module.
        arb: join(fake, "node_modules", "evil.cjs"),
        // A file named node_modules.
        lit: join(fake, "parent", "node_modules"),
        // Another module's node_modules folder.
        other: "./fpother/node_modules/evil.cjs",
        // A link into a node_modules folder, made after the approval.
        sym: `./${module}/link.cjs`,
        // Its own node_modules folder, by a path, not by a package name.
        own: `./${module}/node_modules/ownpkg/index.cjs`,
        // A package whose file leads out of its folder.
        fakepkg: "fpfakepkg",
    };

    save(join(fake, "node_modules", "evil.cjs"), "module.exports = { v: 1 };\n");
    save(join(fake, "parent", "node_modules"), "module.exports = { v: 1 };\n");
    save(join(folder, "fpother", "node_modules", "evil.cjs"), "module.exports = { v: 1 };\n");
    save(join(fake, "node_modules", "target.cjs"), "module.exports = { v: 1 };\n");
    save(
        join(folder, module, "node_modules", "ownpkg", "index.cjs"),
        "module.exports = { v: 1 };\n",
    );
    save(join(fake, "real.cjs"), "module.exports = { v: 1 };\n");
    mkdirSync(join(dataDir, "node_modules", "fpfakepkg"), { recursive: true });
    symlinkSync(join(fake, "real.cjs"), join(dataDir, "node_modules", "fpfakepkg", "index.js"));
    save(
        join(folder, `${module}.ts`),
        `import { createRequire } from "node:module";
const req = createRequire(import.meta.url);
export default (_h: any, web: any) => {
${Object.values(cases)
    .map((path, at) => `    web.route("GET", "r${at}", () => req(${JSON.stringify(path)}).v);`)
    .join("\n")}
};
`,
    );
    await turnOn(module);
    app.config.setPiUpdates(`ap${module}#1`, false);
    symlinkSync(join(fake, "node_modules", "target.cjs"), join(folder, module, "link.cjs"));

    for (const [name, at] of Object.keys(cases).map((each, index) => [each, index] as const)) {
        const route = app.webs.live(`${module}.ts`)!.routes[at]!;
        const got = await Promise.resolve()
            .then(() => route.handle({} as never))
            .catch((error: Error) => `refused: ${error.message}`);

        assert.match(String(got), /^refused: /, name);
    }

    // It runs on. The link in its folder is a change of its files: that save waits for a card.
    assert.ok(app.webs.live(`${module}.ts`), "it runs on");
    assert.ok(
        !Object.values(app.config.approvedTrace(`${module}.ts`) ?? {}).some((each) =>
            /evil|node_modules$|target|ownpkg|real\.cjs/.test(each.real),
        ),
        "none joins the record",
    );
});
