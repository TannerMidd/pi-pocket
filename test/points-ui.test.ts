// Two modules that load apart and extend each other, in a real page: a slot's default and a person's choice, a list, a
// keyed point, a service, a failure, and a new version of one of them.
import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { Browsers } from "../src/server/browser.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const dropIns = join(root, "data", "extensions");

const host = (version: number) => `export default (pocket) => {
	const { h } = pocket;
	const Row = ({ name }) => h("i", null, "own " + name + " v${version}");

	const { Component: TaskRow } = pocket.definePoint("row", { mode: "slot", title: "Row", default: Row });
	pocket.definePoint("note", { mode: "slot", title: "Task note", default: () => "own note" });
	pocket.definePoint("action", { mode: "list", title: "Action" });
	const { Component: Cell } = pocket.definePoint("cell", { mode: "keyed", title: "Cell" });
	const { id, Component: Marks } = pocket.definePoint("mark", { mode: "list", title: "Marks" });
	pocket.contribute(id, { id: "own", title: "Stock", component: () => "own" });
	pocket.contribute("tasks.cell", { id: "text", title: "Text", key: "text", component: () => "text" });
	pocket.provide({ version: ${version} });
	pocket.page({ id: "tasks", title: "Tasks", component: function Tasks() {
		const TaskNote = pocket.usePoint("tasks.note");
		const actions = pocket.usePoint("tasks.action");
		const cells = pocket.usePoint("tasks.cell");

		globalThis.cells = cells;

		return h("div", { class: "tasks" },
			h("p", { class: "row" }, h(TaskRow, { name: "one" })),
			h("p", { class: "note" }, h(TaskNote)),
			h("p", { class: "cell" }, h(Cell, { forKey: "text" })),
			h("p", { class: "missing" }, h(Cell, { forKey: "image", fallback: "none" })),
			h("p", { class: "marks" }, h(Marks, { name: "one" })),
			actions.map(({ id, title, run }) => h("button", { key: id, onClick: () => run("one") }, title)));
	} });
	globalThis.tasksPocket = pocket;
};
`;

const GUEST = `export default (pocket) => {
	const { h } = pocket;

	pocket.contribute("tasks.row", { id: "row", title: "Bold", component: ({ name, BuiltIn }) => {
		if (globalThis.breakRow) throw new Error("row broke");

		return h("b", null, "bold " + name + " ", h(BuiltIn));
	} });
	pocket.contribute("tasks.note", { id: "note", title: "Short", component: () => "short note" });
	pocket.contribute("tasks.action", { id: "done", title: "Done", run: (name) => { globalThis.did = name; } });
	pocket.contribute("tasks.cell", { id: "cell", title: "Cell", key: ["text", "csv"], component: () => "theirs" });
	pocket.contribute("tasks.mark", { id: "mark", title: "Extra", after: "ext:tasks:own", component: ({ name }) => " + " + name });
	pocket.contribute("tasks.mark", { id: "metadata", title: "No drawing", data: {} });
	globalThis.heard = [];
	pocket.onService("tasks", () => globalThis.heard.push(pocket.use("tasks")?.version ?? null));
};
`;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";

