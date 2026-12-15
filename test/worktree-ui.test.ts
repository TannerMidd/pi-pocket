import { cleanUp, context, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, statfsSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { PocketApp } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import type { WorktreeStorageFsOps } from "../src/server/worktree-storage.ts";
import {
    commitSessionMeta,
    createGate,
    initWorktreeRepo,
    openWorktreeApp,
    startPrivateHttp,
} from "./worktree-helpers.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

const dataDir = join(root, "wt-ui-data");
const repo = join(root, "wt-ui-repo");
const repoB = join(root, "wt-ui-repo-b");
const overrideDir = join(root, "wt-ui-override");

let fakeAvailableBytes: number | null = null;
let app: PocketApp;
let server: Server;
let ownerBrowsers: Browsers;
let guestBrowsers: Browsers;
let ownerPage: BrowserPage;
let guestPage: BrowserPage;

const inPage = async <T>(page: BrowserPage, script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;

const click = (page: BrowserPage, selector: string) =>
    page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click();`);

const textOf = (page: BrowserPage, selector: string) =>
    inPage<string>(
        page,
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}).textContent)`,
    );

const isDisabled = (page: BrowserPage, selector: string) =>
    inPage<boolean>(
        page,
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}).disabled)`,
    );

const openSheetIn = (page: BrowserPage, sheet: Record<string, unknown>) =>
    page.evaluate(
        `const { openSheet } = await import("/store.js"); openSheet(${JSON.stringify(sheet)});`,
    );

const waitInPage = (page: BrowserPage, script: string, what: string) =>
    until(async () => (await inPage<boolean>(page, script)) === true, what, 10_000);

const waitForSelector = (page: BrowserPage, selector: string, what = selector) =>
    waitInPage(
        page,
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
        what,
    );

async function openLoggedInTab(prefix: string, base: string, token: string, label: string) {
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(root, prefix)),
        load: async () => undefined,
        save: () => {},
    });
    const page = await browsers.open(1);

    await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
    await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);
    await waitForSelector(page, ".layout", label);

    return { browsers, page };
}

before(async () => {
    if (chromium === undefined) {
        return;
    }

    initWorktreeRepo(repo, { "index.ts": "export const ok = 1;\n" });
    initWorktreeRepo(repoB, { "a.ts": "1\n", "b.ts": "2\n", "c.ts": "3\n" });
    mkdirSync(overrideDir, { recursive: true });

    const fsOps: WorktreeStorageFsOps = {
        statfsSync(path) {
            const info = statfsSync(path, { bigint: true });

            if (fakeAvailableBytes === null) {
                return info;
            }

            const bsize = info.bsize > 0n ? info.bsize : 4096n;

            return { ...info, bavail: BigInt(Math.floor(fakeAvailableBytes)) / bsize };
        },
    };

    app = await openWorktreeApp(undefined, {
        dataDir,
        defaultCwd: realpathSync.native(repo),
        worktreesDir: realpathSync.native(overrideDir),
        worktreeFsOps: fsOps,
        provider: scriptedModel().provider,
    });
    // Disable session-cleanup to prove the owner Worktrees entry is built-in and independent of it.
    await app.setExtensionEnabled(owner(app), "session-cleanup.ts", false);

    const started = await startPrivateHttp(undefined, app);

    server = started.server;
    const guest = app.config.addUser("Guest", "guest");
    const ownerTab = await openLoggedInTab(
        "browser-owner-",
        started.base,
        app.config.ownerToken,
        "owner shell",
    );
    const guestTab = await openLoggedInTab(
        "browser-guest-",
        started.base,
        guest.token,
        "guest shell",
    );

    ownerBrowsers = ownerTab.browsers;
    ownerPage = ownerTab.page;
    guestBrowsers = guestTab.browsers;
    guestPage = guestTab.page;
});

after(async () => {
    await ownerBrowsers?.closeAll({ final: true }).catch(() => undefined);
    await guestBrowsers?.closeAll({ final: true }).catch(() => undefined);
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "owner Worktrees switches, non-owner isolation, placement preview, no silent fallback, and released-worker notice",
    real,
    async () => {
        const waitStore = (page: BrowserPage, expr: string, what: string) =>
            waitInPage(
                page,
                `const { store } = await import("/store.js"); return JSON.stringify(${expr});`,
                what,
            );
        const hasSettingsButton = (page: BrowserPage, label: string) =>
            inPage<boolean>(
                page,
                `return JSON.stringify([...document.querySelectorAll(".nav-menu button")].some((b) => b.textContent.includes(${JSON.stringify(label)})))`,
            );
        const folderOptionState = () =>
            inPage<{ checked: boolean; openDisabled: boolean }>(
                ownerPage,
                `const box = document.querySelector('.fp-options input[type="checkbox"]');
                 const openBtn = document.querySelector('.fp-buttons .button.primary');
                 return JSON.stringify({ checked: box.checked, openDisabled: openBtn.disabled });`,
            );

        await openSheetIn(ownerPage, { type: "menu", section: "settings" });
        await waitForSelector(ownerPage, ".nav-menu", "owner settings menu");
        assert.equal(await hasSettingsButton(ownerPage, "Worktrees"), true);

        await ownerPage.evaluate(
            `[...document.querySelectorAll(".nav-menu button")].find((b) => b.textContent.includes("Worktrees")).click();`,
        );
        await waitForSelector(ownerPage, '[data-section="worktree-settings"]', "owner switches");

        await click(ownerPage, '[aria-label="Allow new worktrees"]');
        await until(() => app.config.worktreesEnabled === false, "worktreesEnabled persisted");
        await click(ownerPage, '[aria-label="Clean up finished workers\' worktrees"]');
        await until(
            () => app.config.worktreeCleanupOnComplete === false,
            "worktreeCleanupOnComplete persisted",
        );
        assert.equal(app.config.worktreeAutoCleanup.enabled, false);
        assert.equal(app.config.worktreeCleanupDelayHours, 2);
        await ownerPage.evaluate(
            `[...document.querySelectorAll('[data-setting="worktree-cleanup-delay"] button')].find((b) => b.textContent.trim() === "1h").click();`,
        );
        await until(
            () => app.config.worktreeCleanupDelayHours === 1,
            "worktreeCleanupDelayHours 1h persisted",
        );
        await waitStore(
            guestPage,
            "store.state.server?.worktreeCleanupDelayHours === 1",
            "guest 1h",
        );
        await ownerPage.evaluate(
            `[...document.querySelectorAll('[data-setting="worktree-cleanup-delay"] button')].find((b) => b.textContent.trim() === "2h").click();`,
        );
        await until(
            () => app.config.worktreeCleanupDelayHours === 2,
            "worktreeCleanupDelayHours 2h restored",
        );

        await waitStore(guestPage, "store.state.server?.worktreesEnabled === false", "guest off");

        await openSheetIn(guestPage, { type: "menu", section: "settings" });
        await waitForSelector(guestPage, ".nav-menu", "guest settings menu");
        assert.equal(await hasSettingsButton(guestPage, "Worktrees"), false);

        await ownerPage.evaluate(
            `window.__st = (await import("/store.js")).store; window.__on = () => window.__st.state.server?.worktreesEnabled; window.__f = window.fetch.bind(window); window.fetch = async (u, o) => { if (window.__drop && String(u).endsWith("/api/settings") && o?.method === "POST") { window.__drop = false; window.__s = window.__st.state.streamId; dispatchEvent(new Event("pagehide")); } const r = await window.__f(u, o); if (String(u).endsWith("/api/settings") && o?.method === "POST") { await new Promise((go) => { window.__rel = go; }); } return r; };`,
        );
        await click(ownerPage, '[aria-label="Allow new worktrees"]');
        await until(() => app.config.worktreesEnabled === true, "worktreesEnabled restored");
        await waitStore(ownerPage, "store.state.server?.worktreesEnabled && !!window.__rel", "ack");
        await app.setWorktreesEnabled(owner(app), false);
        await waitStore(ownerPage, "store.state.server?.worktreesEnabled === false", "live off");
        const acked = await inPage<boolean>(
            ownerPage,
            `const { api } = await import("/store.js"); window.__rel(); await new Promise((r) => setTimeout(r, 80)); await api("folder-favorites", { path: ${JSON.stringify(realpathSync.native(repoB))}, starred: true }); return JSON.stringify(window.__on());`,
        );

        assert.equal(acked, false);
        await app.setWorktreesEnabled(owner(app), true);
        await waitStore(
            ownerPage,
            "store.state.server?.worktreesEnabled && store.state.folderFavorites.length === 1",
            "live on and favorite",
        );
        await ownerPage.evaluate(`window.__rel = null; window.__drop = true;`);
        await click(ownerPage, '[aria-label="Allow new worktrees"]');
        await waitStore(ownerPage, "!!window.__rel", "held off ack");
        await app.setWorktreesEnabled(owner(app), true);
        await ownerPage.evaluate(`window.__st.reconnectNow();`);
        await waitStore(ownerPage, "store.state.streamId !== window.__s", "reconnected hello");
        await ownerPage.evaluate(`window.fetch = window.__f; window.__rel();`);
        await waitStore(ownerPage, "!document.querySelector('.wt-saving')", "ack settled");
        assert.equal(await inPage(ownerPage, "return JSON.stringify(window.__on())"), true);

        const modelList = app.modelList.bind(app);
        const holdHello = createGate();
        let pausedHello = false;

        app.modelList = async (...args) => {
            if (!pausedHello) {
                pausedHello = true;
                await holdHello.hold();
            }

            return modelList(...args);
        };

        try {
            await ownerPage.evaluate(`window.__s = window.__st.state.streamId;`);
            await click(ownerPage, '[aria-label="Allow new worktrees"]');
            await holdHello.entered;
            await app.setWorktreesEnabled(owner(app), true);
            holdHello.release();
            await waitStore(ownerPage, "!document.querySelector('.wt-saving')", "same-stream ack");
            assert.equal(
                await inPage(
                    ownerPage,
                    "return JSON.stringify(window.__st.state.streamId === window.__s)",
                ),
                true,
            );
            assert.equal(await inPage(ownerPage, "return JSON.stringify(window.__on())"), true);
        } finally {
            holdHello.release();
            app.modelList = modelList;
        }

        await openSheetIn(ownerPage, { type: "cwd", mode: "new" });
        await waitForSelector(ownerPage, ".folder-sheet", "owner folder picker");
        const beforeShortcut = app.sessions().length;

        await ownerPage.evaluate(
            `document.querySelector('.fp-options input[type="checkbox"]').click(); await Promise.resolve(); await Promise.resolve(); window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", code: "Digit1", ctrlKey: true, bubbles: true, cancelable: true }));`,
        );
        await waitForSelector(
            ownerPage,
            '[data-part="worktree-preview"][data-status="ready"]',
            "ready preview",
        );
        assert.equal(app.sessions().length, beforeShortcut);
        assert.match(await textOf(ownerPage, ".fp-target .mono"), /wt-ui-repo-b/);
        const readyText = await textOf(ownerPage, '[data-part="worktree-preview"]');

        assert.match(readyText, /Override/);
        assert.match(readyText, /Available:/);
        assert.match(readyText, /Est\. needed:/);

        await app.setWorktreesEnabled(owner(app), false);
        await waitForSelector(
            ownerPage,
            '[data-part="worktree-preview"][data-status="disabled"]',
            "live disabled preview",
        );
        assert.deepEqual(await folderOptionState(), { checked: true, openDisabled: true });

        await click(ownerPage, '.fp-options input[type="checkbox"]');
        assert.deepEqual(await folderOptionState(), { checked: false, openDisabled: false });

        await app.setWorktreesEnabled(owner(app), true);
        await waitStore(ownerPage, "store.state.server?.worktreesEnabled === true", "owner on");
        fakeAvailableBytes = 1024;
        await click(ownerPage, '.fp-options input[type="checkbox"]');
        await waitForSelector(
            ownerPage,
            '[data-part="worktree-preview"][data-status="low-space"]',
            "low-space preview",
        );
        assert.equal(await isDisabled(ownerPage, ".fp-buttons .button.primary"), true);
        fakeAvailableBytes = null;

        const created = await app.commands.createSession(owner(app), {
            cwd: realpathSync.native(repo),
            title: "Preview session",
            worktree: true,
        });
        const wtBranch = app.sessionMeta(created.id)!.worktree!.branch;

        await app.commands.configure(created.id, owner(app), {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });
        await app.commands.submit(created.id, owner(app), {
            text: "Hello preview",
            requestId: "wt-ui-req-1",
        });
        await until(() => Boolean(app.sessionMeta(created.id)), "session committed");

        await guestPage.evaluate(
            `const { navigate } = await import("/store.js"); navigate(${created.id});`,
        );
        await waitForSelector(guestPage, ".title-worktree", "guest sees worktree pill");
        await click(guestPage, ".title-worktree");
        await waitForSelector(
            guestPage,
            '[data-section="current-worktree"]',
            "guest worktree sheet",
        );
        const guestSheet = await inPage<{ text: string; hasSettings: boolean }>(
            guestPage,
            `return JSON.stringify({
                text: document.querySelector(".sheet").textContent,
                hasSettings: document.querySelector('[data-section="worktree-settings"]') !== null,
            })`,
        );

        assert.equal(guestSheet.hasSettings, false);
        assert.match(guestSheet.text, new RegExp(wtBranch));
        assert.equal(guestSheet.text.includes("wt-ui-repo"), false);

        await guestPage.evaluate(`
            const { store, openSheet } = await import("/store.js");
            const firstUser = [...store.state.view.entries.values()].find((e) => e.kind === "user");
            openSheet({ type: "message", entryId: firstUser.id });
        `);
        await waitForSelector(guestPage, ".message-worktree", "guest message sheet");
        await click(guestPage, '.message-worktree [role="switch"]');
        await waitForSelector(
            guestPage,
            '[data-part="worktree-preview"][data-status="ready"]',
            "guest message preview",
        );
        assert.equal(
            await inPage<boolean>(
                guestPage,
                `return JSON.stringify(document.querySelector(".wt-preview-path") !== null)`,
            ),
            false,
        );
        await app.commands.configure(created.id, owner(app), { cwd: realpathSync.native(repoB) });
        await waitInPage(
            guestPage,
            `return JSON.stringify((document.querySelector(".wt-preview-metrics")?.getAttribute("title") ?? "").includes("3 tracked files"))`,
            "message preview refreshed after conversation cwd change",
        );

        fakeAvailableBytes = 1024;
        await guestPage.evaluate(
            `[...document.querySelectorAll(".message-actions button")].find((b) => b.textContent.includes("Edit and send again")).click();`,
        );
        await waitForSelector(guestPage, "textarea", "edit-and-send-again textarea");
        await click(guestPage, '.message-worktree [role="switch"]');
        await waitInPage(
            guestPage,
            `return JSON.stringify(document.querySelector('[data-part="worktree-preview"]') === null)`,
            "edit preview cleared after toggle off",
        );
        await click(guestPage, '.message-worktree [role="switch"]');
        await waitForSelector(
            guestPage,
            '[data-part="worktree-preview"][data-status="low-space"]',
            "edit low-space preview",
        );
        assert.equal(await isDisabled(guestPage, ".dialog-bar .button.primary"), true);
        await click(guestPage, '.message-worktree [role="switch"]');
        assert.equal(await isDisabled(guestPage, ".dialog-bar .button.primary"), false);
        await guestPage.evaluate(`document.querySelector(".sheet textarea").focus()`);
        await guestPage.press("Escape");
        await waitForSelector(guestPage, ".message-actions", "Escape returned to message actions");
        fakeAvailableBytes = null;

        const releasedSession = await app.commands.createSession(owner(app), {
            cwd: realpathSync.native(repo),
            title: "Released worker",
        });

        await commitSessionMeta(app, context, releasedSession.id, (meta) => {
            meta.worktreeReleased = {
                branch: "pocket/worker-done",
                source: "/secret/host/path/repo",
                at: Date.now(),
                state: "released",
            };
        });
        await guestPage.evaluate(
            `const { closeSheet, navigate } = await import("/store.js"); closeSheet(); navigate(${releasedSession.id});`,
        );
        await waitForSelector(
            guestPage,
            '[data-part="worktree-released"]',
            "released worker bar shown",
        );
        const releasedBarText = await textOf(guestPage, '[data-part="worktree-released"]');

        assert.match(releasedBarText, /Read-only/);
        assert.match(releasedBarText, /pocket\/worker-done/);
        assert.match(releasedBarText, /Start a new session or worker to continue/);
        assert.equal(releasedBarText.includes("/secret/host/path"), false);
        assert.equal(
            await inPage<boolean>(
                guestPage,
                `return JSON.stringify(document.querySelector('[data-part="composer"] textarea') === null)`,
            ),
            true,
            "released unarchived worker hides editable composer on desktop",
        );
        assert.equal(app.sessionMeta(releasedSession.id)?.archived, undefined);

        // Phone viewport (390x844): released unarchived worker stays clearly read-only with no horizontal overflow.
        await ownerPage.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await ownerPage.evaluate(
            `const { closeSheet, navigate } = await import("/store.js"); closeSheet(); navigate(${releasedSession.id});`,
        );
        await waitForSelector(
            ownerPage,
            '[data-part="worktree-released"]',
            "released worker read-only bar on phone",
        );
        const phoneState = await inPage<{ text: string; hasTextarea: boolean; overflow: boolean }>(
            ownerPage,
            `const bar = document.querySelector('[data-part="worktree-released"]');
             return JSON.stringify({
                 text: bar?.textContent ?? "",
                 hasTextarea: document.querySelector('[data-part="composer"] textarea') !== null,
                 overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
             });`,
        );

        assert.match(phoneState.text, /Read-only/);
        assert.match(phoneState.text, /pocket\/worker-done/);
        assert.equal(phoneState.hasTextarea, false);
        assert.equal(phoneState.overflow, false);

        assert.equal(ownerPage.state(true).errors, 0);
        assert.equal(guestPage.state(true).errors, 0);
    },
);
