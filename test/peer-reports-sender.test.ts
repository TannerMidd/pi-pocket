/**
 * Isolated security and delivery tests for `PeerReportSender` and `createAppReportSourceAdapter`
 * (`src/server/peers/reports-sender.ts`).
 *
 * Covers:
 * 1. Default-off posture: zero disk files created before opt-in and never creates outgoing links.
 * 2. Endpoint validation & pinned Ed25519 receiver identity verification BEFORE sharing metadata.
 * 3. Real source event emission & filtering (same-link peerOrigin only, transitions, stopBy).
 * 4. Bounded FIFO queue, eviction, exponential backoff retries with stable reportId & fresh nonce,
 *    maxAttempts cutoff, and fail-closed refusal of tampered/instruction-like acks.
 * 5. Immediate fail-closed lifecycle enforcement (narrow, revoke, expire, disable, opt-out) and
 *    restart re-verification with monotonic persisted sequence numbers.
 * 6. Fail-closed `reports-config.json` storage verification and `createAppReportSourceAdapter`.
 */
import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { PocketApp } from "../src/server/app.ts";
import type { PeerCeiling } from "../src/server/peers/descriptor.ts";
import {
    ceilingFromPreset,
    parseUntrustedDescriptor,
    pinPeerDescriptor,
} from "../src/server/peers/descriptor.ts";
import { peerPrincipalId, type PeerSessionSubject } from "../src/server/peers/fence.ts";
import { generateEphemeralPeerIdentity } from "../src/server/peers/identity.ts";
import {
    IDLE_LINK_EXPIRY_MS,
    MAX_RUNNING_SESSIONS_LIMIT,
    PEER_REPORTS_CONFIG_FILE,
    PEER_STORAGE_DIR,
    PeerProtocolError,
} from "../src/server/peers/limits.ts";
import type { StoredIncomingLink } from "../src/server/peers/links.ts";
import { parsePairingString } from "../src/server/peers/pairing.ts";
import {
    encodePeerReportAck,
    parsePeerReportPayload,
    type PeerReportAckDisposition,
    type PeerReportWirePayload,
} from "../src/server/peers/reports-codec.ts";
import {
    createAppReportSourceAdapter,
    type PeerReportDeliveryEvent,
    PeerReportSender,
    type PeerReportSourceAdapter,
    type PeerReportSourceEvent,
} from "../src/server/peers/reports-sender.ts";
import {
    type PeerLifecycleEvent,
    PeerService,
    type PeerServiceTimer,
} from "../src/server/peers/service.ts";
import type {
    PeerTransport,
    PeerTransportRequest,
    PeerTransportResponse,
} from "../src/server/peers/transport.ts";
import { PEER_REQUEST_HEADER, PEER_RESPONSE_HEADER } from "../src/server/peers/wire.ts";

const tempDirs: string[] = [];

after(() => {
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));

    tempDirs.push(dir);

    return dir;
}

interface FakeClockWithTimers {
    now(): number;
    advance(ms: number): void;
    readonly timers: PeerServiceTimer;
    pendingTimerCount(): number;
}

function createFakeClockWithTimers(
    initialMs = Date.UTC(2026, 7, 1, 12, 0, 0),
): FakeClockWithTimers {
    let current = initialMs;
    let nextId = 1;
    const scheduled = new Map<number, { readonly dueAt: number; readonly fn: () => void }>();

    const fireDue = (): void => {
        for (;;) {
            let earliestId: number | undefined;
            let earliestDue = Number.POSITIVE_INFINITY;

            for (const [id, entry] of scheduled) {
                if (entry.dueAt <= current && entry.dueAt < earliestDue) {
                    earliestDue = entry.dueAt;
                    earliestId = id;
                }
            }

            if (earliestId === undefined) {
                break;
            }

            const entry = scheduled.get(earliestId)!;

            scheduled.delete(earliestId);
            entry.fn();
        }
    };

    return {
        now: () => current,
        advance(ms: number) {
            assert.ok(ms >= 0, "fake clock advance must be non-negative");

            const target = current + ms;

            for (;;) {
                let nextDue = Number.POSITIVE_INFINITY;

                for (const entry of scheduled.values()) {
                    if (entry.dueAt < nextDue) {
                        nextDue = entry.dueAt;
                    }
                }

                if (nextDue <= target) {
                    current = Math.max(current, nextDue);
                    fireDue();
                } else {
                    current = target;
                    break;
                }
            }
        },
        timers: {
            setTimeout(fn: () => void, ms: number) {
                const id = nextId++;

                scheduled.set(id, { dueAt: current + Math.max(0, ms), fn });

                return id;
            },
            clearTimeout(handle: unknown) {
                if (typeof handle === "number") {
                    scheduled.delete(handle);
                }
            },
        },
        pendingTimerCount: () => scheduled.size,
    };
}

interface FakeSourceController {
    readonly adapter: PeerReportSourceAdapter;
    emit(event: PeerReportSourceEvent): void;
    setEligible(sessionId: number, linkId: string, eligible: boolean): void;
    setActiveRuns(linkId: string, count: number): void;
    listenerCount(): number;
}

function createFakeSource(): FakeSourceController {
    const listeners = new Set<(event: PeerReportSourceEvent) => void>();
    const ineligible = new Set<string>();
    const activeRuns = new Map<string, number>();

    return {
        adapter: {
            observe(listener) {
                listeners.add(listener);

                return () => {
                    listeners.delete(listener);
                };
            },
            isSessionEligibleForLink(sessionId, linkId) {
                return !ineligible.has(`${linkId}:${sessionId}`);
            },
            countActiveEligibleRuns(linkId) {
                return activeRuns.get(linkId) ?? 0;
            },
        },
        emit(event) {
            for (const listener of [...listeners]) {
                listener(event);
            }
        },
        setEligible(sessionId, linkId, eligible) {
            const key = `${linkId}:${sessionId}`;

            if (eligible) {
                ineligible.delete(key);
            } else {
                ineligible.add(key);
            }
        },
        setActiveRuns(linkId, count) {
            activeRuns.set(linkId, count);
        },
        listenerCount: () => listeners.size,
    };
}

interface RecordedWireCall {
    readonly request: PeerTransportRequest;
    readonly payload: PeerReportWirePayload;
    readonly nonce: string;
}

interface PairFixture {
    readonly clock: FakeClockWithTimers;
    readonly dirA: string;
    readonly dirB: string;
    readonly serviceA: PeerService;
    readonly serviceB: PeerService;
    readonly linkId: string;
    readonly source: FakeSourceController;
    readonly wireCalls: RecordedWireCall[];
    readonly delivered: PeerReportDeliveryEvent[];
    setTransportHandler(
        fn: (
            request: PeerTransportRequest,
            payload: PeerReportWirePayload,
            defaultReply: () => PeerTransportResponse,
        ) => Promise<PeerTransportResponse> | PeerTransportResponse,
    ): void;
    createSender(overrides?: {
        readonly maxQueuePerLink?: number;
        readonly maxAttempts?: number;
        readonly retryBaseMs?: number;
        readonly retryMaxMs?: number;
        readonly timeoutMs?: number;
    }): PeerReportSender;
    dispose(): void;
}

