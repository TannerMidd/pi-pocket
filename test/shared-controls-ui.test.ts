// The buttons for boards, peek tiles, widgets, artifacts and lessons belong to modules: each goes alone, a drop-in can
// take its place, and what was saved stays in reach without them.
import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { clickNavigation } from "./navigation-click.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = { skip: findBrowser() === undefined ? "no Chromium" : false };
const roles = ["owner", "guest", "viewer"] as const;

/** A module of the owner's own, with a control in each place that the shipped modules use. */
const DROP_IN = `export default (pocket) => {
    const { html } = pocket;
    const run = (id) => () => { (globalThis.ran ??= []).push(id); };
    pocket.rail({ id: "crew", title: "Crew", group: "activity", getBadge: () => 3, run: run("crew") });
    pocket.rail({ id: "talk", title: "Talk", group: "navigation", icon: "mic", run: run("talk"),
        shows: ({ location }) => location === "rail" });
    pocket.menu({ id: "timer", label: "Timer", group: "activity", keepMenu: true, run: run("timer") });
    pocket.place({ id: "shelf", title: "Shelf", getBadge: () => 2, run: run("shelf") });
    pocket.contribute("core:message", { id: "bad", title: "Bad row", component() { throw new Error("No"); } });
    pocket.contribute("core:message", { id: "count", title: "Count", component: ({ model }) =>
        html\`<button class="list-item" onClick=\${() => { globalThis.counted = model.text; }}><span>Count words</span></button>\` });
    pocket.arrange("rail", { hide: ["core:peeks", "core:running"] });
    pocket.contribute("pocket-topbar.button", { id: "frame", title: "Framed", component: ({ model, BuiltIn }) =>
        html\`<span class="framed" data-button=\${model.button}><\${BuiltIn} /></span>\` });
    pocket.contribute("pocket-topbar.button", { id: "words", title: "Words", component: ({ model, actions }) =>
        html\`<button class="worded" data-button=\${model.button}
            onClick=\${actions[model.button.slice(5)]}>\${model.button}</button>\` });
    pocket.contribute("topbar", { id: "items", title: "Items", component: ({ parts }) => html\`<\${parts.Items} />\` });
    pocket.contribute("topbar", { id: "same", title: "Same", component: ({ BuiltIn }) => html\`<\${BuiltIn} />\` });
};`;

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let id: Awaited<ReturnType<typeof newSession>>;
let base = "";
const pages = {} as Record<(typeof roles)[number], BrowserPage>;

const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);
const read = async <T>(page: BrowserPage, script: string) =>
    JSON.parse(
        await page.evaluate(`return JSON.stringify((await (async () => { ${script} })()) ?? null)`),
    ) as T;
const see = (page: BrowserPage, expression: string) =>
    until(
        () => read<boolean>(page, `return Boolean(${expression})`).catch(() => false),
        expression,
        10_000,
    );

const load = async (page: BrowserPage) => {
    await until(
        async () => (await page.navigate(`${base}/s/${id}`)).status === 200,
        "the page loaded",
        30_000,
    );
    // A viewer has no message box.
    await see(page, 'document.querySelector(".topbar .title-open:enabled")');
    await see(page, '(await import("/extension-ui.js")).extensionRailItems().length > 0');
};

/** Open a sheet, and give the names of its rows and tiles. */
const names = async (page: BrowserPage, sheet: string) => {
    await page.evaluate(`
        const { closeSheet, openSheet } = await import("/store.js");
        closeSheet();
        while (document.querySelector(".sheet-host")) {
            await new Promise((done) => requestAnimationFrame(done));
        }
        openSheet(${sheet});
    `);
    await see(page, 'document.querySelector(".sheet-host:not(.leaving) .sheet-body button")');

    return read<string[]>(
        page,
        `return [...document.querySelectorAll(".sheet-host .sheet-body :is(.menu-name, .place-label)")]
            .map((each) => each.textContent.trim())`,
    );
};

const TOOLS = '{ type: "tools" }';
const ACTIVITY = '{ type: "activity" }';
const PLACES = '{ type: "menu", section: "all" }';
const launcher = (page: BrowserPage) =>
    read<string[]>(
        page,
        'return (await import("/extension-ui.js")).extensionLauncherItems().map((each) => each.id)',
    );
const press = (page: BrowserPage, name: string) =>
    page.evaluate(`
        [...document.querySelectorAll(".sheet-host:not(.leaving) .sheet-body button")]
            .find((each) => each.innerText.trim().startsWith(${JSON.stringify(name)}))
            .click();
    `);

