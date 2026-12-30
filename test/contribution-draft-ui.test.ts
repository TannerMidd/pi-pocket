/**
 * Unsaved words in what 3 independent modules add to a step, while new versions of them come. Each draws on 2 steps, for
 * the owner and a guest, each in a window of their own. Amber and birch keep a draft (`draftVersion`). Cedar did not ask
 * for one, and gets none.
 */
import { cleanUp, newSession, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { Connection } from "../src/server/browser/cdp.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { appendTurns, assistantTurn, toolResultTurn, userTurn } from "./recall-helpers.ts";

const folder = join(root, "data", "extensions");
const names = ["amber", "birch", "cedar"];
const calls = ["r1", "r2"];

/** The line to the browser of the tab used last: `BrowserPage` has no input method. */
let line: ((method: string, params: Record<string, unknown>) => Promise<unknown>) | undefined;
const { send } = Connection.prototype;

Connection.prototype.send = function (method, params, session, timeoutMs) {
    if (session !== undefined) {
        line = (name, values) => send.call(this, name, values, session);
    }

    return send.call(this, method, params, session, timeoutMs);
};

/** The words that a mount fetches 1 time say which version of the server answers. */
const server = (name: string, version: string) =>
    `export default (_, web) => {
    web.client("${name}.js", { access: "view" });
    web.route("GET", "label", () => ({ label: "${version}" }), { access: "view" });
};`;

const client = (name: string, { setup = "", draw = "", shape = "1" } = {}) =>
    `export default async function setup(pocket) {
    const { h, useEffect, useRef, useState } = pocket;
    ${setup}
    function Note({ useDraft = (_, initial) => useState(initial), ...props }) {
        ${draw}
        const ref = useRef(null);
        const [note, change] = useDraft("note", "", ref);
        const [label, show] = useState("");
        useEffect(() => void pocket.api("label").then((row) => show(row.label)), []);
        return h("input", { ref, class: "${name}", "aria-label": "${name} note", "data-label": label, value: note,
            onInput: (e) => change(e.currentTarget.value) });
    }
    pocket.contribute("pocket-transcript.step-extra", {
        id: "note", title: "${name}", key: "read",${name === "cedar" ? "" : ` draftVersion: "${shape}",`}
        component: (props) => {
            (window.asked ??= {}).${name} = "useDraft" in props;
            return h(Note, props);
        },
    });
    ${
        name === "cedar"
            ? `pocket.page({ id: "others", title: "Others", component: () => {
        const amber = pocket.usePoint("pocket-transcript.step-extra").find((each) => each.module === "amber");
        return h("div", { id: "others" }, h(amber.Component, { model: {} }));
    } });
    window.others = () => pocket.openPage("others");
    window.go = (id) => pocket.openConversation(id);`
            : ""
    }
}`;

const saveServer = (name: string, version: string) =>
    writeFileSync(join(folder, `${name}.ts`), server(name, version));
const saveClient = (name: string, options = {}) =>
    writeFileSync(join(folder, `${name}.js`), client(name, options));

const read = async (tab: BrowserPage, value: string) =>
    JSON.parse(await tab.evaluate(`return JSON.stringify(${value})`));
const see = (tab: BrowserPage, value: string) =>
    until(async () => read(tab, `Boolean(${value})`), value, 15_000);
const at = (call: string, name: string) => `[data-call-id="${call}"] .${name}`;
const labels = (tab: BrowserPage, version: string) =>
    see(
        tab,
        `(() => { const all = [...document.querySelectorAll('.step-extras input')];
        return all.length === 6 && all.every((each) => each.dataset.label === '${version}'); })()`,
    );

/** The notes that show, then the field with the focus and its selection. */
const words = (tab: BrowserPage) =>
    read(
        tab,
        `(() => { const at = document.activeElement;
        return { notes: [...document.querySelectorAll('.step-extras input')].map((each) =>
            [each.closest('.step').dataset.callId, each.className, each.value].join(':')),
        on: at.matches('.step-extras input') ? [at.closest('.step').dataset.callId, at.className,
            at.selectionStart, at.selectionEnd, at.selectionDirection] : at.tagName }; })()`,
    );

const unfold = (tab: BrowserPage) =>
    tab.evaluate(
        `for (const b of document.querySelectorAll('.activity-head[aria-expanded="false"]')) b.click()`,
    );

/** Type in each field, then select backward in one of them: from 5 to 1. */
async function write(tab: BrowserPage, who: string, last: [string, string]) {
    for (const call of calls) {
        for (const name of names) {
            await tab.click({ selector: at(call, name) });
            await tab.press("End");
            await tab.type(undefined, `${who} ${name} ${call}`);
            assert.equal(
                await read(tab, `document.querySelector('${at(call, name)}').value`),
                `${who} ${name} ${call}`,
            );
        }
    }

    await tab.click({ selector: at(...last) });
    await tab.press("Home");

    for (let i = 0; i < 5; i++) {
        await tab.press("ArrowRight");
    }

    for (let i = 0; i < 4; i++) {
        await tab.press("Shift+ArrowLeft");
    }

    const before = await words(tab);

    assert.deepEqual(before, {
        notes: calls.flatMap((call) =>
            names.map((name) => `${call}:${name}:${who} ${name} ${call}`),
        ),
        on: [...last, 1, 5, "backward"],
    });

    return before;
}

/** What a new version leaves of `before`: cedar's words were its own. */
const kept = ({ notes, on }: { notes: string[]; on: unknown }) => ({
    notes: notes.map((note) => (note.includes(":cedar:") ? note.replace(/[^:]*$/, "") : note)),
    on,
});

async function start(t: TestContext) {
    mkdirSync(folder, { recursive: true });

    for (const name of names) {
        saveServer(name, "one");
        saveClient(name);
    }

    const got = await screenBrowser(t, scriptedModel());
    const { app, id, base } = got;

    for (const name of names) {
        await app.setExtensionEnabled(owner(app), `${name}.ts`, true);
    }

    await appendTurns(app, id, [
        userTurn("Check"),
        ...calls.flatMap((call) => [
            assistantTurn([
                { type: "toolCall", name: "read", id: call, arguments: { path: `${call}.txt` } },
            ]),
            toolResultTurn(call, "read", "ready"),
        ]),
        assistantTurn("Ready"),
    ]);

    const show = async (tab: BrowserPage, token: string) => {
        await tab.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);
        await see(tab, `document.querySelector('.activity-head')`);
        await unfold(tab);
        await labels(tab, "one");
    };

    return { ...got, show };
}

