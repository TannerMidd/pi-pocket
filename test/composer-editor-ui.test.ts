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
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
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
    await page.type({ selector: stock }, "Review steps");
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
    await page.press("Ctrl+z");
    await see(`${state}.text === '- [ ] Review steps'`);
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
        window.fetch = async (url, init) => {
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
    await click(".mode-switch button:nth-of-type(2)");
    await input("Next task");
    await page.press("Enter");
    await see(`document.querySelector('.queued-mode')?.textContent.includes('Queue')`);
    await click(".mode-switch button:nth-of-type(1)");
    await input("Follow this first");
    await click(".composer .send-button.ready");
    await see(
        `[...document.querySelectorAll('.queued-mode')].some(e => e.textContent.includes('Steer'))`,
    );
    await click(".composer .stop-button");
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
