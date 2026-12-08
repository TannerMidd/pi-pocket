/**
 * Focused tests for `PeerReportSender.configureSend` endpoint changes during active retry/delivery:
 *
 * 1. Switching to a verified new endpoint while a report is waiting on retry backoff cancels the
 *    old retry timer and immediately schedules pending work to the new endpoint without requiring
 *    another source event, preserving exact `(reportId, epoch, seq)` with a fresh nonce and
 *    delivering only to the pinned receiver.
 * 2. Attempting to switch to an endpoint served by an imposter key fails verification before
 *    persisting or cancelling the existing retry timer, never leaks status payloads to the
 *    imposter, and leaves the unchanged endpoint's retry timer intact to deliver on recovery.
 * 3. A persistence failure (`STORAGE_DAMAGED`) after verifying the new endpoint rolls back the
 *    config without cancelling the unchanged endpoint's retry timer, never leaks status payloads
 *    to the new endpoint, and still delivers on the unchanged endpoint when the timer fires.
 * 4. Switching to a verified new endpoint while an attempt to the old endpoint is in flight
 *    aborts the old attempt and delivers the queued report to the new endpoint without a new
 *    source event, preserving exact `(reportId, epoch, seq)` with a fresh nonce.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
    ceilingFromPreset,
    parseUntrustedDescriptor,
    pinPeerDescriptor,
} from "../src/server/peers/descriptor.ts";
import {
    PEER_REPORTS_CONFIG_FILE,
    PEER_STORAGE_DIR,
    PeerProtocolError,
} from "../src/server/peers/limits.ts";
import { parsePairingString } from "../src/server/peers/pairing.ts";
import {
    encodePeerReportAck,
    parsePeerReportPayload,
    type PeerReportAckDisposition,
    type PeerReportStatusPayload,
    type PeerReportWirePayload,
} from "../src/server/peers/reports-codec.ts";
import {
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

interface Deferred<T = void> {
    readonly promise: Promise<T>;
    resolve(value: T): void;
}

function createDeferred<T = void>(): Deferred<T> {
    let resolveFn: ((value: T) => void) | undefined;
    let settled = false;
    const promise = new Promise<T>((resolve) => {
        resolveFn = resolve;
    });

    return {
        promise,
        resolve(value: T) {
            if (!settled) {
                settled = true;
                resolveFn?.(value);
            }
        },
    };
}

interface FakeClockWithTimers {
    now(): number;
    advance(ms: number): void;
    readonly serviceTimers: PeerServiceTimer;
    readonly senderTimers: PeerServiceTimer;
    pendingSenderTimerCount(): number;
}

function createFakeClockWithTimers(
    initialMs = Date.UTC(2026, 7, 1, 12, 0, 0),
): FakeClockWithTimers {
    let current = initialMs;
    let nextId = 1;
    const scheduled = new Map<
        number,
        { readonly owner: "service" | "sender"; readonly dueAt: number; readonly fn: () => void }
    >();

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

    const makeTimers = (owner: "service" | "sender"): PeerServiceTimer => ({
        setTimeout(fn: () => void, ms: number) {
            const id = nextId++;

            scheduled.set(id, { owner, dueAt: current + Math.max(0, ms), fn });

            return id;
        },
        clearTimeout(handle: unknown) {
            if (typeof handle === "number") {
                scheduled.delete(handle);
            }
        },
    });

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
        serviceTimers: makeTimers("service"),
        senderTimers: makeTimers("sender"),
        pendingSenderTimerCount() {
            let count = 0;

            for (const entry of scheduled.values()) {
                if (entry.owner === "sender") {
                    count += 1;
                }
            }

            return count;
        },
    };
}

interface FakeSourceController {
    readonly adapter: PeerReportSourceAdapter;
    emit(event: PeerReportSourceEvent): void;
}

function createFakeSource(): FakeSourceController {
    const listeners = new Set<(event: PeerReportSourceEvent) => void>();

    return {
        adapter: {
            observe(listener) {
                listeners.add(listener);

                return () => {
                    listeners.delete(listener);
                };
            },
            isSessionEligibleForLink() {
                return true;
            },
            countActiveEligibleRuns() {
                return 1;
            },
        },
        emit(event) {
            for (const listener of [...listeners]) {
                listener(event);
            }
        },
    };
}

interface RecordedWireCall {
    readonly request: PeerTransportRequest;
    readonly payload: PeerReportWirePayload;
    readonly nonce: string;
}

interface AcceptedReportRecord {
    readonly endpoint: string;
    readonly payload: PeerReportStatusPayload;
    readonly nonce: string;
}

interface StoredConfigSnapshot {
    readonly version: number;
    readonly localPeerId: string;
    readonly send: Readonly<
        Record<
            string,
            {
                readonly enabled: boolean;
                readonly endpoint: string;
                readonly epoch: string;
                readonly nextSeq: number;
            }
        >
    >;
}

interface EndpointRetryFixture {
    readonly clock: FakeClockWithTimers;
    readonly dirA: string;
    readonly dirB: string;
    readonly peerDirB: string;
    readonly configPath: string;
    readonly serviceA: PeerService;
    readonly serviceB: PeerService;
    readonly linkId: string;
    readonly source: FakeSourceController;
    readonly wireCalls: RecordedWireCall[];
    readonly acceptedByA: AcceptedReportRecord[];
    readonly delivered: PeerReportDeliveryEvent[];
    readonly sender: PeerReportSender;
    setTransportHandler(
        fn: (
            request: PeerTransportRequest,
            payload: PeerReportWirePayload,
            defaultReply: () => PeerTransportResponse,
        ) => Promise<PeerTransportResponse> | PeerTransportResponse,
    ): void;
    readStoredConfig(): StoredConfigSnapshot;
    dispose(): void;
}

function createEndpointRetryFixture(): EndpointRetryFixture {
    const clock = createFakeClockWithTimers();
    const dirA = makeTempDir("pocket-reports-ep-retry-a-");
    const dirB = makeTempDir("pocket-reports-ep-retry-b-");
    let senderRef: PeerReportSender | undefined;
    const serviceA = new PeerService({
        dataDir: dirA,
        displayName: "Home A",
        clock,
        timers: clock.serviceTimers,
    });
    const serviceB = new PeerService({
        dataDir: dirB,
        displayName: "Worker B",
        clock,
        timers: clock.serviceTimers,
        onLifecycleEvent(event: PeerLifecycleEvent) {
            senderRef?.handleLifecycleEvent(event);
        },
    });

    serviceA.enable();
    serviceB.enable();

    const offer = serviceB.createPairingOffer({
        endpoint: "https://worker-b.tailnet.ts.net",
        ceiling: ceilingFromPreset("orchestrate"),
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
    const acceptedByA: AcceptedReportRecord[] = [];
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
            acceptedByA.push({
                endpoint: request.endpoint.url,
                payload,
                nonce: verified.verified.nonce,
            });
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

    const sender = new PeerReportSender({
        dataDir: dirB,
        service: serviceB,
        transport,
        source: source.adapter,
        clock,
        timers: clock.senderTimers,
        retryBaseMs: 1_000,
        retryMaxMs: 8_000,
        onDeliveryEvent(event) {
            delivered.push(event);
        },
    });

    senderRef = sender;

    const peerDirB = join(dirB, PEER_STORAGE_DIR);
    const configPath = join(peerDirB, PEER_REPORTS_CONFIG_FILE);

    return {
        clock,
        dirA,
        dirB,
        peerDirB,
        configPath,
        serviceA,
        serviceB,
        linkId,
        source,
        wireCalls,
        acceptedByA,
        delivered,
        sender,
        setTransportHandler(fn) {
            customHandler = fn;
        },
        readStoredConfig() {
            return JSON.parse(readFileSync(configPath, "utf8")) as StoredConfigSnapshot;
        },
        dispose() {
            sender.dispose();
            serviceA.dispose();
            serviceB.dispose();
        },
    };
}

describe("PeerReportSender endpoint switch during retry", () => {
    test("switching endpoint during retry cancels old timer and delivers pending report to pinned receiver without a new event", async () => {
        const fx = createEndpointRetryFixture();

        try {
            const endpoint1 = "https://home-a-v1.tailnet.ts.net";
            const endpoint2 = "https://home-a-v2.tailnet.ts.net";

            await fx.sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: endpoint1,
            });

            // Transiently fail status delivery to E1 so the sender enters retry backoff.
            fx.setTransportHandler((request, payload, defaultReply) => {
                if (request.endpoint.url === endpoint1 && payload.kind === "status") {
                    return {
                        status: 503,
                        headers: {},
                        rawBody: new Uint8Array(0),
                    };
                }

                return defaultReply();
            });

            fx.source.emit({
                sessionId: 42,
                linkId: fx.linkId,
                status: "working",
                occurredAt: fx.clock.now() + 10,
            });
            await fx.sender.flushPendingForTests();

            assert.equal(fx.clock.pendingSenderTimerCount(), 1);
            assert.equal(fx.acceptedByA.length, 0);
            assert.equal(fx.delivered.length, 0);

            const viewBeforeSwitch = fx.sender.getSendView(fx.linkId);

            assert.equal(viewBeforeSwitch.endpoint, endpoint1);
            assert.equal(viewBeforeSwitch.pendingCount, 1);
            assert.equal(viewBeforeSwitch.deliveredCount, 0);
            assert.equal(viewBeforeSwitch.lastErrorCode, "TRANSPORT_ERROR");

            const e1StatusCalls = fx.wireCalls.filter(
                (call) => call.request.endpoint.url === endpoint1 && call.payload.kind === "status",
            );

            assert.equal(e1StatusCalls.length, 1);

            const attempt1 = e1StatusCalls[0]!;

            assert.equal(attempt1.payload.kind, "status");
            assert.ok(attempt1.nonce.length > 0);

            // Switch endpoint to E2 (same pinned receiver A); emit NO new source event and do NOT advance fake timers.
            const switchedView = await fx.sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: endpoint2,
            });

            assert.equal(switchedView.endpoint, endpoint2);
            assert.equal(fx.clock.pendingSenderTimerCount(), 0);

            await fx.sender.flushPendingForTests();

            const e1StatusCallsAfter = fx.wireCalls.filter(
                (call) => call.request.endpoint.url === endpoint1 && call.payload.kind === "status",
            );
            const e2VerifyCalls = fx.wireCalls.filter(
                (call) => call.request.endpoint.url === endpoint2 && call.payload.kind === "verify",
            );
            const e2StatusCalls = fx.wireCalls.filter(
                (call) => call.request.endpoint.url === endpoint2 && call.payload.kind === "status",
            );

            assert.equal(e1StatusCallsAfter.length, 1);
            assert.equal(e2VerifyCalls.length, 1);
            assert.equal(e2StatusCalls.length, 1);

            const attempt2 = e2StatusCalls[0]!;

            assert.equal(attempt2.payload.kind, "status");
            assert.equal(attempt2.payload.reportId, attempt1.payload.reportId);
            assert.equal(attempt2.payload.epoch, attempt1.payload.epoch);
            assert.equal(attempt2.payload.seq, attempt1.payload.seq);
            assert.equal(attempt2.payload.sessionId, 42);
            assert.equal(attempt2.payload.status, "working");
            assert.notEqual(attempt2.nonce, attempt1.nonce);
            assert.notEqual(attempt2.nonce, e2VerifyCalls[0]!.nonce);

            assert.equal(fx.acceptedByA.length, 1);
            assert.equal(fx.acceptedByA[0]!.endpoint, endpoint2);
            assert.equal(fx.acceptedByA[0]!.payload.reportId, attempt1.payload.reportId);
            assert.equal(fx.acceptedByA[0]!.nonce, attempt2.nonce);
            assert.equal(fx.delivered.length, 1);
            assert.equal(fx.delivered[0]!.reportId, attempt1.payload.reportId);

            const finalView = fx.sender.getSendView(fx.linkId);

            assert.equal(finalView.endpoint, endpoint2);
            assert.equal(finalView.pendingCount, 0);
            assert.equal(finalView.deliveredCount, 1);
            assert.equal(finalView.lastErrorCode, null);

            // Advancing well past the old E1 backoff must produce zero further wire traffic.
            const totalCallsBeforeAdvance = fx.wireCalls.length;

            fx.clock.advance(60_000);
            await fx.sender.flushPendingForTests();
            assert.equal(fx.wireCalls.length, totalCallsBeforeAdvance);
        } finally {
            fx.dispose();
        }
    });

    test("imposter receiver at new endpoint is rejected without stranding unchanged config or retry timer", async () => {
        const fx = createEndpointRetryFixture();
        const imposterDir = makeTempDir("pocket-reports-ep-retry-imposter-");
        const imposter = new PeerService({
            dataDir: imposterDir,
            displayName: "Imposter",
            clock: fx.clock,
            timers: fx.clock.serviceTimers,
        });

        imposter.enable();

        try {
            const endpoint1 = "https://home-a-v1.tailnet.ts.net";
            const imposterEndpoint = "https://imposter.tailnet.ts.net";

            await fx.sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: endpoint1,
            });

            let e1ShouldFail = true;

            fx.setTransportHandler((request, payload, defaultReply) => {
                if (request.endpoint.url === imposterEndpoint) {
                    const nonce = request.headers[PEER_REQUEST_HEADER.nonce]!;
                    const ackBody = encodePeerReportAck({
                        version: 1,
                        ok: true,
                        kind: payload.kind,
                        linkId: fx.linkId,
                        ...(payload.kind === "status" ? { reportId: payload.reportId } : {}),
                        disposition: payload.kind === "verify" ? "verified" : "accepted",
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
                }

                if (
                    request.endpoint.url === endpoint1 &&
                    payload.kind === "status" &&
                    e1ShouldFail
                ) {
                    return {
                        status: 503,
                        headers: {},
                        rawBody: new Uint8Array(0),
                    };
                }

                return defaultReply();
            });

            fx.source.emit({
                sessionId: 77,
                linkId: fx.linkId,
                status: "working",
                occurredAt: fx.clock.now() + 10,
            });
            await fx.sender.flushPendingForTests();

            assert.equal(fx.clock.pendingSenderTimerCount(), 1);

            const attempt1 = fx.wireCalls.find(
                (call) => call.request.endpoint.url === endpoint1 && call.payload.kind === "status",
            )!;

            assert.equal(attempt1.payload.kind, "status");

            // Attempting to switch to the imposter fails verification; config and retry timer stay intact.
            await assert.rejects(
                () =>
                    fx.sender.configureSend({
                        linkId: fx.linkId,
                        enabled: true,
                        endpoint: imposterEndpoint,
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError &&
                    (error.code === "INVALID_SIGNATURE" || error.code === "PEER_ID_MISMATCH"),
            );

            const imposterCalls = fx.wireCalls.filter(
                (call) => call.request.endpoint.url === imposterEndpoint,
            );

            assert.equal(imposterCalls.length, 1);
            assert.equal(imposterCalls[0]!.payload.kind, "verify");
            assert.equal(
                imposterCalls.some((call) => call.payload.kind === "status"),
                false,
            );

            assert.equal(fx.sender.getSendView(fx.linkId).endpoint, endpoint1);
            assert.equal(fx.sender.getSendView(fx.linkId).pendingCount, 1);
            assert.equal(fx.readStoredConfig().send[fx.linkId]!.endpoint, endpoint1);
            assert.equal(fx.clock.pendingSenderTimerCount(), 1);

            // Once E1 recovers, firing the existing fake retry timer delivers the pending report to E1.
            e1ShouldFail = false;
            fx.clock.advance(5_000);
            await fx.sender.flushPendingForTests();

            assert.equal(
                fx.wireCalls.filter(
                    (call) =>
                        call.request.endpoint.url === imposterEndpoint &&
                        call.payload.kind === "status",
                ).length,
                0,
            );
            assert.equal(fx.acceptedByA.length, 1);
            assert.equal(fx.acceptedByA[0]!.endpoint, endpoint1);
            assert.equal(fx.acceptedByA[0]!.payload.reportId, attempt1.payload.reportId);
            assert.equal(fx.acceptedByA[0]!.payload.epoch, attempt1.payload.epoch);
            assert.equal(fx.acceptedByA[0]!.payload.seq, attempt1.payload.seq);
            assert.notEqual(fx.acceptedByA[0]!.nonce, attempt1.nonce);

            const finalView = fx.sender.getSendView(fx.linkId);

            assert.equal(finalView.endpoint, endpoint1);
            assert.equal(finalView.pendingCount, 0);
            assert.equal(finalView.deliveredCount, 1);
        } finally {
            imposter.dispose();
            fx.dispose();
        }
    });

    test("persist failure during endpoint switch rolls back config without stranding unchanged retry timer", async () => {
        const fx = createEndpointRetryFixture();
        const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
        let permissionsModified = false;

        const restorePermissions = (): void => {
            if (!permissionsModified) {
                return;
            }

            permissionsModified = false;

            if (isRoot) {
                chmodSync(fx.configPath, 0o600);
            } else {
                chmodSync(fx.peerDirB, 0o700);
            }
        };

        try {
            const endpoint1 = "https://home-a-v1.tailnet.ts.net";
            const endpoint2 = "https://home-a-v2.tailnet.ts.net";

            await fx.sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: endpoint1,
            });

            let e1ShouldFail = true;

            fx.setTransportHandler((request, payload, defaultReply) => {
                if (
                    request.endpoint.url === endpoint1 &&
                    payload.kind === "status" &&
                    e1ShouldFail
                ) {
                    return {
                        status: 503,
                        headers: {},
                        rawBody: new Uint8Array(0),
                    };
                }

                if (request.endpoint.url === endpoint2 && payload.kind === "verify") {
                    const reply = defaultReply();

                    // Sabotage persistence right after E2 verification succeeds so #persistConfigs throws STORAGE_DAMAGED.
                    if (isRoot) {
                        chmodSync(fx.configPath, 0o644);
                    } else {
                        chmodSync(fx.peerDirB, 0o500);
                    }

                    permissionsModified = true;

                    return reply;
                }

                return defaultReply();
            });

            fx.source.emit({
                sessionId: 88,
                linkId: fx.linkId,
                status: "working",
                occurredAt: fx.clock.now() + 10,
            });
            await fx.sender.flushPendingForTests();

            assert.equal(fx.clock.pendingSenderTimerCount(), 1);

            const attempt1 = fx.wireCalls.find(
                (call) => call.request.endpoint.url === endpoint1 && call.payload.kind === "status",
            )!;

            assert.equal(attempt1.payload.kind, "status");

            await assert.rejects(
                () =>
                    fx.sender.configureSend({
                        linkId: fx.linkId,
                        enabled: true,
                        endpoint: endpoint2,
                    }),
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "STORAGE_DAMAGED",
            );

            restorePermissions();

            assert.equal(fx.serviceB.storageFaulted, false);
            assert.equal(fx.sender.getSendView(fx.linkId).endpoint, endpoint1);
            assert.equal(fx.sender.getSendView(fx.linkId).pendingCount, 1);
            assert.equal(fx.readStoredConfig().send[fx.linkId]!.endpoint, endpoint1);
            assert.equal(
                fx.wireCalls.filter(
                    (call) =>
                        call.request.endpoint.url === endpoint2 && call.payload.kind === "status",
                ).length,
                0,
            );
            assert.equal(
                fx.clock.pendingSenderTimerCount(),
                1,
                "existing retry timer for unchanged endpoint E1 must remain armed after persist failure",
            );

            // Recover E1 and fire the still-intact fake retry timer: report delivers to E1 with exact ID and fresh nonce.
            e1ShouldFail = false;
            fx.clock.advance(5_000);
            await fx.sender.flushPendingForTests();

            assert.equal(
                fx.wireCalls.filter(
                    (call) =>
                        call.request.endpoint.url === endpoint2 && call.payload.kind === "status",
                ).length,
                0,
            );
            assert.equal(fx.acceptedByA.length, 1);
            assert.equal(fx.acceptedByA[0]!.endpoint, endpoint1);
            assert.equal(fx.acceptedByA[0]!.payload.reportId, attempt1.payload.reportId);
            assert.equal(fx.acceptedByA[0]!.payload.epoch, attempt1.payload.epoch);
            assert.equal(fx.acceptedByA[0]!.payload.seq, attempt1.payload.seq);
            assert.notEqual(fx.acceptedByA[0]!.nonce, attempt1.nonce);

            const finalView = fx.sender.getSendView(fx.linkId);

            assert.equal(finalView.endpoint, endpoint1);
            assert.equal(finalView.pendingCount, 0);
            assert.equal(finalView.deliveredCount, 1);
        } finally {
            restorePermissions();
            fx.dispose();
        }
    });

    test("switching endpoint while old delivery attempt is in flight aborts old attempt and delivers to new endpoint", async () => {
        const fx = createEndpointRetryFixture();
        const e1AttemptStarted = createDeferred<void>();
        const releaseE1Attempt = createDeferred<void>();
        let e1Aborted = false;

        try {
            const endpoint1 = "https://home-a-v1.tailnet.ts.net";
            const endpoint2 = "https://home-a-v2.tailnet.ts.net";

            await fx.sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: endpoint1,
            });

            fx.setTransportHandler(async (request, payload, defaultReply) => {
                if (request.endpoint.url === endpoint1 && payload.kind === "status") {
                    assert.ok(request.signal !== undefined);
                    e1AttemptStarted.resolve();
                    request.signal.addEventListener(
                        "abort",
                        () => {
                            e1Aborted = true;
                            releaseE1Attempt.resolve();
                        },
                        { once: true },
                    );
                    await releaseE1Attempt.promise;

                    throw new PeerProtocolError("TRANSPORT_ABORTED", 503, "Aborted by test.");
                }

                return defaultReply();
            });

            fx.source.emit({
                sessionId: 99,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: fx.clock.now() + 10,
            });

            await e1AttemptStarted.promise;

            const attempt1 = fx.wireCalls.find(
                (call) => call.request.endpoint.url === endpoint1 && call.payload.kind === "status",
            )!;

            assert.equal(attempt1.payload.kind, "status");

            await fx.sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: endpoint2,
            });

            assert.equal(e1Aborted, true);

            await fx.sender.flushPendingForTests();

            assert.equal(fx.acceptedByA.length, 1);
            assert.equal(fx.acceptedByA[0]!.endpoint, endpoint2);
            assert.equal(fx.acceptedByA[0]!.payload.reportId, attempt1.payload.reportId);
            assert.equal(fx.acceptedByA[0]!.payload.epoch, attempt1.payload.epoch);
            assert.equal(fx.acceptedByA[0]!.payload.seq, attempt1.payload.seq);
            assert.notEqual(fx.acceptedByA[0]!.nonce, attempt1.nonce);

            const finalView = fx.sender.getSendView(fx.linkId);

            assert.equal(finalView.endpoint, endpoint2);
            assert.equal(finalView.pendingCount, 0);
            assert.equal(finalView.deliveredCount, 1);
        } finally {
            releaseE1Attempt.resolve();
            fx.dispose();
        }
    });
});
