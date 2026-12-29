/** A conversation's top bar: one slim line with few, plain icons; the menu has the rest. */
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    copyFileSync,
    cpSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
};
const DESKTOP = { ...VIEWPORTS.desktop, width: 1440, height: 900 };
const dropIns = join(root, "data-topbar", "extensions");
const copy = join(dropIns, "pocket-topbar");
const original = join(import.meta.dirname, "../src/server/extensions/pocket-topbar");
const LONG =
    "Why does the build take eleven minutes on the new runner, and what can we do about it before the release on Thursday, when everyone is away?";

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let short: ConversationId;
let long: ConversationId;
/** In a folder with 12345 lines added and 6789 removed. */
let large: ConversationId;

const read = async <T>(script: string) => JSON.parse(await page.evaluate(script)) as T;
const see = (expression: string) =>
    until(
        async () => {
            try {
                return await read<boolean>(`return JSON.stringify(Boolean(${expression}))`);
            } catch {
                return false;
            }
        },
        expression,
        10_000,
    );
const inStore = (script: string) =>
    page.evaluate(
        `const { store, openSheet, closeSheet } = await import("/store.js"); const S = store.state; ${script}`,
    );

/** Change the store until it holds: an update of the page's own, still on its way, can undo it. */
const keep = (script: string, expression: string) =>
    until(
        async () => {
            await inStore(script);
            await page.evaluate("await new Promise((done) => setTimeout(done, 150))");

            return await read<boolean>(`return JSON.stringify(Boolean(${expression}))`);
        },
        expression,
        15_000,
    );

const open = async (id: ConversationId, title: string) => {
    await page.navigate(`${base}/s/${id}`);
    // The recovery label is present even before the shipped module arrives.
    await see(
        `document.querySelector(".title-sub") && document.querySelector(".title-main")?.textContent === ${JSON.stringify(title)}`,
    );
};

// The pane opens at 87% scale. Even distances within the bar scale with it.
const paneAtRest = () =>
    see('getComputedStyle(document.querySelector(".pane")).transform === "none"');

type Bar = { height: number; items: string[]; boxed: string[]; folder: boolean };

const bar = () =>
    read<Bar>(`
        const bar = document.querySelector(".topbar");
        const title = bar.querySelector(".title").getBoundingClientRect();
        const sub = bar.querySelector(".title-sub").getBoundingClientRect();
        const buttons = [...bar.querySelectorAll(":scope > button")].filter((each) => each.checkVisibility());

        return JSON.stringify({
            height: Math.round(bar.getBoundingClientRect().height),
            items: buttons.map((each) => each.ariaLabel.split(/[:,]/)[0]),
            boxed: buttons.filter((each) => {
                const style = getComputedStyle(each);

                return style.backgroundColor !== "rgba(0, 0, 0, 0)" || style.boxShadow !== "none" || style.borderTopWidth !== "0px";
            }).map((each) => each.ariaLabel),
            folder: sub.width > 0 && sub.bottom <= title.bottom && sub.right <= title.right,
        });
    `);

before(async () => {
    if (real.skip) {
        return;
    }

    const cwd = join(root, "payments-api");
    const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });

    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "a.txt"), "one\ntwo\n");
    git("init", "-qb", "main");
    git("add", ".");
    git("commit", "-qm", "a");
    writeFileSync(join(cwd, "a.txt"), "one\nthree\nfour\n");
    // A module that hands the page its `pocket`, for buttons and rows as a test needs them.
    const data = join(root, "data-topbar");

    mkdirSync(join(data, "extensions", "bar"), { recursive: true });
    writeFileSync(
        join(data, "extensions", "bar.ts"),
        `/** Bar: a button for tests. */\nexport default (_host, web) => { web.client("bar", { access: "view" }); };\n`,
    );
    writeFileSync(
        join(data, "extensions", "bar", "index.js"),
        "export default (pocket) => { globalThis.barPocket = pocket; };\n",
    );
    // Only the server entry changes name, because a shipped module's name is taken.
    copyFileSync(`${original}.ts`, join(dropIns, "my-bar.ts"));
    cpSync(original, copy, { recursive: true });
    app = await openApp(scriptedModel(), data);
    await app.setExtensionEnabled(owner(app), "bar.ts", true);
    short = await newSession(app, cwd);
    await say(app, short, "Fix the login loop");
    long = await newSession(app, cwd);
    await say(app, long, "Long");
    const big = join(root, "big");
    const lines = (word: string, count: number) =>
        Array.from({ length: count }, (_, index) => `${word} ${index}\n`).join("");
    const inBig = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: big });

    mkdirSync(big, { recursive: true });
    writeFileSync(join(big, "a.txt"), lines("old", 6789));
    inBig("init", "-qb", "main");
    inBig("add", ".");
    inBig("commit", "-qm", "a");
    writeFileSync(join(big, "a.txt"), lines("new", 12345));
    large = await newSession(app, big);
    await say(app, large, "Large");
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "topbar-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(DESKTOP);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await see('document.querySelector(".sessions .session-row")');
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("the bar is one slim line of plain icons, in each theme", real, async () => {
    for (const theme of ["pocket", "lantern"]) {
        await page.evaluate(`(await import("/theme.js")).setPrefs({ look: "${theme}" })`);
        await open(short, "Fix the login loop");
        await see('document.querySelector(".topbar .changes-button")');
        await paneAtRest();
        const { height, items, boxed, folder } = await bar();

        assert.equal(height, 40, theme);
        assert.deepEqual(items, ["Find in this session", "Changes", "Files", "Menu"]);
        assert.deepEqual(boxed, [], theme);
        assert.equal(folder, true, "the folder is on the title's line");
    }
});

