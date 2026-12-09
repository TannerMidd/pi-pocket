// Deterministic fake-clock unit tests for ExternalServeDiscoveryCacheCore and BoundedOsLookupGate:
// - Positive/negative cache TTL and forced-refresh minimum-interval burst throttling.
// - Mixed concurrent single-flight coalescing (ordinary+forced, forced+ordinary, forced+forced).
// - Cooldown anchored at completion time rather than start time.
// - Safe invalidation (cache/throttle reset, in-flight abort, stale completion suppression).
// - Strict identity isolation (no cross-identity cache reuse, throttling, or clobbering).
// - Bounded pending OS-lookup permit gating persisting across runs and invalidations.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
    BoundedOsLookupGate,
    EXTERNAL_SERVE_FORCE_REFRESH_MIN_INTERVAL_MS,
    EXTERNAL_SERVE_MAX_PENDING_OS_LOOKUPS,
    ExternalServeDiscoveryCacheCore,
    type ExternalServeCacheRunnerInput,
} from "../src/server/peers/external-serve-cache.ts";
import type { BeginSelfProbeAttempt } from "../src/server/peers/external-serve-discovery.ts";
import {
    generateEphemeralPeerIdentity,
    type PeerPublicIdentity,
} from "../src/server/peers/identity.ts";
import type { Clock } from "../src/server/peers/limits.ts";
import type { DefaultPeerEndpoint } from "../src/server/peers/pairing-defaults.ts";

interface FakeClock extends Clock {
    advance(ms: number): void;
    set(ms: number): void;
}

function createFakeClock(initialMs = 10_000): FakeClock {
    let nowMs = initialMs;

    return {
        now(): number {
            return nowMs;
        },
        advance(ms: number): void {
            nowMs += ms;
        },
        set(ms: number): void {
            nowMs = ms;
        },
    };
}

interface Deferred<T> {
    readonly promise: Promise<T>;
    resolve(value: T): void;
    reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
    let resolveFn!: (value: T) => void;
    let rejectFn!: (error: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
    });

    return {
        promise,
        resolve: resolveFn,
        reject: rejectFn,
    };
}

function makeEndpoint(host: string): DefaultPeerEndpoint {
    return Object.freeze({
        url: `https://${host}.tailnet.ts.net`,
        source: "discovered",
        transportMode: "https",
        accessMode: "tailscale-serve",
        accessLabel: "Tailscale Serve",
        tlsTerminatingTunnel: null,
    });
}

const noopBeginSelfProbeAttempt: BeginSelfProbeAttempt = () => ({
    nonce: "0".repeat(32),
    verifyResponse: () => false,
    dispose: () => {},
});

function makePublicIdentity(): PeerPublicIdentity {
    return generateEphemeralPeerIdentity().publicIdentity();
}

describe("BoundedOsLookupGate", () => {
    test("normalizes constructor bounds, caps permits, and makes release idempotent", () => {
        const defaultGate = new BoundedOsLookupGate();

        assert.equal(defaultGate.maxPending, EXTERNAL_SERVE_MAX_PENDING_OS_LOOKUPS);
        assert.equal(defaultGate.pendingCount, 0);

        const nonFiniteNaN = new BoundedOsLookupGate(Number.NaN);
        const nonFiniteInf = new BoundedOsLookupGate(Number.POSITIVE_INFINITY);
        const nonFiniteNegInf = new BoundedOsLookupGate(Number.NEGATIVE_INFINITY);
        const negativeGate = new BoundedOsLookupGate(-5);
        const fractionalGate = new BoundedOsLookupGate(2.9);

        assert.equal(nonFiniteNaN.maxPending, EXTERNAL_SERVE_MAX_PENDING_OS_LOOKUPS);
        assert.equal(nonFiniteInf.maxPending, EXTERNAL_SERVE_MAX_PENDING_OS_LOOKUPS);
        assert.equal(nonFiniteNegInf.maxPending, EXTERNAL_SERVE_MAX_PENDING_OS_LOOKUPS);
        assert.equal(negativeGate.maxPending, 0);
        assert.equal(negativeGate.tryAcquire(), null);
        assert.equal(fractionalGate.maxPending, 2);

        const release1 = defaultGate.tryAcquire();
        const release2 = defaultGate.tryAcquire();
        const rejected = defaultGate.tryAcquire();

        assert.ok(release1 !== null);
        assert.ok(release2 !== null);
        assert.equal(rejected, null);
        assert.equal(defaultGate.pendingCount, 2);

        // Idempotent release decrements at most once and never drives pendingCount negative.
        release1();
        release1();
        assert.equal(defaultGate.pendingCount, 1);

        const release3 = defaultGate.tryAcquire();

        assert.ok(release3 !== null);
        assert.equal(defaultGate.pendingCount, 2);
        assert.equal(defaultGate.tryAcquire(), null);

        release2();
        release3();
        release3();
        assert.equal(defaultGate.pendingCount, 0);
    });
});

