/** The web app with every optional feature off: no dead controls, and each comes and goes live with its module. */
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
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
};

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let ownerPage: BrowserPage;
let guestPage: BrowserPage;
let id: Awaited<ReturnType<typeof newSession>>;
let base = "";

const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);
const read = async <T>(page: BrowserPage, script: string) =>
    JSON.parse(
        await page.evaluate(`return JSON.stringify((await (async () => { ${script} })()) ?? null)`),
    ) as T;
const see = (page: BrowserPage, expression: string) =>
    until(
        async () => {
            try {
                return await read<boolean>(page, `return Boolean(${expression})`);
            } catch {
                return false;
            }
        },
        expression,
        10_000,
    );

const open = async (page: BrowserPage, sheet: string) => {
    await page.evaluate(`
        const { closeSheet, openSheet } = await import("/store.js");
        closeSheet();

        // The last one is still on its way out: this one must not be taken for it.
        while (document.querySelector(".sheet-host")) {
            await new Promise((done) => requestAnimationFrame(done));
        }

        openSheet(${sheet});
    `);
    await see(page, 'document.querySelector(".sheet-host:not(.leaving) .sheet-body")');
};

// Files and Changes come from an extension, which loads after the page does.
const filesLoaded = (page: BrowserPage) =>
    see(
        page,
        '(await import("/slots.js")).layoutItems("places").some(({ item }) => item.label === "Files")',
    );

const words = (page: BrowserPage) =>
    read<string>(page, 'return document.querySelector(".sheet-host:not(.leaving)").innerText');
const pins = (page: BrowserPage) =>
    read<string[]>(
        page,
        'return [...document.querySelectorAll(".rail-pinned")].map((each) => each.dataset.pin)',
    );

const reload = async (page: BrowserPage) => {
    // What the page did just before (a panel that closed) can end a navigation that starts: then it goes again.
    await until(
        async () => (await page.navigate(`${base}/s/${id}`)).status === 200,
        "the page loaded again",
        30_000,
    );
    await see(page, 'document.querySelector(".composer textarea")');
};