test("without room the folder goes, and the title has the line", real, async () => {
    await open(long, "Long");
    await inStore(
        `store.set({ view: { ...S.view, conversation: { ...S.view.conversation, title: ${JSON.stringify(LONG)} } } });`,
    );
    await page.setViewport({ ...DESKTOP, width: 760 });

    try {
        await see('document.querySelector(".title-main").textContent.startsWith("Why")');
        const narrow = await bar();

        assert.equal(narrow.height, 40);
        assert.equal(narrow.folder, false);
        assert.equal(
            await read(
                `return JSON.stringify(document.querySelector(".topbar").scrollWidth <= innerWidth)`,
            ),
            true,
        );
    } finally {
        await page.setViewport(DESKTOP);
    }
});

test("a touch screen has a thumb's height for each button", real, async () => {
    await page.setViewport(VIEWPORTS.mobile);

    try {
        await open(short, "Fix the login loop");
        assert.equal((await bar()).height, 48);
        assert.equal(
            await read(
                `return JSON.stringify([...document.querySelectorAll(".topbar > button, .title-open")].filter((each) => each.checkVisibility()).every((each) => { const { width, height } = each.getBoundingClientRect(); return width >= 44 && height >= 44; }))`,
            ),
            true,
        );
    } finally {
        await page.setViewport(DESKTOP);
    }
});

test("people and the state show only when they tell something", real, async () => {
    await open(short, "Fix the login loop");
    await paneAtRest();
    const left = `Math.round(document.querySelector(".title-main").getBoundingClientRect().left - document.querySelector(".topbar").getBoundingClientRect().left)`;
    const at = await read<number>(`return JSON.stringify(${left})`);

    assert.equal(
        await read(
            `return JSON.stringify(document.querySelector(".title .state-mark") === null && !document.querySelector(".topbar .people-button")?.checkVisibility())`,
        ),
        true,
    );
    await keep(
        `store.set({
        presence: [...S.presence.filter((each) => each.id !== "mara"), { id: "mara", name: "Mara", color: "#7aa2f7" }],
        sessions: S.sessions.map((each) => (each.id === ${short} ? { ...each, waiting: true } : each)),
    });`,
        'document.querySelector(".topbar .people-button")?.checkVisibility() && document.querySelector(".title .state-mark.waiting")',
    );
    await see('document.querySelector(".topbar .people-button")?.checkVisibility()');
    await see(
        'document.querySelector(".title .state-mark.waiting")?.ariaLabel === "Waiting for approval"',
    );
    assert.equal(await read(`return JSON.stringify(${left})`), at, "the mark moves no title");
});

test(
    "a worktree's branch takes the folder's place and opens its sheet; the keyboard brings it in sight",
    real,
    async () => {
        await open(short, "Fix the login loop");
        await keep(
            `store.set({ view: { ...S.view, conversation: { ...S.view.conversation, title: ${JSON.stringify(LONG)},
        worktree: { branch: "main", path: "/x/wt", source: "/x/payments-api" } } } });`,
            'document.querySelector(".title-worktree > .icon")',
        );
        await page.setViewport({ ...DESKTOP, width: 760 });

        try {
            await see('document.querySelector(".title-worktree")?.textContent.trim() === "main"');
            assert.equal((await bar()).folder, false);
            await page.evaluate('document.querySelector(".title-open").focus()');
            await page.press("Tab");
            await see('document.activeElement.matches(".title-worktree")');
            assert.equal((await bar()).folder, true);
            await page.press("Enter");
            await see('document.querySelector(".sheet [data-section=current-worktree]")');
        } finally {
            await page.setViewport(DESKTOP);
        }
    },
);