const inPage = async <T>(script: string) => JSON.parse(await page.evaluate(script)) as T;
const textOf = (selector: string) =>
    inPage<string>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.textContent ?? "")`,
    );
const shows = (selector: string, what: string) =>
    until(async () => (await textOf(selector)) === what, `${selector}: ${what}`);
const choose = (slot: string, id: string | null) =>
    inPage(
        `(await import("/view-choices.js")).setViewChoice(${JSON.stringify(slot)}, ${JSON.stringify(id)}); return "null"`,
    );

before(async () => {
    if (real.skip) {
        return;
    }

    mkdirSync(dropIns, { recursive: true });

    // By name, the guest loads first: what it contributes waits.
    for (const [name, code] of [
        ["guest", GUEST],
        ["tasks", host(1)],
    ] as const) {
        writeFileSync(
            join(dropIns, `${name}.ts`),
            `/** ${name} */\nexport default (_host, web) => { web.client("${name}.js"); };\n`,
        );
        writeFileSync(join(dropIns, `${name}.js`), code);
    }

    app = await openApp(scriptedModel());
    await app.setExtensionEnabled(owner(app), "guest.ts", true);
    await app.setExtensionEnabled(owner(app), "tasks.ts", true);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "points-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "modules extend each other, one failure falls back, and a new version takes over",
    real,
    async () => {
        const session = await newSession(app);

        await page.navigate(`${base}/s/${session}`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(Boolean(globalThis.tasksPocket && globalThis.heard))`,
                ),
            "both modules",
        );
        await inPage(`globalThis.tasksPocket.openPage("tasks"); return "null"`);

        // Turning a module on takes over nothing.
        await shows(".tasks .row", "own one v1");
        await shows(".tasks .cell", "text");
        await shows(".tasks .missing", "none");
        await shows(".tasks .marks", "own + one");
        await shows(".tasks button", "Done");
        await inPage(`document.querySelector(".tasks button").click(); return "null"`);
        assert.equal(await inPage(`return JSON.stringify(globalThis.did)`), "one");

        // The person's choice wins, and BuiltIn is the default.
        await choose("tasks.row", "ext:guest:row");
        await shows(".tasks .row", "bold one own one v1");
        await inPage(`globalThis.cells.choose("text", "ext:guest:cell"); return "null"`);
        await shows(".tasks .cell", "theirs");
        assert.match(
            await inPage<string>(
                `try { globalThis.cells.choose("text", "ext:guest:row"); } catch (error) { return JSON.stringify(error.message); } return '""'`,
            ),
            /is not one of tasks\.cell/,
        );

        // A new version of the point's module: the contributions of the other stay, and it hears of the service.
        writeFileSync(join(dropIns, "tasks.js"), host(2));
        await app.loader.reload("tasks.ts");
        await shows(".tasks .row", "bold one own one v2");
        assert.equal(await inPage(`return JSON.stringify(globalThis.heard.at(-1))`), 2);

        // Change the independent drawing in place, then restore the exact source. The selected
        // slot and key stay put, and the host does not reload.
        for (const [code, expected] of [
            [GUEST.replace('" + " + name', '" / " + name'), "own / one"],
            [GUEST, "own + one"],
        ] as const) {
            writeFileSync(join(dropIns, "guest.js"), code);
            await app.loader.reload("guest.ts");
            await shows(".tasks .marks", expected);
            await shows(".tasks .cell", "theirs");
            await shows(".tasks .row", "bold one own one v2");
        }

        // One that throws falls back to the default, and the page stays.
        await inPage(
            `globalThis.breakRow = true; (await import("/store.js")).store.set((s) => ({ extensionsRev: s.extensionsRev + 1 })); return "null"`,
        );
        await shows(".tasks .row", "own one v2");
        await shows(".tasks .cell", "theirs");

        // Without its module, a choice gives way to the point's own.
        await app.setExtensionEnabled(owner(app), "guest.ts", false);
        await shows(".tasks .cell", "text");
        await shows(".tasks .marks", "own");
        assert.equal(
            await inPage(`return JSON.stringify(document.querySelector(".tasks button"))`),
            null,
        );

        const shown = await inPage<Record<string, unknown>>(
            `return JSON.stringify(globalThis.tasksPocket.use("core:sessions").get())`,
        );

        assert.equal(shown.id, Number(session));
        assert.equal(shown.owner, true);
        assert.equal("home" in shown, false);
    },
);

