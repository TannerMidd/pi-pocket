import {
    type App,
    cleanUp,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import { clickNavigation } from "./navigation-click.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { BrowserError, Chromium } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { issueUpload } from "../src/server/upload-references.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

/** "risky please" calls a tool, which Lancet Guard asks about; everything else is echoed. */
const route: FauxResponseStep = (request) => {
    const { text } = lastText(request as never);

    if (text.startsWith("remember ")) {
        return fauxAssistantMessage(
            [fauxToolCall("memory", { action: "add", text: text.slice(9), scope: "project" })],
            { stopReason: "toolUse" },
        );
    }

    if (text.startsWith("relesson ")) {
        const [, id = "", ...rest] = text.split(" ");

        return fauxAssistantMessage(
            [fauxToolCall("memory", { action: "update", id, text: rest.join(" ") })],
            { stopReason: "toolUse" },
        );
    }

    if (text === "ask me") {
        const options = [
            { label: "Postgres", description: "One server" },
            { label: "SQLite", description: "A file" },
        ];
        const questions = [{ header: "Database", question: "Which database?", options }];

        return fauxAssistantMessage([fauxToolCall("ask", { questions })], {
            stopReason: "toolUse",
        });
    }

    return text === "risky please"
        ? fauxAssistantMessage([fauxToolCall("bash", { command: "true" })], {
              stopReason: "toolUse",
          })
        : fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first: ConversationId;

/** Run a script in the page and read back the JSON it returns. */
async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

type Where = {
    path: string;
    layers: number;
    sheet: string | null;
    section: string | null;
    files: boolean;
    file: string | null;
};

/** Where the app is: its address, how many layers its history entry stands for, and what is open (a menu's section too). */
const where = () =>
    inPage<Where>(`
        const { store } = await import("/store.js");

        return JSON.stringify({
            path: location.pathname,
            layers: history.state?.pocket?.layers ?? 0,
            sheet: store.state.sheet?.type ?? null,
            section: store.state.sheet?.section ?? null,
            files: document.querySelector(".files-tile:not(.leaving)") !== null,
            file: document.querySelector(".ft-view:not(.leaving) .ft-view-name")?.textContent ?? null,
        });
    `);

/** Wait until the app is where `expected` says, in the fields it names. */
async function reach(expected: Partial<Where>, what: string): Promise<void> {
    let last: Where | undefined;

    try {
        await until(async () => {
            last = await where();

            return Object.entries(expected).every(
                ([key, value]) => last![key as keyof Where] === value,
            );
        }, what);
    } catch {
        assert.fail(`${what}: the app is at ${JSON.stringify(last)}`);
    }
}

/** Back, as a phone's back gesture or button does it. */
const back = () => page.evaluate(`history.back()`);

const tap = async (selector: string) => {
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
            )) === true,
        selector,
    );
    await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
};

const row = (id: ConversationId) => `.home-list .session-row[data-id="${id}"] .session`;

/** Open the Files tile from the menu's tiles, where the top bar keeps it while it is closed. */
async function openFiles(): Promise<void> {
    await tap('.topbar [aria-label="Menu"]');
    await reach({ sheet: "menu" }, "the menu");
    await tap('.place[data-place="files"]');
}

/** The session list, freshly loaded at phone size with no panel open: each test starts from here. */
async function fresh(): Promise<void> {
    await page.setViewport(VIEWPORTS.mobile);
    await page.evaluate(`
        for (const key of Object.keys(sessionStorage)) {
            if (/^pocket\.(files|browser)/.test(key)) {
                sessionStorage.removeItem(key);
            }
        }
    `);
    // A layer still open (a sheet) closes by going back in history, which the page starts a moment after the viewport
    // changed. A traversal that the old page queues while this goes to "/" lands after it, on the session before it:
    // the page is then in that session, and shows no list. Wait for the layers to close and history to follow.
    await page.evaluate(`(await import("/store.js")).closeSheet()`);
    await until(async () => (await where()).layers === 0, "the layers closed", 10_000);
    await page.navigate(`${base}/`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list",
        20_000,
    );
}

/** Go to a session from inside the app, as a peek tile or a subagent's link does. */
const goTo = (id: ConversationId) =>
    page.evaluate(`(await import("/store.js")).navigate(${Number(id)})`);

before(async () => {
    if (chromium === undefined) {
        return;
    }

    writeFileSync(join(work, "README.md"), "# Hello\n\nA file to read.\n");
    writeFileSync(join(work, "web.env"), "PORT=3000\nHOST=127.0.0.1\n");
    mkdirSync(join(work, "Q2 review", "plan"), { recursive: true });
    writeFileSync(join(work, "Q2 review", "Site visit.md"), "Visit on Tuesday.\n");
    app = await openApp(scriptedModel(route));
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "mobile-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    first = await newSession(app);
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list",
        20_000,
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

/** How far the transcript is from its bottom, in pixels. */
const gap = () =>
    inPage<number>(`
        const scroller = document.querySelector(".pane > .scroller");

        return JSON.stringify(Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight));
    `);

/** Open the first session, with `count` rows of messages and answers, as the server would send them. */
async function openWithRows(count: number): Promise<void> {
    await fresh();
    await goTo(first);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${Number(first)})`,
            ),
        "the session's view",
    );
    await page.evaluate(`
        const { store } = await import("/store.js");
        const entries = Array.from({ length: ${count} }, (_, n) => ({ id: 920000 + n, kind: "assistant",
            stopReason: "stop", at: Date.now(),
            blocks: [{ type: "text", text: "Answer " + n + "\\n\\n" + "Words. ".repeat(40) }] }));

        store.set((state) => ({
            transcriptFrom: null,
            view: { ...state.view, entries: new Map(entries.map((entry) => [entry.id, entry])),
                order: entries.map((entry) => entry.id), live: { busy: false } },
        }));
        "shown";
    `);
}

test("the served SVG icon decodes as an image", real, async () => {
    const [width, height] = await inPage<[number, number]>(`
        const image = new Image();

        image.src = "/icon.svg";
        await image.decode();

        return JSON.stringify([image.naturalWidth, image.naturalHeight]);
    `);

    assert.ok(width > 0 && height > 0, "the icon has image dimensions");
});

test("back closes the open file, then the Files tile, then leaves the session", real, async () => {
    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await openFiles();
    await reach({ files: true, layers: 1 }, "the Files tile");
    await tap('.ft-row[data-path$="/README.md"]');
    await reach({ file: "README.md", layers: 2 }, "the file, over the tree");

    await back();
    await reach({ files: true, file: null, layers: 1 }, "back to the tree");
    await back();
    await reach({ files: false, layers: 0, path: `/s/${first}` }, "back to the conversation");
    await back();
    await reach({ path: "/" }, "back to the list");
});

test(
    "Places navigation: desktop menu docks beside the session and keeps its draft",
    real,
    async () => {
        await fresh();
        await page.setViewport({ ...VIEWPORTS.desktop, width: 1920, height: 1080 });
        await goTo(first);
        const box = ".pane .composer textarea";
        const menu = '.topbar [aria-label="Menu"]';

        assert.ok(await page.waitFor({ selector: box }));
        await page.type({ selector: box }, "Navigation draft");
        await page.click({ selector: menu });
        await reach({ sheet: "menu" }, "the session menu");
        const layout = await inPage<{ nav: string[]; quick: string[]; adjacent: boolean }>(`
        const tile = document.querySelector('.place[data-place="files"]');
        const panel = tile.closest('.sheet, [role="region"]');
        const area = panel.getBoundingClientRect();
        const pane = document.querySelector('.pane').getBoundingClientRect();
        const list = document.querySelector('.sidebar').getBoundingClientRect();
        return JSON.stringify({
            nav: [...document.querySelectorAll('.desktop-rail [data-nav]')].map(el => el.dataset.nav),
            quick: [...panel.querySelectorAll('.place')].map(el => el.dataset.place),
            adjacent: list.width > 0 && pane.left >= list.right - 2 &&
                area.left >= pane.right - 2 && Math.abs(area.right - innerWidth) <= 24,
        });
    `);

        assert.deepEqual(layout.nav, ["sessions", "activity", "tools", "account"]);
        assert.deepEqual(layout.quick, ["files", "changes", "find"]);
        assert.ok(layout.adjacent, "the drawer does not cover the list or conversation");
        assert.ok(await page.waitFor({ selector: '.nav-menu[role="region"]' }));
        await page.setViewport({ ...VIEWPORTS.desktop, width: 1024 });
        assert.ok(await page.waitFor({ selector: '.nav-menu[role="dialog"][aria-modal="true"]' }));
        await page.setViewport({ ...VIEWPORTS.desktop, width: 1920, height: 1080 });
        assert.ok(await page.waitFor({ selector: '.nav-menu[role="region"]' }));
        await clickNavigation(page, { selector: ".nav-menu .menu-all" });
        assert.ok(await page.waitFor({ selector: '.place[data-place="artifacts"]' }));
        await page.press("Escape");
        await reach({ sheet: "menu" }, "one step back to the session menu");
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.activeElement.innerText.trim() === 'All places')`,
                ),
            "focus returns to All places",
        );
        await page.press("Escape");
        await reach({ sheet: null }, "the conversation");
        await until(
            () =>
                inPage<boolean>(`return JSON.stringify(document.activeElement.matches('${menu}'))`),
            "focus returns to Menu",
        );
        assert.equal(
            await inPage(`return JSON.stringify(document.querySelector('${box}').value)`),
            "Navigation draft",
        );
        await page.type({ selector: box }, "");
    },
);

/** Reload this tab in safe mode, which loads no theme, so the app's own stylesheets show as they are. */
async function withoutTheme(t: { after: (hook: () => Promise<void>) => void }): Promise<void> {
    t.after(async () => {
        await page.evaluate(`sessionStorage.removeItem("pocket.noext")`);
    });
    await page.evaluate(`sessionStorage.setItem("pocket.noext", "1")`);
    await page.navigate(`${base}/`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector("#pocket-theme") === null && document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list without a theme",
        20_000,
    );
}

test(
    "Places navigation: with no theme, rail and menu use the app's row scale at every density",
    real,
    async (t) => {
        await fresh();
        await withoutTheme(t);
        await page.setViewport({ ...VIEWPORTS.desktop, width: 1920, height: 1080 });
        await goTo(first);
        await reach({ path: `/s/${first}` }, "the session");
        assert.ok(await page.waitFor({ selector: ".pane .composer textarea" }));

        // A click that lands while the top bar draws again (a browser module that loads late) can be lost: click
        // again until the menu is open, never while it is.
        for (let tries = 0; tries < 4 && (await where()).sheet !== "menu"; tries++) {
            await page.click({ selector: '.topbar [aria-label="Menu"]' });
            await until(async () => (await where()).sheet === "menu", "the menu", 2_000).catch(
                () => undefined,
            );
        }

        await reach({ sheet: "menu" }, "the menu");

        try {
            for (const [density, height] of [
                ["comfortable", "44px"],
                ["compact", "40.4px"],
                ["tight", "37.4px"],
            ] as const) {
                await page.evaluate(`
                    (await import("/theme.js")).setPrefs({ density: ${JSON.stringify(density)} });
                `);
                const measured = await inPage<{ density: string; minimum: string }>(`
                    const style = getComputedStyle(document.querySelector(".desktop-rail .rail-place"));
                    return JSON.stringify({
                        density: document.documentElement.dataset.density,
                        minimum: style.minHeight,
                    });
                `);

                assert.equal(measured.minimum, height, `${density} rail rows`);
                assert.equal(measured.density, density);
                const scale = await inPage<{
                    rail: number;
                    drawer: number;
                    brand: number;
                    row: number;
                    title: number;
                    label: number;
                }>(`
                    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
                    const style = (selector) => getComputedStyle(document.querySelector(selector));
                    return JSON.stringify({
                        rail: parseFloat(style(".desktop-rail").width),
                        drawer: parseFloat(style(".nav-menu").width),
                        brand: parseFloat(style(".rail-brand").width),
                        row: parseFloat(style(".nav-menu .menu-row").minHeight),
                        title: parseFloat(style(".nav-menu h2").fontSize),
                        label: parseFloat(style(".rail-label").fontSize),
                    });
                `);

                assert.ok(Math.abs(scale.rail - 64) < 0.1);
                assert.ok(Math.abs(scale.drawer - 320) < 0.1);
                assert.ok(Math.abs(scale.brand - 32) < 0.1);
                assert.equal(scale.row, parseFloat(height));
                assert.equal(scale.title, 16);
                assert.equal(scale.label, 11);
            }
        } finally {
            await page.evaluate(
                `(await import("/theme.js")).setPrefs({ density: "comfortable" });`,
            );
        }

        // Narrower than WIDE: the app draws the phone's rail in place of the side rail a moment after the resize.
        await page.setViewport({ ...VIEWPORTS.mobile, width: 844, height: 390 });
        let landscape = { visible: 0, height: 0 };

        await until(async () => {
            landscape = await inPage<{ visible: number; height: number }>(`
                const buttons = [...document.querySelectorAll(".mobile-rail .rail-place:not(.rail-assistant)")]
                    .filter((el) => el.getClientRects().length);
                return JSON.stringify({
                    visible: buttons.length,
                    height: Math.min(...buttons.map((el) => el.getBoundingClientRect().height)),
                });
            `);

            return landscape.visible === 4;
        }, "the phone's rail").catch(() => {});

        assert.equal(landscape.visible, 4, "all destinations remain available on a short screen");
        assert.ok(landscape.height >= 44);

        // The densities below stay in this browser: later tests start from the comfortable one.
        try {
            await page.evaluate(`(await import("/theme.js")).setPrefs({ density: "tight" });`);
            await page.setViewport({ ...VIEWPORTS.tablet, width: 1024, height: 768 });
            assert.ok(await page.waitFor({ selector: ".desktop-rail .rail-brand" }));
            assert.ok(await page.waitFor({ selector: ".nav-menu .menu-row" }));
            const touch = await inPage<{ brand: number; nav: number; row: number; tile: number }>(`
                const height = (selector) =>
                    parseFloat(getComputedStyle(document.querySelector(selector)).minHeight);
                return JSON.stringify({
                    brand: parseFloat(getComputedStyle(document.querySelector(".rail-brand")).height),
                    nav: height(".desktop-rail .rail-place"),
                    row: height(".nav-menu .menu-row"),
                    tile: height(".nav-menu .place"),
                });
            `);

            assert.equal(touch.brand, 44);
            assert.equal(touch.nav, 44);
            assert.equal(touch.row, 44);
            assert.equal(touch.tile, 44);
            const targetHeight = (selector: string) =>
                inPage<number>(
                    `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}).offsetHeight)`,
                );

            // Read layout size, not a rectangle scaled by the sheet's entrance animation.
            for (const width of [390, 1024]) {
                await page.setViewport({ ...VIEWPORTS.tablet, width, height: 844 });

                for (const density of ["compact", "tight"]) {
                    await page.evaluate(
                        `(await import('/theme.js')).setPrefs({density:${JSON.stringify(density)}})`,
                    );
                    assert.ok((await targetHeight(".nav-menu .menu-all")) >= 44, "All places");
                    assert.ok(
                        (await targetHeight(".nav-menu .sheet-head > .icon-button")) >= 44,
                        "Close",
                    );
                    await page.evaluate("(await import('/store.js')).openSheet({type:'tools'})");
                    assert.ok(
                        await page.waitFor({ selector: ".grouped-menu .tool-place-row .place" }),
                    );
                    assert.ok(
                        (await targetHeight(".grouped-menu .tool-place-row .place")) >= 44,
                        "Tools",
                    );
                    await page.evaluate("(await import('/store.js')).openSheet({type:'menu'})");
                    assert.ok(await page.waitFor({ selector: ".nav-menu .menu-all" }));
                }
            }

            await clickNavigation(page, { row: "App settings" });
            // The menu again, at its App settings page: until that draws, the first row is the overview's Rename.
            await reach({ sheet: "menu", section: "settings" }, "App settings");
            await until(
                () =>
                    inPage<boolean>(
                        `return JSON.stringify(document.querySelector(".nav-menu .menu-group .list-item:first-of-type")?.firstElementChild?.textContent === "Appearance")`,
                    ),
                "the Appearance row",
            );
            await clickNavigation(page, {
                selector: ".nav-menu .menu-group .list-item:first-of-type",
            });
            await reach({ sheet: "appearance" }, "Appearance");
            const sheetControls = await inPage<{ back: number; close: number }>(`
                const size = (selector) => {
                    const style = getComputedStyle(document.querySelector(selector));
                    return Math.min(parseFloat(style.width), parseFloat(style.height));
                };
                return JSON.stringify({
                    back: size(".sheet-back"),
                    close: size(".sheet-head > .icon-button"),
                });
            `);

            assert.equal(sheetControls.back, 44);
            assert.equal(sheetControls.close, 44);
        } finally {
            await page.evaluate(
                `(await import("/theme.js")).setPrefs({ density: "comfortable" });`,
            );
        }
    },
);

