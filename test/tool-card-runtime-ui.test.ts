// Exercise the live registry and choice/Undo path with a small Transcript provider. The consumer tests cover the
// installed cards themselves. Only the model, the provider's drawings and the guarded core mounts here are fixtures.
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
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const point = "pocket-transcript.tool";
const extra = "pocket-transcript.step-extra";
const transcript = `export default (pocket) => {
    pocket.definePoint("tool", { mode:"keyed", title:"Tool cards", validate: ({ id }) =>
        id.endsWith(":reject") ? "unsupported" : true });
    pocket.definePoint("step-extra", { mode:"list", title:"Step extras" });
    pocket.contribute("${point}", { id:"card", key:"*", title:"Base", component: ({ model, parts, BuiltIn }) => {
        // Real steps, including apply_customization, need their own header and controls.
        if (model.conversationId != null) return pocket.h(BuiltIn);
        if (window.breakBase) throw null;
        return ["base ", pocket.h(parts.Body)];
    } });
    window.transcriptReady = true;
}`;
const clock = `import { obj } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
export const pocketApi = 2;
export default (_, web) => {
    web.client("clock.js");
    return defineExtension({ name:"clock", tools:[defineTool({
        name:"world_time", description:"Time", parameters:obj({}), replay:"safe",
        execute: async () => ({ output: [{ type:"text", text:"day" }] }),
    })] });
};`;
const clockClient = `export default ({ h, contribute }) => {
    contribute("${point}", { id:"clock", title:"Clock", key:["world_time", "read"],
        component: ({ BuiltIn }) => ["clock ", h(BuiltIn)] });
    contribute("${extra}", { id:"detail", title:"Detail", key:"world_time",
        data:{ panel:"clock" }, component: ({ parts }) => h(parts.Body) });
    window.clockReady = true;
}`;
const cards = `export default (pocket) => {
    const { h, html, ui, contribute, useLayoutEffect } = pocket;
    const card = (id, key, component) => contribute("${point}", { id, key, title:id, component });
    card("all", "*", ({ BuiltIn }) => ["all ", h(BuiltIn)]);
    card("reject", "other", () => "refused");
    card("exact", ["world_time", "bash"], ({ slot, actions, parts, model }) => {
        useLayoutEffect(() => () => { window.unmounted = true; }, []);
        if (slot !== "${point}/" + model.tool) throw Error("bad slot");
        if (window.omitBody) return "no body";
        if (model.tool === "world_time") window.kept = { ...actions, ...parts };
        return h(ui.Column, { class:"mine" },
            h(ui.Row, { style:{ gap:"7px" } },
                h(ui.Text, {}, "version 1 "), h(ui.Spacer),
                h(ui.Button, { "aria-label":"Open", class:"primary", onClick:actions.open },
                    h(ui.Icon, { name:"clock", size:17 }))),
            h(ui.Divider), html\`<\${ui.Scroll}><\${parts.Body} /><//>\`);
    });
    card("later", "bash", () => "not the first");
    contribute("${extra}", { id:"wrong", title:"Other tool", key:"read", component: () => "wrong" });
    window.removeExtra = contribute("${extra}", { id:"add", title:"Extra", key:["world_time","bash"],
        before:"ext:clock:detail", component: ({ actions, parts }) => {
            window.oldAction = actions.open;
            return h(parts.Body);
        } }).remove;
    contribute("${extra}", { id:"any", title:"Any", after:"ext:clock:detail", component: ({ parts }) => {
        if (!parts.Body) return null;
        if (window.breakExtra) throw new Error("extra failed");
        return h(parts.Body);
    } });
    contribute("pocket-files.viewer", { id:"file", title:"File", key:"csv", data:{ reads:"text" },
        component: () => null });
    window.cards = pocket;
}`;

