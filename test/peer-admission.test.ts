// M3 slice 3b.1: internal B-side durable human peer admission, final live authority & rollback,
// canonical timestamp-bound operation keys, unified retirement, running-session cap, sliding-hour
// rates, real Spend/Attribution usage isolation, disable/re-enable preservation, and
// transaction-bound two-commit start completion with real PocketApp transactions.
import { cleanUp, home, root, scriptedModel } from "./helpers.ts";
import { assertPeerError } from "./peer-test-helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
    AgentDoc,
    type ConversationId,
    InboxDoc,
    type SubmissionId,
    type Tx,
} from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import { DeletedDoc, PeerAdmissionDoc, SessionsDoc, SpendDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import { PEER_ADVERTISED_CAPABILITIES } from "../src/server/http/peer-routes.ts";
import { DEFAULT_MAX_RECEIPTS_PER_LINK } from "../src/server/peers/limits.ts";
import {
    ceilingFromPreset,
    createPairRequest,
    derivePeerOperationKey,
    formatPeerOperationKey,
    generateEphemeralPeerIdentity,
    hashPeerMutationIntent,
    MAX_PEER_MUTATION_MESSAGE_BYTES,
    ONE_HOUR_MS,
    parsePairingString,
    parsePeerOperationKey,
    parseUntrustedDescriptor,
    PEER_CAPABILITY_SESSIONS_V1,
    PeerMutationAdmission,
    PeerProtocolError,
    pinPeerDescriptor,
    signPeerRequest,
    validatePeerMutationRequest,
    type PeerAdmissionTxContext,
    type PeerCeiling,
    type PeerIdentity,
    type PeerMutationAdmissionOptions,
    type PeerMutationCaller,
    type PeerStartRequest,
    type StoredIncomingLink,
} from "../src/server/peers/index.ts";

const context = BACKGROUND_CONTEXT;
const openApps = new Set<PocketApp>();
const openServers = new Set<Server>();

const ALLOWED_MODEL = "faux/faux-1";
const DISALLOWED_MODEL = "faux/faux-2";

interface FakeClock {
    now(): number;
    advance(ms: number): void;
    set(ms: number): void;
}

function createFakeClock(startMs = 1_700_000_000_000): FakeClock {
    let current = startMs;

    return {
        now: () => current,
        advance(ms: number) {
            current += ms;
        },
        set(ms: number) {
            current = ms;
        },
    };
}

let fixtureCounter = 0;

function nextFixtureDir(name: string): string {
    fixtureCounter += 1;
    const dir = join(root, `peer-admission-${fixtureCounter}-${name}`);

    mkdirSync(dir, { recursive: true });

    return dir;
}

interface PairedPeer {
    readonly identity: PeerIdentity;
    readonly link: StoredIncomingLink;
    caller(overrides?: Partial<PeerMutationCaller>): PeerMutationCaller;
}

interface AdmissionFixture {
    readonly dataDir: string;
    readonly folderA: string;
    readonly folderB: string;
    readonly clock: FakeClock;
    app: PocketApp;
    admission: PeerMutationAdmission;
    pairIncoming(ceiling: PeerCeiling, peerName?: string, identity?: PeerIdentity): PairedPeer;
    createOrdinarySession(options?: {
        cwd?: string;
        model?: { provider: string; modelId: string } | null;
        title?: string;
        pip?: string;
    }): Promise<number>;
    createPeerSessionInTx(tx: Tx, ctx: PeerAdmissionTxContext, title?: string): Promise<number>;
    reopen(admissionOptions?: PeerMutationAdmissionOptions): Promise<void>;
    close(): Promise<void>;
}

async function createAdmissionFixture(
    name: string,
    options: {
        readonly startMs?: number;
        readonly admission?: PeerMutationAdmissionOptions;
        readonly extraBindings?: Record<string, string>;
    } = {},
): Promise<AdmissionFixture> {
    const baseDir = nextFixtureDir(name);
    const dataDir = join(baseDir, "data");
    const folderA = join(baseDir, "project-a");
    const folderB = join(baseDir, "project-b");

    mkdirSync(dataDir, { recursive: true });
    mkdirSync(folderA, { recursive: true });
    mkdirSync(folderB, { recursive: true });

    const clock = createFakeClock(options.startMs);
    const bindings: Record<string, string> = {
        "Project A": folderA,
        "Project B": folderB,
        ...options.extraBindings,
    };

    const openInstance = async (): Promise<PocketApp> => {
        const model = scriptedModel();
        const app = await PocketApp.open({
            dataDir,
            defaultCwd: folderA,
            supervised: false,
            log: () => {},
            now: () => clock.now(),
            home,
            peerFolderBindings: bindings,
            configureModels: (models) => models.registerNativeProvider(model.provider),
        });

        openApps.add(app);

        return app;
    };

    let app = await openInstance();

    app.enablePeers();

    let admission = new PeerMutationAdmission(app, {
        clock,
        ...options.admission,
    });

    const fixture: AdmissionFixture = {
        dataDir,
        folderA,
        folderB,
        clock,
        get app() {
            return app;
        },
        set app(next: PocketApp) {
            app = next;
        },
        get admission() {
            return admission;
        },
        set admission(next: PeerMutationAdmission) {
            admission = next;
        },
        pairIncoming(
            ceiling: PeerCeiling,
            peerName = "Laptop A",
            providedIdentity?: PeerIdentity,
        ): PairedPeer {
            const service = app.peerService();

            assert.ok(service !== undefined, "Peers must be enabled to pair an incoming link");

            const clientIdentity = providedIdentity ?? generateEphemeralPeerIdentity();
            const offer = service.createPairingOffer({
                endpoint: "http://127.0.0.1:41234",
                ceiling,
            });
            const parsed = parsePairingString(offer.pairingString);
            const descriptor = parseUntrustedDescriptor(service.descriptor());
            const pinned = pinPeerDescriptor(descriptor, parsed.fingerprint, clock);
            const { rawBody, exchange } = createPairRequest({
                identityA: clientIdentity,
                callerName: peerName,
                parsedPairing: parsed,
                pinnedDescriptorB: pinned,
                clock,
            });
            const redeemed = service.redeemPairingOffer(rawBody);

            exchange.verifyResponse(redeemed.rawResponse, { clock });

            const confirmed = service.confirmPendingPairing(
                redeemed.pendingConfirmation.linkId,
                clientIdentity.fingerprint,
            );

            parsed.dispose();
            exchange.dispose();

            return {
                identity: clientIdentity,
                link: confirmed,
                caller(overrides: Partial<PeerMutationCaller> = {}): PeerMutationCaller {
                    const currentService = overrides.service ?? app.peerService();

                    assert.ok(
                        currentService !== undefined,
                        "Pass an explicit pinned service when calling while Peers is disabled",
                    );

                    return {
                        callerPeerId: clientIdentity.id,
                        linkId: confirmed.linkId,
                        role: "person",
                        service: currentService,
                        expectedServiceGeneration:
                            overrides.expectedServiceGeneration ?? currentService.generation,
                        expectedPolicyGeneration:
                            overrides.expectedPolicyGeneration ?? currentService.policyGeneration,
                        ...overrides,
                    };
                },
            };
        },
        async createOrdinarySession(opts = {}): Promise<number> {
            const cwd = opts.cwd ?? folderA;
            const modelSpec =
                opts.model === undefined ? { provider: "faux", modelId: "faux-1" } : opts.model;
            const owner = app.config.users.find((u) => u.role === "owner")!;
            const created = await app.harness.createConversation(
                {
                    ownership: { kind: "ownerless" },
                    agent: {
                        cwd,
                        ...(modelSpec === null ? {} : { model: modelSpec }),
                    },
                    init: async (tx, id) => {
                        const sessions = await tx.doc(SessionsDoc);

                        sessions.items[String(id)] = {
                            cwd,
                            createdAt: clock.now(),
                            updatedAt: clock.now(),
                            createdBy: owner.id,
                            ...(opts.title === undefined ? {} : { title: opts.title }),
                            ...(opts.pip === undefined ? {} : { pip: opts.pip }),
                        };
                    },
                },
                context,
            );

            return Number(created.id);
        },
        async createPeerSessionInTx(
            tx: Tx,
            ctx: PeerAdmissionTxContext,
            title?: string,
        ): Promise<number> {
            assert.ok(ctx.resolvedFolderPath !== undefined);
            assert.ok(ctx.resolvedModel !== undefined);
            assert.ok(ctx.peerOrigin !== undefined);

            const [provider, modelId] = ctx.resolvedModel.split("/");
            const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
            const agent = await tx.doc(AgentDoc, created.id);

            agent.cwd = ctx.resolvedFolderPath;
            agent.model = { provider: provider!, modelId: modelId! };

            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(created.id)] = {
                cwd: ctx.resolvedFolderPath,
                createdAt: ctx.effectiveNowMs,
                updatedAt: ctx.effectiveNowMs,
                createdBy: ctx.effectivePayer,
                peerOrigin: { ...ctx.peerOrigin },
                ...(title === undefined ? {} : { title }),
            };

            return Number(created.id);
        },
        async reopen(admissionOptions?: PeerMutationAdmissionOptions): Promise<void> {
            openApps.delete(app);
            await app.close();
            app = await openInstance();
            admission = new PeerMutationAdmission(app, {
                clock,
                ...options.admission,
                ...admissionOptions,
            });
        },
        async close(): Promise<void> {
            openApps.delete(app);
            await app.close();
        },
    };

    return fixture;
}

function makeOpKey(label: string, issuedAtMs: number): string {
    const safeId = `opkey-${label}`.replace(/[^A-Za-z0-9_-]/g, "_").padEnd(20, "0");

    return formatPeerOperationKey(issuedAtMs, safeId);
}

function fakeUsageMessage(costUsd: number, timestamp: number): AssistantMessage {
    return {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        api: "faux",
        provider: "faux",
        model: "faux-1",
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
        stopReason: "stop",
        timestamp,
    };
}

function rawHttp(
    port: number,
    options: { method: string; rawPath: string; body?: string },
): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
        const req = httpRequest(
            {
                host: "127.0.0.1",
                port,
                method: options.method,
                path: options.rawPath,
                headers: options.body === undefined ? {} : { "content-type": "application/json" },
            },
            (res) => {
                const chunks: Buffer[] = [];

                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () =>
                    resolve({
                        status: res.statusCode ?? 0,
                        body: Buffer.concat(chunks),
                    }),
                );
            },
        );

        req.on("error", reject);

        if (options.body !== undefined) {
            req.write(options.body);
        }

        req.end();
    });
}

after(async () => {
    for (const server of openServers) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    openServers.clear();

    for (const app of openApps) {
        await app.close();
    }

    openApps.clear();
    cleanUp();
});