test(
    "with every button on, a narrow pane keeps the menu, and the menu has what goes",
    real,
    async () => {
        const all = [
            "core:subagents",
            "core:peeks",
            "core:browser",
            "core:artifacts",
            "ext:design:design",
        ];

        await page.evaluate(
            `const { setShown } = await import("/slots.js"); for (const id of ${JSON.stringify(all)}) { setShown("topbar", id, true); }`,
        );
        await open(short, "Fix the login loop");
        await see('document.querySelector(".topbar .changes-button")');
        await see(`document.querySelector('.topbar [data-item="ext:design:design"]')`);
        // What the bar shows only with something to say.
        await keep(
            `store.set({
        presence: [...S.presence.filter((each) => each.id !== "mara"), { id: "mara", name: "Mara", color: "#7aa2f7" }],
        browser: { ...S.browser, open: true, url: "http://localhost:1/" },
        view: { ...S.view, artifacts: [{ id: "a" }], subagents: [{ conversationId: 9, name: "one", busy: true }] },
    });`,
            `document.querySelector(".topbar .count") && document.querySelector(".topbar .people-button")?.checkVisibility() && document.querySelector('.topbar [aria-label="Artifacts"]')`,
        );
        await see('document.querySelector(".topbar .count")');
        const wide = (await bar()).items;

        assert.ok(wide.length >= 9, wide.join());

        for (const width of [430, 368]) {
            await page.evaluate(
                `document.querySelector(".pane").style.cssText = "flex: none; width: ${width}px"`,
            );
            await see(`Math.abs(document.querySelector(".topbar").offsetWidth - ${width}) < 4`);
            await page.evaluate("await new Promise((done) => setTimeout(done, 100))");
            const { items } = await bar();
            const inside = await read<boolean>(`
            const bar = document.querySelector(".topbar").getBoundingClientRect();
            const menu = document.querySelector(".topbar .navigation-trigger").getBoundingClientRect();

            return JSON.stringify(menu.width > 0 && menu.right <= bar.right && document.querySelector(".title").offsetWidth >= 140);
        `);

            assert.equal(inside, true, `the menu at ${width}px`);
            assert.equal(items.at(-1), "Menu");
            assert.ok(items.length < wide.length);
            assert.ok(!items.includes("Design"), `${width}px: ${items.join()}`);

            // Files and find go only after all the others.
            if (!items.includes("Files") || !items.includes("Find in this session")) {
                assert.ok(
                    !items.some((item) => ["Peek tiles", "Browser", "Artifacts"].includes(item)),
                );
            }
        }

        await page.evaluate(`document.querySelector('.topbar [aria-label="Menu"]').click()`);
        await see('document.querySelector(".nav-menu .places")');
        assert.match(
            await read<string>(
                `return JSON.stringify([...document.querySelectorAll(".nav-menu .menu-row")].map((each) => each.innerText).join("|"))`,
            ),
            /Subagents[^]*Design/,
        );
        await inStore("closeSheet();");
        await page.evaluate(
            `document.querySelector(".pane").style.cssText = ""; (await import("/slots.js")).resetSlot("topbar")`,
        );
    },
);

test(
    "an order saved before a button was optional keeps it, and a new order adds none",
    real,
    async () => {
        const shown = () =>
            read<string[]>(
                `return JSON.stringify((await import("/slots.js")).arranged("topbar").filter(({ hidden }) => !hidden).map(({ item }) => item.id))`,
            );

        await page.evaluate(
            `(await import("/theme.js")).setPrefs({ layout: { topbar: { order: ["core:files", "core:peeks", "core:changes"] } } })`,
        );
        assert.ok((await shown()).includes("core:peeks"));
        assert.ok(!(await shown()).includes("core:browser"));
        await page.evaluate(`(await import("/slots.js")).resetSlot("topbar")`);
        const before = await shown();

        await page.evaluate(`(await import("/slots.js")).move("topbar", "core:files", -1)`);
        assert.deepEqual((await shown()).sort(), before.sort());
        await page.evaluate(`(await import("/slots.js")).resetSlot("topbar")`);
    },
);

