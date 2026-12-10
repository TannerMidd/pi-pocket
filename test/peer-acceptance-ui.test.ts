/**
 * End-to-end Chromium critical acceptance test for Pocket-to-Pocket (Peers) without Tailscale Serve.
 *
 * Honest fixture disclosure:
 * - Servers: two disposable isolated loopback `PocketApp` instances (`nodeA` "linux-home" and
 *   `nodeB` "mac-studio") with disposable temp `dataDir`s and a synthetic ordinary project folder
 *   (`synthetic-app` containing `README.md` and `src/hello.txt`), zero preconfigured Tailscale
 *   Serve mapping, zero prewired links, zero preconfigured `peerFolderBindings`, and zero
 *   preconfigured `subagentModels` (single signed-in faux model on B).
 * - Transport & identity: real `PeerDirectListenerManager` (`bindHostOverride: "127.0.0.1"`) on B
 *   serving peer-only TLS 1.3 with B's real Ed25519 identity certificate, dialed by real
 *   `NodePeerTransport` (`peerAllowLoopbackPeerPin: true`) on A — exercising the real no-Serve
 *   `tailnet-pin` pairing, HMAC proof, Ed25519 request/response signing, and auto-probe without
 *   touching live OS/Tailscale interfaces, real Tailscale ACLs, live profiles, or external hosts.
 * - Browser: real headless Chromium (`Browsers`) on both A and B (1440x900 Desktop), with
 *   single-origin guard asserting zero page errors and zero foreign-origin browser fetches.
 * - Models: local scripted faux models (`faux/faux-1`) driving deterministic `team` and PiP
 *   `session_start` tool calls on A and latch-controlled/abortable worker responses on B (no live
 *   provider API calls).
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { PocketApp, type OpenOptions } from "../src/server/app.ts";
import type { Browsers } from "../src/server/browser.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { PeerWorkerProxiesDoc } from "../src/server/docs.ts";
import { isPeerWorkerAddress, PAIRING_STRING_PREFIX } from "../src/server/peers/index.ts";
import { cleanUp, home, owner, root, until } from "./helpers.ts";
import {
    allUserEntryTexts,
    createLatch,
    extractMessageText,
    invokeTaggedToolTurn,
    type Latch,
    makeBag,
    makeTaggedToolDriverModel,
    type PeerResourceBag,
    releaseBag,
    startHttpServer,
    waitLatchOrAbort,
} from "./peer-test-helpers.ts";
import {
    clickButtonIn,
    createDisposableBrowsers,
    inPage,
    installSingleOriginGuard,
    openAuthedPage,
    openMachinesViaMenu,
} from "./ui-browser-helpers.ts";

const context = BACKGROUND_CONTEXT;
const DESKTOP = { width: 1440, height: 900, scale: 1, mobile: false };
const CURRENT_REF = "$current";
const skipReason =
    findBrowser() === undefined ? "no Chromium-based browser on this machine" : false;

function resolveCurrentRefs(
    args: Record<string, unknown>,
    turnText: string,
): Record<string, unknown> {
    if (!Array.isArray(args.request) || !args.request.includes(CURRENT_REF)) {
        return args;
    }

    const activeRefs = [
        ...new Set([...turnText.matchAll(/\[ref: (m[1-9]\d*)\]/g)].map((m) => m[1]!)),
    ];

    return {
        ...args,
        request: args.request.flatMap((item) => (item === CURRENT_REF ? activeRefs : [item])),
    };
}

function makeHomeDriverModel() {
    return makeTaggedToolDriverModel({
        doneText: "Dispatched remote work.",
        idleText: "Noted.",
        checkPendingBeforeToolResult: true,
        transformArgs: resolveCurrentRefs,
    });
}

function makeSingleModelRemoteWorker(latchesByKey: Map<string, Latch>, bag: PeerResourceBag) {
    const abortedKeys = new Set<string>();
    const completedKeys = new Set<string>();
    const faux = fauxProvider({
        tokensPerSecond: 2000,
        models: [{ id: "faux-1" }],
    });

    faux.setResponses(
        Array.from({ length: 200 }, () => async (ctx: unknown, options: unknown) => {
            const messages = (ctx as { messages: readonly Record<string, unknown>[] }).messages;
            const lastAssistantIdx = messages.findLastIndex((m) => m.role === "assistant");
            const turnText = messages
                .slice(lastAssistantIdx + 1)
                .filter((m) => m.role === "user")
                .map((m) => extractMessageText(m))
                .join("\n");
            const holdMatch = /HOLD_B:([a-zA-Z0-9_-]+)/.exec(turnText);
            const replyMatch = /REPLY_B:([a-zA-Z0-9_-]+)/.exec(turnText);

            if (holdMatch !== null) {
                const key = holdMatch[1]!;
                let latch = latchesByKey.get(key);

                if (latch === undefined) {
                    latch = createLatch();
                    latchesByKey.set(key, latch);
                    bag.latches.push(latch);
                }

                const signal = (options as { signal?: AbortSignal } | undefined)?.signal;

                await waitLatchOrAbort(latch, signal);

                if (signal?.aborted) {
                    abortedKeys.add(key);

                    return fauxAssistantMessage([fauxText("aborted")], { stopReason: "aborted" });
                }

                completedKeys.add(key);
            }

            return fauxAssistantMessage([fauxText(replyMatch?.[1] ?? "REMOTE_OK")]);
        }),
    );

    return { faux, abortedKeys, completedKeys };
}

interface AcceptanceNode {
    readonly app: PocketApp;
    readonly server: Server;
    readonly base: string;
    readonly cwd: string;
}

interface AcceptanceBag {
    readonly resources: PeerResourceBag;
    readonly browsers: Browsers[];
    readonly latches: Map<string, Latch>;
}

const bags: AcceptanceBag[] = [];

function createBag(): AcceptanceBag {
    const bag: AcceptanceBag = { resources: makeBag(), browsers: [], latches: new Map() };

    bags.push(bag);

    return bag;
}

async function disposeBag(bag: AcceptanceBag): Promise<void> {
    bag.latches.clear();

    for (const browser of bag.browsers.splice(0).reverse()) {
        await browser.closeAll({ final: true }).catch(() => {});
    }

    await releaseBag(bag.resources, { appsBeforeServers: true });
}

after(async () => {
    for (const bag of bags.splice(0).reverse()) {
        await disposeBag(bag);
    }

    cleanUp();
});

function createSyntheticProject(parentDir: string, folderName: string): string {
    const projectDir = join(parentDir, folderName);

    mkdirSync(join(projectDir, "src"), { recursive: true });
    writeFileSync(
        join(projectDir, "README.md"),
        "# Synthetic Project\n\nDisposable workspace for Pocket-to-Pocket acceptance testing.\n",
    );
    writeFileSync(join(projectDir, "src", "hello.txt"), "hello from synthetic project\n");

    return projectDir;
}

async function startAcceptanceNode(
    bag: AcceptanceBag,
    name: string,
    options: {
        readonly displayName: string;
        readonly folderName: string;
        readonly configureModels: OpenOptions["configureModels"];
        readonly extra?: Partial<OpenOptions>;
    },
): Promise<AcceptanceNode> {
    const dir = mkdtempSync(join(root, `peer-accept-${name}-`));
    const cwd = createSyntheticProject(dir, options.folderName);
    const app = await PocketApp.open({
        dataDir: dir,
        defaultCwd: cwd,
        supervised: false,
        log: () => {},
        configureModels: options.configureModels,
        home,
        peerDisplayName: options.displayName,
        peerAllowLoopbackPeerPin: true,
        peerExternalServeDiscoveryOptions: {
            networkInterfaces: () => ({}),
        },
        ...options.extra,
    });

    bag.resources.apps.push(app);
    const http = await startHttpServer(app);

    bag.resources.servers.push(http.server);

    return {
        app,
        server: http.server,
        base: http.base,
        cwd,
    };
}

function extractWorkerAddress(text: string): string {
    const match = /\b(peerw:[A-Za-z0-9_-]+)\b/.exec(text);

    assert.ok(match !== null && isPeerWorkerAddress(match[1]), `Missing peerw handle in: ${text}`);

    return match[1];
}

async function ensureWorkBarOpen(
    page: BrowserPage,
    barSelector: string,
    label: string,
): Promise<void> {
    const summarySel = `${barSelector} .agents-summary`;

    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector(${JSON.stringify(summarySel)}) !== null)`,
            ),
        `${label} summary visible`,
        15_000,
    );
    await inPage(
        page,
        `const btn = document.querySelector(${JSON.stringify(summarySel)});
         if (btn && btn.getAttribute("aria-expanded") !== "true") btn.click();
         return "null";`,
    );
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `const btn = document.querySelector(${JSON.stringify(summarySel)});
                 return JSON.stringify(btn?.getAttribute("aria-expanded") === "true");`,
            ),
        `${label} unfolded`,
        10_000,
    );
}

async function triggerPeerRefresh(page: BrowserPage): Promise<void> {
    await page.evaluate(`(await import("/peers-store.js")).refreshPeerSessions({ force: true })`);
}

async function assertSingleOriginClean(page: BrowserPage, label: string): Promise<void> {
    const guardAudit = await inPage<{ errors: string[]; foreign: string[] }>(
        page,
        `return JSON.stringify({
             errors: window.__acceptErrors ?? [],
             foreign: window.__acceptForeign ?? [],
         });`,
    );

    assert.deepEqual(guardAudit.errors, [], `zero page errors (${label})`);
    assert.deepEqual(guardAudit.foreign, [], `zero foreign-origin fetches (${label})`);
}

async function waitForUserTranscriptContaining(
    app: PocketApp,
    conversationId: ConversationId,
    needle: string,
    label: string,
): Promise<void> {
    await until(
        async () =>
            (await allUserEntryTexts(app, conversationId)).some((text) => text.includes(needle)),
        label,
        20_000,
    );
}

test(
    "Critical acceptance path: fresh no-Serve Direct Tailscale pairing, human confirm on B, auto-Ready on A, Team & PiP remote work (progress, completion, separate Stop confirmed on B), disabled opt-in truthfulness, and live revocation",
    { skip: skipReason, timeout: 150_000 },
    async () => {
        const bag = createBag();
        const driverA = makeHomeDriverModel();
        const workerB = makeSingleModelRemoteWorker(bag.latches, bag.resources);

        try {
            const nodeA = await startAcceptanceNode(bag, "a", {
                displayName: "linux-home",
                folderName: "home-project",
                configureModels: (models) => models.registerNativeProvider(driverA.model.provider),
                extra: {
                    peerDirectListenerOptions: { enabled: false },
                },
            });
            const nodeB = await startAcceptanceNode(bag, "b", {
                displayName: "mac-studio",
                folderName: "synthetic-app",
                configureModels: (models) => models.registerNativeProvider(workerB.faux.provider),
                extra: {
                    peerDirectListenerOptions: {
                        enabled: true,
                        bindHostOverride: "127.0.0.1",
                    },
                },
            });

            // Zero preconfiguration on B: no setSubagentModels, no defaultModel, no peerFolderBindings, no Serve.
            assert.deepEqual(nodeB.app.config.subagentModels, []);
            assert.equal(nodeB.app.config.defaultModel, undefined);
            assert.equal(nodeB.app.config.peerFolderBindings, undefined);

            const browserA = createDisposableBrowsers(mkdtempSync(join(root, "accept-browser-a-")));
            const browserB = createDisposableBrowsers(mkdtempSync(join(root, "accept-browser-b-")));

            bag.browsers.push(browserA, browserB);

            const pageA = await openAuthedPage(browserA, {
                base: nodeA.base,
                token: nodeA.app.config.ownerToken,
                viewport: DESKTOP,
                waitFor: "app",
                waitLabel: "pageA loaded",
            });
            const pageB = await openAuthedPage(browserB, {
                base: nodeB.base,
                token: nodeB.app.config.ownerToken,
                viewport: DESKTOP,
                waitFor: "app",
                waitLabel: "pageB loaded",
            });

            await installSingleOriginGuard(pageA, "__acceptErrors", "__acceptForeign");
            await installSingleOriginGuard(pageB, "__acceptErrors", "__acceptForeign");

            // 1. Fresh no-Serve pairing on B -> automatic Direct Tailscale + synthetic-app + sole model.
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
                "B Direct Tailscale badge on offer screen",
                10_000,
            );

            const bOfferAudit = await inPage<{
                summaryText: string;
                directPill: string;
                advancedOpen: boolean;
                createDisabled: boolean;
            }>(
                pageB,
                `const summary = document.querySelector('[data-peer-offer-summary="true"]');
                 const pill = document.querySelector('[data-peer-direct-tailnet="true"]');
                 const adv = document.querySelector('[data-peer-offer-advanced="true"]');
                 const createBtn = [...document.querySelectorAll('.peer-subview button')].find((b) => b.textContent.trim() === "Create pairing code");
                 return JSON.stringify({
                     summaryText: summary?.textContent || "",
                     directPill: pill?.textContent?.trim() || "",
                     advancedOpen: Boolean(adv?.open),
                     createDisabled: Boolean(createBtn?.disabled),
                 });`,
            );

            assert.equal(bOfferAudit.directPill, "Direct Tailscale");
            assert.equal(bOfferAudit.advancedOpen, false);
            assert.equal(bOfferAudit.createDisabled, false);
            assert.ok(bOfferAudit.summaryText.includes("synthetic-app"));
            assert.ok(bOfferAudit.summaryText.includes("faux-1"));
            assert.ok(bOfferAudit.summaryText.includes("not a filesystem sandbox"));

            await clickButtonIn(pageB, ".peer-subview", "Create pairing code");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `const out = document.querySelector(".peer-pairing-output");
                         return JSON.stringify(Boolean(out && out.value.startsWith(${JSON.stringify(PAIRING_STRING_PREFIX)})));`,
                    ),
                "B pairing code displayed",
                10_000,
            );

            const pairingCode = await inPage<string>(
                pageB,
                `return JSON.stringify(document.querySelector(".peer-pairing-output").value)`,
            );
            const decodedOffer = Buffer.from(
                pairingCode.slice(PAIRING_STRING_PREFIX.length),
                "base64url",
            ).toString("utf8");

            assert.ok(decodedOffer.includes('"t":"tailnet-pin"'));

            // 2. Connect on A -> fingerprint comparison -> human owner confirms on B -> auto-Ready on A (no manual Probe).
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
                "A Connect textarea",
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
                "A Direct Tailscale preview",
                10_000,
            );
            await clickButtonIn(pageA, ".peer-subview", "Connect");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector('[data-peer-waiting-ready="true"]') !== null)`,
                    ),
                "A waiting for B confirmation",
                10_000,
            );

            const aFingerprint = await inPage<string>(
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

            const bFingerprint = await inPage<string>(
                pageB,
                `return JSON.stringify(document.querySelector(".peer-pending-card .peer-fp")?.textContent?.trim() || "")`,
            );

            assert.ok(aFingerprint.startsWith("sha256:"));
            assert.equal(bFingerprint, aFingerprint, "A and B fingerprints must match");

            await clickButtonIn(pageB, ".peer-pending-card", "Confirm fingerprint");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `return JSON.stringify(document.querySelector("[data-incoming-link]") !== null)`,
                    ),
                "B incoming link confirmed",
                10_000,
            );

            // Automatic Ready transition on A without clicking Probe / Check connection.
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const card = document.querySelector(".machines-sheet [data-peer-link]");
                         return JSON.stringify(Boolean(card && card.textContent.includes("Ready") && card.textContent.includes("Start session")));`,
                    ),
                "A auto-transitioned to Ready",
                15_000,
            );

            // Verify Details truthfulness: agents automatically enabled, disabled opt-ins absent.
            await clickButtonIn(pageA, ".machines-sheet [data-peer-link]", "Details");
            const readyDetails = await inPage<{
                cardText: string;
                agentsChecked: boolean;
                hasOpenOnLink: boolean;
            }>(
                pageA,
                `const card = document.querySelector(".machines-sheet [data-peer-link]");
                 const agentsBox = [...(card?.querySelectorAll('input[type="checkbox"]') ?? [])].find((el) =>
                     el.closest("label")?.textContent.includes("Agents may use mac-studio"),
                 );
                 const openAnchors = [...(card?.querySelectorAll("a") ?? [])].filter((a) => a.textContent.includes("Open on"));
                 return JSON.stringify({
                     cardText: card?.textContent || "",
                     agentsChecked: Boolean(agentsBox?.checked),
                     hasOpenOnLink: openAnchors.length > 0,
                 });`,
            );

            assert.equal(
                readyDetails.agentsChecked,
                true,
                "Agents may use mac-studio should default on",
            );
            assert.equal(
                readyDetails.hasOpenOnLink,
                false,
                "Direct Tailscale must not show Open on link",
            );
            assert.equal(readyDetails.cardText.includes("Git worktrees:"), false);
            assert.equal(readyDetails.cardText.includes("Session move:"), false);
            assert.equal(readyDetails.cardText.includes("Remote approvals:"), false);
            assert.equal(readyDetails.cardText.includes("Sandbox only"), false);

            // 3. Team originating work on B from A: progress -> relayed view -> completion report, plus separate Stop.
            const ownerA = owner(nodeA.app);
            const { id: leadId } = await nodeA.app.commands.createSession(
                ownerA,
                {
                    cwd: nodeA.cwd,
                    title: "Home Team Lead",
                },
                {
                    model: { provider: "faux", modelId: "faux-1" },
                    thinkingLevel: "off",
                },
            );
            const { submissionId: initSubId } = await nodeA.app.commands.submit(leadId, ownerA, {
                text: "Initialize lead session",
                requestId: "accept-lead-init",
            });

            await (await nodeA.app.harness.submission(initSubId, context))!.wait(context);
            await until(() => !nodeA.app.isBusy(leadId), "lead session idle after init", 15_000);

            await assertSingleOriginClean(pageA, "A pairing phase before navigation");
            await pageA.navigate(
                `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent(`/s/${leadId}`)}`,
            );
            await until(
                async () => {
                    const st = await inPage<{
                        cid: unknown;
                        role: unknown;
                        path: string;
                    }>(
                        pageA,
                        `const { store } = await import("/store.js");
                         return JSON.stringify({
                             cid: store.state.conversationId,
                             role: store.state.me?.role ?? null,
                             path: location.pathname,
                         });`,
                    );

                    return st.role === "owner" && Number(st.cid) === Number(leadId);
                },
                `pageA navigated to Team lead session ${String(leadId)}`,
                15_000,
            );
            await installSingleOriginGuard(pageA, "__acceptErrors", "__acceptForeign");

            const teamDoneStart = await invokeTaggedToolTurn(nodeA.app, driverA, ownerA, leadId, {
                name: "team",
                arguments: {
                    action: "start",
                    on: "mac-studio",
                    folder: "synthetic-app",
                    title: "Team Audit",
                    request: [CURRENT_REF],
                    notes: "HOLD_B:team-done REPLY_B:TEAM_AUDIT_COMPLETE",
                },
            });

            assert.equal(teamDoneStart.isError, false, `Team start failed: ${teamDoneStart.text}`);
            const teamDoneAddr = extractWorkerAddress(teamDoneStart.text);
            const teamDoneProxy = (
                await nodeA.app.harness.snapshot(PeerWorkerProxiesDoc, leadId, context)
            )?.items[teamDoneAddr];

            assert.ok(teamDoneProxy !== undefined);
            const teamDoneRemoteCid = teamDoneProxy.remoteSessionId as unknown as ConversationId;

            await until(() => nodeB.app.isBusy(teamDoneRemoteCid), "Team Audit busy on B", 15_000);
            await triggerPeerRefresh(pageA);
            await ensureWorkBarOpen(pageA, ".team-bar", "Team work bar");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const row = document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${teamDoneAddr}"]');
                         return JSON.stringify(Boolean(row && row.textContent.includes("Team Audit") && row.textContent.includes("mac-studio")));`,
                    ),
                "Team Audit progress row visible on A",
                15_000,
            );

            // Open relayed session view from originating Team bar, verify Working + Direct Tailscale truthfulness, then return.
            await pageA.evaluate(`
                document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${teamDoneAddr}"] .agent-open').click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const view = document.querySelector('[data-part="peer-session-view"]');
                         return JSON.stringify(Boolean(view && view.textContent.includes("Working")));`,
                    ),
                "Relayed Team Audit view shows Working",
                15_000,
            );
            await pageA.evaluate(`document.querySelector('.peer-topbar .peer-back-btn').click();`);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector('[data-part="peer-session-view"]') === null)`,
                    ),
                "Returned from relayed view to Team lead",
                10_000,
            );

            // Release Team Audit on B -> terminal result delivered back to Team lead on A.
            bag.latches.get("team-done")?.release();
            await until(
                () => !nodeB.app.isBusy(teamDoneRemoteCid),
                "Team Audit finished on B",
                15_000,
            );
            assert.equal(workerB.completedKeys.has("team-done"), true);
            await waitForUserTranscriptContaining(
                nodeA.app,
                leadId,
                "TEAM_AUDIT_COMPLETE",
                "Team lead received TEAM_AUDIT_COMPLETE report",
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify((document.body.innerText ?? "").includes("TEAM_AUDIT_COMPLETE"))`,
                    ),
                "Team lead UI displays TEAM_AUDIT_COMPLETE",
                15_000,
            );

            // Separate Team Stop initiated from A's UI -> confirmed stopped on B.
            const teamStopStart = await invokeTaggedToolTurn(nodeA.app, driverA, ownerA, leadId, {
                name: "team",
                arguments: {
                    action: "start",
                    on: "mac-studio",
                    folder: "synthetic-app",
                    title: "Team Stop Target",
                    request: [CURRENT_REF],
                    notes: "HOLD_B:team-stop REPLY_B:TEAM_STOP_SHOULD_NOT_FINISH",
                },
            });

            assert.equal(
                teamStopStart.isError,
                false,
                `Team stop target failed: ${teamStopStart.text}`,
            );
            const teamStopAddr = extractWorkerAddress(teamStopStart.text);
            const teamStopProxy = (
                await nodeA.app.harness.snapshot(PeerWorkerProxiesDoc, leadId, context)
            )?.items[teamStopAddr];

            assert.ok(teamStopProxy !== undefined);
            const teamStopRemoteCid = teamStopProxy.remoteSessionId as unknown as ConversationId;

            await until(
                () => nodeB.app.isBusy(teamStopRemoteCid),
                "Team Stop Target busy on B",
                15_000,
            );
            await triggerPeerRefresh(pageA);
            await ensureWorkBarOpen(pageA, ".team-bar", "Team bar for Stop");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${teamStopAddr}"] .agent-stop') !== null)`,
                    ),
                "Team Stop button visible on A",
                15_000,
            );
            await pageA.evaluate(`
                document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${teamStopAddr}"] .agent-stop').click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${teamStopAddr}"] .team-confirm .button.danger') !== null)`,
                    ),
                "Team Stop confirmation visible",
                10_000,
            );
            await pageA.evaluate(`
                document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${teamStopAddr}"] .team-confirm .button.danger').click();
            `);
            await until(
                () => !nodeB.app.isBusy(teamStopRemoteCid),
                "Team Stop Target stopped on B",
                15_000,
            );
            assert.equal(
                workerB.abortedKeys.has("team-stop"),
                true,
                "B must record aborted run for Team Stop",
            );
            assert.equal(workerB.completedKeys.has("team-stop"), false);
            await waitForUserTranscriptContaining(
                nodeA.app,
                leadId,
                "stopped",
                "Team lead received stopped report",
            );

            // 4. PiP originating work on B from A: progress -> completion report, plus separate Stop from PiP panel.
            const pipId = await nodeA.app.pip.ensure(ownerA);

            await nodeA.app.commands.configure(pipId, ownerA, {
                model: { provider: "faux", modelId: "faux-1" },
                thinkingLevel: "off",
            });

            await pageA.evaluate(`(await import("/pip.js")).openPip()`);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector(".pip-panel") !== null)`,
                    ),
                "Floating PiP panel opened on A",
                10_000,
            );

            const pipDoneStart = await invokeTaggedToolTurn(nodeA.app, driverA, ownerA, pipId, {
                name: "session_start",
                arguments: {
                    on: "mac-studio",
                    folder: "synthetic-app",
                    title: "PiP Health Check",
                    request: [CURRENT_REF],
                    notes: "HOLD_B:pip-done REPLY_B:PIP_HEALTH_COMPLETE",
                },
            });

            assert.equal(pipDoneStart.isError, false, `PiP start failed: ${pipDoneStart.text}`);
            const pipDoneAddr = extractWorkerAddress(pipDoneStart.text);
            const pipDoneProxy = (
                await nodeA.app.harness.snapshot(PeerWorkerProxiesDoc, pipId, context)
            )?.items[pipDoneAddr];

            assert.ok(pipDoneProxy !== undefined);
            const pipDoneRemoteCid = pipDoneProxy.remoteSessionId as unknown as ConversationId;

            await until(
                () => nodeB.app.isBusy(pipDoneRemoteCid),
                "PiP Health Check busy on B",
                15_000,
            );
            await triggerPeerRefresh(pageA);
            await ensureWorkBarOpen(pageA, ".pip-panel .team-bar", "PiP work bar");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const row = document.querySelector('.pip-panel .team-bar .team-row.peer-worker[data-peer-worker="${pipDoneAddr}"]');
                         return JSON.stringify(Boolean(row && row.textContent.includes("PiP Health Check") && row.textContent.includes("mac-studio")));`,
                    ),
                "PiP Health Check progress row visible in floating PiP",
                15_000,
            );

            bag.latches.get("pip-done")?.release();
            await until(
                () => !nodeB.app.isBusy(pipDoneRemoteCid),
                "PiP Health Check finished on B",
                15_000,
            );
            assert.equal(workerB.completedKeys.has("pip-done"), true);
            await waitForUserTranscriptContaining(
                nodeA.app,
                pipId,
                "PIP_HEALTH_COMPLETE",
                "PiP received PIP_HEALTH_COMPLETE report",
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify((document.querySelector(".pip-panel")?.innerText ?? "").includes("PIP_HEALTH_COMPLETE"))`,
                    ),
                "Floating PiP UI displays PIP_HEALTH_COMPLETE",
                15_000,
            );

            // Separate PiP Stop initiated from A's floating PiP UI -> confirmed stopped on B.
            const pipStopStart = await invokeTaggedToolTurn(nodeA.app, driverA, ownerA, pipId, {
                name: "session_start",
                arguments: {
                    on: "mac-studio",
                    folder: "synthetic-app",
                    title: "PiP Stop Target",
                    request: [CURRENT_REF],
                    notes: "HOLD_B:pip-stop REPLY_B:PIP_STOP_SHOULD_NOT_FINISH",
                },
            });

            assert.equal(
                pipStopStart.isError,
                false,
                `PiP stop target failed: ${pipStopStart.text}`,
            );
            const pipStopAddr = extractWorkerAddress(pipStopStart.text);
            const pipStopProxy = (
                await nodeA.app.harness.snapshot(PeerWorkerProxiesDoc, pipId, context)
            )?.items[pipStopAddr];

            assert.ok(pipStopProxy !== undefined);
            const pipStopRemoteCid = pipStopProxy.remoteSessionId as unknown as ConversationId;

            await until(
                () => nodeB.app.isBusy(pipStopRemoteCid),
                "PiP Stop Target busy on B",
                15_000,
            );
            await triggerPeerRefresh(pageA);
            await ensureWorkBarOpen(pageA, ".pip-panel .team-bar", "PiP work bar for Stop");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector('.pip-panel .team-bar .team-row.peer-worker[data-peer-worker="${pipStopAddr}"] .agent-stop') !== null)`,
                    ),
                "PiP Stop button visible",
                15_000,
            );
            await pageA.evaluate(`
                document.querySelector('.pip-panel .team-bar .team-row.peer-worker[data-peer-worker="${pipStopAddr}"] .agent-stop').click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector('.pip-panel .team-bar .team-row.peer-worker[data-peer-worker="${pipStopAddr}"] .team-confirm .button.danger') !== null)`,
                    ),
                "PiP Stop confirmation visible",
                10_000,
            );
            await pageA.evaluate(`
                document.querySelector('.pip-panel .team-bar .team-row.peer-worker[data-peer-worker="${pipStopAddr}"] .team-confirm .button.danger').click();
            `);
            await until(
                () => !nodeB.app.isBusy(pipStopRemoteCid),
                "PiP Stop Target stopped on B",
                15_000,
            );
            assert.equal(
                workerB.abortedKeys.has("pip-stop"),
                true,
                "B must record aborted run for PiP Stop",
            );
            assert.equal(workerB.completedKeys.has("pip-stop"), false);
            await triggerPeerRefresh(pageA);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector(".pip-panel .team-bar") === null)`,
                    ),
                "Floating PiP bar clears after PiP Stop",
                15_000,
            );
            await pageA.evaluate(`(await import("/pip.js")).closePip()`);

            // 5. Link revocation on B while a Team worker is active -> stops B run & truthfully updates A UI.
            const revokeStart = await invokeTaggedToolTurn(nodeA.app, driverA, ownerA, leadId, {
                name: "team",
                arguments: {
                    action: "start",
                    on: "mac-studio",
                    folder: "synthetic-app",
                    title: "Team Revoke Target",
                    request: [CURRENT_REF],
                    notes: "HOLD_B:team-revoke REPLY_B:REVOKED_SHOULD_NOT_FINISH",
                },
            });

            assert.equal(revokeStart.isError, false);
            const revokeAddr = extractWorkerAddress(revokeStart.text);
            const revokeProxy = (
                await nodeA.app.harness.snapshot(PeerWorkerProxiesDoc, leadId, context)
            )?.items[revokeAddr];

            assert.ok(revokeProxy !== undefined);
            const revokeRemoteCid = revokeProxy.remoteSessionId as unknown as ConversationId;

            await until(() => nodeB.app.isBusy(revokeRemoteCid), "Revoke target busy on B", 15_000);

            // Revoke on B in Chromium (with "Also stop active runs" checked by default).
            await clickButtonIn(pageB, "[data-incoming-link]", "Revoke");
            const stopRunsChecked = await inPage<boolean>(
                pageB,
                `return JSON.stringify(Boolean(document.querySelector('.peer-revoke-confirm input[type="checkbox"]')?.checked))`,
            );

            assert.equal(stopRunsChecked, true, "Revoke must default to stopping active runs");
            await clickButtonIn(pageB, ".peer-revoke-confirm", "Confirm revoke");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `return JSON.stringify(document.querySelector("[data-incoming-link]") === null)`,
                    ),
                "Incoming link removed on B",
                10_000,
            );
            await until(
                () => !nodeB.app.isBusy(revokeRemoteCid),
                "Revoke stopped active run on B",
                15_000,
            );
            assert.equal(workerB.abortedKeys.has("team-revoke"), true);

            // On A: originating Team work bar truthfully marks the worker stale/revoked (not working),
            // and Machines sheet leaves Ready and removes Start session.
            await triggerPeerRefresh(pageA);
            await ensureWorkBarOpen(pageA, ".team-bar", "Team bar after B revocation");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const row = document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${revokeAddr}"]');
                         return JSON.stringify(Boolean(row && row.classList.contains("stale") && !row.classList.contains("working")));`,
                    ),
                "A Team work bar marks revoked worker stale (not working)",
                15_000,
            );

            await openMachinesViaMenu(pageA);
            await triggerPeerRefresh(pageA);
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const card = document.querySelector(".machines-sheet [data-peer-link]");
                         if (!card) return JSON.stringify(false);
                         const text = card.textContent || "";
                         const hasStart = [...card.querySelectorAll("button")].some((b) => b.textContent.trim() === "Start session");
                         return JSON.stringify(!hasStart && !text.includes("Ready"));`,
                    ),
                "A Machines card truthfully leaves Ready after B revocation",
                15_000,
            );

            await assertSingleOriginClean(pageA, "A orchestration & revocation phase");
            await assertSingleOriginClean(pageB, "B full test 1 lifecycle");
        } finally {
            await disposeBag(bag);
        }
    },
);

test(
    "Link refusal/rejection on B + disabled features (Watch read-only preset & Peers turned off on B) truthfully reported in Chromium UI",
    { skip: skipReason, timeout: 120_000 },
    async () => {
        const bag = createBag();
        const driverA = makeHomeDriverModel();
        const workerB = makeSingleModelRemoteWorker(bag.latches, bag.resources);

        try {
            const nodeA = await startAcceptanceNode(bag, "rej-a", {
                displayName: "linux-home",
                folderName: "home-project",
                configureModels: (models) => models.registerNativeProvider(driverA.model.provider),
                extra: { peerDirectListenerOptions: { enabled: false } },
            });
            const nodeB = await startAcceptanceNode(bag, "rej-b", {
                displayName: "mac-studio",
                folderName: "synthetic-app",
                configureModels: (models) => models.registerNativeProvider(workerB.faux.provider),
                extra: {
                    peerDirectListenerOptions: {
                        enabled: true,
                        bindHostOverride: "127.0.0.1",
                    },
                },
            });

            const browserA = createDisposableBrowsers(mkdtempSync(join(root, "accept-rej-a-")));
            const browserB = createDisposableBrowsers(mkdtempSync(join(root, "accept-rej-b-")));

            bag.browsers.push(browserA, browserB);

            const pageA = await openAuthedPage(browserA, {
                base: nodeA.base,
                token: nodeA.app.config.ownerToken,
                viewport: DESKTOP,
                waitFor: "app",
            });
            const pageB = await openAuthedPage(browserB, {
                base: nodeB.base,
                token: nodeB.app.config.ownerToken,
                viewport: DESKTOP,
                waitFor: "app",
            });

            await installSingleOriginGuard(pageA, "__acceptErrors", "__acceptForeign");
            await installSingleOriginGuard(pageB, "__acceptErrors", "__acceptForeign");

            // 1. Pairing refusal/rejection on B -> A truthfully shows Declined, never Ready.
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
                "B Direct Tailscale ready for refusal test",
                10_000,
            );
            await clickButtonIn(pageB, ".peer-subview", "Create pairing code");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `const out = document.querySelector(".peer-pairing-output");
                         return JSON.stringify(Boolean(out && out.value.startsWith(${JSON.stringify(PAIRING_STRING_PREFIX)})));`,
                    ),
                "B offer code created",
                10_000,
            );
            const firstCode = await inPage<string>(
                pageB,
                `return JSON.stringify(document.querySelector(".peer-pairing-output").value)`,
            );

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
            await pageA.evaluate(`
                const ta = document.querySelector(".peer-subview textarea");
                ta.value = ${JSON.stringify(firstCode)};
                ta.dispatchEvent(new Event("input", { bubbles: true }));
            `);
            await clickButtonIn(pageA, ".peer-subview", "Connect");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `return JSON.stringify(document.querySelector(".peer-pending-card") !== null)`,
                    ),
                "B pending card visible for refusal",
                10_000,
            );
            await clickButtonIn(pageB, ".peer-pending-card", "Reject");

            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector('[data-peer-rejected="true"]') !== null)`,
                    ),
                "A surfaced Pairing declined after B rejected",
                15_000,
            );

            const rejectedText = await inPage<string>(
                pageA,
                `return JSON.stringify(document.querySelector('[data-peer-rejected="true"]')?.textContent?.trim() || "")`,
            );

            assert.match(rejectedText, /Pairing declined/i);
            assert.match(rejectedText, /no sessions can be started/i);

            // Cleanly remove declined link on A.
            await clickButtonIn(pageA, ".peer-subview", "Back", { exact: false });
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const card = document.querySelector(".machines-sheet [data-peer-link]");
                         return JSON.stringify(Boolean(card && card.textContent.includes("Declined") && !card.textContent.includes("Start session")));`,
                    ),
                "A Machines card shows Declined",
                10_000,
            );
            await clickButtonIn(pageA, ".machines-sheet [data-peer-link]", "Remove link");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `return JSON.stringify(document.querySelector(".machines-sheet [data-peer-link]") === null)`,
                    ),
                "Declined link removed on A",
                10_000,
            );

            // 2. Disabled features: Watch read-only preset (no start, no agents) + Peers off on B.
            await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `return JSON.stringify(document.querySelector('[data-peer-offer-advanced="true"]') !== null)`,
                    ),
                "B offer form for Watch preset",
                10_000,
            );
            await pageB.evaluate(`
                const adv = document.querySelector('[data-peer-offer-advanced="true"]');
                adv.open = true;
                const watchBtn = [...adv.querySelectorAll("button")].find((b) => b.textContent.includes("Watch"));
                watchBtn.click();
            `);
            await clickButtonIn(pageB, ".peer-subview", "Create pairing code");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `const out = document.querySelector(".peer-pairing-output");
                         return JSON.stringify(Boolean(out && out.value.startsWith(${JSON.stringify(PAIRING_STRING_PREFIX)})));`,
                    ),
                "B Watch pairing code created",
                10_000,
            );
            const watchCode = await inPage<string>(
                pageB,
                `return JSON.stringify(document.querySelector(".peer-pairing-output").value)`,
            );

            await clickButtonIn(pageA, ".machines-sheet", "Connect to a Pi Pocket");
            await pageA.evaluate(`
                const ta = document.querySelector(".peer-subview textarea");
                ta.value = ${JSON.stringify(watchCode)};
                ta.dispatchEvent(new Event("input", { bubbles: true }));
            `);
            await clickButtonIn(pageA, ".peer-subview", "Connect");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `return JSON.stringify(document.querySelector(".peer-pending-card") !== null)`,
                    ),
                "B pending Watch confirmation",
                10_000,
            );
            await clickButtonIn(pageB, ".peer-pending-card", "Confirm fingerprint");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const card = document.querySelector(".machines-sheet [data-peer-link]");
                         return JSON.stringify(Boolean(card && card.textContent.includes("Ready")));`,
                    ),
                "A Watch link auto-Ready",
                15_000,
            );

            await clickButtonIn(pageA, ".machines-sheet [data-peer-link]", "Details");
            const watchAudit = await inPage<{
                hasStartButton: boolean;
                agentsDisabled: boolean;
                agentsChecked: boolean;
                cardText: string;
            }>(
                pageA,
                `const card = document.querySelector(".machines-sheet [data-peer-link]");
                 const hasStartButton = [...(card?.querySelectorAll("button") ?? [])].some((b) => b.textContent.trim() === "Start session");
                 const agentsBox = [...(card?.querySelectorAll('input[type="checkbox"]') ?? [])].find((el) =>
                     el.closest("label")?.textContent.includes("Agents may use mac-studio"),
                 );
                 return JSON.stringify({
                     hasStartButton,
                     agentsDisabled: Boolean(agentsBox?.disabled),
                     agentsChecked: Boolean(agentsBox?.checked),
                     cardText: card?.textContent || "",
                 });`,
            );

            assert.equal(
                watchAudit.hasStartButton,
                false,
                "Watch link must not show Start session",
            );
            assert.equal(watchAudit.agentsDisabled, true, "Watch link must disable Agents switch");
            assert.equal(watchAudit.agentsChecked, false, "Watch link must keep Agents unchecked");
            assert.ok(watchAudit.cardText.includes("disabled by peer"));
            assert.ok(watchAudit.cardText.includes("only permits people on this link"));

            // Turn Peers off on B (inside Tools & advanced -> Turn Peers off -> Confirm turn Peers off)
            // -> A Check connection truthfully reports offline/unavailable.
            await pageB.evaluate(`
                for (const d of document.querySelectorAll(".machines-sheet details")) {
                    d.open = true;
                }
            `);
            await clickButtonIn(pageB, ".machines-sheet", "Turn Peers off");
            await clickButtonIn(pageB, ".machines-sheet", "Confirm turn Peers off");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageB,
                        `return JSON.stringify(document.querySelector(".machines-sheet")?.textContent.includes("Turn Peers on") === true)`,
                    ),
                "Peers turned off on B",
                10_000,
            );
            await clickButtonIn(pageA, ".machines-sheet [data-peer-link]", "Check connection");
            await until(
                async () =>
                    await inPage<boolean>(
                        pageA,
                        `const card = document.querySelector(".machines-sheet [data-peer-link]");
                         return JSON.stringify(Boolean(card && !card.textContent.includes("Ready") && (card.textContent.includes("Offline") || card.textContent.includes("Last error"))));`,
                    ),
                "A truthfully leaves Ready when Peers is turned off on B",
                15_000,
            );

            await assertSingleOriginClean(pageA, "A refusal & disabled features");
            await assertSingleOriginClean(pageB, "B refusal & disabled features");
        } finally {
            await disposeBag(bag);
        }
    },
);
