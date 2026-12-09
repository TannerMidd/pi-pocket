// M3 slice 3c: home server A's typed, owner-only, single-origin human P1 peer relay
// (`status`, `sessions`, `entries`, `events`, `folders`, `models`, `start`, `message`, `stop`,
// `archive`), safe Open-on-machine metadata, capability+grant enforcement, partitioned caches,
// signed malicious-B DTO validation/redaction/bounds/backoff, link isolation, local session
// independence, explicit same-intent operationKey reconciliation, wait cancellation, and
// JSON/nosniff/CSP invariants on disposable loopback apps and fake transports.
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { PocketApp, type OpenOptions } from "../src/server/app.ts";
import { createHandler } from "../src/server/http.ts";
import {
    ceilingFromPreset,
    createNodePeerTransport,
    formatPeerOperationKey,
    generateEphemeralPeerIdentity,
    GENERIC_PEER_MODEL_ERROR,
    GENERIC_PEER_RUN_FAILURE,
    PAIRING_STRING_PREFIX,
    PEER_CAPABILITY_EVENTS_V1,
    PEER_CAPABILITY_FENCE_V1,
    PEER_CAPABILITY_PAIR_V1,
    PEER_CAPABILITY_READ_V1,
    PEER_CAPABILITY_SESSIONS_V1,
    peerAuditPath,
    peerLinksPath,
    type OutboundPairResult,
    type OutboundProbeResult,
    type PeerLinkStatusSnapshot,
    type PeerProtocolErrorCode,
    type PeerTransport,
    type PeerTransportRequest,
    type PeerTransportResponse,
    type RelayedAllPeerSessionsResponse,
    type RelayedPeerArchiveResponse,
    type RelayedPeerEntriesResponse,
    type RelayedPeerEventsResponse,
    type RelayedPeerFoldersResponse,
    type RelayedPeerMessageResponse,
    type RelayedPeerModelsResponse,
    type RelayedPeerSessionsResponse,
    type RelayedPeerStartResponse,
    type RelayedPeerStopResponse,
} from "../src/server/peers/index.ts";
import { cleanUp, home, root, scriptedModel, until, work } from "./helpers.ts";

const context = BACKGROUND_CONTEXT;
const ALLOWED_MODEL = "faux/faux-1";

const openServers = new Set<Server>();
const openApps = new Set<PocketApp>();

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

function fakeClock(startMs = 1_765_000_000_000) {
    let current = startMs;

    return {
        now: () => current,
        advance(ms: number) {
            current += ms;
        },
    };
}

interface FauxTranscriptContext {
    readonly messages?: readonly { readonly role?: string; readonly content?: unknown }[];
}

function extractText(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }

    if (!Array.isArray(content)) {
        return "";
    }

    return content
        .map((part) =>
            part !== null &&
            typeof part === "object" &&
            "text" in part &&
            typeof (part as { text?: unknown }).text === "string"
                ? (part as { text: string }).text
                : "",
        )
        .join("\n");
}

function lastUserMessage(request: FauxTranscriptContext): string {
    const messages = request.messages ?? [];

    for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === "user") {
            return extractText(messages[i]?.content);
        }
    }

    return "";
}

function wrapProviderWithCost(
    model: ReturnType<typeof scriptedModel>,
    costOf?: (lastUserText: string) => number,
) {
    if (costOf === undefined) {
        return model.provider;
    }

    const wrapStream = (
        orig: (...args: unknown[]) => {
            [Symbol.asyncIterator](): AsyncIterator<{ type?: string; message?: unknown }>;
            result(): Promise<Record<string, unknown>>;
        },
    ) => {
        return (...args: unknown[]) => {
            const raw = orig(...args);
            const ctx = args[1] as FauxTranscriptContext | undefined;
            const lastText = ctx === undefined ? "" : lastUserMessage(ctx);
            const cost = costOf(lastText);

            if (cost <= 0) {
                return raw;
            }

            const applyUsage = (msg: Record<string, unknown> | undefined) => {
                if (msg === undefined) {
                    return msg;
                }

                const existing = (msg.usage as Record<string, unknown> | undefined) ?? {};

                return {
                    ...msg,
                    usage: {
                        input: typeof existing.input === "number" ? existing.input : 100,
                        output: typeof existing.output === "number" ? existing.output : 50,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens:
                            typeof existing.totalTokens === "number" ? existing.totalTokens : 150,
                        cost: {
                            input: cost,
                            output: 0,
                            cacheRead: 0,
                            cacheWrite: 0,
                            total: cost,
                        },
                    },
                };
            };

            return {
                async *[Symbol.asyncIterator]() {
                    for await (const event of raw) {
                        if (event.type === "done" && event.message !== undefined) {
                            yield {
                                ...event,
                                message: applyUsage(event.message as Record<string, unknown>),
                            };
                        } else {
                            yield event;
                        }
                    }
                },
                async result() {
                    return applyUsage(await raw.result())!;
                },
            };
        };
    };

    return {
        ...model.provider,
        stream: wrapStream(model.provider.stream as unknown as (...args: unknown[]) => never),
        streamSimple: wrapStream(
            model.provider.streamSimple as unknown as (...args: unknown[]) => never,
        ),
    } as unknown as ReturnType<typeof scriptedModel>["provider"];
}

async function openTestApp(
    dataDir: string,
    options: Partial<OpenOptions> & {
        readonly model?: ReturnType<typeof scriptedModel>;
        readonly costOf?: (lastUserText: string) => number;
    } = {},
): Promise<PocketApp> {
    const { model: customModel, costOf, ...rest } = options;
    const model = customModel ?? scriptedModel();
    const provider = wrapProviderWithCost(model, costOf);
    const app = await PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(provider),
        home,
        ...rest,
    });

    openApps.add(app);

    return app;
}

async function closeApp(app: PocketApp): Promise<void> {
    if (!openApps.has(app)) {
        return;
    }

    openApps.delete(app);
    await app.close();
}

async function startAppServer(app: PocketApp): Promise<{
    server: Server;
    port: number;
    base: string;
}> {
    const server = createServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    openServers.add(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return { server, port, base: `http://127.0.0.1:${port}` };
}

async function closeServer(server: Server): Promise<void> {
    if (!openServers.has(server)) {
        return;
    }

    openServers.delete(server);
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function apiCall<T = unknown>(
    base: string,
    token: string | undefined,
    path: string,
    options: { method?: string; body?: unknown; csrf?: boolean; signal?: AbortSignal } = {},
): Promise<{
    status: number;
    headers: Headers;
    data: T;
    text: string;
}> {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const headers: Record<string, string> = {};

    if (token !== undefined) {
        headers.authorization = `Bearer ${token}`;
    }

    if (options.csrf !== false && method !== "GET") {
        headers["x-pocket"] = "1";
    }

    if (options.body !== undefined) {
        headers["content-type"] = "application/json";
    }

    const res = await fetch(`${base}${path}`, {
        method,
        headers,
        signal: options.signal,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await res.text();
    let data: unknown = text;

    try {
        data = JSON.parse(text);
    } catch {
        // non-JSON
    }

    return { status: res.status, headers: res.headers, data: data as T, text };
}

async function rawHttpCall(
    port: number,
    rawPath: string,
    options: { method?: string; token?: string; csrf?: boolean; body?: string } = {},
): Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: string;
}> {
    const method = options.method ?? "GET";
    const headers: Record<string, string> = {};

    if (options.token !== undefined) {
        headers.authorization = `Bearer ${options.token}`;
    }

    if (options.csrf !== false && method !== "GET") {
        headers["x-pocket"] = "1";
    }

    if (options.body !== undefined) {
        headers["content-type"] = "application/json";
        headers["content-length"] = String(Buffer.byteLength(options.body, "utf8"));
    }

    return await new Promise((resolve, reject) => {
        const req = httpRequest(
            {
                hostname: "127.0.0.1",
                port,
                method,
                path: rawPath,
                headers,
            },
            (res) => {
                const chunks: Buffer[] = [];

                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () => {
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString("utf8"),
                    });
                });
            },
        );

        req.on("error", reject);

        if (options.body !== undefined) {
            req.end(options.body);
        } else {
            req.end();
        }
    });
}

function assertJsonNosniff(headers: Headers): void {
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(headers.get("cache-control"), "no-store");
    assert.equal(headers.get("x-content-type-options"), "nosniff");
}

function extractPairingSecret(pairingString: string): string {
    const raw = Buffer.from(
        pairingString.slice(PAIRING_STRING_PREFIX.length),
        "base64url",
    ).toString("utf8");

    return (JSON.parse(raw) as { s: string }).s;
}

async function pairConfirmAndProbe(params: {
    baseA: string;
    ownerA: string;
    baseB: string;
    ownerB: string;
    appA: PocketApp;
    preset: "watch" | "orchestrate" | "drive";
    folderBindings?: Readonly<Record<string, string>>;
    overrides?: Record<string, unknown>;
    skipProbe?: boolean;
}): Promise<{ linkId: string; pairingString: string; rawSecret: string }> {
    const offerRes = await apiCall<{ pairingString: string }>(
        params.baseB,
        params.ownerB,
        "/api/peers/offers",
        {
            method: "POST",
            body: {
                endpoint: params.baseB,
                preset: params.preset,
                ...(params.folderBindings === undefined
                    ? {}
                    : { folderBindings: params.folderBindings }),
                ...(params.overrides === undefined ? {} : { overrides: params.overrides }),
            },
        },
    );

    assert.equal(offerRes.status, 201);

    const pairingString = offerRes.data.pairingString;
    const rawSecret = extractPairingSecret(pairingString);
    const pairRes = await apiCall<OutboundPairResult>(
        params.baseA,
        params.ownerA,
        "/api/peers/outgoing/pair",
        {
            method: "POST",
            body: { pairingString },
        },
    );

    assert.equal(pairRes.status, 201);

    const linkId = pairRes.data.link.linkId;
    const confirmRes = await apiCall(
        params.baseB,
        params.ownerB,
        `/api/peers/pending/${linkId}/confirm`,
        {
            method: "POST",
            body: { fingerprint: params.appA.peerService()!.publicIdentity().fingerprint },
        },
    );

    assert.equal(confirmRes.status, 200);

    if (params.skipProbe !== true) {
        const probeRes = await apiCall<OutboundProbeResult>(
            params.baseA,
            params.ownerA,
            `/api/peers/outgoing/${linkId}/probe`,
            { method: "POST", body: {} },
        );

        assert.equal(probeRes.status, 200);
        assert.equal(probeRes.data.ok, true);
    }

    return { linkId, pairingString, rawSecret };
}

