// Real drop-ins share a browser process, not apps or credentials. Keep drafts and owner's
// reviews private through workspace changes, split readers, and remounts.
import {
    cleanUp,
    context,
    lastText,
    loadTools,
    loopback,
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
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { SurfacesDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

const serverModule = `/** A reading desk with the session index on the right. */
export const pocketApi = 2;
export default function (_host, web) {
    web.client("desk.js", { access: "view" });
    web.preferences([{ name: "checklist", type: "boolean", label: "Use a checklist", default: false }]);
}`;

const clientModule = `export const pocketApi = 2;
export default function (pocket) {
    const { h, useEffect, useState } = pocket;
    const view = (slot, component) => pocket.view({ slot, id: slot, title: "Desk " + slot, component });
    const frame = view("workspace", ({ model, parts }) => h("div", {
        class: "desk-frame",
        style: { display: "flex", flex: 1, minWidth: 0, minHeight: 0, flexDirection: model.wide ? "row" : "column" },
    }, h(parts.Main), h(parts.Panel), h(model.wide ? parts.Sidebar : parts.Navigation)));
    view("sessions", ({ model, actions }) => h("nav", { class: "desk-index" },
        model.sessions.map(s => h("button", {
            key: s.id, "data-open": s.id, onClick: () => actions.open(s.id),
        }, "Read " + s.id))));
    view("conversation", ({ model }) => h("article", { class: "desk-feed", "data-session": model.conversationId },
        model.rows.map(row => h("p", { key: row.key }, row.text)),
        h("button", { class: "omit-main", onClick: () => frame.update({ component: () => h("p", null, "No Main") }) }, "Omit Main")));
    view("composer", ({ actions, parts }) => {
        const [label, setLabel] = useState("");
        useEffect(() => {
            const read = async () => setLabel((await pocket.preferences()).values.checklist ? "Checklist" : "Brief");
            read();
            return pocket.onPreferences(read);
        }, []);
        return h(pocket.Fragment, null, h(parts.Editor),
            h("button", { class: "desk-insert", onClick: () => actions.insert(label) }, label),
            h(parts.Delivery));
    });
}`;

const box = ".composer textarea";
const send = '.composer [data-part="send-button"]';
const deny = '[data-part="approval"] .deny';
const draft = "Keep my notes for later";
const subject = "Review the private proof";

const openLayout = (page: BrowserPage) =>
    page.evaluate(`(await import('/store.js')).openSheet({ type: 'appearance', tab: 'layout' })`);

async function layout(page: BrowserPage, title: string) {
    const group = '[role="radiogroup"][aria-label="Whole layout"]';

    await openLayout(page);
    assert.ok(await page.waitFor({ selector: group }), "Appearance offers a whole layout");
    const index = await page.evaluate(`
        const labels = [...document.querySelectorAll('${group} label.layout-choice')];
        return labels.findIndex(label => label.textContent.includes(${JSON.stringify(title)}));
    `);

    assert.notEqual(index, "-1", `layout ${title} is available`);
    await clickNavigation(page, {
        selector: `${group} label.layout-choice:nth-of-type(${Number(index) + 1})`,
    });
    await page.press("Escape");
    await until(
        async () =>
            (await page.evaluate(`!document.querySelector('.appearance-sheet')`)) === "true",
        "Layout to close",
    );
}

async function moduleState(page: BrowserPage, expected: string) {
    await until(async () => {
        const status = await page.evaluate(
            `return (await import('/extension-ui.js')).browserModuleState('desk')?.status ?? 'absent'`,
        );

        assert.notEqual(status, "failed", "the desk client must load");

        return status === expected;
    }, `desk client ${expected}`);
}

/** Count hidden duplicates too. A replacement feed must not also mount the default replies. */
async function session(
    page: BrowserPage,
    appearance: "built-in" | "desk" | "fallback",
    text: string,
    pending = false,
) {
    const custom = appearance !== "built-in";

    const expected = custom ? ".desk-feed" : '[data-part="reply"]';

    assert.ok(await page.waitFor({ selector: expected }), `${appearance} must draw ${expected}`);
    assert.ok(await page.waitFor({ selector: box }));

    if (pending) {
        assert.ok(await page.waitFor({ selector: deny }));
    }

    const state = JSON.parse(
        await page.evaluate(`
        const count = selector => document.querySelectorAll(selector).length;
        return JSON.stringify({
            frames: count('.desk-frame'), draft: document.querySelector('${box}').value,
            files: [...document.querySelectorAll('.composer .chip-name')].map(chip => chip.textContent),
            boxes: count('${box}'), sends: count('${send}'), transcripts: count('[data-part="transcript"]'),
            replies: count('[data-part="reply"]'), feeds: count('.desk-feed'), inserts: count('.desk-insert'),
            reviews: count('${deny}'), privateText: document.body.textContent.includes('${subject}'),
        });
    `),
    );

    assert.deepEqual(state, {
        frames: appearance === "desk" ? 1 : 0,
        draft: text,
        files: text === draft ? ["notes.txt"] : [],
        boxes: 1,
        sends: 1,
        transcripts: 1,
        replies: custom ? 0 : 1,
        feeds: custom ? 1 : 0,
        inserts: custom ? 1 : 0,
        reviews: pending ? 1 : 0,
        privateText: pending,
    });
}

const browsers = new Browsers({
    dataDir: join(root, "layouts"),
    load: async () => undefined,
    save: () => {},
});

after(async () => {
    await browsers.closeAll({ final: true });
    cleanUp();
});

// Share the browser, not the login, app or profile.
async function workspace(t: TestContext, name: string, model = scriptedModel()) {
    const app = await openApp(model, join(root, name));
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));

    t.after(async () => {
        await browsers.close(1);
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;

    return { app, base, page: await browsers.open(1) };
}

test("a personal workspace keeps one composer and one owner review through recovery", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "desk.ts"), serverModule);
    writeFileSync(join(folder, "desk.js"), clientModule);
    // A real parked input card keeps the second run live until the person presses Stop.
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request as never);

        if (role !== "user" || text !== "Ask before editing") {
            return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
        }

        return fauxAssistantMessage(
            [
                fauxToolCall("ui", {
                    action: "show",
                    title: "Edit proof",
                    wait: { minutes: 5 },
                    components: [
                        {
                            type: "Button",
                            id: "edit",
                            label: "Edit proof",
                            action: { event: { name: "edit" } },
                        },
                    ],
                }),
            ],
            { stopReason: "toolUse" },
        );
    });
    const { app, base, page } = await workspace(t, "data", model);
    const first = await newSession(app);
    const second = await newSession(app);
    const enable = (on: boolean) => app.setExtensionEnabled(owner(app), "desk.ts", on);

    await say(app, first, "First proof");
    const login = (token: string) =>
        `${base}/login?token=${encodeURIComponent(token)}&next=/s/${first}`;
    const click = (selector: string) => clickNavigation(page, { selector });
    const template = (on: BrowserPage, label: string) =>
        until(
            async () =>
                (await on.evaluate(`document.querySelector('.desk-insert')?.textContent`)) ===
                label,
            `the ${label} template`,
        );

    await page.setViewport({ ...VIEWPORTS.desktop, width: 1360, height: 900 });
    await page.navigate(login(app.config.ownerToken));
    await session(page, "built-in", "");
    await moduleState(page, "absent");
    await page.type({ selector: box }, draft);
    await page.evaluate(`
        const files = new DataTransfer();
        files.items.add(new File(["Notes"], "notes.txt", { type: "text/plain" }));
        document.querySelector('.composer').dispatchEvent(new DragEvent('drop', { dataTransfer: files, bubbles: true }));
    `);
    assert.ok(
        await page.waitFor({ selector: '.composer .files[aria-busy="false"] .chip:not(.failed)' }),
        await page.evaluate(`document.querySelector('.composer .chip')?.outerHTML`),
    );
    await enable(true);
    await moduleState(page, "ready");
    await session(page, "built-in", draft);

    await layout(page, "desk");
    await template(page, "Brief");
    await session(page, "desk", draft);
    // A save in the real preferences form updates the mounted composer without a reload.
    await openLayout(page);
    await click(".appearance-sheet .ext-inspector-details > summary");
    const field = '[role="switch"][aria-label="Use a checklist"]';

    assert.ok(await page.waitFor({ selector: field }));
    await click(field);
    await clickNavigation(page, { label: "Save preferences" });
    await template(page, "Checklist");
    await page.press("Escape");

    // Find reveals a row the replacement has not drawn. Returning keeps the draft and file.
    await page.evaluate(
        `(await import('/store.js')).openSheet({ type: 'find', query: 'First proof' })`,
    );
    assert.ok(await page.waitFor({ selector: ".find-result" }));
    await click(".find-result");
    assert.ok(await page.waitFor({ selector: ".transcript .flash" }));
    await clickNavigation(page, { label: "Back to custom view" });
    await session(page, "desk", draft);
    await click(`[data-open="${second}"]`);
    assert.ok(await page.waitFor({ selector: `.desk-feed[data-session="${second}"]` }));
    await template(page, "Checklist");
    await click(".desk-insert");
    await click(send);
    assert.ok(await page.waitFor({ text: "echo: Checklist" }));
    assert.deepEqual(
        JSON.parse(
            await page.evaluate(
                `JSON.stringify([...document.querySelectorAll('.desk-feed p')].map(p => p.textContent))`,
            ),
        ),
        ["Checklist", "echo: Checklist"],
        "only one sent draft and one reply in the custom feed",
    );
    await session(page, "desk", "");
    await loadTools(app, second, "ui");
    await app.commands.submit(second, owner(app), {
        text: "Ask before editing",
        requestId: "proof-card",
    });
    assert.ok(
        await page.waitFor({ selector: ".transcript .surf-btn:enabled" }),
        "core reveals the waiting card",
    );
    await click(".composer .stop-button");
    await until(async () => {
        const cards = (await app.harness.snapshot(SurfacesDoc, second, context))?.items ?? {};

        return Object.values(cards).some((card) => card.status === "cancelled");
    }, "Stop cancels the parked card");
    await click(`[data-open="${first}"]`);
    assert.ok(await page.waitFor({ selector: `.desk-feed[data-session="${first}"]` }));
    await page.reload();
    await template(page, "Checklist");
    await session(page, "desk", draft);

    // Another browser context for the same person: the setting travels, the layout and draft do not.
    const other = await browsers.open(2);

    await other.navigate(login(app.config.ownerToken));
    await moduleState(other, "ready");
    await session(other, "built-in", "");
    await layout(other, "desk");
    await template(other, "Checklist");
    await browsers.close(2);

    const answer = app.approvals.request(
        {
            id: "proof-review",
            conversationId: first,
            taskId: 1 as never,
            tool: "team",
            ownerOnly: true,
            subject,
            reason: "Allow once",
            createdAt: Date.now(),
        },
        context,
    );

    await session(page, "desk", draft, true);

    // In the same browser, an invitation to one session never loads the desk. A guest with
    // access to all sessions can choose it, but inherits no draft, preference or private review.
    const switchAccount = async (token: string) => {
        await page.navigate(login(token));
        await click('form[action="/login"] button');
    };

    await switchAccount(app.config.addUser("Reader", "guest", [String(first)]).token);
    await session(page, "built-in", "");
    await moduleState(page, "absent");
    await switchAccount(app.config.addUser("Editor", "guest").token);
    await moduleState(page, "ready");
    await session(page, "built-in", "");
    await layout(page, "desk");
    await template(page, "Brief");
    await session(page, "desk", "");
    await layout(page, "Built-in");
    await switchAccount(app.config.ownerToken);
    await page.setViewport(VIEWPORTS.mobile);
    await template(page, "Checklist");
    await session(page, "desk", draft, true);
    await click(".omit-main");
    await until(
        async () => (await page.evaluate(`!document.querySelector('.desk-frame')`)) === "true",
        "core workspace recovery",
    );
    await session(page, "fallback", draft, true);
    await enable(false);
    await moduleState(page, "absent");
    await session(page, "built-in", draft, true);
    await enable(true);
    await template(page, "Checklist");
    await session(page, "desk", draft, true);
    await click(deny);
    await until(() => app.approvals.forConversation(first).length === 0, "the owner's decision");
    assert.deepEqual(await answer, { allow: false, by: owner(app).name, userId: owner(app).id });
    await page.reload();
    await moduleState(page, "ready");
    // A device preview can still have the read-only review it saved before Deny. The first server view replaces it.
    await until(
        async () =>
            (await page.evaluate(`return (await import('/store.js')).viewSynced(${first})`)) ===
            "true",
        "the current session's approvals after reload",
    );
    await session(page, "desk", draft);
    assert.deepEqual(
        page.logs().filter((entry) => entry.level === "error" && entry.text.startsWith("Uncaught")),
        [],
    );
});

