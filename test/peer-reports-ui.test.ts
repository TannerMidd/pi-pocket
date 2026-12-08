// End-to-end Chromium browser tests for one-way opt-in peer status/completion reports UI
// against two disposable loopback PocketApp instances (A and B) with scripted faux providers
// (zero live server/config/sign-ins, zero external hosts). Covers:
// - Receive opt-in on A defaults off and enables locally while B is unreachable with zero A->B
//   network requests during opt-in.
// - Send opt-in on B defaults off, shows TLS-terminating tunnel warning dynamically, pins A's
//   explicit endpoint, and verifies A's pinned Ed25519 identity.
// - Eligible peer-origin run completion on B delivers signed enum-only report to A while A->B
//   remains unreachable; A's Machines sheet and unreachable peer-list fallback display clearly
//   labeled read-only "Reported status (not live control)" with zero live control buttons inside.
// - Local disable on A immediately hides reported status in both Machines sheet and peer list.
// - Guest on A never sees Machines/Peers report controls or reported status and gets 403 on
//   `/api/peers/outgoing/:linkId/reports`.
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { cleanUp, home, owner, root, scriptedModel, until } from "./helpers.ts";

const chromium = findBrowser();
const skipReason = chromium === undefined ? "no Chromium-based browser on this machine" : false;
const DESKTOP = VIEWPORTS.desktop;

interface DisposableNode {
    app: PocketApp;
    server: Server;
    base: string;
    cwd: string;
    blockPeerInbound: boolean;
    peerInboundRequests: string[];
}

let nodeA: DisposableNode | undefined;
let nodeB: DisposableNode | undefined;
let browsers: Browsers | undefined;
let pageA: BrowserPage | undefined;
let pageB: BrowserPage | undefined;
let releaseRunB: (() => void) | undefined;
let runBStartedResolve: (() => void) | undefined;
let runBStarted: Promise<void> | undefined;

async function startNode(
    name: string,
    scriptFn?: Parameters<typeof scriptedModel>[0],
): Promise<DisposableNode> {
    const dir = mkdtempSync(join(root, `peer-reports-ui-${name}-`));
    const cwd = join(dir, "workspace");

    mkdirSync(cwd, { recursive: true });

    const model = scriptedModel(scriptFn);
    const app = await PocketApp.open({
        dataDir: dir,
        defaultCwd: cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
    });
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const node: DisposableNode = {
        app,
        server: null as unknown as Server,
        base: "",
        cwd,
        blockPeerInbound: false,
        peerInboundRequests: [],
    };
    const server = createServer((req, res) => {
        const reqUrl = req.url ?? "";

        if (reqUrl.startsWith("/peer/v1/")) {
            node.peerInboundRequests.push(`${req.method ?? "GET"} ${reqUrl}`);

            if (node.blockPeerInbound) {
                req.socket.destroy();

                return;
            }
        }

        handler(req, res);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    node.server = server;
    node.base = `http://127.0.0.1:${port}`;

    return node;
}

async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

async function ownerApi<T>(page: BrowserPage, path: string, body?: unknown): Promise<T> {
    const res = await inPage<{ ok: boolean; status: number; data: T }>(
        page,
        `const res = await fetch(${JSON.stringify(path)}, {
            method: ${JSON.stringify(body === undefined ? "GET" : "POST")},
            headers: {
                "X-Pocket": "1",
                ${body === undefined ? "" : '"Content-Type": "application/json",'}
            },
            ${body === undefined ? "" : `body: ${JSON.stringify(JSON.stringify(body))},`}
        });
        const data = await res.json().catch(() => null);
        return JSON.stringify({ ok: res.ok, status: res.status, data });`,
    );

    assert.equal(
        res.ok,
        true,
        `Expected ${path} to succeed, got ${res.status}: ${JSON.stringify(res.data)}`,
    );

    return res.data;
}

async function scrollAndClick(page: BrowserPage, selector: string): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
            ),
        `element present for click: ${selector}`,
        10_000,
    );
    const ok = await inPage<boolean>(
        page,
        `const el = document.querySelector(${JSON.stringify(selector)});
         if (!el) return JSON.stringify(false);
         el.scrollIntoView({ block: "center", inline: "nearest" });
         el.click();
         return JSON.stringify(true);`,
    );

    assert.equal(ok, true, `Element not found for click: ${selector}`);
}

