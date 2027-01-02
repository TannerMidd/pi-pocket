// The 2 shipped panels in one app. An HTML file can cross from Files into Browser only for the owner.
import {
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const read = async (page: BrowserPage, expression: string) =>
    JSON.parse(await page.evaluate(`return JSON.stringify(${expression})`)) as unknown;
const see = (page: BrowserPage, expression: string) =>
    until(async () => (await read(page, `Boolean(${expression})`)) === true, expression);
const key = (page: BrowserPage, letter: string) =>
    page.evaluate(`document.activeElement?.blur(); window.dispatchEvent(new KeyboardEvent("keydown", {
        code: "Key${letter}", key: "${letter.toLowerCase()}", altKey: true, bubbles: true, cancelable: true
    }))`);
const service = `(await import('/points.js')).serviceOf`;
const order = `(await import('/slots.js')).layoutItems('places').map(({item}) => item.id)
    .filter(id => ['core:browser', 'core:files', 'core:changes'].includes(id))`;
const link = `document.querySelector('.file-note button')`;
const path = "demo page.html";

async function preview(page: BrowserPage) {
    await page.evaluate(`(await import('/ui.js')).openFile(${JSON.stringify(path)})`);
    const button = `[...document.querySelectorAll('.files-tile button, .sheet button')].find(b => b.textContent.trim() === 'Preview')`;

    await see(page, button);
    await page.evaluate(`${button}.click()`);
    await see(page, `document.querySelector('.file-note')`);
}

test(
    "Files hands HTML to Browser for the owner, with one dock and independent switches",
    { skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false },
    async (t) => {
        writeFileSync(join(work, path), "<title>Joint preview</title><h1>Local page</h1>");
        const dir = join(root, "data", "extensions");

        mkdirSync(dir, { recursive: true });
        writeFileSync(
            join(dir, "pair.ts"),
            `export default (_, web) => { web.client('pair.js'); };`,
        );
        writeFileSync(
            join(dir, "pair.js"),
            `export default (pocket) => {
            pocket.contribute('pocket-files.action', {
                id: 'pair', title: 'Check Browser', data: { extensions: ['html'] },
                run: () => pocket.notify('info', pocket.use('browser') ? 'Browser connected' : 'Browser disconnected'),
            });
        };`,
        );
        const app = await openApp(scriptedModel());
        const id = await newSession(app);
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        const tabs = new Browsers({
            dataDir: join(root, "joint"),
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
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const url = `${base}/s/${id}`;
        const both = `${service}('pocket-files') && ${service}('browser') && ${service}('core:sessions').get().ready`;

        const login = async (n: number, token: string) => {
            const page = await tabs.open(n);

            await page.setViewport(VIEWPORTS.desktop);
            await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
            await page.navigate(url);
            await see(page, both);

            return page;
        };

        const toggle = (file: string, enabled: boolean) =>
            app.setExtensionEnabled(owner(app), file, enabled);

        await toggle("pair.ts", true);
        const guest = await login(1, app.config.addUser("Invited", "guest", [String(id)]).token);

        // A guest can read this session's file, but cannot open it on the host, even through the transport.
        await preview(guest);
        assert.equal(await read(guest, `!!${link}`), false);
        assert.equal(
            await read(guest, `!!document.querySelector('[aria-label="Check Browser"]')`),
            false,
        );
        assert.equal(
            await read(
                guest,
                `await ${service}('core:browser').control(${id}, 'navigate', {url: ${JSON.stringify(pathToFileURL(join(work, path)).href)}}).then(() => 200, (error) => error.status)`,
            ),
            400,
        );
        assert.equal(app.browsers.page(Number(id)), undefined);
        const page = await login(2, app.config.ownerToken);

        assert.deepEqual(await read(page, order), ["core:files", "core:changes", "core:browser"]);
        await page.evaluate(`(await import('/slots.js')).move('places', 'core:browser', -1)`);
        const saved = ["core:files", "core:browser", "core:changes"];

        await page.navigate(url);
        await see(page, both);
        assert.deepEqual(await read(page, order), saved);
        await key(page, "E");
        await see(page, `document.querySelector('.files-tile')`);
        await preview(page);
        const check = `document.querySelector('[aria-label="Check Browser"]')`;

        await see(page, check);
        await page.evaluate(`${check}.click()`);
        await see(page, `document.body.innerText.includes('Browser connected')`);
        await page.evaluate(`${link}.click()`);
        await see(
            page,
            `document.querySelector('.browser-screen') && !document.querySelector('.files-tile, .sheet')`,
        );
        await until(
            () => app.browsers.page(Number(id))?.url === pathToFileURL(join(work, path)).href,
            "the correct local file",
        );
        assert.equal(
            await app.browsers.page(Number(id))!.evaluate("document.title"),
            "Joint preview",
        );

        await toggle("pocket-files.ts", false);
        await see(page, `!${service}('pocket-files') && document.querySelector('.browser-screen')`);
        assert.deepEqual(await read(page, order), ["core:browser"]);
        await toggle("pocket-files.ts", true);
        await see(page, both);
        await page.setViewport(VIEWPORTS.mobile);
        await key(page, "E");
        await see(
            page,
            `document.querySelector('.files-tile[role="dialog"]') && !document.querySelector('.browser')`,
        );
        await key(page, "B");
        await see(
            page,
            `document.querySelector('.browser[role="dialog"]') && !document.querySelector('.files-tile')`,
        );
        await toggle("browser.ts", false);
        await see(page, `!${service}('browser') && !document.querySelector('.browser')`);
        assert.deepEqual(await read(page, order), ["core:files", "core:changes"]);
        await preview(page);
        assert.equal(await read(page, `!!${link}`), false);
        await toggle("browser.ts", true);
        await see(page, `${link} && ${both}`);
        assert.deepEqual(await read(page, order), saved);
        await page.navigate(`${url}?noext=1`);
        await see(
            page,
            `(await import('/safe-mode.js')).safeMode() && ${service}('core:sessions')?.get().ready`,
        );
        assert.deepEqual(await read(page, order), []);
        assert.equal(
            await read(page, `!!(${service}('browser') || ${service}('pocket-files'))`),
            false,
        );
        await page.evaluate(`(await import('/safe-mode.js')).leaveSafeMode()`);
        await see(page, both);
        assert.deepEqual(await read(page, order), saved);
    },
);
