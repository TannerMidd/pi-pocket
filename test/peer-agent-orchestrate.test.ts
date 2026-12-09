// M4 / P2 Slice 3: durable B run-outcomes journal (7d/500 per link, monotone clock),
// A-side durable outbound worker follower, once-only fenced completion/fallback/failure reports,
// exact verifiable controlled-run identity & Stop (including successor rounds and refusal on
// unrelated/replacement runs), pending/proxy admission caps with replay safety, and cross-machine
// spend attribution + prompt exact-controlled-run budget-overrun Stop.
import { cleanUp, home, root, scriptedModel, until, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
    AssistantEntry,
    type ConversationId,
    ToolResultEntry,
    UserEntry,
} from "@earendil-works/pi-durable";
import { PocketApp, type OpenOptions } from "../src/server/app.ts";
import type { User } from "../src/server/config.ts";
import {
    PeerQueueDoc,
    PeerRunOutcomesDoc,
    PeerWorkerCallsDoc,
    PeerWorkerProxiesDoc,
    PlanDoc,
    SessionsDoc,
    SpendDoc,
    TurnsDoc,
} from "../src/server/docs.ts";
import { isUserEntryKind, NOTE_ENTRY } from "../src/server/entry-format.ts";
import { createHandler } from "../src/server/http.ts";
import { DEFAULT_PEER_INGRESS_LIMITS } from "../src/server/http/peer-routes.ts";
import {
    createNodePeerTransport,
    createPeerPrincipal,
    formatPeerOperationKey,
    formatPeerWorkerReport,
    isPeerWorkerAddress,
    MAX_PEER_REPORT_CHARS,
    PEER_CAPABILITY_AGENT_ORCHESTRATE_V1,
    PEER_CAPABILITY_APPROVE_V1,
    PEER_CAPABILITY_WORKTREE_V1,
    PeerAgentSessionsService,
    PeerProtocolError,
    type PeerPreset,
    type PeerReportDeliveryHookInfo,
    type PeerTransport,
    type PeerTransportRequest,
    type PeerTransportResponse,
    type PresetCeilingOverrides,
} from "../src/server/peers/index.ts";

const context = BACKGROUND_CONTEXT;
const ALLOWED_MODEL = "faux/faux-1";

function fakeClock(startMs = Date.now()) {
    let offset = startMs - Date.now();

    return {
        now: () => Date.now() + offset,
        advance(ms: number) {
            offset += ms;
        },
        set(ms: number) {
            offset = ms - Date.now();
        },
    };
}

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

interface ToolCallScript {
    readonly name: string;
    readonly arguments: Record<string, JsonValue | undefined>;
}

function makeToolDriverModel() {
    let pendingCall: ToolCallScript | undefined;
    const toolResults: { toolName: string; text: string; isError: boolean }[] = [];
    const seenUserTexts: string[] = [];

    const model = scriptedModel((ctx) => {
        const messages = (ctx as { messages: readonly Record<string, unknown>[] }).messages;
        const last = messages.at(-1);

        if (last?.role === "user") {
            const content = last.content;
            const text =
                typeof content === "string"
                    ? content
                    : Array.isArray(content)
                      ? (content as { type?: string; text?: string }[])
                            .flatMap((p) =>
                                p.type === "text" && typeof p.text === "string" ? [p.text] : [],
                            )
                            .join("\n")
                      : "";

            seenUserTexts.push(text);
        }

        if (last?.role === "toolResult") {
            const content = Array.isArray(last.content)
                ? (last.content as { type?: string; text?: string }[])
                : [];
            const text = content
                .flatMap((part) =>
                    part.type === "text" && typeof part.text === "string" ? [part.text] : [],
                )
                .join("");

            toolResults.push({
                toolName: typeof last.toolName === "string" ? last.toolName : "",
                text,
                isError: last.isError === true,
            });

            return fauxAssistantMessage([fauxText("done")]);
        }

        if (pendingCall !== undefined) {
            const call = pendingCall;

            pendingCall = undefined;

            return fauxAssistantMessage(
                [fauxToolCall(call.name, call.arguments as { [key: string]: JsonValue })],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText("noted")]);
    });

    return {
        model,
        queueTool(call: ToolCallScript) {
            pendingCall = call;
        },
        lastResult() {
            return toolResults.at(-1);
        },
        allResults() {
            return toolResults;
        },
        seenUserTexts() {
            return seenUserTexts;
        },
    };
}

interface ResourceBag {
    servers: HttpServer[];
    apps: PocketApp[];
    latches: Latch[];
    cleanups: (() => void)[];
}

function makeBag(): ResourceBag {
    return { servers: [], apps: [], latches: [], cleanups: [] };
}

