// Home in a real page: the app's own module draws it, a person's module takes the place of all of it or of the welcome
// alone, and without a module the app still has the list and a way to begin.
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
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { Browsers } from "../src/server/browser.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const WIDE = { width: 1280, height: 840, scale: 1, mobile: false };
const PHONE = { width: 390, height: 844, scale: 1, mobile: true };
const SHIPPED = fileURLToPath(new URL("../src/server/extensions/pocket-home", import.meta.url));

/** Somebody's module, which knows Home only by its public names. */
const MINE = `export default (pocket) => {
	const { h } = pocket;

	pocket.contribute("pocket-home.welcome", { id: "hello", title: "Hello", component: ({ model, actions, BuiltIn }) => {
		if (globalThis.breakHello) throw new Error("hello broke");

		return h("div", { class: "hello" },
			h("button", { class: "hello-open", onClick: () => actions.open(model.sessions[0].id) }, "Hello " + model.user),
			h(BuiltIn));
	} });
	pocket.contribute("home", { id: "around", title: "Around", component: ({ model, parts }) =>
		h("div", { class: "around" }, model.wide ? h(parts.Welcome) : h("div", { class: "home-list" }, h(parts.List))) });
	pocket.contribute("home", { id: "twice", title: "Twice", component: ({ parts }) =>
		h("div", { class: "twice" }, h(parts.List), h(parts.Sessions)) });
	pocket.contribute("sessions", { id: "mine", title: "Mine", component: ({ model }) =>
		h("p", { class: "my-list" }, String(model.sessions.length)) });
};
`;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first = 0;
/** While true, requests for Home's stylesheet wait in \`held\`. */
let holding = false;
let missing = false;
const held: (() => void)[] = [];

const read = async <T>(script: string) =>
    JSON.parse(
        await page.evaluate(`return JSON.stringify((await (async () => { ${script} })()) ?? null)`),
    ) as T;
const has = (selector: string) =>
    read<boolean>(`return document.querySelector(${JSON.stringify(selector)}) !== null`);
const count = (selector: string) =>
    read<number>(`return document.querySelectorAll(${JSON.stringify(selector)}).length`);
const see = (selector: string) => until(() => has(selector), selector);
const gone = (selector: string) => until(async () => !(await has(selector)), `no ${selector}`);
const state = <T>(name: string) =>
    read<T>(`return (await import("/store.js")).store.state.${name}`);
const click = (selector: string) =>
    read(`document.querySelector(${JSON.stringify(selector)}).click()`);
const closeAll = () =>
    read(`(await import("/store.js")).store.set({ sheet: null, launcher: false })`);
const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);

/** What this person chose, and nothing else. */
const choose = (choices: Record<string, string>) =>
    read(`
        const { setViewChoice, viewChoices } = await import("/view-choices.js");
        const next = ${JSON.stringify(choices)};

        for (const slot of new Set([...Object.keys(viewChoices()), ...Object.keys(next)])) {
            setViewChoice(slot, next[slot] ?? null);
        }
    `);

async function openHome(path = "/") {
    await page.navigate(`${base}${path}`);
    await until(async () => {
        try {
            return (await state("sessionsLoaded")) === true;
        } catch {
            return false;
        }
    }, "the sessions");
}

