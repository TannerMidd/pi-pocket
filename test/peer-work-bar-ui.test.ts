// End-to-end Chromium browser tests for the parent work bar (`.team-bar`) with remote peer workers
// across isolated multi-Pocket loopback fixtures (Home `A` paired to `B1` "Mac" and `B2` "Linux").
// Covers:
// 1. Mixed local + overlapping-title remote workers ("Inventory QA" on local, "Mac", and "Linux"),
//    phone (390x844) & desktop (1440x900) layout, navigation to exact PeerSessionView and back,
//    direct Stop from the work bar -> Finished row navigation, and final `<peer-worker-report>` back
//    in parent with `.team-bar` disappearing once nothing is active.
// 2. Scoped Stop enforcement (no `.agent-stop` when `stop` scope is absent), truthful transient
//    offline/stale row on `/peer/v1/*` failure + live recovery, and truthful revoked `.stale` row
//    with `Dismiss`.
// 3. PiP origin in floating PiP panel (phone 390x844 auto-closing PiP on open, desktop 1440x900,
//    Stop from PiP work bar) and strict isolation for unrelated local parents and shared-session guests.
// 4. Stale cached ready/working peersData must not mask newer server pw.linkState or pw.offlineSince,
//    and recovers cleanly once reachability and peer refresh catch up.
// 5. Ambiguous Stop survives fold/unfold (including in-flight fold) with exact operationKey,
//    zero device-storage persistence, parent/account isolation, and revocation/sign-out cleanup.
// 6. Clock-ahead (+5 min) remote timestamps keep dismissed failures hidden and cleared finished work
//    cleared across re-renders and unchanged refreshes, while genuine new events reappear.
import { cleanUp, home, root, scriptedModel, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { PocketApp, type OpenOptions } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import type { User } from "../src/server/config.ts";
import { PeerWorkerProxiesDoc } from "../src/server/docs.ts";
import { isUserEntryKind } from "../src/server/entry-format.ts";
import { createHandler } from "../src/server/http.ts";
import {
    isPeerWorkerAddress,
    type PeerCeiling,
    type PeerPreset,
    type PresetCeilingOverrides,
} from "../src/server/peers/index.ts";

const context = BACKGROUND_CONTEXT;
const ALLOWED_MODEL = "faux/faux-1";
const CURRENT_REF = "$current";
const PHONE = { width: 390, height: 844, scale: 1, mobile: true };
const DESKTOP = { width: 1440, height: 900, scale: 1, mobile: false };
const skipReason =
    findBrowser() === undefined ? "no Chromium-based browser on this machine" : false;

let browsers: Browsers | undefined;
let reqSeq = 0;
let pageSeq = 0;

interface Latch {
    readonly promise: Promise<void>;
    release(): void;
}

function createLatch(): Latch {
    let released = false;
    let resolveFn: (() => void) | undefined;
    const promise = new Promise<void>((resolve) => {
        resolveFn = resolve;
    });

    return {
        promise,
        release() {
            if (!released) {
                released = true;
                resolveFn?.();
            }
        },
    };
}

function waitLatchOrAbort(latch: Latch, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.resolve();
    }

    if (signal === undefined) {
        return latch.promise;
    }

    return new Promise<void>((resolve) => {
        const onAbort = () => resolve();

        signal.addEventListener("abort", onAbort, { once: true });
        void latch.promise.then(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        });
    });
}

interface ResourceBag {
    servers: HttpServer[];
    apps: PocketApp[];
    latches: Latch[];
    pages: number[];
    cleanups: (() => void)[];
}

function makeBag(): ResourceBag {
    return { servers: [], apps: [], latches: [], pages: [], cleanups: [] };
}

function makeLatchRegistry(bag: ResourceBag) {
    const byKey = new Map<string, Latch>();

    return {
        get(key: string): Latch {
            let latch = byKey.get(key);

            if (latch === undefined) {
                latch = createLatch();
                byKey.set(key, latch);
                bag.latches.push(latch);
            }

            return latch;
        },
        release(key: string): void {
            this.get(key).release();
        },
    };
}

/**
 * Strict teardown order:
 * 1) Release latches so held runs unblock immediately.
 * 2) Close browser pages opened during this test.
 * 3) Close PocketApps BEFORE closing HTTP servers so active long-polls abort cleanly.
 * 4) Close HTTP servers and run remaining cleanups.
 */
async function disposeBag(bag: ResourceBag): Promise<void> {
    for (const latch of bag.latches.splice(0)) {
        latch.release();
    }

    for (const pageId of bag.pages.splice(0).reverse()) {
        await browsers?.close(pageId).catch(() => {});
    }

    for (const app of bag.apps.splice(0).reverse()) {
        await app.close().catch(() => {});
    }

    for (const server of bag.servers.splice(0).reverse()) {
        await new Promise<void>((resolve) => {
            try {
                server.closeAllConnections?.();
                server.close(() => resolve());
            } catch {
                resolve();
            }
        });
    }

    for (const fn of bag.cleanups.splice(0).reverse()) {
        try {
            fn();
        } catch {
            // ignore
        }
    }
}

interface ToolCallScript {
    readonly name: string;
    readonly arguments: Record<string, JsonValue | undefined>;
}

function extractMessageText(message: Record<string, unknown> | undefined): string {
    if (message === undefined) {
        return "";
    }

    if (typeof message.content === "string") {
        return message.content;
    }

    if (!Array.isArray(message.content)) {
        return "";
    }

    return (message.content as { type?: string; text?: string }[])
        .flatMap((part) =>
            part.type === "text" && typeof part.text === "string" ? [part.text] : [],
        )
        .join("");
}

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

/**
 * Home-A scripted model that binds queued tool calls by exact prompt tag (preventing async worker
 * reports on sibling conversations from stealing a tool call) AND holds local linked workers on
 * `HOLD_LOCAL:<key>` until aborted or released.
 */
function makeHomeDriverModel(latches: ReturnType<typeof makeLatchRegistry>) {
    const pendingByTag = new Map<string, { call: ToolCallScript; toolCallId: string }>();
    const resultsByCallId = new Map<string, { toolName: string; text: string; isError: boolean }>();

    const model = scriptedModel(async (ctx, options) => {
        const messages = (ctx as { messages: readonly Record<string, unknown>[] }).messages;
        const lastAssistantIdx = messages.findLastIndex((m) => m.role === "assistant");
        const tail = messages.slice(lastAssistantIdx + 1);
        let sawToolResult = false;

        for (const msg of tail) {
            if (msg.role === "toolResult") {
                sawToolResult = true;
                const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
                const text = extractMessageText(msg);

                if (toolCallId !== "") {
                    resultsByCallId.set(toolCallId, {
                        toolName: typeof msg.toolName === "string" ? msg.toolName : "",
                        text,
                        isError: msg.isError === true,
                    });
                }
            }
        }

        const turnText = tail
            .filter((m) => m.role === "user")
            .map((m) => extractMessageText(m))
            .join("\n");

        if (turnText !== "") {
            for (const [tag, entry] of pendingByTag) {
                if (turnText.includes(tag)) {
                    pendingByTag.delete(tag);

                    return fauxAssistantMessage(
                        [
                            fauxToolCall(
                                entry.call.name,
                                resolveCurrentRefs(entry.call.arguments, turnText) as {
                                    [key: string]: JsonValue;
                                },
                                { id: entry.toolCallId },
                            ),
                        ],
                        { stopReason: "toolUse" },
                    );
                }
            }

            const holdMatch = /HOLD_LOCAL:([a-zA-Z0-9_-]+)/.exec(turnText);

            if (holdMatch !== null) {
                const signal = (options as { signal?: AbortSignal } | undefined)?.signal;

                await waitLatchOrAbort(latches.get(holdMatch[1]!), signal);

                if (signal?.aborted) {
                    return fauxAssistantMessage([fauxText("aborted")], { stopReason: "aborted" });
                }

                return fauxAssistantMessage([fauxText("LOCAL_WORKER_DONE")]);
            }
        }

        if (sawToolResult) {
            return fauxAssistantMessage([fauxText("done")]);
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });

    return {
        model,
        queueTool(tag: string, call: ToolCallScript): string {
            const toolCallId = `tc:${tag}`;

            pendingByTag.set(tag, { call, toolCallId });

            return toolCallId;
        },
        resultFor(toolCallId: string) {
            return resultsByCallId.get(toolCallId);
        },
    };
}

/** Remote peer model that holds on `HOLD_REMOTE:<key>` until aborted or released, then replies with `REPLY_TEXT:<marker>`. */
function makeRemoteWorkerModel(latches: ReturnType<typeof makeLatchRegistry>) {
    return scriptedModel(async (ctx, options) => {
        const messages = (ctx as { messages: readonly Record<string, unknown>[] }).messages;
        const lastAssistantIdx = messages.findLastIndex((m) => m.role === "assistant");
        const tail = messages.slice(lastAssistantIdx + 1);
        const turnText = tail
            .filter((m) => m.role === "user")
            .map((m) => extractMessageText(m))
            .join("\n");
        const holdMatch = /HOLD_REMOTE:([a-zA-Z0-9_-]+)/.exec(turnText);

        if (holdMatch !== null) {
            const signal = (options as { signal?: AbortSignal } | undefined)?.signal;

            await waitLatchOrAbort(latches.get(holdMatch[1]!), signal);

            if (signal?.aborted) {
                return fauxAssistantMessage([fauxText("aborted")], { stopReason: "aborted" });
            }
        }

        const replyMatch = /REPLY_TEXT:([A-Z0-9_]+)/.exec(turnText);

        return fauxAssistantMessage([fauxText(replyMatch?.[1] ?? "REMOTE_WORKER_OK")]);
    });
}

async function openDisposableApp(
    bag: ResourceBag,
    prefix: string,
    provider: ReturnType<typeof scriptedModel>["provider"],
    extra: Partial<OpenOptions> = {},
): Promise<PocketApp> {
    const dataDir = mkdtempSync(join(root, `${prefix}-`));
    const app = await PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(provider),
        home,
        ...extra,
    });

    bag.apps.push(app);
    bag.cleanups.push(() => {
        try {
            app.models.unregisterProvider(provider.id);
        } catch {
            // already closed
        }
    });

    return app;
}

async function startDisposableServer(
    bag: ResourceBag,
    app: PocketApp,
): Promise<{ server: HttpServer; base: string; setPeerBlocked(blocked: boolean): void }> {
    let peerBlocked = false;
    const peerSockets = new Set<Socket>();
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createHttpServer((req, res) => {
        if ((req.url ?? "").startsWith("/peer/v1/")) {
            if (peerBlocked) {
                req.socket.destroy();

                return;
            }

            const socket = req.socket;

            peerSockets.add(socket);

            const cleanup = () => {
                peerSockets.delete(socket);
            };

            socket.once("close", cleanup);
            res.once("finish", () => {
                socket.off("close", cleanup);
                cleanup();
            });
        }

        handler(req, res);
    });

    bag.servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return {
        server,
        base: `http://127.0.0.1:${port}`,
        setPeerBlocked(blocked: boolean) {
            peerBlocked = blocked;

            if (blocked) {
                for (const socket of [...peerSockets]) {
                    socket.destroy();
                }

                peerSockets.clear();
            }
        },
    };
}

async function apiCall(
    base: string,
    token: string,
    path: string,
    options: { method?: string; body?: unknown } = {},
) {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };

    if (method !== "GET") {
        headers["x-pocket"] = "1";
    }

    if (options.body !== undefined) {
        headers["content-type"] = "application/json";
    }

    const res = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await res.text();
    let data: unknown = text;

    try {
        data = JSON.parse(text);
    } catch {
        // non-JSON
    }

    return { status: res.status, data };
}

function ownerOf(app: PocketApp): User {
    const owner = app.config.users.find((u) => u.role === "owner");

    assert.ok(owner !== undefined);

    return owner;
}

async function pairApps(
    apps: { appA: PocketApp; baseA: string; appB: PocketApp; baseB: string },
    options: {
        preset?: PeerPreset;
        overrides?: PresetCeilingOverrides;
        ceiling?: PeerCeiling;
    } = {},
): Promise<{ readonly linkId: string }> {
    const offerBody =
        options.ceiling !== undefined
            ? {
                  ceiling: options.ceiling,
                  endpoint: apps.baseB,
                  folderBindings: { Workspace: work },
                  allowLoopbackHttp: true,
              }
            : {
                  preset: options.preset ?? "drive",
                  endpoint: apps.baseB,
                  overrides: {
                      folders: options.overrides?.folders ?? ["Workspace"],
                      models: options.overrides?.models ?? [ALLOWED_MODEL],
                      ...options.overrides,
                  },
                  folderBindings: { Workspace: work },
                  allowLoopbackHttp: true,
              };

    const offerRes = await apiCall(apps.baseB, apps.appB.config.ownerToken, "/api/peers/offers", {
        body: offerBody,
    });

    assert.equal(offerRes.status, 201, `offer failed: ${JSON.stringify(offerRes.data)}`);
    const { pairingString } = offerRes.data as { pairingString: string };

    const redeemRes = await apiCall(
        apps.baseA,
        apps.appA.config.ownerToken,
        "/api/peers/outgoing/pair",
        { body: { pairingString } },
    );

    assert.equal(redeemRes.status, 201, `redeem failed: ${JSON.stringify(redeemRes.data)}`);
    const { link } = redeemRes.data as { link: { linkId: string } };

    const confirmRes = await apiCall(
        apps.baseB,
        apps.appB.config.ownerToken,
        `/api/peers/pending/${link.linkId}/confirm`,
        { body: { fingerprint: apps.appA.peerService()!.publicIdentity().fingerprint } },
    );

    assert.equal(confirmRes.status, 200, `confirm failed: ${JSON.stringify(confirmRes.data)}`);

    const probeRes = await apiCall(
        apps.baseA,
        apps.appA.config.ownerToken,
        `/api/peers/outgoing/${link.linkId}/probe`,
        { body: {} },
    );

    assert.equal(probeRes.status, 200, `probe failed: ${JSON.stringify(probeRes.data)}`);

    return { linkId: link.linkId };
}

