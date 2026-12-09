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
import { cleanUp, home, root, scriptedModel, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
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
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createHttpServer((req, res) => {
        if (peerBlocked && (req.url ?? "").startsWith("/peer/v1/")) {
            req.socket.destroy();

            return;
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

    await app.delegation.decidePlanFromWeb(lead, user, plan.id, {
        decision: "approve",
        planHash: plan.planHash,
    });
    await until(() => !app.isBusy(lead), "lead idle after plan approval");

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
            pollWaitMs: 300,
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
});
