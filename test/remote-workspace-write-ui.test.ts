// Real mobile Chromium UI verification for scoped owner-only remote Git revert and local-branch
// switching (M5 slice 2a). Runs on a disposable loopback app (`127.0.0.1:0`), a disposable
// loopback `sshd` fixture, a scripted model, and two isolated disposable Chromium profiles
// (owner vs guest). Never contacts any real host, live profile, or external listener.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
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
import { clickNavigation } from "./navigation-click.ts";
import { startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const chromium = findBrowser();
const { fixture: sshd, skip: sshdSkip } = await startSshdOrSkip({ baseDir: helpersRoot });
const skipReason =
    chromium === undefined
        ? "no Chromium-based browser on this machine"
        : sshdSkip !== undefined
          ? sshdSkip
          : false;

const currentUser = userInfo().username;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), `pocket-rww-ui-${prefix}-`));

    tempDirs.push(dir);

    return realpathSync(dir);
}

function git(dir: string, args: string[]): string {
    return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
}

function gitInit(dir: string, branch = "main"): void {
    git(dir, ["init", "-q", "-b", branch]);
    git(dir, ["config", "user.name", "UI Write Test"]);
    git(dir, ["config", "user.email", "ui-write-test@example.invalid"]);
}

function gitCommitAll(dir: string, message: string): string {
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", message]);

    return git(dir, ["rev-parse", "HEAD"]).trim();
}