describe("M3 slice 3b.1: B-side human admission and receipt foundation", () => {
    test("strict fixed operations, canonical inseparable key tokens, bounded payloads, and no exposed mutation routes", async () => {
        const now = 1_700_000_000_000;
        const validKey = makeOpKey("validate-1", now);
        const parsedKey = parsePeerOperationKey(validKey);

        assert.equal(parsedKey.token, validKey);
        assert.equal(parsedKey.issuedAtMs, now);

        // Reject separate object keys, leading-zero timestamps, missing separator, or short ids.
        for (const badKey of [
            { key: "opkey-object-not-allowed", issuedAtMs: now },
            `0${now}.opkey-leading-zero000`,
            `${now}.short`,
            `not-a-ts.opkey-bad-ts00000000`,
            `${now}.bad.dot.in.key.000000`,
            `${now}.${"a".repeat(120)}`,
        ]) {
            assert.throws(
                () => parsePeerOperationKey(badKey),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "INVALID_INPUT" &&
                    err.status === 400,
            );
        }

        // Fixed operation allowlist: rejects arbitrary client-selected functions.
        for (const badOp of ["exec", "shell", "fork", "delete", "approve", "raw"]) {
            assert.throws(
                () =>
                    validatePeerMutationRequest({
                        op: badOp,
                        operationKey: validKey,
                        payload: {},
                    }),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "INVALID_ROUTE" &&
                    err.status === 404,
            );
        }

        // Start rejects paths, attachments, context, settings, URLs, arbitrary cost, and extra keys.
        for (const forbidden of [
            { cwd: "/etc" },
            { path: "/tmp/evil" },
            { attachments: ["a.png"] },
            { files: ["/etc/passwd"] },
            { context: "system override" },
            { settings: { budget: 999 } },
            { url: "https://example.com" },
            { costUsd: 0 },
            { peerOrigin: { linkId: "0".repeat(32) } },
        ]) {
            assert.throws(
                () =>
                    validatePeerMutationRequest({
                        op: "start",
                        operationKey: validKey,
                        payload: {
                            folder: "Project A",
                            model: ALLOWED_MODEL,
                            message: "hello",
                            ...forbidden,
                        },
                    }),
                (err: unknown) =>
                    err instanceof PeerProtocolError &&
                    err.code === "INVALID_INPUT" &&
                    err.status === 400,
            );
        }

        // Start requires explicit valid provider/model; rejects bad title and oversized message.
        assert.throws(
            () =>
                validatePeerMutationRequest({
                    op: "start",
                    operationKey: validKey,
                    payload: { folder: "Project A", message: "hello" },
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );
        assert.throws(
            () =>
                validatePeerMutationRequest({
                    op: "start",
                    operationKey: validKey,
                    payload: {
                        folder: "Project A",
                        model: "arbitrary-no-provider",
                        message: "hello",
                    },
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );
        assert.throws(
            () =>
                validatePeerMutationRequest({
                    op: "start",
                    operationKey: validKey,
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "hello",
                        title: "bad\u202etitle",
                    },
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );
        assert.throws(
            () =>
                validatePeerMutationRequest({
                    op: "start",
                    operationKey: validKey,
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "x".repeat(MAX_PEER_MUTATION_MESSAGE_BYTES + 1),
                    },
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "SIZE_LIMIT" && err.status === 413,
        );

        // Message rejects files/attachments/URLs/cost/unknown modes.
        for (const forbidden of [
            { attachments: [] },
            { files: ["foo"] },
            { inlineFiles: true },
            { url: "https://example.com" },
            { costUsd: 0 },
            { mode: "interrupt" },
        ]) {
            assert.throws(
                () =>
                    validatePeerMutationRequest({
                        op: "message",
                        sessionId: 1,
                        operationKey: validKey,
                        payload: { text: "hi", ...forbidden },
                    }),
                (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
            );
        }

        // Stop rejects any extra keys; archive rejects non-boolean or extra keys.
        assert.throws(
            () =>
                validatePeerMutationRequest({
                    op: "stop",
                    sessionId: 1,
                    operationKey: validKey,
                    payload: { force: true },
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );
        assert.throws(
            () =>
                validatePeerMutationRequest({
                    op: "archive",
                    sessionId: 1,
                    operationKey: validKey,
                    payload: { archived: "yes" },
                }),
            (err: unknown) => err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
        );

        // Capability and route gate: peer.sessions.v1 is advertised once B signed ingress is live,
        // and every mutation POST route requires a valid Ed25519 signature (401 when unsigned).
        assert.equal(PEER_ADVERTISED_CAPABILITIES.includes(PEER_CAPABILITY_SESSIONS_V1), true);

        const fixture = await createAdmissionFixture("route-gate");
        const server = createServer(
            createHandler({
                app: fixture.app,
                listen: { host: "127.0.0.1", port: 0 },
                restart: () => {},
            }),
        );

        openServers.add(server);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as { port: number }).port;

        const postSessions = await rawHttp(port, {
            method: "POST",
            rawPath: "/peer/v1/sessions",
            body: "{}",
        });
        const postMessage = await rawHttp(port, {
            method: "POST",
            rawPath: "/peer/v1/sessions/1/messages",
            body: "{}",
        });
        const postStop = await rawHttp(port, {
            method: "POST",
            rawPath: "/peer/v1/sessions/1/stop",
            body: "{}",
        });
        const postArchive = await rawHttp(port, {
            method: "POST",
            rawPath: "/peer/v1/sessions/1/archive",
            body: "{}",
        });

        assert.equal(postSessions.status, 401);
        assert.equal(postMessage.status, 401);
        assert.equal(postStop.status, 401);
        assert.equal(postArchive.status, 401);
        await fixture.close();
    });

    test("human-only enforcement, required service/generation pins, nonce separation, and receipt privacy", async () => {
        const fixture = await createAdmissionFixture("human-nonce-privacy");
        const peer = fixture.pairIncoming(
            ceilingFromPreset("orchestrate", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
            }),
        );
        const opKey = makeOpKey("start-secret-check", fixture.clock.now());
        const secretPrompt = "TOP_SECRET_PROMPT_VALUE_DO_NOT_PERSIST_IN_RECEIPT";
        const startReq: PeerStartRequest = {
            op: "start",
            operationKey: opKey,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: secretPrompt,
                title: "Safe Start",
                worktree: false,
            },
        };

        // Agent role is rejected on a link whose ceiling disallows agents (`allowAgents: false`).
        const humanOnlyPeer = fixture.pairIncoming(
            ceilingFromPreset("orchestrate", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                allowAgents: false,
            }),
        );

        await assertPeerError(
            fixture.admission.admit(
                humanOnlyPeer.caller({ role: "agent" }),
                startReq,
                async () => ({
                    op: "start",
                    sessionId: 999,
                }),
            ),
            "ROLE_FORBIDDEN",
            403,
        );

        // Missing pinned service or generations are rejected fail-closed.
        await assertPeerError(
            fixture.admission.admit(
                {
                    ...peer.caller(),
                    service: undefined as unknown as PeerMutationCaller["service"],
                },
                startReq,
                async () => ({ op: "start", sessionId: 999 }),
            ),
            "INVALID_INPUT",
            400,
        );
        await assertPeerError(
            fixture.admission.admit(
                {
                    ...peer.caller(),
                    expectedPolicyGeneration: undefined as unknown as number,
                },
                startReq,
                async () => ({ op: "start", sessionId: 999 }),
            ),
            "INVALID_INPUT",
            400,
        );

        // Two distinct signed wire nonces carry the exact same operation key.
        const service = fixture.app.peerService()!;
        const targetPeerId = service.publicIdentity().id;
        const signed1 = signPeerRequest({
            identity: peer.identity,
            targetPeerId,
            linkId: peer.link.linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/probe",
            rawBody: Buffer.alloc(0),
            clock: fixture.clock,
        });
        const signed2 = signPeerRequest({
            identity: peer.identity,
            targetPeerId,
            linkId: peer.link.linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/probe",
            rawBody: Buffer.alloc(0),
            clock: fixture.clock,
        });
        const v1 = service.verifyIncomingRequest({
            method: "POST",
            path: "/peer/v1/probe",
            headers: signed1.headers,
            rawBody: Buffer.alloc(0),
        });

        assert.throws(
            () =>
                service.verifyIncomingRequest({
                    method: "POST",
                    path: "/peer/v1/probe",
                    headers: signed1.headers,
                    rawBody: Buffer.alloc(0),
                }),
            (err: unknown) =>
                err instanceof PeerProtocolError && err.code === "REPLAY" && err.status === 401,
        );

        let effectCalls = 0;
        const first = await fixture.admission.admit(
            {
                callerPeerId: v1.verified.callerPeerId,
                linkId: v1.link.linkId,
                role: v1.verified.role,
                service,
                expectedServiceGeneration: service.generation,
                expectedPolicyGeneration: service.policyGeneration,
            },
            startReq,
            async (tx, ctx) => {
                effectCalls += 1;
                assert.equal(ctx.effectivePayer, `peer:${peer.link.linkId}`);
                assert.equal(ctx.resolvedFolderPath, fixture.folderA);
                assert.equal(ctx.resolvedModel, ALLOWED_MODEL);
                const sessionId = await fixture.createPeerSessionInTx(tx, ctx, "Safe Start");

                return { op: "start", sessionId };
            },
        );

        const v2 = service.verifyIncomingRequest({
            method: "POST",
            path: "/peer/v1/probe",
            headers: signed2.headers,
            rawBody: Buffer.alloc(0),
        });
        const second = await fixture.admission.admit(
            {
                callerPeerId: v2.verified.callerPeerId,
                linkId: v2.link.linkId,
                role: v2.verified.role,
                service,
                expectedServiceGeneration: service.generation,
                expectedPolicyGeneration: service.policyGeneration,
            },
            startReq,
            async () => {
                effectCalls += 1;

                return { op: "start", sessionId: 99999 };
            },
        );

        assert.equal(effectCalls, 1);
        assert.equal(first.status, "executed");
        assert.equal(second.status, "replayed");
        assert.deepEqual(second.result, first.result);

        // Persisted PeerAdmissionDoc stores ZERO prompt text, ZERO host paths, ZERO raw opKey.
        const rawDoc = await fixture.app.harness.snapshot(PeerAdmissionDoc, context);
        const serialized = JSON.stringify(rawDoc);

        assert.equal(serialized.includes(secretPrompt), false);
        assert.equal(serialized.includes(fixture.folderA), false);
        assert.equal(serialized.includes(opKey), false);
        assert.equal(
            serialized.includes(derivePeerOperationKey(peer.identity.id, peer.link.linkId, opKey)),
            true,
        );
        assert.equal(serialized.includes(hashPeerMutationIntent(startReq)), true);
        assert.equal(fixture.app.config.userById(`peer:${peer.link.linkId}`), undefined);
        await fixture.close();
    });

    test("policy change or revocation during an awaited internal effect rolls back staged DB changes, receipt, and quotas", async () => {
        const fixture = await createAdmissionFixture("policy-change-during-await");
        const driveCeiling = ceilingFromPreset("drive", {
            folders: ["Project A"],
            models: [ALLOWED_MODEL],
            maxRunningSessions: 2,
            maxStartsPerHour: 2,
        });
        const peer = fixture.pairIncoming(driveCeiling);
        const service = fixture.app.peerService()!;
        const startKey1 = makeOpKey("mid-await-narrow", fixture.clock.now());
        let stagedSessionId = -1;

        // 1. Narrow ceiling DURING an awaited effect inside admit(): final synchronous check
        // after the last await MUST throw GENERATION_MISMATCH and roll back EVERYTHING.
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: startKey1,
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "narrow mid-await",
                        worktree: false,
                    },
                },
                async (tx, ctx) => {
                    stagedSessionId = await fixture.createPeerSessionInTx(tx, ctx, "Mid-Await");
                    await Promise.resolve();
                    service.narrowIncomingLink(peer.link.linkId, {
                        ...driveCeiling,
                        models: [],
                    });

                    return { op: "start", sessionId: stagedSessionId };
                },
            ),
            "GENERATION_MISMATCH",
            403,
        );

        assert.ok(stagedSessionId > 0);
        assert.equal(
            (await fixture.app.harness.snapshot(SessionsDoc, context))?.items[
                String(stagedSessionId)
            ],
            undefined,
        );

        const afterNarrowRollback = await fixture.admission.getLinkAccounting(peer.link.linkId);

        assert.equal(afterNarrowRollback.receiptsCount, 0);
        assert.equal(afterNarrowRollback.recentStartsInHour, 0);
        assert.deepEqual(afterNarrowRollback.activeSessionIds, []);
        assert.equal(afterNarrowRollback.accounting.startsTotal, 0);

        // 2. Revoke link DURING an awaited effect inside admit(): rolls back staged message/archive!
        const ordinaryId = await fixture.createOrdinarySession({ title: "Owner Session" });
        const archiveKey = makeOpKey("mid-await-revoke", fixture.clock.now());

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: ordinaryId,
                    operationKey: archiveKey,
                    payload: { archived: true },
                },
                async (tx) => {
                    const sessions = await tx.doc(SessionsDoc);

                    sessions.items[String(ordinaryId)]!.archived = true;
                    await Promise.resolve();
                    service.revokeIncomingLink(peer.link.linkId);

                    return { op: "archive", sessionId: ordinaryId, archived: true, repeating: 0 };
                },
            ),
            "INVALID_SIGNATURE",
            401,
        );

        // Archive mutation and receipt were completely rolled back!
        const sessionsAfterRevoke = await fixture.app.harness.snapshot(SessionsDoc, context);

        assert.equal(sessionsAfterRevoke?.items[String(ordinaryId)]?.archived, undefined);
        assert.equal(
            (await fixture.admission.getLinkAccounting(peer.link.linkId)).receiptsCount,
            0,
        );

        // 3. Disable Peers DURING an awaited effect inside admit(): rolls back cleanly with 404!
        const peer2 = fixture.pairIncoming(driveCeiling, "Laptop 2");
        const disableKey = makeOpKey("mid-await-disable", fixture.clock.now());
        let stagedDisabledId = -1;

        await assertPeerError(
            fixture.admission.admit(
                peer2.caller(),
                {
                    op: "start",
                    operationKey: disableKey,
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "disable mid-await",
                        worktree: false,
                    },
                },
                async (tx, ctx) => {
                    stagedDisabledId = await fixture.createPeerSessionInTx(tx, ctx, "Disable Roll");
                    await Promise.resolve();
                    fixture.app.disablePeers();

                    return { op: "start", sessionId: stagedDisabledId };
                },
            ),
            "PEERS_DISABLED",
            404,
        );

        assert.equal(
            (await fixture.app.harness.snapshot(SessionsDoc, context))?.items[
                String(stagedDisabledId)
            ],
            undefined,
        );
        assert.equal(
            (await fixture.admission.getLinkAccounting(peer2.link.linkId)).receiptsCount,
            0,
        );
        await fixture.close();
    });

    test("exact duplicate across concurrency and reopen executes once without double-charging", async () => {
        const fixture = await createAdmissionFixture("dup-concurrency-reopen");
        const peer = fixture.pairIncoming(
            ceilingFromPreset("orchestrate", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxRunningSessions: 2,
                maxStartsPerHour: 2,
            }),
        );
        const opKey = makeOpKey("concurrent-start", fixture.clock.now());
        const req: PeerStartRequest = {
            op: "start",
            operationKey: opKey,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "Build the module",
                worktree: false,
            },
        };

        let startsExecuted = 0;
        const outcomes = await Promise.all(
            Array.from({ length: 5 }, () =>
                fixture.admission.admit(peer.caller(), req, async (tx, ctx) => {
                    startsExecuted += 1;
                    const sessionId = await fixture.createPeerSessionInTx(tx, ctx);

                    return { op: "start", sessionId };
                }),
            ),
        );

        assert.equal(startsExecuted, 1);
        assert.equal(outcomes.filter((o) => o.status === "executed").length, 1);
        assert.equal(outcomes.filter((o) => o.status === "replayed").length, 4);

        const createdId = outcomes[0]!.result.sessionId;

        for (const outcome of outcomes) {
            assert.equal(outcome.result.sessionId, createdId);
        }

        const beforeReopen = await fixture.admission.getLinkAccounting(peer.link.linkId);

        assert.equal(beforeReopen.accounting.startsTotal, 1);
        assert.equal(beforeReopen.recentStartsInHour, 1);
        assert.deepEqual(beforeReopen.activeSessionIds, [createdId]);

        await fixture.reopen();

        const replayed = await fixture.admission.admit(peer.caller(), req, async () => {
            startsExecuted += 1;

            return { op: "start", sessionId: 88888 };
        });

        assert.equal(startsExecuted, 1);
        assert.equal(replayed.status, "replayed");
        assert.equal(replayed.result.sessionId, createdId);

        const msgKey = makeOpKey("msg-reopen", fixture.clock.now());
        let msgRuns = 0;
        const msgFirst = await fixture.admission.admit(
            peer.caller(),
            {
                op: "message",
                sessionId: createdId,
                operationKey: msgKey,
                payload: { text: "continue", mode: "followUp" },
            },
            async () => {
                msgRuns += 1;

                return { op: "message", sessionId: createdId, submissionId: "sub-100" };
            },
        );
        const archiveKey = makeOpKey("arch-reopen", fixture.clock.now());
        let archRuns = 0;
        const archFirst = await fixture.admission.admit(
            peer.caller(),
            {
                op: "archive",
                sessionId: createdId,
                operationKey: archiveKey,
                payload: { archived: true },
            },
            async (tx) => {
                archRuns += 1;
                const sessions = await tx.doc(SessionsDoc);

                sessions.items[String(createdId)]!.archived = true;

                return { op: "archive", sessionId: createdId, archived: true, repeating: 0 };
            },
        );

        await fixture.reopen();

        const msgReplay = await fixture.admission.admit(
            peer.caller(),
            {
                op: "message",
                sessionId: createdId,
                operationKey: msgKey,
                payload: { text: "continue", mode: "followUp" },
            },
            async () => {
                msgRuns += 1;

                return { op: "message", sessionId: createdId, submissionId: "sub-999" };
            },
        );
        const archReplay = await fixture.admission.admit(
            peer.caller(),
            {
                op: "archive",
                sessionId: createdId,
                operationKey: archiveKey,
                payload: { archived: true },
            },
            async () => {
                archRuns += 1;

                return { op: "archive", sessionId: createdId, archived: false, repeating: 9 };
            },
        );

        assert.equal(msgRuns, 1);
        assert.equal(msgReplay.status, "replayed");
        assert.deepEqual(msgReplay.result, msgFirst.result);
        assert.equal(archRuns, 1);
        assert.equal(archReplay.status, "replayed");
        assert.deepEqual(archReplay.result, archFirst.result);
        await fixture.close();
    });

    test("operation-key conflict across op, target, body, and stop/non-stop buckets", async () => {
        const fixture = await createAdmissionFixture("key-conflicts");
        const peer = fixture.pairIncoming(
            ceilingFromPreset("drive", {
                folders: ["Project A", "Project B"],
                models: [ALLOWED_MODEL],
            }),
        );
        const s1 = await fixture.createOrdinarySession();
        const s2 = await fixture.createOrdinarySession();
        const now = fixture.clock.now();
        const sharedKey = makeOpKey("shared-conflict", now);

        await fixture.admission.admit(
            peer.caller(),
            {
                op: "message",
                sessionId: s1,
                operationKey: sharedKey,
                payload: { text: "first text", mode: "followUp" },
            },
            async () => ({ op: "message", sessionId: s1, submissionId: "sub-1" }),
        );

        // Changed body text or mode -> 409 OPERATION_KEY_CONFLICT.
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: s1,
                    operationKey: sharedKey,
                    payload: { text: "different text", mode: "followUp" },
                },
                async () => ({ op: "message", sessionId: s1, submissionId: "sub-x" }),
            ),
            "OPERATION_KEY_CONFLICT",
            409,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: s1,
                    operationKey: sharedKey,
                    payload: { text: "first text", mode: "steer" },
                },
                async () => ({ op: "message", sessionId: s1, submissionId: "sub-x" }),
            ),
            "OPERATION_KEY_CONFLICT",
            409,
        );

        // Changed target session -> 409 OPERATION_KEY_CONFLICT.
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: s2,
                    operationKey: sharedKey,
                    payload: { text: "first text", mode: "followUp" },
                },
                async () => ({ op: "message", sessionId: s2, submissionId: "sub-x" }),
            ),
            "OPERATION_KEY_CONFLICT",
            409,
        );

        // Changed op (including across stop vs non-stop buckets!) -> 409 OPERATION_KEY_CONFLICT.
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                { op: "stop", sessionId: s1, operationKey: sharedKey, payload: {} },
                async () => ({ op: "stop", sessionId: s1, stopped: true, withdrawn: 0 }),
            ),
            "OPERATION_KEY_CONFLICT",
            409,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: sharedKey,
                    payload: { archived: true },
                },
                async () => ({ op: "archive", sessionId: s1, archived: true, repeating: 0 }),
            ),
            "OPERATION_KEY_CONFLICT",
            409,
        );

        // Reverse direction: retained stop key conflicts if reused for message/archive/start.
        const stopKey = makeOpKey("stop-first-key", now);

        await fixture.admission.admit(
            peer.caller(),
            { op: "stop", sessionId: s1, operationKey: stopKey, payload: {} },
            async () => ({ op: "stop", sessionId: s1, stopped: true, withdrawn: 0 }),
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: s1,
                    operationKey: stopKey,
                    payload: { text: "hi", mode: "followUp" },
                },
                async () => ({ op: "message", sessionId: s1, submissionId: "sub-y" }),
            ),
            "OPERATION_KEY_CONFLICT",
            409,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: stopKey,
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "hi",
                        worktree: false,
                    },
                },
                async (tx, ctx) => ({
                    op: "start",
                    sessionId: await fixture.createPeerSessionInTx(tx, ctx),
                }),
            ),
            "OPERATION_KEY_CONFLICT",
            409,
        );
        await fixture.close();
    });

    test("atomic rollback on failed effect leaves zero receipt, slot, rate, or session side effects", async () => {
        const fixture = await createAdmissionFixture("rollback");
        const peer = fixture.pairIncoming(
            ceilingFromPreset("orchestrate", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxRunningSessions: 1,
                maxStartsPerHour: 1,
            }),
        );
        const opKey = makeOpKey("rollback-start", fixture.clock.now());
        const req: PeerStartRequest = {
            op: "start",
            operationKey: opKey,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "first attempt fails",
                worktree: false,
            },
        };
        let createdBeforeThrow = -1;

        await assert.rejects(
            fixture.admission.admit(peer.caller(), req, async (tx, ctx) => {
                createdBeforeThrow = await fixture.createPeerSessionInTx(tx, ctx, "Rolled Back");

                throw new Error("simulated failure after conversation creation");
            }),
            /simulated failure/,
        );

        assert.ok(createdBeforeThrow > 0);
        assert.equal(
            (await fixture.app.harness.snapshot(SessionsDoc, context))?.items[
                String(createdBeforeThrow)
            ],
            undefined,
        );

        const afterFail = await fixture.admission.getLinkAccounting(peer.link.linkId);

        assert.equal(afterFail.receiptsCount, 0);
        assert.equal(afterFail.recentStartsInHour, 0);
        assert.deepEqual(afterFail.activeSessionIds, []);
        assert.equal(afterFail.accounting.startsTotal, 0);

        const retry = await fixture.admission.admit(peer.caller(), req, async (tx, ctx) => {
            const sessionId = await fixture.createPeerSessionInTx(tx, ctx, "Succeeded");

            return { op: "start", sessionId };
        });

        assert.equal(retry.status, "executed");
        const afterSuccess = await fixture.admission.getLinkAccounting(peer.link.linkId);

        assert.equal(afterSuccess.receiptsCount, 1);
        assert.equal(afterSuccess.recentStartsInHour, 1);
        assert.deepEqual(afterSuccess.activeSessionIds, [retry.result.sessionId]);
        await fixture.close();
    });

    test("no receipt reveals an out-of-fence target, narrowed scope, stale generation, or revoked link", async () => {
        const fixture = await createAdmissionFixture("fence-replays");
        const driveCeiling = ceilingFromPreset("drive", {
            folders: ["Project A"],
            models: [ALLOWED_MODEL],
        });
        const peer = fixture.pairIncoming(driveCeiling, "Laptop Drive");
        const otherPeer = fixture.pairIncoming(
            ceilingFromPreset("orchestrate", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
            }),
            "Other Laptop",
        );

        const ordinaryId = await fixture.createOrdinarySession({ title: "Owner Local" });
        const owner = fixture.app.config.users.find((u) => u.role === "owner")!;
        const pipId = await fixture.createOrdinarySession({ title: "PiP", pip: owner.id });
        const workspaceId = await fixture.createOrdinarySession({
            title: "SSH Work",
            cwd: "ssh://box/repo",
        });
        const agentWorkspaceDriftId = await fixture.createOrdinarySession({
            title: "Agent Drift",
            cwd: fixture.folderA,
        });

        await fixture.app.harness.commit(async (tx) => {
            const agent = await tx.doc(
                AgentDoc,
                agentWorkspaceDriftId as unknown as ConversationId,
            );

            agent.cwd = "ssh://drifted/repo";
        }, context);

        const foreignStart = await fixture.admission.admit(
            otherPeer.caller(),
            {
                op: "start",
                operationKey: makeOpKey("foreign-own", fixture.clock.now()),
                payload: {
                    folder: "Project A",
                    model: ALLOWED_MODEL,
                    message: "foreign work",
                    worktree: false,
                },
            },
            async (tx, ctx) => ({
                op: "start",
                sessionId: await fixture.createPeerSessionInTx(tx, ctx, "Foreign Session"),
            }),
        );
        const foreignId = foreignStart.result.sessionId;
        const msgKey = makeOpKey("drive-msg-1", fixture.clock.now());
        const sent = await fixture.admission.admit(
            peer.caller(),
            {
                op: "message",
                sessionId: ordinaryId,
                operationKey: msgKey,
                payload: { text: "hello ordinary", mode: "followUp" },
            },
            async () => ({ op: "message", sessionId: ordinaryId, submissionId: "sub-ord-1" }),
        );

        assert.equal(sent.status, "executed");

        // Reusing msgKey against PiP, workspace, drifted workspace, or foreign-link target MUST
        // fail with fence errors BEFORE inspecting receipts.
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: pipId,
                    operationKey: msgKey,
                    payload: { text: "probe", mode: "followUp" },
                },
                async () => ({ op: "message", sessionId: pipId, submissionId: "x" }),
            ),
            "SESSION_FORBIDDEN",
            403,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: workspaceId,
                    operationKey: msgKey,
                    payload: { text: "probe", mode: "followUp" },
                },
                async () => ({ op: "message", sessionId: workspaceId, submissionId: "x" }),
            ),
            "WORKSPACE_FORBIDDEN",
            403,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: agentWorkspaceDriftId,
                    operationKey: msgKey,
                    payload: { text: "probe", mode: "followUp" },
                },
                async () => ({
                    op: "message",
                    sessionId: agentWorkspaceDriftId,
                    submissionId: "x",
                }),
            ),
            "WORKSPACE_FORBIDDEN",
            403,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: foreignId,
                    operationKey: msgKey,
                    payload: { text: "probe", mode: "followUp" },
                },
                async () => ({ op: "message", sessionId: foreignId, submissionId: "x" }),
            ),
            "SESSION_NOT_FOUND",
            404,
        );

        const service = fixture.app.peerService()!;
        const oldPolicyGen = service.policyGeneration;

        service.narrowIncomingLink(peer.link.linkId, {
            ...driveCeiling,
            reach: "own",
        });

        await assertPeerError(
            fixture.admission.admit(
                peer.caller({ expectedPolicyGeneration: oldPolicyGen }),
                {
                    op: "start",
                    operationKey: makeOpKey("stale-gen", fixture.clock.now()),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "hello",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 999 }),
            ),
            "GENERATION_MISMATCH",
            403,
        );

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: ordinaryId,
                    operationKey: msgKey,
                    payload: { text: "hello ordinary", mode: "followUp" },
                },
                async () => ({ op: "message", sessionId: ordinaryId, submissionId: "x" }),
            ),
            "SESSION_NOT_FOUND",
            404,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: ordinaryId,
                    operationKey: msgKey,
                    payload: { text: "changed text", mode: "followUp" },
                },
                async () => ({ op: "message", sessionId: ordinaryId, submissionId: "x" }),
            ),
            "SESSION_NOT_FOUND",
            404,
        );

        const startKey = makeOpKey("deleted-start", fixture.clock.now());
        let startCount = 0;
        const ownStart = await fixture.admission.admit(
            peer.caller(),
            {
                op: "start",
                operationKey: startKey,
                payload: {
                    folder: "Project A",
                    model: ALLOWED_MODEL,
                    message: "temp",
                    worktree: false,
                },
            },
            async (tx, ctx) => {
                startCount += 1;

                return {
                    op: "start",
                    sessionId: await fixture.createPeerSessionInTx(tx, ctx, "Temp"),
                };
            },
        );

        await fixture.app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);
            const deleted = await tx.doc(DeletedDoc);

            delete sessions.items[String(ownStart.result.sessionId)];
            deleted.items[String(ownStart.result.sessionId)] = {
                cwd: fixture.folderA,
                conversations: [ownStart.result.sessionId],
                by: owner.id,
                at: fixture.clock.now(),
            };
        }, context);

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: startKey,
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "temp",
                        worktree: false,
                    },
                },
                async () => {
                    startCount += 1;

                    return { op: "start", sessionId: 77777 };
                },
            ),
            "SESSION_NOT_FOUND",
            404,
        );
        assert.equal(startCount, 1);

        service.narrowIncomingLink(peer.link.linkId, {
            ...driveCeiling,
            reach: "own",
            scopes: ["list", "read"],
        });
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: startKey,
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "temp",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 77777 }),
            ),
            "SCOPE_FORBIDDEN",
            403,
        );

        service.revokeIncomingLink(peer.link.linkId);
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: startKey,
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "temp",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 77777 }),
            ),
            "INVALID_SIGNATURE",
            401,
        );
        await fixture.close();
    });

    test("folder bindings and model scope enforced for start AND ordinary Drive messages (default-deny)", async () => {
        const fixture = await createAdmissionFixture("folder-model-scope");
        const peer = fixture.pairIncoming(
            ceilingFromPreset("drive", {
                folders: ["Project A", "Unbound Label"],
                models: [ALLOWED_MODEL],
            }),
        );

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey("unbound-folder", fixture.clock.now()),
                    payload: {
                        folder: "Unbound Label",
                        model: ALLOWED_MODEL,
                        message: "hi",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 1 }),
            ),
            "FOLDER_FORBIDDEN",
            403,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey("not-in-ceiling", fixture.clock.now()),
                    payload: {
                        folder: "Project B",
                        model: ALLOWED_MODEL,
                        message: "hi",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 1 }),
            ),
            "FOLDER_FORBIDDEN",
            403,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey("bad-start-model", fixture.clock.now()),
                    payload: {
                        folder: "Project A",
                        model: DISALLOWED_MODEL,
                        message: "hi",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 1 }),
            ),
            "MODEL_FORBIDDEN",
            403,
        );

        const disallowedSession = await fixture.createOrdinarySession({
            model: { provider: "faux", modelId: "faux-2" },
        });

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: disallowedSession,
                    operationKey: makeOpKey("drive-bad-model", fixture.clock.now()),
                    payload: { text: "run", mode: "followUp" },
                },
                async () => ({ op: "message", sessionId: disallowedSession, submissionId: "x" }),
            ),
            "MODEL_FORBIDDEN",
            403,
        );

        const noModelSession = await fixture.createOrdinarySession({ model: null });

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: noModelSession,
                    operationKey: makeOpKey("drive-no-model", fixture.clock.now()),
                    payload: { text: "run", mode: "followUp" },
                },
                async () => ({ op: "message", sessionId: noModelSession, submissionId: "x" }),
            ),
            "MODEL_FORBIDDEN",
            403,
        );

        const allowedSession = await fixture.createOrdinarySession({
            model: { provider: "faux", modelId: "faux-1" },
        });
        const ok = await fixture.admission.admit(
            peer.caller(),
            {
                op: "message",
                sessionId: allowedSession,
                operationKey: makeOpKey("drive-ok-model", fixture.clock.now()),
                payload: { text: "run", mode: "followUp" },
            },
            async (_tx, ctx) => {
                assert.equal(ctx.resolvedModel, ALLOWED_MODEL);
                assert.equal(ctx.effectivePayer, `peer:${peer.link.linkId}`);

                return { op: "message", sessionId: allowedSession, submissionId: "sub-ok" };
            },
        );

        assert.equal(ok.status, "executed");
        await fixture.close();
    });

    test("running-session cap handles final-slot race, restart persistence, live reconciliation, and safe conditional release", async () => {
        const fixture = await createAdmissionFixture("running-cap-race");
        const peer = fixture.pairIncoming(
            ceilingFromPreset("drive", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxRunningSessions: 2,
                maxStartsPerHour: 20,
                maxMessagesPerHour: 20,
            }),
        );
        const slot1OpKey = makeOpKey("slot-1", fixture.clock.now());
        const slot1DurableKey = derivePeerOperationKey(
            peer.identity.id,
            peer.link.linkId,
            slot1OpKey,
        );
        const first = await fixture.admission.admit(
            peer.caller(),
            {
                op: "start",
                operationKey: slot1OpKey,
                payload: {
                    folder: "Project A",
                    model: ALLOWED_MODEL,
                    message: "slot 1",
                    worktree: false,
                },
            },
            async (tx, ctx) => ({
                op: "start",
                sessionId: await fixture.createPeerSessionInTx(tx, ctx, "Slot 1"),
            }),
        );

        // Race 4 competing distinct starts for the single remaining final slot (slot 2).
        const racers = await Promise.allSettled(
            [1, 2, 3, 4].map((index) =>
                fixture.admission.admit(
                    peer.caller(),
                    {
                        op: "start",
                        operationKey: makeOpKey(`slot-race-${index}`, fixture.clock.now()),
                        payload: {
                            folder: "Project A",
                            model: ALLOWED_MODEL,
                            message: `racer ${index}`,
                            worktree: false,
                        },
                    },
                    async (tx, ctx) => ({
                        op: "start",
                        sessionId: await fixture.createPeerSessionInTx(tx, ctx, `Racer ${index}`),
                    }),
                ),
            ),
        );
        const won = racers.filter((r) => r.status === "fulfilled");
        const lost = racers.filter((r) => r.status === "rejected");

        assert.equal(won.length, 1);
        assert.equal(lost.length, 3);

        for (const rejection of lost) {
            assert.ok(rejection.reason instanceof PeerProtocolError);
            assert.equal(rejection.reason.code, "RUNNING_SESSION_LIMIT");
            assert.equal(rejection.reason.status, 429);
        }

        const slot2Id = won[0]!.value.result.sessionId;

        await fixture.reopen();
        const accounting = await fixture.admission.getLinkAccounting(peer.link.linkId);

        assert.deepEqual(
            accounting.activeSessionIds,
            [first.result.sessionId, slot2Id].sort((a, b) => a - b),
        );

        // Follow-up message to an already active session reuses slot 2 and updates its reservationKey.
        const followUpKey = makeOpKey("active-followup", fixture.clock.now());
        const followUp = await fixture.admission.admit(
            peer.caller(),
            {
                op: "message",
                sessionId: slot2Id,
                operationKey: followUpKey,
                payload: { text: "keep going", mode: "steer" },
            },
            async () => ({ op: "message", sessionId: slot2Id, submissionId: "sub-follow" }),
        );

        assert.equal(followUp.status, "executed");

        // Waking a 3rd idle ordinary session is refused while both slots are held.
        const idleOrdinary = await fixture.createOrdinarySession();

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: idleOrdinary,
                    operationKey: makeOpKey("wake-3rd", fixture.clock.now()),
                    payload: { text: "wake", mode: "followUp" },
                },
                async () => ({ op: "message", sessionId: idleOrdinary, submissionId: "sub-wake" }),
            ),
            "RUNNING_SESSION_LIMIT",
            429,
        );

        // Live InboxDoc activity on slot2Id blocks releaseObsoleteSlot even with matching key,
        // and clearing InboxDoc automatically reconciles slot2Id to idle.
        await fixture.app.harness.commit(async (tx) => {
            const inbox = await tx.doc(InboxDoc, slot2Id as unknown as ConversationId);

            inbox.items.push({
                id: 1 as unknown as SubmissionId,
                mode: "followUp",
                content: "queued",
            });
        }, context);

        const followUpDurableKey = derivePeerOperationKey(
            peer.identity.id,
            peer.link.linkId,
            followUpKey,
        );

        // Cannot release while queued InboxDoc work needs the slot!
        assert.equal(
            await fixture.admission.releaseObsoleteSlot(
                peer.link.linkId,
                slot2Id,
                followUpDurableKey,
            ),
            false,
        );

        // Clear InboxDoc: live reconciliation frees slot2Id automatically.
        await fixture.app.harness.commit(async (tx) => {
            const inbox = await tx.doc(InboxDoc, slot2Id as unknown as ConversationId);

            inbox.items = [];
        }, context);

        const woke = await fixture.admission.admit(
            peer.caller(),
            {
                op: "message",
                sessionId: idleOrdinary,
                operationKey: makeOpKey("wake-after-idle", fixture.clock.now()),
                payload: { text: "wake now", mode: "followUp" },
            },
            async () => ({ op: "message", sessionId: idleOrdinary, submissionId: "sub-wake-2" }),
        );

        assert.equal(woke.status, "executed");

        // releaseObsoleteSlot refuses mismatched reservationKey, and succeeds ONLY for matching
        // idle obsolete reservation.
        assert.equal(
            await fixture.admission.releaseObsoleteSlot(
                peer.link.linkId,
                first.result.sessionId,
                "0".repeat(64),
            ),
            false,
        );
        assert.equal(
            await fixture.admission.releaseObsoleteSlot(
                peer.link.linkId,
                first.result.sessionId,
                slot1DurableKey,
            ),
            true,
        );

        const afterRelease = await fixture.admission.getLinkAccounting(peer.link.linkId);

        assert.deepEqual(afterRelease.activeSessionIds, [idleOrdinary]);
        await fixture.close();
    });

    test("sliding-hour start/message limits enforce server time and resist clock rollback across restart", async () => {
        const fixture = await createAdmissionFixture("hourly-clock-rollback");
        const peer = fixture.pairIncoming(
            ceilingFromPreset("drive", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxRunningSessions: 10,
                maxStartsPerHour: 2,
                maxMessagesPerHour: 2,
            }),
        );
        const t0 = fixture.clock.now();

        const s1 = await fixture.admission.admit(
            peer.caller(),
            {
                op: "start",
                operationKey: makeOpKey("hr-start-1", t0),
                payload: {
                    folder: "Project A",
                    model: ALLOWED_MODEL,
                    message: "s1",
                    worktree: false,
                },
            },
            async (tx, ctx) => ({
                op: "start",
                sessionId: await fixture.createPeerSessionInTx(tx, ctx),
            }),
        );

        await fixture.admission.admit(
            peer.caller(),
            {
                op: "start",
                operationKey: makeOpKey("hr-start-2", t0),
                payload: {
                    folder: "Project A",
                    model: ALLOWED_MODEL,
                    message: "s2",
                    worktree: false,
                },
            },
            async (tx, ctx) => ({
                op: "start",
                sessionId: await fixture.createPeerSessionInTx(tx, ctx),
            }),
        );

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey("hr-start-3", t0),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "s3",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 999 }),
            ),
            "RATE_LIMITED",
            429,
        );

        for (const n of [1, 2]) {
            await fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: s1.result.sessionId,
                    operationKey: makeOpKey(`hr-msg-${n}`, t0),
                    payload: { text: `m${n}`, mode: "followUp" },
                },
                async () => ({
                    op: "message",
                    sessionId: s1.result.sessionId,
                    submissionId: `sub-${n}`,
                }),
            );
        }

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: s1.result.sessionId,
                    operationKey: makeOpKey("hr-msg-3", t0),
                    payload: { text: "m3", mode: "followUp" },
                },
                async () => ({
                    op: "message",
                    sessionId: s1.result.sessionId,
                    submissionId: "sub-3",
                }),
            ),
            "RATE_LIMITED",
            429,
        );

        fixture.clock.set(t0 - 2 * ONE_HOUR_MS);
        await fixture.reopen();

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey("hr-start-rollback", t0),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "bypass?",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 999 }),
            ),
            "RATE_LIMITED",
            429,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: s1.result.sessionId,
                    operationKey: makeOpKey("hr-msg-rollback", t0),
                    payload: { text: "bypass?", mode: "followUp" },
                },
                async () => ({
                    op: "message",
                    sessionId: s1.result.sessionId,
                    submissionId: "sub-x",
                }),
            ),
            "RATE_LIMITED",
            429,
        );

        fixture.clock.set(t0 + ONE_HOUR_MS);

        const afterHourStart = await fixture.admission.admit(
            peer.caller(),
            {
                op: "start",
                operationKey: makeOpKey("hr-start-after", fixture.clock.now()),
                payload: {
                    folder: "Project A",
                    model: ALLOWED_MODEL,
                    message: "after hour",
                    worktree: false,
                },
            },
            async (tx, ctx) => ({
                op: "start",
                sessionId: await fixture.createPeerSessionInTx(tx, ctx),
            }),
        );

        assert.equal(afterHourStart.status, "executed");
        await fixture.close();
    });

    test("unified key retirement across all ops/buckets, equal timestamps at stop cap, and real reopen after eviction", async () => {
        const windowMs = 60_000;
        const fixture = await createAdmissionFixture("bounded-receipts", {
            admission: {
                operationKeyWindowMs: windowMs,
                maxReceiptsPerLink: 2,
                maxStopReceiptsPerLink: 2,
            },
        });
        const peer = fixture.pairIncoming(
            ceilingFromPreset("drive", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxRunningSessions: 10,
                maxStartsPerHour: 20,
                maxMessagesPerHour: 20,
            }),
        );
        const s1 = await fixture.createOrdinarySession();
        const t0 = fixture.clock.now();

        // Future-skew key refused with 401 CLOCK_SKEW.
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: makeOpKey("future-skew", t0 + 120_000),
                    payload: { archived: true },
                },
                async () => ({ op: "archive", sessionId: s1, archived: true, repeating: 0 }),
            ),
            "CLOCK_SKEW",
            401,
        );

        // Fill general receipt capacity (2 unexpired receipts at t0 + 5 so stop eviction at t0 won't retire them yet).
        const k1 = makeOpKey("cap-key-1", t0 + 5);
        const k2 = makeOpKey("cap-key-2", t0 + 5);
        let k1Runs = 0;

        await fixture.admission.admit(
            peer.caller(),
            { op: "archive", sessionId: s1, operationKey: k1, payload: { archived: true } },
            async () => {
                k1Runs += 1;

                return { op: "archive", sessionId: s1, archived: true, repeating: 0 };
            },
        );
        await fixture.admission.admit(
            peer.caller(),
            { op: "archive", sessionId: s1, operationKey: k2, payload: { archived: false } },
            async () => ({ op: "archive", sessionId: s1, archived: false, repeating: 0 }),
        );

        // 3rd distinct unexpired general key is refused with 503 RECEIPT_CAPACITY.
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: makeOpKey("cap-key-3", t0 + 5),
                    payload: { archived: true },
                },
                async () => ({ op: "archive", sessionId: s1, archived: true, repeating: 0 }),
            ),
            "RECEIPT_CAPACITY",
            503,
        );

        // Exact replay of k1 STILL succeeds while general store is at capacity.
        const k1Replay = await fixture.admission.admit(
            peer.caller(),
            { op: "archive", sessionId: s1, operationKey: k1, payload: { archived: true } },
            async () => {
                k1Runs += 1;

                return { op: "archive", sessionId: s1, archived: false, repeating: 9 };
            },
        );

        assert.equal(k1Runs, 1);
        assert.equal(k1Replay.status, "replayed");

        // Equal timestamps at stop capacity: two stops at t0 fill maxStopReceiptsPerLink (2).
        const stopEq1 = makeOpKey("stop-eq-1", t0);
        const stopEq2 = makeOpKey("stop-eq-2", t0);
        const stopEq3 = makeOpKey("stop-eq-3", t0);
        let stopEq1Runs = 0;

        await fixture.admission.admit(
            peer.caller(),
            { op: "stop", sessionId: s1, operationKey: stopEq1, payload: {} },
            async () => {
                stopEq1Runs += 1;

                return { op: "stop", sessionId: s1, stopped: true, withdrawn: 0 };
            },
        );
        await fixture.admission.admit(
            peer.caller(),
            { op: "stop", sessionId: s1, operationKey: stopEq2, payload: {} },
            async () => ({ op: "stop", sessionId: s1, stopped: false, withdrawn: 0 }),
        );

        // 3rd stop with the EXACT SAME millisecond t0 MUST fail closed with 503 RECEIPT_CAPACITY
        // (cannot evict t0 without invalidating itself or losing replay protection for stopEq1/2).
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                { op: "stop", sessionId: s1, operationKey: stopEq3, payload: {} },
                async () => ({ op: "stop", sessionId: s1, stopped: false, withdrawn: 0 }),
            ),
            "RECEIPT_CAPACITY",
            503,
        );

        // Next stop at t0 + 1 evicts the ENTIRE t0 equal-timestamp bucket and raises unified
        // minIssuedAtMs to t0 + 1!
        const stopAfter = makeOpKey("stop-after", t0 + 1);
        const stopAfterRes = await fixture.admission.admit(
            peer.caller(),
            { op: "stop", sessionId: s1, operationKey: stopAfter, payload: {} },
            async () => ({ op: "stop", sessionId: s1, stopped: false, withdrawn: 0 }),
        );

        assert.equal(stopAfterRes.status, "executed");

        const afterEvictAcct = await fixture.admission.getLinkAccounting(peer.link.linkId);

        assert.equal(afterEvictAcct.stopReceiptsCount, 1);
        assert.equal(afterEvictAcct.minIssuedAtMs, t0 + 1);

        // REAL REOPEN after stop eviction: persisted minIssuedAtMs MUST permanently retire
        // evicted stopEq1 and stopEq2 across ALL operations (stop, message, archive, start)!
        await fixture.reopen();

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                { op: "stop", sessionId: s1, operationKey: stopEq1, payload: {} },
                async () => {
                    stopEq1Runs += 1;

                    return { op: "stop", sessionId: s1, stopped: true, withdrawn: 0 };
                },
            ),
            "OPERATION_KEY_EXPIRED",
            409,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "message",
                    sessionId: s1,
                    operationKey: stopEq1,
                    payload: { text: "reuse evicted stop key", mode: "followUp" },
                },
                async () => ({ op: "message", sessionId: s1, submissionId: "bad" }),
            ),
            "OPERATION_KEY_EXPIRED",
            409,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: stopEq2,
                    payload: { archived: true },
                },
                async () => ({ op: "archive", sessionId: s1, archived: true, repeating: 0 }),
            ),
            "OPERATION_KEY_EXPIRED",
            409,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: stopEq1,
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "reuse evicted stop key",
                        worktree: false,
                    },
                },
                async (tx, ctx) => ({
                    op: "start",
                    sessionId: await fixture.createPeerSessionInTx(tx, ctx),
                }),
            ),
            "OPERATION_KEY_EXPIRED",
            409,
        );
        assert.equal(stopEq1Runs, 1);

        // Fresh new full key at t0 + 2 is a NEW operation (distinct full key token).
        const freshStop = await fixture.admission.admit(
            peer.caller(),
            {
                op: "stop",
                sessionId: s1,
                operationKey: makeOpKey("stop-eq-1", t0 + 2),
                payload: {},
            },
            async () => ({ op: "stop", sessionId: s1, stopped: false, withdrawn: 0 }),
        );

        assert.equal(freshStop.status, "executed");

        // Advance past unified operationKeyWindowMs, prune, roll clock backward, and reopen:
        // k1 (at t0 + 5) MUST be refused across ALL ops with 409 OPERATION_KEY_EXPIRED!
        fixture.clock.set(t0 + windowMs + 1_000);
        const pruned = await fixture.admission.pruneExpiredReceipts();

        assert.ok(pruned.pruned >= 4);
        assert.equal(pruned.monotoneNowMs, t0 + windowMs + 1_000);

        fixture.clock.set(t0 + 5_000);
        await fixture.reopen();

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                { op: "archive", sessionId: s1, operationKey: k1, payload: { archived: true } },
                async () => {
                    k1Runs += 1;

                    return { op: "archive", sessionId: s1, archived: true, repeating: 0 };
                },
            ),
            "OPERATION_KEY_EXPIRED",
            409,
        );
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                { op: "stop", sessionId: s1, operationKey: k1, payload: {} },
                async () => ({ op: "stop", sessionId: s1, stopped: true, withdrawn: 0 }),
            ),
            "OPERATION_KEY_EXPIRED",
            409,
        );
        assert.equal(k1Runs, 1);
        await fixture.close();
    });

    test("per-peer spend isolation via existing Spend.recordModelUsage and Stop succeeds past all caps", async () => {
        const fixture = await createAdmissionFixture("spend-and-stop-caps", {
            admission: { maxReceiptsPerLink: 3 },
        });
        const peer = fixture.pairIncoming(
            ceilingFromPreset("drive", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxSpendUsd: 1.5,
                maxRunningSessions: 1,
                maxStartsPerHour: 1,
                maxMessagesPerHour: 1,
            }),
        );
        const owner = fixture.app.config.users.find((u) => u.role === "owner")!;
        const driveSession = await fixture.createOrdinarySession({ title: "Expensive Owner Work" });

        // Record $50 of existing owner spend via real Spend.recordModelUsage: MUST NOT block peer!
        await fixture.app.spend.recordModelUsage(
            driveSession as unknown as ConversationId,
            owner.id,
            fakeUsageMessage(50, fixture.clock.now()),
        );

        const msg = await fixture.admission.admit(
            peer.caller(),
            {
                op: "message",
                sessionId: driveSession,
                operationKey: makeOpKey("drive-msg-under-cap", fixture.clock.now()),
                payload: { text: "check status", mode: "followUp" },
            },
            async () => ({ op: "message", sessionId: driveSession, submissionId: "sub-d1" }),
        );

        assert.equal(msg.status, "executed");

        // Record $1.50 B-observed spend for peer:<linkId> via existing Spend.recordModelUsage.
        await fixture.app.spend.recordModelUsage(
            driveSession as unknown as ConversationId,
            `peer:${peer.link.linkId}`,
            fakeUsageMessage(1.5, fixture.clock.now()),
        );

        const spendSnap = await fixture.app.harness.snapshot(SpendDoc, context);

        assert.equal(spendSnap?.people[owner.id], 50);
        assert.equal(spendSnap?.people[`peer:${peer.link.linkId}`], 1.5);
        assert.equal(
            fixture.app.spend.summary(owner).people.some((p) => p.id.startsWith("peer:")),
            false,
        );

        // Fill general receipt capacity (3/3).
        await fixture.admission.admit(
            peer.caller(),
            {
                op: "archive",
                sessionId: driveSession,
                operationKey: makeOpKey("fill-rec-2", fixture.clock.now()),
                payload: { archived: true },
            },
            async () => ({ op: "archive", sessionId: driveSession, archived: true, repeating: 0 }),
        );
        await fixture.admission.admit(
            peer.caller(),
            {
                op: "archive",
                sessionId: driveSession,
                operationKey: makeOpKey("fill-rec-3", fixture.clock.now()),
                payload: { archived: false },
            },
            async () => ({ op: "archive", sessionId: driveSession, archived: false, repeating: 0 }),
        );

        await fixture.reopen({ maxReceiptsPerLink: 10 });
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey("over-spend-start", fixture.clock.now()),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "over budget",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 999 }),
            ),
            "SPEND_LIMIT_EXCEEDED",
            409,
        );

        // Tight receipt cap (3/3), spend exceeded, running cap full, message rate full:
        // Stop MUST STILL SUCCEED!
        await fixture.reopen({ maxReceiptsPerLink: 3 });

        const stopped = await fixture.admission.admit(
            peer.caller(),
            {
                op: "stop",
                sessionId: driveSession,
                operationKey: makeOpKey("stop-past-all-caps", fixture.clock.now()),
                payload: {},
            },
            async () => ({ op: "stop", sessionId: driveSession, stopped: true, withdrawn: 1 }),
        );

        assert.equal(stopped.status, "executed");
        assert.deepEqual(stopped.result, {
            op: "stop",
            sessionId: driveSession,
            stopped: true,
            withdrawn: 1,
        });

        // Stop still enforces current `stop` scope.
        const service = fixture.app.peerService()!;

        service.narrowIncomingLink(peer.link.linkId, {
            ...peer.link.ceiling,
            scopes: ["list", "read"],
        });
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "stop",
                    sessionId: driveSession,
                    operationKey: makeOpKey("stop-no-scope", fixture.clock.now()),
                    payload: {},
                },
                async () => ({ op: "stop", sessionId: driveSession, stopped: true, withdrawn: 0 }),
            ),
            "SCOPE_FORBIDDEN",
            403,
        );
        await fixture.close();
    });

    test("temporary disable and re-enable preserves dedup receipts, hourly accounting, and active slots", async () => {
        const fixture = await createAdmissionFixture("disable-reenable-preserve");
        const peer = fixture.pairIncoming(
            ceilingFromPreset("orchestrate", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxRunningSessions: 2,
                maxStartsPerHour: 1,
            }),
        );
        const t0 = fixture.clock.now();
        const startKey = makeOpKey("preserve-start", t0);
        const startReq: PeerStartRequest = {
            op: "start",
            operationKey: startKey,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "before disable",
                worktree: false,
            },
        };
        let runs = 0;
        const first = await fixture.admission.admit(peer.caller(), startReq, async (tx, ctx) => {
            runs += 1;

            return {
                op: "start",
                sessionId: await fixture.createPeerSessionInTx(tx, ctx, "Preserved"),
            };
        });
        const oldService = fixture.app.peerService()!;

        // Temporarily disable Peers: admission fails closed with 404 PEERS_DISABLED,
        // and retireUnusablePending MUST NOT discard active link state while disabled.
        fixture.app.disablePeers();

        await assertPeerError(
            fixture.admission.admit(peer.caller({ service: oldService }), startReq, async () => ({
                op: "start",
                sessionId: 999,
            })),
            "PEERS_DISABLED",
            404,
        );

        const retiredWhileDisabled = await fixture.admission.retireUnusablePending(
            peer.link.linkId,
        );

        assert.deepEqual(retiredWhileDisabled, { repaired: 0, retired: 0 });

        // Re-enable Peers: dedup receipt AND hourly accounting AND active slot MUST still be intact!
        fixture.app.enablePeers();

        const replayed = await fixture.admission.admit(peer.caller(), startReq, async () => {
            runs += 1;

            return { op: "start", sessionId: 99999 };
        });

        assert.equal(runs, 1);
        assert.equal(replayed.status, "replayed");
        assert.deepEqual(replayed.result, first.result);

        // Hourly start limit (1/hour) is STILL enforced after disable/re-enable!
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey("second-after-reenable", t0 + 100),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "should be rate limited",
                        worktree: false,
                    },
                },
                async (tx, ctx) => ({
                    op: "start",
                    sessionId: await fixture.createPeerSessionInTx(tx, ctx),
                }),
            ),
            "RATE_LIMITED",
            429,
        );

        const acct = await fixture.admission.getLinkAccounting(peer.link.linkId);

        assert.equal(acct.accounting.startsTotal, 1);
        assert.equal(acct.recentStartsInHour, 1);
        assert.deepEqual(acct.activeSessionIds, [first.result.sessionId]);
        await fixture.close();
    });

    test("transaction-bound admitStart: real conversation.admit, fresh guards, Drive own-origin pin, crash repair, retirement, and concurrency", async () => {
        const fixture = await createAdmissionFixture("admit-start-tx-bound");
        const driveCeiling = ceilingFromPreset("drive", {
            folders: ["Project A"],
            models: [ALLOWED_MODEL],
            maxRunningSessions: 2,
            maxStartsPerHour: 10,
            maxSpendUsd: 2,
        });
        const peer = fixture.pairIncoming(driveCeiling, "Laptop Drive");
        const t0 = fixture.clock.now();

        // 1. Real two-commit start using Pi Durable tx.createConversation (Commit 1) +
        //    real conversation.admit(tx, writeDraft) with deterministic initialRequestId (Commit 2),
        //    simulating a crash between Commit 1 and Commit 2, reopen, and clean recovery.
        const startKey1 = makeOpKey("real-start-1", t0);
        const startReq1: PeerStartRequest = {
            op: "start",
            operationKey: startKey1,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "initial task",
                worktree: false,
            },
        };
        let stage1Calls = 0;
        let admitInput1Calls = 0;

        await assert.rejects(
            fixture.admission.admitStart(peer.caller(), startReq1, {
                createSession: async (tx, ctx) => {
                    stage1Calls += 1;
                    const sessionId = await fixture.createPeerSessionInTx(tx, ctx, "Real Two-Tx");

                    return { sessionId, initialRequestId: `peer:${ctx.durableKey}` };
                },
                admitInitialInput: async () => {
                    admitInput1Calls += 1;

                    throw new Error("simulated crash before Commit 2");
                },
            }),
            /simulated crash/,
        );

        assert.equal(stage1Calls, 1);
        assert.equal(admitInput1Calls, 1);

        const pendingAfterCrash = await fixture.admission.listPendingReceipts();

        assert.equal(pendingAfterCrash.length, 1);
        const sessionId1 = pendingAfterCrash[0]!.pending.sessionId;

        await fixture.reopen();

        // Calling single-commit admit() on a pending start refuses with 409 OPERATION_PENDING.
        await assertPeerError(
            fixture.admission.admit(peer.caller(), startReq1, async () => ({
                op: "start",
                sessionId: sessionId1,
            })),
            "OPERATION_PENDING",
            409,
        );

        // Returning a mismatched sessionId from admitInitialInput is rejected and rolled back!
        await assertPeerError(
            fixture.admission.admitStart(peer.caller(), startReq1, {
                createSession: async () => {
                    stage1Calls += 1;

                    return { sessionId: 999, initialRequestId: "unused" };
                },
                admitInitialInput: async () => ({
                    op: "start",
                    sessionId: sessionId1 + 999,
                    submissionId: "bad-target",
                }),
            }),
            "INVALID_INPUT",
            400,
        );

        // Real recovery using real Pi Durable ctx.conversation.admit(tx, writeDraft)!
        const recovered1 = await fixture.admission.admitStart(peer.caller(), startReq1, {
            createSession: async () => {
                stage1Calls += 1;

                return { sessionId: 999, initialRequestId: "should-not-run" };
            },
            admitInitialInput: async (tx, ctx) => {
                admitInput1Calls += 1;
                assert.equal(ctx.sessionId, sessionId1);
                const subId = await ctx.conversation.admit(tx, {
                    type: "write",
                    requestId: ctx.initialRequestId,
                    entry: {
                        kind: "peer.test-init",
                        data: { ok: true },
                    },
                });

                return { op: "start", sessionId: ctx.sessionId, submissionId: String(subId) };
            },
        });

        assert.equal(stage1Calls, 1);
        assert.equal(admitInput1Calls, 2);
        assert.equal(recovered1.status, "recovered");
        assert.equal(recovered1.result.sessionId, sessionId1);
        assert.ok(recovered1.result.submissionId !== undefined);
        assert.equal((await fixture.admission.listPendingReceipts()).length, 0);

        const acct1 = await fixture.admission.getLinkAccounting(peer.link.linkId);

        assert.equal(acct1.accounting.startsTotal, 1);
        assert.equal(acct1.recentStartsInHour, 1);

        // Subsequent replay returns exact result without calling createSession OR admitInitialInput.
        const replay1 = await fixture.admission.admitStart(peer.caller(), startReq1, {
            createSession: async () => {
                stage1Calls += 1;

                return { sessionId: 999, initialRequestId: "x" };
            },
            admitInitialInput: async () => {
                admitInput1Calls += 1;

                return { op: "start", sessionId: 999, submissionId: "x" };
            },
        });

        assert.equal(stage1Calls, 1);
        assert.equal(admitInput1Calls, 2);
        assert.equal(replay1.status, "replayed");
        assert.deepEqual(replay1.result, recovered1.result);

        // Free slot 1 via safe conditional release so we have room for further tests.
        const durableKey1 = derivePeerOperationKey(peer.identity.id, peer.link.linkId, startKey1);

        assert.equal(
            await fixture.admission.releaseObsoleteSlot(peer.link.linkId, sessionId1, durableKey1),
            true,
        );

        // 2. Crash repair path: initial submission WAS already committed in Pi Durable before crash;
        //    even after link revocation, retry/retire repairs the receipt to "completed" WITHOUT
        //    running admitInitialInput or starting new work, and refuses to reveal to revoked caller!
        const repairKey = makeOpKey("repair-committed", t0 + 10);
        const repairReq: PeerStartRequest = {
            op: "start",
            operationKey: repairKey,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "already committed input",
                worktree: false,
            },
        };
        let repairSessionId = -1;
        let repairRequestId = "";

        await assert.rejects(
            fixture.admission.admitStart(peer.caller(), repairReq, {
                createSession: async (tx, ctx) => {
                    repairSessionId = await fixture.createPeerSessionInTx(tx, ctx, "Repair Target");
                    repairRequestId = `peer:${ctx.durableKey}`;

                    return { sessionId: repairSessionId, initialRequestId: repairRequestId };
                },
                admitInitialInput: async () => {
                    throw new Error("crash before Commit 2");
                },
            }),
            /crash before Commit 2/,
        );

        // Commit the real submission directly (simulating a previously committed effect before crash).
        const repairConv = await fixture.app.conversation(
            repairSessionId as unknown as ConversationId,
        );
        const committedSub = await repairConv.submit(
            {
                type: "write",
                requestId: repairRequestId,
                entry: { kind: "peer.repaired", data: { v: 1 } },
            },
            context,
        );
        let repairInputRuns = 0;
        const repairedOutcome = await fixture.admission.admitStart(peer.caller(), repairReq, {
            createSession: async () => ({ sessionId: 999, initialRequestId: "unused" }),
            admitInitialInput: async () => {
                repairInputRuns += 1;

                return { op: "start", sessionId: repairSessionId, submissionId: "should-not-run" };
            },
        });

        assert.equal(repairInputRuns, 0);
        assert.equal(repairedOutcome.status, "recovered");
        assert.deepEqual(repairedOutcome.result, {
            op: "start",
            sessionId: repairSessionId,
            submissionId: String(committedSub.id),
        });
        assert.equal(
            await fixture.admission.releaseObsoleteSlot(
                peer.link.linkId,
                repairSessionId,
                derivePeerOperationKey(peer.identity.id, peer.link.linkId, repairKey),
            ),
            true,
        );

        // 3. Drive own-origin pinning: even under Drive (reach === "all"), a pending start whose
        //    recorded sessionId points to an ordinary session (missing own peerOrigin) is REFUSED
        //    with 403 SESSION_FORBIDDEN, retired to "cancelled", and its slot released!
        const ordinaryId = await fixture.createOrdinarySession({ title: "Ordinary Under Drive" });
        const pinKey = makeOpKey("drive-pin-origin", t0 + 20);
        const pinReq: PeerStartRequest = {
            op: "start",
            operationKey: pinKey,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "pin test",
                worktree: false,
            },
        };
        let pinSessionId = -1;

        await assert.rejects(
            fixture.admission.admitStart(peer.caller(), pinReq, {
                createSession: async (tx, ctx) => {
                    pinSessionId = await fixture.createPeerSessionInTx(tx, ctx, "Pin Target");

                    return { sessionId: pinSessionId, initialRequestId: `peer:${ctx.durableKey}` };
                },
                admitInitialInput: async () => {
                    throw new Error("pause before Commit 2");
                },
            }),
            /pause before Commit 2/,
        );

        // Corrupt pending.sessionId in storage to point at ordinaryId (reachable under Drive, NOT own origin!).
        const pinDurableKey = derivePeerOperationKey(peer.identity.id, peer.link.linkId, pinKey);

        await fixture.app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerAdmissionDoc);
            const rec = doc.links[peer.link.linkId]!.receipts[pinDurableKey]!;

            rec.pending = {
                op: "start",
                sessionId: ordinaryId,
                initialRequestId: `peer:${pinDurableKey}`,
            };
        }, context);

        let pinInputCalled = 0;

        await assertPeerError(
            fixture.admission.admitStart(peer.caller(), pinReq, {
                createSession: async () => ({ sessionId: 999, initialRequestId: "unused" }),
                admitInitialInput: async () => {
                    pinInputCalled += 1;

                    return { op: "start", sessionId: ordinaryId, submissionId: "bad" };
                },
            }),
            "SESSION_FORBIDDEN",
            403,
        );
        assert.equal(pinInputCalled, 0);
        assert.equal((await fixture.admission.listPendingReceipts()).length, 0);

        // Clean up original slot for pinSessionId (was orphaned only because test corrupted pending.sessionId).
        assert.equal(
            await fixture.admission.releaseObsoleteSlot(
                peer.link.linkId,
                pinSessionId,
                pinDurableKey,
            ),
            true,
        );

        // 4. Fresh guards on pending recovery: if model is narrowed away (or spend exceeded) before
        //    Commit 2, pending start is REFUSED (never starts deferred work!), retired to
        //    "cancelled", and its running-session slot is freed so quota is NOT stuck forever!
        const guardKey = makeOpKey("pending-guard-model", t0 + 30);
        const guardReq: PeerStartRequest = {
            op: "start",
            operationKey: guardKey,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "needs fresh model check",
                worktree: false,
            },
        };
        let guardSessionId = -1;

        await assert.rejects(
            fixture.admission.admitStart(peer.caller(), guardReq, {
                createSession: async (tx, ctx) => {
                    guardSessionId = await fixture.createPeerSessionInTx(tx, ctx, "Guard Target");

                    return {
                        sessionId: guardSessionId,
                        initialRequestId: `peer:${ctx.durableKey}`,
                    };
                },
                admitInitialInput: async () => {
                    throw new Error("crash before Commit 2");
                },
            }),
            /crash before Commit 2/,
        );

        assert.deepEqual(
            (await fixture.admission.getLinkAccounting(peer.link.linkId)).activeSessionIds,
            [guardSessionId],
        );

        // Owner narrows allowed models to empty BEFORE retry!
        fixture.app.peerService()!.narrowIncomingLink(peer.link.linkId, {
            ...driveCeiling,
            models: [],
        });

        let guardInputCalled = 0;

        await assertPeerError(
            fixture.admission.admitStart(peer.caller(), guardReq, {
                createSession: async () => ({ sessionId: 999, initialRequestId: "unused" }),
                admitInitialInput: async () => {
                    guardInputCalled += 1;

                    return { op: "start", sessionId: guardSessionId, submissionId: "bad" };
                },
            }),
            "MODEL_FORBIDDEN",
            403,
        );
        assert.equal(guardInputCalled, 0);

        // Pending receipt was retired to "cancelled" AND its running slot was freed!
        assert.equal((await fixture.admission.listPendingReceipts()).length, 0);
        assert.deepEqual(
            (await fixture.admission.getLinkAccounting(peer.link.linkId)).activeSessionIds,
            [],
        );

        // 5. Mid-await policy narrowing during Commit 2 rolls back real conversation.admit(tx, ...)
        //    completely, and subsequent retry with fresh generation retires the unusable pending start!
        const peerMidCommit2 = fixture.pairIncoming(driveCeiling, "Laptop Mid-Commit2");
        const mid2Key = makeOpKey("mid-commit2-narrow", t0 + 35);
        const mid2Req: PeerStartRequest = {
            op: "start",
            operationKey: mid2Key,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "narrow during commit 2",
                worktree: false,
            },
        };
        let mid2SessionId = -1;
        let mid2RequestId = "";

        await assertPeerError(
            fixture.admission.admitStart(peerMidCommit2.caller(), mid2Req, {
                createSession: async (tx, ctx) => {
                    mid2SessionId = await fixture.createPeerSessionInTx(tx, ctx, "Mid Commit2");
                    mid2RequestId = `peer:${ctx.durableKey}`;

                    return { sessionId: mid2SessionId, initialRequestId: mid2RequestId };
                },
                admitInitialInput: async (tx, ctx) => {
                    const subId = await ctx.conversation.admit(tx, {
                        type: "write",
                        requestId: ctx.initialRequestId,
                        entry: {
                            kind: "peer.must-rollback",
                            data: { rolledBack: true },
                        },
                    });

                    // Owner narrows allowed folders away DURING Commit 2!
                    fixture.app.peerService()!.narrowIncomingLink(peerMidCommit2.link.linkId, {
                        ...driveCeiling,
                        folders: [],
                    });

                    return { op: "start", sessionId: ctx.sessionId, submissionId: String(subId) };
                },
            }),
            "GENERATION_MISMATCH",
            403,
        );

        // Verify the staged conversation.admit submission was COMPLETELY rolled back!
        const subAfterMid2Rollback = await fixture.app.harness.commit(
            (tx) =>
                tx.submissionByRequest(mid2SessionId as unknown as ConversationId, mid2RequestId),
            context,
        );

        assert.equal(subAfterMid2Rollback, undefined);

        // Retrying with the new policyGeneration hits FOLDER_FORBIDDEN, never runs admitInitialInput,
        // retires the pending receipt, and frees its running slot!
        let mid2RetryCalls = 0;

        await assertPeerError(
            fixture.admission.admitStart(peerMidCommit2.caller(), mid2Req, {
                createSession: async () => ({ sessionId: 999, initialRequestId: "unused" }),
                admitInitialInput: async () => {
                    mid2RetryCalls += 1;

                    return { op: "start", sessionId: mid2SessionId, submissionId: "bad" };
                },
            }),
            "FOLDER_FORBIDDEN",
            403,
        );
        assert.equal(mid2RetryCalls, 0);
        assert.equal((await fixture.admission.listPendingReceipts()).length, 0);
        assert.deepEqual(
            (await fixture.admission.getLinkAccounting(peerMidCommit2.link.linkId))
                .activeSessionIds,
            [],
        );

        // 5b. Spend cap crossed before Commit 2 refuses deferred input and retires pending start.
        const peerSpendGuard = fixture.pairIncoming(driveCeiling, "Laptop Spend Guard");
        const spendGuardKey = makeOpKey("pending-spend-guard", t0 + 38);
        const spendGuardReq: PeerStartRequest = {
            op: "start",
            operationKey: spendGuardKey,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "spend crosses before commit 2",
                worktree: false,
            },
        };
        let spendGuardSessionId = -1;

        await assert.rejects(
            fixture.admission.admitStart(peerSpendGuard.caller(), spendGuardReq, {
                createSession: async (tx, ctx) => {
                    spendGuardSessionId = await fixture.createPeerSessionInTx(tx, ctx, "Spend");

                    return {
                        sessionId: spendGuardSessionId,
                        initialRequestId: `peer:${ctx.durableKey}`,
                    };
                },
                admitInitialInput: async () => {
                    throw new Error("pause before Commit 2");
                },
            }),
            /pause before Commit 2/,
        );

        await fixture.app.spend.recordModelUsage(
            spendGuardSessionId as unknown as ConversationId,
            `peer:${peerSpendGuard.link.linkId}`,
            fakeUsageMessage(2.5, fixture.clock.now()),
        );
        let spendGuardInputCalls = 0;

        await assertPeerError(
            fixture.admission.admitStart(peerSpendGuard.caller(), spendGuardReq, {
                createSession: async () => ({ sessionId: 999, initialRequestId: "unused" }),
                admitInitialInput: async () => {
                    spendGuardInputCalls += 1;

                    return { op: "start", sessionId: spendGuardSessionId, submissionId: "bad" };
                },
            }),
            "SPEND_LIMIT_EXCEEDED",
            409,
        );
        assert.equal(spendGuardInputCalls, 0);
        assert.equal((await fixture.admission.listPendingReceipts()).length, 0);
        assert.deepEqual(
            (await fixture.admission.getLinkAccounting(peerSpendGuard.link.linkId))
                .activeSessionIds,
            [],
        );

        // 5c. Revocation BEFORE Commit 2 on a fresh peer: retry refuses with 401 INVALID_SIGNATURE,
        //     never executes admitInitialInput, and retires the unusable pending receipt cleanly!
        //     And if a submission WAS already committed before revocation, retry repairs to
        //     "completed" while still refusing to reveal to the revoked caller!
        const peerRevoke = fixture.pairIncoming(driveCeiling, "Laptop Revoke");
        const revokeKey = makeOpKey("pending-revoke", t0 + 40);
        const revokeReq: PeerStartRequest = {
            op: "start",
            operationKey: revokeKey,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "revoked before commit 2",
                worktree: false,
            },
        };

        await assert.rejects(
            fixture.admission.admitStart(peerRevoke.caller(), revokeReq, {
                createSession: async (tx, ctx) => ({
                    sessionId: await fixture.createPeerSessionInTx(tx, ctx, "Revoke Target"),
                    initialRequestId: `peer:${ctx.durableKey}`,
                }),
                admitInitialInput: async () => {
                    throw new Error("crash before Commit 2");
                },
            }),
            /crash before Commit 2/,
        );

        // Also stage a second pending start whose submission IS committed before revocation.
        const revokeRepairKey = makeOpKey("pending-revoke-repair", t0 + 41);
        const revokeRepairReq: PeerStartRequest = {
            op: "start",
            operationKey: revokeRepairKey,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "committed then revoked",
                worktree: false,
            },
        };
        let revokeRepairSessionId = -1;
        let revokeRepairRequestId = "";

        await assert.rejects(
            fixture.admission.admitStart(peerRevoke.caller(), revokeRepairReq, {
                createSession: async (tx, ctx) => {
                    revokeRepairSessionId = await fixture.createPeerSessionInTx(
                        tx,
                        ctx,
                        "Revoke Repair",
                    );
                    revokeRepairRequestId = `peer:${ctx.durableKey}`;

                    return {
                        sessionId: revokeRepairSessionId,
                        initialRequestId: revokeRepairRequestId,
                    };
                },
                admitInitialInput: async () => {
                    throw new Error("crash before Commit 2");
                },
            }),
            /crash before Commit 2/,
        );

        const revokeRepairConv = await fixture.app.conversation(
            revokeRepairSessionId as unknown as ConversationId,
        );

        await revokeRepairConv.submit(
            {
                type: "write",
                requestId: revokeRepairRequestId,
                entry: { kind: "peer.pre-revoke", data: { ok: true } },
            },
            context,
        );

        fixture.app.peerService()!.revokeIncomingLink(peerRevoke.link.linkId);
        let revokeInputCalled = 0;

        await assertPeerError(
            fixture.admission.admitStart(peerRevoke.caller(), revokeReq, {
                createSession: async () => ({ sessionId: 999, initialRequestId: "unused" }),
                admitInitialInput: async () => {
                    revokeInputCalled += 1;

                    return { op: "start", sessionId: 999, submissionId: "bad" };
                },
            }),
            "INVALID_SIGNATURE",
            401,
        );
        await assertPeerError(
            fixture.admission.admitStart(peerRevoke.caller(), revokeRepairReq, {
                createSession: async () => ({ sessionId: 999, initialRequestId: "unused" }),
                admitInitialInput: async () => {
                    revokeInputCalled += 1;

                    return { op: "start", sessionId: revokeRepairSessionId, submissionId: "bad" };
                },
            }),
            "INVALID_SIGNATURE",
            401,
        );
        assert.equal(revokeInputCalled, 0);
        assert.equal((await fixture.admission.listPendingReceipts()).length, 0);

        // Verify the uncommitted pending start was retired to "cancelled" and its slot freed,
        // while the already-committed one was repaired to "completed" (never repeated).
        const afterRevokeDoc = await fixture.app.harness.snapshot(PeerAdmissionDoc, context);
        const revokeLinkDoc = afterRevokeDoc!.links[peerRevoke.link.linkId]!;
        const revokeDurable = derivePeerOperationKey(
            peerRevoke.identity.id,
            peerRevoke.link.linkId,
            revokeKey,
        );
        const revokeRepairDurable = derivePeerOperationKey(
            peerRevoke.identity.id,
            peerRevoke.link.linkId,
            revokeRepairKey,
        );

        assert.equal(revokeLinkDoc.receipts[revokeDurable]!.status, "cancelled");
        assert.equal(revokeLinkDoc.receipts[revokeRepairDurable]!.status, "completed");
        assert.equal(
            revokeLinkDoc.receipts[revokeRepairDurable]!.result?.sessionId,
            revokeRepairSessionId,
        );

        // 6. Concurrent admitStart serializes cleanly on Pi Durable's transaction line:
        //    createSession runs ONCE, admitInitialInput runs ONCE, all callers get identical result!
        const peerConc = fixture.pairIncoming(driveCeiling, "Laptop Concurrent");
        const concKey = makeOpKey("concurrent-two-tx", t0 + 50);
        const concReq: PeerStartRequest = {
            op: "start",
            operationKey: concKey,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "concurrent start",
                worktree: false,
            },
        };
        let concCreateCalls = 0;
        let concInputCalls = 0;
        const concOutcomes = await Promise.all(
            Array.from({ length: 4 }, () =>
                fixture.admission.admitStart(peerConc.caller(), concReq, {
                    createSession: async (tx, ctx) => {
                        concCreateCalls += 1;
                        const sessionId = await fixture.createPeerSessionInTx(tx, ctx, "Conc");

                        return { sessionId, initialRequestId: `peer:${ctx.durableKey}` };
                    },
                    admitInitialInput: async (_tx, ctx) => {
                        concInputCalls += 1;

                        return {
                            op: "start",
                            sessionId: ctx.sessionId,
                            submissionId: "sub-conc-1",
                        };
                    },
                }),
            ),
        );

        assert.equal(concCreateCalls, 1);
        assert.equal(concInputCalls, 1);

        const concSessionId = concOutcomes[0]!.result.sessionId;

        for (const outcome of concOutcomes) {
            assert.deepEqual(outcome.result, {
                op: "start",
                sessionId: concSessionId,
                submissionId: "sub-conc-1",
            });
        }

        await fixture.close();
    });

    test("optional null execution limits, explicit small/zero caps, watch denial, and legacy cap preservation + receiver-owned removal", async () => {
        const fixture = await createAdmissionFixture("optional-limits-regression", {
            startMs: 1_700_060_000_000,
        });
        const t0 = fixture.clock.now();

        // 1. Default new execution link (drive) has null limits -> allows 5th concurrent AND 21st start in an hour!
        const defaultDrive = ceilingFromPreset("drive", {
            folders: ["Project A"],
            models: [ALLOWED_MODEL],
        });

        assert.equal(defaultDrive.maxRunningSessions, null);
        assert.equal(defaultDrive.maxStartsPerHour, null);
        assert.equal(defaultDrive.maxMessagesPerHour, null);

        const defaultPeer = fixture.pairIncoming(defaultDrive, "Laptop Unlimited");
        const startedIds: number[] = [];

        for (let i = 1; i <= 21; i += 1) {
            const outcome = await fixture.admission.admit(
                defaultPeer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey(
                        `default-null-start-${String(i).padStart(2, "0")}`,
                        t0 + i,
                    ),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: `start #${i}`,
                        worktree: false,
                    },
                },
                async (tx, ctx) => ({
                    op: "start",
                    sessionId: await fixture.createPeerSessionInTx(tx, ctx, `Null #${i}`),
                }),
            );

            startedIds.push(outcome.result.sessionId);
        }

        assert.equal(startedIds.length, 21);

        const defaultAcct = await fixture.admission.getLinkAccounting(defaultPeer.link.linkId);

        assert.equal(defaultAcct.recentStartsInHour, 21);
        assert.ok(defaultAcct.activeSessionIds.length >= 5);

        // 2. Explicit small limits (maxRunningSessions: 2, maxStartsPerHour: 2) AND explicit zero (0) remain strictly binding!
        const smallPeer = fixture.pairIncoming(
            ceilingFromPreset("orchestrate", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxRunningSessions: 2,
                maxStartsPerHour: 2,
                maxMessagesPerHour: 2,
            }),
            "Laptop SmallCap",
        );

        for (let i = 1; i <= 2; i += 1) {
            await fixture.admission.admit(
                smallPeer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey(`small-cap-start-${i}`, t0 + 100 + i),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: `small #${i}`,
                        worktree: false,
                    },
                },
                async (tx, ctx) => ({
                    op: "start",
                    sessionId: await fixture.createPeerSessionInTx(tx, ctx, `Small #${i}`),
                }),
            );
        }

        await assertPeerError(
            fixture.admission.admit(
                smallPeer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey("small-cap-start-3", t0 + 103),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "small #3",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 999 }),
            ),
            "RATE_LIMITED",
            429,
        );

        // Explicit zero caps strictly refuse even the 1st start!
        const zeroStartsPeer = fixture.pairIncoming(
            ceilingFromPreset("orchestrate", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxRunningSessions: null,
                maxStartsPerHour: 0,
                maxMessagesPerHour: null,
            }),
            "Laptop ZeroStarts",
        );

        await assertPeerError(
            fixture.admission.admit(
                zeroStartsPeer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey("zero-starts-1", t0 + 200),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "blocked by 0 starts/hr",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 999 }),
            ),
            "RATE_LIMITED",
            429,
        );

        const zeroRunningPeer = fixture.pairIncoming(
            ceilingFromPreset("orchestrate", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxRunningSessions: 0,
                maxStartsPerHour: null,
                maxMessagesPerHour: null,
            }),
            "Laptop ZeroRunning",
        );

        await assertPeerError(
            fixture.admission.admit(
                zeroRunningPeer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey("zero-running-1", t0 + 201),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "blocked by 0 running",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 999 }),
            ),
            "RUNNING_SESSION_LIMIT",
            429,
        );

        // Watch view-only links continue to deny starts with 403 SCOPE_FORBIDDEN.
        const watchPeer = fixture.pairIncoming(ceilingFromPreset("watch"), "Laptop Watch");

        await assertPeerError(
            fixture.admission.admit(
                watchPeer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey("watch-start-denied", t0 + 202),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "watch denied",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 999 }),
            ),
            "SCOPE_FORBIDDEN",
            403,
        );

        // 3. Legacy agreement preservation (4 / 20 / 120) across reopen + receiver-owned cap removal!
        const legacyPeer = fixture.pairIncoming(
            ceilingFromPreset("drive", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxRunningSessions: 4,
                maxStartsPerHour: 20,
                maxMessagesPerHour: 120,
            }),
            "Laptop Legacy4",
        );

        // Reopen app to verify legacy 4/20/120 caps are preserved verbatim on disk (never silently raised!).
        await fixture.reopen();

        const loadedLegacy = fixture.app.peerService()!.getIncomingLink(legacyPeer.link.linkId)!;

        assert.equal(loadedLegacy.ceiling.maxRunningSessions, 4);
        assert.equal(loadedLegacy.ceiling.maxStartsPerHour, 20);
        assert.equal(loadedLegacy.ceiling.maxMessagesPerHour, 120);

        for (let i = 1; i <= 4; i += 1) {
            await fixture.admission.admit(
                legacyPeer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey(`legacy-concurrent-${i}`, t0 + 300 + i),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: `legacy busy #${i}`,
                        worktree: false,
                    },
                },
                async (tx, ctx) => ({
                    op: "start",
                    sessionId: await fixture.createPeerSessionInTx(tx, ctx, `Legacy #${i}`),
                }),
            );
        }

        // 5th concurrent is refused until B's owner explicitly acts!
        await assertPeerError(
            fixture.admission.admit(
                legacyPeer.caller(),
                {
                    op: "start",
                    operationKey: makeOpKey("legacy-concurrent-5-refused", t0 + 305),
                    payload: {
                        folder: "Project A",
                        model: ALLOWED_MODEL,
                        message: "legacy 5th refused",
                        worktree: false,
                    },
                },
                async () => ({ op: "start", sessionId: 999 }),
            ),
            "RUNNING_SESSION_LIMIT",
            429,
        );

        // Receiver-owned limit editor rejects permission keys and watch execution limits!
        await assertPeerError(
            fixture.app.updateIncomingPeerLinkLimits(legacyPeer.link.linkId, {
                maxRunningSessions: null,
                allowWorktree: true,
            }),
            "INVALID_INPUT",
            400,
        );
        await assertPeerError(
            fixture.app.updateIncomingPeerLinkLimits(watchPeer.link.linkId, {
                maxRunningSessions: null,
            }),
            "INVALID_INPUT",
            400,
        );

        // B's owner explicitly clears the saved numeric caps.
        const updatedResult = await fixture.app.updateIncomingPeerLinkLimits(
            legacyPeer.link.linkId,
            {
                maxRunningSessions: null,
                maxStartsPerHour: null,
                maxMessagesPerHour: null,
            },
        );

        assert.equal(updatedResult.cleanupComplete, true);
        assert.equal(updatedResult.link.ceiling.maxRunningSessions, null);
        assert.equal(updatedResult.link.ceiling.maxStartsPerHour, null);
        assert.equal(updatedResult.link.ceiling.maxMessagesPerHour, null);
        assert.deepEqual(updatedResult.link.ceiling.scopes, loadedLegacy.ceiling.scopes);
        assert.equal(updatedResult.link.ceiling.reach, loadedLegacy.ceiling.reach);
        assert.deepEqual(updatedResult.link.ceiling.folders, loadedLegacy.ceiling.folders);
        assert.deepEqual(updatedResult.link.ceiling.models, loadedLegacy.ceiling.models);
        assert.equal(updatedResult.link.ceiling.allowAgents, loadedLegacy.ceiling.allowAgents);

        // 5th concurrent now succeeds cleanly!
        const fifthOutcome = await fixture.admission.admit(
            legacyPeer.caller(),
            {
                op: "start",
                operationKey: makeOpKey("legacy-concurrent-5-allowed", t0 + 306),
                payload: {
                    folder: "Project A",
                    model: ALLOWED_MODEL,
                    message: "legacy 5th allowed after owner cleared caps",
                    worktree: false,
                },
            },
            async (tx, ctx) => ({
                op: "start",
                sessionId: await fixture.createPeerSessionInTx(tx, ctx, "Legacy #5"),
            }),
        );

        assert.equal(fifthOutcome.status, "executed");
        assert.ok(fifthOutcome.result.sessionId > 0);

        await fixture.close();
    });

    test("general receipt retention crosses default 512 cap with bounded storage, replay before/after restart, evicted-key expiry, and conflict rejection", async () => {
        const fixture = await createAdmissionFixture("cross-default-512-receipts");
        const peer = fixture.pairIncoming(
            ceilingFromPreset("drive", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxRunningSessions: null,
                maxStartsPerHour: null,
                maxMessagesPerHour: null,
            }),
        );
        const s1 = await fixture.createOrdinarySession({ title: "Long Running Work" });
        const t0 = fixture.clock.now();
        const totalOps = DEFAULT_MAX_RECEIPTS_PER_LINK + 8;
        const keys: string[] = [];
        let executions = 0;

        for (let i = 0; i < totalOps; i += 1) {
            const ts = t0 + i;

            fixture.clock.set(ts);

            const key = makeOpKey(`cross-512-${i}`, ts);

            keys.push(key);

            const archived = i % 2 === 0;
            const out = await fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: key,
                    payload: { archived },
                },
                async () => {
                    executions += 1;

                    return { op: "archive", sessionId: s1, archived, repeating: 0 };
                },
            );

            assert.equal(out.status, "executed");
        }

        assert.equal(executions, totalOps);

        const acct = await fixture.admission.getLinkAccounting(peer.link.linkId);

        assert.equal(acct.receiptsCount, DEFAULT_MAX_RECEIPTS_PER_LINK);
        assert.equal(acct.minIssuedAtMs, t0 + 8);
        assert.equal(acct.accounting.archivesTotal, totalOps);

        // Retained recent keys (both oldest surviving #8 and newest #totalOps-1) replay without re-executing.
        const oldestRetainedIdx = 8;
        const newestIdx = totalOps - 1;
        const replayOldestRetained = await fixture.admission.admit(
            peer.caller(),
            {
                op: "archive",
                sessionId: s1,
                operationKey: keys[oldestRetainedIdx]!,
                payload: { archived: oldestRetainedIdx % 2 === 0 },
            },
            async () => {
                executions += 1;

                return { op: "archive", sessionId: s1, archived: false, repeating: 99 };
            },
        );
        const replayNewest = await fixture.admission.admit(
            peer.caller(),
            {
                op: "archive",
                sessionId: s1,
                operationKey: keys[newestIdx]!,
                payload: { archived: newestIdx % 2 === 0 },
            },
            async () => {
                executions += 1;

                return { op: "archive", sessionId: s1, archived: false, repeating: 99 };
            },
        );

        assert.equal(replayOldestRetained.status, "replayed");
        assert.equal(replayNewest.status, "replayed");
        assert.equal(executions, totalOps);

        // Conflicting payload on retained recent key still fails closed with 409 OPERATION_KEY_CONFLICT.
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: keys[newestIdx]!,
                    payload: { archived: newestIdx % 2 !== 0 },
                },
                async () => {
                    executions += 1;

                    return { op: "archive", sessionId: s1, archived: true, repeating: 0 };
                },
            ),
            "OPERATION_KEY_CONFLICT",
            409,
        );

        // Evicted older keys (#0 and #7) fail closed with 409 OPERATION_KEY_EXPIRED across all ops
        // and NEVER re-execute duplicate work.
        for (const evictedIdx of [0, 7]) {
            await assertPeerError(
                fixture.admission.admit(
                    peer.caller(),
                    {
                        op: "archive",
                        sessionId: s1,
                        operationKey: keys[evictedIdx]!,
                        payload: { archived: evictedIdx % 2 === 0 },
                    },
                    async () => {
                        executions += 1;

                        return { op: "archive", sessionId: s1, archived: true, repeating: 0 };
                    },
                ),
                "OPERATION_KEY_EXPIRED",
                409,
            );
            await assertPeerError(
                fixture.admission.admit(
                    peer.caller(),
                    {
                        op: "stop",
                        sessionId: s1,
                        operationKey: keys[evictedIdx]!,
                        payload: {},
                    },
                    async () => {
                        executions += 1;

                        return { op: "stop", sessionId: s1, stopped: true, withdrawn: 0 };
                    },
                ),
                "OPERATION_KEY_EXPIRED",
                409,
            );
        }

        assert.equal(executions, totalOps);

        // Real restart/reopen: retained recent receipt still replays, evicted keys stay retired.
        await fixture.reopen();

        const replayAfterReopen = await fixture.admission.admit(
            peer.caller(),
            {
                op: "archive",
                sessionId: s1,
                operationKey: keys[newestIdx]!,
                payload: { archived: newestIdx % 2 === 0 },
            },
            async () => {
                executions += 1;

                return { op: "archive", sessionId: s1, archived: false, repeating: 99 };
            },
        );

        assert.equal(replayAfterReopen.status, "replayed");

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: keys[0]!,
                    payload: { archived: true },
                },
                async () => {
                    executions += 1;

                    return { op: "archive", sessionId: s1, archived: true, repeating: 0 };
                },
            ),
            "OPERATION_KEY_EXPIRED",
            409,
        );
        assert.equal(executions, totalOps);
        await fixture.close();
    });

    test("pending receipts are never evicted or retired by minIssuedAtMs, saturation fails closed, and stop stays available across churn", async () => {
        const fixture = await createAdmissionFixture("pending-and-stop-eviction-safety", {
            admission: {
                maxReceiptsPerLink: 3,
                maxStopReceiptsPerLink: 2,
            },
        });
        const peer = fixture.pairIncoming(
            ceilingFromPreset("drive", {
                folders: ["Project A"],
                models: [ALLOWED_MODEL],
                maxRunningSessions: null,
                maxStartsPerHour: null,
                maxMessagesPerHour: null,
            }),
        );
        const s1 = await fixture.createOrdinarySession({ title: "Busy Target" });
        const t0 = fixture.clock.now();

        // 1. Record a settled recent stop at t0 (in dedicated stopReceipts bucket).
        const recentStopKey = makeOpKey("recent-stop", t0);
        let recentStopRuns = 0;
        const recentStop = await fixture.admission.admit(
            peer.caller(),
            { op: "stop", sessionId: s1, operationKey: recentStopKey, payload: {} },
            async () => {
                recentStopRuns += 1;

                return { op: "stop", sessionId: s1, stopped: true, withdrawn: 1 };
            },
        );

        assert.equal(recentStop.status, "executed");

        // 2. Churn general receipts past maxReceiptsPerLink (3): t0+1, t0+2, t0+3, t0+4.
        //    t0+4 evicts t0+1 and advances minIssuedAtMs to t0+2.
        const gen1Key = makeOpKey("gen-churn-1", t0 + 1);

        for (let offset = 1; offset <= 4; offset += 1) {
            fixture.clock.set(t0 + offset);
            const res = await fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey:
                        offset === 1 ? gen1Key : makeOpKey(`gen-churn-${offset}`, t0 + offset),
                    payload: { archived: offset % 2 === 0 },
                },
                async () => ({
                    op: "archive",
                    sessionId: s1,
                    archived: offset % 2 === 0,
                    repeating: 0,
                }),
            );

            assert.equal(res.status, "executed");
        }

        const afterChurnAcct = await fixture.admission.getLinkAccounting(peer.link.linkId);

        assert.equal(afterChurnAcct.receiptsCount, 3);
        assert.equal(afterChurnAcct.stopReceiptsCount, 1);
        assert.equal(afterChurnAcct.minIssuedAtMs, t0 + 2);

        // Evicted general key t0+1 fails closed across all ops (including stop).
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                { op: "stop", sessionId: s1, operationKey: gen1Key, payload: {} },
                async () => ({ op: "stop", sessionId: s1, stopped: false, withdrawn: 0 }),
            ),
            "OPERATION_KEY_EXPIRED",
            409,
        );

        // Recent retained stop at t0 STILL replays cleanly (not stripped by general churn) and conflicts on mismatch.
        const replayedRecentStop = await fixture.admission.admit(
            peer.caller(),
            { op: "stop", sessionId: s1, operationKey: recentStopKey, payload: {} },
            async () => {
                recentStopRuns += 1;

                return { op: "stop", sessionId: s1, stopped: false, withdrawn: 99 };
            },
        );

        assert.equal(replayedRecentStop.status, "replayed");
        assert.deepEqual(replayedRecentStop.result, recentStop.result);
        assert.equal(recentStopRuns, 1);

        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: recentStopKey,
                    payload: { archived: true },
                },
                async () => ({ op: "archive", sessionId: s1, archived: true, repeating: 0 }),
            ),
            "OPERATION_KEY_CONFLICT",
            409,
        );

        // 3. Create an unfinished Commit 1 pending start at t0+5, then fill the remaining 2 general slots
        //    at t0+6 and t0+7 so pending start t0+5 is the oldest entry in `receipts`.
        fixture.clock.set(t0 + 5);
        const pendingStartKey = makeOpKey("pending-start-protected", t0 + 5);
        const pendingStartReq: PeerStartRequest = {
            op: "start",
            operationKey: pendingStartKey,
            payload: {
                folder: "Project A",
                model: ALLOWED_MODEL,
                message: "finish Commit 2 after crash",
                worktree: false,
            },
        };
        let pendingSessionId = -1;

        await assert.rejects(
            fixture.admission.admitStart(peer.caller(), pendingStartReq, {
                createSession: async (tx, ctx) => {
                    pendingSessionId = await fixture.createPeerSessionInTx(
                        tx,
                        ctx,
                        "Pending Start Protected",
                    );

                    return {
                        sessionId: pendingSessionId,
                        initialRequestId: `peer:${ctx.durableKey}`,
                    };
                },
                admitInitialInput: async () => {
                    throw new Error("simulated crash before Commit 2");
                },
            }),
            /simulated crash before Commit 2/,
        );

        // Two newer settled mutations at t0+6 and t0+7 cleanly evict older settled keys (t0+2, t0+3, t0+4)
        // WITHOUT retiring pending start at t0+5 (minIssuedAtMs reaches t0+5 <= pendingStart.issuedAtMs!).
        for (const offset of [6, 7]) {
            fixture.clock.set(t0 + offset);
            const res = await fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: makeOpKey(`after-pending-${offset}`, t0 + offset),
                    payload: { archived: offset === 6 },
                },
                async () => ({
                    op: "archive",
                    sessionId: s1,
                    archived: offset === 6,
                    repeating: 0,
                }),
            );

            assert.equal(res.status, "executed");
        }

        const blockedAcct = await fixture.admission.getLinkAccounting(peer.link.linkId);

        assert.equal(blockedAcct.receiptsCount, 3);
        assert.equal(blockedAcct.pendingCount, 1);
        assert.equal(blockedAcct.minIssuedAtMs, t0 + 5);

        // Next general mutation at t0+8 MUST fail closed with 503 RECEIPT_CAPACITY because the only
        // settled entries (t0+6, t0+7) are newer than pending start t0+5; evicting them would retire t0+5!
        fixture.clock.set(t0 + 8);
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: makeOpKey("blocked-by-pending-start", t0 + 8),
                    payload: { archived: true },
                },
                async () => ({ op: "archive", sessionId: s1, archived: true, repeating: 0 }),
            ),
            "RECEIPT_CAPACITY",
            503,
        );

        // While general receipts is blocked by pending start, Stop STILL succeeds via stopReceipts!
        const stopWhileBlocked1 = await fixture.admission.admit(
            peer.caller(),
            {
                op: "stop",
                sessionId: s1,
                operationKey: makeOpKey("stop-busy-1", t0 + 8),
                payload: {},
            },
            async () => ({ op: "stop", sessionId: s1, stopped: true, withdrawn: 0 }),
        );

        assert.equal(stopWhileBlocked1.status, "executed");

        // Second stop at t0+9 evicts older stop t0 (< pendingStart t0+5) cleanly without retiring t0+5!
        fixture.clock.set(t0 + 9);
        const stopWhileBlocked2 = await fixture.admission.admit(
            peer.caller(),
            {
                op: "stop",
                sessionId: s1,
                operationKey: makeOpKey("stop-busy-2", t0 + 9),
                payload: {},
            },
            async () => ({ op: "stop", sessionId: s1, stopped: true, withdrawn: 0 }),
        );

        assert.equal(stopWhileBlocked2.status, "executed");

        // Now stopReceipts holds { t0+8, t0+9 } — both > pendingStart t0+5 — so a 3rd stop at t0+10
        // MUST fail closed rather than advancing minIssuedAtMs past pending start t0+5!
        fixture.clock.set(t0 + 10);
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "stop",
                    sessionId: s1,
                    operationKey: makeOpKey("stop-blocked-by-pending-start", t0 + 10),
                    payload: {},
                },
                async () => ({ op: "stop", sessionId: s1, stopped: true, withdrawn: 0 }),
            ),
            "RECEIPT_CAPACITY",
            503,
        );

        // Reopen and recover the pending start: MUST complete cleanly because it was never evicted or retired!
        await fixture.reopen();

        const recoveredStart = await fixture.admission.admitStart(peer.caller(), pendingStartReq, {
            createSession: async () => {
                throw new Error("createSession must not rerun during recovery");
            },
            admitInitialInput: async (tx, ctx) => {
                const subId = await ctx.conversation.admit(tx, {
                    type: "write",
                    requestId: ctx.initialRequestId,
                    entry: {
                        kind: "peer.recovered-start",
                        data: { recovered: true },
                    },
                });

                return {
                    op: "start",
                    sessionId: ctx.sessionId,
                    submissionId: String(subId),
                };
            },
        });

        assert.equal(recoveredStart.status, "recovered");
        assert.equal(recoveredStart.result.sessionId, pendingSessionId);

        // Once pending start has settled, general admission at t0+10 cleanly evicts t0+5 and succeeds!
        const unblockedGeneral = await fixture.admission.admit(
            peer.caller(),
            {
                op: "archive",
                sessionId: s1,
                operationKey: makeOpKey("unblocked-after-recovery", t0 + 10),
                payload: { archived: true },
            },
            async () => ({ op: "archive", sessionId: s1, archived: true, repeating: 0 }),
        );

        assert.equal(unblockedGeneral.status, "executed");
        assert.equal(
            (await fixture.admission.getLinkAccounting(peer.link.linkId)).minIssuedAtMs,
            t0 + 6,
        );

        // 4. Live pending STOP in stopReceipts blocks general eviction from advancing minIssuedAtMs past it!
        fixture.clock.set(t0 + 20);
        const pendingStopKey = makeOpKey("pending-stop-protected", t0 + 20);
        const pendingStopReq = {
            op: "stop" as const,
            sessionId: s1,
            operationKey: pendingStopKey,
            payload: {},
        };
        const pendingStopDurableKey = derivePeerOperationKey(
            peer.link.peerId,
            peer.link.linkId,
            pendingStopKey,
        );
        const pendingStopIntentHash = hashPeerMutationIntent(pendingStopReq, "person");

        // Stage a crash-interrupted pending stop (Commit 1 committed, Phase 2 abort not yet settled).
        await fixture.app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerAdmissionDoc);
            const ls = doc.links[peer.link.linkId]!;

            ls.stopReceipts[pendingStopDurableKey] = {
                op: "stop",
                role: "person",
                targetSessionId: s1,
                issuedAtMs: t0 + 20,
                acceptedAtMs: t0 + 20,
                intentHash: pendingStopIntentHash,
                status: "pending",
                pending: {
                    op: "stop",
                    sessionId: s1,
                    targetRunTaskId: 777777,
                    targetQueuedIds: [],
                    withdrawn: 0,
                    callerPeerId: peer.link.peerId,
                    role: "person",
                },
            };
        }, context);

        // Fill general receipts with 3 settled entries strictly AFTER pendingStop (t0+21, t0+22, t0+23).
        for (const offset of [21, 22, 23]) {
            fixture.clock.set(t0 + offset);
            const res = await fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: makeOpKey(`after-pending-stop-${offset}`, t0 + offset),
                    payload: { archived: offset % 2 === 0 },
                },
                async () => ({
                    op: "archive",
                    sessionId: s1,
                    archived: offset % 2 === 0,
                    repeating: 0,
                }),
            );

            assert.equal(res.status, "executed");
        }

        // Next general mutation at t0+24 MUST fail closed with 503 RECEIPT_CAPACITY rather than
        // advancing minIssuedAtMs past pendingStop t0+20!
        fixture.clock.set(t0 + 24);
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: makeOpKey("blocked-by-pending-stop", t0 + 24),
                    payload: { archived: true },
                },
                async () => ({ op: "archive", sessionId: s1, archived: true, repeating: 0 }),
            ),
            "RECEIPT_CAPACITY",
            503,
        );

        // Pending stop recovers cleanly!
        const recoveredStop = await fixture.admission.admitStop(
            peer.caller(),
            { op: "stop", sessionId: s1, operationKey: pendingStopKey, payload: {} },
            {
                captureAndWithdraw: async () => {
                    throw new Error("captureAndWithdraw must not rerun during recovery");
                },
                abortCapturedTask: async () => {},
            },
        );

        assert.equal(recoveredStop.status, "recovered");

        // 5. All-pending general saturation fails closed for general mutations while Stop still works.
        await fixture.reopen({ maxReceiptsPerLink: 2, maxStopReceiptsPerLink: 2 });
        fixture.clock.set(t0 + 40);

        for (const idx of [1, 2]) {
            const ts = t0 + 40 + idx;

            fixture.clock.set(ts);
            await assert.rejects(
                fixture.admission.admitStart(
                    peer.caller(),
                    {
                        op: "start",
                        operationKey: makeOpKey(`all-pending-${idx}`, ts),
                        payload: {
                            folder: "Project A",
                            model: ALLOWED_MODEL,
                            message: `pending #${idx}`,
                            worktree: false,
                        },
                    },
                    {
                        createSession: async (tx, ctx) => ({
                            sessionId: await fixture.createPeerSessionInTx(
                                tx,
                                ctx,
                                `All Pending ${idx}`,
                            ),
                            initialRequestId: `peer:${ctx.durableKey}`,
                        }),
                        admitInitialInput: async () => {
                            throw new Error("leave pending");
                        },
                    },
                ),
                /leave pending/,
            );
        }

        fixture.clock.set(t0 + 50);
        await assertPeerError(
            fixture.admission.admit(
                peer.caller(),
                {
                    op: "archive",
                    sessionId: s1,
                    operationKey: makeOpKey("all-pending-blocked", t0 + 50),
                    payload: { archived: true },
                },
                async () => ({ op: "archive", sessionId: s1, archived: true, repeating: 0 }),
            ),
            "RECEIPT_CAPACITY",
            503,
        );

        // Stop still works via dedicated stopReceipts even when general receipts are 100% pending!
        const stopWhileAllPending = await fixture.admission.admit(
            peer.caller(),
            {
                op: "stop",
                sessionId: s1,
                operationKey: makeOpKey("stop-under-all-pending", t0 + 50),
                payload: {},
            },
            async () => ({ op: "stop", sessionId: s1, stopped: true, withdrawn: 0 }),
        );

        assert.equal(stopWhileAllPending.status, "executed");
        await fixture.close();
    });
});
