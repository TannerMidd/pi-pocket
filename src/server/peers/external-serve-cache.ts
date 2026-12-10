/**
 * Generation-scoped cache core, mixed-request single-flight coalescing, forced-refresh cooldown
 * throttling, safe invalidation, and bounded pending OS-lookup gating for passive external
 * Tailscale Serve discovery.
 */
import type {
    BeginSelfProbeAttempt,
    ExternalServeCacheResolveInput,
} from "./external-serve-discovery.ts";
import type { PeerPublicIdentity } from "./identity.ts";
import { type Clock, SYSTEM_CLOCK } from "./limits.ts";
import type { DefaultPeerEndpoint } from "./pairing-defaults.ts";

export const EXTERNAL_SERVE_FORCE_REFRESH_MIN_INTERVAL_MS = 2_000;
export const EXTERNAL_SERVE_MAX_PENDING_OS_LOOKUPS = 2;
export const EXTERNAL_SERVE_POSITIVE_CACHE_TTL_MS = 30_000;

const DEFAULT_NEGATIVE_CACHE_TTL_MS = 10_000;

export function normalizeNonNegativeInt(value: number | undefined, fallback: number = 0): number {
    if (value === undefined || !Number.isFinite(value)) {
        return fallback;
    }

    return Math.max(0, Math.floor(value));
}

/**
 * Bounds outstanding unsettled OS DNS lookups (`dns.lookupService`, `dns.lookup`) across
 * discovery runs and invalidations.
 *
 * Node/libuv dispatches `dns.lookupService` (`getnameinfo`) and `dns.lookup` (`getaddrinfo`) onto
 * libuv's worker thread pool and cannot cancel an OS lookup once dispatched. Even after a caller
 * stops awaiting on timeout or abort, the underlying call keeps occupying a libuv worker thread
 * until it settles. `BoundedOsLookupGate` tracks genuinely unsettled OS lookups so timed-out
 * calls cannot pile up and starve the libuv thread pool.
 */
export class BoundedOsLookupGate {
    readonly #maxPending: number;
    #pending = 0;

    constructor(maxPending: number = EXTERNAL_SERVE_MAX_PENDING_OS_LOOKUPS) {
        this.#maxPending = normalizeNonNegativeInt(
            maxPending,
            EXTERNAL_SERVE_MAX_PENDING_OS_LOOKUPS,
        );
    }

    get pendingCount(): number {
        return this.#pending;
    }

    get maxPending(): number {
        return this.#maxPending;
    }

    /**
     * Try to acquire a permit for one OS DNS lookup. Returns `null` when the unsettled cap is
     * reached; otherwise increments `pendingCount` and returns an idempotent `release()` callback
     * that decrements `pendingCount` at most once.
     */
    tryAcquire(): (() => void) | null {
        if (this.#pending >= this.#maxPending) {
            return null;
        }

        this.#pending += 1;
        let released = false;

        return (): void => {
            if (released) {
                return;
            }

            released = true;
            this.#pending = Math.max(0, this.#pending - 1);
        };
    }
}

export interface ExternalServeCacheRunnerInput {
    readonly expectedIdentity: PeerPublicIdentity;
    readonly beginSelfProbeAttempt: BeginSelfProbeAttempt;
    readonly signal: AbortSignal;
    readonly osLookupGate: BoundedOsLookupGate;
}

export interface ExternalServeCacheCoreOptions {
    readonly clock?: Clock;
    readonly positiveCacheTtlMs?: number;
    readonly negativeCacheTtlMs?: number;
    readonly forceRefreshMinIntervalMs?: number;
    readonly maxPendingOsLookups?: number;
}

interface CacheEntry {
    readonly fingerprint: string;
    readonly value: DefaultPeerEndpoint | null;
    readonly expiresAt: number;
}

interface ForcedRefreshThrottle {
    readonly fingerprint: string;
    readonly generation: number;
    readonly until: number;
}

interface InFlightDiscovery {
    readonly fingerprint: string;
    readonly generation: number;
    forced: boolean;
    readonly abortController: AbortController;
    readonly promise: Promise<DefaultPeerEndpoint | null>;
}

/**
 * Generation-scoped cache core with mixed-request single-flight coalescing, forced-refresh
 * minimum-interval throttling, abort-on-invalidation/supersede safety, and persistent bounded
 * OS-lookup gating.
 */
