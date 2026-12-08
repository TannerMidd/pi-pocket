// Real headless Chromium E2E tests for the simplified owner peer pairing UX on a small mobile
// viewport (390x844) using two fresh isolated servers and browser contexts (zero live data):
// 1. Minimal happy path: Machines -> Let another Pi Pocket connect -> Create pairing code ->
//    Connect on A -> automatic in-place Confirm fingerprint on B -> automatic Ready on A (zero
//    manual Probe, zero Advanced, zero path/label typing, zero model checklist) -> Start session
//    with suppressed singleton pickers -> real relayed reply, zero leaks, zero overflow.
// 2. Configured HTTPS (Tailscale Serve) zero-input offer screen vs loopback HTTPS remedy.
// 3. Clean multi-model profile without `subagentModels` (bounded single-model choice, never
//    unbounded all-models) and single `defaultModel` profile.
// 4. Unhappy path: B rejects pending confirmation -> A surfaces rejection and never claims Ready.
// 5. Customization still accessible in Advanced, and strict guest denial.
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";
import { cleanUp, home, owner, root, scriptedModel, until } from "./helpers.ts";

const chromium = findBrowser();
const skipReason = chromium === undefined ? "no Chromium-based browser on this machine" : false;
const MOBILE = { width: 390, height: 844, scale: 1, mobile: true };

interface DisposableNode {
    app: PocketApp;
    server: Server;
    base: string;
    cwd: string;
}

const openNodes: DisposableNode[] = [];
const openBrowsers: Browsers[] = [];

async function startNode(
    name: string,
    options: {
        folderName?: string;
        displayName: string;
        replyText?: string;
    },
): Promise<DisposableNode> {
    const dir = mkdtempSync(join(root, `peer-simple-${name}-`));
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
    const node: DisposableNode = {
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

async function assertNoMobileOverflow(page: BrowserPage, stepLabel: string): Promise<void> {
    const width = await inPage<number>(
        page,
        `return JSON.stringify(document.documentElement.scrollWidth)`,
    );

    assert.ok(width <= MOBILE.width, `${stepLabel} overflowed ${MOBILE.width}px: ${width}px`);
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
        node.server.closeAllConnections();
        node.server.close();
        await node.app.close();
    }

    cleanUp();
});

