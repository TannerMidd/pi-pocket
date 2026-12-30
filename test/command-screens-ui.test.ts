/** Ordinary drop-ins, among them two unchanged browser examples that predate command destinations. */
import { cleanUp, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import type { CommandBindings } from "../types/pocket.d.ts";

const choice = "behavior:core:panel:launcher";
const folder = join(root, "data", "extensions");
const shots = process.env.POCKET_SHOTS;
const notes = "screen:reading:panel:notes";
const index = "screen:field-book:page:index";
const check = "screen:field-book:sheet:check";
const routes: CommandBindings = {
    bindings: [
        { from: "core:find", to: index },
        { from: index, to: notes },
        { from: notes, to: check },
        { from: check, to: "core:find" },
        { from: "core:widgets", to: "screen:field-book:sheet:settings" },
        { from: "core:artifacts", to: "screen:field-book:sheet:hidden" },
        { from: "core:all-artifacts", to: "screen:field-book:panel:own" },
        { from: "core:background", to: "screen:field-book:sheet:conditional" },
        { from: "core:schedules", to: "screen:field-book:page:callback" },
    ],
};

// The test captures a press between a registration change and the next painted frame. Only the test
// imports these handles. The provider has no dependency on the rule, its choices or the other apps.
const fieldBook = `export let body, action;
export default function setup(pocket) {
    const { h } = pocket;
    const blank = () => null;
    body = pocket.page({ id: 'index', title: 'Session index', address: true, component({ piece }) {
        const list = pocket.use('core:session-list').get().sessions;
        const shown = piece === 'pending' ? list.filter(row => row.needsYou) : list;
        return h('section', { id:'index', 'data-filter':piece },
            h('button', { class:'button', onClick: () => pocket.openPage('index', { piece:'pending' }) }, 'Needs me'),
            shown.map(row => h('button', { class:'button', onClick: () => pocket.openConversation(row.id) }, row.title)));
    } });
    action = pocket.launcher({ id: 'visit', label: 'Browse sessions', page: 'index' });
    pocket.menu({ id: 'browse', label: 'Browse here', page: 'index' });
    pocket.rail({ id: 'book', title: 'Field book', page: 'index' });
    pocket.place({ id: 'index-tile', title: 'Index', page: 'index' });
    pocket.sheet({ id: 'check', title: 'Wrap up', component(props) {
        return h('label', { id: 'check', 'data-clean': !props.reply && !props.sessions && !props.query },
            h('input', { type:'checkbox' }), 'Review the open session');
    } });
    pocket.launcher({ id: 'end', label: 'Finish up', sheet: 'check' });
    for (const id of ['settings', 'hidden', 'conditional']) {
        pocket.sheet({ id, title:id, settings:id === 'settings', component:blank });
        pocket.launcher({ id, label:id, sheet:id, listed:id !== 'hidden',
            available:id === 'conditional' ? () => true : undefined });
    }
    pocket.panel({ id:'own', title:'Own frame', frame:'own', component:blank });
    pocket.launcher({ id:'own', label:'Own frame', panel:'own' });
    pocket.page({ id:'callback', title:'By callback', component:blank });
    pocket.launcher({ id:'callback', label:'By callback', run: () => pocket.openPage('callback') });
}`;

after(cleanUp);

test("a chosen rule connects unrelated live apps, never a retained handler or a hidden screen", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser");

        return;
    }

    mkdirSync(folder, { recursive: true });

    for (const name of ["reading", "shelf", "reading-links", "field-book"]) {
        const access = name === "field-book" ? "view" : "owner";

        writeFileSync(
            join(folder, `${name}.ts`),
            `export default (_, web) => { web.client("${name}.js", { access: "${access}" }); };`,
        );

        if (name === "field-book") {
            writeFileSync(join(folder, `${name}.js`), fieldBook);
        } else {
            copyFileSync(
                new URL(`../docs/examples/versions/${name}.js`, import.meta.url),
                join(folder, `${name}.js`),
            );
        }
    }

    const model = scriptedModel((request) =>
        lastText(request).role !== "user"
            ? fauxAssistantMessage("Ready.")
            : fauxAssistantMessage(
                  [
                      fauxToolCall("apply_customization", {
                          kind: "extension",
                          file: "reading-links.ts",
                          summary: "Connect the reading list, notes and help",
                      }),
                  ],
                  { stopReason: "toolUse" },
              ),
    );
    const { app, id, page, base, see, type } = await screenBrowser(t, model);
    const person = owner(app);

    for (const name of [
        "reading",
        "shelf",
        "field-book",
        "artifacts",
        "background",
        "schedules",
        "things",
    ]) {
        await app.setExtensionEnabled(person, `${name}.ts`, true);
    }

    const el = (selector: string) => `document.querySelector('${selector}')`;
    const active = ".launcher-item.on";
    const label = `${el(active)}?.ariaLabel`;
    const state = `(await import('/store.js')).store.state`;
    const selected = `(await import('/view-choices.js')).viewChoice('${choice}')`;
    const panel = '.ext-panel[data-module="reading"]';
    const pageOpen = '.ext-page[data-module="field-book"]';

    const settled = async () => {
        await page.evaluate(
            `await Promise.allSettled([...document.querySelectorAll('.sheet-host, .launcher, .ext-panel, .ext-page')].flatMap(el => el.getAnimations({ subtree:true })).filter(a => a.effect?.getTiming().iterations === 1).map(a => a.finished))`,
        );
    };

    const click = async (selector: string) => {
        await see(el(selector));
        await settled();
        assert.equal((await page.click({ selector })).covered, undefined, selector);
    };

    const shot = async (name: string) => {
        if (shots) {
            mkdirSync(shots, { recursive: true });
            await settled();
            writeFileSync(join(shots, `${name}.jpg`), (await page.screenshot()).data, "base64");
        }
    };

    const close = async () => {
        await page.evaluate(`(await import('/store.js')).closeSheet()`);
        await see(`!${el(".sheet-host")} && !${el(".launcher")}`);
    };

    const show = async (surface: string, extra = {}) => {
        await close();
        await page.evaluate(
            `(await import('/store.js')).openSheet(${JSON.stringify({ type: surface, ...extra })})`,
        );
        await see(`${state}.sheet?.type === '${surface}' && ${el(".sheet-host:not(.leaving)")}`);
    };

    const search = async (name: string) => {
        await close();
        const mac = await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)");

        await page.press(mac === "true" ? "Meta+k" : "Control+k");
        await type(".launcher-input input", `>${name}`);
        await see(`${label}?.startsWith(${JSON.stringify(name)})`);
    };

    const stock = async (name: string) => {
        await search(name);
        assert.doesNotMatch(await page.evaluate(label), /→|original/);
        await page.press("Escape");
    };

    const login = async (token: string, role: string) => {
        await page.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);

        if (role !== "owner") {
            await click('form[action="/login"] button[type="submit"]');
        }

        await see(
            `${state}.me?.role === '${role}' && (await import('/store.js')).viewSynced(${id})`,
        );
    };

    const leavePage = async () => {
        await see(`!${el(".launcher")} && !${el(".sheet-host")}`);
        await page.press("Escape");
        await see(`!${el(".ext-page")} && !${state}.page`);
    };

    const closeNotes = async () => {
        await see(`${el(panel)}?.textContent.includes('Original shelf')`);
        await click(`${panel} .ext-panel-bar button`);
        await see(`!${el(panel)}`);
    };

    await login(app.config.ownerToken, "owner");
    await stock("About Shelf");
    await type(".composer textarea", "Connect Reading to Shelf");
    await click(".send-button.ready");
    await see(`${el(".approval")}?.innerText.includes('Turn on reading-links.ts?')`);
    await click(".approval .primary");
    await until(() => !app.isBusy(id), "approval finished");
    await see(`${selected} === 'ext:reading-links:reading'`);
    await search("About Shelf");
    await see(`${label} === 'About Shelf → Reading notes (reading)'`);
    await shot("notes-launcher");
    await page.press("Enter");
    await type(`${panel} input`, "Take a note");
    await closeNotes();
    await search("About Shelf");
    await click('.launcher-item[aria-label^="About Shelf (original)"]');
    await see(`${el(".ext-page")}?.textContent.includes('Reading can pin')`);
    await leavePage();
    await search("Reading notes");
    await see(`${label} === 'Reading notes → Shelf (shelf)'`);
    await click(active);
    await see(`${el(".ext-page")}?.textContent.includes('Reading can pin')`);
    await leavePage();
    await show("places");
    await click('.places-sheet [aria-label="Find → Reading notes (reading)"]');
    await closeNotes();
    t.diagnostic(
        "Unedited Reading and Shelf: trusted Enter, original, reverse, Places and live note input",
    );

    // Only the binding author changes. The new app has different names on each surface.
    writeFileSync(
        join(folder, "reading-links.js"),
        `export default function setup(pocket) {
        pocket.contribute('screen:core:panel:launcher', { id:'reading', title:'Field work', data:${JSON.stringify(routes)} });
    }`,
    );
    await show("places");
    await see(el('[aria-label="Index → Reading notes (reading)"]'));
    await shot("field-places");
    await click('[aria-label="Reading notes → Wrap up (field-book)"]');
    await see(`${el("#check")}?.dataset.clean === 'true'`);
    await page.evaluate(`${el("#check input")}.focus()`);
    await page.press("Space");
    await see(`${el("#check input")}?.checked`);
    await show("menu");
    const menu = `[...document.querySelectorAll('.menu-row')].find(b => b.textContent.trim() === 'Browse here → Reading notes (reading)')`;

    await see(menu);
    await page.evaluate(`${menu}.dataset.test = 'menu'`);
    await click('[data-test="menu"]');
    await closeNotes();
    await page.setViewport({ ...VIEWPORTS.desktop, width: 1280, height: 800 });
    await show("tools");
    await click('.tool-row[aria-label="Field book → Reading notes (reading)"]');
    await closeNotes();
    await search("Find in this session");
    await see(`${label} === 'Find in this session → Session index (field-book)'`);
    await click(active);
    await see(
        `${el(pageOpen)} && ${el("#index")}?.dataset.filter === '' && location.hash.startsWith('#x/field-book/index')`,
    );
    await page.evaluate(`${el("#index button")}.focus()`);
    await page.press("Enter");
    await see(
        `${el("#index")}?.dataset.filter === 'pending' && location.hash.endsWith('/pending')`,
    );
    await leavePage();
    await search("Finish up");
    await see(`${label} === 'Finish up → Find in this session'`);
    await page.press("Enter");
    await see(`${state}.sheet?.type === 'find'`);
    t.diagnostic(
        "Places, Menu, Tools, Launcher: page start, internal navigation, checklist and host Find",
    );

    for (const name of [
        "Widgets",
        "Artifacts",
        "All artifacts",
        "Background",
        "Scheduled messages",
    ]) {
        await stock(name);
    }

    t.diagnostic(
        "No route into settings, unlisted, own-frame, conditional or callback-only targets",
    );

    const race = async (change: string) => {
        await page.evaluate(`const book = await import(${state}.server.ui.find(x => x.module === 'field-book').url);
            addEventListener('click', () => {
                const task = queueMicrotask;
                window.queueMicrotask = draw => setTimeout(draw, 100);
                try { ${change} } finally { window.queueMicrotask = task; }
            }, { once:true, capture:true });`);
        await click(active);
        await see(`${state}.launcher && !${state}.page && !${state}.extPanel`);
    };

    await search("Browse sessions");
    await see(`${label} === 'Browse sessions → Reading notes (reading)'`);
    await race(`book.action.update({label:'Open index'})`);
    await page.press("Escape");
    await search("Find in this session");
    await race(`book.body.update({title:'Index today'})`);
    await see(`${label} === 'Find in this session → Index today (field-book)'`);
    await race(`book.body.update({component: () => null})`);
    await see(`${label} === 'Find in this session → Index today (field-book)'`);
    await race(`book.action.remove()`);
    await see(`!${label}?.includes('→')`);
    await page.press("Enter");
    await see(`${state}.sheet?.type === 'find'`);
    t.diagnostic(
        "Stale source, changed label, replaced same-title component and removed opener refused",
    );
    await app.setExtensionEnabled(person, "field-book.ts", false);
    await see(`!${state}.server.ui.some(x => x.module === 'field-book')`);
    await stock("Reading notes");
    await app.setExtensionEnabled(person, "field-book.ts", true);
    await search("Reading notes");
    await see(`${label} === 'Reading notes → Wrap up (field-book)'`);
    await page.press("Escape");
    await show("appearance", { tab: "layout", area: choice });
    await click(`[data-area="${choice}"] .layout-actions .ghost`);
    await see(`${selected} === null`);
    await stock("Reading notes");
    await show("appearance", { tab: "layout", area: choice });
    const undo = `[...document.querySelectorAll('.sheet-host:not(.leaving) button')].find(b => b.textContent.trim() === 'Undo')`;

    await see(undo);
    await page.evaluate(`${undo}.dataset.test = 'undo'`);
    await click('[data-test="undo"]');
    await search("Reading notes");
    await see(`${label} === 'Reading notes → Wrap up (field-book)'`);
    await page.navigate(`${base}/s/${id}?noext=1`);
    await see(`(await import('/store.js')).viewSynced(${id})`);
    await stock("Find in this session");
    await page.navigate(`${base}/s/${id}?noext=0`);
    await see(`(await import('/store.js')).viewSynced(${id})`);
    await search("Reading notes");
    await see(`${label} === 'Reading notes → Wrap up (field-book)'`);
    await login(app.config.addUser("Guest", "guest").token, "guest");
    await search("Browse sessions");
    assert.doesNotMatch(await page.evaluate(label), /→|original/);
    await page.press("Enter");
    await see(`${el(pageOpen)} && ${el("#index")}`);
    await login(app.config.addUser("Limited", "guest", [String(id)]).token, "guest");
    await see(
        `!${state}.server.ui.some(x => ['field-book','reading','reading-links','shelf'].includes(x.module))`,
    );
    await stock("Find in this session");
    t.diagnostic("Off and back, Reset and Undo, safe mode, whole-app and single-session guests");
});
