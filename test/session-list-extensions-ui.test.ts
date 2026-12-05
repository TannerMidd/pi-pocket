// The session list's extension points in a real Chromium (`pocket.sessionChips`, `sessionSearch`, `sessionFilter`, and
// `sessionAction`, with buttons on rows), through a drop-in that uses them all; and Session tags, the built-in module
// that uses them.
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
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const dropIns = join(root, "data", "extensions");

/** Chips, words, a filter, and actions: what each gets and does goes on `globalThis`, for the test to read. */
const LABELS_JS = `export default (pocket) => {
	globalThis.labelsPocket = pocket;
	globalThis.labelsChips = pocket.sessionChips({
		id: "ids",
		chips: (session) => [{ label: "id" + session.id, title: session.title, run: () => (globalThis.chipRan = session.id) }],
	});
	globalThis.labelsWords = pocket.sessionSearch({ id: "words", words: (session) => { globalThis.wordsRead = (globalThis.wordsRead ?? 0) + 1; return ["word" + session.id]; } });
	globalThis.labelsFilter = pocket.sessionFilter({ id: "one", title: "Only one", icon: "grid", run: () => (globalThis.filterRan = true), started: (id) => (globalThis.started = id) });
	pocket.sessionAction({ id: "note", label: "Note", icon: "pin", run: (ids) => (globalThis.noted = [...ids]) });
	globalThis.labelsDictate = pocket.sessionAction({
		id: "dictate",
		label: "Open and dictate",
		icon: "mic",
		row: true,
		run: ([id]) => pocket.openConversation(id, { dictate: true }),
	});
	pocket.sessionAction({ id: "row-2", label: "Second", row: true, run: () => {} });
	pocket.sessionAction({ id: "row-3", label: "Third", row: true, run: () => {} });
};
`;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first: ConversationId;
let second: ConversationId;

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

/** The ids of the rows the sidebar's list shows now: not those of the list a search keeps out of sight. */
const rows = () =>
    inPage<number[]>(
        `return JSON.stringify([...document.querySelectorAll(".sidebar .session-group:not(.kept) .session-row")].map((row) => Number(row.dataset.id)))`,
    );

const chipsOf = (id: ConversationId) =>
    inPage<string[]>(
        `return JSON.stringify([...document.querySelectorAll('.sidebar .session-row[data-id="${id}"] .session-chip')].map((chip) => chip.textContent.trim()))`,
    );

/** The labels of the extensions' buttons on a row. */
const rowButtons = (id: ConversationId) =>
    inPage<string[]>(
        `return JSON.stringify([...document.querySelectorAll('.sidebar .session-row[data-id="${id}"] [data-part="session-action"]')].map((button) => button.getAttribute("aria-label")))`,
    );

/** How much the first of a row's extension buttons shows: 0 while hidden, 1 once shown. */
const rowButtonShows = (id: ConversationId) =>
    inPage<number>(
        `return JSON.stringify(Number(getComputedStyle(document.querySelector('.sidebar .session-row[data-id="${id}"] [data-part="session-action"]')).opacity))`,
    );

const value = <T>(name: string) => inPage<T>(`return JSON.stringify(globalThis.${name} ?? null)`);

/** Type into the sidebar's search as a person does. */
const search = (text: string) =>
    inPage(`
        const input = document.querySelector(".sidebar .search input");
        input.value = ${JSON.stringify(text)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return "null";
    `);

/** Ctrl/⌘+click rows, which selects them. */
const select = (ids: ConversationId[]) =>
    inPage(`
        for (const id of ${JSON.stringify(ids)}) {
            const button = document.querySelector('.sidebar .session-row[data-id="' + id + '"] .session');
            const box = button.getBoundingClientRect();
            const at = { bubbles: true, cancelable: true, ctrlKey: true, button: 0, buttons: 1, pointerType: "mouse", isPrimary: true, clientX: box.x + 30, clientY: box.y + 10, detail: 1 };
            button.dispatchEvent(new PointerEvent("pointerdown", at));
            window.dispatchEvent(new PointerEvent("pointerup", at));
            button.dispatchEvent(new MouseEvent("click", at));
        }
        return "null";
    `);

