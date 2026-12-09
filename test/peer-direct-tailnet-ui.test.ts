/**
 * Real headless Chromium Desktop (1440x900) & Phone (390x844) end-to-end tests for the
 * zero-preconfiguration same-tailnet direct peer transport (`tailnet-pin`) in Machines.
 *
 * Fixture disclosure:
 * - Controlled disposable fixture: two isolated loopback `PocketApp` servers (`appA` initiator and
 *   `appB` receiver, bound to `127.0.0.1:0`) with NO Tailscale Serve, NO configured `access.url`,
 *   and NO privileged CLI calls. `appB` runs a real `PeerDirectListenerManager`
 *   (`bindHostOverride: "127.0.0.1"`) and `appA` connects over real TLS 1.3 via real
 *   `NodePeerTransport` (`peerAllowLoopbackPeerPin: true`, never mocking a successful probe),
 *   driven by real Chromium browser contexts (`Browsers`) and scripted faux models.
 * - Distinct from physical OS Tailscale acceptance: does NOT touch live OS/Tailscale interfaces,
 *   real Tailscale ACLs, live profiles, or external endpoints.
 */
import { cleanUp, home, owner, root, scriptedModel, until } from "./helpers.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { PocketApp, type OpenOptions } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";
import { ceilingFromPreset, PAIRING_STRING_PREFIX } from "../src/server/peers/index.ts";

const chromium = findBrowser();
const skipReason = chromium === undefined ? "no Chromium-based browser on this machine" : false;
const DESKTOP = { width: 1440, height: 900, scale: 1, mobile: false };
const PHONE = { width: 390, height: 844, scale: 1, mobile: true };

interface DisposableUiNode {
    readonly app: PocketApp;
    readonly server: Server;
    readonly base: string;
    readonly cwd: string;
}

const openNodes: DisposableUiNode[] = [];
const openBrowsers: Browsers[] = [];

async function startUiNode(
    name: string,
    options: {
        readonly displayName: string;
        readonly folderName?: string;
        readonly replyText?: string;
        readonly extra?: Partial<OpenOptions>;
    },
): Promise<DisposableUiNode> {
    const dir = mkdtempSync(join(root, `peer-direct-ui-${name}-`));
    const cwd = join(dir, options.folderName ?? "workspace");

    mkdirSync(cwd, { recursive: true });

    const model = scriptedModel(() =>
        fauxAssistantMessage(fauxText(options.replyText ?? `Reply from ${options.displayName}.`)),
    );
    const app = await PocketApp.open({
        dataDir: dir,
        defaultCwd: cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        peerDisplayName: options.displayName,
        peerAllowLoopbackPeerPin: true,
        peerExternalServeDiscoveryOptions: {
            networkInterfaces: () => ({}),
        },
        ...options.extra,
    });
    const server = createServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const port = (server.address() as { port: number }).port;
    const node: DisposableUiNode = {
        app,
        server,
        base: `http://127.0.0.1:${port}`,
        cwd,
    };

    openNodes.push(node);

    return node;
}

async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

async function assertNoOverflow(
    page: BrowserPage,
    maxWidth: number,
    stepLabel: string,
): Promise<void> {
    const width = await inPage<number>(
        page,
        `return JSON.stringify(document.documentElement.scrollWidth)`,
    );

    assert.ok(width <= maxWidth, `${stepLabel} overflowed ${maxWidth}px: ${width}px`);
}

async function waitForAppLoaded(page: BrowserPage, label: string): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(
                    document.querySelector('[aria-label="Menu"]') !== null ||
                    document.querySelector('[data-nav="account"]') !== null
                )`,
            ),
        label,
        15_000,
    );
}

async function openMachinesViaMenu(page: BrowserPage): Promise<void> {
    const hasMenuBtn = await inPage<boolean>(
        page,
        `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
    );

    if (hasMenuBtn) {
        await page.click({ selector: '[aria-label="Menu"]' });
    } else {
        await page.click({ selector: '[data-nav="account"]' });
    }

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

after(async () => {
    for (const browser of openBrowsers) {
        await browser.closeAll({ final: true });
    }

    for (const node of openNodes) {
        await node.app.close();
        node.server.closeAllConnections?.();
        await new Promise<void>((resolve) => {
            try {
                node.server.close(() => resolve());
            } catch {
                resolve();
            }
        });
    }

    cleanUp();
});