test(
    "Places navigation: Pocket's own look has a 72 px side rail of 52 px buttons, and 44 px buttons on a phone",
    real,
    async () => {
        await fresh();
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.getElementById("pocket-theme")?.dataset.urls?.includes("/themes/pocket/") === true)`,
                )) === true,
            "Pocket's look is on the page",
        );
        await page.evaluate(`(await import("/theme.js")).setPrefs({ density: "comfortable" });`);
        await page.setViewport({ ...VIEWPORTS.desktop, width: 1920, height: 1080 });
        await goTo(first);
        assert.ok(await page.waitFor({ selector: ".desktop-rail .rail-place" }));
        const side = await inPage<{ rail: number; button: number; brand: number }>(`
            const style = (selector) => getComputedStyle(document.querySelector(selector));
            return JSON.stringify({
                rail: parseFloat(style(".desktop-rail").width),
                button: parseFloat(style(".desktop-rail .rail-place").minHeight),
                brand: parseFloat(style(".rail-brand").height),
            });
        `);

        assert.equal(side.rail, 72);
        assert.equal(side.button, 52);
        assert.ok(side.brand >= 32);

        for (const [width, height] of [
            [390, 844],
            [844, 390],
        ] as const) {
            await page.setViewport({ ...VIEWPORTS.mobile, width, height });
            assert.ok(await page.waitFor({ selector: ".mobile-rail .rail-place" }));
            const phone = await inPage<number[]>(`
                return JSON.stringify([...document.querySelectorAll(".mobile-rail .rail-place:not(.rail-assistant)")]
                    .filter((el) => el.getClientRects().length)
                    .map((el) => el.getBoundingClientRect().height));
            `);

            assert.equal(phone.length, 4, `${width}x${height}: every destination shows`);
            assert.ok(
                phone.every((each) => each >= 44),
                `${width}x${height}: ${JSON.stringify(phone)} are touch targets`,
            );
        }
    },
);

test(
    "Places navigation: phone rail opens a modal and Sessions returns to the list",
    real,
    async () => {
        await fresh();
        await tap(row(first));
        await reach({ path: `/s/${first}` }, "the conversation");
        const rail = ".mobile-rail";
        const buttons = await inPage<{ name: string; x: number; y: number; height: number }[]>(`
        return JSON.stringify([...document.querySelectorAll('${rail} [data-nav]')]
            .filter(el => el.getClientRects().length).map(el => {
                const rect = el.getBoundingClientRect();
                return { name: el.dataset.nav, x: rect.x, y: rect.y, height: rect.height };
            }));
    `);

        assert.deepEqual(
            buttons.map(({ name }) => name),
            ["sessions", "activity", "tools", "account"],
        );
        assert.ok(
            buttons.every(
                (b, i) =>
                    b.height >= 40 && b.y === buttons[0]!.y && (!i || b.x > buttons[i - 1]!.x),
            ),
        );

        assert.ok(
            buttons[0]!.y + buttons[0]!.height >= VIEWPORTS.mobile.height - 12,
            "the rail is at the bottom edge",
        );

        for (const id of ["activity", "tools", "account"]) {
            const opener = `${rail} [data-nav="${id}"]`;

            await page.click({ selector: opener });
            await reach({ sheet: id, path: `/s/${first}` }, `the ${id} drawer`);
            assert.ok(await page.waitFor({ selector: '[role="dialog"][aria-modal="true"]' }));
            await page.press("Tab");
            assert.ok(
                await inPage<boolean>(
                    `return JSON.stringify(!!document.activeElement.closest('[role="dialog"]'))`,
                ),
                "Tab stays in the dialog",
            );
            await back();
            await reach(
                { sheet: null, layers: 0, path: `/s/${first}` },
                "Back closes only the drawer",
            );
        }

        await page.click({ selector: `${rail} [data-nav="sessions"]` });
        await reach({ path: "/" }, "the session list");
        assert.ok(await page.waitFor({ selector: row(first) }));
    },
);

for (const size of ["desktop", "mobile"] as const) {
    test(
        `Places navigation: Escape from Appearance restores App settings on ${size}`,
        real,
        async () => {
            await fresh();
            await page.setViewport(VIEWPORTS[size]);
            await page.evaluate(`(await import('/store.js')).openSheet({ type: 'appearance' })`);
            await reach({ sheet: "appearance", layers: 1 }, "standalone Appearance");
            await page.press("Escape");
            await reach({ sheet: null, layers: 0 }, "Escape closes standalone Appearance");

            await clickNavigation(page, { selector: '[data-nav="account"]' });
            await clickNavigation(page, { label: "App settings" });
            assert.ok(await page.waitFor({ selector: '.nav-menu[aria-label="App settings"]' }));
            await clickNavigation(page, {
                selector: ".nav-menu .menu-group .list-item:first-of-type",
            });
            await reach({ sheet: "appearance", layers: 3 }, "Appearance from Account");
            await page.press("Escape");
            await reach({ sheet: "menu", layers: 2 }, "Back to App settings");
            await until(
                () =>
                    inPage<boolean>(`const button = document.activeElement;
            return JSON.stringify(!!button.closest('.nav-menu[aria-label="App settings"]') &&
                button.matches('button') && button.firstElementChild?.textContent === 'Appearance');`),
                "the Appearance row regains focus",
            );
        },
    );
}

test(
    "Places navigation: a scoped viewer sees Find but no file tools or owner controls",
    real,
    async () => {
        const viewer = app.config.addUser("Navigation reader", "viewer", [String(first)]);
        const guests = new Browsers({
            dataDir: mkdtempSync(join(root, "places-viewer-")),
            load: async () => undefined,
            save: () => {},
        });

        try {
            const guest = await guests.open(1);
            const places = async () =>
                JSON.parse(
                    await guest.evaluate(
                        `return JSON.stringify([...document.querySelectorAll('.nav-menu .place')].map(el => el.dataset.place))`,
                    ),
                ) as string[];

            await guest.setViewport(VIEWPORTS.mobile);
            await guest.navigate(`${base}/login?token=${encodeURIComponent(viewer.token)}`);
            await guest.navigate(`${base}/s/${first}`);
            assert.ok(await guest.waitFor({ selector: '.topbar [aria-label="Menu"]' }));
            await guest.click({ selector: '.topbar [aria-label="Menu"]' });
            assert.ok(await guest.waitFor({ selector: '.nav-menu .place[data-place="find"]' }));
            assert.deepEqual(await places(), ["find"]);
            await clickNavigation(guest, { selector: ".nav-menu .menu-all" });
            assert.ok(
                await guest.waitFor({ selector: '.nav-menu .place[data-place="artifacts"]' }),
            );

            for (const id of ["files", "changes", "pip"]) {
                assert.ok(!(await places()).includes(id), `no ${id} for the viewer`);
            }

            await guest.press("Escape");
            await clickNavigation(guest, { label: "App settings" });
            assert.ok(await guest.waitFor({ selector: '.nav-menu[aria-label="App settings"]' }));
            const settings = await guest.evaluate(
                `return document.querySelector('.nav-menu').innerText`,
            );

            assert.match(settings, /Appearance/);
            assert.doesNotMatch(settings, /Providers|Restart server|Refresh models/);
        } finally {
            await guests.closeAll({ final: true });
            app.config.removeUser(viewer.user.id);
        }
    },
);

test("local Markdown file links use the viewer", real, async () => {
    const linked = await newSession(app);

    await say(
        app,
        linked,
        [
            "[web.env](web.env)",
            "[Website](https://example.com/web.env)",
            "[Unsafe](javascript:alert%281%29)",
            '<a href="https://example.com" data-path="web.env">Forged</a>',
        ].join("\n\n"),
    );
    await fresh();
    await goTo(linked);
    await reach({ path: `/s/${linked}` }, "the reply with file links");
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.reply .md a[data-path="web.env"]') !== null)`,
            )) === true,
        "the rendered links",
    );
    const links = await inPage<
        Record<string, { path: string | null; target: string | null; href: string | null }>
    >(`
        return JSON.stringify(Object.fromEntries(
            [...document.querySelectorAll(".reply .md a")].map((link) => [link.textContent, {
                path: link.getAttribute("data-path"),
                target: link.getAttribute("target"),
                href: link.getAttribute("href"),
            }]),
        ));
    `);

    assert.equal(links["web.env"]?.path, "web.env");
    assert.equal(links["web.env"]?.target, null, "local links stay in the app");

    for (const label of ["Website", "Unsafe", "Forged"]) {
        assert.equal(links[label]?.path, null, `${label} stays outside the file viewer`);
    }

    assert.equal(links.Unsafe?.href, null, "unsafe schemes are still stripped");
    await page.evaluate(`document.querySelector('.reply .md a[data-path="web.env"]').focus()`);
    await page.press("Enter");
    await reach({ sheet: "file", layers: 1 }, "the file opened by keyboard");
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".file-viewer")?.textContent.includes("PORT=3000") === true)`,
            )) === true,
        "the environment file contents",
    );
});

test("paths with spaces in their names open the viewer", real, async () => {
    const spaced = await newSession(app);

    await say(
        app,
        spaced,
        [
            "The notes are in `./Q2 review/Site visit.md`, the slides in `./Q2 review/plan/`.",
            "Also [the notes](<Q2 review/Site visit.md>).",
            "Commands stay code: `npm run build`, `/compact keep the plan`.",
            "With paths too: `node --check web/app.js`, `git diff src/app.ts`, `/model openai/gpt-5`.",
            "And `./scripts/run.sh prod`, `/usr/bin/env node`, `src/a.ts and src/b.ts`, `/etc/hosts (read-only)`.",
            "At home: `~/Site visit.md`, and versions: `reports/v1.0 review/plan.md`.",
        ].join("\n\n"),
    );
    await fresh();
    await goTo(spaced);
    await reach({ path: `/s/${spaced}` }, "the reply with spaced paths");
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.reply .md code[data-path]') !== null)`,
            )) === true,
        "the rendered paths",
    );
    const found = await inPage<{ code: Record<string, string | null>; link: string | null }>(`
        return JSON.stringify({
            code: Object.fromEntries(
                [...document.querySelectorAll(".reply .md code")].map((code) => [
                    code.textContent,
                    code.getAttribute("data-path"),
                ]),
            ),
            link: document.querySelector(".reply .md a")?.getAttribute("data-path") ?? null,
        });
    `);

    assert.equal(found.code["./Q2 review/Site visit.md"], "./Q2 review/Site visit.md");
    assert.equal(found.code["./Q2 review/plan/"], "./Q2 review/plan/");
    assert.equal(found.link, "Q2 review/Site visit.md");
    assert.equal(found.code["npm run build"], null, "a command stays code");
    assert.equal(found.code["/compact keep the plan"], null, "a slash command stays code");

    assert.equal(found.code["~/Site visit.md"], "~/Site visit.md");
    assert.equal(found.code["reports/v1.0 review/plan.md"], "reports/v1.0 review/plan.md");

    for (const command of [
        "node --check web/app.js",
        "git diff src/app.ts",
        "/model openai/gpt-5",
        "./scripts/run.sh prod",
        "/usr/bin/env node",
        "src/a.ts and src/b.ts",
        "/etc/hosts (read-only)",
    ]) {
        assert.equal(found.code[command], null, `${command} stays code`);
    }

    await page.evaluate(
        `document.querySelector('.reply .md code[data-path="./Q2 review/Site visit.md"]').click()`,
    );
    await reach({ sheet: "file", layers: 1 }, "the spaced file opened");
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".file-viewer")?.textContent.includes("Visit on Tuesday.") === true)`,
            )) === true,
        "the spaced file's contents",
    );
});

test("completed replies show stored message times across providers", real, async () => {
    await fresh();
    await goTo(first);
    await until(
        () =>
            inPage<boolean>(`
                return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${first});
            `),
        "the session view",
    );
    const expected = await inPage<{ text: string; dateTime: string; title: string }[]>(`
        const { store } = await import("/store.js");
        const { fromServer } = await import("/seen.js");
        const today = new Date().setHours(10, 30, 0, 0);
        const earlier = new Date(2020, 0, 2, 10, 30).getTime();
        const entries = [
            { id: 900101, kind: "assistant", provider: "anthropic", stopReason: "stop", at: today,
                blocks: [{ type: "text", text: "Today's answer." }] },
            { id: 900102, kind: "assistant", provider: "openai", stopReason: "stop", at: earlier,
                blocks: [{ type: "text", text: "An older answer." }] },
            { id: 900103, kind: "assistant", provider: "google", stopReason: "stop",
                blocks: [{ type: "text", text: "An answer without a timestamp." }] },
            { id: 900104, kind: "assistant", provider: "anthropic", stopReason: "toolUse", at: today,
                blocks: [{ type: "text", text: "An intermediate step." }] },
            { id: 900105, kind: "assistant", provider: "custom", stopReason: "stop", at: today,
                blocks: [
                    { type: "text", text: "Before thinking." },
                    { type: "thinking", text: "Thinking." },
                    { type: "text", text: "After thinking." },
                ] },
        ];

        store.set({ view: { ...store.state.view,
            entries: new Map(entries.map(entry => [entry.id, entry])),
            order: entries.map(entry => entry.id),
        } });

        return JSON.stringify([today, earlier, today].map((at, index) => {
            const date = new Date(fromServer(at));
            const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

            return {
                text: index === 1
                    ? date.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + time
                    : time,
                dateTime: date.toISOString(),
                title: date.toLocaleString(),
            };
        }));
    `);

    for (const viewport of [VIEWPORTS.mobile, VIEWPORTS.desktop]) {
        await page.setViewport(viewport);
        await until(
            () =>
                inPage<boolean>(`
                    return JSON.stringify(document.querySelectorAll(".reply").length === 6);
                `),
            "completed and intermediate replies rendered",
        );
        const shown = await inPage<typeof expected>(`
            return JSON.stringify([...document.querySelectorAll(".reply time")].map(time => ({
                text: time.textContent,
                dateTime: time.dateTime,
                title: time.title,
            })));
        `);

        assert.deepEqual(shown, expected, "one timestamp per completed answer with a stored time");
        assert.equal(
            await inPage<boolean>(`
                return JSON.stringify([...document.querySelectorAll(".reply time")].every(time => {
                    const bounds = time.getBoundingClientRect();

                    return bounds.width > 0 && bounds.right <= innerWidth && getComputedStyle(time).opacity === "1";
                }));
            `),
            true,
            "timestamps remain visible without hovering and fit the viewport",
        );
    }

    await page.evaluate(`(await import("/store.js")).openSheet({ type: "appearance" })`);
    await until(
        () =>
            inPage<boolean>(`
                return JSON.stringify(document.querySelector('.slot-layout[data-slot="reply"]') !== null);
            `),
        "reply layout controls",
    );

    try {
        assert.equal(
            await inPage<boolean>(`
                return JSON.stringify(document.querySelector('[aria-label="Show Message time"]') !== null);
            `),
            true,
            "message time is a configurable reply-slot item",
        );
        await tap('[aria-label="Show Message time"]');
        await until(
            () =>
                inPage<boolean>(`
                    return JSON.stringify(document.querySelectorAll(".reply time").length === 0);
                `),
            "message times hidden without hiding the reply actions",
        );
        assert.equal(
            await inPage<boolean>(`
                return JSON.stringify(document.querySelector(".reply .reaction-host") !== null);
            `),
            true,
        );
        await tap('[aria-label="Show Message time"]');
        await until(
            () =>
                inPage<boolean>(`
                    return JSON.stringify(document.querySelectorAll(".reply time").length === 3);
                `),
            "message times restored",
        );
        await tap('[aria-label="Move Message time later"]');
        await until(
            () =>
                inPage<boolean>(`
                    const actions = document.querySelector(".answer-actions");

                    return JSON.stringify(actions.firstElementChild.matches(".reaction-host") &&
                        actions.children[1].tagName === "TIME" &&
                        actions.lastElementChild.textContent.trim() === "More");
                `),
            "message time moved after React, with More still last",
        );
    } finally {
        await page.evaluate(`
            (await import("/slots.js")).resetSlot("reply");
            (await import("/store.js")).closeSheet();
        `);
    }
});

test(
    "on a phone, an invite lasts as long as chosen, and the one it replaces ends",
    real,
    async () => {
        const code = () =>
            inPage<string | null>(
                `return JSON.stringify(document.querySelector(".invite-code-value")?.textContent.replace(/\\s/g, "") ?? null)`,
            );
        const status = async (invite: string | null) =>
            (await fetch(`${base}/join/${invite}`)).status;

        await fresh();
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "invite" })`);
        await until(async () => (await code()) !== null, "the first invite");
        const first = await code();

        await page.evaluate(
            `[...document.querySelectorAll(".sheet .segmented button")].find((each) => each.textContent.trim() === "1 week").click()`,
        );
        await until(async () => ![null, first].includes(await code()), "the week's invite");
        const week = await code();

        assert.equal(await status(week), 200);
        await until(async () => (await status(first)) === 410, "the 15 minutes' invite, ended");

        await tap('.sheet label.check input[type="checkbox"]');
        await until(async () => ![null, week].includes(await code()), "the owner's invite");
        await until(async () => (await status(week)) === 410, "the week's invite, ended");
        await tap('.sheet label.check input[type="checkbox"]');
        await until(async () => (await code()) !== null, "a guest's invite again");
        const steer = await code();

        // Not for a frame does the sheet show an invite made for other settings: View only shows no Steer invite.
        await page.evaluate(`
            window.frames = [];
            const watch = () => {
                const on = document.querySelector(".sheet .segmented .on")?.textContent.trim();
                const code = document.querySelector(".invite-code-value")?.textContent.replace(/\\s/g, "");

                window.frames.push([on, code ?? null]);

                if (window.frames.length < 60) {
                    requestAnimationFrame(watch);
                }
            };

            requestAnimationFrame(watch);
            [...document.querySelectorAll(".sheet .segmented button")].find((each) => each.textContent.trim() === "View only").click();
        `);
        await until(async () => ![null, steer].includes(await code()), "the view-only invite");
        const frames = await inPage<[string, string | null][]>(
            `return JSON.stringify(window.frames)`,
        );

        assert.ok(
            !frames.some(([on, shown]) => on === "View only" && shown === steer),
            "no frame shows the Steer invite under View only",
        );
        const viewOnly = await code();

        // New invite makes another and leaves the one before working; closing leaves the last one working.
        await tap(".sheet .button.wide:last-of-type");
        await until(async () => ![null, viewOnly].includes(await code()), "another invite");
        const another = await code();

        assert.equal(await status(viewOnly), 200, "the one before New invite still works");
        await back();
        await reach({ sheet: null, layers: 0 }, "closed");
        assert.equal(await status(another), 200, "the last one shown still works");
    },
);