before(async () => {
    if (chromium === undefined) {
        return;
    }

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(
        join(dropIns, "labels.ts"),
        `/** Labels: chips, words, a filter, and an action on sessions. */\nexport default (_host, web) => { web.client("labels.js", { access: "view" }); };\n`,
    );
    writeFileSync(join(dropIns, "labels.js"), LABELS_JS);
    app = await openApp(scriptedModel());
    first = await newSession(app);
    second = await newSession(app);
    await app.setExtensionEnabled(owner(app), "labels.ts", true);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "session-list-ui-")),
        load: async () => undefined,
        save: () => {},
        // A mouse, whatever this machine has: rows draw their buttons only where a pointer can hover.
        args: [
            "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
        ],
    });
    page = await browsers.open(1);
    await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(async () => (await chipsOf(first)).length > 0, "the labels' chips");
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "chips show under each row's title, and a chip with run is a button of its own",
    real,
    async () => {
        assert.deepEqual(await chipsOf(first), [`id${first}`]);
        assert.deepEqual(await chipsOf(second), [`id${second}`]);
        await page.click({ selector: `.sidebar .session-row[data-id="${second}"] .session-chip` });
        await until(async () => (await value<number>("chipRan")) === second, "the chip's run");
        assert.equal(
            await inPage<string>(`return JSON.stringify(location.pathname)`),
            "/",
            "a chip's tap does not open the session",
        );
    },
);

test("an actionable chip joins the keyboard focus order and Enter runs it", real, async () => {
    await inPage(
        `document.querySelector('.sidebar .session-row[data-id="${first}"] .session').focus(); return "null"`,
    );
    await page.press("Tab");
    assert.equal(
        await inPage<boolean>(
            `return JSON.stringify(document.activeElement.matches('.session-chip'))`,
        ),
        true,
    );
    await page.press("Enter");
    await until(
        async () => (await value<number>("chipRan")) === first,
        "the chip's keyboard action",
    );
});

test("extension words are reused while typing and refreshed on update", real, async () => {
    await search("word");
    await until(async () => (await value<number>("wordsRead")) > 0, "the initial words");
    const before = await value<number>("wordsRead");

    for (const query of ["w", "wo", "wor", ""]) {
        await search(query);
    }

    assert.equal(await value<number>("wordsRead"), before);
    await inPage(`
        const { sessionWords } = await import('/extension-ui.js');
        const { store } = await import('/store.js');
        const session = store.state.sessions[0];
        sessionWords(session);
        sessionWords({ ...session, updatedAt: session.updatedAt + 1 });
        return "null";
    `);
    assert.equal(
        await value<number>("wordsRead"),
        before + 1,
        "a new session version gets new words",
    );
    await inPage(
        `globalThis.labelsWords.update({ words: (session) => ["newword" + session.id] }); return "null"`,
    );
    await search(`newword${second}`);
    await until(async () => (await rows()).join() === String(second), "updated words");
    await search("");
    await inPage(
        `globalThis.labelsWords.update({ words: (session) => ["word" + session.id] }); return "null"`,
    );
    await search(`word${second}`);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector('.sidebar .session-hit')?.textContent.trim() === 'word${second}')`,
            ),
        "the original words restored",
    );
    await search("");
});

test(
    "a search keeps the list's own rows, and its end shows the same ones again",
    real,
    async () => {
        const id = await inPage<string>(
            `window.keptRow = document.querySelector(".sidebar .session-row"); return JSON.stringify(window.keptRow.dataset.id)`,
        );

        await search(`word${second}`);
        await until(async () => (await rows()).join() === String(second), "the match");
        await search("");
        await until(async () => (await rows()).includes(Number(id)), "the list again");
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.sidebar .session-row[data-id="${id}"]') === window.keptRow)`,
            ),
            true,
            "the same row, not one made again",
        );
    },
);

test("a browser without content-visibility does not show the kept groups", real, async () => {
    // Chromium has it: the fallback is checked as the page's stylesheet has it.
    const fallback = await inPage<string>(`
        const all = (rules) => [...rules].flatMap((rule) => [rule, ...all(rule.cssRules ?? rule.styleSheet?.cssRules ?? [])]);
        const rule = all([...document.styleSheets].flatMap((sheet) => [...sheet.cssRules])).find(
            (each) => each.conditionText === "not (content-visibility: hidden)");
        return JSON.stringify(rule?.cssRules[0].cssText);
    `);

    assert.equal(fallback, ".session-group.kept { display: none; }");
});

