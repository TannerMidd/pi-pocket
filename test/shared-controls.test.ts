// The ways in to widgets, artifacts, background work, schedules, boards, peek tiles and lessons come from the modules of
// those features. Each keeps the name that people saved, says itself when it is there, and does nothing on its own.
import assert from "node:assert/strict";
import { test } from "node:test";

type Spec = Record<string, unknown> & { id: string };
type Services = Record<string, Record<string, unknown>>;

const web = (name: string) => import(new URL(`../web/${name}.js`, import.meta.url).href);
const { checkDock, dockAvailable, dockValue } = (await web("panel-dock")) as {
    checkDock(kind: string, spec: Spec): void;
    dockAvailable(spec: Spec): boolean;
    dockValue<T>(read: unknown, fallback: T): T;
};
const { itemName, itemOrder } = (await web("shipped-points")) as {
    itemName(record: { module: string; shipped: boolean }, id: string): string;
    itemOrder(id: string, slot: string): number | undefined;
};

Object.assign(globalThis, { matchMedia: () => ({ matches: false }) });

/** What a module adds, by kind, from its own `setup`: the rest of `pocket` does nothing here. */
async function added(module: string, services: Services) {
    const adds = new Map<string, Spec[]>();
    const kinds = new Set(["rail", "place", "topbar", "menu", "launcher", "contribute"]);
    const pocket: unknown = new Proxy(
        {},
        {
            get(_, name: string) {
                if (kinds.has(name)) {
                    return (...given: unknown[]) => {
                        const spec = (name === "contribute"
                            ? { ...(given[1] as Spec), point: given[0] }
                            : given[0]) as unknown as Spec;

                        adds.set(name, [...(adds.get(name) ?? []), spec]);

                        return { update() {}, remove() {} };
                    };
                }

                if (name === "use") {
                    return (service: string) => services[service];
                }

                return name === "module" ? module : () => "";
            },
        },
    );
    const { default: setup } = (await import(
        new URL(`../src/server/extensions/${module}/index.js`, import.meta.url).href
    )) as { default(pocket: unknown): void };

    setup(pocket);

    return (kind: string, id: string, group?: string) => {
        const spec = adds
            .get(kind)
            ?.find(
                (each) =>
                    itemName({ module, shipped: true }, each.id) === id &&
                    (group === undefined || each.group === group),
            );

        assert.ok(spec, `${module} gives ${id} to ${kind}`);

        if (kind !== "contribute") {
            checkDock(kind, spec);
        }

        return spec;
    };
}

test("widgets and artifacts are independent, also in the names that people saved", async () => {
    const lists = { artifacts: true, "all-artifacts": true, widgets: true };
    const opened: string[] = [];
    let shown: string | null = null;
    const services = {
        "core:media": {
            offered: (name: keyof typeof lists) => lists[name],
            available: (name: keyof typeof lists) => lists[name],
            shown: () => shown,
            open: (name: string) => opened.push(name),
            widgets: () => [
                {
                    id: "thg_1",
                    name: "Tea timer",
                    short: "Tea",
                    icon: "T",
                    open: true,
                    folds: true,
                },
            ],
            openWidget: (id: string) => opened.push(id),
        },
        "core:artifacts": { get: () => [{}, {}] },
    };
    const artifacts = await added("pocket-artifact-views", services);
    const widgets = await added("pocket-widget-views", services);
    const all = artifacts("rail", "core:all-artifacts");
    const library = widgets("rail", "core:widgets");

    assert.equal(dockValue(artifacts("place", "core:artifacts").getBadge, 0), 2);
    artifacts("topbar", "core:artifacts");
    widgets("place", "core:widgets");
    lists["all-artifacts"] = false;
    assert.equal(dockAvailable(all), false);
    assert.equal(dockAvailable(library), true);
    shown = "widgets";
    assert.equal(dockValue(library.current, false), true);

    const [pin] = dockValue(widgets("rail", "core:open-widgets").pins, []) as unknown as [
        { title: string; toggles: boolean; run(): void },
    ];

    assert.deepEqual([pin.title, pin.toggles], ["Tea timer", true]);
    pin.run();
    (library.run as () => void)();
    assert.deepEqual(opened, ["thg_1", "widgets"]);
});