/** A compacted view can keep recent entries whose ids also occur before its summary. */
async function compactedView(): Promise<void> {
    await fresh();
    await goTo(first);
    await until(
        async () =>
            await inPage<boolean>(`
                return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${first});
            `),
        "the session view",
    );
    await page.evaluate(`
        const { store, actions } = await import("/store.js");
        const retained = { id: 900001, kind: "user", text: "retained message", images: 0, at: Date.now() };
        const summary = { id: 900002, kind: "compaction", summary: "Earlier messages" };

        window.earlierEntries = [retained];
        actions.history = async () => window.earlierEntries;
        store.set({ view: { ...store.state.view,
            entries: new Map([[summary.id, summary], [retained.id, retained]]),
            order: [summary.id, retained.id],
        } });
    `);
    await until(
        async () =>
            await inPage<boolean>(`
                return JSON.stringify([...document.querySelectorAll(".transcript button")]
                    .some(each => each.textContent === "Show earlier messages"));
            `),
        "earlier history available",
    );
}

test("a long open group draws its newest steps, and shows the rest when asked", real, async () => {
    await fresh();
    await goTo(first);
    await until(
        async () =>
            await inPage<boolean>(`
                return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${first});
            `),
        "the session view",
    );
    // A person's message, then a run of Pi's alone: 30 answers that each call a tool, and a result for each.
    await page.evaluate(`
        const { store } = await import("/store.js");
        const entries = [{ id: 910000, kind: "user", text: "go", images: 0, at: Date.now() }];

        for (let n = 1; n <= 30; n++) {
            entries.push({ id: 910000 + n * 2, kind: "assistant", stopReason: "toolUse", at: Date.now(),
                blocks: [{ type: "toolCall", id: "call" + n, name: "bash", args: { command: "echo " + n } }] });
            entries.push({ id: 910001 + n * 2, kind: "toolResult", callId: "call" + n, text: String(n), at: Date.now() });
        }

        store.set({ view: { ...store.state.view,
            entries: new Map(entries.map((entry) => [entry.id, entry])),
            order: entries.map((entry) => entry.id),
        } });
    `);
    const timeline = () =>
        inPage<{ steps: number; earlier: string | null }>(`
            const timeline = document.querySelector(".transcript .activity.open .timeline");

            return JSON.stringify({
                steps: timeline?.querySelectorAll(":scope > :not(.timeline-earlier)").length ?? 0,
                earlier: timeline?.querySelector(".timeline-earlier")?.textContent.trim() ?? null,
            });
        `);

    await until(async () => (await timeline()).steps > 0, "the open group");
    assert.deepEqual(await timeline(), { steps: 24, earlier: "Show 6 earlier steps" });
    await tap(".transcript .timeline-earlier");
    await until(async () => (await timeline()).steps === 30, "all 30 steps");
    assert.equal((await timeline()).earlier, null);
});

test("Keep activity folded opens and folds groups already on screen", real, async () => {
    await fresh();
    await goTo(first);
    await until(
        async () =>
            await inPage<boolean>(`
                return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${first});
            `),
        "the session view",
    );
    // The newest turn: a person's message, then one call of Pi's and its result.
    await page.evaluate(`
        const { store } = await import("/store.js");
        const entries = [
            { id: 920000, kind: "user", text: "go", images: 0, at: Date.now() },
            { id: 920001, kind: "assistant", stopReason: "toolUse", at: Date.now(),
                blocks: [{ type: "toolCall", id: "fold1", name: "bash", args: { command: "echo 1" } }] },
            { id: 920002, kind: "toolResult", callId: "fold1", text: "1", at: Date.now() },
        ];

        store.set({ view: { ...store.state.view,
            entries: new Map(entries.map((entry) => [entry.id, entry])),
            order: entries.map((entry) => entry.id),
        } });
    `);
    const groupOpen = () =>
        inPage<boolean | null>(`
            const group = document.querySelector(".transcript .activity");

            return JSON.stringify(group === null ? null : group.classList.contains("open"));
        `);
    const fold = (on: boolean) =>
        page.evaluate(`(async () => {
            (await import("/theme.js")).setPrefs({ foldActivity: ${on} });
        })()`);

    await until(async () => (await groupOpen()) === true, "the group, open by default");

    try {
        // Without a redraw, the group keeps the state it was drawn with until a reload.
        await fold(true);
        await until(
            async () => (await groupOpen()) === false,
            "the group folds with the switch on",
        );
        await fold(false);
        await until(
            async () => (await groupOpen()) === true,
            "the group opens with the switch off",
        );
    } finally {
        await fold(false);
    }
});