// The editor appears after mount. A layout change must not end this opening of the page.
const field = '.ext-page [aria-label="Words"]';
const pageText = Array.from({ length: 30 }, (_, i) => `Unsent line ${i}`).join("\n");

/** `spread` draws the open page beside a column of its own. The editor comes late, as after a read of a file. */
const source = (spread: boolean, shape = "1") => `export default function setup(pocket) {
    const { h, useState, useEffect, useRef } = pocket;
    function Editor({ useDraft }) {
        const ref = useRef(null);
        const [words, change] = useDraft("words", "", ref);
        return h("textarea", { ref, "aria-label": "Words", style: "height:80px;line-height:20px", value: words,
            onInput: (event) => change(event.currentTarget.value) });
    }
    function Page({ useDraft }) {
        const [ready, set] = useState(false);
        useEffect(() => { const timer = setTimeout(() => set(true), 60); return () => clearTimeout(timer); }, []);
        return ready ? h(Editor, { useDraft }) : "Reading";
    }
    function Window({ model, parts, BuiltIn }) {
        return ${String(spread)} && model.page && model.wide
            ? h("section", { id: "spread", style: "display:flex;flex:1;min-width:0;min-height:0" },
                h(parts.Navigation, { key: "navigation" }), h("aside", {}, "Surveys"), h(parts.Main, { key: "main" }))
            : h(BuiltIn);
    }
    pocket.page({ id: "linked", title: "Linked", address: true, draftVersion: "${shape}", component: Page });
    pocket.page({ id: "plain", title: "Plain", draftVersion: "${shape}", component: Page });
    pocket.view({ id: "window", slot: "workspace", title: "Field station", component: Window });
    window.show = (id) => pocket.openPage(id);
    window.leave = () => pocket.closePage();
    window.go = (id) => pocket.openConversation(id);
}`;

