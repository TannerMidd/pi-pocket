// Private headless Chromium owner/guest UI tests for M4 slice 4a: human-owner-only P2 approval
// relay (§D, §G, rule 48). Uses two disposable loopback PocketApp instances (A and B) with scripted
// fake providers, private throwaway browser profiles, and zero external hosts or real credentials.
import { cleanUp, context, home, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { DecisionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import { peerPrincipalId } from "../src/server/peers/index.ts";

function isSessionBusy(app: PocketApp, id: ConversationId): boolean {
    return app.sessions().find((each) => each.id === Number(id))?.busy === true;
}

const chromium = findBrowser();
const skipReason = chromium === undefined ? "no Chromium-based browser on this machine" : false;
const DESKTOP = VIEWPORTS.desktop;

interface DisposableNode {
    app: PocketApp;
    server: Server;
    base: string;
    cwd: string;
    folderDir: string;
    token: string;
    providerId: string;
    requests: { method: string; url: string; status: number }[];
}

let nodeA: DisposableNode | undefined;
let nodeB: DisposableNode | undefined;
let browsers: Browsers | undefined;
let pageA: BrowserPage | undefined;
let pageB: BrowserPage | undefined;
let pageGuest: BrowserPage | undefined;

async function startNode(
    name: string,
    scriptFn?: Parameters<typeof scriptedModel>[0],
    options: { readonly useDefaultLimits?: boolean } = {},
): Promise<DisposableNode> {
    const dir = mkdtempSync(join(root, `peer-approvals-ui-${name}-`));
    const cwd = join(dir, "workspace");
    const folderDir = join(dir, "shared-repo");

    mkdirSync(cwd, { recursive: true });
    mkdirSync(folderDir, { recursive: true });

    const model = scriptedModel(scriptFn ?? (() => fauxAssistantMessage([fauxText(`ok-${name}`)])));
    const app = await PocketApp.open({
        dataDir: dir,
        defaultCwd: cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
    });

    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    const requests: { method: string; url: string; status: number }[] = [];
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
        ...(options.useDefaultLimits === true ? {} : { peerIngress: { maxPerAddress: 200 } }),
    });
    const server = createServer((req, res) => {
        res.on("finish", () => {
            requests.push({
                method: req.method ?? "GET",
                url: req.url ?? "",
                status: res.statusCode,
            });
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
        folderDir,
        token: app.config.ownerToken,
        providerId: model.provider.id,
        requests,
    };
}

async function closeNode(node: DisposableNode | undefined): Promise<void> {
    if (node === undefined) {
        return;
    }

    for (const req of node.app.approvals.all()) {
        node.app.approvals.answer(req.id, { allow: false, by: "teardown" });
    }

    try {
        node.app.models.unregisterProvider(node.providerId);
    } catch {
        // already unregistered
    }

    node.server.closeAllConnections?.();
    await new Promise<void>((resolve) => node.server.close(() => resolve()));
    await node.app.close();
}

async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

async function apiJson<T = Record<string, unknown>>(
    base: string,
    token: string,
    path: string,
    body?: unknown,
): Promise<{ status: number; data: T }> {
    const method = body !== undefined ? "POST" : "GET";
    const res = await fetch(`${base}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            ...(method !== "GET" ? { "x-pocket": "1", "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();

    return { status: res.status, data: (text === "" ? {} : JSON.parse(text)) as T };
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

function makeOpKey(tag: string): string {
    return `${Date.now()}.${tag}-${Math.random().toString(16).slice(2, 10)}${Math.random().toString(16).slice(2, 10)}`;
}

async function pairViaApi(
    a: DisposableNode,
    b: DisposableNode,
    allowApprove: boolean,
): Promise<{ linkId: string; modelSpec: string }> {
    const models = b.app.models.getAvailableSnapshot();
    const modelSpec = `${models[0]!.provider}/${models[0]!.id}`;

    if (!a.app.peersEnabled) {
        a.app.enablePeers();
    }

    if (!b.app.peersEnabled) {
        b.app.enablePeers();
    }

    const offer = await apiJson<{ pairingString: string }>(b.base, b.token, "/api/peers/offers", {
        endpoint: b.base,
        preset: "drive",
        overrides: {
            folders: ["Repo"],
            models: [modelSpec],
            allowApprove,
        },
        folderBindings: { Repo: b.folderDir },
        allowLoopbackHttp: true,
    });

    assert.equal(offer.status, 201);
    const paired = await apiJson<{ link: { linkId: string } }>(
        a.base,
        a.token,
        "/api/peers/outgoing/pair",
        { pairingString: offer.data.pairingString },
    );

    assert.equal(paired.status, 201);
    const linkId = paired.data.link.linkId;
    const fpA = a.app.peerService()!.publicIdentity().fingerprint;

    assert.equal(
        (
            await apiJson(b.base, b.token, `/api/peers/pending/${linkId}/confirm`, {
                fingerprint: fpA,
                folderBindings: { Repo: b.folderDir },
            })
        ).status,
        200,
    );
    assert.equal(
        (await apiJson(a.base, a.token, `/api/peers/outgoing/${linkId}/probe`, {})).status,
        200,
    );

    return { linkId, modelSpec };
}

before(async () => {
    if (skipReason !== false) {
        return;
    }

    nodeA = await startNode("a", () => fauxAssistantMessage([fauxText("Local reply on A.")]));
    nodeB = await startNode("b", (request) => {
        const { role, text } = lastText(request as never);

        if (role === "toolResult") {
            return fauxAssistantMessage([fauxText(`tool-result-seen`)]);
        }

        if (text.includes("ui-off-ask")) {
            return fauxAssistantMessage(
                [fauxToolCall("write", { path: "off-denied.txt", content: "off" })],
                { stopReason: "toolUse" },
            );
        }

        if (text.includes("ui-xss-deny")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("bash", {
                        command:
                            "true '<img src=x onerror=\"window.__approvalXss=1\">' pocket.sqlite",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (text.includes("ui-allow-write")) {
            return fauxAssistantMessage(
                [fauxToolCall("write", { path: "allowed-ui.txt", content: "ui-allowed-ok" })],
                { stopReason: "toolUse" },
            );
        }

        if (text.includes("ui-stale-write")) {
            return fauxAssistantMessage(
                [fauxToolCall("write", { path: "stale-ui.txt", content: "must-not-write" })],
                { stopReason: "toolUse" },
            );
        }

        if (text.includes("ui-hidden-ask")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("bash", {
                        command: "true SYNTHETIC_HIDDEN_UI_99 pocket.sqlite",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText("b-idle")]);
    });

    // Synthetic guard ask for `write` on B (built-in `live-database` handles `bash` `pocket.sqlite`).
    const originalJudge = nodeB.app.guard.judge.bind(nodeB.app.guard);

    nodeB.app.guard.judge = async (tool, args, cwd) => {
        if (tool === "write") {
            return {
                subject: `write ${String(args.path ?? "unknown")}`,
                decision: {
                    action: "ask",
                    source: "synthetic-ui-guard",
                    reason: "Synthetic guard checks file writes",
                    score: 0.7,
                },
            };
        }

        return originalJudge(tool, args, cwd);
    };

    nodeB.app.hidden.add({ value: "SYNTHETIC_HIDDEN_UI_99", label: "synthetic-ui-secret" });

    const localA = await nodeA.app.commands.createSession(owner(nodeA.app), {
        cwd: nodeA.cwd,
        title: "Local A Session",
    });

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "peer-approvals-ui-browser-")),
        load: async () => undefined,
        save: () => {},
    });
    pageA = await browsers.open(1);
    pageB = await browsers.open(2);
    await pageA.setViewport(DESKTOP);
    await pageB.setViewport(DESKTOP);

    await pageA.navigate(
        `${nodeA.base}/login?token=${encodeURIComponent(nodeA.token)}&next=${encodeURIComponent(`/s/${localA.id}`)}`,
    );
    await pageB.navigate(
        `${nodeB.base}/login?token=${encodeURIComponent(nodeB.token)}&next=${encodeURIComponent("/")}`,
    );

    await until(
        async () =>
            await inPage<boolean>(
                pageA!,
                `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
            ),
        "pageA Menu ready",
        20_000,
    );
    await until(
        async () =>
            await inPage<boolean>(
                pageB!,
                `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
            ),
        "pageB Menu ready",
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
    await browsers?.closeAll({ final: true });
    await closeNode(nodeA);
    await closeNode(nodeB);
    cleanUp();
});

test(
    "owner/guest Chromium test: off-by-default preset, inert accept/deny/stale/local-only cards, narrow revoke, and guest denial",
    { skip: skipReason },
    async () => {
        const a = nodeA!;
        const b = nodeB!;
        const pA = pageA!;
        const pB = pageB!;

        // 1. Verify B offer form has `approve` unchecked by default across EVERY preset (Drive, Orchestrate, Watch).
        b.app.enablePeers();
        a.app.enablePeers();
        await openMachinesViaMenu(pB);
        await clickButtonIn(pB, '[data-part="peers-section"]', "Let another Pi Pocket connect");
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector('[data-peer-offer-advanced="true"]') !== null)`,
                ),
            "Advanced options on B offer form",
            10_000,
        );
        await pB.evaluate(`
            const adv = document.querySelector('[data-peer-offer-advanced="true"]');
            if (adv && !adv.open) adv.open = true;
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector('[data-peer-approve-opt-in="true"]') !== null)`,
                ),
            "approve opt-in checkbox on B",
            10_000,
        );

        for (const presetName of ["Drive", "Orchestrate", "Watch"]) {
            await pB.evaluate(`
                const btn = [...document.querySelectorAll('.peer-preset-card')].find((b) => b.textContent.includes(${JSON.stringify(presetName)}));
                btn.click();
            `);
            const checked = await inPage<boolean>(
                pB,
                `return JSON.stringify(document.querySelector('[data-peer-approve-opt-in="true"]').checked)`,
            );

            assert.equal(checked, false, `Preset ${presetName} must keep approve unchecked`);
        }

        // 2. Default Drive link (approve OFF): relayed session shows fallback notice ONLY (no Allow/Deny buttons).
        const offLink = await pairViaApi(a, b, false);
        const startOff = await apiJson<{ sessionId: number }>(
            a.base,
            a.token,
            `/api/peers/outgoing/${offLink.linkId}/sessions`,
            {
                operationKey: makeOpKey("ui-off"),
                folder: "Repo",
                model: offLink.modelSpec,
                message: "ui-off-ask",
            },
        );

        assert.equal(startOff.status, 201, JSON.stringify(startOff.data));
        const offSid = startOff.data.sessionId;
        const offConv = offSid as unknown as ConversationId;

        await until(
            () => b.app.approvals.forConversation(offConv).length === 1,
            "off-link guard ask on B",
            10_000,
        );

        // Refresh peer sessions on A and click the real relayed session row in the UI.
        await pA.evaluate(`
            return import("/peers-store.js").then((m) => m.refreshPeerSessions({ force: true }));
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector('[data-peer-link="${offLink.linkId}"][data-peer-session="${offSid}"] .peer-row-btn') !== null)`,
                ),
            "off-link relayed session row in sidebar",
            15_000,
        );
        await pA.evaluate(`
            document.querySelector('[data-peer-link="${offLink.linkId}"][data-peer-session="${offSid}"] .peer-row-btn').click();
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector('[data-part="peer-approval-fallback"]') !== null)`,
                ),
            "fallback approval notice on off-link",
            15_000,
        );
        const offCardCount = await inPage<number>(
            pA,
            `return JSON.stringify(document.querySelectorAll('[data-part="peer-approval"]').length)`,
        );

        assert.equal(offCardCount, 0);
        // Deny locally on B so session finishes cleanly.
        assert.equal(
            await b.app.answerApproval(
                b.app.approvals.forConversation(offConv)[0]!.id,
                false,
                owner(b.app),
            ),
            true,
        );
        await until(() => !isSessionBusy(b.app, offConv), "off-link turn settles", 10_000);

        // 3. Explicit opt-in Drive link (`allowApprove: true`): inert plain-text display, Deny, Allow, Stale clear, Local-only fallback.
        const onLink = await pairViaApi(a, b, true);
        const startOn = await apiJson<{ sessionId: number }>(
            a.base,
            a.token,
            `/api/peers/outgoing/${onLink.linkId}/sessions`,
            {
                operationKey: makeOpKey("ui-on-xss"),
                folder: "Repo",
                model: onLink.modelSpec,
                message: "ui-xss-deny",
            },
        );

        assert.equal(startOn.status, 201);
        const onSid = startOn.data.sessionId;
        const onConv = onSid as unknown as ConversationId;

        await until(
            () => b.app.approvals.forConversation(onConv).length === 1,
            "opt-in guard ask (inert XSS text)",
            10_000,
        );

        await pA.evaluate(`
            return import("/peers-store.js").then((m) => m.refreshPeerSessions({ force: true }));
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector('[data-peer-link="${onLink.linkId}"][data-peer-session="${onSid}"] .peer-row-btn') !== null)`,
                ),
            "opt-in relayed session row in sidebar",
            15_000,
        );
        await pA.evaluate(`
            document.querySelector('[data-peer-link="${onLink.linkId}"][data-peer-session="${onSid}"] .peer-row-btn').click();
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector('[data-part="peer-approval"]') !== null)`,
                ),
            "peer approval card appears on A",
            15_000,
        );

        const cardCheck = await inPage<{
            cmdText: string;
            reasonText: string;
            imgCount: number;
            xssRan: boolean;
            hasAlwaysAllow: boolean;
            openRel: string | null;
            openTarget: string | null;
        }>(
            pA,
            `const card = document.querySelector('[data-part="peer-approval"]');
             const cmd = card.querySelector('.peer-approval-cmd');
             const reason = card.querySelector('.peer-approval-reason');
             const link = card.querySelector('a');
             return JSON.stringify({
                 cmdText: cmd ? cmd.textContent : "",
                 reasonText: reason ? reason.textContent : "",
                 imgCount: cmd ? cmd.querySelectorAll('img').length : -1,
                 xssRan: Boolean(window.__approvalXss),
                 hasAlwaysAllow: /always/i.test(card.textContent),
                 openRel: link ? link.getAttribute('rel') : null,
                 openTarget: link ? link.getAttribute('target') : null,
             });`,
        );

        assert.match(cardCheck.cmdText, /<img src=x onerror="window\.__approvalXss=1">/);
        assert.match(cardCheck.reasonText, /SQLite database/i);
        assert.equal(cardCheck.imgCount, 0);
        assert.equal(cardCheck.xssRan, false);
        assert.equal(cardCheck.hasAlwaysAllow, false);
        assert.equal(cardCheck.openTarget, "_blank");
        assert.equal(cardCheck.openRel, "noopener noreferrer");

        // Click DENY in Chromium -> card clears, turn settles, no command runs on B.
        await pA.evaluate(`
            document.querySelector('[data-peer-approval-action="deny"]').click();
        `);
        await until(
            async () =>
                !isSessionBusy(b.app, onConv) &&
                (await inPage<number>(
                    pA,
                    `return JSON.stringify(document.querySelectorAll('[data-part="peer-approval"]').length)`,
                )) === 0,
            "deny clears card and settles turn",
            15_000,
        );

        // 4. Trigger ALLOW via UI -> file IS written on B and audited as peer principal!
        assert.equal(
            (
                await apiJson(
                    a.base,
                    a.token,
                    `/api/peers/outgoing/${onLink.linkId}/sessions/${onSid}/messages`,
                    {
                        operationKey: makeOpKey("ui-allow"),
                        text: "ui-allow-write",
                        mode: "followUp",
                    },
                )
            ).status,
            200,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `const el = document.querySelector('[data-part="peer-approval"] .peer-approval-cmd');
                     return JSON.stringify(Boolean(el && el.textContent.includes("allowed-ui.txt")));`,
                ),
            "allow card appears on A",
            15_000,
        );
        await pA.evaluate(`
            document.querySelector('[data-peer-approval-action="allow"]').click();
        `);
        await until(
            async () =>
                !isSessionBusy(b.app, onConv) &&
                existsSync(join(b.folderDir, "allowed-ui.txt")) &&
                (await inPage<number>(
                    pA,
                    `return JSON.stringify(document.querySelectorAll('[data-part="peer-approval"]').length)`,
                )) === 0,
            "allow clears card and executes write on B",
            15_000,
        );
        assert.equal(readFileSync(join(b.folderDir, "allowed-ui.txt"), "utf8"), "ui-allowed-ok");

        const decisions = await b.app.harness.snapshot(DecisionsDoc, onConv, context);

        assert.ok(decisions);

        const allDecisions = Object.values(decisions.calls);

        assert.equal(allDecisions.length, 2);
        assert.equal(allDecisions[0]!.userId, peerPrincipalId(onLink.linkId));
        assert.equal(allDecisions[1]!.userId, peerPrincipalId(onLink.linkId));

        // 5. Stale card clearing: trigger ask, wait for card on A, answer locally on B -> A clears card without authorizing!
        assert.equal(
            (
                await apiJson(
                    a.base,
                    a.token,
                    `/api/peers/outgoing/${onLink.linkId}/sessions/${onSid}/messages`,
                    {
                        operationKey: makeOpKey("ui-stale"),
                        text: "ui-stale-write",
                        mode: "followUp",
                    },
                )
            ).status,
            200,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `const el = document.querySelector('[data-part="peer-approval"] .peer-approval-cmd');
                     return JSON.stringify(Boolean(el && el.textContent.includes("stale-ui.txt")));`,
                ),
            "stale test card appears on A",
            15_000,
        );
        const stalePendingId = b.app.approvals.forConversation(onConv)[0]!.id;

        assert.equal(await b.app.answerApproval(stalePendingId, false, owner(b.app)), true);
        await until(
            async () =>
                !isSessionBusy(b.app, onConv) &&
                (await inPage<number>(
                    pA,
                    `return JSON.stringify(document.querySelectorAll('[data-part="peer-approval"]').length)`,
                )) === 0,
            "stale card automatically cleared on A after B-local deny",
            15_000,
        );
        assert.equal(existsSync(join(b.folderDir, "stale-ui.txt")), false);

        // 6. Local-only fallback when hidden value is in command: no Allow/Deny buttons, zero hidden text in DOM!
        assert.equal(
            (
                await apiJson(
                    a.base,
                    a.token,
                    `/api/peers/outgoing/${onLink.linkId}/sessions/${onSid}/messages`,
                    {
                        operationKey: makeOpKey("ui-hidden"),
                        text: "ui-hidden-ask",
                        mode: "followUp",
                    },
                )
            ).status,
            200,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    pA,
                    `return JSON.stringify(document.querySelector('[data-part="peer-approval-local-only"]') !== null)`,
                ),
            "local-only approval notice appears on A",
            15_000,
        );
        const localOnlyCheck = await inPage<{
            hasSecret: boolean;
            actionButtons: number;
            reasonAttr: string | null;
        }>(
            pA,
            `const el = document.querySelector('[data-part="peer-approval-local-only"]');
             return JSON.stringify({
                 hasSecret: document.body.textContent.includes("SYNTHETIC_HIDDEN_UI_99"),
                 actionButtons: document.querySelectorAll('[data-peer-approval-action]').length,
                 reasonAttr: el.getAttribute('data-local-only-reason'),
             });`,
        );

        assert.equal(localOnlyCheck.hasSecret, false);
        assert.equal(localOnlyCheck.actionButtons, 0);
        assert.equal(localOnlyCheck.reasonAttr, "hidden_value");
        assert.equal(
            await b.app.answerApproval(
                b.app.approvals.forConversation(onConv)[0]!.id,
                false,
                owner(b.app),
            ),
            true,
        );
        await until(() => !isSessionBusy(b.app, onConv), "local-only turn settles", 10_000);

        // 7. Narrowing `approve` off on B via Machines sheet immediately revokes remote approval!
        await pB.navigate(`${b.base}/`);
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                ),
            "pageB reloaded",
            15_000,
        );
        await openMachinesViaMenu(pB);
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector('[data-incoming-link="${onLink.linkId}"]') !== null)`,
                ),
            "incoming link card on B",
            10_000,
        );
        await clickButtonIn(pB, `[data-incoming-link="${onLink.linkId}"]`, "Narrow permissions");
        await until(
            async () =>
                await inPage<boolean>(
                    pB,
                    `return JSON.stringify(document.querySelector('[data-narrow-scope="approve"]') !== null)`,
                ),
            "narrow approve checkbox on B",
            10_000,
        );
        await pB.evaluate(`
            document.querySelector('[data-narrow-scope="approve"]').click();
        `);
        await clickButtonIn(pB, ".peer-subview", "Apply narrowed ceiling");
        await until(
            () =>
                !b.app
                    .peerService()!
                    .getIncomingLink(onLink.linkId)!
                    .ceiling.scopes.includes("approve"),
            "approve narrowed off on B",
            10_000,
        );
        const afterNarrowApprovals = await apiJson(
            a.base,
            a.token,
            `/api/peers/outgoing/${onLink.linkId}/approvals?sessionId=${onSid}`,
        );

        assert.equal(afterNarrowApprovals.status, 403);

        // Verify single-origin and zero runtime errors on owner page A.
        const pageAHealth = await inPage<{ errors: string[]; foreign: string[] }>(
            pA,
            `return JSON.stringify({ errors: window.__peerUiErrors, foreign: window.__peerForeignFetches })`,
        );

        assert.deepEqual(pageAHealth.errors, []);
        assert.deepEqual(pageAHealth.foreign, []);

        // 8. Guest in private Chromium page on A cannot see peers or reach approval routes (403).
        const guest = a.app.config.addUser("SteeringGuest", "guest");

        pageGuest = await browsers!.open(3);
        await pageGuest.setViewport(DESKTOP);
        await pageGuest.navigate(
            `${a.base}/login?token=${encodeURIComponent(guest.token)}&next=${encodeURIComponent("/")}`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    pageGuest!,
                    `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                ),
            "guest page loaded",
            15_000,
        );
        const guestCheck = await inPage<{
            peerRows: number;
            approvalsGetStatus: number;
            approvalsPostStatus: number;
        }>(
            pageGuest,
            `const getRes = await fetch(${JSON.stringify(`/api/peers/outgoing/${onLink.linkId}/approvals`)});
             const postRes = await fetch(${JSON.stringify(`/api/peers/outgoing/${onLink.linkId}/approvals/${"a".repeat(64)}`)}, {
                 method: "POST",
                 headers: { "x-pocket": "1", "content-type": "application/json" },
                 body: JSON.stringify({ sessionId: ${onSid}, decision: "allow", payloadHash: ${JSON.stringify("b".repeat(64))} }),
             });
             return JSON.stringify({
                 peerRows: document.querySelectorAll('.peer-session-row, [data-part="peer-approval"]').length,
                 approvalsGetStatus: getRes.status,
                 approvalsPostStatus: postRes.status,
             });`,
        );

        assert.equal(guestCheck.peerRows, 0);
        assert.equal(guestCheck.approvalsGetStatus, 403);
        assert.equal(guestCheck.approvalsPostStatus, 403);
    },
);