test("an open activity group draws a thought step", real, async () => {
    await fresh();
    await goTo(first);
    await until(
        async () =>
            await inPage<boolean>(`
                return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${first});
            `),
        "the session view",
    );
    await page.evaluate(`
        const { store } = await import("/store.js");
        const blocks = [{ type: "thinking", text: "Hmm." },
            { type: "toolCall", id: "think1", name: "bash", args: { command: "echo 1" } }];
        const entries = [{ id: 930000, kind: "user", text: "go", images: 0, at: Date.now() },
            { id: 930001, kind: "assistant", stopReason: "toolUse", at: Date.now(), blocks },
            { id: 930002, kind: "toolResult", callId: "think1", text: "1", at: Date.now() }];

        store.set({ view: { ...store.state.view,
            entries: new Map(entries.map((entry) => [entry.id, entry])),
            order: entries.map((entry) => entry.id),
        } });
    `);
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(!!document.querySelector('.activity.open [data-part="thinking"]'))`,
            ),
        "the thought step in the open group",
    );
});

test(
    "a folded group keeps a lesson that waits in sight, as a card or a badge, until it is decided",
    real,
    async () => {
        // A real run: the model calls the memory tool, and the server stores and sends the call and its result.
        const id = await newSession(app);

        await fresh();
        await goTo(id);
        await app.commands.submit(id, owner(app), {
            text: "remember Folded lesson that waits.",
            requestId: "fold-lesson-1",
        });
        await until(
            async () => (await modelTexts(app, id)).join().includes("echo:"),
            "the run that saved the lesson",
            20_000,
        );
        // A later turn: the group is no longer the newest, so it folds.
        await app.commands.submit(id, owner(app), { text: "again", requestId: "fold-lesson-2" });
        await until(
            async () => (await modelTexts(app, id)).join().includes("echo: again"),
            "the later turn",
            20_000,
        );

        const lesson = (await app.memory.view(id, owner(app))).lessons.find(
            (each) => each.text === "Folded lesson that waits.",
        )!;

        assert.equal(lesson.pending, true);

        const shown = () =>
            inPage<{ open: boolean; cards: string[]; badge: string | null }>(`
            const group = document.querySelector(".activity");

            return JSON.stringify({
                open: group?.classList.contains("open") ?? false,
                cards: [...document.querySelectorAll(".activity > .activity-lessons .lesson-text")]
                    .map((each) => each.textContent),
                badge: document.querySelector(".activity-head .activity-lessons-badge")?.textContent.trim() ?? null,
            });
        `);
        const setLook = (value: string) =>
            page.evaluate(`(async () => {
            (await import("/theme.js")).setPrefs({ foldedLessons: "${value}" });
        })()`);

        try {
            await until(async () => {
                const now = await shown();

                return !now.open && now.cards.join() === "Folded lesson that waits.";
            }, "the folded group, with the lesson's card under its line");
            await setLook("badge");
            await until(async () => {
                const now = await shown();

                return now.cards.length === 0 && now.badge === "1 lesson waits";
            }, "the badge on the line instead of the card");
            // Opened, the card shows at its step alone.
            await tap(".activity-head");
            await until(async () => {
                const now = await shown();

                return now.open && now.badge === null && now.cards.length === 0;
            }, "the open group, without the badge");
            await tap(".activity-head");
            await setLook("card");
            await until(async () => (await shown()).cards.length === 1, "the card again");
            // Decided elsewhere: the server's word takes it away, with no polling.
            await app.memory.change(
                id,
                work,
                { userId: owner(app).id, byPi: false, name: "Owner" },
                lesson.id,
                "approve",
                { text: lesson.text },
            );
            await until(async () => {
                const now = await shown();

                return now.cards.length === 0 && now.badge === null;
            }, "no card once the lesson is approved");
        } finally {
            await setLook("card");
            // The tests after this one count the project's lessons.
            await app.memory
                .change(
                    id,
                    work,
                    { userId: owner(app).id, byPi: false, name: "Owner" },
                    lesson.id,
                    "remove",
                )
                .catch(() => undefined);
        }
    },
);

test(
    "a lesson named by two calls shows at both by default, and at the newest alone with LESSON_CARDS.newestOnly",
    real,
    async () => {
        const id = await newSession(app);

        // Each turn ends with Pi's words: after a memory call, the echo of its result.
        const turn = async (text: string, requestId: string, ends: string) => {
            await app.commands.submit(id, owner(app), { text, requestId });
            await until(
                async () => (await modelTexts(app, id)).join().includes(ends),
                `the turn "${text}"`,
                20_000,
            );
        };

        await fresh();
        await goTo(id);
        await turn("remember Twice named lesson.", "twice-1", "echo: Saved [");

        const lesson = (await app.memory.view(id, owner(app))).lessons.find(
            (each) => each.text === "Twice named lesson.",
        )!;

        // Pi changes it while it waits: the same lesson, a second call.
        await turn(
            `relesson ${lesson.id} Twice named lesson, changed.`,
            "twice-2",
            "echo: Updated [",
        );
        await turn("again", "twice-3", "echo: again");

        const cards = () =>
            inPage<number>(
                `return JSON.stringify(document.querySelectorAll(".activity .lesson-call.waiting").length)`,
            );
        const newestOnly = (on: boolean) =>
            page.evaluate(`(async () => {
                (await import("/transcript.js")).LESSON_CARDS.newestOnly = ${on};
                const { store } = await import("/store.js");

                store.set({ memoryRev: (store.state.memoryRev ?? 0) + 1 });
            })()`);

        try {
            await until(async () => (await cards()) === 2, "a card under each folded group");
            await newestOnly(true);
            await until(async () => (await cards()) === 1, "one card, at the newest call");
            assert.equal(
                await inPage<string>(`
                    const groups = [...document.querySelectorAll(".activity")];

                    return JSON.stringify(groups.findIndex((each) => each.querySelector(".lesson-call.waiting")) === groups.length - 1 ? "newest" : "older");
                `),
                "newest",
            );
        } finally {
            await newestOnly(false);
            await app.memory
                .change(
                    id,
                    work,
                    { userId: owner(app).id, byPi: false, name: "Owner" },
                    lesson.id,
                    "remove",
                )
                .catch(() => undefined);
        }
    },
);

test("earlier history does not repeat a message kept after compaction", real, async () => {
    await compactedView();
    await page.evaluate(`
        [...document.querySelectorAll(".transcript button")]
            .find(each => each.textContent === "Show earlier messages").click();
    `);
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".history") !== null)`,
            ),
        "earlier history shown",
    );
    assert.equal(
        await inPage<number>(
            `return JSON.stringify(document.querySelectorAll("#entry-900001").length)`,
        ),
        1,
    );
});

test("a late earlier-history response stays out of another conversation", real, async () => {
    const other = await newSession(app);

    await compactedView();
    await page.evaluate(`
        (await import("/store.js")).actions.history = () => new Promise(resolve => window.finishHistory = resolve);
        [...document.querySelectorAll(".transcript button")]
            .find(each => each.textContent === "Show earlier messages").click();
    `);
    await goTo(other);
    await reach({ path: `/s/${other}` }, "the other conversation");
    await page.evaluate(`
        window.finishHistory(window.earlierEntries);
        await new Promise(resolve => requestAnimationFrame(resolve));
    `);
    assert.equal(
        await inPage<unknown>(
            `return JSON.stringify((await import("/store.js")).store.state.history)`,
        ),
        null,
    );
});

/** PiP closed and forgotten in this tab, so the tests after start without it. */
async function noPip(): Promise<void> {
    await page.evaluate(`
        (await import("/pip.js")).closePip();
        sessionStorage.removeItem("pocket.pip");
        (await import("/person-storage.js")).personStorage.set("pip.draft", null);
    `);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".pip-panel") === null)`,
            )) === true,
        "PiP's panel, gone",
    );
}

test(
    "/pip with words that cannot be sent leaves them in PiP's box, after its draft",
    real,
    async () => {
        await fresh();
        await page.setViewport(VIEWPORTS.desktop);
        await page.evaluate(`
        (await import("/person-storage.js")).personStorage.set("pip.draft", "a draft");
        const fetched = window.fetch;
        window.fetch = (url, init) =>
            String(url).endsWith("/submit") ? Promise.reject(new TypeError("offline")) : fetched(url, init);
        // Awaited: a promise the script leaves behind can be collected before it settles, which fails the call.
        await (await import("/pip.js")).askPip("hello pip");
    `);
        await until(
            async () =>
                (await inPage<string | null>(
                    `return JSON.stringify(document.querySelector(".pip-composer textarea")?.value ?? null)`,
                )) === "a draft\n\nhello pip",
            "the words, back in PiP's box after the draft",
        );
        await noPip();
    },
);

test(
    "a streamed update draws only the answer's last block, and not the session list",
    real,
    async () => {
        await fresh();
        // Wide, where the sidebar's list shows beside the session: a phone in a session draws no list at all.
        await page.setViewport(VIEWPORTS.desktop);
        await goTo(first);
        await reach({ path: `/s/${first}` }, "the session");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify((await import("/store.js")).store.state.view.conversation?.id === ${Number(first)})`,
                )) === true,
            "its view",
        );
        const drawn = await inPage<{
            kept: boolean;
            text: string;
            quiet: number;
            same: number;
            listed: string[];
            image: string | null;
        }>(`
        const { h, options, render } = await import("preact");
        const { Markdown } = await import("/ui.js");
        const { store } = await import("/store.js");
        const { browserModuleState } = await import("/extension-ui.js");
        const settle = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
        const box = document.createElement("div");

        // Extensions' browser modules load after the list shows, and each one that finishes draws every row again
        // (extensionsRev): not what this measures. Under load that comes late, so wait for them first.
        while (store.state.server.ui.some((each) => {
            const status = browserModuleState(each.module)?.status;

            return status !== "ready" && status !== "failed";
        })) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        await settle();
        await settle();
        render(h(Markdown, { text: "First block.\\n\\n![x](a.png)\\n\\nSecond", cache: false }), box);
        const first = box.querySelector("p");

        render(h(Markdown, { text: "First block.\\n\\n![x](a.png)\\n\\nSecond, longer", cache: false }), box);
        let rows = [];
        const diffed = options.diffed;

        let quiet = 0;
        let same = 0;
        let listed = [];

        options.diffed = (vnode) => {
            if (vnode.type?.name === "SessionRow") {
                rows.push(vnode.props.session.title ?? "");
            }

            diffed?.(vnode);
        };

        // Rows also draw again for what this probe does not do: a change to a store key that rows read (ROW_KEYS in
        // sessions.js), such as the extensionsRev that an extension's late status fetch bumps; the minute as it turns
        // (useMinute); or a session list that the server sends late for an earlier test. Try again after such a change.
        const rowKeys = ["server", "me", "pinned", "unread", "moving", "conversationId", "over", "chatRead",
            "chatReads", "peekSeen", "extensionsRev"];
        const inputs = () => [Math.floor(Date.now() / 60_000), ...rowKeys.map((key) => store.state[key])];
        let disturbed = true;

        try {
            for (let attempt = 0; attempt < 8 && disturbed; attempt++) {
                const before = inputs();
                let ours;

                rows = [];
                store.set((state) => ({ view: { ...state.view } }));
                await settle();
                quiet = rows.length;
                // The same sessions in a new list: no row has anything new to show.
                ours = [...store.state.sessions];
                store.set({ sessions: ours });
                await settle();
                same = rows.length - quiet;
                disturbed = store.state.sessions !== ours;

                rows = [];
                // One session renamed: its row, and no other.
                ours = store.state.sessions.map((session) =>
                    session.id === ${Number(first)} ? { ...session, title: "Renamed here" } : session,
                );
                store.set({ sessions: ours });
                await settle();
                listed = rows;
                disturbed ||=
                    store.state.sessions !== ours || inputs().some((value, at) => !Object.is(value, before[at]));
            }
        } finally {
            options.diffed = diffed;
        }

        return JSON.stringify({ kept: box.querySelector("p") === first, text: box.textContent, quiet, same, listed, image: box.querySelector("img")?.getAttribute("src") ?? null });
    `);

        assert.ok(drawn.kept, "the first block stays as it was drawn");
        assert.match(drawn.text, /Second, longer/, "the last block grows");
        assert.match(drawn.image ?? "", /^\/api\//, "an image path points at the server");
        assert.equal(drawn.quiet, 0, "a new view leaves the session list alone");
        assert.equal(drawn.same, 0, "the same sessions again draw no row");
        assert.deepEqual(drawn.listed, ["Renamed here"], "a changed session draws its row alone");
    },
);