test("moving a page preserves an unsent draft but changing its shape or session discards it", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const folder = join(root, "pages", "extensions");
    const save = (text: string) => writeFileSync(join(folder, "station.js"), text);

    mkdirSync(folder, { recursive: true });
    save(source(false));
    writeFileSync(
        join(folder, "station.ts"),
        `export default (_, web) => { web.client("station.js", { access: "owner" }); };`,
    );
    const { app, page, base } = await workspace(t, "pages");
    const id = await newSession(app);
    const see = (value: string) =>
        until(async () => (await page.evaluate(`Boolean(${value})`)) === "true", value);
    const next = await newSession(app);

    const choose = (view: string | null) =>
        page.evaluate(
            `(await import("/view-choices.js")).setViewChoice("workspace", ${JSON.stringify(view)})`,
        );

    const prime = async (screen: string) => {
        await see("window.show");
        await see(`show("${screen}") || document.querySelector('.ext-page')`);
        await see(`document.querySelector('${field}')?.value === ''`);
        await page.evaluate(`document.querySelector('${field}').focus()`);
        await page.type(undefined, pageText);
        await see(`document.querySelector('${field}').value === ${JSON.stringify(pageText)}`);
        await page.evaluate(`
            window.old = document.querySelector('${field}');
            old.setSelectionRange(125, 134, "backward");
            old.scrollTop = 122;
        `);
    };

    /** The page is drawn anew, and all that the person had in it is there. */
    const kept = async (step: string, spread: boolean) => {
        await see(
            `${spread ? "" : "!"}document.querySelector('#spread') && document.querySelector('${field}') && document.querySelector('${field}') !== old`,
        );
        await see(`document.activeElement === document.querySelector('${field}')`);
        assert.deepEqual(
            JSON.parse(
                await page.evaluate(`
                    window.old = document.querySelector('${field}');
                    return JSON.stringify([old.value, old.selectionStart, old.selectionEnd, old.selectionDirection, old.scrollTop]);
                `),
            ),
            [pageText, 125, 134, "backward", 122],
            step,
        );
    };

    await app.setExtensionEnabled(owner(app), "station.ts", true);
    app.loader.watch();
    await page.setViewport({ width: 1280, height: 900, scale: 1, mobile: false });
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see("window.show && document.querySelector('.composer textarea')");
    await choose("ext:station:window");

    // One module owns the page and the window: an edit of the window moves the page.
    await prime("linked");
    save(source(true));
    await kept("the edit", true);
    await see(`location.pathname + location.hash === '/s/${id}#x/station/linked'`);
    await choose(null);
    await kept("the built-in window", false);
    await page.evaluate("leave()");
    await see("!document.querySelector('.ext-page')");
    await prime("plain");
    await choose("ext:station:window");
    await kept("a page with no address", true);
    // What ends a draft still does: a close, another shape, the module off, and another session.
    const empty = () => see(`document.querySelector('${field}')?.value === ''`);

    await page.evaluate("leave()");
    await see("!document.querySelector('.ext-page')");
    await prime("plain");
    save(source(false, "2"));
    await empty();
    await page.type({ selector: field }, "Second shape");
    await page.evaluate("window.before = window.show");
    await app.setExtensionEnabled(owner(app), "station.ts", false);
    await see(`!document.querySelector('${field}')`);
    await app.setExtensionEnabled(owner(app), "station.ts", true);
    await see("window.show !== before");
    await see(`show("plain") || document.querySelector('.ext-page')`);
    await empty();
    await page.type({ selector: field }, "First session");
    await page.evaluate(`go(${next})`);
    await see(`location.pathname === '/s/${next}' && !document.querySelector('.ext-page')`);
    await page.evaluate(`go(${id})`);
    await see(`location.pathname === '/s/${id}' && document.querySelector('.composer textarea')`);
    await see(`show("plain") || document.querySelector('.ext-page')`);
    await empty();
    assert.deepEqual(
        page.logs().filter(({ level }) => level === "error"),
        [],
    );
});

