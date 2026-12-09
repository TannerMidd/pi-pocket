// Deterministic scheduling regression tests for passive external Tailscale Serve discovery:
// - Lazy incremental yielding across local overlay addresses (working IPv4 skips slow IPv6 DNS).
// - Lazy incremental yielding across multiple PTR names in Tier 2 and Tier 3.
// - Failed-first candidate fallthrough to viable second PTR and viable IPv6 address.
// - Strict enforcement of `maxProbes`, `maxCandidates`, `maxPtrInspect`, and `totalBudgetMs`.
// - Per-candidate self-probe proof disposal invariant across failed, throwing, succeeding, and
//   aborted probe attempts.
// - `AbortSignal` cancellation propagation during Tier 2/3 DNS and probing.
// - `osLookupGate` backpressure while OS lookups hang past `dnsTimeoutMs`, Tier 2 fallthrough,
//   and permit release upon late settle/rejection.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
    canonicalizeIpAddress,
    normalizeTailscaleMagicDnsHostname,
    SelfProbeCoordinator,
    type LocalOverlayAddress,
    type VerifiedServeCandidate,
} from "../src/server/peers/external-serve-discovery.ts";
import {
    scheduleExternalServeDiscovery,
    withBoundedTimeout,
    type OsLookupGateLike,
    type ScheduleExternalServeDiscoveryParams,
} from "../src/server/peers/external-serve-scheduler.ts";
import type { Clock } from "../src/server/peers/limits.ts";
import type { DefaultPeerEndpoint } from "../src/server/peers/pairing-defaults.ts";

interface FakeClock extends Clock {
    advance(ms: number): void;
}

function createFakeClock(initialMs = 10_000): FakeClock {
    let currentMs = initialMs;

    return {
        now(): number {
            return currentMs;
        },
        advance(ms: number): void {
            currentMs += ms;
        },
    };
}