test("a reconnect that brings the same data keeps it, and draws no session row", real, async () => {
    await fresh();

    const after = await inPage<{ same: string[]; rows: number }>(`
        const { options } = await import("preact");
        const { connect, store } = await import("/store.js");
        const settle = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
        const { browserModuleState } = await import("/extension-ui.js");
        // Extensions' browser modules load after the list shows, and each one that finishes draws every row again
        // (extensionsRev). A module goes on after that too: the Updates module asks the server for its status and
        // updates its menu entry whenever the answer comes, which under load is any time. That is theirs, not the
        // reconnect's, so the count below ignores a draw whose only new prop is extensionsRev.
        const loading = () => store.state.server.ui.some((each) => {
            const status = browserModuleState(each.module)?.status;

            return status !== "ready" && status !== "failed";
        });

        while (loading()) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        await settle();
        await settle();

        // Every row's props as they are now: draw them all once with a new extensionsRev, and keep what each row got.
        const baseline = new Map();
        const early = options.diffed;

        options.diffed = (vnode) => {
            if (vnode.type?.name === "SessionRow") {
                baseline.set(vnode.props.session.id, { ...vnode.props });
            }

            early?.(vnode);
        };
        store.set((state) => ({ extensionsRev: state.extensionsRev + 1 }));
        await settle();
        await settle();
        options.diffed = early;

        if (baseline.size === 0) {
            throw new Error("no session row drew for the baseline");
        }

        const keys = ["me", "models", "guard", "server", "themeList", "folderFavorites", "sessions"];
        const before = Object.fromEntries(keys.map((key) => [key, store.state[key]]));
        const stream = store.state.streamId;
        const Source = window.EventSource;
        let rows = 0;
        let received;
        const listed = new Promise((resolve) => (received = resolve));
        const diffed = options.diffed;

        options.diffed = (vnode) => {
            if (vnode.type?.name === "SessionRow") {
                const was = baseline.get(vnode.props.session.id);
                const props = Object.keys(vnode.props);

                // A draw counts unless extensionsRev is new and every other prop is the one it had.
                rows +=
                    was !== undefined &&
                    vnode.props.extensionsRev !== was.extensionsRev &&
                    props.every((key) => key === "extensionsRev" || vnode.props[key] === was[key])
                        ? 0
                        : 1;
            }

            diffed?.(vnode);
        };
        // The reconnect's own list must arrive before identity and draws are checked.
        window.EventSource = class extends Source {
            constructor(url) {
                super(url);
                this.addEventListener("sessions", received, { once: true });
            }
        };

        try {
            connect();
            await listed;
            await settle();
        } finally {
            window.EventSource = Source;
            options.diffed = diffed;
        }

        if (store.state.streamId === stream) {
            throw new Error("the reconnect did not receive a new stream");
        }

        return JSON.stringify({ same: keys.filter((key) => store.state[key] !== before[key]), rows });
    `);

    assert.deepEqual(after.same, [], "every equal value keeps its identity");
    assert.equal(after.rows, 0, "no session row draws again");
});

test("back to the list slides it in whole, and its rows do not rise in again", real, async () => {
    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await page.evaluate(`
        window.listRoutes = [];
        window.listRouteObserver = new MutationObserver((records) => {
            window.listRoutes.push(...records.flatMap((record) =>
                [record.target.dataset.route, record.oldValue]));
        });
        window.listRouteObserver.observe(document.documentElement, {
            attributes: true, subtree: true, attributeFilter: ["data-route"], attributeOldValue: true,
        });
    `);
    await back();
    await reach({ path: "/" }, "back to the list");

    const shown = await inPage<{ rows: number; animating: number; slide: boolean }>(`
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const rows = [...document.querySelectorAll(".home-list .session-row")];

        window.listRouteObserver.disconnect();

        return JSON.stringify({
            rows: rows.length,
            animating: rows.filter((each) => each.classList.contains("arriving") || each.getAnimations().length).length,
            slide: window.listRoutes.includes("back"),
        });
    `);

    assert.ok(shown.rows > 0, "the list shows its rows");
    assert.equal(shown.animating, 0, "no row rises in again");
    assert.ok(shown.slide, "the list slides in from the left");
});

test(
    "a session opened before shows again at once, and the server sends only what is new",
    real,
    async () => {
        const other = await newSession(app);

        await say(app, first, "kept here");
        await fresh();
        await tap(row(first));
        await reach({ path: `/s/${first}` }, "the session");
        const shownFirst = async () =>
            (await inPage<boolean>(
                `return JSON.stringify((document.querySelector('[data-part="transcript"]')?.textContent ?? "").includes("kept here"))`,
            )) === true;

        await until(shownFirst, "its message");
        // Whole, as a tab keeps it: its light entries came whole after the first view.
        await until(
            async () =>
                (await inPage<boolean>(`
                const { store } = await import("/store.js");

                return JSON.stringify(store.state.connection === "open" && ![...store.state.view.entries.values()].some((each) => each.partial));
            `)) === true,
            "its whole entries",
        );
        await goTo(other);
        await reach({ path: `/s/${other}` }, "another session");
        await say(app, first, "new while away");

        // The tab's connection, watched: it opens again, on the session shown, and stays open for the switch back.
        await inPage<boolean>(`
        const { connect, store } = await import("/store.js");
        const Source = window.EventSource;

        window.__views = [];
        window.__sources = 0;
        window.EventSource = class extends Source {
            constructor(url) {
                super(url);
                window.__sources++;
                this.addEventListener("view", (event) => {
                    const data = JSON.parse(event.data);

                    window.__views.push({ id: data.conversation.id, order: data.order?.length ?? -1,
                        orderFrom: data.orderFrom ?? null, entries: data.entries.map((each) => each.text ?? each.kind) });
                });
            }
        };
        connect();
        window.EventSource = Source;

        return "true";
    `);
        await until(
            async () =>
                (await inPage<boolean>(`
                const { store } = await import("/store.js");

                return JSON.stringify(store.state.connection === "open" && window.__views.length > 0);
            `)) === true,
            "connected again",
        );

        // Back: the kept session shows in the same frame as the switch, before the server is asked; then what came while
        // away arrives, and nothing else of the session, on the connection the tab has.
        const back = await inPage<{
            drawn: boolean;
            sources: number;
            switches: string[];
            views: { order: number; orderFrom: number | null; entries: string[] }[];
        }>(`
        const { navigate, store } = await import("/store.js");
        const send = window.fetch;
        const switches = [];

        window.__views.length = 0;
        window.fetch = (url, init) => {
            if (String(url).endsWith("/api/switch")) {
                switches.push(String(init.body));
            }

            return send(url, init);
        };

        try {
            navigate(${Number(first)});
            // What the switch put in the store, before any event came: the kept session, or none yet.
            const drawn = window.__views.length === 0 && store.state.view.conversation?.id === ${Number(first)} &&
                [...store.state.view.entries.values()].some((each) => each.text === "kept here");
            const until = Date.now() + 5000;
            const views = () => window.__views.filter((each) => each.id === ${Number(first)});

            while (!views().some((each) => each.entries.includes("new while away")) && Date.now() < until) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }

            return JSON.stringify({ drawn, sources: window.__sources, switches, views: views() });
        } finally {
            window.fetch = send;
        }
    `);

        assert.ok(back.drawn, "the kept session shows before the server answers");
        assert.equal(back.sources, 1, "no new connection");
        assert.equal(back.switches.length, 1, "one switch");
        assert.match(
            JSON.parse(back.switches[0]!).have,
            /^\d+\.\d+\.[0-9a-z]+\.[0-9a-f]{16}$/,
            "the tab says what it kept",
        );
        assert.ok(back.views[0]!.orderFrom! > 0, "the view goes on from what the tab kept");
        assert.deepEqual(
            back.views.flatMap((each) => each.entries),
            ["new while away", "assistant"],
            "only what came while away",
        );
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify((document.querySelector('[data-part="transcript"]')?.textContent ?? "").includes("new while away"))`,
                )) === true,
            "the new message, shown",
        );
    },
);

test("a switch sent while the polling session starts again goes to the new one", real, async () => {
    // A name that is not local, so the tab polls (`pollHere`); Chromium sends it to this computer.
    const host = base.replace("127.0.0.1", "pocket.localhost");
    const polling = await browsers.open(2);
    const inPolling = async <T>(script: string): Promise<T> =>
        JSON.parse(await polling.evaluate(script)) as T;

    try {
        await polling.navigate(`${host}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await until(
            async () =>
                (await inPolling<boolean>(`
                const { store } = await import("/store.js");

                return JSON.stringify(store.state.sessionsLoaded === true);
            `)) === true,
            "the signed-in page",
            20_000,
        );
        await polling.evaluate(`localStorage.setItem("pocket.transport", "poll:" + Date.now())`);
        await polling.navigate(`${host}/s/${first}`);
        await until(
            async () =>
                (await inPolling<boolean>(`
                const { store } = await import("/store.js");

                const polled = performance.getEntriesByType("resource")
                    .some((each) => each.name.includes("/api/poll?"));

                return JSON.stringify(store.state.connection === "open" && polled &&
                    store.state.view.conversation?.id === ${Number(first)});
            `)) === true,
            "the session, polled",
            20_000,
        );
        // The next poll finds its session gone, and its answer waits until the tab has switched. That switch fails.
        await polling.evaluate(`
            const send = window.fetch;

            window.__switches = [];
            window.__release = {};
            window.__asked = new Promise((resolve) => { window.__release.asked = resolve; });
            window.fetch = async (url, init) => {
                const path = String(url);

                const again = path.startsWith("/api/poll?") && path.includes("&session=");

                if (again && window.__release.poll === undefined) {
                    const answer = send(path.replace(/&session=[^&]*&ack=\\d+/, ""), init);

                    await new Promise((resolve) => {
                        window.__release.poll = resolve;
                        window.__release.asked();
                    });

                    return answer;
                }

                const switches = path.endsWith("/api/switch") &&
                    window.__switches.push(JSON.parse(init.body).c);

                if (switches === 1) {
                    await new Promise((resolve) => { window.__release.switch = resolve; });

                    return new Response("{}", { status: 409 });
                }

                return send(url, init);
            };
            "armed";
        `);
        // A new session in the list ends the poll on its way, so the next one goes out.
        const other = await newSession(app);
        const shown = await inPolling<{ id: number | null; switches: number[] }>(`
            const { navigate, store } = await import("/store.js");
            const streamId = store.state.streamId;

            await window.__asked;
            navigate(${Number(other)});

            while (window.__release.switch === undefined) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }

            window.__release.poll();

            while (store.state.streamId === streamId) {
                await new Promise((resolve) => setTimeout(resolve, 20));
            }

            window.__release.switch();
            const until = Date.now() + 3000;

            while (store.state.view.conversation?.id !== ${Number(other)} && Date.now() < until) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }

            return JSON.stringify({
                id: store.state.view.conversation?.id ?? null,
                switches: window.__switches,
            });
        `);

        assert.equal(shown.id, Number(other), "the session switched to shows");
        assert.deepEqual(
            shown.switches,
            [other, other],
            "the switch goes again, on the new session",
        );
    } finally {
        await browsers.close(2);
    }
});

test(
    "a session kept on the device shows after a reload, and the server sends only what is new; another person's, or none when the server says so",
    real,
    async () => {
        const session = await newSession(app);
        const attach = app.attach.bind(app);
        const attached: { id: number | null; have: string | null }[] = [];
        const onDevice = () =>
            inPage<number[]>(`
            const { list } = await import("/session-cache.js");

            return JSON.stringify((await list()).map((each) => each.id));
        `);
        const shown = (text: string) =>
            until(
                async () =>
                    (await inPage<boolean>(
                        `return JSON.stringify((document.querySelector('[data-part="transcript"]')?.textContent ?? "").includes(${JSON.stringify(text)}))`,
                    )) === true,
                text,
            );

        /** Reload the page on the session, and what its first connection said it had, once a view came. */
        const reload = async () => {
            attached.length = 0;
            await page.reload();
            await until(() => attached.length > 0, "a connection after the reload");

            return attached[0]!;
        };

        app.attach = (client) => {
            attached.push({
                id: client.conversationId === undefined ? null : Number(client.conversationId),
                have:
                    client.have === undefined
                        ? null
                        : `${client.have.from}.${client.have.count}.${client.have.key}.${client.have.build}`,
            });

            return attach(client);
        };

        try {
            await say(app, session, "kept on the device");
            await fresh();
            await goTo(session);
            await reach({ path: `/s/${session}` }, "the session");
            await shown("kept on the device");
            // Saved a few seconds after it settles.
            await until(
                async () => (await onDevice()).includes(Number(session)),
                "saved on the device",
                15_000,
            );
            await say(app, session, "new since the reload");

            // A reload: the tab's memory is gone, so what it says it has came from the device.
            const again = await reload();

            assert.equal(again.id, Number(session), "the connection names the session");
            assert.match(
                again.have ?? "",
                new RegExp(`\\.${app.build}$`),
                "the tab says what the device kept",
            );
            await shown("new since the reload");

            // Another person's (here: the record says so): not shown, and not named to the server.
            await inPage<boolean>(`
            const disk = await import("/session-cache.js");
            const found = await disk.read(${Number(session)});

            await disk.save(${Number(session)}, found.record, { ...found.info, owner: "someone else" }, 1e9);

            return "true";
        `);
            assert.equal((await reload()).have, null, "another person's is not used");

            // The server keeps sessions out of devices: what was kept goes, and nothing is saved.
            process.env.PI_POCKET_SESSION_CACHE = "off";
            await reload();
            await shown("new since the reload");
            await until(async () => (await onDevice()).length === 0, "nothing on the device");
            await new Promise((resolve) => setTimeout(resolve, 4000));
            assert.deepEqual(await onDevice(), [], "nothing saved");
            assert.equal((await reload()).have, null, "nothing named");
        } finally {
            delete process.env.PI_POCKET_SESSION_CACHE;
            app.attach = attach;
        }
    },
);

