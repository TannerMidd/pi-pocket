/** The ways to and from what an extension adds: its buttons in Extensions, its views in Layout, and home again. */
import { cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";
import { clickNavigation } from "./navigation-click.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
};
const dropIns = join(root, "data", "extensions");

/** One name for all it adds: a button that runs something, a page, and views of two parts of the app. */
const STUDIO = `
export const pocketApi = 2;

export default function (pocket) {
    const { html } = pocket;

    pocket.rail({ id: "studio", title: "Studio", run: () => pocket.openHome() });
    pocket.page({ id: "studio", title: "Studio", component: () => html\`<button
        class="studio-home" onClick=\${() => pocket.openHome()}
    >Home</button>\` });
    pocket.view({ slot: "workspace", id: "window", title: "Studio", component: ({ BuiltIn }) => html\`<\${BuiltIn} />\` });
    pocket.view({ slot: "home", id: "desk", title: "Studio", component: ({ BuiltIn }) => html\`<\${BuiltIn} />\` });
    (globalThis.studios ??= []).push(pocket);
}
`;
const MAP = `
export const pocketApi = 2;

export default function (pocket) {
    pocket.view({ slot: "home", id: "map", title: "Map", component: () => "Map" });
    globalThis.mapPocket = pocket;
}
`;

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let session = 0;

const read = async <T>(script: string) =>
    JSON.parse(
        await page.evaluate(`return JSON.stringify((await (async () => { ${script} })()) ?? null)`),
    ) as T;
const see = (expression: string) =>
    until(
        () => read<boolean>(`return Boolean(${expression})`).catch(() => false),
        expression,
        10_000,
    );
const state = "(await import('/store.js')).store.state";
const buttons = () =>
    read<string[]>(
        'return [...document.querySelectorAll(".ext-inspector-open button")].map((each) => each.innerText.trim())',
    );

const inspect = async (file: string) => {
    await page.evaluate(
        `(await import("/store.js")).openSheet({ type: "extension-detail", file: ${JSON.stringify(file)} })`,
    );
    await see('document.querySelector(".ext-inspector-open button")');
};

const press = (words: string) =>
    page.evaluate(
        `[...document.querySelectorAll(".ext-inspector-open button, .layout-label button")].find((each) => each.innerText.trim() === ${JSON.stringify(words)}).click()`,
    );
const choices = () => read<object>('return (await import("/view-choices.js")).viewChoices()');
const choose = (label: string) =>
    page.evaluate(
        `[...document.querySelectorAll('[aria-label="Whole layout"] label')].find((each) => each.innerText.trim().toLowerCase().startsWith(${JSON.stringify(label.toLowerCase())})).querySelector("input").click()`,
    );

const openSession = async () => {
    await page.evaluate(`(await import("/store.js")).navigate(${session})`);
    await see('document.querySelector(".composer textarea")');
};

const atHome = () =>
    see(
        `location.pathname === "/" && ${state}.conversationId === null && ${state}.page === null && document.querySelector(".layout.home")`,
    );

before(async () => {
    if (real.skip) {
        return;
    }

    mkdirSync(dropIns, { recursive: true });

    for (const [name, code] of [
        ["studio", STUDIO],
        ["map", MAP],
    ] as const) {
        writeFileSync(
            join(dropIns, `${name}.ts`),
            `/** ${name}. */\nexport default (_host, web) => { web.client("${name}.js"); };\n`,
        );
        writeFileSync(join(dropIns, `${name}.js`), code);
    }

    app = await openApp(scriptedModel());

    const owner = app.config.users.find((user) => user.role === "owner")!;

    await app.setExtensionEnabled(owner, "studio.ts", true);
    await app.setExtensionEnabled(owner, "map.ts", true);
    session = Number(await newSession(app));
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: join(root, "extension-ways"),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport({ width: 1280, height: 860, scale: 1, mobile: false });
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
    if (!real.skip) {
        await page.navigate(`${base}/`);
        await see(
            "globalThis.studios && globalThis.mapPocket && document.querySelector('.session-row')",
        );
    }
});