const wide = { width: 1380, height: 860, scale: 1, mobile: false };
const phone = { width: 390, height: 844, scale: 1, mobile: true };
const editor = ".composer textarea";
const scroll = ".workspace-reader-scroll";
const open = ".workspace-reader header button";
const paneText = "Only in the first editor";

test("an opt-in workspace mounts live readers, one sender, and no hidden or stale session effects", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    const folder = join(root, "panes", "extensions");
    const { app, page, base } = await workspace(t, "panes");
    const a = await newSession(app);
    const b = await newSession(app);
    const c = await newSession(app);

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "split.ts"),
        `/** Sessions side by side. */\nexport default (_, web) => { web.client("split.js", { access: "view" }); };`,
    );
    writeFileSync(
        join(folder, "split.js"),
        `export const pocketApi = 2;
export default function setup(pocket) {
    const { h, useState } = pocket;
    function Split({ model, parts, BuiltIn }) {
        const [hide, toggle] = useState(false);
        if (!model.panes?.length) return h(BuiltIn);
        const id = model.conversationId === ${a} ? ${b} : ${a};
        const Other = parts['pane:' + id];
        if (!Object.isFrozen(model.panes) || !model.panes.every(Object.isFrozen) ||
            parts['pane:' + model.conversationId] || !model.panes.some(s => s.id === id) ||
            !model.panes.some(s => s.id === model.conversationId) || !Other) throw Error('pane contract');
        return [h(parts.Main), h('button', { class: 'hide-reader', onClick: () => toggle(!hide) }, 'Toggle'),
            h('aside', { class: 'reader', style: { display: hide ? 'none' : 'flex', width: '38%' } }, h(Other, { key: id })),
            h(parts.Panel)];
    }
    pocket.contribute('workspace', { id: 'pair', title: 'Pair', data: { panes: true }, component: Split });
    pocket.contribute('workspace', { id: 'broken', title: 'Broken', data: { panes: true }, component: ({parts}) =>
        [h(parts.Main), h(parts['pane:${b}']), h(parts['pane:${b}'])] });
    pocket.contribute('pocket-workspace.pane', { id: 'plain', title: 'Plain', component: ({ model, actions }) => {
        if (!Object.isFrozen(model) || !Object.isFrozen(model.rows) || !model.rows.every(Object.isFrozen)) throw Error('unfrozen');
        return h('button', { class: 'my-reader', onClick: actions.open }, model.rows.map(row => row.text).join(' / '));
    }});
}`,
    );
    await app.setExtensionEnabled(owner(app), "split.ts", true);
    await say(app, a, "First page");
    await say(app, b, "Second page\n" + "A line to scroll\n".repeat(68));
    await say(app, c, "Not mounted");
    const first = await app.room(a);
    const other = await app.room(b);
    const unused = await app.room(c);
    const sent: { id: number; tab: string | undefined }[] = [];
    const submit = app.commands.submit.bind(app.commands);

    app.commands.submit = (...args) => {
        const [id, , body] = args;

        sent.push({ id: Number(id), tab: (body as { tab?: string }).tab });

        return submit(...args);
    };

    const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
    const read = (expression: string) => page.evaluate(`return (${expression})`);
    const click = (selector: string) => page.evaluate(`${q(selector)}.click()`);
    const see = (expression: string) =>
        until(async () => (await read(`Boolean(${expression})`)) === "true", expression);
    const choose = (choices: Record<string, string>) =>
        page.evaluate(
            `(await import('/view-choices.js')).setViewChoices(${JSON.stringify(choices)})`,
        );
    const box = q(editor);
    const pane = q(scroll);
    const pair = { workspace: "ext:split:pair" };

    const one = async () => {
        const counts = await read(
            `JSON.stringify(['${editor}', '.composer [data-part="send-button"]', '[data-part="transcript"]'].map(s => document.querySelectorAll(s).length))`,
        );

        assert.deepEqual(JSON.parse(counts), [1, 1, 1]);
        assert.equal(app.clients.size, 1);
        assert.equal(unused.panes.size, 0);
    };

    await page.setViewport(wide);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${a}`,
    );

    for (const module of ["pocket-workspace", "pocket-composer", "pocket-transcript", "split"]) {
        await see(
            `(await import('/extension-ui.js')).browserModuleState('${module}')?.status === 'ready'`,
        );
    }

    await see(`${box} && ${q(".resize-handle")}`);
    await one();
    assert.equal(other.panes.size, 0);
    await page.type({ selector: editor }, paneText);
    // Switch the layout as soon as the upload finishes, before a passive effect can save the chip.
    const uploaded = q('.composer .files[aria-busy="false"] .chip:not(.failed)');

    await page.evaluate(`
        const { setViewChoices } = await import('/view-choices.js');
        const composer = document.querySelector('.composer');
        const watch = new MutationObserver(() => {
            if (${uploaded}) {
                watch.disconnect();
                setViewChoices(${JSON.stringify(pair)});
            }
        });

        watch.observe(composer, { subtree: true, childList: true, attributeFilter: ['aria-busy'] });
        const data = new DataTransfer();

        data.items.add(new File(['notes'], 'first.txt', {type: 'text/plain'}));
        composer.dispatchEvent(new DragEvent('drop', {dataTransfer:data, bubbles:true}));
    `);
    await see(`${pane}?.textContent.includes('echo: Second page')`);
    assert.equal(await read(`${uploaded}?.querySelector('.chip-name')?.textContent`), "first.txt");
    assert.equal(other.panes.size, 1);
    assert.equal(other.clients.size, 0);
    assert.equal(await read(`${pane}.textContent.includes('First page')`), "false");
    await page.evaluate(`${pane}.scrollTop = 75`);
    await see(`${pane}.scrollTop === 75`);
    await say(app, b, "Updates while reading");
    await see(`${pane}.textContent.includes('echo: Updates while reading')`);
    assert.equal(await read(`${pane}.scrollTop`), "75");
    assert.equal(await read(`${box}.value`), paneText);
    await click(".hide-reader");
    await until(() => other.panes.size === 0, "hidden split released");
    await click(".hide-reader");
    await see(`${pane}?.textContent.includes('Updates while reading')`);

    const answer = app.approvals.request(
        {
            id: "pane-review",
            conversationId: a,
            taskId: 1 as never,
            tool: "team",
            ownerOnly: true,
            subject: "Review first only",
            reason: "Once",
            createdAt: Date.now(),
        },
        context,
    );
    const deny = '[data-part="approval"] .deny';

    await see(q(deny));
    await click(open);
    await see(
        `location.pathname === '/s/${b}' && ${pane}?.textContent.includes('First page') && ${box}?.value === ''`,
    );
    await see(`document.activeElement === ${box}`);
    assert.equal(await read(`!!${q('.composer .chip, [data-part="approval"]')}`), "false");
    assert.equal(await read(`document.body.textContent.includes('Review first only')`), "false");
    assert.equal(other.panes.size, 0);
    assert.equal(first.panes.size, 1);
    sent.length = 0;
    await page.type({ selector: editor }, "Only second");
    await click('.composer [data-part="send-button"]');
    await see(`${q(".transcript")}.textContent.includes('echo: Only second')`);
    assert.deepEqual(sent, [{ id: Number(b), tab: [...app.clients][0]!.id }]);
    await page.type({ selector: editor }, "Second draft");
    await click(open);
    await see(
        `${box}?.value === '${paneText}' && ${q(".composer .chip-name")}?.textContent === 'first.txt' && ${q(deny)}`,
    );
    await see(`${pane}?.textContent.includes('echo: Only second')`);
    await click(deny);
    assert.equal((await answer).allow, false);
    await choose({ ...pair, "pocket-workspace.pane": "ext:split:plain" });
    await see(`${q(".my-reader")}?.textContent.includes('echo: Only second')`);
    await click(".my-reader");
    await see(`${box}?.value === 'Second draft'`);
    await choose(pair);
    await see(`${pane}?.textContent.includes('First page')`);
    await click(open);
    await see(`${box}?.value === '${paneText}' && ${pane}?.textContent.includes('Only second')`);
    await page.setViewport(phone);
    await see(`!${pane} && ${box}?.value === '${paneText}'`);
    await until(() => other.panes.size === 0, "no hidden phone reader");
    await page.setViewport(wide);
    await see(`${pane}?.textContent.includes('Only second')`);
    await choose({ workspace: "ext:split:broken" });
    await see(
        `(await import('/views.js')).viewOptions('workspace').some(x => x.id === 'ext:split:broken' && x.failed)`,
    );
    await see(`!${pane} && ${box}?.value === '${paneText}' && ${q(".resize-handle")}`);
    await until(() => !first.panes.size && !other.panes.size, "fallback releases the readers");
    await one();
    await choose({});
    assert.equal(await read(`${q(".composer .chip-name")}.textContent`), "first.txt");
    assert.deepEqual(
        page.logs().filter((line) => line.level === "error" && line.text.startsWith("Uncaught")),
        [],
    );
});
