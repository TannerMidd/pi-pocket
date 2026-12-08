/**
 * Live M5 session eligibility and dispatch/retry re-check tests for `PeerReportSender` and
 * `createAppReportSourceAdapter` (`src/server/peers/reports-sender.ts`).
 *
 * Fixture disclosure:
 * - Uses inert in-memory transport, fake clock/timers, disposable temp dirs, and fake
 *   `PocketApp` subjects backed by real `PeerService` instances.
 * - Never touches live hosts, real sockets, real micro-VMs, or external networks.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
import { PeerProtocolError } from "../src/server/peers/limits.ts";
import { parsePairingString } from "../src/server/peers/pairing.ts";
import {
    encodePeerReportAck,
    parsePeerReportPayload,
    type PeerReportAckDisposition,
    type PeerReportStatusPayload,
    type PeerReportWirePayload,
} from "../src/server/peers/reports-codec.ts";
import {
    createAppReportSourceAdapter,
    type PeerReportDeliveryEvent,
    PeerReportSender,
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
import { PEER_REQUEST_HEADER } from "../src/server/peers/wire.ts";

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

interface Latch {
    readonly promise: Promise<void>;
    release(): void;
}

function makeLatch(): Latch {
    let releaseFn: (() => void) | undefined;
    const promise = new Promise<void>((resolve) => {
        releaseFn = resolve;
    });

    return {
        promise,
        release() {
            releaseFn?.();
        },
    };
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

interface FakeAppHarness {
    readonly app: PocketApp;
    readonly subjects: Map<number, PeerSessionSubject>;
    readonly busySet: Set<number>;
    readonly pendingApprovals: Map<number, number>;
    readonly subagentRoots: Map<number, number>;
    setPeerServiceEnabled(enabled: boolean): void;
    emitEvent(name: string, data: unknown): void;
    emitApproval(cid: number): void;
}

function createFakeAppHarness(serviceB: PeerService, clock: FakeClockWithTimers): FakeAppHarness {
    const eventHandlers = new Map<string, Set<(data: unknown) => void>>();
    const approvalObservers = new Set<(change: unknown) => void>();
    const subjects = new Map<number, PeerSessionSubject>();
    const busySet = new Set<number>();
    const pendingApprovals = new Map<number, number>();
    const subagentRoots = new Map<number, number>();
    let serviceVisible = true;

    const app = {
        now: () => clock.now(),
        rootOf: (cid: unknown) => subagentRoots.get(Number(cid)) ?? cid,
        isBusy: (cid: unknown) => busySet.has(Number(cid)),
        peerService: () => (serviceVisible && serviceB.enabled ? serviceB : undefined),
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

    return {
        app,
        subjects,
        busySet,
        pendingApprovals,
        subagentRoots,
        setPeerServiceEnabled(enabled) {
            serviceVisible = enabled;
        },
        emitEvent(name, data) {
            for (const fn of eventHandlers.get(name) ?? []) {
                fn(data);
            }
        },
        emitApproval(cid) {
            for (const fn of approvalObservers) {
                fn({ event: "pending", request: { conversationId: cid } });
            }
        },
    };
}

interface RecordedWireCall {
    readonly request: PeerTransportRequest;
    readonly payload: PeerReportWirePayload;
    readonly nonce: string;
}

interface EligibilityFixture {
    readonly clock: FakeClockWithTimers;
    readonly dirB: string;
    readonly serviceA: PeerService;
    readonly serviceB: PeerService;
    readonly linkId: string;
    readonly appHarness: FakeAppHarness;
    readonly wireCalls: RecordedWireCall[];
    readonly delivered: PeerReportDeliveryEvent[];
    senderPendingTimerCount(): number;
    setTransportHandler(
        fn: (
            request: PeerTransportRequest,
            payload: PeerReportWirePayload,
            defaultReply: () => PeerTransportResponse,
        ) => Promise<PeerTransportResponse> | PeerTransportResponse,
    ): void;
    createSender(): PeerReportSender;
    dispose(): void;
}

function createEligibilityFixture(
    options: { readonly ceiling?: PeerCeiling } = {},
): EligibilityFixture {
    const clock = createFakeClockWithTimers();
    const dirA = makeTempDir("pocket-reports-elig-a-");
    const dirB = makeTempDir("pocket-reports-elig-b-");
    const lifecycleListeners = new Set<(event: PeerLifecycleEvent) => void>();

    const serviceA = new PeerService({
        dataDir: dirA,
        displayName: "Home A",
        clock,
        timers: clock.timers,
    });
    const serviceB = new PeerService({
        dataDir: dirB,
        displayName: "Remote B",
        clock,
        timers: clock.timers,
        onLifecycleEvent: (event) => {
            for (const listener of [...lifecycleListeners]) {
                listener(event);
            }
        },
    });

    serviceA.enable();
    serviceB.enable();

    const ceiling =
        options.ceiling ??
        ceilingFromPreset("drive", {
            folders: [],
            models: ["faux/faux-1"],
            allowApprove: true,
            allowAgents: true,
        });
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

    const incoming = serviceB.confirmPendingPairing(
        redeemed.pendingConfirmation.linkId,
        redeemed.pendingConfirmation.callerFingerprint,
    );

    const appHarness = createFakeAppHarness(serviceB, clock);
    const wireCalls: RecordedWireCall[] = [];
    const delivered: PeerReportDeliveryEvent[] = [];
    const seenReportIds = new Set<string>();

    const makeSignedAck = (request: PeerTransportRequest): PeerTransportResponse => {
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
        async send(request) {
            const payload = parsePeerReportPayload(request.rawBody);
            const rawNonce = request.headers[PEER_REQUEST_HEADER.nonce];
            const nonce = typeof rawNonce === "string" ? rawNonce : "";

            wireCalls.push({ request, payload, nonce });

            const defaultReply = () => makeSignedAck(request);

            if (customHandler !== undefined) {
                return await customHandler(request, payload, defaultReply);
            }

            return defaultReply();
        },
    };

    const senders = new Set<PeerReportSender>();
    const activeSenderTimers = new Set<unknown>();
    const senderTimers: PeerServiceTimer = {
        setTimeout(fn, ms) {
            let handle: unknown;

            handle = clock.timers.setTimeout(() => {
                activeSenderTimers.delete(handle);
                fn();
            }, ms);
            activeSenderTimers.add(handle);

            return handle;
        },
        clearTimeout(handle) {
            activeSenderTimers.delete(handle);
            clock.timers.clearTimeout(handle);
        },
    };

    return {
        clock,
        dirB,
        serviceA,
        serviceB,
        linkId: incoming.linkId,
        appHarness,
        wireCalls,
        delivered,
        senderPendingTimerCount: () => activeSenderTimers.size,
        setTransportHandler(fn) {
            customHandler = fn;
        },
        createSender() {
            const sender = new PeerReportSender({
                dataDir: dirB,
                service: serviceB,
                transport,
                source: createAppReportSourceAdapter(appHarness.app),
                clock,
                timers: senderTimers,
                retryBaseMs: 1_000,
                retryMaxMs: 8_000,
                maxAttempts: 4,
                onDeliveryEvent: (event) => delivered.push(event),
            });
            const listener = (event: PeerLifecycleEvent) => sender.handleLifecycleEvent(event);

            lifecycleListeners.add(listener);
            senders.add(sender);

            const originalDispose = sender.dispose.bind(sender);

            sender.dispose = () => {
                lifecycleListeners.delete(listener);
                senders.delete(sender);
                originalDispose();
            };

            return sender;
        },
        dispose() {
            for (const sender of [...senders]) {
                sender.dispose();
            }

            serviceA.dispose();
            serviceB.dispose();
        },
    };
}

describe("PeerReportSender live M5 eligibility and dispatch/retry re-checks", () => {
    test("(a) normal -> sandboxOnly narrowing + opt-back-in excludes historic ordinary sessions and delivers verified bound sandboxes", async () => {
        const fx = createEligibilityFixture();
        const sender = fx.createSender();
        const adapter = createAppReportSourceAdapter(fx.appHarness.app);
        const observed: PeerReportSourceEvent[] = [];
        const unsub = adapter.observe((event) => observed.push(event));

        try {
            const origin = { linkId: fx.linkId, principalId: peerPrincipalId(fx.linkId) };

            // 10: historic same-link ordinary session (non-sandbox)
            fx.appHarness.subjects.set(10, {
                sessionId: 10,
                exists: true,
                removed: false,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: false,
                peerOrigin: origin,
            });
            // 11: unrelated ordinary local session (must NEVER report even on Drive)
            fx.appHarness.subjects.set(11, {
                sessionId: 11,
                exists: true,
                removed: false,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: false,
                peerOrigin: undefined,
            });
            // 20: verified bound Gondolin sandbox for this link
            fx.appHarness.subjects.set(20, {
                sessionId: 20,
                exists: true,
                removed: false,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: true,
                peerOrigin: origin,
                peerSandboxLinkId: fx.linkId,
            });
            // 21: unbound/stale Gondolin workspace for this link (no peerSandboxLinkId)
            fx.appHarness.subjects.set(21, {
                sessionId: 21,
                exists: true,
                removed: false,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: true,
                peerOrigin: origin,
            });

            fx.appHarness.busySet.add(10);
            fx.appHarness.busySet.add(11);
            fx.appHarness.busySet.add(20);
            fx.appHarness.busySet.add(21);

            // Before narrowing (normal Drive link): only historic ordinary session 10 is eligible.
            assert.equal(adapter.isSessionEligibleForLink(10, fx.linkId), true);
            assert.equal(adapter.isSessionEligibleForLink(11, fx.linkId), false);
            assert.equal(adapter.isSessionEligibleForLink(20, fx.linkId), false);
            assert.equal(adapter.isSessionEligibleForLink(21, fx.linkId), false);
            assert.equal(adapter.countActiveEligibleRuns(fx.linkId), 1);

            await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });

            fx.appHarness.emitEvent("run.started", { conversationId: 10, session: 10 });
            fx.appHarness.emitEvent("run.started", { conversationId: 11, session: 11 });
            fx.appHarness.emitEvent("run.started", { conversationId: 20, session: 20 });
            await sender.flushPendingForTests();

            assert.equal(fx.delivered.length, 1);
            assert.equal(fx.delivered[0]!.sessionId, 10);

            const preNarrowStatus = fx.wireCalls.filter(
                (call): call is RecordedWireCall & { readonly payload: PeerReportStatusPayload } =>
                    call.payload.kind === "status",
            );

            assert.equal(preNarrowStatus.length, 1);
            assert.equal(preNarrowStatus[0]!.payload.activeRuns, 1);

            // Narrow incoming link to sandboxOnly: true — lifecycle cancels reports.
            const narrowedCeiling = ceilingFromPreset("orchestrate", {
                folders: [],
                models: ["faux/faux-1"],
                allowApprove: true,
                allowAgents: true,
                sandboxOnly: true,
            });

            fx.serviceB.narrowIncomingLink(fx.linkId, narrowedCeiling);
            assert.equal(sender.getSendView(fx.linkId).enabled, false);

            // Opt back into reports after narrowing to sandboxOnly.
            await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });

            observed.length = 0;
            fx.wireCalls.length = 0;
            fx.delivered.length = 0;

            // Historic ordinary session 10 & unbound workspace 21 are now excluded everywhere.
            assert.equal(adapter.isSessionEligibleForLink(10, fx.linkId), false);
            assert.equal(adapter.isSessionEligibleForLink(11, fx.linkId), false);
            assert.equal(adapter.isSessionEligibleForLink(21, fx.linkId), false);
            assert.equal(adapter.isSessionEligibleForLink(20, fx.linkId), true);
            assert.equal(adapter.countActiveEligibleRuns(fx.linkId), 1);

            // Historic ordinary session 10 events (run.started, approval, run.ended) emit and send NOTHING.
            fx.appHarness.emitEvent("run.started", { conversationId: 10, session: 10 });
            fx.appHarness.pendingApprovals.set(10, 1);
            fx.appHarness.emitApproval(10);
            fx.appHarness.emitEvent("run.ended", {
                conversationId: 10,
                session: 10,
                outcome: "done",
            });
            fx.appHarness.emitEvent("run.started", { conversationId: 21, session: 21 });
            await sender.flushPendingForTests();

            assert.equal(observed.length, 0);
            assert.equal(fx.wireCalls.length, 0);
            assert.equal(fx.delivered.length, 0);

            // Verified bound sandbox session 20 IS eligible and delivers with activeRuns === 1.
            fx.appHarness.emitEvent("run.started", { conversationId: 20, session: 20 });
            fx.appHarness.busySet.delete(20);
            fx.appHarness.emitEvent("run.ended", {
                conversationId: 20,
                session: 20,
                outcome: "done",
            });
            await sender.flushPendingForTests();

            assert.equal(observed.length, 2);
            assert.deepEqual(
                observed.map((event) => ({ sessionId: event.sessionId, status: event.status })),
                [
                    { sessionId: 20, status: "working" },
                    { sessionId: 20, status: "done" },
                ],
            );
            assert.deepEqual(
                fx.delivered.map((event) => ({ sessionId: event.sessionId, status: event.status })),
                [
                    { sessionId: 20, status: "working" },
                    { sessionId: 20, status: "done" },
                ],
            );

            const postNarrowStatuses = fx.wireCalls.filter(
                (call): call is RecordedWireCall & { readonly payload: PeerReportStatusPayload } =>
                    call.payload.kind === "status",
            );

            assert.equal(postNarrowStatuses.length, 2);
            assert.equal(postNarrowStatuses[0]!.payload.sessionId, 20);
            assert.equal(postNarrowStatuses[0]!.payload.activeRuns, 1);
            assert.equal(postNarrowStatuses[1]!.payload.sessionId, 20);
            assert.equal(postNarrowStatuses[1]!.payload.activeRuns, 0);

            // Fail closed when peerService() is unavailable.
            fx.appHarness.setPeerServiceEnabled(false);
            assert.equal(adapter.isSessionEligibleForLink(20, fx.linkId), false);
            assert.equal(adapter.countActiveEligibleRuns(fx.linkId), 0);
        } finally {
            unsub();
            fx.dispose();
        }
    });

    test("(b) excludes removed, foreign-link, unbound, PiP, subagent/internal, missing, and forbidden-workspace resources", async () => {
        const fx = createEligibilityFixture();
        const sender = fx.createSender();
        const adapter = createAppReportSourceAdapter(fx.appHarness.app);
        const observed: PeerReportSourceEvent[] = [];
        const unsub = adapter.observe((event) => observed.push(event));

        try {
            const foreignLinkId = "f".repeat(32);
            const ownOrigin = { linkId: fx.linkId, principalId: peerPrincipalId(fx.linkId) };
            const foreignOrigin = {
                linkId: foreignLinkId,
                principalId: peerPrincipalId(foreignLinkId),
            };

            const excludedSubjects: PeerSessionSubject[] = [
                // 30: missing
                {
                    sessionId: 30,
                    exists: false,
                    removed: false,
                    isSubagentOrInternal: false,
                    isPip: false,
                    isWorkspace: false,
                    peerOrigin: ownOrigin,
                },
                // 31: removed
                {
                    sessionId: 31,
                    exists: true,
                    removed: true,
                    isSubagentOrInternal: false,
                    isPip: false,
                    isWorkspace: false,
                    peerOrigin: ownOrigin,
                },
                // 32: foreign-link ordinary session
                {
                    sessionId: 32,
                    exists: true,
                    removed: false,
                    isSubagentOrInternal: false,
                    isPip: false,
                    isWorkspace: false,
                    peerOrigin: foreignOrigin,
                },
                // 33: foreign-link bound sandbox
                {
                    sessionId: 33,
                    exists: true,
                    removed: false,
                    isSubagentOrInternal: false,
                    isPip: false,
                    isWorkspace: true,
                    peerOrigin: foreignOrigin,
                    peerSandboxLinkId: foreignLinkId,
                },
                // 34: unbound workspace with own origin
                {
                    sessionId: 34,
                    exists: true,
                    removed: false,
                    isSubagentOrInternal: false,
                    isPip: false,
                    isWorkspace: true,
                    peerOrigin: ownOrigin,
                },
                // 35: forged peerSandboxLinkId pointing to foreign link
                {
                    sessionId: 35,
                    exists: true,
                    removed: false,
                    isSubagentOrInternal: false,
                    isPip: false,
                    isWorkspace: true,
                    peerOrigin: ownOrigin,
                    peerSandboxLinkId: foreignLinkId,
                },
                // 36: forged unowned sandbox (no peerOrigin)
                {
                    sessionId: 36,
                    exists: true,
                    removed: false,
                    isSubagentOrInternal: false,
                    isPip: false,
                    isWorkspace: true,
                    peerOrigin: undefined,
                    peerSandboxLinkId: fx.linkId,
                },
                // 37: PiP session with own origin
                {
                    sessionId: 37,
                    exists: true,
                    removed: false,
                    isSubagentOrInternal: false,
                    isPip: true,
                    isWorkspace: false,
                    peerOrigin: ownOrigin,
                },
                // 38: subagent/internal session
                {
                    sessionId: 38,
                    exists: true,
                    removed: false,
                    isSubagentOrInternal: true,
                    isPip: false,
                    isWorkspace: false,
                    peerOrigin: ownOrigin,
                },
                // 39: forged principalId mismatch
                {
                    sessionId: 39,
                    exists: true,
                    removed: false,
                    isSubagentOrInternal: false,
                    isPip: false,
                    isWorkspace: false,
                    peerOrigin: {
                        linkId: fx.linkId,
                        principalId: peerPrincipalId(foreignLinkId),
                    },
                },
                // 40: ordinary local session (no peerOrigin) even on Drive link
                {
                    sessionId: 40,
                    exists: true,
                    removed: false,
                    isSubagentOrInternal: false,
                    isPip: false,
                    isWorkspace: false,
                    peerOrigin: undefined,
                },
                // 41: workspace session with peerSandboxLinkId on non-sandboxOnly link
                {
                    sessionId: 41,
                    exists: true,
                    removed: false,
                    isSubagentOrInternal: false,
                    isPip: false,
                    isWorkspace: true,
                    peerOrigin: ownOrigin,
                    peerSandboxLinkId: fx.linkId,
                },
            ];

            for (const subject of excludedSubjects) {
                fx.appHarness.subjects.set(subject.sessionId, subject);
                fx.appHarness.busySet.add(subject.sessionId);
            }

            // Also test subagent conversation routing (conversationId !== session, rootOf !== cid)
            fx.appHarness.subagentRoots.set(9001, 40);

            await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });
            fx.wireCalls.length = 0;

            for (const subject of excludedSubjects) {
                assert.equal(
                    adapter.isSessionEligibleForLink(subject.sessionId, fx.linkId),
                    false,
                    `session ${subject.sessionId} must be ineligible on normal link`,
                );
                fx.appHarness.emitEvent("run.started", {
                    conversationId: subject.sessionId,
                    session: subject.sessionId,
                });
                fx.appHarness.pendingApprovals.set(subject.sessionId, 1);
                fx.appHarness.emitApproval(subject.sessionId);
                fx.appHarness.emitEvent("run.ended", {
                    conversationId: subject.sessionId,
                    session: subject.sessionId,
                    outcome: "done",
                });
            }

            fx.appHarness.emitEvent("run.started", { conversationId: 9001, session: 40 });
            fx.appHarness.emitApproval(9001);
            await sender.flushPendingForTests();

            assert.equal(adapter.countActiveEligibleRuns(fx.linkId), 0);
            assert.equal(observed.length, 0);
            assert.equal(fx.wireCalls.length, 0);
            assert.equal(fx.delivered.length, 0);

            // Narrow to sandboxOnly and verify all forbidden/removed/foreign/PiP/subagent/unbound stay excluded
            // (session 41 becomes eligible ONLY because it is a verified own-link bound sandbox).
            fx.serviceB.narrowIncomingLink(
                fx.linkId,
                ceilingFromPreset("orchestrate", {
                    folders: [],
                    models: ["faux/faux-1"],
                    sandboxOnly: true,
                }),
            );

            for (const subject of excludedSubjects) {
                const expected = subject.sessionId === 41;

                assert.equal(
                    adapter.isSessionEligibleForLink(subject.sessionId, fx.linkId),
                    expected,
                    `session ${subject.sessionId} eligibility on sandboxOnly link`,
                );
            }

            assert.equal(adapter.countActiveEligibleRuns(fx.linkId), 1);
        } finally {
            unsub();
            fx.dispose();
        }
    });

    test("(c1) drops queued report before retry when session becomes removed or ineligible during backoff", async () => {
        const fx = createEligibilityFixture();
        const sender = fx.createSender();

        try {
            const origin = { linkId: fx.linkId, principalId: peerPrincipalId(fx.linkId) };

            fx.appHarness.subjects.set(10, {
                sessionId: 10,
                exists: true,
                removed: false,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: false,
                peerOrigin: origin,
            });
            fx.appHarness.subjects.set(12, {
                sessionId: 12,
                exists: true,
                removed: false,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: false,
                peerOrigin: origin,
            });
            fx.appHarness.busySet.add(10);
            fx.appHarness.busySet.add(12);

            await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });
            fx.wireCalls.length = 0;

            let failFirstStatus = true;

            fx.setTransportHandler((_request, payload, defaultReply) => {
                if (payload.kind === "status" && failFirstStatus) {
                    failFirstStatus = false;

                    throw new PeerProtocolError(
                        "TRANSPORT_ERROR",
                        503,
                        "Simulated transient outage.",
                    );
                }

                return defaultReply();
            });

            // Enqueue session 10 (fails transiently -> retry timer scheduled) and session 12 behind it.
            fx.appHarness.emitEvent("run.started", { conversationId: 10, session: 10 });
            fx.appHarness.emitEvent("run.started", { conversationId: 12, session: 12 });
            await sender.flushPendingForTests();

            assert.equal(fx.wireCalls.length, 1);
            assert.equal(fx.wireCalls[0]!.payload.kind, "status");
            assert.equal(fx.wireCalls[0]!.payload.sessionId, 10);
            assert.equal(fx.delivered.length, 0);
            assert.equal(sender.getSendView(fx.linkId).pendingCount, 2);
            assert.equal(fx.senderPendingTimerCount(), 1);

            // Session 10 is deleted/removed before the retry timer fires.
            fx.appHarness.subjects.set(10, {
                sessionId: 10,
                exists: true,
                removed: true,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: false,
                peerOrigin: origin,
            });

            // Fire retry timer and flush.
            fx.clock.advance(1_000);
            await sender.flushPendingForTests();

            const statusCalls = fx.wireCalls.filter(
                (call): call is RecordedWireCall & { readonly payload: PeerReportStatusPayload } =>
                    call.payload.kind === "status",
            );

            // Session 10 was NOT retried; only initial failed attempt for 10 + delivered attempt for 12 occurred.
            assert.deepEqual(
                statusCalls.map((call) => call.payload.sessionId),
                [10, 12],
            );
            assert.deepEqual(
                fx.delivered.map((event) => event.sessionId),
                [12],
            );
            assert.equal(sender.getSendView(fx.linkId).pendingCount, 0);
            assert.equal(fx.senderPendingTimerCount(), 0);
        } finally {
            fx.dispose();
        }
    });

    test("(c2) drops queued report after paused verify handshake when session becomes ineligible before signing/sending", async () => {
        const fx = createEligibilityFixture();
        const sender1 = fx.createSender();
        const verifyStarted = makeLatch();
        const verifyRelease = makeLatch();

        try {
            const origin = { linkId: fx.linkId, principalId: peerPrincipalId(fx.linkId) };

            fx.appHarness.subjects.set(10, {
                sessionId: 10,
                exists: true,
                removed: false,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: false,
                peerOrigin: origin,
            });
            fx.appHarness.subjects.set(12, {
                sessionId: 12,
                exists: true,
                removed: false,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: false,
                peerOrigin: origin,
            });

            await sender1.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });
            sender1.dispose();

            // Simulate restart: new sender has empty #verifiedEndpoints, so first queued item must run verify handshake.
            const sender2 = fx.createSender();

            fx.wireCalls.length = 0;

            let holdVerify = true;

            fx.setTransportHandler(async (_request, payload, defaultReply) => {
                if (payload.kind === "verify" && holdVerify) {
                    holdVerify = false;
                    verifyStarted.release();
                    await verifyRelease.promise;
                }

                return defaultReply();
            });

            fx.appHarness.emitEvent("run.started", { conversationId: 10, session: 10 });
            fx.appHarness.emitEvent("run.started", { conversationId: 12, session: 12 });

            // Wait until the zero-metadata verify handshake is actively paused in flight.
            await verifyStarted.promise;

            assert.equal(fx.wireCalls.length, 1);
            assert.equal(fx.wireCalls[0]!.payload.kind, "verify");

            // While verify handshake is awaiting, session 10 is deleted/removed.
            fx.appHarness.subjects.set(10, {
                sessionId: 10,
                exists: true,
                removed: true,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: false,
                peerOrigin: origin,
            });

            verifyRelease.release();
            await sender2.flushPendingForTests();

            // Verify handshake completed, ZERO status calls were sent for session 10, and session 12 delivered cleanly!
            assert.deepEqual(
                fx.wireCalls.map((call) =>
                    call.payload.kind === "verify"
                        ? { kind: "verify" }
                        : { kind: "status", sessionId: call.payload.sessionId },
                ),
                [{ kind: "verify" }, { kind: "status", sessionId: 12 }],
            );
            assert.deepEqual(
                fx.delivered.map((event) => event.sessionId),
                [12],
            );
            assert.equal(sender2.getSendView(fx.linkId).pendingCount, 0);
            assert.equal(fx.senderPendingTimerCount(), 0);
        } finally {
            verifyStarted.release();
            verifyRelease.release();
            fx.dispose();
        }
    });

    test("(c3) drops queued report before retry on sandboxOnly link when sandbox binding is lost during backoff", async () => {
        const fx = createEligibilityFixture({
            ceiling: ceilingFromPreset("orchestrate", {
                folders: [],
                models: ["faux/faux-1"],
                sandboxOnly: true,
            }),
        });
        const sender = fx.createSender();

        try {
            const origin = { linkId: fx.linkId, principalId: peerPrincipalId(fx.linkId) };

            fx.appHarness.subjects.set(20, {
                sessionId: 20,
                exists: true,
                removed: false,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: true,
                peerOrigin: origin,
                peerSandboxLinkId: fx.linkId,
            });
            fx.appHarness.busySet.add(20);

            await sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: "https://home-a.tailnet.ts.net",
            });
            fx.wireCalls.length = 0;

            let failOnce = true;

            fx.setTransportHandler((_request, payload, defaultReply) => {
                if (payload.kind === "status" && failOnce) {
                    failOnce = false;

                    return {
                        status: 429,
                        headers: {},
                        rawBody: Buffer.alloc(0),
                    };
                }

                return defaultReply();
            });

            fx.appHarness.emitEvent("run.started", { conversationId: 20, session: 20 });
            await sender.flushPendingForTests();

            assert.equal(fx.wireCalls.length, 1);
            assert.equal(fx.delivered.length, 0);
            assert.equal(sender.getSendView(fx.linkId).pendingCount, 1);

            // Sandbox binding is lost/destroyed before retry fires.
            fx.appHarness.subjects.set(20, {
                sessionId: 20,
                exists: true,
                removed: false,
                isSubagentOrInternal: false,
                isPip: false,
                isWorkspace: true,
                peerOrigin: origin,
            });

            fx.clock.advance(1_000);
            await sender.flushPendingForTests();

            // Zero retry attempts and zero deliveries; queue cleanly emptied.
            assert.equal(fx.wireCalls.length, 1);
            assert.equal(fx.delivered.length, 0);
            assert.equal(sender.getSendView(fx.linkId).pendingCount, 0);
            assert.equal(fx.senderPendingTimerCount(), 0);
        } finally {
            fx.dispose();
        }
    });
});
