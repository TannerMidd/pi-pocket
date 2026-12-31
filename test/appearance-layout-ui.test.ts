/** Appearance → Layout: who draws each part of the app and in what order, for one person in one browser, and back. */
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
};
/** Where `POCKET_SHOTS` says, each screen's picture, to look at. */
const shots = process.env.POCKET_SHOTS;
const SCREENS = {
    phone: { width: 360, height: 740, scale: 2, mobile: true },
    fold: { width: 768, height: 860, scale: 2, mobile: true },
    wide: { width: 1440, height: 900, scale: 1, mobile: false },
};

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let guest = "";

const read = async <T>(script: string) =>
    JSON.parse(
        await page.evaluate(`return JSON.stringify((await (async () => { ${script} })()) ?? null)`),
    ) as T;
const see = (expression: string) =>
    until(
        async () => {
            try {
                return await read<boolean>(`return Boolean(${expression})`);
            } catch {
                return false;
            }
        },
        expression,
        10_000,
    );

/**
 * Two extensions' views, as the extensions' host lists them: one draws two parts, and one of them has a second view of
 * a part. Only what Appearance reads.
 */
const VIEWS = `
    const pocket = (module, title) => ({ module, title });
    const views = [
        ["sessions", "atlas", "Atlas", "days", "Sessions by day"],
        ["home", "atlas", "Atlas", "map", "Map"],
        ["home", "tide", "Tide", "home", "Tide"],
    ].map(([slot, module, title, id, name]) => ({
        id: "ext:" + module + ":" + id,
        key: module + id,
        pocket: pocket(module, title),
        spec: { slot, id, title: name, component: () => null },
    }));
    window.views = views;
    const { setViewSource } = await import("/views.js");
    setViewSource({
        list: (slot) => window.views.filter(({ spec }) => spec.slot === slot),
        find: () => undefined,
        standard: () => undefined,
        failed: () => {},
    });
    const { store } = await import("/store.js");
    store.set((state) => ({ extensionsRev: state.extensionsRev + 1 }));
`;

const signIn = async (token: string) => {
    await page.navigate(`${base}/manifest.webmanifest`);
    await page.evaluate(
        `await fetch("/login", { method: "POST", body: new URLSearchParams({ token: ${JSON.stringify(token)} }) })`,
    );
    await page.navigate(`${base}/`);
    await see(
        'document.querySelector(".session-row") && (await import("/store.js")).store.state.me',
    );
    await page.evaluate(VIEWS);
};

const open = async (sheet: object) => {
    await page.evaluate(`
        const { closeSheet, openSheet } = await import("/store.js");
        closeSheet();

        while (document.querySelector(".sheet-host")) {
            await new Promise((done) => requestAnimationFrame(done));
        }

        openSheet(${JSON.stringify({ type: "appearance", ...sheet })});
    `);
    await see('document.querySelector(".sheet-host:not(.leaving) .layout-areas")');
};

const click = (selector: string, words = "") =>
    page.evaluate(`
        const found = [...document.querySelectorAll(${JSON.stringify(selector)})].find((each) =>
            each.innerText.includes(${JSON.stringify(words)}),
        );

        if (!found) {
            throw new Error("nothing to click: " + ${JSON.stringify(`${selector} ${words}`)});
        }

        found.focus();
        found.click();
    `);

const choices = () => read<object>('return (await import("/view-choices.js")).viewChoices()');
const checked = (group: string) =>
    read<string | null>(
        `return [...document.querySelectorAll('[aria-label="${group}"] label')].find((each) => each.querySelector("input").checked)?.innerText.split("\\n")[0]`,
    );
const rows = (slot: string) =>
    read<string[]>(
        `return [...document.querySelectorAll('[data-slot="${slot}"] .setting-text span:first-child')].map((each) => each.innerText)`,
    );