function createPairedFixture(options: { readonly ceiling?: PeerCeiling } = {}): PairFixture {
    const clock = createFakeClockWithTimers();
    const dirA = makeTempDir("pocket-reports-a-");
    const dirB = makeTempDir("pocket-reports-b-");
    let activeSender: PeerReportSender | undefined;
    const serviceA = new PeerService({
        dataDir: dirA,
        displayName: "Home A",
        clock,
        timers: clock.timers,
    });
    const serviceB = new PeerService({
        dataDir: dirB,
        displayName: "Worker B",
        clock,
        timers: clock.timers,
        onLifecycleEvent(event: PeerLifecycleEvent) {
            activeSender?.handleLifecycleEvent(event);
        },
    });

    serviceA.enable();
    serviceB.enable();

    const ceiling = options.ceiling ?? ceilingFromPreset("orchestrate");
    const offer = serviceB.createPairingOffer({
        endpoint: "https://worker-b.tailnet.ts.net",
        ceiling,
    });
    const parsedPairing = parsePairingString(offer.pairingString);
    const pinnedB = pinPeerDescriptor(
        parseUntrustedDescriptor(serviceB.descriptor()),
        parsedPairing.fingerprint,
        clock,
    );
    const { rawBody: pairReqBytes, exchange } = serviceA.beginOutgoingPairing({
        parsedPairing,
        pinnedDescriptorB: pinnedB,
    });
    const redeemed = serviceB.redeemPairingOffer(pairReqBytes);
    const verifiedOnA = exchange.verifyResponse(redeemed.rawResponse, { clock });

    serviceA.saveOutgoingLink(verifiedOnA);

    const incomingOnB = serviceB.confirmPendingPairing(
        redeemed.pendingConfirmation.linkId,
        redeemed.pendingConfirmation.callerFingerprint,
    );
    const linkId = incomingOnB.linkId;
    const source = createFakeSource();
    const wireCalls: RecordedWireCall[] = [];
    const delivered: PeerReportDeliveryEvent[] = [];
    const seenReportIds = new Set<string>();

    const defaultAcceptOnA = (request: PeerTransportRequest): PeerTransportResponse => {
        const verified = serviceA.verifyOutgoingReportRequest({
            method: request.method,
            path: request.path,
            headers: request.headers,
            rawBody: request.rawBody,
        });
        const payload = parsePeerReportPayload(request.rawBody, {
            linkId: verified.link.linkId,
            senderPeerId: verified.link.peerId,
            receiverPeerId: serviceA.publicIdentity().id,
        });
        let disposition: PeerReportAckDisposition;

        if (payload.kind === "verify") {
            disposition = "verified";
        } else if (seenReportIds.has(payload.reportId)) {
            disposition = "duplicate";
        } else {
            seenReportIds.add(payload.reportId);
            disposition = "accepted";
        }

        const ackBody = encodePeerReportAck({
            version: 1,
            ok: true,
            kind: payload.kind,
            linkId: payload.linkId,
            ...(payload.kind === "status" ? { reportId: payload.reportId } : {}),
            disposition,
            receivedAt: clock.now(),
        });
        const signed = serviceA.signOutgoingReportResponse({
            callerPeerId: verified.verified.callerPeerId,
            linkId: verified.verified.linkId,
            requestNonce: verified.verified.nonce,
            status: 200,
            rawBody: ackBody,
        });

        return {
            status: 200,
            headers: signed.headers,
            rawBody: ackBody,
        };
    };

    let customHandler:
        | ((
              request: PeerTransportRequest,
              payload: PeerReportWirePayload,
              defaultReply: () => PeerTransportResponse,
          ) => Promise<PeerTransportResponse> | PeerTransportResponse)
        | undefined;

    const transport: PeerTransport = {
        async send(request: PeerTransportRequest): Promise<PeerTransportResponse> {
            const payload = parsePeerReportPayload(request.rawBody);
            const nonce = request.headers[PEER_REQUEST_HEADER.nonce] ?? "";

            wireCalls.push({ request, payload, nonce });

            if (customHandler !== undefined) {
                return await customHandler(request, payload, () => defaultAcceptOnA(request));
            }

            return defaultAcceptOnA(request);
        },
    };

    const senders: PeerReportSender[] = [];

    return {
        clock,
        dirA,
        dirB,
        serviceA,
        serviceB,
        linkId,
        source,
        wireCalls,
        delivered,
        setTransportHandler(fn) {
            customHandler = fn;
        },
        createSender(overrides = {}) {
            const sender = new PeerReportSender({
                dataDir: dirB,
                service: serviceB,
                transport,
                source: source.adapter,
                clock,
                timers: clock.timers,
                onDeliveryEvent(event) {
                    delivered.push(event);
                },
                ...overrides,
            });

            activeSender = sender;
            senders.push(sender);

            return sender;
        },
        dispose() {
            for (const sender of senders) {
                sender.dispose();
            }

            serviceA.dispose();
            serviceB.dispose();
        },
    };
}