test("Layout lists only the inner views in use, and resets each one alone", real, async () => {
    const both = { "tasks.note": "ext:guest:note", "tasks.row": "ext:guest:row" };
    const file = { "file:csv": "ext:tables:table" };
    const choices = () =>
        inPage<object>(`return JSON.stringify((await import("/view-choices.js")).viewChoices())`);

    /** The rows of the module's points in the open sheet, each with what it says. */
    const rows = async (expected: string[], what: string) => {
        let seen: string[] = [];

        await until(async () => {
            seen = await inPage<string[]>(
                `return JSON.stringify([...document.querySelectorAll('.layout-area[data-area^="tasks."] .layout-area-head')].map((each) => [...each.querySelectorAll("span")].map((one) => one.textContent).join(": ")))`,
            );

            return JSON.stringify(seen) === JSON.stringify(expected);
        }, what).catch(() => assert.deepEqual(seen, expected, what));
    };

    const press = async (selector: string, words = "") => {
        const found = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((each) => each.textContent.includes(${JSON.stringify(words)}))`;

        await until(() => inPage<boolean>(`return JSON.stringify(Boolean(${found}))`), words);
        await inPage(`${found}.click(); return "null"`);
    };

    await inPage(`globalThis.breakRow = false; return "null"`);
    await app.setExtensionEnabled(owner(app), "guest.ts", true);
    await inPage(`
        (await import("/view-choices.js")).setViewChoices(${JSON.stringify(file)});
        globalThis.tasksPocket.openPage("tasks");
        return "null"
    `);
    await shows(".tasks .note", "own note");
    await inPage(`
        (await import("/store.js")).openSheet({ type: "appearance", tab: "layout" });
        return "null"
    `);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(Boolean(document.querySelector(".layout-areas")))`,
            ),
        "Layout",
    );
    await rows([], "a point that nobody chose for has no row");

    await inPage(`
        (await import("/view-choices.js")).setViewChoices(${JSON.stringify({ ...file, ...both })});
        return "null"
    `);
    await rows(["Task note: Short", "Row: Bold"], "a row for each choice");
    await shows(".tasks .row", "bold one own one v2");
    await shows(".tasks .note", "short note");

    // 1 back, the other as it was. Undo knows the one that left the list.
    await press('[data-area="tasks.row"] .layout-area-head');
    await press('[data-area="tasks.row"] .layout-actions button', "Reset");
    await rows(["Task note: Short"], "the row went with its choice");
    assert.deepEqual(await choices(), { ...file, "tasks.note": both["tasks.note"] });
    await shows(".tasks .row", "own one v2");
    await shows(".tasks .note", "short note");
    await press(".layout-label button", "Undo");
    await rows(["Task note: Short", "Row: Bold"], "Undo brings it back");
    assert.deepEqual(await choices(), { ...file, ...both });

    // A later choice of the same view is not Undo's to take.
    await press('[data-area="tasks.note"] .layout-area-head');
    await press('[data-area="tasks.note"] .layout-actions button', "Reset");
    await choose("tasks.note", "ext:guest:note");
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(![...document.querySelectorAll(".layout-label button")].some((each) => each.textContent === "Undo"))`,
            ),
        "no Undo after a newer choice",
    );

    // Reset all takes them too, not a file viewer.
    await press(".layout-label button", "Reset all");
    await rows([], "Reset all");
    assert.deepEqual(await choices(), file);
    await press(".layout-label button", "Undo");
    await rows(["Task note: Short", "Row: Bold"], "Undo of Reset all");

    // A choice whose module is off draws nothing: it waits, with no row.
    await app.setExtensionEnabled(owner(app), "guest.ts", false);
    await rows([], "the module is off");
    assert.deepEqual(await choices(), { ...file, ...both });
    await app.setExtensionEnabled(owner(app), "guest.ts", true);
    await rows(["Task note: Short", "Row: Bold"], "the module is back");

    // One that throws is still the choice: its row says so, and gives the way back.
    await inPage(
        `globalThis.breakRow = true; (await import("/store.js")).store.set((s) => ({ extensionsRev: s.extensionsRev + 1 })); return "null"`,
    );
    await rows(["Task note: Short", "Row: Bold failed"], "the failure");
    await press('[data-area="tasks.row"] .layout-area-head');
    await press('[data-area="tasks.row"] .layout-actions button', "Reset");
    await rows(["Task note: Short"], "the failed one is reset");
    await inPage(`
        (await import("/view-choices.js")).setViewChoices({});
        (await import("/store.js")).closeSheet();
        return "null"
    `);
});

test(
    "Layout resets a chosen place of the app and each tool card, and lists no other",
    real,
    async () => {
        const long = "server__a_tool_with_a_long_name_and_no_place_to_break_it_anywhere";
        const tool = (name: string) => `pocket-transcript.tool/${name}`;
        const wanted = {
            "core:artifacts": "ext:cards:list",
            [tool("*")]: "ext:cards:card",
            [tool("read")]: "ext:cards:card",
            [tool(long)]: "ext:cards:card",
        };
        // Not Layout's to list a second time, or at all.
        const others = {
            // It has its row among the parts of the app.
            "core:navigation-menu": "ext:cards:menu",
            // It goes with the session list, and nobody can choose it.
            "core:session-index": "ext:cards:index",
            // The module's own tool: the card shows with no choice.
            [tool("cards_look")]: "ext:cards:card",
            // Another card is there, this one is not.
            [tool("write")]: "ext:cards:gone",
            [tool("bash")]: "ext:away:card",
            // The file viewer has its own choice.
            "file:csv": "ext:cards:csv",
        };

        writeFileSync(
            join(dropIns, "cards.ts"),
            `/** cards */
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";

export default (_host, web) => {
    web.client("cards.js");

    return defineExtension({ name: "test-cards", tools: [defineTool({
        name: "cards_look", description: "Look", parameters: obj({}), execute: async () => ({ output: [] }),
    })] });
};
`,
        );
        writeFileSync(
            join(dropIns, "cards.js"),
            `export default ({ contribute }) => {
    const component = ({ BuiltIn }) => BuiltIn && null;

    contribute("core:artifacts", { id: "list", title: "Short list", component });
    contribute("core:navigation-menu", { id: "menu", title: "Menu", component });
    contribute("core:session-index", { id: "index", title: "Index", component });
    contribute("core:memory", { id: "memory", title: "Lessons", component });
    contribute("pocket-files.viewer", { id: "csv", title: "Table", key: "csv", data: { reads: "text" }, component });
    contribute("pocket-transcript.tool", {
        id: "card", title: "Calm card", key: ["read", "write", "cards_look", "${long}", "*"], component,
    });
};
`,
        );
        await app.loader.reload("cards.ts");
        await app.setExtensionEnabled(owner(app), "cards.ts", true);

        const choices = () =>
            inPage<Record<string, string>>(
                `return JSON.stringify((await import("/view-choices.js")).viewChoices())`,
            );
        const more = () =>
            inPage<Record<string, string>>(
                `return JSON.stringify((await import("/layout-choices.js")).moreViews())`,
            );

        /** A control as the keyboard uses it. */
        const enter = async (selector: string, words = "") => {
            const found = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((each) => each.textContent.includes(${JSON.stringify(words)}))`;

            await until(
                () => inPage<boolean>(`return JSON.stringify(Boolean(${found}))`),
                selector,
            );
            await inPage(`${found}.focus(); return "null"`);
            await page.press("Enter");
        };

        const titles = {
            "core:artifacts": "Artifact lists",
            [tool("*")]: "Tool cards: all others",
            [tool("read")]: "Tool cards: read",
            [tool(long)]: `Tool cards: ${long}`,
        };

        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify((await import("/views.js")).viewOptions("core:artifacts").some(({ id }) => id === "ext:cards:list"))`,
                ),
            "the module",
        );
        assert.deepEqual(await more(), {}, "what a module offers is no row");
        await inPage(`
        (await import("/view-choices.js")).setViewChoices(${JSON.stringify({ ...wanted, ...others })});
        (await import("/store.js")).openSheet({ type: "appearance", tab: "layout" });
        return "null"
    `);
        assert.deepEqual(await more(), titles);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(Boolean(document.querySelector('[data-area="core:artifacts"]')))`,
                ),
            "Layout",
        );
        assert.equal(
            await inPage<number>(
                `return JSON.stringify(document.querySelectorAll('[data-area="core:navigation-menu"]').length)`,
            ),
            1,
        );

        // The narrowest phone: a long tool name breaks, and its state stays beside it.
        await page.setViewport({ width: 344, height: 740, scale: 2, mobile: true });
        await until(
            () =>
                inPage<boolean>(`
                const head = document.querySelector('[data-area="${tool(long)}"] .layout-area-head');
                const [name, state] = head.querySelectorAll("span");
                const box = head.getBoundingClientRect();

                return JSON.stringify(
                    box.right <= innerWidth && box.height >= 44 && head.scrollWidth <= head.clientWidth &&
                    name.scrollWidth <= name.clientWidth + 1 && state.scrollWidth <= state.clientWidth + 1 &&
                    name.getBoundingClientRect().right <= state.getBoundingClientRect().left,
                );
            `),
            "the row to fit",
        );
        await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });

        for (const slot of [tool("read"), "core:artifacts"]) {
            const { [slot]: _, ...left } = { ...wanted, ...others } as Record<string, string>;

            await enter(`[data-area="${slot}"] .layout-area-head`);
            await enter(`[data-area="${slot}"] .layout-actions button`, "Reset");
            await until(async () => !(slot in (await choices())), `${slot} to be reset`);
            assert.deepEqual(await choices(), left);
            await enter(".layout-label button", "Undo");
            await until(async () => slot in (await choices()), `${slot} to be back`);
            assert.deepEqual(await choices(), { ...wanted, ...others });
        }

        // Reset all takes what Layout lists. What it never listed stays.
        const { "core:navigation-menu": _, ...unlisted } = others;

        await enter(".layout-label button", "Reset all");
        await until(async () => Object.keys(await more()).length === 0, "Reset all");
        assert.deepEqual(await choices(), unlisted);
        await inPage(`
        (await import("/view-choices.js")).setViewChoices({});
        (await import("/store.js")).closeSheet();
        return "null"
    `);
    },
);