async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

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
    "mobile Chromium over real loopback SSH: owner confirmed revert (modified + withheld untracked/staged-new with no confirm UI/POST + stale refusal), confirmed local-branch switch, no-retry transport drop guidance, and guest isolation",
    { skip: skipReason },
    async () => {
        const outer = makeTempDir("repos");
        const remoteRepo = join(outer, "remote-repo");

        mkdirSync(join(remoteRepo, "sub"), { recursive: true });
        gitInit(remoteRepo, "main");
        writeFileSync(join(remoteRepo, "README.md"), "# Remote Write UI\n");
        writeFileSync(join(remoteRepo, "sub", "hello.txt"), "hello v1\n");
        writeFileSync(join(remoteRepo, "notes.txt"), "notes v1\n");
        gitCommitAll(remoteRepo, "initial commit");

        git(remoteRepo, ["checkout", "-q", "-b", "release/v1"]);
        writeFileSync(join(remoteRepo, "README.md"), "# Remote Write UI (release/v1)\n");
        const releaseSha = gitCommitAll(remoteRepo, "release v1 commit");

        git(remoteRepo, ["update-ref", "refs/remotes/origin/remote-only", releaseSha]);
        git(remoteRepo, ["checkout", "-q", "main"]);

        // Seed modified tracked files + one untracked file + one staged newly added file.
        writeFileSync(join(remoteRepo, "sub", "hello.txt"), "hello v2 modified\n");
        writeFileSync(join(remoteRepo, "notes.txt"), "notes v2 modified\n");
        writeFileSync(join(remoteRepo, "scratch.txt"), "brand new untracked\n");
        writeFileSync(join(remoteRepo, "staged-new.txt"), "brand new staged\n");
        git(remoteRepo, ["add", "staged-new.txt"]);

        const app = await openApp(scriptedModel(), join(helpersRoot, "data-rww-ui"));
        const runtime = createRemoteMachinesRuntime({
            dataDir: app.dataDir,
            redactHidden: (text, conversationId) => app.hidden.replace(text, conversationId),
            cwdOf: (conversationId) => app.cwdOf(conversationId),
        });
        const removeSsh = app.registerWorkspaceProvider("ssh", runtime.provider);

        const httpLog: { method: string; url: string }[] = [];
        let dropNextBranchPost = false;
        let droppedBranchPostCount = 0;

        const baseHandler = createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        });
        const server: Server = createServer((req, res) => {
            const url = req.url ?? "";
            const method = req.method ?? "";

            httpLog.push({ method, url });

            if (dropNextBranchPost && method === "POST" && /^\/api\/c\/\d+\/branch$/.test(url)) {
                droppedBranchPostCount += 1;
                req.resume();
                req.on("end", () => {
                    // Simulate a true post-dispatch transport drop mid-response so Chromium does not
                    // treat the socket as an unused stale keep-alive connection.
                    res.writeHead(200, {
                        "content-type": "application/json",
                        "content-length": "64",
                    });
                    res.flushHeaders();
                    req.socket.destroy();
                });

                return;
            }

            baseHandler(req, res);
        });

        let ownerBrowsers: Browsers | undefined;
        let guestBrowsers: Browsers | undefined;

        try {
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

            await runtime.registry.add({
                id: "box",
                name: "Loopback Box",
                mode: "managed",
                host: "127.0.0.1",
                port: sshd!.port,
                user: currentUser,
                identityFile: sshd!.userKeyFile,
            });
            runtime.sync();
            const conns = runtime.connections()!;
            const scannedBox = await conns.scanHostKey("box");

            await conns.acceptHostKey("box", scannedBox.lines);
            runtime.invalidateKnownHosts();
            await runtime.registry.setPlatform("box", {
                platform: "linux",
                arch: process.arch === "arm64" ? "arm64" : "x64",
                home: sshd!.home,
            });
            runtime.sync();

            const sshRepoId = await newSession(app, remoteRepo);

            await app.harness.commit(async (tx) => {
                (await tx.doc(SessionsDoc)).items[String(sshRepoId)]!.cwd =
                    `ssh://box${remoteRepo}`;
                (await tx.doc(AgentDoc, sshRepoId as ConversationId)).cwd =
                    `ssh://box${remoteRepo}`;
            }, context);

            const guest = app.config.addUser("MobileGuest", "guest");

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

            // ── 1. Guest isolation check: zero write capability, zero controls, inRepository false.
            await guestPage.navigate(
                `${base}/login?token=${encodeURIComponent(guest.token)}&next=${encodeURIComponent(`/s/${sshRepoId}`)}`,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        guestPage,
                        `const { store } = await import("/store.js");
                        return JSON.stringify(store.state.view.conversation?.id === ${Number(sshRepoId)})`,
                    ),
                "guest opens remote SSH session",
                20_000,
            );
            await attachErrorWatch(guestPage);
            const guestView = await inPage<{
                workspaceRead: unknown;
                workspaceWrite: unknown;
                inRepository: boolean;
                hasBranchButton: boolean;
            }>(
                guestPage,
                `const { store } = await import("/store.js");
                return JSON.stringify({
                    workspaceRead: store.state.view.workspaceRead ?? null,
                    workspaceWrite: store.state.view.workspaceWrite ?? null,
                    inRepository: Boolean(store.state.view.conversation?.inRepository),
                    hasBranchButton: document.querySelector(".topbar button.title-branch") !== null,
                });`,
            );

            assert.equal(guestView.workspaceRead, null);
            assert.equal(guestView.workspaceWrite, null);
            assert.equal(guestView.inRepository, false);
            assert.equal(guestView.hasBranchButton, false);

            // ── 2. Owner opens remote SSH session in mobile Chromium.
            await ownerPage.navigate(
                `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(`/s/${sshRepoId}`)}`,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `const { store } = await import("/store.js");
                        return JSON.stringify(
                            document.querySelector(".topbar button.title-branch .title-branch-name")?.textContent === "main" &&
                            Boolean(store.state.view.workspaceWrite?.revertChange) &&
                            Boolean(store.state.view.workspaceWrite?.switchLocalBranch)
                        )`,
                    ),
                "owner sees main branch and remote write capabilities",
                25_000,
            );
            await attachErrorWatch(ownerPage);

            // ── 2a. Open Changes -> confirmed revert of modified tracked file (`sub/hello.txt`).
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
                        `return JSON.stringify(document.querySelector('.files-tabs button[role="tab"]:nth-of-type(2)') !== null)`,
                    ),
                "Files panel opens",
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
                        `return JSON.stringify(document.querySelector('.dr-file[data-path="sub/hello.txt"] button[aria-label="Undo changes"]') !== null)`,
                    ),
                "Changes renders modified file with Undo button",
                15_000,
            );

            // Click Undo -> confirm panel opens -> Cancel dispatches zero POST /changes/revert!
            const revertPostsBeforeCancel = httpLog.filter(
                (entry) =>
                    entry.method === "POST" && entry.url === `/api/c/${sshRepoId}/changes/revert`,
            ).length;

            await ownerPage.click({
                selector: '.dr-file[data-path="sub/hello.txt"] button[aria-label="Undo changes"]',
            });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('.dr-file[data-path="sub/hello.txt"] .remote-confirm')?.textContent?.includes("Confirm revert") ?? false)`,
                    ),
                "revert confirm panel opens for sub/hello.txt",
                10_000,
            );
            await ownerPage.click({
                selector: '.dr-file[data-path="sub/hello.txt"] .remote-confirm button:not(.danger)',
            });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('.dr-file[data-path="sub/hello.txt"] .remote-confirm') === null)`,
                    ),
                "Cancel dismisses revert confirm panel",
                10_000,
            );
            assert.equal(
                httpLog.filter(
                    (entry) =>
                        entry.method === "POST" &&
                        entry.url === `/api/c/${sshRepoId}/changes/revert`,
                ).length,
                revertPostsBeforeCancel,
                "Cancel must dispatch zero revert writes",
            );

            // Open again and Confirm revert -> file restored and removed from Changes!
            await ownerPage.click({
                selector: '.dr-file[data-path="sub/hello.txt"] button[aria-label="Undo changes"]',
            });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('.dr-file[data-path="sub/hello.txt"] .remote-confirm button.danger') !== null)`,
                    ),
                "revert confirm button appears",
                10_000,
            );
            await ownerPage.click({
                selector: '.dr-file[data-path="sub/hello.txt"] .remote-confirm button.danger',
            });
            // Wait for the post-revert room view (revert note + refreshed remote HEAD branch) and
            // settled Changes rows so the remote HEAD refresh (`branch: main -> null -> main`)
            // cannot clear workspace caches and unmount `.dr-file` mid-click.
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `const { store } = await import("/store.js");
                        const hasRevertNote = [...store.state.view.entries.values()].some(
                            (entry) =>
                                entry.kind === "note" &&
                                entry.text === "undid the uncommitted changes to sub/hello.txt",
                        );
                        const branchReady = store.state.view.branch?.branch === "main";
                        const visibleUndo = (path) => {
                            const button = document.querySelector(
                                '.dr-file[data-path="' + path + '"] button[aria-label="Undo changes"]',
                            );
                            const box = button?.getBoundingClientRect();
                            return Boolean(box && box.width > 0 && box.height > 0);
                        };
                        return JSON.stringify(
                            hasRevertNote &&
                            branchReady &&
                            document.querySelector('.dr-file[data-path="sub/hello.txt"]') === null &&
                            visibleUndo("scratch.txt") &&
                            visibleUndo("staged-new.txt")
                        )`,
                    ),
                "sub/hello.txt disappears from Changes and post-revert view settles",
                15_000,
            );
            assert.equal(readFileSync(join(remoteRepo, "sub", "hello.txt"), "utf8"), "hello v1\n");

            // ── 2b. Untracked (`scratch.txt`) and staged newly added (`staged-new.txt`) files show
            //     clear unsupported reason with NO checkbox, NO confirm button, and ZERO revert POSTs!
            const revertHitsBeforeNewCheck = httpLog.filter(
                (entry) =>
                    entry.method === "POST" &&
                    (entry.url === `/api/c/${sshRepoId}/changes/revert` ||
                        entry.url === `/api/c/${sshRepoId}/changes/revert/preflight`),
            ).length;

            for (const [newPath, expectedPhrase] of [
                ["scratch.txt", "Deleting untracked files is not supported remotely."],
                [
                    "staged-new.txt",
                    "Deleting newly added files that are not in HEAD is not supported remotely.",
                ],
            ] as const) {
                await ownerPage.click({
                    selector: `.dr-file[data-path="${newPath}"] button[aria-label="Undo changes"]`,
                });
                await until(
                    async () =>
                        await inPage<boolean>(
                            ownerPage,
                            `return JSON.stringify(document.querySelector('.dr-file[data-path="${newPath}"] .remote-confirm')?.textContent?.includes(${JSON.stringify(expectedPhrase)}) ?? false)`,
                        ),
                    `${newPath} shows unsupported remote deletion reason`,
                    10_000,
                );
                const newConfirmUi = await inPage<{
                    hasCheckbox: boolean;
                    hasDangerButton: boolean;
                    hasDismiss: boolean;
                }>(
                    ownerPage,
                    `const box = document.querySelector('.dr-file[data-path="${newPath}"] .remote-confirm');
                    return JSON.stringify({
                        hasCheckbox: box?.querySelector('input[type="checkbox"]') !== null,
                        hasDangerButton: box?.querySelector('button.danger') !== null,
                        hasDismiss: box?.textContent?.includes("Dismiss") ?? false,
                    });`,
                );

                assert.equal(newConfirmUi.hasCheckbox, false);
                assert.equal(newConfirmUi.hasDangerButton, false);
                assert.equal(newConfirmUi.hasDismiss, true);
                await ownerPage.click({
                    selector: `.dr-file[data-path="${newPath}"] .remote-confirm button`,
                });
                await until(
                    async () =>
                        await inPage<boolean>(
                            ownerPage,
                            `return JSON.stringify(document.querySelector('.dr-file[data-path="${newPath}"] .remote-confirm') === null)`,
                        ),
                    `${newPath} unsupported reason card dismisses`,
                    10_000,
                );
            }

            assert.equal(
                httpLog.filter(
                    (entry) =>
                        entry.method === "POST" &&
                        (entry.url === `/api/c/${sshRepoId}/changes/revert` ||
                            entry.url === `/api/c/${sshRepoId}/changes/revert/preflight`),
                ).length,
                revertHitsBeforeNewCheck,
                "unsupported new/untracked remote files must send zero revert or preflight POSTs",
            );
            assert.equal(
                readFileSync(join(remoteRepo, "scratch.txt"), "utf8"),
                "brand new untracked\n",
            );
            assert.equal(
                readFileSync(join(remoteRepo, "staged-new.txt"), "utf8"),
                "brand new staged\n",
            );
            assert.match(git(remoteRepo, ["status", "--porcelain=v1"]), /^A\s+staged-new\.txt$/m);

            // ── 2c. Stale revert refusal in UI: mutate `notes.txt` after opening confirm card!
            await ownerPage.click({
                selector: '.dr-file[data-path="notes.txt"] button[aria-label="Undo changes"]',
            });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('.dr-file[data-path="notes.txt"] .remote-confirm button.danger') !== null)`,
                    ),
                "notes.txt confirm panel opens",
                10_000,
            );
            writeFileSync(join(remoteRepo, "notes.txt"), "notes v3 edited concurrently\n");
            await ownerPage.click({
                selector: '.dr-file[data-path="notes.txt"] .remote-confirm button.danger',
            });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('.dr-file[data-path="notes.txt"] .remote-confirm-notice')?.textContent?.includes("changed after you reviewed it") ?? false)`,
                    ),
                "stale revert displays clear refusal notice",
                15_000,
            );
            assert.equal(
                readFileSync(join(remoteRepo, "notes.txt"), "utf8"),
                "notes v3 edited concurrently\n",
            );

            // Revert notes.txt cleanly now so branch switch has a clean tree.
            await ownerPage.click({
                selector: '.dr-file[data-path="notes.txt"] button[aria-label="Undo changes"]',
            });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('.dr-file[data-path="notes.txt"] .remote-confirm button.danger') !== null)`,
                    ),
                "fresh confirm opens for notes.txt",
                10_000,
            );
            await ownerPage.click({
                selector: '.dr-file[data-path="notes.txt"] .remote-confirm button.danger',
            });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `const { store } = await import("/store.js");
                        const hasRevertNote = [...store.state.view.entries.values()].some(
                            (entry) =>
                                entry.kind === "note" &&
                                entry.text === "undid the uncommitted changes to notes.txt",
                        );
                        const branchReady = store.state.view.branch?.branch === "main";
                        return JSON.stringify(
                            hasRevertNote &&
                            branchReady &&
                            document.querySelector('.dr-file[data-path="notes.txt"]') === null &&
                            document.querySelector('.dr-file[data-path="scratch.txt"]') !== null &&
                            document.querySelector('.dr-file[data-path="staged-new.txt"]') !== null
                        )`,
                    ),
                "notes.txt reverted cleanly and post-revert view settles",
                15_000,
            );
            assert.equal(readFileSync(join(remoteRepo, "notes.txt"), "utf8"), "notes v1\n");
            // Keep `scratch.txt` and `staged-new.txt` untouched, confirming they remain on disk.
            assert.equal(existsSync(join(remoteRepo, "scratch.txt")), true);
            assert.equal(existsSync(join(remoteRepo, "staged-new.txt")), true);

            // Dismiss any floating mobile toast covering the top bar before closing Files tile.
            await ownerPage.evaluate(`
                for (const el of document.querySelectorAll(".notices .notice")) {
                    el.click();
                }
            `);
            await settle(ownerPage);
            await ownerPage.click({ selector: ".files-back" });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".files-tile:not(.leaving)") === null)`,
                    ),
                "Files tile closes",
                10_000,
            );

            // ── 2d. Branch sheet: no Make branch, remote-tracking disabled, confirmed switch to `release/v1`.
            await settle(ownerPage);
            await ownerPage.click({ selector: ".topbar button.title-branch" });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify([...document.querySelectorAll(".branch-picker .pop-menu-row-name")].some((el) => el.textContent === "release/v1"))`,
                    ),
                "Branch picker lists release/v1",
                15_000,
            );

            const remoteRowCheck = await inPage<{
                remoteHeader: string | null;
                remoteDisabled: boolean;
            }>(
                ownerPage,
                `const rows = [...document.querySelectorAll(".branch-picker .pop-menu-row")];
                const remoteRow = rows.find((el) => el.textContent?.includes("origin/remote-only"));
                return JSON.stringify({
                    remoteHeader: document.querySelector(".branch-picker .pop-menu-label")?.textContent?.trim() ?? null,
                    remoteDisabled: Boolean(remoteRow?.disabled),
                });`,
            );

            assert.equal(remoteRowCheck.remoteHeader, "Remote (read-only)");
            assert.equal(
                remoteRowCheck.remoteDisabled,
                true,
                "remote-tracking branch row must be disabled in remote workspaces",
            );

            // Click existing local branch `release/v1` -> confirm card shows short SHA -> Confirm switch!
            await ownerPage.evaluate(`
                const rows = [...document.querySelectorAll(".branch-picker .pop-menu-row")];
                rows.find((el) => el.textContent?.includes("release/v1"))?.click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".branch-picker .remote-confirm")?.textContent?.includes("${releaseSha.slice(0, 7)}") ?? false)`,
                    ),
                "branch confirm card shows pinned target commit SHA",
                10_000,
            );
            await settle(ownerPage);
            await ownerPage.click({ selector: ".branch-picker .remote-confirm button.danger" });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".branch-picker") === null && document.querySelector(".topbar .title-branch-name")?.textContent === "release/v1")`,
                    ),
                "topbar updates to release/v1 after confirmed switch",
                15_000,
            );
            assert.equal(git(remoteRepo, ["symbolic-ref", "--short", "HEAD"]).trim(), "release/v1");

            // ── 2e. Transport drop after dispatch: ZERO automatic retry + UI directs owner to refresh!
            await ownerPage.evaluate(`
                for (const el of document.querySelectorAll(".notices .notice")) {
                    el.click();
                }
            `);
            await settle(ownerPage);
            await ownerPage.click({ selector: ".topbar button.title-branch" });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify([...document.querySelectorAll(".branch-picker .pop-menu-row-name")].some((el) => el.textContent === "main"))`,
                    ),
                "Branch picker lists main for transport-drop check",
                15_000,
            );
            await ownerPage.evaluate(`
                const rows = [...document.querySelectorAll(".branch-picker .pop-menu-row")];
                rows.find((el) => el.textContent?.includes("main"))?.click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector(".branch-picker .remote-confirm button.danger") !== null)`,
                    ),
                "confirm card ready before simulated transport drop",
                10_000,
            );

            const branchPostsBeforeDrop = httpLog.filter(
                (entry) => entry.method === "POST" && entry.url === `/api/c/${sshRepoId}/branch`,
            ).length;

            dropNextBranchPost = true;
            await settle(ownerPage);
            await ownerPage.click({ selector: ".branch-picker .remote-confirm button.danger" });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `const text = document.querySelector(".branch-picker .remote-confirm-notice")?.textContent ?? "";
                        return JSON.stringify(text.includes("Connection dropped") && text.includes("Refresh branches"))`,
                    ),
                "transport drop renders refresh guidance without auto-retrying",
                15_000,
            );
            // Wait briefly and verify ZERO automatic retries were sent.
            await settle(ownerPage);
            const branchPostsAfterDrop = httpLog.filter(
                (entry) => entry.method === "POST" && entry.url === `/api/c/${sshRepoId}/branch`,
            ).length;

            assert.equal(droppedBranchPostCount, 1);
            assert.equal(
                branchPostsAfterDrop - branchPostsBeforeDrop,
                1,
                "unknown-outcome transport drop must never retry POST /branch automatically",
            );

            // Assert zero unhandled page errors and zero forbidden remote endpoints.
            const ownerErrors = await inPage<string[]>(
                ownerPage,
                `return JSON.stringify(window.__uiErrors ?? [])`,
            );
            const guestErrors = await inPage<string[]>(
                guestPage,
                `return JSON.stringify(window.__uiErrors ?? [])`,
            );

            assert.deepEqual(ownerErrors, []);
            assert.deepEqual(guestErrors, []);

            const forbiddenHits = httpLog.filter((entry) =>
                new RegExp(
                    `/api/c/${sshRepoId}/(?:file|download|reveal)(?:$|\\?)|^/api/fs(?:$|\\?)`,
                ).test(entry.url),
            );

            assert.deepEqual(forbiddenHits, []);
        } finally {
            await ownerBrowsers?.closeAll();
            await guestBrowsers?.closeAll();
            removeSsh();
            runtime.close();
            server.closeAllConnections?.();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await app.close();
        }
    },
);
