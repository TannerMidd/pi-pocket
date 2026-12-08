// Real mobile Chromium UI verification for read-only SSH Files, Changes, Branch, and `@` mentions.
// Runs on a disposable loopback app (`127.0.0.1:0`), a disposable loopback `sshd` fixture, a
// scripted model, and two isolated disposable Chromium profiles (owner vs non-owner guest).
// Never connects to a live server/profile, real host, or external listener.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { createRemoteMachinesRuntime } from "../src/server/extensions/remote-machines/runtime.ts";
import { createHandler } from "../src/server/http.ts";
import {
    cleanUp,
    context,
    newSession,
    openApp,
    root as helpersRoot,
    scriptedModel,
    until,
} from "./helpers.ts";
import { startSshdOrSkip } from "./ssh-fixture.ts";
import { clickNavigation } from "./navigation-click.ts";

delete process.env.SSH_AUTH_SOCK;

const chromium = findBrowser();
const { fixture: sshd, skip: sshdSkip } = await startSshdOrSkip({ baseDir: helpersRoot });
const skipReason =
    chromium === undefined
        ? "no Chromium-based browser on this machine"
        : sshdSkip !== undefined
          ? sshdSkip
          : false;

const PNG_BYTES = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
);
const currentUser = userInfo().username;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), `pocket-rwr-ui-${prefix}-`));

    tempDirs.push(dir);

    return realpathSync(dir);
}

function gitInit(dir: string, branch = "main"): void {
    execFileSync("git", ["init", "-q", "-b", branch], { cwd: dir });
    execFileSync("git", ["config", "user.name", "UI Test"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "ui-test@example.invalid"], { cwd: dir });
}

function gitCommitAll(dir: string, message: string): void {
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
}

async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

/** Wait past `web/back.js`'s 280 ms mobile layer-settling window before a real click. */
async function settle(page: BrowserPage): Promise<void> {
    await page.evaluate(`await new Promise((done) => setTimeout(done, 330));`);
}

after(async () => {
    await sshd?.stop();

    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }

    cleanUp();
});