// Last here: it takes the page's own source of views away.
test("Layout offers a place's default only as Built-in, not as a choice too", real, async () => {
    const ids = await inPage<string[]>(`
        const { setViewSource, viewOptions } = await import("/views.js");
        const views = ["shipped", "mine"].map((id) => ({
            id: "ext:m:" + id,
            pocket: { module: "m", title: "M" },
            spec: { id, title: id },
        }));

        setViewSource({ list: () => views, find: () => undefined, standard: () => views[0], failed() {} });

        return JSON.stringify(viewOptions("home").map(({ id }) => id));
    `);

    assert.deepEqual(ids, ["ext:m:mine"]);
});

test(
    "a part that a view keeps follows its place, and a steady one draws when it is new",
    real,
    async () => {
        const steps = await inPage<unknown[]>(`
        const { h, render } = await import("preact");
        const { useMemo } = await import("preact/hooks");
        const { renderDefault, setViewSource } = await import("/views.js");
        const drawn = {};
        const count = (name) => { drawn[name] = (drawn[name] ?? 0) + 1; };
        let kept;
        // Both keep their parts in a memo: the page its rows, a row its words.
        const components = {
            home: ({ parts }) => {
                kept = parts;

                return useMemo(() => ["Fixed", "Run", "a", "b"].map((name) => h(parts[name], { key: name })), []);
            },
            message: ({ parts }) => useMemo(() => h(parts.Words), []),
        };
        const views = Object.fromEntries(Object.entries(components).map(([point, component]) =>
            [point, { id: "ext:m:" + point, key: point, point, component, pocket: { module: "m" }, spec: {} }]));

        setViewSource({
            list: () => [], find: () => undefined, standard: (slot) => views[slot], failed() {},
            Boundary: ({ children }) => children, Guard: ({ children }) => children,
        });

        const box = document.body.appendChild(document.createElement("div"));
        const calls = [];
        const row = (name, text) => () => {
            count(name);

            return renderDefault("message", () => text, () =>
                ({ model: { id: name }, parts: { Words: () => { count(name + " words"); return h("i", null, text); } } }));
        };
        let now = 0;
        // One function for good, which reads what changes, as the rail's picture does.
        const Fixed = () => h("b", null, "at " + now);
        const Page = ({ rows }) => renderDefault("home", () => "none", () => ({
            model: {},
            steady: rows,
            parts: { Fixed, Run: ((turn) => () => h("button", { onClick: () => calls.push(turn) }))(now), ...rows },
        }));
        const steps = [];
        const show = async (rows) => {
            now += 1;
            render(h(Page, { rows }), box);
            await new Promise((done) => setTimeout(done, 20));
            box.querySelector("button").click();
            steps.push([box.textContent, { ...drawn }]);
        };
        const a = row("a", "one");

        await show({ a, b: row("b", "t") });
        await show({ a, b: row("b", "to") });
        await show({ a, b: row("b", "tok") });
        steps.push(calls);

        // Gone with its place: a part that something held on to draws nothing.
        render(null, box);
        render(h(kept.a), box);
        steps.push(box.textContent, drawn.a);
        render(null, box);
        box.remove();

        return JSON.stringify(steps);
    `);

        assert.deepEqual(steps, [
            ["at 1onet", { a: 1, "a words": 1, b: 1, "b words": 1 }],
            ["at 2oneto", { a: 1, "a words": 1, b: 2, "b words": 2 }],
            ["at 3onetok", { a: 1, "a words": 1, b: 3, "b words": 3 }],
            [1, 2, 3],
            "",
            1,
        ]);
    },
);
