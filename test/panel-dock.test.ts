// The loader supplies the item id; the dock never guesses it. No browser or app data needed here.
import assert from "node:assert/strict";
import { test } from "node:test";

type Dict = Record<string, unknown>;
type Target = { module: string; id: string };
type Item = { id: string; slash?: { name: string; run(arg: string): unknown } };
type Modules = Map<string, { module: string; adds: { panel: Map<string, { id: string }> } }>;
const web = (name: string) => import(new URL(`../web/${name}.js`, import.meta.url).href);
const {
    checkDock,
    dockAvailable,
    dockValue,
    launcherAction,
    launcherCommands,
    panelPatch,
    panelTarget,
} = (await web("panel-dock")) as {
    checkDock(kind: string, spec: Dict): void;
    dockAvailable(spec: Dict): boolean;
    dockValue<T>(callback: (given: never) => unknown, fallback: T, given?: object): T;
    launcherAction(record: Dict, spec: Dict, id: string, activate: () => void): Item;
    launcherCommands(items: Item[], taken: Set<string>): Item["slash"][];
    panelPatch(module: string, id: string, item: string): Dict;
    panelTarget(
        state: Dict,
        modules: Modules,
        itemId: (record: { module: string }, spec: { id: string }) => string,
    ): Target | null;
};
const { layoutOf, layoutPatch, readLayout } = (await web("panel-layout")) as {
    layoutOf(state: Dict): Dict;
    layoutPatch(layout: Dict): Dict;
    readLayout(layout: Dict): Dict;
};

test("session layouts keep installed panel names and tab, but never give an unavailable panel to a lookalike", () => {
    for (const [module, id] of [
        ["pocket-files", "files"],
        ["browser", "browser"],
    ] as const) {
        const keep = `core:${id}`;
        const installed = { module, adds: { panel: new Map([[id, { id }]]) } };
        const other = { ...installed };
        const identify = (record: { module: string }, spec: { id: string }) =>
            record === installed ? keep : `ext:${record.module}:${spec.id}`;
        const state = { filesTab: "changes", ...panelPatch(module, id, keep) };
        const saved = readLayout(JSON.parse(JSON.stringify(layoutOf(state))) as Dict);

        assert.deepEqual(saved, { panel: id, filesTab: "changes" });
        const restored = layoutPatch(saved);
        const modules = new Map([[module, installed]]);

        assert.deepEqual(panelTarget(restored, modules, identify), { module, id });
        modules.delete(module);
        assert.equal(panelTarget(restored, modules, identify), null);
        modules.set(module, other);
        assert.equal(panelTarget(restored, modules, identify), null);
        const ordinary = panelPatch(module, id, identify(other, { id }));

        assert.deepEqual(layoutOf({ ...ordinary, filesTab: "changes" }), {
            panel: "ext",
            ext: { module, id },
            filesTab: "changes",
        });
    }
});

test("a malformed dock fails registration, a bad availability check fails closed, and labels cannot recurse", () => {
    assert.throws(() => checkDock("panel", { frame: "none" }), /frame/);
    assert.throws(() => checkDock("topbar", { place: {} }), /place/);
    assert.throws(() => checkDock("launcher", { listed: "no" }), /listed/);
    assert.throws(() => checkDock("menu", { keepMenu: "yes" }), /keepMenu/);
    assert.throws(() => checkDock("composerButton", { pressed: true }), /pressed/);
    assert.throws(() => checkDock("rail", { group: "account" }), /group/);
    assert.throws(() => checkDock("rail", { getBadge: 3 }), /getBadge/);
    assert.throws(() => checkDock("rail", { label: () => "Name" }), /label/);
    assert.throws(() => checkDock("place", { news: true }), /news/);

    for (const group of [undefined, "tools", "activity", "navigation"]) {
        checkDock("rail", { group, label: "Notes", keepMenu: true, pins: () => [] });
    }

    assert.throws(
        () => checkDock("launcher", { slash: { name: "/notes", description: "Notes", run() {} } }),
        /slash/,
    );
    assert.equal(
        dockAvailable({
            available: () => {
                throw new Error("broken");
            },
        }),
        false,
    );
    assert.equal(dockAvailable({ available: () => "yes" }), false);
    const loop = (): string => dockValue(loop, "inside");

    assert.equal(dockValue(loop, "outside"), "inside");
    assert.equal(
        dockValue(() => ({}), "text"),
        "text",
    );
    // Where a navigation button would show is given to it, and still fails closed.
    const shows = ({ location }: { location: string }) => location === "bar";

    assert.equal(dockValue(shows, false, { location: "bar" }), true);
    assert.equal(dockValue(shows, false, { location: "rail" }), false);
    assert.equal(dockValue(shows, false), false);
});

test("launcher commands respect existing names and stop with the action that supplied them", () => {
    const slash = {
        name: "notes",
        description: "Notes",
        run: (arg: string) => arg,
        extension: true,
    };
    const spec = { id: "notes", label: "Notes", slash };

    checkDock("launcher", spec);
    slash.name = "changed";
    const launcher = new Map([[spec.id, spec]]);
    const record = { adds: { launcher }, title: "Tests" };
    const row = launcherAction(record, spec, "ext:tests:notes", () => {});
    const installed = { id: "core:notes", slash: { name: "notes", run: () => "installed" } };

    assert.equal(row.slash?.name, "notes");
    assert.equal(Object.hasOwn(row.slash!, "extension"), false);
    assert.deepEqual(launcherCommands([row], new Set(["notes"])), []);
    assert.deepEqual(launcherCommands([row, installed], new Set()), [installed.slash]);
    assert.equal(row.slash?.run("one"), "one");
    launcher.clear();
    assert.throws(() => row.slash?.run("two"), /no longer available/);
});