test("the search and the launcher find a session by an extension's words", real, async () => {
    await search(`word${second}`);
    await until(async () => (await rows()).join() === String(second), "only the second session");
    assert.equal(
        await inPage<string>(
            `return JSON.stringify(document.querySelector(".sidebar .session-hit")?.textContent.trim())`,
        ),
        `word${second}`,
        "the row says which word matched",
    );
    await search("");

    await inPage(`(await import("/store.js")).store.set({ launcher: true }); return "null"`);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(document.querySelector(".launcher input") !== null)`,
            ),
        "the launcher",
    );
    await inPage(`
        const input = document.querySelector(".launcher input");
        input.value = "word${first}";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return "null";
    `);
    await until(
        async () =>
            (
                await inPage<string>(
                    `return JSON.stringify(document.querySelector(".launcher [role=listbox]")?.textContent ?? "")`,
                )
            ).includes(`word${first}`),
        "the session, with the word that matched",
    );
    await inPage(`(await import("/store.js")).store.set({ launcher: false }); return "null"`);
    // A click soon after a layer closed is let go (back.js): wait it out.
    await new Promise((resolve) => setTimeout(resolve, 600));
});

test(
    "a filter's button does its one thing, and while its match is set the list keeps only what it keeps",
    real,
    async () => {
        const button = '.sidebar [data-part="session-filter"]';

        await page.click({ selector: button });
        await until(async () => (await value<boolean>("filterRan")) === true, "the filter's run");
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector('${button}').getAttribute("data-state"))`,
            ),
            "off",
        );

        await inPage(
            `globalThis.labelsFilter.update({ match: (session) => session.id === ${first}, badge: 1 }); return "null"`,
        );
        await until(async () => (await rows()).join() === String(first), "only the first session");
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector('${button}').getAttribute("data-state"))`,
            ),
            "on",
        );

        await inPage(`globalThis.labelsFilter.update({ match: () => false }); return "null"`);
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector(".sidebar .sessions-empty")?.textContent.trim() ?? "")`,
                )) === "No sessions match the filters.",
            "the empty list's words",
        );

        await inPage(`globalThis.labelsFilter.update({ match: null, badge: null }); return "null"`);
        await until(async () => (await rows()).length === 2, "both sessions again");
    },
);

test(
    "an action on sessions shows in the selection bar, and gets the selected sessions",
    real,
    async () => {
        await select([first, second]);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".sidebar .select-bar")?.textContent.includes("Note") ?? false)`,
                ),
            "the action in the bar",
        );
        await inPage(
            `[...document.querySelectorAll(".sidebar .select-bar .button")].find((each) => each.textContent.trim() === "Note").click(); return "null"`,
        );
        await until(
            async () => ((await value<number[]>("noted")) ?? []).length === 2,
            "the action's run",
        );
        assert.deepEqual(((await value<number[]>("noted")) ?? []).sort(), [first, second].sort());
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".sidebar .select-bar") !== null)`,
            ),
            false,
            "the selection ends",
        );
    },
);

