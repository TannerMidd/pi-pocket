import { type App, cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let session: ConversationId;

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

/** Wait until a script in the page gives true. */
async function seen(script: string, what: string): Promise<void> {
    await until(async () => (await inPage<boolean>(script)) === true, what, 20_000);
}

before(async () => {
    if (chromium === undefined) {
        return;
    }

    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "shell-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    // Eleven sessions: the folded rail numbers nine, and marks the rest with letters.
    for (let count = 0; count < 11; count++) {
        session = await newSession(app);
    }

    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("an address that names no session says so, with the way Home", real, async () => {
    for (const viewport of [VIEWPORTS.desktop, VIEWPORTS.mobile]) {
        await page.setViewport(viewport);
        await page.navigate(`${base}/s/not-a-session`);
        await seen(
            `return JSON.stringify(document.querySelector('[data-part="not-found"]')?.textContent.includes("Session not found") === true)`,
            "the not-found message",
        );
        await page.evaluate(`document.querySelector('[data-part="not-found"] button').click()`);
        await seen(
            `return JSON.stringify(location.pathname === "/" && document.querySelector('[data-part="not-found"]') === null)`,
            "Home, after Home",
        );
    }

    await page.setViewport(VIEWPORTS.desktop);
});

test(
    "the folded rail marks tiles past nine with letters that do not read as numbers",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${session}`);
        await seen(
            `return JSON.stringify(document.querySelector(".topbar .title-main") !== null)`,
            "the session",
        );
        await page.evaluate(`(await import("/theme.js")).setPrefs({ sidebar: "rail" })`);
        await seen(
            `return JSON.stringify(document.querySelectorAll(".rail-items .ws").length === 11)`,
            "eleven tiles",
        );

        const tiles = await inPage<string[]>(
            `return JSON.stringify([...document.querySelectorAll(".rail-items .ws")].map((tile) => tile.textContent.trim()))`,
        );

        assert.deepEqual(tiles.slice(0, 9), ["1", "2", "3", "4", "5", "6", "7", "8", "9"]);

        for (const mark of tiles.slice(9)) {
            assert.match(mark, /^\S[^\dA-Z]?$/u, `a letter mark: ${mark}`);
        }

        await page.evaluate(`(await import("/theme.js")).setPrefs({ sidebar: "open" })`);
    },
);

test(
    "Esc from the launcher, opened with nothing in focus, gives focus to the message box",
    real,
    async () => {
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${session}`);
        await seen(
            `return JSON.stringify(document.querySelector(".pane .composer textarea") !== null)`,
            "the message box",
        );
        await page.evaluate(`document.activeElement?.blur()`);
        await page.evaluate(`(await import("/store.js")).store.set({ launcher: true })`);
        await seen(
            `return JSON.stringify(document.querySelector(".launcher input") === document.activeElement)`,
            "the launcher's search",
        );
        await page.evaluate(`(await import("/store.js")).store.set({ launcher: false })`);
        await seen(
            `return JSON.stringify(document.activeElement?.matches(".pane .composer textarea") === true)`,
            "focus in the message box",
        );
    },
);
