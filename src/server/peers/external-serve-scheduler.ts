/**
 * Incremental, strictly sequential candidate scheduler for passive external Tailscale Serve
 * discovery.
 *
 * Yields each FCrDNS-confirmed candidate lazily so the caller can probe the first viable
 * candidate immediately without paying DNS timeouts for later PTR names, fallback tiers, or
 * secondary overlay addresses once discovery succeeds or hits a cap/budget/abort.
 */
import type { LocalOverlayAddress, VerifiedServeCandidate } from "./external-serve-discovery.ts";
import type { Clock } from "./limits.ts";
import type { DefaultPeerEndpoint } from "./pairing-defaults.ts";

export interface OsLookupGateLike {
    tryAcquire(): (() => void) | null;
}

export interface ScheduleExternalServeDiscoveryParams {
    readonly localAddresses: readonly LocalOverlayAddress[];
    readonly maxCandidates: number;
    readonly maxProbes: number;
    readonly maxPtrInspect: number;
    readonly dnsTimeoutMs: number;
    readonly probeTimeoutMs: number;
    readonly totalBudgetMs: number;
    readonly clock: Clock;
    readonly signal?: AbortSignal;
    readonly osLookupGate?: OsLookupGateLike;
    readonly canonicalizeIp: (address: string) => string | null;
    readonly normalizeHostname: (
        raw: string,
    ) => { readonly hostname: string; readonly url: string } | null;
    readonly osLookupService: (
        address: string,
        port: number,
    ) => Promise<{ hostname: string; service: string }>;
    readonly osForwardLookup: (hostname: string, family: 4 | 6) => Promise<readonly string[]>;
    readonly systemReverse: (
        address: string,
        timeoutMs: number,
        signal: AbortSignal,
    ) => Promise<readonly string[]>;
    readonly systemForward: (
        hostname: string,
        family: 4 | 6,
        timeoutMs: number,
        signal: AbortSignal,
    ) => Promise<readonly string[]>;
    readonly tailscaleReverse: (
        address: string,
        family: 4 | 6,
        timeoutMs: number,
        signal: AbortSignal,
    ) => Promise<readonly string[]>;
    readonly tailscaleForward: (
        hostname: string,
        family: 4 | 6,
        timeoutMs: number,
        signal: AbortSignal,
    ) => Promise<readonly string[]>;
    readonly probeCandidate: (
        candidate: VerifiedServeCandidate,
        timeoutMs: number,
        signal?: AbortSignal,
    ) => Promise<DefaultPeerEndpoint | null>;
}

function normalizeNonNegativeInt(value: number): number {
    if (!Number.isFinite(value)) {
        return 0;
    }

    return Math.max(0, Math.floor(value));
}

/**
 * Run an async operation bounded by `timeoutMs` and optional `parentSignal`, propagating abort to
 * the per-call `AbortSignal` and resolving to `null` on timeout, abort, or rejection without
 * allowing late rejections to become unhandled.
 */
export async function withBoundedTimeout<T>(
    run: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
    parentSignal?: AbortSignal,
): Promise<T | null> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || parentSignal?.aborted) {
        return null;
    }

    const callController = new AbortController();

    return await new Promise<T | null>((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;

        const onParentAbort = (): void => {
            if (!callController.signal.aborted) {
                callController.abort(parentSignal?.reason);
            }

            finish(null);
        };

        const finish = (value: T | null): void => {
            if (settled) {
                return;
            }

            settled = true;

            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }

            if (parentSignal !== undefined) {
                parentSignal.removeEventListener("abort", onParentAbort);
            }

            resolve(value);
        };

        if (parentSignal !== undefined) {
            parentSignal.addEventListener("abort", onParentAbort, { once: true });

            if (parentSignal.aborted) {
                onParentAbort();

                return;
            }
        }

        timer = setTimeout(() => {
            if (!callController.signal.aborted) {
                callController.abort();
            }

            finish(null);
        }, timeoutMs);

        timer.unref?.();

        const innerPromise = Promise.resolve().then(() => {
            if (settled || callController.signal.aborted) {
                return null;
            }

            return run(callController.signal);
        });

        // Prevent late rejections after timeout or abort from becoming unhandled rejections.
        innerPromise.catch(() => {});

        innerPromise.then(
            (value) => finish(value),
            () => finish(null),
        );
    });
}

/**
 * Incrementally resolve and probe external Tailscale Serve candidates one by one across local
 * overlay addresses and 3-tier FCrDNS, returning the first verified endpoint immediately.
 */