before(async () => {
    if (real.skip) {
        return;
    }

    const drop = join(root, "data", "extensions");

    mkdirSync(drop, { recursive: true });
    writeFileSync(join(drop, "crew.ts"), `export default (_, web) => { web.client("crew.js"); };`);
    writeFileSync(join(drop, "crew.js"), DROP_IN);
    app = await openApp(
        scriptedModel((context) => {
            const { role, text } = lastText(context as never);

            return role === "user" && text.includes("Publish a page")
                ? fauxAssistantMessage(
                      [
                          fauxToolCall("artifact", {
                              id: "report",
                              title: "Yearly report",
                              content: "<h1>Report</h1>",
                          }),
                      ],
                      { stopReason: "toolUse" },
                  )
                : fauxAssistantMessage([fauxText("Done with the page.")]);
        }),
    );

    for (const file of ["artifacts.ts", "things.ts", "memory.ts", "subagents.ts"]) {
        await turn(file, true);
    }

    await turn("crew.ts", false);
    id = await newSession(app);
    await say(app, id, "Publish a page");
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: join(root, "shared-controls"),
        load: async () => undefined,
        save: () => {},
    });

    for (const [index, role] of roles.entries()) {
        const token =
            role === "owner" ? app.config.ownerToken : app.config.addUser(`A ${role}`, role).token;

        pages[role] = await browsers.open(index + 1);
        await pages[role].setViewport(VIEWPORTS.desktop);
        await pages[role].navigate(`${base}/login?token=${encodeURIComponent(token)}`);
        await load(pages[role]);
    }
});

after(async () => {
    try {
        await browsers?.closeAll({ final: true });
    } finally {
        server?.closeAllConnections();
        server?.close();
        await app?.close();
        cleanUp();
    }
});

test("each control shows once, for each role", real, async () => {
    for (const role of roles) {
        const tools = await names(pages[role], TOOLS);
        const activity = await names(pages[role], ACTIVITY);
        const places = await names(pages[role], PLACES);

        for (const [list, name] of [
            [tools, "Widgets"],
            [tools, "All artifacts"],
            [tools, "Peek tiles"],
            [activity, "Running now"],
            [activity, "Subagents"],
            [places, "Artifacts"],
            [places, "Widgets"],
            [places, "Peeks"],
        ] as const) {
            assert.equal(list.filter((each) => each === name).length, 1, `${role}: ${name}`);
        }

        const ids = await launcher(pages[role]);

        assert.equal(new Set(ids).size, ids.length, role);
    }
});

test("one module off takes its own controls, and no others", real, async () => {
    const page = pages.owner;

    await turn("pocket-peeks.ts", false);
    await see(page, '!(await import("/keys.js")).actionRow("core:peeks")');

    const tools = await names(page, TOOLS);

    assert.ok(!tools.includes("Peek tiles"));
    assert.ok(tools.includes("Widgets") && tools.includes("All artifacts"));
    assert.ok(!(await names(page, PLACES)).includes("Peeks"));
    assert.ok(!(await launcher(page)).includes("core:peeks"));

    // While the tiles are on, the way to turn them off stays. Then it goes.
    await page.evaluate('(await import("/theme.js")).setPrefs({ peeks: true })');
    assert.ok((await names(page, TOOLS)).includes("Peek tiles"));
    await press(page, "Peek tiles");
    await see(page, '!(await import("/theme.js")).prefs().peeks');
    assert.ok(!(await names(page, TOOLS)).includes("Peek tiles"));
    await turn("pocket-peeks.ts", true);
    await see(page, '(await import("/keys.js")).actionText("core:peeks") !== ""');
});

test(
    "without their modules, saved work and what runs stay in reach for each role",
    real,
    async () => {
        const files = ["pocket-artifact-views.ts", "pocket-widget-views.ts", "pocket-running.ts"];

        for (const file of files) {
            await turn(file, false);
        }

        for (const role of roles) {
            const page = pages[role];

            await see(
                page,
                '!(await import("/store.js")).store.state.server.ui.some((each) => each.module === "pocket-running")',
            );
            const activity = await names(page, ACTIVITY);

            assert.ok(activity.includes("Running now"), role);
            assert.ok(!activity.includes("Subagents"), `${role}: on, and none are left`);
            assert.ok((await names(page, PLACES)).includes("Artifacts"), role);
            assert.ok((await names(page, TOOLS)).includes("All artifacts"), role);
            await press(page, "All artifacts");
            await see(
                page,
                'document.querySelector(".sheet-host:not(.leaving)").innerText.includes("Yearly report")',
            );
        }

        for (const file of files) {
            await turn(file, true);
        }

        await see(
            pages.owner,
            '(await import("/extension-ui.js")).extensionRailItems("activity").some((each) => each.id === "core:subagents")',
        );
    },
);

