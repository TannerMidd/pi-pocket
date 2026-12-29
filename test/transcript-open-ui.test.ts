// What a person opened in the conversation stays open when another module draws it: as the app starts, and later.
import {
    type App,
    cleanUp,
    loopback,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import { appendTurns, assistantTurn, compactionTurn, userTurn } from "./recall-helpers.ts";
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
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

/** The module that draws the conversation in a new profile. */
const MODULE = "pocket-transcript";

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let id: ConversationId;
let other: ConversationId;
/** While set, the module's own files wait: the app has started, and its own page shows the conversation. */
let held: Promise<void> | undefined;

const inPage = async <T>(expression: string): Promise<T> =>
    JSON.parse(await page.evaluate(`return JSON.stringify(${expression})`)) as T;

const shows = (selector: string, what: string): Promise<void> =>
    until(
        () => inPage<boolean>(`document.querySelector(${JSON.stringify(selector)}) !== null`),
        what,
        20_000,
    );

before(async () => {
    if (chromium === undefined) {
        return;
    }

    app = await openApp(scriptedModel(() => fauxAssistantMessage([fauxText("ok")])));
    const handler = createHandler({
        app,
        listen: { host: loopback, port: 0 },
        restart: () => {},
    });

    server = createServer((request, response) => {
        const asset = request.url?.includes(MODULE) === true && request.url.includes(".js");

        void (asset ? Promise.resolve(held) : Promise.resolve()).then(() =>
            handler(request, response),
        );
    });
    await new Promise<void>((resolve) => server.listen(0, loopback, resolve));
    base = `http://${loopback}:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "transcript-open-ui-")),
        load: async () => undefined,
        save: () => {},
    });

    other = await newSession(app, work);
    id = await newSession(app, work);
    const [first] = await appendTurns(app, id, [userTurn("The rule."), assistantTurn("Noted.")]);

    await appendTurns(app, id, [
        compactionTurn(first!, "## Goal\n- Keep the audit read-only."),
        userTurn("The turn after the summary."),
        assistantTurn("Read-only."),
    ]);
    page = await browsers.open(1);
    await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await shows(".session-row", "the list of sessions");
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

const divider = ".divider[id] button.link";

/** Whether this tab runs `MODULE`: with it, the module's page shows the conversation, else the app's own. */
const runs = `(await import("/extension-ui.js")).browserModuleState(${JSON.stringify(MODULE)})?.status === "ready"`;

/** Remember the divider on screen, and open its summary. */
async function openSummary(): Promise<void> {
    await page.evaluate(
        `globalThis.drawn = document.querySelector("${divider}"); globalThis.drawn.click()`,
    );
    await shows(".divider-body", "the open summary");
}

/** The other page draws the conversation: `MODULE` runs, or not, and the divider from before is gone. */
async function redrawn(on: boolean): Promise<void> {
    await until(
        () =>
            inPage<boolean>(
                `${runs} === ${String(on)} && !globalThis.drawn.isConnected && document.querySelector("${divider}") !== null`,
            ),
        `the conversation with its module ${on ? "on" : "off"}`,
        20_000,
    );
    await page.evaluate(`globalThis.drawn = document.querySelector("${divider}")`);
}

/** Open the summary in the app's own page, before `MODULE` arrives. Then the module draws the conversation. */
async function openWhileWaiting(): Promise<void> {
    let release = () => {};

    held = new Promise((resolve) => {
        release = resolve;
    });

    try {
        await page.navigate(`${base}/s/${String(id)}`);
        await shows(divider, "the divider in the app's own page");
        assert.equal(await inPage(runs), false);
        await openSummary();
    } finally {
        release();
        held = undefined;
    }

    await redrawn(true);
}

const isOpen = () => inPage<boolean>(`document.querySelector(".divider-body") !== null`);

test("a summary opened before the conversation's module arrives stays open", real, async () => {
    await openWhileWaiting();
    assert.equal(await isOpen(), true);
});

test(
    "a summary stays open as its module goes and comes, and folds when the person leaves",
    real,
    async () => {
        await openWhileWaiting();

        for (const on of [false, true]) {
            await app.setExtensionEnabled(owner(app), `${MODULE}.ts`, on);
            await redrawn(on);
            assert.equal(await isOpen(), true);
        }

        // Without a reload: another session, then back.
        for (const [to, there] of [
            [other, `document.querySelector("${divider}") === null`],
            [id, `document.querySelector("${divider}") !== null`],
        ] as const) {
            await page.evaluate(`(await import("/store.js")).navigate(${String(to)})`);
            await until(() => inPage<boolean>(there), `session ${String(to)}`, 20_000);
        }

        assert.equal(await isOpen(), false);
    },
);
