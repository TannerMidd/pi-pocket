// Points and services (`web/points.js`), and what Pi Pocket ships in its places (`web/shipped-points.js`): the rules,
// without a browser. `points-ui.test.ts` has the modules.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = (name: string) => import(new URL(`../web/${name}`, import.meta.url).href);
const {
    checkContribution,
    checkPoint,
    CORE_POINTS,
    VIEW_SLOTS,
    createPoints,
    offer,
    onService,
    provideCore,
    serviceOf,
    withdraw,
} = await load("points.js");
const { itemName, itemOrder } = await load("shipped-points.js");

type Spec = Record<string, unknown> & { id: string };
const component = () => null;

function world() {
    const modules = new Map<string, { module: string; adds: { point: Map<string, Spec> } }>();
    const given = new Map<string, Spec[]>();
    const refused: string[] = [];
    const points = createPoints({
        record: (module: string) => modules.get(module),
        records: () => [...modules.values()],
        added: (from: { module: string }, name: string) =>
            (given.get(from.module) ?? []).filter((spec) => spec.point === name),
        rejected: (_from: unknown, spec: Spec, error: Error) =>
            refused.push(`${spec.id}: ${error.message}`),
    });

    return {
        refused,
        points,
        module(module: string, defines: Spec[] = [], gives: Spec[] = []) {
            modules.set(module, {
                module,
                adds: { point: new Map(defines.map((spec) => [spec.id, spec])) },
            });
            given.set(module, gives);
        },
        remove: (module: string) => modules.delete(module),
        ids: (name: string, key?: string) =>
            points.entries(name, key).map(({ spec }: { spec: Spec }) => spec.id),
    };
}

test("with the depth flag universalKnots off, there are no knot points", async () => {
    const { isPointName } = await load("points.js");
    const { KNOT_POINTS } = await load("knot-points.js");

    for (const name of Object.keys(KNOT_POINTS)) {
        assert.equal(Object.hasOwn(CORE_POINTS, name), false, name);
        assert.equal(isPointName(name), false, name);
    }
});

test("shell views, core points and module points use the same registry", () => {
    const { module, ids, points } = world();

    const name = "workspace";
    const spec = { id: "my-view", title: VIEW_SLOTS[name], point: name, component };

    assert.equal(points.definition(name).spec, CORE_POINTS[name]);
    assert.equal(CORE_POINTS[name].mode, "slot");
    assert.throws(() => checkContribution({ ...spec, component: undefined }), /component/);
    checkContribution(spec);
    module("mine", [], [spec]);
    assert.deepEqual(ids(name), [spec.id]);
});

test("a contribution waits for its point, and one that does not fit is refused alone, once", () => {
    const { module, remove, ids, refused } = world();
    const give = (id: string, more = {}) => ({
        id,
        title: id,
        point: "files.action",
        run() {},
        ...more,
    });

    module("a", [], [give("one"), give("bad", { data: { n: "x" } }), give("two")]);
    module("b", [], [give("first", { before: "ext:a:one" }), give("last", { after: "ext:a:two" })]);
    assert.deepEqual(ids("files.action"), []);

    const action = {
        id: "action",
        mode: "list",
        title: "Action",
        validate: ({ data }: { data?: { n: unknown } }) =>
            data && typeof data.n !== "number" ? "n is a number" : undefined,
    };

    module("files", [action]);
    assert.deepEqual(ids("files.action"), ["first", "one", "two", "last"]);
    ids("files.action");
    assert.deepEqual(refused, ["bad: n is a number"]);
    remove("files");
    assert.deepEqual(ids("files.action"), []);
});

test("a slot and a keyed point need a component, and a key can be one of a list", () => {
    const { module, ids, refused } = world();

    module("p", [
        { id: "row", mode: "slot", title: "Row" },
        { id: "viewer", mode: "keyed", title: "Viewer" },
    ]);
    module(
        "q",
        [],
        [
            { id: "norow", title: "x", point: "p.row", run() {} },
            { id: "nokey", title: "x", point: "p.viewer", component },
            { id: "table", title: "x", point: "p.viewer", component, key: ["csv", "tsv"] },
        ],
    );
    assert.deepEqual(ids("p.row"), []);
    assert.deepEqual(ids("p.viewer", "tsv"), ["table"]);
    assert.deepEqual(ids("p.viewer", "md"), []);
    assert.equal(refused.length, 2);
});

test("definitions and contributions that can never hold throw for their author", () => {
    checkPoint({ id: "row", mode: "slot", title: "Row", default: "ext:m:row" });

    for (const [spec, why] of [
        [{ id: "a.b", mode: "slot", title: "x" }, /module's name/],
        [{ id: "a", mode: "some", title: "x" }, /mode is one of/],
        [{ id: "a", mode: "list", title: "x", default: component }, /only a slot/],
        [{ id: "a", mode: "slot", title: "x", default: "row" }, /default is/],
    ] as const) {
        assert.throws(() => checkPoint(spec), why);
    }

    for (const [spec, why] of [
        [{ id: "a", title: "x" }, /a component, a run function, or data/],
        [{ id: "a", title: "x", component, key: [] }, /key is/],
        [{ id: "a", title: "x", component, before: "one" }, /before is/],
        [{ id: "a", title: "x", data: { run() {} } }, /plain data/],
    ] as const) {
        assert.throws(() => checkContribution(spec), why);
    }
});

test("a service goes with its version, and the old version's going leaves the new one's", () => {
    const old = { module: "files", title: "Files" };
    const next = { module: "files", title: "Files" };
    const listener = { module: "other", title: "Other" };
    const heard: unknown[] = [];

    onService(listener, "files", () => heard.push(serviceOf("files")));
    offer(old, { v: 1 });
    offer(next, { v: 2 });
    withdraw(old);
    assert.deepEqual(serviceOf("files"), { v: 2 });
    withdraw(next);
    assert.deepEqual(heard, [{ v: 1 }, { v: 2 }, undefined]);
    withdraw(listener);
    offer(next, { v: 3 });
    assert.equal(heard.length, 3);

    const stop = provideCore("test", { ok: true });

    assert.deepEqual(serviceOf("core:test"), { ok: true });
    stop();
    assert.equal(serviceOf("core:test"), undefined);
});

test("only a module that the server says ships takes an old core name", () => {
    assert.equal(itemName({ module: "pocket-files", shipped: true }, "files"), "core:files");
    assert.equal(
        itemName({ module: "pocket-files", shipped: false }, "files"),
        "ext:pocket-files:files",
    );
    assert.equal(itemName({ module: "pocket-files" }, "files"), "ext:pocket-files:files");
    assert.equal(itemName({ module: "browser", shipped: true }, "other"), "ext:browser:other");
    assert.equal(itemOrder("core:changes", "topbar"), 200);
    assert.equal(itemOrder("core:files", "places"), 10);
    assert.equal(itemOrder("ext:a:b", "places"), undefined);
    assert.equal(itemOrder("core:files", "rail"), undefined);
});