describe("ExternalServeDiscoveryCacheCore", () => {
    test("caches positive values within TTL and throttles repeated forceRefresh bursts", async () => {
        const clock = createFakeClock(1_000);
        const identity = makePublicIdentity();
        const ep1 = makeEndpoint("node-a-1");
        const ep2 = makeEndpoint("node-a-2");
        const ep3 = makeEndpoint("node-a-3");
        const responses: Array<DefaultPeerEndpoint | null> = [ep1, ep2, ep3];
        let runCount = 0;

        const cache = new ExternalServeDiscoveryCacheCore(
            async () => {
                runCount += 1;

                return responses.shift() ?? null;
            },
            {
                clock,
                positiveCacheTtlMs: 30_000,
                negativeCacheTtlMs: 10_000,
                forceRefreshMinIntervalMs: EXTERNAL_SERVE_FORCE_REFRESH_MIN_INTERVAL_MS,
            },
        );

        // Initial ordinary resolve populates positive cache.
        const first = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
        });

        assert.deepEqual(first, ep1);
        assert.equal(runCount, 1);
        assert.deepEqual(cache.peek(identity.fingerprint), ep1);

        // Subsequent ordinary resolve within TTL hits cache without running discovery.
        clock.advance(500);
        const hit = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
        });

        assert.deepEqual(hit, ep1);
        assert.equal(runCount, 1);

        // First forced refresh after an ordinary run executes immediately.
        clock.advance(100);
        const forced1 = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.deepEqual(forced1, ep2);
        assert.equal(runCount, 2);

        // Immediate repeated forced refresh burst within cooldown returns cached ep2 with 0 runs.
        const burst0 = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        clock.advance(1_999);
        const burst1999 = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.deepEqual(burst0, ep2);
        assert.deepEqual(burst1999, ep2);
        assert.equal(runCount, 2);

        // At exact >= forceRefreshMinIntervalMs boundary, forced refresh runs and picks up ep3.
        clock.advance(1);
        const forced2 = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.deepEqual(forced2, ep3);
        assert.equal(runCount, 3);
        assert.deepEqual(cache.peek(identity.fingerprint), ep3);

        // Advancing past positiveCacheTtlMs expires peek() and triggers a fresh ordinary run.
        clock.advance(30_000);
        assert.equal(cache.peek(identity.fingerprint), null);
    });

    test("throttles repeated forceRefresh bursts on negative (null) cached outcomes and recovers after cooldown", async () => {
        const clock = createFakeClock(5_000);
        const identity = makePublicIdentity();
        const recovered = makeEndpoint("recovered");
        let runCount = 0;

        const cache = new ExternalServeDiscoveryCacheCore(
            async () => {
                runCount += 1;

                return runCount === 1 ? null : recovered;
            },
            {
                clock,
                positiveCacheTtlMs: 30_000,
                negativeCacheTtlMs: 10_000,
                forceRefreshMinIntervalMs: 2_000,
            },
        );

        const initial = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.equal(initial, null);
        assert.equal(runCount, 1);

        // Immediate burst within cooldown returns cached null with 0 extra runs.
        const burst1 = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        clock.advance(1_999);
        const burst2 = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.equal(burst1, null);
        assert.equal(burst2, null);
        assert.equal(runCount, 1);

        // Advancing past forceRefreshMinIntervalMs allows recovery to positive endpoint.
        clock.advance(1);
        const afterCooldown = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.deepEqual(afterCooldown, recovered);
        assert.equal(runCount, 2);
        assert.deepEqual(cache.peek(identity.fingerprint), recovered);
    });

    test("coalesces mixed concurrent requests for the same identity/generation into one run", async () => {
        const clock = createFakeClock(20_000);
        const identity = makePublicIdentity();
        const ep1 = makeEndpoint("mixed-1");
        const ep2 = makeEndpoint("mixed-2");
        const ep3 = makeEndpoint("mixed-3");
        const deferreds: Array<Deferred<DefaultPeerEndpoint | null>> = [];
        let runCount = 0;

        const cache = new ExternalServeDiscoveryCacheCore(
            async () => {
                runCount += 1;
                const deferred = createDeferred<DefaultPeerEndpoint | null>();

                deferreds.push(deferred);

                return await deferred.promise;
            },
            {
                clock,
                positiveCacheTtlMs: 30_000,
                negativeCacheTtlMs: 10_000,
                forceRefreshMinIntervalMs: 2_000,
            },
        );

        // 1) Ordinary in-flight + concurrent forceRefresh: true -> 1 run, engages forced cooldown.
        const ordinary1 = cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
        });
        const forcedJoin = cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.equal(runCount, 1);
        clock.advance(250);
        deferreds[0]!.resolve(ep1);

        const [resOrdinary1, resForcedJoin] = await Promise.all([ordinary1, forcedJoin]);

        assert.deepEqual(resOrdinary1, ep1);
        assert.deepEqual(resForcedJoin, ep1);
        assert.equal(runCount, 1);

        // Immediate forced refresh right after mixed completion must be throttled!
        clock.advance(1);
        const postMixedForced = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.deepEqual(postMixedForced, ep1);
        assert.equal(runCount, 1);

        // 2) Forced in-flight + concurrent ordinary -> 1 run, both get fresh ep2 (not stale ep1).
        clock.advance(2_000);
        const forced2 = cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });
        const ordinaryJoin = cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
        });

        assert.equal(runCount, 2);
        deferreds[1]!.resolve(ep2);

        const [resForced2, resOrdinaryJoin] = await Promise.all([forced2, ordinaryJoin]);

        assert.deepEqual(resForced2, ep2);
        assert.deepEqual(resOrdinaryJoin, ep2);
        assert.equal(runCount, 2);

        // 3) Multiple concurrent forceRefresh: true -> 1 single run.
        clock.advance(2_000);
        const forcedA = cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });
        const forcedB = cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });
        const forcedC = cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.equal(runCount, 3);
        deferreds[2]!.resolve(ep3);

        const results = await Promise.all([forcedA, forcedB, forcedC]);

        assert.deepEqual(results, [ep3, ep3, ep3]);
        assert.equal(runCount, 3);
    });

    test("anchors forced-refresh cooldown at completion time rather than start time", async () => {
        const clock = createFakeClock(10_000);
        const identity = makePublicIdentity();
        const recovered = makeEndpoint("post-timeout");
        const firstRun = createDeferred<DefaultPeerEndpoint | null>();
        let runCount = 0;

        const cache = new ExternalServeDiscoveryCacheCore(
            async () => {
                runCount += 1;

                if (runCount === 1) {
                    return await firstRun.promise;
                }

                return recovered;
            },
            {
                clock,
                forceRefreshMinIntervalMs: 2_000,
            },
        );

        // Start forced run at t = 10_000; it takes 1,800ms before timing out to null at t = 11_800.
        const pending = cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        clock.advance(1_800);
        firstRun.resolve(null);
        assert.equal(await pending, null);
        assert.equal(runCount, 1);

        // 1ms after completion (t = 11_801): still throttled.
        clock.advance(1);
        assert.equal(
            await cache.resolve({
                expectedIdentity: identity,
                beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
                forceRefresh: true,
            }),
            null,
        );
        assert.equal(runCount, 1);

        // Past start + 2_000 (t = 12_500) and right before completedAt + 2_000 (t = 13_799): still throttled.
        clock.set(13_799);
        assert.equal(
            await cache.resolve({
                expectedIdentity: identity,
                beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
                forceRefresh: true,
            }),
            null,
        );
        assert.equal(runCount, 1);

        // Exactly at completedAt + 2_000 (t = 13_800): cooldown elapsed, new run starts.
        clock.set(13_800);
        const afterWindow = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.deepEqual(afterWindow, recovered);
        assert.equal(runCount, 2);
    });

    test("invalidate clears cache and throttle, aborts in-flight run, and suppresses stale completion", async () => {
        const clock = createFakeClock(30_000);
        const identity = makePublicIdentity();
        const ep1 = makeEndpoint("inv-1");
        const ep2 = makeEndpoint("inv-2");
        const staleEp = makeEndpoint("inv-stale");
        const epFresh = makeEndpoint("inv-fresh");
        let runCount = 0;
        let activeDeferred: Deferred<DefaultPeerEndpoint | null> | null = null;
        const capturedSignals: AbortSignal[] = [];

        const cache = new ExternalServeDiscoveryCacheCore(
            async (input) => {
                runCount += 1;
                capturedSignals.push(input.signal);

                if (activeDeferred !== null) {
                    const d = activeDeferred;

                    activeDeferred = null;

                    return await d.promise;
                }

                if (runCount === 1) {
                    return ep1;
                }

                if (runCount === 2) {
                    return ep2;
                }

                return epFresh;
            },
            {
                clock,
                positiveCacheTtlMs: 30_000,
                negativeCacheTtlMs: 10_000,
                forceRefreshMinIntervalMs: 2_000,
            },
        );

        // Populate positive cache + forced throttle.
        assert.deepEqual(
            await cache.resolve({
                expectedIdentity: identity,
                beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
                forceRefresh: true,
            }),
            ep1,
        );
        assert.equal(runCount, 1);
        assert.deepEqual(cache.peek(identity.fingerprint), ep1);

        // Invalidate clears cache and forced-refresh throttle so immediate next forced refresh runs.
        cache.invalidate();
        assert.equal(cache.peek(identity.fingerprint), null);

        assert.deepEqual(
            await cache.resolve({
                expectedIdentity: identity,
                beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
                forceRefresh: true,
            }),
            ep2,
        );
        assert.equal(runCount, 2);

        // Invalidate while a forced run is in-flight: aborts signal and prevents stale caching/throttling.
        cache.invalidate();
        const inFlightDeferred = createDeferred<DefaultPeerEndpoint | null>();

        activeDeferred = inFlightDeferred;
        const staleRunPromise = cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.equal(runCount, 3);
        const staleSignal = capturedSignals[2]!;

        assert.equal(staleSignal.aborted, false);

        cache.invalidate();
        assert.equal(staleSignal.aborted, true);

        // Stale run later settles with a positive endpoint, but must NOT populate cache or throttle.
        inFlightDeferred.resolve(staleEp);
        assert.deepEqual(await staleRunPromise, staleEp);
        assert.equal(cache.peek(identity.fingerprint), null);

        // Next forced refresh runs immediately (not throttled by the invalidated stale run).
        const freshResult = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.deepEqual(freshResult, epFresh);
        assert.equal(runCount, 4);
        assert.deepEqual(cache.peek(identity.fingerprint), epFresh);
    });

    test("isolates cache, throttle, and in-flight runs across distinct identities", async () => {
        const clock = createFakeClock(50_000);
        const idA = makePublicIdentity();
        const idB = makePublicIdentity();
        const epA1 = makeEndpoint("id-a-1");
        const epAStale = makeEndpoint("id-a-stale");
        const epB1 = makeEndpoint("id-b-1");
        const epB2 = makeEndpoint("id-b-2");
        const epB3 = makeEndpoint("id-b-3");

        const calls: Array<{
            readonly fingerprint: string;
            readonly signal: AbortSignal;
            readonly deferred: Deferred<DefaultPeerEndpoint | null>;
        }> = [];

        const cache = new ExternalServeDiscoveryCacheCore(
            async (input) => {
                const deferred = createDeferred<DefaultPeerEndpoint | null>();

                calls.push({
                    fingerprint: input.expectedIdentity.fingerprint,
                    signal: input.signal,
                    deferred,
                });

                return await deferred.promise;
            },
            {
                clock,
                positiveCacheTtlMs: 30_000,
                negativeCacheTtlMs: 10_000,
                forceRefreshMinIntervalMs: 2_000,
            },
        );

        // 1) Cache and throttle Identity A.
        const pA1 = cache.resolve({
            expectedIdentity: idA,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        calls[0]!.deferred.resolve(epA1);
        assert.deepEqual(await pA1, epA1);
        assert.deepEqual(cache.peek(idA.fingerprint), epA1);
        assert.equal(cache.peek(idB.fingerprint), null);

        // Ordinary request for Identity B never reuses A's cached endpoint.
        const pB1 = cache.resolve({
            expectedIdentity: idB,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
        });

        assert.equal(calls.length, 2);
        assert.equal(calls[1]!.fingerprint, idB.fingerprint);
        calls[1]!.deferred.resolve(epB1);
        assert.deepEqual(await pB1, epB1);

        // Re-cache + throttle A, then ensure forced request for B is never throttled by A's cooldown.
        const pA2 = cache.resolve({
            expectedIdentity: idA,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        calls[2]!.deferred.resolve(epA1);
        assert.deepEqual(await pA2, epA1);

        const pB2 = cache.resolve({
            expectedIdentity: idB,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.equal(calls.length, 4);
        assert.equal(calls[3]!.fingerprint, idB.fingerprint);
        calls[3]!.deferred.resolve(epB2);
        assert.deepEqual(await pB2, epB2);

        // 2) Identity B arriving while Identity A is in-flight aborts A and prevents late clobbering.
        cache.invalidate();
        const pAInFlight = cache.resolve({
            expectedIdentity: idA,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            forceRefresh: true,
        });

        assert.equal(calls.length, 5);
        const callA = calls[4]!;

        assert.equal(callA.signal.aborted, false);

        const pBSupersede = cache.resolve({
            expectedIdentity: idB,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
        });

        assert.equal(callA.signal.aborted, true);
        assert.equal(calls.length, 6);
        const callB = calls[5]!;

        assert.equal(callB.fingerprint, idB.fingerprint);
        assert.equal(callB.signal.aborted, false);

        // B completes first and populates cache for B.
        callB.deferred.resolve(epB3);
        assert.deepEqual(await pBSupersede, epB3);
        assert.deepEqual(cache.peek(idB.fingerprint), epB3);

        // A settles late with a stale value; B's cache must remain untouched.
        callA.deferred.resolve(epAStale);
        assert.deepEqual(await pAInFlight, epAStale);
        assert.deepEqual(cache.peek(idB.fingerprint), epB3);
        assert.equal(cache.peek(idA.fingerprint), null);
    });

    test("preserves BoundedOsLookupGate permits across invalidations and runs until settled", async () => {
        const clock = createFakeClock(70_000);
        const identity = makePublicIdentity();
        const epRecovered = makeEndpoint("os-gate-recovered");
        const unsettledReleases: Array<() => void> = [];
        const acquireOutcomes: boolean[] = [];

        const cache = new ExternalServeDiscoveryCacheCore(
            async (input: ExternalServeCacheRunnerInput) => {
                const release = input.osLookupGate.tryAcquire();

                acquireOutcomes.push(release !== null);

                if (release === null) {
                    return null;
                }

                // Simulate a timed-out OS lookup whose libuv call remains unsettled after run ends.
                unsettledReleases.push(release);

                return unsettledReleases.length >= 3 ? epRecovered : null;
            },
            {
                clock,
                maxPendingOsLookups: 2,
                forceRefreshMinIntervalMs: 2_000,
            },
        );

        assert.equal(cache.pendingOsLookupCount, 0);

        // Run 1 acquires permit #1 and leaves it unsettled.
        assert.equal(
            await cache.resolve({
                expectedIdentity: identity,
                beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            }),
            null,
        );
        assert.equal(cache.pendingOsLookupCount, 1);

        // Invalidate must NOT reset pending OS lookup permits.
        cache.invalidate();
        assert.equal(cache.pendingOsLookupCount, 1);

        // Run 2 acquires permit #2 (reaches cap of 2).
        assert.equal(
            await cache.resolve({
                expectedIdentity: identity,
                beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            }),
            null,
        );
        assert.equal(cache.pendingOsLookupCount, 2);

        // Run 3 after invalidate cannot acquire a 3rd OS lookup permit while 2 remain unsettled.
        cache.invalidate();
        assert.equal(
            await cache.resolve({
                expectedIdentity: identity,
                beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            }),
            null,
        );
        assert.equal(cache.pendingOsLookupCount, 2);
        assert.deepEqual(acquireOutcomes, [true, true, false]);

        // Settle permit #1 (calling release twice to confirm idempotency) -> pending drops to 1.
        unsettledReleases[0]!();
        unsettledReleases[0]!();
        assert.equal(cache.pendingOsLookupCount, 1);

        // Run 4 can now acquire a permit again and succeed.
        cache.invalidate();
        const recovered = await cache.resolve({
            expectedIdentity: identity,
            beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
        });

        assert.deepEqual(recovered, epRecovered);
        assert.equal(cache.pendingOsLookupCount, 2);
        assert.deepEqual(acquireOutcomes, [true, true, false, true]);

        // Settle all remaining permits cleanly back to 0.
        unsettledReleases[1]!();
        unsettledReleases[2]!();
        unsettledReleases[2]!();
        assert.equal(cache.pendingOsLookupCount, 0);
    });

    test("fails closed on null inputs or runner errors and honors disabled cooldown (0ms)", async () => {
        const clock = createFakeClock(90_000);
        const identity = makePublicIdentity();
        const ep = makeEndpoint("zero-cooldown");
        let runCount = 0;

        const cache = new ExternalServeDiscoveryCacheCore(
            async () => {
                runCount += 1;

                if (runCount === 1) {
                    throw new Error("simulated failure");
                }

                return ep;
            },
            {
                clock,
                forceRefreshMinIntervalMs: 0,
            },
        );

        // Null identity / probe helper returns null without invoking runner.
        assert.equal(
            await cache.resolve({
                expectedIdentity: null,
                beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
            }),
            null,
        );
        assert.equal(
            await cache.resolve({
                expectedIdentity: identity,
                beginSelfProbeAttempt: null,
            }),
            null,
        );
        assert.equal(runCount, 0);
        assert.equal(cache.peek(null), null);

        // Runner error fails closed to null.
        assert.equal(
            await cache.resolve({
                expectedIdentity: identity,
                beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
                forceRefresh: true,
            }),
            null,
        );
        assert.equal(runCount, 1);

        // With forceRefreshMinIntervalMs === 0, immediate forced refresh is not throttled.
        assert.deepEqual(
            await cache.resolve({
                expectedIdentity: identity,
                beginSelfProbeAttempt: noopBeginSelfProbeAttempt,
                forceRefresh: true,
            }),
            ep,
        );
        assert.equal(runCount, 2);
    });
});
