/** Which screens take a layer (`pocket.layer`), and what a layer must say of itself. */
import assert from "node:assert/strict";
import { test } from "node:test";

const { checkLayer, createPoints } = await import(
    new URL("../web/points.js", import.meta.url).href
);
const { CORE_SCREENS, layerOf, layerSlot, PROTECTED_SHEETS, rowNames, screenInfo } = await import(
    new URL("../web/screens.js", import.meta.url).href
);

type Screen = {
    layers: string[];
    rows?: string;
    schema: { properties: Record<string, { items?: { required: string[] } }> };
};

test("a screen takes layers by its descriptor alone, and a protected one has none", () => {
    for (const screen of Object.values<Screen>(CORE_SCREENS)) {
        assert.deepEqual(screen.layers, ["above", "below", ...(screen.rows ? ["row"] : [])]);

        // `rows` names a list of the model whose rows have the public id that a layer beside one gets.
        if (screen.rows) {
            const { items } = screen.schema.properties[screen.rows] ?? {};

            assert.deepEqual(items?.required.slice(0, 2), ["id", "position"], screen.rows);
        }
    }

    for (const id of Object.keys(PROTECTED_SHEETS)) {
        assert.equal(screenInfo("core", "sheet", id), undefined);
    }

    assert.equal(screenInfo("tasks", "sheet", "keys", { settings: true }), undefined);
    assert.deepEqual(screenInfo("tasks", "panel", "dock", { frame: "own" }).layers, []);
    assert.deepEqual(screenInfo("tasks", "page", "tasks", {}).layers, ["above", "below"]);
});

test("a locked module's screen, or one that is away, has no place for a layer", () => {
    const spec = { id: "tasks", title: "Tasks" };
    const adds = { page: new Map([["tasks", spec]]) };
    const of = (record: object | undefined) =>
        createPoints({ record: () => record }).definition("screen:tasks:page:tasks");

    assert.ok(of({ adds }).info.layers.length);
    assert.equal(of({ adds, locked: true }), undefined);
    assert.equal(of(undefined), undefined);
    assert.equal(of({ adds: { page: new Map() } }), undefined);
});

test("each layer on each screen has a key of its own", () => {
    const target = "screen:core:sheet:find";
    const id = "ext:notes:note.a:b";
    const slot = layerSlot(target, id);

    assert.equal(slot, "layer:core:sheet:find/ext:notes:note.a:b");
    assert.deepEqual(layerOf(slot), { target, id });

    for (const other of [target, "drawing:core:sheet:find", "behavior:core:sheet:find", "home"]) {
        assert.equal(layerOf(other), null);
    }
});

test("a layer names exact screens, a place and a component", () => {
    const good = {
        id: "a",
        title: "A",
        screens: ["screen:core:sheet:find"],
        place: "above",
        component() {},
    };

    checkLayer(good);

    for (const [patch, why] of [
        [{ title: " " }, /title/],
        [{ component: {} }, /component/],
        [{ screens: undefined }, /screens/],
        [{ screens: [] }, /screens/],
        [{ screens: ["screen:core:sheet:*"] }, /screens/],
        [{ screens: ["home"] }, /screens/],
        [{ place: "over" }, /place/],
    ] as const) {
        assert.throws(() => checkLayer({ ...good, ...patch }), why);
    }
});

test("a name says the row, then what else shows, then its place", () => {
    const name = rowNames([
        ["a", "Kestrel", "north"],
        ["b", "Merlin", "north"],
        ["c", "Merlin", "south"],
        ["d", "Wren", "south"],
        ["e", "Wren", "south"],
        ["f", "main"],
        ["g", ""],
    ]);

    assert.deepEqual(["a", "b", "c", "d", "e", "f", "g", "gone"].map(name), [
        "Kestrel",
        "Merlin · north",
        "Merlin · south",
        "Wren · south · 4",
        "Wren · south · 5",
        "main",
        "",
        "",
    ]);
});
