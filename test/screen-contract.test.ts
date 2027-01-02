/** What a module publishes of its own screen for others (`screen`), and what gets in and out of that. */
import type { LayerProps, Pocket, PointProps, ScreenContract, ScreenOf } from "pi-pocket";
import assert from "node:assert/strict";
import { test } from "node:test";

const load = (name: string) => import(new URL(`../web/${name}.js`, import.meta.url).href);
const { contractProblem, readArgs, readContract, readScreen } = await load("screen-contract");
const { checkContribution, checkLayer, createPoints, versionProblem } = await load("points");
const { screenInfo, screenSlot } = await load("screens");
const { readTree, CONTROL_FLOWS } = await load("control-tree");

test("control registrations are per flow; an invalid structure never produces a partial drawing", () => {
    const spec = {
        id: "test",
        title: "Brief",
        point: "core:controls",
        key: "approval",
        run: () => null,
    };

    for (const key of Object.keys(CONTROL_FLOWS)) {
        checkContribution({ ...spec, key });
        assert.equal(screenSlot({ ...spec, key }), `core:controls/${key}`);
    }

    for (const patch of [
        { key: "*" },
        { key: ["approval", "question"] },
        { component: () => null },
        { data: {} },
        { run: null },
    ]) {
        assert.throws(() => checkContribution({ ...spec, ...patch }), /core:controls/);
    }

    const read = (tree: unknown) => readTree(tree, ["Title", "Cancel", "Confirm"], ["Shield"]);
    const actions = { layout: "split", children: ["Cancel", "Confirm"] };
    const valid = { layout: "stack", children: ["Shield", "Title", actions] };
    const copy = read(valid);

    assert.deepEqual(copy.children[2].children, actions.children);
    assert.notEqual(copy.children[2], actions);

    const cycle: unknown[] = [];

    cycle.push({ layout: "stack", children: cycle });

    for (const children of [
        cycle,
        [actions],
        [actions, "Title"],
        ["Title", "Title", actions],
        ["Title", "Allow", actions],
        ["Title", "Confirm", "Cancel"],
        ["Title", { layout: "row", children: ["Cancel"] }, "Confirm"],
        ["Title", { ...actions, onClick: () => {} }],
        ["Title", { ...actions, tone: "hide" }],
    ]) {
        assert.throws(() => read({ layout: "stack", children }), /Invalid control tree/);
    }
});

const tasks = {
    version: 2,
    accepts: [1],
    model: {
        filter: { one: ["all", "open"] },
        activeId: { row: "tasks" },
        tasks: { list: { title: "text", done: "flag" } },
    },
    actions: {
        add: ["text"],
        show: [{ one: ["all", "open"] }],
        toggle: [{ row: "tasks" }],
        clear: [],
    },
    parts: ["Field", "task:<tasks>"],
    required: ["Field"],
} as const satisfies ScreenContract;

const target = "screen:tasks:page:tasks";
const given = () => ({
    model: { filter: "all", activeId: null, tasks: [{ id: "a", title: "Write", done: false }] },
    actions: { add() {}, clear: null },
    parts: { Field: () => "field", task: (id: string) => id },
});
const read = (spec: object) => readContract({ ...spec, use: given }, "pocket.page tasks");
const add = (patch: object) => ({ ...given(), ...patch });

