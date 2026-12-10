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
import { chmodSync, rmSync } from "node:fs";
import { after, describe, test } from "node:test";
import { PeerProtocolError } from "../src/server/peers/limits.ts";
import { encodePeerReportAck } from "../src/server/peers/reports-codec.ts";
import type { PeerReportSender } from "../src/server/peers/reports-sender.ts";
import { PeerService } from "../src/server/peers/service.ts";
import { PEER_REQUEST_HEADER, PEER_RESPONSE_HEADER } from "../src/server/peers/wire.ts";
import {
    createDeferred,
    createPeerReportHarness,
    makeTempDir as makeTrackedTempDir,
    type PeerReportHarness,
} from "./peer-test-helpers.ts";

const tempDirs: string[] = [];

after(() => {
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

const makeTempDir = (prefix: string): string => makeTrackedTempDir(prefix, tempDirs);

type EndpointRetryFixture = PeerReportHarness & { readonly sender: PeerReportSender };

function createEndpointRetryFixture(): EndpointRetryFixture {
    const harness = createPeerReportHarness({
        tempDirPrefix: "pocket-reports-ep-retry-",
        tempDirs,
        defaultActiveRuns: 1,
        senderDefaults: {
            retryBaseMs: 1_000,
            retryMaxMs: 8_000,
        },
    });
    const sender = harness.createSender();

    return {
        ...harness,
        sender,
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