test("alone, and with one group, no count says so again", real, async () => {
    await open(short, "Fix the login loop");
    const counts = () =>
        read<string[]>(
            `return JSON.stringify([...document.querySelectorAll(".sidebar .group-count")].map((each) => each.textContent.trim()))`,
        );

    assert.equal(
        await read(`return JSON.stringify(document.querySelector(".status-line .here") === null)`),
        true,
    );
    assert.deepEqual(await counts(), []);
    await page.evaluate('document.querySelector(".sidebar button.group-head").click()');
    await see('document.querySelector(".sidebar .session-group.closed .group-count")');
    assert.deepEqual(await counts(), ["3"]);
    await page.evaluate('document.querySelector(".sidebar button.group-head").click()');
});

test("the menu has what the bar leaves out, and Appearance puts it back", real, async () => {
    await open(short, "Fix the login loop");
    await page.evaluate(`document.querySelector('.topbar [aria-label="Menu"]').click()`);
    await see('document.querySelector(".nav-menu .places")');

    for (const place of ["files", "changes", "find", "browser", "artifacts", "peeks"]) {
        assert.equal(
            await read(
                `return JSON.stringify(document.querySelector('.nav-menu [data-place="${place}"]') !== null)`,
            ),
            true,
            place,
        );
    }

    assert.match(
        await read<string>(
            `return JSON.stringify([...document.querySelectorAll(".nav-menu .menu-row")].map((each) => each.innerText).join("|"))`,
        ),
        /Branch\s+main/,
    );
    await inStore("closeSheet();");
    assert.equal(
        await read(
            `return JSON.stringify(document.querySelector('.topbar [aria-label="Peek tiles"]'))`,
        ),
        null,
    );
    await page.evaluate(`(await import("/slots.js")).setShown("topbar", "core:peeks", true)`);
    await see(`document.querySelector('.topbar [aria-label="Peek tiles"]')?.checkVisibility()`);
    await page.evaluate(`(await import("/slots.js")).resetSlot("topbar")`);
    await see(`document.querySelector('.topbar [aria-label="Peek tiles"]') === null`);
});

test(
    "the window's own buttons fit in the bar, and its title is level with them",
    real,
    async () => {
        await page.setViewport({ ...DESKTOP, width: 900 });

        try {
            for (const [density, least] of [
                ["comfortable", 40],
                ["compact", 38],
                ["tight", 37],
            ] as const) {
                await page.evaluate(
                    `(await import("/theme.js")).setPrefs({ density: "${density}", tiling: false })`,
                );

                // 28px is Pi Pocket GUI's on a Mac, and 32px on Windows and Linux.
                for (const controls of [28, 30, 32, 38, 44]) {
                    await open(short, "Fix the login loop");
                    await page.evaluate(`
                    Object.defineProperty(navigator, "windowControlsOverlay", { configurable: true, value: {
                        visible: true,
                        getTitlebarAreaRect: () => new DOMRect(78, 0, innerWidth - 78, ${controls}),
                        addEventListener() {},
                    } });
                    await import("/window-controls.js?controls=${density}${controls}");
                `);
                    await see('document.querySelector(".topbar[data-under-controls=bar]")');
                    await page.evaluate("await new Promise((done) => setTimeout(done, 400))");
                    const [height, top, middle, left] = await read<number[]>(`
                    const bar = document.querySelector(".topbar").getBoundingClientRect();
                    const title = document.querySelector(".title-main").getBoundingClientRect();

                    return JSON.stringify([bar.height, bar.top, title.top + title.height / 2, title.left]);
                `);
                    const what = `${density}, ${controls}px: ${[height, top, middle, left].join()}`;

                    assert.ok(Math.abs(height! - Math.max(least, controls)) < 1, what);
                    assert.equal(top, 0, what);
                    assert.ok(Math.abs(middle! - controls / 2) <= 1, what);
                    assert.ok(left! > 78, what);
                }
            }
        } finally {
            await page.evaluate(
                `(await import("/theme.js")).setPrefs({ density: "comfortable", tiling: true })`,
            );
            await page.setViewport(DESKTOP);
        }
    },
);

test("the docked menu's and panels' bars meet the conversation's", real, async () => {
    await open(short, "Fix the login loop");
    const bottom = (selector: string) =>
        `Math.round(document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect().bottom)`;

    await page.evaluate(`document.querySelector('.topbar [aria-label="Menu"]').click()`);
    await see(
        `${bottom('.sheet-host[data-navigation="beside"] .sheet-head')} === ${bottom(".topbar")}`,
    );
    await inStore("closeSheet();");
    await page.evaluate(`(await import("/points.js")).serviceOf("pocket-files").show()`);
    await see(`${bottom(".files-bar")} === ${bottom(".topbar")}`);
    await page.evaluate(`(await import("/points.js")).serviceOf("pocket-files").hide()`);
    // It closes with a step back, which must not meet the next page's address.
    await see('document.querySelector(".files-bar") === null && !history.state?.pocket?.layers');
});