after(async () => {
    for (const server of [...openServers]) {
        await closeServer(server).catch(() => {});
    }

    for (const app of [...openApps]) {
        await closeApp(app).catch(() => {});
    }

    cleanUp();
});

describe("M3 slice 3c: A's typed owner-only human relay (two-app loopback happy path & reconciliation)", () => {
    test("end-to-end status, discovery, start, list, entries, events long-poll, message, stop-past-spend, archive, approval-on-machine, and same-intent replay", async () => {
        const clock = fakeClock();
        const dirA = join(root, "s3c-e2e-a");
        const dirB = join(root, "s3c-e2e-b");
        const folderWork = join(root, "s3c-e2e-folder-work");

        mkdirSync(folderWork, { recursive: true });

        let holdLatch: Latch | undefined;
        let holdStarted: Latch | undefined;
        const modelB = scriptedModel(async (req, options) => {
            const text = lastUserMessage(req as FauxTranscriptContext);

            if (text.includes("HOLD_ME")) {
                holdStarted?.release();
                await new Promise<void>((resolve, reject) => {
                    const onAbort = () => reject(new Error("aborted"));

                    options?.signal?.addEventListener("abort", onAbort, { once: true });
                    void holdLatch?.promise.then(() => {
                        options?.signal?.removeEventListener("abort", onAbort);
                        resolve();
                    });
                });

                return fauxAssistantMessage([fauxText("hold released")]);
            }

            if (text.includes("SPEND_NOW")) {
                return fauxAssistantMessage([fauxText("expensive reply")]);
            }

            return fauxAssistantMessage([fauxText(`peer-b-echo: ${text.slice(-24)}`)]);
        });

        const wireCapture: { req: PeerTransportRequest; res: PeerTransportResponse }[] = [];
        const realTransport = createNodePeerTransport();
        const observingTransport: PeerTransport = {
            async send(req) {
                const res = await realTransport.send(req);

                wireCapture.push({ req, res });

                return res;
            },
        };

        const appB = await openTestApp(dirB, {
            now: clock.now,
            model: modelB,
            costOf: (text) => (text.includes("SPEND_NOW") ? 0.1 : 0.001),
        });
        const appA = await openTestApp(dirA, {
            now: clock.now,
            peerTransport: observingTransport,
        });
        const srvB = await startAppServer(appB);
        const srvA = await startAppServer(appA);

        try {
            appA.enablePeers();
            appB.enablePeers();

            const ownerA = appA.config.ownerToken;
            const ownerB = appB.config.ownerToken;
            const { linkId, pairingString, rawSecret } = await pairConfirmAndProbe({
                baseA: srvA.base,
                ownerA,
                baseB: srvB.base,
                ownerB,
                appA,
                preset: "drive",
                folderBindings: { work: folderWork },
                overrides: {
                    folders: ["work"],
                    models: [ALLOWED_MODEL],
                    maxSpendUsd: 0.05,
                },
            });

            // 1. Non-blocking status + safe Open-on-machine metadata (zero credentials/query/hash)
            const statusAllRes = await apiCall<{ peers: PeerLinkStatusSnapshot[] }>(
                srvA.base,
                ownerA,
                "/api/peers/outgoing/status",
            );

            assert.equal(statusAllRes.status, 200);
            assertJsonNosniff(statusAllRes.headers);
            assert.equal(statusAllRes.data.peers.length, 1);
            const peerStatus = statusAllRes.data.peers[0]!;

            assert.equal(peerStatus.linkId, linkId);
            assert.equal(peerStatus.state, "ready");
            assert.equal(peerStatus.endpointProbed, true);
            assert.deepEqual(peerStatus.openOnMachine, {
                available: true,
                origin: srvB.base,
                url: `${srvB.base}/`,
                machineName: peerStatus.peerName,
            });
            assert.equal(peerStatus.actions.canStart, true);
            assert.equal(peerStatus.actions.canMessage, true);
            assert.equal(peerStatus.actions.canStop, true);
            assert.equal(peerStatus.actions.canArchive, true);
            assert.equal(peerStatus.actions.canApprove, false);
            assert.equal(peerStatus.actions.canWorktree, false);

            const statusOneRes = await apiCall<{ status: PeerLinkStatusSnapshot }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/status`,
            );

            assert.equal(statusOneRes.status, 200);
            assert.equal(statusOneRes.data.status.state, "ready");

            // 2. Discover folders (label-only, NEVER local path) & models (cached + ?refresh=1)
            const wireBeforeFolders = wireCapture.length;
            const foldersRes = await apiCall<RelayedPeerFoldersResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/folders`,
            );

            assert.equal(foldersRes.status, 200);
            assertJsonNosniff(foldersRes.headers);
            assert.deepEqual(foldersRes.data.folders, [{ label: "work" }]);
            assert.equal(foldersRes.data.cached, false);
            assert.equal(foldersRes.text.includes(folderWork), false);
            assert.equal(wireCapture.length, wireBeforeFolders + 1);

            const foldersCachedRes = await apiCall<RelayedPeerFoldersResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/folders`,
            );

            assert.equal(foldersCachedRes.status, 200);
            assert.equal(foldersCachedRes.data.cached, true);
            assert.equal(wireCapture.length, wireBeforeFolders + 1);

            const foldersRefreshedRes = await apiCall<RelayedPeerFoldersResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/folders?refresh=1`,
            );

            assert.equal(foldersRefreshedRes.status, 200);
            assert.equal(foldersRefreshedRes.data.cached, false);
            assert.equal(wireCapture.length, wireBeforeFolders + 2);

            const modelsRes = await apiCall<RelayedPeerModelsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/models`,
            );

            assert.equal(modelsRes.status, 200);
            assert.equal(modelsRes.data.cached, false);
            assert.equal(modelsRes.data.models.length, 1);
            assert.equal(modelsRes.data.models[0]!.id, ALLOWED_MODEL);

            const modelsCachedRes = await apiCall<RelayedPeerModelsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/models`,
            );

            assert.equal(modelsCachedRes.data.cached, true);

            // 3. Initial events cursor + concurrent long-poll woken by remote start
            const initEventsRes = await apiCall<RelayedPeerEventsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/events`,
            );

            assert.equal(initEventsRes.status, 200);
            const startCursor = initEventsRes.data.nextCursor;
            const longPollPromise = apiCall<RelayedPeerEventsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/events?cursor=${encodeURIComponent(startCursor)}&waitMs=15000`,
            );

            // Reject worktree: true (not granted on ceiling) and missing operationKey BEFORE wire
            const wireBeforeBad = wireCapture.length;
            const badWorktree = await apiCall(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
                {
                    method: "POST",
                    body: {
                        operationKey: formatPeerOperationKey(clock.now(), "bad-worktree-key-0001"),
                        folder: "work",
                        model: ALLOWED_MODEL,
                        message: "should not send",
                        worktree: true,
                    },
                },
            );

            assert.equal(badWorktree.status, 403);
            assert.equal(wireCapture.length, wireBeforeBad);

            const missingKey = await apiCall(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
                {
                    method: "POST",
                    body: {
                        folder: "work",
                        model: ALLOWED_MODEL,
                        message: "missing key",
                    },
                },
            );

            assert.equal(missingKey.status, 400);
            assert.equal(wireCapture.length, wireBeforeBad);

            // 4. Valid start with canonical caller operationKey
            const startKey = formatPeerOperationKey(clock.now(), "relay-start-key-0001");
            const startBody = {
                operationKey: startKey,
                folder: "work",
                model: ALLOWED_MODEL,
                title: "Remote Build Check",
                message: "hello from A relay",
            };
            const startRes = await apiCall<RelayedPeerStartResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
                { method: "POST", body: startBody },
            );

            assert.equal(startRes.status, 201);
            assertJsonNosniff(startRes.headers);
            assert.equal(startRes.data.op, "start");
            assert.equal(startRes.data.status, "executed");
            assert.equal(startRes.data.operationKey, startKey);
            const remoteSessionId = startRes.data.sessionId;

            assert.deepEqual(startRes.data.openOnMachine, {
                available: true,
                origin: srvB.base,
                url: `${srvB.base}/s/${remoteSessionId}`,
                machineName: peerStatus.peerName,
            });

            // Long-poll woke immediately with session.created / run.started!
            const wokeEvents = await longPollPromise;

            assert.equal(wokeEvents.status, 200);
            assert.ok(wokeEvents.data.events.some((e) => e.sessionId === remoteSessionId));

            // Wait for initial run on B to finish
            await until(
                () => !appB.isBusy(remoteSessionId as unknown as ConversationId),
                "initial run done",
            );

            // 5. Same-intent reconciliation (replay) & conflict detection
            const startReplay = await apiCall<RelayedPeerStartResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
                { method: "POST", body: startBody },
            );

            assert.equal(startReplay.status, 200);
            assert.equal(startReplay.data.status, "replayed");
            assert.equal(startReplay.data.sessionId, remoteSessionId);

            const startConflict = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
                {
                    method: "POST",
                    body: { ...startBody, message: "different intent same key" },
                },
            );

            assert.equal(startConflict.status, 409);
            assert.equal(startConflict.data.code, "OPERATION_KEY_CONFLICT");

            // 6. List single-peer AND multi-peer sessions with Priority + Open-on-machine + actions
            const listOneRes = await apiCall<RelayedPeerSessionsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
            );

            assert.equal(listOneRes.status, 200);
            assertJsonNosniff(listOneRes.headers);
            const listedSession = listOneRes.data.sessions.find((s) => s.id === remoteSessionId);

            assert.ok(listedSession !== undefined);
            assert.equal(listedSession.title, "Remote Build Check");
            assert.equal(listedSession.ownOrigin, true);
            assert.equal(listedSession.priority, "ready_to_read");
            assert.equal(listedSession.waitingApprovalOnMachine, false);
            assert.equal(listedSession.openOnMachine.url, `${srvB.base}/s/${remoteSessionId}`);
            assert.equal(listedSession.actions.canRead, true);
            assert.equal(listedSession.actions.canMessage, true);
            assert.equal(listedSession.actions.canStop, true);
            assert.equal(listedSession.actions.canArchive, true);

            const listAllRes = await apiCall<RelayedAllPeerSessionsResponse>(
                srvA.base,
                ownerA,
                "/api/peers/outgoing/sessions",
            );

            assert.equal(listAllRes.status, 200);
            assert.equal(listAllRes.data.peers.length, 1);
            assert.equal(listAllRes.data.peers[0]!.ok, true);
            assert.equal(
                listAllRes.data.peers[0]!.sessions.some((s) => s.id === remoteSessionId),
                true,
            );

            // 7. Read transcript entries (paged) + send message + same-intent replay
            const entriesRes = await apiCall<RelayedPeerEntriesResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/entries?after=0&limit=10`,
            );

            assert.equal(entriesRes.status, 200);
            assert.equal(entriesRes.data.sessionId, remoteSessionId);
            assert.equal(entriesRes.data.openOnMachine.url, `${srvB.base}/s/${remoteSessionId}`);
            assert.ok(
                entriesRes.data.entries.some(
                    (e) => e.kind === "assistant" && e.text.includes("peer-b-echo"),
                ),
            );

            const msgKey = formatPeerOperationKey(clock.now(), "relay-msg-key-0001");
            const msgRes = await apiCall<RelayedPeerMessageResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/messages`,
                {
                    method: "POST",
                    body: { operationKey: msgKey, text: "SPEND_NOW follow-up", mode: "followUp" },
                },
            );

            assert.equal(msgRes.status, 200);
            assert.equal(msgRes.data.status, "executed");
            assert.equal(msgRes.data.operationKey, msgKey);

            // Replay same message key -> replayed, no duplicate!
            const msgReplay = await apiCall<RelayedPeerMessageResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/messages`,
                {
                    method: "POST",
                    body: { operationKey: msgKey, text: "SPEND_NOW follow-up", mode: "followUp" },
                },
            );

            assert.equal(msgReplay.status, 200);
            assert.equal(msgReplay.data.status, "replayed");
            assert.equal(msgReplay.data.submissionId, msgRes.data.submissionId);

            await until(
                () => !appB.isBusy(remoteSessionId as unknown as ConversationId),
                "spend run done",
            );

            // 8. Spend cap now exceeded on B ($0.10 > $0.05): message fails 403 SPEND_LIMIT_EXCEEDED,
            //    while STOP still succeeds past spend cap (rule 47)!
            const overSpendMsg = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/messages`,
                {
                    method: "POST",
                    body: {
                        operationKey: formatPeerOperationKey(clock.now(), "relay-msg-overspend-01"),
                        text: "blocked by spend cap",
                    },
                },
            );

            assert.equal(overSpendMsg.status, 403);
            assert.equal(overSpendMsg.data.code, "SPEND_LIMIT_EXCEEDED");

            // Start a waiting approval on B to verify waitingApprovalOnMachine + needs_you priority!
            const approvalId = "peer-approval-1";

            void appB.approvals.request(
                {
                    id: approvalId,
                    conversationId: remoteSessionId as unknown as ConversationId,
                    taskId: 999 as never,
                    callId: "call-999",
                    tool: "bash",
                    subject: "npm publish",
                    reason: "Needs owner approval on B",
                    createdAt: clock.now(),
                },
                context,
            );
            const waitingList = await apiCall<RelayedPeerSessionsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
            );
            const waitingRow = waitingList.data.sessions.find((s) => s.id === remoteSessionId)!;

            assert.equal(waitingRow.waiting, true);
            assert.equal(waitingRow.waitingApprovalOnMachine, true);
            assert.equal(waitingRow.priority, "needs_you");
            assert.equal(waitingRow.openOnMachine.url, `${srvB.base}/s/${remoteSessionId}`);
            appB.approvals.answer(approvalId, { allow: false, by: "owner-b" });

            // Trigger a live run on B's session (as B owner) so we can stop it via A relay past spend cap!
            holdLatch = createLatch();
            holdStarted = createLatch();
            await appB.commands.submit(
                remoteSessionId as unknown as ConversationId,
                appB.config.users.find((u) => u.role === "owner")!,
                { text: "HOLD_ME", requestId: "local-hold-1" },
            );
            await holdStarted.promise;

            const stopKey = formatPeerOperationKey(clock.now(), "relay-stop-key-0001");
            const stopRes = await apiCall<RelayedPeerStopResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/stop`,
                { method: "POST", body: { operationKey: stopKey } },
            );

            assert.equal(stopRes.status, 200);
            assert.equal(stopRes.data.op, "stop");
            assert.equal(stopRes.data.stopped, true);
            assert.equal(stopRes.data.status, "executed");
            assert.equal(stopRes.data.operationKey, stopKey);
            holdLatch.release();
            await until(
                () => !appB.isBusy(remoteSessionId as unknown as ConversationId),
                "stopped run settled",
            );

            // 9. Archive and replay
            const archiveKey = formatPeerOperationKey(clock.now(), "relay-archive-key-0001");
            const archiveRes = await apiCall<RelayedPeerArchiveResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/archive`,
                { method: "POST", body: { operationKey: archiveKey, archived: true } },
            );

            assert.equal(archiveRes.status, 200);
            assert.equal(archiveRes.data.archived, true);
            assert.equal(archiveRes.data.status, "executed");

            const archiveReplay = await apiCall<RelayedPeerArchiveResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions/${remoteSessionId}/archive`,
                { method: "POST", body: { operationKey: archiveKey, archived: true } },
            );

            assert.equal(archiveReplay.status, 200);
            assert.equal(archiveReplay.data.status, "replayed");

            // 10. Zero credentials, pairing secrets, raw paths, prompts, or operation keys in audit/links/wire
            const wireDump = wireCapture
                .map(({ req, res }) =>
                    [
                        req.path,
                        req.query ?? "",
                        JSON.stringify(req.headers),
                        JSON.stringify(res.headers),
                    ].join("\n"),
                )
                .join("\n");
            const auditAndDisk = [
                readFileSync(peerAuditPath(dirA), "utf8"),
                readFileSync(peerAuditPath(dirB), "utf8"),
                readFileSync(peerLinksPath(dirA), "utf8"),
                wireDump,
            ].join("\n");

            for (const forbidden of [
                ownerA,
                ownerB,
                pairingString,
                rawSecret,
                PAIRING_STRING_PREFIX,
                folderWork,
                startKey,
                msgKey,
                stopKey,
                archiveKey,
                "hello from A relay",
                "SPEND_NOW follow-up",
            ]) {
                assert.equal(
                    auditAndDisk.includes(forbidden),
                    false,
                    `Sensitive value leaked: ${forbidden.slice(0, 20)}`,
                );
            }

            const auditA = appA.readPeerAudit(200);

            assert.ok(
                auditA.some(
                    (r) => r.event === "request.verified" && r.op === "peer.sessions.start",
                ),
            );
            assert.ok(
                auditA.some(
                    (r) => r.event === "request.verified" && r.op === "peer.sessions.message",
                ),
            );
            assert.ok(
                auditA.some((r) => r.event === "request.verified" && r.op === "peer.sessions.stop"),
            );
            assert.ok(
                auditA.some(
                    (r) => r.event === "request.verified" && r.op === "peer.sessions.archive",
                ),
            );
        } finally {
            holdLatch?.release();
            await closeServer(srvA.server);
            await closeServer(srvB.server);
            await closeApp(appA);
            await closeApp(appB);
        }
    });
});

describe("M3 slice 3c: authority, owner-only route boundary, CSRF, traversal, CSP/nosniff, and Watch/narrowed grants", () => {
    test("enforces owner-only on EVERY relay verb, byte-equal CSP, traversal 400, Watch scope denial, and B-side narrowing", async () => {
        const clock = fakeClock();
        const dirA = join(root, "s3c-auth-a");
        const dirB = join(root, "s3c-auth-b");
        const folderWork = join(root, "s3c-auth-folder");

        mkdirSync(folderWork, { recursive: true });

        let wireCalls = 0;
        const realTransport = createNodePeerTransport();
        const countingTransport: PeerTransport = {
            async send(req) {
                wireCalls += 1;

                return realTransport.send(req);
            },
        };

        const appB = await openTestApp(dirB, { now: clock.now });
        const appA = await openTestApp(dirA, { now: clock.now, peerTransport: countingTransport });
        const srvB = await startAppServer(appB);
        const srvA = await startAppServer(appA);

        try {
            const ownerA = appA.config.ownerToken;
            const ownerB = appB.config.ownerToken;
            const guestA = appA.config.addUser("GuestA", "guest");
            const viewerA = appA.config.addUser("ViewerA", "viewer");
            const oneSessionA = appA.config.addUser("OneSessA", "guest", ["1"]);

            // 1. Capture CSP with Peers OFF; verify relay routes return 404 PEERS_DISABLED
            const cspOff = (await fetch(`${srvA.base}/`)).headers.get("content-security-policy");

            assert.ok(cspOff !== null && cspOff.includes("connect-src 'self'"));

            const offStatus = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                "/api/peers/outgoing/status",
            );

            assert.equal(offStatus.status, 404);
            assertJsonNosniff(offStatus.headers);
            assert.equal(offStatus.data.code, "PEERS_DISABLED");

            const offSessions = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                "/api/peers/outgoing/sessions",
            );

            assert.equal(offSessions.status, 404);
            assert.equal(offSessions.data.code, "PEERS_DISABLED");

            // Enable Peers, pair a Watch link AND a Drive link
            appA.enablePeers();
            appB.enablePeers();

            const watchLink = await pairConfirmAndProbe({
                baseA: srvA.base,
                ownerA,
                baseB: srvB.base,
                ownerB,
                appA,
                preset: "watch",
            });
            const driveLink = await pairConfirmAndProbe({
                baseA: srvA.base,
                ownerA,
                baseB: srvB.base,
                ownerB,
                appA,
                preset: "drive",
                folderBindings: { work: folderWork },
                overrides: { folders: ["work"], models: [ALLOWED_MODEL] },
            });

            // 2. CSP with Peers ON + paired + probed + relayed is byte-equal (rule 49)
            const driveListRes = await apiCall(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${driveLink.linkId}/sessions`,
            );

            assert.equal(driveListRes.status, 200);
            const cspOn = (await fetch(`${srvA.base}/`)).headers.get("content-security-policy");

            assert.equal(cspOn, cspOff);

            // 3. Unauthenticated (401) and non-owner People (guest/viewer/one-session -> 403)
            //    on EVERY relay verb including lists and long polls -> ZERO wire calls!
            const opKey = formatPeerOperationKey(clock.now(), "auth-test-key-0001");
            const allRelayCalls: readonly { method: string; path: string; body?: unknown }[] = [
                { method: "GET", path: "/api/peers/outgoing/status" },
                { method: "GET", path: "/api/peers/outgoing/sessions" },
                { method: "GET", path: `/api/peers/outgoing/${driveLink.linkId}/status` },
                { method: "GET", path: `/api/peers/outgoing/${driveLink.linkId}/sessions` },
                {
                    method: "GET",
                    path: `/api/peers/outgoing/${driveLink.linkId}/sessions/1/entries`,
                },
                {
                    method: "GET",
                    path: `/api/peers/outgoing/${driveLink.linkId}/events?waitMs=5000`,
                },
                { method: "GET", path: `/api/peers/outgoing/${driveLink.linkId}/folders` },
                { method: "GET", path: `/api/peers/outgoing/${driveLink.linkId}/models` },
                {
                    method: "POST",
                    path: `/api/peers/outgoing/${driveLink.linkId}/sessions`,
                    body: {
                        operationKey: opKey,
                        folder: "work",
                        model: ALLOWED_MODEL,
                        message: "hi",
                    },
                },
                {
                    method: "POST",
                    path: `/api/peers/outgoing/${driveLink.linkId}/sessions/1/messages`,
                    body: { operationKey: opKey, text: "hi" },
                },
                {
                    method: "POST",
                    path: `/api/peers/outgoing/${driveLink.linkId}/sessions/1/stop`,
                    body: { operationKey: opKey },
                },
                {
                    method: "POST",
                    path: `/api/peers/outgoing/${driveLink.linkId}/sessions/1/archive`,
                    body: { operationKey: opKey, archived: true },
                },
            ];
            const wireBeforeAuth = wireCalls;

            for (const call of allRelayCalls) {
                const unauth = await apiCall(srvA.base, undefined, call.path, {
                    method: call.method,
                    body: call.body,
                });

                assert.equal(unauth.status, 401, `Unauth ${call.method} ${call.path} must be 401`);
                assertJsonNosniff(unauth.headers);

                for (const nonOwner of [guestA.token, viewerA.token, oneSessionA.token]) {
                    const denied = await apiCall(srvA.base, nonOwner, call.path, {
                        method: call.method,
                        body: call.body,
                    });

                    assert.equal(
                        denied.status,
                        403,
                        `Non-owner ${call.method} ${call.path} must be 403`,
                    );
                    assertJsonNosniff(denied.headers);
                }

                if (call.method === "POST") {
                    const noCsrf = await apiCall(srvA.base, ownerA, call.path, {
                        method: "POST",
                        body: call.body,
                        csrf: false,
                    });

                    assert.equal(noCsrf.status, 403, `Missing CSRF on ${call.path} must be 403`);
                }
            }

            assert.equal(
                wireCalls,
                wireBeforeAuth,
                "Unauthorized/non-owner calls must send 0 wire requests",
            );

            // 4. Path traversal (`../`, `%2e%2e`) -> 400 for owner, 403 for guest, 401 for unauth (rule 49)
            for (const badPath of [
                "/api/peers/outgoing/../sessions",
                "/api/peers/outgoing/%2e%2e/sessions",
                `/api/peers/outgoing/${driveLink.linkId}/sessions/1/../2/entries`,
            ]) {
                const ownerTraversal = await rawHttpCall(srvA.port, badPath, { token: ownerA });

                assert.equal(ownerTraversal.status, 400, `${badPath} for owner must be 400`);
                assert.equal(ownerTraversal.headers["content-type"], "application/json");
                assert.equal(ownerTraversal.headers["x-content-type-options"], "nosniff");

                const guestTraversal = await rawHttpCall(srvA.port, badPath, {
                    token: guestA.token,
                });

                assert.equal(guestTraversal.status, 403, `${badPath} for guest must be 403`);

                const unauthTraversal = await rawHttpCall(srvA.port, badPath);

                assert.equal(unauthTraversal.status, 401, `${badPath} for unauth must be 401`);
            }

            // Unexpected query parameter -> 400
            const badQuery = await apiCall(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${driveLink.linkId}/sessions?evil=1`,
            );

            assert.equal(badQuery.status, 400);

            // 5. Watch link refuses folders/models/start/message/stop/archive BEFORE hitting wire!
            const wireBeforeWatch = wireCalls;

            for (const denied of [
                { method: "GET", path: `/api/peers/outgoing/${watchLink.linkId}/folders` },
                { method: "GET", path: `/api/peers/outgoing/${watchLink.linkId}/models` },
                {
                    method: "POST",
                    path: `/api/peers/outgoing/${watchLink.linkId}/sessions`,
                    body: {
                        operationKey: opKey,
                        folder: "work",
                        model: ALLOWED_MODEL,
                        message: "nope",
                    },
                },
                {
                    method: "POST",
                    path: `/api/peers/outgoing/${watchLink.linkId}/sessions/1/messages`,
                    body: { operationKey: opKey, text: "nope" },
                },
                {
                    method: "POST",
                    path: `/api/peers/outgoing/${watchLink.linkId}/sessions/1/stop`,
                    body: { operationKey: opKey },
                },
                {
                    method: "POST",
                    path: `/api/peers/outgoing/${watchLink.linkId}/sessions/1/archive`,
                    body: { operationKey: opKey, archived: true },
                },
            ]) {
                const res = await apiCall<{ code: PeerProtocolErrorCode }>(
                    srvA.base,
                    ownerA,
                    denied.path,
                    { method: denied.method, body: denied.body },
                );

                assert.equal(res.status, 403);
                assert.equal(res.data.code, "SCOPE_FORBIDDEN");
            }

            assert.equal(
                wireCalls,
                wireBeforeWatch,
                "Watch ceiling checks must fail locally without wire calls",
            );

            // 6. B narrows Drive link (removes `message` scope & drops folder "work"):
            //    A populates discovery cache first, then B narrows -> A gets signed 403 SCOPE_FORBIDDEN
            //    and invalidates its discovery cache!
            const beforeNarrowFolders = await apiCall<RelayedPeerFoldersResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${driveLink.linkId}/folders`,
            );

            assert.equal(beforeNarrowFolders.status, 200);
            assert.deepEqual(beforeNarrowFolders.data.folders, [{ label: "work" }]);

            const narrowRes = await apiCall(
                srvB.base,
                ownerB,
                `/api/peers/links/${driveLink.linkId}/narrow`,
                {
                    method: "POST",
                    body: {
                        ceiling: ceilingFromPreset(
                            "drive",
                            { folders: [], models: [ALLOWED_MODEL] },
                            [ALLOWED_MODEL],
                        ),
                    },
                },
            );

            assert.equal(narrowRes.status, 200);

            // Attempt start on dropped folder "work" -> B returns signed 403 FOLDER_FORBIDDEN -> invalidates discovery cache!
            const deniedStart = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${driveLink.linkId}/sessions`,
                {
                    method: "POST",
                    body: {
                        operationKey: formatPeerOperationKey(clock.now(), "after-narrow-start-01"),
                        folder: "work",
                        model: ALLOWED_MODEL,
                        message: "should fail on B",
                    },
                },
            );

            assert.equal(deniedStart.status, 403);
            assert.equal(deniedStart.data.code, "FOLDER_FORBIDDEN");

            // Discovery cache was invalidated by FOLDER_FORBIDDEN -> fresh fetch returns []!
            const afterNarrowFolders = await apiCall<RelayedPeerFoldersResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${driveLink.linkId}/folders`,
            );

            assert.equal(afterNarrowFolders.status, 200);
            assert.equal(afterNarrowFolders.data.cached, false);
            assert.deepEqual(afterNarrowFolders.data.folders, []);
        } finally {
            await closeServer(srvA.server);
            await closeServer(srvB.server);
            await closeApp(appA);
            await closeApp(appB);
        }
    });
});