interface Deferred<T> {
    readonly promise: Promise<T>;
    resolve(value: T): void;
    reject(reason?: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
    let resolveFn!: (value: T) => void;
    let rejectFn!: (reason?: unknown) => void;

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

interface CountingOsGate extends OsLookupGateLike {
    readonly active: number;
    readonly peakActive: number;
    readonly acquireAttempts: number;
    readonly rejectedAcquires: number;
    readonly releases: number;
}

function createCountingOsGate(cap: number): CountingOsGate {
    let active = 0;
    let peakActive = 0;
    let acquireAttempts = 0;
    let rejectedAcquires = 0;
    let releases = 0;

    return {
        get active(): number {
            return active;
        },
        get peakActive(): number {
            return peakActive;
        },
        get acquireAttempts(): number {
            return acquireAttempts;
        },
        get rejectedAcquires(): number {
            return rejectedAcquires;
        },
        get releases(): number {
            return releases;
        },
        tryAcquire(): (() => void) | null {
            acquireAttempts += 1;

            if (active >= cap) {
                rejectedAcquires += 1;

                return null;
            }

            active += 1;
            peakActive = Math.max(peakActive, active);

            let released = false;

            return (): void => {
                if (released) {
                    return;
                }

                released = true;
                active -= 1;
                releases += 1;
            };
        },
    };
}

function makeEndpoint(url: string): DefaultPeerEndpoint {
    return Object.freeze({
        url,
        source: "discovered",
        transportMode: "https",
        accessMode: "tailscale-serve",
        accessLabel: "Tailscale Serve",
        tlsTerminatingTunnel: null,
    });
}

function createBaseParams(
    overrides: Partial<ScheduleExternalServeDiscoveryParams> = {},
): ScheduleExternalServeDiscoveryParams {
    const clock = overrides.clock ?? createFakeClock();

    return {
        localAddresses: [
            { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
            { address: "fd7a:115c:a1e0::10", family: 6, interfaceName: "tailscale0" },
        ],
        maxCandidates: 4,
        maxProbes: 4,
        maxPtrInspect: 8,
        dnsTimeoutMs: 600,
        probeTimeoutMs: 1_000,
        totalBudgetMs: 1_800,
        clock,
        canonicalizeIp: canonicalizeIpAddress,
        normalizeHostname: normalizeTailscaleMagicDnsHostname,
        osLookupService: async () => {
            throw new Error("ENOTFOUND");
        },
        osForwardLookup: async () => [],
        systemReverse: async () => [],
        systemForward: async () => [],
        tailscaleReverse: async () => [],
        tailscaleForward: async () => [],
        probeCandidate: async () => null,
        ...overrides,
    };
}

async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
}

describe("external-serve-scheduler: withBoundedTimeout", () => {
    test("returns null immediately without calling run when timeoutMs <= 0 or parentSignal aborted", async () => {
        let called = 0;

        const zeroResult = await withBoundedTimeout(async () => {
            called += 1;

            return "ok";
        }, 0);

        const negativeResult = await withBoundedTimeout(async () => {
            called += 1;

            return "ok";
        }, -5);

        const abortedController = new AbortController();

        abortedController.abort(new Error("pre-aborted"));

        const abortedResult = await withBoundedTimeout(
            async () => {
                called += 1;

                return "ok";
            },
            500,
            abortedController.signal,
        );

        assert.equal(zeroResult, null);
        assert.equal(negativeResult, null);
        assert.equal(abortedResult, null);
        assert.equal(called, 0);
    });

    test("propagates parentSignal abort to callSignal and absorbs late rejections cleanly", async () => {
        const parent = new AbortController();
        const started = createDeferred<void>();
        const deferred = createDeferred<string>();
        let observedSignal: AbortSignal | undefined;

        const promise = withBoundedTimeout(
            async (callSignal) => {
                observedSignal = callSignal;
                started.resolve();

                return await deferred.promise;
            },
            5_000,
            parent.signal,
        );

        await started.promise;

        assert.ok(observedSignal !== undefined);
        assert.equal(observedSignal.aborted, false);

        parent.abort(new Error("cancelled"));

        const result = await promise;

        assert.equal(result, null);
        assert.equal(observedSignal.aborted, true);

        // Late rejection after abort must not become an unhandled rejection.
        deferred.reject(new Error("late failure"));
        await flushMicrotasks();
    });

    test("aborts callSignal on timeout and resolves to null", async () => {
        const deferred = createDeferred<string>();
        let observedSignal: AbortSignal | undefined;

        const result = await withBoundedTimeout(async (callSignal) => {
            observedSignal = callSignal;

            return await deferred.promise;
        }, 15);

        assert.equal(result, null);
        assert.ok(observedSignal !== undefined);
        assert.equal(observedSignal.aborted, true);

        deferred.reject(new Error("late timeout failure"));
        await flushMicrotasks();
    });
});

describe("external-serve-scheduler: incremental scheduling", () => {
    test("1. working first IPv4 candidate succeeds immediately with 0 IPv6 DNS calls even when IPv6 DNS hangs", async () => {
        const clock = createFakeClock();
        const ipv4: LocalOverlayAddress = {
            address: "100.64.0.10",
            family: 4,
            interfaceName: "tailscale0",
        };
        const ipv6: LocalOverlayAddress = {
            address: "fd7a:115c:a1e0::10",
            family: 6,
            interfaceName: "tailscale0",
        };
        let ipv6DnsCalls = 0;
        const probedCandidates: VerifiedServeCandidate[] = [];

        const result = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [ipv4, ipv6],
                clock,
                osLookupService: async (address) => {
                    if (address === ipv6.address) {
                        ipv6DnsCalls += 1;
                        clock.advance(1_800);

                        return await new Promise<never>(() => {});
                    }

                    clock.advance(25);

                    return { hostname: "box.tail1234.ts.net", service: "https" };
                },
                osForwardLookup: async (hostname, family) => {
                    if (family === 6) {
                        ipv6DnsCalls += 1;
                        clock.advance(1_800);

                        return await new Promise<never>(() => {});
                    }

                    assert.equal(hostname, "box.tail1234.ts.net");
                    clock.advance(25);

                    return [ipv4.address];
                },
                systemReverse: async (address) => {
                    if (address === ipv6.address) {
                        ipv6DnsCalls += 1;
                    }

                    return [];
                },
                tailscaleReverse: async (address) => {
                    if (address === ipv6.address) {
                        ipv6DnsCalls += 1;
                    }

                    return [];
                },
                probeCandidate: async (candidate, timeoutMs) => {
                    probedCandidates.push(candidate);
                    assert.equal(timeoutMs, 1_000);
                    clock.advance(50);

                    return makeEndpoint(candidate.url);
                },
            }),
        );

        assert.deepEqual(result, makeEndpoint("https://box.tail1234.ts.net"));
        assert.equal(ipv6DnsCalls, 0);
        assert.equal(probedCandidates.length, 1);
        assert.equal(probedCandidates[0]?.address, ipv4.address);
        assert.equal(clock.now(), 10_100);
    });

