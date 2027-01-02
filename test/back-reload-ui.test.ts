// F bug 7: the back stack after a reload. A reload on a layer's history entry, and a reload right after a layer
// closes, each leave back 1 step from the route, and the reload is never lost.
import { cleanUp, newSession, openApp, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = { skip: chromium === undefined ? "no Chromium-based browser" : false } as const;

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first: ConversationId;

const json = async <T>(script: string): Promise<T> => JSON.parse(await page.evaluate(script)) as T;

type Where = { path: string; layers: number; sheet: string | null; loads: number };

const where = () =>
    json<Where>(`
        const { store } = await import("/store.js");

        return JSON.stringify({
            path: location.pathname,
            layers: history.state?.pocket?.layers ?? 0,
            sheet: store.state.sheet?.type ?? null,
            loads: Number(sessionStorage.getItem("test.loads") ?? 0),
        });
    `);

async function reach(expected: Partial<Where>, what: string): Promise<void> {
    let last: Where | undefined;

    try {
        await until(async () => {
            last = await where().catch(() => undefined);

            return (
                last !== undefined &&
                Object.entries(expected).every(
                    ([key, value]) => last![key as keyof Where] === value,
                )
            );
        }, what);
    } catch {
        assert.fail(`${what}: the app is at ${JSON.stringify(last)}`);
    }
}

/** The page's loads, counted in the page itself: a new document counts 1 more. */
const countLoad = () =>
    page.evaluate(`
        if (!window.counted) {
            window.counted = true;
            sessionStorage.setItem("test.loads", String(Number(sessionStorage.getItem("test.loads") ?? 0) + 1));
        }
    `);

async function ready(): Promise<void> {
    await until(
        async () =>
            (await page
                .evaluate(
                    `return String(Boolean(document.querySelector('.topbar [aria-label="Menu"]')))`,
                )
                .catch(() => "false")) === "true",
        "the session",
        20_000,
    );
    await countLoad();
}

const row = (id: ConversationId) => `.home-list .session-row[data-id="${id}"] .session`;

async function home(): Promise<void> {
    await page.navigate(`${base}/`);
    await until(
        async () =>
            (await page
                .evaluate(
                    `return String(Boolean(document.querySelector(${JSON.stringify(row(first))})))`,
                )
                .catch(() => "false")) === "true",
        "the session list",
        20_000,
    );
    await page.click({ selector: row(first) });
    await ready();
    await reach({ path: `/s/${first}`, layers: 0 }, "the session");
}

const openMenu = async () => {
    // A tap right after the screen moved is let go (back.js): wait as a person does.
    await new Promise((resolve) => setTimeout(resolve, 400));
    await page.click({ selector: '.topbar [aria-label="Menu"]' });
    await reach({ sheet: "menu", layers: 1 }, "the menu, with its history entry");
};

before(async () => {
    if (chromium === undefined) {
        return;
    }

    app = await openApp(scriptedModel(() => fauxAssistantMessage([fauxText("ok")])));
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "back-reload-")),
        load: async () => undefined,
        save: () => {},
    });
    first = await newSession(app);
    await app.commands.updateSession(first, owner(app), { title: "First" });
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

/** Back, as a phone's back gesture or button does it, once. */
const back = () => page.evaluate(`history.back()`);

test("after a reload on a layer's entry, back goes 1 step", real, async () => {
    await home();
    await openMenu();
    await page.reload();
    await ready();
    await reach(
        { path: `/s/${first}`, layers: 0, sheet: null },
        "the session, with no layer entry",
    );
    await back();
    await reach({ path: "/" }, "the list, 1 step back");
});

test("a reload right after a layer closes happens, and back goes 1 step", real, async () => {
    await home();
    await openMenu();
    const loads = (await where()).loads;

    await page
        .evaluate(
            `(await import("/store.js")).closeSheet(); setTimeout(() => location.reload(), 10);`,
        )
        .catch(() => {});
    await until(
        async () => (
            await countLoad().catch(() => undefined),
            (await where().catch(() => undefined))?.loads === loads + 1
        ),
        "the reload",
        20_000,
    );
    await ready();
    await reach({ path: `/s/${first}`, layers: 0, sheet: null }, "the session after the reload");
    await back();
    await reach({ path: "/" }, "the list, 1 step back");
});

test("a traversal that comes late is not asked again", real, async () => {
    await home();
    await openMenu();
    // The browser holds the traversal back longer than back.js waits for it, as a busy page after a reload can.
    await page.evaluate(`
        const go = history.go.bind(history);
        history.go = (delta) => setTimeout(() => go(delta), 700);
        (await import("/store.js")).closeSheet();
    `);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await reach({ path: `/s/${first}`, layers: 0, sheet: null }, "the session, 1 step back");
    assert.equal(
        await page.evaluate(`return new URL(navigation.currentEntry.url).pathname`),
        `/s/${first}`,
    );
    await back();
    await reach({ path: "/" }, "the list, 1 step back");
});