test(
    "an action with an icon draws no button on rows; it is in the row's menu and in a long press's sheet",
    real,
    async () => {
        await inPage(`globalThis.noted = null; return "null"`);
        const row = `.sidebar .session-row[data-id="${first}"]`;

        assert.deepEqual(
            await rowButtons(first),
            ["Open and dictate", "Second"],
            "no button on the row for an action without row",
        );
        // A right-click: the menu has the action, and choosing it runs it on that row.
        await inPage(
            `const button = document.querySelector(${JSON.stringify(`${row} > .session`)});
            button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 60, clientY: 60 }));
            return "null"`,
        );
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify([...document.querySelectorAll('[data-part="session-menu"] [role="menuitem"]')].some((each) => each.firstElementChild.textContent.trim() === "Note"))`,
                ),
            "the action in the row's menu",
        );
        await inPage(
            `[...document.querySelectorAll('[data-part="session-menu"] [role="menuitem"]')].find((each) => each.firstElementChild.textContent.trim() === "Note").click(); return "null"`,
        );
        await until(
            async () => ((await value<number[]>("noted")) ?? []).join() === String(first),
            "the action on that row",
        );
        // The sheet a long press opens lists it too.
        await inPage(
            `const { store } = await import("/store.js"); store.set({ sheet: { type: "session", id: ${first} } }); return "null"`,
        );
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify([...document.querySelectorAll(".sheet-host:not(.leaving) .list-item")].some((each) => each.firstElementChild.textContent.trim() === "Note"))`,
                ),
            "the action in the sheet",
        );
        await inPage(
            `const { closeSheet } = await import("/store.js"); closeSheet(); return "null"`,
        );
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".sheet-host") === null)`,
                ),
            "the sheet closed",
        );
        // A click soon after a layer closed is let go (back.js): wait it out.
        await new Promise((resolve) => setTimeout(resolve, 600));
    },
);

test(
    "an action with row is a button on each row, shown on hover and keyboard focus, the first 2 only",
    real,
    async () => {
        const row = `.sidebar .session-row[data-id="${second}"]`;

        await page.navigate(`${base}/`);
        await until(async () => (await rowButtons(second)).length === 2, "the row's buttons");
        assert.deepEqual(await rowButtons(second), ["Open and dictate", "Second"]);
        await page.hover({ selector: `.sidebar .session-row[data-id="${first}"] > .session` });
        await until(async () => (await rowButtonShows(second)) === 0, "hidden on another row");
        await page.hover({ selector: `${row} > .session` });
        await until(async () => (await rowButtonShows(second)) === 1, "shown on hover");
        const room = await inPage<{ title: number; button: number }>(
            `const row = document.querySelector(${JSON.stringify(row)});
            return JSON.stringify({
                title: row.querySelector(".session-title").getBoundingClientRect().right,
                button: row.querySelector('[data-part="session-actions"]').getBoundingClientRect().left,
            })`,
        );

        assert.ok(room.title <= room.button, "the title ends before the buttons");
        // Keyboard: Tab from the row passes its chip, then reaches its first button, which shows.
        await page.hover({ selector: ".sidebar .search input" });
        await inPage(
            `document.querySelector(${JSON.stringify(`${row} > .session`)}).focus(); return "null"`,
        );
        await page.press("Tab");
        await page.press("Tab");
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.activeElement.getAttribute("aria-label"))`,
            ),
            "Open and dictate",
        );
        await until(async () => (await rowButtonShows(second)) === 1, "shown on focus");
    },
);

test(
    "a row button that opens its session with dictate starts dictation in that session's box",
    real,
    async () => {
        await inPage(`window.heard = [];
            globalThis.SpeechRecognition = class {
                constructor() { window.heard.push(this); }
                start() { this.started = true; }
                stop() { this.started = false; this.onend?.(); }
                abort() { this.started = false; this.onend?.(); }
            };
            return "null"`);
        // The button from the keyboard: Enter on it, as a person does.
        await page.hover({ selector: `.sidebar .session-row[data-id="${second}"] > .session` });
        await inPage(
            `document.querySelector('.sidebar .session-row[data-id="${second}"] [data-part="session-action"]').focus(); return "null"`,
        );
        await page.press("Enter");
        await until(
            async () =>
                (await inPage<string>(`return JSON.stringify(location.pathname)`)) ===
                `/s/${second}`,
            "the session open",
        );
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(window.heard.length === 1 && window.heard[0].started === true)`,
                ),
            "dictation started",
        );
        await inPage(
            `window.heard[0].onresult({ results: [{ 0: { transcript: "hello there" }, isFinal: true }] }); return "null"`,
        );
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector('[data-part="composer"] textarea').value)`,
            ),
            "Hello there",
        );
        // With the session open already, it starts in the box at once, and not twice.
        await inPage(
            `(await import("/voice.js")).toggleDictation(); (await import("/voice.js")).dictateInSession(${second}); return "null"`,
        );
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(window.heard.length === 2 && window.heard[1].started === true)`,
                ),
            "dictation started again",
        );
        await inPage(`(await import("/voice.js")).toggleDictation(); return "null"`);
        // Gone elsewhere before the box showed: coming back later does not start the mic by itself.
        await inPage(`const { navigate } = await import("/store.js");
            globalThis.labelsPocket.openConversation(${first}, { dictate: true });
            navigate(null);
            return "null"`);
        await until(
            async () => (await inPage<string>(`return JSON.stringify(location.pathname)`)) === "/",
            "back on the list",
        );
        await inPage(`(await import("/store.js")).navigate(${first}); return "null"`);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[data-part="composer"] textarea') !== null && location.pathname === "/s/${first}")`,
                ),
            "the first session's box",
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(await inPage<number>(`return JSON.stringify(window.heard.length)`), 2);
        // A browser that cannot dictate says so, and opens nothing it was not asked to.
        await inPage(`delete globalThis.SpeechRecognition; delete globalThis.webkitSpeechRecognition;
            (await import("/voice.js")).dictateInSession(${first});
            return "null"`);
        await until(
            async () =>
                (
                    await inPage<string>(
                        `return JSON.stringify(document.querySelector(".notice")?.textContent ?? "")`,
                    )
                ).includes("Dictation is not available"),
            "the notice",
        );
        await page.navigate(`${base}/`);
        await until(async () => (await rows()).length === 2, "the list again");
    },
);