before(async () => {
    if (real.skip) {
        return;
    }

    const dropIns = join(root, "data", "extensions");

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(
        join(dropIns, "mine.ts"),
        `/** Mine */\nexport default (_host, web) => { web.client("mine.js"); };\n`,
    );
    writeFileSync(join(dropIns, "mine.js"), MINE);
    // The app's own files, as they are, under another name.
    writeFileSync(
        join(dropIns, "my-home.ts"),
        `/** My home */\nexport default (_host, web) => { web.client("my-home"); };\n`,
    );
    cpSync(SHIPPED, join(dropIns, "my-home"), { recursive: true });

    app = await openApp(scriptedModel());
    first = Number(await newSession(app));
    await newSession(app);
    await turn("mine.ts", true);

    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    server = createServer((request, response) => {
        if (!request.url?.includes("home.css")) {
            handle(request, response);
        } else if (missing) {
            response.writeHead(404).end();
        } else if (holding) {
            held.push(() => handle(request, response));
        } else {
            handle(request, response);
        }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "pocket-home-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(WIDE);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

beforeEach(async () => {
    if (real.skip) {
        return;
    }

    await page.setViewport(WIDE);
    await openHome();
    await closeAll();
    await choose({});
    await see(".pane > .splash");
});

test(
    "the module draws Home: the welcome beside the list, and the list alone on a phone",
    real,
    async () => {
        assert.equal(await count(".sessions"), 1);
        assert.equal(await count(".splash-row"), 2);
        assert.equal(
            await read(`return getComputedStyle(document.querySelector(".splash")).containerName`),
            "splash",
            "with its own stylesheet",
        );
        assert.deepEqual(
            await read(
                `return (await import("/views.js")).viewOptions("home").map(({ id }) => id).sort()`,
            ),
            ["ext:mine:around", "ext:mine:twice"],
            "Layout offers the others: the app's own is no choice",
        );

        // An index, and back to the link that opened it.
        await click('[data-family-open="home-all"]');
        await see(".family-explorer");
        assert.equal(await state("family.scope"), "all");
        await read(`history.back()`);
        await see(".splash");
        await until(
            () => read<boolean>(`return document.activeElement?.dataset.familyOpen === "home-all"`),
            "the focus back",
        );

        // New opens where it stands.
        await click('[data-start="home"]');
        assert.equal(await state("sheet.type"), "cwd");
        await closeAll();
        await click(".splash-menu");
        assert.equal(await state("sheet.type"), "menu");
        await until(
            () =>
                read<boolean>(
                    `return document.querySelector(".splash-menu").getAttribute("aria-expanded") === "true"`,
                ),
            "the open menu on its button",
        );
        await closeAll();

        await page.setViewport(PHONE);
        await see(".pane > .home-list > .sessions");
        assert.equal(await has(".splash"), false);
        assert.equal(await count(".sessions"), 1);
    },
);

test(
    "a digit opens its session, but not in a field, under a sheet, or on a phone",
    real,
    async () => {
        const [at] = await read<number[]>(
            `return (await import("/store.js")).workspaceOrder().map(({ id }) => id)`,
        );

        const stays = async (why: string) => {
            await page.press("1");
            await read(`await new Promise((done) => setTimeout(done, 80))`);
            assert.equal(await state("conversationId"), null, why);
        };

        await read(`document.querySelector(".sidebar .search input").focus()`);
        await stays("in the search");
        await read(
            `document.activeElement.value = ""; document.activeElement.dispatchEvent(new Event("input", { bubbles: true })); document.activeElement.blur()`,
        );
        await read(`(await import("/store.js")).openSheet({ type: "appearance" })`);
        await stays("under a sheet");
        await closeAll();
        await page.setViewport(PHONE);
        await gone(".splash");
        await stays("on a phone");
        await page.setViewport(WIDE);
        await see(".splash");
        await page.press("6");
        assert.equal(await state("conversationId"), null, "only the first five");
        await page.press("1");
        await until(async () => (await state("conversationId")) === at, "the first session");
    },
);

test(
    "another module takes the welcome alone, in the app's own Home and in somebody's",
    real,
    async () => {
        await choose({ "pocket-home.welcome": "ext:mine:hello" });
        await see(".pane > .hello > .splash");
        assert.equal(await count(".splash"), 1);
        assert.equal(await count(".home-view"), 0, "the parent is still the app's");

        // A Home of their own finds the same welcome, and the list that this person chose.
        await choose({
            home: "ext:mine:around",
            "pocket-home.welcome": "ext:mine:hello",
            sessions: "ext:mine:mine",
        });
        await see(".home-view > .around > .hello > .splash");
        await see(".sidebar .my-list");
        await page.setViewport(PHONE);
        await see(".home-view .around > .home-list .my-list");
        assert.equal(await count(".pane .my-list"), 1);
        await page.setViewport(WIDE);
        await see(".hello");

        // One that fails gives way to the app's, in the same place.
        await read(
            `globalThis.breakHello = true; (await import("/store.js")).store.set((s) => ({ extensionsRev: s.extensionsRev + 1 }))`,
        );
        await gone(".hello");
        await see(".home-view > .around > .splash");
        await read(`globalThis.breakHello = false`);

        // Back to the app's own, and the welcome's button does what Home's does.
        await openHome();
        await choose({ "pocket-home.welcome": "ext:mine:hello" });
        await see(".hello-open");
        await click(".hello-open");
        await until(async () => (await state("conversationId")) !== null, "a session");
    },
);

test(
    "the list stands in Home once: a view that draws it twice gives way to the app's",
    real,
    async () => {
        await page.setViewport(PHONE);
        await choose({ home: "ext:mine:twice" });
        await gone(".twice");
        await see(".pane > .home-list > .sessions");
        assert.equal(await count(".sessions"), 1);
    },
);

test(
    "the module's files under another name draw the same Home, with the app's own off",
    real,
    async () => {
        const drawn = () =>
            read<string>(
                `return document.querySelector(".splash").outerHTML.replace(/>(now|\\\\d+m)</g, "><")`,
            );
        const shipped = await drawn();

        await turn("pocket-home.ts", false);

        try {
            await turn("my-home.ts", true);
            await choose({ home: "ext:my-home:page" });
            await see(".pane > .home-view > .splash");
            assert.equal(await drawn(), shipped);
            await page.press("1");
            await until(async () => (await state("conversationId")) !== null, "a session");
        } finally {
            await turn("my-home.ts", false);
            await turn("pocket-home.ts", true);
        }
    },
);

test("without its module, and in safe mode, the list and New are there", real, async () => {
    const plain = async () => {
        await gone(".splash");
        await see(".pane .empty .button.primary");
        await click(".pane .empty .button.primary");
        assert.equal(await state("sheet.type"), "cwd");
        await closeAll();
        await see(".sidebar .session-row");
    };

    await turn("pocket-home.ts", false);

    try {
        await plain();
        // Somebody's Home that asks for the welcome gets the plain one there, and on a phone no second list.
        await choose({ home: "ext:mine:around" });
        await see(".around > .scroller .button.primary");
        await page.setViewport(PHONE);
        await see(".around > .home-list > .sessions");
        assert.equal(await count(".sessions"), 1);
        await page.setViewport(WIDE);
        await choose({});
    } finally {
        await turn("pocket-home.ts", true);
    }

    // It comes back where it was, with no reload.
    await see(".pane > .splash");

    // Safe mode runs no module, whatever this person chose, and leaving it brings Home back.
    await choose({ home: "ext:mine:around" });
    await openHome("/?noext=1");
    await plain();
    assert.equal(await has(".around"), false);
    await page.setViewport(PHONE);
    await see(".pane > .home-list .session-row");
    await page.setViewport(WIDE);
    await openHome("/?noext=0");
    await see(".around > .splash");
});

test(
    "when the app's own Home or its welcome fails, the plain one takes its place",
    real,
    async () => {
        // `row`: the welcome alone. `get`: Home itself.
        for (const broken of ["row", "get"]) {
            await openHome();
            await see(".pane > .splash");
            await read(`
            const { provideCore, serviceOf } = await import("/points.js");

            provideCore("home", { ...serviceOf("core:home"), ${broken}() { throw new Error("no ${broken}"); } });
            (await import("/store.js")).store.set({});
        `);
            await see(".pane .empty .button.primary");
            assert.equal(await has(".splash"), false);
            await until(
                () =>
                    read<boolean>(
                        `return [...document.querySelectorAll(".notice")].some((each) => each.textContent.includes("failed: no ${broken}"))`,
                    ),
                "the notice",
            );
            await click(".pane .empty .button:last-child");
            assert.equal(await state("launcher"), true);
            await closeAll();
        }
    },
);

test(
    "while its look is on the way, or never comes, Home is of use, and it loses nothing after",
    real,
    async () => {
        holding = true;

        try {
            // Wide: a way to begin at once, and never a Home without its look.
            await openHome();
            await see(".pane .empty .button.primary");
            await until(async () => held.length > 0, "the request");
            await click(".pane .empty .button.primary");
            assert.equal(await state("sheet.type"), "cwd");
            await closeAll();
            assert.equal(await has(".splash"), false);
            held.splice(0).forEach((answer) => answer());
            await see(".pane > .splash");
            assert.equal(await has(".pane .empty"), false);

            // A phone: what a person types in the list's search stays, and so does the caret.
            await page.setViewport(PHONE);
            await openHome();
            await see(".home-list .session-row");
            await until(async () => held.length > 0, "the request");
            await page.type({ selector: ".home-list .search input" }, "session");
            await read(`
            globalThis.oldList = document.querySelector(".home-list");
            document.activeElement.setSelectionRange(3, 3);
        `);
            held.splice(0).forEach((answer) => answer());
            await until(
                () => read<boolean>(`return !globalThis.oldList.isConnected`),
                "the module's Home",
            );
            assert.deepEqual(
                await read(`
                const field = document.querySelector(".home-list .search input");

                return [field.value, field === document.activeElement, field.selectionStart, document.querySelectorAll(".sessions").length];
            `),
                ["session", true, 3, 1],
            );
            await page.type({ selector: ".home-list .search input" }, "");
        } finally {
            holding = false;
            held.splice(0).forEach((answer) => answer());
        }

        // It never comes: a notice, and the plain Home.
        missing = true;

        try {
            await page.setViewport(WIDE);
            await openHome();
            await until(
                () =>
                    read<boolean>(
                        `return [...document.querySelectorAll(".notice")].some((each) => each.textContent.includes("home.css did not load"))`,
                    ),
                "the notice",
            );
            await see(".pane .empty .button.primary");
            assert.equal(await has(".splash"), false);
        } finally {
            missing = false;
        }
    },
);

test(
    "someone invited to one session gets the app's own Home, and nobody else's",
    real,
    async () => {
        const invited = app.config.addUser("Sid", "guest", [String(first)]);
        const theirs = new Browsers({
            dataDir: mkdtempSync(join(root, "pocket-home-invited-")),
            load: async () => undefined,
            save: () => {},
        });
        const mine = page;

        try {
            page = await theirs.open(1);
            await page.setViewport(WIDE);
            await page.navigate(`${base}/login?token=${encodeURIComponent(invited.token)}`);
            await openHome();
            await see(".pane > .splash");
            assert.equal(await count(".splash-row"), 1);
            assert.equal(await has('[data-start="home"]'), false, "they cannot start one");
            assert.deepEqual(
                await read(
                    `return (await import("/store.js")).store.state.server.ui.map(({ module }) => module).filter((name) => /home|mine/.test(name))`,
                ),
                ["pocket-home"],
            );
            await choose({ home: "ext:mine:around" });
            await see(".pane > .splash");
            assert.deepEqual(
                await read(`
                const { serviceOf } = await import("/points.js");
                const home = serviceOf("core:home");

                home.start();
                home.providers();

                return [home.get().start, home.row(${first}).path, (await import("/store.js")).store.state.sheet];
            `),
                [null, null, null],
            );
        } finally {
            page = mine;
            await theirs.closeAll({ final: true });
        }
    },
);