describe("M3 slice 3c: pre-probe gate, capability gating (Rule 44), pinning, and cache partitioning", () => {
    test("refuses signed content before probe on changed endpoint/restart, enforces fence+op capabilities, and isolates caches across link/endpoint/lifecycle", async () => {
        const clock = fakeClock();
        const dirA = join(root, "s3c-cap-a");
        const dirB = join(root, "s3c-cap-b");
        const folderAlpha = join(root, "s3c-cap-alpha");
        const folderBeta = join(root, "s3c-cap-beta");

        mkdirSync(folderAlpha, { recursive: true });
        mkdirSync(folderBeta, { recursive: true });

        const appB = await openTestApp(dirB, { now: clock.now });

        appB.enablePeers();

        const imposter = generateEphemeralPeerIdentity(clock);
        let advertisedCapabilities: readonly string[] = [
            PEER_CAPABILITY_EVENTS_V1,
            PEER_CAPABILITY_FENCE_V1,
            PEER_CAPABILITY_PAIR_V1,
            PEER_CAPABILITY_READ_V1,
            PEER_CAPABILITY_SESSIONS_V1,
        ];
        let serveImposterDescriptor = false;
        const sentOps: PeerTransportRequest["operation"][] = [];

        const realTransport = createNodePeerTransport();
        const srvB = await startAppServer(appB);
        const stubTransport: PeerTransport = {
            async send(req) {
                sentOps.push(req.operation);

                if (req.operation === "descriptor") {
                    if (serveImposterDescriptor) {
                        return {
                            status: 200,
                            headers: { "content-type": "application/json" },
                            rawBody: Buffer.from(
                                JSON.stringify({
                                    protocolVersion: 1,
                                    peerId: imposter.id,
                                    publicKey: imposter.publicKey,
                                    capabilities: advertisedCapabilities,
                                }),
                                "utf8",
                            ),
                        };
                    }

                    return {
                        status: 200,
                        headers: { "content-type": "application/json" },
                        rawBody: Buffer.from(
                            JSON.stringify(appB.peerService()!.descriptor(advertisedCapabilities)),
                            "utf8",
                        ),
                    };
                }

                // Route any endpoint URL in this test to srvB on loopback
                return realTransport.send({
                    ...req,
                    endpoint: {
                        ...req.endpoint,
                        url: srvB.base,
                        origin: srvB.base,
                        protocol: "http:",
                        host: `127.0.0.1:${srvB.port}`,
                        hostname: "127.0.0.1",
                        port: String(srvB.port),
                        isLoopback: true,
                    },
                });
            },
        };

        const appA = await openTestApp(dirA, {
            now: clock.now,
            peerTransport: stubTransport,
            peerRelayLimits: { defectBackoffBaseMs: 5_000 },
        });
        const srvA = await startAppServer(appA);

        try {
            appA.enablePeers();
            const ownerA = appA.config.ownerToken;
            const ownerB = appB.config.ownerToken;

            // 1. Pair unconfirmed link -> relay refuses 409 AWAITING_PEER_CONFIRMATION with 0 wire calls
            const offerUnconf = await apiCall<{ pairingString: string }>(
                srvB.base,
                ownerB,
                "/api/peers/offers",
                {
                    method: "POST",
                    body: {
                        endpoint: srvB.base,
                        preset: "drive",
                        folderBindings: { alpha: folderAlpha },
                        overrides: { folders: ["alpha"], models: [ALLOWED_MODEL] },
                    },
                },
            );
            const paired1 = await apiCall<OutboundPairResult>(
                srvA.base,
                ownerA,
                "/api/peers/outgoing/pair",
                { method: "POST", body: { pairingString: offerUnconf.data.pairingString } },
            );
            const link1 = paired1.data.link.linkId;

            sentOps.length = 0;
            const preConfirm = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/sessions`,
            );

            assert.equal(preConfirm.status, 409);
            assert.equal(preConfirm.data.code, "AWAITING_PEER_CONFIRMATION");
            assert.deepEqual(sentOps, []);

            // Confirm on B, probe on A, verify folders cache for link1 = ["alpha"]
            await apiCall(srvB.base, ownerB, `/api/peers/pending/${link1}/confirm`, {
                method: "POST",
                body: { fingerprint: appA.peerService()!.publicIdentity().fingerprint },
            });
            await apiCall(srvA.base, ownerA, `/api/peers/outgoing/${link1}/probe`, {
                method: "POST",
                body: {},
            });

            const f1 = await apiCall<RelayedPeerFoldersResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/folders`,
            );

            assert.deepEqual(f1.data.folders, [{ label: "alpha" }]);

            // 2. Pair a second link (`link2`) to the SAME B with folder `["beta"]`:
            //    Caches are strictly partitioned by linkId (zero cross-link bleed!)
            const link2Info = await pairConfirmAndProbe({
                baseA: srvA.base,
                ownerA,
                baseB: srvB.base,
                ownerB,
                appA,
                preset: "drive",
                folderBindings: { beta: folderBeta },
                overrides: { folders: ["beta"], models: [ALLOWED_MODEL] },
            });
            const f2 = await apiCall<RelayedPeerFoldersResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link2Info.linkId}/folders`,
            );

            assert.deepEqual(f2.data.folders, [{ label: "beta" }]);
            assert.equal(f2.data.cached, false);

            // 3. Endpoint change on link1 -> MUST require signed empty probe BEFORE any signed content!
            const updateEp = await apiCall(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/endpoint`,
                { method: "POST", body: { endpoint: `http://localhost:${srvB.port}` } },
            );

            assert.equal(updateEp.status, 200);
            sentOps.length = 0;

            for (const blocked of [
                { method: "GET", path: `/api/peers/outgoing/${link1}/sessions` },
                { method: "GET", path: `/api/peers/outgoing/${link1}/folders` },
                {
                    method: "POST",
                    path: `/api/peers/outgoing/${link1}/sessions`,
                    body: {
                        operationKey: formatPeerOperationKey(clock.now(), "pre-probe-start-001"),
                        folder: "alpha",
                        model: ALLOWED_MODEL,
                        message: "must not leave A before probe",
                    },
                },
            ]) {
                const res = await apiCall<{ code: PeerProtocolErrorCode }>(
                    srvA.base,
                    ownerA,
                    blocked.path,
                    { method: blocked.method, body: blocked.body },
                );

                assert.equal(res.status, 409);
                assert.equal(res.data.code, "PROBE_REQUIRED");
            }

            assert.deepEqual(sentOps, [], "Zero wire requests allowed before signed empty probe");

            // 4. Re-probe after endpoint change, then B advertises NO fence capability -> ALL relay calls refused!
            await apiCall(srvA.base, ownerA, `/api/peers/outgoing/${link1}/probe`, {
                method: "POST",
                body: {},
            });

            advertisedCapabilities = [
                PEER_CAPABILITY_PAIR_V1,
                PEER_CAPABILITY_READ_V1,
                PEER_CAPABILITY_SESSIONS_V1,
            ];
            sentOps.length = 0;
            const noFence = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/sessions`,
            );

            assert.equal(noFence.status, 400);
            assert.equal(noFence.data.code, "CAPABILITY_REQUIRED");
            // Only descriptor fetched & pinned; ZERO signed content request sent!
            assert.deepEqual(sentOps, ["descriptor"]);

            // 5. Disable + re-enable A (new serviceGeneration partitions old cache!), re-probe,
            //    now B advertises fence + read ONLY (no sessions/events) -> read works, start/events refused!
            appA.disablePeers();
            appA.enablePeers();
            advertisedCapabilities = [
                PEER_CAPABILITY_FENCE_V1,
                PEER_CAPABILITY_PAIR_V1,
                PEER_CAPABILITY_READ_V1,
            ];
            await apiCall(srvA.base, ownerA, `/api/peers/outgoing/${link1}/probe`, {
                method: "POST",
                body: {},
            });

            const readOk = await apiCall<RelayedPeerSessionsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/sessions`,
            );

            assert.equal(readOk.status, 200);
            assert.equal(readOk.data.status.actions.canList, true);
            assert.equal(readOk.data.status.actions.canStart, false);
            assert.equal(readOk.data.status.actions.canEvents, false);

            sentOps.length = 0;
            const noSessionsCap = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/sessions`,
                {
                    method: "POST",
                    body: {
                        operationKey: formatPeerOperationKey(clock.now(), "no-sessions-cap-001"),
                        folder: "alpha",
                        model: ALLOWED_MODEL,
                        message: "should be refused locally",
                    },
                },
            );

            assert.equal(noSessionsCap.status, 400);
            assert.equal(noSessionsCap.data.code, "CAPABILITY_REQUIRED");
            assert.deepEqual(sentOps, []);

            // 6. Malicious peer claims EVERYTHING (including fake P2 capabilities) on a Watch link:
            //    NEVER widens grants!
            advertisedCapabilities = [
                PEER_CAPABILITY_EVENTS_V1,
                PEER_CAPABILITY_FENCE_V1,
                PEER_CAPABILITY_PAIR_V1,
                PEER_CAPABILITY_READ_V1,
                PEER_CAPABILITY_SESSIONS_V1,
                "peer.approve.v1",
                "peer.agents.v1",
                "peer.worktree.v1",
            ];
            const watchFake = await pairConfirmAndProbe({
                baseA: srvA.base,
                ownerA,
                baseB: srvB.base,
                ownerB,
                appA,
                preset: "watch",
            });
            const watchStatus = await apiCall<{ status: PeerLinkStatusSnapshot }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${watchFake.linkId}/status`,
            );

            assert.equal(watchStatus.data.status.actions.canStart, false);
            assert.equal(watchStatus.data.status.actions.canMessage, false);
            assert.equal(watchStatus.data.status.actions.canApprove, false);
            assert.equal(watchStatus.data.status.actions.canWorktree, false);

            // 7. Descriptor refresh returns imposter key -> FINGERPRINT_MISMATCH, zero signed content sent!
            appA.disablePeers();
            appA.enablePeers();
            await apiCall(srvA.base, ownerA, `/api/peers/outgoing/${link1}/probe`, {
                method: "POST",
                body: {},
            });
            serveImposterDescriptor = true;
            sentOps.length = 0;

            const wrongPin = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/sessions`,
            );

            assert.equal(wrongPin.status, 401);
            assert.equal(wrongPin.data.code, "FINGERPRINT_MISMATCH");
            assert.deepEqual(sentOps, ["descriptor"]);
        } finally {
            await closeServer(srvA.server);
            await closeServer(srvB.server);
            await closeApp(appA);
            await closeApp(appB);
        }
    });
});

describe("M3 slice 3c: signed malicious B DTO validation, redaction, bounds, and defect backoff", () => {
    test("validates/redacts bounded DTOs even for a cryptographically signed malicious B and enforces backoff", async () => {
        const clock = fakeClock();
        const dirA = join(root, "s3c-mal-a");
        const dirB = join(root, "s3c-mal-b");
        const appB = await openTestApp(dirB, { now: clock.now });

        appB.enablePeers();
        const srvB = await startAppServer(appB);
        const realTransport = createNodePeerTransport();

        let nextSignedOverride:
            | ((req: PeerTransportRequest) =>
                  | {
                        status: number;
                        contentType?: string;
                        rawBody: Buffer;
                    }
                  | undefined)
            | undefined;
        let wireHits = 0;

        const maliciousSignedTransport: PeerTransport = {
            async send(req) {
                wireHits += 1;

                if (
                    nextSignedOverride !== undefined &&
                    req.operation !== "descriptor" &&
                    req.operation !== "pair" &&
                    req.operation !== "probe"
                ) {
                    const custom = nextSignedOverride(req);

                    if (custom !== undefined) {
                        const serviceB = appB.peerService()!;
                        const signed = serviceB.signIncomingResponse({
                            callerPeerId: req.headers["x-peer-id"]! as never,
                            linkId: req.headers["x-peer-link"]!,
                            requestNonce: req.headers["x-peer-nonce"]!,
                            method: req.method,
                            path: req.path,
                            status: custom.status,
                            rawBody: custom.rawBody,
                        });

                        return {
                            status: custom.status,
                            headers: {
                                "content-type": custom.contentType ?? "application/json",
                                ...signed.headers,
                            },
                            rawBody: custom.rawBody,
                        };
                    }
                }

                return realTransport.send(req);
            },
        };

        const appA = await openTestApp(dirA, {
            now: clock.now,
            peerTransport: maliciousSignedTransport,
            peerRelayLimits: {
                defectBackoffBaseMs: 10_000,
                maxResponseBytes: 8 * 1024,
            },
        });
        const srvA = await startAppServer(appA);

        try {
            appA.enablePeers();
            const ownerA = appA.config.ownerToken;
            const ownerB = appB.config.ownerToken;
            const localSecret = "SUPER_SECRET_LOCAL_TOKEN_XYZ987";

            appA.hidden.add({ value: localSecret, label: "local secret" });

            // Use `orchestrate` preset (`reach: "own"`) with allowed folder ["work"] & model [ALLOWED_MODEL]
            const folderWork = join(root, "s3c-mal-work");

            mkdirSync(folderWork, { recursive: true });
            const { linkId } = await pairConfirmAndProbe({
                baseA: srvA.base,
                ownerA,
                baseB: srvB.base,
                ownerB,
                appA,
                preset: "orchestrate",
                folderBindings: { work: folderWork },
                overrides: { folders: ["work"], models: [ALLOWED_MODEL] },
            });

            const clearBackoffViaProbe = async () => {
                nextSignedOverride = undefined;
                const p = await apiCall<OutboundProbeResult>(
                    srvA.base,
                    ownerA,
                    `/api/peers/outgoing/${linkId}/probe`,
                    { method: "POST", body: {} },
                );

                assert.equal(p.data.ok, true);
            };

            // 1. Signed malicious HTML reply -> rejected as JSON 502 UNVERIFIED_RESPONSE with nosniff (NEVER HTML!)
            nextSignedOverride = () => ({
                status: 200,
                contentType: "text/html",
                rawBody: Buffer.from("<html><script>alert(1)</script></html>", "utf8"),
            });
            const htmlRes = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
            );

            assert.equal(htmlRes.status, 502);
            assertJsonNosniff(htmlRes.headers);
            assert.equal(htmlRes.data.code, "UNVERIFIED_RESPONSE");
            assert.equal(htmlRes.text.includes("<script>"), false);

            // 2. Defect backoff active -> immediate local refusal with ZERO wire hits!
            const hitsBeforeBackoff = wireHits;
            const backedOff = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
            );

            assert.equal(backedOff.status, 502);
            assert.equal(backedOff.data.code, "UNVERIFIED_RESPONSE");
            assert.equal(
                wireHits,
                hitsBeforeBackoff,
                "Backoff must stop retry storms with 0 wire calls",
            );

            const degradedStatus = await apiCall<{ status: PeerLinkStatusSnapshot }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/status`,
            );

            assert.equal(degradedStatus.data.status.state, "degraded");
            assert.ok(degradedStatus.data.status.backoffUntil !== null);

            // Advancing clock past backoff restores access without even needing a probe
            clock.advance(11_000);
            nextSignedOverride = undefined;
            const afterBackoffOk = await apiCall<RelayedPeerSessionsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
            );

            assert.equal(afterBackoffOk.status, 200);
            assert.equal(afterBackoffOk.data.status.state, "ready");
            assert.equal(afterBackoffOk.data.status.backoffUntil, null);

            // 3. Signed malicious sessions reply with unknown `url` / `html` field -> rejected!
            nextSignedOverride = () => ({
                status: 200,
                rawBody: Buffer.from(
                    JSON.stringify({
                        sessions: [
                            {
                                id: 1,
                                title: "Ok",
                                ownOrigin: true,
                                archived: false,
                                createdAt: 1000,
                                updatedAt: 1000,
                                status: "idle",
                                busy: false,
                                waiting: false,
                                model: ALLOWED_MODEL,
                                step: null,
                                failure: null,
                                endedAt: null,
                                url: "javascript:alert(1)",
                            },
                        ],
                        truncated: false,
                    }),
                    "utf8",
                ),
            });
            const extraFieldRes = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
            );

            assert.equal(extraFieldRes.status, 502);
            assert.equal(extraFieldRes.data.code, "UNVERIFIED_RESPONSE");
            await clearBackoffViaProbe();

            // 4. Signed malicious `ownOrigin: false` session on `reach: "own"` link -> rejected fail-closed!
            nextSignedOverride = () => ({
                status: 200,
                rawBody: Buffer.from(
                    JSON.stringify({
                        sessions: [
                            {
                                id: 2,
                                title: "Owner private session",
                                ownOrigin: false,
                                archived: false,
                                createdAt: 1000,
                                updatedAt: 1000,
                                status: "idle",
                                busy: false,
                                waiting: false,
                                model: null,
                                step: null,
                                failure: null,
                                endedAt: null,
                            },
                        ],
                        truncated: false,
                    }),
                    "utf8",
                ),
            });
            const reachViolation = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
            );

            assert.equal(reachViolation.status, 502);
            assert.equal(reachViolation.data.code, "UNVERIFIED_RESPONSE");
            await clearBackoffViaProbe();

            // 5. Signed malicious sanitization/redaction: bidi/ANSI/control chars, HiddenValues secret, raw failure text
            nextSignedOverride = () => ({
                status: 200,
                rawBody: Buffer.from(
                    JSON.stringify({
                        sessions: [
                            {
                                id: 3,
                                title: `\x1b[31mEvil\u202e\nTitle ${localSecret}`,
                                ownOrigin: true,
                                archived: false,
                                createdAt: 1000,
                                updatedAt: 2000,
                                status: "failed",
                                busy: false,
                                waiting: false,
                                model: ALLOWED_MODEL,
                                step: "Step\u202e\r\nLine2",
                                failure: "RAW PROVIDER SECRET sk-live-12345",
                                endedAt: 2000,
                            },
                        ],
                        truncated: false,
                    }),
                    "utf8",
                ),
            });
            const sanitizedRes = await apiCall<RelayedPeerSessionsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
            );

            assert.equal(sanitizedRes.status, 200);
            const s3 = sanitizedRes.data.sessions[0]!;

            assert.equal(s3.title.includes("\u202e"), false);
            assert.equal(s3.title.includes("\n"), false);
            assert.equal(s3.title.includes("\x1b"), false);
            assert.equal(s3.title.includes(localSecret), false);
            assert.equal(s3.step, "Step Line2");
            assert.equal(s3.failure, GENERIC_PEER_RUN_FAILURE);
            assert.equal(s3.priority, "needs_you");

            // 6. Signed malicious entries: wrong sessionId rejected; raw tool_summary & assistant.error normalized!
            nextSignedOverride = () => ({
                status: 200,
                rawBody: Buffer.from(
                    JSON.stringify({
                        sessionId: 999,
                        entries: [],
                        nextAfter: 0,
                        hasMore: false,
                    }),
                    "utf8",
                ),
            });
            const wrongSessionEntries = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions/3/entries`,
            );

            assert.equal(wrongSessionEntries.status, 502);
            assert.equal(wrongSessionEntries.data.code, "UNVERIFIED_RESPONSE");
            await clearBackoffViaProbe();

            nextSignedOverride = () => ({
                status: 200,
                rawBody: Buffer.from(
                    JSON.stringify({
                        sessionId: 3,
                        entries: [
                            {
                                id: 1,
                                kind: "assistant",
                                text: `Hello ${localSecret}`,
                                truncated: false,
                                tools: [{ id: "c1", name: "bash\u202e" }],
                                stopReason: "error",
                                error: "RAW ANTHROPIC KEY sk-ant-secret",
                                model: ALLOWED_MODEL,
                                at: 1000,
                            },
                            {
                                id: 2,
                                kind: "tool_summary",
                                callId: "c1",
                                name: "bash",
                                isError: false,
                                summary: "cat /etc/shadow leaked stdout",
                                at: 1001,
                            },
                        ],
                        nextAfter: 2,
                        hasMore: false,
                    }),
                    "utf8",
                ),
            });
            const cleanedEntries = await apiCall<RelayedPeerEntriesResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions/3/entries`,
            );

            assert.equal(cleanedEntries.status, 200);
            const [e1, e2] = cleanedEntries.data.entries;

            assert.ok(e1 !== undefined && e2 !== undefined);
            assert.equal(e1.kind, "assistant");

            if (e1.kind === "assistant") {
                assert.equal(e1.text.includes(localSecret), false);
                assert.equal(e1.error, GENERIC_PEER_MODEL_ERROR);
                assert.equal(e1.tools[0]!.name, "bash");
            }

            assert.equal(e2.kind, "tool_summary");

            if (e2.kind === "tool_summary") {
                assert.equal(e2.summary, "Tool call completed.");
            }

            // 7. Signed malicious folders reply with `path` -> rejected; extra folder outside ceiling -> filtered!
            nextSignedOverride = () => ({
                status: 200,
                rawBody: Buffer.from(
                    JSON.stringify({ folders: [{ label: "work", path: "/home/secret" }] }),
                    "utf8",
                ),
            });
            const folderPathLeak = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/folders?refresh=1`,
            );

            assert.equal(folderPathLeak.status, 502);
            assert.equal(folderPathLeak.data.code, "UNVERIFIED_RESPONSE");
            await clearBackoffViaProbe();

            nextSignedOverride = () => ({
                status: 200,
                rawBody: Buffer.from(
                    JSON.stringify({ folders: [{ label: "work" }, { label: "ungranted-root" }] }),
                    "utf8",
                ),
            });
            const folderFiltered = await apiCall<RelayedPeerFoldersResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/folders?refresh=1`,
            );

            assert.equal(folderFiltered.status, 200);
            assert.deepEqual(folderFiltered.data.folders, [{ label: "work" }]);

            // 8. Signed malicious models reply with extra model -> filtered!
            nextSignedOverride = () => ({
                status: 200,
                rawBody: Buffer.from(
                    JSON.stringify({
                        models: [
                            {
                                id: ALLOWED_MODEL,
                                provider: "faux",
                                modelId: "faux-1",
                                name: "Faux 1",
                            },
                            {
                                id: "evil/model-x",
                                provider: "evil",
                                modelId: "model-x",
                                name: "Evil",
                            },
                        ],
                    }),
                    "utf8",
                ),
            });
            const modelsFiltered = await apiCall<RelayedPeerModelsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/models?refresh=1`,
            );

            assert.equal(modelsFiltered.status, 200);
            assert.deepEqual(
                modelsFiltered.data.models.map((m) => m.id),
                [ALLOWED_MODEL],
            );

            // 9. Signed oversized response (> maxResponseBytes = 8 KiB) -> rejected 413 SIZE_LIMIT!
            nextSignedOverride = () => ({
                status: 200,
                rawBody: Buffer.from(
                    JSON.stringify({
                        sessions: [],
                        truncated: false,
                        padding: "x".repeat(12_000),
                    }),
                    "utf8",
                ),
            });
            const oversizedRes = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
            );

            assert.equal(oversizedRes.status, 413);
            assert.equal(oversizedRes.data.code, "SIZE_LIMIT");
            await clearBackoffViaProbe();

            // 10. Signed malicious error message -> NEVER echoed; static redacted message returned!
            nextSignedOverride = () => ({
                status: 403,
                rawBody: Buffer.from(
                    JSON.stringify({
                        code: "SCOPE_FORBIDDEN",
                        error: "<script>alert('phish')</script> /home/victim/.ssh/id_rsa",
                    }),
                    "utf8",
                ),
            });
            const safeErrRes = await apiCall<{ code: PeerProtocolErrorCode; error: string }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions`,
            );

            assert.equal(safeErrRes.status, 403);
            assert.equal(safeErrRes.data.code, "SCOPE_FORBIDDEN");
            assert.equal(safeErrRes.data.error.includes("<script>"), false);
            assert.equal(safeErrRes.data.error.includes("/home/victim"), false);

            // 11. Signed malicious events reply: extra `url` rejected; raw failure & bidi/secret title redacted!
            nextSignedOverride = () => ({
                status: 200,
                rawBody: Buffer.from(
                    JSON.stringify({
                        events: [
                            {
                                seq: 1,
                                type: "session.updated",
                                sessionId: 3,
                                at: 1000,
                                url: "javascript:alert(1)",
                            },
                        ],
                        nextCursor: "abc123",
                        hasMore: false,
                        reset: false,
                    }),
                    "utf8",
                ),
            });
            const badEventRes = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/events`,
            );

            assert.equal(badEventRes.status, 502);
            assert.equal(badEventRes.data.code, "UNVERIFIED_RESPONSE");
            await clearBackoffViaProbe();

            nextSignedOverride = () => ({
                status: 200,
                rawBody: Buffer.from(
                    JSON.stringify({
                        events: [
                            {
                                seq: 1,
                                type: "run.ended",
                                sessionId: 3,
                                at: 1000,
                                title: `Run\u202e ${localSecret}`,
                                outcome: "failed",
                                failure: "RAW SECRET FAILURE",
                            },
                        ],
                        nextCursor: "abc123",
                        hasMore: false,
                        reset: false,
                    }),
                    "utf8",
                ),
            });
            const cleanEventRes = await apiCall<RelayedPeerEventsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/events`,
            );

            assert.equal(cleanEventRes.status, 200);
            assert.equal(cleanEventRes.data.events[0]!.title?.includes("\u202e"), false);
            assert.equal(cleanEventRes.data.events[0]!.title?.includes(localSecret), false);
            assert.equal(cleanEventRes.data.events[0]!.failure, GENERIC_PEER_RUN_FAILURE);

            // 12. Signed malicious mutation reply with mismatched sessionId -> rejected 502 UNVERIFIED_RESPONSE!
            nextSignedOverride = () => ({
                status: 200,
                rawBody: Buffer.from(
                    JSON.stringify({
                        op: "message",
                        sessionId: 999,
                        submissionId: "sub-1",
                        status: "executed",
                    }),
                    "utf8",
                ),
            });
            const badMutReply = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${linkId}/sessions/3/messages`,
                {
                    method: "POST",
                    body: {
                        operationKey: formatPeerOperationKey(clock.now(), "mal-msg-reply-0001"),
                        text: "hello",
                    },
                },
            );

            assert.equal(badMutReply.status, 502);
            assert.equal(badMutReply.data.code, "UNVERIFIED_RESPONSE");
        } finally {
            await closeServer(srvA.server);
            await closeServer(srvB.server);
            await closeApp(appA);
            await closeApp(appB);
        }
    });
});

describe("M3 slice 3c: link isolation, local independence, no blind retry, concurrency caps, races, and wait cancellation", () => {
    test("keeps local sessions and healthy peer independent of dead peer, cancels waits on disconnect/unlink/endpoint/disable/close, enforces concurrency & race revalidation", async () => {
        const clock = fakeClock();
        const dirA = join(root, "s3c-iso-a");
        const dirB1 = join(root, "s3c-iso-b1");
        const dirB2 = join(root, "s3c-iso-b2");
        const folderWork = join(root, "s3c-iso-work");

        mkdirSync(folderWork, { recursive: true });

        const appB1 = await openTestApp(dirB1, { now: clock.now });
        const appB2 = await openTestApp(dirB2, { now: clock.now });

        appB1.enablePeers();
        appB2.enablePeers();

        const srvB1 = await startAppServer(appB1);
        const srvB2 = await startAppServer(appB2);
        const realTransport = createNodePeerTransport();

        let hangB1 = false;
        let pauseB1Start: { started: Latch; release: Latch } | undefined;
        let pauseB2List: { started: Latch; release: Latch } | undefined;
        let b1MutationWireCount = 0;
        let lastObservedEventSignal: AbortSignal | undefined;
        let eventSignalStarted: Latch | undefined;

        const controlledTransport: PeerTransport = {
            async send(req) {
                const isB1 = req.endpoint.url === srvB1.base;

                if (isB1 && req.operation === "sessions.start") {
                    b1MutationWireCount += 1;

                    if (pauseB1Start !== undefined) {
                        const p = pauseB1Start;

                        p.started.release();
                        await new Promise<void>((resolve, reject) => {
                            const onAbort = () => reject(new Error("aborted"));

                            req.signal?.addEventListener("abort", onAbort, { once: true });
                            void p.release.promise.then(() => {
                                req.signal?.removeEventListener("abort", onAbort);
                                resolve();
                            });
                        });
                    }
                }

                if (isB1 && hangB1 && req.operation !== "probe" && req.operation !== "unlink") {
                    return await new Promise<PeerTransportResponse>((_resolve, reject) => {
                        const timer = setTimeout(() => {
                            reject(new Error("transport timeout"));
                        }, req.timeoutMs);

                        timer.unref?.();
                        req.signal?.addEventListener(
                            "abort",
                            () => {
                                clearTimeout(timer);
                                reject(new Error("aborted"));
                            },
                            { once: true },
                        );
                    }).catch(() => {
                        return realTransport.send({
                            ...req,
                            timeoutMs: 1,
                        });
                    });
                }

                if (!isB1 && req.operation === "sessions.list" && pauseB2List !== undefined) {
                    const p = pauseB2List;
                    const realReply = await realTransport.send(req);

                    p.started.release();
                    await p.release.promise;

                    return realReply;
                }

                if (req.operation === "events" && req.query?.includes("waitMs=")) {
                    lastObservedEventSignal = req.signal;
                    eventSignalStarted?.release();
                }

                return realTransport.send(req);
            },
        };

        const appA = await openTestApp(dirA, {
            now: clock.now,
            peerTransport: controlledTransport,
            peerClientTimeouts: { listTimeoutMs: 150, actionTimeoutMs: 250, probeTimeoutMs: 500 },
            peerRelayLimits: { maxInFlightPerLink: 1, maxPollersPerLink: 1 },
        });
        const srvA = await startAppServer(appA);

        try {
            appA.enablePeers();
            const ownerA = appA.config.ownerToken;
            const ownerB1 = appB1.config.ownerToken;
            const ownerB2 = appB2.config.ownerToken;

            // Create a local session on A
            const localCreate = await apiCall<{ id: number }>(srvA.base, ownerA, "/api/sessions", {
                method: "POST",
                body: { cwd: work, title: "Local A Session" },
            });

            assert.equal(localCreate.status, 200);

            // Pair link1 -> B1 and link2 -> B2
            const { linkId: link1 } = await pairConfirmAndProbe({
                baseA: srvA.base,
                ownerA,
                baseB: srvB1.base,
                ownerB: ownerB1,
                appA,
                preset: "drive",
                folderBindings: { work: folderWork },
                overrides: { folders: ["work"], models: [ALLOWED_MODEL] },
            });
            const { linkId: link2 } = await pairConfirmAndProbe({
                baseA: srvA.base,
                ownerA,
                baseB: srvB2.base,
                ownerB: ownerB2,
                appA,
                preset: "drive",
                folderBindings: { work: folderWork },
                overrides: { folders: ["work"], models: [ALLOWED_MODEL] },
            });

            // Warm capability caches on both links
            assert.equal(
                (await apiCall(srvA.base, ownerA, `/api/peers/outgoing/${link1}/sessions`)).status,
                200,
            );
            assert.equal(
                (await apiCall(srvA.base, ownerA, `/api/peers/outgoing/${link2}/sessions`)).status,
                200,
            );

            // 1. Dead/hanging B1 does NOT stall local `/api/sessions` OR healthy B2 in `/api/peers/outgoing/sessions`!
            hangB1 = true;

            const t0 = Date.now();
            const localSessionsRes = await apiCall<{ id: number }[]>(
                srvA.base,
                ownerA,
                "/api/sessions",
            );
            const localElapsed = Date.now() - t0;

            assert.equal(localSessionsRes.status, 200);
            assert.ok(localSessionsRes.data.some((s) => s.id === localCreate.data.id));
            assert.ok(localElapsed < 1000, `Local sessions must stay instant (${localElapsed}ms)`);

            const allPeersRes = await apiCall<RelayedAllPeerSessionsResponse>(
                srvA.base,
                ownerA,
                "/api/peers/outgoing/sessions",
            );

            assert.equal(allPeersRes.status, 200);
            const g1 = allPeersRes.data.peers.find((p) => p.linkId === link1)!;
            const g2 = allPeersRes.data.peers.find((p) => p.linkId === link2)!;

            assert.equal(g1.ok, false);
            assert.equal(g1.status.state, "offline");
            assert.equal(g2.ok, true);
            assert.equal(g2.status.state, "ready");

            // 2. Mutation timeout -> NO blind retry (exactly 1 wire send!), returns 504/502
            b1MutationWireCount = 0;
            const timeoutKey = formatPeerOperationKey(clock.now(), "no-blind-retry-key-01");
            const timedOutStart = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/sessions`,
                {
                    method: "POST",
                    body: {
                        operationKey: timeoutKey,
                        folder: "work",
                        model: ALLOWED_MODEL,
                        message: "timeout test",
                    },
                },
            );

            assert.ok(timedOutStart.status === 504 || timedOutStart.status === 502);
            assert.equal(b1MutationWireCount, 1, "Mutation timeout must NEVER blind-retry");
            hangB1 = false;

            // 3. Concurrent duplicate mutation with same operationKey -> 409 OPERATION_PENDING / CONFLICT
            //    and per-link concurrency cap (maxInFlightPerLink = 1) isolates link1 from link2!
            pauseB1Start = { started: createLatch(), release: createLatch() };
            b1MutationWireCount = 0;
            const inflightKey = formatPeerOperationKey(clock.now(), "concurrent-dup-key-01");
            const firstStart = apiCall<RelayedPeerStartResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/sessions`,
                {
                    method: "POST",
                    body: {
                        operationKey: inflightKey,
                        folder: "work",
                        model: ALLOWED_MODEL,
                        message: "first",
                    },
                },
            );

            await pauseB1Start.started.promise;

            // Same key + same intent -> 409 OPERATION_PENDING
            const dupPending = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/sessions`,
                {
                    method: "POST",
                    body: {
                        operationKey: inflightKey,
                        folder: "work",
                        model: ALLOWED_MODEL,
                        message: "first",
                    },
                },
            );

            assert.equal(dupPending.status, 409);
            assert.equal(dupPending.data.code, "OPERATION_PENDING");

            // Same key + different intent -> 409 OPERATION_KEY_CONFLICT
            const dupConflict = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/sessions`,
                {
                    method: "POST",
                    body: {
                        operationKey: inflightKey,
                        folder: "work",
                        model: ALLOWED_MODEL,
                        message: "different",
                    },
                },
            );

            assert.equal(dupConflict.status, 409);
            assert.equal(dupConflict.data.code, "OPERATION_KEY_CONFLICT");

            // Different request on link1 hits per-link in-flight cap (429 RATE_LIMITED),
            // while link2 is completely unaffected!
            const link1Capped = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/sessions`,
            );

            assert.equal(link1Capped.status, 429);
            assert.equal(link1Capped.data.code, "RATE_LIMITED");

            const link2Unaffected = await apiCall(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link2}/sessions`,
            );

            assert.equal(link2Unaffected.status, 200);
            assert.equal(b1MutationWireCount, 1);

            pauseB1Start.release.release();
            pauseB1Start = undefined;
            const finishedStart = await firstStart;

            assert.equal(finishedStart.status, 201);
            await until(
                () => !appB1.isBusy(finishedStart.data.sessionId as unknown as ConversationId),
                "first start run settled before long-poll tests",
            );

            // 4. Separate poller cap + wait cancellation on disconnect, endpoint update, unlink, disable, close
            const initEv1 = await apiCall<RelayedPeerEventsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/events`,
            );
            const cur1 = initEv1.data.nextCursor;

            // (a) Browser disconnect cancels long-poll immediately
            eventSignalStarted = createLatch();
            const abortCtrl = new AbortController();
            const pollDisc = apiCall(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/events?cursor=${encodeURIComponent(cur1)}&waitMs=30000`,
                { signal: abortCtrl.signal },
            ).catch(() => "aborted");

            await eventSignalStarted.promise;
            // Second concurrent poller on link1 -> 429 RATE_LIMITED (maxPollersPerLink = 1)
            const secondPoller = await apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/events?cursor=${encodeURIComponent(cur1)}&waitMs=10000`,
            );

            assert.equal(secondPoller.status, 429);
            assert.equal(secondPoller.data.code, "RATE_LIMITED");

            abortCtrl.abort();
            await pollDisc;
            await until(() => lastObservedEventSignal?.aborted === true, "disconnect aborts poll");

            // (b) Endpoint change cancels long-poll immediately
            eventSignalStarted = createLatch();
            const pollEp = apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/events?cursor=${encodeURIComponent(cur1)}&waitMs=30000`,
            );

            await eventSignalStarted.promise;
            await apiCall(srvA.base, ownerA, `/api/peers/outgoing/${link1}/endpoint`, {
                method: "POST",
                body: { endpoint: `http://localhost:${srvB1.port}` },
            });
            const pollEpRes = await pollEp;

            assert.equal(pollEpRes.status, 409);
            assert.equal(pollEpRes.data.code, "GENERATION_MISMATCH");

            // (c) Unlink cancels long-poll immediately
            const initEv2 = await apiCall<RelayedPeerEventsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link2}/events`,
            );
            const cur2 = initEv2.data.nextCursor;

            // Async race revalidation: disable + re-enable while listSessions on link2 is in flight!
            pauseB2List = { started: createLatch(), release: createLatch() };
            const racingList = apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link2}/sessions`,
            );

            await pauseB2List.started.promise;
            appA.disablePeers();
            appA.enablePeers();
            pauseB2List.release.release();
            pauseB2List = undefined;
            const racingListRes = await racingList;

            assert.equal(racingListRes.status, 409);
            assert.equal(racingListRes.data.code, "GENERATION_MISMATCH");

            // Re-probe link2, then test unlink cancels active long-poll
            await apiCall(srvA.base, ownerA, `/api/peers/outgoing/${link2}/probe`, {
                method: "POST",
                body: {},
            });
            eventSignalStarted = createLatch();
            const pollUnlink = apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link2}/events?cursor=${encodeURIComponent(cur2)}&waitMs=30000`,
            );

            await eventSignalStarted.promise;
            await apiCall(srvA.base, ownerA, `/api/peers/outgoing/${link2}/unlink`, {
                method: "POST",
                body: {},
            });
            const pollUnlinkRes = await pollUnlink;

            assert.ok(pollUnlinkRes.status === 404 || pollUnlinkRes.status === 409);

            // (d) Disable cancels active long-poll immediately
            await apiCall(srvA.base, ownerA, `/api/peers/outgoing/${link1}/probe`, {
                method: "POST",
                body: {},
            });
            const initEv1b = await apiCall<RelayedPeerEventsResponse>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/events`,
            );

            eventSignalStarted = createLatch();
            const pollDisable = apiCall<{ code: PeerProtocolErrorCode }>(
                srvA.base,
                ownerA,
                `/api/peers/outgoing/${link1}/events?cursor=${encodeURIComponent(initEv1b.data.nextCursor)}&waitMs=30000`,
            );

            await eventSignalStarted.promise;
            appA.disablePeers();
            const pollDisableRes = await pollDisable;

            assert.equal(pollDisableRes.status, 404);
            assert.equal(pollDisableRes.data.code, "PEERS_DISABLED");
            assert.equal(lastObservedEventSignal?.aborted, true);

            // (e) app.close() cancels active long-poll immediately
            appA.enablePeers();
            await apiCall(srvA.base, ownerA, `/api/peers/outgoing/${link1}/probe`, {
                method: "POST",
                body: {},
            });
            eventSignalStarted = createLatch();
            const pollClose = appA
                .peerClient()
                .pollEvents(link1, { cursor: initEv1b.data.nextCursor, waitMs: 30_000 })
                .catch((err: unknown) => err);

            await eventSignalStarted.promise;
            await closeApp(appA);
            const closeErr = await pollClose;

            assert.equal(lastObservedEventSignal?.aborted, true);
            assert.ok(closeErr instanceof Error);
        } finally {
            pauseB1Start?.release.release();
            pauseB2List?.release.release();
            await closeServer(srvA.server);
            await closeServer(srvB1.server);
            await closeServer(srvB2.server);
            await closeApp(appA);
            await closeApp(appB1);
            await closeApp(appB2);
        }
    });
});