/** Give the pane a width, and let the bar fit it. */
const paneWidth = async (width: number | null) => {
    await page.evaluate(
        `document.querySelector(".pane").style.cssText = "${width === null ? "" : `flex: none; width: ${width}px`}"`,
    );
    await page.evaluate("await new Promise((done) => setTimeout(done, 250))");
};

/** Whether a button shows, and whether Menu is whole in the bar, at its end or before what is after it. */
const shows = (selector: string) =>
    read<boolean>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(`.topbar ${selector}`)})?.checkVisibility() ?? false)`,
    );
const menuInside = () =>
    read<boolean>(`
        const bar = document.querySelector(".topbar").getBoundingClientRect();
        const menu = document.querySelector(".topbar .navigation-trigger").getBoundingClientRect();

        return JSON.stringify(menu.width > 0 && menu.right <= bar.right && document.querySelector(".topbar").scrollWidth <= document.querySelector(".topbar").clientWidth);
    `);
const MARA = `presence: [...S.presence.filter((each) => each.id !== "mara"), { id: "mara", name: "Mara", color: "#7aa2f7" }]`;

test("large counts of changes give way to the menu", real, async () => {
    await open(large, "Large");
    await see(
        `document.querySelector(".topbar .changes-button")?.textContent.replace(/\\s/g, "") === "+12345−6789"`,
    );
    await keep(
        `store.set({ ${MARA}, view: { ...S.view, conversation: { ...S.view.conversation, title: ${JSON.stringify(LONG)} } } });`,
        'document.querySelector(".topbar .people-button")?.checkVisibility()',
    );

    try {
        assert.equal(await shows(".changes-button"), true, "with room");

        for (const width of [368, 300]) {
            await paneWidth(width);
            assert.equal(await menuInside(), true, `the menu at ${width}px`);
            assert.equal(await shows(".people-button"), true, `people at ${width}px`);
        }

        assert.equal(await shows(".changes-button"), false, "without room");

        // The window's own buttons and the jump to the end take room too.
        await paneWidth(368);
        await page.evaluate(`
            const bar = document.querySelector(".topbar");

            bar.style.paddingLeft = "78px";
            bar.querySelector(".title").insertAdjacentHTML("afterend", '<button class="jump" id="jump-here"></button>');
            await new Promise((done) => setTimeout(done, 250));
        `);
        assert.equal(await menuInside(), true, "the menu beside the window's buttons");
        assert.equal(await shows(".changes-button"), false, "beside the window's buttons");
    } finally {
        await page.evaluate(`
            document.querySelector("#jump-here")?.remove();
            document.querySelector(".topbar").style.paddingLeft = "";
        `);
        await paneWidth(null);
    }

    assert.equal(await shows(".changes-button"), true, "with room again");
});

test(
    "an extension's button after the menu gives way too, and the menu has what no row does",
    real,
    async () => {
        await open(large, "Large");
        await see(
            'globalThis.barPocket !== undefined && document.querySelector(".changes-button")',
        );
        await page.evaluate(`
            const pocket = globalThis.barPocket;
            const look = () => {};

            globalThis.barItems = [
                pocket.topbar({ id: "tests", title: "Run tests", after: "core:menu", run() { globalThis.barRan = "tests"; } }),
                pocket.menu({ id: "run", label: "Run", group: "session", run() {} }),
                pocket.topbar({ id: "look", title: "Look closer", run: look }),
                pocket.menu({ id: "look", label: "Inspect", group: "session", run: look }),
            ];
        `);

        try {
            const tests = '[data-item="ext:bar:tests"]';

            await see(`document.querySelector('.topbar .navigation-trigger ~ ${tests}')`);
            assert.equal(await shows(tests), true, "with room");
            await keep(
                `store.set({ view: { ...S.view, conversation: { ...S.view.conversation, title: ${JSON.stringify(LONG)} } } });`,
                'document.querySelector(".title-main").textContent.startsWith("Why")',
            );
            await paneWidth(368);
            assert.equal(await shows(tests), false, "without room");
            assert.equal(await menuInside(), true);
            await page.evaluate(`document.querySelector('.topbar [aria-label="Menu"]').click()`);
            await see('document.querySelector(".nav-menu .menu-row")');
            const rows = await read<string[]>(
                `return JSON.stringify([...document.querySelectorAll(".nav-menu .menu-row-label")].map((each) => each.innerText.trim()))`,
            );

            assert.ok(rows.includes("Run") && rows.includes("Run tests"), rows.join("|"));
            assert.ok(rows.includes("Inspect") && !rows.includes("Look closer"), rows.join("|"));
            await page.evaluate(
                `[...document.querySelectorAll(".nav-menu .menu-row")].find((each) => each.innerText.trim() === "Run tests").click()`,
            );
            await see('globalThis.barRan === "tests"');
        } finally {
            await page.evaluate("globalThis.barItems.forEach((each) => each.remove())");
            await paneWidth(null);
        }
    },
);

test(
    "on a phone, changes go before people, and extensions' buttons are in the menu",
    real,
    async () => {
        try {
            for (const width of [320, 390]) {
                await page.setViewport({ ...VIEWPORTS.mobile, width });
                await open(large, "Large");
                await see(
                    'globalThis.barPocket !== undefined && document.querySelector(".changes-button")',
                );
                await page.evaluate(
                    `globalThis.barItem = globalThis.barPocket.topbar({ id: "tests", title: "Run tests", run() {} })`,
                );
                await keep(
                    `store.set({ ${MARA}, view: { ...S.view, artifacts: [{ id: "a" }], conversation: { ...S.view.conversation, title: ${JSON.stringify(LONG)} } } });`,
                    'document.querySelector(".topbar .people-button")?.checkVisibility()',
                );
                await see("document.querySelector('.topbar [data-item=\"ext:bar:tests\"]')");
                assert.equal(await menuInside(), true, `${width}px`);
                assert.equal(await shows(".people-button"), true, `people at ${width}px`);
                assert.equal(await shows('[data-item="ext:bar:tests"]'), false, `${width}px`);
                assert.deepEqual(
                    await read(
                        `return JSON.stringify((await import("/store.js")).store.state.barLeft)`,
                    ),
                    ["ext:bar:tests"],
                );

                if (width === 320) {
                    assert.equal(await shows(".changes-button"), false);
                }
            }
        } finally {
            await page.setViewport(DESKTOP);
        }
    },
);

test("the top bar imports only its own browser files and uses the public host", () => {
    for (const name of readdirSync(original).filter((file) => file.endsWith(".js"))) {
        const text = readFileSync(join(original, name), "utf8");

        for (const [, address] of text.matchAll(/(?:from|import\s*\(?)\s*["']([^"']+)["']/g)) {
            assert.match(address!, /^\.\/[a-z-]+\.js$/, `${name} imports ${address}`);
        }

        assert.doesNotMatch(text, /\/api\/|\bfetch\(|\bstore\.state\b|\bdocument\./, name);
    }
});

const choose = (point: string, id: string | null) =>
    page.evaluate(
        `(await import("/view-choices.js")).setViewChoice(${JSON.stringify(point)}, ${JSON.stringify(id)})`,
    );
const clickBar = (selector: string) =>
    page.evaluate(`document.querySelector(${JSON.stringify(`.topbar ${selector}`)}).click()`);
const count = (selector: string) =>
    read<number>(
        `return JSON.stringify(document.querySelectorAll(${JSON.stringify(selector)}).length)`,
    );

test(
    "a person's top bar can use individual live controls, either part, or the nested default",
    real,
    async () => {
        await open(short, "Fix the login loop");
        await see('globalThis.barPocket && document.querySelector(".topbar .files-toggle")');
        await page.evaluate(`
        const { h, view, contribute, topbar } = globalThis.barPocket;
        topbar({ id: "trace", title: "Trace", before: "core:files", run: () => { globalThis.traced = true; } });
        view({ id: "compact", slot: "topbar", title: "Compact", component({ model, actions, parts }) {
            globalThis.compact = { model, actions, parts };
            return [h("button", { class: "compact-name", onClick: actions.find }, model.title),
                ...model.items.filter(id => ["core:files", "ext:bar:trace"].includes(id)).map(id => h(parts[id], { key: id }))];
        }});
        view({ id: "pieces", slot: "topbar", title: "Pieces", component: ({ parts }) =>
            [h(parts.Title), h(parts.Items)] });
        view({ id: "whole", slot: "topbar", title: "Whole", component: ({ BuiltIn }) => h(BuiltIn) });
        view({ id: "bad", slot: "topbar", title: "Bad", component() { throw new Error("bad bar"); } });
        contribute("pocket-topbar.title", { id: "heading", title: "Heading", component: ({ BuiltIn }) =>
            [h("span", { class: "heading-marker", hidden: true }), h(BuiltIn)] });
        contribute("pocket-topbar.button", { id: "search", title: "Search", component: ({ model, actions, BuiltIn }) =>
            model.button === "core:find" ? h("button", { class: "own-find", onClick: actions.find }, "Search") : h(BuiltIn) });
        globalThis.editor = document.querySelector(".composer textarea");
    `);
        await see('document.querySelector(".topbar [data-item] ~ .files-toggle")');
        assert.equal(
            await count(".topbar-view, .heading-marker"),
            0,
            "adding a view does not choose it",
        );
        await page.evaluate(`document.querySelector(".title-open").focus()`);
        await choose("topbar", "ext:bar:compact");
        await see('document.querySelector(".topbar-view .compact-name")');
        assert.equal(await count(".topbar .title, .topbar .find-toggle"), 0);
        assert.equal(await count(".topbar > .navigation-trigger"), 1);
        assert.equal(await count(".topbar-view .files-toggle"), 1);
        assert.equal(
            await read(
                `return JSON.stringify(document.activeElement.matches(".navigation-trigger"))`,
            ),
            true,
        );
        const facts = await read<{ frozen: boolean; json: string }>(`
        const { model, actions, parts } = globalThis.compact;
        globalThis.oldBar = actions;
        return JSON.stringify({ frozen: [model, model.items, actions, parts].every(Object.isFrozen), json: JSON.stringify(model) });
    `);

        assert.ok(facts.frozen);
        assert.ok(!facts.json.includes(root), "a folder name is not a path");
        assert.doesNotMatch(
            facts.json,
            /requestedBy|approval|draft|worktreeSource|cwd|toolCall|\.sqlite/,
        );
        await clickBar('[data-item="ext:bar:trace"]');
        await see("globalThis.traced");
        await clickBar(".files-toggle");
        await see('document.querySelector(".files-tile")');
        await clickBar(".files-toggle");
        await see('!document.querySelector(".files-tile") && !history.state?.pocket?.layers');
        await clickBar(".compact-name");
        await see('(await import("/store.js")).store.state.sheet?.type === "find"');
        await inStore("closeSheet()");
        await see('!document.querySelector(".sheet")');
        await page.setViewport(VIEWPORTS.mobile);
        await see('document.querySelector(".topbar > .topbar-back").checkVisibility()');
        await choose("pocket-topbar.title", "ext:bar:heading");
        await choose("topbar", "ext:bar:pieces");
        await see('document.querySelector(".topbar-view .heading-marker ~ .title .title-sub")');
        assert.equal(await count(".topbar-view .find-toggle"), 1);
        assert.equal(await count(".topbar-view .files-toggle"), 1);
        await page.evaluate(
            `globalThis.oldBar.find(); globalThis.oldBar.overflow(["ext:made:up"])`,
        );
        assert.equal(
            await read(
                `return JSON.stringify((await import("/store.js")).store.state.sheet == null)`,
            ),
            true,
        );
        await choose("pocket-topbar.button", "ext:bar:search");
        await see('document.querySelector(".topbar-view .own-find")');
        await choose("topbar", "ext:bar:whole");
        await see('document.querySelector(".topbar-view .heading-marker ~ .title .title-sub")');
        await see('document.querySelector(".topbar-view .own-find")');
        assert.equal(await count(".topbar .find-toggle"), 0);
        await clickBar(".own-find");
        await see('(await import("/store.js")).store.state.sheet?.type === "find"');
        await inStore("closeSheet()");
        await choose("pocket-topbar.button", null);
        await see(
            'document.querySelector(".topbar-view .find-toggle") && !document.querySelector(".sheet")',
        );
        assert.equal(
            await count(".title-main, .topbar .find-toggle, .topbar > .navigation-trigger"),
            3,
        );
        await choose("topbar", "ext:bar:bad");
        await see(
            '!document.querySelector(".topbar-view") && document.querySelector(".topbar > .heading-marker ~ .title")',
        );
        assert.ok(await menuInside());
        await choose("topbar", null);
        await choose("pocket-topbar.title", null);
        await see(
            '!document.querySelector(".heading-marker") && document.querySelector(".topbar > .title .title-sub")',
        );
        assert.equal(
            await read(
                'return JSON.stringify(globalThis.editor === document.querySelector(".composer textarea"))',
            ),
            true,
        );
        await page.setViewport(DESKTOP);
    },
);

test(
    "a renamed shipping module reloads in place; missing or disabled modules leave recovery",
    real,
    async () => {
        await open(short, "Fix the login loop");
        const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);
        const child = join(copy, "index.js");
        const code = readFileSync(child, "utf8");
        const rescue =
            '!document.querySelector(".title-sub, .find-toggle") && document.querySelector(".topbar > .title .title-open:enabled")';
        const originalBar =
            '!document.querySelector(".topbar-view") && document.querySelector(".topbar > .find-toggle")';

        assert.equal(app.loader.list().find((entry) => entry.file === "my-bar.ts")?.enabled, false);
        await turn("my-bar.ts", true);
        await see(
            '(await import("/views.js")).viewOptions("topbar").some(view => view.id === "ext:my-bar:bar")',
        );
        await see(originalBar);
        const guests = app.webs
            .clients({ role: "viewer", sessions: [String(short)] })
            .map((entry) => entry.module);

        assert.ok(
            guests.includes("pocket-topbar") &&
                !guests.includes("my-bar") &&
                !guests.includes("bar"),
        );
        await page.evaluate(
            `globalThis.barPocket.topbar({ id: "tail", after: "core:menu", title: "Tail", run() {} })`,
        );
        await see("document.querySelector('.navigation-trigger ~ [data-item=\"ext:bar:tail\"]')");
        await turn("pocket-topbar.ts", false);
        await see(rescue);
        await see('(await import("/store.js")).store.state.barLeft.includes("ext:bar:tail")');
        assert.equal(await count('[data-item="ext:bar:tail"]'), 0);
        assert.ok(await menuInside());
        await choose("topbar", "ext:my-bar:bar");
        await see(
            'document.querySelector(".topbar-view .find-toggle") && document.querySelector(".topbar-view .files-toggle")',
        );
        await page.evaluate(`
        globalThis.keptBox = document.querySelector(".composer textarea");
        keptBox.value = "Keep the unsent text";
        keptBox.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector(".title-open").focus();
    `);
        writeFileSync(child, code.replaceAll("Find in this session", "Find in my copy"));
        await app.loader.reload("my-bar.ts");
        await see(
            'document.querySelector(".topbar-view .find-toggle")?.ariaLabel === "Find in my copy"',
        );
        await see('document.activeElement.matches(".title-open")');
        // A broken revision with no installed provider still leaves a working menu.
        writeFileSync(
            child,
            code.replace("component: Bar", 'component() { throw new Error("bad revision"); }'),
        );
        await app.loader.reload("my-bar.ts");
        await see(rescue);
        assert.ok(await menuInside());
        writeFileSync(child, code.replaceAll("Find in this session", "Find in my copy"));
        await app.loader.reload("my-bar.ts");
        await see(
            'document.querySelector(".topbar-view .find-toggle")?.ariaLabel === "Find in my copy"',
        );
        await turn("my-bar.ts", false);
        await see(rescue);
        await turn("pocket-topbar.ts", true);
        await see(originalBar);
        assert.equal(
            await read(
                'return JSON.stringify((await import("/view-choices.js")).viewChoice("topbar"))',
            ),
            "ext:my-bar:bar",
        );
        await turn("my-bar.ts", true);
        await see(
            'document.querySelector(".topbar-view .find-toggle")?.ariaLabel === "Find in my copy"',
        );
        await choose("topbar", null);
        await see(originalBar);
        await turn("my-bar.ts", false);
        assert.equal(
            await read(
                `return JSON.stringify(keptBox === document.querySelector(".composer textarea") && keptBox.value === "Keep the unsent text")`,
            ),
            true,
        );
        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/s/${short}?noext=1`);
        await see(rescue);
        assert.equal(
            await count(".title-main, .topbar > .topbar-back, .topbar > .navigation-trigger"),
            3,
        );
        assert.equal(
            await read('return JSON.stringify((await import("/views.js")).viewKey("topbar"))'),
            "",
        );
        assert.ok(await menuInside());
        await clickBar(".title-open");
        await see('document.querySelector(".nav-menu .places")');
        await page.evaluate(`(await import("/safe-mode.js")).leaveSafeMode()`);
        await see(originalBar);
        await page.setViewport(DESKTOP);
        // The Files module must also have finished reading the fixture before cleanup removes it.
        await see('document.querySelector(".topbar > .changes-button")');
    },
);
