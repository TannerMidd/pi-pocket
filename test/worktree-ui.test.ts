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
import { git as runGit } from "../src/server/git.ts";
import { setWorktreeGitForTest } from "../src/server/worktrees.ts";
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
    async (t) => {
        const initialWorktreesEnabled = app.config.worktreesEnabled;

        t.after(async () => {
            fakeAvailableBytes = null;
            await app.setWorktreesEnabled(owner(app), initialWorktreesEnabled);
        });

        const waitStore = (page: BrowserPage, expr: string, what: string) =>
            waitInPage(
                page,
                `const { store } = await import("/store.js"); return JSON.stringify(${expr});`,
                what,
            );
        const waitSwitch = (label: string, on: boolean, what: string) =>
            waitInPage(
                ownerPage,
                `const el = document.querySelector(${JSON.stringify(`[aria-label=${JSON.stringify(label)}]`)});
                 return JSON.stringify(
                     el !== null &&
                         el.getAttribute("aria-checked") === ${JSON.stringify(String(on))} &&
                         el.getAttribute("aria-disabled") !== "true",
                 );`,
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
            `[...document.querySelectorAll('[data-setting="worktree-cleanup-delay"] button')].find((b) => b.textContent.trim() === "1 day").click();`,
        );
        await until(
            () => app.config.worktreeCleanupDelayHours === 24,
            "worktreeCleanupDelayHours 1 day persisted",
        );
        await waitStore(
            guestPage,
            "store.state.server?.worktreeCleanupDelayHours === 24",
            "guest 1 day",
        );
        await waitInPage(
            ownerPage,
            `const buttons = [...document.querySelectorAll('[data-setting="worktree-cleanup-delay"] button')];
             const one = buttons.find((b) => b.textContent.trim() === "1 day");
             const two = buttons.find((b) => b.textContent.trim() === "2 hours");
             return JSON.stringify(
                 Boolean(one && two) &&
                     !one.disabled &&
                     one.getAttribute("aria-pressed") === "true" &&
                     !two.disabled &&
                     two.getAttribute("aria-pressed") === "false",
             );`,
            "owner 1 day delay settled",
        );
        await ownerPage.evaluate(
            `[...document.querySelectorAll('[data-setting="worktree-cleanup-delay"] button')].find((b) => b.textContent.trim() === "2 hours").click();`,
        );
        await until(
            () => app.config.worktreeCleanupDelayHours === 2,
            "worktreeCleanupDelayHours 2h restored",
        );

        await waitStore(guestPage, "store.state.server?.worktreesEnabled === false", "guest off");

        await openSheetIn(guestPage, { type: "menu", section: "settings" });
        await waitForSelector(guestPage, ".nav-menu", "guest settings menu");
        assert.equal(await hasSettingsButton(guestPage, "Worktrees"), false);

        await waitSwitch("Allow new worktrees", false, "owner worktreesEnabled off settled");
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
        await waitSwitch("Allow new worktrees", true, "owner worktreesEnabled on settled");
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
        // The app goes by the browser's platform, which is this machine's.
        const mod = process.platform === "darwin" ? "metaKey" : "ctrlKey";

        await ownerPage.evaluate(
            `document.querySelector('.fp-options input[type="checkbox"]').click(); await Promise.resolve(); await Promise.resolve(); window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", code: "Digit1", ${mod}: true, bubbles: true, cancelable: true }));`,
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
        // The new folder is read in the background: until then the choice is away for a moment.
        await waitForSelector(
            guestPage,
            '.message-worktree [role="switch"]',
            "worktree choice back once the new folder was read",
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

const DESKTOP_VIEWPORT = { width: 1280, height: 800, scale: 1, mobile: false };
const PHONE_VIEWPORT = { width: 390, height: 844, scale: 1, mobile: true };

async function seedSession(
    title: string,
    options: { worktree?: boolean; prompt?: string; requestId?: string } = {},
) {
    const created = await app.commands.createSession(owner(app), {
        cwd: realpathSync.native(repo),
        title,
        ...(options.worktree ? { worktree: true } : {}),
    });

    if (options.prompt !== undefined) {
        await app.commands.configure(created.id, owner(app), {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });
        await app.commands.submit(created.id, owner(app), {
            text: options.prompt,
            requestId: options.requestId ?? `wt-ui-${created.id}`,
        });
    }

    return created;
}

const releaseWorker = (
    id: Parameters<typeof commitSessionMeta>[2],
    branch: string,
    options: { cwd?: string; clearWorktree?: boolean } = {},
) =>
    commitSessionMeta(app, context, id, (meta) => {
        if (options.clearWorktree) {
            delete meta.worktree;
        }

        if (options.cwd !== undefined) {
            meta.cwd = options.cwd;
        }

        meta.worktreeReleased = {
            branch,
            source: realpathSync.native(repo),
            at: Date.now(),
            state: "released",
        };
    });

const navigateIn = (page: BrowserPage, id: number) =>
    page.evaluate(`(await import("/store.js")).navigate(${id});`);

const openFilesIn = (page: BrowserPage) =>
    page.evaluate(`(await import("/points.js")).serviceOf("pocket-files").show("files");`);

const draftOf = (page: BrowserPage, id: number) =>
    inPage<string>(page, `return JSON.stringify((await import("/store.js")).drafts.get(${id}))`);

const bodyIncludes = (page: BrowserPage, text: string) =>
    inPage<boolean>(
        page,
        `return JSON.stringify(document.body.textContent.includes(${JSON.stringify(text)}))`,
    );

const clickDraftButton = (page: BrowserPage, label: string) =>
    page.evaluate(
        `[...document.querySelectorAll('[data-part="released-draft"] button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click();`,
    );

async function sessionMenuItems(
    page: BrowserPage,
    id: number,
    what: string,
    at?: { x: number; y: number },
) {
    await openSheetIn(page, at ? { type: "session", id, at } : { type: "session", id });
    await waitForSelector(page, at ? '[data-part="session-menu"]' : ".session-sheet-group", what);

    return inPage<string[]>(
        page,
        `return JSON.stringify([...document.querySelectorAll(${JSON.stringify(
            at ? '[data-part="session-menu"] .session-menu-item' : ".sheet .list-item",
        )})].map((el) => el.textContent.trim()))`,
    );
}

const readSidebarRows = (
    page: BrowserPage,
    workerId: number,
    parentId: number,
    secretText: string,
    settle = false,
) =>
    inPage<{
        workerDraft: string;
        workerStatus: string;
        parentDraft: string;
        coexisted: boolean;
        leaksText: boolean;
    }>(
        page,
        `${settle ? "await Promise.resolve(); await Promise.resolve();" : ""}
         const workerRow = document.querySelector('.sidebar [data-id="${workerId}"]');
         const parentRow = document.querySelector('.sidebar [data-id="${parentId}"]');
         return JSON.stringify({
             workerDraft: workerRow?.querySelector(".session-draft")?.textContent ?? "",
             workerStatus: workerRow?.querySelector(".session-status")?.textContent ?? "",
             parentDraft: parentRow?.querySelector(".session-draft")?.textContent ?? "",
             coexisted: Boolean(window.__draftReleasedCoexisted),
             leaksText: document.body.textContent.includes(${JSON.stringify(secretText)}),
         });`,
    );

test(
    "released worker hides checkout actions, shows Released row state, and exposes local read-only draft",
    real,
    async () => {
        await ownerPage.setViewport(DESKTOP_VIEWPORT);

        const parentSession = await seedSession("Normal parent", {
            prompt: "Parent prompt",
            requestId: "wt-ui-parent-req",
        });
        const workerSession = await seedSession("Worker checkout session", {
            prompt: "Worker prompt",
            requestId: "wt-ui-worker-req",
        });
        const missingCheckout = join(overrideDir, "missing-released-worker-checkout");

        await ownerPage.evaluate(`
            const { drafts, navigate } = await import("/store.js");
            drafts.set(${parentSession.id}, "Parent draft stays separate");
            drafts.set(${workerSession.id}, "Private unsent worker note");
            navigate(${workerSession.id});
        `);
        await waitInPage(
            ownerPage,
            `const { store } = await import("/store.js");
             return JSON.stringify([...store.state.view.entries.values()].some((e) => e.kind === "assistant"));`,
            "worker reply committed",
        );
        await waitForSelector(ownerPage, ".files-toggle", "live worker shows Files before release");
        await openFilesIn(ownerPage);
        await waitForSelector(ownerPage, ".files-tile", "Files panel opened before release");

        await releaseWorker(workerSession.id, "pocket/worker-released-check", {
            cwd: missingCheckout,
        });

        await waitForSelector(
            ownerPage,
            '[data-part="worktree-released"]',
            "released worker footer shown live",
        );
        await waitInPage(
            ownerPage,
            `return JSON.stringify(document.querySelector(".files-toggle") === null && document.querySelector(".files-tile") === null)`,
            "Files toggle and open Files tile hidden after release",
        );

        await ownerPage.evaluate(
            `window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", code: "KeyE", altKey: true, bubbles: true, cancelable: true }));`,
        );
        assert.equal(
            await inPage<boolean>(
                ownerPage,
                `return JSON.stringify(document.querySelector(".files-tile") === null)`,
            ),
            true,
        );

        await openSheetIn(ownerPage, { type: "menu" });
        await waitForSelector(ownerPage, ".nav-menu", "session menu on released worker");
        const menuPlaces = await inPage<string[]>(
            ownerPage,
            `return JSON.stringify([...document.querySelectorAll('.nav-menu [data-place]')].map((el) => el.dataset.place))`,
        );

        assert.equal(menuPlaces.includes("files"), false);
        assert.equal(menuPlaces.includes("changes"), false);

        await ownerPage.evaluate(`
            const { closeSheet, store } = await import("/store.js");
            closeSheet();
            store.set({ launcher: true });
        `);
        await waitForSelector(ownerPage, ".launcher input", "launcher on released worker");
        await ownerPage.type({ selector: ".launcher input" }, ">");
        await waitForSelector(ownerPage, '[data-part="launcher-row"]', "launcher actions");
        const launcherLabels = await inPage<string[]>(
            ownerPage,
            `return JSON.stringify([...document.querySelectorAll('.launcher [data-part="launcher-row"]')].map((el) => el.textContent))`,
        );

        assert.equal(
            launcherLabels.some((label) => /\bNew session here\b/.test(label)),
            false,
        );
        assert.equal(
            launcherLabels.some((label) => /\bFork session\b/.test(label)),
            false,
        );
        assert.equal(
            launcherLabels.some((label) => /\bFiles\b/.test(label)),
            false,
        );
        assert.equal(
            launcherLabels.some((label) => /\bChanges\b/.test(label)),
            false,
        );
        assert.equal(
            launcherLabels.some((label) => /New session/.test(label)),
            true,
        );
        assert.equal(
            launcherLabels.some((label) => /Worktree.*released/.test(label)),
            true,
        );
        assert.equal(
            launcherLabels.some((label) => label.includes("Private unsent worker note")),
            false,
        );
        await ownerPage.evaluate(`(await import("/store.js")).store.set({ launcher: false });`);

        await ownerPage.evaluate(`
            const { store, openSheet } = await import("/store.js");
            const reply = [...store.state.view.entries.values()].find((e) => e.kind === "assistant");
            openSheet({ type: "message", entryId: reply.id });
        `);
        await waitForSelector(ownerPage, ".message-actions", "message sheet on released reply");
        const replySheet = await inPage<{ text: string; hasWorktreeToggle: boolean }>(
            ownerPage,
            `return JSON.stringify({
                text: document.querySelector(".sheet").textContent,
                hasWorktreeToggle: document.querySelector(".message-worktree") !== null,
            })`,
        );

        assert.equal(replySheet.hasWorktreeToggle, false);
        assert.equal(replySheet.text.includes("Fork from here"), false);
        assert.equal(replySheet.text.includes("Send again in a new session"), false);
        assert.match(replySheet.text, /Copy text/);
        assert.match(replySheet.text, /Worktree released/);

        const workerMenuItems = await sessionMenuItems(
            ownerPage,
            workerSession.id,
            "released worker row sheet",
        );

        assert.equal(workerMenuItems.includes("New session in this folder"), false);
        assert.equal(workerMenuItems.includes("Fork"), false);
        assert.equal(workerMenuItems.includes("Copy link"), true);

        await openSheetIn(ownerPage, { type: "cwd", mode: "new" });
        await waitForSelector(
            ownerPage,
            ".folder-sheet",
            "new session picker from released worker",
        );
        await waitInPage(
            ownerPage,
            `return JSON.stringify(document.querySelector(".fp-crumbs .fp-crumb.here") !== null)`,
            "picker loaded default directory",
        );
        assert.equal(
            await inPage<boolean>(
                ownerPage,
                `return JSON.stringify(document.querySelector(".folder-missing") === null)`,
            ),
            true,
        );
        await ownerPage.evaluate(`(await import("/store.js")).closeSheet();`);

        await waitInPage(
            ownerPage,
            `const status = document.querySelector('.sidebar [data-id="${workerSession.id}"] .session-status');
             return JSON.stringify(status?.textContent.trim() === "Released");`,
            "released worker row shows Released",
        );
        const sidebarRows = await readSidebarRows(
            ownerPage,
            workerSession.id,
            parentSession.id,
            "Private unsent worker note",
        );

        assert.equal(sidebarRows.workerDraft, "");
        assert.equal(sidebarRows.workerStatus, "Released");
        assert.equal(sidebarRows.parentDraft, "Draft");
        assert.equal(sidebarRows.leaksText, false);

        await waitForSelector(
            ownerPage,
            '[data-part="released-draft"][data-open="false"]',
            "collapsed saved draft bar",
        );
        await click(ownerPage, '[data-part="released-draft"] button');
        await waitForSelector(
            ownerPage,
            '[data-part="released-draft"][data-open="true"] .released-draft-text',
            "expanded saved draft text",
        );
        const expandedDesktop = await inPage<{
            text: string;
            select: string;
            hasTextarea: boolean;
        }>(
            ownerPage,
            `const pre = document.querySelector(".released-draft-text");
             return JSON.stringify({
                 text: pre?.textContent ?? "",
                 select: pre ? getComputedStyle(pre).userSelect : "",
                 hasTextarea: document.querySelector('[data-part="composer"] textarea') !== null,
             });`,
        );

        assert.equal(expandedDesktop.text, "Private unsent worker note");
        assert.equal(expandedDesktop.select, "text");
        assert.equal(expandedDesktop.hasTextarea, false);

        await clickDraftButton(ownerPage, "Copy draft");
        assert.equal(await draftOf(ownerPage, workerSession.id), "Private unsent worker note");

        await click(ownerPage, '[data-part="released-draft"] .released-draft-head button');
        await waitForSelector(
            ownerPage,
            '[data-part="released-draft"][data-open="false"]',
            "saved draft collapsed again",
        );
        assert.equal(await bodyIncludes(ownerPage, "Private unsent worker note"), false);

        await navigateIn(guestPage, workerSession.id);
        await waitForSelector(
            guestPage,
            '[data-part="worktree-released"]',
            "guest sees released worker",
        );
        assert.equal(
            await inPage<boolean>(
                guestPage,
                `return JSON.stringify(document.querySelector('[data-part="released-draft"]') === null && !document.body.textContent.includes("Private unsent worker note"))`,
            ),
            true,
        );

        await ownerPage.setViewport(PHONE_VIEWPORT);
        await ownerPage.reload();
        await waitInPage(
            ownerPage,
            `const { store } = await import("/store.js");
             return JSON.stringify(store.state.sessionsLoaded && document.querySelector('[data-part="released-draft"][data-open="false"]') !== null);`,
            "phone reopened collapsed saved draft",
        );
        assert.equal(await bodyIncludes(ownerPage, "Private unsent worker note"), false);
        await click(ownerPage, '[data-part="released-draft"] button');
        await waitForSelector(
            ownerPage,
            '[data-part="released-draft"][data-open="true"] .released-draft-text',
            "phone expanded saved draft",
        );
        const phoneDraft = await inPage<{ text: string; overflow: boolean; hasTextarea: boolean }>(
            ownerPage,
            `return JSON.stringify({
                text: document.querySelector(".released-draft-text")?.textContent ?? "",
                overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
                hasTextarea: document.querySelector('[data-part="composer"] textarea') !== null,
            })`,
        );

        assert.equal(phoneDraft.text, "Private unsent worker note");
        assert.equal(phoneDraft.overflow, false);
        assert.equal(phoneDraft.hasTextarea, false);

        await clickDraftButton(ownerPage, "Discard");
        await clickDraftButton(ownerPage, "Cancel");
        assert.equal(await draftOf(ownerPage, workerSession.id), "Private unsent worker note");
        await clickDraftButton(ownerPage, "Discard");
        await clickDraftButton(ownerPage, "Confirm discard");
        await waitInPage(
            ownerPage,
            `return JSON.stringify(document.querySelector('[data-part="released-draft"]') === null)`,
            "saved draft bar removed after discard",
        );
        assert.equal(await draftOf(ownerPage, workerSession.id), "");
        assert.equal(await draftOf(ownerPage, parentSession.id), "Parent draft stays separate");

        await ownerPage.setViewport(DESKTOP_VIEWPORT);
        await navigateIn(ownerPage, parentSession.id);
        await waitForSelector(ownerPage, ".files-toggle", "normal session keeps Files button");
        const normalMenuItems = await sessionMenuItems(
            ownerPage,
            parentSession.id,
            "normal session row menu",
        );

        assert.equal(normalMenuItems.includes("Fork"), true);
        assert.equal(normalMenuItems.includes("New session in this folder"), true);

        assert.equal(ownerPage.state(true).errors, 0);
        assert.equal(guestPage.state(true).errors, 0);
    },
);

test(
    "released worker checkout actions fail closed across view/sessions arrival orders without affecting other sessions",
    real,
    async () => {
        await ownerPage.setViewport(DESKTOP_VIEWPORT);

        const parentSession = await seedSession("Ordering parent");
        const workerA = await seedSession("Ordering worker A", { worktree: true });
        const workerB = await seedSession("Ordering worker B", {
            worktree: true,
            prompt: "Worker B prompt",
            requestId: "wt-ui-order-worker-b",
        });

        await ownerPage.evaluate(`
            const { closeSheet, drafts } = await import("/store.js");
            closeSheet();
            drafts.set(${parentSession.id}, "Ordering parent draft");
            drafts.set(${workerA.id}, "Ordering worker A draft");
        `);

        const selectSession = async (id: number) => {
            const button = `.sidebar [data-id="${id}"] [data-part="session-button"]`;

            await waitForSelector(ownerPage, button);
            await click(ownerPage, button);
        };

        await selectSession(workerA.id);
        await waitInPage(
            ownerPage,
            `const { store } = await import("/store.js");
             const workerRow = document.querySelector('.sidebar [data-id="${workerA.id}"]');
             const parentRow = document.querySelector('.sidebar [data-id="${parentSession.id}"]');
             return JSON.stringify(
                 store.state.view.conversation?.id === ${workerA.id} &&
                 store.state.sessions.some((s) => s.id === ${workerA.id} && !s.worktreeReleased) &&
                 store.state.sessions.some((s) => s.id === ${parentSession.id}) &&
                 (workerRow?.querySelector(".session-draft")?.textContent ?? "") === "Draft" &&
                 (workerRow?.querySelector(".session-status")?.textContent ?? "") === "" &&
                 (parentRow?.querySelector(".session-draft")?.textContent ?? "") === "Draft",
             );`,
            "workerA view, pre-release sessions, and sidebar drafts loaded",
        );
        assert.equal(
            await inPage<boolean>(
                ownerPage,
                `return JSON.stringify((await import("/points.js")).serviceOf("core:automations").get().watch);`,
            ),
            true,
            "the owner can watch a PR before release",
        );
        await ownerPage.evaluate(`
            const { store } = await import("/store.js");
            window.__preReleaseView = store.state.view;
            window.__preReleaseSessions = store.state.sessions;
            window.__draftReleasedCoexisted = false;
            const checkCoexist = () => {
                const row = document.querySelector('.sidebar [data-id="${workerA.id}"]');
                const status = row?.querySelector(".session-status")?.textContent?.trim() ?? "";
                const draft = row?.querySelector(".session-draft")?.textContent?.trim() ?? "";
                if (status === "Released" && draft !== "") {
                    window.__draftReleasedCoexisted = true;
                }
            };
            window.__sidebarObserver = new MutationObserver(checkCoexist);
            window.__sidebarObserver.observe(document.querySelector(".sidebar"), {
                subtree: true,
                childList: true,
                characterData: true,
            });
        `);

        await releaseWorker(workerA.id, "pocket/order-worker-a", { clearWorktree: true });
        await waitInPage(
            ownerPage,
            `const { store } = await import("/store.js");
             return JSON.stringify(
                 Boolean(store.state.view.conversation?.id === ${workerA.id} && store.state.view.conversation?.worktreeReleased) &&
                 Boolean(store.state.sessions.find((s) => s.id === ${workerA.id})?.worktreeReleased),
             );`,
            "workerA view and sessions settled after release",
        );
        assert.equal(
            await inPage<boolean>(
                ownerPage,
                `return JSON.stringify(window.__draftReleasedCoexisted)`,
            ),
            false,
        );

        // Deterministically replay the view-ahead-of-sessions transition (live view released while list stays stale).
        await ownerPage.evaluate(`
            const { store } = await import("/store.js");
            window.__postReleaseView = store.state.view;
            window.__postReleaseSessions = store.state.sessions;
            store.set({ view: window.__preReleaseView, sessions: window.__preReleaseSessions });
        `);
        await waitInPage(
            ownerPage,
            `const workerRow = document.querySelector('.sidebar [data-id="${workerA.id}"]');
             return JSON.stringify(
                 document.querySelector('[data-part="worktree-released"]') === null &&
                 (workerRow?.querySelector(".session-draft")?.textContent ?? "") === "Draft" &&
                 (workerRow?.querySelector(".session-status")?.textContent ?? "") === "",
             );`,
            "workerA reset to pre-release view and sessions",
        );
        await ownerPage.evaluate(`
            const { store } = await import("/store.js");
            window.__draftReleasedCoexisted = false;
            store.set({ view: window.__postReleaseView });
        `);
        await waitForSelector(
            ownerPage,
            '[data-part="worktree-released"]',
            "workerA released footer rendered from view alone",
        );

        const viewAheadSidebar = await readSidebarRows(
            ownerPage,
            workerA.id,
            parentSession.id,
            "Ordering worker A draft",
            true,
        );

        assert.equal(viewAheadSidebar.workerDraft, "");
        assert.equal(viewAheadSidebar.workerStatus, "Released");
        assert.equal(viewAheadSidebar.parentDraft, "Draft");
        assert.equal(viewAheadSidebar.coexisted, false);
        assert.equal(viewAheadSidebar.leaksText, false);

        const viewAheadPre = await inPage<{
            viewReleased: boolean;
            listReleased: boolean;
            filesAvailable: boolean;
            branchAvailable: boolean;
            trustAvailable: boolean;
            watchAvailable: boolean;
        }>(
            ownerPage,
            `const { store } = await import("/store.js");
             const { serviceOf } = await import("/points.js");
             const { branchAvailable } = await import("/sheets/branch.js");
             const { trustAvailable } = await import("/trust.js");
             return JSON.stringify({
                 viewReleased: Boolean(store.state.view.conversation?.id === ${workerA.id} && store.state.view.conversation?.worktreeReleased),
                 listReleased: Boolean(store.state.sessions.find((s) => s.id === ${workerA.id})?.worktreeReleased),
                 filesAvailable: serviceOf("pocket-files").available(),
                 branchAvailable: branchAvailable(),
                 trustAvailable: trustAvailable(),
                 watchAvailable: serviceOf("core:automations").get().watch,
             });`,
        );

        assert.equal(viewAheadPre.viewReleased, true);
        assert.equal(viewAheadPre.listReleased, false);
        assert.equal(viewAheadPre.filesAvailable, false);
        assert.equal(viewAheadPre.branchAvailable, false);
        assert.equal(viewAheadPre.trustAvailable, false);
        assert.equal(viewAheadPre.watchAvailable, false);

        const workerASheetItems = await sessionMenuItems(
            ownerPage,
            workerA.id,
            "workerA sheet while list trails",
        );

        assert.equal(workerASheetItems.includes("New session in this folder"), false);
        assert.equal(workerASheetItems.includes("Fork"), false);
        assert.equal(workerASheetItems.includes("Copy link"), true);

        const workerAPopItems = await sessionMenuItems(
            ownerPage,
            workerA.id,
            "workerA pop-menu while list trails",
            { x: 200, y: 200 },
        );

        assert.equal(workerAPopItems.includes("New session in this folder"), false);
        assert.equal(workerAPopItems.includes("Fork"), false);
        assert.equal(workerAPopItems.includes("Copy link"), true);

        const parentItemsOnWorker = await sessionMenuItems(
            ownerPage,
            parentSession.id,
            "parent sheet while on released workerA",
        );

        assert.equal(parentItemsOnWorker.includes("Fork"), true);
        assert.equal(parentItemsOnWorker.includes("New session in this folder"), true);

        await ownerPage.evaluate(`
            const { closeSheet, store } = await import("/store.js");
            closeSheet();
            store.set({ sessions: window.__postReleaseSessions });
        `);
        const settledSidebar = await readSidebarRows(
            ownerPage,
            workerA.id,
            parentSession.id,
            "Ordering worker A draft",
            true,
        );

        await ownerPage.evaluate(`
            window.__sidebarObserver?.disconnect();
            delete window.__sidebarObserver;
            delete window.__draftReleasedCoexisted;
            delete window.__preReleaseView;
            delete window.__postReleaseView;
            delete window.__preReleaseSessions;
            delete window.__postReleaseSessions;
        `);

        assert.equal(settledSidebar.workerDraft, "");
        assert.equal(settledSidebar.workerStatus, "Released");
        assert.equal(settledSidebar.parentDraft, "Draft");
        assert.equal(settledSidebar.coexisted, false);
        assert.equal(settledSidebar.leaksText, false);

        await selectSession(workerB.id);
        await waitInPage(
            ownerPage,
            `const { store } = await import("/store.js");
             return JSON.stringify(
                 store.state.view.conversation?.id === ${workerB.id} &&
                 Boolean(store.state.view.conversation?.worktree) &&
                 [...store.state.view.entries.values()].some((e) => e.kind === "assistant") &&
                 document.querySelector(".title-worktree") !== null,
             );`,
            "workerB active view loaded",
        );
        await openFilesIn(ownerPage);
        await waitForSelector(ownerPage, ".files-tile", "workerB remembered Files open");

        // Switch away to parent so workerB's pre-release view is stored in keptViews.
        await selectSession(parentSession.id);
        await waitInPage(
            ownerPage,
            `const { store } = await import("/store.js");
             return JSON.stringify(store.state.view.conversation?.id === ${parentSession.id});`,
            "switched to parent",
        );

        await releaseWorker(workerB.id, "pocket/order-worker-b", { clearWorktree: true });
        await waitInPage(
            ownerPage,
            `const { store } = await import("/store.js");
             return JSON.stringify(Boolean(store.state.sessions.find((s) => s.id === ${workerB.id})?.worktreeReleased));`,
            "sessions list has workerB released",
        );

        const nonCurrentWorkerItems = await sessionMenuItems(
            ownerPage,
            workerB.id,
            "non-current workerB sheet",
        );

        assert.equal(nonCurrentWorkerItems.includes("New session in this folder"), false);
        assert.equal(nonCurrentWorkerItems.includes("Fork"), false);
        assert.equal(nonCurrentWorkerItems.includes("Copy link"), true);

        const currentParentItems = await sessionMenuItems(
            ownerPage,
            parentSession.id,
            "current parent sheet",
        );

        assert.equal(currentParentItems.includes("Fork"), true);
        assert.equal(currentParentItems.includes("New session in this folder"), true);

        const sessionsAhead = await inPage<{
            viewId: number | null;
            viewReleased: boolean;
            listReleased: boolean;
            filesAvailable: boolean;
            filesShown: boolean;
            branchAvailable: boolean;
            trustAvailable: boolean;
            watchAvailable: boolean;
            hasReleasedBar: boolean;
            hasTextarea: boolean;
            hasFilesTile: boolean;
            hasWorktreePill: boolean;
        }>(
            ownerPage,
            `const { closeSheet, filesShown, navigate, store } = await import("/store.js");
             const { serviceOf } = await import("/points.js");
             const { branchAvailable } = await import("/sheets/branch.js");
             const { trustAvailable } = await import("/trust.js");
             closeSheet();
             navigate(${workerB.id});
             const viewId = store.state.view.conversation?.id ?? null;
             const viewReleased = Boolean(store.state.view.conversation?.worktreeReleased);
             const listReleased = Boolean(store.state.sessions.find((s) => s.id === ${workerB.id})?.worktreeReleased);
             const guards = {
                 filesAvailable: serviceOf("pocket-files").available(),
                 filesShown: filesShown(),
                 branchAvailable: branchAvailable(),
                 trustAvailable: trustAvailable(),
                 watchAvailable: serviceOf("core:automations").get().watch,
             };
             await Promise.resolve();
             await Promise.resolve();
             return JSON.stringify({
                 viewId,
                 viewReleased,
                 listReleased,
                 ...guards,
                 hasReleasedBar: document.querySelector('[data-part="worktree-released"]') !== null,
                 hasTextarea: document.querySelector('[data-part="composer"] textarea') !== null,
                 hasFilesTile: document.querySelector(".files-tile") !== null,
                 hasWorktreePill: document.querySelector(".title-worktree") !== null,
             });`,
        );

        assert.equal(sessionsAhead.viewId, workerB.id);
        assert.equal(sessionsAhead.viewReleased, false);
        assert.equal(sessionsAhead.listReleased, true);
        assert.equal(sessionsAhead.filesAvailable, false);
        assert.equal(sessionsAhead.filesShown, false);
        assert.equal(sessionsAhead.branchAvailable, false);
        assert.equal(sessionsAhead.trustAvailable, false);
        assert.equal(sessionsAhead.watchAvailable, false);
        assert.equal(sessionsAhead.hasReleasedBar, true);
        assert.equal(sessionsAhead.hasTextarea, false);
        assert.equal(sessionsAhead.hasFilesTile, false);
        assert.equal(sessionsAhead.hasWorktreePill, false);

        assert.equal(ownerPage.state(true).errors, 0);
        assert.equal(guestPage.state(true).errors, 0);
    },
);

test(
    "Cancel stops a worktree that is being made, and closing the picker lets it go on",
    real,
    async (t) => {
        await ownerPage.setViewport(PHONE_VIEWPORT);
        await app.setWorktreesEnabled(owner(app), true);
        t.after(() => setWorktreeGitForTest());

        let gate = createGate();
        const branches = () => runGit(repo, ["branch", "--list", "pocket/*"]);
        const before = await branches();
        const count = app.sessions().length;

        // Git that hangs in the add, until it is stopped or let go.
        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "add") {
                await Promise.race([
                    gate.hold(),
                    new Promise((resolve) => {
                        options?.signal?.addEventListener("abort", resolve, { once: true });
                    }),
                ]);
            }

            return runGit(cwd, args, options);
        });

        const start = async () => {
            await openSheetIn(ownerPage, { type: "cwd", mode: "new" });
            await waitForSelector(ownerPage, ".fp-crumb.here", "the picker");
            await ownerPage.evaluate(
                `if (!document.querySelector('.fp-options input[type="checkbox"]').checked) { document.querySelector('.fp-options input[type="checkbox"]').click(); }`,
            );
            await waitInPage(
                ownerPage,
                `return JSON.stringify(document.querySelector('[data-part="worktree-preview"][data-status="ready"]') !== null && !document.querySelector(".fp-buttons .primary").disabled)`,
                "ready to start",
            );
            await click(ownerPage, ".fp-buttons .primary");
            await gate.entered;
            assert.match(await textOf(ownerPage, ".fp-buttons .primary"), /Starting…/);
        };

        await navigateIn(ownerPage, (await seedSession("Cancel from here")).id);
        await start();

        await click(ownerPage, ".fp-buttons .button:not(.primary)");
        await waitInPage(
            ownerPage,
            `return JSON.stringify(document.querySelector(".fp-buttons .primary")?.textContent.trim() === "Open")`,
            "the picker is ready again",
        );
        assert.equal(await branches(), before, "nothing is left");
        assert.equal(app.sessions().length, count + 1);
        assert.equal(await bodyIncludes(ownerPage, "cancelled"), false, "no error shows");

        // The picker is closed while it is made: the session comes all the same.
        gate = createGate();
        await start();
        await ownerPage.evaluate(`(await import("/store.js")).closeSheet();`);
        gate.release();
        await until(() => app.sessions().length === count + 2, "the session");
        assert.notEqual(await branches(), before);
    },
);

test("only the person who starts a worktree session can cancel it", async (t) => {
    const place = initWorktreeRepo(join(root, "cancel-repo"), { "a.ts": "1\n" });
    const other = await openWorktreeApp(undefined, {
        dataDir: join(root, "cancel-data"),
        defaultCwd: place,
        provider: scriptedModel().provider,
    });
    const guest = other.config.addUser("Cancel guest", "guest").user;
    const gate = createGate();

    t.after(async () => {
        gate.release();
        setWorktreeGitForTest();
        await other.close();
    });
    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "add") {
            await gate.hold();
        }

        return runGit(cwd, args, options);
    });
    const starting = assert.rejects(
        other.commands.createCancellable(owner(other), { cwd: place, worktree: true }, "key"),
        { status: 499 },
    );

    await gate.entered;
    assert.equal(other.commands.cancelStart(guest, "key"), false);
    assert.equal(other.commands.cancelStart(owner(other), "other"), false);
    assert.equal(other.commands.cancelStart(owner(other), "key"), true);
    gate.release();
    await starting;
    assert.equal(other.commands.cancelStart(owner(other), "key"), false, "it ended");
    assert.equal(other.sessions().length, 0);
});