export async function scheduleExternalServeDiscovery(
    params: ScheduleExternalServeDiscoveryParams,
): Promise<DefaultPeerEndpoint | null> {
    const maxCandidates = normalizeNonNegativeInt(params.maxCandidates);
    const maxProbes = normalizeNonNegativeInt(params.maxProbes);
    const maxPtrInspect = normalizeNonNegativeInt(params.maxPtrInspect);
    const dnsTimeoutMs = normalizeNonNegativeInt(params.dnsTimeoutMs);
    const probeTimeoutMs = normalizeNonNegativeInt(params.probeTimeoutMs);
    const totalBudgetMs = normalizeNonNegativeInt(params.totalBudgetMs);
    const effectiveCandidateCap = Math.min(maxCandidates, maxProbes);
    const {
        localAddresses,
        clock,
        signal,
        osLookupGate,
        canonicalizeIp,
        normalizeHostname,
        osLookupService,
        osForwardLookup,
        systemReverse,
        systemForward,
        tailscaleReverse,
        tailscaleForward,
        probeCandidate,
    } = params;

    if (
        signal?.aborted ||
        localAddresses.length === 0 ||
        effectiveCandidateCap === 0 ||
        maxPtrInspect === 0 ||
        dnsTimeoutMs === 0 ||
        probeTimeoutMs === 0 ||
        totalBudgetMs === 0
    ) {
        return null;
    }

    const deadlineAt = clock.now() + totalBudgetMs;
    const remainingBudgetMs = (): number => Math.max(0, deadlineAt - clock.now());
    const seenCandidateKeys = new Set<string>();
    let yieldedCandidates = 0;

    const runOsLookupWithGate = async <T>(
        invoke: () => Promise<T>,
        timeoutMs: number,
    ): Promise<T | null> => {
        if (timeoutMs <= 0 || signal?.aborted) {
            return null;
        }

        const release = osLookupGate !== undefined ? osLookupGate.tryAcquire() : undefined;

        if (release === null) {
            return null;
        }

        let released = false;

        const releaseOnce = (): void => {
            if (released) {
                return;
            }

            released = true;
            release?.();
        };

        let rawPromise: Promise<T>;

        try {
            rawPromise = Promise.resolve(invoke());
        } catch {
            releaseOnce();

            return null;
        }

        // Hold the OS lookup permit until the underlying call actually settles, not on timeout.
        const trackedPromise = rawPromise.finally(releaseOnce);

        trackedPromise.catch(() => {});

        return await withBoundedTimeout(() => trackedPromise, timeoutMs, signal);
    };

    async function* confirmTierNames(
        local: LocalOverlayAddress,
        canonicalLocalIp: string,
        rawNames: readonly string[],
        runForward: (
            hostname: string,
            family: 4 | 6,
            timeoutMs: number,
        ) => Promise<readonly string[] | null>,
    ): AsyncGenerator<VerifiedServeCandidate, void, void> {
        const inspected = rawNames.slice(0, maxPtrInspect);
        const tierHostnames = new Map<string, string>();

        for (const rawName of inspected) {
            const normalized = normalizeHostname(rawName);

            if (normalized !== null && !tierHostnames.has(normalized.hostname)) {
                tierHostnames.set(normalized.hostname, normalized.url);
            }
        }

        for (const [hostname, url] of tierHostnames) {
            if (
                signal?.aborted ||
                yieldedCandidates >= effectiveCandidateCap ||
                remainingBudgetMs() <= 0
            ) {
                break;
            }

            const dedupeKey = `${hostname}|${canonicalLocalIp}`;

            if (seenCandidateKeys.has(dedupeKey)) {
                continue;
            }

            const callTimeout = Math.min(dnsTimeoutMs, remainingBudgetMs());

            if (callTimeout <= 0) {
                break;
            }

            const forwardIps = await runForward(hostname, local.family, callTimeout);

            if (signal?.aborted) {
                break;
            }

            if (!Array.isArray(forwardIps)) {
                continue;
            }

            const confirmed = forwardIps.some(
                (entry) => typeof entry === "string" && canonicalizeIp(entry) === canonicalLocalIp,
            );

            if (confirmed) {
                seenCandidateKeys.add(dedupeKey);
                yieldedCandidates += 1;

                yield Object.freeze({
                    hostname,
                    url,
                    address: local.address,
                    family: local.family,
                });
            }
        }
    }

    async function* yieldVerifiedCandidates(): AsyncGenerator<VerifiedServeCandidate, void, void> {
        for (const local of localAddresses) {
            if (
                signal?.aborted ||
                yieldedCandidates >= effectiveCandidateCap ||
                remainingBudgetMs() <= 0
            ) {
                break;
            }

            const canonicalLocalIp = canonicalizeIp(local.address);

            if (canonicalLocalIp === null) {
                continue;
            }

            // Tier 1: OS resolver (`getnameinfo` / `lookupService` + `lookup`).
            const tier1Timeout = Math.min(dnsTimeoutMs, remainingBudgetMs());

            if (tier1Timeout <= 0) {
                break;
            }

            const lookupServiceResult = await runOsLookupWithGate(
                () => osLookupService(local.address, 443),
                tier1Timeout,
            );

            if (signal?.aborted) {
                break;
            }

            let tier1Confirmed = 0;

            if (lookupServiceResult !== null && typeof lookupServiceResult.hostname === "string") {
                for await (const candidate of confirmTierNames(
                    local,
                    canonicalLocalIp,
                    [lookupServiceResult.hostname],
                    (hostname, family, timeoutMs) =>
                        runOsLookupWithGate(() => osForwardLookup(hostname, family), timeoutMs),
                )) {
                    tier1Confirmed += 1;

                    yield candidate;
                }
            }

            if (tier1Confirmed > 0) {
                continue;
            }

            if (
                signal?.aborted ||
                yieldedCandidates >= effectiveCandidateCap ||
                remainingBudgetMs() <= 0
            ) {
                break;
            }

            // Tier 2: System c-ares resolver (`dns.reverse` + `resolve4`/`resolve6`).
            const tier2Timeout = Math.min(dnsTimeoutMs, remainingBudgetMs());

            if (tier2Timeout <= 0) {
                break;
            }

            const systemNames = await withBoundedTimeout(
                (callSignal) => systemReverse(local.address, tier2Timeout, callSignal),
                tier2Timeout,
                signal,
            );

            if (signal?.aborted) {
                break;
            }

            let tier2Confirmed = 0;

            if (Array.isArray(systemNames) && systemNames.length > 0) {
                for await (const candidate of confirmTierNames(
                    local,
                    canonicalLocalIp,
                    systemNames,
                    (hostname, family, timeoutMs) =>
                        withBoundedTimeout(
                            (callSignal) => systemForward(hostname, family, timeoutMs, callSignal),
                            timeoutMs,
                            signal,
                        ),
                )) {
                    tier2Confirmed += 1;

                    yield candidate;
                }
            }

            if (tier2Confirmed > 0) {
                continue;
            }

            if (
                signal?.aborted ||
                yieldedCandidates >= effectiveCandidateCap ||
                remainingBudgetMs() <= 0
            ) {
                break;
            }

            // Tier 3: Direct Tailscale MagicDNS resolver (`100.100.100.100` / `fd7a:115c:a1e0::53`).
            const tier3Timeout = Math.min(dnsTimeoutMs, remainingBudgetMs());

            if (tier3Timeout <= 0) {
                break;
            }

            const tailscaleNames = await withBoundedTimeout(
                (callSignal) =>
                    tailscaleReverse(local.address, local.family, tier3Timeout, callSignal),
                tier3Timeout,
                signal,
            );

            if (signal?.aborted) {
                break;
            }

            if (Array.isArray(tailscaleNames) && tailscaleNames.length > 0) {
                for await (const candidate of confirmTierNames(
                    local,
                    canonicalLocalIp,
                    tailscaleNames,
                    (hostname, family, timeoutMs) =>
                        withBoundedTimeout(
                            (callSignal) =>
                                tailscaleForward(hostname, family, timeoutMs, callSignal),
                            timeoutMs,
                            signal,
                        ),
                )) {
                    yield candidate;
                }
            }
        }
    }

    let probesAttempted = 0;

    for await (const candidate of yieldVerifiedCandidates()) {
        if (signal?.aborted || probesAttempted >= maxProbes || remainingBudgetMs() <= 0) {
            break;
        }

        const thisProbeTimeout = Math.min(probeTimeoutMs, remainingBudgetMs());

        if (thisProbeTimeout <= 0) {
            break;
        }

        probesAttempted += 1;

        let result: DefaultPeerEndpoint | null = null;

        try {
            result = await probeCandidate(candidate, thisProbeTimeout, signal);
        } catch {
            // Fail closed on any candidate error and try the next candidate.
            result = null;
        }

        if (signal?.aborted) {
            break;
        }

        if (result !== null) {
            return result;
        }

        if (probesAttempted >= maxProbes || remainingBudgetMs() <= 0 || signal?.aborted) {
            break;
        }
    }

    return null;
}