async function openMachinesViaMenu(page: BrowserPage): Promise<void> {
    await page.click({ selector: '[aria-label="Menu"]' });
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify([...document.querySelectorAll("button")].some((b) => b.textContent.includes("Machines")))`,
            ),
        "Machines menu row",
        10_000,
    );
    await page.evaluate(`
        const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Machines"));
        btn.click();
    `);
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector('[data-part="peers-section"]') !== null)`,
            ),
        "Machines sheet Peers section",
        10_000,
    );
}

async function clickButtonIn(
    page: BrowserPage,
    rootSelector: string,
    exactLabel: string,
): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `const host = document.querySelector(${JSON.stringify(rootSelector)});
                 if (!host) return JSON.stringify(false);
                 return JSON.stringify([...host.querySelectorAll("button")].some((b) => b.textContent.trim() === ${JSON.stringify(exactLabel)} && !b.disabled));`,
            ),
        `button "${exactLabel}" in ${rootSelector}`,
        15_000,
    );
    await page.evaluate(`
        const host = document.querySelector(${JSON.stringify(rootSelector)});
        const btn = [...host.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(exactLabel)} && !b.disabled);
        btn.click();
    `);
}

before(async () => {
    if (skipReason !== false) {
        return;
    }

    runBStarted = new Promise<void>((resolve) => {
        runBStartedResolve = resolve;
    });
    const runGate = new Promise<void>((resolve) => {
        releaseRunB = resolve;
    });

    nodeA = await startNode("a", () => fauxAssistantMessage(fauxText("Local reply on A.")));
    nodeB = await startNode("b", async (_context, options) => {
        runBStartedResolve?.();

        await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) {
                resolve();

                return;
            }

            const onAbort = () => resolve();

            options?.signal?.addEventListener("abort", onAbort, { once: true });
            void runGate.then(() => {
                options?.signal?.removeEventListener("abort", onAbort);
                resolve();
            });
        });

        return fauxAssistantMessage(fauxText("Peer-origin run completed on B."));
    });

    const localSession = await nodeA.app.commands.createSession(owner(nodeA.app), {
        cwd: nodeA.cwd,
        title: "Local A Session",
    });

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "peer-reports-ui-browser-")),
        load: async () => undefined,
        save: () => {},
    });
    pageA = await browsers.open(1);
    pageB = await browsers.open(2);
    await pageA.setViewport(DESKTOP);
    await pageB.setViewport(DESKTOP);

    await pageA.navigate(
        `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent(`/s/${localSession.id}`)}`,
    );
    await pageB.navigate(
        `${nodeB.base}/login?token=${encodeURIComponent(nodeB.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
    );

    await until(
        async () =>
            await inPage<boolean>(
                pageA!,
                `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
            ),
        "pageA Menu loaded",
        20_000,
    );
    await until(
        async () =>
            await inPage<boolean>(
                pageB!,
                `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
            ),
        "pageB Menu loaded",
        20_000,
    );

    await pageA.evaluate(`
        window.__peerUiErrors = [];
        window.__peerForeignFetches = [];
        window.addEventListener("error", (e) => window.__peerUiErrors.push(String(e.message || e.error)));
        window.addEventListener("unhandledrejection", (e) => window.__peerUiErrors.push(String(e.reason)));
        const origFetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
            const url = typeof input === "string" ? input : input?.url ?? "";
            try {
                const resolved = new URL(url, location.origin);
                if (resolved.origin !== location.origin) {
                    window.__peerForeignFetches.push(resolved.href);
                }
            } catch {}
            return origFetch(input, init);
        };
    `);
});

after(async () => {
    releaseRunB?.();
    await browsers?.closeAll({ final: true });

    if (nodeA) {
        nodeA.server.closeAllConnections();
        nodeA.server.close();
        await nodeA.app.close();
    }

    if (nodeB) {
        nodeB.server.closeAllConnections();
        nodeB.server.close();
        await nodeB.app.close();
    }

    cleanUp();
});

test(
    "one-way opt-in peer status reports UI: offline local opt-in on A, B send setup, reported status distinct from live control, local disable, and guest isolation",
    { skip: skipReason, timeout: 90_000 },
    async () => {
        const a = nodeA!;
        const b = nodeB!;
        const pA = pageA!;
        const pB = pageB!;

        // 1. Pair A -> B legitimately via owner APIs, confirm on B, and probe on A.
        await ownerApi(pA, "/api/peers/enable", {});
        await ownerApi(pB, "/api/peers/enable", {});
        await ownerApi(pB, "/api/peers/folders", { folders: { Repo: b.cwd } });

        const offer = await ownerApi<{ pairingString: string }>(pB, "/api/peers/offers", {
            endpoint: b.base,
            allowTlsTerminatingTunnel: false,
            ceiling: {
                scopes: ["list", "read", "start", "message", "stop"],
                reach: "own",
                folders: ["Repo"],
                models: ["faux/faux-1"],
                maxSpendUsd: null,
                maxRunningSessions: 4,
                maxStartsPerHour: 20,
                maxMessagesPerHour: 120,
                allowAgents: false,
            },
            folderBindings: { Repo: b.cwd },
            ttlMs: 5 * 60_000,
        });
        const paired = await ownerApi<{ link: { linkId: string } }>(
            pA,
            "/api/peers/outgoing/pair",
            {
                pairingString: offer.pairingString,
                allowTlsTerminatingTunnel: false,
            },
        );
        const linkId = paired.link.linkId;
        const bOverview = await ownerApi<{
            pendingConfirmations: { linkId: string; callerFingerprint: string }[];
        }>(pB, "/api/peers");
        const pending = bOverview.pendingConfirmations.find((item) => item.linkId === linkId);

        assert.ok(pending !== undefined, "B must have pending confirmation for A");
        await ownerApi(pB, `/api/peers/pending/${encodeURIComponent(linkId)}/confirm`, {
            fingerprint: pending.callerFingerprint,
        });

        const probe = await ownerApi<{ ok: boolean }>(
            pA,
            `/api/peers/outgoing/${encodeURIComponent(linkId)}/probe`,
            {},
        );

        assert.equal(probe.ok, true, "Initial probe from A to B must succeed");

        // 2. Start an eligible peer-origin run on B (held by runGate), then block A -> B reachability!
        const started = await ownerApi<{ sessionId: number }>(
            pA,
            `/api/peers/outgoing/${encodeURIComponent(linkId)}/sessions`,
            {
                operationKey: `${Date.now()}.report-ui-run-0001`,
                folder: "Repo",
                model: "faux/faux-1",
                message: "Run peer-origin task for status report test",
                title: "Peer Report Run",
                worktree: false,
            },
        );
        const peerSessionId = started.sessionId;

        await runBStarted;

        // Block A -> B inbound peer traffic while B remains able to dial A outbound.
        b.blockPeerInbound = true;

        // Force A's peer list refresh so A observes B as unreachable.
        await pA.evaluate(`
            const mod = await import("/peers-store.js");
            void mod.refreshPeerSessions({ force: true });
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `const group = document.querySelector(${JSON.stringify(`[data-peer-group="${linkId}"]`)});
                     return JSON.stringify(Boolean(group && !group.textContent.includes("Ready")));`,
                ),
            "A peer list shows B unreachable",
            15_000,
        );

        // 3. On A: open Machines sheet while B is unreachable, verify receive defaults off,
        //    enable "Receive status reports" locally, and assert ZERO A -> B requests occurred!
        await openMachinesViaMenu(pA);
        await scrollAndClick(pA, `[data-peer-details-toggle="${linkId}"]`);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `const toggle = document.querySelector(${JSON.stringify(`[data-peer-receive-reports-toggle="${linkId}"]`)});
                     return JSON.stringify(Boolean(toggle && toggle.checked === false));`,
                ),
            "Receive status reports toggle defaults off on A",
            10_000,
        );

        const reportedBeforeOptIn = await inPage<boolean>(
            pA,
            `return JSON.stringify(document.querySelector(${JSON.stringify(`[data-peer-reported-status="${linkId}"]`)}) !== null)`,
        );

        assert.equal(
            reportedBeforeOptIn,
            false,
            "Reported status box must stay hidden when receive opt-in is off",
        );

        const inboundRequestsBeforeOptIn = b.peerInboundRequests.length;

        await scrollAndClick(pA, `[data-peer-receive-reports-toggle="${linkId}"]`);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `const box = document.querySelector(${JSON.stringify(`[data-peer-reported-status="${linkId}"]`)});
                     return JSON.stringify(Boolean(box && box.textContent.includes("Reported status (not live control)") && box.textContent.includes("Waiting for reports")));`,
                ),
            "A Machines sheet shows read-only waiting reported status box",
            10_000,
        );

        assert.equal(
            b.peerInboundRequests.length,
            inboundRequestsBeforeOptIn,
            "Enabling Receive status reports on A must NOT dial B",
        );

        const waitingBoxControls = await inPage<number>(
            pA,
            `const box = document.querySelector(${JSON.stringify(`[data-peer-reported-status="${linkId}"]`)});
             return JSON.stringify(box ? box.querySelectorAll("button, a, input, textarea, select").length : -1);`,
        );

        assert.equal(
            waitingBoxControls,
            0,
            "Reported status box must contain zero live control buttons or links",
        );

        // 4. On B: open Machines sheet, check TLS tunnel warning dynamically, then enable
        //    "Send status reports" pointing to A's loopback endpoint.
        await openMachinesViaMenu(pB);
        await scrollAndClick(pB, `[data-incoming-details-toggle="${linkId}"]`);
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector(${JSON.stringify(`[data-peer-send-reports-endpoint="${linkId}"]`)}) !== null)`,
                ),
            "B Machines sheet shows Send status reports endpoint input",
            10_000,
        );

        await pB.evaluate(`
            const input = document.querySelector(${JSON.stringify(`[data-peer-send-reports-endpoint="${linkId}"]`)});
            input.value = "https://home-a.trycloudflare.com";
            input.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `const section = document.querySelector(${JSON.stringify(`[data-peer-send-reports="${linkId}"]`)});
                     return JSON.stringify(Boolean(section && section.textContent.includes("terminates TLS at a third party")));`,
                ),
            "TLS-terminating tunnel warning on B Send status reports form",
            5_000,
        );

        await pB.evaluate(`
            const input = document.querySelector(${JSON.stringify(`[data-peer-send-reports-endpoint="${linkId}"]`)});
            input.value = ${JSON.stringify(a.base)};
            input.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await scrollAndClick(pB, `[data-peer-send-reports-enable="${linkId}"]`);
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `const section = document.querySelector(${JSON.stringify(`[data-peer-send-reports="${linkId}"]`)});
                     const disableBtn = document.querySelector(${JSON.stringify(`[data-peer-send-reports-disable="${linkId}"]`)});
                     return JSON.stringify(Boolean(section && disableBtn && section.textContent.includes("Identity verified")));`,
                ),
            "B Send status reports enabled and receiver identity verified",
            15_000,
        );

        // 5. Release the peer-origin run on B so it completes and B delivers the signed report to A!
        releaseRunB?.();

        await pA.evaluate(`
            const adv = document.querySelector('[data-peer-machines-advanced="true"]');
            if (adv && !adv.open) adv.open = true;
        `);

        let lastRefreshAt = 0;

        await until(
            async () => {
                const now = Date.now();

                if (now - lastRefreshAt >= 250) {
                    lastRefreshAt = now;
                    await clickButtonIn(pA, ".machines-sheet", "Refresh");
                }

                return await inPage<boolean>(
                    pA,
                    `const box = document.querySelector(${JSON.stringify(`[data-peer-reported-status="${linkId}"]`)});
                     const row = document.querySelector(${JSON.stringify(`[data-peer-reported-session="${peerSessionId}"]`)});
                     return JSON.stringify(Boolean(
                         box &&
                         row &&
                         box.textContent.includes("Reported status (not live control)") &&
                         box.textContent.includes("Done") &&
                         row.textContent.includes("Session #" + ${JSON.stringify(String(peerSessionId))})
                     ));`,
                );
            },
            "A Machines sheet displays delivered Done reported status and session row",
            20_000,
        );

        const deliveredBoxControls = await inPage<number>(
            pA,
            `const box = document.querySelector(${JSON.stringify(`[data-peer-reported-status="${linkId}"]`)});
             return JSON.stringify(box ? box.querySelectorAll("button, a, input, textarea, select").length : -1);`,
        );

        assert.equal(
            deliveredBoxControls,
            0,
            "Delivered reported status box must never include live control actions",
        );

        // 6. Close Machines sheet and verify A's unreachable peer-list fallback strip displays
        //    the clearly labeled read-only reported status!
        await pA.evaluate(`(await import("/store.js")).closeSheet()`);
        await pA.evaluate(`
            const mod = await import("/peers-store.js");
            void mod.refreshPeerSessions({ force: true });
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `const strip = document.querySelector(${JSON.stringify(`[data-peer-list-reported="${linkId}"]`)});
                     return JSON.stringify(Boolean(
                         strip &&
                         strip.textContent.includes("Reported status (not live control)") &&
                         strip.textContent.includes("Done") &&
                         strip.textContent.includes("Session #" + ${JSON.stringify(String(peerSessionId))})
                     ));`,
                ),
            "A peer list shows read-only reported status strip while B is unreachable",
            15_000,
        );

        const peerListStripControls = await inPage<number>(
            pA,
            `const strip = document.querySelector(${JSON.stringify(`[data-peer-list-reported="${linkId}"]`)});
             return JSON.stringify(strip ? strip.querySelectorAll("button, a, input, textarea, select").length : -1);`,
        );

        assert.equal(
            peerListStripControls,
            0,
            "Peer list reported status strip must contain zero live control buttons",
        );

        // 7. Disabling "Receive status reports" on A immediately hides reported status.
        await openMachinesViaMenu(pA);
        await scrollAndClick(pA, `[data-peer-details-toggle="${linkId}"]`);
        await scrollAndClick(pA, `[data-peer-receive-reports-toggle="${linkId}"]`);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `const toggle = document.querySelector(${JSON.stringify(`[data-peer-receive-reports-toggle="${linkId}"]`)});
                     const box = document.querySelector(${JSON.stringify(`[data-peer-reported-status="${linkId}"]`)});
                     return JSON.stringify(Boolean(toggle && toggle.checked === false && box === null));`,
                ),
            "Disabling Receive status reports immediately hides reported status on A",
            10_000,
        );

        await pA.evaluate(`(await import("/store.js")).closeSheet()`);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector(${JSON.stringify(`[data-peer-list-reported="${linkId}"]`)}) === null)`,
                ),
            "Peer list reported status strip hidden after disabling receive",
            10_000,
        );

        // 8. Verify zero foreign-origin fetches and zero unexpected page errors on A.
        const singleOriginCheck = await inPage<{ foreign: string[]; errors: string[] }>(
            pA,
            `return JSON.stringify({ foreign: window.__peerForeignFetches ?? [], errors: window.__peerUiErrors ?? [] })`,
        );

        assert.deepEqual(singleOriginCheck.foreign, [], "Browser must stay strictly single-origin");
        assert.deepEqual(singleOriginCheck.errors, [], "No unexpected page errors on A");

        // 9. Guest isolation on A: no Machines menu, no report controls/status, and 403 on reports API.
        const guest = a.app.config.addUser("Guest Report Checker", "guest");
        const pageGuest = await browsers!.open(3);

        await pageGuest.setViewport(DESKTOP);
        await pageGuest.navigate(
            `${a.base}/login?token=${encodeURIComponent(guest.token)}&next=${encodeURIComponent("/")}`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    pageGuest,
                    `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                ),
            "guest app loaded",
            15_000,
        );
        await pageGuest.click({ selector: '[aria-label="Menu"]' });
        await until(
            async () =>
                await inPage<boolean>(
                    pageGuest,
                    `return JSON.stringify(document.querySelector(".nav-menu") !== null)`,
                ),
            "guest menu opened",
            10_000,
        );

        const guestCheck = await inPage<{
            hasMachinesMenu: boolean;
            hasReportControls: boolean;
            hasReportedStatus: boolean;
            getStatus: number;
            postStatus: number;
        }>(
            pageGuest,
            `const hasMachinesMenu = [...document.querySelectorAll(".nav-menu button")].some((b) => b.textContent.includes("Machines"));
             const hasReportControls = document.querySelector("[data-peer-receive-reports-toggle], [data-peer-send-reports]") !== null;
             const hasReportedStatus = document.querySelector("[data-peer-reported-status], [data-peer-list-reported]") !== null;
             const getRes = await fetch(${JSON.stringify(`/api/peers/outgoing/${encodeURIComponent(linkId)}/reports`)}, {
                 headers: { "X-Pocket": "1" },
             });
             const postRes = await fetch(${JSON.stringify(`/api/peers/outgoing/${encodeURIComponent(linkId)}/reports`)}, {
                 method: "POST",
                 headers: { "Content-Type": "application/json", "X-Pocket": "1" },
                 body: JSON.stringify({ enabled: true }),
             });
             return JSON.stringify({
                 hasMachinesMenu,
                 hasReportControls,
                 hasReportedStatus,
                 getStatus: getRes.status,
                 postStatus: postRes.status,
             });`,
        );

        assert.equal(guestCheck.hasMachinesMenu, false, "Guest must NOT see Machines menu");
        assert.equal(guestCheck.hasReportControls, false, "Guest must NOT see report controls");
        assert.equal(guestCheck.hasReportedStatus, false, "Guest must NOT see reported status");
        assert.equal(
            guestCheck.getStatus,
            403,
            "Guest GET /api/peers/outgoing/:linkId/reports must answer 403",
        );
        assert.equal(
            guestCheck.postStatus,
            403,
            "Guest POST /api/peers/outgoing/:linkId/reports must answer 403",
        );
    },
);