test(
    "Desktop (1440x900) zero-preconfig direct-tailnet pairing, real TLS 1.3 Ready, remote session transcript, and Phone (390x844) Machines + relayed session verification",
    { skip: skipReason, timeout: 120_000 },
    async () => {
        const nodeA = await startUiNode("desktop-a", {
            displayName: "linux-home",
            folderName: "home-work",
            replyText: "Local linux reply.",
            extra: {
                peerDirectListenerOptions: { enabled: false },
            },
        });
        const nodeB = await startUiNode("desktop-b", {
            displayName: "mac-studio",
            folderName: "studio-work",
            replyText: "Direct Tailscale studio reply!",
            extra: {
                peerDirectListenerOptions: {
                    enabled: true,
                    bindHostOverride: "127.0.0.1",
                },
            },
        });

        await nodeB.app.setSubagentModels(owner(nodeB.app), ["faux/faux-1"]);
        await nodeA.app.commands.createSession(owner(nodeA.app), {
            cwd: nodeA.cwd,
            title: "Local Home Session",
        });

        const browserA = new Browsers({
            dataDir: mkdtempSync(join(root, "peer-direct-browser-a-")),
            load: async () => undefined,
            save: () => {},
        });
        const browserB = new Browsers({
            dataDir: mkdtempSync(join(root, "peer-direct-browser-b-")),
            load: async () => undefined,
            save: () => {},
        });

        openBrowsers.push(browserA, browserB);

        const pageA = await browserA.open(1);
        const pageB = await browserB.open(1);

        await pageA.setViewport(DESKTOP);
        await pageB.setViewport(DESKTOP);

        await pageA.navigate(
            `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
        );
        await pageB.navigate(
            `${nodeB.base}/login?token=${encodeURIComponent(nodeB.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
        );

        await waitForAppLoaded(pageA, "desktop pageA loaded");
        await waitForAppLoaded(pageB, "desktop pageB loaded");

        // Instrument pageA to catch any unexpected JS errors or foreign-origin fetches.
        await pageA.evaluate(`
            window.__directErrors = [];
            window.__directForeign = [];
            window.addEventListener("error", (e) => window.__directErrors.push(String(e.message || e.error)));
            window.addEventListener("unhandledrejection", (e) => window.__directErrors.push(String(e.reason)));
            const origFetch = window.fetch.bind(window);
            window.fetch = (input, init) => {
                const url = typeof input === "string" ? input : input?.url ?? "";
                try {
                    const resolved = new URL(url, location.origin);
                    if (resolved.origin !== location.origin) {
                        window.__directForeign.push(resolved.href);
                    }
                } catch {}
                return origFetch(input, init);
            };
        `);

        // 1. Receiver B (Desktop 1440x900): Machines -> Turn Peers on -> Let another Pi Pocket connect.
        await openMachinesViaMenu(pageB);
        await clickButtonIn(pageB, ".machines-sheet", "Turn Peers on");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector(".machines-sheet")?.textContent.includes("Peers on") === true)`,
                ),
            "Peers enabled on B",
            10_000,
        );
        await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector('[data-peer-direct-tailnet="true"]') !== null)`,
                ),
            "B Direct Tailscale pill visible in offer screen",
            10_000,
        );

        const bOfferAudit = await inPage<{
            directPillText: string;
            advancedOpen: boolean;
            hasRemedy: boolean;
            createDisabled: boolean;
            visibleUrlInputsOutsideAdvanced: number;
            visibleModelCheckboxesOutsideAdvanced: number;
        }>(
            pageB,
            `const pill = document.querySelector('[data-peer-direct-tailnet="true"]');
             const adv = document.querySelector('[data-peer-offer-advanced="true"]');
             const remedy = document.querySelector('[data-peer-endpoint-remedy="true"]');
             const createBtn = [...document.querySelectorAll('.peer-subview button')].find((b) => b.textContent.trim() === "Create pairing code");
             const urlInputs = [...document.querySelectorAll('.peer-subview input[inputmode="url"]')].filter((el) => !adv?.contains(el));
             const modelBoxes = [...document.querySelectorAll('.peer-subview input[type="checkbox"]')].filter((el) => !adv?.contains(el) && el.closest('[data-peer-clean-model-picker="true"]') === null);
             return JSON.stringify({
                 directPillText: pill?.textContent?.trim() || "",
                 advancedOpen: Boolean(adv?.open),
                 hasRemedy: remedy !== null,
                 createDisabled: Boolean(createBtn?.disabled),
                 visibleUrlInputsOutsideAdvanced: urlInputs.length,
                 visibleModelCheckboxesOutsideAdvanced: modelBoxes.length,
             });`,
        );

        assert.equal(bOfferAudit.directPillText, "Direct Tailscale");
        assert.equal(bOfferAudit.advancedOpen, false, "Advanced must stay collapsed by default");
        assert.equal(bOfferAudit.hasRemedy, false, "Direct Tailscale must not show HTTPS remedy");
        assert.equal(
            bOfferAudit.createDisabled,
            false,
            "Create pairing code must be immediately enabled for Direct Tailscale",
        );
        assert.equal(
            bOfferAudit.visibleUrlInputsOutsideAdvanced,
            0,
            "No manual endpoint input outside collapsed Advanced",
        );
        assert.equal(
            bOfferAudit.visibleModelCheckboxesOutsideAdvanced,
            0,
            "No manual model/folder checklists outside collapsed Advanced",
        );

        // Create genuine pairing code and verify it contains "t":"tailnet-pin".
        await clickButtonIn(pageB, ".peer-subview", "Create pairing code");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `const out = document.querySelector(".peer-pairing-output");
                     return JSON.stringify(Boolean(out && out.value.startsWith(${JSON.stringify(PAIRING_STRING_PREFIX)})));`,
                ),
            "B tailnet-pin pairing code created",
            10_000,
        );

        const pairingCode = await inPage<string>(
            pageB,
            `return JSON.stringify(document.querySelector(".peer-pairing-output").value)`,
        );
        const rawDecodedJson = Buffer.from(
            pairingCode.slice(PAIRING_STRING_PREFIX.length),
            "base64url",
        ).toString("utf8");

        assert.ok(
            rawDecodedJson.includes('"t":"tailnet-pin"'),
            `pairing code payload must contain "t":"tailnet-pin", got: ${rawDecodedJson}`,
        );

        // 2. Initiator A (Desktop 1440x900): Machines -> Turn Peers on -> Connect to a Pi Pocket.
        await openMachinesViaMenu(pageA);
        await clickButtonIn(pageA, ".machines-sheet", "Turn Peers on");
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector(".machines-sheet")?.textContent.includes("Peers on") === true)`,
                ),
            "Peers enabled on A",
            10_000,
        );
        await clickButtonIn(pageA, ".machines-sheet", "Connect to a Pi Pocket");
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector(".peer-subview textarea") !== null)`,
                ),
            "A connect view loaded",
            10_000,
        );
        await pageA.evaluate(`
            const ta = document.querySelector(".peer-subview textarea");
            ta.value = ${JSON.stringify(pairingCode)};
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector('[data-peer-preview-transport="tailnet-pin"]') !== null)`,
                ),
            "A Direct Tailscale preview shown",
            10_000,
        );

        const aPreviewAudit = await inPage<{
            transportLabel: string;
            hasTunnelWarning: boolean;
        }>(
            pageA,
            `return JSON.stringify({
                 transportLabel: document.querySelector('[data-peer-preview-transport="tailnet-pin"]')?.textContent?.trim() || "",
                 hasTunnelWarning: document.querySelector(".peer-tunnel-box") !== null,
             });`,
        );

        assert.equal(aPreviewAudit.transportLabel, "Direct Tailscale (peer-only)");
        assert.equal(
            aPreviewAudit.hasTunnelWarning,
            false,
            "Direct Tailscale preview must show ZERO tunnel warning",
        );

        // Click Connect -> wait for A's waiting view, then confirm explicitly on B.
        await clickButtonIn(pageA, ".peer-subview", "Connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector('[data-peer-waiting-ready="true"]') !== null)`,
                ),
            "A waiting for confirmation on mac-studio",
            10_000,
        );

        const aFp = await inPage<string>(
            pageA,
            `return JSON.stringify(document.querySelector(".peer-subview .peer-fp")?.textContent?.trim() || "")`,
        );

        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector(".peer-pending-card") !== null)`,
                ),
            "B in-place Confirm fingerprint card",
            10_000,
        );

        const bFp = await inPage<string>(
            pageB,
            `return JSON.stringify(document.querySelector(".peer-pending-card .peer-fp")?.textContent?.trim() || "")`,
        );

        assert.ok(aFp.startsWith("sha256:"));
        assert.equal(bFp, aFp, "fingerprints on A and B must match before confirmation");

        await clickButtonIn(pageB, ".peer-pending-card", "Confirm fingerprint");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector("[data-incoming-link]") !== null)`,
                ),
            "B confirmed incoming link card",
            10_000,
        );

        // 3. A automatically reaches Ready via the real TLS 1.3 pinned listener!
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `const card = document.querySelector(".machines-sheet [data-peer-link]");
                     return JSON.stringify(Boolean(card && card.textContent.includes("Ready") && card.textContent.includes("Start session")));`,
                ),
            "A automatically reached Ready via real TLS 1.3 direct listener",
            15_000,
        );

        const desktopReadyAudit = await inPage<{
            directPillText: string;
            hasOpenOnMachineLink: boolean;
            cardText: string;
        }>(
            pageA,
            `const card = document.querySelector(".machines-sheet [data-peer-link]");
             const pill = card?.querySelector('[data-peer-direct-tailnet="true"]');
             const openLinks = [...(card?.querySelectorAll("a") ?? [])].filter((a) => a.textContent.includes("Open on"));
             return JSON.stringify({
                 directPillText: pill?.textContent?.trim() || "",
                 hasOpenOnMachineLink: openLinks.length > 0 || (card?.textContent || "").includes("Open on mac-studio"),
                 cardText: card?.textContent || "",
             });`,
        );

        assert.equal(desktopReadyAudit.directPillText, "Direct Tailscale");
        assert.equal(
            desktopReadyAudit.hasOpenOnMachineLink,
            false,
            "Direct Tailscale Ready card must NOT render an Open on <machine> link",
        );

        // 4. Start an actual permitted remote session on B from A's Desktop UI and verify relayed transcript!
        await clickButtonIn(pageA, ".machines-sheet [data-peer-link]", "Start session");
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector('.peer-start-sheet textarea') !== null)`,
                ),
            "A PeerStartSheet loaded",
            15_000,
        );
        await pageA.evaluate(`
            const ta = document.querySelector(".peer-start-sheet textarea");
            ta.value = "Run direct tailnet verification on mac-studio";
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await clickButtonIn(pageA, ".peer-start-sheet", "Start session");

        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `const view = document.querySelector('[data-part="peer-session-view"]');
                     return JSON.stringify(Boolean(view && view.textContent.includes("Direct Tailscale studio reply!")));`,
                ),
            "relayed direct-tailnet reply rendered on Desktop",
            20_000,
        );

        const desktopSessionAudit = await inPage<{
            href: string;
            viewText: string;
            hasOpenOnAnchor: boolean;
            errors: string[];
            foreign: string[];
        }>(
            pageA,
            `const view = document.querySelector('[data-part="peer-session-view"]');
             const openAnchors = [...(view?.querySelectorAll("a") ?? [])].filter((a) => a.textContent.includes("Open on"));
             return JSON.stringify({
                 href: window.location.href,
                 viewText: view?.textContent || "",
                 hasOpenOnAnchor: openAnchors.length > 0,
                 errors: window.__directErrors ?? [],
                 foreign: window.__directForeign ?? [],
             });`,
        );

        assert.ok(
            desktopSessionAudit.viewText.includes("Direct Tailscale studio reply!"),
            "relayed session must render B's reply",
        );
        assert.ok(
            desktopSessionAudit.viewText.includes("open Pi Pocket directly on mac-studio"),
            `relayed session must show truthful direct-open banner text when openHref is null, got: ${desktopSessionAudit.viewText}`,
        );
        assert.ok(
            !desktopSessionAudit.viewText.includes("use Open on mac-studio"),
            "relayed session banner must not tell user to use Open on <machine> when unavailable",
        );
        assert.equal(
            desktopSessionAudit.hasOpenOnAnchor,
            false,
            "relayed direct-tailnet session must NOT render any Open on <machine> anchor",
        );
        assert.deepEqual(desktopSessionAudit.errors, [], "zero page errors on Desktop");
        assert.deepEqual(desktopSessionAudit.foreign, [], "zero foreign fetches on Desktop");

        // 5. Phone (390x844) verification of the paired Direct Tailscale card and relayed session view.
        const pageAPhone = await browserA.open(2);

        await pageAPhone.setViewport(PHONE);
        await pageAPhone.navigate(
            `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
        );
        await waitForAppLoaded(pageAPhone, "phone pageA loaded");
        await openMachinesViaMenu(pageAPhone);
        await until(
            async () =>
                await inPage<boolean>(
                    pageAPhone,
                    `const card = document.querySelector(".machines-sheet [data-peer-link]");
                     return JSON.stringify(Boolean(card && card.querySelector('[data-peer-direct-tailnet="true"]')));`,
                ),
            "phone Machines sheet shows paired Direct Tailscale card",
            15_000,
        );
        await assertNoOverflow(pageAPhone, PHONE.width, "Phone Machines Direct Tailscale card");

        const phoneCardAudit = await inPage<{
            directPillText: string;
            hasOpenOnLink: boolean;
        }>(
            pageAPhone,
            `const card = document.querySelector(".machines-sheet [data-peer-link]");
             const openLinks = [...(card?.querySelectorAll("a") ?? [])].filter((a) => a.textContent.includes("Open on"));
             return JSON.stringify({
                 directPillText: card?.querySelector('[data-peer-direct-tailnet="true"]')?.textContent?.trim() || "",
                 hasOpenOnLink: openLinks.length > 0 || (card?.textContent || "").includes("Open on mac-studio"),
             });`,
        );

        assert.equal(phoneCardAudit.directPillText, "Direct Tailscale");
        assert.equal(
            phoneCardAudit.hasOpenOnLink,
            false,
            "Phone Machines card must not render broken Open on <machine> link",
        );

        // Close Machines sheet on phone, open the relayed session via the phone session list,
        // and verify truthful direct-open banner + zero overflow.
        await pageAPhone.evaluate(`
            const closeBtn = document.querySelector('.machines-sheet [aria-label="Close"], .sheet-head button');
            if (closeBtn) closeBtn.click();
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pageAPhone,
                    `return JSON.stringify(document.querySelector(".machines-sheet") === null)`,
                ),
            "phone Machines sheet closed",
            10_000,
        );
        await pageAPhone.evaluate(`
            const navSessions = document.querySelector('[data-nav="sessions"]');
            if (navSessions) navSessions.click();
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pageAPhone,
                    `return JSON.stringify(document.querySelector(".peer-session-row button, .peer-session-row") !== null)`,
                ),
            "phone relayed peer session row visible",
            15_000,
        );
        await pageAPhone.evaluate(`
            const rowBtn = document.querySelector(".peer-session-row button") || document.querySelector(".peer-session-row");
            rowBtn.click();
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pageAPhone,
                    `const view = document.querySelector('[data-part="peer-session-view"]');
                     return JSON.stringify(Boolean(view && view.textContent.includes("Direct Tailscale studio reply!")));`,
                ),
            "phone relayed direct-tailnet session view loaded",
            15_000,
        );
        await assertNoOverflow(pageAPhone, PHONE.width, "Phone relayed direct-tailnet session");

        const phoneSessionAudit = await inPage<{
            viewText: string;
            hasOpenOnAnchor: boolean;
        }>(
            pageAPhone,
            `const view = document.querySelector('[data-part="peer-session-view"]');
             const openAnchors = [...(view?.querySelectorAll("a") ?? [])].filter((a) => a.textContent.includes("Open on"));
             return JSON.stringify({
                 viewText: view?.textContent || "",
                 hasOpenOnAnchor: openAnchors.length > 0,
             });`,
        );

        assert.ok(
            phoneSessionAudit.viewText.includes("open Pi Pocket directly on mac-studio"),
            `Phone relayed session must display truthful direct-open banner text, got: ${phoneSessionAudit.viewText}`,
        );
        assert.ok(
            !phoneSessionAudit.viewText.includes("use Open on mac-studio"),
            "Phone relayed session banner must not tell user to use Open on <machine> when unavailable",
        );
        assert.equal(
            phoneSessionAudit.hasOpenOnAnchor,
            false,
            "Phone relayed session must not render Open on <machine> anchor",
        );
    },
);