test(
    "one name for a button, a page, and two views: each way is named, and Layout is one",
    real,
    async () => {
        await inspect("studio.ts");
        assert.deepEqual(await buttons(), [
            "Open Studio from Tools",
            "Open Studio page",
            "Choose in Layout",
        ]);
        // Layout opens at its top: the whole layout, with no part of the app open.
        await press("Choose in Layout");
        await see("document.querySelector('[aria-label=\"Whole layout\"]')");
        assert.equal(await read('return document.querySelectorAll(".layout-area.open").length'), 0);
        assert.ok(
            await read(`
            const { top, bottom } = document.querySelector('[aria-label="Whole layout"]').getBoundingClientRect();
            return top >= 0 && bottom <= innerHeight;
        `),
            "the whole layout is in view",
        );
        await choose("Studio");
        assert.deepEqual(await choices(), {
            workspace: "ext:studio:window",
            home: "ext:studio:desk",
        });
        await see(
            '[...document.querySelectorAll(".layout-label button")].some((each) => each.innerText.trim() === "Undo")',
        );
        await press("Undo");
        assert.deepEqual(await choices(), {});
        await choose("Studio");
        await choose("Built-in");
        assert.deepEqual(await choices(), {});
        // The page and the button of the same name still do their own.
        await inspect("studio.ts");
        await press("Open Studio page");
        await see('document.querySelector(".studio-home")');
        await inspect("studio.ts");
        await press("Open Studio from Tools");
        await atHome();
    },
);

test("views of one part lead to that part, however many there are", real, async () => {
    await inspect("map.ts");
    assert.deepEqual(await buttons(), ["Choose in Layout"]);
    await press("Choose in Layout");
    await see('document.querySelector(".layout-area.open")?.dataset.area === "home"');
    await page.evaluate(
        'globalThis.mapPocket.view({ slot: "home", id: "night", title: "Map", component: () => "Night" })',
    );
    await inspect("map.ts");
    assert.deepEqual(await buttons(), ["Choose in Layout"]);
    await press("Choose in Layout");
    await see('document.querySelector(".layout-area.open")?.dataset.area === "home"');
    assert.equal(
        await read(
            "return document.querySelectorAll('[aria-label=\"Home: drawn by\"] input').length",
        ),
        4,
        "Built-in, both maps, and the studio's",
    );
});

test(
    "openHome leaves a page and its session as the app's Home does, and keeps the draft",
    real,
    async () => {
        await openSession();
        await page.type({ selector: ".composer textarea" }, "not sent yet");
        await page.evaluate('globalThis.studios.at(-1).openPage("studio")');
        await see('document.querySelector(".studio-home")');
        await clickNavigation(page, { selector: ".studio-home" });
        await atHome();
        // It went back to the list's own entry, so Back leaves the app from here, and Forward has the session.
        assert.equal(await read('return (await import("/back.js")).canGoBack()'), false);
        await page.evaluate("history.forward()");
        await see('document.querySelector(".composer textarea")?.value === "not sent yet"');
        await page.evaluate("history.back()");
        await atHome();
        // A page over home closes, and home stays.
        await page.evaluate('globalThis.studios.at(-1).openPage("studio")');
        await see('document.querySelector(".studio-home")');
        await clickNavigation(page, { selector: ".studio-home" });
        await atHome();
        // A session opened by its address has no list behind it: home takes its place.
        await page.navigate(`${base}/s/${session}`);
        await see('globalThis.studios && document.querySelector(".composer textarea")');
        await page.evaluate("globalThis.studios.at(-1).openHome()");
        await atHome();
        await openSession();
        await page.evaluate("history.back()");
        await atHome();
    },
);

test(
    "an old version of the module goes nowhere, once it is off and beside a new one",
    real,
    async () => {
        const owner = app.config.users.find((user) => user.role === "owner")!;
        const press = (version: number) =>
            page.evaluate(
                `globalThis.studios[${version}].openHome(); await new Promise((done) => setTimeout(done, 400));`,
            );
        const shown = () => read<number | null>(`return ${state}.conversationId`);

        await openSession();
        await app.setExtensionEnabled(owner, "studio.ts", false);
        await see('!(await import("/extension-ui.js")).browserModuleState("studio")');
        await press(0);
        assert.equal(await shown(), session, "turned off");
        await app.setExtensionEnabled(owner, "studio.ts", true);
        await see("globalThis.studios.length === 2");
        await press(0);
        assert.equal(await shown(), session, "beside the new version");
        await press(1);
        await atHome();
    },
);