test(
    "what came while away slides in: at the bottom it glides up, scrolled up the reader stays put, and Wait for updates holds the session until it comes",
    real,
    async () => {
        const session = await newSession(app);
        const other = await newSession(app);
        const long = (n: number) => `${"words to make the row a few lines long ".repeat(6)}${n}`;

        for (let n = 1; n <= 8; n++) {
            await say(app, session, long(n));
        }

        await fresh();
        await goTo(session);

        /** The session shown, whole, connected, and settled where `place` puts the reader. */
        const settle = async (place: "bottom" | "up") => {
            await until(
                async () =>
                    (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(store.state.connection === "open" && store.state.view.conversation?.id === ${Number(session)} &&
                        ![...store.state.view.entries.values()].some((each) => each.partial));
                `)) === true,
                "the session, whole",
            );
            await new Promise((resolve) => setTimeout(resolve, 600));
            await page.evaluate(`
                const scroller = document.querySelector(".pane > .scroller");

                scroller.scrollTop = ${place === "bottom" ? "scroller.scrollHeight" : "scroller.scrollHeight - scroller.clientHeight - 600"};
                scroller.dispatchEvent(new Event("scroll"));
            `);
            await new Promise((resolve) => setTimeout(resolve, 300));
        };

        /** Away to `other` while 2 messages come to the session, then back, watched frame by frame for 1.2 s. */
        const awayAndBack = async (n: number) => {
            const listed = () =>
                inPage<string>(`
                const { store } = await import("/store.js");
                const each = store.state.sessions.find((one) => one.id === ${Number(session)});

                return JSON.stringify(JSON.stringify([each?.updatedAt, each?.endedAt, each?.busy]));
            `);
            const before = await listed();

            await goTo(other);
            await reach({ path: `/s/${other}` }, "the other session");
            await say(app, session, long(n));
            await say(app, session, long(n + 1));
            // The list the tab has says it changed, and that Pi is done there.
            await until(async () => {
                const now = await listed();

                return now !== before && JSON.parse(now)[2] !== true;
            }, "the list, changed");

            return inPage<{
                frames: { gap: number; first: number | null; boot: boolean; shift: number }[];
                enter: number;
                came: boolean;
                held: boolean;
            }>(`
                const { navigate, store } = await import("/store.js");
                const frames = [];
                let watched = null;

                navigate(${Number(session)});
                // As the switch drew: held behind the loading screen, or the kept session shown.
                const held = store.state.holding === ${Number(session)};

                // Long enough for the glide (at most 1 s) after what came arrives.
                const end = performance.now() + 2200;

                while (performance.now() < end) {
                    await new Promise((resolve) => requestAnimationFrame(resolve));
                    const scroller = document.querySelector(".pane > .scroller");
                    const column = scroller?.querySelector('[data-part="transcript"]');
                    const rows = column ? [...column.querySelectorAll(".user-row")] : [];
                    // The first row in view, as the reader sees it: its place on screen, frame to frame.
                    watched ??= rows.find((row) => row.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top + 2) ?? null;
                    const transform = column ? getComputedStyle(column).transform : "none";

                    frames.push({
                        gap: scroller ? Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) : -1,
                        first: watched?.isConnected ? Math.round(watched.getBoundingClientRect().top) : null,
                        boot: document.querySelector('[data-part="boot"]') !== null,
                        shift: transform === "none" ? 0 : Math.round(new DOMMatrixReadOnly(transform).m42),
                    });
                }

                const text = document.querySelector('[data-part="transcript"]')?.textContent ?? "";

                return JSON.stringify({
                    frames,
                    enter: document.querySelectorAll('[data-part="transcript"] .user-row.enter').length,
                    came: text.includes(${JSON.stringify(long(n + 1))}),
                    held,
                });
            `);
        };

        // At the bottom: the new rows rise in, and the column glides up to them, ending at the bottom.
        await settle("bottom");
        const atBottom = await awayAndBack(9);

        assert.ok(atBottom.came, "what came while away shows");
        assert.ok(atBottom.enter >= 2, `the new rows animate in (${atBottom.enter})`);
        assert.ok(
            atBottom.frames.some((frame) => frame.shift > 0),
            "the column glides up into place",
        );
        assert.ok(!atBottom.frames.some((frame) => frame.boot), "no loading screen");
        assert.ok(Math.abs(atBottom.frames.at(-1)!.gap) < 2, "at the bottom once it has glided");

        // Scrolled up: the new rows animate in below, the row in view does not move, and there is no glide.
        await settle("up");
        const scrolledUp = await awayAndBack(11);
        const tops = scrolledUp.frames.map((frame) => frame.first).filter((top) => top !== null);

        assert.ok(scrolledUp.came, "what came while away is there");
        assert.ok(scrolledUp.enter >= 2, `the new rows animate in (${scrolledUp.enter})`);
        assert.ok(
            !scrolledUp.frames.some((frame) => frame.shift !== 0),
            "no glide when scrolled up",
        );
        assert.ok(
            Math.max(...tops) - Math.min(...tops) < 2,
            `the row in view stays put (${Math.min(...tops)}..${Math.max(...tops)})`,
        );
        assert.ok(
            scrolledUp.frames.at(-1)!.gap > 300,
            "still where the reader was, not at the bottom",
        );

        // Wait for updates: the loading screen until what came arrives, then the session, whole, with nothing gliding.
        await page.evaluate(`(await import("/theme.js")).setPrefs({ waitForUpdates: true })`);

        try {
            await settle("bottom");
            const waited = await awayAndBack(13);

            // The server here answers within a frame, so the loading screen may not be drawn at all.
            assert.ok(waited.held, "held for its updates as the switch drew");
            assert.ok(!atBottom.held && !scrolledUp.held, "not held without the setting");
            assert.ok(
                waited.frames.every((frame) => !frame.boot) || waited.frames.at(-1)!.boot === false,
                "then the session",
            );
            assert.ok(waited.came, "with what came while away");
            assert.ok(
                !waited.frames.some((frame) => frame.shift !== 0),
                "nothing glides: it shows whole",
            );
        } finally {
            await page.evaluate(`(await import("/theme.js")).setPrefs({ waitForUpdates: false })`);
        }
    },
);

test("a session no longer shared is not kept, whatever the tab hears first", real, async () => {
    const other = await newSession(app);
    const theirs = await newSession(app);
    const guest = app.config.addUser("Ivy", "guest", [String(theirs), String(other)]);
    // The guest's own browser: the owner's would ask before it switched accounts.
    const owners = page;
    const guests = new Browsers({
        dataDir: mkdtempSync(join(root, "mobile-ui-guest-")),
        load: async () => undefined,
        save: () => {},
    });

    await say(app, theirs, "shared for now");

    try {
        page = await guests.open(1);
        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}`);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(store.state.me?.id === ${JSON.stringify(guest.user.id)} &&
                        store.state.sessions.some((each) => each.id === ${Number(theirs)}));
                `)) === true,
            "the guest's list",
            20_000,
        );
        // Open the shared session until its entries are whole (a tab keeps only such a view), then leave it.
        await goTo(theirs);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");
                    const { view, connection } = store.state;

                    return JSON.stringify(connection === "open" && view.conversation?.id === ${Number(theirs)} &&
                        view.entries.size > 0 && ![...view.entries.values()].some((each) => each.partial));
                `)) === true,
            "the shared session, whole",
        );
        await goTo(other);
        await reach({ path: `/s/${other}` }, "another session");

        // Its connection loses the word that the session is missing, as one does when the tab leaves first (a reconnect
        // sends the new hello and list before that word).
        await inPage<boolean>(`
            const { connect } = await import("/store.js");
            const Source = window.EventSource;

            window.__lost = 0;
            window.EventSource = class extends Source {
                constructor(url) {
                    super(url);
                    this.addEventListener("missing", (event) => {
                        window.__lost++;
                        event.stopImmediatePropagation();
                    });
                }
            };
            connect();
            window.EventSource = Source;

            return "true";
        `);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(store.state.connection === "open" && store.state.view.conversation?.id === ${Number(other)});
                `)) === true,
            "connected again",
        );

        // Back to it: kept, it shows at once.
        const shownAgain = await inPage<boolean>(`
            const { navigate, store } = await import("/store.js");

            navigate(${Number(theirs)});

            return JSON.stringify(store.state.view.conversation?.id === ${Number(theirs)});
        `);

        assert.ok(shownAgain, "kept while it is shared");
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(store.state.view.conversation?.id === ${Number(theirs)} &&
                        ![...store.state.view.entries.values()].some((each) => each.partial));
                `)) === true,
            "the session, from the server",
        );

        // The owner stops sharing it: the tab hears its new rights and list, not that the session is missing. Wherever
        // it goes then, nothing of the session is kept.
        app.setAccess(owner(app), guest.user.id, { sessions: [String(other)] });
        await until(
            async () =>
                (await inPage<boolean>(`
                    const { store } = await import("/store.js");

                    return JSON.stringify(window.__lost > 0 && !store.state.sessions.some((each) => each.id === ${Number(theirs)}));
                `)) === true,
            "the list without it",
        );
        const keptAfter = await inPage<boolean>(`
            const { navigate, store } = await import("/store.js");

            navigate(${Number(other)});
            navigate(${Number(theirs)});

            return JSON.stringify(store.state.view.entries.size > 0);
        `);

        assert.ok(!keptAfter, "not kept once it is no longer shared");
    } finally {
        await guests.closeAll({ final: true });
        page = owners;
        app.config.removeUser(guest.user.id);
    }
});

test(
    "the transcript stays at the bottom as an answer streams, and as a row grows",
    real,
    async () => {
        const frames = () => new Promise((resolve) => setTimeout(resolve, 300));

        await openWithRows(30);
        await until(async () => (await gap()) < 2, "the bottom, once the rows show");

        // Pi writes: the answer grows with no new entry, update after update.
        for (let n = 1; n <= 3; n++) {
            await page.evaluate(`
            const { store } = await import("/store.js");
            const text = "Streaming. ".repeat(${n * 60});

            store.set((state) => ({ view: { ...state.view, live: { busy: true,
                generation: { attempt: 0, message: { blocks: [{ type: "text", text }] } } } } }));
            "written";
        `);
            await frames();
            assert.ok((await gap()) < 2, `at the bottom after streamed update ${n}`);
        }

        // A row grows by itself, with no draw of the app (an image, a card that draws late).
        await page.evaluate(`
        const tall = document.createElement("div");

        tall.style.height = "400px";
        [...document.querySelectorAll(".transcript > *")].at(-1).append(tall);
    `);
        await frames();
        assert.ok((await gap()) < 2, "at the bottom after a row grew by itself");
    },
);

test("the sanitizer still takes out what is unsafe, every time", real, async () => {
    await openWithRows(2);

    const unsafe = [
        "<script>window.hit = 1</script>",
        '<img src="x" onerror="window.hit = 2">',
        '<a href=" JaVaScRiPt:window.hit = 3">a</a>',
        '<div data-part="approval" class="sheet" style="position:fixed" id="app">b</div>',
        "![shot](file:///tmp/shot.png)",
    ].join("\n\n");
    const drawn = await inPage<{ first: string; second: string }>(`
        const { h, render } = await import("preact");
        const { Markdown } = await import("/ui.js");
        const draw = () => {
            const box = document.createElement("div");

            render(h(Markdown, { text: ${JSON.stringify(unsafe)}, cache: false }), box);

            return box.innerHTML;
        };
        // Twice: the settings kept from the first draw give the same result.
        return JSON.stringify({ first: draw(), second: draw() });
    `);

    assert.equal(drawn.second, drawn.first, "the same result each time");

    for (const gone of ["<script", "onerror", "JaVaScRiPt", "data-part=", "position:fixed"]) {
        assert.ok(!drawn.first.includes(gone), `${gone} is taken out`);
    }

    assert.match(drawn.first, /<img[^>]+src="\/api\/c\/\d+\/file\?path=%2Ftmp%2Fshot\.png"/);
    assert.equal(await inPage<unknown>(`return JSON.stringify(window.hit ?? null)`), null);
});

// Issue #140: the circle that says how a call went keeps its own size while it waits for an approval.
test("a call's mark keeps its circle while it waits for an approval", real, async () => {
    // Lancet Guard is off by default; turn it on, asking about every call.
    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    app.guard.judge = async (_tool, args) =>
        ({
            subject: String(args.command),
            decision: { action: "ask", reason: "risky", source: "test", terminate: false },
        }) as never;

    const one = await newSession(app);

    await fresh();
    await goTo(one);
    await app.commands.submit(one, owner(app), { text: "risky please", requestId: "mark-140" });

    const mark = () =>
        inPage<Record<string, string> | null>(`
            const mark = document.querySelector('[data-part~="tool-call"][data-state="waiting"] [data-part~="step-mark"]');
            const shape = mark && getComputedStyle(mark);

            const size = getComputedStyle(document.documentElement).getPropertyValue("--step-mark-size").trim();

            return JSON.stringify(shape && { width: shape.width, height: shape.height,
                padding: shape.paddingTop, border: shape.borderTopWidth, size });
        `);

    await until(async () => (await mark()) !== null, "the call waiting", 20_000);
    const shape = await mark();

    // The circle is the size the look gives every step mark (19px in the app's own, 20px in Pocket's).
    assert.match(shape!.size!, /^\d+px$/);
    assert.deepEqual(shape, {
        width: shape!.size,
        height: shape!.size,
        padding: "0px",
        border: "0px",
        size: shape!.size,
    });
});

test("Pi's question shows its answers as buttons a thumb can tap", real, async () => {
    // The test before fakes a guard that asks about every call.
    await app.setExtensionEnabled(owner(app), "guard.ts", false);
    const id = await newSession(app);
    const heights = `return JSON.stringify([...document.querySelectorAll("button.ask-option")].map((b) => b.offsetHeight))`;

    await fresh();
    await goTo(id);
    await app.commands.submit(id, owner(app), { text: "ask me", requestId: "ask-ui" });
    await until(async () => (await inPage<number[]>(heights)).length === 2, "the answers", 20_000);
    assert.ok((await inPage<number[]>(heights)).every((height) => height >= 44));
    await page.evaluate(`document.querySelectorAll("button.ask-option")[1].click()`);
    await page.evaluate(`document.querySelector(".approval.ask button[type=submit]").click()`);
    await until(
        async () => (await modelTexts(app, id)).join().includes("Database: SQLite"),
        "the answer",
    );
});