after(cleanUp);

test("notes on 2 steps go on through new versions of their modules, for each person", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const { app, page, browsers, show } = await start(t);
    const guest = await browsers.open(2, { viewport: VIEWPORTS.mobile });

    await show(page, app.config.ownerToken);
    await show(guest, app.config.addUser("Guest", "guest").token);

    const people = [
        { tab: page, before: await write(page, "owner", ["r1", "amber"]) },
        { tab: guest, before: await write(guest, "guest", ["r2", "birch"]) },
    ];

    // The server parts change, then change back. The browser files do not.
    for (const version of ["two", "one"]) {
        for (const { tab } of people) {
            await tab.evaluate(`window.rows = [...document.querySelectorAll('.step')];
                window.fields = [...document.querySelectorAll('.step-extras input')];`);
        }

        for (const name of names) {
            saveServer(name, version);
        }

        for (const { tab, before } of people) {
            await labels(tab, version);
            // The fields are new ones, in the same rows of the app.
            assert.deepEqual(
                await read(
                    tab,
                    `[rows.every((row) => row.isConnected), fields.some((field) => field.isConnected)]`,
                ),
                [true, false],
            );
            assert.deepEqual(await words(tab), kept(before), version);
        }
    }

    // Only the module that asked has the hook, and only where the app draws it.
    assert.deepEqual(await read(page, "asked"), { amber: true, birch: true, cedar: false });

    // A setup that takes its time: nothing to draw, then the same words and selection.
    const gone = `!document.querySelector('.amber') && document.querySelectorAll('.birch').length === 2`;

    await page.evaluate(`window.gate = new Promise((resolve) => { window.release = resolve; })`);
    saveClient("amber", { setup: "await window.gate;" });
    await see(page, gone);
    await page.evaluate("release()");
    await labels(page, "one");
    assert.deepEqual(await words(page), kept(people[0]!.before), "slow setup");

    // The person went to the message box while there was nothing to draw: the focus is theirs.
    await page.evaluate(`window.gate = new Promise((resolve) => { window.release = resolve; })`);
    saveClient("amber", { setup: "await window.gate; // again" });
    await see(page, gone);
    await page.click({ selector: ".composer textarea" });
    await page.evaluate("release()");
    await labels(page, "one");
    assert.deepEqual(await words(page), { ...kept(people[0]!.before), on: "TEXTAREA" });

    // A new version waits for the end of a word of an input method. The neighbor does not.
    await page.click({ selector: at("r2", "amber") });
    await page.press("End");
    await page.evaluate(`window.old = document.querySelector('${at("r2", "amber")}')`);
    await line!("Input.imeSetComposition", { text: "か", selectionStart: 1, selectionEnd: 1 });
    saveServer("amber", "two");
    saveServer("birch", "two");
    await see(
        page,
        `[...document.querySelectorAll('.birch')].every((each) => each.dataset.label === 'two') &&
        document.querySelector('${at("r1", "amber")}').dataset.label === 'two'`,
    );
    assert.equal(await read(page, "old.isConnected && document.activeElement === old"), true);
    await line!("Input.insertText", { text: "か" });
    await see(page, `document.querySelector('${at("r2", "amber")}')?.dataset.label === 'two'`);
    assert.deepEqual(
        await read(
            page,
            `[old.isConnected, document.activeElement.value, document.activeElement.selectionStart]`,
        ),
        [false, "owner amber r2か", 15],
    );
});