test("the boards' buttons say who works and who waits, and Running now is always there", async () => {
    const now = {
        board: null as string | null,
        running: { sessions: 2, working: 1, waiting: 1 },
        subagents: { available: false, working: 0, waiting: 0, failed: 0 },
        here: { active: 0, waiting: 0 },
    };
    const boards = await added("pocket-running", { "core:boards": { get: () => now } });
    const running = boards("rail", "core:running");
    const subagents = boards("rail", "core:subagents");
    const here = boards("menu", "core:subagents");

    assert.equal(running.available, undefined);
    assert.equal(running.group, "activity");
    assert.equal(dockValue(running.getHint, ""), "1 working · 1 waiting");
    assert.equal(dockAvailable(subagents), false);
    // Turned off while its board is open: the launcher still closes it.
    now.board = "subagents";
    assert.equal(dockAvailable(boards("launcher", "core:subagents")), true);
    assert.equal(
        dockValue(boards("launcher", "core:subagents").getLabel, ""),
        "Close the subagents board",
    );
    assert.equal(dockAvailable(here), false);
    now.here = { active: 2, waiting: 1 };
    now.subagents = { available: true, working: 1, waiting: 1, failed: 0 };
    assert.equal(dockAvailable(here), true);
    assert.equal(dockValue(here.getHint, ""), "1 needs approval, 2 active");
    assert.equal(dockValue(subagents.alert, false), true);
    // One function does both, so the menu has 1 row for it, not one more for the top bar's button.
    assert.equal(here.run, boards("topbar", "core:subagents").run);
});

test("peek tiles keep their key and command, and go with a server that sends none", async () => {
    const state = { available: true, on: false, waiting: false };
    let turns = 0;
    const peeks = await added("pocket-peeks", {
        "core:peeks": { get: () => state, toggle: () => turns++ },
    });
    const launcher = peeks("launcher", "core:peeks");

    assert.equal(launcher.keys, "Alt+P");
    assert.equal((launcher.slash as { name: string }).name, "peek");

    for (const kind of ["rail", "place", "topbar", "launcher"]) {
        state.available = true;
        assert.equal(dockAvailable(peeks(kind, "core:peeks")), true, kind);
        state.available = false;
        assert.equal(dockAvailable(peeks(kind, "core:peeks")), false, kind);
    }

    (launcher.run as () => void)();
    assert.equal(turns, 1);
});

test("background work and schedules each have their own row in Activity", async () => {
    const now = { background: false, commands: true, schedules: false, schedule: false };
    const jobs = await added("pocket-automations", {
        "core:automations": { get: () => now, ui: {} },
    });
    const here = (id: string) => jobs("menu", id, "activity");

    assert.equal(dockAvailable(here("core:background")), true);
    assert.equal(dockAvailable(here("core:schedules")), false);
    Object.assign(now, { commands: false, schedules: true });
    assert.equal(dockAvailable(here("core:background")), false);
    assert.equal(dockAvailable(here("core:schedules")), true);
});

test("only the app's own modules get an order, and an installed copy keeps its own name", () => {
    assert.equal(
        itemName({ module: "pocket-peeks", shipped: false }, "peeks"),
        "ext:pocket-peeks:peeks",
    );
    assert.equal(itemOrder("ext:pocket-peeks:peeks", "rail"), undefined);
    assert.ok(itemOrder("core:running", "rail")! < itemOrder("core:subagents", "rail")!);
    assert.ok(itemOrder("core:widgets", "rail")! < itemOrder("core:peeks", "rail")!);
});
