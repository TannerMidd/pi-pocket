/**
 * Focused concurrency tests for `PeerReportSender.configureSend`:
 *
 * 1. Source events accepted while a re-configure verify handshake is paused advance `nextSeq`
 *    monotonically; committing the re-configure preserves the live `nextSeq` with zero duplicate
 *    `reportId`s or sequence rewinds (in memory and in `reports-config.json`).
 * 2. A newer `configureSend({ enabled: true, endpoint: E2 })` supersedes an earlier paused
 *    `configureSend({ enabled: true, endpoint: E1 })` — aborting E1 and rejecting E1 even when
 *    E1's transport ignores `AbortSignal` and resolves after E2 commits.
 * 3. `configureSend({ enabled: false })` arriving while `configureSend({ enabled: true })` is
 *    paused succeeds immediately and prevents the stale handshake from enabling or writing
 *    `reports-config.json`, even if E1's transport ignores `AbortSignal` and resolves later.
 */
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { after, describe, test } from "node:test";
import { PeerProtocolError } from "../src/server/peers/limits.ts";
import type { PeerReportSender } from "../src/server/peers/reports-sender.ts";
import {
    createDeferred,
    createPeerReportHarness,
    type PeerReportHarness,
} from "./peer-test-helpers.ts";

const tempDirs: string[] = [];

