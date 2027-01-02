// The documented third-party editing engine in a real session. No hidden second textarea.
import {
    cleanUp,
    lastText,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import { waitForComposer } from "./browser-modules.ts";
import assert from "node:assert/strict";
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const example = join(import.meta.dirname, "../docs/examples/outline");
const extensions = join(root, "data/extensions");
const slot = "core:composer-editor";
const field = ".composer [data-composer-input]";
const stock = ".composer textarea";

after(cleanUp);

test("a chosen checklist replaces the engine, submits once and leaves the session draft on removal", async (t) => {
    if (!findBrowser()) {
        t.skip("Chromium not installed");

        return;
    }

    mkdirSync(extensions, { recursive: true });
    cpSync(example, join(extensions, "outline"), { recursive: true });
    copyFileSync(`${example}.ts`, join(extensions, "outline.ts"));
    // Observe only what the example receives. Try the action again on the same key.
    const entry = join(extensions, "outline/index.js");

    writeFileSync(
        entry,
        readFileSync(entry, "utf8")
            .replace(
                "const field = useRef",
                "window.outline = {model, actions}; const field = useRef",
            )
            .replace("actions.submit(event);", "actions.submit(event); actions.submit(event);"),
    );
    writeFileSync(
        join(extensions, "ordinary.ts"),
        `export default (_, web) => { web.client("ordinary.js", { access: "owner" }); };`,
    );
    writeFileSync(
        join(extensions, "ordinary.js"),
        `export default ({ contribute }) => {
        contribute("${slot}", { id: "field", title: "Ordinary", component(props) { window.leaked = props; } });
    }`,
    );
    writeFileSync(join(work, "steps.md"), "Steps");
    const waiting = Promise.withResolvers<void>();
    const sent: string[] = [];
    const app = await openApp(
        scriptedModel(async (request) => {
            sent.push(lastText(request as never).text);
            await waiting.promise;

            return fauxAssistantMessage([fauxText("Done.")]);
        }),
    );
    const listen = { host: loopback, port: 0 };
    const handle = createHandler({ app, listen, restart: () => {} });
    let pingOnly = false;
    let stops = 0;
    const server = createServer((request, response) => {
        if (pingOnly && request.url?.startsWith("/api/events?")) {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.write('event: ping\ndata: {"every":15000}\n\n');

            return;
        }

        if (request.url?.endsWith("/abort")) {
            stops++;
        }

        return handle(request, response);
    });
    const browsers = new Browsers({
        dataDir: join(root, "editor"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        waiting.resolve();
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    const id = await newSession(app);
    const other = await newSession(app);
    const enable = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);

    await app.commands.updateSession(id, owner(app), { title: "Release checklist" });
    await enable("ordinary.ts", true);
    await enable("outline.ts", true);
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const page = await browsers.open(1);
    const read = async (code: string) =>
        JSON.parse(await page.evaluate(`return JSON.stringify(${code})`));
    const see = (condition: string) => until(() => read(`Boolean(${condition})`), condition);
    const click = (selector: string) => page.click({ selector });
    const input = (text: string) => page.type({ selector: field }, text);
    const edit = `document.querySelector('${field}')`;
    const native = `document.querySelector('${stock}')`;
    const state = "window.outline?.model";
    const choose = (choice: string) =>
        page.evaluate(`(await import('/view-choices.js')).setViewChoice('${slot}', '${choice}')`);

    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await page.navigate(`${base}/s/${id}`);
    await see(
        `(await import('/views.js')).viewOptions('${slot}').some(x => x.id === 'ext:outline:checklist')`,
    );
    await waitForComposer(page, id, stock);
    await page.fill({ selector: stock }, "Review steps");
    await choose("ext:ordinary:field");
    await see(`${native}?.value === 'Review steps'`);
    await choose("ext:outline:checklist");
    await page.evaluate(`
        ${native}.setSelectionRange(1, 5, 'backward');
        (await import('/store.js')).openSheet({type:'appearance',tab:'layout',area:'${slot}'});
    `);
    const radio = `input[name="view-${slot}"]`;

    await see(`document.querySelectorAll('${radio}').length === 2`);
    await page.evaluate(`
        const item = [...document.querySelectorAll('${radio}')].find(e => e.closest('label').textContent.includes('Reads and edits'));
        item.id = 'consent';
        item.click();
        await Promise.allSettled(document.querySelector('.sheet').getAnimations({subtree:true}).filter(a=>a.effect?.getTiming().iterations !== Infinity).map(a=>a.finished));
        item.scrollIntoView({block:'center',behavior:'instant'});
    `);
    assert.equal(await read("Boolean(window.leaked || window.outline)"), false);
    await click("#consent");
    await see(`${edit} && !${native} && ${state}.text === 'Review steps'`);
    assert.deepEqual(
        await read("[outline.model.start,outline.model.end,outline.model.direction]"),
        [1, 5, "backward"],
    );
    await page.evaluate(`(await import('/store.js')).closeSheet()`);
    await see("!document.querySelector('.sheet-host')");
    await page.evaluate(`
        window.stale = outline.actions;
        stale.submit({isTrusted:true,eventPhase:2,type:'click'});
        ${edit}.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'Enter'}));
        (await import('/store.js')).navigate(${other});
    `);
    await see(`${state}?.conversationId === ${other}`);
    await page.evaluate(`stale.edit('wrong session'); stale.focus()`);
    assert.equal(await read("outline.model.text"), "");
    await page.evaluate(`(await import('/store.js')).navigate(${id})`);
    await see(`${state}?.conversationId === ${id} && ${state}.text === 'Review steps'`);
    await page.evaluate(
        `stale.edit('wrong visit');document.querySelector('.outline-editor button').focus()`,
    );
    await page.press("Enter");
    await see(`${state}.text === '- [ ] Review steps'`);
    await page.evaluate(`outline.actions.select(outline.model.text.length)`);
    await see(`getSelection().focusOffset === outline.model.text.length`);
    await page.press("Enter");
    await see(`${state}.text.endsWith('\\n- [ ] ')`);
    // A new SSE stream can answer with a ping before the server checks session access.
    // Keep this engine and its Undo, but do not accept network gestures or start a new editor.
    const reconnect = `(await import('/store.js')).connect()`;

    const suspend = async () => {
        pingOnly = true;
        await page.evaluate(`
            window.fieldBefore = ${edit};
            window.caretBefore = outline.model.start;
            window.pinged = false;
            const savedStream = window.EventSource;
            window.EventSource = class extends savedStream {
                constructor(...args) {
                    super(...args);
                    this.addEventListener('ping', () => window.pinged = true);
                }
            };
            ${reconnect};
            window.EventSource = savedStream;
        `);
        await see(
            `pinged && !${state}.online && !${state}.canSubmit && !(await import('/store.js')).viewSynced(${id})`,
        );
        assert.equal(
            await read(`!(await import('/store.js')).store.state.view.conversation`),
            true,
        );
    };

    await suspend();
    assert.equal(
        await read(
            `!${state}.canStop && !${state}.queue.length && document.querySelector('.send-button').disabled && !(await import('/store.js')).store.state.view.entries.size`,
        ),
        true,
    );
    assert.equal(
        await read(`${edit} === fieldBefore && ${state}.start === caretBefore && ${state}.focused`),
        true,
    );
    await page.press("Ctrl+Enter");
    assert.deepEqual(sent, []);
    pingOnly = false;
    await page.evaluate(reconnect);
    await see(`${state}.online && ${edit} === fieldBefore && ${state}.canSubmit`);
    await page.press("Ctrl+z");
    await see(`${state}.text === '- [ ] Review steps'`);
    await page.evaluate(`window.cached = (await import('/store.js')).store.state.view`);
    await suspend();
    await page.type(undefined, "Edited while offline");
    await see(
        `${edit} === fieldBefore && ${state}.text === 'Edited while offline' && !${state}.canSubmit`,
    );
    await page.evaluate(`
        const {store} = await import('/store.js');
        window.ownerBefore = store.state.me;
        window.lost = outline.actions;
        store.set({me:{...ownerBefore, accessStamp:'revoked'}});
    `);
    await see(`!${edit}`);
    await page.evaluate(
        `(await import('/store.js')).store.set({view:cached,me:ownerBefore}); lost.edit('Forged after loss')`,
    );
    await see(`${native}?.value === 'Edited while offline'`);
    await page.type({ selector: stock }, "Local only");
    await page.press("Ctrl+Enter");
    assert.notEqual(await read(`${state}.text`), "Local only");
    assert.equal(await read(`document.querySelector('.send-button').disabled`), true);
    assert.deepEqual(sent, []);
    pingOnly = false;
    await page.evaluate(reconnect);
    await see(`${edit} && ${state}.online && ${state}.text === 'Local only'`);
    await page.evaluate(`outline.actions.focus()`);

    // A rich engine reports input on a line and paste on its span. A nested control owns its paste.
    await page.evaluate(`
        const line = document.createElement('div');
        const span = document.createElement('span');
        const nested = document.createElement('input');
        span.textContent = 'Second';
        line.append(span, nested);
        ${edit}.replaceChildren('First', line);
        getSelection().collapse(span.firstChild, 6);
        line.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertText'}));
        const data = new DataTransfer();
        data.setData('text/plain', 'notes\\n'.repeat(24));
        window.pasteAt = target => target.dispatchEvent(new ClipboardEvent('paste', {
            clipboardData:data, bubbles:true, cancelable:true
        }));
    `);
    await see(`${state}.text === 'First\\nSecond'`);
    await page.evaluate(
        `${edit}.querySelector('span').dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}))`,
    );
    await see(`${state}.composing`);
    await page.evaluate(
        `${edit}.querySelector('span').dispatchEvent(new CompositionEvent('compositionend', {bubbles:true}))`,
    );
    await see(`!${state}.composing`);
    assert.equal(await read(`pasteAt(${edit}.querySelector('input'))`), true);
    assert.equal(await read(`pasteAt(${edit}.querySelector('span'))`), false);
    await see(`${state}.text === 'First\\nSecond[Pasted text #1 · 24 lines]'`);
    await page.evaluate(`
        const line = document.createElement('span');
        line.textContent = outline.model.text;
        ${edit}.replaceChildren(line);
        outline.actions.select(outline.model.text.length - 3);
        line.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true, cancelable: true, inputType:'insertText', data:'!'
        }));
    `);
    await see(`${state}.text.endsWith('24 lines]!')`);
    await input("/mo");
    await see(`${state}.option && document.querySelector('.slash-options')`);
    await page.press("Tab");
    await see(`${state}.text.startsWith('/model')`);
    await page.press("Enter");
    await see(
        `(await import('/store.js')).store.state.sheet?.type === 'model' && ${state}.text === ''`,
    );
    await page.evaluate(`(await import('/store.js')).closeSheet(); outline.actions.focus()`);
    await see("!document.querySelector('.sheet-host')");
    await page.type(undefined, "Review @step");
    await see(
        `document.querySelector('.mention-options .file-option')?.innerText.includes('steps.md')`,
    );
    await page.press("Tab");
    await see(`${state}.text.includes('steps.md')`);
    await page.evaluate(`
        (await import('/store.js')).quoteReply('Before release');
        const data = new DataTransfer();
        data.items.add(new File(['test'], 'sample.txt', {type:'text/plain'}));
        ${edit}.dispatchEvent(new DragEvent('drop', {dataTransfer:data, bubbles:true}));
    `);
    await see(
        `${state}.text.includes('Before release') && ${state}.attachments[0]?.state === 'done'`,
    );
    assert.deepEqual(await read("Object.keys(outline.model.attachments[0]).sort()"), [
        "key",
        "name",
        "size",
        "state",
    ]);
    await page.evaluate(`(await import('/theme.js')).setPrefs({quoteStyle:'separate'})`);
    await see(`!document.querySelector('.composer').dataset.quoteStyle`);
    await page.evaluate(`(await import('/store.js')).quoteReply('Keep this strip')`);
    await see(`${state}.strips[0]?.text === 'Keep this strip'`);
    await page.evaluate(
        `window.oldStrip = outline.model.strips[0]; outline.actions.removeQuote(oldStrip)`,
    );
    await see(`!${state}.strips.length`);
    await page.evaluate(`(await import('/store.js')).quoteReply('Separate release note')`);
    await see(`${state}.strips[0]?.text === 'Separate release note'`);
    await page.evaluate(`outline.actions.removeQuote(oldStrip)`);
    const draft = await read("outline.model.text");

    await page.reload();
    await see(
        `${edit} && ${state}?.attachments[0]?.state === 'done' && ${state}.text === ${JSON.stringify(draft)}`,
    );
    await page.evaluate(`
        outline.actions.focus();
        ${edit}.dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}));
    `);
    await see(`${state}.composing`);
    await page.press("Enter");
    await page.evaluate(
        `${edit}.dispatchEvent(new CompositionEvent('compositionend', {bubbles:true}))`,
    );
    await see(`!${state}.composing`);
    assert.deepEqual(sent, []);
    // Lose a real receipt. The next user gesture must recover it, not start a second run.
    await page.evaluate(`
        const original = window.fetch;
        window.requests = [];
        window.abortUrls = [];
        window.fetch = async (url, init) => {
            if (String(url).endsWith('/abort')) abortUrls.push(url);
            const response = await original(url, init);
            if (String(url).endsWith('/submit')) {
                requests.push([JSON.parse(init.body).requestId, (await response.clone().json()).submissionId]);
                if (requests.length === 1) throw new Error('Lost editor receipt');
            }
            return response;
        };
    `);
    await page.press("Ctrl+Enter");
    await see(`requests.length === 1 && !${state}.sending && ${state}.canSubmit`);
    await page.press("Ctrl+Enter");
    await see(
        `requests.length === 2 && ${state}.text === '' && !${state}.attachments.length && document.querySelector('.stop-button')`,
    );
    assert.equal(
        await read("requests[0].every((value,i) => value != null && value === requests[1][i])"),
        true,
    );
    await until(() => sent.length > 0, "submission reached the model");
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /steps.md/);
    assert.match(sent[0]!, /Before release/);
    assert.match(sent[0]!, /Separate release note/);
    assert.doesNotMatch(sent[0]!, /Keep this strip/);
    // The chosen provider can add controls, not impersonate a press or relabel a Stop as Queue.
    await page.evaluate(`
        const root = ${edit}.parentElement;
        window.stopPresses = [];
        for (const action of ['mode', 'stop']) {
            const button = document.createElement('button');
            button.id = 'editor-' + action;
            button.textContent = action;
            button.setAttribute('data-composer-' + action, action === 'mode' ? 'followUp' : '');
            button.onclick = event => {
                if (event.isTrusted && action === 'stop') stopPresses.push(outline.model.canStop);
                outline.actions.stop(event);
                outline.actions.setMode('interrupt', event);
                outline.actions.setMode('followUp', event);
                outline.actions.stop(event);
            };
            root.append(button);
            button.click();
        }
    `);
    await see(`${state}.canStop && ${state}.mode === 'steer'`);
    assert.equal(stops, 0);
    await click("#editor-mode");
    await see(`${state}.mode === 'followUp'`);
    await input("Next task");
    await page.press("Enter");
    await see(`document.querySelector('.queued-mode')?.textContent.includes('Queue')`);
    await click(".mode-switch button:nth-of-type(1)");
    await input("Follow this first");
    await click(".composer .send-button.ready");
    await see(
        `[...document.querySelectorAll('.queued-mode')].some(e => e.textContent.includes('Steer'))`,
    );
    await see(`${state}.queue.length === 2 && ${state}.queue.some(x => x.mode === 'steer')`);
    assert.deepEqual(await read(`outline.model.queue.find(x => x.mode === 'followUp')`), {
        mine: true,
        mode: "followUp",
    });
    // A real Stop press during reauthorization must not abort this run or a later one.
    await suspend();
    await see(
        `!${state}.canStop && !${state}.queue.length && !document.querySelector('.queued-mode, .stop-button') && ${edit} === fieldBefore`,
    );
    await page.evaluate(`document.querySelector('#editor-stop').focus()`);
    await page.press("Enter");
    assert.deepEqual(await read("stopPresses"), [false]);
    pingOnly = false;
    await page.evaluate(reconnect);
    await see(
        `${state}.online && ${state}.canStop && ${state}.queue.length === 2 && ${edit} === fieldBefore`,
    );
    assert.equal(stops, 0);
    await page.evaluate(`document.querySelector('#editor-stop').focus()`);
    await page.press("Enter");
    assert.deepEqual(await read("stopPresses"), [false, true]);
    assert.deepEqual(await read("abortUrls"), [`/api/c/${id}/abort`]);
    await until(() => stops >= 1, "one host Stop from the editor");
    assert.equal(stops, 1);
    waiting.resolve();
    await see(`!${state}.busy && !${state}.sending`);
    await page.setViewport(VIEWPORTS.mobile);
    await page.reload();
    await see(`${edit} && ${state}?.touch`);
    await input("New line");
    await see(`${state}.text === 'New line' && ${state}.focused`);
    await page.press("Enter");
    assert.deepEqual(await read(`[${state}.text,${state}.start,${state}.end]`), [
        "New line\n",
        9,
        9,
    ]);
    // A child can also break without re-rendering the provider. Offer the original draft first.
    await page.evaluate(`${edit}.removeAttribute('data-composer-input')`);
    await see(`${native}?.value === 'New line\\n'`);
    await page.reload();
    await see(`${edit} && ${state}?.text === 'New line\\n'`);
    await input("Keep this");
    await page.evaluate(`
        window.stale = outline.actions;
        stale.select(1,4,'backward');
        ${edit}.dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}));
    `);
    await see(`${state}.composing`);
    await enable("outline.ts", false);
    await see(`${native}?.value === 'Keep this' && !${edit}`);
    await page.evaluate(`stale.edit('retired')`);
    assert.deepEqual(
        await read(`[${native}.value,${native}.selectionStart,${native}.selectionEnd]`),
        ["Keep this", 1, 4],
    );
});