// Issue #131: a phone on its side with a notch. Another Chromium fakes the safe-area insets on its own page.
test(
    "with a notch, the rail, the top bar, and the message box clear it; with none, nothing moves",
    real,
    async (t) => {
        const WIDTH = 844;
        const NOTCH = 47;
        const chrome = await Chromium.launch(chromium!, mkdtempSync(join(root, "insets-")), []);

        t.after(() => chrome.kill());

        /** A signed-in page on its side with `inset` pixels at each side; `run` evaluates a function body in it. */
        async function visit(inset: number) {
            const { connection } = chrome;
            const { targetId } = await connection.send("Target.createTarget", {
                url: "about:blank",
            });
            const { sessionId } = await connection.send("Target.attachToTarget", {
                targetId,
                flatten: true,
            });
            const send = (method: string, params: Record<string, unknown> = {}) =>
                connection.send(method, params, sessionId);

            const run = async <T>(body: string): Promise<T> => {
                const answer = await send("Runtime.evaluate", {
                    expression: `(async () => { ${body} })().then((value) => JSON.stringify(value ?? null))`,
                    awaitPromise: true,
                    returnByValue: true,
                });

                return JSON.parse(answer.result.value as string) as T;
            };

            await send("Emulation.setDeviceMetricsOverride", {
                width: WIDTH,
                height: 390,
                deviceScaleFactor: 2,
                mobile: true,
            });
            await send("Emulation.setSafeAreaInsetsOverride", {
                insets: { top: 0, left: inset, bottom: 0, right: inset },
            });
            await send("Page.navigate", {
                url: `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`,
            });
            await until(
                () =>
                    run<boolean>(`return !!document.querySelector(".mobile-rail")`).catch(
                        () => false,
                    ),
                "the session list",
                20_000,
            );

            return run;
        }

        /** Where the visible elements that match `selector` start and end across the screen. */
        const edges = (run: Awaited<ReturnType<typeof visit>>, selector: string) =>
            run<{ left: number; right: number }[]>(`
            return [...document.querySelectorAll(${JSON.stringify(selector)})]
                .map((element) => element.getBoundingClientRect())
                .filter((box) => box.width > 0 && box.height > 0)
                .map((box) => ({ left: Math.round(box.left), right: Math.round(box.right) }));
        `);

        /** Open the session from the list, and wait for its bar, thread, and message box to rest. */
        const enter = async (run: Awaited<ReturnType<typeof visit>>) => {
            await run(`(await import("/store.js")).navigate(${Number(first)})`);
            await until(
                () =>
                    run<boolean>(`
                    return [".topbar", ".pane > .scroller", ".composer-wrap .composer"].every((each) => document.querySelector(each))
                        && document.getAnimations().every((each) => each.effect?.getComputedTiming().iterations === Infinity);
                `),
                "the conversation",
            );
        };

        try {
            const notched = await visit(NOTCH);

            /** Every element that matches is past the notch on both sides, and there is at least one. */
            const clear = async (selector: string) => {
                const found = await edges(notched, selector);

                assert.ok(found.length > 0, `${selector} shows`);
                assert.ok(
                    found.every((edge) => edge.left >= NOTCH && edge.right <= WIDTH - NOTCH),
                    `${selector} is in the notch: ${JSON.stringify(found)}`,
                );
            };

            await clear(".mobile-rail [data-nav]");
            await enter(notched);
            await clear(".topbar button");
            await clear(".composer-wrap .composer");

            const plain = await visit(0);

            assert.deepEqual(await edges(plain, ".mobile-rail"), [{ left: 0, right: WIDTH }]);
            await enter(plain);
            assert.deepEqual(
                await plain<string[]>(`
                const pad = (selector) => getComputedStyle(document.querySelector(selector)).paddingLeft;

                return [pad(".topbar"), pad(".pane > .scroller")];
            `),
                ["0px", "0px"],
            );
        } catch (error) {
            if (error instanceof BrowserError) {
                t.skip("this Chromium cannot fake safe-area insets");

                return;
            }

            throw error;
        }
    },
);

// Issue #432: on a phone with a home indicator, the mobile rail already holds the bottom safe area; the message box
// and home list above it must not reserve it a second time.
test(
    "with a bottom safe-area inset, the mobile rail absorbs it and the message box adds no second gap",
    real,
    async (t) => {
        const BOTTOM = 34;
        const chrome = await Chromium.launch(
            chromium!,
            mkdtempSync(join(root, "bottom-inset-")),
            [],
        );

        t.after(() => chrome.kill());

        async function measure(bottom: number) {
            const { connection } = chrome;
            const { targetId } = await connection.send("Target.createTarget", {
                url: "about:blank",
            });
            const { sessionId } = await connection.send("Target.attachToTarget", {
                targetId,
                flatten: true,
            });
            const send = (method: string, params: Record<string, unknown> = {}) =>
                connection.send(method, params, sessionId);

            const run = async <T>(body: string): Promise<T> => {
                const answer = await send("Runtime.evaluate", {
                    expression: `(async () => { ${body} })().then((value) => JSON.stringify(value ?? null))`,
                    awaitPromise: true,
                    returnByValue: true,
                });

                return JSON.parse(answer.result.value as string) as T;
            };

            await send("Emulation.setDeviceMetricsOverride", {
                width: 390,
                height: 844,
                deviceScaleFactor: 2,
                mobile: true,
            });
            await send("Emulation.setSafeAreaInsetsOverride", {
                insets: { top: 0, left: 0, bottom, right: 0 },
            });
            await send("Page.navigate", {
                url: `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`,
            });
            await until(
                () =>
                    run<boolean>(
                        `return !!document.querySelector(".mobile-rail") && !!document.querySelector(".home-list > .sessions")`,
                    ).catch(() => false),
                "the home list with mobile rail",
                20_000,
            );

            const homeSessionsPad = await run<number>(
                `return parseFloat(getComputedStyle(document.querySelector(".home-list > .sessions")).paddingBottom);`,
            );

            await run(`(await import("/store.js")).navigate(${Number(first)})`);
            await until(
                () =>
                    run<boolean>(`
                        return [".composer-wrap .composer", ".mobile-rail"].every((each) => document.querySelector(each))
                            && document.getAnimations().every((each) => each.effect?.getComputedTiming().iterations === Infinity);
                    `),
                "the conversation with mobile rail",
            );

            const conv = await run<{ railPad: number; composerPad: number; gap: number }>(`
                const rail = document.querySelector(".mobile-rail");
                const wrap = document.querySelector(".composer-wrap");

                return {
                    railPad: parseFloat(getComputedStyle(rail).paddingBottom),
                    composerPad: parseFloat(getComputedStyle(wrap).paddingBottom),
                    gap: Math.round(rail.getBoundingClientRect().top - wrap.getBoundingClientRect().bottom),
                };
            `);

            return { homeSessionsPad, ...conv };
        }

        try {
            const plain = await measure(0);
            const inset = await measure(BOTTOM);

            assert.equal(inset.railPad, BOTTOM, "mobile rail absorbs the bottom safe-area inset");
            assert.equal(
                inset.composerPad,
                plain.composerPad,
                "composer bottom padding does not grow by the bottom safe-area inset",
            );
            assert.equal(
                inset.homeSessionsPad,
                plain.homeSessionsPad,
                "home session list does not reserve a second bottom safe-area inset",
            );
            assert.equal(inset.gap, 0, "composer sits directly above the mobile rail");
        } catch (error) {
            if (error instanceof BrowserError) {
                t.skip("this Chromium cannot fake safe-area insets");

                return;
            }

            throw error;
        }
    },
);

test(
    "Refresh in Changes reads the diffs on screen again, even when the file list is the same",
    real,
    async () => {
        await fresh();

        const requests = await inPage<{ before: number; after: number }>(`
        const { store } = await import("/store.js");
        const { DiffReview } = await import("/diff.js");
        const { h, render } = await import("preact");
        const box = document.createElement("div");
        const fetched = window.fetch;
        let diffs = 0;

        window.fetch = async (url, ...args) => {
            if (String(url).endsWith("/changes")) {
                return new Response(JSON.stringify({ repo: { root: "/tmp", head: "abc" }, more: 0, piOnly: [],
                    files: [{ path: "a.txt", kind: "modified", version: "5:1", added: 1, removed: 1 }] }));
            }

            if (String(url).includes("/changes/diff?")) {
                diffs++;

                return new Response("diff --git a/a.txt b/a.txt\\n--- a/a.txt\\n+++ b/a.txt\\n@@ -1 +1 @@\\n-old\\n+new\\n");
            }

            return fetched(url, ...args);
        };
        document.body.append(box);
        store.set({ conversationId: ${Number(first)} });
        render(h(DiffReview, { active: false }), box);
        store.subscribe(() => render(h(DiffReview, { active: false }), box));
        await new Promise((resolve) => setTimeout(resolve, 1000));

        const before = diffs;

        box.querySelector('[aria-label="Refresh"]').click();
        await new Promise((resolve) => setTimeout(resolve, 700));
        window.fetch = fetched;

        return JSON.stringify({ before, after: diffs });
    `);

        assert.equal(requests.before, 1);
        assert.equal(requests.after, 2, "Refresh asks for the diff again");
    },
);

test("a sent HEIC photo shows the JPEG the model got", real, async () => {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    const photo = readFileSync(new URL("./fixtures/photo.heic", import.meta.url));
    const path = join(app.workspace.uploadDirectory(id), "photo.heic");
    const file = { path, name: "photo.heic", mime: "image/heic", size: photo.length };

    writeFileSync(path, photo);
    await issueUpload(app, id, file);
    await say(app, id, "look at this", [file]);

    await fresh();
    await goTo(id);
    await until(
        async () =>
            (await inPage<string>(
                `return JSON.stringify(document.querySelector(".thumbs .thumb img")?.alt ?? "")`,
            )) === "photo.heic",
        "the HEIC photo's thumbnail",
    );
    const thumbnail = await inPage<{ path: string; width: number }>(`
        const image = document.querySelector(".thumbs .thumb img");

        await image.decode();

        return JSON.stringify({ path: new URL(image.src).pathname, width: image.naturalWidth });
    `);

    assert.match(thumbnail.path, /\/image\/\d+\/0$/, "the image stored in the message");
    assert.ok(thumbnail.width > 0);
});

test("a HEIC photo shows a stored image only where its place is sure", real, async () => {
    const sources = await inPage<(string | null)[]>(`
        const { attachedPictureSrc } = await import("/ui.js");
        const heic = { path: "/u/a.heic", mime: "image/heic", size: 1000, noted: true };
        const png = { path: "/u/b.png", mime: "image/png", size: 1000, noted: false };
        const entry = (images, text) => ({ id: 7, images, text });

        return JSON.stringify([
            attachedPictureSrc(heic, [png, heic], entry(2), 1),
            attachedPictureSrc({ ...heic, noted: false }, [heic], entry(1), 1),
            attachedPictureSrc(heic, [png, heic], entry(1), 1),
            attachedPictureSrc(heic, [heic, png], entry(2, "see @shot.png"), 1),
            attachedPictureSrc(heic, [heic], entry(1, "see @notes.md"), 1),
            attachedPictureSrc(png, [png], entry(0), 1),
        ]);
    `);

    assert.deepEqual(sources, [
        "/api/c/1/image/7/1",
        null,
        null,
        null,
        "/api/c/1/image/7/0",
        "/api/c/1/file?path=%2Fu%2Fb.png",
    ]);
});

test(
    "Memory's scope switch lists that scope's lessons, and a lesson added goes there",
    real,
    async () => {
        const writer = { userId: owner(app).id, byPi: false, name: "Owner" };

        await app.memory.add(first, work, writer, {
            text: "Project lesson one.",
            scope: "project",
        });
        await app.memory.add(first, work, writer, {
            text: "Everywhere lesson one.",
            scope: "everywhere",
        });
        await fresh();
        await goTo(first);
        await page.evaluate(`(await import("/store.js")).openSheet({ type: "memory" })`);

        const listed = () =>
            inPage<{ texts: string[]; on: string; counts: string[] }>(`
            return JSON.stringify({
                texts: [...document.querySelectorAll(".sheet .lesson-text")].map((each) => each.textContent),
                on: document.querySelector(".memory-scope button.on")?.getAttribute("aria-label") ?? "",
                counts: [...document.querySelectorAll(".memory-scope-count")].map((each) => each.textContent),
            });
        `);
        const shows = (texts: string[], what: string) =>
            until(
                async () => JSON.stringify((await listed()).texts) === JSON.stringify(texts),
                what,
            );

        await shows(["Project lesson one."], "this project's lessons only");
        assert.deepEqual((await listed()).counts, ["1", "1", "0"]);
        assert.match((await listed()).on, /^This project: 1 lesson$/);
        const labels = await inPage<string[]>(`
            return JSON.stringify([...document.querySelectorAll(".memory-scope button")].map((each) => {
                const fits = each.scrollWidth <= each.clientWidth;

                return each.innerText.split("\\n")[0] + (fits ? "" : " (cut)");
            }));
        `);

        assert.deepEqual(labels, ["Project", "Everywhere", "Session"]);
        await tap(".memory-scope button:nth-child(2)");
        await shows(["Everywhere lesson one."], "everywhere's lessons only");
        // Added now, it goes where the switch points.
        await page.evaluate(`
        const box = document.querySelector(".lesson-add textarea");

        box.value = "Everywhere lesson two.";
        box.dispatchEvent(new Event("input", { bubbles: true }));
    `);
        await tap(".lesson-add .button.primary:not([disabled])");
        await until(
            async () => (await listed()).texts.includes("Everywhere lesson two."),
            "the new lesson in the list",
        );

        const view = await app.memory.view(first, owner(app));

        assert.equal(
            view.lessons.find((lesson) => lesson.text === "Everywhere lesson two.")?.scope,
            "everywhere",
        );
        await tap(".memory-scope button:nth-child(3)");
        await shows([], "this session's lessons only");
        await page.evaluate(`
        const box = document.querySelector(".lesson-add textarea");

        box.value = "Session lesson one.";
        box.dispatchEvent(new Event("input", { bubbles: true }));
    `);
        await tap(".lesson-add .button.primary:not([disabled])");
        await shows(["Session lesson one."], "the session's new lesson");
        // Its room counts every lesson in force, one with a change that waits too.
        const lessonId = (await app.memory.view(first, owner(app))).lessons.find(
            (lesson) => lesson.text === "Session lesson one.",
        )!.id;

        await app.memory.change(first, work, { ...writer, byPi: true, name: "Pi" }, lessonId, {
            text: "Session lesson one, changed.",
        });
        await until(
            async () =>
                (
                    await inPage<string[]>(
                        `return JSON.stringify([...document.querySelectorAll(".sheet .group-title")].map((each) => each.textContent))`,
                    )
                ).includes("This session · 1 of 20"),
            "the session's room with the lesson that has a proposal",
        );
        assert.equal(
            (await app.memory.view(first, owner(app))).lessons.find(
                (lesson) => lesson.text === "Session lesson one.",
            )?.scope,
            "session",
        );
        // On a wide screen the sheet takes the wide sheets' room.
        await page.setViewport(VIEWPORTS.desktop);
        await until(
            async () =>
                (await inPage<number>(
                    `return JSON.stringify(document.querySelector(".sheet").getBoundingClientRect().width)`,
                )) > 700,
            "a wide sheet",
        );
        await page.setViewport(VIEWPORTS.mobile);
        await page.evaluate(`(await import("/store.js")).closeSheet()`);
    },
);