test(
    "default-production-limits Chromium scenario: physical pointer click, truthful storage-fault UI, and keyboard activation",
    { skip: skipReason },
    async () => {
        let prodA: DisposableNode | undefined;
        let prodB: DisposableNode | undefined;
        let prodPage: BrowserPage | undefined;

        try {
            // Zero `peerIngress` overrides: strictly uses DEFAULT_PEER_INGRESS_LIMITS (30/min per address, 2 in-flight).
            prodA = await startNode(
                "prod-a",
                () => fauxAssistantMessage([fauxText("local-prod-ok")]),
                { useDefaultLimits: true },
            );
            prodB = await startNode(
                "prod-b",
                (request) => {
                    const { role, text } = lastText(request as never);

                    if (role === "toolResult") {
                        return fauxAssistantMessage([fauxText("prod-tool-done")]);
                    }

                    if (text.includes("prod-physical-allow")) {
                        return fauxAssistantMessage(
                            [
                                fauxToolCall("write", {
                                    path: "physical-allow.txt",
                                    content: "physical-click-ok",
                                }),
                            ],
                            { stopReason: "toolUse" },
                        );
                    }

                    if (text.includes("prod-keyboard-deny")) {
                        return fauxAssistantMessage(
                            [
                                fauxToolCall("write", {
                                    path: "keyboard-deny.txt",
                                    content: "must-not-write",
                                }),
                            ],
                            { stopReason: "toolUse" },
                        );
                    }

                    return fauxAssistantMessage([fauxText("prod-idle")]);
                },
                { useDefaultLimits: true },
            );

            const originalJudge = prodB.app.guard.judge.bind(prodB.app.guard);

            prodB.app.guard.judge = async (tool, args, cwd) => {
                if (tool === "write") {
                    return {
                        subject: `write ${String(args.path ?? "unknown")}`,
                        decision: {
                            action: "ask",
                            source: "synthetic-prod-guard",
                            reason: "Confirm harmless file write on peer",
                            score: 0.6,
                        },
                    };
                }

                return originalJudge(tool, args, cwd);
            };

            const link = await pairViaApi(prodA, prodB, true);
            const startRes = await apiJson<{ sessionId: number }>(
                prodA.base,
                prodA.token,
                `/api/peers/outgoing/${link.linkId}/sessions`,
                {
                    operationKey: makeOpKey("prod-ui-start"),
                    folder: "Repo",
                    model: link.modelSpec,
                    message: "prod-physical-allow",
                },
            );

            assert.equal(startRes.status, 201, JSON.stringify(startRes.data));
            const sid = startRes.data.sessionId;
            const conv = sid as unknown as ConversationId;

            await until(
                () => prodB!.app.approvals.forConversation(conv).length === 1,
                "prod-b pending guard ask",
                10_000,
            );

            const localA = await prodA.app.commands.createSession(owner(prodA.app), {
                cwd: prodA.cwd,
                title: "Prod Home Session",
            });

            prodPage = await browsers!.open(4);
            await prodPage.setViewport(DESKTOP);
            await prodPage.navigate(
                `${prodA.base}/login?token=${encodeURIComponent(prodA.token)}&next=${encodeURIComponent(`/s/${localA.id}`)}`,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        prodPage!,
                        `return JSON.stringify(document.querySelector('[data-peer-link="${link.linkId}"][data-peer-session="${sid}"] .peer-row-btn') !== null)`,
                    ),
                "prod relayed session row appears automatically in sidebar",
                15_000,
            );
            await prodPage.evaluate(`
                window.__prodUiErrors = [];
                window.__prodForeignFetches = [];
                window.addEventListener("error", (e) => window.__prodUiErrors.push(String(e.message || e.error)));
                window.addEventListener("unhandledrejection", (e) => window.__prodUiErrors.push(String(e.reason)));
                const origFetch = window.fetch.bind(window);
                window.fetch = (input, init) => {
                    const url = typeof input === "string" ? input : input?.url ?? "";
                    try {
                        const resolved = new URL(url, location.origin);
                        if (resolved.origin !== location.origin) {
                            window.__prodForeignFetches.push(resolved.href);
                        }
                    } catch {}
                    return origFetch(input, init);
                };
            `);

            // Real CDP pointer click to open the relayed peer session from the sidebar.
            const openRowClick = await prodPage.click({
                selector: `[data-peer-link="${link.linkId}"][data-peer-session="${sid}"] .peer-row-btn`,
            });

            assert.equal(openRowClick.covered, undefined);

            await until(
                async () =>
                    await inPage<boolean>(
                        prodPage!,
                        `const el = document.querySelector('[data-part="peer-approval"] .peer-approval-cmd');
                         return JSON.stringify(Boolean(el && el.textContent.includes("physical-allow.txt")));`,
                    ),
                "approval card renders under production limits",
                15_000,
            );

            // Wait past back.js SETTLING_MS (280 ms) after opening the peer view layer so trusted
            // physical pointer clicks on the rendered approval card are accepted as intentional.
            await new Promise((resolve) => setTimeout(resolve, 350));

            // 1. Inject a one-shot B storage fault and click Allow via real physical pointer click:
            //    UI MUST surface the failure truthfully and MUST NOT execute the write!
            const origCommit = prodB.app.harness.commit.bind(prodB.app.harness);
            let faultRemaining = true;

            prodB.app.harness.commit = (async (...args: Parameters<typeof origCommit>) => {
                if (faultRemaining) {
                    faultRemaining = false;

                    throw new Error("simulated storage fault during UI click");
                }

                return origCommit(...args);
            }) as typeof prodB.app.harness.commit;

            try {
                const faultClick = await prodPage.click({
                    selector: '[data-part="peer-approval"] [data-peer-approval-action="allow"]',
                });

                assert.equal(faultClick.covered, undefined);

                await until(
                    async () =>
                        await inPage<boolean>(
                            prodPage!,
                            `return JSON.stringify(document.querySelector('[data-part="peer-approval-error"]') !== null)`,
                        ),
                    "truthful error banner appears on storage fault",
                    10_000,
                );
            } finally {
                prodB.app.harness.commit = origCommit;
            }

            const faultBannerText = await inPage<string>(
                prodPage,
                `return JSON.stringify(document.querySelector('[data-part="peer-approval-error"]')?.textContent ?? "")`,
            );

            assert.match(faultBannerText, /temporarily unavailable/i);
            assert.equal(existsSync(join(prodB.folderDir, "physical-allow.txt")), false);
            assert.equal(prodB.app.approvals.forConversation(conv).length, 1);

            // 2. With storage healthy, real physical pointer click on Allow succeeds under default limits!
            const allowClick = await prodPage.click({
                selector: '[data-part="peer-approval"] [data-peer-approval-action="allow"]',
            });

            assert.equal(allowClick.covered, undefined);

            await until(
                async () =>
                    !isSessionBusy(prodB!.app, conv) &&
                    existsSync(join(prodB!.folderDir, "physical-allow.txt")) &&
                    (await inPage<number>(
                        prodPage!,
                        `return JSON.stringify(document.querySelectorAll('[data-part="peer-approval"]').length)`,
                    )) === 0,
                "physical pointer Allow executes write and clears card",
                15_000,
            );
            assert.equal(
                readFileSync(join(prodB.folderDir, "physical-allow.txt"), "utf8"),
                "physical-click-ok",
            );

            // 3. Real keyboard activation (focus + Enter) on a second guard card (Deny):
            assert.equal(
                (
                    await apiJson(
                        prodA.base,
                        prodA.token,
                        `/api/peers/outgoing/${link.linkId}/sessions/${sid}/messages`,
                        {
                            operationKey: makeOpKey("prod-ui-kb"),
                            text: "prod-keyboard-deny",
                            mode: "followUp",
                        },
                    )
                ).status,
                200,
            );
            await until(
                async () =>
                    await inPage<boolean>(
                        prodPage!,
                        `const el = document.querySelector('[data-part="peer-approval"] .peer-approval-cmd');
                         return JSON.stringify(Boolean(el && el.textContent.includes("keyboard-deny.txt")));`,
                    ),
                "second approval card renders for keyboard activation",
                15_000,
            );
            await prodPage.evaluate(`
                document.querySelector('[data-part="peer-approval"] [data-peer-approval-action="deny"]').focus();
            `);
            await prodPage.press("Enter");

            await until(
                async () =>
                    !isSessionBusy(prodB!.app, conv) &&
                    (await inPage<number>(
                        prodPage!,
                        `return JSON.stringify(document.querySelectorAll('[data-part="peer-approval"]').length)`,
                    )) === 0,
                "keyboard Enter Deny settles turn and clears card",
                15_000,
            );
            assert.equal(existsSync(join(prodB.folderDir, "keyboard-deny.txt")), false);

            // Verify durable peer-principal attribution, zero leftover peerIntents, zero 429s, and bounded request budget!
            const decisions = await prodB.app.harness.snapshot(DecisionsDoc, conv, context);

            assert.ok(decisions !== undefined);
            assert.equal(decisions.peerIntents, undefined);
            const decided = Object.values(decisions.calls);

            assert.equal(decided.length, 2);
            assert.equal(
                decided.every((d) => d.userId === peerPrincipalId(link.linkId)),
                true,
            );

            const peerWireRequests = prodB.requests.filter((r) => r.url.startsWith("/peer/v1/"));
            const rateLimited = peerWireRequests.filter((r) => r.status === 429);

            assert.deepEqual(
                rateLimited,
                [],
                "must not hit production rate limit during normal flow",
            );
            assert.ok(
                peerWireRequests.length < 30,
                `expected < 30 /peer/v1/* requests under default production limit, got ${peerWireRequests.length}`,
            );

            const prodHealth = await inPage<{ errors: string[]; foreign: string[] }>(
                prodPage,
                `return JSON.stringify({ errors: window.__prodUiErrors, foreign: window.__prodForeignFetches })`,
            );

            assert.deepEqual(prodHealth.errors, []);
            assert.deepEqual(prodHealth.foreign, []);
        } finally {
            try {
                prodPage?.close();
            } catch {
                // already closed
            }

            await closeNode(prodA);
            await closeNode(prodB);
        }
    },
);
