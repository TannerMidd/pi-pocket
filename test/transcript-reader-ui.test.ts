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
            .replace("...${model.transcript}", "...${globalThis.card = model.transcript}"),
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
                arguments: { code: "print('old')", password: "HIDDEN" },
            },
        ]),
        toolResultTurn("older", "codemode", "old output", {
            details: {
                calls: [{ name: "bash", durationMs: 94, status: "error", error: "gone" }],
                notes: "x".repeat(5200),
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
    const sent = say(app, id, "Authored here");

    await see(`timeline.live.blocks.some(item => item.text?.includes('streaming'))`);
    await sent;
    await see(`timeline.entries.some(item => item.text === 'Authored here' && item.author?.mine)`);
    await see(`!timeline.live.busy`);
    await page.evaluate(`
        const {store} = await import('/store.js');
        const {view} = store.state;
        const blocks = [{type:'toolCall', id:'live', name:'bash', args:{command:'running now', password:'HIDDEN'}}];
        store.set({view: {...view, live: {busy:true, generation:{attempt:1, message:{blocks}}, tools:[{callId:'live',name:'bash',status:'running',output:'new chunk'}]}}});
    `);
    await see(`${present(".trace")}?.innerText.includes('new chunk')`);
    assert.equal(await read(`JSON.stringify(timeline).includes('HIDDEN')`), false);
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
    assert.equal(await read(`!!${present('[data-call-id="new"] .step-body')}`), false);
    await app.setExtensionEnabled(owner(app), "trace.ts", false);
    await see(present('[data-call-id="new"] .step-head'));
    assert.equal(
        await read(`await card.full().then(() => false, () => card.signal.aborted)`),
        true,
    );
    assert.equal(await read(`!!${present(".trace, .trace-call")}`), false);
});
