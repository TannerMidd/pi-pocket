// The Files tile, Changes, and the Browser panel as people see them: where their controls and messages sit, on a phone
// and a desktop. The page's own fetches answer Changes, branches, and the browser, so no git, page, or switch is real.
import {
    type App,
    cleanUp,
    newSession,
    openApp,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
let id: ConversationId;

/** Run a script in the page and read back the JSON it returns. */
async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

/** Wait until a script in the page returns true. */
const settle = (script: string, what: string) =>
    until(async () => (await inPage<boolean>(`return JSON.stringify(${script})`)) === true, what);

/** A box as `[left, top, right, bottom]`, or null. */
const box = (selector: string) =>
    inPage<[number, number, number, number] | null>(`
        const rect = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();

        return JSON.stringify(rect ? [rect.left, rect.top, rect.right, rect.bottom].map(Math.round) : null);
    `);

/**
 * Answers for what this file checks, in place of the server: Changes with one file on a branch, its branches, a
 * folder that never finishes and one that fails to read, and the browser's routes refused.
 */
const STUBS = `
    const real = window.fetch.bind(window);
    const json = (body, status = 200) => Response.json(body, { status });

    window.fetch = async (input, init) => {
        const url = new URL(input.url ?? input, location.href);
        const tail = url.pathname.replace(/^\\/api\\/c\\/\\d+\\//, "");
        const path = url.searchParams.get("path") ?? "";

        if (tail.startsWith("browser/")) {
            return json({ error: "Not in this test." }, 503);
        }

        if (tail === "changes") {
            return json({
                files: [
                    { path: "notes.md", kind: "modified", added: 1, removed: 1, version: "1" },
                    { path: "styles.css", oldPath: "assets/guide-map-styles.css", kind: "renamed", added: 0, removed: 0, version: "1" },
                ],
                repo: { root: ${JSON.stringify(work)}, branch: "feature/crossings", head: "test" },
                more: 0,
                piOnly: [],
            });
        }

        if (tail === "changes/diff") {
            return new Response("diff --git a/notes.md b/notes.md\\n--- a/notes.md\\n+++ b/notes.md\\n@@ -1 +1 @@\\n-old\\n+new\\n");
        }

        if (tail === "branches") {
            return json({ current: "feature/crossings", local: [{ name: "feature/crossings", current: true }], remote: [] });
        }

        if (tail === "view" && path.endsWith("/slow")) {
            return new Promise(() => {});
        }

        if (tail === "view" && path.endsWith("/locked")) {
            return json({ error: "Could not read this folder because its permissions do not let the server list it." }, 403);
        }

        return real(input, init);
    };
`;

/** The session, freshly loaded with the stubs at `viewport`, with no panel open. */
async function fresh(viewport: { width: number; height: number }): Promise<void> {
    await page.setViewport({ ...VIEWPORTS.desktop, ...viewport });
    await page.navigate(`${base}/s/${id}`);
    await settle(`document.querySelector(".composer textarea") !== null`, "the session");
    await page.evaluate(STUBS);
    await page.evaluate(`
        const { store } = await import("/store.js");

        store.set({ filesOpen: false, browserOpen: false, view: { ...store.state.view, branch: { branch: "feature/crossings" } } });
    `);
}

const openFiles = (tab: string) =>
    page.evaluate(`(await import("/files-panel.js")).setFilesOpen(true, ${JSON.stringify(tab)})`);

before(async () => {
    if (chromium === undefined) {
        return;
    }

    writeFileSync(join(work, "notes.md"), "new\n");
    mkdirSync(join(work, "slow"), { recursive: true });
    mkdirSync(join(work, "locked"), { recursive: true });
    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "panels-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    id = await newSession(app);
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await settle(`location.pathname === "/"`, "signed in");
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("the branch picker in Changes opens at the branch that opened it", real, async () => {
    await fresh({ width: 1920, height: 1080 });
    await openFiles("changes");
    await settle(`document.querySelector(".dr .dr-branch") !== null`, "the review's branch");
    await page.evaluate(`document.querySelector(".dr .dr-branch").click()`);
    await settle(`document.querySelector(".pop-menu") !== null`, "the branch picker");
    const branch = (await box(".dr .dr-branch"))!;
    const picker = (await box(".pop-menu"))!;

    assert.ok(picker[1] >= branch[3] && picker[1] - branch[3] < 24, `under the branch: ${picker}`);
    assert.ok(Math.abs(picker[0] - branch[0]) < 24, `beside it: ${picker} ${branch}`);
});

test("a phone's review names Viewed and starts its first diff high", real, async () => {
    await fresh(VIEWPORTS.mobile);
    await openFiles("changes");
    await settle(`document.querySelector(".dv-viewed span")?.offsetWidth > 0`, "the Viewed label");
    const first = (await box(".dr-file"))!;

    assert.ok(first[1] < 210, `the first diff starts at ${first[1]}`);
    await settle(
        `document.querySelector('.dr-file[data-path="styles.css"] .dv-name') !== null`,
        "the renamed file",
    );
    const name = (await box('.dr-file[data-path="styles.css"] .dv-name'))!;
    const arrow = (await box('.dr-file[data-path="styles.css"] .dv-to'))!;

    assert.ok(name[3] - name[1] < 24, `a renamed file's new name keeps one line: ${name}`);
    assert.ok(arrow[2] <= name[0], `the arrow shows before the new name: ${arrow} ${name}`);
});

test("a folder that loads or fails says so on a line of its own", real, async () => {
    await fresh({ width: 1920, height: 1080 });
    await openFiles("files");
    await settle(`document.querySelector('.ft-row[data-path$="/slow"]') !== null`, "the tree");
    await page.evaluate(`document.querySelector('.ft-row[data-path$="/slow"]').click()`);
    await page.evaluate(`document.querySelector('.ft-row[data-path$="/locked"]').click()`);
    await settle(
        `document.querySelector('.ft-status[role="status"] .spinner') !== null`,
        "loading",
    );
    await settle(`document.querySelector('.ft-status[role="alert"]') !== null`, "the error");
    const fits = await inPage<boolean>(`
        const line = document.querySelector('.ft-status[role="alert"]');

        return JSON.stringify(line.scrollWidth <= line.clientWidth && line.getClientRects().length > 0);
    `);

    assert.ok(fits, "the error wraps inside the tree");
});

test(
    "a covering Browser panel has Done, and its count sits beside the console's icon",
    real,
    async () => {
        await fresh(VIEWPORTS.mobile);
        await page.evaluate(`
        const { store } = await import("/store.js");

        store.set({ browserOpen: true, browser: { conversationId: ${Number(id)}, available: true, open: false, errors: 128, logs: 130 } });
    `);
        await settle(`document.querySelector(".browser-leave") !== null`, "Done");
        assert.equal(
            await inPage(
                `return JSON.stringify(document.querySelector(".browser-close") === null)`,
            ),
            true,
        );
        const icon = (await box('.browser-bar [aria-label="Console"] .icon'))!;
        const badge = (await box('.browser-bar [aria-label="Console"] .badge'))!;

        assert.ok(badge[0] >= icon[2], `the count ${badge} is beside the icon ${icon}`);
        await page.evaluate(`document.querySelector(".browser-leave").click()`);
        await settle(
            `document.querySelector(".browser:not(.leaving)") === null`,
            "back to the conversation",
        );

        await page.setViewport({ ...VIEWPORTS.desktop, width: 1920, height: 1080 });
        await page.evaluate(`(await import("/browser.js")).setBrowserOpen(true)`);
        await settle(
            `document.querySelector(".browser-close") !== null`,
            "Close beside the conversation",
        );
        assert.equal(
            await inPage(
                `return JSON.stringify(document.querySelector(".browser-leave") === null)`,
            ),
            true,
        );
        await page.evaluate(`(await import("/browser.js")).setBrowserOpen(false)`);
    },
);

test(
    "a phone's notice keeps clear of the review's controls and an open file's way back",
    real,
    async () => {
        await fresh(VIEWPORTS.mobile);
        await openFiles("changes");
        await settle(
            `Math.abs(document.querySelector(".dr-summary")?.getBoundingClientRect().left ?? 99) < 20`,
            "the review in place",
        );
        await page.evaluate(`(await import("/store.js")).notify("info", "Copied the path.")`);
        await settle(`document.querySelector(".notice") !== null`, "the notice");
        // Past the notice's slide in.
        await page.evaluate(`await new Promise((resolve) => setTimeout(resolve, 600))`);
        const summary = (await box(".dr-summary"))!;
        const notice = (await box(".notice"))!;

        assert.ok(
            notice[1] >= summary[3],
            `the notice ${notice} is under the review's controls ${summary}`,
        );
        await page.evaluate(
            `document.querySelectorAll(".notice button").forEach((each) => each.click())`,
        );

        await openFiles("files");
        await page.evaluate(`(await import("/ui.js")).openFile("notes.md")`);
        await settle(
            `Math.abs(document.querySelector(".ft-view:not(.leaving) .ft-view-head")?.getBoundingClientRect().left ?? 99) < 20`,
            "the file in place",
        );
        await page.evaluate(`(await import("/store.js")).notify("info", "Copied.")`);
        await settle(`document.querySelector(".notice") !== null`, "the notice");
        // Past the notice's slide in.
        await page.evaluate(`await new Promise((resolve) => setTimeout(resolve, 600))`);
        const head = (await box(".ft-view-head"))!;
        const after = (await box(".notice"))!;

        assert.ok(after[1] >= head[3], `the notice ${after} is under the file's head ${head}`);
    },
);
