// The measures of design §7, on this checkout. Each test measures 1 row, says the value (`t.diagnostic`), and checks it
// against the beta 5 target. The Windows row runs only on Windows CI; the ported showcases are in beta5-ports.test.ts.
// Run it alone to read the values: `node --test test/beta5-measures.test.ts`.
import { cleanUp, root } from "./helpers.ts";
import { changeWorld } from "./fixtures/change-kit.ts";
import { showcaseRoot } from "./fixtures/showcases.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test, { after } from "node:test";

after(cleanUp);

const repo = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(repo, path), "utf8");
const lines = (path: string) => read(path).trimEnd().split("\n").length;

/** The section of a Markdown page from its `## heading` to the next one. */
function section(page: string, heading: string): string {
    const start = page.indexOf(`\n## ${heading}\n`);

    assert.notEqual(start, -1, `the section ${heading}`);

    const end = page.indexOf("\n## ", start + 1);

    return page.slice(start, end === -1 ? undefined : end);
}

test("concepts in the author's model: 8 core, 5 advanced", (t) => {
    const page = read("docs/extensions/model.md");
    const core = [...section(page, "The 8 core concepts").matchAll(/^### \d+\. (.+)$/gm)].map(
        (match) => match[1],
    );
    const advanced = [...section(page, "Advanced").matchAll(/^- \*\*([^*]+)\.\*\*/gm)].map(
        (match) => match[1],
    );

    t.diagnostic(
        `core: ${core.join(", ")}; advanced: ${advanced.join(", ")} (beta 4: at least 46)`,
    );
    assert.equal(core.length, 8);
    assert.equal(advanced.length, 5);
});

test("the pages an author reads for a whole app: at most 600 lines", (t) => {
    const total = lines("docs/extensions/model.md") + lines("docs/extensions/build-an-app.md");

    t.diagnostic(`model and guide: ${total} lines (beta 4: about 2,500)`);
    assert.ok(total <= 600);
});

test("the hello module: no more lines than beta 4's 33", (t) => {
    const total =
        lines("docs/examples/plugin-starter/last-title.ts") +
        lines("docs/examples/plugin-starter/last-title.js");

    t.diagnostic(`last-title.ts and last-title.js: ${total} lines`);
    assert.ok(total <= 33);
});

test("a shared list with a Pi tool and its declared read: at most 45 lines of code", (t) => {
    const code =
        lines("docs/examples/notes/notes.ts") + lines("docs/examples/notes/notes/agent.ts");
    const manifest = lines("docs/examples/notes/notes/pocket.json");

    t.diagnostic(
        `notes.ts and notes/agent.ts: ${code} lines, and pocket.json: ${manifest} (beta 4: 61 for the list alone)`,
    );
    assert.ok(code <= 45);
});

test("Pi's change tool: 2 advertised kinds and 9 actions", (t) => {
    const tool = read("src/server/extensions/customization.ts");
    const kinds = [...tool.matchAll(/apps &&\s+['"`](\w+):/g)].map((match) => match[1]);
    const manifest = read("src/server/api/manifest.ts");
    const actionsOf = (name: string) =>
        (
            new RegExp(`interface ${name} \\{[\\s\\S]*?readonly action: ([^;]+);`).exec(
                manifest,
            )?.[1] ?? ""
        )
            .split("|")
            .map((each) => each.trim().replaceAll('"', ""))
            .filter(Boolean);
    const actions = [...actionsOf("ChangeToolInput"), ...actionsOf("LookToolInput")];

    t.diagnostic(
        `kinds: ${kinds.join(", ")}; actions: ${actions.join(", ")} (beta 4: 9 kinds, 13 actions)`,
    );
    assert.deepEqual(kinds, ["change", "look"]);
    assert.equal(actions.length, 9);
});

/** Author-made op ids and optional-member checks in a folder's module code. */
function counts(folder: string): { opIds: number; checks: number } {
    let opIds = 0;
    let checks = 0;

    for (const name of readdirSync(folder, { recursive: true }).map(String)) {
        const path = join(folder, name);

        if (!/\.[cm]?[jt]s$/.test(name) || !statSync(path).isFile()) {
            continue;
        }

        for (const line of readFileSync(path, "utf8").split("\n")) {
            opIds +=
                line.match(/\b(?:withDurable|updateWithStore|removeWithStore)\(/g)?.length ?? 0;
            // A line that checks for a depth member before it uses it counts once.
            checks +=
                /typeof \w+\.(?:store|records|defineKnotType|agentFacet|agentRpc|loadNativeAddon|buildExtension|on) [!=]== "function"|!\w+\.knots\b/.test(
                    line,
                )
                    ? 1
                    : 0;
        }
    }

    return { opIds, checks };
}

test("the beta 5 example has no author-made op id and no optional-member check", (t) => {
    const notes = counts(join(repo, "docs/examples/notes"));

    t.diagnostic(`notes: ${notes.opIds} op ids, ${notes.checks} optional-member checks`);
    assert.deepEqual(notes, { opIds: 0, checks: 0 });
});

test(
    "the showcases, unchanged: author-made op ids and optional-member checks (the baseline of the ports)",
    { skip: showcaseRoot === undefined && "set PI_POCKET_SHOWCASES to measure the showcases" },
    (t) => {
        for (const name of ["wickshade-studio", "data-lab"]) {
            const found = counts(join(showcaseRoot!, name, "extensions"));

            t.diagnostic(
                `${name}: ${found.opIds} op ids, ${found.checks} optional-member check lines`,
            );
        }
    },
);

/** A server-only module of an app, with its manifest. */
const member = (module: string, app: string, version = 1) => ({
    [`${module}.ts`]: `export default (_host: unknown, web: any) => {\n    web.route("GET", "v", () => ({ v: ${version} }));\n};\n`,
    [`${module}/pocket.json`]: JSON.stringify({ name: module, app, api: 3 }),
});

test("cards per change: 1 to turn an app of 2 modules on, after an edit off, and on again", async (t) => {
    const world = await changeWorld(join(root, "measure-cards"));

    try {
        const counted = async (run: () => Promise<string>) => {
            const before = world.counts.cards;

            await run();

            return world.counts.cards - before;
        };

        const on = await counted(() =>
            world.change(
                { ...member("core", "pair"), ...member("shell", "pair") },
                { app: "pair" },
                "On",
            ),
        );
        // An app of local drop-ins lets Pi update it (B2): an edit within its powers needs no card.
        const edit = await counted(() =>
            world.change(member("shell", "pair", 2), { file: "shell.ts" }, "Edit"),
        );
        const off = await counted(() => world.call({ action: "off", app: "pair", summary: "Off" }));
        const again = await counted(() =>
            world.call({ action: "apply", app: "pair", summary: "On" }),
        );

        t.diagnostic(
            `cards: turn on ${on}, an edit ${edit}, turn off ${off}, on again ${again} (beta 4: 1 per new drop-in)`,
        );
        assert.equal(on, 1);
        assert.ok(edit <= 1);
        assert.equal(off, 1);
        assert.equal(again, 1);
    } finally {
        await world.close();
    }
});

test("owner decisions to turn on each showcase, unchanged (beta 4)", (t) => {
    // From the showcases' READMEs (design §0): Wickshade Studio, 2 turn-on cards and 11 Layout choices (1 whole
    // layout, 3 screens, 7 tool-card rows); Data Lab, 3 cards (lockfile, built files, turn-on), then 1 to 2 Layout
    // choices on each other device. The ported showcases are measured in beta5-ports.test.ts.
    t.diagnostic("Wickshade Studio: 13 decisions; Data Lab: 3 cards");
});

test(
    "Windows: 150 journaled ops under 500 ms, no block of 50 ms (CI only)",
    {
        skip:
            (process.platform !== "win32" || !process.env.CI) &&
            "a Windows CI row: test/data-speed.test.ts",
    },
    () => {
        const run = spawnSync(process.execPath, ["--test", join(repo, "test/data-speed.test.ts")], {
            encoding: "utf8",
            env: { ...process.env, NODE_TEST_CONTEXT: undefined },
        });

        assert.equal(run.status, 0, run.stdout + run.stderr);
    },
);