async function createAttributedSession(
    app: PocketApp,
    user: User,
    title: string,
): Promise<ConversationId> {
    const { id } = await app.commands.createSession(
        user,
        { cwd: work, title },
        { model: { provider: "faux", modelId: "faux-1" } },
    );

    reqSeq += 1;
    const { submissionId } = await app.commands.submit(id, user, {
        text: "hello",
        requestId: `pwb-init-${reqSeq}`,
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    await until(() => !app.isBusy(id), `session ${String(id)} idle`);

    return id;
}

async function invokeToolTurn(
    app: PocketApp,
    driver: ReturnType<typeof makeHomeDriverModel>,
    user: User,
    conversationId: ConversationId,
    call: ToolCallScript,
): Promise<{ text: string; isError: boolean }> {
    await until(
        () => !app.isBusy(conversationId),
        `conversation ${String(conversationId)} idle before tool`,
    );
    reqSeq += 1;
    const promptTag = `invoke ${call.name} #${reqSeq}`;
    const toolCallId = driver.queueTool(promptTag, call);
    const { submissionId } = await app.commands.submit(conversationId, user, {
        text: promptTag,
        requestId: `pwb-tool-${reqSeq}`,
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    await until(
        () => driver.resultFor(toolCallId) !== undefined && !app.isBusy(conversationId),
        `conversation ${String(conversationId)} idle with result for ${promptTag}`,
    );

    const latest = driver.resultFor(toolCallId);

    assert.ok(latest !== undefined, `expected tool ${call.name} to produce one tool result`);

    return { text: latest.text, isError: latest.isError };
}

async function approveConcurrentPeerPlan(
    app: PocketApp,
    user: User,
    lead: ConversationId,
    slots: readonly {
        slot: string;
        on: string;
        title: string;
        notes: string;
    }[],
): Promise<string> {
    const refs = await app.delegation.listRefs(lead);
    const refId = refs.at(-1)?.ref;

    assert.ok(refId !== undefined, "expected at least one human request ref on lead");

    const { plan } = await app.delegation.proposePlan(lead, {
        summary: "Run concurrent remote peer workers.",
        slots: slots.map((item) => ({
            slot: item.slot,
            target: "team",
            on: item.on,
            folder: "Workspace",
            title: item.title,
            request: [refId],
            notes: item.notes,
        })),
        requestedBy: user.id,
    });

    if (plan.status === "pending") {
        await app.delegation.decidePlanFromWeb(lead, user, plan.id, {
            decision: "approve",
            planHash: plan.planHash,
        });
        await until(() => !app.isBusy(lead), "lead idle after plan approval");
    }

    assert.equal(plan.status, "approved");

    return plan.id;
}

function extractWorkerAddress(text: string): string {
    const match = /\bpeerw:[0-9a-f]{16}\b/.exec(text);

    assert.ok(match !== null, `expected peerw:<16-hex> address in:\n${text}`);
    assert.equal(isPeerWorkerAddress(match[0]), true);

    return match[0];
}

async function allUserEntryTexts(app: PocketApp, cid: ConversationId): Promise<string[]> {
    const conv = await app.conversation(cid);
    const page = await conv.entries({}, 200, undefined, context);
    const out: string[] = [];

    for (const entry of page.items) {
        if (!isUserEntryKind(entry.kind) && entry.kind !== "pocket.note") {
            continue;
        }

        const msg = entry.model?.[0] as { content?: unknown } | undefined;

        if (typeof msg?.content === "string") {
            out.push(msg.content);
        } else if (Array.isArray(msg?.content)) {
            out.push(
                (msg.content as { type?: string; text?: string }[])
                    .flatMap((p) =>
                        p.type === "text" && typeof p.text === "string" ? [p.text] : [],
                    )
                    .join("\n"),
            );
        }
    }

    return out;
}

async function openTrackedPage(
    bag: ResourceBag,
    viewport: { width: number; height: number; scale: number; mobile: boolean },
): Promise<BrowserPage> {
    pageSeq += 1;
    const id = pageSeq;
    const page = await browsers!.open(id);

    bag.pages.push(id);
    await page.setViewport(viewport);

    return page;
}

async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

const see = (page: BrowserPage, script: string, what: string, timeoutMs = 15_000) =>
    until(async () => (await inPage<boolean>(page, script)) === true, what, timeoutMs);

async function installSingleOriginGuard(page: BrowserPage): Promise<void> {
    await page.evaluate(`
        window.__pwbErrors = [];
        window.__pwbForeignFetches = [];
        window.addEventListener("error", (e) => window.__pwbErrors.push(String(e.message || e.error)));
        window.addEventListener("unhandledrejection", (e) => window.__pwbErrors.push(String(e.reason)));
        const origFetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
            const url = typeof input === "string" ? input : input?.url ?? "";
            try {
                const resolved = new URL(url, location.origin);
                if (resolved.origin !== location.origin) {
                    window.__pwbForeignFetches.push(resolved.href);
                }
            } catch {}
            return origFetch(input, init);
        };
    `);
}

async function assertNoErrorsOrForeignFetches(page: BrowserPage): Promise<void> {
    const check = await inPage<{ foreign: string[]; errors: string[] }>(
        page,
        `return JSON.stringify({ foreign: window.__pwbForeignFetches ?? [], errors: window.__pwbErrors ?? [] })`,
    );

    assert.deepEqual(check.foreign, [], `foreign-origin fetches: ${JSON.stringify(check.foreign)}`);
    assert.deepEqual(check.errors, [], `unexpected page errors: ${JSON.stringify(check.errors)}`);
}

async function ensureWorkBarOpen(
    page: BrowserPage,
    barSelector = ".team-bar",
    what = "work bar unfolded",
): Promise<void> {
    await see(
        page,
        `return JSON.stringify(document.querySelector(${JSON.stringify(`${barSelector} .agents-summary`)}) !== null)`,
        `${what} summary visible`,
    );
    await inPage(
        page,
        `const btn = document.querySelector(${JSON.stringify(`${barSelector} .agents-summary`)});
         if (btn && btn.getAttribute("aria-expanded") !== "true") btn.click();
         return "null";`,
    );
    await see(
        page,
        `const btn = document.querySelector(${JSON.stringify(`${barSelector} .agents-summary`)});
         return JSON.stringify(btn?.getAttribute("aria-expanded") === "true");`,
        what,
    );
}

async function foldWorkBar(
    page: BrowserPage,
    barSelector = ".team-bar",
    what = "work bar folded",
): Promise<void> {
    await inPage(
        page,
        `const btn = document.querySelector(${JSON.stringify(`${barSelector} .agents-summary`)});
         if (btn && btn.getAttribute("aria-expanded") === "true") btn.click();
         return "null";`,
    );
    await see(
        page,
        `const btn = document.querySelector(${JSON.stringify(`${barSelector} .agents-summary`)});
         return JSON.stringify(btn?.getAttribute("aria-expanded") === "false");`,
        what,
    );
}

async function flushRender(page: BrowserPage): Promise<void> {
    await page.evaluate(
        `await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));`,
    );
}

async function triggerPeerRefresh(page: BrowserPage): Promise<void> {
    await page.evaluate(`
        const mod = await import("/peers-store.js");
        await mod.refreshPeerSessions({ force: true });
    `);
}

async function setupMultiPocketFixture(
    bag: ResourceBag,
    prefix: string,
    options: { linuxCeiling?: PeerCeiling } = {},
) {
    const latches = makeLatchRegistry(bag);
    const driverA = makeHomeDriverModel(latches);
    const modelB1 = makeRemoteWorkerModel(latches);
    const modelB2 = makeRemoteWorkerModel(latches);

    const appA = await openDisposableApp(bag, `${prefix}-a`, driverA.model.provider, {
        peerDisplayName: "Home A",
        peerWorkerFollowOptions: {
            pollWaitMs: 3_000,
            backoffBaseMs: 25,
            backoffMaxMs: 200,
            holdMs: 50,
        },
    });
    const appB1 = await openDisposableApp(bag, `${prefix}-mac`, modelB1.provider, {
        peerDisplayName: "Mac",
        peerFolderBindings: { Workspace: work },
    });
    const appB2 = await openDisposableApp(bag, `${prefix}-linux`, modelB2.provider, {
        peerDisplayName: "Linux",
        peerFolderBindings: { Workspace: work },
    });

    appA.config.subagentModels = [ALLOWED_MODEL];
    appB1.config.subagentModels = [ALLOWED_MODEL];
    appB2.config.subagentModels = [ALLOWED_MODEL];
    appA.enablePeers();
    appB1.enablePeers();
    appB2.enablePeers();

    const srvA = await startDisposableServer(bag, appA);
    const srvB1 = await startDisposableServer(bag, appB1);
    const srvB2 = await startDisposableServer(bag, appB2);

    const linkMac = await pairApps(
        { appA, baseA: srvA.base, appB: appB1, baseB: srvB1.base },
        { preset: "drive" },
    );
    const linkLinux = await pairApps(
        { appA, baseA: srvA.base, appB: appB2, baseB: srvB2.base },
        options.linuxCeiling !== undefined
            ? { ceiling: options.linuxCeiling }
            : { preset: "drive" },
    );

    return {
        latches,
        driverA,
        appA,
        appB1,
        appB2,
        srvA,
        srvB1,
        srvB2,
        linkMac,
        linkLinux,
        ownerA: ownerOf(appA),
    };
}

before(() => {
    if (skipReason !== false) {
        return;
    }

    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "peer-work-bar-browser-")),
        load: async () => undefined,
        save: () => {},
    });
});

after(async () => {
    await browsers?.closeAll({ final: true });
    cleanUp();
});