test(
    "Phone (390x844) ACL/firewall unreachable direct-tailnet Connect surfaces truthful Tailscale guidance",
    { skip: skipReason, timeout: 90_000 },
    async () => {
        const nodeA = await startUiNode("acl-a", {
            displayName: "phone-initiator",
            extra: {
                peerDirectListenerOptions: { enabled: false },
            },
        });
        const nodeB = await startUiNode("acl-b", {
            displayName: "blocked-peer",
            extra: {
                peerDirectListenerOptions: {
                    enabled: true,
                    bindHostOverride: "127.0.0.1",
                },
            },
        });

        nodeA.app.enablePeers();
        nodeB.app.enablePeers();

        const directB = await nodeB.app.ensurePeerDirectEndpoint();

        assert.ok(directB !== null);

        const offer = nodeB.app.peerService()!.createPairingOffer({
            endpoint: directB.url,
            transportMode: "tailnet-pin",
            ceiling: ceilingFromPreset("watch"),
        });

        // Stop/disable B's direct listener to simulate a blocked Tailscale ACL / host firewall.
        nodeB.app.disablePeers();
        await nodeB.app.flushPeerLifecycle();
        assert.equal(nodeB.app.activePeerDirectEndpoint(), null);

        const browserA = new Browsers({
            dataDir: mkdtempSync(join(root, "peer-direct-acl-browser-a-")),
            load: async () => undefined,
            save: () => {},
        });

        openBrowsers.push(browserA);

        const pageA = await browserA.open(1);

        await pageA.setViewport(PHONE);
        await pageA.navigate(
            `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
        );
        await waitForAppLoaded(pageA, "phone acl pageA loaded");
        await openMachinesViaMenu(pageA);
        await clickButtonIn(pageA, ".machines-sheet", "Connect to a Pi Pocket");
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector(".peer-subview textarea") !== null)`,
                ),
            "phone connect view loaded",
            10_000,
        );
        await pageA.evaluate(`
            const ta = document.querySelector(".peer-subview textarea");
            ta.value = ${JSON.stringify(offer.pairingString)};
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector('[data-peer-preview-transport="tailnet-pin"]') !== null)`,
                ),
            "phone Direct Tailscale preview shown",
            10_000,
        );
        await clickButtonIn(pageA, ".peer-subview", "Connect");

        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `const err = document.querySelector(".peer-subview .error-box");
                     return JSON.stringify(Boolean(err && err.textContent.trim().length > 0));`,
                ),
            "truthful ACL/firewall error box rendered on phone",
            15_000,
        );
        await assertNoOverflow(pageA, PHONE.width, "Phone Connect ACL/firewall error state");

        const errorAudit = await inPage<{
            errorText: string;
            enteredWaiting: boolean;
            outgoingCount: number;
        }>(
            pageA,
            `return JSON.stringify({
                 errorText: document.querySelector(".peer-subview .error-box")?.textContent?.trim() || "",
                 enteredWaiting: document.querySelector('[data-peer-waiting-ready="true"]') !== null,
                 outgoingCount: document.querySelectorAll(".machines-sheet [data-peer-link]").length,
             });`,
        );

        assert.equal(
            errorAudit.enteredWaiting,
            false,
            "unreachable direct-tailnet Connect must NOT imply success or waiting state",
        );
        assert.equal(errorAudit.outgoingCount, 0);
        assert.match(
            errorAudit.errorText,
            /same Tailscale tailnet/i,
            `error guidance must explain same-tailnet requirement, got: ${errorAudit.errorText}`,
        );
        assert.match(
            errorAudit.errorText,
            /Tailscale ACLs|firewall/i,
            `error guidance must mention Tailscale ACLs / firewall, got: ${errorAudit.errorText}`,
        );
        assert.match(
            errorAudit.errorText,
            /Tailscale Serve/i,
            `error guidance must mention Tailscale Serve alternative, got: ${errorAudit.errorText}`,
        );
    },
);