test(
    "New in the list, while a filter is on, gives the new session to the filter's started",
    real,
    async () => {
        await inPage(`globalThis.labelsFilter.update({ match: () => true }); return "null"`);
        await page.click({ selector: ".sidebar .new-button" });
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify([...document.querySelectorAll(".sheet button")].some((each) => each.textContent.trim() === "Open"))`,
                ),
            "the folder picker",
        );
        // A click soon after a layer opened is let go (back.js): wait it out.
        await new Promise((resolve) => setTimeout(resolve, 600));
        await page.click({ label: "Open" });
        await until(
            async () => typeof (await value<number>("started")) === "number",
            "the filter's started",
        );

        const started = await value<number>("started");

        assert.equal(
            await inPage<string>(`return JSON.stringify(location.pathname)`),
            `/s/${started}`,
        );
        await inPage(`globalThis.labelsFilter.update({ match: null }); return "null"`);
        await page.navigate(`${base}/`);
        await until(async () => (await rows()).length === 3, "the three sessions");
    },
);

test("async session readers report a module error without hiding the list", real, async () => {
    for (const [handle, field] of [
        ["labelsChips", "chips"],
        ["labelsFilter", "match"],
        ["labelsWords", "words"],
    ]) {
        await inPage(
            `globalThis.${handle}.update({ ${field}: async () => { throw new Error("async reader"); } }); return "null"`,
        );

        if (field === "words") {
            await search("word");
        }

        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify((await import("/extension-ui.js")).browserModuleState("labels")?.status === "failed")`,
                ),
            "the async reader's module stopped",
        );
        await search("");
        await until(async () => (await rows()).length === 3, "a bad reader does not hide sessions");
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.body.textContent.includes("must return its value directly, not a promise"))`,
            ),
            true,
        );
        await page.navigate(`${base}/`);
        await until(async () => (await chipsOf(first)).length > 0, "the module loaded again");
    }
});

test("chips wrap onto more lines, and the row's button takes them all in", real, async () => {
    // Ten chips, the most a module shows, and one too wide for a line, which its "…" cuts.
    await inPage(
        `globalThis.labelsChips.update({ chips: () => ["W".repeat(40), ...Array.from({ length: 9 }, (_, i) => ({ label: "chip-" + i }))].map((chip) => typeof chip === "string" ? { label: chip } : chip) }); return "null"`,
    );
    await until(async () => (await chipsOf(first)).length === 10, "ten chips");
    const shown = await inPage<{
        lines: number;
        inside: boolean;
        covered: boolean;
        cut: boolean;
        title: number;
        one: number;
    }>(
        `const row = document.querySelector('.sidebar .session-row[data-id="${first}"]');
        const box = row.getBoundingClientRect();
        const button = row.querySelector(".session").getBoundingClientRect();
        const chips = [...row.querySelectorAll(".session-chip")];
        const rects = chips.map((chip) => chip.getBoundingClientRect());
        return JSON.stringify({
            lines: new Set(rects.map((rect) => Math.round(rect.top))).size,
            inside: rects.every((rect) => rect.left >= box.left && rect.right <= box.right && rect.top >= box.top && rect.bottom <= box.bottom),
            covered: rects.every((rect) => rect.top >= button.top && rect.bottom <= button.bottom),
            cut: chips[0].firstElementChild.scrollWidth > chips[0].firstElementChild.clientWidth,
            title: row.querySelector(".session-title").getBoundingClientRect().bottom,
            one: rects[0].top,
        })`,
    );

    assert.ok(shown.lines >= 2, "the chips wrap");
    assert.equal(shown.inside, true, "the row shows every chip whole");
    assert.equal(shown.covered, true, "the button's fill and click take the chips' lines");
    assert.equal(shown.cut, true, "a chip wider than its line is cut with an ellipsis");
    assert.ok(shown.one >= shown.title - 4, "the chips start under the title");
    // A family's count (the second session linked to the first) reaches down past the title's line: the first line of
    // chips, which the wide chip fills, is over it.
    const over = await inPage<string>(
        `const { store } = await import("/store.js");
        store.set({ sessions: store.state.sessions.map((each) => each.id === ${second} ? { ...each, linkedFrom: { id: ${first} } } : each) });
        await new Promise((resolve) => setTimeout(resolve, 300));
        const row = document.querySelector('.sidebar .session-row[data-id="${first}"]');
        const fold = row.querySelector(".session-fold")?.getBoundingClientRect();
        const chip = row.querySelector(".session-chip");
        const rect = chip.getBoundingClientRect();
        if (fold === undefined || rect.right <= fold.left || rect.top >= fold.bottom) {
            return JSON.stringify("no overlap");
        }
        const hit = document.elementFromPoint(fold.left + 2, rect.top + rect.height / 2);
        return JSON.stringify(hit?.closest(".session-chip") === chip ? "chip" : hit?.className ?? "nothing");`,
    );

    // A click beside the chips, on the last line, opens the session, as the row does: the row's buttons, which show as the
    // mouse comes over it, take only the title's line.
    const beside = await inPage<{ x: number; y: number; on: boolean }>(
        `const row = document.querySelector('.sidebar .session-row[data-id="${first}"]');
        const last = [...row.querySelectorAll(".session-chip")].at(-1).getBoundingClientRect();
        const x = (last.right + row.getBoundingClientRect().right - 10) / 2;
        const y = last.top + last.height / 2;
        return JSON.stringify({ x, y, on: x > last.right + 4 && document.elementFromPoint(x, y)?.closest(".session") === row.querySelector(".session") })`,
    );

    assert.equal(beside.on, true, "the button is beside the chips");
    await page.click({ x: beside.x, y: beside.y });
    await until(
        async () =>
            (await inPage<string>(`return JSON.stringify(location.pathname)`)) === `/s/${first}`,
        "the session open",
    );
    // The page loads again, and the module with it: its first chips, and the sessions as the server has them.
    await page.navigate(`${base}/`);
    await until(async () => (await chipsOf(first)).join() === `id${first}`, "the list again");
    assert.equal(over, "chip");
});

test("chips past the limit show as a +N chip that names them", real, async () => {
    await inPage(
        `globalThis.labelsChips.update({ chips: () => Array.from({ length: 12 }, (_, i) => ({ label: "t" + i })) }); return "null"`,
    );
    await until(async () => (await chipsOf(first)).length === 11, "ten chips and a count");
    assert.deepEqual(await chipsOf(first), [
        "t0",
        "t1",
        "t2",
        "t3",
        "t4",
        "t5",
        "t6",
        "t7",
        "t8",
        "t9",
        "+2",
    ]);
    const more = await inPage<{
        title: string;
        pointerEvents: string;
        userSelect: string;
        fits: boolean;
    }>(
        `const row = document.querySelector('.sidebar .session-row[data-id="${first}"]');
        const chip = row.querySelector('.session-chip.more');
        const style = getComputedStyle(chip);
        return JSON.stringify({
            title: chip.title,
            pointerEvents: style.pointerEvents,
            userSelect: style.userSelect,
            fits: chip.getBoundingClientRect().right <= row.getBoundingClientRect().right,
        })`,
    );

    assert.equal(more.title, "t10, t11");
    assert.equal(more.pointerEvents, "auto");
    assert.equal(more.userSelect, "none");
    assert.equal(more.fits, true);
    await page.click({ selector: `.sidebar .session-row[data-id="${first}"] .session-chip.more` });
    await until(
        async () =>
            (
                await inPage<string>(
                    `return JSON.stringify(document.querySelector(".notice")?.textContent ?? "")`,
                )
            ).includes("t10, t11"),
        "tapping +N shows the hidden chip names",
    );
    await inPage(
        `globalThis.labelsChips.update({ chips: (session) => [{ label: "id" + session.id, run: () => (globalThis.chipRan = session.id) }] }); return "null"`,
    );
    await until(
        async () => (await chipsOf(first)).join() === `id${first}`,
        "the first chips again",
    );
});

test("chips that throw stop their module, and the list draws without them", real, async () => {
    await inPage(
        `globalThis.labelsChips.update({ chips: () => { throw new Error("boom"); } }); return "null"`,
    );
    await until(async () => (await chipsOf(first)).length === 0, "no chips");
    await until(
        async () =>
            (
                await inPage<{ status: string } | null>(
                    `return JSON.stringify((await import("/extension-ui.js")).browserModuleState("labels") ?? null)`,
                )
            )?.status === "failed",
        "the module stopped",
    );
    assert.equal((await rows()).length, 3, "the list still shows every session");
});

test(
    "Session tags: tags show as chips, and a tap on one filters the list by it",
    real,
    async () => {
        await app.setExtensionEnabled(owner(app), "labels.ts", false);
        await app.setExtensionEnabled(owner(app), "session-tags.ts", true);
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.sidebar [data-part="session-filter"]') !== null)`,
                ),
            "the tag filter",
        );

        const tagged = await inPage<number>(`
        const answer = await fetch("/api/x/session-tags/tags", {
            method: "POST",
            headers: { "content-type": "application/json", "x-pocket": "1" },
            body: JSON.stringify({ ids: [${first}], add: ["Review"] }),
        });
        return JSON.stringify(answer.status);
    `);

        assert.equal(tagged, 200);
        await until(async () => (await chipsOf(first)).join() === "review", "the tag on its row");
        assert.deepEqual(await chipsOf(second), []);
        await page.click({ selector: `.sidebar .session-row[data-id="${first}"] .session-chip` });
        await until(async () => (await rows()).join() === String(first), "only the tagged session");
        await inPage(`sessionStorage.removeItem("pocket.session-tags.filter"); return "null"`);
    },
);