const shot = async (name: string) => {
    if (shots !== undefined) {
        const { data } = (await page.screenshot({})) as unknown as { data: string };

        mkdirSync(shots, { recursive: true });
        writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
    }
};

before(async () => {
    if (real.skip) {
        return;
    }

    // Live Apply reads the module's actual registrations, not the sheet's list of options.
    const dir = join(root, "data", "extensions");

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "atlas.ts"), `export default (_, web) => { web.client("atlas.js"); };`);
    writeFileSync(
        join(dir, "atlas.js"),
        `export default (pocket) => {
            const component = ({ BuiltIn }) => pocket.h(BuiltIn);

            pocket.contribute("sessions", { id: "days", title: "Sessions by day", component });
            pocket.view({ slot: "home", id: "map", title: "Map", component });
        };`,
    );
    app = await openApp(scriptedModel());
    await app.setExtensionEnabled(owner(app), "atlas.ts", true);
    await say(app, await newSession(app), "Hello");
    guest = app.config.addUser("Guest", "guest").token;
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: join(root, "appearance-layout-ui"),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(SCREENS.wide);
    await signIn(app.config.ownerToken);
});

beforeEach(async () => {
    if (!real.skip) {
        await page.evaluate(`
            const { setViewChoices } = await import("/view-choices.js");
            const slots = await import("/slots.js");
            setViewChoices({});
            Object.keys(slots.SLOTS).forEach(slots.resetSlot);
        `);
    }
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "one tap takes a whole layout, Undo the mix before it, and Built-in the app's",
    real,
    async () => {
        await open({ tab: "layout", area: "home" });
        assert.equal(
            await checked("Whole layout"),
            "Built-in",
            "an extension changes nothing by itself",
        );
        await click('[data-area="home"] .layout-choice', "Tide");
        assert.deepEqual(await choices(), { home: "ext:tide:home" });
        assert.equal(await checked("Whole layout"), null, "a mix is none of them");

        await click('[aria-label="Whole layout"] .layout-choice', "Atlas");
        assert.deepEqual(await choices(), { sessions: "ext:atlas:days", home: "ext:atlas:map" });
        await see(
            `document.querySelector('[data-area="sessions"] .layout-state').innerText === "Sessions by day"`,
        );
        await click(".layout-label button", "Undo");
        assert.deepEqual(await choices(), { home: "ext:tide:home" });

        await click('[aria-label="Whole layout"] .layout-choice', "Built-in");
        assert.deepEqual(await choices(), {});
    },
);

test("a whole layout, Reset all and Undo leave file viewers alone", real, async () => {
    const file = { "file:csv": "ext:tables:table" };

    await page.evaluate(
        `(await import("/view-choices.js")).setViewChoices(${JSON.stringify(file)})`,
    );
    await open({ tab: "layout" });
    await click('[aria-label="Whole layout"] .layout-choice', "Atlas");
    const atlas = { ...file, sessions: "ext:atlas:days", home: "ext:atlas:map" };

    assert.deepEqual(await choices(), atlas);
    await click(".layout-label button", "Reset all");
    assert.deepEqual(await choices(), file);
    await click(".layout-label button", "Undo");
    assert.deepEqual(await choices(), atlas);
    await click('[aria-label="Whole layout"] .layout-choice', "Built-in");
    assert.deepEqual(await choices(), file);
});

test(
    "Layout opens at its top with every part folded, or at the part a link names",
    real,
    async () => {
        const at = () =>
            read(`
            await new Promise((done) => setTimeout(done, 400));
            const label = document.querySelector(".layout-label").getBoundingClientRect();
            const body = document.querySelector(".sheet-body").getBoundingClientRect();

            return {
                open: [...document.querySelectorAll(".layout-area.open")].map((each) => each.dataset.area),
                top: label.top >= body.top && label.bottom <= body.bottom,
            };
        `);

        for (const [name, viewport] of Object.entries(SCREENS)) {
            await page.setViewport(viewport);
            await open({ tab: "layout" });
            assert.deepEqual(await at(), { open: [], top: true }, name);
            await shot(`layout-entry-${name}`);
        }

        for (const [area, part] of [
            ["workspace", "workspace"],
            ["rail", "navigation"],
            ["places", "places"],
        ] as const) {
            await open({ area });
            assert.deepEqual(((await at()) as { open: string[] }).open, [part], area);
        }
    },
);

test("Undo takes back the last change alone, and nothing that came after it", real, async () => {
    const undo = ".layout-label button";
    const offered = () =>
        read<boolean>(
            `return [...document.querySelectorAll("${undo}")].some((each) => each.innerText === "Undo")`,
        );
    const pins = () => read<string[]>('return (await import("/theme.js")).railPins()');
    const atlas = { sessions: "ext:atlas:days", home: "ext:atlas:map" };

    await open({ tab: "layout", area: "home" });
    await click('[aria-label="Whole layout"] .layout-choice', "Atlas");
    // One part after the whole layout: Undo gives back the layout, not what was there before it.
    await click('[data-area="home"] .layout-choice', "Tide");
    assert.deepEqual(await choices(), { ...atlas, home: "ext:tide:home" });
    await click(undo, "Undo");
    assert.deepEqual(await choices(), atlas);
    await see(
        `![...document.querySelectorAll("${undo}")].some((each) => each.innerText === "Undo")`,
    );

    // The same for an item, and a key chosen since is not the layout's.
    await click('[data-area="places"] .layout-area-head');
    await see('document.querySelector("[data-slot=places] [role=switch]")');
    const places = await rows("places");

    await click(`[data-slot="places"] [aria-label="Show ${places[0]}"]`);
    await see(`document.querySelector('[data-slot="places"] [aria-checked="false"]')`);
    await page.evaluate(
        '(await import("/theme.js")).setPrefs({ keys: { "core:files": "Alt+Shift+E" } })',
    );
    await click(undo, "Undo");
    assert.deepEqual(await rows("places"), places);
    assert.deepEqual(await choices(), atlas);
    assert.deepEqual(await read('return (await import("/theme.js")).prefs().keys'), {
        "core:files": "Alt+Shift+E",
    });

    // A pin changed elsewhere in the app: the change before it can no longer be taken back.
    await click('[aria-label="Whole layout"] .layout-choice', "Built-in");
    assert.equal(await offered(), true);
    await page.evaluate('(await import("/theme.js")).toggleRailPin("core:running")');
    await see(
        `![...document.querySelectorAll("${undo}")].some((each) => each.innerText === "Undo")`,
    );
    assert.deepEqual(await pins(), ["core:widgets", "core:running"]);
    assert.deepEqual(await choices(), {});

    // Nor when another tab changed one, which this tab learns of only as Undo is pressed.
    await click('[aria-label="Whole layout"] .layout-choice', "Atlas");
    await page.evaluate(`
        const { store } = await import("/store.js");
        const saved = JSON.parse(localStorage.getItem("pocket.appearance"));
        saved.personal[store.state.me.id].railPins = ["core:extensions"];
        localStorage.setItem("pocket.appearance", JSON.stringify(saved));
    `);
    await click(undo, "Undo");
    assert.deepEqual(await choices(), atlas);
    assert.deepEqual(await pins(), ["core:extensions"]);
    assert.equal(await offered(), false);
    await page.evaluate('(await import("/theme.js")).setPrefs({ keys: {} })');
});

test("a choice waits for a view that is away, and says so", real, async () => {
    await page.evaluate(
        `(await import("/view-choices.js")).setViewChoice("home", "ext:gone:main")`,
    );
    await open({ area: "home" });
    assert.equal(await checked("Home: drawn by"), "gone");
    assert.equal(
        await read(`return document.querySelector('[data-area="home"] .layout-state').innerText`),
        "Not available",
    );
    await click('[data-area="home"] .layout-actions button', "Reset");
    assert.deepEqual(await choices(), {});
});

test("items move among the ones that show, with the keyboard kept on them", real, async () => {
    await open({ area: "places" });
    const first = await rows("places");

    await click(`[aria-label="Move ${first[1]} earlier"]`);
    await see(
        `document.querySelector('[data-slot="places"] .setting-text span').innerText === ${JSON.stringify(first[1])}`,
    );
    await see(`document.activeElement.ariaLabel === "Move ${first[1]} later"`);

    await click(`[data-slot="places"] [aria-label="Show ${first[1]}"]`);
    await see(`!document.querySelector('[aria-label="Move ${first[1]} later"]')`);
    assert.equal((await rows("places")).at(-1), first[1], "hidden ones come last, to put back");

    await click(".layout-label button", "Reset all");
    assert.deepEqual(await rows("places"), first);
    await click(".layout-label button", "Undo");
    await see(`!document.querySelector('[aria-label="Move ${first[1]} later"]')`);
});

test("the rail's pins are one state, and what is required stays", real, async () => {
    const list = await read<{ id: string; hidden: boolean }[]>(`
        const { defineItem, arranged, move, setShown, slotItems } = await import("/slots.js");
        const { toggleRailPin } = await import("/theme.js");
        const item = (id, order, rest) => defineItem("rail", { id, label: id, order, render: () => id, ...rest });

        if (!arranged("rail").some(({ item }) => item.required)) {
            item("core:sessions", 100, { required: true });
            item("core:tools", 400);
            item("core:widgets", 0, { pin: true });
            item("core:running", 0, { pin: true });
            item("core:account", 1000, { fixed: true });
        }

        toggleRailPin("core:running");
        setShown("rail", "core:sessions", false);
        move("rail", "core:running", -1);
        setShown("rail", "core:tools", false);

        return arranged("rail").map(({ item, hidden }) => ({ id: item.id, hidden }));
    `);
    const at = (id: string) => list.findIndex((each) => each.id === id);

    assert.equal(list[at("core:sessions")]!.hidden, false);
    assert.equal(list[at("core:tools")]!.hidden, true);
    assert.equal(list[at("core:running")]!.hidden, false);
    assert.ok(at("core:running") < at("core:widgets"));
    assert.equal(list.at(-1)!.id, "core:account");
    assert.deepEqual(
        await read(`
            const { resetSlot } = await import("/slots.js");
            resetSlot("rail");
            return (await import("/theme.js")).railPins();
        `),
        ["core:widgets"],
    );
});

test("each person in a browser has their own layout", real, async () => {
    await page.evaluate(`
        (await import("/view-choices.js")).setViewChoice("home", "ext:atlas:map");
        (await import("/slots.js")).setShown("places", "core:chat", false);
        (await import("/theme.js")).toggleRailPin("core:running");
    `);
    const mine = () =>
        read(`
            const { prefs, railPins } = await import("/theme.js");
            const { viewChoice } = await import("/view-choices.js");
            return [viewChoice("home"), prefs().layout.places?.hidden?.["core:chat"] ?? false, railPins()];
        `);

    await signIn(guest);
    assert.deepEqual(await mine(), [null, false, ["core:widgets"]]);
    await open({ tab: "layout" });
    assert.equal(
        await read('return document.querySelector(".layout-areas").innerText.includes("Turns")'),
        await read('return Boolean(document.querySelector("[data-area=turn] .layout-state"))'),
    );
    await signIn(app.config.ownerToken);
    assert.deepEqual(await mine(), ["ext:atlas:map", true, ["core:widgets", "core:running"]]);
});

test(
    "the owner starts changing the whole app from Layout, before any view is there",
    real,
    async () => {
        const whole = ".layout-whole-actions button";
        const sizes = {
            ...SCREENS,
            narrow: { width: 340, height: 740, scale: 2, mobile: true },
        };

        for (const views of ["none", "some"]) {
            if (views === "none") {
                await page.evaluate(`
                window.views = [];
                const { store } = await import("/store.js");
                store.set((state) => ({ extensionsRev: state.extensionsRev + 1 }));
            `);
            } else {
                await page.evaluate(VIEWS);
            }

            for (const [name, viewport] of Object.entries(sizes)) {
                await page.setViewport(viewport);
                await open({ area: "places" });
                // A change, so that Undo and Reset all show too.
                await click('[data-slot="places"] [role="switch"]');
                await see('document.querySelectorAll(".layout-label button").length === 2');
                await open({ tab: "layout" });
                await page.evaluate("await new Promise((done) => setTimeout(done, 400))");
                const { heads, out, small, texts } = await read<{
                    heads: number;
                    out: string[];
                    small: string[];
                    texts: string[];
                }>(`
                const body = document.querySelector(".sheet-body").getBoundingClientRect();
                const buttons = [...document.querySelectorAll(".layout-label button, ${whole}")];
                const box = (each) => each.getBoundingClientRect();
                const label = (each) => each.innerText.trim();

                return {
                    heads: new Set(buttons.slice(0, 2).map((each) => box(each).top)).size,
                    out: buttons.filter((each) => box(each).left < body.left || box(each).right > body.right || box(each).top < body.top || box(each).bottom > body.bottom).map(label),
                    small: matchMedia("(pointer: coarse)").matches ? buttons.filter((each) => box(each).height < 39.5).map(label) : [],
                    texts: buttons.map(label),
                };
            `);

                await shot(`change-${views}-${name}`);
                assert.deepEqual(
                    texts,
                    ["Undo", "Reset all", "Change with Pi"],
                    `${views} ${name}`,
                );
                assert.equal(heads, 1, `${views} ${name}: one line`);
                assert.deepEqual(out, [], `${views} ${name}`);
                assert.deepEqual(small, [], `${views} ${name}`);
                await click(".layout-label button", "Reset all");
            }
        }

        // A part still has its own, about that part.
        await page.setViewport(SCREENS.wide);
        await open({ area: "home" });
        assert.equal(
            await read(
                `return document.querySelectorAll('[data-area="home"] .layout-actions button').length`,
            ),
            1,
        );

        const asked = async (selector: string) => {
            await click(selector, "Change with Pi");
            await see(
                '!document.querySelector(".sheet-host") && document.querySelector(".composer textarea:focus")?.value',
            );

            return read<{ id: number; draft: string; sent: number }>(`
                const { store } = await import("/store.js");
                return {
                    id: store.state.conversationId,
                    draft: document.querySelector(".composer textarea").value,
                    sent: [...store.state.view.entries.values()].filter((each) => each.kind === "user").length,
                };
            `);
        };

        const part = await asked('[data-area="home"] .layout-actions button');

        assert.match(part.draft, /“home” view .*live here: $/);
        await open({ tab: "layout" });
        const any = await asked(whole);

        assert.equal(any.id, part.id);
        assert.equal(
            any.draft,
            `${part.draft.trimEnd()}\n\nChange Pi Pocket and show the result live here: `,
        );
        assert.deepEqual([part.sent, any.sent], [0, 0], "nothing is sent");

        await signIn(guest);
        await open({ tab: "layout", area: "home" });
        assert.equal(
            await read(
                'return document.querySelector(".appearance-layout").innerText.includes("Change with Pi")',
            ),
            false,
        );
        await signIn(app.config.ownerToken);
    },
);

test("Layout fits a phone, a Fold, and a wide screen", real, async () => {
    for (const [name, viewport] of Object.entries(SCREENS)) {
        await page.setViewport(viewport);
        await open({ area: "home" });
        await click('[data-area="topbar"] .layout-area-head');
        await see('document.querySelector("[data-slot=topbar]")');
        await page.evaluate("await new Promise((done) => setTimeout(done, 400))");
        const { wide, small, tabs } = await read<{
            wide: string[];
            small: string[];
            tabs: boolean;
        }>(`
            const sheet = document.querySelector(".sheet");
            const shown = [...sheet.querySelectorAll(".appearance-layout *")].filter((each) => each.checkVisibility());
            const edge = sheet.querySelector(".sheet-body").getBoundingClientRect().right;
            const label = (each) => each.ariaLabel ?? each.innerText;

            return {
                wide: shown.filter((each) => each.getBoundingClientRect().right > edge + 1).map(label),
                small: matchMedia("(pointer: coarse)").matches
                    ? shown.filter((each) => each.matches(".layout-area-head, .layout-choice, .slot-moves button") && each.getBoundingClientRect().height < 39.5).map(label)
                    : [],
                tabs: sheet.querySelector(".appearance-tabs").checkVisibility(),
            };
        `);

        await shot(`layout-${name}`);
        assert.deepEqual(wide, [], name);
        assert.deepEqual(small, [], name);
        assert.equal(tabs, name !== "wide");
    }

    // Each tab shows its own part alone.
    await page.setViewport(SCREENS.phone);
    await open({});
    await page.evaluate("await new Promise((done) => setTimeout(done, 400))");
    await shot("theme-phone");
    await click(".appearance-tabs button", "Conversation");
    await see(
        'document.querySelector(".appearance-conversation").checkVisibility() && !document.querySelector(".appearance-themes").checkVisibility() && !document.querySelector(".appearance-layout").checkVisibility()',
    );
});

/** Reload without the sheet's synthetic view source. Exercise both names for a shell contribution. */
async function liveAtlas() {
    await page.navigate(`${base}/`);
    await see(`(await import("/extension-ui.js")).browserModuleState("atlas")?.status === "ready"`);
}

test("a live layout takes only its parts and Undo leaves later choices alone", real, async () => {
    await liveAtlas();
    const other = { "file:csv": "ext:tables:table", composer: "ext:ink:editor" };
    const before = { ...other, sessions: "ext:prior:list", home: "ext:tide:home" };
    const result = await read(`
        const { chooseModuleViews } = await import("/layout-choices.js");
        const { setViewChoices, viewChoices } = await import("/view-choices.js");
        const { store } = await import("/store.js");
        setViewChoices(${JSON.stringify(before)});
        const undo = chooseModuleViews("atlas");
        const after = viewChoices();
        undo();
        const restored = viewChoices();
        const stale = chooseModuleViews("atlas");
        // Another tab saved between the click and this tab hearing its storage event.
        const saved = JSON.parse(localStorage.getItem("pocket.views"));
        saved[store.state.me.id].home = "ext:later:today";
        saved[store.state.me.id].turn = "ext:later:turn";
        localStorage.setItem("pocket.views", JSON.stringify(saved));
        const fresh = stale();

        return { after, restored, fresh, now: viewChoices() };
    `);

    assert.deepEqual(result, {
        after: { ...other, sessions: "ext:atlas:days", home: "ext:atlas:map" },
        restored: before,
        fresh: false,
        now: { ...before, home: "ext:later:today", turn: "ext:later:turn" },
    });
});

/** A real theme folder with both a stylesheet and colors, in the session open in the isolated browser. */
const themeRequest = `
    const { store } = await import("/store.js");
    const { prefs, setPrefs } = await import("/theme.js");
    const { applyCustomization } = await import("/live-apply.js");
    const { id, name, rev } = store.state.themeList.find((item) => item.id === "lantern");
    const hint = { personId: store.state.me.id, conversationId: store.state.conversationId,
        kind: "theme", id, title: name, rev };
    const choice = () => [prefs().look, prefs().theme];
    const undo = () => store.state.notices.findLast((each) => each.label === "Undo")?.action();
`;

const inSession = async () => {
    await page.evaluate(`
        const { navigate, store } = await import("/store.js");
        navigate(store.state.sessions[0].id);
    `);
    await see(
        'document.querySelector(".composer textarea") && (await import("/store.js")).store.state.themeList?.length',
    );
};

test(
    "live theme choice checks person, session and version, and Undo follows defaults again",
    real,
    async () => {
        await inSession();
        const result = await read(`
        ${themeRequest}
        const before = choice();
        const chosen = localStorage.getItem("pocket.themeChosen");
        await applyCustomization({ ...hint, personId: "another" });
        await applyCustomization({ ...hint, conversationId: -1 });
        await applyCustomization({ ...hint, rev: "earlier" });
        const untouched = choice();
        await applyCustomization(hint);
        const after = choice();
        const person = JSON.parse(localStorage.getItem("pocket.themeCache")).person;
        await undo();
        const saved = JSON.parse(localStorage.getItem("pocket.appearance")).personal[hint.personId];
        return {
            before, untouched, after, restored: choice(), scoped: person === hint.personId,
            inherits: !("look" in saved) && !("theme" in saved) && chosen === localStorage.getItem("pocket.themeChosen"),
        };
    `);
        const defaults = ["pocket", "pocket-neutral"];

        assert.deepEqual(result, {
            before: defaults,
            untouched: defaults,
            after: ["lantern", "lantern"],
            restored: defaults,
            scoped: true,
            inherits: true,
        });
    },
);

test("live theme Undo skips a later palette and never changes another account", real, async () => {
    await inSession();
    assert.deepEqual(
        await read(`
            ${themeRequest}
            await applyCustomization(hint);
            setPrefs({ theme: "gruvbox" });
            await undo();
            const restored = choice();
            await applyCustomization(hint);
            return restored;
        `),
        ["pocket", "gruvbox"],
    );
    await signIn(guest);
    await inSession();
    assert.deepEqual(
        await read(`${themeRequest} await applyCustomization(hint); return choice();`),
        ["pocket", "pocket-neutral"],
    );
    await signIn(app.config.ownerToken);
    await inSession();
    assert.deepEqual(await read(`${themeRequest} return choice();`), ["lantern", "lantern"]);
});

test(
    "an already loaded module must match the requested version before any view changes",
    real,
    async () => {
        await liveAtlas();
        await inSession();
        const result = await read(`
        const { applyCustomization } = await import("/live-apply.js");
        const { store } = await import("/store.js");
        const { viewChoices } = await import("/view-choices.js");
        const { module, url } = store.state.server.ui.find((each) => each.module === "atlas");
        const hint = { kind: "extension", module, url, turnedOn: false, title: "Atlas",
            personId: store.state.me.id, conversationId: store.state.conversationId };
        await applyCustomization({ ...hint, url: url + "-old" });
        const untouched = viewChoices();
        await applyCustomization(hint);
        const after = viewChoices();
        await store.state.notices.findLast((each) => each.label === "Undo").action();
        return [untouched, after, viewChoices()];
    `);

        assert.deepEqual(result, [{}, { sessions: "ext:atlas:days", home: "ext:atlas:map" }, {}]);
    },
);

test("safe mode ignores a live choice even when the requesting owner is here", real, async () => {
    await page.navigate(`${base}/?noext=1`);
    await see(
        'document.querySelector(".session-row") && (await import("/safe-mode.js")).safeMode()',
    );
    await inSession();
    assert.equal(
        await read(`
            ${themeRequest}
            const before = choice();
            const other = store.state.themeList.find((item) => item.id === (before[0] === "lantern" ? "pocket" : "lantern"));
            await applyCustomization({ ...hint, id: other.id, rev: other.rev });
            return JSON.stringify(before) === JSON.stringify(choice()) &&
                !store.state.notices.some((each) => each.label === "Undo");
        `),
        true,
    );
});
