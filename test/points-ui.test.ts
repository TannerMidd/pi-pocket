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

	pocket.definePoint("row", { mode: "slot", title: "Row", default: Row });
	pocket.definePoint("action", { mode: "list", title: "Action" });
	pocket.definePoint("cell", { mode: "keyed", title: "Cell" });
	pocket.contribute("tasks.cell", { id: "text", title: "Text", key: "text", component: () => "text" });
	pocket.provide({ version: ${version} });
	pocket.page({ id: "tasks", title: "Tasks", component: function Tasks() {
		const TaskRow = pocket.usePoint("tasks.row");
		const actions = pocket.usePoint("tasks.action");
		const cells = pocket.usePoint("tasks.cell");
		const Cell = cells.get("text");

		globalThis.cells = cells;

		return h("div", { class: "tasks" },
			h("p", { class: "row" }, h(TaskRow, { name: "one" })),
			h("p", { class: "cell" }, h(Cell)),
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
	pocket.contribute("tasks.action", { id: "done", title: "Done", run: (name) => { globalThis.did = name; } });
	pocket.contribute("tasks.cell", { id: "cell", title: "Cell", key: ["text", "csv"], component: () => "theirs" });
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

        // One that throws falls back to the default, and the page stays.
        await inPage(
            `globalThis.breakRow = true; (await import("/store.js")).store.set((s) => ({ extensionsRev: s.extensionsRev + 1 })); return "null"`,
        );
        await shows(".tasks .row", "own one v2");
        await shows(".tasks .cell", "theirs");

        // Without its module, a choice gives way to the point's own.
        await app.setExtensionEnabled(owner(app), "guest.ts", false);
        await shows(".tasks .cell", "text");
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
