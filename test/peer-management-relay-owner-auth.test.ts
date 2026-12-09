/**
 * Defensive owner-auth pinning, revocation, and listener-cleanup invariant tests covering
 * owner-only peer management routes (`src/server/http/peer-management-routes.ts`) and ordinary
 * human peer relay routes (`src/server/http/peer-relay-routes.ts`).
 *
 * Fixture disclosure:
 * - Uses isolated disposable loopback `PocketApp` servers (`127.0.0.1:0`), a controlled spy
 *   `PeerTransport` wrapper, and scripted faux models (`faux/faux-1`) with deterministic
 *   `finally`/`after` teardown. Zero physical machines, external hosts, live sign-ins, or real
 *   model credentials.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { PocketApp } from "../src/server/app.ts";
import { createHandler } from "../src/server/http.ts";
import {
    createNodePeerTransport,
    formatPeerOperationKey,
    PeerProtocolError,
    type PeerTransport,
    type PeerTransportRequest,
    type PeerTransportResponse,
} from "../src/server/peers/index.ts";
import { cleanUp, home, owner, root, scriptedModel, until } from "./helpers.ts";

const ALLOWED_MODEL = "faux/faux-1";
const SENTINEL_TITLE = "sentinel-remote-session-title";
const SENTINEL_PROMPT = "sentinel-user-prompt";
const SENTINEL_REPLY = "sentinel-assistant-reply";

interface Deferred<T> {
    readonly promise: Promise<T>;
    resolve(value: T): void;
    reject(error: unknown): void;
}

function makeDeferred<T = void>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });

    return { promise, resolve, reject };
}

function makeOpKey(): string {
    return formatPeerOperationKey(Date.now(), randomBytes(8).toString("hex"));
}

interface SpyTransportHandle {
    readonly transport: PeerTransport;
    setIntercept(
        fn:
            | ((
                  req: PeerTransportRequest,
                  next: (req: PeerTransportRequest) => Promise<PeerTransportResponse>,
              ) => Promise<PeerTransportResponse>)
            | undefined,
    ): void;
}

function createSpyTransport(): SpyTransportHandle {
    const base = createNodePeerTransport();
    let intercept:
        | ((
              req: PeerTransportRequest,
              next: (req: PeerTransportRequest) => Promise<PeerTransportResponse>,
          ) => Promise<PeerTransportResponse>)
        | undefined;

    const transport: PeerTransport = {
        async send(req: PeerTransportRequest): Promise<PeerTransportResponse> {
            if (intercept !== undefined) {
                return intercept(req, (inner) => base.send(inner));
            }

            return base.send(req);
        },
    };

    return {
        transport,
        setIntercept(fn) {
            intercept = fn;
        },
    };
}

interface DisposablePeerServer {
    readonly dir: string;
    readonly cwd: string;
    readonly base: string;
    readonly spy: SpyTransportHandle;
    readonly app: PocketApp;
    readonly server: Server;
    readonly activeOwnerListeners: () => number;
    close(): Promise<void>;
}

const activeServers = new Set<DisposablePeerServer>();
const extraTempDirs: string[] = [];

after(async () => {
    for (const node of [...activeServers].reverse()) {
        await node.close();
    }

    for (const dir of extraTempDirs.splice(0).reverse()) {
        rmSync(dir, { recursive: true, force: true });
    }

    cleanUp();
});

async function startPeerServer(label: string): Promise<DisposablePeerServer> {
    const dir = mkdtempSync(join(root, `peer-mgmt-relay-owner-auth-${label}-`));
    const cwd = join(dir, "workspace");

    extraTempDirs.push(dir);
    mkdirSync(cwd, { recursive: true });

    const model = scriptedModel(() => fauxAssistantMessage([fauxText(SENTINEL_REPLY)]));
    const spy = createSpyTransport();
    const app = await PocketApp.open({
        dataDir: dir,
        defaultCwd: cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        peerTransport: spy.transport,
    });
    const origOnOwnerChange = app.config.onOwnerChange.bind(app.config);
    let listenerCount = 0;

    app.config.onOwnerChange = (listener) => {
        listenerCount += 1;

        const unsub = origOnOwnerChange(listener);
        let removed = false;

        return () => {
            if (!removed) {
                removed = true;
                listenerCount -= 1;
            }

            unsub();
        };
    };

    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createServer((req, res) => {
        handler(req, res);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const port = (server.address() as { port: number }).port;
    let closed = false;
    const node: DisposablePeerServer = {
        dir,
        cwd,
        base: `http://127.0.0.1:${port}`,
        spy,
        app,
        server,
        activeOwnerListeners: () => listenerCount,
        async close() {
            if (closed) {
                return;
            }

            closed = true;
            activeServers.delete(node);
            node.spy.setIntercept(undefined);
            node.server.closeAllConnections?.();
            await new Promise<void>((resolve) => node.server.close(() => resolve()));

            try {
                await node.app.close();
            } catch {
                // already closed
            }
        },
    };

    activeServers.add(node);

    return node;
}

async function closeNodes(...nodes: readonly DisposablePeerServer[]): Promise<void> {
    for (const node of [...nodes].reverse()) {
        await node.close();
    }
}

async function apiJson<T>(
    base: string,
    token: string,
    path: string,
    method: "GET" | "POST" = "GET",
    body?: unknown,
    options: { readonly includeXPocket?: boolean } = {},
): Promise<{ readonly status: number; readonly rawText: string; readonly data: T }> {
    const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
    };

    if (method === "POST") {
        if (options.includeXPocket !== false) {
            headers["x-pocket"] = "1";
        }

        headers["content-type"] = "application/json";
    }

    const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
    });
    const rawText = await res.text();
    const data = rawText === "" ? ({} as T) : (JSON.parse(rawText) as T);

    return { status: res.status, rawText, data };
}

function sendSplitJsonPost(
    base: string,
    token: string,
    path: string,
    firstChunk: string,
    secondChunk: string,
): {
    readonly finishBody: () => void;
    readonly abortRequest: () => void;
    readonly response: Promise<{
        readonly status: number;
        readonly rawText: string;
        readonly data: Record<string, unknown>;
    }>;
} {
    const url = new URL(path, base);
    const bodyBytes = Buffer.byteLength(firstChunk) + Buffer.byteLength(secondChunk);
    let finished = false;
    let settled = false;
    const result = makeDeferred<{
        readonly status: number;
        readonly rawText: string;
        readonly data: Record<string, unknown>;
    }>();

    const req = httpRequest(
        {
            hostname: url.hostname,
            port: Number(url.port),
            path: `${url.pathname}${url.search}`,
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
                "content-length": String(bodyBytes),
            },
        },
        (res) => {
            const chunks: Buffer[] = [];

            res.on("data", (chunk: Buffer) => {
                chunks.push(chunk);
            });
            res.on("end", () => {
                if (settled) {
                    return;
                }

                settled = true;

                const rawText = Buffer.concat(chunks).toString("utf8");
                const data = rawText === "" ? {} : (JSON.parse(rawText) as Record<string, unknown>);

                result.resolve({ status: res.statusCode ?? 0, rawText, data });
            });
        },
    );

    req.on("error", (error) => {
        if (!settled) {
            settled = true;
            result.reject(error);
        }
    });

    req.flushHeaders();
    req.write(firstChunk);

    return {
        finishBody() {
            if (!finished) {
                finished = true;
                req.end(secondChunk);
            }
        },
        abortRequest() {
            if (!finished) {
                finished = true;
                req.destroy();
            }
        },
        response: result.promise,
    };
}

function splitJsonBody(body: unknown): {
    readonly firstChunk: string;
    readonly secondChunk: string;
} {
    const serialized = JSON.stringify(body);
    const midpoint = Math.max(1, Math.floor(serialized.length / 2));

    return {
        firstChunk: serialized.slice(0, midpoint),
        secondChunk: serialized.slice(midpoint),
    };
}

function assertNoCredentialLeak(rawText: string, credentials: readonly string[]): void {
    for (const secret of credentials) {
        assert.ok(secret.length > 0);
        assert.equal(
            rawText.includes(secret),
            false,
            "response must never expose owner credentials",
        );
    }
}

function assertRevoked401(
    res: {
        readonly status: number;
        readonly rawText: string;
        readonly data: Record<string, unknown>;
    },
    credentials: readonly string[],
    forbiddenSubstrings: readonly string[] = [],
): void {
    assert.equal(res.status, 401);
    assert.deepEqual(res.data, { error: "Sign in again." });
    assertNoCredentialLeak(res.rawText, credentials);

    for (const token of forbiddenSubstrings) {
        assert.equal(
            res.rawText.includes(token),
            false,
            `401 response must not disclose '${token}'`,
        );
    }
}

async function createOfferOnB(nodeB: DisposablePeerServer): Promise<string> {
    const offerRes = await apiJson<{ readonly pairingString: string }>(
        nodeB.base,
        nodeB.app.config.ownerToken,
        "/api/peers/offers",
        "POST",
        {
            endpoint: nodeB.base,
            preset: "orchestrate",
            folderBindings: { work: nodeB.cwd },
            overrides: {
                models: [ALLOWED_MODEL],
                folders: ["work"],
                allowApprove: true,
            },
        },
    );

    assert.equal(offerRes.status, 201);

    return offerRes.data.pairingString;
}

async function pairUnconfirmedNodes(
    nodeA: DisposablePeerServer,
    nodeB: DisposablePeerServer,
): Promise<{ readonly linkId: string; readonly pairingString: string }> {
    nodeA.app.enablePeers();
    nodeB.app.enablePeers();

    const pairingString = await createOfferOnB(nodeB);
    const pairRes = await apiJson<{ readonly link: { readonly linkId: string } }>(
        nodeA.base,
        nodeA.app.config.ownerToken,
        "/api/peers/outgoing/pair",
        "POST",
        { pairingString },
    );

    assert.equal(pairRes.status, 201);

    return { linkId: pairRes.data.link.linkId, pairingString };
}

async function pairAndProbeNodes(
    nodeA: DisposablePeerServer,
    nodeB: DisposablePeerServer,
): Promise<string> {
    const { linkId } = await pairUnconfirmedNodes(nodeA, nodeB);
    const confirmRes = await apiJson(
        nodeB.base,
        nodeB.app.config.ownerToken,
        `/api/peers/pending/${linkId}/confirm`,
        "POST",
        {
            fingerprint: nodeA.app.peerService()!.publicIdentity().fingerprint,
            folderBindings: { work: nodeB.cwd },
        },
    );

    assert.equal(confirmRes.status, 200);

    const probeRes = await apiJson<{ readonly ok: boolean; readonly outcome: string }>(
        nodeA.base,
        nodeA.app.config.ownerToken,
        `/api/peers/outgoing/${linkId}/probe`,
        "POST",
        {},
    );

    assert.equal(probeRes.status, 200);
    assert.equal(probeRes.data.ok, true);
    assert.equal(probeRes.data.outcome, "verified");

    return linkId;
}

async function startSentinelRemoteSession(
    nodeA: DisposablePeerServer,
    linkId: string,
): Promise<number> {
    const startRes = await apiJson<{ readonly sessionId: number }>(
        nodeA.base,
        nodeA.app.config.ownerToken,
        `/api/peers/outgoing/${linkId}/sessions`,
        "POST",
        {
            operationKey: makeOpKey(),
            folder: "work",
            model: ALLOWED_MODEL,
            title: SENTINEL_TITLE,
            message: SENTINEL_PROMPT,
        },
    );

    assert.equal(startRes.status, 201);

    const sessionId = startRes.data.sessionId;

    await until(async () => {
        const entriesRes = await apiJson<{
            readonly entries: readonly { readonly text?: string }[];
        }>(
            nodeA.base,
            nodeA.app.config.ownerToken,
            `/api/peers/outgoing/${linkId}/sessions/${sessionId}/entries`,
        );

        return entriesRes.status === 200 && entriesRes.rawText.includes(SENTINEL_REPLY);
    }, "sentinel remote session to complete its first faux turn");

    return sessionId;
}

describe("Peer management routes: owner-auth pinning and revocation", () => {
    test("1. POST /api/peers/pending/:linkId/confirm rejects mid-body owner rotation without confirming and succeeds for live owner", async () => {
        const nodeA = await startPeerServer("confirm-a");
        const nodeB = await startPeerServer("confirm-b");

        try {
            const { linkId } = await pairUnconfirmedNodes(nodeA, nodeB);
            const fingerprintA = nodeA.app.peerService()!.publicIdentity().fingerprint;
            const oldToken = nodeB.app.config.ownerToken;
            const oldHash = owner(nodeB.app).tokenHash;
            const { firstChunk, secondChunk } = splitJsonBody({
                fingerprint: fingerprintA,
                folderBindings: { work: nodeB.cwd },
            });

            assert.equal(nodeB.app.peerService()!.listIncomingLinks().length, 0);
            assert.equal(
                nodeB.app
                    .peerService()!
                    .listPendingConfirmations()
                    .some((item) => item.linkId === linkId),
                true,
            );

            const inflight = sendSplitJsonPost(
                nodeB.base,
                oldToken,
                `/api/peers/pending/${linkId}/confirm`,
                firstChunk,
                secondChunk,
            );
            let newToken = "";

            try {
                await until(
                    () => nodeB.activeOwnerListeners() >= 1,
                    "confirm route to subscribe to onOwnerChange while reading body",
                );

                newToken = nodeB.app.config.rotateOwnerToken();

                const newHash = owner(nodeB.app).tokenHash;

                inflight.finishBody();

                const res = await inflight.response;

                assertRevoked401(res, [oldToken, newToken, oldHash, newHash], [linkId, "link"]);
                assert.equal(nodeB.app.peerService()!.listIncomingLinks().length, 0);
                assert.equal(
                    nodeB.app
                        .peerService()!
                        .listPendingConfirmations()
                        .some((item) => item.linkId === linkId),
                    true,
                );
                assert.equal(nodeB.activeOwnerListeners(), 0);
            } finally {
                inflight.abortRequest();
            }

            // Valid live owner succeeds and leaves zero active listeners.
            const liveRes = await apiJson<{ readonly link: { readonly linkId: string } }>(
                nodeB.base,
                newToken,
                `/api/peers/pending/${linkId}/confirm`,
                "POST",
                {
                    fingerprint: fingerprintA,
                    folderBindings: { work: nodeB.cwd },
                },
            );

            assert.equal(liveRes.status, 200);
            assert.equal(liveRes.data.link.linkId, linkId);
            assert.equal(nodeB.app.peerService()!.listIncomingLinks().length, 1);
            assert.equal(nodeB.app.peerService()!.listPendingConfirmations().length, 0);
            assert.equal(nodeB.activeOwnerListeners(), 0);
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });

    test("2. POST /api/peers/offers rejects mid-body and mid-sandbox-check owner rotation without creating an offer or disclosing pairingString", async () => {
        const nodeB = await startPeerServer("offers-b");

        try {
            nodeB.app.enablePeers();

            // Case A: Owner rotates mid-body.
            {
                const oldToken = nodeB.app.config.ownerToken;
                const oldHash = owner(nodeB.app).tokenHash;
                const { firstChunk, secondChunk } = splitJsonBody({
                    endpoint: nodeB.base,
                    preset: "orchestrate",
                    folderBindings: { work: nodeB.cwd },
                    overrides: { models: [ALLOWED_MODEL], folders: ["work"] },
                });
                const inflight = sendSplitJsonPost(
                    nodeB.base,
                    oldToken,
                    "/api/peers/offers",
                    firstChunk,
                    secondChunk,
                );

                try {
                    await until(
                        () => nodeB.activeOwnerListeners() >= 1,
                        "offers route to subscribe to onOwnerChange while reading body",
                    );

                    const newToken = nodeB.app.config.rotateOwnerToken();
                    const newHash = owner(nodeB.app).tokenHash;

                    inflight.finishBody();

                    const res = await inflight.response;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        ["pairingString", "offerId"],
                    );
                    assert.equal(res.data.pairingString, undefined);
                    assert.equal(nodeB.app.peerService()!.listOpenPairingOffers().length, 0);
                    assert.equal(nodeB.activeOwnerListeners(), 0);
                } finally {
                    inflight.abortRequest();
                }
            }

            // Case B: Owner rotates while awaiting refreshPeerSandboxAvailability() on a sandboxOnly offer.
            {
                const oldToken = nodeB.app.config.ownerToken;
                const oldHash = owner(nodeB.app).tokenHash;
                const origRefresh = nodeB.app.refreshPeerSandboxAvailability.bind(nodeB.app);
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();

                nodeB.app.refreshPeerSandboxAvailability = async () => {
                    paused.resolve();
                    await gate.promise;

                    return { available: true, backend: "qemu" };
                };

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        nodeB.base,
                        oldToken,
                        "/api/peers/offers",
                        "POST",
                        {
                            endpoint: nodeB.base,
                            preset: "orchestrate",
                            overrides: {
                                models: [ALLOWED_MODEL],
                                folders: [],
                                sandboxOnly: true,
                            },
                        },
                    );

                    await paused.promise;
                    assert.ok(nodeB.activeOwnerListeners() >= 1);

                    const newToken = nodeB.app.config.rotateOwnerToken();
                    const newHash = owner(nodeB.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        ["pairingString", "offerId"],
                    );
                    assert.equal(res.data.pairingString, undefined);
                    assert.equal(nodeB.app.peerService()!.listOpenPairingOffers().length, 0);
                    assert.equal(nodeB.activeOwnerListeners(), 0);
                } finally {
                    nodeB.app.refreshPeerSandboxAvailability = origRefresh;
                    gate.resolve();
                }
            }
        } finally {
            await closeNodes(nodeB);
        }
    });

    test("3. POST /api/peers/folders rejects mid-body owner rotation and leaves peerFolderBindings unchanged", async () => {
        const nodeB = await startPeerServer("folders-b");

        try {
            nodeB.app.enablePeers();

            const baselineBindings = nodeB.app.config.peerFolderBindings;
            const oldToken = nodeB.app.config.ownerToken;
            const oldHash = owner(nodeB.app).tokenHash;
            const { firstChunk, secondChunk } = splitJsonBody({
                folders: { work: nodeB.cwd },
            });
            const inflight = sendSplitJsonPost(
                nodeB.base,
                oldToken,
                "/api/peers/folders",
                firstChunk,
                secondChunk,
            );

            try {
                await until(
                    () => nodeB.activeOwnerListeners() >= 1,
                    "folders route to subscribe to onOwnerChange while reading body",
                );

                const newToken = nodeB.app.config.rotateOwnerToken();
                const newHash = owner(nodeB.app).tokenHash;

                inflight.finishBody();

                const res = await inflight.response;

                assertRevoked401(
                    res,
                    [oldToken, newToken, oldHash, newHash],
                    ["folders", nodeB.cwd],
                );
                assert.deepEqual(nodeB.app.config.peerFolderBindings, baselineBindings);
                assert.equal(nodeB.activeOwnerListeners(), 0);
            } finally {
                inflight.abortRequest();
            }
        } finally {
            await closeNodes(nodeB);
        }
    });

    test("4. POST /api/peers/links/:linkId/narrow guards mid-body, internal refreshPeerSandboxAvailability, and post-commit cleanup owner rotation", async () => {
        const nodeA = await startPeerServer("narrow-a");
        const nodeB = await startPeerServer("narrow-b");

        try {
            const linkId = await pairAndProbeNodes(nodeA, nodeB);
            const baselineCeiling = nodeB.app.peerService()!.getIncomingLink(linkId)!.ceiling;

            assert.equal(baselineCeiling.allowAgents, true);
            assert.notEqual(baselineCeiling.sandboxOnly, true);

            // Case A: Owner rotates mid-body -> 401, link ceiling unchanged.
            {
                const oldToken = nodeB.app.config.ownerToken;
                const oldHash = owner(nodeB.app).tokenHash;
                const { firstChunk, secondChunk } = splitJsonBody({
                    ceiling: { ...baselineCeiling, allowAgents: false },
                });
                const inflight = sendSplitJsonPost(
                    nodeB.base,
                    oldToken,
                    `/api/peers/links/${linkId}/narrow`,
                    firstChunk,
                    secondChunk,
                );

                try {
                    await until(
                        () => nodeB.activeOwnerListeners() >= 1,
                        "narrow route to subscribe to onOwnerChange while reading body",
                    );

                    const newToken = nodeB.app.config.rotateOwnerToken();
                    const newHash = owner(nodeB.app).tokenHash;

                    inflight.finishBody();

                    const res = await inflight.response;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [linkId, "cleanupComplete"],
                    );
                    assert.deepEqual(
                        nodeB.app.peerService()!.getIncomingLink(linkId)!.ceiling,
                        baselineCeiling,
                    );
                    assert.equal(nodeB.activeOwnerListeners(), 0);
                } finally {
                    inflight.abortRequest();
                }
            }

            // Case B: Owner rotates during narrowIncomingPeerLinkDetailed's internal
            // refreshPeerSandboxAvailability() wait (call #2) -> 401, sandboxOnly still false.
            {
                const oldToken = nodeB.app.config.ownerToken;
                const oldHash = owner(nodeB.app).tokenHash;
                const origRefresh = nodeB.app.refreshPeerSandboxAvailability.bind(nodeB.app);
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();
                let refreshCalls = 0;

                nodeB.app.refreshPeerSandboxAvailability = async () => {
                    refreshCalls += 1;

                    if (refreshCalls === 1) {
                        // Allow the route's pre-check to pass so execution enters
                        // narrowIncomingPeerLinkDetailed's internal sandbox check.
                        return { available: true, backend: "qemu" };
                    }

                    paused.resolve();
                    await gate.promise;

                    return { available: true, backend: "qemu" };
                };

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        nodeB.base,
                        oldToken,
                        `/api/peers/links/${linkId}/narrow`,
                        "POST",
                        {
                            ceiling: {
                                ...baselineCeiling,
                                folders: [],
                                sandboxOnly: true,
                            },
                        },
                    );

                    await paused.promise;
                    assert.equal(refreshCalls, 2);
                    assert.ok(nodeB.activeOwnerListeners() >= 1);

                    const newToken = nodeB.app.config.rotateOwnerToken();
                    const newHash = owner(nodeB.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [linkId, "cleanupComplete", "sandboxOnly"],
                    );
                    assert.notEqual(
                        nodeB.app.peerService()!.getIncomingLink(linkId)!.ceiling.sandboxOnly,
                        true,
                    );
                    assert.deepEqual(
                        nodeB.app.peerService()!.getIncomingLink(linkId)!.ceiling,
                        baselineCeiling,
                    );
                    assert.equal(nodeB.activeOwnerListeners(), 0);
                } finally {
                    nodeB.app.refreshPeerSandboxAvailability = origRefresh;
                    gate.resolve();
                }
            }

            // Case C: Owner rotates AFTER narrowing validly committed (during post-commit cleanup)
            // -> narrowing stays committed, route returns 401 without disclosing { link, cleanupComplete }.
            {
                const oldToken = nodeB.app.config.ownerToken;
                const oldHash = owner(nodeB.app).tokenHash;
                const origSnapshot = nodeB.app.harness.snapshot.bind(nodeB.app.harness);
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();
                let pausedOnce = false;

                nodeB.app.harness.snapshot = (async (...args: Parameters<typeof origSnapshot>) => {
                    const committed =
                        nodeB.app.peerService()?.getIncomingLink(linkId)?.ceiling.allowAgents ===
                        false;

                    if (!pausedOnce && committed) {
                        pausedOnce = true;
                        paused.resolve();
                        await gate.promise;
                    }

                    return origSnapshot(...args);
                }) as typeof origSnapshot;

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        nodeB.base,
                        oldToken,
                        `/api/peers/links/${linkId}/narrow`,
                        "POST",
                        {
                            ceiling: { ...baselineCeiling, allowAgents: false },
                        },
                    );

                    await paused.promise;
                    assert.equal(
                        nodeB.app.peerService()!.getIncomingLink(linkId)!.ceiling.allowAgents,
                        false,
                    );
                    assert.ok(nodeB.activeOwnerListeners() >= 1);

                    const newToken = nodeB.app.config.rotateOwnerToken();
                    const newHash = owner(nodeB.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [linkId, "cleanupComplete", "cleanupFailures", "link"],
                    );
                    assert.equal(
                        nodeB.app.peerService()!.getIncomingLink(linkId)!.ceiling.allowAgents,
                        false,
                    );
                    assert.equal(nodeB.activeOwnerListeners(), 0);
                } finally {
                    nodeB.app.harness.snapshot = origSnapshot;
                    gate.resolve();
                }
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });

    test("5. POST /api/peers/links/:linkId/revoke guards mid-body and post-commit cleanup owner rotation", async () => {
        const nodeA = await startPeerServer("revoke-a");
        const nodeB = await startPeerServer("revoke-b");

        try {
            const linkId = await pairAndProbeNodes(nodeA, nodeB);

            // Case A: Owner rotates mid-body -> 401, incoming link NOT revoked.
            {
                const oldToken = nodeB.app.config.ownerToken;
                const oldHash = owner(nodeB.app).tokenHash;
                const { firstChunk, secondChunk } = splitJsonBody({ stopPeerOriginRuns: true });
                const inflight = sendSplitJsonPost(
                    nodeB.base,
                    oldToken,
                    `/api/peers/links/${linkId}/revoke`,
                    firstChunk,
                    secondChunk,
                );

                try {
                    await until(
                        () => nodeB.activeOwnerListeners() >= 1,
                        "revoke route to subscribe to onOwnerChange while reading body",
                    );

                    const newToken = nodeB.app.config.rotateOwnerToken();
                    const newHash = owner(nodeB.app).tokenHash;

                    inflight.finishBody();

                    const res = await inflight.response;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [linkId, "revoked", "cleanupComplete"],
                    );
                    assert.notEqual(nodeB.app.peerService()!.getIncomingLink(linkId), undefined);
                    assert.equal(nodeB.activeOwnerListeners(), 0);
                } finally {
                    inflight.abortRequest();
                }
            }

            // Case B: Owner rotates AFTER revocation validly committed (during post-commit cleanup)
            // -> revocation stays committed, route returns 401 without disclosing result.
            {
                const oldToken = nodeB.app.config.ownerToken;
                const oldHash = owner(nodeB.app).tokenHash;
                const origSnapshot = nodeB.app.harness.snapshot.bind(nodeB.app.harness);
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();
                let pausedOnce = false;

                nodeB.app.harness.snapshot = (async (...args: Parameters<typeof origSnapshot>) => {
                    const revoked = nodeB.app.peerService()?.getIncomingLink(linkId) === undefined;

                    if (!pausedOnce && revoked) {
                        pausedOnce = true;
                        paused.resolve();
                        await gate.promise;
                    }

                    return origSnapshot(...args);
                }) as typeof origSnapshot;

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        nodeB.base,
                        oldToken,
                        `/api/peers/links/${linkId}/revoke`,
                        "POST",
                        { stopPeerOriginRuns: true },
                    );

                    await paused.promise;
                    assert.equal(nodeB.app.peerService()!.getIncomingLink(linkId), undefined);
                    assert.ok(nodeB.activeOwnerListeners() >= 1);

                    const newToken = nodeB.app.config.rotateOwnerToken();
                    const newHash = owner(nodeB.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [linkId, "revoked", "cleanupComplete", "stoppedRuns"],
                    );
                    assert.equal(nodeB.app.peerService()!.getIncomingLink(linkId), undefined);
                    assert.equal(nodeB.activeOwnerListeners(), 0);
                } finally {
                    nodeB.app.harness.snapshot = origSnapshot;
                    gate.resolve();
                }
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });

    test("6. GET /api/peers/links returns 401 without disclosing link IDs or link data when owner rotates during enrichIncomingLinks", async () => {
        const nodeA = await startPeerServer("links-a");
        const nodeB = await startPeerServer("links-b");

        try {
            const linkId = await pairAndProbeNodes(nodeA, nodeB);
            const oldToken = nodeB.app.config.ownerToken;
            const oldHash = owner(nodeB.app).tokenHash;
            const admission = nodeB.app.peerMutations.admission;
            const origGetAccounting = admission.getLinkAccounting.bind(admission);
            const paused = makeDeferred<void>();
            const gate = makeDeferred<void>();

            admission.getLinkAccounting = async (targetLinkId: string) => {
                paused.resolve();
                await gate.promise;

                return origGetAccounting(targetLinkId);
            };

            try {
                const reqPromise = apiJson<Record<string, unknown>>(
                    nodeB.base,
                    oldToken,
                    "/api/peers/links",
                );

                await paused.promise;
                assert.ok(nodeB.activeOwnerListeners() >= 1);

                const newToken = nodeB.app.config.rotateOwnerToken();
                const newHash = owner(nodeB.app).tokenHash;

                gate.resolve();

                const res = await reqPromise;

                assertRevoked401(
                    res,
                    [oldToken, newToken, oldHash, newHash],
                    [
                        linkId,
                        "incoming",
                        "outgoing",
                        "observedSpend",
                        nodeA.app.peerService()!.publicIdentity().id,
                    ],
                );
                assert.equal(nodeB.activeOwnerListeners(), 0);
            } finally {
                admission.getLinkAccounting = origGetAccounting;
                gate.resolve();
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });

    test("7. POST /api/peers/enable and POST /api/peers/disable return 401 without disclosing identity/status on rotation during async recovery/flush while preserving committed state", async () => {
        const node = await startPeerServer("enable-disable");

        try {
            assert.equal(node.app.peerService(), undefined);

            // Enable: rotate while awaiting recoverPendingPeerMutations.
            {
                const oldToken = node.app.config.ownerToken;
                const oldHash = owner(node.app).tokenHash;
                const origRecover = node.app.recoverPendingPeerMutations.bind(node.app);
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();

                node.app.recoverPendingPeerMutations = async (options) => {
                    paused.resolve();
                    await gate.promise;

                    return origRecover(options);
                };

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        node.base,
                        oldToken,
                        "/api/peers/enable",
                        "POST",
                        {},
                    );

                    await paused.promise;
                    assert.notEqual(node.app.peerService(), undefined);
                    assert.ok(node.activeOwnerListeners() >= 1);

                    const peerId = node.app.peerService()!.publicIdentity().id;
                    const fingerprint = node.app.peerService()!.publicIdentity().fingerprint;
                    const newToken = node.app.config.rotateOwnerToken();
                    const newHash = owner(node.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        ["identity", "enabled", peerId, fingerprint],
                    );
                    assert.notEqual(node.app.peerService(), undefined);
                    assert.equal(node.activeOwnerListeners(), 0);
                } finally {
                    node.app.recoverPendingPeerMutations = origRecover;
                    gate.resolve();
                }
            }

            // Disable: rotate while awaiting flushPeerLifecycle.
            {
                const oldToken = node.app.config.ownerToken;
                const oldHash = owner(node.app).tokenHash;
                const origFlush = node.app.flushPeerLifecycle.bind(node.app);
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();

                node.app.flushPeerLifecycle = async () => {
                    paused.resolve();
                    await gate.promise;

                    return origFlush();
                };

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        node.base,
                        oldToken,
                        "/api/peers/disable",
                        "POST",
                        {},
                    );

                    await paused.promise;
                    assert.equal(node.app.peerService(), undefined);
                    assert.ok(node.activeOwnerListeners() >= 1);

                    const newToken = node.app.config.rotateOwnerToken();
                    const newHash = owner(node.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(res, [oldToken, newToken, oldHash, newHash], ["enabled"]);
                    assert.equal(node.app.peerService(), undefined);
                    assert.equal(node.activeOwnerListeners(), 0);
                } finally {
                    node.app.flushPeerLifecycle = origFlush;
                    gate.resolve();
                }
            }
        } finally {
            await closeNodes(node);
        }
    });

    test("8. POST /api/peers/outgoing/pair guards mid-body, mid-descriptor fetch race, and mid-pair exchange race without saving outgoing link", async () => {
        const nodeA = await startPeerServer("pair-a");
        const nodeB = await startPeerServer("pair-b");

        try {
            nodeA.app.enablePeers();
            nodeB.app.enablePeers();

            const pairingString1 = await createOfferOnB(nodeB);

            // Case A: Owner rotates mid-body -> 401, zero outbound peer requests, no outgoing link saved.
            {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                let outboundCount = 0;

                nodeA.spy.setIntercept(async (req, next) => {
                    outboundCount += 1;

                    return next(req);
                });

                const { firstChunk, secondChunk } = splitJsonBody({
                    pairingString: pairingString1,
                });
                const inflight = sendSplitJsonPost(
                    nodeA.base,
                    oldToken,
                    "/api/peers/outgoing/pair",
                    firstChunk,
                    secondChunk,
                );

                try {
                    await until(
                        () => nodeA.activeOwnerListeners() >= 1,
                        "pair route to subscribe to onOwnerChange while reading body",
                    );

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    inflight.finishBody();

                    const res = await inflight.response;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [pairingString1, "capabilities"],
                    );
                    assert.equal(outboundCount, 0);
                    assert.equal(nodeA.app.peerService()!.listOutgoingLinks().length, 0);
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    inflight.abortRequest();
                    nodeA.spy.setIntercept(undefined);
                }
            }

            // Case B: Owner rotates mid-descriptor fetch (race where descriptor resolves right
            // after rotation) -> 401, POST /peer/v1/pair is NEVER sent, no outgoing link saved.
            {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();
                let pairRequestsSent = 0;

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation === "descriptor") {
                        const realRes = await next({ ...req, signal: undefined });

                        assert.equal(realRes.status, 200);
                        paused.resolve();
                        await gate.promise;

                        return realRes;
                    }

                    if (req.operation === "pair") {
                        pairRequestsSent += 1;
                    }

                    return next(req);
                });

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        nodeA.base,
                        oldToken,
                        "/api/peers/outgoing/pair",
                        "POST",
                        { pairingString: pairingString1 },
                    );

                    await paused.promise;
                    assert.ok(nodeA.activeOwnerListeners() >= 1);

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [pairingString1, "capabilities"],
                    );
                    assert.equal(pairRequestsSent, 0);
                    assert.equal(nodeA.app.peerService()!.listOutgoingLinks().length, 0);
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    gate.resolve();
                    nodeA.spy.setIntercept(undefined);
                }
            }

            // Case C: Owner rotates mid-/peer/v1/pair exchange (race where B's real 200 pair
            // response resolves right after rotation) -> 401, zero outgoing link saved locally on A.
            {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation === "pair") {
                        const realRes = await next({ ...req, signal: undefined });

                        assert.equal(realRes.status, 200);
                        paused.resolve();
                        await gate.promise;

                        return realRes;
                    }

                    return next(req);
                });

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        nodeA.base,
                        oldToken,
                        "/api/peers/outgoing/pair",
                        "POST",
                        { pairingString: pairingString1 },
                    );

                    await paused.promise;
                    assert.ok(nodeA.activeOwnerListeners() >= 1);

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [pairingString1, "capabilities", "awaiting_peer_owner"],
                    );
                    assert.equal(nodeA.app.peerService()!.listOutgoingLinks().length, 0);
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    gate.resolve();
                    nodeA.spy.setIntercept(undefined);
                }
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });

    test("9. POST /api/peers/outgoing/:linkId/endpoint/review, /endpoint, and /agents reject mid-body owner rotation with zero mutation or disclosure", async () => {
        const nodeA = await startPeerServer("outgoing-mut-a");
        const nodeB = await startPeerServer("outgoing-mut-b");

        try {
            const linkId = await pairAndProbeNodes(nodeA, nodeB);
            const baselineLink = nodeA.app.peerService()!.outgoingLinkView(linkId)!;
            const cases: readonly {
                readonly path: string;
                readonly body: Record<string, unknown>;
                readonly forbidden: readonly string[];
            }[] = [
                {
                    path: `/api/peers/outgoing/${linkId}/endpoint/review`,
                    body: { endpoint: "http://127.0.0.1:19999" },
                    forbidden: ["review", "19999", linkId],
                },
                {
                    path: `/api/peers/outgoing/${linkId}/endpoint`,
                    body: { endpoint: "http://127.0.0.1:19999" },
                    forbidden: ["requiresProbe", "19999", linkId],
                },
                {
                    path: `/api/peers/outgoing/${linkId}/agents`,
                    body: { agentsEnabled: !baselineLink.agentsEnabled },
                    forbidden: ["agentsEnabled", linkId],
                },
            ];

            for (const testCase of cases) {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                const { firstChunk, secondChunk } = splitJsonBody(testCase.body);
                const inflight = sendSplitJsonPost(
                    nodeA.base,
                    oldToken,
                    testCase.path,
                    firstChunk,
                    secondChunk,
                );

                try {
                    await until(
                        () => nodeA.activeOwnerListeners() >= 1,
                        `${testCase.path} to subscribe to onOwnerChange while reading body`,
                    );

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    inflight.finishBody();

                    const res = await inflight.response;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        testCase.forbidden,
                    );

                    const current = nodeA.app.peerService()!.outgoingLinkView(linkId)!;

                    assert.equal(current.endpoint, baselineLink.endpoint);
                    assert.equal(current.endpointGeneration, baselineLink.endpointGeneration);
                    assert.equal(current.endpointProbed, baselineLink.endpointProbed);
                    assert.equal(current.agentsEnabled, baselineLink.agentsEnabled);
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    inflight.abortRequest();
                }
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });

    test("10. POST /api/peers/outgoing/:linkId/probe guards mid-body and mid-probe response race without mutating confirmation or disclosing result", async () => {
        const nodeA = await startPeerServer("probe-a");
        const nodeB = await startPeerServer("probe-b");

        try {
            const { linkId } = await pairUnconfirmedNodes(nodeA, nodeB);

            // Confirm on B so B will return a genuine 200 signed probe reply, while A still sees
            // the link as unconfirmed (`awaiting_peer_owner`) and unprobed.
            const confirmRes = await apiJson(
                nodeB.base,
                nodeB.app.config.ownerToken,
                `/api/peers/pending/${linkId}/confirm`,
                "POST",
                {
                    fingerprint: nodeA.app.peerService()!.publicIdentity().fingerprint,
                    folderBindings: { work: nodeB.cwd },
                },
            );

            assert.equal(confirmRes.status, 200);
            assert.equal(
                nodeA.app.peerService()!.outgoingLinkView(linkId)!.confirmation,
                "awaiting_peer_owner",
            );
            assert.equal(nodeA.app.peerService()!.outgoingLinkView(linkId)!.endpointProbed, false);

            // Case A: Owner rotates mid-body -> 401, zero probe sent.
            {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                let probesSent = 0;

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation === "probe") {
                        probesSent += 1;
                    }

                    return next(req);
                });

                const inflight = sendSplitJsonPost(
                    nodeA.base,
                    oldToken,
                    `/api/peers/outgoing/${linkId}/probe`,
                    "{",
                    "}",
                );

                try {
                    await until(
                        () => nodeA.activeOwnerListeners() >= 1,
                        "probe route to subscribe to onOwnerChange while reading body",
                    );

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    inflight.finishBody();

                    const res = await inflight.response;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [linkId, "verified", "outcome"],
                    );
                    assert.equal(probesSent, 0);
                    assert.equal(
                        nodeA.app.peerService()!.outgoingLinkView(linkId)!.confirmation,
                        "awaiting_peer_owner",
                    );
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    inflight.abortRequest();
                    nodeA.spy.setIntercept(undefined);
                }
            }

            // Case B: Owner rotates mid-probe (race where B's real 200 probe response resolves
            // right after rotation) -> 401, confirmation/probe state not mutated, result not disclosed.
            {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation === "probe") {
                        const realRes = await next({ ...req, signal: undefined });

                        assert.equal(realRes.status, 200);
                        paused.resolve();
                        await gate.promise;

                        return realRes;
                    }

                    return next(req);
                });

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        nodeA.base,
                        oldToken,
                        `/api/peers/outgoing/${linkId}/probe`,
                        "POST",
                        {},
                    );

                    await paused.promise;
                    assert.ok(nodeA.activeOwnerListeners() >= 1);

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [linkId, "verified", "outcome", "probedAt"],
                    );

                    const view = nodeA.app.peerService()!.outgoingLinkView(linkId)!;

                    assert.equal(view.confirmation, "awaiting_peer_owner");
                    assert.equal(view.endpointProbed, false);
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    gate.resolve();
                    nodeA.spy.setIntercept(undefined);
                }
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });

    test("11. POST /api/peers/outgoing/:linkId/unlink guards mid-body rotation and aborts best-effort remote unlink synchronously on post-commit rotation", async () => {
        const nodeA = await startPeerServer("unlink-a");
        const nodeB = await startPeerServer("unlink-b");

        try {
            const linkId = await pairAndProbeNodes(nodeA, nodeB);

            // Case A: Owner rotates mid-body -> 401, local outgoing link NOT deleted, zero remote unlink sent.
            {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                let remoteUnlinksSent = 0;

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation === "unlink") {
                        remoteUnlinksSent += 1;
                    }

                    return next(req);
                });

                const inflight = sendSplitJsonPost(
                    nodeA.base,
                    oldToken,
                    `/api/peers/outgoing/${linkId}/unlink`,
                    "{",
                    "}",
                );

                try {
                    await until(
                        () => nodeA.activeOwnerListeners() >= 1,
                        "unlink route to subscribe to onOwnerChange while reading body",
                    );

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    inflight.finishBody();

                    const res = await inflight.response;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [linkId, "localRemoved", "remoteUnlink"],
                    );
                    assert.notEqual(nodeA.app.peerService()!.getOutgoingLink(linkId), undefined);
                    assert.equal(remoteUnlinksSent, 0);
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    inflight.abortRequest();
                    nodeA.spy.setIntercept(undefined);
                }
            }

            // Case B: Owner rotates during best-effort remote unlink AFTER local unlink validly
            // committed -> local link stays deleted, remote unlink signal aborts synchronously,
            // route returns 401 without disclosing result.
            {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();
                let abortedSynchronously = false;

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation !== "unlink") {
                        return next(req);
                    }

                    assert.ok(req.signal !== undefined);
                    assert.equal(req.signal.aborted, false);

                    return new Promise<PeerTransportResponse>((resolve, reject) => {
                        const onAbort = () => {
                            abortedSynchronously = true;
                            reject(
                                new PeerProtocolError(
                                    "TRANSPORT_ABORTED",
                                    503,
                                    "Remote unlink aborted.",
                                ),
                            );
                        };

                        req.signal!.addEventListener("abort", onAbort, { once: true });
                        paused.resolve();
                        void gate.promise.then(() => {
                            req.signal!.removeEventListener("abort", onAbort);

                            if (!abortedSynchronously) {
                                void next(req).then(resolve, reject);
                            }
                        });
                    });
                });

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        nodeA.base,
                        oldToken,
                        `/api/peers/outgoing/${linkId}/unlink`,
                        "POST",
                        {},
                    );

                    await paused.promise;
                    assert.equal(nodeA.app.peerService()!.getOutgoingLink(linkId), undefined);
                    assert.ok(nodeA.activeOwnerListeners() >= 1);

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    assert.equal(
                        abortedSynchronously,
                        true,
                        "remote unlink signal must abort synchronously on owner token rotation",
                    );

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [linkId, "localRemoved", "remoteUnlink"],
                    );
                    assert.equal(nodeA.app.peerService()!.getOutgoingLink(linkId), undefined);
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    gate.resolve();
                    nodeA.spy.setIntercept(undefined);
                }
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });
});

describe("Peer relay routes: owner-auth pinning, revocation, and disconnect cleanup", () => {
    test("12. GET /api/peers/outgoing/sessions and GET /api/peers/outgoing/:linkId/sessions return 401 without disclosing session titles/IDs on mid-fetch owner rotation", async () => {
        const nodeA = await startPeerServer("relay-sessions-a");
        const nodeB = await startPeerServer("relay-sessions-b");

        try {
            const linkId = await pairAndProbeNodes(nodeA, nodeB);
            const sessionId = await startSentinelRemoteSession(nodeA, linkId);
            const paths = [
                "/api/peers/outgoing/sessions",
                `/api/peers/outgoing/${linkId}/sessions`,
            ];

            for (const path of paths) {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation === "sessions.list") {
                        const realRes = await next({ ...req, signal: undefined });

                        assert.equal(realRes.status, 200);
                        paused.resolve();
                        await gate.promise;

                        return realRes;
                    }

                    return next(req);
                });

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(nodeA.base, oldToken, path);

                    await paused.promise;
                    assert.ok(nodeA.activeOwnerListeners() >= 1);

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [SENTINEL_TITLE, String(sessionId), linkId, "sessions", "peers"],
                    );
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    gate.resolve();
                    nodeA.spy.setIntercept(undefined);
                }
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });

    test("13. GET /api/peers/outgoing/:linkId/events aborts outbound long-poll signal synchronously on owner rotation and returns 401 without disclosing events", async () => {
        const nodeA = await startPeerServer("relay-events-a");
        const nodeB = await startPeerServer("relay-events-b");

        try {
            const linkId = await pairAndProbeNodes(nodeA, nodeB);
            const oldToken = nodeA.app.config.ownerToken;
            const oldHash = owner(nodeA.app).tokenHash;
            const paused = makeDeferred<void>();
            const gate = makeDeferred<void>();
            let abortedSynchronously = false;

            nodeA.spy.setIntercept(async (req, next) => {
                if (req.operation !== "events") {
                    return next(req);
                }

                assert.ok(req.signal !== undefined);
                assert.equal(req.signal.aborted, false);

                return new Promise<PeerTransportResponse>((resolve, reject) => {
                    const onAbort = () => {
                        abortedSynchronously = true;
                        reject(
                            new PeerProtocolError(
                                "TRANSPORT_ABORTED",
                                503,
                                "Event long-poll aborted.",
                            ),
                        );
                    };

                    req.signal!.addEventListener("abort", onAbort, { once: true });
                    paused.resolve();
                    void gate.promise.then(() => {
                        req.signal!.removeEventListener("abort", onAbort);

                        if (!abortedSynchronously) {
                            void next(req).then(resolve, reject);
                        }
                    });
                });
            });

            try {
                const reqPromise = apiJson<Record<string, unknown>>(
                    nodeA.base,
                    oldToken,
                    `/api/peers/outgoing/${linkId}/events?waitMs=25000`,
                );

                await paused.promise;
                assert.ok(nodeA.activeOwnerListeners() >= 1);

                const newToken = nodeA.app.config.rotateOwnerToken();
                const newHash = owner(nodeA.app).tokenHash;

                assert.equal(
                    abortedSynchronously,
                    true,
                    "long-poll outbound req.signal must abort synchronously on owner token rotation",
                );

                gate.resolve();

                const res = await reqPromise;

                assertRevoked401(
                    res,
                    [oldToken, newToken, oldHash, newHash],
                    [linkId, "events", "nextCursor"],
                );
                assert.equal(nodeA.activeOwnerListeners(), 0);
            } finally {
                gate.resolve();
                nodeA.spy.setIntercept(undefined);
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });

    test("14. GET /folders, /models, /spend, and /sessions/:id/entries return 401 without disclosing peer data when owner rotates mid-fetch", async () => {
        const nodeA = await startPeerServer("relay-reads-a");
        const nodeB = await startPeerServer("relay-reads-b");

        try {
            const linkId = await pairAndProbeNodes(nodeA, nodeB);
            const sessionId = await startSentinelRemoteSession(nodeA, linkId);
            const cases: readonly {
                readonly path: string;
                readonly operation: PeerTransportRequest["operation"];
                readonly forbidden: readonly string[];
            }[] = [
                {
                    path: `/api/peers/outgoing/${linkId}/folders?refresh=1`,
                    operation: "folders",
                    forbidden: ["work", "folders", linkId],
                },
                {
                    path: `/api/peers/outgoing/${linkId}/models?refresh=1`,
                    operation: "models",
                    forbidden: [ALLOWED_MODEL, "models", linkId],
                },
                {
                    path: `/api/peers/outgoing/${linkId}/spend?refresh=1`,
                    operation: "spend",
                    forbidden: ["observedSpendUsd", "spend", linkId],
                },
                {
                    path: `/api/peers/outgoing/${linkId}/sessions/${sessionId}/entries`,
                    operation: "sessions.entries",
                    forbidden: [SENTINEL_PROMPT, SENTINEL_REPLY, "entries", linkId],
                },
            ];

            for (const testCase of cases) {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation === testCase.operation) {
                        const realRes = await next({ ...req, signal: undefined });

                        assert.equal(realRes.status, 200);
                        paused.resolve();
                        await gate.promise;

                        return realRes;
                    }

                    return next(req);
                });

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        nodeA.base,
                        oldToken,
                        testCase.path,
                    );

                    await paused.promise;
                    assert.ok(nodeA.activeOwnerListeners() >= 1);

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        testCase.forbidden,
                    );
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    gate.resolve();
                    nodeA.spy.setIntercept(undefined);
                }
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });

    test("15. POST /sessions, /messages, /stop, and /archive guard mid-body rotation, mid-dispatch race, and post-capability-fetch pre-POST rotation", async () => {
        const nodeA = await startPeerServer("relay-muts-a");
        const nodeB = await startPeerServer("relay-muts-b");

        try {
            const linkId = await pairAndProbeNodes(nodeA, nodeB);
            const sessionId = await startSentinelRemoteSession(nodeA, linkId);

            // Case A: Owner rotates mid-body on each of POST /sessions, /messages, /stop, /archive
            // -> 401, zero remote dispatch to B.
            const midBodyCases: readonly {
                readonly path: string;
                readonly body: Record<string, unknown>;
            }[] = [
                {
                    path: `/api/peers/outgoing/${linkId}/sessions`,
                    body: {
                        operationKey: makeOpKey(),
                        folder: "work",
                        model: ALLOWED_MODEL,
                        message: "should-never-start",
                    },
                },
                {
                    path: `/api/peers/outgoing/${linkId}/sessions/${sessionId}/messages`,
                    body: {
                        operationKey: makeOpKey(),
                        text: "should-never-send",
                    },
                },
                {
                    path: `/api/peers/outgoing/${linkId}/sessions/${sessionId}/stop`,
                    body: {
                        operationKey: makeOpKey(),
                    },
                },
                {
                    path: `/api/peers/outgoing/${linkId}/sessions/${sessionId}/archive`,
                    body: {
                        operationKey: makeOpKey(),
                        archived: true,
                    },
                },
            ];

            for (const testCase of midBodyCases) {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                let remoteDispatches = 0;

                nodeA.spy.setIntercept(async (req, next) => {
                    remoteDispatches += 1;

                    return next(req);
                });

                const { firstChunk, secondChunk } = splitJsonBody(testCase.body);
                const inflight = sendSplitJsonPost(
                    nodeA.base,
                    oldToken,
                    testCase.path,
                    firstChunk,
                    secondChunk,
                );

                try {
                    await until(
                        () => nodeA.activeOwnerListeners() >= 1,
                        `${testCase.path} to subscribe to onOwnerChange while reading body`,
                    );

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    inflight.finishBody();

                    const res = await inflight.response;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [linkId, "sessionId", "submissionId", "archived"],
                    );
                    assert.equal(remoteDispatches, 0);
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    inflight.abortRequest();
                    nodeA.spy.setIntercept(undefined);
                }
            }

            // Case B: Owner rotates after remote response resolves (mid-dispatch race) on
            // POST /sessions -> 401, zero remote session ID disclosed.
            {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();
                let remoteCreatedSessionId = "";

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation === "sessions.start") {
                        const realRes = await next({ ...req, signal: undefined });

                        assert.equal(realRes.status, 201);

                        const parsed = JSON.parse(
                            Buffer.from(realRes.rawBody).toString("utf8"),
                        ) as { readonly sessionId: number };

                        remoteCreatedSessionId = String(parsed.sessionId);
                        paused.resolve();
                        await gate.promise;

                        return realRes;
                    }

                    return next(req);
                });

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        nodeA.base,
                        oldToken,
                        `/api/peers/outgoing/${linkId}/sessions`,
                        "POST",
                        {
                            operationKey: makeOpKey(),
                            folder: "work",
                            model: ALLOWED_MODEL,
                            message: "race-after-response",
                        },
                    );

                    await paused.promise;
                    assert.ok(remoteCreatedSessionId.length > 0);
                    assert.ok(nodeA.activeOwnerListeners() >= 1);

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [
                            remoteCreatedSessionId,
                            "sessionId",
                            "submissionId",
                            "openOnMachine",
                            linkId,
                        ],
                    );
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    gate.resolve();
                    nodeA.spy.setIntercept(undefined);
                }
            }

            // Case C: Owner rotates after #ensurePinnedCapabilities descriptor fetch before signed
            // POST dispatch on POST /sessions -> 401, signed POST /peer/v1/sessions NEVER dispatched.
            {
                nodeA.app.peerClient().clearCaches();

                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();
                let signedStartDispatched = 0;

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation === "descriptor") {
                        const realRes = await next({ ...req, signal: undefined });

                        assert.equal(realRes.status, 200);
                        paused.resolve();
                        await gate.promise;

                        return realRes;
                    }

                    if (req.operation === "sessions.start") {
                        signedStartDispatched += 1;
                    }

                    return next(req);
                });

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        nodeA.base,
                        oldToken,
                        `/api/peers/outgoing/${linkId}/sessions`,
                        "POST",
                        {
                            operationKey: makeOpKey(),
                            folder: "work",
                            model: ALLOWED_MODEL,
                            message: "must-not-dispatch-after-cap-fetch",
                        },
                    );

                    await paused.promise;
                    assert.ok(nodeA.activeOwnerListeners() >= 1);

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        ["sessionId", "submissionId", linkId],
                    );
                    assert.equal(signedStartDispatched, 0);
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    gate.resolve();
                    nodeA.spy.setIntercept(undefined);
                }
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });

    test("16. Human-only approvals enforce x-pocket CSRF header and reject mid-fetch and mid-body owner rotation", async () => {
        const nodeA = await startPeerServer("relay-approvals-a");
        const nodeB = await startPeerServer("relay-approvals-b");

        try {
            const linkId = await pairAndProbeNodes(nodeA, nodeB);
            const sessionId = await startSentinelRemoteSession(nodeA, linkId);
            const challenge = "a".repeat(64);
            const payloadHash = "b".repeat(64);

            // Case A: GET /approvals — owner rotates mid-fetch -> 401, zero approval data disclosed.
            {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                const paused = makeDeferred<void>();
                const gate = makeDeferred<void>();

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation === "approvals.list") {
                        const realRes = await next({ ...req, signal: undefined });

                        assert.equal(realRes.status, 200);
                        paused.resolve();
                        await gate.promise;

                        return realRes;
                    }

                    return next(req);
                });

                try {
                    const reqPromise = apiJson<Record<string, unknown>>(
                        nodeA.base,
                        oldToken,
                        `/api/peers/outgoing/${linkId}/approvals`,
                    );

                    await paused.promise;
                    assert.ok(nodeA.activeOwnerListeners() >= 1);

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    gate.resolve();

                    const res = await reqPromise;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        ["approvals", "truncated", linkId],
                    );
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    gate.resolve();
                    nodeA.spy.setIntercept(undefined);
                }
            }

            // Case B: POST /approvals/:challenge — missing x-pocket: 1 returns 403 and dispatches nothing.
            {
                let decideDispatched = 0;

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation === "approvals.decide") {
                        decideDispatched += 1;
                    }

                    return next(req);
                });

                try {
                    const res = await apiJson<Record<string, unknown>>(
                        nodeA.base,
                        nodeA.app.config.ownerToken,
                        `/api/peers/outgoing/${linkId}/approvals/${challenge}`,
                        "POST",
                        {
                            sessionId,
                            decision: "allow",
                            payloadHash,
                        },
                        { includeXPocket: false },
                    );

                    assert.equal(res.status, 403);
                    assert.equal(decideDispatched, 0);
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    nodeA.spy.setIntercept(undefined);
                }
            }

            // Case C: POST /approvals/:challenge — owner rotates mid-body -> 401, zero remote dispatch.
            {
                const oldToken = nodeA.app.config.ownerToken;
                const oldHash = owner(nodeA.app).tokenHash;
                let decideDispatched = 0;

                nodeA.spy.setIntercept(async (req, next) => {
                    if (req.operation === "approvals.decide") {
                        decideDispatched += 1;
                    }

                    return next(req);
                });

                const { firstChunk, secondChunk } = splitJsonBody({
                    sessionId,
                    decision: "allow",
                    payloadHash,
                });
                const inflight = sendSplitJsonPost(
                    nodeA.base,
                    oldToken,
                    `/api/peers/outgoing/${linkId}/approvals/${challenge}`,
                    firstChunk,
                    secondChunk,
                );

                try {
                    await until(
                        () => nodeA.activeOwnerListeners() >= 1,
                        "approval decide route to subscribe to onOwnerChange while reading body",
                    );

                    const newToken = nodeA.app.config.rotateOwnerToken();
                    const newHash = owner(nodeA.app).tokenHash;

                    inflight.finishBody();

                    const res = await inflight.response;

                    assertRevoked401(
                        res,
                        [oldToken, newToken, oldHash, newHash],
                        [challenge, "decision", linkId],
                    );
                    assert.equal(decideDispatched, 0);
                    assert.equal(nodeA.activeOwnerListeners(), 0);
                } finally {
                    inflight.abortRequest();
                    nodeA.spy.setIntercept(undefined);
                }
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });

    test("17. Valid live owner succeeds across representative management + relay routes and client disconnect cleans up long-poll listeners", async () => {
        const nodeA = await startPeerServer("happy-a");
        const nodeB = await startPeerServer("happy-b");

        try {
            // Representative management routes via live owner HTTP API.
            const enableA = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                "/api/peers/enable",
                "POST",
                {},
            );
            const enableB = await apiJson(
                nodeB.base,
                nodeB.app.config.ownerToken,
                "/api/peers/enable",
                "POST",
                {},
            );

            assert.equal(enableA.status, 200);
            assert.equal(enableB.status, 200);

            const foldersB = await apiJson(
                nodeB.base,
                nodeB.app.config.ownerToken,
                "/api/peers/folders",
                "POST",
                { folders: { work: nodeB.cwd } },
            );

            assert.equal(foldersB.status, 200);

            const pairingString = await createOfferOnB(nodeB);
            const pairRes = await apiJson<{ readonly link: { readonly linkId: string } }>(
                nodeA.base,
                nodeA.app.config.ownerToken,
                "/api/peers/outgoing/pair",
                "POST",
                { pairingString },
            );

            assert.equal(pairRes.status, 201);

            const linkId = pairRes.data.link.linkId;
            const confirmRes = await apiJson(
                nodeB.base,
                nodeB.app.config.ownerToken,
                `/api/peers/pending/${linkId}/confirm`,
                "POST",
                {
                    fingerprint: nodeA.app.peerService()!.publicIdentity().fingerprint,
                    folderBindings: { work: nodeB.cwd },
                },
            );

            assert.equal(confirmRes.status, 200);

            const linksB = await apiJson<{ readonly incoming: readonly unknown[] }>(
                nodeB.base,
                nodeB.app.config.ownerToken,
                "/api/peers/links",
            );

            assert.equal(linksB.status, 200);
            assert.equal(linksB.data.incoming.length, 1);

            const probeRes = await apiJson<{ readonly ok: boolean }>(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/probe`,
                "POST",
                {},
            );

            assert.equal(probeRes.status, 200);
            assert.equal(probeRes.data.ok, true);

            const reviewRes = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/endpoint/review`,
                "POST",
                { endpoint: nodeB.base },
            );

            assert.equal(reviewRes.status, 200);

            const agentsRes = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/agents`,
                "POST",
                { agentsEnabled: false },
            );

            assert.equal(agentsRes.status, 200);

            const currentCeiling = nodeB.app.peerService()!.getIncomingLink(linkId)!.ceiling;
            const narrowRes = await apiJson(
                nodeB.base,
                nodeB.app.config.ownerToken,
                `/api/peers/links/${linkId}/narrow`,
                "POST",
                { ceiling: { ...currentCeiling, allowAgents: false } },
            );

            assert.equal(narrowRes.status, 200);

            // Representative relay routes via live owner HTTP API.
            const sessionId = await startSentinelRemoteSession(nodeA, linkId);
            const allSessions = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                "/api/peers/outgoing/sessions",
            );
            const linkSessions = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/sessions`,
            );
            const relayFolders = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/folders?refresh=1`,
            );
            const relayModels = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/models?refresh=1`,
            );
            const relaySpend = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/spend?refresh=1`,
            );
            const relayApprovals = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/approvals`,
            );
            const relayEntries = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/sessions/${sessionId}/entries`,
            );
            const relayEvents = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/events?waitMs=0`,
            );
            const relayMessage = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/sessions/${sessionId}/messages`,
                "POST",
                { operationKey: makeOpKey(), text: "second message" },
            );
            const relayStop = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/sessions/${sessionId}/stop`,
                "POST",
                { operationKey: makeOpKey() },
            );
            const relayArchive = await apiJson(
                nodeA.base,
                nodeA.app.config.ownerToken,
                `/api/peers/outgoing/${linkId}/sessions/${sessionId}/archive`,
                "POST",
                { operationKey: makeOpKey(), archived: true },
            );

            assert.equal(allSessions.status, 200);
            assert.equal(linkSessions.status, 200);
            assert.equal(relayFolders.status, 200);
            assert.equal(relayModels.status, 200);
            assert.equal(relaySpend.status, 200);
            assert.equal(relayApprovals.status, 200);
            assert.equal(relayEntries.status, 200);
            assert.equal(relayEvents.status, 200);
            assert.equal(relayMessage.status, 200);
            assert.equal(relayStop.status, 200);
            assert.equal(relayArchive.status, 200);
            assert.equal(nodeA.activeOwnerListeners(), 0);
            assert.equal(nodeB.activeOwnerListeners(), 0);

            // Client disconnecting mid-long-poll (`GET /events`) aborts outbound signal cleanly
            // and leaves activeOwnerListeners() === 0.
            const paused = makeDeferred<void>();
            const aborted = makeDeferred<void>();

            nodeA.spy.setIntercept(async (req, next) => {
                if (req.operation !== "events") {
                    return next(req);
                }

                assert.ok(req.signal !== undefined);
                assert.equal(req.signal.aborted, false);

                return new Promise<PeerTransportResponse>((_resolve, reject) => {
                    req.signal!.addEventListener(
                        "abort",
                        () => {
                            aborted.resolve();
                            reject(
                                new PeerProtocolError(
                                    "TRANSPORT_ABORTED",
                                    503,
                                    "Client disconnected during long-poll.",
                                ),
                            );
                        },
                        { once: true },
                    );
                    paused.resolve();
                });
            });

            const url = new URL(`/api/peers/outgoing/${linkId}/events?waitMs=25000`, nodeA.base);
            const clientReq = httpRequest({
                hostname: url.hostname,
                port: Number(url.port),
                path: `${url.pathname}${url.search}`,
                method: "GET",
                headers: {
                    authorization: `Bearer ${nodeA.app.config.ownerToken}`,
                },
            });

            clientReq.on("error", () => {
                // Expected when client destroys the in-flight long-poll socket.
            });
            clientReq.end();

            try {
                await paused.promise;
                assert.ok(nodeA.activeOwnerListeners() >= 1);

                clientReq.destroy();

                await aborted.promise;
                await until(
                    () => nodeA.activeOwnerListeners() === 0,
                    "owner listener to be disposed after client disconnects mid-long-poll",
                );
                assert.equal(nodeA.activeOwnerListeners(), 0);
            } finally {
                clientReq.destroy();
                nodeA.spy.setIntercept(undefined);
            }
        } finally {
            await closeNodes(nodeA, nodeB);
        }
    });
});
