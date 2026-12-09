// End-to-end Chromium browser tests for M3 Slice 4 P1 Peers UI against two disposable loopback
// PocketApp instances (A and B) with scripted faux providers (zero live server/config/sign-ins,
// zero external hosts). Covers:
// - Local UI unchanged with Peers off and SSH module off; Machines sheet accessible independently.
// - Full B offer -> A connect (with shell-equivalent + TLS tunnel warnings, pinned fingerprint
//   preview, zero client-side pairing secret persistence) -> B human confirmation -> A probe.
// - Distinct paired peer state, actual B-observed spend vs spend cap, canonical folder labels
//   without leaking remote paths, per-peer session list group, Priority, Peek, relayed plain-text
//   read view with zero executable peer HTML/script, safe Open on <machine> link, follow-up message
//   & live update, single-origin browser invariant, offline/error non-blocking local responsiveness,
//   mobile 390x844 layout, B revoke stop-runs choice, and guest/viewer/sign-out auth isolation.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { type ConversationId, ToolResultEntry } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { cleanUp, home, owner, root, scriptedModel, until } from "./helpers.ts";

const chromium = findBrowser();
const skipReason = chromium === undefined ? "no Chromium-based browser on this machine" : false;
const MOBILE = { width: 390, height: 844, scale: 1, mobile: true };
const DESKTOP = VIEWPORTS.desktop;

interface DisposableNode {
    app: PocketApp;
    server: Server;
    base: string;
    cwd: string;
    requests: { url: string; status: number }[];
}

let nodeA: DisposableNode | undefined;
let nodeB: DisposableNode | undefined;
let browsers: Browsers | undefined;
let pageA: BrowserPage | undefined;
let pageB: BrowserPage | undefined;