test(
    "Session tags: ten tags all show on the row, and the open session's top bar edits them",
    real,
    async () => {
        // With the one it has, ten: the most a session can have.
        const names = Array.from({ length: 9 }, (_, i) => `tag-${i}`);
        const tagged = await inPage<number>(`
        const answer = await fetch("/api/x/session-tags/tags", {
            method: "POST",
            headers: { "content-type": "application/json", "x-pocket": "1" },
            body: JSON.stringify({ ids: [${first}], add: ${JSON.stringify(names)} }),
        });
        return JSON.stringify(answer.status);
    `);

        assert.equal(tagged, 200);
        // The page again, without the filter the test before turned on.
        await page.navigate(`${base}/s/${first}`);
        await until(async () => (await chipsOf(first)).length === 10, "every tag on its row");
        assert.deepEqual(await chipsOf(first), ["review", ...names].sort());

        const button = '.topbar [aria-label="Edit tags"]';

        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.querySelector('${button}') !== null)`,
                ),
            "the top bar's Edit tags",
        );
        await page.click({ selector: button });
        await until(
            async () =>
                (
                    await inPage<string[]>(
                        `return JSON.stringify([...document.querySelectorAll(".sheet-host:not(.leaving) .tags-chip > span:first-child")].map((each) => each.textContent.trim()))`,
                    )
                ).length === 10,
            "the open session's tags in the sheet",
        );
    },
);

test("Session tags: a viewer sees the tags, and no Edit tags in the top bar", real, async () => {
    const { token } = app.config.addUser("Vee", "viewer");
    // A browser of their own: this one is signed in as the owner.
    const theirs = new Browsers({
        dataDir: mkdtempSync(join(root, "session-list-viewer-")),
        load: async () => undefined,
        save: () => {},
    });
    const viewer = await theirs.open(1);
    const read = async <T>(script: string) => JSON.parse(await viewer.evaluate(script)) as T;

    try {
        await viewer.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });
        await viewer.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
        await viewer.navigate(`${base}/s/${first}`);
        await until(
            async () =>
                (await read<number>(
                    `return JSON.stringify(document.querySelectorAll('.sidebar .session-row[data-id="${first}"] .session-chip').length)`,
                )) === 10,
            "the tags on the row, as a viewer",
        );
        assert.equal(
            await read<string>(
                `return JSON.stringify((await import("/store.js")).store.state.me?.role)`,
            ),
            "viewer",
        );
        // The module is in and has drawn (its filter is beside the search), the top bar is there, and it has no Edit tags.
        assert.equal(
            await read<boolean>(
                `return JSON.stringify(document.querySelector('.sidebar [data-part="session-filter"]') !== null && document.querySelector(".topbar") !== null)`,
            ),
            true,
        );
        assert.equal(
            await read<boolean>(
                `return JSON.stringify(document.querySelector('.topbar [aria-label="Edit tags"]') !== null)`,
            ),
            false,
        );
    } finally {
        await theirs.closeAll({ final: true });
    }
});
