// This is an offline command, also in the npm install. No app, profile, or browser is needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { marked, type Tokens } from "marked";
import { editRefusal } from "../src/server/api/module-edits.ts";
import { shippedPlugins } from "../src/server/plugin-metadata.ts";

const root = new URL("../", import.meta.url);
const command = "docs/extensions/discover.mjs";

type Entry = {
    target?: string;
    owner: string;
    id?: string;
    source: string;
    title?: string;
    edit?: string;
    reason?: string;
    browser?: string;
    routes?: { method: string; path: string }[];
    mode?: string;
    run?: boolean;
    follows?: string;
    selectable?: boolean;
    layers?: string[];
    rows?: string;
    actions?: string[];
    required?: string[];
    protected?: string[];
    data?: Record<string, unknown>;
    status?: string;
    points?: string[];
};

function discover(...args: string[]) {
    const json = execFileSync(process.execPath, [fileURLToPath(new URL(command, root)), ...args], {
        cwd: new URL("test/", root),
        encoding: "utf8",
    });

    return JSON.parse(json) as {
        liveState: string;
        points: Entry[];
        modules: Entry[];
        screens: Entry[];
        unexposed: Entry[];
    };
}

test("discovery reads the package, not a person's choices or permissions", () => {
    const { liveState, points, modules, screens, unexposed } = discover();

    assert.equal(liveState, "unknown");
    assert.deepEqual(modules.map((row) => row.owner).sort(), [...shippedPlugins.names()].sort());

    for (const row of modules) {
        assert.equal(row.reason, editRefusal(`${row.owner}.ts`));
        assert.equal(row.edit, row.reason ? "unavailable" : "eligible");
        assert.ok(existsSync(new URL(row.source, root)));

        if (row.browser) {
            assert.ok(existsSync(new URL(row.browser, root)));
        }
    }

    // The speaker view has actions, but no transcript. An unhooked sheet is not a route proxy.
    const find = screens.find((row) => row.target === "screen:core:sheet:find")!;

    assert.deepEqual(find.actions?.toSorted(), ["clear", "close", "jump"]);
    assert.deepEqual(find.required, ["result:<id>"]);
    assert.ok(find.protected?.includes("query"));
    assert.ok(find.data?.match, "the language of a rule for what Find matches");
    assert.ok(unexposed.some((row) => row.owner === "core" && row.id === "trust"));
    assert.ok(!screens.some((row) => row.owner === "core" && row.id === "trust"));
    assert.ok(!screens.some((row) => row.owner === "updates"));
    assert.ok(!screens.some((row) => row.target === "screen:antigravity:sheet:models"));
    assert.equal(modules.find((row) => row.owner === "guard")?.edit, "unavailable");

    // A whole view, a child part, and the button that only opens the picker.
    const home = points.find((row) => row.target === "home")!;

    assert.equal(home.title, "Home");
    assert.equal(home.owner, "pocket-home");
    assert.equal(home.source, "web/points.js");
    assert.ok(!points.some((row) => row.target?.startsWith("behavior:")));

    const owner = (id: string) => points.find((row) => row.target === id)?.owner;

    assert.equal(owner("browser.start"), "browser");
    assert.equal(owner("pocket-sessions.search"), "pocket-sessions");
    assert.equal(owner("pocket-composer.model"), "pocket-composer");
    assert.ok(unexposed.some((row) => row.owner === "core" && row.id === "providers"));
    assert.deepEqual(
        screens.find((row) => row.target === "screen:core:sheet:appearance")?.required,
        ["Layout"],
    );

    // Protected needs a reason in the app. A sheet that nobody opened yet is only missing.
    const status = (id: string) =>
        unexposed.find((row) => row.owner === "core" && row.id === id)?.status;

    for (const row of unexposed) {
        assert.ok(row.status, row.source);
        assert.equal(Boolean(row.reason), ["protected", "host"].includes(row.status), row.source);

        for (const point of row.points ?? []) {
            assert.ok(
                points.some((each) => each.target === point),
                point,
            );
        }
    }

    assert.equal(status("trust"), "protected");
    assert.equal(status("memory"), "composable");
    assert.equal(status("widget-delete"), "protected");
    // A new ordinary sheet says so here until it has a contract in `web/screens.js`.
    assert.deepEqual(
        unexposed.filter((row) => row.status === "missing").map((row) => row.id),
        [],
    );

    // Fail if a new declaration form slips past the lightweight reader. Check the exact source lines.
    const declarations = new Set([...screens, ...unexposed, ...points].map((row) => row.source));
    const dir = "src/server/extensions/";

    for (const file of readdirSync(new URL(dir, root), { recursive: true, encoding: "utf8" })) {
        if (!file.endsWith(".js")) {
            continue;
        }

        const path = `${dir}${file.replaceAll("\\", "/")}`;
        const lines = readFileSync(new URL(path, root), "utf8").split("\n");

        for (const [index, line] of lines.entries()) {
            if (/\bpocket\.(page|sheet|panel|definePoint)\(/.test(line)) {
                const key = `${path}:${index + 1}`;

                assert.ok(declarations.has(key), key);
            }
        }
    }
});

test("the UI index lists each shipped target once with its choice or screen contract", async () => {
    const { VIEW_SLOTS } = await import(new URL("../web/points.js", import.meta.url).href);
    const { points, screens } = discover();
    const index = readFileSync(new URL("docs/extensions/ui-points.md", root), "utf8");
    // Compare the text in the published tables, independent of topic order, links and formatting.
    const text = (cell: Tokens.TableCell) =>
        cell.tokens.map((token) => ("text" in token ? token.text : token.raw)).join("");
    const printed = marked
        .lexer(index)
        .filter((token): token is Tokens.Table => token.type === "table")
        .flatMap((table) => table.rows.map((row) => row.map(text)));
    const expected = points.map(({ target, title, mode, run, follows, selectable }) => {
        assert.ok(target && title && mode);

        if (Object.hasOwn(VIEW_SLOTS, target)) {
            return [target, title];
        }

        let offer = run ? "run" : mode;

        if (follows) {
            offer += selectable ? ` alone or with ${follows}` : ` only with ${follows}`;
        }

        return [target, title, offer];
    });
    const list = (names: string[]) => names.join(", ") || "—";

    for (const { target, title, required, actions, layers, rows } of screens) {
        assert.ok(target && title && required && actions && layers);

        if (required.includes("BuiltIn")) {
            assert.deepEqual(actions, ["close"], target);
            expected.push([target, title, list(layers)]);
        } else {
            assert.equal(actions[0], "close", target);
            assert.deepEqual(layers, rows ? ["above", "below", "row"] : ["above", "below"], target);
            expected.push([target, title, list(required), list(actions.slice(1)), rows ?? "—"]);
        }
    }

    assert.deepEqual(printed.sort(), expected.sort());
});

test("the launcher is a host panel, not a sheet or a module command", () => {
    const { screens } = discover("screen:core:panel:launcher");

    assert.equal(screens.length, 1);
    assert.equal(screens[0]?.owner, "core");
    assert.deepEqual(screens[0]?.required, ["result:<id>"]);
    assert.deepEqual(screens[0]?.actions?.toSorted(), ["choose", "clear", "close"]);
    assert.ok(screens[0]?.protected?.includes("reserved actions"));
    assert.ok(screens[0]?.protected?.includes("query"));
    assert.ok(screens[0]?.protected?.includes("reset"));
});

test("command destinations disclose their full scope without creating another public point", () => {
    const { screens, points } = discover("command destinations");

    assert.equal(points.length, 0);
    assert.deepEqual(
        screens.map((screen) => screen.target),
        ["screen:core:panel:launcher"],
    );
    const rule = JSON.stringify(screens[0]?.data?.bindings);

    assert.match(rule, /Launcher, Menu, Places, Tools and Activity/);
    assert.match(rule, /core:all-artifacts/);
    assert.match(rule, /screen:<module>:<kind>:<id>/);
    assert.match(rule, /listed, static launcher opener/);
    assert.match(rule, /commandPieces/);
    assert.doesNotMatch(rule, /core:send|core:stop|core:schedule"|core:extensions/);
});

test("a host picker is not the point for the button that opens it", () => {
    const { points, screens, unexposed } = discover("model picker");

    assert.equal(points.length, 0);
    assert.equal(unexposed.length, 0);
    assert.equal(screens[0]?.target, "screen:core:sheet:model");
    assert.deepEqual(screens[0]?.required, ["model:<id>"]);
    assert.deepEqual(screens[0]?.actions?.toSorted(), ["choose", "close", "toggleFavorite"]);
});

test("the folder controller is public under its screen name, not a filesystem path", () => {
    const { screens } = discover("screen:core:sheet:folder");

    assert.equal(screens[0]?.id, "folder");
    assert.deepEqual(screens[0]?.required, ["Places", "Entries", "Footer"]);
    assert.deepEqual(screens[0]?.actions?.toSorted(), [
        "close",
        "enter",
        "open",
        "toggleFavorite",
        "up",
    ]);
});

test("a search by visible title returns the original module, not an invented edit API", () => {
    const { screens, modules } = discover("Edit tags");

    assert.equal(screens.length, 1);
    assert.equal(screens[0]?.target, "screen:session-tags:sheet:edit");
    assert.deepEqual(screens[0]?.actions, ["close"]);
    assert.deepEqual(screens[0]?.required, ["BuiltIn"]);
    assert.equal(modules[0]?.edit, "eligible");
    assert.equal(modules[0]?.browser, "src/server/extensions/session-tags/index.js");
    assert.ok(modules[0]?.routes?.some((row) => row.method === "POST" && row.path === "tags"));
});