async function disposeBag(bag: ResourceBag): Promise<void> {
    // Always release all latches first so waiting runs/models unblock immediately.
    for (const latch of bag.latches.splice(0)) {
        latch.release();
    }

    // Close PocketApps before HTTP servers so long-polls abort cleanly without blocking server.close().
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

async function openDisposableApp(
    bag: ResourceBag,
    dataDir: string,
    provider: ReturnType<typeof scriptedModel>["provider"],
    extra: Partial<OpenOptions> = {},
): Promise<PocketApp> {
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
): Promise<{ server: HttpServer; base: string }> {
    const server = createHttpServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    bag.servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return { server, base: `http://127.0.0.1:${port}` };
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

let reqSeq = 0;

async function invokeToolTurn(
    app: PocketApp,
    driver: ReturnType<typeof makeToolDriverModel>,
    user: User,
    conversationId: ConversationId,
    call: ToolCallScript,
): Promise<{ text: string; isError: boolean }> {
    await until(
        () => !app.isBusy(conversationId),
        `conversation ${String(conversationId)} idle before tool`,
    );
    const beforeCount = driver.allResults().length;

    driver.queueTool(call);
    reqSeq += 1;
    const { submissionId } = await app.commands.submit(conversationId, user, {
        text: `invoke ${call.name} #${reqSeq}`,
        requestId: `m4-s3-tool-${reqSeq}`,
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    await until(() => !app.isBusy(conversationId), `conversation ${String(conversationId)} idle`);

    assert.equal(
        driver.allResults().length,
        beforeCount + 1,
        `expected tool ${call.name} to produce one tool result`,
    );

    const latest = driver.lastResult()!;

    return { text: latest.text, isError: latest.isError };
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
        text: "seed requester",
        requestId: `m4-s3-seed-${reqSeq}`,
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    await until(() => !app.isBusy(id), `seed session ${String(id)} idle`);

    return id;
}

async function pairApps(
    pair: { appA: PocketApp; baseA: string; appB: PocketApp; baseB: string },
    preset: PeerPreset,
    overrides: PresetCeilingOverrides = {},
    agentsEnabled?: boolean,
): Promise<{ linkId: string; peerId: string }> {
    const offerRes = await apiCall(pair.baseB, pair.appB.config.ownerToken, "/api/peers/offers", {
        body: {
            endpoint: pair.baseB,
            preset,
            overrides: {
                folders: overrides.folders ?? ["Workspace"],
                models: overrides.models ?? [ALLOWED_MODEL],
                ...overrides,
            },
            folderBindings: { Workspace: work },
            allowLoopbackHttp: true,
        },
    });

    assert.equal(offerRes.status, 201, `pairing offer failed: ${JSON.stringify(offerRes.data)}`);
    const offer = offerRes.data as { pairingString: string; offerId: string };
    const redeemRes = await apiCall(
        pair.baseA,
        pair.appA.config.ownerToken,
        "/api/peers/outgoing/pair",
        {
            body: {
                pairingString: offer.pairingString,
            },
        },
    );

    assert.equal(redeemRes.status, 201, `redeem failed: ${JSON.stringify(redeemRes.data)}`);
    const redeemed = redeemRes.data as { link: { linkId: string; peerId: string } };
    const confirmRes = await apiCall(
        pair.baseB,
        pair.appB.config.ownerToken,
        `/api/peers/pending/${redeemed.link.linkId}/confirm`,
        { body: { fingerprint: pair.appA.peerService()!.publicIdentity().fingerprint } },
    );

    assert.equal(confirmRes.status, 200, `confirm failed: ${JSON.stringify(confirmRes.data)}`);
    const probeRes = await apiCall(
        pair.baseA,
        pair.appA.config.ownerToken,
        `/api/peers/outgoing/${redeemed.link.linkId}/probe`,
        { body: {} },
    );

    assert.equal(probeRes.status, 200, `probe failed: ${JSON.stringify(probeRes.data)}`);

    if (agentsEnabled !== undefined) {
        const toggleRes = await apiCall(
            pair.baseA,
            pair.appA.config.ownerToken,
            `/api/peers/outgoing/${redeemed.link.linkId}/agents`,
            { body: { enabled: agentsEnabled } },
        );

        assert.equal(
            toggleRes.status,
            200,
            `agents toggle failed: ${JSON.stringify(toggleRes.data)}`,
        );
    }

    return { linkId: redeemed.link.linkId, peerId: redeemed.link.peerId };
}

function extractWorkerAddress(text: string): string {
    const match = /peerw:[a-f0-9]{16}/.exec(text);

    assert.ok(match !== null, `expected peerw address in: ${text}`);

    return match[0]!;
}

function createSwitchableTransport(base: PeerTransport = createNodePeerTransport()) {
    let offline = false;
    let intercept:
        | ((req: PeerTransportRequest, next: PeerTransport) => Promise<PeerTransportResponse>)
        | undefined;
    const calls: { method: string; path: string; query: string }[] = [];

    const transport: PeerTransport = {
        async send(req: PeerTransportRequest): Promise<PeerTransportResponse> {
            calls.push({ method: req.method, path: req.path, query: req.query ?? "" });

            if (offline) {
                throw new PeerProtocolError("TRANSPORT_ERROR", 503, "Simulated network outage.");
            }

            if (intercept !== undefined) {
                return intercept(req, base);
            }

            return base.send(req);
        },
    };

    return {
        transport,
        calls,
        setOffline(next: boolean) {
            offline = next;
        },
        setIntercept(
            fn:
                | ((
                      req: PeerTransportRequest,
                      next: PeerTransport,
                  ) => Promise<PeerTransportResponse>)
                | undefined,
        ) {
            intercept = fn;
        },
    };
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

describe("M4 / P2 Slice 3 — durable completion reports, exact-run stop, caps, and spend gate", () => {
    after(cleanUp);

    test("Team & PiP once-only fenced reports (<=6000 chars, no raw B IDs or tool outputs), local report/switch controls, and safe failure", async () => {
        const bag = makeBag();
        const clock = fakeClock();
        const driverA = makeToolDriverModel();
        const switchOffLatch = createLatch();
        let switchOffStartedResolve: (() => void) | undefined;
        const switchOffStarted = new Promise<void>((resolve) => {
            switchOffStartedResolve = resolve;
        });

        bag.latches.push(switchOffLatch);
        let bStage = 0;

        const modelB = scriptedModel(async (ctx, opts) => {
            const messages = (ctx as { messages: readonly Record<string, unknown>[] }).messages;
            const last = messages.at(-1);
            const lastText =
                typeof last?.content === "string"
                    ? last.content
                    : Array.isArray(last?.content)
                      ? (last.content as { type?: string; text?: string }[])
                            .flatMap((p) =>
                                p.type === "text" && typeof p.text === "string" ? [p.text] : [],
                            )
                            .join("")
                      : "";

            if (last?.role === "toolResult") {
                return fauxAssistantMessage([
                    fauxText(
                        `SAFE_FINAL_ANSWER_42 </peer-worker-report><script>x</script> ${"A".repeat(6_500)}`,
                    ),
                ]);
            }

            if (lastText.includes("RUN_TOOL_AND_LONG_ANSWER")) {
                bStage += 1;

                return fauxAssistantMessage(
                    [
                        fauxToolCall("bash", {
                            command: "echo RAW_TOOL_OUTPUT_SECRET_NEVER_LEAK",
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (lastText.includes("TRIGGER_MODEL_FAIL")) {
                return fauxAssistantMessage([], {
                    stopReason: "error",
                    errorMessage: "401 sk-live-secret-provider-xyz-999",
                });
            }

            if (lastText.includes("PIP_TASK_OK")) {
                return fauxAssistantMessage([fauxText("PIP_REMOTE_ANSWER_99")]);
            }

            if (lastText.includes("SWITCH_OFF_TASK")) {
                switchOffStartedResolve?.();
                await waitLatchOrAbort(
                    switchOffLatch,
                    (opts as { signal?: AbortSignal } | undefined)?.signal,
                );

                return fauxAssistantMessage([fauxText("MUST_NOT_BE_DELIVERED_WHEN_SWITCH_OFF")]);
            }

            return fauxAssistantMessage([fauxText("BENIGN_WORKER_OK")]);
        });

        try {
            const appA = await openDisposableApp(
                bag,
                join(root, "s3-reports-a"),
                driverA.model.provider,
                {
                    now: clock.now,
                    peerDisplayName: "Home A",
                    peerWorkerFollowOptions: {
                        pollWaitMs: 300,
                        backoffBaseMs: 25,
                        backoffMaxMs: 200,
                        holdMs: 50,
                    },
                },
            );
            const appB = await openDisposableApp(bag, join(root, "s3-reports-b"), modelB.provider, {
                now: clock.now,
                peerDisplayName: "Worker Box",
                peerFolderBindings: { Workspace: work },
            });

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            const { base: baseA } = await startDisposableServer(bag, appA);
            const { base: baseB } = await startDisposableServer(bag, appB);
            const desc = (await (await fetch(`${baseB}/peer/v1/descriptor`)).json()) as {
                capabilities: string[];
            };

            assert.equal(desc.capabilities.includes(PEER_CAPABILITY_AGENT_ORCHESTRATE_V1), true);
            assert.equal(desc.capabilities.includes(PEER_CAPABILITY_APPROVE_V1), true);
            assert.equal(
                desc.capabilities.includes(PEER_CAPABILITY_WORKTREE_V1),
                appB.peerWorktreeDestinationSafety().safe,
            );

            const link = await pairApps({ appA, baseA, appB, baseB }, "drive");
            const ownerA = ownerOf(appA);
            const lead = await createAttributedSession(appA, ownerA, "Orchestrating Lead");

            // 1. Start Team remote worker that runs a benign tool and returns >6000 chars + closing-tag injection.
            const startRes = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: {
                    action: "start",
                    on: "Worker Box",
                    folder: "Workspace",
                    title: "Long Worker",
                    request: ["m2"],
                    notes: "RUN_TOOL_AND_LONG_ANSWER",
                },
            });

            assert.equal(startRes.isError, false, `start failed: ${startRes.text}`);
            assert.match(startRes.text, /final answer comes to you by itself/i);
            const addr = extractWorkerAddress(startRes.text);
            const proxy = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                addr
            ]!;

            assert.ok(proxy !== undefined);
            assert.ok(proxy.followTaskId !== undefined, "expected durable followTaskId on start");

            // Wait for automatic completion report to arrive in Lead once.
            await until(async () => {
                const texts = await allUserEntryTexts(appA, lead);

                return texts.some((t) => t.includes("<peer-worker-report") && t.includes(addr));
            }, "lead received remote worker completion report");

            const leadTexts = await allUserEntryTexts(appA, lead);
            const reports = leadTexts.filter(
                (t) => t.includes("<peer-worker-report") && t.includes(addr),
            );

            assert.equal(reports.length, 1, "expected exactly ONE report delivered");
            const reportText = reports[0]!;

            assert.match(reportText, /Worker Box/);
            assert.match(reportText, /SAFE_FINAL_ANSWER_42/);
            assert.match(reportText, /truncated to 6000 characters/i);
            assert.equal(
                reportText.includes("RAW_TOOL_OUTPUT_SECRET_NEVER_LEAK"),
                false,
                "raw tool outputs must NEVER leak into completion report",
            );
            assert.equal(
                reportText.includes(`/s/${proxy.remoteSessionId}`),
                false,
                "raw B session ID must NEVER leak into completion report",
            );
            assert.equal(
                reportText.includes("</peer-worker-report><script>"),
                false,
                "closing fence tag must be defanged",
            );
            assert.ok(
                reportText.length < MAX_PEER_REPORT_CHARS + 900,
                `report must stay bounded (got ${reportText.length})`,
            );
            assert.ok(bStage >= 1, "expected B worker to have executed tool round");

            // 2. Safe failure report: raw provider error secret NEVER leaks; generic failure delivered once.
            const failSend = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: {
                    action: "send",
                    to: addr,
                    request: ["m3"],
                    notes: "TRIGGER_MODEL_FAIL",
                },
            });

            assert.equal(failSend.isError, false);
            await until(async () => {
                const texts = await allUserEntryTexts(appA, lead);

                return texts.some((t) => t.includes("failed before answering") && t.includes(addr));
            }, "lead received safe failure report");

            const afterFailTexts = await allUserEntryTexts(appA, lead);
            const failReports = afterFailTexts.filter(
                (t) => t.includes("failed before answering") && t.includes(addr),
            );

            assert.equal(failReports.length, 1);
            assert.match(failReports[0]!, /Run failed\./);
            assert.equal(failReports[0]!.includes("sk-live-secret-provider-xyz"), false);

            // 3. Local Team `linkedReports: false` switch suppresses automatic remote reports too.
            await appA.harness.commit(async (tx) => {
                (await tx.doc(SessionsDoc)).items[String(lead)]!.linkedReports = false;
            }, context);
            const silentSend = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: {
                    action: "send",
                    to: addr,
                    request: ["m4"],
                    notes: "SILENT_TURN",
                },
            });

            assert.equal(silentSend.isError, false);
            assert.match(silentSend.text, /Automatic run-end reports are off/i);
            await until(
                () => !appB.isBusy(proxy.remoteSessionId as unknown as ConversationId),
                "silent turn idle on B",
            );
            await until(async () => {
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr
                ];

                return p?.followTaskId === undefined;
            }, "follower settled after suppressed report");
            const textsAfterSilent = await allUserEntryTexts(appA, lead);

            assert.equal(
                textsAfterSilent.some((t) => t.includes("BENIGN_WORKER_OK")),
                false,
                "linkedReports:false must suppress remote report delivery",
            );

            // 4. PiP automatic report delivery + `report: false` preservation + `session_follow` on `peerw:`.
            const pipA = await appA.pip.ensure(ownerA);

            await appA.commands.configure(pipA, ownerA, {
                model: { provider: "faux", modelId: "faux-1" },
                thinkingLevel: "off",
            });

            await until(() => !appA.isBusy(pipA), "pipA idle");
            const pipStart = await invokeToolTurn(appA, driverA, ownerA, pipA, {
                name: "session_start",
                arguments: {
                    on: "Worker Box",
                    folder: "Workspace",
                    title: "PiP Worker",
                    request: ["m1"],
                    notes: "PIP_TASK_OK",
                    report: true,
                },
            });

            assert.equal(pipStart.isError, false, `pip start failed: ${pipStart.text}`);
            assert.match(pipStart.text, /A report comes back when its run ends/i);
            const pipAddr = extractWorkerAddress(pipStart.text);

            await until(async () => {
                const texts = await allUserEntryTexts(appA, pipA);

                return texts.some(
                    (t) => t.startsWith("[report] ") && t.includes("PIP_REMOTE_ANSWER_99"),
                );
            }, "PiP received automatic [report] from remote worker");

            // PiP `report: false` suppresses report delivery on send.
            const pipNoReport = await invokeToolTurn(appA, driverA, ownerA, pipA, {
                name: "session_send",
                arguments: {
                    handle: pipAddr,
                    request: ["m2"],
                    notes: "PIP_QUIET_TURN",
                    report: false,
                },
            });

            assert.equal(pipNoReport.isError, false);
            assert.match(pipNoReport.text, /Reports are off for this call/i);
            await until(async () => {
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, pipA, context))?.items[
                    pipAddr
                ];

                return p?.followTaskId === undefined;
            }, "PiP quiet follower finished");
            const pipTextsQuiet = await allUserEntryTexts(appA, pipA);

            assert.equal(
                pipTextsQuiet.some((t) => t.includes("BENIGN_WORKER_OK")),
                false,
                "PiP report:false must suppress automatic report delivery",
            );

            // PiP `session_follow` on an idle owned worker returns truthful status without error.
            const pipFollowIdle = await invokeToolTurn(appA, driverA, ownerA, pipA, {
                name: "session_follow",
                arguments: { handle: pipAddr },
            });

            assert.equal(pipFollowIdle.isError, false);
            assert.match(pipFollowIdle.text, /currently idle/i);

            // 5. Turning `agentsEnabled: false` on A before delivery prevents unauthorized peer report delivery.
            await appA.harness.commit(async (tx) => {
                delete (await tx.doc(SessionsDoc)).items[String(lead)]!.linkedReports;
            }, context);
            const switchSend = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: {
                    action: "send",
                    to: addr,
                    request: ["m5"],
                    notes: "SWITCH_OFF_TASK",
                },
            });

            assert.equal(switchSend.isError, false);
            await switchOffStarted;
            appA.peerService()!.setOutgoingAgentsEnabled(link.linkId, false);
            switchOffLatch.release();
            await until(
                () => !appB.isBusy(proxy.remoteSessionId as unknown as ConversationId),
                "switch-off B turn idle",
            );
            await until(async () => {
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr
                ];

                return p?.followTaskId === undefined;
            }, "follower ended when agentsEnabled turned off");
            const textsAfterSwitchOff = await allUserEntryTexts(appA, lead);

            assert.equal(
                textsAfterSwitchOff.some((t) =>
                    t.includes("MUST_NOT_BE_DELIVERED_WHEN_SWITCH_OFF"),
                ),
                false,
                "remote content must NOT be delivered when link agentsEnabled is off",
            );
        } finally {
            await disposeBag(bag);
        }
    });

    test("exact controlled-run identity refuses plan/budget Stop for local-owner or replacement run in same B session, restores local plan-mode stop block, and stops across successor tool rounds", async () => {
        const bag = makeBag();
        const clock = fakeClock();
        const driverA = makeToolDriverModel();
        const ownerRunLatch = createLatch();
        const successorRoundLatch = createLatch();
        let ownerRunStartedResolve: (() => void) | undefined;
        const ownerRunStarted = new Promise<void>((resolve) => {
            ownerRunStartedResolve = resolve;
        });
        let successorEnteredResolve: (() => void) | undefined;
        const successorEntered = new Promise<void>((resolve) => {
            successorEnteredResolve = resolve;
        });

        bag.latches.push(ownerRunLatch, successorRoundLatch);

        const fauxB = fauxProvider({
            tokensPerSecond: 2_000,
            models: [{ id: "faux-1" }],
        });

        fauxB.setResponses(
            Array.from(
                { length: 60 },
                () => async (ctx: unknown, opts?: { signal?: AbortSignal }) => {
                    const messages = (ctx as { messages: readonly Record<string, unknown>[] })
                        .messages;
                    const last = messages.at(-1);
                    const text =
                        typeof last?.content === "string"
                            ? last.content
                            : Array.isArray(last?.content)
                              ? (last.content as { type?: string; text?: string }[])
                                    .flatMap((p) =>
                                        p.type === "text" && typeof p.text === "string"
                                            ? [p.text]
                                            : [],
                                    )
                                    .join("")
                              : "";

                    if (last?.role === "toolResult") {
                        successorEnteredResolve?.();
                        await waitLatchOrAbort(successorRoundLatch, opts?.signal);

                        return fauxAssistantMessage([
                            fauxText("SUCCESSOR_SHOULD_HAVE_BEEN_STOPPED"),
                        ]);
                    }

                    if (text.includes("LOCAL_OWNER_RUN_HOLD")) {
                        ownerRunStartedResolve?.();
                        await waitLatchOrAbort(ownerRunLatch, opts?.signal);

                        return fauxAssistantMessage([fauxText("LOCAL_OWNER_COMPLETED_SAFELY")]);
                    }

                    if (text.includes("MULTI_ROUND_CONTROLLED")) {
                        return fauxAssistantMessage(
                            [fauxToolCall("bash", { command: "echo round-1-ok" })],
                            { stopReason: "toolUse" },
                        );
                    }

                    return fauxAssistantMessage([fauxText("CONTROLLED_INITIAL_DONE")]);
                },
            ),
        );

        try {
            const appA = await openDisposableApp(
                bag,
                join(root, "s3-control-a"),
                driverA.model.provider,
                {
                    now: clock.now,
                    peerDisplayName: "Home A",
                    peerWorkerFollowOptions: { pollWaitMs: 300, backoffBaseMs: 25, holdMs: 50 },
                },
            );
            const appB = await openDisposableApp(bag, join(root, "s3-control-b"), fauxB.provider, {
                now: clock.now,
                peerDisplayName: "Control Box",
                peerFolderBindings: { Workspace: work },
            });

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            const { base: baseA } = await startDisposableServer(bag, appA);
            const { base: baseB } = await startDisposableServer(bag, appB);
            const link = await pairApps({ appA, baseA, appB, baseB }, "drive");
            const ownerA = ownerOf(appA);
            const ownerB = ownerOf(appB);
            const lead = await createAttributedSession(appA, ownerA, "Control Lead");

            // 1. Start a remote worker on B and let its initial controlled turn complete.
            const startRes = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: {
                    action: "start",
                    on: "Control Box",
                    folder: "Workspace",
                    title: "Shared B Session Worker",
                    request: ["m2"],
                    notes: "INITIAL_CONTROLLED_TURN",
                },
            });

            assert.equal(startRes.isError, false);
            const addr = extractWorkerAddress(startRes.text);
            const proxy = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                addr
            ]!;
            const bCid = proxy.remoteSessionId as unknown as ConversationId;
            const oldSubId = proxy.controlledSubmissionIds?.[0];

            assert.ok(
                oldSubId !== undefined,
                "expected verifiable submissionId persisted on proxy",
            );
            await until(() => !appB.isBusy(bCid), "initial controlled run idle on B");
            await until(async () => {
                const doc = await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context);

                return doc?.items[addr]?.followTaskId === undefined && !appA.isBusy(lead);
            }, "initial controlled run follower settled on A");

            // 2. Now B's LOCAL OWNER starts a new active run in that SAME B session!
            //    Force proxy cache to look `controlledRunActive: true` with the old submissionId to
            //    prove busy-session alone is NOT accepted as proof of control on either A or B.
            await appA.harness.commit(async (tx) => {
                const doc = await tx.doc(PeerWorkerProxiesDoc, lead);

                doc.items[addr]!.controlledRunActive = true;
                doc.items[addr]!.controlledSubmissionIds = [oldSubId];
            }, context);

            const ownerSub = await appB.commands.submit(bCid, ownerB, {
                text: "LOCAL_OWNER_RUN_HOLD",
                requestId: "b-local-owner-turn-1",
            });

            await ownerRunStarted;
            assert.equal(
                appB.isBusy(bCid),
                true,
                "B session must be actively running ownerB's turn",
            );

            // Turn Plan Mode ON on A lead!
            await appA.harness.commit(async (tx) => {
                (await tx.doc(PlanDoc, lead)).on = true;
            }, context);

            // Verify local `team stop` is blocked in plan mode (prior local plan-mode behavior restored!).
            const localStopBlocked = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: { action: "stop", to: "s-1" },
            });

            assert.equal(localStopBlocked.isError, true);
            assert.match(localStopBlocked.text, /Plan mode is on/i);

            // Special plan-mode Stop on `addr` MUST BE REFUSED even though B session is busy!
            const stopOwnerRun = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: { action: "stop", to: addr },
            });

            assert.equal(
                stopOwnerRun.isError,
                true,
                "plan-mode stop must refuse B local-owner run",
            );
            assert.equal(appB.isBusy(bCid), true, "B local-owner run must remain untouched");

            // Direct B-side transactional verification: even if A bypasses its own check and sends a
            // signed `POST /peer/v1/sessions/:id/stop` bound to `oldSubId`, B's transaction MUST refuse!
            await assert.rejects(
                () =>
                    appA.peerClient().stopSessionAsAgent(link.linkId, proxy.remoteSessionId, {
                        operationKey: formatPeerOperationKey(clock.now(), "direct-wrong-run-stop"),
                        expectedSubmissionIds: [oldSubId],
                        requireControlledRun: true,
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "OPERATION_CANCELLED",
                "B mutation transaction must refuse exact-run stop when another requester owns the run",
            );
            assert.equal(appB.isBusy(bCid), true, "B local-owner run must still be running");

            // Release ownerB's run and verify it completes cleanly untouched!
            ownerRunLatch.release();
            const ownerSettled = await (await appB.harness.submission(
                ownerSub.submissionId,
                context,
            ))!.wait(context);

            assert.equal(ownerSettled.status, "done");
            await until(() => !appB.isBusy(bCid), "ownerB run finished cleanly");

            // 2b. Replacement agent run in the SAME B session: start a brand-new controlled run
            //     (different submissionId) and verify B's mutation transaction refuses a stale
            //     `expectedSubmissionIds: [oldSubId]` Stop even though the same link/role owns it!
            await appA.harness.commit(async (tx) => {
                (await tx.doc(PlanDoc, lead)).on = false;
            }, context);

            const multiSend = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: {
                    action: "send",
                    to: addr,
                    request: ["m5"],
                    notes: "MULTI_ROUND_CONTROLLED",
                },
            });

            assert.equal(multiSend.isError, false);
            await successorEntered;
            assert.equal(appB.isBusy(bCid), true, "B successor round must be active");

            await assert.rejects(
                () =>
                    appA.peerClient().stopSessionAsAgent(link.linkId, proxy.remoteSessionId, {
                        operationKey: formatPeerOperationKey(
                            clock.now(),
                            "stale-run-id-replacement-refuse",
                        ),
                        expectedSubmissionIds: [oldSubId],
                        requireControlledRun: true,
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "OPERATION_CANCELLED",
                "B must refuse Stop bound to an older submissionId even for a replacement agent run in the same session",
            );
            assert.equal(
                appB.isBusy(bCid),
                true,
                "replacement agent run must stay untouched after stale-id Stop refusal",
            );

            // 3. Successor-round controlled Stop: turn plan mode ON, and verify exact controlled-run
            //    Stop with the CURRENT run's submissionId succeeds across the successor tool round!
            await appA.harness.commit(async (tx) => {
                (await tx.doc(PlanDoc, lead)).on = true;
            }, context);

            const stopSuccessor = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: { action: "stop", to: addr },
            });

            assert.equal(
                stopSuccessor.isError,
                false,
                `expected controlled stop on successor round to succeed: ${stopSuccessor.text}`,
            );
            assert.match(stopSuccessor.text, /Stopped remote worker/);
            successorRoundLatch.release();
            await until(() => !appB.isBusy(bCid), "B successor round stopped");
        } finally {
            await disposeBag(bag);
        }
    });

    test("real pending-call and proxy admission caps during offline bursts preserve replay safety without evicting live records", async () => {
        const bag = makeBag();
        const clock = fakeClock();
        const net = createSwitchableTransport();
        const driverA = makeToolDriverModel();
        const modelB = scriptedModel(() => fauxAssistantMessage([fauxText("CAP_TEST_OK")]));

        try {
            const appA = await openDisposableApp(
                bag,
                join(root, "s3-caps-a"),
                driverA.model.provider,
                {
                    now: clock.now,
                    peerDisplayName: "Home A",
                    peerTransport: net.transport,
                    peerAgentSessionsLimits: {
                        maxPendingCallsPerSource: 2,
                        maxProxiesPerSource: 2,
                    },
                    peerWorkerFollowOptions: { pollWaitMs: 300, backoffBaseMs: 25, holdMs: 50 },
                },
            );
            const appB = await openDisposableApp(bag, join(root, "s3-caps-b"), modelB.provider, {
                now: clock.now,
                peerDisplayName: "Cap Box",
                peerFolderBindings: { Workspace: work },
            });

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            const { base: baseA } = await startDisposableServer(bag, appA);
            const { base: baseB } = await startDisposableServer(bag, appB);

            await pairApps({ appA, baseA, appB, baseB }, "drive");
            const ownerA = ownerOf(appA);
            const lead = await createAttributedSession(appA, ownerA, "Cap Lead");

            // Simulate network outage during start burst: calls 1 & 2 become unresolved pending records.
            net.setOffline(true);

            await assert.rejects(
                () =>
                    appA.peerAgentSessions.start(
                        lead,
                        {
                            on: "Cap Box",
                            folder: "Workspace",
                            message: "pending-burst-1",
                            surface: "team",
                        },
                        "burst-key-1",
                    ),
                (e: unknown) => e instanceof PeerProtocolError && e.code === "TRANSPORT_ERROR",
            );
            await assert.rejects(
                () =>
                    appA.peerAgentSessions.start(
                        lead,
                        {
                            on: "Cap Box",
                            folder: "Workspace",
                            message: "pending-burst-2",
                            surface: "team",
                        },
                        "burst-key-2",
                    ),
                (e: unknown) => e instanceof PeerProtocolError && e.code === "TRANSPORT_ERROR",
            );

            // Fresh call #3 MUST be rejected at admission cap (429 RECEIPT_CAPACITY) without evicting #1/#2!
            await assert.rejects(
                () =>
                    appA.peerAgentSessions.start(
                        lead,
                        {
                            on: "Cap Box",
                            folder: "Workspace",
                            message: "pending-burst-3",
                            surface: "team",
                        },
                        "burst-key-3",
                    ),
                (e: unknown) =>
                    e instanceof PeerProtocolError &&
                    e.code === "RECEIPT_CAPACITY" &&
                    e.status === 429,
            );

            const callsAtCap = await appA.harness.snapshot(PeerWorkerCallsDoc, lead, context);
            const pendingRecords = Object.values(callsAtCap?.items ?? {}).filter(
                (r) => r.status === "pending",
            );

            assert.equal(pendingRecords.length, 2, "pending records must stay capped at 2");
            const origKey1 = pendingRecords[0]!.operationKey;

            // Connectivity recovers: replaying call #1 & #2 STILL SUCCEEDS with their original keys!
            net.setOffline(false);
            const replay1 = await appA.peerAgentSessions.start(
                lead,
                {
                    on: "Cap Box",
                    folder: "Workspace",
                    message: "pending-burst-1",
                    surface: "team",
                },
                "burst-key-1",
            );
            const replay2 = await appA.peerAgentSessions.start(
                lead,
                {
                    on: "Cap Box",
                    folder: "Workspace",
                    message: "pending-burst-2",
                    surface: "team",
                },
                "burst-key-2",
            );

            assert.equal(isPeerWorkerAddress(replay1.address), true);
            assert.equal(isPeerWorkerAddress(replay2.address), true);
            assert.notEqual(replay1.address, replay2.address);
            const callsAfter = await appA.harness.snapshot(PeerWorkerCallsDoc, lead, context);

            assert.ok(
                Object.values(callsAfter?.items ?? {}).some((r) => r.operationKey === origKey1),
                "replayed call must preserve exact original operationKey",
            );

            // Proxy cap (maxProxiesPerSource = 2): fresh 3rd start MUST be refused with 429 RECEIPT_CAPACITY,
            // while replaying existing `burst-key-1` still returns the original proxy!
            await assert.rejects(
                () =>
                    appA.peerAgentSessions.start(
                        lead,
                        {
                            on: "Cap Box",
                            folder: "Workspace",
                            message: "third-proxy-over-cap",
                            surface: "team",
                        },
                        "burst-key-3",
                    ),
                (e: unknown) =>
                    e instanceof PeerProtocolError &&
                    e.code === "RECEIPT_CAPACITY" &&
                    e.status === 429,
            );

            const replay1Again = await appA.peerAgentSessions.start(
                lead,
                {
                    on: "Cap Box",
                    folder: "Workspace",
                    message: "pending-burst-1",
                    surface: "team",
                },
                "burst-key-1",
            );

            assert.equal(replay1Again.replayed, true);
            assert.equal(replay1Again.address, replay1.address);
        } finally {
            await disposeBag(bag);
        }
    });

    test("default source admission allows 65th proxy and 33rd pending call without implicit quotas while honoring explicit caps above 32/64", async () => {
        const bag = makeBag();
        const clock = fakeClock();
        const driverA = makeToolDriverModel();
        const modelB = scriptedModel(() => fauxAssistantMessage([fauxText("PAST_OLD_CAPS_OK")]));

        try {
            const appA = await openDisposableApp(
                bag,
                join(root, "s3-no-implicit-caps-a"),
                driverA.model.provider,
                {
                    now: clock.now,
                    peerDisplayName: "Home A",
                    peerWorkerFollowOptions: { pollWaitMs: 300, backoffBaseMs: 25, holdMs: 50 },
                },
            );
            const appB = await openDisposableApp(
                bag,
                join(root, "s3-no-implicit-caps-b"),
                modelB.provider,
                {
                    now: clock.now,
                    peerDisplayName: "Open Box",
                    peerFolderBindings: { Workspace: work },
                },
            );

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            const { base: baseA } = await startDisposableServer(bag, appA);
            const { base: baseB } = await startDisposableServer(bag, appB);

            await pairApps({ appA, baseA, appB, baseB }, "drive");
            const ownerA = ownerOf(appA);
            const lead = await createAttributedSession(appA, ownerA, "Unbounded Lead");
            const link = appA.peerService()!.listOutgoingLinks()[0]!;
            const seededAddresses = new Set<string>();
            const now = clock.now();

            // Seed 64 completed proxies and 32 unresolved pending call records without spawning 64 real workers.
            await appA.harness.commit(async (tx) => {
                const proxiesDoc = await tx.doc(PeerWorkerProxiesDoc, lead);
                const callsDoc = await tx.doc(PeerWorkerCallsDoc, lead);

                for (let i = 1; i <= 64; i += 1) {
                    const address = `peerw:${i.toString(16).padStart(16, "0")}`;

                    seededAddresses.add(address);
                    proxiesDoc.items[address] = {
                        address,
                        sourceClass: "linked_session",
                        requesterId: ownerA.id,
                        linkId: link.linkId,
                        peerId: link.peerId,
                        peerName: link.peerName,
                        remoteSessionId: 1000 + i,
                        folder: "Workspace",
                        model: ALLOWED_MODEL,
                        title: `Completed Worker ${i}`,
                        createdAt: now - 60_000,
                        updatedAt: now - 1_000,
                        lastStatus: "idle",
                    };
                }

                for (let i = 1; i <= 32; i += 1) {
                    const token = `seeded-pending-call-${i}`;

                    callsDoc.items[token] = {
                        op: "message",
                        surface: "team",
                        requesterId: ownerA.id,
                        linkId: link.linkId,
                        peerId: link.peerId,
                        operationKey: formatPeerOperationKey(
                            now - 5_000,
                            `seeded-pending-op-key-${String(i).padStart(4, "0")}`,
                        ),
                        intentHash: i.toString(16).padStart(64, "0"),
                        proxyAddress: "peerw:0000000000000001",
                        remoteSessionId: 1001,
                        status: "pending",
                        createdAt: now - 5_000,
                        updatedAt: now - 5_000,
                    };
                }
            }, context);

            // Default service has no implicit 64-proxy or 32-pending quota: 65th proxy / 33rd pending succeeds.
            const started65 = await appA.peerAgentSessions.start(
                lead,
                {
                    on: "Open Box",
                    folder: "Workspace",
                    message: "worker-65-past-old-caps",
                    surface: "team",
                    report: false,
                },
                "past-old-caps-start-65",
            );

            assert.equal(isPeerWorkerAddress(started65.address), true);
            assert.equal(started65.replayed, false);
            assert.equal(
                seededAddresses.has(started65.address),
                false,
                "new proxy address must be uniquely allocated past 64 existing proxies",
            );

            const proxiesAfter65 = await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context);

            assert.equal(
                Object.keys(proxiesAfter65?.items ?? {}).length,
                65,
                "all 64 prior proxies must remain intact alongside the 65th proxy",
            );

            // Replay of the 65th start returns the recorded proxy without double launching.
            const replayed65 = await appA.peerAgentSessions.start(
                lead,
                {
                    on: "Open Box",
                    folder: "Workspace",
                    message: "worker-65-past-old-caps",
                    surface: "team",
                    report: false,
                },
                "past-old-caps-start-65",
            );

            assert.equal(replayed65.replayed, true);
            assert.equal(replayed65.address, started65.address);

            // Targeted action (send) also crosses the old 32-pending boundary without 429.
            const sentPast32 = await appA.peerAgentSessions.send(
                lead,
                {
                    to: started65.address,
                    message: "send-past-32-pending",
                    surface: "team",
                    report: false,
                },
                "past-old-caps-send-33",
            );

            assert.equal(sentPast32.address, started65.address);
            assert.equal(sentPast32.replayed, false);

            // Explicit configured capacities above the old 32/64 defaults are honored without clamping.
            const explicitHigh = new PeerAgentSessionsService(appA, {
                maxPendingCallsPerSource: 34,
                maxProxiesPerSource: 66,
            });
            const started66 = await explicitHigh.start(
                lead,
                {
                    on: "Open Box",
                    folder: "Workspace",
                    message: "worker-66-within-explicit-cap",
                    surface: "team",
                    report: false,
                },
                "explicit-high-start-66",
            );

            assert.equal(isPeerWorkerAddress(started66.address), true);
            assert.notEqual(started66.address, started65.address);

            // 67th proxy is refused at explicit maxProxiesPerSource = 66.
            await assert.rejects(
                () =>
                    explicitHigh.start(
                        lead,
                        {
                            on: "Open Box",
                            folder: "Workspace",
                            message: "worker-67-over-explicit-cap",
                            surface: "team",
                            report: false,
                        },
                        "explicit-high-start-67",
                    ),
                (e: unknown) =>
                    e instanceof PeerProtocolError &&
                    e.code === "RECEIPT_CAPACITY" &&
                    e.status === 429,
            );

            // Seed 2 more pending calls (total 34): non-stop send refuses at explicit 34, while stop keeps headroom.
            await appA.harness.commit(async (tx) => {
                const callsDoc = await tx.doc(PeerWorkerCallsDoc, lead);

                for (let i = 33; i <= 34; i += 1) {
                    callsDoc.items[`seeded-pending-call-${i}`] = {
                        op: "message",
                        surface: "team",
                        requesterId: ownerA.id,
                        linkId: link.linkId,
                        peerId: link.peerId,
                        operationKey: formatPeerOperationKey(
                            now - 5_000,
                            `seeded-pending-op-key-${String(i).padStart(4, "0")}`,
                        ),
                        intentHash: i.toString(16).padStart(64, "0"),
                        proxyAddress: "peerw:0000000000000001",
                        remoteSessionId: 1001,
                        status: "pending",
                        createdAt: now - 5_000,
                        updatedAt: now - 5_000,
                    };
                }
            }, context);

            await assert.rejects(
                () =>
                    explicitHigh.send(
                        lead,
                        {
                            to: started65.address,
                            message: "send-over-explicit-34",
                            surface: "team",
                            report: false,
                        },
                        "explicit-high-send-35",
                    ),
                (e: unknown) =>
                    e instanceof PeerProtocolError &&
                    e.code === "RECEIPT_CAPACITY" &&
                    e.status === 429,
            );

            const stopWithHeadroom = await explicitHigh.stop(
                lead,
                {
                    to: started65.address,
                    surface: "team",
                },
                "explicit-high-stop-35",
            );

            assert.equal(stopWithHeadroom.address, started65.address);
        } finally {
            await disposeBag(bag);
        }
    });

    test("A offline when B completes + A/B restarts recover durable once-only report; cursor gap + clock jumps/retention produce one truthful fallback report", async () => {
        const bag = makeBag();
        const clock = fakeClock();
        const journalClockB = fakeClock(clock.now());
        const dirA = join(root, "s3-restart-a");
        const dirB = join(root, "s3-restart-b");
        const runLatch = createLatch();
        let bRunStartedResolve: (() => void) | undefined;
        const bRunStarted = new Promise<void>((resolve) => {
            bRunStartedResolve = resolve;
        });

        bag.latches.push(runLatch);

        const driverA1 = makeToolDriverModel();
        const fauxB1 = fauxProvider({ tokensPerSecond: 2_000, models: [{ id: "faux-1" }] });

        fauxB1.setResponses(
            Array.from(
                { length: 40 },
                () => async (ctx: unknown, opts?: { signal?: AbortSignal }) => {
                    const messages = (ctx as { messages: readonly Record<string, unknown>[] })
                        .messages;
                    const last = messages.at(-1);
                    const text = typeof last?.content === "string" ? last.content : "";

                    if (text.includes("HOLD_UNTIL_A_OFFLINE")) {
                        bRunStartedResolve?.();
                        await waitLatchOrAbort(runLatch, opts?.signal);

                        return fauxAssistantMessage([fauxText("COMPLETED_WHILE_A_OFFLINE_777")]);
                    }

                    return fauxAssistantMessage([fauxText("FALLBACK_TRUTHFUL_ANSWER_888")]);
                },
            ),
        );

        try {
            let appA = await openDisposableApp(bag, dirA, driverA1.model.provider, {
                now: clock.now,
                peerDisplayName: "Home A",
                peerWorkerFollowOptions: { pollWaitMs: 300, backoffBaseMs: 25, holdMs: 50 },
            });
            let appB = await openDisposableApp(bag, dirB, fauxB1.provider, {
                now: clock.now,
                peerDisplayName: "Durable Box",
                peerFolderBindings: { Workspace: work },
                peerRunOutcomesOptions: {
                    retentionMs: 7 * 24 * 3_600_000,
                    maxPerLink: 3,
                    clock: journalClockB,
                },
            });

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            const sA1 = await startDisposableServer(bag, appA);
            const sB1 = await startDisposableServer(bag, appB);
            const link = await pairApps({ appA, baseA: sA1.base, appB, baseB: sB1.base }, "drive");
            const ownerA = ownerOf(appA);
            const lead = await createAttributedSession(appA, ownerA, "Restart Lead");

            // 1. Start worker on B (held by latch), then SHUT DOWN A completely while B is working!
            const started = await invokeToolTurn(appA, driverA1, ownerA, lead, {
                name: "team",
                arguments: {
                    action: "start",
                    on: "Durable Box",
                    folder: "Workspace",
                    title: "Offline Completed Worker",
                    request: ["m2"],
                    notes: "HOLD_UNTIL_A_OFFLINE",
                },
            });

            assert.equal(started.isError, false);
            const addr = extractWorkerAddress(started.text);
            const proxy = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                addr
            ]!;
            const bCid = proxy.remoteSessionId as unknown as ConversationId;

            await bRunStarted;

            // Shut down A completely (A is offline!)
            await appA.close();
            bag.apps = bag.apps.filter((a) => a !== appA);
            await new Promise<void>((resolve) => {
                sA1.server.closeAllConnections?.();
                sA1.server.close(() => resolve());
            });
            bag.servers = bag.servers.filter((s) => s !== sA1.server);

            // Now let B complete the run while A is completely offline, AND flush + restart B!
            runLatch.release();
            await until(() => !appB.isBusy(bCid), "B completed while A offline");
            await appB.peerRunOutcomes()!.flushPendingWrites();

            // Verify B durably stored the outcome AND test backward clock jump resilience on B.
            const beforeJump = await appB.harness.snapshot(PeerRunOutcomesDoc, context);

            assert.ok(beforeJump !== undefined);
            const savedMonotone = beforeJump.monotoneNowMs;

            assert.ok((beforeJump.links[link.linkId]?.items.length ?? 0) >= 1);

            // Restart B on the same port? Reopen B on a new port and update A's endpoint, OR restart B cleanly!
            const bPort = (sB1.server.address() as { port: number }).port;

            await appB.close();
            bag.apps = bag.apps.filter((a) => a !== appB);
            await new Promise<void>((resolve) => {
                sB1.server.closeAllConnections?.();
                sB1.server.close(() => resolve());
            });
            bag.servers = bag.servers.filter((s) => s !== sB1.server);

            // Jump B's journal clock BACKWARD by 1 hour before reopening B — monotone watermark must NOT go backward!
            journalClockB.set(savedMonotone - 3_600_000);
            const modelB2 = scriptedModel(() =>
                fauxAssistantMessage([fauxText("FALLBACK_TRUTHFUL_ANSWER_888")]),
            );

            appB = await openDisposableApp(bag, dirB, modelB2.provider, {
                now: clock.now,
                peerDisplayName: "Durable Box",
                peerFolderBindings: { Workspace: work },
                peerRunOutcomesOptions: {
                    retentionMs: 7 * 24 * 3_600_000,
                    maxPerLink: 3,
                    clock: journalClockB,
                },
            });
            const sB2 = createHttpServer(
                createHandler({
                    app: appB,
                    listen: { host: "127.0.0.1", port: bPort },
                    restart: () => {},
                }),
            );

            bag.servers.push(sB2);
            await new Promise<void>((resolve) => sB2.listen(bPort, "127.0.0.1", resolve));

            // Reopen A from persisted SQLite with a transport that drops the first `/peer/v1/events`
            // response (simulated mid-flight network drop) — A's durable follower must back off,
            // reconnect, and still deliver the durable completion report ONCE!
            const driverA2 = makeToolDriverModel();
            const dropOnce = createSwitchableTransport();
            let droppedEventPoll = false;

            dropOnce.setIntercept(async (req, next) => {
                if (!droppedEventPoll && req.path === "/peer/v1/events") {
                    droppedEventPoll = true;

                    throw new PeerProtocolError(
                        "TRANSPORT_ERROR",
                        503,
                        "Simulated dropped event poll response.",
                    );
                }

                return next.send(req);
            });

            appA = await openDisposableApp(bag, dirA, driverA2.model.provider, {
                now: clock.now,
                peerDisplayName: "Home A",
                peerTransport: dropOnce.transport,
                peerWorkerFollowOptions: { pollWaitMs: 300, backoffBaseMs: 25, holdMs: 50 },
            });

            // A must automatically recover from the dropped poll, pull the durable outcome from
            // restarted B, and deliver ONE report!
            await until(async () => {
                const texts = await allUserEntryTexts(appA, lead);

                return texts.some((t) => t.includes("COMPLETED_WHILE_A_OFFLINE_777"));
            }, "restarted A received durable completion report from restarted B");
            assert.equal(droppedEventPoll, true, "expected dropped-poll recovery path to execute");

            // Wait for follower to finish, then restart A ONE MORE TIME to prove durable delivery key prevents duplicates!
            await until(async () => {
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr
                ];

                return p?.followTaskId === undefined;
            }, "follower settled after offline recovery");

            await appA.close();
            bag.apps = bag.apps.filter((a) => a !== appA);

            const driverA3 = makeToolDriverModel();

            appA = await openDisposableApp(bag, dirA, driverA3.model.provider, {
                now: clock.now,
                peerDisplayName: "Home A",
                peerWorkerFollowOptions: { pollWaitMs: 300, backoffBaseMs: 25, holdMs: 50 },
            });
            const textsAfterSecondRestart = await allUserEntryTexts(appA, lead);
            const offlineReportCount = textsAfterSecondRestart.filter((t) =>
                t.includes("COMPLETED_WHILE_A_OFFLINE_777"),
            ).length;

            assert.equal(
                offlineReportCount,
                1,
                "durable delivery key must guarantee exactly ONE report across A restarts",
            );

            // 2. Cursor gap + forward clock jump (> 7 days) retention eviction -> ONE truthful state fallback report!
            // Advance B's journal clock forward, send a turn, let B finish, then jump B's journal clock forward
            // by 8 days so B evicts the outcome from its 7-day journal before A's follower polls!
            journalClockB.set(savedMonotone + 10_000);
            const staleCursor = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))
                ?.items[addr]?.followCursor;

            assert.ok(staleCursor !== undefined, "expected persisted followCursor on proxy");

            // Record a turn directly on B & advance clock > 7 days to evict the journal entry!
            const bSubmit = await appB.peerMutations.sendMessage(
                {
                    callerPeerId: appA.peerService()!.publicIdentity().id,
                    linkId: link.linkId,
                    role: "agent",
                    service: appB.peerService()!,
                    expectedServiceGeneration: appB.peerService()!.generation,
                    expectedPolicyGeneration: appB.peerService()!.policyGeneration,
                },
                {
                    op: "message",
                    sessionId: proxy.remoteSessionId,
                    operationKey: formatPeerOperationKey(clock.now(), "gap-turn-direct-001"),
                    payload: { text: "GAP_TURN", mode: "followUp" },
                },
            );

            await until(() => !appB.isBusy(bCid), "gap turn idle on B");
            await appB.peerRunOutcomes()!.flushPendingWrites();

            // Advance B's journal clock 8 days (> 7d retention!) and record 4 synthetic outcomes (> maxPerLink 3) so
            // `prunedThroughSeq` strictly advances past `staleCursor`!
            journalClockB.advance(8 * 24 * 3_600_000);
            const evCheck = await appB
                .peerRunOutcomes()!
                .readAgentEvents(
                    createPeerPrincipal(appB.peerService()!.getIncomingLink(link.linkId)!),
                    { cursor: staleCursor },
                );

            assert.equal(evCheck.reset, true, "8-day clock jump must trigger cursor gap reset");
            assert.equal(evCheck.events.length, 0, "expired 8-day entries must be pruned");

            // Arm A's follower with the stale pre-gap cursor & unsettled submissionId so A sees `reset: true`
            // and executes ONE truthful state fallback report!
            await appA.harness.commit(async (tx) => {
                const doc = await tx.doc(PeerWorkerProxiesDoc, lead);
                const p = doc.items[addr]!;

                p.followCursor = staleCursor;
                p.controlledSubmissionIds = [bSubmit.result.submissionId];
                p.controlledRunActive = true;
                p.followTaskId = Number(
                    await tx.createTask(
                        appA.peerWorkerFollowTask,
                        {
                            proxyAddress: p.address,
                            linkId: p.linkId,
                            peerId: p.peerId,
                            remoteSessionId: p.remoteSessionId,
                            sourceClass: p.sourceClass,
                            requesterId: p.requesterId,
                        },
                        {
                            ownership: { kind: "conversation" },
                            background: true,
                            conversationId: lead,
                        },
                    ),
                );
            }, context);

            await until(async () => {
                const texts = await allUserEntryTexts(appA, lead);

                return texts.some(
                    (t) => t.includes("cursor gap") && t.includes("FALLBACK_TRUTHFUL_ANSWER_888"),
                );
            }, "A delivered one truthful state fallback report after cursor gap");

            const gapTexts = await allUserEntryTexts(appA, lead);
            const gapReports = gapTexts.filter(
                (t) => t.includes("cursor gap") && t.includes("FALLBACK_TRUTHFUL_ANSWER_888"),
            );

            assert.equal(gapReports.length, 1, "expected exactly ONE truthful fallback report");
        } finally {
            await disposeBag(bag);
        }
    });

    test("retired/revoked link (401) and 24h offline cutoff each deliver ONE terminal failure report and end follower cleanly", async () => {
        const bag = makeBag();
        const clock = fakeClock();
        const net = createSwitchableTransport();
        const holdLatch = createLatch();
        let bStartedResolve: (() => void) | undefined;
        const bStarted = new Promise<void>((resolve) => {
            bStartedResolve = resolve;
        });

        bag.latches.push(holdLatch);

        const driverA = makeToolDriverModel();
        const fauxB = fauxProvider({ tokensPerSecond: 2_000, models: [{ id: "faux-1" }] });

        fauxB.setResponses(
            Array.from(
                { length: 20 },
                () => async (_ctx: unknown, opts?: { signal?: AbortSignal }) => {
                    bStartedResolve?.();
                    await waitLatchOrAbort(holdLatch, opts?.signal);

                    return fauxAssistantMessage([fauxText("HELD_DONE")]);
                },
            ),
        );

        try {
            const appA = await openDisposableApp(
                bag,
                join(root, "s3-term-a"),
                driverA.model.provider,
                {
                    now: clock.now,
                    peerDisplayName: "Home A",
                    peerTransport: net.transport,
                    peerWorkerFollowOptions: {
                        pollWaitMs: 120,
                        backoffBaseMs: 25,
                        backoffMaxMs: 60,
                        offlineCutoffMs: 200,
                        holdMs: 30,
                    },
                },
            );
            const appB = await openDisposableApp(bag, join(root, "s3-term-b"), fauxB.provider, {
                now: clock.now,
                peerDisplayName: "Revoke Box",
                peerFolderBindings: { Workspace: work },
            });

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            const { base: baseA } = await startDisposableServer(bag, appA);
            const { base: baseB } = await startDisposableServer(bag, appB);
            const link1 = await pairApps({ appA, baseA, appB, baseB }, "drive");
            const ownerA = ownerOf(appA);
            const lead = await createAttributedSession(appA, ownerA, "Terminal Lead");

            // 1. Revoke link on B (401): follower immediately delivers ONE terminal failure report and stops!
            const start1 = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: {
                    action: "start",
                    on: "Revoke Box",
                    folder: "Workspace",
                    title: "Revoked Worker",
                    request: ["m2"],
                    notes: "HOLD_ME_FOR_REVOKE",
                },
            });

            assert.equal(start1.isError, false);
            const addr1 = extractWorkerAddress(start1.text);

            await bStarted;
            await appB.revokeIncomingPeerLink(link1.linkId);
            holdLatch.release();

            await until(async () => {
                const texts = await allUserEntryTexts(appA, lead);

                return texts.some(
                    (t) =>
                        t.includes(addr1) &&
                        t.includes("can no longer be followed") &&
                        /401|revoked/i.test(t),
                );
            }, "lead received ONE terminal failure report on 401/revoke");

            await until(async () => {
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr1
                ];

                return p?.followTaskId === undefined;
            }, "revoked worker follower terminated");

            const revokeTexts = await allUserEntryTexts(appA, lead);

            assert.equal(
                revokeTexts.filter(
                    (t) => t.includes(addr1) && t.includes("can no longer be followed"),
                ).length,
                1,
            );

            // 2. 24h offline cutoff (shortened to 200ms in options): re-pair, start worker, go offline,
            //    advance clock past cutoff -> ONE terminal offline failure report and clean exit!
            const holdLatch2 = createLatch();

            bag.latches.push(holdLatch2);
            let bStarted2Resolve: (() => void) | undefined;
            const bStarted2 = new Promise<void>((resolve) => {
                bStarted2Resolve = resolve;
            });

            fauxB.setResponses(
                Array.from({ length: 20 }, () => async () => {
                    bStarted2Resolve?.();
                    await holdLatch2.promise;

                    return fauxAssistantMessage([fauxText("HELD_2")]);
                }),
            );

            // Unlink dead outgoing link on A first so machine name is unique.
            await appA.peerClient().unlink(link1.linkId);
            await pairApps({ appA, baseA, appB, baseB }, "drive");

            const start2 = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: {
                    action: "start",
                    on: "Revoke Box",
                    folder: "Workspace",
                    title: "Offline Worker",
                    request: ["m3"],
                    notes: "HOLD_ME_FOR_OFFLINE",
                },
            });

            assert.equal(start2.isError, false);
            const addr2 = extractWorkerAddress(start2.text);

            await bStarted2;
            net.setOffline(true);

            // Advance fake clock past offlineCutoffMs across a couple backoff retries.
            const ticker = setInterval(() => clock.advance(120), 40);

            try {
                await until(async () => {
                    const texts = await allUserEntryTexts(appA, lead);

                    return texts.some(
                        (t) =>
                            t.includes(addr2) &&
                            t.includes("can no longer be followed") &&
                            /24 hours/i.test(t),
                    );
                }, "lead received ONE terminal failure report after offline cutoff");
            } finally {
                clearInterval(ticker);
                holdLatch2.release();
            }

            await until(async () => {
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr2
                ];

                return p?.followTaskId === undefined;
            }, "offline worker follower terminated");

            const offlineTexts = await allUserEntryTexts(appA, lead);

            assert.equal(
                offlineTexts.filter(
                    (t) => t.includes(addr2) && t.includes("can no longer be followed"),
                ).length,
                1,
            );
        } finally {
            await disposeBag(bag);
        }
    });

    test("cross-machine spend adds attributed worker cost to A lead/team budget once (no negative refunds), enforces B link limits, and promptly stops exact controlled run on budget overrun", async () => {
        const bag = makeBag();
        const clock = fakeClock();
        const net = createSwitchableTransport();
        const round2Latch = createLatch();

        bag.latches.push(round2Latch);

        const driverA = makeToolDriverModel();
        const fauxB = fauxProvider({
            tokensPerSecond: 2_000,
            models: [{ id: "faux-1" }],
        });

        const nextCosts: number[] = [];

        fauxB.setResponses(
            Array.from(
                { length: 40 },
                () => async (ctx: unknown, opts?: { signal?: AbortSignal }) => {
                    const messages = (ctx as { messages: readonly Record<string, unknown>[] })
                        .messages;
                    const last = messages.at(-1);
                    const text = typeof last?.content === "string" ? last.content : "";

                    if (last?.role === "toolResult") {
                        await waitLatchOrAbort(round2Latch, opts?.signal);
                        nextCosts.push(0.01);

                        return fauxAssistantMessage([fauxText("SHOULD_BE_STOPPED_BY_BUDGET")]);
                    }

                    if (text.includes("EXPENSIVE_MULTI_ROUND")) {
                        // Round 1 costs $0.12 (crosses A lead's $0.10 budget mid-run while round 2 is held!).
                        nextCosts.push(0.12);

                        return fauxAssistantMessage(
                            [fauxToolCall("bash", { command: "echo expensive-step-1" })],
                            { stopReason: "toolUse" },
                        );
                    }

                    nextCosts.push(0.03);

                    return fauxAssistantMessage([fauxText("CHEAP_DONE")]);
                },
            ),
        );

        // Wrap fauxB's stream so real GenerationTask turns emit non-zero USD costs (faux's
        // built-in withUsageEstimate zeroes cost.total).
        const patchCost = (message: unknown, costUsd: number) => {
            if (
                message !== null &&
                typeof message === "object" &&
                "usage" in message &&
                message.usage !== null &&
                typeof message.usage === "object" &&
                "cost" in message.usage &&
                message.usage.cost !== null &&
                typeof message.usage.cost === "object"
            ) {
                (message.usage.cost as { total: number }).total = costUsd;
            }
        };

        const rawStream = fauxB.provider.stream;

        const billedStream: typeof rawStream = (model, ctx, opts) => {
            const inner = rawStream(model, ctx, opts);
            let appliedCost: number | undefined;

            const takeCost = () => {
                if (appliedCost === undefined) {
                    appliedCost = nextCosts.shift() ?? 0;
                }

                return appliedCost;
            };

            const wrapped = {
                [Symbol.asyncIterator]() {
                    const it = inner[Symbol.asyncIterator]();

                    return {
                        async next() {
                            const step = await it.next();

                            if (!step.done && step.value.type === "done") {
                                patchCost(step.value.message, takeCost());
                            }

                            return step;
                        },
                        return: it.return?.bind(it),
                        throw: it.throw?.bind(it),
                    };
                },
                async result() {
                    const msg = await inner.result();

                    patchCost(msg, takeCost());

                    return msg;
                },
            } as unknown as typeof inner;

            return wrapped;
        };

        const billedProviderB: typeof fauxB.provider = {
            ...fauxB.provider,
            stream: billedStream,
            streamSimple: billedStream,
        };

        try {
            const appA = await openDisposableApp(
                bag,
                join(root, "s3-budget-a"),
                driverA.model.provider,
                {
                    now: clock.now,
                    peerDisplayName: "Home A",
                    peerTransport: net.transport,
                    peerWorkerFollowOptions: { pollWaitMs: 300, backoffBaseMs: 25, holdMs: 50 },
                },
            );
            const appB = await openDisposableApp(bag, join(root, "s3-budget-b"), billedProviderB, {
                now: clock.now,
                peerDisplayName: "Budget Box",
                peerFolderBindings: { Workspace: work },
            });

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            const { base: baseA } = await startDisposableServer(bag, appA);
            const { base: baseB } = await startDisposableServer(bag, appB);

            // B sets its OWN signed ceiling: maxSpendUsd = $0.50, maxRunningSessions = 1.
            await pairApps({ appA, baseA, appB, baseB }, "drive", {
                maxSpendUsd: 0.5,
                maxRunningSessions: 1,
            });

            const ownerA = ownerOf(appA);
            const lead = await createAttributedSession(appA, ownerA, "Budget Lead");

            // Set A lead budget to $0.10.
            await appA.spend.setSessionBudget(ownerA, lead, 0.1);

            // 1. Cheap worker turn ($0.03): attributed ONCE to A lead's team budget!
            const start1 = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: {
                    action: "start",
                    on: "Budget Box",
                    folder: "Workspace",
                    title: "Budget Worker",
                    request: ["m2"],
                    notes: "CHEAP_TURN_1",
                },
            });

            assert.equal(start1.isError, false);
            const addr = extractWorkerAddress(start1.text);
            const proxy = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                addr
            ]!;
            const bCid = proxy.remoteSessionId as unknown as ConversationId;

            await until(
                () => appA.spend.budgetSpent(lead) >= 0.03,
                "A lead budgetSpent includes remote worker's $0.03",
            );
            await until(async () => {
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr
                ];

                return p?.followTaskId === undefined && !appA.isBusy(lead);
            }, "turn 1 follower and lead report settled");
            const spentAfterTurn1 = appA.spend.budgetSpent(lead);

            assert.ok(spentAfterTurn1 >= 0.03 && spentAfterTurn1 < 0.06);

            // Untrusted / lying lower spend report (0.00) MUST NOT reduce countedSpendUsd (no negative refund)!
            await appA.harness.commit(async (tx) => {
                const doc = await tx.doc(PeerWorkerProxiesDoc, lead);

                doc.items[addr]!.countedSpendUsd = 0;
            }, context);
            // Spend keeps monotonic watermark in memory even if tampered/reset to 0!
            assert.ok(
                appA.spend.budgetSpent(lead) >= spentAfterTurn1,
                "spend must NEVER decrease on lower/zero reported cost",
            );
            // Restore persisted proxy value to 0.03 for clean continuation.
            await appA.harness.commit(async (tx) => {
                const doc = await tx.doc(PeerWorkerProxiesDoc, lead);

                doc.items[addr]!.countedSpendUsd = 0.03;
            }, context);

            // 2. Mid-run budget overrun: send multi-round turn whose round 1 spends $0.12 (pushing
            //    total to $0.15 >= $0.10 lead budget!) while round 2 is held by `round2Latch`.
            //    A's follower MUST observe the live spend increase mid-run and PROMPTLY request
            //    exact-controlled-run Stop on B, aborting round 2 before `round2Latch` is released!
            const sendExpensive = await invokeToolTurn(appA, driverA, ownerA, lead, {
                name: "team",
                arguments: {
                    action: "send",
                    to: addr,
                    request: ["m3"],
                    notes: "EXPENSIVE_MULTI_ROUND",
                },
            });

            assert.equal(sendExpensive.isError, false);

            // Wait for A to detect budget overrun ($0.15 >= $0.10) mid-run and send exact-run Stop to B!
            // (May catch B during tool round 1 or during round 2 held by `round2Latch`.)
            await until(
                () =>
                    appA.spend.budgetSpent(lead) >= 0.1 &&
                    net.calls.some((c) => c.path.endsWith("/stop")),
                "A detected mid-run budget overrun and sent exact-controlled-run Stop to B",
            );
            assert.ok(
                appA.spend.heldBack(lead, ownerA.id) !== undefined,
                "A lead must now be held back by its $0.10 spend limit",
            );

            // Release latch and verify B stopped that exact run (never completed "SHOULD_BE_STOPPED_BY_BUDGET")!
            round2Latch.release();
            await until(() => !appB.isBusy(bCid), "over-budget worker stopped on B");
            const bConv = await appB.conversation(bCid);
            const bEntries = await bConv.entries({}, 100, undefined, context);
            const bRawText = JSON.stringify(bEntries.items);

            assert.equal(
                bRawText.includes("SHOULD_BE_STOPPED_BY_BUDGET"),
                false,
                "budget overrun Stop must abort run before round 2 answer is produced",
            );

            // Further remote starts/sends on A lead are refused while over budget!
            await assert.rejects(
                () =>
                    appA.peerAgentSessions.start(
                        lead,
                        {
                            on: "Budget Box",
                            folder: "Workspace",
                            message: "over-budget-start-must-fail",
                            surface: "team",
                        },
                        "over-budget-start-key",
                    ),
                (e: unknown) => e instanceof PeerProtocolError && e.code === "SPEND_LIMIT_EXCEEDED",
            );

            // 3. Raise A lead budget to $10.00 (above B's $0.50 ceiling!) -> verify B STILL enforces
            //    its own signed `maxRunningSessions = 1` & `maxSpendUsd = 0.50` ceiling at runtime!
            await appA.spend.setSessionBudget(ownerA, lead, 10);
            assert.equal(appA.spend.heldBack(lead, ownerA.id), undefined);
            const bLink = appB
                .peerService()!
                .listIncomingLinks()
                .find((l) => l.ceiling.maxSpendUsd === 0.5);

            assert.ok(bLink !== undefined, "B signed ceiling maxSpendUsd=$0.50 remains enforced");
            assert.equal(bLink.ceiling.maxRunningSessions, 1);

            // Hold a live run on B so 1/1 running session is occupied, then prove B rejects a 2nd start!
            const capLatch = createLatch();
            let capStartedResolve: (() => void) | undefined;
            const capStarted = new Promise<void>((resolve) => {
                capStartedResolve = resolve;
            });

            bag.latches.push(capLatch);
            fauxB.setResponses([
                async (_ctx: unknown, opts?: { signal?: AbortSignal }) => {
                    capStartedResolve?.();
                    await waitLatchOrAbort(capLatch, opts?.signal);
                    nextCosts.push(0.01);

                    return fauxAssistantMessage([fauxText("CAP_HELD_DONE")]);
                },
            ]);
            await appA.peerAgentSessions.send(
                lead,
                { to: addr, message: "OCCUPY_B_RUNNING_SLOT", surface: "team" },
                "occupy-slot-key",
            );
            await capStarted;
            await assert.rejects(
                () =>
                    appA.peerAgentSessions.start(
                        lead,
                        {
                            on: "Budget Box",
                            folder: "Workspace",
                            message: "exceed-b-running-sessions-cap",
                            surface: "team",
                        },
                        "exceed-b-cap-key",
                    ),
                (e: unknown) =>
                    e instanceof PeerProtocolError && e.code === "RUNNING_SESSION_LIMIT",
                "B must enforce its own signed maxRunningSessions=1 limit even when A raises its budget",
            );
            capLatch.release();
            await until(() => !appB.isBusy(bCid), "cap-held run idle on B");
        } finally {
            await disposeBag(bag);
        }
    });

    test("unchanged M3 pre-auth defaults (30/addr, 120/global): 4 concurrent workers multiplex polls, coalesce restart probe/descriptor/list, and respect 429/Retry-After", async () => {
        // 1. Assert production M3 pre-auth ingress limits are completely unchanged (zero route bypasses).
        assert.equal(DEFAULT_PEER_INGRESS_LIMITS.windowMs, 60_000);
        assert.equal(DEFAULT_PEER_INGRESS_LIMITS.maxPerAddress, 30);
        assert.equal(DEFAULT_PEER_INGRESS_LIMITS.maxGlobal, 120);
        assert.equal(DEFAULT_PEER_INGRESS_LIMITS.maxInFlight, 8);
        assert.equal(DEFAULT_PEER_INGRESS_LIMITS.maxInFlightPerAddress, 2);

        const bag = makeBag();
        const clock = fakeClock();
        const driverA = makeToolDriverModel();
        const workerLatches = new Map<string, Latch>();
        const workerStarted = new Map<string, () => void>();
        const workerStartedPromises = new Map<string, Promise<void>>();

        for (const tag of ["W1", "W2", "W3", "W4", "W5"]) {
            const latch = createLatch();

            bag.latches.push(latch);
            workerLatches.set(tag, latch);
            workerStartedPromises.set(
                tag,
                new Promise<void>((resolve) => {
                    workerStarted.set(tag, resolve);
                }),
            );
        }

        const modelB = scriptedModel(async (ctx, opts) => {
            const messages = (ctx as { messages: readonly Record<string, unknown>[] }).messages;
            const text = JSON.stringify(messages);

            for (const tag of ["W1", "W2", "W3", "W4", "W5"]) {
                if (text.includes(`MULTI_${tag}_START`)) {
                    workerStarted.get(tag)?.();
                    await waitLatchOrAbort(workerLatches.get(tag)!, opts?.signal);

                    return fauxAssistantMessage([fauxText(`MULTI_${tag}_RESULT_OK`)]);
                }
            }

            return fauxAssistantMessage([fauxText("MULTI_FALLBACK_OK")]);
        });
        const net = createSwitchableTransport();
        const dirA = join(root, "s3-mux-a");
        const dirB = join(root, "s3-mux-b");
        const dirC = join(root, "s3-mux-preauth-b");

        try {
            // Verify unchanged pre-auth 30/address cap on a separate disposable B (no bypass for unverified callers).
            const appPreauthB = await openDisposableApp(bag, dirC, modelB.provider, {
                now: clock.now,
                peerDisplayName: "Preauth Box",
                peerFolderBindings: { Workspace: work },
            });

            appPreauthB.enablePeers();
            const { base: basePreauthB } = await startDisposableServer(bag, appPreauthB);
            let sawPreauth429 = false;
            let preauthRetryAfter = "";

            for (let i = 0; i < 35; i += 1) {
                const res = await fetch(`${basePreauthB}/peer/v1/descriptor`);

                if (res.status === 429) {
                    sawPreauth429 = true;
                    preauthRetryAfter = res.headers.get("retry-after") ?? "";
                    assert.equal(
                        i,
                        30,
                        "31st pre-auth request from one address must hit 429 at unchanged 30/address cap",
                    );
                    break;
                }

                assert.equal(res.status, 200);
            }

            assert.equal(sawPreauth429, true);
            assert.equal(preauthRetryAfter, "60");

            // 2. Real two-app pair using UNCHANGED DEFAULT_PEER_INGRESS_LIMITS on B.
            let appA = await openDisposableApp(bag, dirA, driverA.model.provider, {
                now: clock.now,
                peerDisplayName: "Home A",
                peerTransport: net.transport,
                peerWorkerFollowOptions: { pollWaitMs: 300, backoffBaseMs: 25, holdMs: 40 },
            });
            const appB = await openDisposableApp(bag, dirB, modelB.provider, {
                now: clock.now,
                peerDisplayName: "Mux Box",
                peerFolderBindings: { Workspace: work },
            });

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            const { base: baseA } = await startDisposableServer(bag, appA);
            const { base: baseB } = await startDisposableServer(bag, appB);
            const { linkId } = await pairApps({ appA, baseA, appB, baseB }, "orchestrate", {
                maxRunningSessions: 6,
            });
            const ownerA = ownerOf(appA);
            const lead = await createAttributedSession(appA, ownerA, "Multi-Worker Lead");

            // Start 4 simultaneous remote workers on the SAME link while all 4 stay active on B.
            const workerAddrs: string[] = [];

            for (const tag of ["W1", "W2", "W3", "W4"]) {
                const started = await appA.peerAgentSessions.start(
                    lead,
                    {
                        on: "Mux Box",
                        folder: "Workspace",
                        title: `Worker ${tag}`,
                        message: `MULTI_${tag}_START`,
                        surface: "team",
                    },
                    `multi-${tag}`,
                );

                workerAddrs.push(started.address);
            }

            await Promise.all(
                ["W1", "W2", "W3", "W4"].map((tag) => workerStartedPromises.get(tag)!),
            );

            // Prove concurrent `listSessionsAsAgent` refreshes coalesce into ONE HTTP call on B!
            const listCallsBefore = net.calls.filter(
                (c) => c.path === "/peer/v1/sessions" && c.method === "GET",
            ).length;
            const [list1, list2, list3, list4] = await Promise.all([
                appA.peerClient().listSessionsAsAgent(linkId),
                appA.peerClient().listSessionsAsAgent(linkId),
                appA.peerClient().listSessionsAsAgent(linkId),
                appA.peerClient().listSessionsAsAgent(linkId),
            ]);

            assert.equal(list1.sessions.length, 4);
            assert.equal(list2.sessions.length, 4);
            assert.equal(list3.sessions.length, 4);
            assert.equal(list4.sessions.length, 4);
            const listCallsAfter = net.calls.filter(
                (c) => c.path === "/peer/v1/sessions" && c.method === "GET",
            ).length;

            assert.equal(
                listCallsAfter - listCallsBefore,
                1,
                "4 concurrent listSessionsAsAgent refreshes must coalesce into 1 HTTP request",
            );

            // Restart A while all 4 remote workers are still running -> 4 durable followers wake
            // simultaneously and MUST coalesce probe (1), descriptor (1), and long-poll!
            await appA.close();
            bag.apps = bag.apps.filter((candidate) => candidate !== appA);

            const callsBeforeRestart = net.calls.length;
            let concurrentEventPolls = 0;
            let maxConcurrentEventPolls = 0;
            let sawUnexpected429 = false;

            net.setIntercept(async (req, next) => {
                const isEventLongPoll =
                    req.path === "/peer/v1/events" && !req.query?.includes("waitMs=0");

                if (isEventLongPoll) {
                    concurrentEventPolls += 1;
                    maxConcurrentEventPolls = Math.max(
                        maxConcurrentEventPolls,
                        concurrentEventPolls,
                    );
                }

                try {
                    const res = await next.send(req);

                    if (res.status === 429) {
                        sawUnexpected429 = true;
                    }

                    return res;
                } finally {
                    if (isEventLongPoll) {
                        concurrentEventPolls -= 1;
                    }
                }
            });

            const driverA2 = makeToolDriverModel();

            appA = await openDisposableApp(bag, dirA, driverA2.model.provider, {
                now: clock.now,
                peerDisplayName: "Home A",
                peerTransport: net.transport,
                peerWorkerFollowOptions: { pollWaitMs: 300, backoffBaseMs: 25, holdMs: 40 },
            });
            appA.config.subagentModels = [ALLOWED_MODEL];

            await until(
                () => net.calls.slice(callsBeforeRestart).some((c) => c.path === "/peer/v1/events"),
                "4 restarted followers re-probed and opened multiplexed event poll",
            );

            const restartSlice = net.calls.slice(callsBeforeRestart);
            const restartProbes = restartSlice.filter((c) => c.path === "/peer/v1/probe").length;
            const restartDescriptors = restartSlice.filter(
                (c) => c.path === "/peer/v1/descriptor",
            ).length;

            assert.equal(
                restartProbes,
                1,
                `4 simultaneous restarting followers must coalesce into 1 probe (got ${restartProbes})`,
            );
            assert.equal(
                restartDescriptors,
                1,
                `4 simultaneous restarting followers must coalesce into 1 descriptor fetch (got ${restartDescriptors})`,
            );
            assert.equal(
                maxConcurrentEventPolls,
                1,
                `4 concurrent followers must multiplex onto at most 1 long-poll per link (got ${maxConcurrentEventPolls})`,
            );

            // Release all 4 workers concurrently -> all 4 reports deliver ONCE under unchanged 30/addr defaults!
            for (const tag of ["W1", "W2", "W3", "W4"]) {
                workerLatches.get(tag)!.release();
            }

            await until(async () => {
                const texts = await allUserEntryTexts(appA, lead);

                return ["W1", "W2", "W3", "W4"].every((tag) =>
                    texts.some((t) => t.includes(`MULTI_${tag}_RESULT_OK`)),
                );
            }, "all 4 multiplexed worker reports delivered under unchanged 30/addr defaults");

            await until(async () => {
                const doc = await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context);

                return (
                    workerAddrs.every((addr) => doc?.items[addr]?.followTaskId === undefined) &&
                    !appA.isBusy(lead)
                );
            }, "all 4 worker followers settled");

            assert.equal(
                sawUnexpected429,
                false,
                "4 concurrent workers + restart must progress cleanly with zero 429s under unchanged 30/addr cap",
            );

            const finalTexts = await allUserEntryTexts(appA, lead);

            for (const tag of ["W1", "W2", "W3", "W4"]) {
                assert.equal(
                    finalTexts.filter((t) => t.includes(`MULTI_${tag}_RESULT_OK`)).length,
                    1,
                    `worker ${tag} report must be delivered exactly once`,
                );
            }

            // 3. Verify 429 + Retry-After backoff, per-link cooldown (zero extra network calls during
            //    Retry-After window), and clean recovery once the window passes.
            let injectNextEvent429 = true;
            let eventCallsAfter429 = 0;
            let injected429At = 0;
            let firstCallAfter429At = 0;

            net.setIntercept(async (req, next) => {
                if (req.path === "/peer/v1/events" && injectNextEvent429) {
                    injectNextEvent429 = false;
                    injected429At = clock.now();

                    return {
                        status: 429,
                        headers: {
                            "content-type": "application/json",
                            "retry-after": "1",
                        },
                        rawBody: Buffer.from(
                            JSON.stringify({ error: "Too many peer requests." }),
                            "utf8",
                        ),
                    };
                }

                if (req.path === "/peer/v1/events" && injected429At > 0) {
                    eventCallsAfter429 += 1;

                    if (firstCallAfter429At === 0) {
                        firstCallAfter429At = clock.now();
                    }
                }

                return next.send(req);
            });

            const w5 = await appA.peerAgentSessions.start(
                lead,
                {
                    on: "Mux Box",
                    folder: "Workspace",
                    title: "Worker W5",
                    message: "MULTI_W5_START",
                    surface: "team",
                },
                "multi-W5",
            );

            await workerStartedPromises.get("W5")!;
            await until(() => injected429At > 0, "429 Retry-After injected on follower poll");

            // While within the Retry-After cooldown, another agent call on the SAME link MUST fail
            // locally with RATE_LIMITED + retryAfterMs WITHOUT sending a single packet to B!
            const netCallsDuringCooldownBefore = net.calls.length;

            await assert.rejects(
                () => appA.peerClient().listSessionsAsAgent(linkId),
                (e: unknown) =>
                    e instanceof PeerProtocolError &&
                    e.code === "RATE_LIMITED" &&
                    e.status === 429 &&
                    (e.retryAfterMs ?? 0) > 0,
            );
            assert.equal(
                net.calls.length,
                netCallsDuringCooldownBefore,
                "429 Retry-After cooldown must block further calls locally without hammering B",
            );

            // Release W5 while follower is backing off; once Retry-After (1s) elapses, follower
            // resumes cleanly and delivers W5's report ONCE without any false terminal failure!
            workerLatches.get("W5")!.release();
            await until(async () => {
                const texts = await allUserEntryTexts(appA, lead);

                return texts.some((t) => t.includes("MULTI_W5_RESULT_OK"));
            }, "W5 report delivered after respecting 429 Retry-After");

            assert.ok(
                firstCallAfter429At - injected429At >= 900,
                `follower must honor Retry-After: 1s (resumed after ${firstCallAfter429At - injected429At}ms)`,
            );
            assert.ok(eventCallsAfter429 >= 1);

            const w5Texts = await allUserEntryTexts(appA, lead);

            assert.equal(
                w5Texts.filter((t) => t.includes("MULTI_W5_RESULT_OK")).length,
                1,
                "W5 report delivered exactly once",
            );
            assert.equal(
                w5Texts.some((t) => t.includes("can no longer be followed")),
                false,
                "429 must never emit a spurious terminal revocation/offline failure report",
            );
            const w5Proxy = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))
                ?.items[w5.address];

            assert.equal(w5Proxy?.followTerminalError, undefined);
        } finally {
            net.setIntercept(undefined);
            await disposeBag(bag);
        }
    });

    test("delayed transactional admission (Team & PiP): switch-off, revoke, source removal, requester/ownership/turns/budget/generation changes, safe terminal status, and ambiguous pre/post-commit retries", async () => {
        // 0. Terminal failure formatter MUST ONLY emit locally constructed non-sensitive status,
        //    never echoing peer-provided body or title text even if present on a tampered object.
        const tamperedTerminal = formatPeerWorkerReport(
            {
                deliveryKey: "k-terminal-safe",
                kind: "terminal_failure",
                dataClass: "local_terminal_status",
                terminalReason: "link_revoked",
                machine: "Peer B",
                proxyAddress: "peerw:1234567890abcdef",
                at: Date.now(),
                title: "UNTRUSTED_PEER_TITLE_SHOULD_NEVER_APPEAR",
                body: "UNTRUSTED_PEER_BODY_SECRET_SHOULD_NEVER_APPEAR",
            } as unknown as Parameters<typeof formatPeerWorkerReport>[0],
            "linked_session",
        );

        assert.equal(tamperedTerminal.includes("UNTRUSTED_PEER_TITLE_SHOULD_NEVER_APPEAR"), false);
        assert.equal(
            tamperedTerminal.includes("UNTRUSTED_PEER_BODY_SECRET_SHOULD_NEVER_APPEAR"),
            false,
        );
        assert.match(tamperedTerminal, /rejected this link \(401\/revoked or expired\)/);

        const bag = makeBag();
        const clock = fakeClock();
        const driverA = makeToolDriverModel();
        const termHoldLatch = createLatch();

        bag.latches.push(termHoldLatch);
        const modelB = scriptedModel(async (ctx, opts) => {
            const messages = (ctx as { messages: readonly Record<string, unknown>[] }).messages;
            const raw = JSON.stringify(messages);

            if (raw.includes("SECRET_TAG:TEAM_TERM_SWOFF")) {
                await waitLatchOrAbort(termHoldLatch, opts?.signal);
            }

            const match = /SECRET_TAG:([A-Z0-9_]+)/.exec(raw);
            const tag = match?.[1] ?? "DEFAULT";

            return fauxAssistantMessage([fauxText(`REPORT_SECRET_${tag}`)]);
        });
        const net = createSwitchableTransport();

        let beforeHook: ((info: PeerReportDeliveryHookInfo) => Promise<void> | void) | undefined;
        let afterHook: ((info: PeerReportDeliveryHookInfo) => Promise<void> | void) | undefined;

        try {
            const appA = await openDisposableApp(
                bag,
                join(root, "s3-delayed-tx-a"),
                driverA.model.provider,
                {
                    now: clock.now,
                    peerDisplayName: "Home A",
                    peerTransport: net.transport,
                    peerWorkerFollowOptions: {
                        pollWaitMs: 250,
                        backoffBaseMs: 25,
                        holdMs: 35,
                        beforeDeliverCommit: (info) => beforeHook?.(info),
                        afterDeliverCommit: (info) => afterHook?.(info),
                    },
                },
            );
            const appB = await openDisposableApp(
                bag,
                join(root, "s3-delayed-tx-b"),
                modelB.provider,
                {
                    now: clock.now,
                    peerDisplayName: "Guard Box",
                    peerFolderBindings: { Workspace: work },
                },
            );

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            const { base: baseA } = await startDisposableServer(bag, appA);
            const { base: baseB } = await startDisposableServer(bag, appB);
            const { linkId } = await pairApps({ appA, baseA, appB, baseB }, "orchestrate", {
                maxRunningSessions: 8,
            });
            const ownerA = ownerOf(appA);
            const guestA = appA.config.addUser("Guest Carol", "guest").user;
            const lead = await createAttributedSession(appA, ownerA, "Tx Guard Lead");

            const armPause = () => {
                const latch = createLatch();

                bag.latches.push(latch);
                let hitResolve: ((info: PeerReportDeliveryHookInfo) => void) | undefined;
                const hit = new Promise<PeerReportDeliveryHookInfo>((resolve) => {
                    hitResolve = resolve;
                });

                beforeHook = async (info) => {
                    beforeHook = undefined;
                    hitResolve?.(info);
                    await latch.promise;
                };

                return { latch, hit };
            };

            const assertNoLeakAndSettled = async (
                cid: ConversationId,
                proxyAddr: string,
                secret: string,
                label: string,
            ) => {
                await until(async () => {
                    const doc = await appA.harness.snapshot(PeerWorkerProxiesDoc, cid, context);

                    return doc?.items[proxyAddr]?.followTaskId === undefined;
                }, `${label}: follower ended`);
                const entries = await allUserEntryTexts(appA, cid);

                assert.equal(
                    entries.some((t) => t.includes(secret)),
                    false,
                    `${label}: secret must not enter transcript`,
                );
                assert.equal(
                    driverA.seenUserTexts().some((t) => t.includes(secret)),
                    false,
                    `${label}: secret must never reach model input`,
                );
            };

            // 1. Team delayed admission + agentsEnabled switch-off -> zero leak, zero model input, zero paid turn.
            {
                const pause = armPause();
                const started = await appA.peerAgentSessions.start(
                    lead,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "Switch Off Worker",
                        message: "SECRET_TAG:TEAM_SWITCH_OFF",
                        surface: "team",
                    },
                    "tx-team-switch-off",
                );

                await pause.hit;
                appA.peerService()!.setOutgoingAgentsEnabled(linkId, false);
                pause.latch.release();
                await assertNoLeakAndSettled(
                    lead,
                    started.address,
                    "REPORT_SECRET_TEAM_SWITCH_OFF",
                    "team switch-off during delayed admission",
                );
                appA.peerService()!.setOutgoingAgentsEnabled(linkId, true);
            }

            // 2. Team delayed admission + requester change (guest takes over lead attribution) -> denied!
            {
                const leadReq = await createAttributedSession(
                    appA,
                    ownerA,
                    "Requester Change Lead",
                );
                const pause = armPause();
                const started = await appA.peerAgentSessions.start(
                    leadReq,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "Req Change Worker",
                        message: "SECRET_TAG:TEAM_REQ_CHANGE",
                        surface: "team",
                    },
                    "tx-team-req-change",
                );

                await pause.hit;
                reqSeq += 1;
                const { submissionId } = await appA.commands.submit(leadReq, guestA, {
                    text: "guest takes over lead",
                    requestId: `guest-takeover-${reqSeq}`,
                });

                await (await appA.harness.submission(submissionId, context))!.wait(context);
                await until(() => !appA.isBusy(leadReq), "guest turn settled");
                pause.latch.release();
                await assertNoLeakAndSettled(
                    leadReq,
                    started.address,
                    "REPORT_SECRET_TEAM_REQ_CHANGE",
                    "team guest requester takeover during delayed admission",
                );
            }

            // 3. Team delayed admission + proxy ownership removed in PeerWorkerProxiesDoc -> denied!
            {
                const pause = armPause();
                const started = await appA.peerAgentSessions.start(
                    lead,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "Ownership Loss Worker",
                        message: "SECRET_TAG:TEAM_OWNER_LOSS",
                        surface: "team",
                    },
                    "tx-team-owner-loss",
                );

                await pause.hit;
                await appA.harness.commit(async (tx) => {
                    const doc = await tx.doc(PeerWorkerProxiesDoc, lead);

                    delete doc.items[started.address];
                }, context);
                pause.latch.release();
                await assertNoLeakAndSettled(
                    lead,
                    started.address,
                    "REPORT_SECRET_TEAM_OWNER_LOSS",
                    "team ownership loss during delayed admission",
                );
            }

            // 4. Team delayed admission + source removal -> denied, zero leak!
            {
                const leadRemoved = await createAttributedSession(appA, ownerA, "Removed Lead");
                const pause = armPause();
                const started = await appA.peerAgentSessions.start(
                    leadRemoved,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "Source Removed Worker",
                        message: "SECRET_TAG:TEAM_SOURCE_REMOVED",
                        surface: "team",
                    },
                    "tx-team-source-removed",
                );

                await pause.hit;
                await appA.commands.updateSession(leadRemoved, ownerA, { archived: true });
                const removedOutcomes = await appA.sessionCleanup.remove(ownerA.id, [
                    Number(leadRemoved),
                ]);

                assert.equal(
                    removedOutcomes[0]?.done,
                    true,
                    `expected leadRemoved cleanup done: ${JSON.stringify(removedOutcomes)}`,
                );
                assert.equal(appA.peerSessionSubject(leadRemoved).removed, true);
                pause.latch.release();
                await until(async () => {
                    const doc = await appA.harness.snapshot(
                        PeerWorkerProxiesDoc,
                        leadRemoved,
                        context,
                    );

                    return doc?.items[started.address]?.followTaskId === undefined;
                }, "removed source follower ended");
                assert.equal(
                    driverA
                        .seenUserTexts()
                        .some((t) => t.includes("REPORT_SECRET_TEAM_SOURCE_REMOVED")),
                    false,
                    "removed source must never start a paid turn or leak text to model",
                );
            }

            // 5. Team delayed admission + Take Turns driver switched to guest -> held (zero paid turn),
            //    then delivers ONCE when driver returns to owner (no lost authorized report!).
            {
                const pause = armPause();
                const started = await appA.peerAgentSessions.start(
                    lead,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "Turns Hold Worker",
                        message: "SECRET_TAG:TEAM_TURNS_HOLD",
                        surface: "team",
                    },
                    "tx-team-turns-hold",
                );

                await pause.hit;
                await appA.harness.commit(async (tx) => {
                    const turns = await tx.doc(TurnsDoc, lead);

                    turns.on = true;
                    turns.driver = guestA.id;
                }, context);
                pause.latch.release();
                await new Promise((r) => setTimeout(r, 120));
                assert.equal(
                    (await allUserEntryTexts(appA, lead)).some((t) =>
                        t.includes("REPORT_SECRET_TEAM_TURNS_HOLD"),
                    ),
                    false,
                    "report must hold while guest drives under Take Turns",
                );
                await appA.harness.commit(async (tx) => {
                    const turns = await tx.doc(TurnsDoc, lead);

                    turns.on = false;
                    delete turns.driver;
                }, context);
                await until(
                    async () =>
                        (await allUserEntryTexts(appA, lead)).some((t) =>
                            t.includes("REPORT_SECRET_TEAM_TURNS_HOLD"),
                        ),
                    "held authorized report delivers once Take Turns releases",
                );
                await until(async () => {
                    const doc = await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context);

                    return (
                        doc?.items[started.address]?.followTaskId === undefined &&
                        !appA.isBusy(lead)
                    );
                }, "turns-held worker settled");
                assert.equal(
                    (await allUserEntryTexts(appA, lead)).filter((t) =>
                        t.includes("REPORT_SECRET_TEAM_TURNS_HOLD"),
                    ).length,
                    1,
                );
            }

            // 6. Team delayed admission + target linkPolicyGeneration bump (still authorized) ->
            //    rolls back stale tx and retries cleanly under fresh authority, delivering ONCE!
            {
                const pause = armPause();
                const started = await appA.peerAgentSessions.start(
                    lead,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "Gen Bump Worker",
                        message: "SECRET_TAG:TEAM_GEN_BUMP",
                        surface: "team",
                    },
                    "tx-team-gen-bump",
                );

                await pause.hit;
                // Toggle off & back on to bump linkPolicyGeneration while staying authorized!
                appA.peerService()!.setOutgoingAgentsEnabled(linkId, false);
                appA.peerService()!.setOutgoingAgentsEnabled(linkId, true);
                pause.latch.release();
                await until(
                    async () =>
                        (await allUserEntryTexts(appA, lead)).some((t) =>
                            t.includes("REPORT_SECRET_TEAM_GEN_BUMP"),
                        ),
                    "generation-bumped still-authorized report retries cleanly and delivers",
                );
                await until(async () => {
                    const doc = await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context);

                    return (
                        doc?.items[started.address]?.followTaskId === undefined &&
                        !appA.isBusy(lead)
                    );
                }, "gen-bump worker settled");
                assert.equal(
                    (await allUserEntryTexts(appA, lead)).filter((t) =>
                        t.includes("REPORT_SECRET_TEAM_GEN_BUMP"),
                    ).length,
                    1,
                );
            }

            // 7. Team ambiguous pre-commit AND post-commit retries:
            //    - Pre-commit transient throw -> retried and NOT lost!
            //    - Post-commit throw (after SQLite admitted + recorded deliveryKey) + switch-off ->
            //      retried cleanly via durable submissionByRequest + deliveredReportKeys (EXACTLY ONCE)!
            {
                let threwBefore = false;
                let threwAfter = false;

                beforeHook = () => {
                    if (!threwBefore) {
                        threwBefore = true;

                        throw new Error("Simulated transient pre-commit failure");
                    }
                };

                afterHook = () => {
                    if (!threwAfter) {
                        threwAfter = true;
                        appA.peerService()!.setOutgoingAgentsEnabled(linkId, false);

                        throw new Error("Simulated ambiguous post-commit crash");
                    }
                };

                const started = await appA.peerAgentSessions.start(
                    lead,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "Team Ambiguous Retry Worker",
                        message: "SECRET_TAG:TEAM_AMBIGUOUS_RETRY",
                        surface: "team",
                    },
                    "tx-team-ambiguous-retry",
                );

                await until(async () => {
                    const doc = await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context);

                    return (
                        threwBefore &&
                        threwAfter &&
                        doc?.items[started.address]?.followTaskId === undefined &&
                        !appA.isBusy(lead)
                    );
                }, "team ambiguous pre/post-commit retry settled once-only");

                beforeHook = undefined;
                afterHook = undefined;
                appA.peerService()!.setOutgoingAgentsEnabled(linkId, true);

                const texts = await allUserEntryTexts(appA, lead);

                assert.equal(
                    texts.filter((t) => t.includes("REPORT_SECRET_TEAM_AMBIGUOUS_RETRY")).length,
                    1,
                    "ambiguous pre- and post-commit retry on Team must deliver exactly once",
                );
            }

            // 8. PiP delayed admission: switch-off blocks write/turn; over-budget writes NOTE_ENTRY
            //    only (no paid turn); ambiguous pre/post-commit retries deliver EXACTLY ONCE!
            {
                const pipId = await appA.pip.ensure(ownerA);

                await appA.commands.configure(pipId, ownerA, {
                    model: { provider: "faux", modelId: "faux-1" },
                });

                // 8a. PiP switch-off during delayed admission -> zero transcript write, zero model input!
                const pipPause = armPause();
                const pipSwOff = await appA.peerAgentSessions.start(
                    pipId,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "PiP Switch Off",
                        message: "SECRET_TAG:PIP_SWITCH_OFF",
                        report: true,
                        surface: "pip",
                    },
                    "tx-pip-switch-off",
                );

                await pipPause.hit;
                appA.peerService()!.setOutgoingAgentsEnabled(linkId, false);
                pipPause.latch.release();
                await assertNoLeakAndSettled(
                    pipId,
                    pipSwOff.address,
                    "REPORT_SECRET_PIP_SWITCH_OFF",
                    "PiP switch-off during delayed admission",
                );
                appA.peerService()!.setOutgoingAgentsEnabled(linkId, true);

                // 8b. PiP ambiguous pre-commit + post-commit retry -> exactly once!
                let pipThrewBefore = false;
                let pipThrewAfter = false;

                beforeHook = () => {
                    if (!pipThrewBefore) {
                        pipThrewBefore = true;

                        throw new Error("Simulated PiP pre-commit transient error");
                    }
                };

                afterHook = () => {
                    if (!pipThrewAfter) {
                        pipThrewAfter = true;
                        appA.peerService()!.setOutgoingAgentsEnabled(linkId, false);

                        throw new Error("Simulated PiP post-commit ambiguous crash");
                    }
                };

                const pipRetry = await appA.peerAgentSessions.start(
                    pipId,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "PiP Retry Worker",
                        message: "SECRET_TAG:PIP_AMBIGUOUS_RETRY",
                        report: true,
                        surface: "pip",
                    },
                    "tx-pip-ambiguous-retry",
                );

                await until(async () => {
                    const doc = await appA.harness.snapshot(PeerWorkerProxiesDoc, pipId, context);

                    return (
                        pipThrewBefore &&
                        pipThrewAfter &&
                        doc?.items[pipRetry.address]?.followTaskId === undefined &&
                        !appA.isBusy(pipId)
                    );
                }, "PiP ambiguous pre/post-commit retry settled once-only");

                beforeHook = undefined;
                afterHook = undefined;
                appA.peerService()!.setOutgoingAgentsEnabled(linkId, true);

                const pipTexts = await allUserEntryTexts(appA, pipId);

                assert.equal(
                    pipTexts.filter((t) => t.includes("REPORT_SECRET_PIP_AMBIGUOUS_RETRY")).length,
                    1,
                    "ambiguous pre- and post-commit retry on PiP must deliver exactly once",
                );

                // 8c. PiP budget exceeded during delayed admission -> writes NOTE_ENTRY, NEVER starts paid turn!
                const pipBudgetPause = armPause();
                const pipModelInputsBefore = driverA.seenUserTexts().length;
                const pipBudget = await appA.peerAgentSessions.start(
                    pipId,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "PiP Budget Note",
                        message: "SECRET_TAG:PIP_BUDGET_NOTE",
                        report: true,
                        surface: "pip",
                    },
                    "tx-pip-budget-note",
                );

                await pipBudgetPause.hit;
                await appA.harness.commit(async (tx) => {
                    const doc = await tx.doc(PeerWorkerProxiesDoc, pipId);

                    doc.items[pipBudget.address]!.countedSpendUsd = 0.05;
                }, context);
                await appA.spend.setSessionBudget(ownerA, pipId, 0.01);
                assert.notEqual(
                    appA.spend.heldBack(pipId, ownerA.id),
                    undefined,
                    "PiP must be over budget before release",
                );
                pipBudgetPause.latch.release();
                await until(async () => {
                    const doc = await appA.harness.snapshot(PeerWorkerProxiesDoc, pipId, context);

                    return doc?.items[pipBudget.address]?.followTaskId === undefined;
                }, "PiP over-budget note delivery settled");
                const pipConv = await appA.conversation(pipId);
                const pipEntries = (await pipConv.entries({}, 200, undefined, context)).items;
                const noteEntry = pipEntries.find(
                    (e) =>
                        e.kind === "pocket.note" &&
                        JSON.stringify(e.data).includes("REPORT_SECRET_PIP_BUDGET_NOTE"),
                );

                assert.ok(
                    noteEntry !== undefined,
                    "PiP over-budget report must land as pocket.note",
                );
                assert.equal(
                    driverA.seenUserTexts().length,
                    pipModelInputsBefore,
                    "PiP over-budget report must NEVER start a paid model turn",
                );
            }

            // 9. Team delayed admission + budget exceeded -> held (zero paid turn), then delivers ONCE
            //    after budget is raised!
            {
                const pause = armPause();
                const modelCountBefore = driverA.seenUserTexts().length;
                const started = await appA.peerAgentSessions.start(
                    lead,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "Budget Hold Worker",
                        message: "SECRET_TAG:TEAM_BUDGET_HOLD",
                        surface: "team",
                    },
                    "tx-team-budget-hold",
                );

                await pause.hit;
                await appA.harness.commit(async (tx) => {
                    const doc = await tx.doc(PeerWorkerProxiesDoc, lead);

                    doc.items[started.address]!.countedSpendUsd = 0.05;
                }, context);
                await appA.spend.setSessionBudget(ownerA, lead, 0.01);
                assert.notEqual(
                    appA.spend.heldBack(lead, ownerA.id),
                    undefined,
                    "lead must be over budget before release",
                );
                pause.latch.release();
                await new Promise((r) => setTimeout(r, 120));
                assert.equal(
                    driverA.seenUserTexts().length,
                    modelCountBefore,
                    "over-budget team report must NEVER start a paid model turn",
                );
                assert.equal(
                    (await allUserEntryTexts(appA, lead)).some((t) =>
                        t.includes("REPORT_SECRET_TEAM_BUDGET_HOLD"),
                    ),
                    false,
                );
                await appA.spend.setSessionBudget(ownerA, lead, null);
                await until(
                    async () =>
                        (await allUserEntryTexts(appA, lead)).some((t) =>
                            t.includes("REPORT_SECRET_TEAM_BUDGET_HOLD"),
                        ),
                    "budget-held authorized report delivers once budget is lifted",
                );
                await until(async () => {
                    const doc = await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context);

                    return (
                        doc?.items[started.address]?.followTaskId === undefined &&
                        !appA.isBusy(lead)
                    );
                }, "budget-held worker settled");
                assert.equal(
                    (await allUserEntryTexts(appA, lead)).filter((t) =>
                        t.includes("REPORT_SECRET_TEAM_BUDGET_HOLD"),
                    ).length,
                    1,
                );
            }

            // 10. Team delayed admission of a terminal_failure report while link still exists locally
            //     and agentsEnabled is switched OFF before commit -> denied cleanly, zero paid turn!
            {
                const modelCountBefore = driverA.seenUserTexts().length;
                let force401Once = true;

                net.setIntercept(async (req, next) => {
                    if (req.path === "/peer/v1/events" && force401Once) {
                        force401Once = false;

                        return {
                            status: 401,
                            headers: { "content-type": "application/json" },
                            rawBody: Buffer.from(
                                JSON.stringify({ error: "Unauthorized peer request." }),
                                "utf8",
                            ),
                        };
                    }

                    return next.send(req);
                });

                const pause = armPause();
                const started = await appA.peerAgentSessions.start(
                    lead,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "Terminal Switch Off Worker",
                        message: "SECRET_TAG:TEAM_TERM_SWOFF",
                        surface: "team",
                    },
                    "tx-team-term-swoff",
                );

                const info = await pause.hit;

                assert.equal(
                    info.kind,
                    "terminal_failure",
                    "expected 401 to produce terminal_failure report while B run is held",
                );
                appA.peerService()!.setOutgoingAgentsEnabled(linkId, false);
                pause.latch.release();
                net.setIntercept(undefined);
                await assertNoLeakAndSettled(
                    lead,
                    started.address,
                    "rejected this link (401/revoked or expired)",
                    "team terminal_failure switch-off during delayed admission",
                );
                assert.equal(
                    driverA.seenUserTexts().length,
                    modelCountBefore,
                    "terminal_failure switch-off at tx boundary must not start a paid turn",
                );
                termHoldLatch.release();
                appA.peerService()!.setOutgoingAgentsEnabled(linkId, true);
            }

            // 11. Team delayed admission + link revoke -> zero leak, zero model input, zero paid turn!
            {
                const pause = armPause();
                const started = await appA.peerAgentSessions.start(
                    lead,
                    {
                        on: "Guard Box",
                        folder: "Workspace",
                        title: "Revoke Worker",
                        message: "SECRET_TAG:TEAM_LINK_REVOKE",
                        surface: "team",
                    },
                    "tx-team-link-revoke",
                );

                await pause.hit;
                appA.peerService()!.revokeOutgoingLink(linkId);
                pause.latch.release();
                await assertNoLeakAndSettled(
                    lead,
                    started.address,
                    "REPORT_SECRET_TEAM_LINK_REVOKE",
                    "team link revoke during delayed admission",
                );
            }
        } finally {
            beforeHook = undefined;
            afterHook = undefined;
            await disposeBag(bag);
        }
    });

    test("run-outcomes sessionSpend delivers current updates for >=101 workers without starving later active workers", async () => {
        const bag = makeBag();
        const holdLatch = createLatch();

        try {
            const clock = fakeClock(1_770_500_000_000);
            const runStarted = createLatch();
            const baseModelB = scriptedModel(() => fauxAssistantMessage([fauxText("done")]));

            const wrapStream = (orig: (...args: unknown[]) => unknown) => {
                return (...args: unknown[]) => {
                    const opts = args[2] as { signal?: AbortSignal } | undefined;
                    const signal = opts?.signal;

                    runStarted.release();

                    let rawPromise:
                        | Promise<
                              AsyncIterable<Record<string, unknown>> & {
                                  result: () => Promise<Record<string, unknown>>;
                              }
                          >
                        | undefined;

                    const getRaw = () => {
                        if (rawPromise === undefined) {
                            rawPromise = (async () => {
                                await waitLatchOrAbort(holdLatch, signal);

                                if (signal?.aborted) {
                                    throw signal.reason ?? new Error("aborted");
                                }

                                return orig(...args) as AsyncIterable<Record<string, unknown>> & {
                                    result: () => Promise<Record<string, unknown>>;
                                };
                            })();
                        }

                        return rawPromise;
                    };

                    return {
                        async *[Symbol.asyncIterator]() {
                            const raw = await getRaw();

                            for await (const ev of raw) {
                                yield ev;
                            }
                        },
                        async result() {
                            const raw = await getRaw();

                            return raw.result();
                        },
                    };
                };
            };

            const controllableB = {
                ...baseModelB.provider,
                stream: wrapStream(
                    baseModelB.provider.stream as unknown as (...args: unknown[]) => unknown,
                ),
                streamSimple: wrapStream(
                    baseModelB.provider.streamSimple as unknown as (...args: unknown[]) => unknown,
                ),
            };

            const modelA = scriptedModel(() => fauxAssistantMessage([fauxText("ok")]));
            const appA = await openDisposableApp(
                bag,
                join(root, "s3-spend101-a"),
                modelA.provider,
                {
                    now: () => clock.now(),
                },
            );
            const appB = await openDisposableApp(
                bag,
                join(root, "s3-spend101-b"),
                controllableB as unknown as ReturnType<typeof scriptedModel>["provider"],
                {
                    now: () => clock.now(),
                    peerDisplayName: "Scale Box",
                },
            );
            const { base: baseA } = await startDisposableServer(bag, appA);
            const { base: baseB } = await startDisposableServer(bag, appB);

            appA.enablePeers();
            appB.enablePeers();

            const { linkId } = await pairApps({ appA, baseA, appB, baseB }, "orchestrate", {
                allowAgents: true,
                maxRunningSessions: 20,
            });
            const incomingLink = appB.peerService()!.getIncomingLink(linkId)!;
            const principal = createPeerPrincipal(incomingLink);
            const journal = appB.peerRunOutcomes()!;

            // 1. Start a real active controlled worker #106 on B first, then seed 105 historical
            //    own-origin sessions (IDs 5001..5105) into PeerRunOutcomesDoc so activeWorker sits
            //    after >100 positive-spend sessions in the journal.
            const ownerA = ownerOf(appA);
            const leadA = await createAttributedSession(appA, ownerA, "Scale Lead");
            const activeWorker = await appA.peerAgentSessions.start(
                leadA,
                {
                    on: "Scale Box",
                    folder: "Workspace",
                    title: "Active Worker 106",
                    message: "hold active",
                    surface: "team",
                },
                "scale-active-106",
            );
            const activeProxy = (await appA.harness.snapshot(PeerWorkerProxiesDoc, leadA, context))!
                .items[activeWorker.address]!;
            const activeSid = activeProxy.remoteSessionId;

            await runStarted.promise;

            await appB.harness.commit(async (tx) => {
                const doc = await tx.doc(PeerRunOutcomesDoc);

                doc.links[linkId] = {
                    epoch: "a".repeat(24),
                    nextSeq: 0,
                    prunedThroughSeq: 0,
                    items: [],
                    sessionSpend: {},
                    legacySessionSpendBase: {},
                    recordedRuns: [],
                };

                for (let sid = 5001; sid <= 5105; sid += 1) {
                    doc.links[linkId]!.sessionSpend[String(sid)] = 0.01;
                    doc.links[linkId]!.legacySessionSpendBase![String(sid)] = 0.01;
                }
            }, context);

            journal.recordLivePeerUsage(activeSid, linkId, 0.42);

            const page1 = await journal.readAgentEvents(principal);
            const page1Map = new Map(
                (page1.sessionSpend ?? []).map((p) => [p.sessionId, p.spendUsd]),
            );

            assert.ok(
                (page1.sessionSpend?.length ?? 0) <= 100,
                "sessionSpend must stay bounded at <= 100 points",
            );
            assert.equal(
                page1Map.get(activeSid),
                0.42,
                "active worker #106 must not be starved by 105 earlier historical idle sessions",
            );

            // 2. Above page limit (120 workers receiving live spend + continued updates on the first
            //    100): non-starving paging must deliver workers 101..120 without starvation and
            //    without blocking for the long-poll waitMs!
            const burstIds: number[] = [];

            for (let sid = 6001; sid <= 6120; sid += 1) {
                burstIds.push(sid);
            }

            for (const sid of burstIds) {
                journal.recordLivePeerUsage(sid, linkId, 0.1);
            }

            const t0 = Date.now();
            const burstPage1 = await journal.waitForAgentEvents(principal, { waitMs: 5_000 });
            const seenFirstWave = new Map(
                (burstPage1.sessionSpend ?? []).map((p) => [p.sessionId, p.spendUsd]),
            );

            assert.equal(burstPage1.sessionSpend?.length, 100);
            assert.ok(Date.now() - t0 < 2_500, "pending live spend must return immediately");

            // Continue updating the burst workers delivered in page 1 BEFORE page 2 arrives: the
            // remaining undelivered burst workers MUST still be delivered first on page 2 (zero
            // starvation!), even with earlier undelivered historical sessions sharing the queue.
            const deliveredBurstInPage1 = burstIds.filter((sid) => seenFirstWave.has(sid));
            const missingAfterPage1 = burstIds.filter((sid) => !seenFirstWave.has(sid));

            assert.ok(deliveredBurstInPage1.length > 0 && deliveredBurstInPage1.length <= 100);
            assert.ok(
                missingAfterPage1.length >= 20,
                `expected >=20 burst workers waiting for page 2, got ${missingAfterPage1.length}`,
            );

            for (const sid of deliveredBurstInPage1) {
                journal.recordLivePeerUsage(sid, linkId, 0.05);
            }

            const t1 = Date.now();
            const burstPage2 = await journal.waitForAgentEvents(principal, { waitMs: 5_000 });
            const seenSecondWave = new Map(
                (burstPage2.sessionSpend ?? []).map((p) => [p.sessionId, p.spendUsd]),
            );

            assert.ok(Date.now() - t1 < 2_500, "remaining live spend page must return immediately");

            for (const sid of missingAfterPage1) {
                assert.equal(
                    seenSecondWave.get(sid),
                    0.1,
                    `worker ${sid} must not starve under continued updates to first wave`,
                );
            }

            // Page 3 delivers the remaining updated workers from the first wave.
            const burstPage3 = await journal.waitForAgentEvents(principal, { waitMs: 5_000 });
            const finalObserved = new Map<number, number>([
                ...seenFirstWave,
                ...seenSecondWave,
                ...(burstPage3.sessionSpend ?? []).map((p): [number, number] => [
                    p.sessionId,
                    p.spendUsd,
                ]),
            ]);

            for (const sid of deliveredBurstInPage1) {
                assert.equal(
                    finalObserved.get(sid),
                    0.15,
                    `updated worker ${sid} must receive its continued 0.15 update`,
                );
            }
        } finally {
            holdLatch.release();
            await disposeBag(bag);
        }
    });

    test("run-outcomes loadAndRecover rebuilds exact peer-paid spend across mixed payers, active multi-round restarts, and legacy data", async () => {
        const bag = makeBag();
        const activeLatches: Latch[] = [];
        const dataDirB = join(root, "s3-exact-spend-b");
        const clock = fakeClock(1_770_600_000_000);

        const makeCostAndLatchProvider = (options: {
            readonly onRequest: (
                req: { messages: readonly Record<string, unknown>[] },
                signal: AbortSignal | undefined,
            ) => Promise<{
                readonly message: ReturnType<typeof fauxAssistantMessage>;
                readonly costUsd: number;
            }>;
        }) => {
            const base = scriptedModel(() => fauxAssistantMessage([fauxText("unused")]));

            const makeStream = (...args: unknown[]) => {
                const req = args[1] as { messages: readonly Record<string, unknown>[] };
                const opts = args[2] as { signal?: AbortSignal } | undefined;
                const signal = opts?.signal;
                let resultPromise: Promise<ReturnType<typeof fauxAssistantMessage>> | undefined;

                const getResult = () => {
                    if (resultPromise === undefined) {
                        resultPromise = (async () => {
                            const { message, costUsd } = await options.onRequest(req, signal);

                            if (signal?.aborted) {
                                throw signal.reason ?? new Error("aborted");
                            }

                            const msgWithUsage = {
                                ...message,
                                usage: {
                                    input: 100,
                                    output: 50,
                                    cacheRead: 0,
                                    cacheWrite: 0,
                                    totalTokens: 150,
                                    cost: {
                                        input: costUsd,
                                        output: 0,
                                        cacheRead: 0,
                                        cacheWrite: 0,
                                        total: costUsd,
                                    },
                                },
                            };

                            return msgWithUsage;
                        })();
                    }

                    return resultPromise;
                };

                return {
                    async *[Symbol.asyncIterator]() {
                        const msg = await getResult();

                        yield { type: "done", reason: msg.stopReason, message: msg };
                    },
                    async result() {
                        return getResult();
                    },
                };
            };

            return {
                ...base.provider,
                stream: makeStream,
                streamSimple: makeStream,
            };
        };

        const extractPromptText = (messages: readonly Record<string, unknown>[]): string => {
            const lastUser = [...messages].reverse().find((m) => m.role === "user");

            if (lastUser === undefined) {
                return "";
            }

            if (typeof lastUser.content === "string") {
                return lastUser.content;
            }

            if (Array.isArray(lastUser.content)) {
                return (lastUser.content as { type?: string; text?: string }[])
                    .flatMap((p) =>
                        p.type === "text" && typeof p.text === "string" ? [p.text] : [],
                    )
                    .join("\n");
            }

            return "";
        };

        let round2Latch = createLatch();
        let round3Latch = createLatch();
        let round2Entered = createLatch();
        let round3Entered = createLatch();

        activeLatches.push(round2Latch, round3Latch);

        let reopenAppB: (() => Promise<PocketApp>) | undefined;
        let currentAppB: PocketApp | undefined;

        try {
            const buildProviderB = () =>
                makeCostAndLatchProvider({
                    onRequest: async (req, signal) => {
                        const userText = extractPromptText(req.messages);
                        const toolResults = req.messages.filter(
                            (m) => m.role === "toolResult",
                        ).length;

                        if (userText.includes("LOCAL_EXPENSIVE_TURN")) {
                            return {
                                message: fauxAssistantMessage([fauxText("local ok")]),
                                costUsd: 2.5,
                            };
                        }

                        if (userText.includes("MIXED_PEER_TURN_1")) {
                            return {
                                message: fauxAssistantMessage([fauxText("peer turn 1 ok")]),
                                costUsd: 0.12,
                            };
                        }

                        if (userText.includes("MIXED_PEER_TURN_2")) {
                            return {
                                message: fauxAssistantMessage([fauxText("peer turn 2 ok")]),
                                costUsd: 0.18,
                            };
                        }

                        if (userText.includes("LEGACY_NEW_TURN")) {
                            return {
                                message: fauxAssistantMessage([fauxText("legacy turn ok")]),
                                costUsd: 0.15,
                            };
                        }

                        if (userText.includes("MULTI_ROUND_ACTIVE")) {
                            if (toolResults === 0) {
                                // Round 1: $0.25 + safe read-only tool call
                                return {
                                    message: fauxAssistantMessage(
                                        [
                                            fauxToolCall("bash", {
                                                command: "printf round1",
                                            }),
                                        ],
                                        { stopReason: "toolUse" },
                                    ),
                                    costUsd: 0.25,
                                };
                            }

                            if (toolResults === 1) {
                                // Round 2: pause BEFORE returning so restart #1 catches active run
                                // with Round 1's $0.25 already committed; once unblocked, bill $0.30.
                                round2Entered.release();
                                await waitLatchOrAbort(round2Latch, signal);

                                return {
                                    message: fauxAssistantMessage(
                                        [
                                            fauxToolCall("bash", {
                                                command: "printf round2",
                                            }),
                                        ],
                                        { stopReason: "toolUse" },
                                    ),
                                    costUsd: 0.3,
                                };
                            }

                            // Round 3: pause BEFORE returning so restart #2 catches active run with
                            // $0.55 already committed; once unblocked, bill $0.45 and finish!
                            round3Entered.release();
                            await waitLatchOrAbort(round3Latch, signal);

                            return {
                                message: fauxAssistantMessage([fauxText("multi-round done")]),
                                costUsd: 0.45,
                            };
                        }

                        return {
                            message: fauxAssistantMessage([fauxText("default ok")]),
                            costUsd: 0.01,
                        };
                    },
                });

            const openB = async (): Promise<PocketApp> => {
                const app = await PocketApp.open({
                    dataDir: dataDirB,
                    defaultCwd: work,
                    peerDisplayName: "Exact Spend Box",
                    supervised: false,
                    log: () => {},
                    now: () => clock.now(),
                    home,
                    peerFolderBindings: { Workspace: work },
                    configureModels: (models) =>
                        models.registerNativeProvider(buildProviderB() as never),
                });

                if (!app.peersEnabled) {
                    app.enablePeers();
                }

                bag.apps.push(app);
                currentAppB = app;

                return app;
            };

            reopenAppB = async (): Promise<PocketApp> => {
                if (currentAppB !== undefined) {
                    const idx = bag.apps.indexOf(currentAppB);

                    if (idx !== -1) {
                        bag.apps.splice(idx, 1);
                    }

                    await currentAppB.close();
                    currentAppB = undefined;
                }

                return openB();
            };

            const modelA1 = scriptedModel(() => fauxAssistantMessage([fauxText("ok")]));
            const modelA2 = scriptedModel(() => fauxAssistantMessage([fauxText("ok")]));
            const appA1 = await openDisposableApp(
                bag,
                join(root, "s3-exact-spend-a1"),
                modelA1.provider,
                { now: () => clock.now() },
            );
            const appA2 = await openDisposableApp(
                bag,
                join(root, "s3-exact-spend-a2"),
                modelA2.provider,
                { now: () => clock.now() },
            );
            const { base: baseA1 } = await startDisposableServer(bag, appA1);
            const { base: baseA2 } = await startDisposableServer(bag, appA2);

            appA1.enablePeers();
            appA2.enablePeers();

            let appB = await openB();
            const serverB = await startDisposableServer(bag, appB);
            const { linkId: link1 } = await pairApps(
                { appA: appA1, baseA: baseA1, appB, baseB: serverB.base },
                "orchestrate",
                { allowAgents: true, maxRunningSessions: 10 },
            );
            const { linkId: link2 } = await pairApps(
                { appA: appA2, baseA: baseA2, appB, baseB: serverB.base },
                "orchestrate",
                { allowAgents: true, maxRunningSessions: 10 },
            );

            // ─── Part 1: Mixed payers (peer + local owner) + crash before idle recordRunEnded ───
            const incoming1 = appB.peerService()!.getIncomingLink(link1)!;
            const principal1 = createPeerPrincipal(incoming1);
            const caller1 = {
                callerPeerId: incoming1.peerId,
                linkId: link1,
                role: "agent" as const,
                service: appB.peerService()!,
                expectedServiceGeneration: appB.peerService()!.generation,
                expectedPolicyGeneration: appB.peerService()!.policyGeneration,
            };

            const mixedStart = await appB.peerMutations.startSession(caller1, {
                op: "start",
                operationKey: formatPeerOperationKey(clock.now(), "mixed-start-0001"),
                payload: {
                    folder: "Workspace",
                    model: ALLOWED_MODEL,
                    message: "MIXED_PEER_TURN_1",
                    worktree: false,
                },
            });
            const s1 = mixedStart.result.sessionId;
            const s1Cid = s1 as unknown as ConversationId;

            await until(() => !appB.isBusy(s1Cid), "mixed peer turn 1 to settle");
            await appB.peerRunOutcomes()!.flushPendingWrites();
            await appB.spend.flush();
            assert.equal(appB.peerRunOutcomes()!.livePeerSessionSpend(link1, s1), 0.12);

            // Local owner runs an expensive $2.50 turn in the SAME peerOrigin session on B!
            const ownerB = ownerOf(appB);
            const localSub = await appB.commands.submit(s1Cid, ownerB, {
                text: "LOCAL_EXPENSIVE_TURN",
                requestId: "local-expensive-001",
            });

            await (await appB.harness.submission(localSub.submissionId, context))!.wait(context);
            await appB.peerRunOutcomes()!.flushPendingWrites();
            await appB.spend.flush();

            assert.equal(Math.round(appB.spend.sessionSpent(s1Cid) * 100) / 100, 2.62);
            assert.equal(
                appB.peerRunOutcomes()!.livePeerSessionSpend(link1, s1),
                0.12,
                "local owner turn must NOT inflate peer-paid spend",
            );

            // Peer sends Turn 2 ($0.18), then simulate crash right after Turn 2 settled BEFORE
            // recordRunEnded committed by removing Turn 2 from PeerRunOutcomesDoc.
            await appB.peerMutations.sendMessage(caller1, {
                op: "message",
                sessionId: s1,
                operationKey: formatPeerOperationKey(clock.now(), "mixed-turn2-0001"),
                payload: { text: "MIXED_PEER_TURN_2", mode: "followUp" },
            });
            await until(() => !appB.isBusy(s1Cid), "mixed peer turn 2 to settle");
            await appB.peerRunOutcomes()!.flushPendingWrites();
            await appB.spend.flush();

            // Roll back PeerRunOutcomesDoc for s1 to right after Turn 1 (simulate un-journaled Turn 2).
            await appB.harness.commit(async (tx) => {
                const doc = await tx.doc(PeerRunOutcomesDoc);
                const journal = doc.links[link1]!;

                journal.items = journal.items.filter(
                    (item) => item.sessionId !== s1 || item.seq === 1,
                );
                journal.recordedRuns = journal.recordedRuns.filter((k) => !k.startsWith(`${s1}:`));
                journal.sessionSpend[String(s1)] = 0.12;
            }, context);

            // Close serverB before reopening appB on the same dataDir.
            await new Promise<void>((resolve) => serverB.server.close(() => resolve()));
            const srvIdx = bag.servers.indexOf(serverB.server);

            if (srvIdx !== -1) {
                bag.servers.splice(srvIdx, 1);
            }

            // Reopen B: loadAndRecover recovers Turn 2 with EXACT peer-paid spend ($0.12 + $0.18 = $0.30),
            // strictly excluding the local owner's $2.50!
            appB = await reopenAppB();
            assert.equal(
                appB.peerRunOutcomes()!.livePeerSessionSpend(link1, s1),
                0.3,
                "idle recovery must rebuild exact peer-paid $0.30 and exclude local owner's $2.50",
            );

            const afterIdleEvents = await appB.peerRunOutcomes()!.readAgentEvents(principal1);
            const recoveredS1 = afterIdleEvents.events.filter((e) => e.sessionId === s1).at(-1);

            assert.ok(recoveredS1 !== undefined);
            assert.equal(recoveredS1.runCostUsd, 0.18);
            assert.equal(recoveredS1.sessionSpendUsd, 0.3);

            // ─── Part 2: Active multi-round peer run + restart #1 + restart #2 + idle restart #3 ───
            const caller1Reopened = {
                callerPeerId: incoming1.peerId,
                linkId: link1,
                role: "agent" as const,
                service: appB.peerService()!,
                expectedServiceGeneration: appB.peerService()!.generation,
                expectedPolicyGeneration: appB.peerService()!.policyGeneration,
            };
            const multiStart = await appB.peerMutations.startSession(caller1Reopened, {
                op: "start",
                operationKey: formatPeerOperationKey(clock.now(), "multi-round-0001"),
                payload: {
                    folder: "Workspace",
                    model: ALLOWED_MODEL,
                    message: "MULTI_ROUND_ACTIVE",
                    worktree: false,
                },
            });
            const s2 = multiStart.result.sessionId;
            const s2Cid = s2 as unknown as ConversationId;

            // Wait until Round 1 ($0.25) has finished its tool call and Round 2 is paused in-flight!
            await round2Entered.promise;
            await appB.spend.flush();
            assert.equal(appB.isBusy(s2Cid), true);
            assert.equal(appB.peerRunOutcomes()!.livePeerSessionSpend(link1, s2), 0.25);

            // Restart #1 while S2 is BUSY: reset round2Entered so reopened B pauses cleanly at Round 2.
            round2Entered = createLatch();
            round2Latch = createLatch();
            activeLatches.push(round2Latch);

            appB = await reopenAppB();
            await round2Entered.promise;
            assert.equal(appB.isBusy(s2Cid), true);
            assert.equal(
                appB.peerRunOutcomes()!.livePeerSessionSpend(link1, s2),
                0.25,
                "active peer-paid Round 1 ($0.25) must NOT be dropped on restart #1",
            );

            // Verify readAgentEvents surfaces S2's $0.25 immediately after restart #1.
            const midRunEvents1 = await appB.peerRunOutcomes()!.readAgentEvents(principal1);
            const s2Point1 = (midRunEvents1.sessionSpend ?? []).find((p) => p.sessionId === s2);

            assert.equal(s2Point1?.spendUsd, 0.25);

            // Unblock Round 2 ($0.30) -> enters Round 3 and pauses!
            round2Latch.release();
            await round3Entered.promise;
            await appB.spend.flush();
            assert.equal(appB.peerRunOutcomes()!.livePeerSessionSpend(link1, s2), 0.55);

            // Restart #2 while STILL BUSY (before Round 3 finishes): no loss and no double count!
            round3Entered = createLatch();
            round3Latch = createLatch();
            activeLatches.push(round3Latch);

            appB = await reopenAppB();
            await round3Entered.promise;
            assert.equal(
                appB.peerRunOutcomes()!.livePeerSessionSpend(link1, s2),
                0.55,
                "repeated restart while busy must preserve exact $0.55 without double count or loss",
            );

            // Unblock Round 3 ($0.45) -> run ends with total $1.00!
            round3Latch.release();
            await until(() => !appB.isBusy(s2Cid), "multi-round run S2 to finish");
            await appB.peerRunOutcomes()!.flushPendingWrites();
            await appB.spend.flush();

            assert.equal(appB.peerRunOutcomes()!.livePeerSessionSpend(link1, s2), 1);

            const afterDoneEvents = await appB.peerRunOutcomes()!.readAgentEvents(principal1);
            const s2Ended = afterDoneEvents.events.filter((e) => e.sessionId === s2);

            assert.equal(s2Ended.length, 1);
            assert.equal(s2Ended[0]!.runCostUsd, 1);
            assert.equal(s2Ended[0]!.sessionSpendUsd, 1);

            // Restart #3 while idle: exact $1.00 preserved, zero duplicate run.ended events!
            appB = await reopenAppB();
            assert.equal(appB.peerRunOutcomes()!.livePeerSessionSpend(link1, s2), 1);

            const afterIdleRestart = await appB.peerRunOutcomes()!.readAgentEvents(principal1);

            assert.equal(
                afterIdleRestart.events.filter((e) => e.sessionId === s2).length,
                1,
                "idle restart must not duplicate run.ended",
            );

            // ─── Part 3: Pre-upgrade legacy sessionSpend retained safely without guessing payer + link isolation ───
            const { id: s3Cid } = await appB.commands.createSession(
                ownerOf(appB),
                {
                    title: "Legacy Pre-Upgrade Session",
                    cwd: appB.defaultCwd,
                },
                { model: { provider: "faux", modelId: "faux-1" } },
            );
            const s3 = Number(s3Cid);

            await appB.harness.commit(async (tx) => {
                const sessions = await tx.doc(SessionsDoc);
                const outcomes = await tx.doc(PeerRunOutcomesDoc);
                const spendDoc = await tx.doc(SpendDoc);

                sessions.items[String(s3)]!.peerOrigin = {
                    linkId: link1,
                    principalId: principal1.id,
                };
                // Simulate pre-upgrade DB: sessionSpend has $0.40 peer spend, legacySessionSpendBase
                // is absent, SpendDoc.counted has $3.40 (mixed), SpendDoc.peerSessions has no s3 entry.
                outcomes.links[link1]!.sessionSpend[String(s3)] = 0.4;
                delete outcomes.links[link1]!.legacySessionSpendBase?.[String(s3)];
                spendDoc.counted[String(s3)] = 3.4;
            }, context);

            appB = await reopenAppB();
            assert.equal(
                appB.peerRunOutcomes()!.livePeerSessionSpend(link1, s3),
                0.4,
                "pre-upgrade legacy data must retain $0.40 without guessing payer for mixed $3.40",
            );

            // Link2 isolation: link2 must NEVER see link1's sessions S1, S2, S3!
            const incoming2 = appB.peerService()!.getIncomingLink(link2)!;
            const principal2 = createPeerPrincipal(incoming2);
            const link2Events = await appB.peerRunOutcomes()!.readAgentEvents(principal2);
            const link2Sids = new Set([
                ...link2Events.events.map((e) => e.sessionId),
                ...(link2Events.sessionSpend ?? []).map((p) => p.sessionId),
            ]);

            assert.equal(link2Sids.has(s1), false);
            assert.equal(link2Sids.has(s2), false);
            assert.equal(link2Sids.has(s3), false);

            // A new peer turn ($0.15) on legacy S3 adds cleanly onto the retained $0.40 -> $0.55
            // and survives another restart without double counting!
            const caller1Legacy = {
                callerPeerId: incoming1.peerId,
                linkId: link1,
                role: "agent" as const,
                service: appB.peerService()!,
                expectedServiceGeneration: appB.peerService()!.generation,
                expectedPolicyGeneration: appB.peerService()!.policyGeneration,
            };

            await appB.peerMutations.sendMessage(caller1Legacy, {
                op: "message",
                sessionId: s3,
                operationKey: formatPeerOperationKey(clock.now(), "legacy-new-turn-0001"),
                payload: { text: "LEGACY_NEW_TURN", mode: "followUp" },
            });
            await until(() => !appB.isBusy(s3Cid), "legacy new turn to finish");
            await appB.peerRunOutcomes()!.flushPendingWrites();
            await appB.spend.flush();
            assert.equal(appB.peerRunOutcomes()!.livePeerSessionSpend(link1, s3), 0.55);

            appB = await reopenAppB();
            assert.equal(
                appB.peerRunOutcomes()!.livePeerSessionSpend(link1, s3),
                0.55,
                "post-upgrade restart must keep exact $0.55 without double counting legacy base",
            );
        } finally {
            for (const latch of activeLatches) {
                latch.release();
            }

            if (currentAppB !== undefined) {
                await currentAppB.close().catch(() => {});
            }

            await disposeBag(bag);
        }
    });

    test("worker-follow cursor-gap fallback recovers actual latest assistant text from tail past 200+ entries and trailing non-text entries", async () => {
        const bag = makeBag();
        const releaseInitialPoll = createLatch();

        try {
            const clock = fakeClock(1_770_700_000_000);
            const observedEntryQueries: string[] = [];
            const net = createSwitchableTransport();
            const driverA = makeToolDriverModel();
            const modelB = scriptedModel(() =>
                fauxAssistantMessage([fauxText("INITIAL_WORKER_REPLY")]),
            );
            const appA = await openDisposableApp(
                bag,
                join(root, "s3-follow-tail-a"),
                driverA.model.provider,
                {
                    now: () => clock.now(),
                    peerTransport: net.transport,
                    peerWorkerFollowOptions: {
                        pollWaitMs: 120,
                        backoffBaseMs: 25,
                        backoffMaxMs: 100,
                        holdMs: 40,
                    },
                },
            );
            const appB = await openDisposableApp(
                bag,
                join(root, "s3-follow-tail-b"),
                modelB.provider,
                {
                    now: () => clock.now(),
                    peerDisplayName: "Follow Tail Box",
                },
            );
            const { base: baseA } = await startDisposableServer(bag, appA);
            const { base: baseB } = await startDisposableServer(bag, appB);

            appA.enablePeers();
            appB.enablePeers();

            const { linkId } = await pairApps({ appA, baseA, appB, baseB }, "orchestrate", {
                allowAgents: true,
            });
            const ownerA = ownerOf(appA);
            const lead = await createAttributedSession(appA, ownerA, "Follow Tail Lead");

            // Intercept events initially so we can seed a long transcript + force a cursor reset
            // cleanly after the worker finishes on B.
            const pollArrived = createLatch();
            let holdFirstEventPoll = true;

            net.setIntercept(async (req, next) => {
                if (req.path.includes("/entries")) {
                    observedEntryQueries.push(req.query ?? "");
                }

                if (req.path === "/peer/v1/events" && holdFirstEventPoll) {
                    holdFirstEventPoll = false;
                    pollArrived.release();
                    await releaseInitialPoll.promise;
                }

                return next.send(req);
            });

            const started = await appA.peerAgentSessions.start(
                lead,
                {
                    on: "Follow Tail Box",
                    folder: "Workspace",
                    title: "Long Fallback Worker",
                    message: "do long work",
                    surface: "team",
                },
                "follow-tail-start-1",
            );
            const proxy = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))!.items[
                started.address
            ]!;
            const workerCid = proxy.remoteSessionId as unknown as ConversationId;

            await pollArrived.promise;
            await until(() => !appB.isBusy(workerCid), "worker initial run on B to finish");
            await appB.peerRunOutcomes()!.flushPendingWrites();

            // Seed >220 entries on B:
            // - 110 early user/assistant pairs (220 entries, past old 4-page 200-entry limit)
            // - 1 latest assistant text entry ("ACTUAL_LATEST_ASSISTANT_TAIL_789")
            // - 65 trailing non-text entries (tool_summary + tool-only assistant + notes)
            //   well beyond both old 200-entry forward limit AND old 40-entry recent slice!
            await appB.harness.commit(async (tx) => {
                const now = clock.now();

                for (let i = 1; i <= 110; i += 1) {
                    await tx.appendEntry(UserEntry, workerCid, {
                        model: [{ role: "user", content: `Early prompt ${i}`, timestamp: now + i }],
                    });
                    await tx.appendEntry(AssistantEntry, workerCid, {
                        model: [
                            fauxAssistantMessage(
                                [
                                    fauxText(
                                        i === 1
                                            ? "EARLY_STALE_ANSWER_001"
                                            : `Early filler answer ${i}`,
                                    ),
                                ],
                                {
                                    stopReason: "stop",
                                    timestamp: now + i,
                                },
                            ),
                        ],
                    });
                }

                await tx.appendEntry(AssistantEntry, workerCid, {
                    model: [
                        fauxAssistantMessage([fauxText("ACTUAL_LATEST_ASSISTANT_TAIL_789")], {
                            stopReason: "stop",
                            timestamp: now + 500,
                        }),
                    ],
                });

                for (let j = 1; j <= 65; j += 1) {
                    if (j % 3 === 1) {
                        await tx.appendEntry(ToolResultEntry, workerCid, {
                            data: { diagnostics: [] },
                            model: [
                                {
                                    role: "toolResult",
                                    toolCallId: `tc-${j}`,
                                    toolName: "bash",
                                    content: [{ type: "text", text: "RAW_TOOL_NEVER_LEAK" }],
                                    isError: false,
                                    timestamp: now + 600 + j,
                                },
                            ],
                        });
                    } else if (j % 3 === 2) {
                        await tx.appendEntry(AssistantEntry, workerCid, {
                            model: [
                                fauxAssistantMessage(
                                    [
                                        fauxToolCall("bash", {
                                            command: "echo hi",
                                        }),
                                    ],
                                    {
                                        stopReason: "toolUse",
                                        timestamp: now + 600 + j,
                                    },
                                ),
                            ],
                        });
                    } else {
                        await tx.appendEntry(workerCid, {
                            kind: NOTE_ENTRY,
                            model: [
                                {
                                    role: "user",
                                    content: `Trailing note ${j}`,
                                    timestamp: now + 600 + j,
                                },
                            ],
                        });
                    }
                }
            }, context);

            // Force cursor gap (`reset: true`) by rotating the link journal's epoch and clearing its items.
            await appB.harness.commit(async (tx) => {
                const doc = await tx.doc(PeerRunOutcomesDoc);
                const journal = doc.links[linkId];

                if (journal !== undefined) {
                    journal.epoch = "f".repeat(24);
                    journal.prunedThroughSeq = journal.nextSeq;
                    journal.items = [];
                }
            }, context);

            releaseInitialPoll.release();

            await until(async () => {
                const texts = await allUserEntryTexts(appA, lead);

                return texts.some((t) => t.includes("ACTUAL_LATEST_ASSISTANT_TAIL_789"));
            }, "fallback report containing actual latest assistant text from tail amid trailing non-text entries");

            const deliveredTexts = await allUserEntryTexts(appA, lead);
            const joined = deliveredTexts.join("\n");

            assert.match(joined, /ACTUAL_LATEST_ASSISTANT_TAIL_789/);
            assert.doesNotMatch(joined, /EARLY_STALE_ANSWER_001/);
            assert.doesNotMatch(joined, /RAW_TOOL_NEVER_LEAK/);
            assert.ok(
                observedEntryQueries.length >= 1 && observedEntryQueries.length <= 4,
                `expected bounded tail reads (1-4), got ${observedEntryQueries.length}`,
            );
            assert.ok(observedEntryQueries.every((q) => q.includes("tail=1")));
        } finally {
            releaseInitialPoll.release();
            await disposeBag(bag);
        }
    });

    test("rejected normal Stop while local B owner runs retains queued followUp, leaves owner untouched, reports independent completion once with cost, and keeps budget-stop path eligible", async () => {
        const bag = makeBag();
        const clock = fakeClock();
        const ownerLatch1 = createLatch();
        const ownerLatch2 = createLatch();
        const round2Latch = createLatch();

        bag.latches.push(ownerLatch1, ownerLatch2, round2Latch);

        let ownerStarted1Resolve: (() => void) | undefined;
        const ownerStarted1 = new Promise<void>((resolve) => {
            ownerStarted1Resolve = resolve;
        });
        let ownerStarted2Resolve: (() => void) | undefined;
        const ownerStarted2 = new Promise<void>((resolve) => {
            ownerStarted2Resolve = resolve;
        });
        let round2EnteredResolve: (() => void) | undefined;
        const round2Entered = new Promise<void>((resolve) => {
            round2EnteredResolve = resolve;
        });

        const driverA = makeToolDriverModel();
        const fauxB = fauxProvider({
            tokensPerSecond: 2_000,
            models: [{ id: "faux-1" }],
        });
        const nextCosts: number[] = [];

        fauxB.setResponses(
            Array.from(
                { length: 60 },
                () => async (ctx: unknown, opts?: { signal?: AbortSignal }) => {
                    const messages = (ctx as { messages: readonly Record<string, unknown>[] })
                        .messages;
                    const last = messages.at(-1);
                    const text =
                        typeof last?.content === "string"
                            ? last.content
                            : Array.isArray(last?.content)
                              ? (last.content as { type?: string; text?: string }[])
                                    .flatMap((p) =>
                                        p.type === "text" && typeof p.text === "string"
                                            ? [p.text]
                                            : [],
                                    )
                                    .join("")
                              : "";

                    if (last?.role === "toolResult") {
                        round2EnteredResolve?.();
                        await waitLatchOrAbort(round2Latch, opts?.signal);
                        nextCosts.push(0.01);

                        return fauxAssistantMessage([
                            fauxText("EXPENSIVE_ROUND2_SHOULD_BE_STOPPED"),
                        ]);
                    }

                    if (text.includes("LOCAL_OWNER_TURN_1")) {
                        ownerStarted1Resolve?.();
                        await waitLatchOrAbort(ownerLatch1, opts?.signal);
                        nextCosts.push(0.01);

                        return fauxAssistantMessage([fauxText("LOCAL_OWNER_1_DONE")]);
                    }

                    if (text.includes("LOCAL_OWNER_TURN_2")) {
                        ownerStarted2Resolve?.();
                        await waitLatchOrAbort(ownerLatch2, opts?.signal);
                        nextCosts.push(0.01);

                        return fauxAssistantMessage([fauxText("LOCAL_OWNER_2_DONE")]);
                    }

                    if (text.includes("QUEUED_FOLLOWUP_1")) {
                        nextCosts.push(0.05);

                        return fauxAssistantMessage([fauxText("QUEUED_FOLLOWUP_1_ANSWER")]);
                    }

                    if (text.includes("QUEUED_EXPENSIVE_FOLLOWUP")) {
                        nextCosts.push(0.2);

                        return fauxAssistantMessage(
                            [fauxToolCall("bash", { command: "echo queued-expensive-step-1" })],
                            { stopReason: "toolUse" },
                        );
                    }

                    nextCosts.push(0.02);

                    return fauxAssistantMessage([fauxText("INITIAL_WORKER_DONE")]);
                },
            ),
        );

        const patchCost = (message: unknown, costUsd: number) => {
            if (
                message !== null &&
                typeof message === "object" &&
                "usage" in message &&
                message.usage !== null &&
                typeof message.usage === "object" &&
                "cost" in message.usage &&
                message.usage.cost !== null &&
                typeof message.usage.cost === "object"
            ) {
                (message.usage.cost as { total: number }).total = costUsd;
            }
        };

        const rawStream = fauxB.provider.stream;

        const billedStream: typeof rawStream = (model, ctx, opts) => {
            const inner = rawStream(model, ctx, opts);
            let appliedCost: number | undefined;

            const takeCost = () => {
                if (appliedCost === undefined) {
                    appliedCost = nextCosts.shift() ?? 0;
                }

                return appliedCost;
            };

            return {
                [Symbol.asyncIterator]() {
                    const it = inner[Symbol.asyncIterator]();

                    return {
                        async next() {
                            const step = await it.next();

                            if (!step.done && step.value.type === "done") {
                                patchCost(step.value.message, takeCost());
                            }

                            return step;
                        },
                        return: it.return?.bind(it),
                        throw: it.throw?.bind(it),
                    };
                },
                async result() {
                    const msg = await inner.result();

                    patchCost(msg, takeCost());

                    return msg;
                },
            } as unknown as typeof inner;
        };

        const billedProviderB: typeof fauxB.provider = {
            ...fauxB.provider,
            stream: billedStream,
            streamSimple: billedStream,
        };

        try {
            const appA = await openDisposableApp(
                bag,
                join(root, "s3-rejected-stop-a"),
                driverA.model.provider,
                {
                    now: clock.now,
                    peerDisplayName: "Home A",
                    peerWorkerFollowOptions: { pollWaitMs: 150, backoffBaseMs: 25, holdMs: 50 },
                },
            );
            const appB = await openDisposableApp(
                bag,
                join(root, "s3-rejected-stop-b"),
                billedProviderB,
                {
                    now: clock.now,
                    peerDisplayName: "Owner Busy Box",
                    peerFolderBindings: { Workspace: work },
                },
            );

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            const { base: baseA } = await startDisposableServer(bag, appA);
            const { base: baseB } = await startDisposableServer(bag, appB);

            await pairApps({ appA, baseA, appB, baseB }, "drive", { maxSpendUsd: 2.0 });

            const ownerA = ownerOf(appA);
            const ownerB = ownerOf(appB);
            const lead = await createAttributedSession(appA, ownerA, "Rejected Stop Lead");

            await appA.spend.setSessionBudget(ownerA, lead, 0.25);

            // 1. Start remote worker and let initial turn ($0.02) settle cleanly.
            const started = await appA.peerAgentSessions.start(
                lead,
                {
                    on: "Owner Busy Box",
                    folder: "Workspace",
                    title: "Queued FollowUp Worker",
                    message: "INITIAL_TURN",
                    surface: "team",
                },
                "rej-stop-start-1",
            );
            const addr = started.address;
            const initialProxy = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))!
                .items[addr]!;
            const bCid = initialProxy.remoteSessionId as unknown as ConversationId;

            await until(async () => {
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr
                ];

                return (
                    !appB.isBusy(bCid) &&
                    p?.followTaskId === undefined &&
                    appA.spend.budgetSpent(lead) >= 0.02 &&
                    !appA.isBusy(lead)
                );
            }, "initial turn settled with cost observed");

            // 2. Local B owner starts an active turn held by `ownerLatch1`, and A queues a followUp.
            const ownerSub1 = await appB.commands.submit(bCid, ownerB, {
                text: "LOCAL_OWNER_TURN_1",
                requestId: "b-owner-turn-1",
            });

            await ownerStarted1;
            assert.equal(appB.isBusy(bCid), true, "B owner turn 1 must be active");

            const follow1 = await appA.peerAgentSessions.send(
                lead,
                {
                    to: addr,
                    message: "QUEUED_FOLLOWUP_1",
                    steer: false,
                    surface: "team",
                },
                "rej-stop-send-follow-1",
            );

            // Confirm queued followUp is live in B's PeerQueueDoc and tracked on A.
            const bQueueBeforeStop = (await appB.harness.snapshot(PeerQueueDoc, bCid, context))!
                .items;

            assert.ok(
                bQueueBeforeStop.some((item) => String(item.submissionId) === follow1.submissionId),
                "A followUp must be queued in B PeerQueueDoc while B owner runs",
            );

            // 3. A sends normal-mode Team Stop -> B MUST reject with 409 OPERATION_CANCELLED.
            await assert.rejects(
                () =>
                    appA.peerAgentSessions.stop(
                        lead,
                        { to: addr, surface: "team" },
                        "rej-stop-normal-1",
                    ),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "OPERATION_CANCELLED",
            );

            // Prove: B owner unaffected, B PeerQueueDoc STILL retains follow1, A STILL tracks
            // follow1 + active follower, suppressedStopSubmissionIds rolled back, fresh receipt cleared.
            assert.equal(appB.isBusy(bCid), true, "B owner turn 1 must stay untouched");

            const bQueueAfterStop = (await appB.harness.snapshot(PeerQueueDoc, bCid, context))!
                .items;

            assert.ok(
                bQueueAfterStop.some((item) => String(item.submissionId) === follow1.submissionId),
                "B PeerQueueDoc must still retain queued A followUp after rejected Stop",
            );

            const proxyAfterRej = (await appA.harness.snapshot(
                PeerWorkerProxiesDoc,
                lead,
                context,
            ))!.items[addr]!;

            assert.ok(
                (proxyAfterRej.controlledSubmissionIds ?? []).includes(follow1.submissionId),
                "A must retain follow1 submissionId after rejected Stop",
            );
            assert.equal(
                proxyAfterRej.controlledRunActive,
                true,
                "A must keep controlledRunActive true after rejected Stop",
            );
            assert.ok(
                proxyAfterRej.followTaskId !== undefined,
                "A follower must remain alive after rejected Stop",
            );
            assert.equal(
                (proxyAfterRej.suppressedStopSubmissionIds ?? []).includes(follow1.submissionId),
                false,
                "rejected Team Stop must roll back suppressedStopSubmissionIds",
            );

            const callsAfterRej = (await appA.harness.snapshot(PeerWorkerCallsDoc, lead, context))!
                .items;

            assert.equal(
                Object.values(callsAfterRej).some(
                    (rec) => rec.op === "stop" && rec.status === "pending",
                ),
                false,
                "fresh rejected stop receipt must be cleared from PeerWorkerCallsDoc",
            );

            // 4. Release B owner turn 1 -> owner completes cleanly, then queued A followUp runs
            //    independently and reports EXACTLY ONCE with cost observed!
            ownerLatch1.release();
            const owner1Settled = await (await appB.harness.submission(
                ownerSub1.submissionId,
                context,
            ))!.wait(context);

            assert.equal(owner1Settled.status, "done");

            await until(async () => {
                const texts = await allUserEntryTexts(appA, lead);
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr
                ];

                return (
                    texts.some((t) => t.includes("QUEUED_FOLLOWUP_1_ANSWER")) &&
                    (p?.controlledSubmissionIds?.length ?? 0) === 0 &&
                    p?.followTaskId === undefined &&
                    !appA.isBusy(lead)
                );
            }, "queued followUp completed, reported once, and follower settled on A");

            const leadTexts1 = await allUserEntryTexts(appA, lead);
            const follow1Reports = leadTexts1.filter((t) => t.includes("QUEUED_FOLLOWUP_1_ANSWER"));

            assert.equal(
                follow1Reports.length,
                1,
                "queued followUp completion must be reported exactly once",
            );
            assert.equal(
                leadTexts1.some((t) => t.includes("LOCAL_OWNER_1_DONE")),
                false,
                "B local owner turn must never be reported to A",
            );

            const proxyAfterFollow1 = (await appA.harness.snapshot(
                PeerWorkerProxiesDoc,
                lead,
                context,
            ))!.items[addr]!;

            assert.ok(
                (proxyAfterFollow1.countedSpendUsd ?? 0) >= 0.07 - 1e-6,
                `expected countedSpendUsd >= 0.07, got ${String(proxyAfterFollow1.countedSpendUsd)}`,
            );
            assert.ok(
                appA.spend.budgetSpent(lead) >= 0.07 - 1e-6,
                `expected lead budgetSpent >= 0.07, got ${String(appA.spend.budgetSpent(lead))}`,
            );

            // 5. Prove budget-stop path remains eligible AND rejected Team Stop does NOT suppress
            //    a subsequent independent legitimate budget stop on the same submission!
            const ownerSub2 = await appB.commands.submit(bCid, ownerB, {
                text: "LOCAL_OWNER_TURN_2",
                requestId: "b-owner-turn-2",
            });

            await ownerStarted2;

            const follow2 = await appA.peerAgentSessions.send(
                lead,
                {
                    to: addr,
                    message: "QUEUED_EXPENSIVE_FOLLOWUP",
                    steer: false,
                    surface: "team",
                },
                "rej-stop-send-follow-2",
            );

            await assert.rejects(
                () =>
                    appA.peerAgentSessions.stop(
                        lead,
                        { to: addr, surface: "team" },
                        "rej-stop-normal-2",
                    ),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "OPERATION_CANCELLED",
            );

            const proxyAfterRej2 = (await appA.harness.snapshot(
                PeerWorkerProxiesDoc,
                lead,
                context,
            ))!.items[addr]!;

            assert.ok(
                (proxyAfterRej2.controlledSubmissionIds ?? []).includes(follow2.submissionId),
                "follow2 must remain tracked after rejected Team Stop",
            );
            assert.equal(
                (proxyAfterRej2.suppressedStopSubmissionIds ?? []).includes(follow2.submissionId),
                false,
                "rejected Team Stop must NOT leave follow2 suppressed",
            );

            ownerLatch2.release();
            const owner2Settled = await (await appB.harness.submission(
                ownerSub2.submissionId,
                context,
            ))!.wait(context);

            assert.equal(owner2Settled.status, "done");
            await round2Entered;

            // Round 1 spent $0.20 (total $0.27 >= $0.25 lead budget) -> A's budget enforcement
            // MUST stop follow2 mid-run WITHOUT releasing round2Latch!
            await until(
                () => appA.spend.budgetSpent(lead) >= 0.25 && !appB.isBusy(bCid),
                "A detected mid-run budget overrun and stopped queued followUp 2 before round 2",
            );

            // Lift A's lead budget so the held budget-stop report delivers to `lead` and verify
            // it was NOT suppressed by the earlier rejected Team Stop!
            await appA.spend.setSessionBudget(ownerA, lead, 5.0);

            await until(async () => {
                const texts = await allUserEntryTexts(appA, lead);
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr
                ];

                return (
                    texts.some((t) => t.includes("was stopped before it finished")) &&
                    (p?.controlledSubmissionIds?.length ?? 0) === 0 &&
                    p?.followTaskId === undefined &&
                    !appA.isBusy(lead)
                );
            }, "independent budget-stop report delivered once and follower settled");

            const leadTexts2 = await allUserEntryTexts(appA, lead);

            assert.equal(
                leadTexts2.filter((t) => t.includes("was stopped before it finished")).length,
                1,
                "independent budget-stop report must be delivered exactly once (not suppressed by earlier rejected Team Stop)",
            );
            assert.equal(
                leadTexts2.some((t) => t.includes("EXPENSIVE_ROUND2_SHOULD_BE_STOPPED")),
                false,
                "round 2 answer must never be produced after budget stop",
            );
        } finally {
            ownerLatch1.release();
            ownerLatch2.release();
            round2Latch.release();
            await disposeBag(bag);
        }
    });

    test("budget-stop cancellation backs off without touching B owner or busy-looping, resumes after owner finishes, and handles A restart + partial withdrawal + concurrent submissions", async () => {
        const bag = makeBag();
        const clock = fakeClock();
        const ownerLatch1 = createLatch();
        const ownerLatch2 = createLatch();
        const activeLatch = createLatch();
        const queuedOverBudgetLatch = createLatch();

        bag.latches.push(ownerLatch1, ownerLatch2, activeLatch, queuedOverBudgetLatch);

        let ownerStarted1Resolve: (() => void) | undefined;
        const ownerStarted1 = new Promise<void>((resolve) => {
            ownerStarted1Resolve = resolve;
        });
        let ownerStarted2Resolve: (() => void) | undefined;
        const ownerStarted2 = new Promise<void>((resolve) => {
            ownerStarted2Resolve = resolve;
        });
        let activeStartedResolve: (() => void) | undefined;
        const activeStarted = new Promise<void>((resolve) => {
            activeStartedResolve = resolve;
        });

        const baseTransport = createNodePeerTransport();
        const stopCalls: { path: string; status?: number }[] = [];
        const spyTransport: PeerTransport = {
            async send(req: PeerTransportRequest): Promise<PeerTransportResponse> {
                const isStop = req.method === "POST" && req.path.endsWith("/stop");

                try {
                    const res = await baseTransport.send(req);

                    if (isStop) {
                        stopCalls.push({ path: req.path, status: res.status });
                    }

                    return res;
                } catch (error) {
                    if (isStop) {
                        stopCalls.push({ path: req.path });
                    }

                    throw error;
                }
            },
        };

        const driverA1 = makeToolDriverModel();
        const driverA2 = makeToolDriverModel();
        const fauxB = fauxProvider({
            tokensPerSecond: 2_000,
            models: [{ id: "faux-1" }],
        });
        const nextCosts: number[] = [];

        fauxB.setResponses(
            Array.from(
                { length: 60 },
                () => async (ctx: unknown, opts?: { signal?: AbortSignal }) => {
                    const messages = (ctx as { messages: readonly Record<string, unknown>[] })
                        .messages;
                    const last = messages.at(-1);
                    const text =
                        typeof last?.content === "string"
                            ? last.content
                            : Array.isArray(last?.content)
                              ? (last.content as { type?: string; text?: string }[])
                                    .flatMap((p) =>
                                        p.type === "text" && typeof p.text === "string"
                                            ? [p.text]
                                            : [],
                                    )
                                    .join("")
                              : "";

                    if (text.includes("LOCAL_OWNER_BUDGET_HOLD")) {
                        ownerStarted1Resolve?.();
                        await waitLatchOrAbort(ownerLatch1, opts?.signal);
                        nextCosts.push(0.01);

                        return fauxAssistantMessage([fauxText("OWNER_BUDGET_TURN_DONE")]);
                    }

                    if (text.includes("QUEUED_OVER_BUDGET_1")) {
                        await waitLatchOrAbort(queuedOverBudgetLatch, opts?.signal);
                        nextCosts.push(0.05);

                        return fauxAssistantMessage([fauxText("OVER_BUDGET_SHOULD_NOT_COMPLETE")]);
                    }

                    if (text.includes("LOCAL_OWNER_RESTART_HOLD")) {
                        ownerStarted2Resolve?.();
                        await waitLatchOrAbort(ownerLatch2, opts?.signal);
                        nextCosts.push(0.01);

                        return fauxAssistantMessage([fauxText("OWNER_RESTART_TURN_DONE")]);
                    }

                    if (text.includes("QUEUED_AFTER_RESTART")) {
                        nextCosts.push(0.04);

                        return fauxAssistantMessage([fauxText("RESTART_FOLLOWUP_DONE_999")]);
                    }

                    if (text.includes("HOLD_ACTIVE_FOR_SUBSET")) {
                        activeStartedResolve?.();
                        await waitLatchOrAbort(activeLatch, opts?.signal);
                        nextCosts.push(0.03);

                        return fauxAssistantMessage([fauxText("SUBSET_ACTIVE_SHOULD_BE_STOPPED")]);
                    }

                    if (text.includes("QUEUED_TO_BE_WITHDRAWN")) {
                        nextCosts.push(0.03);

                        return fauxAssistantMessage([fauxText("WITHDRAWN_SHOULD_NEVER_RUN")]);
                    }

                    if (text.includes("CONCURRENT_NEW_SUBMISSION")) {
                        nextCosts.push(0.03);

                        return fauxAssistantMessage([fauxText("CONCURRENT_NEW_ANSWER_555")]);
                    }

                    nextCosts.push(0.05);

                    return fauxAssistantMessage([fauxText("BUDGET_INIT_DONE")]);
                },
            ),
        );

        const patchCost = (message: unknown, costUsd: number) => {
            if (
                message !== null &&
                typeof message === "object" &&
                "usage" in message &&
                message.usage !== null &&
                typeof message.usage === "object" &&
                "cost" in message.usage &&
                message.usage.cost !== null &&
                typeof message.usage.cost === "object"
            ) {
                (message.usage.cost as { total: number }).total = costUsd;
            }
        };

        const rawStream = fauxB.provider.stream;

        const billedStream: typeof rawStream = (model, ctx, opts) => {
            const inner = rawStream(model, ctx, opts);
            let appliedCost: number | undefined;

            const takeCost = () => {
                if (appliedCost === undefined) {
                    appliedCost = nextCosts.shift() ?? 0;
                }

                return appliedCost;
            };

            return {
                [Symbol.asyncIterator]() {
                    const it = inner[Symbol.asyncIterator]();

                    return {
                        async next() {
                            const step = await it.next();

                            if (!step.done && step.value.type === "done") {
                                patchCost(step.value.message, takeCost());
                            }

                            return step;
                        },
                        return: it.return?.bind(it),
                        throw: it.throw?.bind(it),
                    };
                },
                async result() {
                    const msg = await inner.result();

                    patchCost(msg, takeCost());

                    return msg;
                },
            } as unknown as typeof inner;
        };

        const billedProviderB: typeof fauxB.provider = {
            ...fauxB.provider,
            stream: billedStream,
            streamSimple: billedStream,
        };

        const dirA = join(root, "s3-budget-cancel-a");
        const dirB = join(root, "s3-budget-cancel-b");

        try {
            let appA = await openDisposableApp(bag, dirA, driverA1.model.provider, {
                now: clock.now,
                peerDisplayName: "Home A",
                peerTransport: spyTransport,
                peerWorkerFollowOptions: { pollWaitMs: 80, backoffBaseMs: 25, holdMs: 50 },
            });
            const appB = await openDisposableApp(bag, dirB, billedProviderB, {
                now: clock.now,
                peerDisplayName: "Budget Cancel Box",
                peerFolderBindings: { Workspace: work },
            });

            appA.config.subagentModels = [ALLOWED_MODEL];
            appB.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            appB.enablePeers();

            let serverA = await startDisposableServer(bag, appA);
            const serverB = await startDisposableServer(bag, appB);

            await pairApps({ appA, baseA: serverA.base, appB, baseB: serverB.base }, "drive", {
                maxSpendUsd: 5.0,
            });

            const ownerA = ownerOf(appA);
            const ownerB = ownerOf(appB);
            const lead = await createAttributedSession(appA, ownerA, "Budget Cancel Lead");

            // 1. Initial worker turn ($0.05) completes and settles.
            const started = await appA.peerAgentSessions.start(
                lead,
                {
                    on: "Budget Cancel Box",
                    folder: "Workspace",
                    title: "Budget Sibling Worker",
                    message: "INITIAL_BUDGET_WORKER",
                    surface: "team",
                },
                "bstop-start-1",
            );
            const addr = started.address;
            const bCid = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))!.items[
                addr
            ]!.remoteSessionId as unknown as ConversationId;

            await until(async () => {
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr
                ];

                return (
                    !appB.isBusy(bCid) &&
                    p?.followTaskId === undefined &&
                    appA.spend.budgetSpent(lead) >= 0.05 &&
                    !appA.isBusy(lead)
                );
            }, "initial worker turn settled with $0.05 spend");

            // 2. Part A — Budget-stop sibling cancellation while B owner runs + A followUp queued:
            //    Must NOT clear tracking, must NOT touch B owner, must NOT busy-loop retry, and
            //    MUST immediately withdraw/stop A's queued item once B owner's turn finishes!
            const ownerSub1 = await appB.commands.submit(bCid, ownerB, {
                text: "LOCAL_OWNER_BUDGET_HOLD",
                requestId: "b-owner-budget-1",
            });

            await ownerStarted1;

            const overBudgetFollow = await appA.peerAgentSessions.send(
                lead,
                {
                    to: addr,
                    message: "QUEUED_OVER_BUDGET_1",
                    steer: false,
                    surface: "team",
                },
                "bstop-send-queued-1",
            );

            stopCalls.length = 0;

            // Drop lead budget to $0.01 (already over budget at $0.05!) -> triggers stopOverBudgetWorkers.
            await appA.spend.setSessionBudget(ownerA, lead, 0.01);

            await until(
                () => stopCalls.length >= 1,
                "initial budget stop sent and rejected by B while owner is active",
            );
            assert.equal(stopCalls[0]?.status, 409, "B must reject budget stop while owner runs");
            assert.equal(appB.isBusy(bCid), true, "B owner turn must stay untouched");

            const proxyAfterBudgetCancel = (await appA.harness.snapshot(
                PeerWorkerProxiesDoc,
                lead,
                context,
            ))!.items[addr]!;

            assert.ok(
                (proxyAfterBudgetCancel.controlledSubmissionIds ?? []).includes(
                    overBudgetFollow.submissionId,
                ),
                "budget-stop cancellation must retain controlledSubmissionIds",
            );
            assert.equal(
                proxyAfterBudgetCancel.controlledRunActive,
                true,
                "budget-stop cancellation must NOT clear controlledRunActive",
            );
            assert.ok(
                proxyAfterBudgetCancel.followTaskId !== undefined,
                "follower must remain alive after budget-stop cancellation",
            );

            // Repeated budget checks & follower poll cycles while B owner stays active MUST NOT busy-loop!
            appA.spend.checkOverLimit();
            await appA.peerAgentSessions.stopOverBudgetWorkers();
            await new Promise((resolve) => setTimeout(resolve, 250));
            appA.spend.checkOverLimit();
            await appA.peerAgentSessions.stopOverBudgetWorkers();

            assert.equal(
                stopCalls.length,
                1,
                `budget stop must back off without busy-looping while B owner runs (got ${stopCalls.length} stop calls)`,
            );
            assert.equal(appB.isBusy(bCid), true, "B owner turn still untouched");

            // Release B owner turn -> B owner finishes cleanly -> B's run.ended wakes A's follower ->
            // A immediately retries budget stop and withdraws/stops `overBudgetFollow`!
            ownerLatch1.release();
            const owner1Settled = await (await appB.harness.submission(
                ownerSub1.submissionId,
                context,
            ))!.wait(context);

            assert.equal(owner1Settled.status, "done");

            await until(async () => {
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr
                ];
                const q = (await appB.harness.snapshot(PeerQueueDoc, bCid, context))?.items ?? [];

                return (
                    stopCalls.length >= 2 &&
                    !appB.isBusy(bCid) &&
                    q.length === 0 &&
                    (p?.controlledSubmissionIds?.length ?? 0) === 0
                );
            }, "budget stop resumed once B owner finished and cleared queued/aborted work on B");

            // Lift lead budget so any held budget-stop report delivers cleanly and follower exits.
            await appA.spend.setSessionBudget(ownerA, lead, 10.0);

            await until(async () => {
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr
                ];

                return p?.followTaskId === undefined && !appA.isBusy(lead);
            }, "follower settled cleanly after lifting lead budget");

            const bTextsAfterBudgetStop = await allUserEntryTexts(appA, lead);

            assert.equal(
                bTextsAfterBudgetStop.some((t) => t.includes("OVER_BUDGET_SHOULD_NOT_COMPLETE")),
                false,
                "over-budget queued turn must never complete its answer",
            );

            // 3. Part B — A restart right after rejected normal Stop retains durable queue/tracking
            //    and delivers independent completion + cost once after A reopens!

            const ownerSub2 = await appB.commands.submit(bCid, ownerB, {
                text: "LOCAL_OWNER_RESTART_HOLD",
                requestId: "b-owner-restart-2",
            });

            await ownerStarted2;

            const restartFollow = await appA.peerAgentSessions.send(
                lead,
                {
                    to: addr,
                    message: "QUEUED_AFTER_RESTART",
                    steer: false,
                    surface: "team",
                },
                "bstop-send-restart-1",
            );

            await assert.rejects(
                () =>
                    appA.peerAgentSessions.stop(
                        lead,
                        { to: addr, surface: "team" },
                        "bstop-rej-before-restart",
                    ),
                (err: unknown) =>
                    err instanceof PeerProtocolError && err.code === "OPERATION_CANCELLED",
            );

            // Shut down and reopen A on the same SQLite directory while B owner is still held!
            await appA.close();
            bag.apps = bag.apps.filter((a) => a !== appA);
            await new Promise<void>((resolve) => {
                serverA.server.closeAllConnections?.();
                serverA.server.close(() => resolve());
            });
            bag.servers = bag.servers.filter((s) => s !== serverA.server);

            appA = await openDisposableApp(bag, dirA, driverA2.model.provider, {
                now: clock.now,
                peerDisplayName: "Home A",
                peerTransport: spyTransport,
                peerWorkerFollowOptions: { pollWaitMs: 80, backoffBaseMs: 25, holdMs: 50 },
            });
            appA.config.subagentModels = [ALLOWED_MODEL];
            appA.enablePeers();
            serverA = await startDisposableServer(bag, appA);

            const proxyAfterRestart = (await appA.harness.snapshot(
                PeerWorkerProxiesDoc,
                lead,
                context,
            ))!.items[addr]!;

            assert.ok(
                (proxyAfterRestart.controlledSubmissionIds ?? []).includes(
                    restartFollow.submissionId,
                ),
                "reopened A must still track queued followUp after rejected Stop",
            );
            assert.equal(
                (proxyAfterRestart.suppressedStopSubmissionIds ?? []).includes(
                    restartFollow.submissionId,
                ),
                false,
                "reopened A must not have stale suppression from rejected Stop",
            );

            // Release B owner turn 2 -> queued followUp completes and reopened A reports it ONCE with cost!
            ownerLatch2.release();
            const owner2Settled = await (await appB.harness.submission(
                ownerSub2.submissionId,
                context,
            ))!.wait(context);

            assert.equal(owner2Settled.status, "done");

            await until(async () => {
                const texts = await allUserEntryTexts(appA, lead);
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr
                ];

                return (
                    texts.some((t) => t.includes("RESTART_FOLLOWUP_DONE_999")) &&
                    (p?.controlledSubmissionIds?.length ?? 0) === 0 &&
                    p?.followTaskId === undefined &&
                    !appA.isBusy(lead)
                );
            }, "reopened A follower observed independent completion and settled");

            const textsAfterRestart = await allUserEntryTexts(appA, lead);

            assert.equal(
                textsAfterRestart.filter((t) => t.includes("RESTART_FOLLOWUP_DONE_999")).length,
                1,
                "completion after rejected Stop + A restart must be reported exactly once",
            );
            assert.ok(
                appA.spend.budgetSpent(lead) >= 0.09 - 1e-6,
                `expected lead budgetSpent >= 0.09 after restart completion, got ${String(appA.spend.budgetSpent(lead))}`,
            );

            // 4. Part C — Partial withdrawal subset (`E = [S_active, S_queued]`, `stopped: true,
            //    withdrawn: 1`) reconciles S_queued ONLY once S_active independently settles via
            //    `run.ended`, and concurrent new submission `S_new` runs and reports cleanly!
            const stopReportsBeforePartC = textsAfterRestart.filter((t) =>
                t.includes("was stopped before it finished"),
            ).length;
            const activeSend = await appA.peerAgentSessions.send(
                lead,
                {
                    to: addr,
                    message: "HOLD_ACTIVE_FOR_SUBSET",
                    steer: false,
                    surface: "team",
                },
                "bstop-subset-active",
            );

            await activeStarted;
            assert.equal(appB.isBusy(bCid), true);

            const queuedSend = await appA.peerAgentSessions.send(
                lead,
                {
                    to: addr,
                    message: "QUEUED_TO_BE_WITHDRAWN",
                    steer: false,
                    surface: "team",
                },
                "bstop-subset-queued",
            );

            const subsetStop = await appA.peerAgentSessions.stop(
                lead,
                { to: addr, surface: "team" },
                "bstop-subset-stop-1",
            );

            assert.equal(subsetStop.stopped, true);
            assert.equal(subsetStop.withdrawn, 1);

            // Immediately queue a brand-new concurrent submission while `subsetStop`'s `run.ended`
            // is reconciling: it must NEVER be pruned or suppressed!
            const concurrentSend = await appA.peerAgentSessions.send(
                lead,
                {
                    to: addr,
                    message: "CONCURRENT_NEW_SUBMISSION",
                    steer: false,
                    surface: "team",
                },
                "bstop-concurrent-new",
            );

            await until(async () => {
                const texts = await allUserEntryTexts(appA, lead);
                const p = (await appA.harness.snapshot(PeerWorkerProxiesDoc, lead, context))?.items[
                    addr
                ];

                return (
                    texts.some((t) => t.includes("CONCURRENT_NEW_ANSWER_555")) &&
                    (p?.controlledSubmissionIds?.length ?? 0) === 0 &&
                    p?.pendingWithdrawnStops === undefined &&
                    p?.followTaskId === undefined &&
                    !appA.isBusy(lead)
                );
            }, "partial withdrawal reconciled cleanly and concurrent new submission reported once");

            const finalTexts = await allUserEntryTexts(appA, lead);

            assert.equal(
                finalTexts.filter((t) => t.includes("CONCURRENT_NEW_ANSWER_555")).length,
                1,
                "concurrent new submission after partial-withdrawal Stop must be reported once",
            );
            assert.equal(
                finalTexts.some((t) => t.includes("WITHDRAWN_SHOULD_NEVER_RUN")),
                false,
                "withdrawn queued submission must never run",
            );
            assert.equal(
                finalTexts.filter((t) => t.includes("was stopped before it finished")).length,
                stopReportsBeforePartC,
                "intentional Team subset stop must remain suppressed",
            );
            assert.notEqual(activeSend.submissionId, queuedSend.submissionId);
            assert.notEqual(queuedSend.submissionId, concurrentSend.submissionId);
        } finally {
            ownerLatch1.release();
            ownerLatch2.release();
            activeLatch.release();
            queuedOverBudgetLatch.release();
            await disposeBag(bag);
        }
    });
});
