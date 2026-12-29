// The session list is a module like a person's own: another takes the place of a part of it or adds to its rows, one
// that breaks costs only what it drew, and without the module, or in safe mode, the app's plain list still works.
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
import type { ConversationId } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { Browsers } from "../src/server/browser.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const dropIns = join(root, "data", "extensions");
const shipped = fileURLToPath(new URL("../src/server/extensions/", import.meta.url));

/** What a person writes: nothing here that the app's own module could not do too, and the other way round. */
const MINE = `export const pocketApi = 2;
export default (pocket) => {
	const { html } = pocket;

	globalThis.list = pocket.use("core:session-list");
	pocket.contribute("pocket-sessions.header", { id: "head", title: "My head", component: ({ model, actions, BuiltIn }) => {
		if (globalThis.breakHead) throw new Error("head broke");

		return html\`<h2 class="my-head">\${model.sessions.length} here</h2><\${BuiltIn} model=\${model} actions=\${actions} />\`;
	} });
	pocket.contribute("pocket-sessions.row", { id: "mark", title: "Mark", component: ({ session }) => {
		if (globalThis.breakRow) throw new Error("mark broke");

		return html\`<i class="my-mark">#\${session.id}</i>\`;
	} });
	pocket.contribute("sessions", { id: "whole", title: "My list", component: ({ model, actions }) => html\`<ul class="my-list" data-at=\${model.location}>
		\${model.sessions.map(({ id, title }) => html\`<li key=\${id}><button onClick=\${() => actions.open(id)}>\${title}</button></li>\`)}
	</ul>\` });
};
`;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first: ConversationId;
let second: ConversationId;

const read = async <T>(script: string, tab = page) =>
    JSON.parse(await tab.evaluate(`return JSON.stringify((() => { ${script} })() ?? null)`)) as T;
const count = (selector: string, tab = page) =>
    read<number>(`return document.querySelectorAll(${JSON.stringify(selector)}).length`, tab);
const shows = (selector: string, tab = page) =>
    until(async () => (await count(selector, tab)) > 0, selector);
const goes = (selector: string, tab = page) =>
    until(async () => (await count(selector, tab)) === 0, `no ${selector}`);
const click = (selector: string, tab = page) =>
    read(`document.querySelector(${JSON.stringify(selector)}).click()`, tab);
const choose = (slot: string, id: string | null) =>
    page.evaluate(
        `(await import("/view-choices.js")).setViewChoice(${JSON.stringify(slot)}, ${JSON.stringify(id)}); return "null"`,
    );
const redraw = (script: string) =>
    page.evaluate(
        `${script}; (await import("/store.js")).store.set((s) => ({ extensionsRev: s.extensionsRev + 1 })); return "null"`,
    );
const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);

async function tabOf(id: number, token: string) {
    const tab = await browsers.open(id);

    await tab.setViewport({ width: 1280, height: 860, scale: 1, mobile: false });
    await tab.navigate(`${base}/login?token=${encodeURIComponent(token)}`);

    return tab;
}

