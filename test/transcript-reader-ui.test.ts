// Real drop-in, host history routes, phone Chromium and genuine radio presses. Only the test drop-in
// saves its props and old handles for the negative assertions.
import {
    cleanUp,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";
import {
    appendTurns,
    assistantTurn,
    compactionTurn,
    toolResultTurn,
    userTurn,
} from "./recall-helpers.ts";

after(cleanUp);

test("a local transcript grant reads across compaction, streams, retires and falls back", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium");

        return;
    }

    const drop = join(root, "data", "extensions");
    const example = join(import.meta.dirname, "../docs/examples/trace");

    mkdirSync(drop, { recursive: true });
    writeFileSync(join(drop, "trace.ts"), readFileSync(`${example}.ts`, "utf8"));
    writeFileSync(
        join(drop, "trace.js"),
        readFileSync(`${example}.js`, "utf8")
            .replace(
                "function Timeline({ reader }) {",
                "function Timeline({ reader }) { globalThis.timeline = reader;",
            )
            .replace("...${model.transcript}", "...${globalThis.card = model.transcript}")
            .replace(
                "({ model, BuiltIn }) =>\n            model.transcript",
                "({ model, BuiltIn, actions }) => (globalThis.pageActions = actions, model.transcript)",
            ),
    );
    const app = await openApp(
        scriptedModel(() => fauxAssistantMessage([fauxText("streaming ".repeat(1600))])),
    );
    const listen = { host: loopback, port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));
    const tabs = new Browsers({
        dataDir: join(root, "tabs"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await tabs.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await app.setExtensionEnabled(owner(app), "trace.ts", true);
    assert.equal(
        app.webs
            .clients({ role: "viewer", sessions: ["1"] })
            .some((client) => client.module === "trace"),
        false,
    );
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    const id = await newSession(app);
    const other = await newSession(app);
    const [foreign] = await appendTurns(app, other, [userTurn("Another session")]);
    const [first, command, result, photo, last] = await appendTurns(app, id, [
        userTurn("Before compaction"),
        assistantTurn([
            { type: "thinking", thinking: "HIDDEN" },
            {
                type: "toolCall",
                name: "codemode",
                id: "older",
                arguments: { code: "print('old')", patch: "+approved", password: "HIDDEN" },
            },
        ]),
        toolResultTurn("older", "codemode", "old output", {
            details: {
                calls: [{ name: "bash", durationMs: 94, status: "error", error: "gone" }],
                notes: "x".repeat(5200),
                patch: { changes: ["+saved"], token: "HIDDEN" },
                apiKey: "HIDDEN",
            },
        }),
        userTurn([
            { type: "text", text: "Photo" },
            { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ]),
        assistantTurn("Done"),
    ]);

    await appendTurns(app, id, [
        compactionTurn(last!, "After compaction"),
        userTurn("Current"),
        assistantTurn([
            { type: "toolCall", name: "bash", id: "new", arguments: { command: "echo now" } },
        ]),
        toolResultTurn("new", "bash", "now"),
        assistantTurn("Finished"),
    ]);
    const page = await tabs.open(1, {
        viewport: { width: 390, height: 844, scale: 2, mobile: true },
    });
    const read = async (value: string) =>
        JSON.parse(await page.evaluate(`return JSON.stringify(${value})`));
    const see = (value: string) => until(async () => read(`Boolean(${value})`), value, 10_000);
    const present = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;

    const select = async (area: string, disclosure: string) => {
        await page.evaluate(
            `(await import('/store.js')).openSheet({ type: 'appearance', tab: 'layout', area: '${area}' })`,
        );
        const target = `[data-area="${area}"] .layout-choice:last-of-type`;

        await see(`${present(target)}?.innerText.includes('${disclosure}')`);
        const granted = `(await import('/views.js')).viewAccess('${area}', 'transcript')`;

        await page.evaluate(`${present(target + " input")}.click()`);
        assert.equal(await read(granted), false, "a synthetic press cannot grant access");
        await page.evaluate(`${present(target + " input")}.focus()`);
        await page.press("Space");
        await see(granted);
        await page.evaluate(`(await import('/store.js')).closeSheet()`);
        await see(`!document.querySelector('.sheet-host')`);
    };

    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see(present(".activity-head"));
    const slot = "pocket-transcript.tool/bash";
    const choose = "(await import('/view-choices.js')).setViewChoice";

    await page.evaluate(`${choose}('conversation', 'ext:trace:events')`);
    assert.equal(await read(`(await import('/views.js')).hasView('conversation')`), false);
    await select("conversation", "Reads session history");
    await see(`${present(".trace")}?.innerText.includes('echo now')`);
    await page.navigate(`${base}/s/${id}?reload=1`);
    await see(`${present(".trace")}?.innerText.includes('echo now')`);
    assert.equal(await read(`!!${present(".activity-head, .step-body")}`), false);
    assert.equal(await read(`document.documentElement.scrollWidth <= innerWidth`), true);
    assert.equal(
        await read(`globalThis.timeline.entries.some(item => item.id === ${first})`),
        false,
    );
    await page.click({ selector: ".trace nav .link" });
    await see(`${present(".trace")}?.innerText.includes('old output')`);
    await page.click({ selector: ".trace nav .button" });
    await see(`!${present(`.trace #entry-${first}`)}`);
    await page.click({ selector: ".trace nav button:last-child" });
    await see(`${present(`.trace #entry-${command}`)}.getBoundingClientRect().top < innerHeight`);
    await page.click({ selector: `#entry-${command} button.link` });
    await page.click({ selector: ".trace nav .button" });
    await see(`${present(".trace")}?.innerText.includes('94 ms')`);
    assert.equal(
        await read(`JSON.stringify(await timeline.page({around: ${result}})).includes('HIDDEN')`),
        false,
    );
    assert.equal(await read(`(await timeline.entry(${result})).nested[0].error`), "gone");
    assert.equal(
        await read(`(await timeline.entry(${command})).blocks.at(-1).args.patch`),
        "+approved",
    );
    assert.deepEqual(await read(`(await timeline.entry(${result})).details.patch`), {
        changes: ["+saved"],
    });
    assert.equal(
        await read(`JSON.stringify(await timeline.entry(${result})).includes('HIDDEN')`),
        false,
    );
    assert.equal(
        await read(`await (await import('/chat.js')).jumpToHistoricalEntry(${command})`),
        true,
    );
    assert.equal(await read(`!!${present(`.trace #entry-${command}`)}`), true);
    assert.equal(await read(`(await timeline.image(${photo}, 0)).type`), "image/png");
    assert.equal(await read(`(await timeline.page({before: ${first}})).length`), 0);
    assert.equal(
        await read(`await timeline.entry(${foreign}).then(() => false, () => true)`),
        true,
    );
    // Keep a real reconnect between its open/ping and its authorized view. Do not publish a
    // fresh reader for the old cached session. A visible interruption must remove the drawing.
    await page.evaluate(`
        const {reconnectNow} = await import('/store.js');
        globalThis.traceNode = document.querySelector('.trace');
        const Source = EventSource;
        globalThis.EventSource = class extends Source {
            constructor(...args) {
                super(...args);
                globalThis.stream = this;
                this.addEventListener('hello', event => {
                    globalThis.resumeHello = () => this.dispatchEvent(new MessageEvent('hello', {data:event.data}));
                }, {once:true});
                this.addEventListener('view', event => {
                    event.stopImmediatePropagation();
                    globalThis.resumeView = () => this.dispatchEvent(new MessageEvent('view', {data:event.data}));
                }, {once:true});
            }
        };
        globalThis.lost = timeline;
        globalThis.pending = lost.page().then(() => 'leaked', e => e.name);
        reconnectNow();
        globalThis.EventSource = Source;
    `);
    await see(`globalThis.resumeView && stream.readyState === 1`);
    assert.equal(await read(`await pending`), "AbortError");
    assert.equal(await read(`(await import('/store.js')).viewSynced(${id})`), false);
    await see(`!traceNode.isConnected && !${present(".trace")}`);
    assert.equal(await read(`timeline === lost && lost.signal.aborted`), true);
    await page.evaluate(`resumeView()`);
    await see(`timeline.signal !== lost.signal && !timeline.signal.aborted`);
    assert.equal(await read(`(await timeline.entry(${result})).nested[0].error`), "gone");
    assert.equal(await read(`await lost.page().then(() => false, () => true)`), true);
    assert.equal(await read(`!!${present(`.trace #entry-${command}`)}`), false);
    // A same-render reconnect renews the reader and its actions, but keeps local presentation state.
    await page.click({ selector: ".trace nav .link" });
    await see(`${present(".trace")}?.innerText.includes('old output')`);
    await page.click({ selector: ".trace nav .button" });
    await see(`${present(".trace nav .button")}?.getAttribute('aria-pressed') === 'true'`);
    await page.evaluate(`
        globalThis.traceNode = document.querySelector('.trace');
        globalThis.lost = timeline;
        globalThis.staleActions = pageActions;
        stream.dispatchEvent(new Event('error'));
        stream.dispatchEvent(new Event('open'));
        stream.dispatchEvent(new MessageEvent('ping', {data:'{}'}));
        resumeHello();
        resumeView();
    `);
    await see(`lost.signal.aborted && timeline.signal !== lost.signal && !timeline.signal.aborted`);
    assert.equal(
        await read(
            `traceNode.isConnected && traceNode.innerText.includes('old output') && traceNode.querySelector('[aria-pressed=true]') !== null`,
        ),
        true,
    );
    await page.evaluate(`
        const {store} = await import('/store.js');
        store.set({history:[]});
        staleActions.current();
    `);
    assert.deepEqual(await read(`(await import('/store.js')).store.state.history`), []);
    await page.evaluate(`pageActions.current()`);
    assert.equal(await read(`(await import('/store.js')).store.state.history`), null);
    await page.click({ selector: ".trace nav .button" });
    // Keep recovery outside a fully independent body. Neither an answer nor an interrupted
    // call may force the stock rows or dismiss the person's debugger.
    await page.evaluate(`
        const {store} = await import('/store.js');
        const {view} = store.state;
        globalThis.endRun = reason => {
            const entries = new Map(view.entries);
            const order = reason === 'call' ? view.order.slice(0,-1) : view.order;
            const last = order.at(-1);
            entries.set(last, {...entries.get(last), ...(reason === 'call'
                ? {text:'Operation aborted',isError:true}
                : {stopReason:reason, error:reason === 'error' ? 'Failed example' : undefined})});
            store.set({view: reason ? {...view, entries, order} : view});
        };
    `);

    for (const reason of ["error", "aborted", "call"]) {
        await page.evaluate(`endRun('${reason}')`);
        await see(
            `${present(".transcript > .reply .turn-recovery")}?.innerText.includes('${reason === "error" ? "Resend" : "Continue"}')`,
        );

        if (reason === "call") {
            await see(`timeline.entries.at(-1).kind === 'toolResult'`);
        }

        assert.equal(await read(`document.querySelectorAll('.turn-recovery').length`), 1);
        assert.equal(
            await read(`traceNode.isConnected && !${present(".activity-head, .step-body")}`),
            true,
        );
        await page.evaluate(`endRun()`);
        await see(`!${present(".turn-recovery")}`);
    }

    const sent = say(app, id, "Authored here");

    await see(`timeline.live.blocks.some(item => item.text?.includes('streaming'))`);
    await sent;
    await see(`timeline.entries.some(item => item.text === 'Authored here' && item.author?.mine)`);
    await see(`!timeline.live.busy`);
    await page.evaluate(`
        const {store} = await import('/store.js');
        const {view} = store.state;
        const blocks = [{type:'toolCall', id:'live', name:'bash', args:{command:'running now', password:'HIDDEN'}}];
        blocks.push({type:'toolCall', id:'private', name:'apply_customization', args:{patch:'HIDDEN'}});
        const tools = [
            {callId:'live',name:'bash',status:'running',output:'new chunk',details:{patch:'+live'}},
            {callId:'private',name:'edit',status:'running',details:{diff:'+display',patch:'HIDDEN'}},
        ];
        store.set({view: {...view, live: {busy:true, generation:{attempt:1, message:{blocks}}, tools}}});
    `);
    await see(`${present(".trace")}?.innerText.includes('new chunk')`);
    assert.equal(await read(`JSON.stringify(timeline).includes('HIDDEN')`), false);
    assert.deepEqual(await read(`timeline.live.tools.map(tool => tool.details)`), [
        { patch: "+live" },
        { diff: "+display" },
    ]);
    // Hold a real read over A → B → A within one render. No response may survive that visit.
    await page.evaluate(`
        const {store} = await import('/store.js');
        const saved = store.state.conversationId;
        globalThis.old = timeline;
        globalThis.pending = old.entry(${result}).then(() => 'leaked', error => error.name);
        store.set({conversationId:${other}});
        store.set({conversationId:saved,view:{...store.state.view,live:{busy:false}}});
    `);
    assert.equal(await read(`await pending`), "AbortError");
    assert.equal(await read(`await old.page().then(() => false, () => old.signal.aborted)`), true);
    await see(`timeline !== old`);
    assert.equal(await read(`!!${present(`.trace #entry-${command}`)}`), false);
    await page.evaluate(`
        const { store } = await import('/store.js');
        const { server } = store.state;
        globalThis.beforeUpdate = timeline;
        const ui = server.ui.map(item => item.module === 'trace' ? {...item, transcript:'view'} : item);
        store.set({server:{...server,ui}});
        store.set({server});
    `);
    assert.equal(await read(`beforeUpdate.signal.aborted`), true);
    await see(present(".activity-head"));
    await select("conversation", "Reads session history");
    await see(present(".trace"));
    await page.evaluate(
        `${choose}('conversation', null); ${choose}('conversation', 'ext:trace:events')`,
    );
    await see(present(".activity-head"));
    assert.equal(await read(`!!${present(".trace")}`), false);
    await select(slot, "Reads tool inputs");
    await page.evaluate(
        `for (const b of document.querySelectorAll('.activity-head[aria-expanded="false"]')) b.click()`,
    );
    await see(present('[data-call-id="new"] .trace-call'));
    assert.equal(await read(`(await card.full()).input.args.command`), "echo now");
    assert.equal(await read(`'page' in card || 'entry' in card`), false);
    await page.evaluate(`
        globalThis.oldCard = card;
        (await import('/store.js')).reconnectNow();
    `);
    await see(`oldCard.signal.aborted && card.signal !== oldCard.signal && !card.signal.aborted`);
    assert.equal(await read(`(await card.full()).input.args.command`), "echo now");
    assert.equal(await read(`!!${present('[data-call-id="new"] .step-body')}`), false);
    await app.setExtensionEnabled(owner(app), "trace.ts", false);
    await see(present('[data-call-id="new"] .step-head'));
    assert.equal(
        await read(`await card.full().then(() => false, () => card.signal.aborted)`),
        true,
    );
    assert.equal(await read(`!!${present(".trace, .trace-call")}`), false);
});