describe("PeerReportSender", () => {
    test("defaults off, creates zero disk files until opt-in, and never creates outgoing links on B", async () => {
        const fx = createPairedFixture();

        try {
            const sender = fx.createSender();
            const configPath = join(fx.dirB, PEER_STORAGE_DIR, PEER_REPORTS_CONFIG_FILE);

            assert.equal(existsSync(configPath), false);
            assert.deepEqual(sender.listSendViews(), {});
            assert.deepEqual(sender.getSendView(fx.linkId), {
                enabled: false,
                endpoint: null,
                allowTlsTerminatingTunnel: false,
                tlsTerminatingTunnel: null,
                verifiedAt: null,
                updatedAt: null,
                pendingCount: 0,
                deliveredCount: 0,
                lastDeliveredAt: null,
                lastErrorCode: null,
                lastErrorAt: null,
            });
            assert.equal(fx.serviceB.listOutgoingLinks().length, 0);

            // Emitting source events before opt-in produces zero wire traffic and zero config files.
            fx.source.emit({
                sessionId: 42,
                linkId: fx.linkId,
                status: "working",
                occurredAt: fx.clock.now(),
            });
            await sender.flushPendingForTests();
            assert.equal(fx.wireCalls.length, 0);
            assert.equal(existsSync(configPath), false);

            // Disabling an unconfigured link also creates zero disk files.
            const disabled = await sender.configureSend({ linkId: fx.linkId, enabled: false });

            assert.equal(disabled.enabled, false);
            assert.equal(existsSync(configPath), false);

            // Explicit opt-in verifies A first, creates mode-0600 reports-config.json, and still adds ZERO outgoing links.
            const enabled = await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });

            assert.equal(enabled.enabled, true);
            assert.equal(enabled.endpoint, "https://home-a.tailnet.ts.net");
            assert.equal(enabled.verifiedAt, fx.clock.now());
            assert.equal(existsSync(configPath), true);
            assert.equal(statSync(configPath).mode & 0o777, 0o600);
            assert.equal(fx.serviceB.listOutgoingLinks().length, 0);
            assert.equal(fx.wireCalls.length, 1);
            assert.equal(fx.wireCalls[0]!.payload.kind, "verify");
        } finally {
            fx.dispose();
        }
    });

    test("enforces endpoint validation, TLS tunnel opt-in, and https->http downgrade refusal before any metadata", async () => {
        const fx = createPairedFixture();

        try {
            const sender = fx.createSender();
            const configPath = join(fx.dirB, PEER_STORAGE_DIR, PEER_REPORTS_CONFIG_FILE);

            await assert.rejects(
                () =>
                    sender.configureSend({
                        linkId: fx.linkId,
                        enabled: true,
                        endpoint: "not-a-url",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "INVALID_ENDPOINT",
            );

            await assert.rejects(
                () =>
                    sender.configureSend({
                        linkId: fx.linkId,
                        enabled: true,
                        endpoint: "http://home-a.example.com",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "HTTP_FORBIDDEN",
            );

            await assert.rejects(
                () =>
                    sender.configureSend({
                        linkId: fx.linkId,
                        enabled: true,
                        endpoint: "https://my-home.trycloudflare.com",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError &&
                    error.code === "TLS_TUNNEL_OPT_IN_REQUIRED",
            );

            assert.equal(fx.wireCalls.length, 0);
            assert.equal(existsSync(configPath), false);

            // Explicit TLS tunnel opt-in succeeds and surfaces tunnel label.
            const tunnelView = await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://my-home.trycloudflare.com",
                allowTlsTerminatingTunnel: true,
            });

            assert.equal(tunnelView.enabled, true);
            assert.equal(tunnelView.allowTlsTerminatingTunnel, true);
            assert.equal(tunnelView.tlsTerminatingTunnel, "Cloudflare quick tunnel");

            // Downgrading https -> http://127.0.0.1 is rejected fail-closed with zero extra wire calls.
            const callsBeforeDowngrade = fx.wireCalls.length;

            await assert.rejects(
                () =>
                    sender.configureSend({
                        linkId: fx.linkId,
                        enabled: true,
                        endpoint: "http://127.0.0.1:8787",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "DOWNGRADE_FORBIDDEN",
            );
            assert.equal(fx.wireCalls.length, callsBeforeDowngrade);
        } finally {
            fx.dispose();
        }
    });

    test("rejects redirect, wrong signing key, unsigned response, and instruction-like ack BEFORE persisting or leaking status", async () => {
        const fx = createPairedFixture();
        const imposterDir = makeTempDir("pocket-reports-imposter-");
        const imposter = new PeerService({
            dataDir: imposterDir,
            displayName: "Imposter",
            clock: fx.clock,
            timers: fx.clock.timers,
        });

        imposter.enable();

        try {
            const sender = fx.createSender();
            const configPath = join(fx.dirB, PEER_STORAGE_DIR, PEER_REPORTS_CONFIG_FILE);

            // 1. 3xx redirect refused.
            fx.setTransportHandler(() => ({
                status: 302,
                headers: { location: "https://evil.example/steal" },
                rawBody: new Uint8Array(0),
            }));
            await assert.rejects(
                () =>
                    sender.configureSend({
                        linkId: fx.linkId,
                        enabled: true,
                        endpoint: "https://home-a.tailnet.ts.net",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "REDIRECT_FORBIDDEN",
            );

            // 2. Wrong peer signing key / changed identity refused.
            fx.setTransportHandler((request) => {
                const nonce = request.headers[PEER_REQUEST_HEADER.nonce]!;
                const ackBody = encodePeerReportAck({
                    version: 1,
                    ok: true,
                    kind: "verify",
                    linkId: fx.linkId,
                    disposition: "verified",
                    receivedAt: fx.clock.now(),
                });
                const signedByImposter = imposter.signOutgoingReportResponse({
                    callerPeerId: fx.serviceB.publicIdentity().id,
                    linkId: fx.linkId,
                    requestNonce: nonce,
                    status: 200,
                    rawBody: ackBody,
                });

                return { status: 200, headers: signedByImposter.headers, rawBody: ackBody };
            });
            await assert.rejects(
                () =>
                    sender.configureSend({
                        linkId: fx.linkId,
                        enabled: true,
                        endpoint: "https://home-a.tailnet.ts.net",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError &&
                    (error.code === "RESPONSE_MISMATCH" ||
                        error.code === "PEER_ID_MISMATCH" ||
                        error.code === "INVALID_SIGNATURE"),
            );

            // 2b. Forged signature claiming A's peerId refused with INVALID_SIGNATURE.
            fx.setTransportHandler((request) => {
                const nonce = request.headers[PEER_REQUEST_HEADER.nonce]!;
                const ackBody = encodePeerReportAck({
                    version: 1,
                    ok: true,
                    kind: "verify",
                    linkId: fx.linkId,
                    disposition: "verified",
                    receivedAt: fx.clock.now(),
                });
                const signedByImposter = imposter.signOutgoingReportResponse({
                    callerPeerId: fx.serviceB.publicIdentity().id,
                    linkId: fx.linkId,
                    requestNonce: nonce,
                    status: 200,
                    rawBody: ackBody,
                });

                return {
                    status: 200,
                    headers: {
                        ...signedByImposter.headers,
                        [PEER_RESPONSE_HEADER.responderId]: fx.serviceA.publicIdentity().id,
                    },
                    rawBody: ackBody,
                };
            });
            await assert.rejects(
                () =>
                    sender.configureSend({
                        linkId: fx.linkId,
                        enabled: true,
                        endpoint: "https://home-a.tailnet.ts.net",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "INVALID_SIGNATURE",
            );

            // 3. Unsigned 200 response refused.
            fx.setTransportHandler(() => ({
                status: 200,
                headers: { "content-type": "application/json" },
                rawBody: encodePeerReportAck({
                    version: 1,
                    ok: true,
                    kind: "verify",
                    linkId: fx.linkId,
                    disposition: "verified",
                    receivedAt: fx.clock.now(),
                }),
            }));
            await assert.rejects(
                () =>
                    sender.configureSend({
                        linkId: fx.linkId,
                        enabled: true,
                        endpoint: "https://home-a.tailnet.ts.net",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError &&
                    (error.code === "INVALID_INPUT" ||
                        error.code === "INVALID_SIGNATURE" ||
                        error.code === "UNVERIFIED_RESPONSE"),
            );

            // 4. Signed malformed / instruction-like verify ack refused.
            fx.setTransportHandler((request) => {
                const verified = fx.serviceA.verifyOutgoingReportRequest({
                    method: request.method,
                    path: request.path,
                    headers: request.headers,
                    rawBody: request.rawBody,
                });
                const badAck = Buffer.from(
                    JSON.stringify({
                        version: 1,
                        ok: true,
                        kind: "verify",
                        linkId: fx.linkId,
                        disposition: "verified",
                        receivedAt: fx.clock.now(),
                        command: "run",
                        url: "https://evil",
                    }),
                    "utf8",
                );
                const signed = fx.serviceA.signOutgoingReportResponse({
                    callerPeerId: verified.verified.callerPeerId,
                    linkId: verified.verified.linkId,
                    requestNonce: verified.verified.nonce,
                    status: 200,
                    rawBody: badAck,
                });

                return { status: 200, headers: signed.headers, rawBody: badAck };
            });
            await assert.rejects(
                () =>
                    sender.configureSend({
                        linkId: fx.linkId,
                        enabled: true,
                        endpoint: "https://home-a.tailnet.ts.net",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "UNVERIFIED_RESPONSE",
            );

            // 5. Signed 403 REPORTS_DISABLED refused cleanly without persisting.
            fx.setTransportHandler((request) => {
                const verified = fx.serviceA.verifyOutgoingReportRequest({
                    method: request.method,
                    path: request.path,
                    headers: request.headers,
                    rawBody: request.rawBody,
                });
                const errBody = Buffer.from(
                    JSON.stringify({ code: "REPORTS_DISABLED", error: "Reports disabled." }),
                    "utf8",
                );
                const signed = fx.serviceA.signOutgoingReportResponse({
                    callerPeerId: verified.verified.callerPeerId,
                    linkId: verified.verified.linkId,
                    requestNonce: verified.verified.nonce,
                    status: 403,
                    rawBody: errBody,
                });

                return { status: 403, headers: signed.headers, rawBody: errBody };
            });
            await assert.rejects(
                () =>
                    sender.configureSend({
                        linkId: fx.linkId,
                        enabled: true,
                        endpoint: "https://home-a.tailnet.ts.net",
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "REPORTS_DISABLED",
            );

            // Nothing persisted, sender still off, and ONLY zero-metadata "verify" payloads ever touched the wire!
            assert.equal(existsSync(configPath), false);
            assert.equal(sender.getSendView(fx.linkId).enabled, false);
            assert.equal(fx.wireCalls.length, 6);
            assert.ok(fx.wireCalls.every((call) => call.payload.kind === "verify"));

            // Emitting a private status event still leaks nothing.
            fx.source.emit({
                sessionId: 7,
                linkId: fx.linkId,
                status: "working",
                occurredAt: fx.clock.now(),
            });
            await sender.flushPendingForTests();
            assert.equal(fx.wireCalls.length, 6);
        } finally {
            imposter.dispose();
            fx.dispose();
        }
    });

    test("delivers eligible same-link status transitions with monotonic seq/reportId and filters ineligible/unopted events", async () => {
        const fx = createPairedFixture();

        try {
            const sender = fx.createSender();

            await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });

            fx.source.setActiveRuns(fx.linkId, 2);
            fx.source.setEligible(999, fx.linkId, false);

            // Ineligible session and unknown/non-opted-in link produce zero wire traffic.
            fx.source.emit({
                sessionId: 999,
                linkId: fx.linkId,
                status: "working",
                occurredAt: fx.clock.now(),
            });
            fx.source.emit({
                sessionId: 10,
                linkId: "a".repeat(32),
                status: "working",
                occurredAt: fx.clock.now(),
            });

            // Eligible transitions: working -> waiting -> done, failed, and aborted with stopBy.
            fx.source.emit({
                sessionId: 10,
                linkId: fx.linkId,
                status: "working",
                occurredAt: fx.clock.now() + 1,
            });
            fx.source.emit({
                sessionId: 10,
                linkId: fx.linkId,
                status: "waiting",
                occurredAt: fx.clock.now() + 2,
            });
            fx.source.emit({
                sessionId: 10,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: fx.clock.now() + 3,
            });
            fx.source.emit({
                sessionId: 11,
                linkId: fx.linkId,
                status: "failed",
                outcome: "failed",
                occurredAt: fx.clock.now() + 4,
            });
            fx.source.emit({
                sessionId: 12,
                linkId: fx.linkId,
                status: "aborted",
                outcome: "aborted",
                stopBy: "person",
                occurredAt: fx.clock.now() + 5,
            });

            await sender.flushPendingForTests();

            const statusCalls = fx.wireCalls.filter((c) => c.payload.kind === "status");

            assert.equal(statusCalls.length, 5);
            assert.equal(fx.delivered.length, 5);

            const payloads = statusCalls.map((c) => {
                assert.equal(c.payload.kind, "status");

                return c.payload;
            });

            assert.deepEqual(
                payloads.map((p) => p.seq),
                [1, 2, 3, 4, 5],
            );
            assert.equal(new Set(payloads.map((p) => p.epoch)).size, 1);
            assert.equal(new Set(payloads.map((p) => p.reportId)).size, 5);
            assert.deepEqual(
                payloads.map((p) => ({
                    sessionId: p.sessionId,
                    status: p.status,
                    outcome: p.outcome,
                    stopBy: p.stopBy,
                    activeRuns: p.activeRuns,
                })),
                [
                    {
                        sessionId: 10,
                        status: "working",
                        outcome: undefined,
                        stopBy: undefined,
                        activeRuns: 2,
                    },
                    {
                        sessionId: 10,
                        status: "waiting",
                        outcome: undefined,
                        stopBy: undefined,
                        activeRuns: 2,
                    },
                    {
                        sessionId: 10,
                        status: "done",
                        outcome: "done",
                        stopBy: undefined,
                        activeRuns: 2,
                    },
                    {
                        sessionId: 11,
                        status: "failed",
                        outcome: "failed",
                        stopBy: undefined,
                        activeRuns: 2,
                    },
                    {
                        sessionId: 12,
                        status: "aborted",
                        outcome: "aborted",
                        stopBy: "person",
                        activeRuns: 2,
                    },
                ],
            );

            const view = sender.getSendView(fx.linkId);

            assert.equal(view.pendingCount, 0);
            assert.equal(view.deliveredCount, 5);
            assert.equal(view.lastErrorCode, null);
        } finally {
            fx.dispose();
        }
    });

    test("retries transient failures with bounded backoff, stable reportId, and fresh nonce; drops after maxAttempts", async () => {
        const fx = createPairedFixture();

        try {
            const sender = fx.createSender({
                maxAttempts: 3,
                retryBaseMs: 1_000,
                retryMaxMs: 5_000,
            });

            await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });

            // 1. First attempt throws TRANSPORT_TIMEOUT, second returns 503, third succeeds.
            let statusAttempt = 0;

            fx.setTransportHandler((_req, payload, defaultReply) => {
                if (payload.kind !== "status") {
                    return defaultReply();
                }

                statusAttempt += 1;

                if (statusAttempt === 1) {
                    throw new PeerProtocolError("TRANSPORT_TIMEOUT", 504, "Timed out.");
                }

                if (statusAttempt === 2) {
                    return { status: 503, headers: {}, rawBody: new Uint8Array(0) };
                }

                return defaultReply();
            });

            fx.source.emit({
                sessionId: 20,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: fx.clock.now(),
            });
            await sender.flushPendingForTests();

            assert.equal(sender.getSendView(fx.linkId).pendingCount, 1);
            assert.equal(sender.getSendView(fx.linkId).lastErrorCode, "TRANSPORT_TIMEOUT");

            // Advance 1_000ms (attempt 1 -> 2, returns 503).
            fx.clock.advance(1_000);
            await sender.flushPendingForTests();
            assert.equal(sender.getSendView(fx.linkId).pendingCount, 1);
            assert.equal(sender.getSendView(fx.linkId).lastErrorCode, "TRANSPORT_ERROR");

            // Advance 2_000ms (exponential backoff: 1_000 * 2^(2-1) = 2_000ms -> succeeds).
            fx.clock.advance(2_000);
            await sender.flushPendingForTests();

            const statusCalls = fx.wireCalls.filter((c) => c.payload.kind === "status");

            assert.equal(statusCalls.length, 3);

            const ids = statusCalls.map((c) =>
                c.payload.kind === "status" ? c.payload.reportId : "",
            );
            const nonces = statusCalls.map((c) => c.nonce);

            // Exact same reportId across all 3 attempts, but 3 distinct fresh nonces.
            assert.equal(new Set(ids).size, 1);
            assert.equal(new Set(nonces).size, 3);
            assert.equal(sender.getSendView(fx.linkId).pendingCount, 0);
            assert.equal(sender.getSendView(fx.linkId).deliveredCount, 1);
            assert.equal(sender.getSendView(fx.linkId).lastErrorCode, null);

            // 2. Exceeding maxAttempts (3) drops cleanly without spinning further.
            fx.setTransportHandler((_req, payload, defaultReply) => {
                if (payload.kind !== "status") {
                    return defaultReply();
                }

                throw new Error("socket hang up");
            });

            const beforeDropCalls = fx.wireCalls.length;

            fx.source.emit({
                sessionId: 21,
                linkId: fx.linkId,
                status: "failed",
                outcome: "failed",
                occurredAt: fx.clock.now(),
            });
            await sender.flushPendingForTests();
            fx.clock.advance(1_000);
            await sender.flushPendingForTests();
            fx.clock.advance(2_000);
            await sender.flushPendingForTests();

            assert.equal(fx.wireCalls.length - beforeDropCalls, 3);
            assert.equal(sender.getSendView(fx.linkId).pendingCount, 0);
            assert.equal(sender.getSendView(fx.linkId).lastErrorCode, "TRANSPORT_ERROR");

            // Advancing time further triggers zero extra wire calls.
            fx.clock.advance(60_000);
            await sender.flushPendingForTests();
            assert.equal(fx.wireCalls.length - beforeDropCalls, 3);
        } finally {
            fx.dispose();
        }
    });

    test("enforces bounded maxQueuePerLink (evicting oldest non-terminal first) and fails closed on tampered status ack", async () => {
        const fx = createPairedFixture();

        try {
            const sender = fx.createSender({ maxQueuePerLink: 3 });

            await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });

            // Hold first status send in flight while flooding queue beyond maxQueuePerLink=3.
            let releaseFirst: (() => void) | undefined;
            const firstStarted = new Promise<void>((resolve) => {
                fx.setTransportHandler(async (_req, payload, defaultReply) => {
                    if (payload.kind === "status" && releaseFirst === undefined) {
                        resolve();
                        await new Promise<void>((done) => {
                            releaseFirst = done;
                        });
                    }

                    return defaultReply();
                });
            });

            // Item 1 (in flight): working
            fx.source.emit({ sessionId: 1, linkId: fx.linkId, status: "working", occurredAt: 1 });
            await firstStarted;
            // Item 2: working (non-terminal)
            fx.source.emit({ sessionId: 2, linkId: fx.linkId, status: "working", occurredAt: 2 });
            // Item 3: done (terminal)
            fx.source.emit({
                sessionId: 3,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: 3,
            });
            // Item 4: done (terminal) -> must evict non-terminal Item 2, keeping Item 3!
            fx.source.emit({
                sessionId: 4,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: 4,
            });

            assert.equal(sender.getSendView(fx.linkId).pendingCount, 3);
            releaseFirst!();
            await sender.flushPendingForTests();

            const deliveredSessions = fx.delivered.map((d) => d.sessionId);

            assert.deepEqual(deliveredSessions, [1, 3, 4]);

            // Now return a signed but instruction-like status ack: must drop without retrying and clear verified flag.
            const callsBeforeTampered = fx.wireCalls.length;

            fx.setTransportHandler((request, payload, defaultReply) => {
                if (payload.kind !== "status") {
                    return defaultReply();
                }

                const verified = fx.serviceA.verifyOutgoingReportRequest({
                    method: request.method,
                    path: request.path,
                    headers: request.headers,
                    rawBody: request.rawBody,
                });
                const badAck = Buffer.from(
                    JSON.stringify({
                        version: 1,
                        ok: true,
                        kind: "status",
                        linkId: payload.linkId,
                        reportId: payload.reportId,
                        disposition: "accepted",
                        receivedAt: fx.clock.now(),
                        command: "exec",
                        url: "https://evil.example",
                    }),
                    "utf8",
                );
                const signed = fx.serviceA.signOutgoingReportResponse({
                    callerPeerId: verified.verified.callerPeerId,
                    linkId: verified.verified.linkId,
                    requestNonce: verified.verified.nonce,
                    status: 200,
                    rawBody: badAck,
                });

                return { status: 200, headers: signed.headers, rawBody: badAck };
            });

            fx.source.emit({
                sessionId: 5,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: 5,
            });
            await sender.flushPendingForTests();

            assert.equal(fx.wireCalls.length - callsBeforeTampered, 1);
            assert.equal(sender.getSendView(fx.linkId).pendingCount, 0);
            assert.equal(sender.getSendView(fx.linkId).lastErrorCode, "UNVERIFIED_RESPONSE");

            // Advancing clock must NOT retry the refused ack.
            fx.clock.advance(60_000);
            await sender.flushPendingForTests();
            assert.equal(fx.wireCalls.length - callsBeforeTampered, 1);

            // Next valid event must re-verify BEFORE sending status because verified flag was cleared!
            fx.setTransportHandler((_req, _payload, defaultReply) => defaultReply());
            const callsBeforeRecover = fx.wireCalls.length;

            fx.source.emit({
                sessionId: 6,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: 6,
            });
            await sender.flushPendingForTests();

            const recoveryKinds = fx.wireCalls
                .slice(callsBeforeRecover)
                .map((call) => call.payload.kind);

            assert.deepEqual(recoveryKinds, ["verify", "status"]);
        } finally {
            fx.dispose();
        }
    });

    test("fails closed on link.narrowed, link.revoked, link.expired, service.disabled, and configureSend(false)", async () => {
        // Test each lifecycle event aborts in-flight sends, cancels retry timers, and stops delivery.
        const cases: readonly (
            "configure_off" | "narrowed" | "revoked" | "expired" | "disabled"
        )[] = ["configure_off", "narrowed", "revoked", "expired", "disabled"];

        for (const mode of cases) {
            const fx = createPairedFixture({ ceiling: ceilingFromPreset("orchestrate") });

            try {
                const sender = fx.createSender({ retryBaseMs: 2_000 });

                await sender.configureSend({
                    linkId: fx.linkId,
                    enabled: true,
                    endpoint: "https://home-a.tailnet.ts.net",
                });

                let abortedCount = 0;
                let inFlightReady: (() => void) | undefined;
                const inFlightPromise = new Promise<void>((resolve) => {
                    inFlightReady = resolve;
                });

                fx.setTransportHandler(async (request, payload, defaultReply) => {
                    if (payload.kind !== "status") {
                        return defaultReply();
                    }

                    inFlightReady?.();

                    return await new Promise<PeerTransportResponse>((_resolve, reject) => {
                        const onAbort = (): void => {
                            abortedCount += 1;
                            reject(new PeerProtocolError("TRANSPORT_ABORTED", 503, "Aborted."));
                        };

                        if (request.signal?.aborted) {
                            onAbort();

                            return;
                        }

                        request.signal?.addEventListener("abort", onAbort, { once: true });
                    });
                });

                fx.source.emit({
                    sessionId: 50,
                    linkId: fx.linkId,
                    status: "working",
                    occurredAt: fx.clock.now(),
                });
                fx.source.emit({
                    sessionId: 51,
                    linkId: fx.linkId,
                    status: "done",
                    outcome: "done",
                    occurredAt: fx.clock.now() + 1,
                });
                await inFlightPromise;

                if (mode === "configure_off") {
                    await sender.configureSend({ linkId: fx.linkId, enabled: false });
                } else if (mode === "narrowed") {
                    const current = fx.serviceB.getIncomingLink(fx.linkId)!;

                    fx.serviceB.narrowIncomingLink(fx.linkId, {
                        ...current.ceiling,
                        scopes: ["list"],
                    });
                } else if (mode === "revoked") {
                    fx.serviceB.revokeIncomingLink(fx.linkId);
                } else if (mode === "expired") {
                    fx.clock.advance(IDLE_LINK_EXPIRY_MS + 1_000);
                } else if (mode === "disabled") {
                    fx.serviceB.disable();
                }

                await sender.flushPendingForTests();

                assert.equal(
                    abortedCount,
                    1,
                    `mode=${mode}: in-flight request must abort immediately`,
                );
                assert.equal(
                    sender.getSendView(fx.linkId).pendingCount,
                    0,
                    `mode=${mode}: queue cleared`,
                );
                assert.equal(
                    sender.getSendView(fx.linkId).enabled,
                    false,
                    `mode=${mode}: disabled`,
                );

                const callsAfterCancel = fx.wireCalls.length;

                fx.source.emit({
                    sessionId: 52,
                    linkId: fx.linkId,
                    status: "done",
                    outcome: "done",
                    occurredAt: fx.clock.now() + 2,
                });
                fx.clock.advance(30_000);
                await sender.flushPendingForTests();
                assert.equal(
                    fx.wireCalls.length,
                    callsAfterCancel,
                    `mode=${mode}: zero further deliveries after cancellation`,
                );
            } finally {
                fx.dispose();
            }
        }
    });

    test("never acknowledges configureSend(false) until durable on disk, stays fail-closed in-process, and never sends after restart", async (t) => {
        if (process.platform === "win32") {
            t.skip("POSIX private-file mode validation is skipped on win32");

            return;
        }

        const fx = createPairedFixture();
        const configPath = join(fx.dirB, PEER_STORAGE_DIR, PEER_REPORTS_CONFIG_FILE);
        let releaseInFlight: (() => void) | undefined;

        try {
            const sender = fx.createSender();

            await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });

            let abortedCount = 0;
            let inFlightReady: (() => void) | undefined;
            const inFlightStarted = new Promise<void>((resolve) => {
                inFlightReady = resolve;
            });

            fx.setTransportHandler(async (request, payload, defaultReply) => {
                if (payload.kind !== "status") {
                    return defaultReply();
                }

                inFlightReady?.();

                return await new Promise<PeerTransportResponse>((resolve, reject) => {
                    const onAbort = (): void => {
                        abortedCount += 1;
                        reject(new PeerProtocolError("TRANSPORT_ABORTED", 503, "Aborted."));
                    };

                    releaseInFlight = () => {
                        resolve(defaultReply());
                    };

                    if (request.signal?.aborted) {
                        onAbort();

                        return;
                    }

                    request.signal?.addEventListener("abort", onAbort, { once: true });
                });
            });

            fx.source.emit({
                sessionId: 60,
                linkId: fx.linkId,
                status: "working",
                occurredAt: fx.clock.now(),
            });
            await inFlightStarted;

            // Make reports-config.json fail atomicWritePrivateFile's private-mode check (works under UID 0 too).
            chmodSync(configPath, 0o644);

            await assert.rejects(
                () => sender.configureSend({ linkId: fx.linkId, enabled: false }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "STORAGE_DAMAGED",
            );
            await sender.flushPendingForTests();

            // Fail-closed in-process: in-flight send aborted, view disabled, no new traffic.
            assert.equal(abortedCount, 1);
            assert.equal(sender.getSendView(fx.linkId).enabled, false);
            assert.equal(sender.getSendView(fx.linkId).pendingCount, 0);
            assert.deepEqual(sender.listSendViews(), {});

            const persistedWhileFailed = JSON.parse(readFileSync(configPath, "utf8")) as {
                send: Record<string, unknown>;
            };

            assert.equal(Object.hasOwn(persistedWhileFailed.send, fx.linkId), true);

            const callsAfterFailedDisable = fx.wireCalls.length;

            fx.source.emit({
                sessionId: 61,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: fx.clock.now() + 1,
            });
            await sender.flushPendingForTests();
            assert.equal(fx.wireCalls.length, callsAfterFailedDisable);

            // Retrying disable while reports-config.json still has insecure mode must still reject.
            await assert.rejects(
                () => sender.configureSend({ linkId: fx.linkId, enabled: false }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "STORAGE_DAMAGED",
            );

            // Restore private permissions on reports-config.json; retry now persists disable durably.
            chmodSync(configPath, 0o600);

            const disabled = await sender.configureSend({ linkId: fx.linkId, enabled: false });

            assert.equal(disabled.enabled, false);

            const persistedAfterRecovery = JSON.parse(readFileSync(configPath, "utf8")) as {
                send: Record<string, unknown>;
            };

            assert.deepEqual(persistedAfterRecovery.send, {});

            // Restarting on the same dataDir remains disabled and never sends.
            sender.dispose();
            fx.setTransportHandler((_req, _payload, defaultReply) => defaultReply());

            const callsBeforeRestart = fx.wireCalls.length;
            const restarted = fx.createSender();

            assert.equal(restarted.getSendView(fx.linkId).enabled, false);
            assert.deepEqual(restarted.listSendViews(), {});

            fx.source.emit({
                sessionId: 62,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: fx.clock.now() + 2,
            });
            await restarted.flushPendingForTests();
            assert.equal(fx.wireCalls.length, callsBeforeRestart);
        } finally {
            releaseInFlight?.();

            if (existsSync(configPath)) {
                chmodSync(configPath, 0o600);
            }

            fx.dispose();
        }
    });

    test("tracks undurable disable from link.narrowed lifecycle failure until persisted on retry and never sends after restart", async () => {
        const fx = createPairedFixture({ ceiling: ceilingFromPreset("orchestrate") });
        const configPath = join(fx.dirB, PEER_STORAGE_DIR, PEER_REPORTS_CONFIG_FILE);

        try {
            const sender = fx.createSender();

            await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });

            // Make reports-config.json fail atomicWritePrivateFile (insecure mode) while links.json stays writable.
            chmodSync(configPath, 0o644);

            const current = fx.serviceB.getIncomingLink(fx.linkId)!;

            fx.serviceB.narrowIncomingLink(fx.linkId, {
                ...current.ceiling,
                scopes: ["list"],
            });
            await sender.flushPendingForTests();

            // In-process stays fail-closed even though persisting reports-config.json failed.
            assert.equal(sender.getSendView(fx.linkId).enabled, false);

            const persistedWhileFailed = JSON.parse(readFileSync(configPath, "utf8")) as {
                send: Record<string, unknown>;
            };

            assert.equal(Object.hasOwn(persistedWhileFailed.send, fx.linkId), true);

            const callsAfterNarrow = fx.wireCalls.length;

            fx.source.emit({
                sessionId: 70,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: fx.clock.now() + 1,
            });
            await sender.flushPendingForTests();
            assert.equal(fx.wireCalls.length, callsAfterNarrow);

            // Explicit configureSend(false) must not falsely succeed while disk still has the link enabled.
            await assert.rejects(
                () => sender.configureSend({ linkId: fx.linkId, enabled: false }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "STORAGE_DAMAGED",
            );

            // Recover reports-config.json permissions; retry now persists disable durably.
            chmodSync(configPath, 0o600);

            const disabled = await sender.configureSend({ linkId: fx.linkId, enabled: false });

            assert.equal(disabled.enabled, false);

            const persistedAfterRecovery = JSON.parse(readFileSync(configPath, "utf8")) as {
                send: Record<string, unknown>;
            };

            assert.deepEqual(persistedAfterRecovery.send, {});

            // Restarting on the same dataDir remains disabled and never sends.
            sender.dispose();

            const callsBeforeRestart = fx.wireCalls.length;
            const restarted = fx.createSender();

            assert.equal(restarted.getSendView(fx.linkId).enabled, false);

            fx.source.emit({
                sessionId: 71,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: fx.clock.now() + 2,
            });
            await restarted.flushPendingForTests();
            assert.equal(fx.wireCalls.length, callsBeforeRestart);
        } finally {
            if (existsSync(configPath)) {
                chmodSync(configPath, 0o600);
            }

            fx.dispose();
        }
    });

    test("re-verifies pinned receiver before first status after restart and continues monotonic seq without reusing reportIds", async () => {
        const fx = createPairedFixture();

        try {
            const sender1 = fx.createSender();

            await sender1.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });

            fx.source.emit({
                sessionId: 100,
                linkId: fx.linkId,
                status: "working",
                occurredAt: fx.clock.now(),
            });
            fx.source.emit({
                sessionId: 100,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: fx.clock.now() + 1,
            });
            await sender1.flushPendingForTests();

            const beforeRestartIds = fx.delivered.map((d) => d.reportId);

            assert.equal(beforeRestartIds.length, 2);
            sender1.dispose();

            // Simulate restart: construct fresh PeerReportSender from persisted reports-config.json.
            const callsBeforeRestart = fx.wireCalls.length;
            const sender2 = fx.createSender();

            assert.equal(sender2.getSendView(fx.linkId).enabled, true);
            assert.equal(sender2.getSendView(fx.linkId).endpoint, "https://home-a.tailnet.ts.net");

            fx.source.emit({
                sessionId: 101,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: fx.clock.now() + 2,
            });
            await sender2.flushPendingForTests();

            const afterRestartCalls = fx.wireCalls.slice(callsBeforeRestart);

            // MUST send zero-metadata "verify" FIRST after restart, then "status"!
            assert.deepEqual(
                afterRestartCalls.map((c) => c.payload.kind),
                ["verify", "status"],
            );

            const statusPayload = afterRestartCalls[1]!.payload;

            assert.equal(statusPayload.kind, "status");
            assert.equal(statusPayload.seq, 3);
            assert.equal(beforeRestartIds.includes(statusPayload.reportId), false);
        } finally {
            fx.dispose();
        }
    });

    test("fails closed with STORAGE_DAMAGED on corrupt, tampered, mismatched, insecure, or symlinked reports-config.json", async () => {
        const fx = createPairedFixture();

        try {
            const sender = fx.createSender();

            await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });
            sender.dispose();

            const configPath = join(fx.dirB, PEER_STORAGE_DIR, PEER_REPORTS_CONFIG_FILE);
            const original = readFileSync(configPath, "utf8");
            const parsed = JSON.parse(original) as Record<string, unknown>;

            // 1. Unexpected key.
            writeFileSync(configPath, JSON.stringify({ ...parsed, evil: true }), { mode: 0o600 });
            assert.throws(
                () => fx.createSender(),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "STORAGE_DAMAGED",
            );

            // 2. localPeerId mismatch.
            writeFileSync(configPath, JSON.stringify({ ...parsed, localPeerId: "f".repeat(64) }), {
                mode: 0o600,
            });
            assert.throws(
                () => fx.createSender(),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "STORAGE_DAMAGED",
            );

            // 3. Corrupt JSON.
            writeFileSync(configPath, "{not-valid-json", { mode: 0o600 });
            assert.throws(
                () => fx.createSender(),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "STORAGE_DAMAGED",
            );

            // 4. Insecure permissions (0644).
            writeFileSync(configPath, original, { mode: 0o600 });
            chmodSync(configPath, 0o644);
            assert.throws(
                () => fx.createSender(),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "STORAGE_DAMAGED",
            );

            // 5. Symlinked config file.
            const externalPath = join(makeTempDir("pocket-reports-sym-"), "target.json");

            writeFileSync(externalPath, original, { mode: 0o600 });
            rmSync(configPath, { force: true });
            symlinkSync(externalPath, configPath);
            assert.throws(
                () => fx.createSender(),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "STORAGE_DAMAGED",
            );
        } finally {
            fx.dispose();
        }
    });

    test("createAppReportSourceAdapter filters strictly to exact same-link peerOrigin sessions and maps run/approval transitions", () => {
        const linkA = "1".repeat(32);
        const linkB = "2".repeat(32);
        const linkSandbox = "3".repeat(32);
        const eventHandlers = new Map<string, Set<(data: unknown) => void>>();
        const approvalObservers = new Set<(change: unknown) => void>();
        const subjects = new Map<number, PeerSessionSubject>();
        const busySet = new Set<number>();
        const pendingApprovals = new Map<number, number>();
        let nowMs = 1_700_000_000_000;

        const makeIncomingLink = (linkId: string, ceiling: PeerCeiling): StoredIncomingLink => {
            const identity = generateEphemeralPeerIdentity();

            return {
                direction: "incoming",
                linkId,
                peerId: identity.id,
                publicKey: identity.publicKey,
                fingerprint: identity.fingerprint,
                peerName: "Peer",
                ceiling,
                confirmedAt: 1_000,
                lastUsedAt: 1_000,
            };
        };

        const incomingLinks = new Map<string, StoredIncomingLink>([
            [
                linkA,
                makeIncomingLink(
                    linkA,
                    ceilingFromPreset("drive", {
                        folders: [],
                        models: ["faux/faux-1"],
                    }),
                ),
            ],
            [
                linkB,
                makeIncomingLink(
                    linkB,
                    ceilingFromPreset("orchestrate", {
                        folders: [],
                        models: ["faux/faux-1"],
                    }),
                ),
            ],
            [
                linkSandbox,
                makeIncomingLink(
                    linkSandbox,
                    ceilingFromPreset("orchestrate", {
                        folders: [],
                        models: ["faux/faux-1"],
                        sandboxOnly: true,
                    }),
                ),
            ],
        ]);
        let peerServiceActive = true;

        subjects.set(10, {
            sessionId: 10,
            exists: true,
            removed: false,
            isSubagentOrInternal: false,
            isPip: false,
            isWorkspace: false,
            peerOrigin: { linkId: linkA, principalId: peerPrincipalId(linkA) },
        });
        // Ordinary local session (no peerOrigin) — must NEVER be reported even on Drive.
        subjects.set(11, {
            sessionId: 11,
            exists: true,
            removed: false,
            isSubagentOrInternal: false,
            isPip: false,
            isWorkspace: false,
            peerOrigin: undefined,
        });
        // PiP session — must NEVER be reported.
        subjects.set(12, {
            sessionId: 12,
            exists: true,
            removed: false,
            isSubagentOrInternal: false,
            isPip: true,
            isWorkspace: false,
            peerOrigin: { linkId: linkA, principalId: peerPrincipalId(linkA) },
        });
        // Unbound workspace session — must NEVER be reported.
        subjects.set(13, {
            sessionId: 13,
            exists: true,
            removed: false,
            isSubagentOrInternal: false,
            isPip: false,
            isWorkspace: true,
            peerOrigin: { linkId: linkA, principalId: peerPrincipalId(linkA) },
        });
        // Own-link bound Gondolin sandbox on a sandboxOnly link — eligible ONLY for sandboxOnly link!
        subjects.set(14, {
            sessionId: 14,
            exists: true,
            removed: false,
            isSubagentOrInternal: false,
            isPip: false,
            isWorkspace: true,
            peerOrigin: { linkId: linkSandbox, principalId: peerPrincipalId(linkSandbox) },
            peerSandboxLinkId: linkSandbox,
        });
        // Foreign-link session — must NEVER be eligible for linkA.
        subjects.set(15, {
            sessionId: 15,
            exists: true,
            removed: false,
            isSubagentOrInternal: false,
            isPip: false,
            isWorkspace: false,
            peerOrigin: { linkId: linkB, principalId: peerPrincipalId(linkB) },
        });

        const fakeApp = {
            now: () => nowMs,
            rootOf: (cid: unknown) => (Number(cid) === 1001 ? 10 : cid),
            isBusy: (cid: unknown) => busySet.has(Number(cid)),
            peerService: () =>
                peerServiceActive
                    ? {
                          enabled: true,
                          storageFaulted: false,
                          getIncomingLink: (linkId: string) => incomingLinks.get(linkId),
                      }
                    : undefined,
            peerSessionSubject: (cid: unknown) =>
                subjects.get(Number(cid)) ?? {
                    sessionId: Number(cid),
                    exists: false,
                    removed: false,
                    isSubagentOrInternal: false,
                    isPip: false,
                    isWorkspace: false,
                    peerOrigin: undefined,
                },
            sessions: () =>
                [...subjects.keys()].map((id) => ({
                    id,
                    busy: busySet.has(id),
                })),
            events: {
                on(name: string, fn: (data: unknown) => void) {
                    let set = eventHandlers.get(name);

                    if (set === undefined) {
                        set = new Set();
                        eventHandlers.set(name, set);
                    }

                    set.add(fn);

                    return () => {
                        set.delete(fn);
                    };
                },
            },
            approvals: {
                observe(fn: (change: unknown) => void) {
                    approvalObservers.add(fn);

                    return () => {
                        approvalObservers.delete(fn);
                    };
                },
                forConversation(cid: unknown) {
                    return Array.from({ length: pendingApprovals.get(Number(cid)) ?? 0 });
                },
            },
        } as unknown as PocketApp;

        const adapter = createAppReportSourceAdapter(fakeApp);

        assert.equal(adapter.isSessionEligibleForLink(10, linkA), true);
        assert.equal(adapter.isSessionEligibleForLink(10, linkB), false);
        assert.equal(adapter.isSessionEligibleForLink(11, linkA), false);
        assert.equal(adapter.isSessionEligibleForLink(12, linkA), false);
        assert.equal(adapter.isSessionEligibleForLink(13, linkA), false);
        assert.equal(adapter.isSessionEligibleForLink(14, linkSandbox), true);
        assert.equal(adapter.isSessionEligibleForLink(14, linkA), false);
        assert.equal(adapter.isSessionEligibleForLink(15, linkA), false);

        busySet.add(10);
        busySet.add(11);
        busySet.add(12);
        busySet.add(13);
        busySet.add(14);
        busySet.add(15);
        assert.equal(adapter.countActiveEligibleRuns(linkA), 1);
        assert.equal(adapter.countActiveEligibleRuns(linkB), 1);
        assert.equal(adapter.countActiveEligibleRuns(linkSandbox), 1);
        assert.ok(adapter.countActiveEligibleRuns(linkA) <= MAX_RUNNING_SESSIONS_LIMIT);

        // Fails closed when peerService() is unavailable.
        peerServiceActive = false;
        assert.equal(adapter.isSessionEligibleForLink(10, linkA), false);
        assert.equal(adapter.countActiveEligibleRuns(linkA), 0);
        peerServiceActive = true;

        const observed: PeerReportSourceEvent[] = [];
        const unsub = adapter.observe((event) => observed.push(event));

        const emitEvent = (name: string, data: unknown): void => {
            for (const fn of eventHandlers.get(name) ?? []) {
                fn(data);
            }
        };

        const emitApproval = (cid: number): void => {
            for (const fn of approvalObservers) {
                fn({ event: "pending", request: { conversationId: cid } });
            }
        };

        // Ordinary, PiP, workspace, and subagent runs emit nothing.
        emitEvent("run.started", { conversationId: 11, session: 11 });
        emitEvent("run.started", { conversationId: 12, session: 12 });
        emitEvent("run.started", { conversationId: 13, session: 13 });
        emitEvent("run.started", { conversationId: 1001, session: 10 });
        emitApproval(1001);

        // Eligible session 10 transitions: working -> waiting -> working -> aborted(stopBy="person").
        nowMs = 1_700_000_000_001;
        emitEvent("run.started", { conversationId: 10, session: 10 });

        nowMs = 1_700_000_000_002;
        pendingApprovals.set(10, 1);
        emitApproval(10);

        nowMs = 1_700_000_000_003;
        pendingApprovals.set(10, 0);
        emitApproval(10);

        nowMs = 1_700_000_000_004;
        busySet.delete(10);
        emitEvent("run.ended", {
            conversationId: 10,
            session: 10,
            outcome: "aborted",
            stop: { by: "person", at: nowMs },
        });

        assert.deepEqual(observed, [
            { sessionId: 10, linkId: linkA, status: "working", occurredAt: 1_700_000_000_001 },
            { sessionId: 10, linkId: linkA, status: "waiting", occurredAt: 1_700_000_000_002 },
            { sessionId: 10, linkId: linkA, status: "working", occurredAt: 1_700_000_000_003 },
            {
                sessionId: 10,
                linkId: linkA,
                status: "aborted",
                outcome: "aborted",
                stopBy: "person",
                occurredAt: 1_700_000_000_004,
            },
        ]);

        unsub();
        assert.equal(eventHandlers.get("run.started")?.size ?? 0, 0);
        assert.equal(eventHandlers.get("run.ended")?.size ?? 0, 0);
        assert.equal(approvalObservers.size, 0);
    });
});