// Like the step host, only this caller has the actual mounts. No model, closures or descriptors in the registry.
const mount = `
    const { render, h } = await import("preact");
    const { renderView, listViews, renderContribution, hasView, viewKey } = await import("/views.js");
    const { store } = await import("/store.js");
    const box = document.body.appendChild(document.createElement("aside"));
    box.style.cssText = "position:fixed;top:0;pointer-events:none;max-width:100%";
    window.opens = 0;
    const description = (tool, body) => () => ({
        model: { tool, id:tool }, actions: { open: () => { ++window.opens; } },
        parts: { Body: () => body }, required:["Body"],
    });
    window.drawTest = () => {
        const extras = listViews("${extra}", "world_time");
        window.entries = extras;
        render([
            ...["world_time", "bash", "edit", "read"].map(tool => {
                const slot = "${point}/" + tool;
                return h("div", { key:tool, id:"test-" + tool, "data-view":viewKey(slot), "data-override":String(hasView(slot)) },
                    renderView(slot, () => "plain", description(tool,"body")));
            }),
            h("div", { id:"test-extras" }, extras.map(entry => renderContribution(entry, () => null,
                description("world_time", entry.ownsTool ? "owned " : entry.id.split(":").at(-1) + " ")))),
        ], box);
    };
    let seen = -1;
    store.subscribe(({ extensionsRev }) => {
        if (extensionsRev !== seen) {
            seen = extensionsRev;
            window.drawTest();
        }
    });
    window.drawTest();
`;
const see = (page: BrowserPage, condition: string) =>
    until(async () => (await page.evaluate(`Boolean(${condition})`)) === "true", condition);
const choices = async (page: BrowserPage) =>
    JSON.parse(
        await page.evaluate(`JSON.stringify((await import('/view-choices.js')).viewChoices())`),
    );

after(cleanUp);