// Compile-time API checks for a view and a row layer.
export function checkScreenTypes(pocket: Pocket, view: PointProps<ScreenOf<typeof tasks>>) {
    const layer = (props: LayerProps<ScreenOf<typeof tasks>>) => props.actions.clear?.();
    const title: string | undefined = view.model.tasks[0]?.title;

    view.actions.toggle?.(view.model.tasks[0]!.id);
    view.actions.show?.("open");
    // @ts-expect-error: not one of the words
    view.actions.show?.("gone");
    // @ts-expect-error: not published
    void view.model.tasks[0]?.notes;
    void view.parts["task:a"];
    void view.parts.Field;
    pocket.contribute<ScreenOf<typeof tasks>>(target, {
        id: "a",
        title: "A",
        contract: 2,
        component: () => null,
    });
    pocket.page({
        id: "tasks",
        title: "Tasks",
        screen: { ...tasks, use: () => given() },
        // The app gives it what goes around each row. `use` does not.
        component: ({ screen }) => {
            const field = screen?.parts?.Field?.("");

            return screen ? pocket.h(screen.Row, { key: "a", id: "a", children: field }) : null;
        },
    });
    pocket.layer<ScreenOf<typeof tasks>>({
        id: "mark",
        title: "Mark",
        screens: [target],
        contracts: { [target]: 2 },
        place: "row",
        component: ({ row, actions, RowName }) => {
            const done: boolean | undefined = row?.done;

            if (row && !done) {
                actions.toggle?.(row.id);
            }

            // @ts-expect-error No private name comes with the row.
            return RowName && row?.name ? pocket.h(RowName) : null;
        },
    });

    return [title, layer];
}

test("a declaration is closed, and says what is wrong with it", () => {
    for (const [patch, why] of [
        [{ version: 0 }, /version/],
        [{ accepts: ["1"] }, /accepts/],
        [{ model: { title: "text" } }, /title cannot be a name/],
        [{ model: { tasks: { list: { id: "text" } } } }, /id cannot be a name/],
        [{ model: { notes: "any" } }, /a value is/],
        [{ actions: { close: [] } }, /close cannot be a name/],
        [{ actions: { open: "text" } }, /open is a list/],
        [{ actions: { open: [{ row: "gone" }] } }, /a value is/],
        [{ parts: ["BuiltIn"] }, /BuiltIn cannot be a name/],
        [{ parts: ["task:<gone>"] }, /is no part/],
        [{ parts: ["Field", "Field"] }, /name of its own/],
        [{ required: ["Gone"] }, /required/],
        [{ rows: "filter" }, /rows/],
    ] as const) {
        assert.throws(() => read({ ...tasks, ...patch }), why);
    }

    assert.throws(() => readContract(tasks, "x"), /use function/);
    // With no word of what a view must draw, it keeps the whole body.
    assert.deepEqual(read({ version: 1 }).required, ["BuiltIn"]);
});

test("the plain screen stays as it was, with the contract beside it", () => {
    const plain = screenInfo("tasks", "page", "tasks", { title: "Tasks" });
    const { contract, ...rest } = screenInfo("tasks", "page", "tasks", {
        title: "Tasks",
        screen: read({ ...tasks, rows: "tasks" }),
    });

    assert.deepEqual(rest, plain);
    assert.equal(plain.contract, undefined);
    assert.equal(contract.version, 2);
    assert.deepEqual(contract.required, ["Field"]);
    assert.equal(contract.rows, "tasks");
    assert.deepEqual(
        [rest.layers, contract.layers],
        [
            ["above", "below"],
            ["above", "below", "row"],
        ],
    );
    assert.deepEqual(contract.schema.properties.tasks.items.required, [
        "id",
        "position",
        "title",
        "done",
    ]);
    // Settings, and a panel that draws its own Close, publish nothing.
    const screen = read(tasks);

    assert.equal(screenInfo("tasks", "sheet", "keys", { settings: true, screen }), undefined);
    assert.equal(screenInfo("tasks", "panel", "own", { frame: "own", screen }).contract, undefined);
});

