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
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { PocketApp } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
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

                await clickButtonIn(pageB, ".peer-subview", "Create pairing string");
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
                await clickButtonIn(pageB, ".peer-subview", "Done");

                // 2. A pairs via Machines -> B confirms -> A probes -> both show Session move + Git.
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
                await clickButtonIn(pageA, ".peer-subview", "Pair with peer");
                await until(
                    async () =>
                        await inPage<boolean>(
                            pageA,
                            `return JSON.stringify((document.querySelector(".peer-subview")?.textContent ?? "").includes("Confirm fingerprint on peer"))`,
                        ),
                    "A post-pair fingerprint view",
                    10_000,
                );

                await clickButtonIn(pageB, ".machines-sheet", "Refresh");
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

                await clickButtonIn(pageA, ".peer-subview", "Probe peer now");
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
                             const status = card?.querySelector('[data-peer-transfer-status="off"]');
                             return JSON.stringify(Boolean(status));`,
                        ),
                    "B incoming card shows Session move Off after narrowing",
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
});