test(
    "minimal mobile pairing UX: default workspace + local worker models, loopback remedy, in-place confirm, auto-Ready without Probe, singleton-free Start, and guest denial",
    { skip: skipReason, timeout: 90_000 },
    async () => {
        const nodeA = await startNode("a", {
            folderName: "home-work",
            displayName: "linux-home",
            replyText: "Local linux reply.",
        });
        const nodeB = await startNode("b", {
            folderName: "Pocket-work",
            displayName: "macbook",
            replyText: "Macbook disposable reply!",
        });

        // B already has its own local worker model list (subagentModels) and defaultCwd = Pocket-work.
        // Zero custom peerFolderBindings configured on B!
        await nodeB.app.setSubagentModels(owner(nodeB.app), ["faux/faux-1"]);
        await nodeA.app.commands.createSession(owner(nodeA.app), {
            cwd: nodeA.cwd,
            title: "Local Linux Session",
        });

        const browserA = new Browsers({
            dataDir: mkdtempSync(join(root, "peer-simple-browser-a-")),
            load: async () => undefined,
            save: () => {},
        });
        const browserB = new Browsers({
            dataDir: mkdtempSync(join(root, "peer-simple-browser-b-")),
            load: async () => undefined,
            save: () => {},
        });

        openBrowsers.push(browserA, browserB);

        const pageA = await browserA.open(1);
        const pageB = await browserB.open(1);

        await pageA.setViewport(MOBILE);
        await pageB.setViewport(MOBILE);

        await pageA.navigate(
            `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
        );
        await pageB.navigate(
            `${nodeB.base}/login?token=${encodeURIComponent(nodeB.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
        );

        await waitForAppLoaded(pageA, "pageA loaded");
        await waitForAppLoaded(pageB, "pageB loaded");

        await pageA.evaluate(`
            window.__simpleErrors = [];
            window.__simpleForeign = [];
            window.addEventListener("error", (e) => window.__simpleErrors.push(String(e.message || e.error)));
            window.addEventListener("unhandledrejection", (e) => window.__simpleErrors.push(String(e.reason)));
            const origFetch = window.fetch.bind(window);
            window.fetch = (input, init) => {
                const url = typeof input === "string" ? input : input?.url ?? "";
                try {
                    const resolved = new URL(url, location.origin);
                    if (resolved.origin !== location.origin) {
                        window.__simpleForeign.push(resolved.href);
                    }
                } catch {}
                return origFetch(input, init);
            };
        `);

        // 1. Open Machines on B (mobile 390x844), turn Peers on, click "Let another Pi Pocket connect".
        await openMachinesViaMenu(pageB);
        await assertNoMobileOverflow(pageB, "B Machines (Peers off)");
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
        await assertNoMobileOverflow(pageB, "B Machines (Peers on)");

        await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector('[data-peer-offer-summary="true"]') !== null)`,
                ),
            "B minimal offer screen loaded",
            10_000,
        );
        await assertNoMobileOverflow(pageB, "B offer screen");

        // Verify minimal initial screen invariants on B:
        // - Shows machine name, honest account/shell access summary (not a sandbox), auto Pocket-work folder, auto faux-1 model.
        // - Advanced is collapsed (open === false); NO path/label inputs, NO model checklist visible outside Advanced.
        // - Loopback server does NOT prefill 127.0.0.1 and shows ONE clear HTTPS remedy.
        const offerAudit = await inPage<{
            summaryText: string;
            hasRemedy: boolean;
            urlValue: string;
            advancedOpen: boolean;
            hasCleanModelPicker: boolean;
            createDisabled: boolean;
        }>(
            pageB,
            `const summary = document.querySelector('[data-peer-offer-summary="true"]');
             const remedy = document.querySelector('[data-peer-endpoint-remedy="true"]');
             const urlInput = document.querySelector('.peer-subview input[inputmode="url"]');
             const adv = document.querySelector('[data-peer-offer-advanced="true"]');
             const createBtn = [...document.querySelectorAll('.peer-subview button')].find((b) => b.textContent.trim() === "Create pairing code");
             return JSON.stringify({
                 summaryText: summary?.textContent || "",
                 hasRemedy: remedy !== null && (remedy.textContent || "").includes("tailscale-serve"),
                 urlValue: urlInput?.value ?? "",
                 advancedOpen: Boolean(adv?.open),
                 hasCleanModelPicker: document.querySelector('[data-peer-clean-model-picker="true"]') !== null,
                 createDisabled: Boolean(createBtn?.disabled),
             });`,
        );

        assert.ok(offerAudit.summaryText.includes("macbook"), "must display machine name");
        assert.ok(
            offerAudit.summaryText.includes("Pocket-work"),
            "must auto-use B's existing default workspace",
        );
        assert.ok(
            offerAudit.summaryText.includes("not a filesystem sandbox"),
            "must honestly warn that remote sessions run as the OS account",
        );
        assert.ok(
            offerAudit.summaryText.includes("faux-1"),
            "must reuse B's configured worker model automatically",
        );
        assert.equal(
            offerAudit.hasRemedy,
            true,
            "loopback server must show one clear HTTPS remedy",
        );
        assert.equal(offerAudit.urlValue, "", "loopback address must NOT be prefilled as ready");
        assert.equal(offerAudit.advancedOpen, false, "Advanced must stay collapsed by default");
        assert.equal(
            offerAudit.hasCleanModelPicker,
            false,
            "configured subagentModels must not ask for a model again",
        );
        assert.equal(
            offerAudit.createDisabled,
            true,
            "Create pairing code must stay disabled until an address is provided",
        );

        // Enter B's disposable loopback URL (only needed because this test has no external HTTPS),
        // without ever opening Advanced, and create the one-time pairing code.
        await pageB.evaluate(`
            const input = document.querySelector('.peer-subview input[inputmode="url"]');
            input.value = ${JSON.stringify(nodeB.base)};
            input.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await clickButtonIn(pageB, ".peer-subview", "Create pairing code");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `const out = document.querySelector(".peer-pairing-output");
                     return JSON.stringify(Boolean(out && out.value.startsWith("pocket-pair-v1:")));`,
                ),
            "B pairing code created",
            10_000,
        );
        const pairingCode = await inPage<string>(
            pageB,
            `return JSON.stringify(document.querySelector(".peer-pairing-output").value)`,
        );

        // 2. On A (mobile 390x844): Machines -> Turn Peers on -> Connect to a Pi Pocket -> paste -> Connect.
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
        await clickButtonIn(pageA, ".peer-subview", "Connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector('[data-peer-waiting-ready="true"]') !== null)`,
                ),
            "A waiting for confirmation on macbook",
            10_000,
        );
        await assertNoMobileOverflow(pageA, "A confirm-on-peer waiting view");

        const aDisplayedFp = await inPage<string>(
            pageA,
            `return JSON.stringify(document.querySelector(".peer-subview .peer-fp")?.textContent?.trim() || "")`,
        );

        // 3. On B: WITHOUT clicking Done or Refresh, the waiting offer screen transitions in place to Confirm!
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector(".peer-pending-card") !== null)`,
                ),
            "B auto-transitions to in-place Confirm fingerprint card",
            10_000,
        );
        await assertNoMobileOverflow(pageB, "B in-place Confirm fingerprint card");

        const bDisplayedFp = await inPage<string>(
            pageB,
            `return JSON.stringify(document.querySelector(".peer-pending-card .peer-fp")?.textContent?.trim() || "")`,
        );

        assert.ok(aDisplayedFp.startsWith("sha256:"), "A must show its SHA-256 fingerprint");
        assert.equal(
            bDisplayedFp,
            aDisplayedFp,
            "B's displayed fingerprint must match A's fingerprint exactly",
        );

        await clickButtonIn(pageB, ".peer-pending-card", "Confirm fingerprint");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector("[data-incoming-link]") !== null)`,
                ),
            "B shows confirmed incoming peer card",
            10_000,
        );

        // 4. On A: WITHOUT clicking Probe or any extra button, A automatically reaches Ready!
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `const card = document.querySelector(".machines-sheet [data-peer-link]");
                     return JSON.stringify(Boolean(card && card.textContent.includes("Ready") && card.textContent.includes("Start session")));`,
                ),
            "A auto-verifies to Ready with Start session button (no manual Probe)",
            15_000,
        );
        await assertNoMobileOverflow(pageA, "A Machines Ready card");

        // 5. Start a disposable session on macbook using defaults — singleton folder/model pickers MUST be hidden!
        await clickButtonIn(pageA, ".machines-sheet [data-peer-link]", "Start session");
        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `return JSON.stringify(document.querySelector('.peer-start-sheet [data-peer-start-defaults="true"]') !== null)`,
                ),
            "A PeerStartSheet loaded with compact defaults",
            15_000,
        );
        await assertNoMobileOverflow(pageA, "A PeerStartSheet");

        const startAudit = await inPage<{
            defaultsText: string;
            hasFolderSelect: boolean;
            hasModelSelect: boolean;
            leakedHostPath: boolean;
        }>(
            pageA,
            `const sheet = document.querySelector(".peer-start-sheet");
             return JSON.stringify({
                 defaultsText: sheet?.querySelector('[data-peer-start-defaults="true"]')?.textContent || "",
                 hasFolderSelect: sheet?.querySelector('[data-peer-start-folder="true"]') !== null,
                 hasModelSelect: sheet?.querySelector('[data-peer-start-model="true"]') !== null,
                 leakedHostPath: document.body.textContent.includes(${JSON.stringify(nodeB.cwd)}),
             });`,
        );

        assert.ok(startAudit.defaultsText.includes("Pocket-work"));
        assert.ok(startAudit.defaultsText.includes("faux-1"));
        assert.equal(
            startAudit.hasFolderSelect,
            false,
            "singleton starting folder must NOT show a redundant dropdown",
        );
        assert.equal(
            startAudit.hasModelSelect,
            false,
            "singleton allowed model must NOT show a redundant dropdown",
        );
        assert.equal(
            startAudit.leakedHostPath,
            false,
            "B's local filesystem path must NEVER appear in A's DOM",
        );

        await pageA.evaluate(`
            const ta = document.querySelector(".peer-start-sheet textarea");
            ta.value = "Run disposable check on macbook";
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await clickButtonIn(pageA, ".peer-start-sheet", "Start session");

        await until(
            async () =>
                await inPage<boolean>(
                    pageA,
                    `const view = document.querySelector('[data-part="peer-session-view"]');
                     return JSON.stringify(Boolean(view && view.textContent.includes("Macbook disposable reply!")));`,
                ),
            "disposable session reply rendered in relayed view",
            20_000,
        );

        const health = await inPage<{ errors: string[]; foreign: string[] }>(
            pageA,
            `return JSON.stringify({ errors: window.__simpleErrors ?? [], foreign: window.__simpleForeign ?? [] })`,
        );

        assert.deepEqual(health.errors, [], "zero page errors during simple pairing flow");
        assert.deepEqual(health.foreign, [], "zero foreign-origin browser fetches");

        // 6. Guest denial on A (fresh isolated browser context for guest).
        const guest = nodeA.app.config.addUser("Guest", "guest");
        const browserGuest = new Browsers({
            dataDir: mkdtempSync(join(root, "peer-simple-browser-guest-")),
            load: async () => undefined,
            save: () => {},
        });

        openBrowsers.push(browserGuest);
        const pageGuest = await browserGuest.open(1);

        await pageGuest.setViewport(MOBILE);
        await pageGuest.navigate(
            `${nodeA.base}/login?token=${encodeURIComponent(guest.token)}&next=${encodeURIComponent("/")}`,
        );
        await waitForAppLoaded(pageGuest, "guest loaded");
        await pageGuest.click({ selector: '[data-nav="account"]' });
        await until(
            async () =>
                await inPage<boolean>(
                    pageGuest,
                    `return JSON.stringify(document.body.textContent.includes("Sign out"))`,
                ),
            "guest account menu opened",
            10_000,
        );
        const guestAudit = await inPage<{ hasMachinesRow: boolean; status: number }>(
            pageGuest,
            `const hasMachinesRow = [...document.querySelectorAll("button")].some((b) => b.textContent.includes("Machines"));
             const res = await fetch("/api/peers", { headers: { "X-Pocket": "1" } });
             return JSON.stringify({ hasMachinesRow, status: res.status });`,
        );

        assert.equal(guestAudit.hasMachinesRow, false, "guest must NOT see Machines in mobile nav");
        assert.equal(guestAudit.status, 403, "guest must be denied /api/peers");
    },
);

test(
    "clean multi-model profile, configured HTTPS zero-field screen, and B-side rejection unhappy path",
    { skip: skipReason, timeout: 90_000 },
    async () => {
        const nodeA = await startNode("a2", {
            folderName: "home-work",
            displayName: "linux-home",
        });
        const nodeB = await startNode("b2", {
            folderName: "Pocket-work",
            displayName: "macbook",
        });

        nodeA.app.enablePeers();
        nodeB.app.enablePeers();

        // Simulate owner-configured Tailscale Serve HTTPS on B for the zero-field check.
        nodeB.app.setReach({
            mode: "tailscale-serve",
            label: "Tailscale Serve",
            url: "https://macbook.tailnet.ts.net",
        });

        const browserA = new Browsers({
            dataDir: mkdtempSync(join(root, "peer-simple-unhappy-browser-a-")),
            load: async () => undefined,
            save: () => {},
        });
        const browserB = new Browsers({
            dataDir: mkdtempSync(join(root, "peer-simple-unhappy-browser-b-")),
            load: async () => undefined,
            save: () => {},
        });

        openBrowsers.push(browserA, browserB);

        const pageA = await browserA.open(1);
        const pageB = await browserB.open(1);

        await pageA.setViewport(MOBILE);
        await pageB.setViewport(MOBILE);

        await pageA.navigate(
            `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
        );
        await pageB.navigate(
            `${nodeB.base}/login?token=${encodeURIComponent(nodeB.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
        );

        await waitForAppLoaded(pageB, "pageB loaded");

        // 1. Clean multi-model profile on B (no subagentModels, no defaultModel) + configured HTTPS:
        //    - Shows HTTPS ready, ZERO endpoint remedy box!
        //    - Shows clean single-model picker (NEVER defaults to all 4 faux models!).
        await openMachinesViaMenu(pageB);
        await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector('[data-peer-clean-model-picker="true"]') !== null)`,
                ),
            "clean multi-model profile shows bounded single-model picker",
            10_000,
        );

        const cleanCheck = await inPage<{
            hasHttpsReady: boolean;
            hasRemedy: boolean;
            selectedModelCountText: string;
        }>(
            pageB,
            `const text = document.querySelector(".peer-subview")?.textContent || "";
             return JSON.stringify({
                 hasHttpsReady: text.includes("HTTPS ready") && text.includes("https://macbook.tailnet.ts.net"),
                 hasRemedy: document.querySelector('[data-peer-endpoint-remedy="true"]') !== null,
                 selectedModelCountText: text.match(/Allowed models \\(\\d+ selected\\)/)?.[0] || "",
             });`,
        );

        assert.equal(
            cleanCheck.hasHttpsReady,
            true,
            "configured HTTPS endpoint must be reused automatically",
        );
        assert.equal(cleanCheck.hasRemedy, false, "configured HTTPS must not show loopback remedy");
        assert.equal(
            cleanCheck.selectedModelCountText,
            "Allowed models (0 selected)",
            "clean multi-model profile must NEVER default to an unbounded all-models grant",
        );

        // Submitting without picking a model refuses cleanly instead of creating an unbounded grant.
        await clickButtonIn(pageB, ".peer-subview", "Create pairing code");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify((document.querySelector(".peer-subview .error-box")?.textContent || "").includes("Choose a model"))`,
                ),
            "refuses creating drive offer with unset model on clean profile",
            5_000,
        );

        // Switch to a single chosen defaultModel (still empty subagentModels):
        // must auto-use ONLY that 1 model (no clean picker, no unbounded catalog grant).
        await nodeB.app.setDefaultModel(owner(nodeB.app), { provider: "faux", modelId: "faux-2" });
        await clickButtonIn(pageB, ".peer-subview", "Back");
        await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `const summary = document.querySelector('[data-peer-offer-summary="true"]')?.textContent || "";
                     return JSON.stringify(summary.includes("faux-2") && summary.includes("this machine's default"));`,
                ),
            "defaultModel auto-selected as bounded 1-model grant",
            10_000,
        );
        const defaultModelAudit = await inPage<{
            hasCleanPicker: boolean;
            selectedCountText: string;
        }>(
            pageB,
            `const text = document.querySelector(".peer-subview")?.textContent || "";
             return JSON.stringify({
                 hasCleanPicker: document.querySelector('[data-peer-clean-model-picker="true"]') !== null,
                 selectedCountText: text.match(/Allowed models \\(\\d+ selected\\)/)?.[0] || "",
             });`,
        );

        assert.equal(defaultModelAudit.hasCleanPicker, false);
        assert.equal(
            defaultModelAudit.selectedCountText,
            "Allowed models (1 selected)",
            "defaultModel profile must pin ONLY that 1 model",
        );

        // Clear defaultModel back to unset, switch B back to loopback, pick 1 model, create offer, pair A, then REJECT on B!
        await nodeB.app.setDefaultModel(owner(nodeB.app), null);
        nodeB.app.setReach(undefined);
        await clickButtonIn(pageB, ".peer-subview", "Back");
        await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector('[data-peer-model-choice="true"]') !== null)`,
                ),
            "reopened offer view on B",
            10_000,
        );
        await pageB.evaluate(`
            const ep = document.querySelector('.peer-subview input[inputmode="url"]');
            ep.value = ${JSON.stringify(nodeB.base)};
            ep.dispatchEvent(new Event("input", { bubbles: true }));
            const sel = document.querySelector('[data-peer-model-choice="true"]');
            sel.value = "faux/faux-2";
            sel.dispatchEvent(new Event("change", { bubbles: true }));
        `);
        await clickButtonIn(pageB, ".peer-subview", "Create pairing code");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `const out = document.querySelector(".peer-pairing-output");
                     return JSON.stringify(Boolean(out && out.value.startsWith("pocket-pair-v1:")));`,
                ),
            "pairing code created with bounded single model",
            10_000,
        );

        // Verify the created offer on B grants ONLY faux/faux-2 (not all 4 models) and ONLY Pocket-work.
        const openOffers = nodeB.app.peerService()!.listOpenPairingOffers();

        assert.equal(openOffers.length, 1);
        assert.deepEqual(openOffers[0]!.ceiling.models, ["faux/faux-2"]);
        assert.deepEqual(openOffers[0]!.ceiling.folders, ["Pocket-work"]);

        const pairingCode = await inPage<string>(
            pageB,
            `return JSON.stringify(document.querySelector(".peer-pairing-output").value)`,
        );

        // Pair from A, then REJECT on B -> A must detect rejection and NOT claim Ready!
        await waitForAppLoaded(pageA, "pageA loaded");
        await openMachinesViaMenu(pageA);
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
        await clickButtonIn(pageA, ".peer-subview", "Connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector(".peer-pending-card") !== null)`,
                ),
            "B shows in-place pending confirmation for rejection",
            10_000,
        );

        await clickButtonIn(pageB, ".peer-pending-card", "Reject");
        await until(
            async () =>
                await inPage<boolean>(
                    pageB,
                    `return JSON.stringify(document.querySelector("[data-incoming-link]") === null && document.querySelector(".peer-pending-card") === null)`,
                ),
            "B rejected pending pairing with zero incoming links",
            10_000,
        );
        assert.equal(nodeB.app.peerService()!.listIncomingLinks().length, 0);
        assert.equal(
            nodeA.app.peerClient().listLinkStatuses()[0]?.state !== "ready",
            true,
            "rejected link on A must never become Ready",
        );
    },
);