export class ExternalServeDiscoveryCacheCore {
    readonly #runDiscovery: (
        input: ExternalServeCacheRunnerInput,
    ) => Promise<DefaultPeerEndpoint | null>;
    readonly #clock: Clock;
    readonly #positiveCacheTtlMs: number;
    readonly #negativeCacheTtlMs: number;
    readonly #forceRefreshMinIntervalMs: number;
    readonly #osLookupGate: BoundedOsLookupGate;
    #generation = 0;
    #cached: CacheEntry | null = null;
    #forcedThrottle: ForcedRefreshThrottle | null = null;
    #inFlight: InFlightDiscovery | null = null;

    constructor(
        runDiscovery: (input: ExternalServeCacheRunnerInput) => Promise<DefaultPeerEndpoint | null>,
        options: ExternalServeCacheCoreOptions = {},
    ) {
        this.#runDiscovery = runDiscovery;
        this.#clock = options.clock ?? SYSTEM_CLOCK;
        this.#positiveCacheTtlMs = normalizeNonNegativeInt(
            options.positiveCacheTtlMs,
            EXTERNAL_SERVE_POSITIVE_CACHE_TTL_MS,
        );
        this.#negativeCacheTtlMs = normalizeNonNegativeInt(
            options.negativeCacheTtlMs,
            DEFAULT_NEGATIVE_CACHE_TTL_MS,
        );
        this.#forceRefreshMinIntervalMs = normalizeNonNegativeInt(
            options.forceRefreshMinIntervalMs,
            EXTERNAL_SERVE_FORCE_REFRESH_MIN_INTERVAL_MS,
        );
        this.#osLookupGate = new BoundedOsLookupGate(options.maxPendingOsLookups);
    }

    get pendingOsLookupCount(): number {
        return this.#osLookupGate.pendingCount;
    }

    /** Synchronous non-expired cache lookup matching `expectedFingerprint`. */
    peek(expectedFingerprint: string | null): DefaultPeerEndpoint | null {
        if (
            expectedFingerprint === null ||
            this.#cached === null ||
            this.#cached.fingerprint !== expectedFingerprint ||
            this.#clock.now() >= this.#cached.expiresAt
        ) {
            return null;
        }

        return this.#cached.value;
    }

    /**
     * Resolve the verified external Tailscale Serve endpoint with positive/negative caching,
     * mixed-request single-flight coalescing, and forced-refresh cooldown throttling.
     */
    async resolve(input: ExternalServeCacheResolveInput): Promise<DefaultPeerEndpoint | null> {
        if (input.expectedIdentity === null || input.beginSelfProbeAttempt === null) {
            return null;
        }

        const expectedIdentity = input.expectedIdentity;
        const beginSelfProbeAttempt = input.beginSelfProbeAttempt;
        const fingerprint = expectedIdentity.fingerprint;
        const forceRefresh = input.forceRefresh === true;
        const now = this.#clock.now();

        // Join any live discovery run for the same identity and generation regardless of whether
        // the caller or the in-flight run requested `forceRefresh`.
        if (
            this.#inFlight !== null &&
            this.#inFlight.fingerprint === fingerprint &&
            this.#inFlight.generation === this.#generation
        ) {
            if (forceRefresh) {
                this.#inFlight.forced = true;
            }

            return await this.#inFlight.promise;
        }

        // Ordinary cache hit within TTL.
        if (
            !forceRefresh &&
            this.#cached !== null &&
            this.#cached.fingerprint === fingerprint &&
            now < this.#cached.expiresAt
        ) {
            return this.#cached.value;
        }

        // Forced-refresh minimum-interval throttle for sequential forced bursts (positive or negative).
        if (
            forceRefresh &&
            this.#forceRefreshMinIntervalMs > 0 &&
            this.#forcedThrottle !== null &&
            this.#forcedThrottle.fingerprint === fingerprint &&
            this.#forcedThrottle.generation === this.#generation &&
            now < this.#forcedThrottle.until &&
            this.#cached !== null &&
            this.#cached.fingerprint === fingerprint
        ) {
            return this.#cached.value;
        }

        // Starting a new discovery run: abort any superseded flight for another identity/generation.
        if (this.#inFlight !== null) {
            this.#inFlight.abortController.abort();
            this.#generation += 1;
            this.#inFlight = null;
        } else if (forceRefresh) {
            this.#generation += 1;
        }

        if (this.#cached !== null && this.#cached.fingerprint !== fingerprint) {
            this.#cached = null;
            this.#forcedThrottle = null;
        }

        if (this.#forcedThrottle !== null && this.#forcedThrottle.fingerprint !== fingerprint) {
            this.#forcedThrottle = null;
        }

        const runGeneration = this.#generation;
        const abortController = new AbortController();
        let resolveFlight!: (value: DefaultPeerEndpoint | null) => void;
        const flightPromise = new Promise<DefaultPeerEndpoint | null>((resolve) => {
            resolveFlight = resolve;
        });
        const flight: InFlightDiscovery = {
            fingerprint,
            generation: runGeneration,
            forced: forceRefresh,
            abortController,
            promise: flightPromise,
        };

        this.#inFlight = flight;

        let result: DefaultPeerEndpoint | null = null;

        try {
            try {
                result = await this.#runDiscovery({
                    expectedIdentity,
                    beginSelfProbeAttempt,
                    signal: abortController.signal,
                    osLookupGate: this.#osLookupGate,
                });
            } catch {
                result = null;
            }

            if (this.#generation === runGeneration) {
                const completedAt = this.#clock.now();
                const ttlMs = result !== null ? this.#positiveCacheTtlMs : this.#negativeCacheTtlMs;

                this.#cached = {
                    fingerprint,
                    value: result,
                    expiresAt: completedAt + ttlMs,
                };

                if (flight.forced && this.#forceRefreshMinIntervalMs > 0) {
                    this.#forcedThrottle = {
                        fingerprint,
                        generation: runGeneration,
                        until: completedAt + this.#forceRefreshMinIntervalMs,
                    };
                } else if (
                    this.#forcedThrottle !== null &&
                    this.#forcedThrottle.fingerprint !== fingerprint
                ) {
                    this.#forcedThrottle = null;
                }
            }
        } finally {
            if (this.#inFlight === flight) {
                this.#inFlight = null;
            }

            resolveFlight(result);
        }

        return result;
    }

    /**
     * Invalidate cached results, clear forced-refresh throttling, and abort/detach any in-flight
     * discovery run. Does not reset the OS-lookup gate because unsettled libuv calls continue
     * occupying worker threads until they settle.
     */
    invalidate(): void {
        this.#generation += 1;
        this.#cached = null;
        this.#forcedThrottle = null;

        if (this.#inFlight !== null) {
            this.#inFlight.abortController.abort();
            this.#inFlight = null;
        }
    }
}