test("a drop-in has the same places, and cannot hide Running now", real, async () => {
    const page = pages.owner;

    await turn("crew.ts", true);
    await see(page, `document.querySelector('.desktop-rail [data-nav="ext:crew:talk"]')`);
    await page.evaluate(
        `document.querySelector('.desktop-rail [data-nav="ext:crew:talk"]').click()`,
    );

    const activity = await names(page, ACTIVITY);

    assert.ok(activity.includes("Running now"));
    assert.ok(activity.includes("Crew") && activity.includes("Timer"));
    await press(page, "Timer");
    assert.ok(await read(page, 'return document.querySelector(".nav-menu") !== null'));
    await press(page, "Crew");
    await see(page, '!document.querySelector(".nav-menu")');

    const tools = await names(page, TOOLS);

    assert.ok(!tools.includes("Peek tiles") && !tools.includes("Crew") && !tools.includes("Talk"));
    assert.ok((await names(page, PLACES)).includes("Shelf"));
    await press(page, "2");
    assert.deepEqual(await read(page, "return globalThis.ran"), ["talk", "timer", "crew", "shelf"]);

    // A phone's bar asks the module too.
    await page.setViewport(VIEWPORTS.mobile);
    await see(page, 'document.querySelector(".mobile-rail")');
    assert.equal(
        await read(
            page,
            `return document.querySelector('.mobile-rail [data-nav="ext:crew:talk"]')`,
        ),
        null,
    );
    await page.setViewport(VIEWPORTS.desktop);
});

test("the top bar's button point still has the buttons that moved to modules", real, async () => {
    const page = pages.owner;
    const buttons = ["core:artifacts", "core:find", "core:subagents"];

    const choose = (point: string, view: string | null) =>
        page.evaluate(
            `(await import("/view-choices.js")).setViewChoice(${JSON.stringify(point)}, ${JSON.stringify(view)})`,
        );

    /** The buttons that the chosen view of the point drew, each as often as it did. */
    const drawn = (selector: string) =>
        `[...document.querySelectorAll(".topbar ${selector}")].map((each) => each.dataset.button).sort().join()`;

    await page.evaluate(`
        const { setShown } = await import("/slots.js");
        const { store } = await import("/store.js");
        setShown("topbar", "core:artifacts", true);
        setShown("topbar", "core:subagents", true);
        store.set({ view: { ...store.state.view, subagents: [{ conversationId: 9, name: "one", busy: true }] } });
    `);

    const own = `document.querySelectorAll('.topbar :is(.find-toggle, [aria-label="Artifacts"], [aria-label="Subagents: 1 working"])').length`;

    await see(page, `${own} === 3`);

    for (const bar of [null, "ext:crew:items", "ext:crew:same"]) {
        await choose("topbar", bar);
        await choose("pocket-topbar.button", "ext:crew:frame");
        await see(page, `${drawn(".framed")} === "${buttons.join()}"`);
        assert.equal(await read(page, `return ${own}`), 3, `the real buttons in ${bar}`);

        await choose("pocket-topbar.button", "ext:crew:words");
        await see(page, `${drawn(".worded")} === "${buttons.join()}"`);
        assert.equal(await read(page, `return ${own}`), 0, `no second button in ${bar}`);
        await choose("pocket-topbar.button", null);
        await see(page, `${own} === 3`);
    }

    await choose("topbar", null);
    await choose("pocket-topbar.button", "ext:crew:words");
    await see(page, 'document.querySelector(".topbar .worded")');
    await page.evaluate(`document.querySelector('.worded[data-button="core:artifacts"]').click()`);
    await see(page, '(await import("/store.js")).store.state.sheet?.type === "artifacts"');
    await page.evaluate(`
        const { closeSheet, store } = await import("/store.js");
        closeSheet();
        store.set({ teamOpen: null, view: { ...store.state.view, subagents: [] } });
    `);
    await see(page, '!document.querySelector(".sheet-host")');
    // The feature is on, so a bar can ask for them before the first one starts.
    await page.evaluate(`document.querySelector('.worded[data-button="core:subagents"]')?.click()`);
    await see(page, `(await import("/store.js")).store.state.teamOpen === ${id}`);
    await page.evaluate(`
        const { resetSlot } = await import("/slots.js");
        const { store } = await import("/store.js");
        resetSlot("topbar");
        store.set({ teamOpen: null });
    `);
    await choose("pocket-topbar.button", null);
});