test("a draft in a step ends with its place, its person, its shape and its module", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const { app, id, page, show } = await start(t);
    const next = await newSession(app);
    const field = (name: string) => `document.querySelector('${at("r1", name)}')`;
    let turn = 0;

    /** New words of amber and birch in the first step. */
    const fresh = async () => {
        turn++;

        for (const name of ["amber", "birch"]) {
            // Just after another screen goes, the app takes a press on any field for one that was meant for that screen.
            await until(async () => {
                await page.click({ selector: at("r1", name) });

                return read(page, `document.activeElement === ${field(name)}`);
            }, `${name} takes the focus`);
            await page.type(undefined, `${name} ${turn}`);
            await see(page, `${field(name)}.value === '${name} ${turn}'`);
        }
    };

    /** Which of the 2 still has its words. */
    const has = async (amber: boolean, birch: boolean, step: string) =>
        assert.deepEqual(
            await read(page, `[${field("amber")}.value, ${field("birch")}.value]`),
            [amber ? `amber ${turn}` : "", birch ? `birch ${turn}` : ""],
            step,
        );

    /** Save amber, and wait for that version. */
    const replace = async (options?: Parameters<typeof client>[1]) => {
        await page.evaluate(`window.old = ${field("amber")}`);
        saveClient("amber", options);
        await see(page, "!old?.isConnected");
    };

    await show(page, app.config.ownerToken);

    // The detail of a step folds beside what modules add: that stays in its place.
    await fresh();
    await page.click({ selector: '[data-call-id="r1"] .step-head' });
    await see(page, `document.querySelector('[data-call-id="r1"] .step-body')`);
    await page.click({ selector: '[data-call-id="r1"] .step-head' });
    await see(page, `!document.querySelector('[data-call-id="r1"] .step-body')`);
    await has(true, true, "detail");

    // The row goes: its group folds, or the person goes to another session and comes back.
    await fresh();
    await page.click({ selector: ".activity-head" });
    await see(page, `!document.querySelector('.step-extras')`);
    await unfold(page);
    await labels(page, "one");
    await has(false, false, "group");

    await fresh();
    await page.evaluate(`go(${next})`);
    await see(
        page,
        `location.pathname === '/s/${next}' && !document.querySelector('.step-extras')`,
    );
    await page.evaluate(`go(${id})`);
    await see(page, `document.querySelector('.activity-head')`);
    await unfold(page);
    await labels(page, "one");
    await has(false, false, "session");

    // Another role in the same place: the next one finds nothing.
    await fresh();
    await page.evaluate(`const { store } = await import("/store.js");
        window.me = store.state.me;
        store.set({ me: { ...me, role: "guest" } });`);
    await see(page, `${field("amber")}?.value === ''`);
    await page.evaluate(`const { store } = await import("/store.js"); store.set({ me });`);
    await see(page, `document.querySelectorAll('.step-extras input').length === 6`);
    await has(false, false, "role");

    // One that fails as it draws, or as it sets up, begins again. Its neighbor goes on.
    for (const [part, options] of [
        ["draw", { draw: "throw Error('no');" }],
        ["setup", { setup: "throw Error('no');" }],
    ] as const) {
        await fresh();
        await replace(options);
        await see(page, `!document.querySelector('.amber')`);
        await replace();
        await labels(page, "one");
        await has(false, true, part);
    }

    // Another shape, then the first one again.
    await fresh();
    await replace({ shape: "2" });
    await see(page, `${field("amber")}?.value === ''`);
    await replace();
    await labels(page, "one");
    await has(false, true, "shape");

    // Off and on, with the row in its place.
    await fresh();
    await app.setExtensionEnabled(owner(app), "amber.ts", false);
    await see(page, `!document.querySelector('.amber')`);
    await app.setExtensionEnabled(owner(app), "amber.ts", true);
    await labels(page, "one");
    await has(false, true, "off");

    // Another module that draws the same contribution gets no hook, and none of the words.
    await fresh();
    await page.evaluate("others()");
    await see(page, `document.querySelector('#others .amber')?.dataset.label === 'one'`);
    assert.equal(await read(page, `document.querySelector('#others .amber').value`), "");
    assert.equal(await read(page, "asked.amber"), false);
});
