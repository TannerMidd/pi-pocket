// The measures of design §7, on this checkout. Each test measures 1 row, says the value (`t.diagnostic`), and checks it
// against the beta 5 target when the work that it measures is there. A row whose work waits for another track is a
// `todo` that names it. Run it alone to read the values: `node --test test/beta5-measures.test.ts`.
import { showcaseRoot } from "./fixtures/showcases.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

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

test.todo(
    "owner decisions to turn on each showcase: 1 (Data Lab: 2 in env-only-fallback) — waits for B2's app card and the ports",
);
test.todo(
    "cards per change: 1, or 2 for a build with no OS network sandbox — B2's and C's tests measure it",
);
test.todo(
    "Windows: 150 withDurable ops under 500 ms, no block of 50 ms — test/data-speed.test.ts on the Windows CI job",
);
