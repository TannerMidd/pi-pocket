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

        // 1. Owner reaches Worktrees in App settings and Launcher with no current worktree and session-cleanup off.
        await openSheetIn(ownerPage, { type: "menu", section: "settings" });
        await waitForSelector(ownerPage, ".nav-menu", "owner settings menu");
        assert.equal(await hasSettingsButton(ownerPage, "Worktrees"), true);

        // Open Worktrees sheet from App settings.
        await ownerPage.evaluate(
            `[...document.querySelectorAll(".nav-menu button")].find((b) => b.textContent.includes("Worktrees")).click();`,
        );
        await waitForSelector(ownerPage, '[data-section="worktree-settings"]', "owner switches");

        // Toggle both switches off and verify server persistence + live broadcast to guest tab, without enabling idle sweep.
        await click(ownerPage, '[aria-label="Allow new worktrees"]');
        await until(() => app.config.worktreesEnabled === false, "worktreesEnabled persisted");
        await click(ownerPage, '[aria-label="Clean up finished workers\' worktrees"]');
        await until(
            () => app.config.worktreeCleanupOnComplete === false,
            "worktreeCleanupOnComplete persisted",
        );
        assert.equal(app.config.worktreeAutoCleanup.enabled, false);

        await waitInPage(
            guestPage,
            `const { store } = await import("/store.js"); return JSON.stringify(store.state.server?.worktreesEnabled === false);`,
            "guest received live hello broadcast",
        );

        // Guest sees no Worktrees entry in App settings and no owner mutation controls in WorktreeSheet.
        await openSheetIn(guestPage, { type: "menu", section: "settings" });
        await waitForSelector(guestPage, ".nav-menu", "guest settings menu");
        assert.equal(await hasSettingsButton(guestPage, "Worktrees"), false);

        // Re-enable worktrees for preview checks.
        await click(ownerPage, '[aria-label="Allow new worktrees"]');
        await until(() => app.config.worktreesEnabled === true, "worktreesEnabled restored");

        // 2. New session picker: preview, override badge, low-space block, and live-disable no silent fallback.
        await openSheetIn(ownerPage, { type: "cwd", mode: "new" });
        await waitForSelector(ownerPage, ".folder-sheet", "owner folder picker");
        await click(ownerPage, '.fp-options input[type="checkbox"]');
        await waitForSelector(
            ownerPage,
            '[data-part="worktree-preview"][data-status="ready"]',
            "ready preview",
        );
        const readyText = await textOf(ownerPage, '[data-part="worktree-preview"]');

        assert.match(readyText, /Override/);
        assert.match(readyText, /Available:/);
        assert.match(readyText, /Est\. needed:/);

        // Live disable while checked keeps checkbox checked and blocks Open without silent fallback.
        await app.setWorktreesEnabled(owner(app), false);
        await waitForSelector(
            ownerPage,
            '[data-part="worktree-preview"][data-status="disabled"]',
            "live disabled preview",
        );
        assert.deepEqual(await folderOptionState(), { checked: true, openDisabled: true });

        // Explicitly unchecking restores ordinary Open.
        await click(ownerPage, '.fp-options input[type="checkbox"]');
        assert.deepEqual(await folderOptionState(), { checked: false, openDisabled: false });

        // Re-enable and verify low-space blocks creation with recovery guidance.
        await app.setWorktreesEnabled(owner(app), true);
        await waitInPage(
            ownerPage,
            `const { store } = await import("/store.js"); return JSON.stringify(store.state.server?.worktreesEnabled === true);`,
            "owner received re-enabled hello broadcast",
        );
        fakeAvailableBytes = 1024;
        await click(ownerPage, '.fp-options input[type="checkbox"]');
        await waitForSelector(
            ownerPage,
            '[data-part="worktree-preview"][data-status="low-space"]',
            "low-space preview",
        );
        assert.equal(await isDisabled(ownerPage, ".fp-buttons .button.primary"), true);
        fakeAvailableBytes = null;

        // 3. Create a session + reply and verify MessageSheet (fork/resend/edit) preview and guest privacy.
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

        // Guest inspects the worktree session: no owner controls, no source path leak, no destinationPath in preview.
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

        // Guest preview in MessageSheet omits destinationPath.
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

        // Edit and send again keeps worktree toggle + preview, blocks submit on low space, and keeps Escape back working.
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
        // Turning worktree off restores ordinary Send in a new session immediately.
        await click(guestPage, '.message-worktree [role="switch"]');
        assert.equal(await isDisabled(guestPage, ".dialog-bar .button.primary"), false);
        // Escape inside edit view returns to message actions instead of closing the whole sheet.
        await guestPage.evaluate(`document.querySelector(".sheet textarea").focus()`);
        await guestPage.press("Escape");
        await waitForSelector(guestPage, ".message-actions", "Escape returned to message actions");
        fakeAvailableBytes = null;

        // 4. Released worker conversation renders ReleasedWorktreeBar without leaking source path.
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

        assert.match(releasedBarText, /pocket\/worker-done/);
        assert.match(releasedBarText, /Start a new session or worker to continue/);
        assert.equal(releasedBarText.includes("/secret/host/path"), false);

        // Verify zero console errors across both tabs.
        assert.equal(ownerPage.state(true).errors, 0);
        assert.equal(guestPage.state(true).errors, 0);
    },
);
