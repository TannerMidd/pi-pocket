// Real mobile Chromium UI verification for explicit owner-only remote session file uploads
// (M5 slice 2b). Runs on a disposable loopback app (`127.0.0.1:0`), a disposable loopback `sshd`
// fixture, a scripted model, and two isolated disposable Chromium profiles (owner vs guest).
// Never contacts any real host, live profile, or external listener.
import assert from "node:assert/strict";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { IssuedUploadsDoc, SessionsDoc } from "../src/server/docs.ts";
import { createRemoteMachinesRuntime } from "../src/server/extensions/remote-machines/runtime.ts";
import { createHandler } from "../src/server/http.ts";
import { REMOTE_UPLOAD_BASE_DIR } from "../src/server/workspace-access.ts";
import { cleanUp, context, newSession, openApp, root as helpersRoot, until } from "./helpers.ts";
import { clickNavigation } from "./navigation-click.ts";
import { startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const PNG_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const VISION_MODEL = { provider: "faux", modelId: "faux-1" };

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
    const dir = mkdtempSync(join(tmpdir(), `pocket-rwu-ui-${prefix}-`));

    tempDirs.push(dir);

    return realpathSync(dir);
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
    "mobile Chromium over real loopback SSH: separate M2 model-only composer attach vs explicit owner remote upload confirmation, cancel, publish, no auto-open/model-input, no-retry drop guidance, and guest isolation",
    { skip: skipReason },
    async () => {
        const outer = makeTempDir("ws");
        const remoteDir = join(outer, "remote-folder");

        mkdirSync(remoteDir, { recursive: true });
        writeFileSync(join(remoteDir, "README.md"), "# Remote Upload UI\n");

        const faux = fauxProvider({
            tokensPerSecond: 2000,
            models: [{ id: "faux-1", input: ["text", "image"] }],
        });

        faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage([fauxText("ok")])));

        const app = await openApp(faux, join(helpersRoot, "data-rwu-ui"));
        const runtime = createRemoteMachinesRuntime({
            dataDir: app.dataDir,
            redactHidden: (text, conversationId) => app.hidden.replace(text, conversationId),
            cwdOf: (conversationId) => app.cwdOf(conversationId),
        });
        const removeSsh = app.registerWorkspaceProvider("ssh", runtime.provider);

        const httpLog: { method: string; url: string }[] = [];
        let dropNextRemoteUpload = false;
        let droppedUploadPostCount = 0;

        const baseHandler = createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        });
        const server: Server = createServer((req, res) => {
            const url = req.url ?? "";
            const method = req.method ?? "";

            httpLog.push({ method, url });

            if (
                dropNextRemoteUpload &&
                method === "POST" &&
                /^\/api\/c\/\d+\/remote-upload\?/.test(url)
            ) {
                droppedUploadPostCount += 1;
                req.resume();
                req.on("end", () => {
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

            const sshId = await newSession(app, remoteDir);

            await app.harness.commit(async (tx) => {
                (await tx.doc(SessionsDoc)).items[String(sshId)]!.cwd = `ssh://box${remoteDir}`;
                (await tx.doc(AgentDoc, sshId as ConversationId)).cwd = `ssh://box${remoteDir}`;
                (await tx.doc(AgentDoc, sshId as ConversationId)).model = VISION_MODEL;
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

            // ── 1. Guest isolation: no workspaceRead/workspaceWrite, no Files or remote upload controls.
            await guestPage.navigate(
                `${base}/login?token=${encodeURIComponent(guest.token)}&next=${encodeURIComponent(`/s/${sshId}`)}`,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        guestPage,
                        `const { store } = await import("/store.js");
                        return JSON.stringify(store.state.view.conversation?.id === ${Number(sshId)})`,
                    ),
                "guest opens remote SSH session",
                20_000,
            );
            await attachErrorWatch(guestPage);

            const guestState = await inPage<{
                workspaceRead: unknown;
                workspaceWrite: unknown;
                hasUploadTrigger: boolean;
            }>(
                guestPage,
                `const { store } = await import("/store.js");
                return JSON.stringify({
                    workspaceRead: store.state.view.workspaceRead ?? null,
                    workspaceWrite: store.state.view.workspaceWrite ?? null,
                    hasUploadTrigger: document.querySelector('[data-part="remote-upload-trigger"]') !== null,
                });`,
            );

            assert.equal(guestState.workspaceRead, null);
            assert.equal(guestState.workspaceWrite, null);
            assert.equal(guestState.hasUploadTrigger, false);

            // ── 2. Owner opens remote SSH session in mobile Chromium.
            await ownerPage.navigate(
                `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(`/s/${sshId}`)}`,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `const { store } = await import("/store.js");
                        return JSON.stringify(
                            store.state.view.conversation?.id === ${Number(sshId)} &&
                            Boolean(store.state.view.workspaceWrite?.uploadFile)
                        )`,
                    ),
                "owner sees uploadFile capability",
                25_000,
            );
            await attachErrorWatch(ownerPage);

            // ── 2a. Default composer attach with a PNG stays M2 model-only (never calls /remote-upload or touches remote dir!).
            const m2UploadCountBefore = httpLog.filter((r) =>
                /^\/api\/c\/\d+\/upload\?/.test(r.url),
            ).length;

            await ownerPage.evaluate(`
                const input = document.querySelector('.composer input[type="file"]');
                if (!input) throw new Error("missing composer file input");
                const bin = atob(${JSON.stringify(PNG_B64)});
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                const dt = new DataTransfer();
                dt.items.add(new File([bytes], "paste-check.png", { type: "image/png" }));
                input.files = dt.files;
                input.dispatchEvent(new Event("change", { bubbles: true }));
            `);
            await until(
                async () => {
                    const files = Object.keys(
                        (await app.harness.snapshot(IssuedUploadsDoc, sshId, context))?.files ?? {},
                    );

                    return files.some((name) => name.endsWith("-paste-check.png"));
                },
                "composer attach completes M2 /upload and records IssuedUploadsDoc",
                15_000,
            );
            assert.ok(
                httpLog.filter((r) => /^\/api\/c\/\d+\/upload\?/.test(r.url)).length >
                    m2UploadCountBefore,
            );
            assert.equal(
                httpLog.some((r) => r.url.includes("/remote-upload")),
                false,
            );
            assert.equal(existsSync(join(remoteDir, REMOTE_UPLOAD_BASE_DIR)), false);

            const issuedAfterM2 = Object.keys(
                (await app.harness.snapshot(IssuedUploadsDoc, sshId, context))?.files ?? {},
            );
            const entriesBeforeRemoteUpload = (
                await app.transcripts.history(sshId, Number.MAX_SAFE_INTEGER)
            ).entries.length;

            // ── 2b. Open Files panel -> explicit owner remote upload gesture.
            await clickNavigation(ownerPage, { selector: ".navigation-trigger" });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('[data-place="files"]') !== null)`,
                    ),
                "menu shows Files tile",
                10_000,
            );
            await clickNavigation(ownerPage, { selector: '[data-place="files"]' });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('[data-part="remote-upload-trigger"]') !== null)`,
                    ),
                "Files panel shows explicit remote upload button",
                15_000,
            );
            await settle(ownerPage);

            // Select inert synthetic file with hostile filename -> confirmation card appears, ZERO POST yet!
            await ownerPage.evaluate(`
                const input = document.querySelector('[data-part="remote-upload-input"]');
                if (!input) throw new Error("missing remote upload input");
                const dt = new DataTransfer();
                dt.items.add(new File(["inert mobile upload payload\\n"], "$(id);<img src=x onerror=alert(1)>.txt", { type: "text/plain" }));
                input.files = dt.files;
                input.dispatchEvent(new Event("change", { bubbles: true }));
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('[data-part="remote-upload-confirm-card"]') !== null)`,
                    ),
                "confirmation card appears after selecting file",
                10_000,
            );

            // Zero POSTs before explicit confirmation!
            assert.equal(
                httpLog.some((r) => r.url.includes("/remote-upload")),
                false,
            );

            const confirmCardText = await inPage<{ text: string; hasImgElement: boolean }>(
                ownerPage,
                `const card = document.querySelector('[data-part="remote-upload-confirm-card"]');
                return JSON.stringify({
                    text: card?.textContent ?? "",
                    hasImgElement: card?.querySelector("img") !== null,
                });`,
            );

            assert.match(confirmCardText.text, /box/);
            assert.match(
                confirmCardText.text,
                new RegExp(`\\.pi-pocket-uploads/session-${Number(sshId)}/`),
            );
            assert.equal(confirmCardText.hasImgElement, false);

            // Cancel closes card with ZERO POST!
            await ownerPage.click({ selector: '[data-part="remote-upload-cancel"]' });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('[data-part="remote-upload-confirm-card"]') === null)`,
                    ),
                "cancel closes confirmation card",
                10_000,
            );
            assert.equal(
                httpLog.some((r) => r.url.includes("/remote-upload")),
                false,
            );

            // Select again and explicitly confirm upload!
            await ownerPage.evaluate(`
                const input = document.querySelector('[data-part="remote-upload-input"]');
                const dt = new DataTransfer();
                dt.items.add(new File(["inert mobile upload payload\\n"], "mobile-report.txt", { type: "text/plain" }));
                input.files = dt.files;
                input.dispatchEvent(new Event("change", { bubbles: true }));
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('[data-part="remote-upload-confirm"]') !== null)`,
                    ),
                "confirm button ready",
                10_000,
            );
            await ownerPage.click({ selector: '[data-part="remote-upload-confirm"]' });

            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('[data-part="remote-upload-result"]') !== null)`,
                    ),
                "upload succeeds and shows result banner",
                20_000,
            );

            const remoteSessionUploadDir = join(
                remoteDir,
                REMOTE_UPLOAD_BASE_DIR,
                `session-${sshId}`,
            );
            const remoteFiles = readdirSync(remoteSessionUploadDir);

            assert.equal(remoteFiles.length, 1);
            const publishedFile = join(remoteSessionUploadDir, remoteFiles[0]!);

            assert.equal(readFileSync(publishedFile, "utf8"), "inert mobile upload payload\n");
            assert.equal(lstatSync(publishedFile).mode & 0o7777, 0o0600);
            assert.equal(lstatSync(remoteSessionUploadDir).mode & 0o7777, 0o0700);

            // No auto-open of the uploaded file, no IssuedUploadsDoc widening, no model input!
            const afterUploadState = await inPage<{ hasOpenFileView: boolean; resultText: string }>(
                ownerPage,
                `return JSON.stringify({
                    hasOpenFileView: document.querySelector('.ft-view:not(.ft-empty)') !== null,
                    resultText: document.querySelector('[data-part="remote-upload-result"]')?.textContent ?? "",
                });`,
            );

            assert.equal(afterUploadState.hasOpenFileView, false);
            assert.match(afterUploadState.resultText, new RegExp(remoteFiles[0]!));
            assert.deepEqual(
                Object.keys(
                    (await app.harness.snapshot(IssuedUploadsDoc, sshId, context))?.files ?? {},
                ),
                issuedAfterM2,
            );
            assert.equal(
                (await app.transcripts.history(sshId, Number.MAX_SAFE_INTEGER)).entries.length,
                entriesBeforeRemoteUpload,
            );

            // ── 2c. Transport drop mid-response -> unknown-outcome guidance + Refresh Files, ZERO auto-retry!
            dropNextRemoteUpload = true;
            await ownerPage.evaluate(`
                const input = document.querySelector('[data-part="remote-upload-input"]');
                const dt = new DataTransfer();
                dt.items.add(new File(["dropped upload\\n"], "drop.txt", { type: "text/plain" }));
                input.files = dt.files;
                input.dispatchEvent(new Event("change", { bubbles: true }));
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('[data-part="remote-upload-confirm"]') !== null)`,
                    ),
                "confirm button ready for drop test",
                10_000,
            );
            await ownerPage.click({ selector: '[data-part="remote-upload-confirm"]' });

            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(
                            document.querySelector('[data-part="remote-upload-notice"][data-kind="unknown"]') !== null &&
                            document.querySelector('[data-part="remote-upload-refresh"]') !== null
                        )`,
                    ),
                "unknown-outcome notice and Refresh Files button shown on drop",
                15_000,
            );
            await settle(ownerPage);
            assert.equal(droppedUploadPostCount, 1);

            await ownerPage.click({ selector: '[data-part="remote-upload-refresh"]' });
            await until(
                async () =>
                    await inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('[data-part="remote-upload-notice"]') === null)`,
                    ),
                "Refresh Files dismisses unknown-outcome notice",
                10_000,
            );

            // Zero uncaught UI errors in both Chromium tabs.
            assert.deepEqual(
                await inPage<string[]>(ownerPage, `return JSON.stringify(window.__uiErrors ?? [])`),
                [],
            );
            assert.deepEqual(
                await inPage<string[]>(guestPage, `return JSON.stringify(window.__uiErrors ?? [])`),
                [],
            );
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