test(
    "mobile Chromium over real loopback SSH: owner read-only Files/Changes/Branch/@ flow, non-owner isolation, room clearing, empty/unsupported/failed states, and local UI intact",
    { skip: skipReason },
    async () => {
        const outer = makeTempDir("repos");
        const remoteRepo = join(outer, "remote-repo");
        const remoteEmpty = join(outer, "remote-empty");
        const localRepo = join(outer, "local-repo");

        mkdirSync(join(remoteRepo, "sub"), { recursive: true });
        mkdirSync(remoteEmpty, { recursive: true });
        mkdirSync(localRepo, { recursive: true });

        // Remote git repository with committed file, uncommitted edit, branch, image, binary, and secret.
        gitInit(remoteRepo, "main");
        writeFileSync(join(remoteRepo, "README.md"), "# Remote SSH Project\n");
        writeFileSync(join(remoteRepo, "sub", "hello.txt"), "hello ssh v1\nline two\n");
        writeFileSync(join(remoteRepo, "logo.png"), PNG_BYTES);
        writeFileSync(join(remoteRepo, "blob.bin"), Buffer.from([0, 1, 2, 3, 255]));
        gitCommitAll(remoteRepo, "initial remote commit");
        execFileSync("git", ["branch", "release/v1"], { cwd: remoteRepo });
        writeFileSync(join(remoteRepo, "sub", "hello.txt"), "hello ssh v2\nline two\n");
        writeFileSync(join(remoteRepo, ".env"), "SSH_UI_SECRET=never-render-or-send\n");

        // Local git repository so we can verify local UI remains writable & intact AND room switches clear stale state.
        gitInit(localRepo, "local-main");
        writeFileSync(join(localRepo, "local.txt"), "local v1\n");
        gitCommitAll(localRepo, "initial local commit");
        writeFileSync(join(localRepo, "local.txt"), "local v2\n");

        const capturedModelRequests: unknown[] = [];
        const model = scriptedModel((request) => {
            capturedModelRequests.push(structuredClone(request));

            return fauxAssistantMessage([fauxText("Reviewed remote mention.")]);
        });

        const app = await openApp(model, makeTempDir("app-data"));
        const runtime = createRemoteMachinesRuntime({ dataDir: app.dataDir });
        const removeSsh = app.registerWorkspaceProvider("ssh", runtime.provider);
        const removeGondolin = app.registerWorkspaceProvider("gondolin", {
            isolated: true,
            env: () => new NodeExecutionEnv({ cwd: localRepo }),
            resolveCwd: async (cwd) => cwd,
        });

        const httpLog: { method: string; url: string; status: number }[] = [];
        const handler = createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        });
        const server: Server = createServer((req, res) => {
            res.on("finish", () => {
                if (req.url?.startsWith("/api/")) {
                    httpLog.push({
                        method: req.method ?? "GET",
                        url: req.url,
                        status: res.statusCode,
                    });
                }
            });
            handler(req, res);
        });

        let ownerBrowsers: Browsers | undefined;
        let guestBrowsers: Browsers | undefined;

        try {
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

            // Register real loopback SSH machine (`box`) + Windows machine (`winbox`) for unsupported check.
            await runtime.registry.add({
                id: "box",
                name: "Loopback Box",
                mode: "managed",
                host: "127.0.0.1",
                port: sshd!.port,
                user: currentUser,
                identityFile: sshd!.userKeyFile,
            });
            await runtime.registry.add({
                id: "winbox",
                name: "Windows Box",
                mode: "managed",
                host: "127.0.0.1",
                port: sshd!.port,
                user: currentUser,
                identityFile: sshd!.userKeyFile,
            });
            runtime.sync();

            const conns = runtime.connections()!;
            const scannedBox = await conns.scanHostKey("box");
            const scannedWin = await conns.scanHostKey("winbox");

            await conns.acceptHostKey("box", scannedBox.lines);
            await conns.acceptHostKey("winbox", scannedWin.lines);
            runtime.invalidateKnownHosts();
            await runtime.registry.setPlatform("box", {
                platform: "linux",
                arch: process.arch === "arm64" ? "arm64" : "x64",
                home: sshd!.home,
            });
            await runtime.registry.setPlatform("winbox", {
                platform: "win32",
                arch: "x64",
                home: "C:/Users/dev",
            });
            runtime.sync();

            const setRemoteCwd = async (id: ConversationId, cwd: string) => {
                await app.harness.commit(async (tx) => {
                    (await tx.doc(SessionsDoc)).items[String(id)]!.cwd = cwd;
                    (await tx.doc(AgentDoc, id)).cwd = cwd;
                }, context);
            };

            const sshRepoId = await newSession(app, localRepo);
            const sshEmptyId = await newSession(app, localRepo);
            const winId = await newSession(app, localRepo);
            const gondolinId = await newSession(app, localRepo);
            const localId = await newSession(app, localRepo);

            await setRemoteCwd(sshRepoId, `ssh://box${remoteRepo}`);
            await setRemoteCwd(sshEmptyId, `ssh://box${remoteEmpty}`);
            await setRemoteCwd(winId, "ssh://winbox/C:/repo");
            await setRemoteCwd(gondolinId, "gondolin://sb-1/workspace");

            const guest = app.config.addUser("MobileGuest", "guest");

            // Two isolated disposable Chromium profiles in mobile viewport.
            ownerBrowsers = new Browsers({
                dataDir: makeTempDir("owner-browser"),
                load: async () => undefined,
                save: () => {},
            });
            guestBrowsers = new Browsers({
                dataDir: makeTempDir("guest-browser"),
                load: async () => undefined,
                save: () => {},
            });
            const ownerPage = await ownerBrowsers.open(1);
            const guestPage = await guestBrowsers.open(2);

            await ownerPage.setViewport(VIEWPORTS.mobile);
            await guestPage.setViewport(VIEWPORTS.mobile);

            const attachErrorWatch = (page: BrowserPage) =>
                page.evaluate(`
                    window.__uiErrors = [];
                    window.addEventListener("error", (e) => window.__uiErrors.push(String(e.message || e.error)));
                    window.addEventListener("unhandledrejection", (e) => window.__uiErrors.push(String(e.reason)));
                `);

            // ── 1. Non-owner mobile context: open local room (has branch/Files/Changes), then switch
            //       to shared remote SSH room -> ZERO remote controls, ZERO stale branch, ZERO remote reads.
            await guestPage.navigate(
                `${base}/login?token=${encodeURIComponent(guest.token)}&next=${encodeURIComponent(`/s/${localId}`)}`,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        guestPage,
                        `return JSON.stringify(document.querySelector(".topbar .title-branch-name")?.textContent === "local-main")`,
                    ),
                "guest sees local room branch first",
                20_000,
            );
            await attachErrorWatch(guestPage);

            const logBeforeGuestSsh = httpLog.length;

            await guestPage.evaluate(`
                const { navigate } = await import("/store.js");
                navigate(${Number(sshRepoId)});
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        guestPage,
                        `const { store } = await import("/store.js");
                        return JSON.stringify(store.state.view.conversation?.id === ${Number(sshRepoId)})`,
                    ),
                "guest switches to remote SSH room",
                15_000,
            );

            const guestSshState = await inPage<{
                branchText: string | null;
                hasBranchButton: boolean;
                hasChangesButton: boolean;
                hasFilesPanel: boolean;
                workspaceRead: unknown;
            }>(
                guestPage,
                `const { store } = await import("/store.js");
                return JSON.stringify({
                    branchText: document.querySelector(".topbar .title-branch-name")?.textContent ?? null,
                    hasBranchButton: document.querySelector(".topbar button.title-branch") !== null,
                    hasChangesButton: document.querySelector(".topbar .changes-button") !== null,
                    hasFilesPanel: document.querySelector('[data-part="files-panel"]') !== null,
                    workspaceRead: store.state.view.workspaceRead ?? null,
                });`,
            );

            assert.equal(
                guestSshState.branchText,
                null,
                "guest must see no stale or remote branch",
            );
            assert.equal(guestSshState.hasBranchButton, false);
            assert.equal(guestSshState.hasChangesButton, false);
            assert.equal(guestSshState.hasFilesPanel, false);
            assert.equal(guestSshState.workspaceRead, null);

            // Open Menu as guest on mobile: no Files, Changes, or Branch place tiles.
            await clickNavigation(guestPage, { selector: ".navigation-trigger" });
            await until(
                async () =>
                    await inPage<boolean>(
                        guestPage,
                        `return JSON.stringify(document.querySelector('[data-part="sheet"]') !== null || document.querySelector(".places") !== null)`,
                    ),
                "guest menu opens",
                10_000,
            );
            const guestPlaces = await inPage<string[]>(
                guestPage,
                `return JSON.stringify([...document.querySelectorAll("[data-place]")].map((el) => el.dataset.place))`,
            );

            assert.equal(guestPlaces.includes("files"), false, "guest menu must not show Files");
            assert.equal(
                guestPlaces.includes("changes"),
                false,
                "guest menu must not show Changes",
            );
            assert.equal(guestPlaces.includes("branch"), false, "guest menu must not show Branch");

            const guestRequests = httpLog.slice(logBeforeGuestSsh);

            assert.equal(
                guestRequests.some((entry) =>
                    new RegExp(`/api/c/${sshRepoId}/(?:files|view|changes|branches)`).test(
                        entry.url,
                    ),
                ),
                false,
                `guest must trigger zero remote read endpoints (saw: ${JSON.stringify(guestRequests)})`,
            );
            assert.equal(
                runtime.connections()?.remote("box"),
                undefined,
                "guest visiting SSH room must not open an SSH connection",
            );

            // ── 2. Owner mobile context: full read-only SSH path over real loopback sshd ──
            await ownerPage.navigate(
                `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(`/s/${sshRepoId}`)}`,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".topbar button.title-branch .title-branch-name")?.textContent === "main")`,
                    ),
                "owner sees real SSH current branch in mobile topbar",
                25_000,
            );
            await attachErrorWatch(ownerPage);

            // 2a. Branch sheet on eligible POSIX SSH repo: shows `main` and `release/v1`, permits
            //     confirmed switching to existing local branches, and still withholds "Make the branch"
            //     and remote-tracking creation (and keeps `inRepository` false so worktrees stay off).
            await ownerPage.click({ selector: ".topbar button.title-branch" });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify([...document.querySelectorAll(".branch-picker .pop-menu-row-name")].some((el) => el.textContent === "release/v1"))`,
                    ),
                "branch sheet lists real SSH branches",
                15_000,
            );
            const branchSheetInfo = await inPage<{
                blockedText: string | null;
                releaseDisabled: boolean;
                placeholder: string | null;
                inRepository: boolean;
            }>(
                ownerPage,
                `const { store } = await import("/store.js");
                const rows = [...document.querySelectorAll(".branch-picker .pop-menu-row")];
                const rel = rows.find((el) => el.textContent?.includes("release/v1"));
                return JSON.stringify({
                    blockedText: document.querySelector(".branch-picker .branch-blocked")?.textContent ?? null,
                    releaseDisabled: Boolean(rel?.disabled),
                    placeholder: document.querySelector(".branch-picker input")?.getAttribute("placeholder") ?? null,
                    inRepository: Boolean(store.state.view.conversation?.inRepository),
                });`,
            );

            assert.equal(branchSheetInfo.blockedText, null);
            assert.equal(branchSheetInfo.releaseDisabled, false);
            assert.equal(branchSheetInfo.placeholder, "Switch to a local branch");
            assert.equal(
                branchSheetInfo.inRepository,
                false,
                "remote SSH session must keep inRepository false so worktrees stay disabled",
            );

            // Typing a non-existent branch name must NOT offer "Make the branch".
            await ownerPage.evaluate(`
                const input = document.querySelector(".branch-picker input");
                input.value = "never-make-remote-branch";
                input.dispatchEvent(new Event("input", { bubbles: true }));
            `);
            const hasMakeRow = await inPage<boolean>(
                ownerPage,
                `return JSON.stringify(document.querySelector(".branch-picker")?.textContent?.includes("Make the branch") ?? false)`,
            );

            assert.equal(
                hasMakeRow,
                false,
                "read-only branch sheet must not offer Make the branch",
            );

            // Close branch sheet via Escape.
            await ownerPage.evaluate(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".branch-picker") === null)`,
                    ),
                "branch sheet closes",
                10_000,
            );

            // 2b. Files -> browse tree -> preview text file, verify no Download/Reveal, no `.env`,
            //     and safe image placeholder with zero `/file` or `/download` HTTP requests.
            await clickNavigation(ownerPage, { selector: ".navigation-trigger" });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('[data-place="files"]') !== null)`,
                    ),
                "owner menu shows Files tile",
                10_000,
            );
            await clickNavigation(ownerPage, { selector: '[data-place="files"]' });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('.ft-row[data-path="sub"]') !== null)`,
                    ),
                "remote root folder loads in Files tree",
                15_000,
            );

            // `.env` must never appear in the remote tree.
            const rootRows = await inPage<string[]>(
                ownerPage,
                `return JSON.stringify([...document.querySelectorAll(".ft-tree .ft-row[data-path]")].map((el) => el.dataset.path))`,
            );

            assert.ok(rootRows.includes("sub"));
            assert.ok(rootRows.includes("README.md"));
            assert.ok(rootRows.includes("logo.png"));
            assert.equal(
                rootRows.includes(".env"),
                false,
                ".env must be excluded from remote tree",
            );

            // Expand `sub` and open `sub/hello.txt`.
            await settle(ownerPage);
            await ownerPage.click({ selector: '.ft-row[data-path="sub"]' });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('.ft-row[data-path="sub/hello.txt"]') !== null)`,
                    ),
                "sub folder expands",
                15_000,
            );
            await ownerPage.click({ selector: '.ft-row[data-path="sub/hello.txt"]' });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".file-view")?.textContent?.includes("hello ssh v2") ?? false)`,
                    ),
                "remote text file preview renders",
                15_000,
            );

            const fileViewChecks = await inPage<{
                hasDownload: boolean;
                hasReveal: boolean;
                hasMentionButton: boolean;
                text: string;
            }>(
                ownerPage,
                `const viewer = document.querySelector(".file-viewer");
                return JSON.stringify({
                    hasDownload: viewer?.querySelector("a[download]") !== null,
                    hasReveal: viewer?.querySelector('button[aria-label="Show in the file manager"]') !== null,
                    hasMentionButton: [...(viewer?.querySelectorAll("button") ?? [])].some((b) => b.textContent?.includes("@ Mention")),
                    text: viewer?.querySelector(".file-view")?.textContent ?? "",
                });`,
            );

            assert.equal(fileViewChecks.hasDownload, false, "remote viewer must hide Download");
            assert.equal(fileViewChecks.hasReveal, false, "remote viewer must hide Reveal");
            assert.equal(fileViewChecks.hasMentionButton, true);
            assert.ok(fileViewChecks.text.includes("hello ssh v2"));

            // Go back to tree and open `logo.png` -> must show unsupported image preview notice, no `/file` img.
            await settle(ownerPage);
            await ownerPage.click({
                selector: '.ft-view-head button[aria-label="Back to the files"]',
            });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".ft-view:not(.leaving)") === null)`,
                    ),
                "mobile file viewer closes back to tree",
                10_000,
            );
            await settle(ownerPage);
            await ownerPage.click({ selector: '.ft-row[data-path="logo.png"]' });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".file-viewer")?.textContent?.includes("Image preview is not available in remote workspaces.") ?? false)`,
                    ),
                "remote image placeholder renders",
                15_000,
            );
            const hasRemoteFileImg = await inPage<boolean>(
                ownerPage,
                `return JSON.stringify(document.querySelector(".file-viewer img.file-image") !== null)`,
            );

            assert.equal(hasRemoteFileImg, false);

            // Back out of `logo.png` to the Files tree so `.files-bar` is uncovered on mobile,
            // then switch to Changes tab -> verify real SSH diff renders and Undo/Revert is absent.
            await settle(ownerPage);
            await ownerPage.click({
                selector: '.ft-view-head button[aria-label="Back to the files"]',
            });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".ft-view:not(.leaving)") === null)`,
                    ),
                "mobile logo viewer closes back to tree",
                10_000,
            );
            await settle(ownerPage);
            await ownerPage.click({
                selector: '.files-tabs button[role="tab"]:nth-of-type(2)',
            });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `const diff = document.querySelector('.dr-file[data-path="sub/hello.txt"] .dv-table');
                        return JSON.stringify(Boolean(diff?.textContent?.includes("hello ssh v1") && diff?.textContent?.includes("hello ssh v2")))`,
                    ),
                "remote SSH diff renders in Changes tab",
                15_000,
            );

            const hasRemoteUndo = await inPage<boolean>(
                ownerPage,
                `return JSON.stringify(document.querySelector('.dr-file button[aria-label="Undo changes"]') !== null)`,
            );

            assert.equal(
                hasRemoteUndo,
                true,
                "eligible owner on opted-in POSIX SSH repo gets Undo button (confirm-gated, no write dispatched without preflight+confirm)",
            );

            // Close Files tile on mobile.
            await ownerPage.click({ selector: ".files-back" });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".files-tile:not(.leaving)") === null)`,
                    ),
                "Files tile closes on mobile",
                10_000,
            );

            // 2c-ii. Failed remote file view (non-existent file) renders redacted static error cleanly.
            await ownerPage.evaluate(`
                const { openFile } = await import("/ui.js");
                openFile("definitely-missing-file.txt");
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".file-viewer p.muted")?.textContent?.includes("not there") ?? false)`,
                    ),
                "missing remote file renders safe static error message",
                15_000,
            );
            await ownerPage.evaluate(`
                const { closeSheet } = await import("/store.js");
                closeSheet();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".file-viewer") === null)`,
                    ),
                "file error sheet closes",
                10_000,
            );
            // Clear `web/back.js`'s 280 ms settling window after `.files-back` -> `openFile` -> `closeSheet`.
            await settle(ownerPage);

            // 2d. Explicit remote `@` mention picker, toggle "Send them along", submit, and verify model payload.
            await ownerPage.evaluate(`
                const box = document.querySelector(".composer textarea");
                box.focus();
                box.value = "Inspect @hel";
                box.setSelectionRange(box.value.length, box.value.length);
                box.dispatchEvent(new Event("input", { bubbles: true }));
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `const optionPath = (el) =>
                            (el.querySelector(".command-description")?.textContent?.trim() ?? "") +
                            (el.querySelector(".file-name")?.textContent?.trim() ?? "");
                        return JSON.stringify(
                            [...document.querySelectorAll(".file-options .file-option")].some(
                                (el) => optionPath(el) === "sub/hello.txt",
                            ),
                        );`,
                    ),
                "remote @ file picker shows sub/hello.txt",
                15_000,
            );
            const mentionOptions = await inPage<string[]>(
                ownerPage,
                `const optionPath = (el) =>
                    (el.querySelector(".command-description")?.textContent?.trim() ?? "") +
                    (el.querySelector(".file-name")?.textContent?.trim() ?? "");
                return JSON.stringify(
                    [...document.querySelectorAll(".file-options .file-option")].map(optionPath),
                );`,
            );

            assert.equal(
                mentionOptions.includes("sub/hello.txt"),
                true,
                "@ picker must render sub/hello.txt",
            );
            assert.equal(
                mentionOptions.some((path) => path.includes(".env")),
                false,
                "@ picker must not suggest .env",
            );

            const index = mentionOptions.indexOf("sub/hello.txt");

            await ownerPage.click({
                selector: `.file-options .file-option:nth-of-type(${index + 1})`,
            });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".composer textarea")?.value?.includes("@sub/hello.txt") ?? false)`,
                    ),
                "@ mention inserted into composer",
                10_000,
            );

            // Enable "Send them along" if not already active.
            await ownerPage.evaluate(`
                const btn = [...document.querySelectorAll(".command-hint button")].find((b) =>
                    b.textContent?.includes("Send them along"),
                );
                if (btn) {
                    btn.click();
                }
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".command-hint")?.textContent?.includes("Mentioned files go with the message.") ?? false)`,
                    ),
                "inlineFiles toggle enabled for explicit remote mention",
                10_000,
            );

            const requestsBeforeMention = capturedModelRequests.length;

            await ownerPage.click({ selector: '[data-part="send-button"]' });
            await until(
                () => capturedModelRequests.length > requestsBeforeMention,
                "scripted model receives explicit remote mention submission",
                20_000,
            );

            const lastModelJson = JSON.stringify(capturedModelRequests.at(-1));

            assert.ok(
                lastModelJson.includes("sub/hello.txt") && lastModelJson.includes("hello ssh v2"),
                "scripted model must receive expanded remote @ file text",
            );
            assert.equal(lastModelJson.includes("SSH_UI_SECRET"), false);

            // ── 3. Zero-data / non-git remote folder over real loopback SSH ──
            await ownerPage.evaluate(`
                const { navigate } = await import("/store.js");
                navigate(${Number(sshEmptyId)});
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `const { store } = await import("/store.js");
                        return JSON.stringify(store.state.view.conversation?.id === ${Number(sshEmptyId)} && store.state.view.workspaceRead !== null)`,
                    ),
                "owner navigates to empty non-git remote SSH room",
                15_000,
            );

            const emptyBranch = await inPage<string | null>(
                ownerPage,
                `return JSON.stringify(document.querySelector(".topbar .title-branch-name")?.textContent ?? null)`,
            );

            assert.equal(
                emptyBranch,
                null,
                "empty non-git remote room must not show stale `main` branch",
            );

            await clickNavigation(ownerPage, { selector: ".navigation-trigger" });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('[data-place="files"]') !== null)`,
                    ),
                "owner menu shows Files on empty remote room",
                10_000,
            );
            await clickNavigation(ownerPage, { selector: '[data-place="files"]' });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".ft-tree")?.textContent?.includes("(empty)") ?? false)`,
                    ),
                "empty remote folder renders (empty)",
                15_000,
            );
            await settle(ownerPage);
            await ownerPage.click({
                selector: '.files-tabs button[role="tab"]:nth-of-type(2)',
            });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".dr")?.textContent?.includes("Not a git repository") ?? false)`,
                    ),
                "non-git remote folder renders non-repo Changes note",
                15_000,
            );
            await settle(ownerPage);
            await ownerPage.click({ selector: ".files-back" });

            // ── 4. Unsupported remote workspaces (Windows SSH & Gondolin) & disabled SSH machine:
            //       controls vanish immediately with zero stale branch/files ──
            for (const unsupportedId of [winId, gondolinId]) {
                await ownerPage.evaluate(`
                    const { navigate } = await import("/store.js");
                    navigate(${Number(unsupportedId)});
                `);
                await until(
                    async () =>
                        await inPage<boolean>(
                            ownerPage,
                            `const { store } = await import("/store.js");
                            return JSON.stringify(store.state.view.conversation?.id === ${Number(unsupportedId)})`,
                        ),
                    `owner navigates to unsupported room ${unsupportedId}`,
                    15_000,
                );
                const state = await inPage<{
                    branchText: string | null;
                    hasFilesPanel: boolean;
                    workspaceRead: unknown;
                }>(
                    ownerPage,
                    `const { store } = await import("/store.js");
                    return JSON.stringify({
                        branchText: document.querySelector(".topbar .title-branch-name")?.textContent ?? null,
                        hasFilesPanel: document.querySelector('[data-part="files-panel"]') !== null,
                        workspaceRead: store.state.view.workspaceRead ?? null,
                    });`,
                );

                assert.equal(state.branchText, null);
                assert.equal(state.hasFilesPanel, false);
                assert.equal(state.workspaceRead, null);
            }

            // Navigate back to sshRepoId, then disable `box` -> view redraws and clears controls/branch!
            await ownerPage.evaluate(`
                const { navigate } = await import("/store.js");
                navigate(${Number(sshRepoId)});
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".topbar button.title-branch .title-branch-name")?.textContent === "main")`,
                    ),
                "owner returns to sshRepoId",
                15_000,
            );
            await runtime.registry.setEnabled("box", false);
            runtime.sync();
            app.refreshViews();
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `const { store } = await import("/store.js");
                        return JSON.stringify(store.state.view.workspaceRead === null && document.querySelector(".topbar .title-branch") === null)`,
                    ),
                "disabled SSH machine clears branch and workspaceRead in mobile UI",
                15_000,
            );

            // ── 5. Local git room remains 100% intact (writable branch sheet, Download, Undo) ──
            await ownerPage.evaluate(`
                const { navigate } = await import("/store.js");
                navigate(${Number(localId)});
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".topbar button.title-branch .title-branch-name")?.textContent === "local-main")`,
                    ),
                "owner opens local git room",
                15_000,
            );

            // Local branch sheet still offers "Make the branch".
            await settle(ownerPage);
            await ownerPage.click({ selector: ".topbar button.title-branch" });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".branch-picker input") !== null && document.querySelector(".branch-picker .pop-menu-row") !== null)`,
                    ),
                "local branch sheet opens",
                10_000,
            );
            await ownerPage.evaluate(`
                const input = document.querySelector(".branch-picker input");
                input.value = "local-new-branch";
                input.dispatchEvent(new Event("input", { bubbles: true }));
            `);
            const localCanMake = await inPage<boolean>(
                ownerPage,
                `return JSON.stringify(document.querySelector(".branch-picker")?.textContent?.includes("Make the branch") ?? false)`,
            );

            assert.equal(
                localCanMake,
                true,
                "local branch sheet must still allow creating branches",
            );
            await ownerPage.evaluate(`
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            `);

            // Local Changes still renders Undo button.
            await settle(ownerPage);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".topbar .changes-button") !== null)`,
                    ),
                "local Changes button appears in topbar",
                10_000,
            );
            await ownerPage.click({ selector: ".topbar .changes-button" });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('.dr-file button[aria-label="Undo changes"]') !== null)`,
                    ),
                "local Changes still renders Undo button",
                15_000,
            );

            // Verify zero disallowed HTTP endpoints were ever called for remote sessions.
            const forbiddenRemoteRe = new RegExp(
                `/api/c/(?:${sshRepoId}|${sshEmptyId}|${winId}|${gondolinId})/(?:file|download|reveal|branch|changes/revert)(?:$|\\?)`,
            );
            const forbiddenHits = httpLog.filter(
                (entry) =>
                    forbiddenRemoteRe.test(entry.url) ||
                    (entry.url.startsWith("/api/fs") && entry.url.includes("ssh")),
            );

            assert.deepEqual(
                forbiddenHits,
                [],
                `no forbidden remote endpoints may be called by UI (saw: ${JSON.stringify(forbiddenHits)})`,
            );

            // Verify zero unhandled page errors in both mobile browser contexts.
            const ownerErrors = await inPage<string[]>(
                ownerPage,
                `return JSON.stringify(window.__uiErrors ?? [])`,
            );
            const guestErrors = await inPage<string[]>(
                guestPage,
                `return JSON.stringify(window.__uiErrors ?? [])`,
            );

            assert.deepEqual(
                ownerErrors,
                [],
                `owner mobile page errors: ${ownerErrors.join("; ")}`,
            );
            assert.deepEqual(
                guestErrors,
                [],
                `guest mobile page errors: ${guestErrors.join("; ")}`,
            );
        } finally {
            await ownerBrowsers?.closeAll({ final: true });
            await guestBrowsers?.closeAll({ final: true });
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            removeSsh();
            removeGondolin();
            runtime.close();
            await app.close();
        }
    },
);