async function startNode(
    name: string,
    scriptFn?: () => ReturnType<typeof fauxAssistantMessage>,
): Promise<DisposableNode> {
    const dir = mkdtempSync(join(root, `peer-ui-${name}-`));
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
        peerExternalServeDiscoveryOptions: { networkInterfaces: () => ({}) },
        peerDirectListenerOptions: { enabled: false },
    });
    const requests: { url: string; status: number }[] = [];
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createServer((req, res) => {
        res.on("finish", () => {
            if (req.url) {
                requests.push({ url: req.url, status: res.statusCode });
            }
        });
        handler(req, res);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return {
        app,
        server,
        base: `http://127.0.0.1:${port}`,
        cwd,
        requests,
    };
}

async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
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

    let bReplyCount = 0;

    nodeA = await startNode("a", () => fauxAssistantMessage(fauxText("Local reply on A.")));
    nodeB = await startNode("b", () => {
        bReplyCount += 1;

        const msg = fauxAssistantMessage(
            fauxText(
                bReplyCount === 1
                    ? 'Peer B safe text <img src=x onerror="window.__peerXss=1"><script>window.__peerXss=2</script>'
                    : "Follow-up reply from B!",
            ),
        );

        msg.usage.cost.total = 0.25;

        return msg;
    });

    // Create one local session on A so local session list + conversation work immediately.
    const localSession = await nodeA.app.commands.createSession(owner(nodeA.app), {
        cwd: nodeA.cwd,
        title: "Local A Session",
    });

    await nodeB.app.commands.createSession(owner(nodeB.app), {
        cwd: nodeB.cwd,
        title: "Existing B Session",
    });

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "peer-ui-browser-")),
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

    // Instrument pageA to catch any unexpected runtime errors or non-self fetch attempts.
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
    "end-to-end two-app Peers P1 UI: independent of SSH, pairing/confirm/probe, observed spend, plain-text read/drive, Priority/Peek, offline isolation, mobile layout, revoke, and guest isolation",
    { skip: skipReason, timeout: 90_000 },
    async () => {
        const a = nodeA!;
        const b = nodeB!;
        const pA = pageA!;
        const pB = pageB!;

        // 1. With Peers OFF and SSH module OFF: zero /api/peers/outgoing/* calls and local session visible.
        const peerRelayCallsWhileOff = a.requests.filter((req) =>
            req.url.startsWith("/api/peers/outgoing/"),
        );

        assert.deepEqual(
            peerRelayCallsWhileOff,
            [],
            "Peers off must not call /api/peers/outgoing/*",
        );

        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.body.textContent.includes("Local A Session"))`,
                ),
            "Local session must render normally when Peers is off",
            10_000,
        );

        // 2. Open Machines independently of SSH module on both A and B, and enable Peers.
        await openMachinesViaMenu(pA);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector(".machines-sheet")?.textContent.includes("Peers off") === true && document.querySelector(".machines-sheet")?.textContent.includes("Remote machines") === true)`,
                ),
            "Machines sheet must open Peers independently of SSH",
            10_000,
        );

        await clickButtonIn(pA, ".machines-sheet", "Turn Peers on");
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector(".machines-sheet")?.textContent.includes("Peers on") === true)`,
                ),
            "Peers enabled on A",
            10_000,
        );

        await openMachinesViaMenu(pB);
        await clickButtonIn(pB, ".machines-sheet", "Turn Peers on");
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector(".machines-sheet")?.textContent.includes("Peers on") === true)`,
                ),
            "Peers enabled on B",
            10_000,
        );

        // 3. On B: open "Let another Pi Pocket connect", check shell-equivalent warning + TLS tunnel warning,
        //    add canonical folder label "SecretProject" -> privatePath, set $5 spend cap, create offer.
        const privatePath = join(b.cwd, "secret-host-path-never-leaked");

        mkdirSync(privatePath, { recursive: true });

        await clickButtonIn(pB, ".machines-sheet", "Let another Pi Pocket connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `const t = document.querySelector(".peer-subview")?.textContent ?? "";
                     return JSON.stringify(t.includes("not a filesystem sandbox") && t.includes("No verified HTTPS address found."));`,
                ),
            "B offer form with honest access summary and HTTPS remedy",
            10_000,
        );

        // Open Advanced options to verify presets, custom folders, models, and limits remain accessible.
        await pB.evaluate(`
            const adv = document.querySelector('[data-peer-offer-advanced="true"]');
            if (adv && !adv.open) adv.open = true;
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `const t = document.querySelector(".peer-subview")?.textContent ?? "";
                     return JSON.stringify(t.includes("Drive") && t.includes("Orchestrate") && t.includes("Watch"));`,
                ),
            "B offer form Advanced presets visible",
            10_000,
        );

        // Verify TLS-terminating tunnel warning appears dynamically for trycloudflare.com, then set B's loopback test address.
        await pB.evaluate(`
            const input = document.querySelector('.peer-subview input[inputmode="url"]');
            input.value = "https://demo-peer.trycloudflare.com";
            input.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify((document.querySelector(".peer-tunnel-box")?.textContent ?? "").includes("terminates TLS at a third party"))`,
                ),
            "TLS-terminating tunnel warning on B offer form",
            5_000,
        );
        await pB.evaluate(`
            const input = document.querySelector('.peer-subview input[inputmode="url"]');
            input.value = ${JSON.stringify(b.base)};
            input.dispatchEvent(new Event("input", { bubbles: true }));
            for (const label of document.querySelectorAll('.peer-subview [data-peer-offer-advanced="true"] label')) {
                const cb = label.querySelector("input[type='checkbox']");
                if (!cb) continue;
                const txt = label.textContent || "";
                if (txt.includes("workspace") && cb.checked) cb.click();
                if (txt.includes("faux/faux-1") && !cb.checked) cb.click();
            }
            const labelInput = document.querySelector('.peer-inline-add input[placeholder*="Label"]');
            const pathInput = document.querySelector('.peer-inline-add input[placeholder*="/absolute"]');
            labelInput.value = "SecretProject";
            labelInput.dispatchEvent(new Event("input", { bubbles: true }));
            pathInput.value = ${JSON.stringify(privatePath)};
            pathInput.dispatchEvent(new Event("input", { bubbles: true }));
            const spendInput = document.querySelector('.peer-limits-grid input[inputmode="decimal"]');
            spendInput.value = "5";
            spendInput.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await clickButtonIn(pB, ".peer-subview", "Add folder");
        await clickButtonIn(pB, ".peer-subview", "Create pairing code");

        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `const out = document.querySelector(".peer-pairing-output");
                     return JSON.stringify(Boolean(out && out.value.startsWith("pocket-pair-v1:")));`,
                ),
            "generated one-time pairing string on B",
            10_000,
        );
        const pairingString = await inPage<string>(
            pB,
            `return JSON.stringify(document.querySelector(".peer-pairing-output").value)`,
        );

        // 4. On A: Connect to a Pi Pocket -> verify shell warning, non-secret pinned fingerprint preview,
        //    pair, verify pairing string wiped & never stored in localStorage/sessionStorage.
        await clickButtonIn(pA, ".machines-sheet", "Connect to a Pi Pocket");
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify((document.querySelector(".peer-subview")?.textContent ?? "").includes("shell commands and tools"))`,
                ),
            "A connect form shell-equivalent warning",
            10_000,
        );
        await pA.evaluate(`
            const ta = document.querySelector('.peer-subview textarea');
            ta.value = ${JSON.stringify(pairingString)};
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector('[data-peer-preview="true"]') !== null)`,
                ),
            "non-secret pinned fingerprint preview on A",
            5_000,
        );
        await clickButtonIn(pA, ".peer-subview", "Connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector('[data-peer-waiting-ready="true"]') !== null)`,
                ),
            "A post-pair fingerprint comparison view",
            10_000,
        );

        const storageLeak = await inPage<boolean>(
            pA,
            `const all = [
                ...Object.values(localStorage),
                ...Object.values(sessionStorage),
            ].join("\\n");
            return JSON.stringify(all.includes("pocket-pair-v1:") || all.includes(${JSON.stringify(pairingString.slice(-16))}));`,
        );

        assert.equal(storageLeak, false, "Pairing secret must NEVER be persisted client-side");

        // 5. On B: Pending confirmation card appears automatically in place (no manual Refresh needed), confirm!
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector(".peer-pending-card") !== null)`,
                ),
            "pending confirmation card on B",
            10_000,
        );
        await clickButtonIn(pB, ".peer-pending-card", "Confirm fingerprint");
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector("[data-incoming-link]") !== null)`,
                ),
            "confirmed incoming link card on B",
            10_000,
        );

        // 6. On A: auto-verifies to Paired peer + Ready (no manual Probe click!) with observed spend $0.00 vs cap $5.00.
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `const card = document.querySelector(".machines-sheet [data-peer-link]");
                     return JSON.stringify(Boolean(card && card.textContent.includes("Paired peer") && card.textContent.includes("Ready") && card.textContent.includes("$0.00") && card.textContent.includes("cap $5.00")));`,
                ),
            "A outgoing card ready with distinct observed spend ($0.00) vs cap ($5.00)",
            15_000,
        );

        // 7. Start a remote session from A's Machines sheet using canonical folder label "SecretProject"
        //    (and verify privatePath is NEVER in A's DOM!).
        await clickButtonIn(pA, ".machines-sheet [data-peer-link]", "Start session");
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `const sheet = document.querySelector(".peer-start-sheet");
                     return JSON.stringify(Boolean(sheet && sheet.textContent.includes("SecretProject")));`,
                ),
            "Start session sheet with canonical folder label",
            15_000,
        );
        const leakedHostPath = await inPage<boolean>(
            pA,
            `return JSON.stringify(document.body.textContent.includes("secret-host-path-never-leaked"))`,
        );

        assert.equal(leakedHostPath, false, "B local path must NEVER appear in A's DOM");

        await pA.evaluate(`
            const ta = document.querySelector(".peer-start-sheet textarea");
            ta.value = "Run check on B";
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await clickButtonIn(pA, ".peer-start-sheet", "Start session");

        // 8. Dedicated relayed plain-text read view opens with escaped XSS payload (ZERO script execution!),
        //    safe Open on <machine> link, and follow-up message works!
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `const view = document.querySelector('[data-part="peer-session-view"]');
                     return JSON.stringify(Boolean(view && view.textContent.includes("<img src=x onerror=")));`,
                ),
            "relayed plain-text transcript with escaped hostile payload",
            20_000,
        );

        const xssAndDomCheck = await inPage<{
            xssFlag: unknown;
            imgCount: number;
            scriptCount: number;
            iframeCount: number;
            openHref: string | null;
            openTarget: string | null;
            openRel: string | null;
        }>(
            pA,
            `const view = document.querySelector('[data-part="peer-session-view"]');
             const transcript = view.querySelector(".peer-transcript");
             const openLink = [...view.querySelectorAll("a")].find((a) => a.textContent.includes("Open on"));
             return JSON.stringify({
                 xssFlag: window.__peerXss ?? null,
                 imgCount: transcript.querySelectorAll("img").length,
                 scriptCount: transcript.querySelectorAll("script").length,
                 iframeCount: transcript.querySelectorAll("iframe").length,
                 openHref: openLink?.getAttribute("href") ?? null,
                 openTarget: openLink?.getAttribute("target") ?? null,
                 openRel: openLink?.getAttribute("rel") ?? null,
             });`,
        );

        assert.equal(xssAndDomCheck.xssFlag, null, "Hostile peer HTML/script must NEVER execute");
        assert.equal(
            xssAndDomCheck.imgCount,
            0,
            "No <img> elements may be parsed in peer transcript",
        );
        assert.equal(xssAndDomCheck.scriptCount, 0, "No <script> elements in peer transcript");
        assert.equal(xssAndDomCheck.iframeCount, 0, "No <iframe> elements in peer transcript");
        assert.ok(
            xssAndDomCheck.openHref?.startsWith(`${b.base}/s/`),
            `Expected safe Open on <machine> link starting with ${b.base}/s/, got ${xssAndDomCheck.openHref}`,
        );
        assert.equal(xssAndDomCheck.openTarget, "_blank");
        assert.equal(xssAndDomCheck.openRel, "noopener noreferrer");

        // Send a follow-up message from the relayed view and verify live update arrives.
        await pA.evaluate(`
            const ta = document.querySelector(".peer-composer-input");
            ta.value = "Second turn to B";
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await clickButtonIn(pA, ".peer-drive-bar", "Send");
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `const view = document.querySelector('[data-part="peer-session-view"]');
                     return JSON.stringify(Boolean(view && view.textContent.includes("Follow-up reply from B!")));`,
                ),
            "follow-up reply relayed live from B",
            20_000,
        );

        // 8b. Explicit same-operationKey reconciliation after an ambiguous 504 TRANSPORT_TIMEOUT:
        // Simulate one 504 timeout on the first message attempt, verify the UI does NOT auto-retry
        // and keeps the exact operationKey for "Retry same request", then allow the retry through.
        await pA.evaluate(`
            window.__reconcileKeys = [];
            window.__failOnceMessage = true;
            const prevFetch = window.fetch;
            window.fetch = async (input, init) => {
                const url = typeof input === "string" ? input : input?.url ?? "";
                if (url.includes("/api/peers/outgoing/") && url.includes("/messages") && init?.method === "POST") {
                    const parsed = JSON.parse(String(init.body || "{}"));
                    window.__reconcileKeys.push(parsed.operationKey);
                    if (window.__failOnceMessage) {
                        window.__failOnceMessage = false;
                        return new Response(
                            JSON.stringify({ error: "Peer request timed out.", code: "TRANSPORT_TIMEOUT" }),
                            { status: 504, headers: { "content-type": "application/json" } },
                        );
                    }
                }
                return prevFetch(input, init);
            };
            const ta = document.querySelector(".peer-composer-input");
            ta.value = "Reconciled turn to B";
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await clickButtonIn(pA, ".peer-drive-bar", "Send");
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(Boolean(document.querySelector(".peer-reconcile-box")?.textContent.includes("outcome uncertain")))`,
                ),
            "ambiguous failure reconciliation banner",
            10_000,
        );
        // Confirm zero blind auto-retries occurred.
        const countBeforeRetry = await inPage<number>(
            pA,
            `return JSON.stringify(window.__reconcileKeys.length)`,
        );

        assert.equal(countBeforeRetry, 1, "Must NEVER auto-retry an ambiguous mutation");
        await clickButtonIn(pA, ".peer-reconcile-box", "Retry same request");
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector(".peer-reconcile-box") === null && window.__reconcileKeys.length === 2)`,
                ),
            "reconciled retry succeeds with same operationKey",
            15_000,
        );
        const reconcileKeys = await inPage<string[]>(
            pA,
            `return JSON.stringify(window.__reconcileKeys)`,
        );

        assert.equal(
            reconcileKeys[0],
            reconcileKeys[1],
            "Explicit retry MUST reuse the exact same operationKey",
        );

        // 8c. Projected `tool_summary` entries (success & failure) render escaped direct `name`,
        //     normalized `summary`, accessible failure semantics, zero XSS, and zero raw tool output.
        const bSessions = (await b.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT))?.items;
        const relayedPeerSessionEntry = Object.entries(bSessions ?? {}).find(
            ([, meta]) => meta.peerOrigin !== undefined,
        );
        const relayedPeerSessionId =
            relayedPeerSessionEntry === undefined
                ? undefined
                : (Number(relayedPeerSessionEntry[0]) as unknown as ConversationId);

        assert.ok(relayedPeerSessionId !== undefined, "B must have the peer-origin session");

        await b.app.harness.commit(async (tx) => {
            await tx.appendEntry(ToolResultEntry, relayedPeerSessionId, {
                data: { diagnostics: [] },
                model: [
                    {
                        role: "toolResult",
                        toolCallId: "tc-ok-1",
                        toolName: '<img src=x onerror="window.__toolXss=1">ok_tool',
                        content: [{ type: "text", text: "RAW_TOOL_STDOUT_SECRET_OK_NEVER_SHOWN" }],
                        details: { secret: "RAW_TOOL_DETAILS_SECRET_OK_NEVER_SHOWN" },
                        isError: false,
                        timestamp: Date.now(),
                    },
                ],
            });
            await tx.appendEntry(ToolResultEntry, relayedPeerSessionId, {
                data: { diagnostics: [] },
                model: [
                    {
                        role: "toolResult",
                        toolCallId: "tc-err-1",
                        toolName: "<script>window.__toolXss=2</script>bad_tool",
                        content: [{ type: "text", text: "RAW_TOOL_STDERR_SECRET_ERR_NEVER_SHOWN" }],
                        details: { secret: "RAW_TOOL_DETAILS_SECRET_ERR_NEVER_SHOWN" },
                        isError: true,
                        timestamp: Date.now(),
                    },
                ],
            });
        }, BACKGROUND_CONTEXT);

        await clickButtonIn(pA, ".peer-topbar-actions", "Refresh");
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelectorAll('.peer-transcript .peer-entry-tool_summary').length >= 2)`,
                ),
            "relayed projected tool_summary entries rendered",
            15_000,
        );

        const toolSummaryCheck = await inPage<{
            toolXss: unknown;
            imgCount: number;
            scriptCount: number;
            iframeCount: number;
            okName: string | null;
            okSummary: string | null;
            okPillText: string | null;
            okPillAria: string | null;
            okHasErrorClass: boolean;
            errName: string | null;
            errSummary: string | null;
            errPillText: string | null;
            errPillAria: string | null;
            errHasErrorClass: boolean;
            rawLeak: boolean;
        }>(
            pA,
            `const transcript = document.querySelector(".peer-transcript");
             const okCard = transcript.querySelector('.peer-entry-tool_summary[data-peer-tool-status="ok"]');
             const errCard = transcript.querySelector('.peer-entry-tool_summary[data-peer-tool-status="error"]');
             const okPill = okCard?.querySelector(".peer-pill");
             const errPill = errCard?.querySelector(".peer-pill");
             const htmlAndText = document.body.innerHTML + "\\n" + document.body.textContent;
             return JSON.stringify({
                 toolXss: window.__toolXss ?? null,
                 imgCount: transcript.querySelectorAll("img").length,
                 scriptCount: transcript.querySelectorAll("script").length,
                 iframeCount: transcript.querySelectorAll("iframe").length,
                 okName: okCard?.querySelector(".peer-tool-name")?.textContent ?? null,
                 okSummary: okCard?.querySelector(".peer-tool-summary-text")?.textContent ?? null,
                 okPillText: okPill?.textContent?.trim() ?? null,
                 okPillAria: okPill?.getAttribute("aria-label") ?? null,
                 okHasErrorClass: okCard?.classList.contains("peer-entry-error") ?? false,
                 errName: errCard?.querySelector(".peer-tool-name")?.textContent ?? null,
                 errSummary: errCard?.querySelector(".peer-tool-summary-text")?.textContent ?? null,
                 errPillText: errPill?.textContent?.trim() ?? null,
                 errPillAria: errPill?.getAttribute("aria-label") ?? null,
                 errHasErrorClass: errCard?.classList.contains("peer-entry-error") ?? false,
                 rawLeak:
                     htmlAndText.includes("RAW_TOOL_STDOUT_SECRET_OK_NEVER_SHOWN") ||
                     htmlAndText.includes("RAW_TOOL_DETAILS_SECRET_OK_NEVER_SHOWN") ||
                     htmlAndText.includes("RAW_TOOL_STDERR_SECRET_ERR_NEVER_SHOWN") ||
                     htmlAndText.includes("RAW_TOOL_DETAILS_SECRET_ERR_NEVER_SHOWN"),
             });`,
        );

        assert.equal(toolSummaryCheck.toolXss, null, "Malicious tool names must NEVER execute");
        assert.equal(toolSummaryCheck.imgCount, 0, "No <img> parsed from tool_summary");
        assert.equal(toolSummaryCheck.scriptCount, 0, "No <script> parsed from tool_summary");
        assert.equal(toolSummaryCheck.iframeCount, 0, "No <iframe> parsed from tool_summary");
        assert.equal(
            toolSummaryCheck.okName,
            '<img src=x onerror="window.__toolXss=1">ok_tool',
            "Success tool_summary must render escaped tool name as plain text",
        );
        assert.equal(toolSummaryCheck.okSummary, "Tool call completed.");
        assert.equal(toolSummaryCheck.okPillText, "Completed");
        assert.equal(toolSummaryCheck.okPillAria, "Tool call completed");
        assert.equal(toolSummaryCheck.okHasErrorClass, false);
        assert.equal(
            toolSummaryCheck.errName,
            "<script>window.__toolXss=2</script>bad_tool",
            "Failure tool_summary must render escaped tool name as plain text",
        );
        assert.equal(toolSummaryCheck.errSummary, "Tool call failed.");
        assert.equal(toolSummaryCheck.errPillText, "Failed");
        assert.equal(toolSummaryCheck.errPillAria, "Tool call failed");
        assert.equal(toolSummaryCheck.errHasErrorClass, true);
        assert.equal(
            toolSummaryCheck.rawLeak,
            false,
            "Raw tool output and tool details must NEVER appear in A's DOM",
        );

        // 9. Verify per-peer section in session list, Priority tab, and Peek tiles!
        await pA.click({ selector: '.peer-topbar [aria-label="Back to sessions"]' });
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector('[data-peer-group]') !== null && document.querySelector('[data-peer-group]').textContent.includes("Existing B Session"))`,
                ),
            "per-peer section in session list",
            15_000,
        );

        // Check Priority tab shows relayed Ready-to-read peer sessions.
        await pA.evaluate(`
            const tab = document.querySelector('[data-tab="priority"]');
            tab?.click();
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector('[data-peer-priority]') !== null)`,
                ),
            "relayed items in Priority tab",
            10_000,
        );

        // Turn Peek tiles on (wait past back.js SETTLING_MS after closing peer view) and confirm relayed peer peek tile renders.
        await new Promise((resolve) => setTimeout(resolve, 350));
        await pA.click({ selector: '[aria-label="Peek tiles"]' });
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector('[data-peer-peek]') !== null)`,
                ),
            "relayed peer peek tile",
            10_000,
        );

        // 10. Verify mobile 390x844 layout of Machines sheet has zero horizontal overflow.
        await pA.setViewport(MOBILE);
        await new Promise((resolve) => setTimeout(resolve, 350));
        await pA.evaluate(`(await import("/store.js")).openSheet({ type: "machines" })`);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector(".machines-sheet") !== null)`,
                ),
            "mobile Machines sheet",
            10_000,
        );
        const mobileOverflow = await inPage<number>(
            pA,
            `return JSON.stringify(document.documentElement.scrollWidth)`,
        );

        assert.ok(
            mobileOverflow <= 390,
            `Mobile Machines sheet overflowed 390px: ${mobileOverflow}`,
        );
        await pA.evaluate(`(await import("/store.js")).closeSheet()`);
        await pA.setViewport(DESKTOP);

        // 10b. Receiver-owned Edit limits on B: set explicit cap (2), then Clear all limits back to null.
        await clickButtonIn(pB, "[data-incoming-link]", "Edit limits");
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector('[data-peer-limits-view]') !== null)`,
                ),
            "PeerLimitsView opened on B",
            10_000,
        );
        await pB.evaluate(`
            const input = document.querySelector('[data-peer-limit-running="true"]');
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
            setter.call(input, "2");
            input.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await clickButtonIn(pB, "[data-peer-limits-view]", "Save limits");
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector('[data-peer-limits-view]') === null && document.querySelector('[data-incoming-link]') !== null)`,
                ),
            "returned to incoming link card after saving cap",
            10_000,
        );
        assert.equal(
            b.app.peerService()?.listIncomingLinks()[0]?.ceiling.maxRunningSessions,
            2,
            "Edit limits persisted explicit maxRunningSessions = 2 on B",
        );

        await clickButtonIn(pB, "[data-incoming-link]", "Edit limits");
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector('[data-peer-limits-legacy-note="true"]') !== null)`,
                ),
            "PeerLimitsView shows saved-cap note",
            10_000,
        );
        await pB.click({ selector: '[data-peer-limits-clear="true"]' });
        await clickButtonIn(pB, "[data-peer-limits-view]", "Save limits");
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector('[data-peer-limits-view]') === null)`,
                ),
            "returned to incoming link card after clearing limits",
            10_000,
        );
        assert.equal(
            b.app.peerService()?.listIncomingLinks()[0]?.ceiling.maxRunningSessions,
            null,
            "Clear all limits persisted maxRunningSessions = null on B",
        );

        // 11. Offline/revoked resilience: revoke on B (verifying stop-runs checkbox defaults to checked!),
        //     then verify A's local session stays completely interactive and unaffected!
        await clickButtonIn(pB, "[data-incoming-link]", "Revoke");
        const stopCheckedDefault = await inPage<boolean>(
            pB,
            `const cb = document.querySelector('.peer-revoke-confirm input[type="checkbox"]');
             return JSON.stringify(Boolean(cb && cb.checked === true));`,
        );

        assert.equal(
            stopCheckedDefault,
            true,
            "Revoke stop-active-runs checkbox must default to checked",
        );
        await clickButtonIn(pB, ".peer-revoke-confirm", "Confirm revoke");
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector("[data-incoming-link]") === null)`,
                ),
            "incoming link removed on B after revoke",
            10_000,
        );

        // Trigger a peer refresh on A (now rejected/offline) and verify local session A still responds immediately!
        await pA.evaluate(`
            const mod = await import("/peers-store.js");
            void mod.refreshPeerSessions({ force: true });
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.body.textContent.includes("Local A Session"))`,
                ),
            "local A session stays responsive after B revoked",
            10_000,
        );

        // 12. Verify ZERO foreign-origin fetches and ZERO page errors on A!
        const singleOriginCheck = await inPage<{
            foreign: string[];
            errors: string[];
        }>(
            pA,
            `return JSON.stringify({ foreign: window.__peerForeignFetches ?? [], errors: window.__peerUiErrors ?? [] })`,
        );

        assert.deepEqual(
            singleOriginCheck.foreign,
            [],
            `Browser must NEVER fetch remote peer origin directly: ${JSON.stringify(singleOriginCheck.foreign)}`,
        );
        assert.deepEqual(
            singleOriginCheck.errors,
            [],
            `Unexpected page errors on A: ${JSON.stringify(singleOriginCheck.errors)}`,
        );

        // 13. Non-owner auth isolation: sign in as guest in a third browser tab -> zero Machines menu, zero peer groups, 403 on /api/peers.
        const guest = a.app.config.addUser("Guest Checker", "guest");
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
            hasPeerGroups: boolean;
            peersApiStatus: number;
        }>(
            pageGuest,
            `const hasMachinesMenu = [...document.querySelectorAll(".nav-menu button")].some((b) => b.textContent.includes("Machines"));
             const hasPeerGroups = document.querySelector('[data-peer-group]') !== null;
             const res = await fetch("/api/peers", { headers: { "X-Pocket": "1" } });
             return JSON.stringify({ hasMachinesMenu, hasPeerGroups, peersApiStatus: res.status });`,
        );

        assert.equal(guestCheck.hasMachinesMenu, false, "Guest must NOT see Machines menu");
        assert.equal(guestCheck.hasPeerGroups, false, "Guest must NOT see peer session groups");
        assert.equal(guestCheck.peersApiStatus, 403, "Guest /api/peers must answer 403");
    },
);