before(async () => {
    if (real.skip) {
        return;
    }

    // What a new install has once its owner skipped the walkthrough.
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
                : fauxAssistantMessage([fauxText("Done.")]);
        }),
        undefined,
        undefined,
        undefined,
        { newProfile: true },
    );
    await app.setOnboarding(owner(app), "done");
    id = await newSession(app);
    await say(app, id, "Hello");
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const guest = app.config.addUser("Guest", "guest");

    // Each id has cookies of its own.
    browsers = new Browsers({
        dataDir: join(root, "barebones-ui"),
        load: async () => undefined,
        save: () => {},
    });
    ownerPage = await browsers.open(1);
    guestPage = await browsers.open(2);

    for (const [page, token] of [
        [ownerPage, app.config.ownerToken],
        [guestPage, guest.token],
    ] as const) {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
        await reload(page);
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

test("with every feature off, no list names a control of one", real, async () => {
    const OFF = /Artifacts|Subagents|Background|Scheduled messages|PiP|Memory|Browser|Lancet/;

    for (const page of [ownerPage, guestPage]) {
        for (const sheet of [
            '{ type: "tools" }',
            '{ type: "activity" }',
            '{ type: "menu", section: "all" }',
            '{ type: "menu", section: "context" }',
        ]) {
            await open(page, sheet);
            assert.doesNotMatch(await words(page), OFF, sheet);
        }

        await open(page, '{ type: "shortcuts" }');
        assert.doesNotMatch(await words(page), /PiP|Assistant|the browser\n/);
        await open(page, '{ type: "notifications" }');
        await see(page, 'document.querySelector(".sheet-host").innerText.includes("Approvals")');
        assert.doesNotMatch(await words(page), /Stalled|Lancet/);

        // Appearance's Layout names only what can show, in every part of the app.
        await filesLoaded(page);
        await open(page, '{ type: "appearance", tab: "layout" }');
        const listed = await read<string[]>(
            page,
            `const found = [];

            for (const head of document.querySelectorAll(".layout-area-head")) {
                head.click();
                await new Promise((done) => setTimeout(done, 50));
                found.push(...[...document.querySelectorAll(".slot-layout .slot-moves button")].map((each) => each.ariaLabel));
            }

            return found;`,
        );

        assert.ok(listed.some((label) => label.includes("Files")));
        assert.doesNotMatch(listed.join("\n"), new RegExp(`${OFF.source}|Plan`));

        const actions = await read<string[]>(
            page,
            `const { closeSheet, store } = await import("/store.js");
            closeSheet();
            store.set({ launcher: true });
            await new Promise((done) => setTimeout(done, 300));
            const box = document.querySelector(".launcher-overlay input");
            const found = [];
            for (const word of ["artifacts", "subagents", "background", "running now"]) {
                box.value = ">" + word;
                box.dispatchEvent(new Event("input", { bubbles: true }));
                await new Promise((done) => setTimeout(done, 200));
                found.push(...[...document.querySelectorAll(".launcher-overlay [role=option]")].map((each) => each.innerText));
            }
            store.set({ launcher: false });
            return found;`,
        );

        assert.ok(
            actions.some((action) => action.includes("Running now")),
            "the launcher finds what is on",
        );
        assert.ok(
            !actions.some((action) => /^(All a|A)rtifacts|^Subagents|^Background/.test(action)),
        );
    }

    await open(ownerPage, '{ type: "worktree" }');
    assert.doesNotMatch(await words(ownerPage), /workers|inactivity/);
    // A worker from before Agent Teams was turned off, archived, still has a worktree to release.
    await ownerPage.evaluate(`
        const { store } = await import("/store.js");
        store.set(({ sessions }) => ({
            sessions: sessions.map((each) => ({ ...each, archived: true, linkedOrigin: true })),
        }));
    `);
    await see(
        ownerPage,
        'document.querySelector(".sheet-host").innerText.includes("The time after the worker is accepted")',
    );
    await reload(ownerPage);
    await open(ownerPage, '{ type: "providers" }');
    assert.doesNotMatch(await words(ownerPage), /Subagent/);
    await see(ownerPage, '!document.querySelector(".providers-side")');
});

test("a command whose feature is off says so, and where to turn it on", real, async () => {
    for (const [page, says] of [
        [ownerPage, "Turn it on in Tools → Extensions."],
        [guestPage, "The owner can turn it on."],
    ] as const) {
        await open(page, '{ type: "shortcuts" }');
        await page.evaluate('(await import("/store.js")).closeSheet()');
        await see(page, '!document.querySelector(".sheet-host")');
        await page.type({ selector: ".composer textarea" }, "/plan the work");
        await see(page, 'document.querySelector(".command-hint")');
        assert.equal(
            await read(page, 'return document.querySelector(".command-hint").innerText.trim()'),
            `Plan mode is off, so /plan goes to Pi as words. ${says}`,
        );
        await page.type({ selector: ".composer textarea" }, "/nothing here");
        await see(
            page,
            'document.querySelector(".command-hint").innerText.includes("No command /nothing")',
        );
        await page.type({ selector: ".composer textarea" }, "");
    }
});

test("controls come and go with their modules, with no reload", real, async () => {
    await ownerPage.evaluate("window.sameDocument = true");
    await open(ownerPage, '{ type: "tools" }');
    const files = ["artifacts.ts", "plan.ts"];

    for (const file of files) {
        await turn(file, true);
    }

    await see(ownerPage, 'document.querySelector(".nav-menu").innerText.includes("All artifacts")');
    await see(ownerPage, 'document.querySelector(".plan-chip")');

    for (const file of files) {
        await turn(file, false);
    }

    await see(ownerPage, '!document.querySelector(".plan-chip")');
    await open(ownerPage, '{ type: "activity" }');
    await turn("subagents.ts", true);
    await see(ownerPage, 'document.querySelector(".nav-menu").innerText.includes("Subagents")');
    await turn("subagents.ts", false);
    await see(ownerPage, '!document.querySelector(".nav-menu").innerText.includes("Subagents")');
    assert.equal(await read(ownerPage, "return window.sameDocument"), true);
});

test("artifacts made before the feature was turned off stay in reach", real, async () => {
    await turn("artifacts.ts", true);
    await say(app, id, "Publish a page");
    await turn("artifacts.ts", false);

    for (const page of [ownerPage, guestPage]) {
        await open(page, '{ type: "tools" }');
        await see(page, 'document.querySelector(".nav-menu").innerText.includes("All artifacts")');
        await page.evaluate(`
            [...document.querySelectorAll(".nav-menu button")]
                .find((each) => each.innerText.includes("All artifacts"))
                .click();
        `);
        await see(
            page,
            '[...document.querySelectorAll(".sheet-host .overview-row")].some((each) => each.innerText.includes("Yearly report"))',
        );
    }

    await ownerPage.evaluate('document.querySelector(".sheet-host .overview-row").click()');
    await see(ownerPage, 'document.querySelector("iframe")');
    await reload(ownerPage);
});

test("Layout moves an item past the ones that are off", real, async () => {
    await filesLoaded(ownerPage);
    await open(ownerPage, '{ type: "appearance", area: "places" }');
    const labels = `[...document.querySelectorAll('[data-slot="places"] .slot-moves button:first-child')].map((each) => each.ariaLabel)`;
    const before = await read<string[]>(ownerPage, `return ${labels}`);
    const at = before.findIndex((label) => label.includes("Chat"));

    await ownerPage.evaluate(
        `document.querySelector('[data-slot="places"] [aria-label="Move Chat earlier"]').click()`,
    );
    const wanted = [...before];

    [wanted[at - 1], wanted[at]] = [wanted[at]!, wanted[at - 1]!];
    await see(ownerPage, `JSON.stringify(${labels}) === ${JSON.stringify(JSON.stringify(wanted))}`);
    await ownerPage.evaluate('(await import("/slots.js")).resetSlot("places")');
});

test("Widgets is the default pin, and its sheet turns widgets on", real, async () => {
    await ownerPage.evaluate('(await import("/store.js")).closeSheet()');
    assert.deepEqual(await pins(ownerPage), ["core:widgets"]);
    assert.deepEqual(await pins(guestPage), [], "a guest cannot turn widgets on");
    await open(guestPage, '{ type: "tools" }');
    assert.doesNotMatch(await words(guestPage), /Widgets/);

    await open(ownerPage, '{ type: "widgets" }');
    await see(ownerPage, 'document.querySelector(".widgets-off")');
    const button = 'document.querySelector(".widgets-off button")';

    assert.equal(await read(ownerPage, `return ${button}.innerText`), "Turn on widgets");
    await see(ownerPage, '!document.querySelector(".sheet-host input[type=search]")');

    // A refusal says why, and the button stays.
    await ownerPage.evaluate(`
        window.realFetch = window.fetch;
        window.fetch = (url, options) => String(url).includes("extensions/things.ts")
            ? Promise.resolve(new Response(JSON.stringify({ error: "No room" }), { status: 500 }))
            : window.realFetch(url, options);
        ${button}.click();
    `);
    await see(
        ownerPage,
        'document.querySelector(".widgets-off [role=alert]")?.innerText.includes("No room")',
    );
    await see(ownerPage, `!${button}.disabled`);
    await ownerPage.evaluate(`window.fetch = window.realFetch; ${button}.click()`);
    await see(
        ownerPage,
        '!document.querySelector(".widgets-off") && document.querySelector(".sheet-host input[type=search]")',
    );
    assert.equal(app.loader.enabled("things.ts"), true);
    await see(guestPage, 'document.querySelector(".rail-pinned[data-pin=\\"core:widgets\\"]")');

    // Off again with a widget saved: the sheet lists it and says what still works.
    await ownerPage.evaluate(`
        await (await import("/store.js")).api("things", { name: "Shopping", html: "<!doctype html><p>Milk</p>" });
    `);
    await turn("things.ts", false);
    await open(ownerPage, '{ type: "widgets" }');
    await see(ownerPage, 'document.querySelector(".sheet-host").innerText.includes("Shopping")');
    assert.match(await words(ownerPage), /saved widgets still open and work/);
    // A guest reaches the saved ones too.
    await open(guestPage, '{ type: "widgets" }');
    assert.match(await words(guestPage), /They are off.*The owner can turn them on/);
    assert.deepEqual(await pins(guestPage), ["core:widgets"]);
    await ownerPage.evaluate(
        `[...document.querySelectorAll(".sheet-host .widget-open-tile")].at(-1).click()`,
    );
    await see(ownerPage, 'document.querySelector(".widget-box iframe")');
    await ownerPage.evaluate(
        'const layer = await import("/widget-target.js"); for (const { id } of layer.widgets().widgets) layer.closeWidget(id);',
    );
});

test("saved pins win, and the default pin comes once", real, async () => {
    const KEY = "pocket.appearance";

    const start = async (saved: unknown, marker: string | null) => {
        await ownerPage.evaluate(`
            const saved = JSON.parse(localStorage.getItem(${JSON.stringify(KEY)}) ?? "{}");
            // A legacy profile has no personal override, even if the previous case made one.
            delete saved.personal;
            localStorage.setItem(${JSON.stringify(KEY)}, JSON.stringify({ ...saved, railPins: ${JSON.stringify(saved)} }));
            ${marker === null ? 'localStorage.removeItem("pocket.railPinsVersion")' : ""}
        `);
        await reload(ownerPage);
    };

    await start(["core:running", "core:extensions"], null);
    assert.deepEqual(await pins(ownerPage), ["core:running", "core:extensions"]);
    // An empty list from before there were default pins.
    await start([], null);
    assert.deepEqual(await pins(ownerPage), ["core:widgets"]);
    await open(ownerPage, '{ type: "tools" }');
    await ownerPage.evaluate(
        `document.querySelector('[aria-label="Unpin Widgets from rail"]').click()`,
    );
    await see(ownerPage, '!document.querySelector(".rail-pinned")');
    await reload(ownerPage);
    assert.deepEqual(await pins(ownerPage), [], "unpinned stays unpinned");

    // A tab that started before another one unpinned Widgets, and now changes something else.
    await start(["core:widgets"], "1");
    await ownerPage.evaluate(`
        const saved = JSON.parse(localStorage.getItem(${JSON.stringify(KEY)}));
        localStorage.setItem(${JSON.stringify(KEY)}, JSON.stringify({ ...saved, railPins: [] }));
        (await import("/theme.js")).setPrefs({ text: 17 });
    `);
    assert.deepEqual(
        await read(
            ownerPage,
            `const { railPins, text } = JSON.parse(localStorage.getItem(${JSON.stringify(KEY)})); return [railPins, text]`,
        ),
        [[], 17],
    );

    // And one that pins something itself keeps what the other tab pinned and unpinned.
    await start(["core:widgets"], "1");
    await ownerPage.evaluate(`
        const saved = JSON.parse(localStorage.getItem(${JSON.stringify(KEY)}));
        localStorage.setItem(${JSON.stringify(KEY)}, JSON.stringify({ ...saved, railPins: ["core:running"] }));
        (await import("/theme.js")).toggleRailPin("core:extensions");
    `);
    await see(ownerPage, 'document.querySelectorAll(".rail-pinned").length === 2');
    assert.deepEqual(await pins(ownerPage), ["core:running", "core:extensions"]);

    // The same races after the owner has personal pins. Keep both the other tab's change
    // and the separate fallback for a person who has never changed their pins.
    const changed = await read(
        ownerPage,
        `
        const { setPrefs, changeKeys, toggleRailPin, railPins } = await import("/theme.js");
        const id = (await import("/store.js")).store.state.me.id;
        const key = ${JSON.stringify(KEY)};
        const saved = JSON.parse(localStorage.getItem(key));
        saved.personal[id].railPins = ["core:widgets"];
        saved.personal[id].keys = { "core:files": "Alt+Shift+F" };
        localStorage.setItem(key, JSON.stringify(saved));
        // Saving a key keeps the other tab's pins; saving a pin keeps both keys.
        changeKeys(keys => ({ ...keys, "core:thinking": "Alt+J" }));
        setPrefs({ text: 18 });
        const shown = railPins();
        const next = JSON.parse(localStorage.getItem(key));
        const stored = next.personal[id].railPins;
        next.personal[id].railPins = ["core:extensions"];
        localStorage.setItem(key, JSON.stringify(next));
        toggleRailPin("core:running");
        const now = JSON.parse(localStorage.getItem(key));
        return { shown, stored, text: now.text, personal: now.personal[id].railPins,
            legacy: now.railPins, keys: now.personal[id].keys };
    `,
    );

    assert.deepEqual(changed, {
        shown: ["core:widgets"],
        stored: ["core:widgets"],
        text: 18,
        personal: ["core:extensions", "core:running"],
        legacy: ["core:running"],
        keys: { "core:files": "Alt+Shift+F", "core:thinking": "Alt+J" },
    });
    await reload(ownerPage);
    assert.deepEqual(await pins(ownerPage), ["core:extensions", "core:running"]);
    assert.deepEqual(await read(ownerPage, `return (await import("/theme.js")).prefs().keys`), {
        "core:files": "Alt+Shift+F",
        "core:thinking": "Alt+J",
    });
});

test("the app starts with the storage of the browser full", real, async () => {
    // The last page's /api/seen reply removes its pending look. That would free room for the
    // pins marker between filling storage and starting the next page.
    await see(
        ownerPage,
        '(await import("/person-storage.js")).personStorage.get("seen.unsent") === null',
    );
    await ownerPage.evaluate(`
        localStorage.setItem("pocket.appearance", JSON.stringify({ text: 17, railPins: [] }));
        localStorage.removeItem("pocket.railPinsVersion");

        for (let size = 2 ** 22; size >= 1; ) {
            try {
                localStorage.setItem("full" + size, (localStorage.getItem("full" + size) ?? "") + "x".repeat(size));
            } catch (error) {
                if (error.name !== "QuotaExceededError") {
                    throw error;
                }

                size = Math.floor(size / 2);
            }
        }
    `);
    await reload(ownerPage);
    assert.equal(
        await read(ownerPage, 'return localStorage.getItem("pocket.railPinsVersion")'),
        null,
    );
    assert.equal(await read(ownerPage, 'return (await import("/theme.js")).prefs().text'), 17);
    assert.deepEqual(await pins(ownerPage), ["core:widgets"]);
    await ownerPage.evaluate("localStorage.clear()");
});