    test("2a. Tier 2 multiple PTR names: working first PTR succeeds with 0 forward lookups for later slow PTRs", async () => {
        const clock = createFakeClock();
        const forwarded: string[] = [];

        const result = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                ],
                clock,
                systemReverse: async () => [
                    "fast.tail1234.ts.net",
                    "slow-one.tail1234.ts.net",
                    "slow-two.tail1234.ts.net",
                ],
                systemForward: async (hostname) => {
                    forwarded.push(hostname);

                    if (hostname !== "fast.tail1234.ts.net") {
                        clock.advance(600);

                        return await new Promise<never>(() => {});
                    }

                    clock.advance(20);

                    return ["100.64.0.10"];
                },
                probeCandidate: async (candidate) => {
                    clock.advance(30);

                    return makeEndpoint(candidate.url);
                },
            }),
        );

        assert.deepEqual(result, makeEndpoint("https://fast.tail1234.ts.net"));
        assert.deepEqual(forwarded, ["fast.tail1234.ts.net"]);
    });

    test("2b. Tier 3 multiple PTR names: working first PTR succeeds with 0 forward lookups for later slow PTRs", async () => {
        const clock = createFakeClock();
        const forwarded: string[] = [];

        const result = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                ],
                clock,
                tailscaleReverse: async () => [
                    "magic-first.tail1234.ts.net",
                    "magic-slow.tail1234.ts.net",
                ],
                tailscaleForward: async (hostname) => {
                    forwarded.push(hostname);

                    if (hostname !== "magic-first.tail1234.ts.net") {
                        clock.advance(600);

                        return await new Promise<never>(() => {});
                    }

                    clock.advance(15);

                    return ["100.64.0.10"];
                },
                probeCandidate: async (candidate) => {
                    clock.advance(25);

                    return makeEndpoint(candidate.url);
                },
            }),
        );

        assert.deepEqual(result, makeEndpoint("https://magic-first.tail1234.ts.net"));
        assert.deepEqual(forwarded, ["magic-first.tail1234.ts.net"]);
    });

    test("3a. failed-first PTR probe falls through to second PTR in same tier and succeeds", async () => {
        const clock = createFakeClock();
        const events: string[] = [];

        const result = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                ],
                clock,
                systemReverse: async () => {
                    events.push("sys-rev");

                    return ["stale.tail1234.ts.net", "live.tail1234.ts.net"];
                },
                systemForward: async (hostname) => {
                    events.push(`sys-fwd:${hostname}`);
                    clock.advance(10);

                    return ["100.64.0.10"];
                },
                tailscaleReverse: async () => {
                    events.push("ts-rev");

                    return [];
                },
                probeCandidate: async (candidate) => {
                    events.push(`probe:${candidate.hostname}`);
                    clock.advance(40);

                    if (candidate.hostname === "stale.tail1234.ts.net") {
                        return null;
                    }

                    return makeEndpoint(candidate.url);
                },
            }),
        );

        assert.deepEqual(result, makeEndpoint("https://live.tail1234.ts.net"));
        // Verify strict interleaving: first PTR is probed BEFORE second PTR forward lookup runs.
        assert.deepEqual(events, [
            "sys-rev",
            "sys-fwd:stale.tail1234.ts.net",
            "probe:stale.tail1234.ts.net",
            "sys-fwd:live.tail1234.ts.net",
            "probe:live.tail1234.ts.net",
        ]);
    });

    test("3b. failed IPv4 candidate probe falls through to IPv6 candidate and succeeds within total budget", async () => {
        const clock = createFakeClock();
        const events: string[] = [];

        const result = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                    { address: "fd7a:115c:a1e0::10", family: 6, interfaceName: "tailscale0" },
                ],
                clock,
                osLookupService: async (address) => {
                    events.push(`os-rev:${address}`);
                    clock.advance(50);

                    return { hostname: "dual.tail1234.ts.net", service: "https" };
                },
                osForwardLookup: async (_hostname, family) => {
                    events.push(`os-fwd:v${family}`);
                    clock.advance(50);

                    return family === 4 ? ["100.64.0.10"] : ["fd7a:115c:a1e0::10"];
                },
                probeCandidate: async (candidate, timeoutMs) => {
                    events.push(`probe:v${candidate.family}:${timeoutMs}`);

                    if (candidate.family === 4) {
                        clock.advance(700);

                        return null;
                    }

                    clock.advance(100);

                    return makeEndpoint(candidate.url);
                },
            }),
        );

        assert.deepEqual(result, makeEndpoint("https://dual.tail1234.ts.net"));
        assert.deepEqual(events, [
            "os-rev:100.64.0.10",
            "os-fwd:v4",
            "probe:v4:1000",
            "os-rev:fd7a:115c:a1e0::10",
            "os-fwd:v6",
            "probe:v6:900",
        ]);
    });

    test("4a. maxProbes < maxCandidates stops DNS immediately once maxProbes probes have been attempted", async () => {
        const clock = createFakeClock();
        const forwarded: string[] = [];
        const probed: string[] = [];

        const result = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                    { address: "fd7a:115c:a1e0::10", family: 6, interfaceName: "tailscale0" },
                ],
                maxCandidates: 4,
                maxProbes: 1,
                clock,
                systemReverse: async (address) => {
                    if (address === "fd7a:115c:a1e0::10") {
                        assert.fail("IPv6 reverse DNS must not run after maxProbes is exhausted");
                    }

                    return ["one.tail1234.ts.net", "two.tail1234.ts.net", "three.tail1234.ts.net"];
                },
                systemForward: async (hostname) => {
                    forwarded.push(hostname);

                    return ["100.64.0.10"];
                },
                probeCandidate: async (candidate) => {
                    probed.push(candidate.hostname);

                    return null;
                },
            }),
        );

        assert.equal(result, null);
        assert.deepEqual(forwarded, ["one.tail1234.ts.net"]);
        assert.deepEqual(probed, ["one.tail1234.ts.net"]);
    });

    test("4b. maxCandidates cap stops after maxCandidates confirmed candidates even when maxProbes is larger", async () => {
        const forwarded: string[] = [];
        const probed: string[] = [];

        const result = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                ],
                maxCandidates: 2,
                maxProbes: 5,
                systemReverse: async () => [
                    "c1.tail1234.ts.net",
                    "c2.tail1234.ts.net",
                    "c3.tail1234.ts.net",
                ],
                systemForward: async (hostname) => {
                    forwarded.push(hostname);

                    return ["100.64.0.10"];
                },
                probeCandidate: async (candidate) => {
                    probed.push(candidate.hostname);

                    return null;
                },
            }),
        );

        assert.equal(result, null);
        assert.deepEqual(forwarded, ["c1.tail1234.ts.net", "c2.tail1234.ts.net"]);
        assert.deepEqual(probed, ["c1.tail1234.ts.net", "c2.tail1234.ts.net"]);
    });

    test("4c. maxPtrInspect cap stops inspecting raw PTR records beyond cap", async () => {
        const forwarded: string[] = [];

        const result = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                ],
                maxCandidates: 4,
                maxProbes: 4,
                maxPtrInspect: 2,
                systemReverse: async () => [
                    "not-a-tailscale-host.example.com",
                    "p2.tail1234.ts.net",
                    "p3.tail1234.ts.net",
                    "p4.tail1234.ts.net",
                ],
                systemForward: async (hostname) => {
                    forwarded.push(hostname);

                    return ["100.64.0.10"];
                },
                probeCandidate: async () => null,
            }),
        );

        assert.equal(result, null);
        // Only the first 2 raw PTR records were inspected; p3 and p4 were sliced off.
        assert.deepEqual(forwarded, ["p2.tail1234.ts.net"]);
    });

    test("4d. totalBudgetMs cap clamps timeoutMs to remaining budget and stops before exceeding budget", async () => {
        const clock = createFakeClock(50_000);
        const timeoutsObserved: string[] = [];

        const result = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                    { address: "100.64.0.11", family: 4, interfaceName: "tailscale0" },
                    { address: "100.64.0.12", family: 4, interfaceName: "tailscale0" },
                ],
                maxCandidates: 4,
                maxProbes: 4,
                dnsTimeoutMs: 600,
                probeTimeoutMs: 1_000,
                totalBudgetMs: 1_800,
                clock,
                systemReverse: async (address, timeoutMs) => {
                    timeoutsObserved.push(`rev:${address}:${timeoutMs}`);
                    clock.advance(200);

                    return [`node-${address.split(".")[3]}.tail1234.ts.net`];
                },
                systemForward: async (hostname, _family, timeoutMs) => {
                    timeoutsObserved.push(`fwd:${hostname}:${timeoutMs}`);
                    clock.advance(150);

                    const suffix = hostname.slice("node-".length, hostname.indexOf("."));

                    return [`100.64.0.${suffix}`];
                },
                probeCandidate: async (candidate, timeoutMs) => {
                    timeoutsObserved.push(`probe:${candidate.hostname}:${timeoutMs}`);
                    clock.advance(950);

                    return null;
                },
            }),
        );

        assert.equal(result, null);
        // Addr 1: rev 600 (-200 -> 1600), fwd 600 (-150 -> 1450), probe 1000 (-950 -> 500)
        // Addr 2: rev 500 (-200 -> 300), fwd 300 (-150 -> 150), probe 150 (-950 -> 0)
        // Addr 3: budget exhausted (0ms remaining), never called!
        assert.deepEqual(timeoutsObserved, [
            "rev:100.64.0.10:600",
            "fwd:node-10.tail1234.ts.net:600",
            "probe:node-10.tail1234.ts.net:1000",
            "rev:100.64.0.11:500",
            "fwd:node-11.tail1234.ts.net:300",
            "probe:node-11.tail1234.ts.net:150",
        ]);
    });

    test("5. per-candidate proof disposal invariant holds across failed, throwing, succeeding, and aborted probes", async () => {
        const clock = createFakeClock();
        const coordinator = new SelfProbeCoordinator({ clock });
        let begun = 0;
        let disposed = 0;

        const runTrackedProbe = async (
            candidate: VerifiedServeCandidate,
            timeoutMs: number,
            mode: "fail" | "throw" | "succeed" | "abort",
            abortController?: AbortController,
        ): Promise<DefaultPeerEndpoint | null> => {
            const handle = coordinator.beginAttempt({
                candidateUrl: candidate.url,
                ttlMs: timeoutMs,
            });

            begun += 1;

            try {
                assert.equal(coordinator.pendingCount, 1);

                if (mode === "throw") {
                    throw new Error("simulated probe failure");
                }

                if (mode === "abort") {
                    abortController?.abort(new Error("abort during probe"));

                    return null;
                }

                if (mode === "fail") {
                    return null;
                }

                return makeEndpoint(candidate.url);
            } finally {
                handle.dispose();
                disposed += 1;
            }
        };

        // Run A: fail -> throw -> succeed across three PTRs.
        const modesA = new Map<string, "fail" | "throw" | "succeed">([
            ["first.tail1234.ts.net", "fail"],
            ["second.tail1234.ts.net", "throw"],
            ["third.tail1234.ts.net", "succeed"],
        ]);

        const resultA = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                ],
                clock,
                systemReverse: async () => [
                    "first.tail1234.ts.net",
                    "second.tail1234.ts.net",
                    "third.tail1234.ts.net",
                ],
                systemForward: async () => ["100.64.0.10"],
                probeCandidate: async (candidate, timeoutMs) =>
                    await runTrackedProbe(
                        candidate,
                        timeoutMs,
                        modesA.get(candidate.hostname) ?? "fail",
                    ),
            }),
        );

        assert.deepEqual(resultA, makeEndpoint("https://third.tail1234.ts.net"));
        assert.equal(begun, 3);
        assert.equal(disposed, 3);
        assert.equal(coordinator.pendingCount, 0);

        // Run B: aborted probe still disposes its attempt and stops subsequent probes.
        const abortController = new AbortController();
        let secondProbed = false;

        const resultB = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                ],
                clock,
                signal: abortController.signal,
                systemReverse: async () => ["abort-me.tail1234.ts.net", "never.tail1234.ts.net"],
                systemForward: async () => ["100.64.0.10"],
                probeCandidate: async (candidate, timeoutMs) => {
                    if (candidate.hostname === "never.tail1234.ts.net") {
                        secondProbed = true;
                    }

                    return await runTrackedProbe(candidate, timeoutMs, "abort", abortController);
                },
            }),
        );

        assert.equal(resultB, null);
        assert.equal(secondProbed, false);
        assert.equal(begun, 4);
        assert.equal(disposed, 4);
        assert.equal(coordinator.pendingCount, 0);
    });

    test("6a. AbortSignal cancellation during Tier 2 DNS propagates to callSignal and prevents subsequent work", async () => {
        const controller = new AbortController();
        const started = createDeferred<void>();
        const pendingReverse = createDeferred<readonly string[]>();
        let observedSignal: AbortSignal | undefined;
        let forwardCalls = 0;
        let tier3Calls = 0;
        let probeCalls = 0;

        const runPromise = scheduleExternalServeDiscovery(
            createBaseParams({
                signal: controller.signal,
                systemReverse: async (_address, _timeoutMs, callSignal) => {
                    observedSignal = callSignal;
                    started.resolve();

                    return await pendingReverse.promise;
                },
                systemForward: async () => {
                    forwardCalls += 1;

                    return ["100.64.0.10"];
                },
                tailscaleReverse: async () => {
                    tier3Calls += 1;

                    return [];
                },
                probeCandidate: async () => {
                    probeCalls += 1;

                    return null;
                },
            }),
        );

        await started.promise;

        assert.ok(observedSignal !== undefined);
        assert.equal(observedSignal.aborted, false);

        controller.abort(new Error("stop discovery"));

        const result = await runPromise;

        assert.equal(result, null);
        assert.equal(observedSignal.aborted, true);
        assert.equal(forwardCalls, 0);
        assert.equal(tier3Calls, 0);
        assert.equal(probeCalls, 0);

        pendingReverse.resolve(["late.tail1234.ts.net"]);
        await flushMicrotasks();
    });

    test("6b. AbortSignal cancellation during Tier 3 forward lookup propagates to callSignal and skips later PTRs/probes", async () => {
        const controller = new AbortController();
        const started = createDeferred<void>();
        const pendingForward = createDeferred<readonly string[]>();
        let observedSignal: AbortSignal | undefined;
        const forwarded: string[] = [];
        let probeCalls = 0;

        const runPromise = scheduleExternalServeDiscovery(
            createBaseParams({
                signal: controller.signal,
                tailscaleReverse: async () => ["first.tail1234.ts.net", "second.tail1234.ts.net"],
                tailscaleForward: async (hostname, _family, _timeoutMs, callSignal) => {
                    forwarded.push(hostname);
                    observedSignal = callSignal;
                    started.resolve();

                    return await pendingForward.promise;
                },
                probeCandidate: async () => {
                    probeCalls += 1;

                    return null;
                },
            }),
        );

        await started.promise;

        assert.ok(observedSignal !== undefined);
        assert.equal(observedSignal.aborted, false);

        controller.abort(new Error("stop tier 3"));

        const result = await runPromise;

        assert.equal(result, null);
        assert.equal(observedSignal.aborted, true);
        assert.deepEqual(forwarded, ["first.tail1234.ts.net"]);
        assert.equal(probeCalls, 0);

        pendingForward.reject(new Error("cancelled"));
        await flushMicrotasks();
    });

    test("6c. AbortSignal cancellation during probeCandidate prevents subsequent candidates and fails closed", async () => {
        const controller = new AbortController();
        const started = createDeferred<void>();
        const pendingProbe = createDeferred<DefaultPeerEndpoint | null>();
        let observedProbeSignal: AbortSignal | undefined;
        let ipv6Calls = 0;

        const runPromise = scheduleExternalServeDiscovery(
            createBaseParams({
                signal: controller.signal,
                osLookupService: async (address) => {
                    if (address === "fd7a:115c:a1e0::10") {
                        ipv6Calls += 1;
                    }

                    return { hostname: "box.tail1234.ts.net", service: "https" };
                },
                osForwardLookup: async (_hostname, family) => {
                    if (family === 6) {
                        ipv6Calls += 1;
                    }

                    return ["100.64.0.10"];
                },
                probeCandidate: async (candidate, _timeoutMs, probeSignal) => {
                    observedProbeSignal = probeSignal;
                    started.resolve();

                    return await new Promise<DefaultPeerEndpoint | null>((resolve) => {
                        probeSignal?.addEventListener(
                            "abort",
                            () => {
                                // Even if a misbehaving probe returns a result on abort, scheduler
                                // must still fail closed to null and skip remaining addresses.
                                resolve(makeEndpoint(candidate.url));
                            },
                            { once: true },
                        );

                        pendingProbe.promise.then(resolve);
                    });
                },
            }),
        );

        await started.promise;

        assert.equal(observedProbeSignal, controller.signal);
        assert.equal(observedProbeSignal?.aborted, false);

        controller.abort(new Error("stop probe"));

        const result = await runPromise;

        assert.equal(result, null);
        assert.equal(observedProbeSignal?.aborted, true);
        assert.equal(ipv6Calls, 0);
    });

    test("7. osLookupGate backpressure holds permit past timeout, skips saturated Tier 1 to Tier 2, and releases on late settle", async () => {
        const clock = createFakeClock();
        const gate = createCountingOsGate(1);
        const hungReverse = createDeferred<{ hostname: string; service: string }>();
        const osReverseCalls: string[] = [];
        const tier2ReverseCalls: string[] = [];

        // Run 1: IPv4 Tier 1 hangs past dnsTimeoutMs (20ms). Permit stays held!
        // IPv4 Tier 2 & 3 return empty -> advances to IPv6 -> gate is saturated (cap = 1), so
        // IPv6 skips osLookupService completely and falls through cleanly to Tier 2 and succeeds.
        const result1 = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                    { address: "fd7a:115c:a1e0::10", family: 6, interfaceName: "tailscale0" },
                ],
                dnsTimeoutMs: 20,
                probeTimeoutMs: 1_000,
                totalBudgetMs: 1_800,
                clock,
                osLookupGate: gate,
                osLookupService: async (address) => {
                    osReverseCalls.push(address);

                    return await hungReverse.promise;
                },
                systemReverse: async (address) => {
                    tier2ReverseCalls.push(address);

                    if (address === "fd7a:115c:a1e0::10") {
                        return ["v6-fallback.tail1234.ts.net"];
                    }

                    return [];
                },
                systemForward: async (hostname, family) => {
                    assert.equal(hostname, "v6-fallback.tail1234.ts.net");
                    assert.equal(family, 6);

                    return ["fd7a:115c:a1e0::10"];
                },
                probeCandidate: async (candidate) => makeEndpoint(candidate.url),
            }),
        );

        assert.deepEqual(result1, makeEndpoint("https://v6-fallback.tail1234.ts.net"));
        // Only IPv4 called osLookupService; IPv6 saw gate saturated and went straight to Tier 2.
        assert.deepEqual(osReverseCalls, ["100.64.0.10"]);
        assert.deepEqual(tier2ReverseCalls, ["100.64.0.10", "fd7a:115c:a1e0::10"]);
        assert.equal(gate.active, 1);
        assert.equal(gate.peakActive, 1);
        assert.equal(gate.rejectedAcquires, 1);
        assert.equal(gate.releases, 0);

        // Run 2 while Run 1's OS lookup is STILL hung: Tier 1 skips immediately and Tier 2 succeeds.
        const result2 = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                ],
                dnsTimeoutMs: 20,
                clock,
                osLookupGate: gate,
                osLookupService: async (address) => {
                    osReverseCalls.push(address);

                    return { hostname: "should-not-run.tail1234.ts.net", service: "https" };
                },
                systemReverse: async () => ["tier2-immediate.tail1234.ts.net"],
                systemForward: async () => ["100.64.0.10"],
                probeCandidate: async (candidate) => makeEndpoint(candidate.url),
            }),
        );

        assert.deepEqual(result2, makeEndpoint("https://tier2-immediate.tail1234.ts.net"));
        assert.deepEqual(osReverseCalls, ["100.64.0.10"]);
        assert.equal(gate.active, 1);
        assert.equal(gate.rejectedAcquires, 2);

        // Settle the hung OS lookup (via rejection) -> permit must release without unhandled error.
        hungReverse.reject(new Error("late ETIMEDOUT"));
        await flushMicrotasks();

        assert.equal(gate.active, 0);
        assert.equal(gate.releases, 1);

        // Run 3: gate is free again -> Tier 1 osLookupService + osForwardLookup work normally.
        const osForwardCalls: string[] = [];

        const result3 = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                ],
                dnsTimeoutMs: 20,
                clock,
                osLookupGate: gate,
                osLookupService: async (address) => {
                    osReverseCalls.push(address);

                    return { hostname: "recovered-os.tail1234.ts.net", service: "https" };
                },
                osForwardLookup: async (hostname) => {
                    osForwardCalls.push(hostname);

                    return ["100.64.0.10"];
                },
                systemReverse: async () => {
                    assert.fail("Tier 2 must not run when recovered Tier 1 succeeds");
                },
                probeCandidate: async (candidate) => makeEndpoint(candidate.url),
            }),
        );

        assert.deepEqual(result3, makeEndpoint("https://recovered-os.tail1234.ts.net"));
        assert.deepEqual(osReverseCalls, ["100.64.0.10", "100.64.0.10"]);
        assert.deepEqual(osForwardCalls, ["recovered-os.tail1234.ts.net"]);
        assert.equal(gate.active, 0);
        assert.equal(gate.peakActive, 1);
        assert.equal(gate.releases, 3);
    });

    test("7b. osLookupGate backpressure also applies to hanging osForwardLookup", async () => {
        const clock = createFakeClock();
        const gate = createCountingOsGate(1);
        const hungForward = createDeferred<readonly string[]>();
        let osForwardInvocations = 0;

        const result1 = await scheduleExternalServeDiscovery(
            createBaseParams({
                localAddresses: [
                    { address: "100.64.0.10", family: 4, interfaceName: "tailscale0" },
                ],
                dnsTimeoutMs: 20,
                clock,
                osLookupGate: gate,
                osLookupService: async () => ({
                    hostname: "hang-fwd.tail1234.ts.net",
                    service: "https",
                }),
                osForwardLookup: async () => {
                    osForwardInvocations += 1;

                    return await hungForward.promise;
                },
                systemReverse: async () => ["tier2-after-hung-fwd.tail1234.ts.net"],
                systemForward: async () => ["100.64.0.10"],
                probeCandidate: async (candidate) => makeEndpoint(candidate.url),
            }),
        );

        assert.deepEqual(result1, makeEndpoint("https://tier2-after-hung-fwd.tail1234.ts.net"));
        assert.equal(osForwardInvocations, 1);
        // osLookupService released its permit (1), osForwardLookup is still holding its permit (active=1).
        assert.equal(gate.active, 1);
        assert.equal(gate.releases, 1);

        // Resolve the hung osForwardLookup -> permit releases cleanly.
        hungForward.resolve(["100.64.0.10"]);
        await flushMicrotasks();

        assert.equal(gate.active, 0);
        assert.equal(gate.releases, 2);
    });
});
