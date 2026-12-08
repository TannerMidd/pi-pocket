/**
 * Private headless Chromium E2E acceptance test for M5 P3 slice 4c (Session Move / Transfer UI):
 * - B-side Offer form `allowTransfer` opt-in (off by default in all presets, disabled in Watch)
 *   + `allowWorktree` opt-in, pairing, confirmation, probe, and `Session move + Git` summaries
 * - Guest browser auth isolation (cannot see "Move to paired Pocket…" or Machines; 403 on `/api/peers`
 *   and transfer preview)
 * - A-side owner flow: idle local session in a synthetic Git repo with conversation + safe tracked
 *   text edit -> Session menu -> "Move to paired Pocket…" -> destination/folder/model + Include Git
 *   -> Preview (exact destination, included conversation + Git summary, excluded summary, unchecked
 *   archive default, changing choice clears preview) -> Confirm -> Success banner (remote session ID,
 *   worktree branch, source preserved, ZERO model spend on import) -> Open moved session via relay
 *   -> Resume with a follow-up message
 * - Monotonic narrowing on B: unchecking `allowTransfer` in PeerNarrowView locks it off on reopen
 *
 * Fixture disclosure:
 * - Uses disposable loopback `PocketApp` instances (`127.0.0.1:0`), synthetic temporary Git repos
 *   sharing a local base commit, and scripted faux models (`faux/faux-1`).
 * - NO real host repositories, external networks, live sign-ins, or external listeners are used.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { type ConversationId, UserEntry } from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import { ceilingFromPreset, PeerProtocolError } from "../src/server/peers/index.ts";
import { cleanUp, home, lastText, owner, root, say, scriptedModel, until } from "./helpers.ts";

const ALLOWED_MODEL = "faux/faux-1";
const DESKTOP = VIEWPORTS.desktop;
const chromium = findBrowser();
const skipReason = chromium === undefined ? "no Chromium-based browser on this machine" : false;

interface ResourceBag {
    browsers: Browsers[];
    servers: Server[];
    apps: PocketApp[];
    providers: { app: PocketApp; providerId: string }[];
    tempDirs: string[];
}

function makeBag(): ResourceBag {
    return {
        browsers: [],
        servers: [],
        apps: [],
        providers: [],
        tempDirs: [],
    };
}

async function releaseBag(bag: ResourceBag): Promise<void> {
    for (const browserPool of bag.browsers.splice(0).reverse()) {
        try {
            await browserPool.closeAll({ final: true });
        } catch {
            // best effort
        }
    }

    for (const srv of bag.servers.splice(0).reverse()) {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    for (const { app, providerId } of bag.providers.splice(0).reverse()) {
        try {
            app.models.unregisterProvider(providerId);
        } catch {
            // already unregistered
        }
    }

    for (const app of bag.apps.splice(0).reverse()) {
        try {
            await app.close();
        } catch {
            // already closed
        }
    }

    for (const dir of bag.tempDirs.splice(0).reverse()) {
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch {
            // best effort
        }
    }
}

function runGit(cwd: string, args: readonly string[]): string {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    }).trim();
}

function createSharedSyntheticGitRepos(parentDir: string): { repoA: string; repoB: string } {
    const repoA = join(parentDir, "repo-a");
    const repoB = join(parentDir, "repo-b");

    mkdirSync(repoA, { recursive: true });
    runGit(repoA, ["init", "-b", "main"]);
    runGit(repoA, ["config", "user.name", "Pocket Test"]);
    runGit(repoA, ["config", "user.email", "pocket-test@example.invalid"]);
    writeFileSync(join(repoA, "notes.txt"), "base line 1\nbase line 2\n", "utf8");
    runGit(repoA, ["add", "notes.txt"]);
    runGit(repoA, ["commit", "-m", "initial synthetic commit"]);

    execFileSync("git", ["clone", repoA, repoB], {
        cwd: parentDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    });
    runGit(repoB, ["config", "user.name", "Pocket Test"]);
    runGit(repoB, ["config", "user.email", "pocket-test@example.invalid"]);

    return { repoA, repoB };
}

async function openNode(
    bag: ResourceBag,
    options: {
        dataDir: string;
        cwd: string;
        displayName: string;
        script?: Parameters<typeof scriptedModel>[0];
        peerFolderBindings?: Record<string, string>;
    },
): Promise<{ app: PocketApp; server: Server; base: string }> {
    mkdirSync(options.dataDir, { recursive: true });
    mkdirSync(options.cwd, { recursive: true });

    const model = scriptedModel(
        options.script ?? (() => fauxAssistantMessage([fauxText("ui-ok")])),
    );
    const app = await PocketApp.open({
        dataDir: options.dataDir,
        defaultCwd: options.cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        peerDisplayName: options.displayName,
        ...(options.peerFolderBindings === undefined
            ? {}
            : { peerFolderBindings: options.peerFolderBindings }),
    });

    bag.apps.push(app);
    bag.providers.push({ app, providerId: model.provider.id });

    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
        peerIngress: { maxPerAddress: 200 },
    });
    const server = createServer(handler);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    bag.servers.push(server);

    const port = (server.address() as { port: number }).port;

    return { app, server, base: `http://127.0.0.1:${port}` };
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
                `return JSON.stringify(document.querySelector(".machines-sheet") !== null)`,
            ),
        "Machines sheet visible",
        10_000,
    );
}

async function clickButtonIn(
    page: BrowserPage,
    containerSelector: string,
    textIncludes: string,
): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `const rootEl = document.querySelector(${JSON.stringify(containerSelector)});
                 if (!rootEl) return JSON.stringify(false);
                 const btn = [...rootEl.querySelectorAll("button")].find((b) => b.textContent.includes(${JSON.stringify(textIncludes)}) && !b.disabled);
                 return JSON.stringify(Boolean(btn));`,
            ),
        `enabled button "${textIncludes}" inside ${containerSelector}`,
        10_000,
    );

    const clicked = await inPage<boolean>(
        page,
        `const rootEl = document.querySelector(${JSON.stringify(containerSelector)});
         if (!rootEl) return JSON.stringify(false);
         const btn = [...rootEl.querySelectorAll("button")].find((b) => b.textContent.includes(${JSON.stringify(textIncludes)}) && !b.disabled);
         if (!btn) return JSON.stringify(false);
         btn.click();
         return JSON.stringify(true);`,
    );

    assert.equal(
        clicked,
        true,
        `Expected enabled button "${textIncludes}" inside ${containerSelector}`,
    );
}

async function installSingleOriginGuard(page: BrowserPage): Promise<void> {
    await page.evaluate(`
        window.__transferUiErrors = [];
        window.__transferForeignFetches = [];
        window.addEventListener("error", (e) => window.__transferUiErrors.push(String(e.message || e.error)));
        window.addEventListener("unhandledrejection", (e) => window.__transferUiErrors.push(String(e.reason)));
        const origFetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
            const url = typeof input === "string" ? input : input?.url ?? "";
            try {
                const resolved = new URL(url, location.origin);
                if (resolved.origin !== location.origin) {
                    window.__transferForeignFetches.push(resolved.href);
                }
            } catch {}
            return origFetch(input, init);
        };
    `);
}

async function pairTransferNodesViaApi(
    nodeA: { app: PocketApp; base: string },
    nodeB: { app: PocketApp; base: string },
    repoB: string,
): Promise<string> {
    nodeA.app.enablePeers();
    nodeB.app.enablePeers();
    await nodeB.app.setPeerFolderBindings({ SharedRepo: repoB });

    const apiCall = async (base: string, token: string, path: string, body: unknown) => {
        const res = await fetch(`${base}${path}`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });

        return {
            status: res.status,
            data: (await res.json()) as Record<string, unknown>,
        };
    };

    const ceiling = ceilingFromPreset("orchestrate", {
        folders: ["SharedRepo"],
        models: [ALLOWED_MODEL],
        allowTransfer: true,
        allowWorktree: true,
    });
    const offerRes = await apiCall(nodeB.base, nodeB.app.config.ownerToken, "/api/peers/offers", {
        endpoint: nodeB.base,
        ceiling,
        folderBindings: { SharedRepo: repoB },
        allowLoopbackHttp: true,
    });

    assert.equal(offerRes.status, 201, JSON.stringify(offerRes.data));

    const pairRes = await apiCall(
        nodeA.base,
        nodeA.app.config.ownerToken,
        "/api/peers/outgoing/pair",
        { pairingString: offerRes.data.pairingString },
    );

    assert.equal(pairRes.status, 201, JSON.stringify(pairRes.data));

    const linkId = (pairRes.data.link as { linkId: string }).linkId;
    const confirmLinkRes = await apiCall(
        nodeB.base,
        nodeB.app.config.ownerToken,
        `/api/peers/pending/${linkId}/confirm`,
        {
            fingerprint: nodeA.app.peerService()!.publicIdentity().fingerprint,
            folderBindings: { SharedRepo: repoB },
        },
    );

    assert.equal(confirmLinkRes.status, 200, JSON.stringify(confirmLinkRes.data));

    const probeRes = await apiCall(
        nodeA.base,
        nodeA.app.config.ownerToken,
        `/api/peers/outgoing/${linkId}/probe`,
        {},
    );

    assert.equal(probeRes.status, 200, JSON.stringify(probeRes.data));

    return linkId;
}

async function openMoveSheetForSession(page: BrowserPage, sessionId: number): Promise<void> {
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector(${JSON.stringify(`.session-row[data-id="${sessionId}"] [data-part="session-button"]`)}) !== null)`,
            ),
        "local session row visible in A sidebar",
        15_000,
    );
    await page.evaluate(`
        const btn = document.querySelector(${JSON.stringify(`.session-row[data-id="${sessionId}"] [data-part="session-button"]`)});
        btn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 120, button: 2 }));
    `);
    await until(
        async () =>
            await inPage<boolean>(
                page,
                `return JSON.stringify([...document.querySelectorAll('[data-part="session-menu"] button')].some((b) => (b.textContent || "").includes("Move to paired Pocket")))`,
            ),
        '"Move to paired Pocket…" menu item visible',
        10_000,
    );
    await clickButtonIn(page, '[data-part="session-menu"]', "Move to paired Pocket");
}

after(() => {
    cleanUp();
});

describe("M5 P3 slice 4c — Private headless Chromium E2E UI tests (session move + Git transfer)", () => {
    test(
        "B offer opt-in, guest isolation, A session preview & confirm move with Git, zero import spend, relay resume, and monotonic narrowing",
        { skip: skipReason, timeout: 60_000 },
        async () => {
            const bag = makeBag();

            try {
                const sandboxDir = mkdtempSync(join(root, "peer-transfer-ui-"));

                bag.tempDirs.push(sandboxDir);

                const { repoA, repoB } = createSharedSyntheticGitRepos(sandboxDir);
                let bModelCalls = 0;

                const nodeA = await openNode(bag, {
                    dataDir: join(sandboxDir, "a-data"),
                    cwd: repoA,
                    displayName: "Home Transfer UI A",
                    script: (ctx) => {
                        const { text } = lastText(ctx as never);

                        return fauxAssistantMessage([fauxText(`Local A reply to: ${text}`)]);
                    },
                });
                const nodeB = await openNode(bag, {
                    dataDir: join(sandboxDir, "b-data"),
                    cwd: repoB,
                    displayName: "Peer Transfer UI B",
                    peerFolderBindings: { SharedRepo: repoB },
                    script: (ctx) => {
                        bModelCalls += 1;

                        const { text } = lastText(ctx as never);

                        if (text.includes("Continue work on Peer B")) {
                            return fauxAssistantMessage([
                                fauxText("Resumed on Peer B after move: confirmed"),
                            ]);
                        }

                        return fauxAssistantMessage([fauxText(`Peer B reply: ${text}`)]);
                    },
                });

                nodeA.app.enablePeers();
                nodeB.app.enablePeers();
                await nodeB.app.setPeerFolderBindings({ SharedRepo: repoB });

                // Create an idle local session on A in the synthetic Git repo with 1 completed turn
                // and a safe tracked text edit.
                nodeA.app.config.lastModel = {
                    provider: "faux",
                    modelId: "faux-1",
                    thinkingLevel: "off",
                };

                const localSessionA = await nodeA.app.commands.createSession(owner(nodeA.app), {
                    cwd: repoA,
                    title: "Portable Feature Session",
                });

                await nodeA.app.commands.configure(localSessionA.id, owner(nodeA.app), {
                    model: { provider: "faux", modelId: "faux-1" },
                    thinkingLevel: "off",
                });
                await say(
                    nodeA.app,
                    localSessionA.id,
                    "Please note the tracked text update before moving.",
                );
                writeFileSync(
                    join(repoA, "notes.txt"),
                    "base line 1\nbase line 2\nmoved tracked edit from A\n",
                    "utf8",
                );

                const browserDir = mkdtempSync(join(root, "peer-transfer-ui-browser-"));

                bag.tempDirs.push(browserDir);

                const browsers = new Browsers({
                    dataDir: browserDir,
                    load: async () => undefined,
                    save: () => {},
                });

                bag.browsers.push(browsers);

                const pageA = await browsers.open(1);
                const pageB = await browsers.open(2);

                await pageA.setViewport(DESKTOP);
                await pageB.setViewport(DESKTOP);

                await pageA.navigate(
                    `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent(`/s/${localSessionA.id}`)}`,
                );
                await pageB.navigate(
                    `${nodeB.base}/login?token=${encodeURIComponent(nodeB.app.config.ownerToken)}&next=${encodeURIComponent("/")}`,
                );

                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                        ),
                    "pageA loaded",
                    15_000,
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                        ),
                    "pageB loaded",
                    15_000,
                );

                await installSingleOriginGuard(pageA);

                // 1. B owner opens Offer form: verify allowTransfer defaults off, disabled on Watch,
                //    then enable allowTransfer + allowWorktree on Drive and create pairing offer.
                await openMachinesViaMenu(pageB);
                await clickButtonIn(pageB, ".machines-sheet", "Let another Pi Pocket connect");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(document.querySelector('[data-peer-offer-advanced="true"]') !== null)`,
                        ),
                    "B offer form Advanced disclosure visible",
                    10_000,
                );
                await pageB.evaluate(`
                    const adv = document.querySelector('[data-peer-offer-advanced="true"]');
                    if (adv && !adv.open) adv.open = true;
                `);
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(
                                document.querySelector('[data-peer-offer-allow-transfer="true"]') !== null &&
                                document.querySelector('[data-peer-worktree-opt-in="true"]') !== null
                            )`,
                        ),
                    "B offer form allowTransfer and allowWorktree controls visible",
                    10_000,
                );

                const initialTransferCheckbox = await inPage<{
                    checked: boolean;
                    disabled: boolean;
                }>(
                    pageB,
                    `const cb = document.querySelector('[data-peer-offer-allow-transfer="true"]');
                     return JSON.stringify({ checked: Boolean(cb?.checked), disabled: Boolean(cb?.disabled) });`,
                );

                assert.equal(
                    initialTransferCheckbox.checked,
                    false,
                    "allowTransfer must default unchecked",
                );
                assert.equal(
                    initialTransferCheckbox.disabled,
                    false,
                    "allowTransfer should be interactive on Drive preset",
                );

                // Watch preset must disable and uncheck allowTransfer.
                await clickButtonIn(pageB, ".peer-preset-grid", "Watch");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `const cb = document.querySelector('[data-peer-offer-allow-transfer="true"]');
                             return JSON.stringify(Boolean(cb && cb.disabled && !cb.checked));`,
                        ),
                    "Watch preset disables allowTransfer",
                    5_000,
                );

                // Switch back to Drive, opt into worktrees + session move, set endpoint + model, create offer.
                await clickButtonIn(pageB, ".peer-preset-grid", "Drive");
                await pageB.evaluate(`
                    const ep = document.querySelector('.peer-subview input[inputmode="url"]');
                    if (ep) {
                        ep.value = ${JSON.stringify(nodeB.base)};
                        ep.dispatchEvent(new Event("input", { bubbles: true }));
                    }
                    const wtCb = document.querySelector('[data-peer-worktree-opt-in="true"]');
                    if (wtCb && !wtCb.checked && !wtCb.disabled) {
                        wtCb.click();
                    }
                    const trCb = document.querySelector('[data-peer-offer-allow-transfer="true"]');
                    if (trCb && !trCb.checked && !trCb.disabled) {
                        trCb.click();
                    }
                    for (const label of document.querySelectorAll(".peer-subview label")) {
                        const cb = label.querySelector("input[type='checkbox']");
                        if (!cb || cb.disabled) continue;
                        if ((label.textContent || "").includes(${JSON.stringify(ALLOWED_MODEL)}) && !cb.checked) {
                            cb.click();
                        }
                    }
                `);
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `const wt = document.querySelector('[data-peer-worktree-opt-in="true"]');
                             const tr = document.querySelector('[data-peer-offer-allow-transfer="true"]');
                             return JSON.stringify(Boolean(wt?.checked && tr?.checked));`,
                        ),
                    "allowWorktree and allowTransfer checked on B offer form",
                    5_000,
                );

                await clickButtonIn(pageB, ".peer-subview", "Create pairing code");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `const out = document.querySelector(".peer-pairing-output");
                             return JSON.stringify(Boolean(out && out.value.startsWith("pocket-pair-v1:")));`,
                        ),
                    "pairing string rendered on B",
                    10_000,
                );

                const pairingString = await inPage<string>(
                    pageB,
                    `return JSON.stringify(document.querySelector(".peer-pairing-output")?.value || "")`,
                );

                assert.ok(pairingString.startsWith("pocket-pair-v1:"));

                // 2. A pairs via Machines -> B confirms in place -> A auto-verifies Ready -> both show Session move + Git.
                await openMachinesViaMenu(pageA);
                await clickButtonIn(pageA, ".machines-sheet", "Connect to a Pi Pocket");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector(".peer-subview textarea") !== null)`,
                        ),
                    "pair textarea visible on A",
                    10_000,
                );
                await pageA.evaluate(`
                    const ta = document.querySelector(".peer-subview textarea");
                    ta.value = ${JSON.stringify(pairingString)};
                    ta.dispatchEvent(new Event("input", { bubbles: true }));
                `);
                await clickButtonIn(pageA, ".peer-subview", "Connect");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector('[data-peer-waiting-ready="true"]') !== null)`,
                        ),
                    "A post-pair fingerprint view",
                    10_000,
                );

                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `return JSON.stringify(document.querySelector(".peer-pending-card") !== null)`,
                        ),
                    "pending confirmation card on B",
                    10_000,
                );
                await clickButtonIn(pageB, ".peer-pending-card", "Confirm fingerprint");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `const card = document.querySelector("[data-incoming-link]");
                             return JSON.stringify(Boolean(card && (card.textContent || "").includes("Session move + Git")));`,
                        ),
                    "B incoming card shows Session move + Git",
                    10_000,
                );

                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const card = document.querySelector(".machines-sheet [data-peer-link]");
                             const ready = card?.querySelector(".state-ready") !== null || (card?.textContent || "").includes("Ready");
                             const hasMoveGit = (card?.textContent || "").includes("Session move + Git");
                             return JSON.stringify(Boolean(card && ready && hasMoveGit));`,
                        ),
                    "A outgoing card shows Ready and Session move + Git",
                    15_000,
                );

                const linkId = await inPage<string>(
                    pageA,
                    `return JSON.stringify(document.querySelector(".machines-sheet [data-peer-link]")?.getAttribute("data-peer-link") || "")`,
                );

                assert.ok(linkId.length > 0, "expected outgoing linkId on A");

                // Close Machines sheet on A.
                await pageA.evaluate(`
                    const closeBtn = document.querySelector('.sheet-host button[aria-label="Close"]');
                    if (closeBtn) closeBtn.click();
                `);
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector(".machines-sheet") === null)`,
                        ),
                    "Machines sheet closed on A",
                    5_000,
                );

                // 3. Guest browser on A CANNOT see "Move to paired Pocket…" or access /api/peers.
                const guest = nodeA.app.config.addUser("Guest Transfer Checker", "guest");
                const pageGuest = await browsers.open(3);

                await pageGuest.setViewport(DESKTOP);
                await pageGuest.navigate(
                    `${nodeA.base}/login?token=${encodeURIComponent(guest.token)}&next=${encodeURIComponent(`/s/${localSessionA.id}`)}`,
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageGuest,
                            `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                        ),
                    "guest browser page loaded",
                    15_000,
                );

                const guestCheck = await inPage<{
                    peersApiStatus: number;
                    transferPreviewStatus: number;
                    menuOpened: boolean;
                    hasMoveAction: boolean;
                }>(
                    pageGuest,
                    `const btn = document.querySelector(${JSON.stringify(`.session-row[data-id="${localSessionA.id}"] [data-part="session-button"]`)});
                     if (btn) {
                         btn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 120, button: 2 }));
                     }
                     await new Promise((r) => setTimeout(r, 150));
                     const menu = document.querySelector('[data-part="session-menu"]');
                     const hasMoveAction = [...document.querySelectorAll("button")].some((b) =>
                         (b.textContent || "").includes("Move to paired Pocket"),
                     );
                     const overviewRes = await fetch("/api/peers", { headers: { "X-Pocket": "1" } });
                     const previewRes = await fetch(${JSON.stringify(`/api/peers/outgoing/${linkId}/transfer/preview`)}, {
                         method: "POST",
                         headers: { "X-Pocket": "1", "Content-Type": "application/json" },
                         body: JSON.stringify({
                             sessionId: ${Number(localSessionA.id)},
                             folder: "SharedRepo",
                             model: ${JSON.stringify(ALLOWED_MODEL)},
                             includeGit: false,
                         }),
                     });
                     return JSON.stringify({
                         peersApiStatus: overviewRes.status,
                         transferPreviewStatus: previewRes.status,
                         menuOpened: menu !== null,
                         hasMoveAction,
                     });`,
                );

                assert.equal(guestCheck.menuOpened, true, "Guest session menu should open");
                assert.equal(
                    guestCheck.hasMoveAction,
                    false,
                    'Guest must NOT see "Move to paired Pocket…" in session menu',
                );
                assert.equal(guestCheck.peersApiStatus, 403, "Guest /api/peers must return 403");
                assert.equal(
                    guestCheck.transferPreviewStatus,
                    403,
                    "Guest transfer preview must return 403",
                );

                // 4. A owner opens session menu on the local session -> clicks "Move to paired Pocket…".
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector(${JSON.stringify(`.session-row[data-id="${localSessionA.id}"] [data-part="session-button"]`)}) !== null)`,
                        ),
                    "local session button visible in A sidebar",
                    10_000,
                );
                await pageA.evaluate(`
                    const btn = document.querySelector(${JSON.stringify(`.session-row[data-id="${localSessionA.id}"] [data-part="session-button"]`)});
                    btn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 120, button: 2 }));
                `);
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify([...document.querySelectorAll('[data-part="session-menu"] button')].some((b) => (b.textContent || "").includes("Move to paired Pocket")))`,
                        ),
                    '"Move to paired Pocket…" menu item visible for owner',
                    10_000,
                );
                await clickButtonIn(pageA, '[data-part="session-menu"]', "Move to paired Pocket");

                // 5. Select B machine/folder/model + Include Git, click Preview, verify exact preview rendering.
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const folderSel = document.querySelector('[data-peer-transfer-folder="true"]');
                             const modelSel = document.querySelector('[data-peer-transfer-model="true"]');
                             const gitCb = document.querySelector('[data-peer-transfer-include-git="true"]');
                             return JSON.stringify(Boolean(
                                 folderSel && [...folderSel.options].some((o) => o.value === "SharedRepo") &&
                                 modelSel && [...modelSel.options].some((o) => o.value === ${JSON.stringify(ALLOWED_MODEL)}) &&
                                 gitCb && !gitCb.disabled
                             ));`,
                        ),
                    "PeerTransferSheet loaded B folders, models, and enabled Include Git checkbox",
                    15_000,
                );

                await pageA.evaluate(`
                    const linkSel = document.querySelector('[data-peer-transfer-link="true"]');
                    if (linkSel) {
                        linkSel.value = ${JSON.stringify(linkId)};
                        linkSel.dispatchEvent(new Event("change", { bubbles: true }));
                    }
                    const folderSel = document.querySelector('[data-peer-transfer-folder="true"]');
                    if (folderSel) {
                        folderSel.value = "SharedRepo";
                        folderSel.dispatchEvent(new Event("change", { bubbles: true }));
                    }
                    const modelSel = document.querySelector('[data-peer-transfer-model="true"]');
                    if (modelSel) {
                        modelSel.value = ${JSON.stringify(ALLOWED_MODEL)};
                        modelSel.dispatchEvent(new Event("change", { bubbles: true }));
                    }
                    const gitCb = document.querySelector('[data-peer-transfer-include-git="true"]');
                    if (gitCb && !gitCb.checked) {
                        gitCb.click();
                    }
                `);
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(Boolean(document.querySelector('[data-peer-transfer-include-git="true"]')?.checked))`,
                        ),
                    "Include Git checkbox checked",
                    5_000,
                );

                await pageA.click({ selector: '[data-peer-transfer-preview-btn="true"]' });
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector('[data-peer-transfer-preview="true"]') !== null)`,
                        ),
                    "transfer preview rendered",
                    15_000,
                );

                const previewAudit = await inPage<{
                    text: string;
                    hasGitSummary: boolean;
                    hasExcludedSummary: boolean;
                    archiveChecked: boolean;
                }>(
                    pageA,
                    `const box = document.querySelector('[data-peer-transfer-preview="true"]');
                     const archiveCb = document.querySelector('[data-peer-transfer-archive-source="true"]');
                     return JSON.stringify({
                         text: box?.textContent || "",
                         hasGitSummary: box?.querySelector('[data-peer-transfer-git-summary="true"]') !== null,
                         hasExcludedSummary: box?.querySelector('[data-peer-transfer-excluded="true"]') !== null,
                         archiveChecked: Boolean(archiveCb?.checked),
                     });`,
                );

                assert.ok(
                    previewAudit.text.includes("Peer Transfer UI B"),
                    "preview must show exact destination machine name",
                );
                assert.ok(
                    previewAudit.text.includes("SharedRepo"),
                    "preview must show exact destination folder label",
                );
                assert.ok(
                    previewAudit.text.includes(ALLOWED_MODEL),
                    "preview must show exact destination model",
                );
                assert.equal(previewAudit.hasGitSummary, true, "preview must show Git summary");
                assert.ok(
                    previewAudit.text.includes("notes.txt"),
                    "preview Git summary must list tracked modified file notes.txt",
                );
                assert.equal(
                    previewAudit.hasExcludedSummary,
                    true,
                    "preview must show excluded items summary",
                );
                assert.equal(
                    previewAudit.archiveChecked,
                    false,
                    "archive local source checkbox must default unchecked",
                );

                // Changing a choice must invalidate the preview so confirmation always matches choices.
                await pageA.evaluate(`
                    const gitCb = document.querySelector('[data-peer-transfer-include-git="true"]');
                    gitCb.click();
                `);
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector('[data-peer-transfer-preview="true"]') === null)`,
                        ),
                    "changing choice clears previous preview",
                    5_000,
                );

                // Re-enable Include Git and generate fresh preview before confirming.
                await pageA.evaluate(`
                    const gitCb = document.querySelector('[data-peer-transfer-include-git="true"]');
                    if (!gitCb.checked) gitCb.click();
                `);
                await pageA.click({ selector: '[data-peer-transfer-preview-btn="true"]' });
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector('[data-peer-transfer-preview="true"]') !== null)`,
                        ),
                    "fresh transfer preview rendered",
                    15_000,
                );

                // 6. Confirm move (without archiving/deleting source) -> verify success & zero import spend.
                await pageA.click({ selector: '[data-peer-transfer-confirm-btn="true"]' });
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector('[data-peer-transfer-success="true"]') !== null)`,
                        ),
                    "transfer success banner rendered",
                    20_000,
                );

                const successAudit = await inPage<{
                    text: string;
                    worktreeBranch: string | null;
                }>(
                    pageA,
                    `const box = document.querySelector('[data-peer-transfer-success="true"]');
                     const wt = box?.querySelector('[data-peer-transfer-worktree-branch]');
                     return JSON.stringify({
                         text: box?.textContent || "",
                         worktreeBranch: wt?.getAttribute("data-peer-transfer-worktree-branch") ?? null,
                     });`,
                );

                assert.ok(
                    successAudit.worktreeBranch && successAudit.worktreeBranch.length > 0,
                    "expected worktree branch in transfer success banner",
                );
                assert.ok(
                    successAudit.text.includes("Preserved untouched"),
                    "source session must be preserved when archive checkbox was unchecked",
                );
                assert.equal(
                    bModelCalls,
                    0,
                    "ZERO model calls / zero spend must occur on B during session import",
                );

                const localAfterMove = nodeA.app
                    .sessions()
                    .find((each) => each.id === localSessionA.id);

                assert.ok(localAfterMove, "local source session on A must never be deleted");
                assert.equal(
                    Boolean(localAfterMove.archived),
                    false,
                    "local source session must remain unarchived when unchecked",
                );

                // 7. Open moved session on B via relay, verify imported conversation, and resume with a message!
                await pageA.click({ selector: '[data-peer-transfer-open-btn="true"]' });
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const view = document.querySelector('[data-part="peer-session-view"]');
                             const text = view?.textContent || "";
                             return JSON.stringify(Boolean(
                                 view &&
                                 text.includes("Please note the tracked text update before moving.") &&
                                 text.includes("Local A reply to: Please note the tracked text update before moving.")
                             ));`,
                        ),
                    "PeerSessionView shows imported conversation entries",
                    20_000,
                );

                await pageA.evaluate(`
                    const ta = document.querySelector('.peer-composer textarea');
                    ta.value = "Continue work on Peer B";
                    ta.dispatchEvent(new Event("input", { bubbles: true }));
                `);
                await clickButtonIn(pageA, ".peer-composer", "Send");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const view = document.querySelector('[data-part="peer-session-view"]');
                             return JSON.stringify(Boolean(view && (view.textContent || "").includes("Resumed on Peer B after move: confirmed")));`,
                        ),
                    "PeerSessionView renders resumed assistant reply from Peer B",
                    20_000,
                );

                assert.equal(bModelCalls, 1, "expected exactly 1 model call on B after resuming");

                const aIntegrity = await inPage<{ errors: string[]; foreignFetches: string[] }>(
                    pageA,
                    `return JSON.stringify({
                        errors: window.__transferUiErrors || [],
                        foreignFetches: window.__transferForeignFetches || [],
                    });`,
                );

                assert.deepEqual(aIntegrity.errors, [], "no unhandled browser errors on A");
                assert.deepEqual(
                    aIntegrity.foreignFetches,
                    [],
                    "no direct browser fetches to peer B",
                );

                // 8. Monotonic narrowing on B: uncheck allowTransfer -> locked off on reopen.
                await clickButtonIn(
                    pageB,
                    `[data-incoming-link="${linkId}"]`,
                    "Narrow permissions",
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `const cb = document.querySelector('[data-peer-narrow-allow-transfer="true"]');
                             return JSON.stringify(Boolean(cb && cb.checked && !cb.disabled));`,
                        ),
                    "PeerNarrowView allowTransfer checkbox enabled and checked",
                    10_000,
                );
                await pageB.evaluate(`
                    const cb = document.querySelector('[data-peer-narrow-allow-transfer="true"]');
                    if (cb && cb.checked) cb.click();
                `);
                await clickButtonIn(pageB, ".peer-subview", "Apply narrowed ceiling");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `const card = document.querySelector(${JSON.stringify(`[data-incoming-link="${linkId}"]`)});
                             return JSON.stringify(Boolean(card && card.querySelector('[data-peer-transfer-status]') === null));`,
                        ),
                    "B incoming card no longer shows Session move enabled after narrowing",
                    10_000,
                );

                await clickButtonIn(
                    pageB,
                    `[data-incoming-link="${linkId}"]`,
                    "Narrow permissions",
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageB,
                            `const cb = document.querySelector('[data-peer-narrow-allow-transfer="true"]');
                             return JSON.stringify(Boolean(cb && cb.disabled && !cb.checked));`,
                        ),
                    "PeerNarrowView locks allowTransfer off on reopen",
                    10_000,
                );
            } finally {
                await releaseBag(bag);
            }
        },
    );

    test(
        "pending receipt handle persists across reload, preserves recovery guidance on uncertain/not-found/denied, and reconciles after source drift without auto-archiving A",
        { skip: skipReason, timeout: 60_000 },
        async () => {
            const bag = makeBag();

            try {
                const sandboxDir = mkdtempSync(join(root, "peer-transfer-ui-reconcile-"));

                bag.tempDirs.push(sandboxDir);

                const { repoA, repoB } = createSharedSyntheticGitRepos(sandboxDir);
                let bModelCalls = 0;

                const nodeA = await openNode(bag, {
                    dataDir: join(sandboxDir, "a-data"),
                    cwd: repoA,
                    displayName: "Home Reconcile UI A",
                    script: (ctx) => {
                        const { text } = lastText(ctx as never);

                        return fauxAssistantMessage([fauxText(`Local A reply to: ${text}`)]);
                    },
                });
                const nodeB = await openNode(bag, {
                    dataDir: join(sandboxDir, "b-data"),
                    cwd: repoB,
                    displayName: "Peer Reconcile UI B",
                    peerFolderBindings: { SharedRepo: repoB },
                    script: () => {
                        bModelCalls += 1;

                        return fauxAssistantMessage([fauxText("Unexpected model call on B")]);
                    },
                });

                // Pair, confirm, and probe via API for fast deterministic setup.
                await pairTransferNodesViaApi(nodeA, nodeB, repoB);

                nodeA.app.config.lastModel = {
                    provider: "faux",
                    modelId: "faux-1",
                    thinkingLevel: "off",
                };

                const sentinelTranscript = "UNIQUE_SENSITIVE_TRANSCRIPT_PHRASE_991";
                const sentinelGitEdit = "UNIQUE_GIT_DIFF_LINE_992";
                const localSessionA = await nodeA.app.commands.createSession(owner(nodeA.app), {
                    cwd: repoA,
                    title: "Reconcile Reload Session",
                });

                await nodeA.app.commands.configure(localSessionA.id, owner(nodeA.app), {
                    model: { provider: "faux", modelId: "faux-1" },
                    thinkingLevel: "off",
                });
                await say(nodeA.app, localSessionA.id, sentinelTranscript);
                writeFileSync(
                    join(repoA, "notes.txt"),
                    `base line 1\nbase line 2\n${sentinelGitEdit}\n`,
                    "utf8",
                );

                // Intercept A's peerClient.transferSession once so B genuinely commits and the reply is lost.
                const peerClientA = nodeA.app.peerClient();
                const origTransferSession = peerClientA.transferSession.bind(peerClientA);
                let droppedOnce = false;
                let committedRemoteId = 0;

                peerClientA.transferSession = async (...args) => {
                    const committed = await origTransferSession(...args);

                    if (!droppedOnce) {
                        droppedOnce = true;
                        committedRemoteId = committed.sessionId;

                        throw new PeerProtocolError(
                            "TRANSPORT_TIMEOUT",
                            504,
                            "Simulated lost reply after B committed.",
                        );
                    }

                    return committed;
                };

                const browserDir = mkdtempSync(join(root, "peer-transfer-ui-reconcile-browser-"));

                bag.tempDirs.push(browserDir);

                const browsers = new Browsers({
                    dataDir: browserDir,
                    load: async () => undefined,
                    save: () => {},
                });

                bag.browsers.push(browsers);

                const pageA = await browsers.open(1);

                await pageA.setViewport(DESKTOP);
                await pageA.navigate(
                    `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent(`/s/${localSessionA.id}`)}`,
                );
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                        ),
                    "pageA loaded",
                    15_000,
                );
                await installSingleOriginGuard(pageA);

                try {
                    await openMoveSheetForSession(pageA, localSessionA.id);
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `const folderSel = document.querySelector('[data-peer-transfer-folder="true"]');
                                 const modelSel = document.querySelector('[data-peer-transfer-model="true"]');
                                 const gitCb = document.querySelector('[data-peer-transfer-include-git="true"]');
                                 return JSON.stringify(Boolean(
                                     folderSel && [...folderSel.options].some((o) => o.value === "SharedRepo") &&
                                     modelSel && [...modelSel.options].some((o) => o.value === ${JSON.stringify(ALLOWED_MODEL)}) &&
                                     gitCb && !gitCb.disabled
                                 ));`,
                            ),
                        "PeerTransferSheet loaded B folders, models, and Git checkbox",
                        15_000,
                    );

                    await pageA.evaluate(`
                        const gitCb = document.querySelector('[data-peer-transfer-include-git="true"]');
                        if (gitCb && !gitCb.checked) gitCb.click();
                    `);
                    await pageA.click({ selector: '[data-peer-transfer-preview-btn="true"]' });
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `return JSON.stringify(document.querySelector('[data-peer-transfer-preview="true"]') !== null)`,
                            ),
                        "preview rendered",
                        15_000,
                    );

                    // Check "Archive local source" to prove changed A is NEVER auto-archived on reconcile.
                    await pageA.evaluate(`
                        const archiveCb = document.querySelector('[data-peer-transfer-archive-source="true"]');
                        if (archiveCb && !archiveCb.checked) archiveCb.click();
                    `);
                    await pageA.click({ selector: '[data-peer-transfer-confirm-btn="true"]' });

                    // Confirm receives simulated 504 after B genuinely commits -> uncertain recovery box renders.
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `return JSON.stringify(document.querySelector('[data-peer-transfer-uncertain="true"]') !== null)`,
                            ),
                        "uncertain move recovery panel rendered",
                        15_000,
                    );
                } finally {
                    peerClientA.transferSession = origTransferSession;
                }

                assert.ok(committedRemoteId >= 1, "B must have committed the transfer");

                // Inspect sessionStorage handle: must persist nonsecret metadata ONLY (zero transcript/diff/token).
                const savedHandleAudit = await inPage<{
                    opKey: string | null;
                    storageDump: string;
                    keyCount: number;
                }>(
                    pageA,
                    `const keys = Object.keys(sessionStorage).filter((k) => k.startsWith("pocket.peerTransfer.pending.v1."));
                     const dump = keys.map((k) => sessionStorage.getItem(k) || "").join("\\n");
                     const opEl = document.querySelector('[data-peer-transfer-pending-opkey]');
                     return JSON.stringify({
                         opKey: opEl?.getAttribute("data-peer-transfer-pending-opkey") ?? null,
                         storageDump: dump,
                         keyCount: keys.length,
                     });`,
                );

                assert.equal(savedHandleAudit.keyCount, 1);
                assert.ok(savedHandleAudit.opKey && savedHandleAudit.opKey.length >= 16);
                assert.equal(savedHandleAudit.storageDump.includes(sentinelTranscript), false);
                assert.equal(savedHandleAudit.storageDump.includes(sentinelGitEdit), false);
                assert.equal(
                    savedHandleAudit.storageDump.includes(nodeA.app.config.ownerToken),
                    false,
                );

                // Mutate BOTH source A transcript AND Git working tree, then verify `not_found` ->
                // "Resend move (same key)" hitting real `409 SOURCE_MODIFIED` preserves pending handle
                // with `outcome="drift"` (never discarding recovery state) across a full page reload!
                await nodeA.app.harness.commit(async (tx) => {
                    await tx.appendEntry(UserEntry, localSessionA.id as unknown as ConversationId, {
                        model: [
                            {
                                role: "user",
                                content: [{ type: "text", text: "Post-timeout local edit on A" }],
                                timestamp: Date.now(),
                            },
                        ],
                    });
                }, BACKGROUND_CONTEXT);
                writeFileSync(
                    join(repoA, "notes.txt"),
                    `base line 1\nbase line 2\n${sentinelGitEdit}\nlocal drift after timeout\n`,
                    "utf8",
                );

                await pageA.evaluate(`
                    window.__oneShotNotFound = true;
                    const prevFetch0 = window.fetch.bind(window);
                    window.fetch = (input, init) => {
                        const url = typeof input === "string" ? input : input?.url ?? "";
                        if (url.includes("/transfer/reconcile") && window.__oneShotNotFound) {
                            window.__oneShotNotFound = false;
                            return Promise.resolve(
                                new Response(
                                    JSON.stringify({
                                        ok: false,
                                        found: false,
                                        status: "not_found",
                                        code: "RECEIPT_NOT_FOUND",
                                        error: "No completed move receipt was found on Peer Reconcile UI B.",
                                    }),
                                    { status: 404, headers: { "content-type": "application/json" } },
                                ),
                            );
                        }
                        return prevFetch0(input, init);
                    };
                `);
                await pageA.click({ selector: '[data-peer-transfer-reconcile-btn="true"]' });
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const box = document.querySelector('[data-peer-transfer-uncertain="true"]');
                             const resendBtn = document.querySelector('[data-peer-transfer-resend-btn="true"]');
                             return JSON.stringify(Boolean(
                                 box &&
                                 box.getAttribute("data-peer-transfer-reconcile-outcome") === "not_found" &&
                                 resendBtn &&
                                 !resendBtn.disabled
                             ));`,
                        ),
                    "not_found outcome rendered with Resend button",
                    10_000,
                );
                await pageA.click({ selector: '[data-peer-transfer-resend-btn="true"]' });
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const box = document.querySelector('[data-peer-transfer-uncertain="true"]');
                             return JSON.stringify(Boolean(
                                 box &&
                                 box.getAttribute("data-peer-transfer-reconcile-outcome") === "drift" &&
                                 document.querySelector('[data-peer-transfer-resend-btn="true"]') === null
                             ));`,
                        ),
                    "SOURCE_MODIFIED on resend preserves pending handle with drift outcome and hides resend",
                    10_000,
                );

                // Reload pageA and reopen Move sheet -> persisted pending handle must restore automatically!
                await pageA.navigate(`${nodeA.base}/s/${localSessionA.id}`);
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                        ),
                    "pageA reloaded",
                    15_000,
                );
                await installSingleOriginGuard(pageA);
                await openMoveSheetForSession(pageA, localSessionA.id);

                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `const box = document.querySelector('[data-peer-transfer-uncertain="true"]');
                             const opEl = document.querySelector('[data-peer-transfer-pending-opkey]');
                             return JSON.stringify(Boolean(
                                 box &&
                                 box.getAttribute("data-peer-transfer-reconcile-outcome") === "drift" &&
                                 opEl?.getAttribute("data-peer-transfer-pending-opkey") === ${JSON.stringify(savedHandleAudit.opKey)} &&
                                 document.querySelector('[data-peer-transfer-resend-btn="true"]') === null
                             ));`,
                        ),
                    "pending transfer handle with drift state restored from sessionStorage after reload without resend",
                    15_000,
                );

                // Exercise uncertain, not_found, and denied reconcile responses via browser fetch stub ->
                // NONE may report false success and ALL must preserve pending retry + recovery guidance.
                // Post-reload live not_found (with preview === null) enables Resend; clicking Resend on
                // drifted source A must hit real 409 SOURCE_MODIFIED, transition to drift, hide resend,
                // preserve the pending handle, and never archive source A.
                await pageA.evaluate(`
                    window.__reconcileStubQueue = [
                        { status: 503, body: { error: "Temporary gateway outage", code: "TRANSPORT_ERROR" } },
                        { status: 404, body: { ok: false, found: false, status: "not_found", code: "RECEIPT_NOT_FOUND", error: "No completed move receipt was found on Peer Reconcile UI B." } },
                        { status: 403, body: { error: "This peer link does not currently support confirmed session moves.", code: "SCOPE_FORBIDDEN" } },
                    ];
                    window.__postReloadConfirmResults = [];
                    const prevFetch = window.fetch.bind(window);
                    window.fetch = (input, init) => {
                        const url = typeof input === "string" ? input : input?.url ?? "";
                        if (url.includes("/transfer/reconcile") && window.__reconcileStubQueue.length > 0) {
                            const next = window.__reconcileStubQueue.shift();
                            return Promise.resolve(
                                new Response(JSON.stringify(next.body), {
                                    status: next.status,
                                    headers: { "content-type": "application/json" },
                                }),
                            );
                        }
                        if (url.includes("/transfer/confirm")) {
                            return prevFetch(input, init).then(async (res) => {
                                let code = null;
                                try {
                                    const body = await res.clone().json();
                                    code = body?.code ?? null;
                                } catch {}
                                window.__postReloadConfirmResults.push({ status: res.status, code });
                                return res;
                            });
                        }
                        return prevFetch(input, init);
                    };
                `);

                for (const expectedOutcome of ["uncertain", "not_found", "denied"] as const) {
                    await pageA.click({ selector: '[data-peer-transfer-reconcile-btn="true"]' });
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `const box = document.querySelector('[data-peer-transfer-uncertain="true"]');
                                 const btn = document.querySelector('[data-peer-transfer-reconcile-btn="true"]');
                                 return JSON.stringify(Boolean(
                                     box &&
                                     btn &&
                                     !btn.disabled &&
                                     box.getAttribute("data-peer-transfer-reconcile-outcome") === ${JSON.stringify(expectedOutcome)}
                                 ));`,
                            ),
                        `reconcile outcome "${expectedOutcome}" rendered with recovery guidance preserved`,
                        10_000,
                    );

                    const stateAudit = await inPage<{
                        hasSuccess: boolean;
                        hasResendBtn: boolean;
                        resendDisabled: boolean;
                        opKey: string | null;
                        persistedCount: number;
                    }>(
                        pageA,
                        `const resendBtn = document.querySelector('[data-peer-transfer-resend-btn="true"]');
                         return JSON.stringify({
                             hasSuccess: document.querySelector('[data-peer-transfer-success="true"]') !== null,
                             hasResendBtn: resendBtn !== null,
                             resendDisabled: Boolean(resendBtn?.disabled),
                             opKey: document.querySelector('[data-peer-transfer-pending-opkey]')?.getAttribute("data-peer-transfer-pending-opkey") ?? null,
                             persistedCount: Object.keys(sessionStorage).filter((k) => k.startsWith("pocket.peerTransfer.pending.v1.")).length,
                         });`,
                    );

                    assert.equal(
                        stateAudit.hasSuccess,
                        false,
                        `${expectedOutcome} must never falsely report success`,
                    );
                    assert.equal(
                        stateAudit.opKey,
                        savedHandleAudit.opKey,
                        `${expectedOutcome} must preserve the exact pending operationKey`,
                    );
                    assert.equal(
                        stateAudit.persistedCount,
                        1,
                        `${expectedOutcome} must preserve the persisted handle`,
                    );

                    if (expectedOutcome === "not_found") {
                        assert.equal(
                            stateAudit.hasResendBtn,
                            true,
                            "post-reload live not_found must render Resend button even with preview === null",
                        );
                        assert.equal(
                            stateAudit.resendDisabled,
                            false,
                            "post-reload live not_found Resend button must be enabled",
                        );

                        await pageA.click({ selector: '[data-peer-transfer-resend-btn="true"]' });
                        await until(
                            async () =>
                                await inPage<boolean>(
                                    pageA,
                                    `const box = document.querySelector('[data-peer-transfer-uncertain="true"]');
                                     const reconcileBtn = document.querySelector('[data-peer-transfer-reconcile-btn="true"]');
                                     return JSON.stringify(Boolean(
                                         box &&
                                         reconcileBtn &&
                                         !reconcileBtn.disabled &&
                                         box.getAttribute("data-peer-transfer-reconcile-outcome") === "drift"
                                     ));`,
                                ),
                            "post-reload resend on drifted source transitions to drift outcome",
                            10_000,
                        );

                        const driftAudit = await inPage<{
                            hasSuccess: boolean;
                            hasResendBtn: boolean;
                            opKey: string | null;
                            persistedCount: number;
                            confirmResults: { status: number; code: string | null }[];
                        }>(
                            pageA,
                            `return JSON.stringify({
                                hasSuccess: document.querySelector('[data-peer-transfer-success="true"]') !== null,
                                hasResendBtn: document.querySelector('[data-peer-transfer-resend-btn="true"]') !== null,
                                opKey: document.querySelector('[data-peer-transfer-pending-opkey]')?.getAttribute("data-peer-transfer-pending-opkey") ?? null,
                                persistedCount: Object.keys(sessionStorage).filter((k) => k.startsWith("pocket.peerTransfer.pending.v1.")).length,
                                confirmResults: window.__postReloadConfirmResults || [],
                            });`,
                        );

                        assert.deepEqual(
                            driftAudit.confirmResults,
                            [{ status: 409, code: "SOURCE_MODIFIED" }],
                            "post-reload resend on drifted source must hit real 409 SOURCE_MODIFIED",
                        );
                        assert.equal(
                            driftAudit.hasResendBtn,
                            false,
                            "drift outcome must hide Resend button",
                        );
                        assert.equal(
                            driftAudit.hasSuccess,
                            false,
                            "drift outcome must not imply committed success",
                        );
                        assert.equal(
                            driftAudit.opKey,
                            savedHandleAudit.opKey,
                            "drift outcome must preserve the exact pending operationKey",
                        );
                        assert.equal(
                            driftAudit.persistedCount,
                            1,
                            "drift outcome must preserve the persisted handle",
                        );

                        const aDriftSnap = await nodeA.app.harness.snapshot(
                            SessionsDoc,
                            BACKGROUND_CONTEXT,
                        );

                        assert.equal(
                            aDriftSnap?.items[String(localSessionA.id)]?.archived,
                            undefined,
                            "post-reload resend drift must never archive local source A",
                        );
                    } else {
                        assert.equal(
                            stateAudit.hasResendBtn,
                            false,
                            `${expectedOutcome} must never render Resend button`,
                        );
                    }
                }

                // Now queue is empty -> clicking Check arrival hits REAL A -> REAL B signed receipt lookup!
                await pageA.click({ selector: '[data-peer-transfer-reconcile-btn="true"]' });
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify(document.querySelector('[data-peer-transfer-success="true"]') !== null)`,
                        ),
                    "real signed receipt reconciliation succeeded despite source drift",
                    20_000,
                );

                const finalAudit = await inPage<{
                    text: string;
                    hasReconciledSourceNote: boolean;
                    hasResendBtn: boolean;
                    worktreeBranch: string | null;
                    remainingPendingKeys: number;
                    errors: string[];
                    foreignFetches: string[];
                }>(
                    pageA,
                    `const box = document.querySelector('[data-peer-transfer-success="true"]');
                     const wt = box?.querySelector('[data-peer-transfer-worktree-branch]');
                     return JSON.stringify({
                         text: box?.textContent || "",
                         hasReconciledSourceNote: box?.querySelector('[data-peer-transfer-reconciled-source="true"]') !== null,
                         hasResendBtn: document.querySelector('[data-peer-transfer-resend-btn="true"]') !== null,
                         worktreeBranch: wt?.getAttribute("data-peer-transfer-worktree-branch") ?? null,
                         remainingPendingKeys: Object.keys(sessionStorage).filter((k) => k.startsWith("pocket.peerTransfer.pending.v1.")).length,
                         errors: window.__transferUiErrors || [],
                         foreignFetches: window.__transferForeignFetches || [],
                     });`,
                );

                assert.ok(finalAudit.text.includes("Replayed (no duplicate)"));
                assert.ok(finalAudit.text.includes(`#${committedRemoteId}`));
                assert.equal(finalAudit.hasReconciledSourceNote, true);
                assert.equal(
                    finalAudit.hasResendBtn,
                    false,
                    "committed transfer must never render Resend button",
                );
                assert.ok(finalAudit.worktreeBranch && finalAudit.worktreeBranch.length > 0);
                assert.equal(finalAudit.remainingPendingKeys, 0);
                assert.deepEqual(finalAudit.errors, []);
                assert.deepEqual(finalAudit.foreignFetches, []);

                // Verify server state: ONLY ONE session on B, 0 model calls on B, changed source A NOT archived!
                const bSnap = await nodeB.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);

                assert.equal(Object.keys(bSnap?.items ?? {}).length, 1);
                assert.equal(bModelCalls, 0);

                const aSnap = await nodeA.app.harness.snapshot(SessionsDoc, BACKGROUND_CONTEXT);

                assert.equal(aSnap?.items[String(localSessionA.id)]?.archived, undefined);
            } finally {
                await releaseBag(bag);
            }
        },
    );

    test(
        "reload -> live receipt lookup not_found -> explicit resend (same key) creates one destination session without auto-send",
        { skip: skipReason, timeout: 60_000 },
        async () => {
            const bag = makeBag();

            try {
                const sandboxDir = mkdtempSync(join(root, "peer-transfer-ui-resend-"));

                bag.tempDirs.push(sandboxDir);

                const { repoA, repoB } = createSharedSyntheticGitRepos(sandboxDir);
                let bModelCalls = 0;

                const nodeA = await openNode(bag, {
                    dataDir: join(sandboxDir, "a-data"),
                    cwd: repoA,
                    displayName: "Home Resend UI A",
                    script: (ctx) => {
                        const { text } = lastText(ctx as never);

                        return fauxAssistantMessage([fauxText(`Local A reply to: ${text}`)]);
                    },
                });
                const nodeB = await openNode(bag, {
                    dataDir: join(sandboxDir, "b-data"),
                    cwd: repoB,
                    displayName: "Peer Resend UI B",
                    peerFolderBindings: { SharedRepo: repoB },
                    script: () => {
                        bModelCalls += 1;

                        return fauxAssistantMessage([fauxText("Unexpected model call on B")]);
                    },
                });

                await pairTransferNodesViaApi(nodeA, nodeB, repoB);

                nodeA.app.config.lastModel = {
                    provider: "faux",
                    modelId: "faux-1",
                    thinkingLevel: "off",
                };

                const sentinelTranscript = "UNIQUE_RESEND_TRANSCRIPT_PHRASE_993";
                const sentinelGitEdit = "UNIQUE_RESEND_GIT_DIFF_LINE_994";
                const localSessionA = await nodeA.app.commands.createSession(owner(nodeA.app), {
                    cwd: repoA,
                    title: "Reload Resend Session",
                });

                await nodeA.app.commands.configure(localSessionA.id, owner(nodeA.app), {
                    model: { provider: "faux", modelId: "faux-1" },
                    thinkingLevel: "off",
                });
                await say(nodeA.app, localSessionA.id, sentinelTranscript);
                writeFileSync(
                    join(repoA, "notes.txt"),
                    `base line 1\nbase line 2\n${sentinelGitEdit}\n`,
                    "utf8",
                );

                // Drop the initial move ONCE before calling origTransferSession so peer B never receives it,
                // and record every operationKey that reaches origTransferSession.
                const peerClientA = nodeA.app.peerClient();
                const origTransferSession = peerClientA.transferSession.bind(peerClientA);
                const observedOpKeys: string[] = [];
                let droppedBeforeSend = false;

                peerClientA.transferSession = async (targetLinkId, rawInput, options) => {
                    if (!droppedBeforeSend) {
                        droppedBeforeSend = true;

                        throw new PeerProtocolError(
                            "TRANSPORT_TIMEOUT",
                            504,
                            "Simulated transport drop before peer B received transfer.",
                        );
                    }

                    const opKey = (rawInput as { operationKey?: string } | undefined)?.operationKey;

                    if (typeof opKey === "string") {
                        observedOpKeys.push(opKey);
                    }

                    return await origTransferSession(targetLinkId, rawInput, options);
                };

                try {
                    const browserDir = mkdtempSync(join(root, "peer-transfer-ui-resend-browser-"));

                    bag.tempDirs.push(browserDir);

                    const browsers = new Browsers({
                        dataDir: browserDir,
                        load: async () => undefined,
                        save: () => {},
                    });

                    bag.browsers.push(browsers);

                    const pageA = await browsers.open(1);

                    await pageA.setViewport(DESKTOP);
                    await pageA.navigate(
                        `${nodeA.base}/login?token=${encodeURIComponent(nodeA.app.config.ownerToken)}&next=${encodeURIComponent(`/s/${localSessionA.id}`)}`,
                    );
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                            ),
                        "pageA loaded",
                        15_000,
                    );
                    await installSingleOriginGuard(pageA);

                    // 1. Preview with Include Git and confirm -> hits simulated 504 before B receives it.
                    await openMoveSheetForSession(pageA, localSessionA.id);
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `const folderSel = document.querySelector('[data-peer-transfer-folder="true"]');
                                 const modelSel = document.querySelector('[data-peer-transfer-model="true"]');
                                 const gitCb = document.querySelector('[data-peer-transfer-include-git="true"]');
                                 return JSON.stringify(Boolean(
                                     folderSel && [...folderSel.options].some((o) => o.value === "SharedRepo") &&
                                     modelSel && [...modelSel.options].some((o) => o.value === ${JSON.stringify(ALLOWED_MODEL)}) &&
                                     gitCb && !gitCb.disabled
                                 ));`,
                            ),
                        "PeerTransferSheet loaded B folders, models, and Git checkbox",
                        15_000,
                    );

                    await pageA.evaluate(`
                        const gitCb = document.querySelector('[data-peer-transfer-include-git="true"]');
                        if (gitCb && !gitCb.checked) gitCb.click();
                    `);
                    await pageA.click({ selector: '[data-peer-transfer-preview-btn="true"]' });
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `return JSON.stringify(document.querySelector('[data-peer-transfer-preview="true"]') !== null)`,
                            ),
                        "transfer preview rendered",
                        15_000,
                    );

                    await pageA.click({ selector: '[data-peer-transfer-confirm-btn="true"]' });
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `const box = document.querySelector('[data-peer-transfer-uncertain="true"]');
                                 return JSON.stringify(Boolean(
                                     box &&
                                     box.getAttribute("data-peer-transfer-reconcile-outcome") === "uncertain"
                                 ));`,
                            ),
                        "uncertain recovery box rendered after pre-send 504",
                        15_000,
                    );

                    const savedHandleAudit = await inPage<{
                        opKey: string | null;
                        storageDump: string;
                        keyCount: number;
                        hasResendBtn: boolean;
                        errors: string[];
                        foreignFetches: string[];
                    }>(
                        pageA,
                        `const keys = Object.keys(sessionStorage).filter((k) => k.startsWith("pocket.peerTransfer.pending.v1."));
                         const dump = keys.map((k) => sessionStorage.getItem(k) || "").join("\\n");
                         return JSON.stringify({
                             opKey: document.querySelector('[data-peer-transfer-pending-opkey]')?.getAttribute("data-peer-transfer-pending-opkey") ?? null,
                             storageDump: dump,
                             keyCount: keys.length,
                             hasResendBtn: document.querySelector('[data-peer-transfer-resend-btn="true"]') !== null,
                             errors: window.__transferUiErrors || [],
                             foreignFetches: window.__transferForeignFetches || [],
                         });`,
                    );

                    assert.equal(savedHandleAudit.keyCount, 1);
                    assert.ok(savedHandleAudit.opKey && savedHandleAudit.opKey.length >= 16);
                    assert.equal(savedHandleAudit.storageDump.includes(sentinelTranscript), false);
                    assert.equal(savedHandleAudit.storageDump.includes(sentinelGitEdit), false);
                    assert.equal(
                        savedHandleAudit.storageDump.includes(nodeA.app.config.ownerToken),
                        false,
                    );
                    assert.equal(
                        savedHandleAudit.hasResendBtn,
                        false,
                        "uncertain outcome must not render Resend button",
                    );
                    assert.deepEqual(savedHandleAudit.errors, []);
                    assert.deepEqual(savedHandleAudit.foreignFetches, []);
                    assert.equal(observedOpKeys.length, 0);

                    const bSnapBeforeReload = await nodeB.app.harness.snapshot(
                        SessionsDoc,
                        BACKGROUND_CONTEXT,
                    );

                    assert.equal(Object.keys(bSnapBeforeReload?.items ?? {}).length, 0);

                    // 2. Reload pageA (preview === null) and reopen Move sheet -> restores uncertain,
                    //    no Resend button, no automatic send.
                    await pageA.navigate(`${nodeA.base}/s/${localSessionA.id}`);
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                            ),
                        "pageA reloaded (first reload)",
                        15_000,
                    );
                    await installSingleOriginGuard(pageA);
                    await openMoveSheetForSession(pageA, localSessionA.id);

                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `const box = document.querySelector('[data-peer-transfer-uncertain="true"]');
                                 const reconcileBtn = document.querySelector('[data-peer-transfer-reconcile-btn="true"]');
                                 const opEl = document.querySelector('[data-peer-transfer-pending-opkey]');
                                 return JSON.stringify(Boolean(
                                     box &&
                                     reconcileBtn &&
                                     !reconcileBtn.disabled &&
                                     box.getAttribute("data-peer-transfer-reconcile-outcome") === "uncertain" &&
                                     opEl?.getAttribute("data-peer-transfer-pending-opkey") === ${JSON.stringify(savedHandleAudit.opKey)}
                                 ));`,
                            ),
                        "restored uncertain pending handle after reload",
                        15_000,
                    );

                    const afterReload1 = await inPage<{
                        hasResendBtn: boolean;
                        hasSuccess: boolean;
                    }>(
                        pageA,
                        `return JSON.stringify({
                            hasResendBtn: document.querySelector('[data-peer-transfer-resend-btn="true"]') !== null,
                            hasSuccess: document.querySelector('[data-peer-transfer-success="true"]') !== null,
                        });`,
                    );

                    assert.equal(
                        afterReload1.hasResendBtn,
                        false,
                        "reloaded uncertain handle must hide Resend button",
                    );
                    assert.equal(afterReload1.hasSuccess, false);
                    assert.equal(
                        observedOpKeys.length,
                        0,
                        "reloading pending handle must never auto-send",
                    );

                    const bSnapAfterReload1 = await nodeB.app.harness.snapshot(
                        SessionsDoc,
                        BACKGROUND_CONTEXT,
                    );

                    assert.equal(Object.keys(bSnapAfterReload1?.items ?? {}).length, 0);

                    // 3. Click reconcile -> hits REAL A -> REAL B receipt lookup -> genuine not_found
                    //    enables Resend button even though preview === null.
                    await pageA.click({ selector: '[data-peer-transfer-reconcile-btn="true"]' });
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `const box = document.querySelector('[data-peer-transfer-uncertain="true"]');
                                 const reconcileBtn = document.querySelector('[data-peer-transfer-reconcile-btn="true"]');
                                 const resendBtn = document.querySelector('[data-peer-transfer-resend-btn="true"]');
                                 return JSON.stringify(Boolean(
                                     box &&
                                     reconcileBtn &&
                                     !reconcileBtn.disabled &&
                                     box.getAttribute("data-peer-transfer-reconcile-outcome") === "not_found" &&
                                     resendBtn &&
                                     !resendBtn.disabled
                                 ));`,
                            ),
                        "live not_found receipt lookup exposes enabled Resend button after reload",
                        15_000,
                    );

                    const afterLookup1 = await inPage<{
                        opKey: string | null;
                        storageDump: string;
                        errors: string[];
                        foreignFetches: string[];
                    }>(
                        pageA,
                        `const keys = Object.keys(sessionStorage).filter((k) => k.startsWith("pocket.peerTransfer.pending.v1."));
                         return JSON.stringify({
                             opKey: document.querySelector('[data-peer-transfer-pending-opkey]')?.getAttribute("data-peer-transfer-pending-opkey") ?? null,
                             storageDump: keys.map((k) => sessionStorage.getItem(k) || "").join("\\n"),
                             errors: window.__transferUiErrors || [],
                             foreignFetches: window.__transferForeignFetches || [],
                         });`,
                    );

                    assert.equal(afterLookup1.opKey, savedHandleAudit.opKey);
                    assert.ok(
                        afterLookup1.storageDump.includes('"outcome":"not_found"'),
                        "not_found outcome should be persisted in sessionStorage",
                    );
                    assert.deepEqual(afterLookup1.errors, []);
                    assert.deepEqual(afterLookup1.foreignFetches, []);
                    assert.equal(observedOpKeys.length, 0);

                    const bSnapAfterLookup1 = await nodeB.app.harness.snapshot(
                        SessionsDoc,
                        BACKGROUND_CONTEXT,
                    );

                    assert.equal(Object.keys(bSnapAfterLookup1?.items ?? {}).length, 0);

                    // 4. Reload pageA again while outcome="not_found" is persisted in sessionStorage ->
                    //    Resend button MUST stay hidden until a fresh live receipt lookup returns not_found.
                    await pageA.navigate(`${nodeA.base}/s/${localSessionA.id}`);
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                            ),
                        "pageA reloaded (second reload with persisted not_found)",
                        15_000,
                    );
                    await installSingleOriginGuard(pageA);
                    await openMoveSheetForSession(pageA, localSessionA.id);

                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `const box = document.querySelector('[data-peer-transfer-uncertain="true"]');
                                 const reconcileBtn = document.querySelector('[data-peer-transfer-reconcile-btn="true"]');
                                 const opEl = document.querySelector('[data-peer-transfer-pending-opkey]');
                                 return JSON.stringify(Boolean(
                                     box &&
                                     reconcileBtn &&
                                     !reconcileBtn.disabled &&
                                     opEl?.getAttribute("data-peer-transfer-pending-opkey") === ${JSON.stringify(savedHandleAudit.opKey)}
                                 ));`,
                            ),
                        "persisted not_found handle restored after second reload",
                        15_000,
                    );

                    const afterReload2 = await inPage<{
                        hasResendBtn: boolean;
                        hasSuccess: boolean;
                    }>(
                        pageA,
                        `return JSON.stringify({
                            hasResendBtn: document.querySelector('[data-peer-transfer-resend-btn="true"]') !== null,
                            hasSuccess: document.querySelector('[data-peer-transfer-success="true"]') !== null,
                        });`,
                    );

                    assert.equal(
                        afterReload2.hasResendBtn,
                        false,
                        "reloading persisted not_found must hide Resend button until a fresh live receipt lookup runs",
                    );
                    assert.equal(afterReload2.hasSuccess, false);
                    assert.equal(observedOpKeys.length, 0, "second reload must never auto-send");

                    // Click "Check receipt again" -> fresh live not_found restores Resend button.
                    await pageA.click({ selector: '[data-peer-transfer-reconcile-btn="true"]' });
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `const box = document.querySelector('[data-peer-transfer-uncertain="true"]');
                                 const reconcileBtn = document.querySelector('[data-peer-transfer-reconcile-btn="true"]');
                                 const resendBtn = document.querySelector('[data-peer-transfer-resend-btn="true"]');
                                 return JSON.stringify(Boolean(
                                     box &&
                                     reconcileBtn &&
                                     !reconcileBtn.disabled &&
                                     box.getAttribute("data-peer-transfer-reconcile-outcome") === "not_found" &&
                                     resendBtn &&
                                     !resendBtn.disabled
                                 ));`,
                            ),
                        "fresh live not_found lookup after second reload restores Resend button",
                        15_000,
                    );

                    assert.equal(observedOpKeys.length, 0);

                    // 5. Explicit Resend ("Resend move (same key)") -> hits REAL /transfer/confirm
                    //    with exact same operationKey and creates exactly one session on B.
                    await pageA.click({ selector: '[data-peer-transfer-resend-btn="true"]' });
                    await until(
                        async () =>
                            await inPage<boolean>(
                                pageA,
                                `return JSON.stringify(document.querySelector('[data-peer-transfer-success="true"]') !== null)`,
                            ),
                        "explicit resend succeeded with transfer success banner",
                        20_000,
                    );

                    const finalAudit = await inPage<{
                        text: string;
                        hasResendBtn: boolean;
                        worktreeBranch: string | null;
                        remainingPendingKeys: number;
                        errors: string[];
                        foreignFetches: string[];
                    }>(
                        pageA,
                        `const box = document.querySelector('[data-peer-transfer-success="true"]');
                         const wt = box?.querySelector('[data-peer-transfer-worktree-branch]');
                         return JSON.stringify({
                             text: box?.textContent || "",
                             hasResendBtn: document.querySelector('[data-peer-transfer-resend-btn="true"]') !== null,
                             worktreeBranch: wt?.getAttribute("data-peer-transfer-worktree-branch") ?? null,
                             remainingPendingKeys: Object.keys(sessionStorage).filter((k) => k.startsWith("pocket.peerTransfer.pending.v1.")).length,
                             errors: window.__transferUiErrors || [],
                             foreignFetches: window.__transferForeignFetches || [],
                         });`,
                    );

                    assert.deepEqual(
                        observedOpKeys,
                        [savedHandleAudit.opKey],
                        "explicit resend must send exactly once using the exact saved operationKey",
                    );

                    const bSnapFinal = await nodeB.app.harness.snapshot(
                        SessionsDoc,
                        BACKGROUND_CONTEXT,
                    );
                    const bSessionIds = Object.keys(bSnapFinal?.items ?? {});

                    assert.equal(bSessionIds.length, 1, "peer B must have exactly 1 session");
                    assert.ok(
                        finalAudit.text.includes(`#${bSessionIds[0]}`),
                        "success banner must include the created remote session ID",
                    );
                    assert.ok(
                        finalAudit.worktreeBranch && finalAudit.worktreeBranch.length > 0,
                        "success banner must include the created Git worktree branch",
                    );
                    assert.equal(
                        finalAudit.hasResendBtn,
                        false,
                        "committed transfer must never render Resend button",
                    );
                    assert.equal(finalAudit.remainingPendingKeys, 0);
                    assert.equal(bModelCalls, 0);
                    assert.deepEqual(finalAudit.errors, []);
                    assert.deepEqual(finalAudit.foreignFetches, []);

                    const aSnapFinal = await nodeA.app.harness.snapshot(
                        SessionsDoc,
                        BACKGROUND_CONTEXT,
                    );

                    assert.ok(
                        aSnapFinal?.items[String(localSessionA.id)],
                        "local source session on A must be preserved",
                    );
                    assert.equal(
                        aSnapFinal?.items[String(localSessionA.id)]?.archived,
                        undefined,
                        "local source session on A must remain unarchived",
                    );
                } finally {
                    peerClientA.transferSession = origTransferSession;
                }
            } finally {
                await releaseBag(bag);
            }
        },
    );
});