test("only declared data goes out, as a frozen copy", () => {
    const contract = read(tasks);
    const source = given();
    const open = readScreen(contract, source);

    source.model.tasks[0]!.title = "Changed";
    assert.deepEqual(open.model.tasks, [{ id: "a", position: 1, title: "Write", done: false }]);
    assert.ok(Object.isFrozen(open.model.tasks) && Object.isFrozen(open.model.tasks[0]));
    assert.deepEqual(Object.keys(open.actions), ["add"]);
    assert.deepEqual(Object.keys(open.parts), ["Field", "task:a"]);
    assert.deepEqual(open.required, ["Field"]);
    assert.equal(open.name, undefined);

    const row = { id: "a", title: "Write", done: false };
    const model = given().model;

    for (const [patch, why] of [
        [{ model: { ...model, owner: "Ann" } }, /owner, which its contract/],
        [{ model: { ...model, tasks: [{ ...row, notes: "private" }] } }, /notes, which its/],
        [{ model: { ...model, tasks: [{ ...row, done: "no" }] } }, /done does not fit/],
        [{ model: { ...model, tasks: [row, row] } }, /an id of its own/],
        [{ model: { ...model, activeId: "b" } }, /activeId does not fit/],
        [{ actions: { remove() {} } }, /remove, which its contract/],
        [{ parts: { Secret() {} } }, /Secret, which its contract/],
    ] as const) {
        assert.throws(
            () => readScreen(contract, add(patch)),
            (error: Error) => why.test(error.message) && !/private|Ann/.test(error.message),
        );
    }
});

test("an action takes its own kinds of value alone", () => {
    const contract = read(tasks);
    const { model } = readScreen(contract, given());

    assert.deepEqual(readArgs(contract, "toggle", ["a", { a: "press" }], model), ["a"]);
    assert.deepEqual(readArgs(contract, "clear", [{ a: "press" }], model), []);
    assert.equal(readArgs(contract, "toggle", ["went"], model), null);

    for (const [name, value] of [
        ["add", { toString: () => "x" }],
        ["add", undefined],
        ["show", "gone"],
        ["toggle", 1],
    ] as const) {
        assert.throws(() => readArgs(contract, name, [value], model), /does not fit/);
    }
});

test("an add-on names the version that it is for", () => {
    const info = screenInfo("tasks", "page", "tasks", { screen: read(tasks) });
    const plain = screenInfo("tasks", "page", "tasks", {});
    const find = screenInfo("core", "sheet", "find");

    for (const version of [undefined, 1, 2]) {
        assert.equal(versionProblem(info, version), null);
    }

    assert.match(versionProblem(info, 3), /version 3 of this screen, which has version 2/);
    assert.match(versionProblem(plain, 1), /this screen has none/);
    assert.equal(versionProblem(plain, undefined), null);
    assert.equal(versionProblem(find, 1), null);
    assert.match(versionProblem(find, 2), /has version 1/);
    assert.equal(contractProblem(undefined, undefined), null);

    const refused: string[] = [];
    const records = new Map<string, object>();
    const page = (screen?: object) => new Map([["tasks", { id: "tasks", title: "Tasks", screen }]]);
    const lens = { module: "lens" };
    const spec = { id: "a", title: "A", point: target, contract: 1, component() {} };
    const points = createPoints({
        record: (name: string) => records.get(name),
        records: () => [lens],
        added: () => [spec],
        rejected: (_: object, __: object, error: Error) => refused.push(error.message),
    });

    // It waits for a screen that is away, and comes back with a version that fits.
    assert.equal(points.takes(target, lens, spec), false);
    assert.deepEqual(refused, []);
    records.set("tasks", { adds: { page: page(read({ ...tasks, accepts: [] })) } });
    assert.equal(points.takes(target, lens, spec), false);
    assert.equal(points.takes(target, lens, spec), false);
    assert.equal(refused.length, 1);
    records.set("tasks", { adds: { page: page(read(tasks)) } });
    assert.equal(points.takes(target, lens, spec), true);
});

test("a view and a layer say their versions in a way that fits", () => {
    const view = { id: "a", title: "A", point: target, component() {} };
    const layer = { ...view, place: "above", screens: [target] };

    checkContribution({ ...view, contract: 1 });
    checkLayer({ ...layer, contracts: { [target]: 1 } });

    for (const patch of [{ contract: "1" }, { contract: 0 }, { contract: 1, point: "home" }]) {
        assert.throws(() => checkContribution({ ...view, ...patch }), /contract/);
    }

    for (const contracts of [null, 1, { [target]: "1" }, { "screen:tasks:page:other": 1 }]) {
        assert.throws(() => checkLayer({ ...layer, contracts }), /contract/);
    }
});