test(
    "Spend shows a team total without a limit and keeps member costs separate",
    real,
    async (t) => {
        await fresh();
        const lead = await newSession(app);
        const child = await newSession(app);
        const members = [
            { id: Number(lead), title: "Plan the release", spent: 2 },
            { id: Number(child), title: "Review the release", spent: 3 },
        ];
        let grouped = true;

        t.mock.method(app.spend, "summary", () => {
            const budget = app.sessionMeta(lead)?.budget;

            return {
                total: 7,
                people: [],
                sessions: [
                    { ...members[0], ...(budget === undefined ? {} : { budget, spent: 5 }) },
                    members[1],
                    { id: Number(first), title: "Other work", spent: 2 },
                ],
                ...(grouped ? { teams: [{ lead: Number(lead), spent: 5, members }] } : {}),
            };
        });
        const open = () =>
            page.evaluate(`(await import("/store.js")).openSheet({ type: "spend" })`);
        const rows = () =>
            inPage<
                string[][]
            >(`return JSON.stringify([...document.querySelectorAll('.spend-row')].map(row =>
        [row.querySelector('.grow').textContent.trim(), row.querySelector('.mono').textContent.trim()]))`);
        const fits = () =>
            inPage<boolean>(`return JSON.stringify([...document.querySelectorAll('.spend-row > :not(.grow)')]
        .every(el => el.getBoundingClientRect().right <= el.closest('.sheet-list').getBoundingClientRect().right))`);

        const setLimit = async (value: number) => {
            await page.evaluate(`
                const input = document.querySelector('.limit-edit input');
                input.value = '${value}';
                input.dispatchEvent(new Event('input', { bubbles: true }));
            `);
            await tap(".limit-edit .primary:not(:disabled)");
        };

        const expected = [
            ["Team total · Plan the release 2 sessions", "$5.00"],
            ["Plan the release", "$2.00"],
            ["Review the release", "$3.00"],
            ["Other work", "$2.00"],
        ];

        await open();
        await until(async () => (await rows()).length > 0, "the spend rows");
        assert.deepEqual(await rows(), [expected[0], expected[3]], "a team starts collapsed");
        await tap(".spend-team-toggle");
        await until(async () => (await rows()).length === 4, "the members");
        assert.deepEqual(await rows(), expected);
        assert.equal(await fits(), true, "the amounts and controls fit on a phone");
        await tap('button[aria-label="Change team limit for Plan the release"]');
        await setLimit(1_000_001);
        await until(
            () =>
                inPage<boolean>(`return JSON.stringify((await import('/store.js')).store.state.notices
            .some(notice => notice.message.includes('budget must be'))) `),
            "the limit error",
        );
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector('.limit-edit input').value)`,
            ),
            "1000001",
            "a refused change keeps the draft",
        );
        await setLimit(10);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.spend-team-total').textContent.includes('limit $10.00'))`,
                ),
            "the saved team limit",
        );
        assert.equal(app.sessionMeta(lead)?.budget, 10);
        assert.equal(app.sessionMeta(child)?.budget, undefined);
        assert.deepEqual(
            await rows(),
            expected,
            "the team limit does not replace the lead's own cost",
        );
        await page.setViewport(VIEWPORTS.desktop);
        assert.equal(await fits(), true, "the same breakdown fits on desktop");

        grouped = false;
        await fresh();
        await open();
        await until(async () => (await rows()).length > 0, "the legacy summary");
        assert.deepEqual(await rows(), [["Plan the release", "$5.00"], ...expected.slice(2)]);
    },
);

test(
    "a Spend team opens and closes, remembers it across a reload, and its limit does not toggle it",
    real,
    async (t) => {
        await fresh();
        const members = [
            { id: 9001, title: "Lead work", spent: 2 },
            { id: 9002, title: "Member work", spent: 3 },
        ];

        t.mock.method(app.spend, "summary", () => ({
            total: 5,
            people: [],
            sessions: members,
            teams: [{ lead: 9001, spent: 5, members }],
        }));
        const open = () =>
            page.evaluate(`(await import("/store.js")).openSheet({ type: "spend" })`);
        const state = () =>
            inPage<{ expanded: string | null; members: number; controls: string | null }>(`
                const button = document.querySelector(".spend-team-toggle");
                const panel = document.getElementById(button?.getAttribute("aria-controls") ?? "");

                return JSON.stringify({
                    expanded: button?.getAttribute("aria-expanded") ?? null,
                    members: panel?.hidden ? 0 : (panel?.querySelectorAll(".spend-row").length ?? 0),
                    controls: panel?.id ?? null,
                });
            `);
        const showing = async (expanded: string, members: number, what: string) =>
            until(async () => {
                const now = await state();

                return now.expanded === expanded && now.members === members;
            }, what);

        await open();
        await showing("false", 0, "a team starts collapsed");
        assert.equal((await state()).controls, "spend-team-9001");
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".spend-team-total").textContent.includes("Team total · Lead work"))`,
            ),
            true,
            "the collapsed row names the team by its lead",
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".spend-team-total").textContent.includes("2 sessions"))`,
            ),
            true,
            "the member count shows",
        );
        assert.equal(
            await inPage<number>(
                `return JSON.stringify(document.querySelectorAll(".spend-team-total .spend-team-toggle").length)`,
            ),
            1,
            "one button in the heading is the one tab stop",
        );
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(getComputedStyle(document.querySelector(".spend-team-total > h3")).overflow)`,
            ),
            "visible",
            "the heading does not clip the toggle's focus ring",
        );
        await tap(".spend-team-toggle");
        await showing("true", 2, "the toggle shows the members");

        await tap('button[aria-label="Change team limit for Lead work"]');
        await tap('.limit-edit button[aria-label="Cancel"]');
        await showing("true", 2, "the limit control does not toggle");

        await page.evaluate(`document.querySelector(".spend-team-name").click()`);
        await showing("false", 0, "the title closes it");
        await page.evaluate(`document.querySelector(".spend-team-name").click()`);
        await showing("true", 2, "the title opens it");

        await page.navigate(`${base}/`);
        await open();
        await showing("true", 2, "an open team stays open after a reload");
        await tap(".spend-team-toggle");
        await showing("false", 0, "the toggle closes it");
        await page.navigate(`${base}/`);
        await open();
        await showing("false", 0, "a closed team stays closed after a reload");
    },
);

test(
    "Spend teams keep separate states, open from the keyboard, store one key, and stay on one line",
    real,
    async (t) => {
        await fresh();
        const rowsOf = (lead: number, title: string) => [
            { id: lead, title, spent: 2 },
            { id: lead + 1, title: `${title} helper`, spent: 3 },
            { id: lead + 2, title: `${title} reviewer`, spent: 1 },
        ];
        const long =
            "First lead with a rather long title to wrap, and then some more words to fill the line";
        const one = rowsOf(9101, long);
        const two = rowsOf(9201, "Second lead");

        t.mock.method(app.spend, "summary", () => ({
            total: 12,
            people: [],
            sessions: [...one, ...two],
            teams: [
                { lead: 9101, spent: 6, members: one },
                { lead: 9201, spent: 6, members: two },
            ],
        }));
        const open = () =>
            page.evaluate(`(await import("/store.js")).openSheet({ type: "spend" })`);
        const states = () =>
            inPage<string[]>(
                `return JSON.stringify([...document.querySelectorAll(".spend-team-toggle")].map(b => b.getAttribute("aria-expanded")))`,
            );
        const stored = (lead: number) =>
            inPage<string | null>(
                `return JSON.stringify((await import("/person-storage.js")).personStorage.get("spend.team.${lead}"))`,
            );
        const shows = (expected: string[], what: string) =>
            until(async () => (await states()).join() === expected.join(), what);
        const oneLine = () =>
            inPage<
                boolean[]
            >(`return JSON.stringify([...document.querySelectorAll(".spend-team-total")].map(row => {
                const bottom = row.querySelector("h3").getBoundingClientRect().bottom;

                return [...row.querySelectorAll(".mono, .spend-usage")]
                    .every(el => el.getBoundingClientRect().top < bottom);
            }))`);

        await open();
        await shows(["false", "false"], "both teams start collapsed");

        for (const width of [390, 320]) {
            await page.setViewport({ ...VIEWPORTS.mobile, width });
            assert.deepEqual(
                await oneLine(),
                [true, true],
                `the total rows stay on one line at ${width}`,
            );
        }

        await page.setViewport(VIEWPORTS.desktop);
        assert.deepEqual(
            await inPage<boolean[]>(
                `return JSON.stringify([...document.querySelectorAll(".spend-team-toggle > .muted")].map(el => el.getBoundingClientRect().height < 24 && el.scrollWidth <= el.clientWidth))`,
            ),
            [true, true],
            "a long title leaves the count on one line on desktop",
        );
        await page.setViewport(VIEWPORTS.mobile);
        await page.evaluate(`document.querySelectorAll(".spend-team-toggle")[1].focus()`);
        await page.press("Enter");
        await shows(["false", "true"], "Enter opens only the focused team");
        assert.equal(await stored(9201), "open", "an open team is stored as open");
        assert.equal(await stored(9101), null, "a team never opened has no key");
        await page.press("Space");
        await shows(["false", "false"], "Space closes it");
        assert.equal(await stored(9201), null, "closing removes the key");
        await page.press("Enter");
        await shows(["false", "true"], "Enter opens it again");

        await tap(`button[aria-label="Change team limit for ${long}"]`);
        await tap('.limit-edit button[aria-label="Cancel"]');
        await shows(
            ["false", "true"],
            "a limit control used while collapsed does not open the team",
        );

        await page.navigate(`${base}/`);
        await open();
        await shows(["false", "true"], "each team keeps its own state after a reload");
        await page.evaluate(`document.querySelectorAll(".spend-team-toggle")[1].click()`);
        await shows(["false", "false"], "the second team closes");
        assert.equal(await stored(9201), null, "nothing is left stored");
    },
);

test(
    "a reply's wide Markdown table stays inside the transcript column on phone and desktop",
    real,
    async () => {
        const id = await newSession(app);

        await say(
            app,
            id,
            `Wide table:\n\n| Col1 | Col2 | Col3 | Col4 | Col5 | Col6 | Col7 | Col8 | Col9 | Col10 |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n| one-unbreakable-run-of-characters-far-longer-than-any-cell-could-hold | b | c | d | e | f | g | h | i | j |`,
        );

        for (const viewport of [VIEWPORTS.mobile, VIEWPORTS.desktop]) {
            await page.setViewport(viewport);
            await page.navigate(`${base}/s/${Number(id)}`);
            await until(
                async () =>
                    (await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('[data-part~="reply"] .md table') !== null)`,
                    )) === true,
                "the reply table",
                20_000,
            );
            const measured = await inPage<{
                tableRight: number;
                wordsRight: number;
                scrollWidth: number;
                clientWidth: number;
                scrollerScrollW: number;
                scrollerClientW: number;
            }>(`
            const scroller = document.querySelector(".scroller");
            const table = document.querySelector('[data-part~="reply"] .md table');

            return JSON.stringify({
                tableRight: Math.round(table.getBoundingClientRect().right),
                wordsRight: Math.round(table.closest(".md").getBoundingClientRect().right),
                scrollWidth: table.scrollWidth,
                clientWidth: table.clientWidth,
                scrollerScrollW: scroller.scrollWidth,
                scrollerClientW: scroller.clientWidth,
            });
        `);

            assert.ok(measured.tableRight <= measured.wordsRight + 1);
            assert.equal(measured.scrollerScrollW, measured.scrollerClientW);
            assert.ok(measured.scrollWidth > measured.clientWidth);
        }
    },
);