test("a message's menu has the modules' rows, and a row that fails goes alone", real, async () => {
    const entry =
        '[...(await import("/store.js")).store.state.view.entries.values()].findLast((each) => each.kind === "assistant").id';

    const rows = async (page: BrowserPage) => {
        await page.evaluate(
            `const entryId = ${entry}; const { closeSheet, openSheet } = await import("/store.js"); closeSheet(); openSheet({ type: "message", entryId });`,
        );
        await see(
            page,
            'document.querySelector(".message-actions")?.innerText.includes("Copy text")',
        );

        return read<string[]>(
            page,
            'return [...document.querySelectorAll(".message-actions button > span:first-child")].map((each) => each.textContent.trim())',
        );
    };

    const all = await rows(pages.owner);

    assert.deepEqual(
        all.filter((each) => ["Remember…", "Count words", "Copy text"].includes(each)).length,
        3,
    );
    assert.equal(all.at(-1), "Copy text");
    await press(pages.owner, "Count words");
    assert.equal(await read(pages.owner, "return globalThis.counted"), "Done with the page.");
    await press(pages.owner, "Remember…");
    await see(
        pages.owner,
        'document.querySelector(".lesson-add textarea")?.value === "Done with the page."',
    );
    assert.ok((await rows(pages.guest)).includes("Remember…"));
    assert.ok(!(await rows(pages.viewer)).includes("Remember…"));

    await turn("memory.ts", false);
    await see(
        pages.owner,
        '!(await import("/store.js")).store.state.server.extensions.includes("pocket-memory")',
    );
    assert.ok(!(await rows(pages.owner)).includes("Remember…"));
    await turn("memory.ts", true);
    await turn("crew.ts", false);
});

test(
    "Appearance has the rows of peek tiles and lessons while their modules are on",
    real,
    async () => {
        const page = pages.owner;
        const text = 'document.querySelector(".appearance-settings").innerText';

        await names(page, '{ type: "appearance" }');
        await see(page, `${text}.includes("Lessons in folded activity")`);
        await page.evaluate(`
        [...document.querySelectorAll(".appearance-settings .segmented button")]
            .find((each) => each.innerText === "Badge").click();
    `);
        await see(page, '(await import("/theme.js")).prefs().foldedLessons === "badge"');
        await page.evaluate(
            `document.querySelector('[role=switch][aria-label="Peek tiles"]').click()`,
        );
        await see(page, '(await import("/theme.js")).prefs().peeks === true');
        await page.evaluate(
            `document.querySelector('[role=switch][aria-label="Peek tiles"]').click()`,
        );
        await turn("pocket-peeks.ts", false);
        // Layout still names the view of that name.
        await see(page, `!document.querySelector('[role=switch][aria-label="Peek tiles"]')`);
        assert.ok(await read(page, `return ${text}.includes("Lessons in folded activity")`));
        await turn("pocket-peeks.ts", true);
    },
);

test("safe mode has 1 plain control for each", real, async () => {
    const page = pages.owner;

    await page.navigate(`${base}/s/${id}?noext=1`);
    await see(page, 'document.querySelector(".composer textarea")');
    assert.equal(await read(page, 'return (await import("/safe-mode.js")).safeMode()'), true);

    const tools = await read<string[]>(
        page,
        'return (await import("/extension-ui.js")).extensionRailItems().map((each) => each.id)',
    );

    assert.deepEqual(tools, ["core:widgets", "core:all-artifacts", "core:pip", "core:peeks"]);

    // No module draws Activity and Tools here, so Tools has only the way to Extensions. The places are the app's own.
    const activity = await names(page, ACTIVITY);

    assert.equal(activity.filter((each) => each === "Running now").length, 1);

    const places = await names(page, PLACES);

    for (const name of ["Artifacts", "Widgets", "PiP", "Peeks"]) {
        assert.equal(places.filter((each) => each === name).length, 1, name);
    }

    await clickNavigation(page, { selector: '.nav-menu .place[data-place="pip"]' });
    await see(page, 'document.querySelector(".pip-panel:not(.leaving) .pip-plain-head")');
    await see(
        page,
        'document.querySelector(".pip-panel").getAnimations().every((each) => each.playState === "finished")',
    );
    assert.equal(
        (await page.click({ selector: '.pip-plain-head [aria-label="Close PiP"]' })).covered,
        undefined,
    );
    await see(page, '!document.querySelector(".pip-panel")');

    const ids = await launcher(page);

    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.includes("core:running") && ids.includes("core:peeks"));
});
