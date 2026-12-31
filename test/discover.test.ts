// This is an offline command, also in the npm install. No app, profile, or browser is needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { editRefusal } from "../src/server/api/module-edits.ts";
import { shippedPlugins } from "../src/server/plugin-metadata.ts";

const root = new URL("../", import.meta.url);
const command = "docs/extensions/discover.mjs";

type Entry = {
    target?: string;
    owner: string;
    id?: string;
    source: string;
    edit?: string;
    reason?: string;
    browser?: string;
    routes?: { method: string; path: string }[];
    actions?: string[];
    required?: string[];
    protected?: string[];
    data?: Record<string, unknown>;
    status?: string;
    client?: { screens: boolean };
    flows?: { key: string; slot: string; fields: string[]; optional: string[] }[];
    version?: number;
    replacement?: Entry;
    presentation?: { target: string; flow: string };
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

    const find = screens.find((row) => row.target === "screen:core:sheet:find")!;

    assert.deepEqual(find.actions?.toSorted(), ["clear", "close", "jump"]);
    assert.deepEqual(find.required, ["result:<id>"]);
    assert.equal(find.replacement?.version, 2);
    assert.deepEqual(find.replacement.required, []);
    assert.ok(find.replacement.actions?.includes("input"));
    assert.ok(
        screens.filter((row) => row.replacement).every((row) => row.replacement?.client?.screens),
    );
    assert.ok(points.find((row) => row.target === "pocket-files.picker")?.client?.screens);
    const controls = points.find((row) => row.target === "core:controls");

    assert.ok(controls?.client?.screens);
    assert.equal(controls.flows?.length, 16);
    assert.ok(controls.flows?.every(({ key, slot }) => slot === `core:controls/${key}`));
    assert.deepEqual(controls.flows?.find(({ key }) => key === "question")?.fields, [
        "Title",
        "Reason",
        "Fields",
        "Notice",
        "Cancel",
        "Confirm",
    ]);
    assert.deepEqual(unexposed.find((row) => row.id === "record-share")?.presentation, {
        target: "screen:core:panel:review",
        flow: "sharing",
    });
    assert.ok(find.protected?.includes("query"));
    assert.ok(find.data?.match, "the language of a rule for what Find matches");
    assert.ok(unexposed.some((row) => row.owner === "core" && row.id === "trust"));
    assert.ok(!screens.some((row) => row.owner === "core" && row.id === "trust"));
    assert.equal(modules.find((row) => row.owner === "guard")?.edit, "unavailable");

    // A whole view, a child part, and the button that only opens the picker.
    const home = points.find((row) => row.target === "home")!;

    assert.equal(home.owner, "pocket-home");
    assert.ok(!points.some((row) => row.target?.startsWith("behavior:")));

    const owner = (id: string) => points.find((row) => row.target === id)?.owner;

    assert.equal(owner("pocket-sessions.search"), "pocket-sessions");
    assert.equal(owner("pocket-composer.model"), "pocket-composer");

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
    assert.equal(status("widget-delete"), "protected");
    assert.equal(status("record-share"), "protected");
    // A new ordinary sheet says so here until it has a contract in `web/screens.js`.
    assert.deepEqual(
        unexposed.filter((row) => row.status === "missing").map((row) => row.id),
        [],
    );
});

test("the launcher is a host panel, not a sheet or a module command", () => {
    const { screens } = discover("screen:core:panel:launcher");

    assert.equal(screens.length, 1);
    assert.equal(screens[0]?.owner, "core");
    assert.deepEqual(screens[0]?.required, ["result:<id>"]);
    assert.deepEqual(screens[0]?.actions?.toSorted(), ["choose", "clear", "close"]);
});

test("command destinations name listed actions without creating another public point", () => {
    const { screens, points } = discover("command destinations");

    assert.equal(points.length, 0);
    assert.deepEqual(
        screens.map((screen) => screen.target),
        ["screen:core:panel:launcher"],
    );
    const rule = JSON.stringify(screens[0]?.data?.bindings);

    assert.match(rule, /core:all-artifacts/);
    assert.match(rule, /screen:<module>:<kind>:<id>/);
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
