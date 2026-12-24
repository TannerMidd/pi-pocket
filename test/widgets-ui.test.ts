import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import {
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";

const real = { skip: findBrowser() === undefined ? "no Chromium-based browser" : false };

const { parseWidgetVersion } = (await import(
    new URL("../web/panel-layout.js", import.meta.url).href
)) as { parseWidgetVersion: (text: string) => number };

after(cleanUp);

test("widget links accept only canonical whole version numbers", () => {
    assert.equal(parseWidgetVersion("1"), 1);
    assert.equal(parseWidgetVersion("12"), 12);
    assert.equal(parseWidgetVersion(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);

    for (const bad of [
        "0",
        "01",
        "1.0",
        "1e0",
        "1E2",
        "+1",
        "-1",
        " 1",
        "1 ",
        "",
        "one",
        "9007199254740992",
    ]) {
        assert.ok(Number.isNaN(parseWidgetVersion(bad)), bad);
    }
});

function controls(page: BrowserPage) {
    const read = (expression: string) => page.evaluate(`return String(${expression})`);
    const see = (expression: string) =>
        until(async () => (await read(expression)) === "true", expression);
    const visible = (selector: string) =>
        see(`!!document.querySelector(${JSON.stringify(selector)})`);

    const click = async (selector: string) => {
        await visible(selector);
        await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    };

    const choose = async (selector: string, value: string) => {
        await visible(selector);
        await page.evaluate(`{
            const field = document.querySelector(${JSON.stringify(selector)});
            field.value = ${JSON.stringify(value)};
            field.dispatchEvent(new Event('change', {bubbles:true}));
        }`);
    };

    const button = async (selector: string, label: string) => {
        const find = `[...document.querySelectorAll(${JSON.stringify(selector + " button:not(:disabled)")})].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;

        await see(`!!${find}`);
        await page.evaluate(`${find}.click()`);
    };

    return { read, see, click, choose, button, visible };
}

async function checkFrameBoundary(page: BrowserPage) {
    const result = await page.evaluate(`return await (async () => {
        const {attachWidget} = await import('/widget-bridge.js');
        const {store} = await import('/store.js');
        const frame = Object.assign(new EventTarget(), {contentWindow: window, isConnected:true, ownerDocument: document});
        const channel = 'pocket-html-widget';
        const ready = {channel, kind:'ready', ticket:'fixture', thing:'test', version:1};
        const {port1,port2} = new MessageChannel();
        const messages = [];
        const calls = [];
        const saved = window.fetch;
        let loads = 0, failures = 0;
        const bridge = attachWidget(frame, {
            id:'test', version:1, url:'/widget/frame/test/1?t=fixture', current:()=>true,
            report:()=>{}, loaded:()=>loads++, failed:()=>failures++,
        });
        const update = snapshot => bridge.update({
            online:true, people:[{personId:'guest', name:'Jamie', since:1, value:{count:1}}], snapshot,
        });
        const dispatch = (data, extras={}) => window.dispatchEvent(new MessageEvent('message',{
            origin:'null', data, source:window, ports:[port2], ...extras,
        }));
        const change = (id, revision, after) => port1.postMessage({channel,kind:'change',id,revision,after,ops:[['s',['key'],id]]});
        const wait = async predicate => {
            for (let i=0; i<200; i++) {
                if (predicate()) return;
                await new Promise(resolve => setTimeout(resolve,5));
            }
            throw Error('Unexpected widget bridge messages: ' + JSON.stringify(messages));
        };
        port1.onmessage = ({data}) => messages.push(data);
        try {
            update({value:{}, revision:0});
            dispatch(ready, {origin:location.origin});
            dispatch(ready, {source:null});
            dispatch(ready, {ports:[]});
            dispatch({...ready, ticket:'wrong'});
            dispatch({...ready, thing:'other'});
            dispatch({...ready, version:[1]});
            dispatch({...ready, version:2});
            if (loads) return 'bad handshake';
            dispatch(ready);
            dispatch(ready);
            frame.dispatchEvent(new Event('load'));
            await wait(() => messages.some(m => m.kind === 'state'));
            window.fetch = async (url, options) => {
                if (url !== '/api/things/test/state') return saved(url,options);
                const body = JSON.parse(options.body);
                const revision = body.expectedRevision + 1;
                calls.push(body.expectedRevision);
                if (revision === 1) await new Promise(resolve => setTimeout(resolve,30));
                if (revision === 3 || revision === 4) {
                    update({revision, requestId:body.requestId, by:{id:revision===3 ? 'other' : store.state.me.id}, value:{key:revision}});
                    throw Error('Lost response');
                }
                return Response.json({revision,value:{key:revision}});
            };
            change('first',0);
            change('stale',0);
            change('second',1,'first');
            await wait(() => messages.filter(m => m.kind === 'changed').length === 3);
            change('wrong-author',2);
            await wait(() => messages.some(m => m.id === 'wrong-author'));
            change('orphan',3,'wrong-author');
            change('our-author',3);
            await wait(() => messages.some(m => m.id === 'our-author'));
            frame.dispatchEvent(new Event('load'));
            dispatch(ready);
            change('gone',4);
            await new Promise(resolve => setTimeout(resolve,20));
            const presenceNotices = messages.filter(m => m.kind === 'presence').length;
            return JSON.stringify({loads,failures,calls,presenceNotices,results:Object.fromEntries(messages.filter(m=>m.kind==='changed').map(m=>[m.id,m.ok]))});
        } finally {
            window.fetch = saved;
            bridge.dispose();
            port1.close();
        }
    })()`);

    assert.deepEqual(JSON.parse(result), {
        loads: 1,
        failures: 1,
        calls: [0, 1, 2, 3],
        presenceNotices: 1,
        results: {
            first: true,
            stale: false,
            second: true,
            "wrong-author": false,
            orphan: false,
            "our-author": true,
        },
    });
}

const source = `<!doctype html><title>Counter</title><p>Counter</p><script>
    pi.state.watch(s => pi.presence.set({count:s.count || 0, isolated: !canReadParent()}));
    function canReadParent() { try { return !!parent.document; } catch { return false; } }
    pi.state.get().then(async state => {
        if (!state.count) {
            await pi.state.change(draft => { draft.count = 1; });
        }
    });
</script>`;

test("Web Widgets: two people, pinned history, sends, revocation and reopening", real, async () => {
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request as never);

        if (role === "user" && text === "make it") {
            return fauxAssistantMessage(
                [fauxToolCall("widget", { action: "make", name: "Counter", html: source })],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage(
            text.includes("<widget-send") ? "Plain text received." : "Plain text ready.",
        );
    });
    const app = await openApp(model);
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "widget-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    try {
        const session = await newSession(app);
        const other = await newSession(app);

        await say(app, session, "make it");
        const guest = app.config.addUser("Jamie", "guest");

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const page = await browsers.open(1);
        const phone = await browsers.open(2);
        const { read, see, click, button, choose, visible } = controls(page);
        const viewer = controls(phone);
        const sheet = ".sheet:not([data-state=closing])";
        const box = ".widget-box:not([inert])";

        /** The widget's menu, then one of its lines. */
        const pick = async (label: string, on = { click, button }) => {
            await on.click(`${box} .widget-do [aria-label=More]`);
            await on.button(".widget-moves", label);
        };

        const share = async () => {
            await pick("Share…");
            await click(`${sheet} details:nth-of-type(2) > summary`);
        };

        const close = async () => {
            await click(`${sheet} button[aria-label=Close]`);
            await see(`!document.querySelector('.sheet')`);
        };

        await phone.setViewport(VIEWPORTS.mobile);
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
        await page.navigate(`${base}/s/${session}`);
        // The library's copy of a page has what it looks like, and nothing that runs, loads, or was typed.
        const still = await page.evaluate(`return (await import('/widget-picture.js')).stillOf(
            '<style>p{color:red}</style><p onclick="go()">Seen</p><scr' + 'ipt>go()</scr' + 'ipt>' +
            '<input value="typed"><input type="password" value="typed"><textarea>typed</textarea>' +
            '<div contenteditable>typed</div><img src="https://example.com/a.png"><a href="javascript:go()">Link</a>')`);

        assert.match(still, /p\{color:red\}/);
        assert.match(still, /Seen/);
        assert.doesNotMatch(still, /go\(\)|typed|example\.com|<script/);
        await click(".widget-open");
        await visible(".widget-frame");
        const id = await read(`(await import('/store.js')).store.state.widgets.widgets[0].id`);
        const path = `/api/things/${id}`;
        const get = (key: string) => `(await (await fetch('${path}/${key}')).json())`;

        assert.equal(
            await read(`document.querySelector('.widget-frame').getAttribute('sandbox')`),
            "allow-scripts allow-modals",
        );
        await see(`${get("state")}.value.count === 1`);
        await see(`${get("presence")}.people[0]?.value?.isolated === true`);
        await checkFrameBoundary(page);
        await share();
        await click(`${sheet} details:first-of-type > summary`);
        const scope = `${sheet} details:first-of-type select`;

        await choose(scope, "shared");
        // Another admin changes scope. Refreshing grants must not attach that revision to our stale fields.
        await app.things.update(owner(app), id, { scope: "session", conversationId: session });
        await choose(`${sheet} details:nth-of-type(2) select`, guest.user.id);
        await button(sheet, "Set access");
        await visible("[aria-label='Remove grant for Jamie']");
        await see(
            `document.querySelector('.sheet').innerText.includes('Discard edits and reload')`,
        );
        assert.equal(
            await read(`document.querySelector('.sheet details:first-of-type .primary').disabled`),
            "true",
        );
        assert.equal(
            await read(`document.querySelector('.sheet details:first-of-type select').value`),
            "shared",
        );
        await button(sheet, "Discard edits and reload");
        await see(
            `document.querySelector('.sheet details:first-of-type select').value === 'session'`,
        );
        assert.equal((await app.things.get(owner(app), id)).thing.conversationId, session);
        await choose(scope, "private");
        await button(sheet, "Save settings");
        await see(
            `document.querySelector('.sheet details:first-of-type summary').innerText.includes('private')`,
        );
        // A save in flight disables settings, and its response must not clear a newer edit.
        await page.evaluate(`{
            const field = document.querySelector('.sheet details:first-of-type input');
            field.value = 'Counter pending';
            field.dispatchEvent(new Event('input', {bubbles: true}));
        }`);
        await page.evaluate(`{
            const send = window.fetch.bind(window);
            window.__patchSeen = false;
            window.__releasePatch = null;
            window.__restoreFetch = () => { window.fetch = send; };
            window.fetch = async (url, init = {}) => {
                if (url === '${path}' && init.method === 'PATCH' && !window.__patchSeen) {
                    window.__patchSeen = true;
                    await new Promise(resolve => { window.__releasePatch = resolve; });
                }
                return send(url, init);
            };
        }`);
        await button(sheet, "Save settings");
        await see(`window.__patchSeen === true`);
        await see(
            `[...document.querySelectorAll('.sheet details:first-of-type input, .sheet details:first-of-type select')].every(field => field.disabled)`,
        );
        await page.evaluate(`{
            const field = document.querySelector('.sheet details:first-of-type input');
            field.value = 'Counter newer edit';
            field.dispatchEvent(new Event('input', {bubbles: true}));
        }`);
        await page.evaluate(`window.__releasePatch()`);
        await see(
            `document.querySelector('.sheet details:first-of-type input').value === 'Counter newer edit'`,
        );
        await see(
            `document.querySelector('.sheet').innerText.includes('Discard edits and reload')`,
        );
        await button(sheet, "Discard edits and reload");
        await see(
            `document.querySelector('.sheet details:first-of-type input').value === 'Counter pending'`,
        );
        await page.evaluate(`window.__restoreFetch()`);
        // Disconnect and a failed refresh keep the settings draft for a retry.
        await page.evaluate(`{
            const field = document.querySelector('.sheet details:first-of-type input');
            field.value = 'Counter retained through reconnect';
            field.dispatchEvent(new Event('input', {bubbles: true}));
        }`);
        await see(
            `document.querySelector('.sheet details:first-of-type input').value === 'Counter retained through reconnect'`,
        );
        await page.evaluate(`(await import('/store.js')).store.set({connection: 'closed'})`);
        await see(`document.querySelector('.sheet').innerText.includes('Offline. Reconnecting…')`);
        await see(`!document.querySelector('.sheet details:first-of-type')`);
        await page.evaluate(`{
            const send = window.fetch.bind(window);
            window.fetch = async (url, init = {}) => {
                if (url === '${path}/shares' && (!init.method || init.method === 'GET')) {
                    window.fetch = send;
                    return new Response(JSON.stringify({error: 'Refresh failed in test'}), {
                        status: 503,
                        headers: {'content-type': 'application/json'},
                    });
                }
                return send(url, init);
            };
            (await import('/store.js')).store.set({connection: 'open'});
        }`);
        await see(`document.querySelector('.sheet').innerText.includes('Refresh failed in test')`);
        await see(`!document.querySelector('.sheet details:first-of-type')`);
        await button(sheet, "Retry");
        await see(
            `document.querySelector('.sheet details:first-of-type input')?.value === 'Counter retained through reconnect'`,
        );
        await button(sheet, "Save settings");
        await see(`
            !document.querySelector('.sheet details:first-of-type input').disabled &&
            document.querySelector('.sheet details:first-of-type .primary').disabled
        `);
        // A delayed save and a failed reconnect refresh must not build partial state or drop the draft.
        await click(`${sheet} details:nth-of-type(3) > summary`);
        await button(sheet, "Create public link");
        await visible("input[aria-label='Public link']");
        await choose(scope, "session");
        await see(`document.querySelectorAll('.sheet details:first-of-type select').length === 2`);
        await page.evaluate(`{
            const field = document.querySelector('.sheet details:first-of-type input');
            field.value = 'Counter race pending';
            field.dispatchEvent(new Event('input', {bubbles: true}));
        }`);
        await page.evaluate(`{
            const send = window.fetch.bind(window);
            window.__racePatchSeen = false;
            window.__releaseRacePatch = null;
            window.__raceShareFailures = 0;
            window.__failRaceShares = true;
            window.__restoreRaceFetch = () => { window.fetch = send; };
            window.fetch = async (url, init = {}) => {
                if (url === '${path}' && init.method === 'PATCH' && !window.__racePatchSeen) {
                    window.__racePatchSeen = true;
                    await new Promise(resolve => { window.__releaseRacePatch = resolve; });
                }
                if (window.__failRaceShares && url === '${path}/shares' && (!init.method || init.method === 'GET')) {
                    window.__raceShareFailures++;
                    return new Response(JSON.stringify({error: 'Race refresh failed in test'}), {
                        status: 503,
                        headers: {'content-type': 'application/json'},
                    });
                }
                return send(url, init);
            };
        }`);
        await button(sheet, "Save settings");
        await see(`window.__racePatchSeen === true`);
        await see(`
            [...document.querySelectorAll('.sheet details:first-of-type input, .sheet details:first-of-type select')].every(field => field.disabled) &&
            document.querySelectorAll('.sheet details:first-of-type select').length === 2 &&
            document.querySelector("[aria-label='Remove grant for Jamie']")?.disabled === true &&
            [...document.querySelectorAll('.sheet details:nth-of-type(3) button')].filter(b => ['Create public link', 'Revoke'].includes(b.textContent.trim())).every(b => b.disabled)
        `);
        await page.evaluate(`(await import('/store.js')).store.set({connection: 'closed'})`);
        await see(`document.querySelector('.sheet').innerText.includes('Offline. Reconnecting…')`);
        await page.evaluate(`(await import('/store.js')).store.set({connection: 'open'})`);
        await see(
            `document.querySelector('.sheet').innerText.includes('Race refresh failed in test')`,
        );
        await see(`!document.querySelector('.sheet details:first-of-type')`);
        await page.evaluate(`window.__releaseRacePatch()`);
        await see(`window.__raceShareFailures >= 2`);
        await see(
            `document.querySelector('.sheet').innerText.includes('Race refresh failed in test')`,
        );
        await see(`!document.querySelector('.sheet details:first-of-type')`);
        await app.things.update(owner(app), id, {
            name: "Counter changed elsewhere",
            scope: "private",
        });
        await page.evaluate(`window.__failRaceShares = false`);
        await button(sheet, "Retry");
        await see(
            `document.querySelector('.sheet details:first-of-type input')?.value === 'Counter race pending'`,
        );
        await click(`${sheet} details:first-of-type > summary`);
        await see(
            `document.querySelector('.sheet').innerText.includes('Discard edits and reload')`,
        );
        await button(sheet, "Discard edits and reload");
        await see(
            `document.querySelector('.sheet details:first-of-type input')?.value === 'Counter changed elsewhere'`,
        );
        await page.evaluate(`window.__restoreRaceFetch()`);
        await click(`${sheet} details:nth-of-type(3) > summary`);
        await button(sheet, "Revoke");
        await see(`!document.querySelector('input[aria-label="Public link"]')`);
        await button(sheet, "Create public link");
        await visible("input[aria-label='Public link']");
        const link = await read(`document.querySelector('input[aria-label="Public link"]').value`);
        const published = await fetch(link);

        assert.equal(published.status, 200);
        assert.equal(await published.text(), source);
        await button(sheet, "Revoke");
        await see(`!document.querySelector('input[aria-label="Public link"]')`);
        assert.equal((await fetch(link)).status, 404);
        await close();
        await phone.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}`);
        await phone.navigate(`${base}/?widget=${id}&version=1`);
        await viewer.visible(".widget-frame");
        await viewer.see(`document.querySelector('${box}').dataset.place === 'sheet'`);
        await viewer.see(`document.documentElement.scrollWidth <= innerWidth`);
        await pick("Source", viewer);
        await viewer.see(`document.querySelector('#widget-source')?.readOnly === true`);
        await phone.press("Escape");
        await viewer.see(`!document.querySelector('.sheet')`);
        await see(`${get("presence")}.people.length === 2`);

        // A widget opens at its latest version: a new one takes the place of the page that shows.
        await pick("Edit");
        await visible("#widget-source");
        const before = await app.things.getState(owner(app), id);
        const next = `<script>
            pi.state.get().then(async s => {
                if (s.count !== 1) return;
                await pi.state.change(d => { d.count = 2; d.items = [{id:1}]; });
                await pi.state.change(() => {});
                await pi.send({note:"<b>plain text</b>"});
            });
        </script>`;

        await page.type({ selector: "#widget-source" }, next);
        await button(sheet, "Save new version");
        await visible(".widget-review");
        assert.equal((await app.things.getState(owner(app), id)).revision, before.revision + 1);
        await see(
            `${get("presence")}.people.some(p => p.name === 'Jamie' && p.value?.count === 2)`,
        );
        assert.match(await viewer.read(`document.querySelector('.widget-frame').src`), /\/1\?t=/);
        assert.equal(await read(`!!document.querySelector('.widget-transcript')`), "false");
        assert.equal(
            await read(`document.querySelector('.widget-review select').value`),
            String(session),
        );
        await button(".widget-review", "Send");
        await see(`!!document.querySelector('.widget-transcript, .widget-review [role=alert]')`);
        assert.equal(
            await read(`document.querySelector('.widget-review [role=alert]')?.textContent ?? ''`),
            "",
        );
        assert.equal(
            await read(`document.querySelector('.widget-transcript pre').textContent`),
            '{"note":"<b>plain text</b>"}',
        );
        assert.equal(await read(`!!document.querySelector('.widget-transcript b')`), "false");
        await page.evaluate(
            `(await import('/store.js')).openSheet({type:'find',query:'plain text'})`,
        );
        await see(`document.querySelectorAll('.find-result').length === 3`);
        assert.match(
            await read(`[...document.querySelectorAll('.find-result')].map(row =>
                row.querySelector('.find-who').textContent + ':' + row.querySelector('.find-snippet').textContent
            ).join('|')`),
            /^Pi:Plain text received\.\|Owner:.*\{"note":"<b>plain text<\/b>"\}\|Pi:Plain text ready\.$/,
        );
        await close();
        // Interleave a competing write before the first of two dependent drafts commits.
        const conflict = `<script>
            pi.state.get().then(async () => {
                const change = async count => {
                    try { await pi.state.change(d => { d.count = count; }); }
                    catch (error) {
                        const latest = await pi.state.get();
                        return {error:error.message, count:latest.count, pending:pi.state.pending};
                    }
                };
                const results = await Promise.all([change(3), change(4)]);
                await pi.send(results).catch(() => {
                    pi.presence.set({cancelled:true});
                    console.error('stale counter');
                });
            });
        </script>`;

        await page.evaluate(`{
            const send = window.fetch.bind(window);
            window.fetch = async (url, init) => {
                if (url === '${path}/state' && init?.method === 'POST') {
                    window.fetch = send;
                    await send(url, {...init, body: JSON.stringify({ops: [['s',['count'],7]]})});
                }
                return send(url, init);
            };
            await (await import('/store.js')).api('things/${id}/versions', {html: ${JSON.stringify(conflict)}});
        }`);
        await visible(".widget-review");
        const rejected = JSON.parse(
            await read(`document.querySelector('.widget-review pre').textContent`),
        );

        assert.equal(rejected.length, 2);

        for (const result of rejected) {
            assert.match(result.error, /Shared data changed/);
            assert.equal(result.count, 7);
            assert.equal(result.pending, 0);
        }

        await see(`${get("state")}.value.count === 7`);
        await see(
            `${get("presence")}.people.some(p => p.name === 'Jamie' && p.value?.count === 7)`,
        );
        await button(".widget-review", "Cancel");
        await see(`${get("presence")}.people.some(p => p.value?.cancelled === true)`);
        await until(
            async () =>
                (await app.things.get(owner(app), id)).thing.errors?.items.some((each) =>
                    each.text.includes("stale counter"),
                ) === true,
            "the reported error",
        );
        assert.equal(await read(`document.querySelectorAll('.widget-transcript').length`), "1");
        // The one connection goes and comes back: the same page goes on, with what it missed.
        await phone.evaluate(`{
            window.previousFrame = document.querySelector('.widget-frame');
            (await import('/store.js')).store.set({connection: 'closed'});
        }`);
        await viewer.visible(".widget-off");
        await app.things.changeState(owner(app), id, { ops: [["s", ["count"], 8]] });
        await phone.evaluate(`(await import('/store.js')).store.set({connection: 'open'})`);
        await viewer.see(`!document.querySelector('.widget-off')`);
        await see(
            `${get("presence")}.people.some(p => p.name === 'Jamie' && p.value?.count === 8)`,
        );
        assert.equal(await viewer.read(`window.previousFrame.isConnected`), "true");
        await share();
        await click("[aria-label='Remove grant for Jamie']");
        await viewer.see(`!document.querySelector('.widget-box, .widget-pill')`);
        await close();
        await page.navigate(`${base}/s/${other}`);
        await visible(".composer");
        await page.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
        await page.type({ selector: "[role=combobox]" }, "Widgets");
        await page.press("Enter");
        await visible('[aria-label="Search widgets"]');
        await page.type({ selector: '[aria-label="Search widgets"]' }, "nowhere");
        await see(`document.querySelector('.sheet').innerText.includes('No matching widgets')`);
        await page.type({ selector: '[aria-label="Search widgets"]' }, "Counter");
        await click(".widget-list .widget-open-tile");
        await visible(`${box} .widget-frame`);
        assert.equal(await read(`location.pathname`), `/s/${other}`);
        await page.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
        await page.type({ selector: "[role=combobox]" }, "Widgets");
        await page.press("Enter");
        await click(".widget-more > button");
        await button(".widget-menu", "Delete…");
        await button(sheet, "Delete widget");
        await see(`!document.querySelector('.widget-box')`);
        await see(
            `document.querySelector('[data-sheet=widgets]')?.innerText.includes('No widgets yet')`,
        );
        await button(sheet, "New widget");
        await button(sheet, "Try a counter");
        await button(sheet, "Create widget");
        await see(`document.querySelector('.widget-tab')?.textContent === 'Shared counter'`);
    } finally {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    }
});

