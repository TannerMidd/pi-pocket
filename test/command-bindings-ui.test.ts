/** One owner enables a binding. Exercise host actions, then live external destinations and revocation on the same tab. */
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
const target = "screen:core:panel:launcher";
const choice = "behavior:core:panel:launcher";
const data: CommandBindings = {
    bindings: [
        { from: "core:artifacts", to: "core:all-artifacts", when: { layout: "phone" } },
        { from: "core:widgets", to: "core:artifacts", when: { context: "session" } },
        { from: "core:all-artifacts", to: "core:widgets", when: { surface: "tools" } },
        { from: "core:schedules", to: "core:background", when: { surface: "activity" } },
        { from: "core:schedules", to: "core:find", when: { surface: "menu" } },
        { from: "core:find", to: "core:schedules", when: { layout: "wide" } },
    ],
};
const moduleText = `export default function setup({ contribute, h }) {
    contribute("${target}", { id: "open", title: "My destinations", data: ${JSON.stringify(data)} });
    contribute("${target}", { id: "group", title: "My results", component({ BuiltIn }) {
        return h("div", { id: "results-only" }, h(BuiltIn));
    } });
}`;
const read = (selector: string) => `document.querySelector('${selector}')`;
const input = ".launcher-input input";
const active = ".launcher-item.on";
const places = '.places-sheet [data-place="artifacts"]';
const area = `[data-area="${choice}"]`;
const notes = "screen:reading:panel:notes";
const index = "screen:field-book:page:index";
const check = "screen:field-book:sheet:check";
const routes: CommandBindings = {
    bindings: [
        { from: "core:find", to: { page: index, piece: "review/pending" } },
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
    body = pocket.page({ id: 'index', title: 'Session index', address: true, commandPieces: ['review/pending'], component({ piece }) {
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

test("command destinations: host controls, external screens, deep links and stale presses", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "destinations.ts"),
        `export default (_, web) => web.client("destinations.js", { access: "owner" });`,
    );
    writeFileSync(join(folder, "destinations.js"), moduleText);

    for (const name of ["reading", "shelf", "field-book"]) {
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
                          file: "destinations.ts",
                          summary: "Change command destinations and group launcher results",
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

    const label = `${read(active)}?.ariaLabel.split(', ')[0]`;
    const state = `(await import('/store.js')).store.state`;
    const panel = '.ext-panel[data-module="reading"]';
    const pageOpen = '.ext-page[data-module="field-book"]';

    const press = async (selector: string) => {
        await see(read(selector));
        await page.evaluate(`${read(selector)}.focus()`);
        await page.press("Enter");
    };

    const settled = async () => {
        await page.evaluate(
            `await Promise.allSettled([...document.querySelectorAll('.sheet-host, .launcher, .ext-panel, .ext-page')].flatMap(el => el.getAnimations({ subtree:true })).filter(a => a.effect?.getTiming().iterations === 1).map(a => a.finished))`,
        );
    };

    const click = async (selector: string) => {
        await see(read(selector));
        await settled();
        assert.equal((await page.click({ selector })).covered, undefined, selector);
    };

    const sheet = `((await import('/store.js')).store.state.sheet?.type ?? null)`;

    const close = async () => {
        await page.evaluate(`(await import('/store.js')).closeSheet()`);
        await see(`!${read(".sheet-host")} && !${read(".launcher")}`);
    };

    const show = async (kind: string, extra = {}) => {
        await close();
        await page.evaluate(
            `(await import('/store.js')).openSheet(${JSON.stringify({ type: kind, ...extra })})`,
        );
        await see(`${sheet} === '${kind}' && ${read(".sheet-host:not(.leaving)")}`);
    };

    const opened = async (kind: string) => {
        await see(`${sheet} === '${kind}' && !${read(".launcher")}`);
    };

    const search = async (name: string) => {
        const mac = await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)");

        await close();
        await page.press(mac === "true" ? "Meta+k" : "Control+k");
        await type(input, `>${name}`);
        await see(`${read(active)}?.ariaLabel.startsWith(${JSON.stringify(name)})`);
    };

    const row = async (text: string) => {
        const found = `[...document.querySelectorAll('.sheet-host:not(.leaving) button')].find(b => b.textContent.trim() === ${JSON.stringify(text)})`;

        await see(found);
        await page.evaluate(`${found}.dataset.testRow = 'now'`);
        await click('[data-test-row="now"]');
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

    const closeNotes = async () => {
        await see(`${read(panel)}?.textContent.includes('Original shelf')`);
        await click(`${panel} .ext-panel-bar button`);
        await see(`!${read(panel)}`);
    };

    await login(app.config.ownerToken, "owner");

    await type(".composer textarea", "Group command destinations");
    await press(".send-button.ready");
    await see(`${read(".approval")}?.innerText.includes('Turn on destinations.ts?')`);
    await press(".approval .primary");
    await until(() => !app.isBusy(id), "owner approval");
    await see(
        `(await import('/view-choices.js')).viewChoice('${choice}') === 'ext:destinations:open'`,
    );
    await search("Artifacts");
    await see(
        `${read(active)}.ariaLabel.startsWith('Artifacts → All artifacts') && ${read('.launcher-item[aria-label^="Artifacts (original)"]')}`,
    );
    await page.evaluate(`${read(active)}.click()`);
    await see(`${read(active)} && ${sheet} === null`);
    await page.press("Enter");
    await opened("all-artifacts");
    await search("Artifacts");
    await click('.launcher-item[aria-label^="Artifacts (original)"]');
    await opened("artifacts");
    await show("places");
    await see(`${read(places)}?.ariaLabel === 'Artifacts → All artifacts'`);
    await click(places);
    await opened("all-artifacts");
    await show("places");
    await click('.places-sheet [data-place="widgets"]');
    await opened("artifacts");
    await show("activity");
    await row("Scheduled messages → Background");
    await opened("background");

    // A real press on a still-painted row, before this tab can draw the new visit. Do not run either action.
    await show("places");
    await see(`${read(places)}?.ariaLabel === 'Artifacts → All artifacts'`);
    await page.evaluate(`const { store } = await import('/store.js');
        addEventListener('click', () => {
            const before = store.state.board;
            const task = queueMicrotask;
            window.queueMicrotask = draw => setTimeout(draw, 100);
            store.set({ board: 'running' }); store.set({ board: before });
            window.queueMicrotask = task;
        }, { once: true, capture: true })`);
    await click(places);
    assert.equal(await page.evaluate(sheet), "places");
    await close();
    await show("places");
    await see(`${read(places)}?.ariaLabel === 'Artifacts → All artifacts'`);
    // Model the server replacing a shipped module with an installed edit just as the press arrives.
    await page.evaluate(`const { store } = await import('/store.js');
        const server = store.state.server;
        window.restoreList = () => store.set({server});
        addEventListener('click', () => {
            store.note({ server: { ...server, ui: server.ui.map(entry => entry.module === 'pocket-artifact-views' ? {...entry, edit: {revision: 'edited'}} : entry) } });
        }, { once: true, capture: true })`);
    await click(places);
    assert.equal(await page.evaluate(sheet), "places");
    await page.evaluate("restoreList()");
    await close();

    await page.setViewport({ ...VIEWPORTS.desktop, width: 1280, height: 800 });
    await search("Artifacts");
    assert.doesNotMatch(await page.evaluate(`${read(active)}.ariaLabel`), /→|original/);
    await page.press("Escape");
    await search("Find in this session");
    await see(
        `${read(active)}.ariaLabel.startsWith('Find in this session → Scheduled messages') && ${read("#results-only")}`,
    );
    await click(active);
    await opened("schedules");
    await close();
    await page.press(
        (await page.evaluate("/Mac|iPhone|iPad/.test(navigator.platform)")) === "true"
            ? "Meta+f"
            : "Control+f",
    );
    await opened("find");
    await show("tools");
    await see(
        `${read(".tool-row.rail-all-artifacts")}?.ariaLabel.startsWith('All artifacts → Widgets')`,
    );
    await click(".tool-row.rail-all-artifacts");
    await opened("widgets");
    await show("menu", { section: "context" });
    await row("Scheduled messages → Find in this session");
    await opened("find");
    await show("appearance", { tab: "layout", area: choice });
    await press(`${area} .layout-actions .ghost`);
    await see(`(await import('/view-choices.js')).viewChoice('${choice}') === null`);
    await search("Find in this session");
    await see(`${read("#results-only")} && !${read(active)}.ariaLabel.includes('→')`);
    await page.press("Escape");
    await show("appearance", { tab: "layout", area: choice });
    await row("Undo");
    await search("Find in this session");
    await see(`${read(active)}.ariaLabel.includes('→')`);
    await page.press("Escape");
    await app.setExtensionEnabled(owner(app), "schedules.ts", false);
    await see(`!(await import('/automations.js')).schedulesAvailable()`);
    await search("Find in this session");
    assert.doesNotMatch(await page.evaluate(`${read(active)}.ariaLabel`), /→|original/);
    await page.press("Escape");
    await app.setExtensionEnabled(owner(app), "schedules.ts", true);
    await see(`(await import('/automations.js')).schedulesAvailable()`);
    await search("Find in this session");
    await see(`${label}?.includes('→')`);
    await app.setExtensionEnabled(person, "destinations.ts", false);
    await see(`!${read(active)}?.ariaLabel.includes('→') && !${read("#results-only")}`);
    await page.press("Escape");
    await app.setExtensionEnabled(owner(app), "destinations.ts", true);
    await search("Find in this session");
    await see(`${read(active)}?.ariaLabel.includes('→')`);
    // A failed drawing must not take out the selected binding. Save to live via the watched module.
    writeFileSync(
        join(folder, "destinations.js"),
        moduleText.replace(
            'return h("div",',
            'throw Error("results unavailable"); return h("div",',
        ),
    );
    await until(
        () => page.logs().some((entry) => entry.text.includes("results unavailable")),
        "the deliberately broken drawing was refused",
    );
    await see(`!${read("#results-only")} && ${read(active)}?.ariaLabel.includes('→')`);
    await click(active);
    await opened("schedules");

    // The same binding is edited to route to unrelated modules. The host must resolve
    // each screen from its current registration; no callback is stored with the rule.
    await close();
    writeFileSync(
        join(folder, "destinations.js"),
        `export default function setup(pocket) {
        pocket.contribute('${target}', { id:'open', title:'Field work', data:${JSON.stringify(routes)} });
    }`,
    );
    await page.setViewport(VIEWPORTS.mobile);
    await show("places");
    await see(read('[aria-label="Index → Reading notes (reading)"]'));
    await click('[aria-label="Reading notes → Wrap up (field-book)"]');
    await see(`${read("#check")}?.dataset.clean === 'true'`);
    await page.evaluate(`${read("#check input")}.focus()`);
    await page.press("Space");
    await see(`${read("#check input")}?.checked`);
    await show("menu");
    const menu = `[...document.querySelectorAll('.menu-row')].find(b => b.textContent.trim() === 'Browse here → Reading notes (reading)')`;

    await see(menu);
    await page.evaluate(`${menu}.dataset.test = 'menu'`);
    await click('[data-test="menu"]');
    await closeNotes();

    await page.setViewport({ ...VIEWPORTS.desktop, width: 1280, height: 800 });

    // Enter opens a declared piece in one step. Back returns to the same conversation.
    const find = "Find in this session";
    const deep = `${find} → Session index (field-book) · review/pending`;

    await search(find);
    await see(`${label} === '${deep}'`);
    await page.press("Enter");
    await see(
        `${read(pageOpen)} && ${read("#index")}?.dataset.filter === 'review/pending' && location.hash === '#x/field-book/index/review%2Fpending'`,
    );
    await page.evaluate("history.back()");
    await see(`!${state}.page && !location.hash && ${state}.conversationId === ${id}`);
    await search("Finish up");
    await see(`${label} === 'Finish up → Find in this session'`);
    await page.press("Enter");
    await see(`${state}.sheet?.type === 'find'`);

    for (const name of [
        "Widgets",
        "Artifacts",
        "All artifacts",
        "Background",
        "Scheduled messages",
    ]) {
        await stock(name);
    }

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

    await race(`book.body.update({commandPieces:['review/done']})`);
    await see(`!${label}?.includes('→')`);
    await page.press("Enter");
    await opened("find");
    const book = `(await import(${state}.server.ui.find(x => x.module === 'field-book').url))`;

    await page.evaluate(`${book}.body.update({commandPieces:undefined})`);
    await stock(find);
    await page.evaluate(`${book}.body.update({commandPieces:['review/pending']})`);
    await search(find);
    await see(`${label} === '${deep}'`);
    await race(`book.body.update({component: () => null})`);
    await see(`${label} === '${deep}'`);
    await race(`book.action.remove()`);
    await see(`!${label}?.includes('→')`);
    await page.press("Enter");
    await see(`${state}.sheet?.type === 'find'`);
    await app.setExtensionEnabled(person, "field-book.ts", false);
    await see(`!${state}.server.ui.some(x => x.module === 'field-book')`);
    await stock("Reading notes");
    await app.setExtensionEnabled(person, "field-book.ts", true);
    await search("Reading notes");
    await see(`${label} === 'Reading notes → Wrap up (field-book)'`);
    await page.press("Escape");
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
    await see(`${read(pageOpen)} && ${read("#index")}?.dataset.filter === ''`);
    await login(app.config.addUser("Limited", "guest", [String(id)]).token, "guest");
    await see(
        `!${state}.server.ui.some(x => ['field-book','reading','destinations','shelf'].includes(x.module))`,
    );
    await stock("Find in this session");
});
