// One real tool call and its installed screen. Test profiles for both the page and the invited viewer.
import {
    cleanUp,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { createHandler } from "../src/server/http.ts";

test(
    "the shipped Browser screen, Watch, shortcuts and actions follow the switch in an invited viewer's tab",
    { skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false },
    async (t) => {
        let base: string;
        const app = await openApp(
            scriptedModel((context) => {
                const { role } = lastText(context as never);

                return role === "toolResult"
                    ? fauxAssistantMessage([fauxText("done")])
                    : fauxAssistantMessage(
                          [fauxToolCall("browser", { action: "navigate", url: `${base}/page` })],
                          { stopReason: "toolUse" },
                      );
            }),
        );
        const handle = createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        });
        const server = createServer((request, response) => {
            if (request.url === "/page") {
                response.writeHead(200, { "content-type": "text/html" });
                response.end("<title>Example</title><script>console.log('local fixture')</script>");

                return;
            }

            return handle(request, response);
        });
        const tabs = new Browsers({
            dataDir: join(root, "viewer"),
            load: async () => undefined,
            save: () => {},
        });

        t.after(async () => {
            await tabs.closeAll({ final: true });
            server.closeAllConnections();
            server.close();
            await app.close();
            cleanUp();
        });
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const session = await newSession(app);
        const viewer = app.config.addUser("Vee", "viewer", [String(session)]);

        await loadTools(app, session, "browser");
        await say(app, session, "open the page");
        assert.equal(app.browsers.page(Number(session))?.url, `${base}/page`);
        const page = await tabs.open(1);
        const read = async (expression: string) =>
            JSON.parse(await page.evaluate(`return JSON.stringify(${expression})`)) as unknown;
        const see = (expression: string) =>
            until(async () => Boolean(await read(expression)), expression);
        const toggle = () =>
            page.evaluate(
                `window.dispatchEvent(new KeyboardEvent("keydown", {key:"b", code:"KeyB", altKey:true, bubbles:true, cancelable:true}))`,
            );
        const entries = `[
            (await import('/keys.js')).actionText('core:browser'),
            (await import('/extension-ui.js')).extensionLauncherItems().filter(a => a.id === 'core:browser').length,
            (await import('/slots.js')).layoutItems('places').filter(r => r.item.id === 'core:browser').length,
            Boolean((await import('/commands.js')).parseCommand('/browser')),
            (await import('/commands.js')).offFeature('browser') ?? null,
            typeof (await import('/points.js')).serviceOf('browser')?.open,
            document.querySelectorAll('style[data-extension="browser"]').length
        ]`;
        const present = ["Alt+B", 1, 1, true, null, "function", 1];
        const button = '.topbar [aria-label="Browser"]';
        const watch = '[data-part="watch-browser"]';

        await page.setViewport({ width: 1550, height: 980, scale: 1, mobile: false });
        await page.navigate(`${base}/login?token=${encodeURIComponent(viewer.token)}`);
        await page.navigate(`${base}/s/${session}`);
        await see(`!!document.querySelector('.activity-head, ${watch}')`);
        await page.evaluate(`
            (await import('/slots.js')).setShown('topbar', 'core:browser', true);
            document.querySelector('.activity-head[aria-expanded="false"]')?.click();
        `);
        await see(`!!document.querySelector('${button}') && !!document.querySelector('${watch}')`);
        assert.deepEqual(await read(entries), present);
        await page.evaluate(`
            globalThis.stale = (await import('/points.js')).serviceOf('browser');
            globalThis.watch = document.querySelector('${watch}');
            globalThis.watch.click();
        `);
        await see(`!!document.querySelector('.browser-screen:not(.live)')`);
        assert.equal(await read(`document.querySelector('.browser-address input').readOnly`), true);
        assert.equal(await read(`document.querySelector('.browser-foot').innerText`), "View only.");
        assert.equal(await read(`!!document.querySelector('${watch}')`), false);
        await page.click({ selector: '.browser [aria-label="Console"]' });
        await see(
            `document.querySelector('.browser-console')?.textContent.includes('local fixture') ?? false`,
        );
        await toggle();
        await see(`!document.querySelector('.browser') && !!document.querySelector('${watch}')`);
        await page.click({ selector: button });
        await see(`!!document.querySelector('.browser-screen')`);
        await app.setExtensionEnabled(owner(app), "browser.ts", false);
        await see(
            `!document.querySelector('.browser, ${button}, ${watch}') && !document.querySelector('style[data-extension="browser"]')`,
        );
        assert.deepEqual(await read(entries), ["", 0, 0, false, "Browser", "undefined", 0]);
        await toggle();
        await page.evaluate("stale.open(); watch.click()");
        assert.equal(await read(`!!document.querySelector('.browser')`), false);
        await app.setExtensionEnabled(owner(app), "browser.ts", true);
        await see(`!!document.querySelector('${button}')`);
        assert.deepEqual(await read(entries), present);

        // Some versions keep the open dock in the saved session layout. Either way the key toggles it.
        if (await read(`!!document.querySelector('.browser:not(.leaving)')`)) {
            await toggle();
        }

        await see(`!document.querySelector('.browser') && !!document.querySelector('${watch}')`);
        await page.evaluate("stale.open(); watch.click()");
        assert.equal(await read(`!!document.querySelector('.browser')`), false);
        await toggle();
        await see(`!!document.querySelector('.browser-start')`);
        assert.equal(
            await read(
                `document.querySelector('.browser-start').innerText.includes('Nothing open yet')`,
            ),
            true,
        );
    },
);