describe("Parent work bar (.team-bar) with remote peer workers", () => {
    test(
        "mixed local + overlapping remote workers, navigation, scoped Stop, Finished row, and final report back in parent (phone 390x844 & desktop 1440x900)",
        { skip: skipReason, timeout: 90_000 },
        async () => {
            const bag = makeBag();

            try {
                const { latches, driverA, appA, appB1, appB2, srvA, linkMac, linkLinux, ownerA } =
                    await setupMultiPocketFixture(bag, "pwb-mixed");

                const lead1 = await createAttributedSession(appA, ownerA, "Release Lead");
                const planId = await approveConcurrentPeerPlan(appA, ownerA, lead1, [
                    {
                        slot: "mac",
                        on: "Mac",
                        title: "Inventory QA",
                        notes: "HOLD_REMOTE:mac-lead1 REPLY_TEXT:MAC_FINAL_INVENTORY_OK",
                    },
                    {
                        slot: "linux",
                        on: "Linux",
                        title: "Inventory QA",
                        notes: "HOLD_REMOTE:linux-lead1 REPLY_TEXT:LINUX_SHOULD_ABORT",
                    },
                ]);

                // Start remote worker on "Mac" titled "Inventory QA" (held busy).
                const startMac = await invokeToolTurn(appA, driverA, ownerA, lead1, {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: "Mac",
                        folder: "Workspace",
                        title: "Inventory QA",
                        plan: planId,
                        slot: "mac",
                    },
                });

                assert.equal(startMac.isError, false, `startMac failed: ${startMac.text}`);
                const macAddr = extractWorkerAddress(startMac.text);
                const macProxy = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead1, context))
                    ?.items[macAddr];

                assert.ok(macProxy !== undefined, "expected Mac proxy on lead1");
                const macCid = macProxy.remoteSessionId as unknown as ConversationId;

                await until(() => appB1.isBusy(macCid), "Mac worker busy");

                // Start remote worker on "Linux" with the EXACT SAME title "Inventory QA" (held busy).
                const startLinux = await invokeToolTurn(appA, driverA, ownerA, lead1, {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: "Linux",
                        folder: "Workspace",
                        title: "Inventory QA",
                        plan: planId,
                        slot: "linux",
                    },
                });

                assert.equal(startLinux.isError, false, `startLinux failed: ${startLinux.text}`);
                const linuxAddr = extractWorkerAddress(startLinux.text);
                const linuxProxy = (
                    await appA.harness.snapshot(PeerWorkerProxiesDoc, lead1, context)
                )?.items[linuxAddr];

                assert.ok(linuxProxy !== undefined, "expected Linux proxy on lead1");
                const linuxCid = linuxProxy.remoteSessionId as unknown as ConversationId;

                await until(() => appB2.isBusy(linuxCid), "Linux worker busy");

                // Start a real local linked worker on lead1 with the EXACT SAME title "Inventory QA" (held busy).
                const { session: localWorker } = await appA.linkedSessions.start(
                    lead1,
                    { title: "Inventory QA", message: "HOLD_LOCAL:local-lead1" },
                    "local-inventory-qa",
                );

                await until(() => appA.isBusy(localWorker), "local Inventory QA worker busy");

                // Open lead1 in Chromium at phone (390x844) viewport.
                const page = await openTrackedPage(bag, PHONE);

                await page.navigate(
                    `${srvA.base}/login?token=${encodeURIComponent(appA.config.ownerToken)}&next=${encodeURIComponent(`/s/${lead1}`)}`,
                );
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(store.state.me?.role === "owner" && store.state.conversationId === ${Number(lead1)});`,
                    "signed in on lead1",
                );
                await installSingleOriginGuard(page);
                await triggerPeerRefresh(page);

                await ensureWorkBarOpen(page, ".team-bar", "lead1 work bar open");
                await see(
                    page,
                    `return JSON.stringify(
                        document.querySelectorAll(".team-bar .team-row").length === 3 &&
                        document.querySelector('.team-row.peer-worker[data-peer-worker="${macAddr}"]') !== null &&
                        document.querySelector('.team-row.peer-worker[data-peer-worker="${linuxAddr}"]') !== null
                    )`,
                    "all 3 Inventory QA siblings in .team-bar",
                );

                // Verify row DOM hooks, machine labels, absence of data-peek / .team-kind on remote rows,
                // and clean phone (390x844) layout.
                const phoneSnapshot = await inPage<{
                    scrollWidth: number;
                    innerWidth: number;
                    rowCount: number;
                    local: {
                        name: string | null;
                        hasPeerHost: boolean;
                        hasTeamKind: boolean;
                        isPeerWorker: boolean;
                    };
                    mac: {
                        link: string | null;
                        session: string | null;
                        hasDataPeek: boolean;
                        hasTeamKind: boolean;
                        name: string | null;
                        hostText: string | null;
                        hostAttr: string | null;
                        hasStop: boolean;
                    };
                    linux: {
                        link: string | null;
                        session: string | null;
                        hasDataPeek: boolean;
                        hasTeamKind: boolean;
                        name: string | null;
                        hostText: string | null;
                        hostAttr: string | null;
                        hasStop: boolean;
                    };
                    maxRowRight: number;
                    minOpenHeight: number;
                    hostsVisible: boolean;
                }>(
                    page,
                    `const rows = [...document.querySelectorAll(".team-bar .team-row")];
                     const localRow = document.querySelector('.team-bar .team-row[data-peek="${Number(localWorker)}"]');
                     const macRow = document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${macAddr}"]');
                     const linuxRow = document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${linuxAddr}"]');
                     const hostRects = [...document.querySelectorAll(".team-bar .team-peer-host")].map((el) => el.getBoundingClientRect());
                     return JSON.stringify({
                         scrollWidth: document.documentElement.scrollWidth,
                         innerWidth: window.innerWidth,
                         rowCount: rows.length,
                         local: {
                             name: localRow?.querySelector(".agent-name")?.textContent?.trim() ?? null,
                             hasPeerHost: localRow?.querySelector(".team-peer-host") !== null,
                             hasTeamKind: localRow?.querySelector(".team-kind") !== null,
                             isPeerWorker: localRow?.classList.contains("peer-worker") ?? false,
                         },
                         mac: {
                             link: macRow?.getAttribute("data-peer-link") ?? null,
                             session: macRow?.getAttribute("data-peer-session") ?? null,
                             hasDataPeek: macRow?.hasAttribute("data-peek") ?? false,
                             hasTeamKind: macRow?.querySelector(".team-kind") !== null,
                             name: macRow?.querySelector(".agent-name")?.textContent?.trim() ?? null,
                             hostText: macRow?.querySelector(".team-peer-host")?.textContent?.trim() ?? null,
                             hostAttr: macRow?.querySelector(".team-peer-host")?.getAttribute("data-peer-host") ?? null,
                             hasStop: macRow?.querySelector(".agent-stop") !== null,
                         },
                         linux: {
                             link: linuxRow?.getAttribute("data-peer-link") ?? null,
                             session: linuxRow?.getAttribute("data-peer-session") ?? null,
                             hasDataPeek: linuxRow?.hasAttribute("data-peek") ?? false,
                             hasTeamKind: linuxRow?.querySelector(".team-kind") !== null,
                             name: linuxRow?.querySelector(".agent-name")?.textContent?.trim() ?? null,
                             hostText: linuxRow?.querySelector(".team-peer-host")?.textContent?.trim() ?? null,
                             hostAttr: linuxRow?.querySelector(".team-peer-host")?.getAttribute("data-peer-host") ?? null,
                             hasStop: linuxRow?.querySelector(".agent-stop") !== null,
                         },
                         maxRowRight: Math.max(...rows.map((r) => r.getBoundingClientRect().right)),
                         minOpenHeight: Math.min(...rows.map((r) => r.querySelector(".agent-open")?.getBoundingClientRect().height ?? 0)),
                         hostsVisible: hostRects.length === 2 && hostRects.every((r) => r.width > 0 && r.height > 0 && r.right <= window.innerWidth),
                     });`,
                );

                assert.equal(phoneSnapshot.rowCount, 3);
                assert.equal(phoneSnapshot.local.name, "Inventory QA");
                assert.equal(
                    phoneSnapshot.local.hasPeerHost,
                    false,
                    "local row must not have .team-peer-host",
                );
                assert.equal(phoneSnapshot.local.hasTeamKind, true, "local row keeps .team-kind");
                assert.equal(phoneSnapshot.local.isPeerWorker, false);

                assert.equal(phoneSnapshot.mac.link, linkMac.linkId);
                assert.equal(phoneSnapshot.mac.session, String(macProxy.remoteSessionId));
                assert.equal(
                    phoneSnapshot.mac.hasDataPeek,
                    false,
                    "remote row must not have data-peek",
                );
                assert.equal(
                    phoneSnapshot.mac.hasTeamKind,
                    false,
                    "remote row must not have .team-kind",
                );
                assert.equal(phoneSnapshot.mac.name, "Inventory QA");
                assert.equal(phoneSnapshot.mac.hostText, "Mac");
                assert.equal(phoneSnapshot.mac.hostAttr, "Mac");
                assert.equal(phoneSnapshot.mac.hasStop, true);

                assert.equal(phoneSnapshot.linux.link, linkLinux.linkId);
                assert.equal(phoneSnapshot.linux.session, String(linuxProxy.remoteSessionId));
                assert.equal(
                    phoneSnapshot.linux.hasDataPeek,
                    false,
                    "remote row must not have data-peek",
                );
                assert.equal(
                    phoneSnapshot.linux.hasTeamKind,
                    false,
                    "remote row must not have .team-kind",
                );
                assert.equal(phoneSnapshot.linux.name, "Inventory QA");
                assert.equal(phoneSnapshot.linux.hostText, "Linux");
                assert.equal(phoneSnapshot.linux.hostAttr, "Linux");
                assert.equal(phoneSnapshot.linux.hasStop, true);

                assert.ok(
                    phoneSnapshot.scrollWidth <= phoneSnapshot.innerWidth,
                    `phone horizontal overflow: scrollWidth=${phoneSnapshot.scrollWidth} > innerWidth=${phoneSnapshot.innerWidth}`,
                );
                assert.ok(
                    phoneSnapshot.maxRowRight <= phoneSnapshot.innerWidth,
                    `phone row overflowed right edge: ${phoneSnapshot.maxRowRight} > ${phoneSnapshot.innerWidth}`,
                );
                assert.ok(
                    phoneSnapshot.minOpenHeight >= 40,
                    `phone .agent-open tap target too short: ${phoneSnapshot.minOpenHeight}px`,
                );
                assert.equal(
                    phoneSnapshot.hostsVisible,
                    true,
                    "both machine labels visible on phone",
                );

                // Click the "Mac" row -> opens PeerSessionView for Mac's exact (linkId, remoteSessionId) -> Back to lead1.
                await inPage(
                    page,
                    `document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${macAddr}"] .agent-open').click(); return "null";`,
                );
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     const view = document.querySelector('[data-part="peer-session-view"]');
                     const pill = view?.querySelector(".peer-pill.kind-peer")?.textContent?.trim();
                     return JSON.stringify(
                         view !== null &&
                         pill === "Peer: Mac" &&
                         store.state.peerSession?.linkId === ${JSON.stringify(linkMac.linkId)} &&
                         store.state.peerSession?.sessionId === ${macProxy.remoteSessionId}
                     );`,
                    "PeerSessionView opened for Mac worker",
                );
                await inPage(
                    page,
                    `document.querySelector('.peer-topbar .peer-back-btn').click(); return "null";`,
                );
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(
                         document.querySelector('[data-part="peer-session-view"]') === null &&
                         store.state.peerSession === null &&
                         store.state.conversationId === ${Number(lead1)}
                     );`,
                    "returned from Mac PeerSessionView to lead1",
                );

                // Click the "Linux" row -> opens PeerSessionView for Linux's exact (linkId, remoteSessionId) -> Back to lead1.
                await ensureWorkBarOpen(page, ".team-bar", "lead1 work bar open for Linux");
                await inPage(
                    page,
                    `document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${linuxAddr}"] .agent-open').click(); return "null";`,
                );
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     const view = document.querySelector('[data-part="peer-session-view"]');
                     const pill = view?.querySelector(".peer-pill.kind-peer")?.textContent?.trim();
                     return JSON.stringify(
                         view !== null &&
                         pill === "Peer: Linux" &&
                         store.state.peerSession?.linkId === ${JSON.stringify(linkLinux.linkId)} &&
                         store.state.peerSession?.sessionId === ${linuxProxy.remoteSessionId}
                     );`,
                    "PeerSessionView opened for Linux worker",
                );
                await inPage(
                    page,
                    `document.querySelector('.peer-topbar .peer-back-btn').click(); return "null";`,
                );
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(
                         document.querySelector('[data-part="peer-session-view"]') === null &&
                         store.state.peerSession === null &&
                         store.state.conversationId === ${Number(lead1)}
                     );`,
                    "returned from Linux PeerSessionView to lead1",
                );

                // Fresh desktop (1440x900) initial route load with ZERO manual refreshPeerSessions calls:
                // .team-bar must automatically settle to "3 work" (all 3 rows .working, zero "Unavailable ... status unknown").
                const freshDesktopPage = await openTrackedPage(bag, DESKTOP);

                await freshDesktopPage.navigate(
                    `${srvA.base}/login?token=${encodeURIComponent(appA.config.ownerToken)}&next=${encodeURIComponent(`/s/${lead1}`)}`,
                );
                await see(
                    freshDesktopPage,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(store.state.me?.role === "owner" && store.state.conversationId === ${Number(lead1)});`,
                    "fresh desktop page signed in on lead1",
                );
                await installSingleOriginGuard(freshDesktopPage);
                await see(
                    freshDesktopPage,
                    `const count = document.querySelector(".team-bar .agents-count")?.textContent?.trim() ?? "";
                     return JSON.stringify(count.includes("3 work"));`,
                    "fresh desktop route load automatically settles .team-bar to 3 work without manual refresh",
                );
                await ensureWorkBarOpen(
                    freshDesktopPage,
                    ".team-bar",
                    "fresh desktop work bar open",
                );
                const freshDesktopSnap = await inPage<{
                    workingCount: number;
                    macWorking: boolean;
                    linuxWorking: boolean;
                    localWorking: boolean;
                    barText: string;
                }>(
                    freshDesktopPage,
                    `const bar = document.querySelector(".team-bar");
                     return JSON.stringify({
                         workingCount: document.querySelectorAll(".team-bar .team-row.working").length,
                         macWorking: document.querySelector('.team-bar .team-row.peer-worker.working[data-peer-worker="${macAddr}"]') !== null,
                         linuxWorking: document.querySelector('.team-bar .team-row.peer-worker.working[data-peer-worker="${linuxAddr}"]') !== null,
                         localWorking: document.querySelector('.team-bar .team-row.working[data-peek="${Number(localWorker)}"]') !== null,
                         barText: bar?.innerText ?? "",
                     });`,
                );

                assert.equal(freshDesktopSnap.workingCount, 3, "all 3 rows must be .working");
                assert.equal(freshDesktopSnap.macWorking, true);
                assert.equal(freshDesktopSnap.linuxWorking, true);
                assert.equal(freshDesktopSnap.localWorking, true);
                assert.doesNotMatch(
                    freshDesktopSnap.barText,
                    /Unavailable.*status unknown/i,
                    `fresh desktop load must not show Unavailable status unknown: ${freshDesktopSnap.barText}`,
                );
                await assertNoErrorsOrForeignFetches(freshDesktopPage);

                // Check desktop (1440x900) layout of .team-bar.
                await page.setViewport(DESKTOP);
                await ensureWorkBarOpen(page, ".team-bar", "lead1 work bar open on desktop");
                const desktopLayout = await inPage<{
                    scrollWidth: number;
                    innerWidth: number;
                    hosts: string[];
                    hostsVisible: boolean;
                }>(
                    page,
                    `const hostEls = [...document.querySelectorAll(".team-bar .team-peer-host")];
                     return JSON.stringify({
                         scrollWidth: document.documentElement.scrollWidth,
                         innerWidth: window.innerWidth,
                         hosts: hostEls.map((el) => el.textContent.trim()).sort(),
                         hostsVisible: hostEls.every((el) => {
                             const r = el.getBoundingClientRect();
                             return r.width > 0 && r.height > 0 && r.right <= window.innerWidth;
                         }),
                     });`,
                );

                assert.ok(
                    desktopLayout.scrollWidth <= desktopLayout.innerWidth,
                    `desktop horizontal overflow: ${desktopLayout.scrollWidth} > ${desktopLayout.innerWidth}`,
                );
                assert.deepEqual(desktopLayout.hosts, ["Linux", "Mac"]);
                assert.equal(desktopLayout.hostsVisible, true);

                // Stop the "Linux" worker directly from lead1's work bar.
                await inPage(
                    page,
                    `document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${linuxAddr}"] .agent-stop').click(); return "null";`,
                );
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${linuxAddr}"] .team-confirm .button.danger') !== null)`,
                    "Linux Stop confirmation shown",
                );
                await inPage(
                    page,
                    `document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${linuxAddr}"] .team-confirm .button.danger').click(); return "null";`,
                );
                await until(() => !appB2.isBusy(linuxCid), "Linux worker aborted on B2");
                await triggerPeerRefresh(page);

                // Linux moves to Finished while Mac and local siblings stay active.
                await see(
                    page,
                    `return JSON.stringify(
                        document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${linuxAddr}"]') === null &&
                        document.querySelector('.team-bar .team-row.peer-worker[data-peer-worker="${macAddr}"]') !== null &&
                        document.querySelector('.team-bar .team-row[data-peek="${Number(localWorker)}"]') !== null &&
                        document.querySelector('.team-bar .team-finished .team-link') !== null
                    )`,
                    "Linux moved to Finished while Mac & local remain active",
                );

                // Expand Finished -> verify .team-fin-row.peer-worker for Linux and click it to open its relayed session.
                await inPage(
                    page,
                    `const showBtn = [...document.querySelectorAll(".team-bar .team-finished .team-link")].find((b) => b.textContent.trim() === "Show");
                     showBtn?.click();
                     return "null";`,
                );
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('.team-bar .team-fin-row.peer-worker[data-peer-worker="${linuxAddr}"]') !== null)`,
                    "finished Linux row rendered",
                );
                const finLinux = await inPage<{
                    link: string | null;
                    session: string | null;
                    hasDataPeek: boolean;
                    hostText: string | null;
                    isStopped: boolean;
                }>(
                    page,
                    `const fin = document.querySelector('.team-bar .team-fin-row.peer-worker[data-peer-worker="${linuxAddr}"]');
                     return JSON.stringify({
                         link: fin?.getAttribute("data-peer-link") ?? null,
                         session: fin?.getAttribute("data-peer-session") ?? null,
                         hasDataPeek: fin?.hasAttribute("data-peek") ?? false,
                         hostText: fin?.querySelector(".team-peer-host")?.textContent?.trim() ?? null,
                         isStopped: Boolean(fin && (fin.classList.contains("stopped") || /stopped/i.test(fin.textContent ?? ""))),
                     });`,
                );

                assert.equal(finLinux.link, linkLinux.linkId);
                assert.equal(finLinux.session, String(linuxProxy.remoteSessionId));
                assert.equal(
                    finLinux.hasDataPeek,
                    false,
                    "finished remote row must not have data-peek",
                );
                assert.equal(finLinux.hostText, "Linux");
                assert.equal(finLinux.isStopped, true, "finished Linux row reflects stopped state");

                await inPage(
                    page,
                    `document.querySelector('.team-bar .team-fin-row.peer-worker[data-peer-worker="${linuxAddr}"]').click(); return "null";`,
                );
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(
                         document.querySelector('[data-part="peer-session-view"]') !== null &&
                         store.state.peerSession?.linkId === ${JSON.stringify(linkLinux.linkId)} &&
                         store.state.peerSession?.sessionId === ${linuxProxy.remoteSessionId}
                     );`,
                    "clicking finished Linux row opens its relayed session",
                );
                await inPage(
                    page,
                    `document.querySelector('.peer-topbar .peer-back-btn').click(); return "null";`,
                );
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('[data-part="peer-session-view"]') === null)`,
                    "returned to lead1 from finished Linux view",
                );

                // Release Mac latch so it completes normally with MAC_FINAL_INVENTORY_OK, and stop local sibling.
                latches.release("mac-lead1");
                await until(() => !appB1.isBusy(macCid), "Mac worker completed normally");
                await appA.commands.abort(localWorker, ownerA);
                await until(() => !appA.isBusy(localWorker), "local sibling stopped");

                // Final <peer-worker-report> arrives back in lead1's transcript.
                await until(async () => {
                    const texts = await allUserEntryTexts(appA, lead1);

                    return texts.some(
                        (entry) =>
                            entry.includes("<peer-worker-report") &&
                            entry.includes(macAddr) &&
                            entry.includes("MAC_FINAL_INVENTORY_OK"),
                    );
                }, "lead1 received Mac <peer-worker-report> with MAC_FINAL_INVENTORY_OK");

                await see(
                    page,
                    `const { store } = await import("/store.js");
                     const entries = [...(store.state.view.entries?.values?.() ?? [])];
                     return JSON.stringify(entries.some((e) => typeof e.text === "string" && e.text.includes("MAC_FINAL_INVENTORY_OK")));`,
                    "lead1 browser transcript received MAC_FINAL_INVENTORY_OK",
                );

                // Once nothing is active, .team-bar cleanly disappears.
                await triggerPeerRefresh(page);
                await see(
                    page,
                    `return JSON.stringify(document.querySelector(".team-bar") === null)`,
                    ".team-bar disappears once no worker is active",
                );

                await assertNoErrorsOrForeignFetches(page);
            } finally {
                await disposeBag(bag);
            }
        },
    );

    test(
        "scoped Stop enforcement (no Stop without stop scope), truthful offline/stale recovery, and revoked stale + Dismiss",
        { skip: skipReason, timeout: 90_000 },
        async () => {
            const bag = makeBag();

            try {
                // Pair B2 ("Linux") WITHOUT the "stop" scope so canStop is false on both A and B2.
                const linuxNoStopCeiling: PeerCeiling = {
                    scopes: ["list", "read", "start", "message"],
                    reach: "all",
                    folders: ["Workspace"],
                    models: [ALLOWED_MODEL],
                    maxSpendUsd: null,
                    maxRunningSessions: 10,
                    maxStartsPerHour: 20,
                    maxMessagesPerHour: 100,
                    allowAgents: true,
                };
                const { driverA, appA, appB1, appB2, srvA, srvB1, linkLinux, ownerA } =
                    await setupMultiPocketFixture(bag, "pwb-scoped", {
                        linuxCeiling: linuxNoStopCeiling,
                    });

                const lead = await createAttributedSession(appA, ownerA, "Scoped Control Lead");
                const planId = await approveConcurrentPeerPlan(appA, ownerA, lead, [
                    {
                        slot: "mac",
                        on: "Mac",
                        title: "Mac Sync",
                        notes: "HOLD_REMOTE:mac-offline REPLY_TEXT:MAC_RECOVERED_OK",
                    },
                    {
                        slot: "linux",
                        on: "Linux",
                        title: "Linux Build",
                        notes: "HOLD_REMOTE:linux-nostop REPLY_TEXT:LINUX_NOSTOP_OK",
                    },
                ]);

                const startMac = await invokeToolTurn(appA, driverA, ownerA, lead, {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: "Mac",
                        folder: "Workspace",
                        title: "Mac Sync",
                        plan: planId,
                        slot: "mac",
                    },
                });

                assert.equal(startMac.isError, false, `startMac failed: ${startMac.text}`);
                const macAddr = extractWorkerAddress(startMac.text);
                const macProxy = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))
                    ?.items[macAddr];

                assert.ok(macProxy !== undefined);
                await until(
                    () => appB1.isBusy(macProxy.remoteSessionId as unknown as ConversationId),
                    "Mac worker busy",
                );

                const startLinux = await invokeToolTurn(appA, driverA, ownerA, lead, {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: "Linux",
                        folder: "Workspace",
                        title: "Linux Build",
                        plan: planId,
                        slot: "linux",
                    },
                });

                assert.equal(startLinux.isError, false, `startLinux failed: ${startLinux.text}`);
                const linuxAddr = extractWorkerAddress(startLinux.text);
                const linuxProxy = (
                    await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context)
                )?.items[linuxAddr];

                assert.ok(linuxProxy !== undefined);
                await until(
                    () => appB2.isBusy(linuxProxy.remoteSessionId as unknown as ConversationId),
                    "Linux no-stop worker busy",
                );

                const page = await openTrackedPage(bag, PHONE);

                await page.navigate(
                    `${srvA.base}/login?token=${encodeURIComponent(appA.config.ownerToken)}&next=${encodeURIComponent(`/s/${lead}`)}`,
                );
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(store.state.me?.role === "owner" && store.state.conversationId === ${Number(lead)});`,
                    "signed in on lead",
                );
                await installSingleOriginGuard(page);
                await triggerPeerRefresh(page);
                await ensureWorkBarOpen(page, ".team-bar", "scoped lead work bar open");

                await see(
                    page,
                    `return JSON.stringify(
                        document.querySelector('.team-row.peer-worker.working[data-peer-worker="${macAddr}"]') !== null &&
                        document.querySelector('.team-row.peer-worker.working[data-peer-worker="${linuxAddr}"]') !== null
                    )`,
                    "both Mac and Linux working rows rendered",
                );

                // Scoped Stop enforcement: Linux (no "stop" scope) has NO .agent-stop; Mac HAS .agent-stop.
                const scopedCheck = await inPage<{
                    macHasStop: boolean;
                    linuxHasStop: boolean;
                }>(
                    page,
                    `const macRow = document.querySelector('.team-row.peer-worker[data-peer-worker="${macAddr}"]');
                     const linuxRow = document.querySelector('.team-row.peer-worker[data-peer-worker="${linuxAddr}"]');
                     return JSON.stringify({
                         macHasStop: macRow?.querySelector(".agent-stop") !== null,
                         linuxHasStop: linuxRow?.querySelector(".agent-stop") !== null,
                     });`,
                );

                assert.equal(
                    scopedCheck.macHasStop,
                    true,
                    "Mac link with stop scope shows .agent-stop",
                );
                assert.equal(
                    scopedCheck.linuxHasStop,
                    false,
                    "Linux link without stop scope must NOT render .agent-stop",
                );

                // Block /peer/v1/* on B1 (Mac) -> refresh -> truthful .team-row.stale (offline/stale, never done/stopped, no Stop).
                srvB1.setPeerBlocked(true);

                try {
                    await triggerPeerRefresh(page);
                    await see(
                        page,
                        `return JSON.stringify(document.querySelector('.team-row.peer-worker.stale[data-peer-worker="${macAddr}"]') !== null)`,
                        "Mac row transitions to .team-row.stale while offline",
                    );

                    const offlineRow = await inPage<{
                        text: string;
                        hasStop: boolean;
                        hasDoneClass: boolean;
                        hasStoppedClass: boolean;
                    }>(
                        page,
                        `const row = document.querySelector('.team-row.peer-worker.stale[data-peer-worker="${macAddr}"]');
                         return JSON.stringify({
                             text: row?.innerText ?? "",
                             hasStop: row?.querySelector(".agent-stop") !== null,
                             hasDoneClass: row?.classList.contains("done") ?? false,
                             hasStoppedClass: row?.classList.contains("stopped") ?? false,
                         });`,
                    );

                    assert.equal(
                        offlineRow.hasStop,
                        false,
                        "offline row must NOT render .agent-stop",
                    );
                    assert.equal(offlineRow.hasDoneClass, false);
                    assert.equal(offlineRow.hasStoppedClass, false);
                    assert.doesNotMatch(
                        offlineRow.text,
                        /\b(?:done|stopped)\b/i,
                        `offline row must never falsely report done/stopped: ${offlineRow.text}`,
                    );
                    assert.match(
                        offlineRow.text,
                        /offline|unreachable|stale|unknown|reconnecting|unavailable/i,
                        `offline row must display truthful offline/stale state: ${offlineRow.text}`,
                    );
                } finally {
                    srvB1.setPeerBlocked(false);
                }

                // Restore B1 inbound and refresh -> Mac row returns to live "working" state with .agent-stop!
                await triggerPeerRefresh(page);
                await see(
                    page,
                    `const row = document.querySelector('.team-row.peer-worker.working[data-peer-worker="${macAddr}"]');
                     return JSON.stringify(row !== null && !row.classList.contains("stale") && row.querySelector(".agent-stop") !== null);`,
                    "Mac row recovers to live working state after B1 comes back",
                );

                // Revoke the link on B2 while the Linux worker is active -> truthful .team-row.stale (no Stop) + Dismiss removes it cleanly.
                await appB2.revokeIncomingPeerLink(linkLinux.linkId);
                await triggerPeerRefresh(page);
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker.stale[data-peer-worker="${linuxAddr}"]') !== null)`,
                    "revoked Linux row becomes .team-row.stale",
                );

                const revokedRow = await inPage<{
                    text: string;
                    hasStop: boolean;
                    hasDismiss: boolean;
                }>(
                    page,
                    `const row = document.querySelector('.team-row.peer-worker.stale[data-peer-worker="${linuxAddr}"]');
                     const dismiss = [...(row?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === "Dismiss");
                     return JSON.stringify({
                         text: row?.innerText ?? "",
                         hasStop: row?.querySelector(".agent-stop") !== null,
                         hasDismiss: dismiss !== undefined,
                     });`,
                );

                assert.equal(revokedRow.hasStop, false, "revoked row must NOT render .agent-stop");
                assert.equal(revokedRow.hasDismiss, true, "revoked stale row must offer Dismiss");
                assert.doesNotMatch(
                    revokedRow.text,
                    /\bdone\b/i,
                    `revoked row must never report done: ${revokedRow.text}`,
                );

                await inPage(
                    page,
                    `const row = document.querySelector('.team-row.peer-worker.stale[data-peer-worker="${linuxAddr}"]');
                     const dismiss = [...row.querySelectorAll("button")].find((b) => b.textContent.trim() === "Dismiss");
                     dismiss.click();
                     return "null";`,
                );
                await see(
                    page,
                    `return JSON.stringify(
                        document.querySelector('.team-row.peer-worker[data-peer-worker="${linuxAddr}"]') === null &&
                        document.querySelector('.team-row.peer-worker.working[data-peer-worker="${macAddr}"]') !== null
                    )`,
                    "Dismiss removes revoked Linux row while Mac stays active",
                );

                // Ambiguous Stop reconciliation survives offline transition:
                // open Stop confirm, drop B1 inbound so the Stop POST hits a transport error and flips
                // the link offline -> .team-confirm MUST stay mounted with Retry same request & Discard
                // even while the row transitions to .stale, then restoring B1 + Retry same request aborts B1 cleanly.
                const macCid = macProxy.remoteSessionId as unknown as ConversationId;

                await inPage(
                    page,
                    `window.__stopOpKeys = [];
                     const prevFetch = window.fetch;
                     window.fetch = (input, init) => {
                         const url = typeof input === "string" ? input : input?.url ?? "";
                         if (url.includes("/api/peers/outgoing/") && url.includes("/stop") && init?.method === "POST") {
                             try {
                                 const parsed = JSON.parse(String(init.body || "{}"));
                                 window.__stopOpKeys.push(parsed.operationKey);
                             } catch {}
                         }
                         return prevFetch(input, init);
                     };
                     document.querySelector('.team-row.peer-worker.working[data-peer-worker="${macAddr}"] .agent-stop').click();
                     return "null";`,
                );
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker[data-peer-worker="${macAddr}"] .team-confirm .button.danger') !== null)`,
                    "Mac Stop confirm open before offline drop",
                );

                srvB1.setPeerBlocked(true);

                try {
                    await inPage(
                        page,
                        `document.querySelector('.team-row.peer-worker[data-peer-worker="${macAddr}"] .team-confirm .button.danger').click(); return "null";`,
                    );
                    await see(
                        page,
                        `const confirm = document.querySelector('.team-row.peer-worker[data-peer-worker="${macAddr}"] .team-confirm');
                         const labels = [...(confirm?.querySelectorAll("button") ?? [])].map((b) => b.textContent.trim());
                         return JSON.stringify(labels.includes("Retry same request") && labels.includes("Discard"));`,
                        "ambiguous Stop shows Retry same request and Discard",
                    );
                    await triggerPeerRefresh(page);
                    await see(
                        page,
                        `const row = document.querySelector('.team-row.peer-worker.stale[data-peer-worker="${macAddr}"]');
                         const labels = [...(row?.querySelectorAll(".team-confirm button") ?? [])].map((b) => b.textContent.trim());
                         return JSON.stringify(
                             row !== null &&
                             labels.includes("Retry same request") &&
                             labels.includes("Discard")
                         );`,
                        "Stop reconciliation confirm stays mounted across offline .stale transition",
                    );
                } finally {
                    srvB1.setPeerBlocked(false);
                }

                await inPage(
                    page,
                    `const btn = [...document.querySelectorAll('.team-row.peer-worker[data-peer-worker="${macAddr}"] .team-confirm button')].find((b) => b.textContent.trim() === "Retry same request");
                     btn.click();
                     return "null";`,
                );
                await until(
                    () => !appB1.isBusy(macCid),
                    "Mac worker aborted cleanly by Retry same request",
                );
                await triggerPeerRefresh(page);
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker[data-peer-worker="${macAddr}"] .team-confirm') === null)`,
                    "Stop confirm closed after reconciled retry",
                );

                const stopOpKeys = await inPage<string[]>(
                    page,
                    `return JSON.stringify(window.__stopOpKeys ?? [])`,
                );

                assert.equal(stopOpKeys.length, 2, "expected initial Stop + explicit Retry");
                assert.equal(
                    stopOpKeys[0],
                    stopOpKeys[1],
                    "Retry same request must reuse the exact same operationKey",
                );

                await assertNoErrorsOrForeignFetches(page);
            } finally {
                await disposeBag(bag);
            }
        },
    );

    test(
        "PiP origin in floating panel (phone & desktop, Stop from PiP bar) and strict isolation for unrelated parents and shared-session guests",
        { skip: skipReason, timeout: 90_000 },
        async () => {
            const bag = makeBag();

            try {
                const { driverA, appA, appB1, srvA, srvB1, linkMac, ownerA } =
                    await setupMultiPocketFixture(bag, "pwb-isolation");

                const lead1 = await createAttributedSession(appA, ownerA, "Lead With Remote");
                const lead2 = await createAttributedSession(appA, ownerA, "Unrelated Local Lead");
                const pipA = await appA.pip.ensure(ownerA);

                await appA.commands.configure(pipA, ownerA, {
                    model: { provider: "faux", modelId: "faux-1" },
                });

                // Start a remote worker on "Mac" owned by lead1 (held busy).
                const startLead1 = await invokeToolTurn(appA, driverA, ownerA, lead1, {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: "Mac",
                        folder: "Workspace",
                        title: "Owner Secret Mac Task",
                        request: [CURRENT_REF],
                        notes: "HOLD_REMOTE:mac-lead1-iso REPLY_TEXT:LEAD1_ISO_OK",
                    },
                });

                assert.equal(startLead1.isError, false, `lead1 start failed: ${startLead1.text}`);
                const lead1MacAddr = extractWorkerAddress(startLead1.text);
                const lead1MacProxy = (
                    await appA.harness.snapshot(PeerWorkerProxiesDoc, lead1, context)
                )?.items[lead1MacAddr];

                assert.ok(lead1MacProxy !== undefined);
                const lead1MacCid = lead1MacProxy.remoteSessionId as unknown as ConversationId;

                await until(() => appB1.isBusy(lead1MacCid), "lead1 Mac worker busy");

                // Have PiP start its own remote worker on "Mac" via session_start (held busy).
                const startPip = await invokeToolTurn(appA, driverA, ownerA, pipA, {
                    name: "session_start",
                    arguments: {
                        on: "Mac",
                        folder: "Workspace",
                        title: "PiP Mac Check",
                        request: [CURRENT_REF],
                        notes: "HOLD_REMOTE:mac-pip REPLY_TEXT:PIP_SHOULD_ABORT",
                    },
                });

                assert.equal(startPip.isError, false, `PiP session_start failed: ${startPip.text}`);
                const pipAddr = extractWorkerAddress(startPip.text);
                const pipProxy = (await appA.harness.snapshot(PeerWorkerProxiesDoc, pipA, context))
                    ?.items[pipAddr];

                assert.ok(pipProxy !== undefined);
                const pipCid = pipProxy.remoteSessionId as unknown as ConversationId;

                await until(() => appB1.isBusy(pipCid), "PiP Mac worker busy");

                // Open unrelated local session lead2 at phone (390x844) viewport -> ZERO .team-bar & empty peerWorkers.
                const ownerPage = await openTrackedPage(bag, PHONE);

                await ownerPage.navigate(
                    `${srvA.base}/login?token=${encodeURIComponent(appA.config.ownerToken)}&next=${encodeURIComponent(`/s/${lead2}`)}`,
                );
                await see(
                    ownerPage,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(store.state.me?.role === "owner" && store.state.conversationId === ${Number(lead2)});`,
                    "owner signed in on lead2",
                );
                await installSingleOriginGuard(ownerPage);
                await triggerPeerRefresh(ownerPage);

                const lead2Check = await inPage<{
                    hasBar: boolean;
                    peerWorkers: unknown;
                    bodyText: string;
                }>(
                    ownerPage,
                    `const { store } = await import("/store.js");
                     return JSON.stringify({
                         hasBar: document.querySelector(".team-bar") !== null,
                         peerWorkers: store.state.view.peerWorkers,
                         bodyText: document.body.innerText ?? "",
                     });`,
                );

                assert.equal(lead2Check.hasBar, false, "unrelated lead2 must have ZERO .team-bar");
                assert.deepEqual(
                    lead2Check.peerWorkers,
                    [],
                    "unrelated lead2 store.state.view.peerWorkers must be empty []",
                );
                assert.equal(lead2Check.bodyText.includes("Owner Secret Mac Task"), false);
                assert.equal(lead2Check.bodyText.includes("PiP Mac Check"), false);

                // Open floating PiP panel on phone (390x844) -> verify .pip-panel .team-bar shows ONLY PiP's Mac worker.
                await ownerPage.evaluate(`(await import("/pip.js")).openPip()`);
                await see(
                    ownerPage,
                    `return JSON.stringify(document.querySelector(".pip-panel .team-bar .agents-summary") !== null)`,
                    "floating PiP .team-bar on phone",
                );
                await ensureWorkBarOpen(
                    ownerPage,
                    ".pip-panel .team-bar",
                    "PiP work bar open on phone",
                );
                await see(
                    ownerPage,
                    `return JSON.stringify(document.querySelector('.pip-panel .team-bar .team-row.peer-worker[data-peer-worker="${pipAddr}"]') !== null)`,
                    "PiP Mac worker row visible on phone",
                );

                const pipPhoneSnapshot = await inPage<{
                    rowCount: number;
                    hasLead1Worker: boolean;
                    hostText: string | null;
                    hasDataPeek: boolean;
                    scrollWidth: number;
                    innerWidth: number;
                }>(
                    ownerPage,
                    `const rows = [...document.querySelectorAll(".pip-panel .team-bar .team-row")];
                     const pipRow = document.querySelector('.pip-panel .team-bar .team-row.peer-worker[data-peer-worker="${pipAddr}"]');
                     return JSON.stringify({
                         rowCount: rows.length,
                         hasLead1Worker: document.querySelector('.pip-panel .team-bar [data-peer-worker="${lead1MacAddr}"]') !== null,
                         hostText: pipRow?.querySelector(".team-peer-host")?.textContent?.trim() ?? null,
                         hasDataPeek: pipRow?.hasAttribute("data-peek") ?? false,
                         scrollWidth: document.documentElement.scrollWidth,
                         innerWidth: window.innerWidth,
                     });`,
                );

                assert.equal(pipPhoneSnapshot.rowCount, 1, "PiP bar must show only PiP's worker");
                assert.equal(
                    pipPhoneSnapshot.hasLead1Worker,
                    false,
                    "PiP bar must not leak lead1's worker",
                );
                assert.equal(pipPhoneSnapshot.hostText, "Mac");
                assert.equal(pipPhoneSnapshot.hasDataPeek, false);
                assert.ok(
                    pipPhoneSnapshot.scrollWidth <= pipPhoneSnapshot.innerWidth,
                    `phone PiP work bar overflow: ${pipPhoneSnapshot.scrollWidth} > ${pipPhoneSnapshot.innerWidth}`,
                );

                // Click PiP's Mac worker on phone -> opens PeerSessionView AND closes floating PiP so the view is unobstructed.
                await inPage(
                    ownerPage,
                    `document.querySelector('.pip-panel .team-bar .team-row.peer-worker[data-peer-worker="${pipAddr}"] .agent-open').click(); return "null";`,
                );
                await see(
                    ownerPage,
                    `const { store } = await import("/store.js");
                     const view = document.querySelector('[data-part="peer-session-view"]');
                     return JSON.stringify(
                         view !== null &&
                         store.state.peerSession?.linkId === ${JSON.stringify(linkMac.linkId)} &&
                         store.state.peerSession?.sessionId === ${pipProxy.remoteSessionId} &&
                         store.state.pipOpen === false
                     );`,
                    "clicking PiP worker on phone opens PeerSessionView and closes floating PiP",
                );
                await inPage(
                    ownerPage,
                    `document.querySelector('.peer-topbar .peer-back-btn').click(); return "null";`,
                );
                await see(
                    ownerPage,
                    `return JSON.stringify(document.querySelector('[data-part="peer-session-view"]') === null)`,
                    "closed PiP worker PeerSessionView on phone",
                );

                // Switch to desktop (1440x900), open floating PiP, verify .pip-panel .team-bar, and Stop from PiP's work bar.
                await ownerPage.setViewport(DESKTOP);
                await ownerPage.evaluate(`(await import("/pip.js")).openPip()`);
                await ensureWorkBarOpen(
                    ownerPage,
                    ".pip-panel .team-bar",
                    "PiP work bar open on desktop",
                );
                await see(
                    ownerPage,
                    `return JSON.stringify(document.querySelector('.pip-panel .team-bar .team-row.peer-worker[data-peer-worker="${pipAddr}"] .agent-stop') !== null)`,
                    "PiP worker Stop button on desktop",
                );

                await inPage(
                    ownerPage,
                    `document.querySelector('.pip-panel .team-bar .team-row.peer-worker[data-peer-worker="${pipAddr}"] .agent-stop').click(); return "null";`,
                );
                await see(
                    ownerPage,
                    `return JSON.stringify(document.querySelector('.pip-panel .team-bar .team-row.peer-worker[data-peer-worker="${pipAddr}"] .team-confirm .button.danger') !== null)`,
                    "PiP worker Stop confirmation on desktop",
                );
                await inPage(
                    ownerPage,
                    `document.querySelector('.pip-panel .team-bar .team-row.peer-worker[data-peer-worker="${pipAddr}"] .team-confirm .button.danger').click(); return "null";`,
                );
                await until(() => !appB1.isBusy(pipCid), "PiP Mac worker stopped on B1");
                await triggerPeerRefresh(ownerPage);
                await see(
                    ownerPage,
                    `return JSON.stringify(document.querySelector(".pip-panel .team-bar") === null)`,
                    "PiP .team-bar disappears once PiP worker stops",
                );
                assert.equal(
                    appB1.isBusy(lead1MacCid),
                    true,
                    "stopping PiP's worker must not affect lead1's busy worker on the same peer",
                );

                // Share lead1 with a guest while lead1 still has its active remote worker on "Mac" -> strict guest isolation.
                const { token: guestToken } = appA.config.addUser("Guest Bar", "guest", [
                    String(lead1),
                ]);
                const guestPage = await openTrackedPage(bag, PHONE);

                await guestPage.navigate(
                    `${srvA.base}/login?token=${encodeURIComponent(guestToken)}&next=${encodeURIComponent(`/s/${lead1}`)}`,
                );
                await see(
                    guestPage,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(
                         store.state.me?.name === "Guest Bar" &&
                         store.state.conversationId === ${Number(lead1)} &&
                         (store.state.view.entries?.size ?? 0) > 0
                     );`,
                    "guest loaded shared lead1",
                );

                const guestCheck = await inPage<{
                    hasBar: boolean;
                    hasPeerHost: boolean;
                    hasPeerAttrs: boolean;
                    peerWorkers: unknown;
                    peerGroups: unknown;
                    dockLeak: boolean;
                    metaViewLeak: boolean;
                    pageLeak: boolean;
                    fullViewLeak: boolean;
                    peersApiStatus: number;
                }>(
                    guestPage,
                    `const { store } = await import("/store.js");
                     const bodyText = document.body.innerText ?? "";
                     const bodyHtml = document.body.innerHTML ?? "";
                     const dockHtml = document.querySelector(".dock")?.innerHTML ?? "";
                     const viewMetaJson = JSON.stringify({
                         ...store.state.view,
                         entries: undefined,
                     });
                     const fullViewJson = JSON.stringify({
                         ...store.state.view,
                         entries: [...(store.state.view.entries?.values?.() ?? [])],
                     });
                     const res = await fetch("/api/peers", { headers: { "X-Pocket": "1" } });
                     const hasNonTranscriptSecret = (s) =>
                         s.includes("Owner Secret Mac Task") ||
                         s.includes("PiP Mac Check") ||
                         s.includes(${JSON.stringify(lead1MacAddr)}) ||
                         s.includes(${JSON.stringify(pipAddr)}) ||
                         s.includes(${JSON.stringify(linkMac.linkId)}) ||
                         s.includes(${JSON.stringify(srvB1.base)}) ||
                         /\\bMac\\b/.test(s);
                     const hasPageWideSecret = (s) =>
                         s.includes(${JSON.stringify(linkMac.linkId)}) ||
                         s.includes("PiP Mac Check") ||
                         s.includes(${JSON.stringify(pipAddr)}) ||
                         s.includes(${JSON.stringify(srvB1.base)}) ||
                         (${lead1MacProxy.remoteSessionId} !== ${Number(lead1)} &&
                             s.includes(${JSON.stringify(`/s/${lead1MacProxy.remoteSessionId}`)}));
                     return JSON.stringify({
                         hasBar: document.querySelector(".team-bar") !== null,
                         hasPeerHost: document.querySelector(".team-peer-host") !== null,
                         hasPeerAttrs:
                             document.querySelector(
                                 "[data-peer-worker], [data-peer-link], [data-peer-session]",
                             ) !== null,
                         peerWorkers: store.state.view.peerWorkers,
                         peerGroups: store.state.peersData?.groups ?? [],
                         dockLeak: hasNonTranscriptSecret(dockHtml),
                         metaViewLeak: hasNonTranscriptSecret(viewMetaJson),
                         pageLeak: hasPageWideSecret(bodyText) || hasPageWideSecret(bodyHtml),
                         fullViewLeak: hasPageWideSecret(fullViewJson),
                         peersApiStatus: res.status,
                     });`,
                );

                assert.equal(guestCheck.hasBar, false, "guest must see ZERO .team-bar");
                assert.equal(guestCheck.hasPeerHost, false, "guest must see ZERO .team-peer-host");
                assert.equal(
                    guestCheck.hasPeerAttrs,
                    false,
                    "guest DOM must have ZERO peer worker/link/session attributes",
                );
                assert.deepEqual(
                    guestCheck.peerWorkers,
                    [],
                    "guest store.state.view.peerWorkers must be empty []",
                );
                assert.deepEqual(
                    guestCheck.peerGroups,
                    [],
                    "guest store.state.peersData.groups must be empty []",
                );
                assert.equal(
                    guestCheck.dockLeak,
                    false,
                    "guest .dock DOM must leak ZERO peer names/titles/IDs",
                );
                assert.equal(
                    guestCheck.metaViewLeak,
                    false,
                    "guest non-transcript view metadata must leak ZERO peer names/titles/IDs",
                );
                assert.equal(
                    guestCheck.pageLeak,
                    false,
                    "guest page DOM must leak ZERO linkId/PiP/remote peer URLs",
                );
                assert.equal(
                    guestCheck.fullViewLeak,
                    false,
                    "guest full view must leak ZERO linkId/PiP/remote peer URLs",
                );
                assert.equal(guestCheck.peersApiStatus, 403, "guest /api/peers must return 403");

                await assertNoErrorsOrForeignFetches(ownerPage);

                // Owner token rotation clears view.peerWorkers and removes .team-bar on an already-open owner SSE tab.
                await ownerPage.evaluate(`(await import("/store.js")).navigate(${Number(lead1)});`);
                await see(
                    ownerPage,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(
                         store.state.conversationId === ${Number(lead1)} &&
                         Array.isArray(store.state.view.peerWorkers) &&
                         store.state.view.peerWorkers.length > 0 &&
                         document.querySelector(".team-bar .agents-summary") !== null
                     );`,
                    "ownerPage open on lead1 with active Mac peer worker",
                );

                appA.config.rotateOwnerToken();

                await see(
                    ownerPage,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(
                         Array.isArray(store.state.view.peerWorkers) &&
                         store.state.view.peerWorkers.length === 0 &&
                         document.querySelector(".team-bar") === null
                     );`,
                    "owner token rotation clears view.peerWorkers and removes .team-bar on open SSE tab",
                );
            } finally {
                await disposeBag(bag);
            }
        },
    );

    test(
        "stale cached ready/working peersData must not mask newer server pw.linkState or pw.offlineSince, and cleanly recovers",
        { skip: skipReason, timeout: 90_000 },
        async () => {
            const bag = makeBag();

            try {
                const { driverA, appA, appB1, srvA, srvB1, linkMac, ownerA } =
                    await setupMultiPocketFixture(bag, "pwb-stale-mask");

                const lead = await createAttributedSession(appA, ownerA, "Stale Mask Lead");
                const startMac = await invokeToolTurn(appA, driverA, ownerA, lead, {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: "Mac",
                        folder: "Workspace",
                        title: "Mac Live Worker",
                        request: [CURRENT_REF],
                        notes: "HOLD_REMOTE:mac-stale-mask REPLY_TEXT:MAC_STALE_OK",
                    },
                });

                assert.equal(startMac.isError, false, `startMac failed: ${startMac.text}`);
                const macAddr = extractWorkerAddress(startMac.text);
                const macProxy = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))
                    ?.items[macAddr];

                assert.ok(macProxy !== undefined, "expected Mac proxy on lead");
                const macCid = macProxy.remoteSessionId as unknown as ConversationId;

                await until(() => appB1.isBusy(macCid), "Mac worker busy");

                const page = await openTrackedPage(bag, PHONE);

                await page.navigate(
                    `${srvA.base}/login?token=${encodeURIComponent(appA.config.ownerToken)}&next=${encodeURIComponent(`/s/${lead}`)}`,
                );
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(store.state.me?.role === "owner" && store.state.conversationId === ${Number(lead)});`,
                    "signed in on lead",
                );
                await installSingleOriginGuard(page);
                await triggerPeerRefresh(page);
                await ensureWorkBarOpen(page, ".team-bar", "lead work bar open");

                // Confirm live Mac worker renders .working with .agent-stop and cached peersData has ready + busy:true.
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     const group = (store.state.peersData?.groups ?? []).find((g) => g.linkId === ${JSON.stringify(linkMac.linkId)});
                     const live = (group?.sessions ?? []).find((s) => s.id === ${macProxy.remoteSessionId});
                     const row = document.querySelector('.team-row.peer-worker.working[data-peer-worker="${macAddr}"]');
                     return JSON.stringify(
                         row !== null &&
                         row.querySelector(".agent-stop") !== null &&
                         group?.status?.state === "ready" &&
                         group?.ok === true &&
                         live?.busy === true
                     );`,
                    "Mac worker working with cached ready peersData",
                );

                // Freeze browser peer-list refreshes so peersData keeps the stale cached ready + busy:true group
                // while Home A's real follower detects B1 reachability loss and pushes pw.offlineSince via Room SSE.
                await page.evaluate(`
                    window.__holdPeerList = true;
                    const prevFetch = window.fetch;
                    window.fetch = (input, init) => {
                        const url = typeof input === "string" ? input : input?.url ?? "";
                        if (
                            window.__holdPeerList &&
                            (url.includes("/api/peers/outgoing/status") ||
                                url.includes("/api/peers/outgoing/sessions"))
                        ) {
                            return new Promise((_, reject) => {
                                const onAbort = () =>
                                    reject(new DOMException("Aborted", "AbortError"));
                                if (init?.signal?.aborted) {
                                    onAbort();
                                    return;
                                }
                                init?.signal?.addEventListener("abort", onAbort, { once: true });
                            });
                        }
                        return prevFetch(input, init);
                    };
                `);

                srvB1.setPeerBlocked(true);

                let offlineSinceSeen = 0;

                try {
                    // Wait for real server Room SSE push of pw.offlineSince while peersData is STILL stale cached ready+busy.
                    await see(
                        page,
                        `const { store } = await import("/store.js");
                         const pw = (store.state.view.peerWorkers ?? []).find((w) => w.address === ${JSON.stringify(macAddr)});
                         return JSON.stringify(typeof pw?.offlineSince === "number" && pw.offlineSince > 0);`,
                        "Room SSE pushed pw.offlineSince after B1 became unreachable",
                    );
                    await flushRender(page);

                    const staleBeforeRefresh = await inPage<{
                        offlineSince: number | null;
                        cachedGroupReady: boolean;
                        cachedLiveBusy: boolean;
                        isStale: boolean;
                        isWorking: boolean;
                        hasStop: boolean;
                        text: string;
                    }>(
                        page,
                        `const { store } = await import("/store.js");
                         const pw = (store.state.view.peerWorkers ?? []).find((w) => w.address === ${JSON.stringify(macAddr)});
                         const group = (store.state.peersData?.groups ?? []).find((g) => g.linkId === ${JSON.stringify(linkMac.linkId)});
                         const live = (group?.sessions ?? []).find((s) => s.id === ${macProxy.remoteSessionId});
                         const row = document.querySelector('.team-row.peer-worker[data-peer-worker="${macAddr}"]');
                         return JSON.stringify({
                             offlineSince: pw?.offlineSince ?? null,
                             cachedGroupReady: group?.status?.state === "ready" && group?.ok === true,
                             cachedLiveBusy: live?.busy === true,
                             isStale: row?.classList.contains("stale") ?? false,
                             isWorking: row?.classList.contains("working") ?? false,
                             hasStop: row?.querySelector(".agent-stop") !== null,
                             text: row?.innerText ?? "",
                         });`,
                    );

                    offlineSinceSeen = staleBeforeRefresh.offlineSince ?? 0;
                    assert.equal(staleBeforeRefresh.cachedGroupReady, true);
                    assert.equal(staleBeforeRefresh.cachedLiveBusy, true);
                    assert.equal(
                        staleBeforeRefresh.isStale,
                        true,
                        `row must render .stale when pw.offlineSince (${offlineSinceSeen}) is newer than cached peersData; text=${JSON.stringify(staleBeforeRefresh.text)}`,
                    );
                    assert.equal(
                        staleBeforeRefresh.isWorking,
                        false,
                        "row must NEVER render .working while server reports pw.offlineSince before peer-list refresh",
                    );
                    assert.equal(
                        staleBeforeRefresh.hasStop,
                        false,
                        "stale/offline row must NOT render .agent-stop",
                    );
                    assert.match(
                        staleBeforeRefresh.text,
                        /offline|stale|unreachable|unknown/i,
                        `truthful offline/stale reason must be shown: ${staleBeforeRefresh.text}`,
                    );
                } finally {
                    srvB1.setPeerBlocked(false);
                    await page.evaluate(`window.__holdPeerList = false;`);
                }

                // Case 1b: Recovery — B1 becomes reachable again, Room clears pw.offlineSince, and peersData refreshes.
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     const pw = (store.state.view.peerWorkers ?? []).find((w) => w.address === ${JSON.stringify(macAddr)});
                     return JSON.stringify(pw?.linkState === "ready" && pw?.offlineSince === null);`,
                    "Room SSE cleared pw.offlineSince after B1 recovered",
                );
                await triggerPeerRefresh(page);
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     const group = (store.state.peersData?.groups ?? []).find((g) => g.linkId === ${JSON.stringify(linkMac.linkId)});
                     const live = (group?.sessions ?? []).find((s) => s.id === ${macProxy.remoteSessionId});
                     const fetchedAt = store.state.peersData?.fetchedAt ?? 0;
                     const row = document.querySelector('.team-row.peer-worker.working[data-peer-worker="${macAddr}"]');
                     return JSON.stringify(
                         fetchedAt > ${offlineSinceSeen} &&
                         group?.ok === true &&
                         live?.busy === true &&
                         row !== null &&
                         !row.classList.contains("stale") &&
                         row.querySelector(".agent-stop") !== null
                     );`,
                    "Mac row cleanly recovers to .working with .agent-stop after B1 recovery and refresh",
                );

                // Exact server pw.linkState ("offline" and "rejected") must ALSO override stale cached ready+busy peersData,
                // positive serverClockOffset must not let stale fetchedAt < pw.offlineSince masquerade as live,
                // and data-only fallback must still render .working with .agent-stop when peersData.groups is empty/unloaded.
                await page.evaluate(`window.__holdPeerList = true;`);

                // Positive serverClockOffset (+2 min server ahead of browser): stale cached peersData with
                // fetchedAt < pw.offlineSince (both on Server A's clock) must STILL render .stale, never .working/.agent-stop.
                await page.evaluate(`
                    const { store, serverClockOffset } = await import("/store.js");
                    const { keptServer } = await import("/view-merge.js");
                    const { moment } = await import("/clock.js");
                    keptServer(
                        store.state.server,
                        { ...(store.state.server ?? {}), now: Date.now() + 120_000 },
                        moment(),
                    );
                    const serverNow = Date.now() + serverClockOffset();
                    const prev = store.state.view.peerWorkers ?? [];
                    store.set({
                        peersData: {
                            ...store.state.peersData,
                            fetchedAt: serverNow - 10_000,
                            groups: (store.state.peersData?.groups ?? []).map((g) =>
                                g.linkId === ${JSON.stringify(linkMac.linkId)}
                                    ? { ...g, fetchedAt: serverNow - 10_000 }
                                    : g,
                            ),
                        },
                        view: {
                            ...store.state.view,
                            peerWorkers: prev.map((w) =>
                                w.address === ${JSON.stringify(macAddr)}
                                    ? {
                                          ...w,
                                          linkState: "ready",
                                          offlineSince: serverNow - 1_000,
                                      }
                                    : w,
                            ),
                        },
                    });
                `);
                await flushRender(page);

                const offsetStaleSnap = await inPage<{
                    clockOffset: number;
                    fetchedAt: number;
                    offlineSince: number;
                    isStale: boolean;
                    isWorking: boolean;
                    hasStop: boolean;
                }>(
                    page,
                    `const { store, serverClockOffset } = await import("/store.js");
                     const pw = (store.state.view.peerWorkers ?? []).find((w) => w.address === ${JSON.stringify(macAddr)});
                     const row = document.querySelector('.team-row.peer-worker[data-peer-worker="${macAddr}"]');
                     return JSON.stringify({
                         clockOffset: serverClockOffset(),
                         fetchedAt: store.state.peersData?.fetchedAt ?? 0,
                         offlineSince: pw?.offlineSince ?? 0,
                         isStale: row?.classList.contains("stale") ?? false,
                         isWorking: row?.classList.contains("working") ?? false,
                         hasStop: row?.querySelector(".agent-stop") !== null,
                     });`,
                );

                assert.ok(
                    offsetStaleSnap.clockOffset >= 100_000,
                    `expected positive serverClockOffset >= 100s, got ${offsetStaleSnap.clockOffset}`,
                );
                assert.ok(
                    offsetStaleSnap.fetchedAt < offsetStaleSnap.offlineSince,
                    `expected stale fetchedAt (${offsetStaleSnap.fetchedAt}) < pw.offlineSince (${offsetStaleSnap.offlineSince})`,
                );
                assert.equal(
                    offsetStaleSnap.isStale,
                    true,
                    "stale cached peersData (fetchedAt < pw.offlineSince) must STILL render .stale under positive serverClockOffset",
                );
                assert.equal(
                    offsetStaleSnap.isWorking,
                    false,
                    "stale cached peersData must NEVER render .working under positive serverClockOffset",
                );
                assert.equal(
                    offsetStaleSnap.hasStop,
                    false,
                    "stale cached peersData must NOT render .agent-stop under positive serverClockOffset",
                );

                for (const override of [
                    { linkState: "offline", reasonRe: /offline|stale|unreachable/i },
                    { linkState: "rejected", reasonRe: /revoked|stale|unknown/i },
                ] as const) {
                    await page.evaluate(`
                        const { store } = await import("/store.js");
                        const prev = store.state.view.peerWorkers ?? [];
                        store.set({
                            view: {
                                ...store.state.view,
                                peerWorkers: prev.map((w) =>
                                    w.address === ${JSON.stringify(macAddr)}
                                        ? {
                                              ...w,
                                              linkState: ${JSON.stringify(override.linkState)},
                                              offlineSince: null,
                                              updatedAt: Date.now() + 1000,
                                          }
                                        : w,
                                ),
                            },
                        });
                    `);
                    await flushRender(page);

                    const snap = await inPage<{
                        isStale: boolean;
                        isWorking: boolean;
                        hasStop: boolean;
                        text: string;
                    }>(
                        page,
                        `const row = document.querySelector('.team-row.peer-worker[data-peer-worker="${macAddr}"]');
                         return JSON.stringify({
                             isStale: row?.classList.contains("stale") ?? false,
                             isWorking: row?.classList.contains("working") ?? false,
                             hasStop: row?.querySelector(".agent-stop") !== null,
                             text: row?.innerText ?? "",
                         });`,
                    );

                    assert.equal(
                        snap.isStale,
                        true,
                        `pw.linkState=${override.linkState} must render .stale despite cached ready peersData`,
                    );
                    assert.equal(
                        snap.isWorking,
                        false,
                        `pw.linkState=${override.linkState} must NEVER render .working`,
                    );
                    assert.equal(
                        snap.hasStop,
                        false,
                        `pw.linkState=${override.linkState} must NOT render .agent-stop`,
                    );
                    assert.match(
                        snap.text,
                        override.reasonRe,
                        `pw.linkState=${override.linkState} must show truthful reason: ${snap.text}`,
                    );
                }

                // Data-only fallback when peersData.groups is empty/unloaded and pw.linkState === "ready" with no offlineSince.
                await page.evaluate(`
                    const { store } = await import("/store.js");
                    const prev = store.state.view.peerWorkers ?? [];
                    store.set({
                        peersData: {
                            loading: false,
                            loaded: false,
                            groups: [],
                            fetchedAt: null,
                            error: null,
                        },
                        view: {
                            ...store.state.view,
                            peerWorkers: prev.map((w) =>
                                w.address === ${JSON.stringify(macAddr)}
                                    ? {
                                          ...w,
                                          linkState: "ready",
                                          offlineSince: null,
                                          controlledRunActive: true,
                                          lastStatus: "working",
                                      }
                                    : w,
                            ),
                        },
                    });
                `);
                await flushRender(page);

                const fallbackSnap = await inPage<{
                    isWorking: boolean;
                    isStale: boolean;
                    hasStop: boolean;
                }>(
                    page,
                    `const row = document.querySelector('.team-row.peer-worker[data-peer-worker="${macAddr}"]');
                     return JSON.stringify({
                         isWorking: row?.classList.contains("working") ?? false,
                         isStale: row?.classList.contains("stale") ?? false,
                         hasStop: row?.querySelector(".agent-stop") !== null,
                     });`,
                );

                assert.equal(
                    fallbackSnap.isWorking,
                    true,
                    "data-only fallback with empty peersData and ready pw must render .working",
                );
                assert.equal(fallbackSnap.isStale, false);
                assert.equal(
                    fallbackSnap.hasStop,
                    true,
                    "data-only fallback with empty peersData and ready pw must still offer .agent-stop",
                );

                await assertNoErrorsOrForeignFetches(page);
            } finally {
                await disposeBag(bag);
            }
        },
    );

    test(
        "ambiguous Stop survives fold/unfold (including in-flight fold) with exact operationKey, zero device-storage persistence, parent isolation, and revocation/sign-out cleanup",
        { skip: skipReason, timeout: 90_000 },
        async () => {
            const bag = makeBag();

            try {
                const { driverA, appA, appB1, appB2, srvA, linkMac, linkLinux, ownerA } =
                    await setupMultiPocketFixture(bag, "pwb-stop-fold");

                const lead1 = await createAttributedSession(appA, ownerA, "Stop Fold Lead 1");
                const lead2 = await createAttributedSession(appA, ownerA, "Stop Fold Lead 2");
                const plan1 = await approveConcurrentPeerPlan(appA, ownerA, lead1, [
                    {
                        slot: "mac",
                        on: "Mac",
                        title: "Mac Fold Stop",
                        notes: "HOLD_REMOTE:mac-stop-fold-1 REPLY_TEXT:MAC_FOLD1_SHOULD_ABORT",
                    },
                    {
                        slot: "linux",
                        on: "Linux",
                        title: "Linux Revoke Stop",
                        notes: "HOLD_REMOTE:linux-stop-revoke REPLY_TEXT:LINUX_REVOKE_OK",
                    },
                ]);

                const startMac1 = await invokeToolTurn(appA, driverA, ownerA, lead1, {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: "Mac",
                        folder: "Workspace",
                        title: "Mac Fold Stop",
                        plan: plan1,
                        slot: "mac",
                    },
                });

                assert.equal(startMac1.isError, false, `startMac1 failed: ${startMac1.text}`);
                const mac1Addr = extractWorkerAddress(startMac1.text);
                const mac1Proxy = (
                    await appA.harness.snapshot(PeerWorkerProxiesDoc, lead1, context)
                )?.items[mac1Addr];

                assert.ok(mac1Proxy !== undefined);
                const mac1Cid = mac1Proxy.remoteSessionId as unknown as ConversationId;

                await until(() => appB1.isBusy(mac1Cid), "lead1 Mac worker busy");

                const startLinux = await invokeToolTurn(appA, driverA, ownerA, lead1, {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: "Linux",
                        folder: "Workspace",
                        title: "Linux Revoke Stop",
                        plan: plan1,
                        slot: "linux",
                    },
                });

                assert.equal(startLinux.isError, false, `startLinux failed: ${startLinux.text}`);
                const linuxAddr = extractWorkerAddress(startLinux.text);
                const linuxProxy = (
                    await appA.harness.snapshot(PeerWorkerProxiesDoc, lead1, context)
                )?.items[linuxAddr];

                assert.ok(linuxProxy !== undefined);
                await until(
                    () => appB2.isBusy(linuxProxy.remoteSessionId as unknown as ConversationId),
                    "lead1 Linux worker busy",
                );

                // Unrelated parent lead2 with its own busy remote worker on Mac.
                const startMac2 = await invokeToolTurn(appA, driverA, ownerA, lead2, {
                    name: "team",
                    arguments: {
                        action: "start",
                        on: "Mac",
                        folder: "Workspace",
                        title: "Lead2 Mac Task",
                        request: [CURRENT_REF],
                        notes: "HOLD_REMOTE:mac-stop-fold-2 REPLY_TEXT:MAC_FOLD2_OK",
                    },
                });

                assert.equal(startMac2.isError, false, `startMac2 failed: ${startMac2.text}`);
                const mac2Addr = extractWorkerAddress(startMac2.text);
                const mac2Proxy = (
                    await appA.harness.snapshot(PeerWorkerProxiesDoc, lead2, context)
                )?.items[mac2Addr];

                assert.ok(mac2Proxy !== undefined);
                await until(
                    () => appB1.isBusy(mac2Proxy.remoteSessionId as unknown as ConversationId),
                    "lead2 Mac worker busy",
                );

                const page = await openTrackedPage(bag, PHONE);

                await page.navigate(
                    `${srvA.base}/login?token=${encodeURIComponent(appA.config.ownerToken)}&next=${encodeURIComponent(`/s/${lead1}`)}`,
                );
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(store.state.me?.role === "owner" && store.state.conversationId === ${Number(lead1)});`,
                    "signed in on lead1",
                );
                await installSingleOriginGuard(page);
                await triggerPeerRefresh(page);
                await ensureWorkBarOpen(page, ".team-bar", "lead1 work bar open");
                await see(
                    page,
                    `return JSON.stringify(
                        document.querySelector('.team-row.peer-worker.working[data-peer-worker="${mac1Addr}"] .agent-stop') !== null &&
                        document.querySelector('.team-row.peer-worker.working[data-peer-worker="${linuxAddr}"] .agent-stop') !== null
                    )`,
                    "lead1 Mac and Linux working rows with Stop buttons",
                );

                // Intercept Stop POSTs so we can deterministically hold one in-flight and fail it with 503.
                await page.evaluate(`
                    window.__stopPosts = [];
                    window.__holdNextStop = false;
                    window.__heldStopResolvers = [];
                    window.__failHeldStop = (status = 503) => {
                        const resolver = window.__heldStopResolvers.shift();
                        if (!resolver) return false;
                        resolver(
                            new Response(
                                JSON.stringify({
                                    error: "Peer transport timed out",
                                    code: "TRANSPORT_ERROR",
                                }),
                                {
                                    status,
                                    headers: { "content-type": "application/json" },
                                },
                            ),
                        );
                        return true;
                    };
                    const prevFetch = window.fetch;
                    window.fetch = (input, init) => {
                        const url = typeof input === "string" ? input : input?.url ?? "";
                        const match = /\\/api\\/peers\\/outgoing\\/([^/]+)\\/sessions\\/([^/]+)\\/stop$/.exec(
                            new URL(url, location.origin).pathname,
                        );
                        if (match && (init?.method ?? "GET").toUpperCase() === "POST") {
                            let operationKey = null;
                            try {
                                operationKey = JSON.parse(String(init?.body || "{}")).operationKey ?? null;
                            } catch {}
                            window.__stopPosts.push({
                                linkId: decodeURIComponent(match[1]),
                                sessionId: decodeURIComponent(match[2]),
                                operationKey,
                            });
                            if (window.__holdNextStop) {
                                return new Promise((resolve) => {
                                    window.__heldStopResolvers.push(resolve);
                                });
                            }
                        }
                        return prevFetch(input, init);
                    };
                `);

                // 1. In-flight fold: click Stop -> confirm -> fold while Stop POST is in-flight -> fail 503 -> unfold!
                await inPage(
                    page,
                    `window.__holdNextStop = true;
                     document.querySelector('.team-row.peer-worker[data-peer-worker="${mac1Addr}"] .agent-stop').click();
                     return "null";`,
                );
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker[data-peer-worker="${mac1Addr}"] .team-confirm .button.danger') !== null)`,
                    "Mac Stop confirm visible",
                );
                await inPage(
                    page,
                    `document.querySelector('.team-row.peer-worker[data-peer-worker="${mac1Addr}"] .team-confirm .button.danger').click();
                     return "null";`,
                );
                await see(
                    page,
                    `return JSON.stringify((window.__stopPosts?.length ?? 0) === 1 && (window.__heldStopResolvers?.length ?? 0) === 1)`,
                    "1st Stop POST is in-flight",
                );

                // Fold the work bar WHILE the Stop POST is still in-flight!
                await foldWorkBar(page, ".team-bar", "folded while Stop POST in-flight");

                // Fail the in-flight Stop POST with an ambiguous 503 error while folded.
                const failedInFlight = await inPage<boolean>(
                    page,
                    `return JSON.stringify(window.__failHeldStop(503))`,
                );

                assert.equal(failedInFlight, true);
                await page.evaluate(`await new Promise((r) => setTimeout(r, 60));`);
                await flushRender(page);

                const postsWhileFolded = await inPage<
                    { linkId: string; sessionId: string; operationKey: string | null }[]
                >(page, `return JSON.stringify(window.__stopPosts)`);

                assert.equal(
                    postsWhileFolded.length,
                    1,
                    "no automatic retry may fire while folded",
                );
                assert.ok(
                    typeof postsWhileFolded[0]?.operationKey === "string" &&
                        postsWhileFolded[0].operationKey.length > 0,
                    "1st Stop POST must carry a non-empty operationKey",
                );

                // Unfold -> exact uncertain StopConfirm MUST already be visible without firing a retry!
                await ensureWorkBarOpen(page, ".team-bar", "unfolded after in-flight 503");
                await flushRender(page);

                const afterUnfold = await inPage<{
                    labels: string[];
                    stopPostCount: number;
                    storageLeaks: string[];
                }>(
                    page,
                    `const confirm = document.querySelector('.team-row.peer-worker[data-peer-worker="${mac1Addr}"] .team-confirm');
                     const labels = [...(confirm?.querySelectorAll("button") ?? [])].map((b) => b.textContent.trim());
                     const opKey = window.__stopPosts[0]?.operationKey ?? "";
                     const needles = [opKey, "Mac Fold Stop", ${JSON.stringify(linkMac.linkId)}, "peerw:"];
                     const storageLeaks = [];
                     for (const [name, storage] of [["localStorage", localStorage], ["sessionStorage", sessionStorage]]) {
                         for (let i = 0; i < storage.length; i += 1) {
                             const k = storage.key(i) ?? "";
                             const v = storage.getItem(k) ?? "";
                             for (const needle of needles) {
                                 if (needle && (k.includes(needle) || v.includes(needle))) {
                                     storageLeaks.push(name + ":" + k + " matched " + needle);
                                 }
                             }
                         }
                     }
                     return JSON.stringify({
                         labels,
                         stopPostCount: window.__stopPosts.length,
                         storageLeaks,
                     });`,
                );

                assert.ok(
                    afterUnfold.labels.includes("Retry same request") &&
                        afterUnfold.labels.includes("Discard"),
                    `uncertain StopConfirm (Retry same request / Discard) must be visible on unfold after in-flight 503; got buttons=${JSON.stringify(afterUnfold.labels)}`,
                );
                assert.equal(afterUnfold.stopPostCount, 1, "no automatic retry may fire on unfold");
                assert.deepEqual(
                    afterUnfold.storageLeaks,
                    [],
                    `zero private worker details or operationKey may persist to device storage: ${JSON.stringify(afterUnfold.storageLeaks)}`,
                );

                // 2. Fold and unfold again while uncertain -> Retry same request / Discard STILL present.
                await foldWorkBar(page, ".team-bar", "folded while uncertain");
                await ensureWorkBarOpen(page, ".team-bar", "unfolded again while uncertain");
                await flushRender(page);

                const afterSecondFold = await inPage<{ labels: string[]; stopPostCount: number }>(
                    page,
                    `const confirm = document.querySelector('.team-row.peer-worker[data-peer-worker="${mac1Addr}"] .team-confirm');
                     return JSON.stringify({
                         labels: [...(confirm?.querySelectorAll("button") ?? [])].map((b) => b.textContent.trim()),
                         stopPostCount: window.__stopPosts.length,
                     });`,
                );

                assert.ok(
                    afterSecondFold.labels.includes("Retry same request") &&
                        afterSecondFold.labels.includes("Discard"),
                    `StopConfirm must survive fold/unfold while uncertain; got=${JSON.stringify(afterSecondFold.labels)}`,
                );
                assert.equal(afterSecondFold.stopPostCount, 1);

                // 3. Parent/worker isolation: switching to lead2 does NOT show lead1's pending Stop; returning to lead1 STILL shows it.
                await page.evaluate(`(await import("/store.js")).navigate(${Number(lead2)});`);
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(store.state.conversationId === ${Number(lead2)});`,
                    "switched to lead2",
                );
                await ensureWorkBarOpen(page, ".team-bar", "lead2 work bar open");
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker[data-peer-worker="${mac2Addr}"]') !== null)`,
                    "lead2 Mac worker visible",
                );

                const lead2StopCheck = await inPage<{
                    hasAnyConfirm: boolean;
                    hasLead1Worker: boolean;
                }>(
                    page,
                    `return JSON.stringify({
                         hasAnyConfirm: document.querySelector(".team-bar .team-confirm") !== null,
                         hasLead1Worker: document.querySelector('.team-bar [data-peer-worker="${mac1Addr}"]') !== null,
                     });`,
                );

                assert.equal(
                    lead2StopCheck.hasAnyConfirm,
                    false,
                    "unrelated parent lead2 must NOT show lead1's pending Stop",
                );
                assert.equal(lead2StopCheck.hasLead1Worker, false);

                // Return to lead1 -> mac1Addr STILL has uncertain StopConfirm, sibling linuxAddr does NOT.
                await page.evaluate(`(await import("/store.js")).navigate(${Number(lead1)});`);
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(store.state.conversationId === ${Number(lead1)});`,
                    "returned to lead1",
                );
                await ensureWorkBarOpen(page, ".team-bar", "lead1 work bar open after return");
                await flushRender(page);

                const backOnLead1 = await inPage<{
                    mac1Labels: string[];
                    linuxHasConfirm: boolean;
                }>(
                    page,
                    `const macConfirm = document.querySelector('.team-row.peer-worker[data-peer-worker="${mac1Addr}"] .team-confirm');
                     const linuxConfirm = document.querySelector('.team-row.peer-worker[data-peer-worker="${linuxAddr}"] .team-confirm');
                     return JSON.stringify({
                         mac1Labels: [...(macConfirm?.querySelectorAll("button") ?? [])].map((b) => b.textContent.trim()),
                         linuxHasConfirm: linuxConfirm !== null,
                     });`,
                );

                assert.ok(
                    backOnLead1.mac1Labels.includes("Retry same request") &&
                        backOnLead1.mac1Labels.includes("Discard"),
                    `returning to lead1 must still show mac1's uncertain StopConfirm; got=${JSON.stringify(backOnLead1.mac1Labels)}`,
                );
                assert.equal(
                    backOnLead1.linuxHasConfirm,
                    false,
                    "sibling worker on lead1 must NOT show mac1's pending Stop",
                );

                // 4. Same-key retry: allow real Stop POST -> click Retry same request -> exact same (linkId, sessionId, operationKey), aborts B1, closes confirm.
                await inPage(
                    page,
                    `window.__holdNextStop = false;
                     const btn = [...document.querySelectorAll('.team-row.peer-worker[data-peer-worker="${mac1Addr}"] .team-confirm button')].find((b) => b.textContent.trim() === "Retry same request");
                     btn.click();
                     return "null";`,
                );
                await until(() => !appB1.isBusy(mac1Cid), "Mac1 worker aborted cleanly on B1");
                await triggerPeerRefresh(page);
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker[data-peer-worker="${mac1Addr}"] .team-confirm') === null)`,
                    "Mac1 StopConfirm closed after reconciled retry",
                );

                const retryPosts = await inPage<
                    { linkId: string; sessionId: string; operationKey: string | null }[]
                >(page, `return JSON.stringify(window.__stopPosts)`);

                assert.equal(retryPosts.length, 2, "expected initial Stop + explicit Retry");
                assert.equal(retryPosts[1]?.linkId, linkMac.linkId);
                assert.equal(retryPosts[1]?.sessionId, String(mac1Proxy.remoteSessionId));
                assert.equal(retryPosts[1]?.linkId, retryPosts[0]?.linkId);
                assert.equal(retryPosts[1]?.sessionId, retryPosts[0]?.sessionId);
                assert.equal(
                    retryPosts[1]?.operationKey,
                    retryPosts[0]?.operationKey,
                    "Retry same request must reuse the exact same operationKey",
                );

                // 5a. Revocation / permission loss cleanup: create uncertain Stop on Linux worker -> revoke link -> pending Stop cleared and NOT offered.
                await inPage(
                    page,
                    `window.__holdNextStop = true;
                     document.querySelector('.team-row.peer-worker[data-peer-worker="${linuxAddr}"] .agent-stop').click();
                     return "null";`,
                );
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker[data-peer-worker="${linuxAddr}"] .team-confirm .button.danger') !== null)`,
                    "Linux Stop confirm visible",
                );
                await inPage(
                    page,
                    `document.querySelector('.team-row.peer-worker[data-peer-worker="${linuxAddr}"] .team-confirm .button.danger').click();
                     return "null";`,
                );
                await see(
                    page,
                    `return JSON.stringify((window.__heldStopResolvers?.length ?? 0) === 1)`,
                    "Linux Stop POST in-flight",
                );
                await inPage(page, `return JSON.stringify(window.__failHeldStop(503))`);
                await see(
                    page,
                    `const labels = [...document.querySelectorAll('.team-row.peer-worker[data-peer-worker="${linuxAddr}"] .team-confirm button')].map((b) => b.textContent.trim());
                     return JSON.stringify(labels.includes("Retry same request") && labels.includes("Discard"));`,
                    "Linux uncertain StopConfirm visible before revocation",
                );

                await appB2.revokeIncomingPeerLink(linkLinux.linkId);
                await triggerPeerRefresh(page);
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker.stale[data-peer-worker="${linuxAddr}"]') !== null)`,
                    "revoked Linux row transitioned to .stale",
                );
                await flushRender(page);

                const revokedStopCleared = await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker[data-peer-worker="${linuxAddr}"] .team-confirm') === null)`,
                );

                assert.equal(
                    revokedStopCleared,
                    true,
                    "pending Stop must be cleared and NOT offered once link is revoked (linkState=rejected / canStop=false)",
                );

                // 5b. Sign-out cleanup: create uncertain Stop on lead2's Mac worker -> fire pocket:signedOut -> pending Stop cleared and NOT offered.
                await page.evaluate(`(await import("/store.js")).navigate(${Number(lead2)});`);
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(store.state.conversationId === ${Number(lead2)});`,
                    "navigated to lead2 for sign-out cleanup check",
                );
                await ensureWorkBarOpen(
                    page,
                    ".team-bar",
                    "lead2 work bar open for sign-out check",
                );
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker.working[data-peer-worker="${mac2Addr}"] .agent-stop') !== null)`,
                    "lead2 Mac worker Stop button visible",
                );
                await inPage(
                    page,
                    `window.__holdNextStop = true;
                     document.querySelector('.team-row.peer-worker[data-peer-worker="${mac2Addr}"] .agent-stop').click();
                     return "null";`,
                );
                await see(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker[data-peer-worker="${mac2Addr}"] .team-confirm .button.danger') !== null)`,
                    "lead2 Mac Stop confirm visible",
                );
                await inPage(
                    page,
                    `document.querySelector('.team-row.peer-worker[data-peer-worker="${mac2Addr}"] .team-confirm .button.danger').click();
                     return "null";`,
                );
                await see(
                    page,
                    `return JSON.stringify((window.__heldStopResolvers?.length ?? 0) === 1)`,
                    "lead2 Mac Stop POST in-flight",
                );
                await inPage(page, `return JSON.stringify(window.__failHeldStop(503))`);
                await see(
                    page,
                    `const labels = [...document.querySelectorAll('.team-row.peer-worker[data-peer-worker="${mac2Addr}"] .team-confirm button')].map((b) => b.textContent.trim());
                     return JSON.stringify(labels.includes("Retry same request") && labels.includes("Discard"));`,
                    "lead2 Mac uncertain StopConfirm visible before pocket:signedOut",
                );

                await page.evaluate(`
                    window.dispatchEvent(new Event("pocket:signedOut"));
                    const { store } = await import("/store.js");
                    store.set({});
                `);
                await triggerPeerRefresh(page);
                await ensureWorkBarOpen(page, ".team-bar", "lead2 work bar open after signedOut");
                await flushRender(page);

                const afterSignedOut = await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker[data-peer-worker="${mac2Addr}"] .team-confirm') === null)`,
                );

                assert.equal(
                    afterSignedOut,
                    true,
                    "pocket:signedOut must clear pending Stop so it is NOT offered afterwards",
                );

                await assertNoErrorsOrForeignFetches(page);
            } finally {
                await disposeBag(bag);
            }
        },
    );

    test(
        "clock-ahead (+5 min) remote timestamps keep dismissed failures hidden and cleared finished work cleared across re-renders and unchanged refreshes, while genuine new events reappear",
        { skip: skipReason, timeout: 90_000 },
        async () => {
            const bag = makeBag();

            try {
                const latches = makeLatchRegistry(bag);
                const driverA = makeHomeDriverModel(latches);
                const appA = await openDisposableApp(bag, "pwb-clock-a", driverA.model.provider, {
                    peerDisplayName: "Home A",
                });

                appA.config.subagentModels = [ALLOWED_MODEL];
                appA.enablePeers();
                const srvA = await startDisposableServer(bag, appA);
                const ownerA = ownerOf(appA);
                const lead = await createAttributedSession(appA, ownerA, "Clock Skew Lead");

                // Start an active local sibling so .team-bar remains mounted while testing Finished clear.
                const { session: localSibling } = await appA.linkedSessions.start(
                    lead,
                    { title: "Active Local Sibling", message: "HOLD_LOCAL:clock-sibling" },
                    "clock-sibling",
                );

                await until(() => appA.isBusy(localSibling), "active local sibling busy");

                const page = await openTrackedPage(bag, PHONE);

                await page.navigate(
                    `${srvA.base}/login?token=${encodeURIComponent(appA.config.ownerToken)}&next=${encodeURIComponent(`/s/${lead}`)}`,
                );
                await see(
                    page,
                    `const { store } = await import("/store.js");
                     return JSON.stringify(store.state.me?.role === "owner" && store.state.conversationId === ${Number(lead)});`,
                    "signed in on Clock Skew Lead",
                );
                await installSingleOriginGuard(page);

                // Block background peer list fetches from overwriting our controlled +5 min clock-skew peersData fixture.
                await page.evaluate(`
                    const prevFetch = window.fetch;
                    window.fetch = (input, init) => {
                        const url = typeof input === "string" ? input : input?.url ?? "";
                        if (
                            url.includes("/api/peers/outgoing/status") ||
                            url.includes("/api/peers/outgoing/sessions")
                        ) {
                            return new Promise((_, reject) => {
                                const onAbort = () =>
                                    reject(new DOMException("Aborted", "AbortError"));
                                if (init?.signal?.aborted) {
                                    onAbort();
                                    return;
                                }
                                init?.signal?.addEventListener("abort", onAbort, { once: true });
                            });
                        }
                        return prevFetch(input, init);
                    };
                `);

                const failAddr = "peerw:1111111111111111";
                const doneAddr = "peerw:2222222222222222";
                const linkId = "lnk-clock-ahead";
                const peerId = "peer-clock-ahead";

                // Inject a failed remote worker AND a finished (done) remote worker whose remote timestamps are +5 min ahead.
                await page.evaluate(`
                    const { store } = await import("/store.js");
                    const baseNow = Date.now();
                    const futureTs = baseNow + 5 * 60_000;
                    window.__clockFixture = { baseNow, futureTs };
                    const makeGroup = (sessions, fetchedAt) => ({
                        loading: false,
                        loaded: true,
                        fetchedAt,
                        error: null,
                        groups: [
                            {
                                linkId: ${JSON.stringify(linkId)},
                                peerId: ${JSON.stringify(peerId)},
                                peerName: "Mac",
                                ok: true,
                                truncated: false,
                                status: {
                                    linkId: ${JSON.stringify(linkId)},
                                    peerId: ${JSON.stringify(peerId)},
                                    peerName: "Mac",
                                    state: "ready",
                                },
                                sessions,
                            },
                        ],
                    });
                    window.__makeClockPeersData = makeGroup;
                    window.__clockFailSession = {
                        id: 401,
                        linkId: ${JSON.stringify(linkId)},
                        peerId: ${JSON.stringify(peerId)},
                        title: "Clock Ahead Failure",
                        status: "failed",
                        busy: false,
                        waiting: false,
                        failure: "Remote build exited 1",
                        updatedAt: futureTs,
                        endedAt: futureTs,
                        archived: false,
                    };
                    window.__clockDoneSession = {
                        id: 402,
                        linkId: ${JSON.stringify(linkId)},
                        peerId: ${JSON.stringify(peerId)},
                        title: "Clock Ahead Done",
                        status: "idle",
                        busy: false,
                        waiting: false,
                        updatedAt: futureTs,
                        endedAt: futureTs,
                        archived: false,
                    };
                    store.set({
                        peersData: makeGroup(
                            [window.__clockFailSession, window.__clockDoneSession],
                            baseNow,
                        ),
                        view: {
                            ...store.state.view,
                            peerWorkers: [
                                {
                                    address: ${JSON.stringify(failAddr)},
                                    linkId: ${JSON.stringify(linkId)},
                                    peerId: ${JSON.stringify(peerId)},
                                    peerName: "Mac",
                                    remoteSessionId: 401,
                                    title: "Clock Ahead Failure",
                                    folder: "Workspace",
                                    model: ${JSON.stringify(ALLOWED_MODEL)},
                                    createdAt: baseNow - 60_000,
                                    updatedAt: baseNow - 30_000,
                                    archived: false,
                                    controlledRunActive: false,
                                    lastStatus: "failed",
                                    offlineSince: null,
                                    followTerminalError: null,
                                    countedSpendUsd: 0,
                                    worktreeBranch: null,
                                    sandboxed: false,
                                    linkState: "ready",
                                    canOpen: true,
                                    canStop: true,
                                    report: null,
                                },
                                {
                                    address: ${JSON.stringify(doneAddr)},
                                    linkId: ${JSON.stringify(linkId)},
                                    peerId: ${JSON.stringify(peerId)},
                                    peerName: "Mac",
                                    remoteSessionId: 402,
                                    title: "Clock Ahead Done",
                                    folder: "Workspace",
                                    model: ${JSON.stringify(ALLOWED_MODEL)},
                                    createdAt: baseNow - 60_000,
                                    updatedAt: baseNow - 30_000,
                                    archived: false,
                                    controlledRunActive: false,
                                    lastStatus: "idle",
                                    offlineSince: null,
                                    followTerminalError: null,
                                    countedSpendUsd: 0,
                                    worktreeBranch: null,
                                    sandboxed: false,
                                    linkState: "ready",
                                    canOpen: true,
                                    canStop: true,
                                    report: null,
                                },
                            ],
                        },
                    });
                `);

                await ensureWorkBarOpen(page, ".team-bar", "clock skew work bar open");
                await see(
                    page,
                    `return JSON.stringify(
                        document.querySelector('.team-row.peer-worker.failed[data-peer-worker="${failAddr}"]') !== null &&
                        document.querySelector('.team-bar .team-finished') !== null
                    )`,
                    "clock-ahead failed worker and Finished line rendered",
                );

                // Part 1: Dismiss the failed remote worker -> must STAY hidden across re-renders & unchanged refresh with newer fetchedAt.
                await inPage(
                    page,
                    `const row = document.querySelector('.team-row.peer-worker.failed[data-peer-worker="${failAddr}"]');
                     const dismiss = [...row.querySelectorAll("button")].find((b) => b.textContent.trim() === "Dismiss");
                     dismiss.click();
                     return "null";`,
                );
                await flushRender(page);

                const hiddenAfterDismiss = await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker[data-peer-worker="${failAddr}"]') === null)`,
                );

                assert.equal(
                    hiddenAfterDismiss,
                    true,
                    "Dismiss must hide the failed remote worker",
                );

                // Advance wall clock slightly, force multiple re-renders, and deliver an unchanged peersData refresh with newer fetchedAt.
                await page.evaluate(`
                    const { store } = await import("/store.js");
                    await new Promise((r) => setTimeout(r, 60));
                    store.set({});
                    await new Promise((r) => setTimeout(r, 30));
                    store.set({
                        peersData: window.__makeClockPeersData(
                            [window.__clockFailSession, window.__clockDoneSession],
                            Date.now() + 1000,
                        ),
                    });
                    await new Promise((r) => setTimeout(r, 30));
                    store.set({});
                `);
                await flushRender(page);

                const stayedHiddenAfterRefresh = await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('.team-row.peer-worker[data-peer-worker="${failAddr}"]') === null)`,
                );

                assert.equal(
                    stayedHiddenAfterRefresh,
                    true,
                    "dismissed clock-ahead failure must STAY hidden across re-renders and unchanged peersData refresh with newer fetchedAt",
                );

                // Genuine new failure event -> worker MUST immediately reappear!
                await page.evaluate(`
                    const { store } = await import("/store.js");
                    const nextFuture = window.__clockFixture.futureTs + 10_000;
                    window.__clockFailSession = {
                        ...window.__clockFailSession,
                        failure: "Remote build exited 2",
                        updatedAt: nextFuture,
                        endedAt: nextFuture,
                    };
                    store.set({
                        peersData: window.__makeClockPeersData(
                            [window.__clockFailSession, window.__clockDoneSession],
                            Date.now() + 2000,
                        ),
                    });
                `);
                await flushRender(page);

                const reappearedAfterNewFailure = await inPage<{ visible: boolean; text: string }>(
                    page,
                    `const row = document.querySelector('.team-row.peer-worker.failed[data-peer-worker="${failAddr}"]');
                     return JSON.stringify({
                         visible: row !== null,
                         text: row?.innerText ?? "",
                     });`,
                );

                assert.equal(
                    reappearedAfterNewFailure.visible,
                    true,
                    "genuine new failure event on clock-ahead worker must immediately reappear",
                );
                assert.match(reappearedAfterNewFailure.text, /Remote build exited 2/);

                // Part 2: Click Clear in Finished -> must STAY cleared across re-renders & unchanged refresh with newer fetchedAt.
                await see(
                    page,
                    `return JSON.stringify(document.querySelector(".team-bar .team-finished") !== null)`,
                    "Finished line visible before Clear",
                );
                await inPage(
                    page,
                    `const clearBtn = [...document.querySelectorAll(".team-bar .team-finished .team-link")].find((b) => b.textContent.trim() === "Clear");
                     clearBtn.click();
                     return "null";`,
                );
                await flushRender(page);

                const clearedImmediately = await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".team-bar .team-finished") === null)`,
                );

                assert.equal(clearedImmediately, true, "Clear must hide Finished work");

                // CLEARED_KEY must NOT be poisoned with the +5 min future remote timestamp (otherwise future local finished siblings would be hidden).
                const clearedMarkCheck = await inPage<{
                    clearedMark: number | null;
                    futureTs: number;
                }>(
                    page,
                    `const marks = JSON.parse(localStorage.getItem("pocket.workCleared") ?? "{}");
                     const val = marks[${JSON.stringify(String(lead))}];
                     return JSON.stringify({
                         clearedMark: typeof val === "number" ? val : null,
                         futureTs: window.__clockFixture.futureTs,
                     });`,
                );

                assert.ok(
                    clearedMarkCheck.clearedMark !== null &&
                        clearedMarkCheck.clearedMark > 0 &&
                        clearedMarkCheck.clearedMark < clearedMarkCheck.futureTs,
                    `CLEARED_KEY mark (${clearedMarkCheck.clearedMark}) must stay strictly below remote +5 min futureTs (${clearedMarkCheck.futureTs})`,
                );

                await page.evaluate(`
                    const { store } = await import("/store.js");
                    await new Promise((r) => setTimeout(r, 60));
                    store.set({});
                    await new Promise((r) => setTimeout(r, 30));
                    store.set({
                        peersData: window.__makeClockPeersData(
                            [window.__clockFailSession, window.__clockDoneSession],
                            Date.now() + 3000,
                        ),
                    });
                    await new Promise((r) => setTimeout(r, 30));
                    store.set({});
                `);
                await flushRender(page);

                const stayedClearedAfterRefresh = await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".team-bar .team-finished") === null)`,
                );

                assert.equal(
                    stayedClearedAfterRefresh,
                    true,
                    "cleared clock-ahead Finished work must STAY cleared across re-renders and unchanged peersData refresh with newer fetchedAt",
                );

                // Genuine new remote completion -> MUST immediately reappear in Finished!
                await page.evaluate(`
                    const { store } = await import("/store.js");
                    const nextDoneFuture = window.__clockFixture.futureTs + 15_000;
                    window.__clockDoneSession = {
                        ...window.__clockDoneSession,
                        updatedAt: nextDoneFuture,
                        endedAt: nextDoneFuture,
                    };
                    store.set({
                        peersData: window.__makeClockPeersData(
                            [window.__clockFailSession, window.__clockDoneSession],
                            Date.now() + 4000,
                        ),
                    });
                `);
                await flushRender(page);

                const reappearedFinished = await inPage<boolean>(
                    page,
                    `const fin = document.querySelector(".team-bar .team-finished");
                     if (!fin) return JSON.stringify(false);
                     const showBtn = [...fin.querySelectorAll(".team-link")].find((b) => b.textContent.trim() === "Show");
                     showBtn?.click();
                     return JSON.stringify(true);`,
                );

                assert.equal(
                    reappearedFinished,
                    true,
                    "genuine new remote completion on clock-ahead worker must immediately reappear in Finished",
                );
                await flushRender(page);

                const finishedRowVisible = await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector('.team-bar .team-fin-row.peer-worker[data-peer-worker="${doneAddr}"]') !== null)`,
                );

                assert.equal(
                    finishedRowVisible,
                    true,
                    "reappeared Finished list must contain the clock-ahead completed peer worker row",
                );

                await assertNoErrorsOrForeignFetches(page);
            } finally {
                await disposeBag(bag);
            }
        },
    );
});