test("live tool choices, guarded parts, ordered extras and portable controls in the requesting tab", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const folder = join(root, "data", "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "clock.ts"), clock);
    writeFileSync(join(folder, "clock.js"), clockClient);
    writeFileSync(
        join(folder, "cards.ts"),
        `export default (_, web) => { web.client("cards.js"); };`,
    );
    writeFileSync(join(folder, "cards.js"), cards);
    const change = { kind: "extension", file: "cards.ts", summary: "Use these tool cards" };
    const model = scriptedModel((input) =>
        lastText(input).role === "user"
            ? fauxAssistantMessage([fauxToolCall("apply_customization", change)], {
                  stopReason: "toolUse",
              })
            : fauxAssistantMessage([fauxText("ok")]),
    );
    const app = await openApp(model);
    const me = owner(app);

    await app.setExtensionEnabled(me, "clock.ts", true);
    await app.setExtensionEnabled(me, "cards.ts", true);
    const id = await newSession(app);
    const listen = { host: loopback, port: 0 };
    const handle = createHandler({ app, listen, restart: () => {} });
    const server = createServer((request, response) => {
        if (request.url?.startsWith("/x/pocket-transcript/") && request.url.endsWith("/index.js")) {
            response.writeHead(200, { "content-type": "text/javascript" });
            response.end(transcript);
        } else {
            handle(request, response);
        }
    });
    const tabs = new Browsers({
        dataDir: join(root, "card-test"),
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await tabs.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(listen, resolve));
    const base = `http://${loopback}:${(server.address() as { port: number }).port}`;

    const open = async (index: number, token = app.config.ownerToken) => {
        const page = await tabs.open(index, { viewport: VIEWPORTS.mobile });

        await page.navigate(`${base}/login?token=${encodeURIComponent(token)}&next=/s/${id}`);
        await see(page, `window.transcriptReady && document.querySelector('.composer textarea')`);

        if (token === app.config.ownerToken) {
            await see(page, `window.clockReady && window.cards`);
        }

        await page.evaluate(mount);

        return page;
    };

    const page = await open(1);
    const text = (tool: string, value: string, tab = page) =>
        see(tab, `document.querySelector('#test-${tool}').textContent.trim() === '${value}'`);

    const send = async () => {
        await page.type({ selector: ".composer textarea" }, change.summary);
        await see(page, `document.querySelector('.send-button.ready')`);
        await page.click({ selector: ".send-button.ready" });
        await text("world_time", "version 1 body");
        await until(() => !app.isBusy(id), "the next turn");
    };

    const undo = async () => {
        const selector = ".notice:not([hidden]):not(.leaving):has(.notice-action)";

        await see(
            page,
            `document.querySelector('${selector} .notice-action')?.innerText === 'Undo'`,
        );
        await page.click({ selector });
        await text("edit", "base body");
    };

    await text("world_time", "clock base body");
    await text("read", "base body");
    await text("extras", "add owned any");
    await see(
        page,
        `entries.every(entry => !('pocket' in entry || 'spec' in entry)) && entries[1].data.panel === 'clock'`,
    );
    const before = { [`${point}/read`]: "ext:clock:clock", "file:csv": "ext:prior:viewer" };

    await page.evaluate(
        `(await import('/view-choices.js')).setViewChoices(${JSON.stringify(before)})`,
    );
    await send();
    assert.deepEqual(await choices(page), {
        ...before,
        [`${point}/*`]: "ext:cards:all",
        [`${point}/world_time`]: "ext:cards:exact",
        [`${point}/bash`]: "ext:cards:exact",
    });
    await text("read", "clock base body");
    await text("edit", "all base body");
    await see(
        page,
        `window.cards.host.runtime === 'web' && Object.isFrozen(cards.ui) && Object.isFrozen(cards.host)`,
    );
    await see(
        page,
        `document.querySelector('#test-world_time[data-override=true] button.primary[aria-label=Open] svg[width="17"][aria-hidden=true]')`,
    );
    await see(
        page,
        `getComputedStyle(document.querySelector('#test-world_time .mine > div')).gap === '7px'`,
    );
    await page.evaluate(`document.querySelector('#test-world_time button').click()`);
    assert.equal(await page.evaluate("window.opens"), "1");
    await undo();
    assert.deepEqual(await choices(page), before);
    await see(page, "window.unmounted");
    await page.evaluate(`kept.open()`);
    assert.equal(await page.evaluate("window.opens"), "1");
    assert.equal(
        await page.evaluate(`
        const { h, render } = await import('preact');
        const box = document.createElement('div');
        render(h(kept.Body), box);
        return JSON.stringify(box.textContent);
    `),
        '""',
    );

    await send();
    await page.evaluate(
        `(await import('/view-choices.js')).setViewChoice('${point}/world_time','ext:clock:clock')`,
    );
    await undo();
    assert.deepEqual(await choices(page), {
        ...before,
        [`${point}/world_time`]: "ext:clock:clock",
    });
    await send();
    // The rejected card can make Apply reload the module. Remove the extra from the last registration.
    await page.evaluate(`removeExtra(); oldAction()`);
    await text("extras", "owned any");
    assert.equal(await page.evaluate("window.opens"), "1");
    await page.evaluate(`window.omitBody = true; window.breakExtra = true; window.drawTest()`);
    await text("world_time", "all base body");
    await text("extras", "owned");
    await page.evaluate(`window.omitBody = false`);
    writeFileSync(join(folder, "cards.js"), cards.replace("version 1", "version 2"));
    await app.loader.reload("cards.ts");
    await text("world_time", "version 2 body");
    const guest = await open(2, app.config.addUser("Guest", "guest").token);

    await text("world_time", "base body", guest);
    assert.deepEqual(await choices(guest), {});
    assert.equal(await guest.evaluate("Boolean(window.cards || window.clockReady)"), "false");
    await app.setExtensionEnabled(me, "cards.ts", false);
    await text("world_time", "clock base body");
    await app.setExtensionEnabled(me, "clock.ts", false);
    await text("world_time", "base body");
    await text("extras", "");
    await page.evaluate(`window.breakBase = true; window.drawTest()`);
    await text("world_time", "plain");
    await see(
        page,
        `location.pathname === '/s/${id}' && document.querySelector('.composer textarea')`,
    );
});