after(() => {
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

type ConcurrencyFixture = PeerReportHarness & { readonly sender: PeerReportSender };

function createConcurrencyFixture(): ConcurrencyFixture {
    const harness = createPeerReportHarness({
        tempDirPrefix: "pocket-reports-conc-",
        tempDirs,
        defaultActiveRuns: 1,
    });
    const sender = harness.createSender();

    return {
        ...harness,
        sender,
    };
}

describe("PeerReportSender configureSend concurrency", () => {
    test("preserves live nextSeq advanced by source events while a re-configure handshake is in flight", async () => {
        const fx = createConcurrencyFixture();
        const verifyStarted = createDeferred<void>();
        const releaseVerify = createDeferred<void>();
        let reconfigPromise: Promise<unknown> | undefined;

        try {
            const endpoint1 = "https://home-a.tailnet.ts.net";
            const endpoint2 = "https://home-a-v2.tailnet.ts.net";

            await fx.sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: endpoint1,
            });

            // Deliver seq=1 before starting the re-configure handshake.
            fx.source.emit({
                sessionId: 10,
                linkId: fx.linkId,
                status: "working",
                occurredAt: fx.clock.now() + 1,
            });
            await fx.sender.flushPendingForTests();

            const beforeReconfig = fx.readStoredConfig().send[fx.linkId]!;

            assert.equal(beforeReconfig.nextSeq, 2);

            // Pause only the verify handshake for endpoint2 while allowing status deliveries to proceed.
            fx.setTransportHandler(async (request, payload, defaultReply) => {
                if (payload.kind === "verify" && request.endpoint.url === endpoint2) {
                    verifyStarted.resolve();
                    await releaseVerify.promise;
                }

                return defaultReply();
            });

            reconfigPromise = fx.sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: endpoint2,
            });

            await verifyStarted.promise;

            // Emit two more events while the re-configure verify handshake is paused in flight.
            fx.source.emit({
                sessionId: 11,
                linkId: fx.linkId,
                status: "waiting",
                occurredAt: fx.clock.now() + 2,
            });
            fx.source.emit({
                sessionId: 12,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: fx.clock.now() + 3,
            });
            await fx.sender.flushPendingForTests();

            // Live persisted nextSeq has already advanced to 4 while re-configure is still paused.
            assert.equal(fx.readStoredConfig().send[fx.linkId]!.nextSeq, 4);

            // Let the re-configure handshake finish and commit.
            releaseVerify.resolve();

            const updatedView = (await reconfigPromise) as {
                readonly enabled: boolean;
                readonly endpoint: string | null;
            };

            assert.equal(updatedView.enabled, true);
            assert.equal(updatedView.endpoint, endpoint2);

            // Persisted config must keep the same epoch and MUST NOT rewind nextSeq back to 2.
            const afterReconfig = fx.readStoredConfig().send[fx.linkId]!;

            assert.equal(afterReconfig.endpoint, endpoint2);
            assert.equal(afterReconfig.epoch, beforeReconfig.epoch);
            assert.equal(afterReconfig.nextSeq, 4);

            // Subsequent events must continue strictly monotonically (seq 4, 5) to endpoint2.
            fx.source.emit({
                sessionId: 13,
                linkId: fx.linkId,
                status: "working",
                occurredAt: fx.clock.now() + 4,
            });
            fx.source.emit({
                sessionId: 14,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: fx.clock.now() + 5,
            });
            await fx.sender.flushPendingForTests();

            const statusCalls = fx.wireCalls.filter((call) => call.payload.kind === "status");
            const payloads = statusCalls.map((call) => {
                assert.equal(call.payload.kind, "status");

                return call.payload;
            });

            assert.deepEqual(
                payloads.map((payload) => payload.seq),
                [1, 2, 3, 4, 5],
            );
            assert.equal(new Set(payloads.map((payload) => payload.epoch)).size, 1);
            assert.equal(new Set(payloads.map((payload) => payload.reportId)).size, 5);
            assert.deepEqual(
                fx.delivered.map((event) => event.disposition),
                ["accepted", "accepted", "accepted", "accepted", "accepted"],
            );
            assert.equal(statusCalls[3]!.request.endpoint.url, endpoint2);
            assert.equal(statusCalls[4]!.request.endpoint.url, endpoint2);
            assert.equal(fx.readStoredConfig().send[fx.linkId]!.nextSeq, 6);
        } finally {
            releaseVerify.resolve();

            if (reconfigPromise !== undefined) {
                await Promise.allSettled([reconfigPromise]);
            }

            fx.dispose();
        }
    });

    test("newer configureSend(E2) supersedes paused configureSend(E1) even if E1 ignores AbortSignal and resolves later", async () => {
        const fx = createConcurrencyFixture();
        const e1Started = createDeferred<void>();
        const releaseE1 = createDeferred<void>();
        let e1Promise: Promise<unknown> | undefined;

        try {
            const endpoint1 = "https://home-a-1.tailnet.ts.net";
            const endpoint2 = "https://home-a-2.tailnet.ts.net";
            let e1Signal: AbortSignal | undefined;

            fx.setTransportHandler(async (request, payload, defaultReply) => {
                if (payload.kind === "verify" && request.endpoint.url === endpoint1) {
                    e1Signal = request.signal;
                    e1Started.resolve();
                    // Deliberately ignore request.signal and resolve cleanly after latch release.
                    await releaseE1.promise;

                    return defaultReply();
                }

                return defaultReply();
            });

            e1Promise = fx.sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: endpoint1,
            });

            await e1Started.promise;

            // Newer owner choice arrives while E1 is paused and completes immediately.
            const e2View = await fx.sender.configureSend({
                linkId: fx.linkId,
                enabled: true,
                endpoint: endpoint2,
            });

            assert.equal(e2View.enabled, true);
            assert.equal(e2View.endpoint, endpoint2);
            assert.equal(e1Signal?.aborted, true);

            // Emit an event on E2 before E1's stale transport resolves so E2's nextSeq advances to 2.
            fx.source.emit({
                sessionId: 20,
                linkId: fx.linkId,
                status: "working",
                occurredAt: fx.clock.now() + 1,
            });
            await fx.sender.flushPendingForTests();

            const storedBeforeE1Settles = fx.readStoredConfig().send[fx.linkId]!;

            assert.equal(storedBeforeE1Settles.endpoint, endpoint2);
            assert.equal(storedBeforeE1Settles.nextSeq, 2);

            // Release E1 so its transport resolves cleanly AFTER E2 committed.
            releaseE1.resolve();

            await assert.rejects(
                () => e1Promise!,
                (error: unknown) =>
                    error instanceof PeerProtocolError && error.code === "GENERATION_MISMATCH",
            );

            // E2's live view, persisted endpoint, epoch, and nextSeq must be completely untouched.
            assert.equal(fx.sender.getSendView(fx.linkId).endpoint, endpoint2);
            assert.deepEqual(fx.readStoredConfig().send[fx.linkId], storedBeforeE1Settles);

            // Subsequent status event still delivers directly to E2 with seq=2 (no extra verify, no E1 clobber).
            const callsBeforeSecondEvent = fx.wireCalls.length;

            fx.source.emit({
                sessionId: 21,
                linkId: fx.linkId,
                status: "done",
                outcome: "done",
                occurredAt: fx.clock.now() + 2,
            });
            await fx.sender.flushPendingForTests();

            const newCalls = fx.wireCalls.slice(callsBeforeSecondEvent);

            assert.equal(newCalls.length, 1);
            assert.equal(newCalls[0]!.payload.kind, "status");
            assert.equal(newCalls[0]!.request.endpoint.url, endpoint2);

            if (newCalls[0]!.payload.kind === "status") {
                assert.equal(newCalls[0]!.payload.seq, 2);
                assert.equal(newCalls[0]!.payload.epoch, storedBeforeE1Settles.epoch);
            }
        } finally {
            releaseE1.resolve();

            if (e1Promise !== undefined) {
                await Promise.allSettled([e1Promise]);
            }

            fx.dispose();
        }
    });

    test("configureSend(false) supersedes paused configureSend(true) and blocks stale enable or disk writes", async () => {
        // Sub-case A: link initially unconfigured (reports-config.json does not exist yet).
        {
            const fx = createConcurrencyFixture();
            const verifyStarted = createDeferred<void>();
            const releaseVerify = createDeferred<void>();
            let enablePromise: Promise<unknown> | undefined;

            try {
                const endpoint = "https://home-a.tailnet.ts.net";
                let verifySignal: AbortSignal | undefined;

                fx.setTransportHandler(async (request, payload, defaultReply) => {
                    if (payload.kind === "verify") {
                        verifySignal = request.signal;
                        verifyStarted.resolve();
                        // Deliberately ignore AbortSignal and resolve cleanly after disable.
                        await releaseVerify.promise;
                    }

                    return defaultReply();
                });

                enablePromise = fx.sender.configureSend({
                    linkId: fx.linkId,
                    enabled: true,
                    endpoint,
                });

                await verifyStarted.promise;

                const disabledView = await fx.sender.configureSend({
                    linkId: fx.linkId,
                    enabled: false,
                });

                assert.equal(disabledView.enabled, false);
                assert.equal(verifySignal?.aborted, true);
                assert.equal(existsSync(fx.configPath), false);

                releaseVerify.resolve();

                await assert.rejects(
                    () => enablePromise!,
                    (error: unknown) =>
                        error instanceof PeerProtocolError && error.code === "GENERATION_MISMATCH",
                );

                assert.equal(fx.sender.getSendView(fx.linkId).enabled, false);
                assert.equal(existsSync(fx.configPath), false);

                const callsAfterDisable = fx.wireCalls.length;

                fx.source.emit({
                    sessionId: 30,
                    linkId: fx.linkId,
                    status: "done",
                    outcome: "done",
                    occurredAt: fx.clock.now() + 1,
                });
                await fx.sender.flushPendingForTests();
                assert.equal(fx.wireCalls.length, callsAfterDisable);
            } finally {
                releaseVerify.resolve();

                if (enablePromise !== undefined) {
                    await Promise.allSettled([enablePromise]);
                }

                fx.dispose();
            }
        }

        // Sub-case B: link previously enabled, re-configure paused, then disabled before handshake resolves.
        {
            const fx = createConcurrencyFixture();
            const verifyStarted = createDeferred<void>();
            const releaseVerify = createDeferred<void>();
            let reconfigPromise: Promise<unknown> | undefined;

            try {
                const endpoint1 = "https://home-a-1.tailnet.ts.net";
                const endpoint2 = "https://home-a-2.tailnet.ts.net";

                await fx.sender.configureSend({
                    linkId: fx.linkId,
                    enabled: true,
                    endpoint: endpoint1,
                });
                assert.equal(existsSync(fx.configPath), true);

                fx.setTransportHandler(async (request, payload, defaultReply) => {
                    if (payload.kind === "verify" && request.endpoint.url === endpoint2) {
                        verifyStarted.resolve();
                        await releaseVerify.promise;
                    }

                    return defaultReply();
                });

                reconfigPromise = fx.sender.configureSend({
                    linkId: fx.linkId,
                    enabled: true,
                    endpoint: endpoint2,
                });

                await verifyStarted.promise;

                const disabledView = await fx.sender.configureSend({
                    linkId: fx.linkId,
                    enabled: false,
                });

                assert.equal(disabledView.enabled, false);

                releaseVerify.resolve();

                await assert.rejects(
                    () => reconfigPromise!,
                    (error: unknown) =>
                        error instanceof PeerProtocolError && error.code === "GENERATION_MISMATCH",
                );

                assert.equal(fx.sender.getSendView(fx.linkId).enabled, false);
                assert.equal(fx.readStoredConfig().send[fx.linkId], undefined);

                const callsAfterDisable = fx.wireCalls.length;

                fx.source.emit({
                    sessionId: 31,
                    linkId: fx.linkId,
                    status: "done",
                    outcome: "done",
                    occurredAt: fx.clock.now() + 2,
                });
                await fx.sender.flushPendingForTests();
                assert.equal(fx.wireCalls.length, callsAfterDisable);
            } finally {
                releaseVerify.resolve();

                if (reconfigPromise !== undefined) {
                    await Promise.allSettled([reconfigPromise]);
                }

                fx.dispose();
            }
        }
    });
});