test(
    "Web Widgets stay: one page through sessions, docks, floats, pills, and a reload",
    real,
    async () => {
        const app = await openApp(scriptedModel());
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "widget-layer-")),
            load: async () => undefined,
            save: () => {},
        });

        try {
            const me = owner(app);

            // The tests of a file share their data: this device starts with no layout of an earlier one.
            await app.widgetLayouts.forget(me.id);
            const [first, second] = [await newSession(app), await newSession(app)];
            const ids: string[] = [];
            const html =
                '<!doctype html><p>Hi</p><input id="text"><script>pi.short("ok"); pi.memory.set({ starts: (pi.memory.value?.starts ?? 0) + 1 });</script>';

            for (let i = 0; i < 12; i++) {
                ids.push((await app.things.create(me, { name: `Widget ${i}`, html })).thing.id);
            }

            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            const page = await browsers.open(1);
            const { read, see, visible, click } = controls(page);
            const [a, b] = ids as [string, string];
            const layer = (code: string) =>
                page.evaluate(`{ const { layer, store, navigate } = window.app; ${code} }`);
            const box = (id: string) => `.widget-box[data-id="${id}"]`;
            const place = (id: string) => `document.querySelector('${box(id)}')?.dataset.place`;

            await page.setViewport(VIEWPORTS.desktop);
            await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
            await page.navigate(`${base}/s/${first}`);
            await visible(".composer");
            await page.evaluate(
                `window.app = { layer: await import('/widget-target.js'), ...(await import('/store.js')) };`,
            );
            await layer(
                `layer.openWidget('${a}'); layer.openWidget('${b}', null, { place: 'float' });`,
            );
            await visible(`${box(a)} [data-ready]`);
            await visible(`${box(b)} [data-ready]`);
            await page.evaluate(
                `window.frames0 = [...document.querySelectorAll('.widget-frame')]; window.loads = 0; for (const each of window.frames0) each.addEventListener('load', () => window.loads++);`,
            );

            for (const step of [
                `navigate(${second})`,
                `layer.placeWidget('${b}', 'left')`,
                `layer.placeWidget('${a}', 'bottom')`,
                `navigate(null)`,
                `layer.foldWidget('${a}', true)`,
                `navigate(${first})`,
                `layer.foldWidget('${a}', false)`,
                `layer.placeWidget('${b}', 'bottom')`,
            ]) {
                await layer(step);
            }

            await see(`${place(b)} === 'bottom' && ${place(a)} === 'tab'`);
            await see(`location.pathname === '/s/${first}'`);
            assert.equal(
                await read(`window.loads + ':' + window.frames0.every(each => each.isConnected)`),
                "0:true",
            );

            // The menu holds each place, and a pill opens where the widget was.
            await click(`${box(b)} .widget-do [aria-label=More]`);
            await click(".widget-moves [aria-label=Right]");
            await see(`${place(b)} === 'right'`);
            await click(`${box(b)} [aria-label=Fold]`);
            await click(`.widget-pill[data-id="${b}"]`);
            await see(`${place(b)} === 'right'`);

            // A draft of a widget that Pi writes gives its box to the widget, and never comes to the front.
            await layer(
                `layer.openDraft('call', { name: 'Draft', render: () => 'page' }); layer.openWidget('${ids[2]}', null, { focus: false, from: 'call' });`,
            );
            await see(`${place(ids[2]!)} === 'tab' && ${place(b)} === 'right'`);

            // Above ten pages, the hidden ones sleep, and wake when they are asked for.
            for (const id of ids.slice(3)) {
                await layer(`layer.openWidget('${id}')`);
            }

            await see(`document.querySelectorAll('.widget-page').length === 10`);
            await see(`document.querySelectorAll('.widget-box').length === 12`);
            const sleeper = await read(
                `[...document.querySelectorAll('.widget-box')].find(each => !each.querySelector('.widget-page')).dataset.id`,
            );

            await layer(`layer.openWidget('${sleeper}')`);
            await visible(`${box(sleeper)} [data-ready]`);

            // The device keeps the layout, and the server has a copy for after a sign-out.
            await until(
                async () => (await app.widgetLayouts.list(me))[0]?.form === "wide",
                "the layout on the server",
            );
            await layer(
                `for (const id of ${JSON.stringify(ids.slice(2))}) layer.closeWidget(id); layer.placeWidget('${a}', 'left');`,
            );
            await until(async () => {
                const [device] = await app.widgetLayouts.list(me);

                return (device?.layout as { widgets: unknown[] }).widgets.length === 2;
            }, "the last change on the server");
            await page.evaluate(
                `for (const key of Object.keys(localStorage)) if (key.endsWith(':widgets')) localStorage.removeItem(key);`,
            );
            await page.navigate(`${base}/s/${second}`);
            await see(`${place(a)} === 'left' && ${place(b)} === 'right'`);

            // Sign-out ends them at the click, also when the request for it fails.
            await page.evaluate(`{
            const send = window.fetch.bind(window);
            window.fetch = (url, init) => url === '/api/logout' ? Promise.reject(new TypeError('Failed to fetch')) : send(url, init);
            void (await import('/store.js')).signOut();
        }`);
            await see(`!document.querySelector('.widget-box, .widget-pill')`);
        } finally {
            await browsers.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
        }
    },
);
