// Real mobile Chromium + real disposable loopback `sshd` E2E UI verification for owner-only SSH
// steering and owner-only human Lancet Guard decisions (M5 slice 3a superseding rule):
// - Machines sheet exposes NO guest-steering toggle or grant.
// - Guest on shared SSH session sees View-only bar (read-only transcript/chat preserved).
// - Owner triggers real Lancet Guard card -> guest sees owner-only waiting message with zero
//   Allow/Deny buttons (direct HTTP allow & deny return 403) -> owner clicks Allow -> command
//   executes on real loopback sshd and output appears in transcript.
// Listeners bind strictly to 127.0.0.1; no real hosts, live profiles, or external network access.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import {
    cleanUp,
    lastText,
    openApp,
    owner,
    root as helpersRoot,
    scriptedModel,
    until,
} from "./helpers.ts";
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
    const dir = mkdtempSync(join(tmpdir(), `pocket-m5-owner-ui-${prefix}-`));

    tempDirs.push(dir);

    return realpathSync(dir);
}

async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

async function apiJson(
    base: string,
    token: string,
    method: string,
    path: string,
    body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
    const res = await fetch(`${base}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;

    return { status: res.status, data };
}

after(async () => {
    await sshd?.stop();

    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }

    cleanUp();
});

test(
    "mobile Chromium over real loopback SSH: no guest-steering UI grant, guest stays View-only, and SSH Lancet Guard card hides Allow/Deny from guest while owner Allow executes remotely",
    { skip: skipReason },
    async () => {
        const remoteDir = makeTempDir("remote");

        writeFileSync(join(remoteDir, "README.md"), "# Owner-Only SSH UI\n");

        const route: FauxResponseStep = (request) => {
            const { role, text } = lastText(request as never);

            if (role === "toolResult") {
                return fauxAssistantMessage([fauxText(`REMOTE_DONE: ${text.trim()}`)]);
            }

            if (text.includes("RUN_OWNER_GUARD_SSH")) {
                return fauxAssistantMessage(
                    [fauxToolCall("bash", { command: "echo OWNER_GUARD_OK_99" })],
                    { stopReason: "toolUse" },
                );
            }

            return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
        };

        const app = await openApp(scriptedModel(route), join(helpersRoot, "data-m5-owner-ui"));
        const server: Server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );

        let ownerBrowsers: Browsers | undefined;
        let guestBrowsers: Browsers | undefined;

        try {
            await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
            await app.setExtensionEnabled(owner(app), "guard.ts", true);

            const origJudge = app.guard.judge.bind(app.guard);

            app.guard.judge = async (tool, args, cwd) => {
                if (tool === "bash" && String(args.command ?? "").includes("OWNER_GUARD_OK_99")) {
                    return {
                        subject: String(args.command),
                        decision: {
                            action: "ask",
                            reason: "confirm remote shell command",
                            source: "rules",
                            terminate: false,
                        },
                    };
                }

                return origJudge(tool, args, cwd);
            };

            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

            const addRes = await apiJson(
                base,
                app.config.ownerToken,
                "POST",
                "/api/x/remote-machines/machines",
                {
                    id: "loopbox",
                    name: "Loopback Box",
                    mode: "managed",
                    host: "127.0.0.1",
                    port: sshd!.port,
                    user: currentUser,
                    identityFile: sshd!.userKeyFile,
                },
            );

            assert.equal(addRes.status, 200);
            assert.equal("guestSteer" in addRes.data, false);

            const scanRes = await apiJson(
                base,
                app.config.ownerToken,
                "POST",
                "/api/x/remote-machines/machines/loopbox/scan",
                {},
            );
            const acceptRes = await apiJson(
                base,
                app.config.ownerToken,
                "POST",
                "/api/x/remote-machines/machines/loopbox/accept",
                { token: scanRes.data.token },
            );

            assert.equal(acceptRes.status, 200);

            const testRes = await apiJson(
                base,
                app.config.ownerToken,
                "POST",
                "/api/x/remote-machines/machines/loopbox/test",
                {},
            );

            assert.equal(testRes.status, 200);
            assert.equal(testRes.data.ok, true);

            const startRes = await apiJson(
                base,
                app.config.ownerToken,
                "POST",
                "/api/x/remote-machines/machines/loopbox/sessions",
                { path: remoteDir, title: "Owner-Only SSH Guard" },
            );

            assert.equal(startRes.status, 200);
            const sessionId = Number(startRes.data.id);

            await app.commands.configure(sessionId as never, owner(app), {
                model: { provider: "faux", modelId: "faux-1" },
                thinkingLevel: "off",
            });
            const guest = app.config.addUser("Guest", "guest");

            ownerBrowsers = new Browsers({
                dataDir: makeTempDir("owner-chrome"),
                load: async () => undefined,
                save: () => {},
            });
            guestBrowsers = new Browsers({
                dataDir: makeTempDir("guest-chrome"),
                load: async () => undefined,
                save: () => {},
            });

            const ownerPage = await ownerBrowsers.open(1);
            const guestPage = await guestBrowsers.open(2);

            await ownerPage.setViewport(VIEWPORTS.mobile);
            await guestPage.setViewport(VIEWPORTS.mobile);

            await ownerPage.navigate(
                `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(`/s/${sessionId}`)}`,
            );
            await guestPage.navigate(
                `${base}/login?token=${encodeURIComponent(guest.token)}&next=${encodeURIComponent(`/s/${sessionId}`)}`,
            );

            const attachErrorWatch = (page: BrowserPage) =>
                page.evaluate(`
                    window.__uiErrors = [];
                    window.addEventListener("error", (e) => window.__uiErrors.push(String(e.message || e.error)));
                    window.addEventListener("unhandledrejection", (e) => window.__uiErrors.push(String(e.reason)));
                `);

            await attachErrorWatch(ownerPage);
            await attachErrorWatch(guestPage);

            // 1. Guest sees View-only composer on the shared SSH session.
            await until(
                async () =>
                    inPage<boolean>(
                        guestPage,
                        `return JSON.stringify(/View only\\./.test(document.body.textContent ?? ""));`,
                    ),
                "guest sees View only bar",
                20_000,
            );

            // 2. Owner opens Menu -> Machines -> verifies NO guest-steering switch exists.
            await until(
                async () =>
                    inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('button[aria-label="Menu"]') !== null);`,
                    ),
                "owner menu visible",
                20_000,
            );
            await ownerPage.evaluate(
                `document.querySelector('button[aria-label="Menu"]')?.click();`,
            );
            await until(
                async () =>
                    inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify([...document.querySelectorAll('button')].some((b) => /Machines/.test(b.textContent ?? "")));`,
                    ),
                "Machines menu button visible",
                15_000,
            );
            await ownerPage.evaluate(
                `[...document.querySelectorAll('button')].find((b) => /Machines/.test(b.textContent ?? ""))?.click();`,
            );
            await until(
                async () =>
                    inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(/Loopback Box/.test(document.body.textContent ?? ""));`,
                    ),
                "Loopback Box rendered in Machines sheet",
                20_000,
            );

            const sheetCheck = await inPage<{ hasGuestSwitch: boolean; text: string }>(
                ownerPage,
                `const sheet = document.querySelector('[role="dialog"]');
                 return JSON.stringify({
                     hasGuestSwitch: sheet?.querySelector('[data-part="guest-steer-control"]') !== null,
                     text: sheet?.textContent ?? "",
                 });`,
            );

            assert.equal(
                sheetCheck.hasGuestSwitch,
                false,
                "no guest-steer switch in Machines sheet",
            );
            assert.doesNotMatch(sheetCheck.text, /People I invite can steer here/i);

            // Close Machines sheet on owner tab.
            await ownerPage.evaluate(
                `document.querySelector('[role="dialog"] button[aria-label="Close"]')?.click();`,
            );

            // 3. Owner submits prompt triggering real Lancet Guard on loopback SSH.
            await app.commands.submit(sessionId as never, owner(app), {
                text: "RUN_OWNER_GUARD_SSH",
                requestId: "owner-ui-guard-1",
            });

            await until(
                async () =>
                    inPage<boolean>(
                        guestPage,
                        `return JSON.stringify(document.querySelector('[data-part="approval"]') !== null);`,
                    ),
                "guard card visible on guest tab",
                20_000,
            );
            await until(
                async () =>
                    inPage<boolean>(
                        ownerPage,
                        `return JSON.stringify(document.querySelector('[data-part="approval"]') !== null);`,
                    ),
                "guard card visible on owner tab",
                20_000,
            );

            const guestCard = await inPage<{ text: string; buttonCount: number }>(
                guestPage,
                `const card = document.querySelector('[data-part="approval"]');
                 return JSON.stringify({
                     text: card?.textContent ?? "",
                     buttonCount: card?.querySelectorAll('button').length ?? -1,
                 });`,
            );

            assert.match(
                guestCard.text,
                /Waiting for the owner to decide this Lancet Guard request/,
            );
            assert.equal(
                guestCard.buttonCount,
                0,
                "guest sees zero Allow/Deny buttons on SSH Guard",
            );

            const pendingCard = app.approvals.all()[0]!;
            const gDeny = await apiJson(
                base,
                guest.token,
                "POST",
                `/api/approvals/${encodeURIComponent(pendingCard.id)}`,
                { allow: false, source: "app" },
            );
            const gAllow = await apiJson(
                base,
                guest.token,
                "POST",
                `/api/approvals/${encodeURIComponent(pendingCard.id)}`,
                { allow: true, source: "app" },
            );

            assert.equal(gDeny.status, 403);
            assert.equal(gAllow.status, 403);

            // Owner clicks Allow in mobile Chromium -> executes on real loopback sshd!
            await ownerPage.evaluate(
                `[...document.querySelectorAll('[data-part="approval"] button')].find((b) => /Allow/.test(b.textContent ?? ""))?.click();`,
            );

            await until(
                async () =>
                    inPage<boolean>(
                        guestPage,
                        `return JSON.stringify(/REMOTE_DONE:.*OWNER_GUARD_OK_99/.test(document.body.textContent ?? ""));`,
                    ),
                "real loopback sshd output appears in guest read-only transcript",
                30_000,
            );

            assert.deepEqual(
                await inPage<string[]>(ownerPage, `return JSON.stringify(window.__uiErrors ?? [])`),
                [],
            );
            assert.deepEqual(
                await inPage<string[]>(guestPage, `return JSON.stringify(window.__uiErrors ?? [])`),
                [],
            );
        } finally {
            await ownerBrowsers?.closeAll().catch(() => {});
            await guestBrowsers?.closeAll().catch(() => {});
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await app.close().catch(() => {});
        }
    },
);
