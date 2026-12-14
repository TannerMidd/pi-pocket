import { cleanUp, context, owner, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, statfsSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import type { WorktreeStorageFsOps } from "../src/server/worktree-storage.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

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
let base = "";

async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

async function waitForSelector(
    page: BrowserPage,
    selector: string,
    what = selector,
): Promise<void> {
    await until(
        async () =>
            (await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
            )) === true,
        what,
        10_000,
    );
}

before(async () => {
    if (chromium === undefined) {
        return;
    }

    mkdirSync(repo, { recursive: true });
    mkdirSync(overrideDir, { recursive: true });
    gitIn(repo, "init", "-q");
    gitIn(repo, "config", "core.autocrlf", "false");
    gitIn(repo, "config", "user.email", "t@example.com");
    gitIn(repo, "config", "user.name", "T");
    writeFileSync(join(repo, "index.ts"), "export const ok = 1;\n");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-qm", "init");

    const fsOps: WorktreeStorageFsOps = {
        statfsSync(path) {
            const info = statfsSync(path, { bigint: true });

            if (fakeAvailableBytes === null) {
                return info;
            }

            const bsize = info.bsize > 0n ? info.bsize : 4096n;

            return {
                ...info,
                bavail: BigInt(Math.floor(fakeAvailableBytes)) / bsize,
            };
        },
    };
    const faux = scriptedModel();

    app = await PocketApp.open({
        dataDir,
        defaultCwd: realpathSync.native(repo),
        worktreesDir: realpathSync.native(overrideDir),
        worktreeFsOps: fsOps,
        supervised: false,
        browser: null,
        configureModels: (models) => models.registerNativeProvider(faux.provider),
        log: () => {},
    });
    // Disable session-cleanup to prove the owner Worktrees entry is built-in and independent of it.
    await app.setExtensionEnabled(owner(app), "session-cleanup.ts", false);

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.2", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.2", resolve));
    base = `http://127.0.0.2:${(server.address() as { port: number }).port}`;

    ownerBrowsers = new Browsers({
        dataDir: mkdtempSync(join(root, "browser-owner-")),
        load: async () => undefined,
        save: () => {},
    });
    ownerPage = await ownerBrowsers.open(1);
    await ownerPage.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
    await ownerPage.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await waitForSelector(ownerPage, ".layout", "owner shell");

    const guest = app.config.addUser("Guest", "guest");

    guestBrowsers = new Browsers({
        dataDir: mkdtempSync(join(root, "browser-guest-")),
        load: async () => undefined,
        save: () => {},
    });
    guestPage = await guestBrowsers.open(1);
    await guestPage.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
    await guestPage.navigate(`${base}/login?token=${encodeURIComponent(guest.token)}`);
    await waitForSelector(guestPage, ".layout", "guest shell");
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
        // 1. Owner reaches Worktrees in App settings and Launcher with no current worktree and session-cleanup off.
        await ownerPage.evaluate(`
            const { openSheet } = await import("/store.js");
            openSheet({ type: "menu", section: "settings" });
        `);
        await waitForSelector(ownerPage, ".nav-menu", "owner settings menu");
        const ownerMenuHasWorktrees = await inPage<boolean>(
            ownerPage,
            `return JSON.stringify([...document.querySelectorAll(".nav-menu button")].some((b) => b.textContent.includes("Worktrees")))`,
        );

        assert.equal(ownerMenuHasWorktrees, true);

        // Open Worktrees sheet from App settings.
        await ownerPage.evaluate(`
            [...document.querySelectorAll(".nav-menu button")].find((b) => b.textContent.includes("Worktrees")).click();
        `);
        await waitForSelector(ownerPage, '[data-section="worktree-settings"]', "owner switches");

        // Toggle both switches off and verify server persistence + live broadcast to guest tab, without enabling idle sweep.
        await ownerPage.evaluate(`
            document.querySelector('[aria-label="Allow new worktrees"]').click();
        `);
        await until(
            async () => app.config.worktreesEnabled === false,
            "worktreesEnabled persisted",
        );
        await ownerPage.evaluate(`
            document.querySelector('[aria-label="Clean up finished workers\\' worktrees"]').click();
        `);
        await until(
            async () => app.config.worktreeCleanupOnComplete === false,
            "worktreeCleanupOnComplete persisted",
        );
        assert.equal(app.config.worktreeAutoCleanup.enabled, false);

        await until(
            async () =>
                (await inPage<boolean>(
                    guestPage,
                    `const { store } = await import("/store.js"); return JSON.stringify(store.state.server?.worktreesEnabled === false);`,
                )) === true,
            "guest received live hello broadcast",
        );

        // Guest sees no Worktrees entry in App settings and no owner mutation controls in WorktreeSheet.
        await guestPage.evaluate(`
            const { openSheet } = await import("/store.js");
            openSheet({ type: "menu", section: "settings" });
        `);
        await waitForSelector(guestPage, ".nav-menu", "guest settings menu");
        const guestMenuHasWorktrees = await inPage<boolean>(
            guestPage,
            `return JSON.stringify([...document.querySelectorAll(".nav-menu button")].some((b) => b.textContent.includes("Worktrees")))`,
        );

        assert.equal(guestMenuHasWorktrees, false);

        // Re-enable worktrees for preview checks.
        await ownerPage.evaluate(`
            document.querySelector('[aria-label="Allow new worktrees"]').click();
        `);
        await until(async () => app.config.worktreesEnabled === true, "worktreesEnabled restored");

        // 2. New session picker: preview, override badge, low-space block, and live-disable no silent fallback.
        await ownerPage.evaluate(`
            const { openSheet } = await import("/store.js");
            openSheet({ type: "cwd", mode: "new" });
        `);
        await waitForSelector(ownerPage, ".folder-sheet", "owner folder picker");
        await ownerPage.evaluate(`
            const box = document.querySelector('.fp-options input[type="checkbox"]');
            box.click();
        `);
        await waitForSelector(
            ownerPage,
            '[data-part="worktree-preview"][data-status="ready"]',
            "ready preview",
        );
        const readyText = await inPage<string>(
            ownerPage,
            `return JSON.stringify(document.querySelector('[data-part="worktree-preview"]').textContent)`,
        );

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
        const liveDisabledState = await inPage<{ checked: boolean; openDisabled: boolean }>(
            ownerPage,
            `const box = document.querySelector('.fp-options input[type="checkbox"]');
             const openBtn = document.querySelector('.fp-buttons .button.primary');
             return JSON.stringify({ checked: box.checked, openDisabled: openBtn.disabled });`,
        );

        assert.deepEqual(liveDisabledState, { checked: true, openDisabled: true });

        // Explicitly unchecking restores ordinary Open.
        await ownerPage.evaluate(`
            document.querySelector('.fp-options input[type="checkbox"]').click();
        `);
        const afterUncheck = await inPage<{ checked: boolean; openDisabled: boolean }>(
            ownerPage,
            `const box = document.querySelector('.fp-options input[type="checkbox"]');
             const openBtn = document.querySelector('.fp-buttons .button.primary');
             return JSON.stringify({ checked: box.checked, openDisabled: openBtn.disabled });`,
        );

        assert.deepEqual(afterUncheck, { checked: false, openDisabled: false });

        // Re-enable and verify low-space blocks creation with recovery guidance.
        await app.setWorktreesEnabled(owner(app), true);
        await until(
            async () =>
                (await inPage<boolean>(
                    ownerPage,
                    `const { store } = await import("/store.js"); return JSON.stringify(store.state.server?.worktreesEnabled === true);`,
                )) === true,
            "owner received re-enabled hello broadcast",
        );
        fakeAvailableBytes = 1024;
        await ownerPage.evaluate(`
            document.querySelector('.fp-options input[type="checkbox"]').click();
        `);
        await waitForSelector(
            ownerPage,
            '[data-part="worktree-preview"][data-status="low-space"]',
            "low-space preview",
        );
        const lowSpaceDisabled = await inPage<boolean>(
            ownerPage,
            `return JSON.stringify(document.querySelector('.fp-buttons .button.primary').disabled)`,
        );

        assert.equal(lowSpaceDisabled, true);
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
        await until(async () => Boolean(app.sessionMeta(created.id)), "session committed");

        // Guest inspects the worktree session: no owner controls, no source path leak, no destinationPath in preview.
        await guestPage.evaluate(`
            const { navigate } = await import("/store.js");
            navigate(${created.id});
        `);
        await waitForSelector(guestPage, ".title-worktree", "guest sees worktree pill");
        await guestPage.evaluate(`document.querySelector(".title-worktree").click()`);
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
        await guestPage.evaluate(`
            document.querySelector('.message-worktree [role="switch"]').click();
        `);
        await waitForSelector(
            guestPage,
            '[data-part="worktree-preview"][data-status="ready"]',
            "guest message preview",
        );
        const guestPreviewHasPath = await inPage<boolean>(
            guestPage,
            `return JSON.stringify(document.querySelector(".wt-preview-path") !== null)`,
        );

        assert.equal(guestPreviewHasPath, false);

        // Edit and send again keeps worktree toggle + preview, blocks submit on low space, and keeps Escape back working.
        fakeAvailableBytes = 1024;
        await guestPage.evaluate(`
            [...document.querySelectorAll(".message-actions button")].find((b) => b.textContent.includes("Edit and send again")).click();
        `);
        await waitForSelector(guestPage, "textarea", "edit-and-send-again textarea");
        await guestPage.evaluate(`
            document.querySelector('.message-worktree [role="switch"]').click();
        `);
        await until(
            async () =>
                (await inPage<boolean>(
                    guestPage,
                    `return JSON.stringify(document.querySelector('[data-part="worktree-preview"]') === null)`,
                )) === true,
            "edit preview cleared after toggle off",
        );
        await guestPage.evaluate(`
            document.querySelector('.message-worktree [role="switch"]').click();
        `);
        await waitForSelector(
            guestPage,
            '[data-part="worktree-preview"][data-status="low-space"]',
            "edit low-space preview",
        );
        const editLowSpace = await inPage<boolean>(
            guestPage,
            `return JSON.stringify(document.querySelector('.dialog-bar .button.primary').disabled)`,
        );

        assert.equal(editLowSpace, true);
        // Turning worktree off restores ordinary Send in a new session immediately.
        await guestPage.evaluate(`
            document.querySelector('.message-worktree [role="switch"]').click();
        `);
        const editPlainReady = await inPage<boolean>(
            guestPage,
            `return JSON.stringify(document.querySelector('.dialog-bar .button.primary').disabled)`,
        );

        assert.equal(editPlainReady, false);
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

        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(SessionsDoc);

            doc.items[String(releasedSession.id)]!.worktreeReleased = {
                branch: "pocket/worker-done",
                source: "/secret/host/path/repo",
                at: Date.now(),
                state: "released",
            };
        }, context);
        await guestPage.evaluate(`
            const { closeSheet, navigate } = await import("/store.js");
            closeSheet();
            navigate(${releasedSession.id});
        `);
        await waitForSelector(
            guestPage,
            '[data-part="worktree-released"]',
            "released worker bar shown",
        );
        const releasedBarText = await inPage<string>(
            guestPage,
            `return JSON.stringify(document.querySelector('[data-part="worktree-released"]').textContent)`,
        );

        assert.match(releasedBarText, /pocket\/worker-done/);
        assert.match(releasedBarText, /Start a new session or worker to continue/);
        assert.equal(releasedBarText.includes("/secret/host/path"), false);

        // Verify zero console errors across both tabs.
        assert.equal(ownerPage.state(true).errors, 0);
        assert.equal(guestPage.state(true).errors, 0);
    },
);