before(async () => {
    if (real.skip) {
        return;
    }

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(
        join(dropIns, "mine.ts"),
        `/** Mine */\nexport default (_host, web) => { web.client("mine.js", { access: "view" }); };\n`,
    );
    writeFileSync(join(dropIns, "mine.js"), MINE);
    app = await openApp(scriptedModel());
    await turn("mine.ts", true);
    first = await newSession(app);
    second = await newSession(app);
    await app.commands.updateSession(first, owner(app), { title: "Harbour lights" });
    await app.commands.updateSession(second, owner(app), { title: "Tide tables" });
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "sessions-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await tabOf(1, app.config.ownerToken);
    await page.navigate(`${base}/s/${first}`);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "a drop-in adds to each row, and takes a part's place once the person chooses it",
    real,
    async () => {
        await shows(`.session-row[data-id="${second}"] .my-mark`);
        assert.equal(await count(".session-row[data-id] .my-mark"), 2);
        assert.equal(await count(".my-head"), 0, "a module that turns on takes over nothing");

        await choose("pocket-sessions.header", "ext:mine:head");
        await shows(".sidebar .my-head");
        assert.equal(await count(".sidebar .new-button"), 1, "BuiltIn draws the app's own");
        assert.equal(await count(".sidebar .search input"), 1);
    },
);

test(
    "a list of a person's own takes the whole place, in the sidebar and in a phone's Home, once",
    real,
    async () => {
        await choose("sessions", "ext:mine:whole");
        await shows('.sidebar .my-list[data-at="sidebar"]');
        assert.equal(await count(".session-tabs"), 0);
        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await page.navigate(`${base}/`);
        await shows('.my-list[data-at="home"]');
        assert.equal(await count(".my-list"), 1);
        assert.equal(await count(".session-tabs"), 0);

        // It has no index of its own: the app's stays.
        await page.navigate(`${base}/s/index/all`);
        await shows(".family-explorer .family-filters");
        await page.navigate(`${base}/`);
        await shows('.my-list[data-at="home"]');

        await choose("sessions", null);
        await shows(".sessions .session-tabs");
        assert.equal(await count(".session-tabs"), 1);
        assert.equal(await count(".my-list"), 0);
        await page.setViewport({ width: 1280, height: 860, scale: 1, mobile: false });
        await page.navigate(`${base}/s/${first}`);
        await shows(".sidebar .session-tabs");
    },
);

test("a contribution that throws leaves the list, and the rest of it", real, async () => {
    await redraw("globalThis.breakHead = true; globalThis.breakRow = true");
    await goes(".sidebar .my-head");
    await goes(".sidebar .my-mark");
    await shows(".sidebar .new-button");
    assert.equal(await count(".sidebar .session-row[data-id]"), 2);
    await turn("mine.ts", false);
    await choose("pocket-sessions.header", null);
});

test(
    "without its module the plain list takes over, and the caret stays in the search",
    real,
    async () => {
        await page.type({ selector: ".sidebar .search input" }, "tide");
        await until(
            async () =>
                (await count(".sidebar .session-group:not(.kept) .session-row[data-id]")) === 1,
            "1 result",
        );
        await turn("pocket-sessions.ts", false);
        await goes(".sidebar .session-tabs");
        assert.deepEqual(
            await read(
                `const at = document.activeElement; return [at.matches(".sidebar .search input"), at.value, document.querySelectorAll(".sidebar .session-row[data-id]").length]`,
            ),
            [true, "tide", 1],
        );
        await click(`.sidebar .session-row[data-id="${second}"] .session`);
        await until(
            async () => (await read<string>("return location.pathname")) === `/s/${second}`,
            "the session",
        );
        await turn("pocket-sessions.ts", true);
        await shows(".sidebar .session-tabs");
        assert.equal(
            await read(`return document.querySelector(".sidebar .search input").value`),
            "tide",
        );
    },
);

test("the same files work as a drop-in under a name of their own", real, async () => {
    // The search of the test before is kept through every change of who draws the list.
    await page.evaluate(
        `const at = document.querySelector(".sidebar .search input"); at.value = ""; at.dispatchEvent(new Event("input", { bubbles: true })); return "null"`,
    );
    writeFileSync(
        join(dropIns, "my-sessions.ts"),
        `/** My sessions */\nexport default (_host, web) => { web.client("my-sessions", { access: "view" }); };\n`,
    );
    cpSync(join(shipped, "pocket-sessions"), join(dropIns, "my-sessions"), { recursive: true });
    await turn("pocket-sessions.ts", false);
    await goes(".sidebar .session-tabs");
    await turn("my-sessions.ts", true);
    await choose("sessions", "ext:my-sessions:list");
    await shows(".sidebar .session-tabs");
    assert.equal(await count(".sidebar .session-row[data-id]"), 2);
    await click('.sidebar [data-tab="priority"]');
    await shows('.sidebar [data-group="quiet"]');
    await click('.sidebar [data-tab="recent"]');

    // The index goes with the list that the person chose, and with no other choice.
    await page.navigate(`${base}/s/index/all`);
    await shows(".family-explorer .family-filters");
    assert.equal(await count(".family-explorer .session-row[data-id]"), 2);
    await page.navigate(`${base}/s/${first}`);
    await shows(".sidebar .session-tabs");
    await choose("sessions", null);
    await turn("my-sessions.ts", false);
    await turn("pocket-sessions.ts", true);
    await shows(".sidebar .session-tabs");
});

test(
    "safe mode has the plain list: it searches, opens a session, and starts one",
    real,
    async () => {
        const tab = await tabOf(2, app.config.ownerToken);

        await tab.navigate(`${base}/s/${first}?noext=1`);
        await shows(`.sidebar .session-row[data-id="${second}"]`, tab);
        assert.equal(await count(".sidebar .session-tabs", tab), 0);
        assert.equal(await count(".sidebar .new-button", tab), 1);
        await tab.type({ selector: ".sidebar .search input" }, "tide");
        await until(
            async () => (await count(".sidebar .session-row[data-id]", tab)) === 1,
            "1 result",
        );
        await click(".sidebar .session-row[data-id] .session", tab);
        await until(
            async () => (await read<string>("return location.pathname", tab)) === `/s/${second}`,
            "the session",
        );
    },
);

test(
    "the list's service gives each person only theirs, and does only what they may",
    real,
    async () => {
        await turn("mine.ts", true);

        const invited = app.config.addUser("Sid", "guest", [String(first)]);
        const viewer = app.config.addUser("Vic", "viewer");
        const sid = await tabOf(3, invited.token);

        // The list is one of the app's own screens, so someone invited to one session has it, but no drop-in.
        await sid.navigate(`${base}/s/${first}`);
        await shows(".sidebar .session-tabs", sid);
        assert.equal(await count(".sidebar .session-row[data-id]", sid), 1);
        assert.equal(await count(".sidebar .new-button", sid), 0);
        assert.equal(await count(".my-mark", sid), 0);

        const vic = await tabOf(4, viewer.token);

        await vic.navigate(`${base}/s/${first}`);
        await until(
            () => read<boolean>("return Boolean(globalThis.list?.get().loaded)", vic),
            "facts",
        );
        await shows(".sidebar .session-tabs", vic);
        assert.equal(await count(".sidebar .new-button", vic), 0);

        const facts = await read<{ canSteer: boolean; frozen: boolean; keys: string[] }>(
            `const { canSteer, sessions } = globalThis.list.get(); return {
            canSteer, frozen: Object.isFrozen(sessions) && sessions.every(Object.isFrozen), keys: Object.keys(sessions[0]),
        }`,
            vic,
        );

        assert.equal(facts.canSteer, false);
        assert.equal(facts.frozen, true);

        for (const own of ["approval", "card", "draft", "people", "failure", "subagents"]) {
            assert.ok(!facts.keys.includes(own), `${own} is the app's own`);
        }

        // Neither what this person may not do, nor what is not in their list, does anything.
        await read(
            `globalThis.list.archive([${first}], true); globalThis.list.pin([999999], true); globalThis.list.index("999999"); globalThis.list.setGroup("mine"); globalThis.list.openCard(${first})`,
            vic,
        );
        assert.deepEqual(
            await read(
                `const { sessions, pinned, group } = globalThis.list.get(); return [sessions.some((s) => s.archived || s.moving), pinned, group, location.pathname]`,
                vic,
            ),
            [false, [], "recent", `/s/${first}`],
        );
    },
);
