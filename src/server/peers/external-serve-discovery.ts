/**
 * Passive, bounded discovery and cryptographic instance-proof for an externally configured
 * Tailscale Serve HTTPS endpoint fronting this local Pi Pocket server.
 *
 * Security invariants:
 * - Zero subprocesses, zero tailscale CLI calls, zero privileged API/socket reads, and zero
 *   reads of private host/Tailscale config files.
 * - Inspects only local Tailscale overlay addresses (`100.64.0.0/10` excluding `100.100.100.100`,
 *   and `fd7a:115c:a1e0::/48` excluding `fd7a:115c:a1e0::53`) from `os.networkInterfaces()`.
 * - Requires forward-confirmed reverse DNS (FCrDNS) to a strict `*.ts.net` MagicDNS hostname
 *   before any network probe, strictly bounded in address count, PTR count, candidate count,
 *   probe count, per-call timeout, and total budget.
 * - Probes ONLY `GET /peer/v1/descriptor` over `node:https` with strict TLS verification
 *   (`rejectUnauthorized: true`, SNI `servername`, `agent: false`, no redirects, pinned single-IP
 *   lookup, verified `socket.remoteAddress`, zero credentials, and bounded header/body sizes).
 * - Accepts a candidate ONLY after pinning the returned descriptor against this server's own
 *   `PeerPublicIdentity` AND verifying a single-use, request-and-response-bound ephemeral HMAC
 *   self-probe proof bound to the exact candidate URL, peer id, and raw descriptor body bytes.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
    lookup as dnsLookup,
    lookupService as dnsLookupService,
    resolve4 as dnsResolve4,
    resolve6 as dnsResolve6,
    Resolver as DnsResolver,
    reverse as dnsReverse,
} from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces as osNetworkInterfaces } from "node:os";
import { parseUntrustedDescriptor, pinPeerDescriptor } from "./descriptor.ts";
import { assertNoForbiddenPeerHeaders, normalizePeerEndpoint } from "./endpoint.ts";
import type { PeerPublicIdentity } from "./identity.ts";
import {
    type Clock,
    MAX_DESCRIPTOR_BYTES,
    MAX_PEER_RESPONSE_HEADER_BYTES,
    SYSTEM_CLOCK,
} from "./limits.ts";
import type { DefaultPeerEndpoint } from "./pairing-defaults.ts";

export const TAILSCALE_DNS_IPV4 = "100.100.100.100";
export const TAILSCALE_DNS_IPV6 = "fd7a:115c:a1e0::53";
export const EXTERNAL_SERVE_MAX_OVERLAY_ADDRESSES = 4;
export const EXTERNAL_SERVE_MAX_CANDIDATES = 4;
export const EXTERNAL_SERVE_MAX_PROBES = 4;
export const EXTERNAL_SERVE_DNS_TIMEOUT_MS = 600;
export const EXTERNAL_SERVE_PROBE_TIMEOUT_MS = 1_000;
export const EXTERNAL_SERVE_TOTAL_BUDGET_MS = 1_800;
export const EXTERNAL_SERVE_POSITIVE_CACHE_TTL_MS = 30_000;
export const EXTERNAL_SERVE_NEGATIVE_CACHE_TTL_MS = 10_000;
export const PEER_SELF_PROBE_NONCE_HEADER = "x-peer-self-probe-nonce";
export const PEER_SELF_PROBE_PROOF_HEADER = "x-peer-self-probe-proof";
export const EXTERNAL_SERVE_MAX_PENDING_PROBES = 8;
export const EXTERNAL_SERVE_MAX_PROBE_PROOF_TTL_MS = 2_000;

const PRIORITY_INTERFACE_RE = /^(tailscale|utun|tun)/i;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const IPV6_HEXTET_RE = /^[0-9a-f]{1,4}$/;
const MAX_DNS_NAME_LENGTH = 253;
const MAX_PTR_INSPECT_CAP = 8;
const DESCRIPTOR_PATH = "/peer/v1/descriptor";
const PROBE_USER_AGENT = "pi-pocket-peer/1";
const SELF_PROBE_DOMAIN = "pi-pocket-self-probe-v1";
const SELF_PROBE_NONCE_RE = /^[0-9a-f]{32}$/;
const SELF_PROBE_PROOF_RE = /^[0-9a-f]{64}$/;

export interface LocalOverlayAddress {
    readonly address: string;
    readonly family: 4 | 6;
    readonly interfaceName: string;
}

export interface VerifiedServeCandidate {
    readonly hostname: string;
    readonly url: string;
    readonly address: string;
    readonly family: 4 | 6;
}

export type ExternalServeConnectOverride = (target: {
    readonly hostname: string;
    readonly address: string;
    readonly family: 4 | 6;
    readonly port: number;
}) => {
    readonly address: string;
    readonly family: 4 | 6;
    readonly port: number;
};

export interface ExternalServeDiscoveryOptions {
    readonly networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
    readonly osLookupService?: (
        address: string,
        port: number,
    ) => Promise<{ hostname: string; service: string }>;
    readonly osForwardLookup?: (hostname: string, family: 4 | 6) => Promise<readonly string[]>;
    readonly systemReverse?: (address: string) => Promise<readonly string[]>;
    readonly systemForward?: (hostname: string, family: 4 | 6) => Promise<readonly string[]>;
    readonly tailscaleReverse?: (
        address: string,
        family: 4 | 6,
        timeoutMs: number,
    ) => Promise<readonly string[]>;
    readonly tailscaleForward?: (
        hostname: string,
        family: 4 | 6,
        timeoutMs: number,
    ) => Promise<readonly string[]>;
    readonly ca?: string | Buffer | readonly (string | Buffer)[];
    readonly connectOverride?: ExternalServeConnectOverride;
    readonly clock?: Clock;
    readonly maxOverlayAddresses?: number;
    readonly maxCandidates?: number;
    readonly maxProbes?: number;
    readonly dnsTimeoutMs?: number;
    readonly probeTimeoutMs?: number;
    readonly totalBudgetMs?: number;
    readonly positiveCacheTtlMs?: number;
    readonly negativeCacheTtlMs?: number;
}

export interface SelfProbeAttemptHandle {
    readonly nonce: string;
    verifyResponse(
        proofHeader: string | readonly string[] | undefined,
        rawBody: Uint8Array,
        peerId: string,
    ): boolean;
    dispose(): void;
}

export type BeginSelfProbeAttempt = (input: {
    readonly candidateUrl: string;
    readonly ttlMs: number;
}) => SelfProbeAttemptHandle;

export interface DiscoverExternalTailscaleServeInput {
    readonly expectedIdentity: PeerPublicIdentity;
    readonly beginSelfProbeAttempt: BeginSelfProbeAttempt;
}

export interface ExternalServeCacheResolveInput {
    readonly expectedIdentity: PeerPublicIdentity | null;
    readonly beginSelfProbeAttempt: BeginSelfProbeAttempt | null;
    readonly forceRefresh?: boolean;
}

interface PendingSelfProbeEntry {
    readonly nonce: string;
    readonly secret: Buffer;
    readonly candidateUrl: string;
    readonly expiresAt: number;
    readonly generation: number;
    consumed: boolean;
    verified: boolean;
    revoked: boolean;
}

function computeSelfProbeProofDigest(
    secret: Buffer,
    nonce: string,
    candidateUrl: string,
    peerId: string,
    rawBody: Uint8Array,
): Buffer {
    const bodyHashHex = createHash("sha256").update(rawBody).digest("hex");
    const canonical = `${SELF_PROBE_DOMAIN}\0${nonce}\0${candidateUrl}\0${peerId}\0${bodyHashHex}`;

    return createHmac("sha256", secret).update(canonical, "utf8").digest();
}

/**
 * Strictly bounded coordinator for single-use, request-and-response-bound ephemeral self-probe
 * proofs verifying that an external HTTPS endpoint fronts this exact running server instance.
 */
export class SelfProbeCoordinator {
    readonly #clock: Clock;
    readonly #maxPending: number;
    readonly #maxTtlMs: number;
    readonly #pending = new Map<string, PendingSelfProbeEntry>();
    #generation = 0;

    constructor(
        options: {
            readonly clock?: Clock;
            readonly maxPending?: number;
            readonly maxTtlMs?: number;
        } = {},
    ) {
        this.#clock = options.clock ?? SYSTEM_CLOCK;
        this.#maxPending = Math.max(
            1,
            normalizeNonNegativeInt(options.maxPending, EXTERNAL_SERVE_MAX_PENDING_PROBES),
        );
        this.#maxTtlMs = Math.max(
            1,
            normalizeNonNegativeInt(options.maxTtlMs, EXTERNAL_SERVE_MAX_PROBE_PROOF_TTL_MS),
        );
    }

    get pendingCount(): number {
        this.#pruneExpired(this.#clock.now());

        return this.#pending.size;
    }

    beginAttempt(input: {
        readonly candidateUrl: string;
        readonly ttlMs: number;
    }): SelfProbeAttemptHandle {
        const now = this.#clock.now();

        this.#pruneExpired(now);

        while (this.#pending.size >= this.#maxPending) {
            const oldestKey = this.#pending.keys().next().value;

            if (oldestKey === undefined) {
                break;
            }

            const oldest = this.#pending.get(oldestKey);

            this.#pending.delete(oldestKey);

            if (oldest !== undefined) {
                oldest.revoked = true;
                oldest.secret.fill(0);
            }
        }

        const nonce = randomBytes(16).toString("hex");
        const secret = randomBytes(32);
        const rawTtl = Number.isNaN(input.ttlMs) ? this.#maxTtlMs : Math.floor(input.ttlMs);
        const clampedTtl = Math.min(this.#maxTtlMs, Math.max(1, rawTtl));
        const entry: PendingSelfProbeEntry = {
            nonce,
            secret,
            candidateUrl: input.candidateUrl,
            expiresAt: now + clampedTtl,
            generation: this.#generation,
            consumed: false,
            verified: false,
            revoked: false,
        };

        this.#pending.set(nonce, entry);

        return {
            nonce,
            verifyResponse: (
                proofHeader: string | readonly string[] | undefined,
                rawBody: Uint8Array,
                peerId: string,
            ): boolean => {
                this.#pending.delete(entry.nonce);

                if (
                    entry.verified ||
                    entry.revoked ||
                    entry.generation !== this.#generation ||
                    !entry.consumed ||
                    this.#clock.now() >= entry.expiresAt
                ) {
                    entry.revoked = true;
                    entry.secret.fill(0);

                    return false;
                }

                entry.verified = true;

                try {
                    if (typeof proofHeader !== "string" || !SELF_PROBE_PROOF_RE.test(proofHeader)) {
                        return false;
                    }

                    const expected = computeSelfProbeProofDigest(
                        entry.secret,
                        entry.nonce,
                        entry.candidateUrl,
                        peerId,
                        rawBody,
                    );
                    const received = Buffer.from(proofHeader, "hex");

                    if (received.length !== expected.length) {
                        return false;
                    }

                    return timingSafeEqual(expected, received);
                } finally {
                    entry.secret.fill(0);
                }
            },
            dispose: (): void => {
                this.#pending.delete(entry.nonce);
                entry.revoked = true;
                entry.secret.fill(0);
            },
        };
    }

    fulfillRequest(
        nonceHeader: string | readonly string[] | undefined,
        rawBody: Uint8Array,
        peerId: string,
    ): string | null {
        if (this.#pending.size === 0) {
            return null;
        }

        if (typeof nonceHeader !== "string") {
            return null;
        }

        const nonce = nonceHeader.trim();

        if (!SELF_PROBE_NONCE_RE.test(nonce)) {
            return null;
        }

        const now = this.#clock.now();

        this.#pruneExpired(now);

        const entry = this.#pending.get(nonce);

        if (entry === undefined) {
            return null;
        }

        this.#pending.delete(nonce);

        if (
            entry.revoked ||
            entry.consumed ||
            entry.generation !== this.#generation ||
            now >= entry.expiresAt
        ) {
            entry.revoked = true;
            entry.secret.fill(0);

            return null;
        }

        entry.consumed = true;

        return computeSelfProbeProofDigest(
            entry.secret,
            entry.nonce,
            entry.candidateUrl,
            peerId,
            rawBody,
        ).toString("hex");
    }

    clear(): void {
        this.#generation += 1;

        for (const entry of this.#pending.values()) {
            entry.revoked = true;
            entry.secret.fill(0);
        }

        this.#pending.clear();
    }

    #pruneExpired(now: number): void {
        for (const [nonce, entry] of this.#pending) {
            if (entry.expiresAt <= now) {
                this.#pending.delete(nonce);
                entry.revoked = true;
                entry.secret.fill(0);
            }
        }
    }
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
    if (value === undefined || !Number.isFinite(value)) {
        return fallback;
    }

    return Math.max(0, Math.floor(value));
}

function parseIpv4Octets(address: string): readonly [number, number, number, number] | null {
    if (isIP(address) !== 4) {
        return null;
    }

    const parts = address.split(".");

    if (parts.length !== 4) {
        return null;
    }

    const octets: number[] = [];

    for (const part of parts) {
        if (!IPV4_OCTET_RE.test(part)) {
            return null;
        }

        const value = Number(part);

        if (!Number.isInteger(value) || value < 0 || value > 255) {
            return null;
        }

        octets.push(value);
    }

    return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function parseIpv6Side(side: string, allowEmbeddedIpv4: boolean): number[] | null {
    if (side === "") {
        return [];
    }

    const parts = side.split(":");
    const groups: number[] = [];

    for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i]!;

        if (part.includes(".")) {
            if (!allowEmbeddedIpv4 || i !== parts.length - 1) {
                return null;
            }

            const octets = parseIpv4Octets(part);

            if (octets === null) {
                return null;
            }

            groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        } else {
            if (!IPV6_HEXTET_RE.test(part)) {
                return null;
            }

            groups.push(Number.parseInt(part, 16));
        }
    }

    return groups;
}

function parseIpv6Hextets(address: string): readonly number[] | null {
    if (isIP(address) !== 6 || address.includes("%")) {
        return null;
    }

    const lower = address.toLowerCase();
    const halves = lower.split("::");

    if (halves.length > 2) {
        return null;
    }

    if (halves.length === 1) {
        const groups = parseIpv6Side(halves[0]!, true);

        if (groups === null || groups.length !== 8) {
            return null;
        }

        return groups;
    }

    const left = parseIpv6Side(halves[0]!, false);
    const right = parseIpv6Side(halves[1]!, true);

    if (left === null || right === null) {
        return null;
    }

    const missing = 8 - (left.length + right.length);

    if (missing < 1) {
        return null;
    }

    return [...left, ...Array<number>(missing).fill(0), ...right];
}

function formatIpv6Hextets(hextets: readonly number[]): string {
    return hextets.map((group) => group.toString(16).padStart(4, "0")).join(":");
}

const CANONICAL_TAILSCALE_DNS_IPV6 = formatIpv6Hextets(parseIpv6Hextets(TAILSCALE_DNS_IPV6)!);

/**
 * True strictly for a Tailscale IPv4 overlay address inside `100.64.0.0/10`, excluding the
 * MagicDNS resolver address `100.100.100.100`.
 */
export function isTailscaleOverlayIpv4(address: string): boolean {
    if (typeof address !== "string") {
        return false;
    }

    const octets = parseIpv4Octets(address);

    if (octets === null) {
        return false;
    }

    if (octets[0] !== 100 || octets[1] < 64 || octets[1] > 127) {
        return false;
    }

    return `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}` !== TAILSCALE_DNS_IPV4;
}

/**
 * True strictly for a Tailscale IPv6 overlay address inside `fd7a:115c:a1e0::/48` without a
 * zone identifier, excluding the MagicDNS resolver address `fd7a:115c:a1e0::53`.
 */
export function isTailscaleOverlayIpv6(address: string): boolean {
    if (typeof address !== "string") {
        return false;
    }

    const hextets = parseIpv6Hextets(address);

    if (hextets === null) {
        return false;
    }

    if (hextets[0] !== 0xfd7a || hextets[1] !== 0x115c || hextets[2] !== 0xa1e0) {
        return false;
    }

    return formatIpv6Hextets(hextets) !== CANONICAL_TAILSCALE_DNS_IPV6;
}

/**
 * Canonicalize an IPv4 or IPv6 literal for exact comparison: IPv4 as trimmed dotted-quad, and
 * IPv6 expanded to 8 lowercase 4-hex-digit groups (`xxxx:xxxx:...`). Returns `null` for non-IPs.
 */
export function canonicalizeIpAddress(address: string): string | null {
    if (typeof address !== "string") {
        return null;
    }

    const trimmed = address.trim();
    const version = isIP(trimmed);

    if (version === 4) {
        const octets = parseIpv4Octets(trimmed);

        if (octets === null) {
            return null;
        }

        return `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}`;
    }

    if (version === 6) {
        const hextets = parseIpv6Hextets(trimmed);

        if (hextets === null) {
            return null;
        }

        return formatIpv6Hextets(hextets);
    }

    return null;
}

function matchesConnectedAddress(
    remoteAddress: string | undefined,
    expectedAddress: string,
    expectedFamily: 4 | 6,
): boolean {
    if (typeof remoteAddress !== "string") {
        return false;
    }

    const canonicalExpected = canonicalizeIpAddress(expectedAddress);

    if (canonicalExpected === null) {
        return false;
    }

    const trimmedRemote = remoteAddress.trim();
    const remoteVersion = isIP(trimmedRemote);

    if (expectedFamily === 4) {
        if (remoteVersion === 4) {
            return canonicalizeIpAddress(trimmedRemote) === canonicalExpected;
        }

        if (remoteVersion === 6) {
            const hextets = parseIpv6Hextets(trimmedRemote);

            if (
                hextets !== null &&
                hextets[0] === 0 &&
                hextets[1] === 0 &&
                hextets[2] === 0 &&
                hextets[3] === 0 &&
                hextets[4] === 0 &&
                hextets[5] === 0xffff
            ) {
                const high = hextets[6]!;
                const low = hextets[7]!;
                const mappedIpv4 = [
                    (high >> 8) & 0xff,
                    high & 0xff,
                    (low >> 8) & 0xff,
                    low & 0xff,
                ].join(".");

                return mappedIpv4 === canonicalExpected;
            }
        }

        return false;
    }

    if (remoteVersion !== 6) {
        return false;
    }

    return canonicalizeIpAddress(trimmedRemote) === canonicalExpected;
}

/**
 * List local non-internal Tailscale overlay IPv4/IPv6 addresses from network interfaces,
 * deduplicated by canonical IP and ordered by Tailscale/tunnel interface priority, IPv4 before
 * IPv6, and lexical interface name/address.
 */
export function listLocalTailscaleOverlayAddresses(
    interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>,
    maxOverlayAddresses: number = EXTERNAL_SERVE_MAX_OVERLAY_ADDRESSES,
): readonly LocalOverlayAddress[] {
    const cap = normalizeNonNegativeInt(maxOverlayAddresses, EXTERNAL_SERVE_MAX_OVERLAY_ADDRESSES);

    if (cap === 0) {
        return Object.freeze([]);
    }

    let ifaceMap: NodeJS.Dict<NetworkInterfaceInfo[]>;

    if (interfaces !== undefined) {
        ifaceMap = interfaces;
    } else {
        try {
            ifaceMap = osNetworkInterfaces();
        } catch {
            return Object.freeze([]);
        }
    }

    interface RankedOverlay {
        readonly address: string;
        readonly canonical: string;
        readonly family: 4 | 6;
        readonly interfaceName: string;
        readonly priority: 0 | 1;
    }

    const collected: RankedOverlay[] = [];

    for (const [interfaceName, entries] of Object.entries(ifaceMap)) {
        if (!Array.isArray(entries)) {
            continue;
        }

        const priority: 0 | 1 = PRIORITY_INTERFACE_RE.test(interfaceName) ? 0 : 1;

        for (const entry of entries) {
            if (entry === undefined || entry === null || entry.internal === true) {
                continue;
            }

            if (typeof entry.address !== "string") {
                continue;
            }

            let family: 4 | 6 | null = null;

            if (isTailscaleOverlayIpv4(entry.address)) {
                family = 4;
            } else if (isTailscaleOverlayIpv6(entry.address)) {
                family = 6;
            }

            if (family === null) {
                continue;
            }

            const canonical = canonicalizeIpAddress(entry.address);

            if (canonical === null) {
                continue;
            }

            collected.push({
                address: entry.address,
                canonical,
                family,
                interfaceName,
                priority,
            });
        }
    }

    collected.sort((a, b) => {
        if (a.priority !== b.priority) {
            return a.priority - b.priority;
        }

        if (a.family !== b.family) {
            return a.family - b.family;
        }

        if (a.interfaceName !== b.interfaceName) {
            return a.interfaceName < b.interfaceName ? -1 : 1;
        }

        if (a.canonical !== b.canonical) {
            return a.canonical < b.canonical ? -1 : 1;
        }

        return a.address < b.address ? -1 : a.address > b.address ? 1 : 0;
    });

    const seenCanonical = new Set<string>();
    const results: LocalOverlayAddress[] = [];

    for (const item of collected) {
        if (seenCanonical.has(item.canonical)) {
            continue;
        }

        seenCanonical.add(item.canonical);
        results.push(
            Object.freeze({
                address: item.address,
                family: item.family,
                interfaceName: item.interfaceName,
            }),
        );

        if (results.length >= cap) {
            break;
        }
    }

    return Object.freeze(results);
}

/**
 * Validate and normalize a Tailscale MagicDNS node hostname (`<node>.<tailnet>.ts.net`, at least
 * 4 labels, strict DNS label syntax, valid non-loopback `https://` origin without
 * port/path/userinfo).
 */
export function normalizeTailscaleMagicDnsHostname(
    raw: string,
): { readonly hostname: string; readonly url: string } | null {
    if (typeof raw !== "string" || raw.length === 0 || /\s/.test(raw)) {
        return null;
    }

    const lower = raw.toLowerCase();
    const candidate = lower.endsWith(".") ? lower.slice(0, -1) : lower;

    if (candidate.length === 0 || candidate.length > MAX_DNS_NAME_LENGTH || isIP(candidate) !== 0) {
        return null;
    }

    const labels = candidate.split(".");

    if (
        labels.length < 4 ||
        labels[labels.length - 2] !== "ts" ||
        labels[labels.length - 1] !== "net"
    ) {
        return null;
    }

    for (const label of labels) {
        if (!DNS_LABEL_RE.test(label)) {
            return null;
        }
    }

    try {
        const normalized = normalizePeerEndpoint(`https://${candidate}`, {
            allowLoopbackHttp: false,
            allowTlsTerminatingTunnel: false,
        });

        if (
            normalized.protocol !== "https:" ||
            normalized.isLoopback ||
            normalized.port !== "" ||
            normalized.hostname !== candidate
        ) {
            return null;
        }

        return Object.freeze({
            hostname: normalized.hostname,
            url: normalized.url,
        });
    } catch {
        return null;
    }
}

async function withBoundedTimeout<T>(run: () => Promise<T>, timeoutMs: number): Promise<T | null> {
    if (timeoutMs <= 0) {
        return null;
    }

    const innerPromise = Promise.resolve().then(() => run());

    // Prevent late rejections after timeout from becoming unhandled promise rejections.
    innerPromise.catch(() => {});

    return await new Promise<T | null>((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;

        const finish = (value: T | null): void => {
            if (settled) {
                return;
            }

            settled = true;

            if (timer !== undefined) {
                clearTimeout(timer);
            }

            resolve(value);
        };

        timer = setTimeout(() => {
            finish(null);
        }, timeoutMs);

        timer.unref?.();

        innerPromise.then(
            (value) => finish(value),
            () => finish(null),
        );
    });
}

async function defaultOsForwardLookup(hostname: string, family: 4 | 6): Promise<readonly string[]> {
    const records = await dnsLookup(hostname, { all: true, family, verbatim: true });

    return records.map((entry) => entry.address);
}

async function defaultSystemForward(hostname: string, family: 4 | 6): Promise<readonly string[]> {
    return family === 4 ? await dnsResolve4(hostname) : await dnsResolve6(hostname);
}

async function defaultTailscaleReverse(
    address: string,
    family: 4 | 6,
    timeoutMs: number,
): Promise<readonly string[]> {
    const resolver = new DnsResolver({
        timeout: Math.max(1, Math.floor(timeoutMs)),
        tries: 1,
    });

    resolver.setServers([family === 4 ? TAILSCALE_DNS_IPV4 : TAILSCALE_DNS_IPV6]);

    return await resolver.reverse(address);
}

async function defaultTailscaleForward(
    hostname: string,
    family: 4 | 6,
    timeoutMs: number,
): Promise<readonly string[]> {
    const resolver = new DnsResolver({
        timeout: Math.max(1, Math.floor(timeoutMs)),
        tries: 1,
    });

    resolver.setServers([family === 4 ? TAILSCALE_DNS_IPV4 : TAILSCALE_DNS_IPV6]);

    return family === 4 ? await resolver.resolve4(hostname) : await resolver.resolve6(hostname);
}

function createSinglePinnedLookup(address: string, family: 4 | 6): LookupFunction {
    const entry = { address, family };

    return ((_hostname: string, options: unknown, callback?: unknown) => {
        const cb = (typeof options === "function" ? options : callback) as
            ((err: NodeJS.ErrnoException | null, addr: unknown, fam?: number) => void) | undefined;

        if (cb === undefined) {
            return;
        }

        const all =
            typeof options === "object" &&
            options !== null &&
            (options as { all?: boolean }).all === true;

        queueMicrotask(() => {
            if (all) {
                cb(null, [entry]);
            } else {
                cb(null, entry.address, entry.family);
            }
        });
    }) as LookupFunction;
}

interface HttpsDescriptorProbeResult {
    readonly rawBody: Uint8Array;
    readonly proofHeader: string | string[] | undefined;
}

async function probeHttpsDescriptor(
    candidate: VerifiedServeCandidate,
    probeNonce: string,
    timeoutMs: number,
    options: Pick<ExternalServeDiscoveryOptions, "ca" | "connectOverride">,
): Promise<HttpsDescriptorProbeResult | null> {
    if (timeoutMs <= 0) {
        return null;
    }

    let connectAddress = candidate.address;
    let connectFamily = candidate.family;
    let connectPort = 443;

    if (options.connectOverride !== undefined) {
        let overridden: {
            readonly address: string;
            readonly family: 4 | 6;
            readonly port: number;
        };

        try {
            overridden = options.connectOverride({
                hostname: candidate.hostname,
                address: candidate.address,
                family: candidate.family,
                port: 443,
            });
        } catch {
            return null;
        }

        if (
            typeof overridden.address !== "string" ||
            (overridden.family !== 4 && overridden.family !== 6) ||
            isIP(overridden.address) !== overridden.family ||
            !Number.isInteger(overridden.port) ||
            overridden.port < 1 ||
            overridden.port > 65535
        ) {
            return null;
        }

        connectAddress = overridden.address;
        connectFamily = overridden.family;
        connectPort = overridden.port;
    }

    const pinnedLookup = createSinglePinnedLookup(connectAddress, connectFamily);
    const ca = options.ca;

    return await new Promise<HttpsDescriptorProbeResult | null>((resolve) => {
        let settled = false;
        let activeResponse: IncomingMessage | undefined;
        let req: ClientRequest | undefined;
        let timer: NodeJS.Timeout | undefined;

        const finish = (value: HttpsDescriptorProbeResult | null): void => {
            if (settled) {
                return;
            }

            settled = true;

            if (timer !== undefined) {
                clearTimeout(timer);
            }

            if (value === null) {
                activeResponse?.destroy();
                req?.destroy();
            }

            resolve(value);
        };

        const onResponse = (res: IncomingMessage): void => {
            activeResponse = res;

            if (
                !matchesConnectedAddress(res.socket?.remoteAddress, connectAddress, connectFamily)
            ) {
                finish(null);

                return;
            }

            if (res.statusCode !== 200) {
                finish(null);

                return;
            }

            try {
                assertNoForbiddenPeerHeaders(res.headers);
            } catch {
                finish(null);

                return;
            }

            const rawEncoding = res.headers["content-encoding"];

            if (rawEncoding !== undefined) {
                const normalizedEncoding = Array.isArray(rawEncoding)
                    ? rawEncoding.join(",").trim().toLowerCase()
                    : rawEncoding.trim().toLowerCase();

                if (normalizedEncoding !== "" && normalizedEncoding !== "identity") {
                    finish(null);

                    return;
                }
            }

            const rawContentLength = res.headers["content-length"];

            if (rawContentLength !== undefined) {
                if (Array.isArray(rawContentLength) || !/^\d+$/.test(rawContentLength.trim())) {
                    finish(null);

                    return;
                }

                const declared = Number(rawContentLength.trim());

                if (!Number.isSafeInteger(declared) || declared > MAX_DESCRIPTOR_BYTES) {
                    finish(null);

                    return;
                }
            }

            const chunks: Buffer[] = [];
            let total = 0;

            res.on("data", (chunk: Buffer | Uint8Array) => {
                if (settled) {
                    return;
                }

                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

                total += buf.length;

                if (total > MAX_DESCRIPTOR_BYTES) {
                    finish(null);

                    return;
                }

                if (buf.length > 0) {
                    chunks.push(buf);
                }
            });

            res.on("end", () => {
                if (settled) {
                    return;
                }

                if (!res.complete) {
                    finish(null);

                    return;
                }

                const rawBody = total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);

                finish({
                    rawBody,
                    proofHeader: res.headers[PEER_SELF_PROBE_PROOF_HEADER],
                });
            });

            res.on("aborted", () => {
                finish(null);
            });

            res.on("error", () => {
                finish(null);
            });
        };

        req = httpsRequest(
            {
                protocol: "https:",
                hostname: candidate.hostname,
                port: connectPort,
                method: "GET",
                path: DESCRIPTOR_PATH,
                servername: candidate.hostname,
                rejectUnauthorized: true,
                agent: false,
                lookup: pinnedLookup,
                maxHeaderSize: MAX_PEER_RESPONSE_HEADER_BYTES,
                headers: {
                    host: candidate.hostname,
                    accept: "application/json",
                    "accept-encoding": "identity",
                    "user-agent": PROBE_USER_AGENT,
                    [PEER_SELF_PROBE_NONCE_HEADER]: probeNonce,
                },
                ...(ca === undefined
                    ? {}
                    : {
                          ca: Array.isArray(ca) ? [...ca] : (ca as string | Buffer),
                      }),
            },
            onResponse,
        );

        timer = setTimeout(() => {
            finish(null);
        }, timeoutMs);

        timer.unref?.();

        req.on("socket", (socket) => {
            const verifyRemote = (): void => {
                if (
                    socket.remoteAddress !== undefined &&
                    !matchesConnectedAddress(socket.remoteAddress, connectAddress, connectFamily)
                ) {
                    finish(null);
                }
            };

            if (socket.remoteAddress !== undefined) {
                verifyRemote();
            } else {
                socket.once("connect", verifyRemote);
                socket.once("secureConnect", verifyRemote);
            }
        });

        req.on("error", () => {
            finish(null);
        });

        req.end();
    });
}

/**
 * Passively discover an externally configured Tailscale Serve HTTPS endpoint fronting this exact
 * Pi Pocket instance, verified by FCrDNS + strict TLS + descriptor fingerprint pin + single-use
 * request-and-response-bound ephemeral self-probe proof. Always fails closed to `null`.
 */
export async function discoverExternalTailscaleServe(
    input: DiscoverExternalTailscaleServeInput,
    options: ExternalServeDiscoveryOptions = {},
): Promise<DefaultPeerEndpoint | null> {
    const clock = options.clock ?? SYSTEM_CLOCK;
    const maxOverlayAddresses = normalizeNonNegativeInt(
        options.maxOverlayAddresses,
        EXTERNAL_SERVE_MAX_OVERLAY_ADDRESSES,
    );
    const maxCandidates = normalizeNonNegativeInt(
        options.maxCandidates,
        EXTERNAL_SERVE_MAX_CANDIDATES,
    );
    const maxProbes = normalizeNonNegativeInt(options.maxProbes, EXTERNAL_SERVE_MAX_PROBES);
    const dnsTimeoutMs = normalizeNonNegativeInt(
        options.dnsTimeoutMs,
        EXTERNAL_SERVE_DNS_TIMEOUT_MS,
    );
    const probeTimeoutMs = normalizeNonNegativeInt(
        options.probeTimeoutMs,
        EXTERNAL_SERVE_PROBE_TIMEOUT_MS,
    );
    const totalBudgetMs = normalizeNonNegativeInt(
        options.totalBudgetMs,
        EXTERNAL_SERVE_TOTAL_BUDGET_MS,
    );

    if (
        maxOverlayAddresses === 0 ||
        maxCandidates === 0 ||
        maxProbes === 0 ||
        totalBudgetMs === 0
    ) {
        return null;
    }

    let ifaceMap: NodeJS.Dict<NetworkInterfaceInfo[]>;

    try {
        ifaceMap = (options.networkInterfaces ?? osNetworkInterfaces)();
    } catch {
        return null;
    }

    const localAddresses = listLocalTailscaleOverlayAddresses(ifaceMap, maxOverlayAddresses);

    if (localAddresses.length === 0) {
        return null;
    }

    const osLookupService = options.osLookupService ?? dnsLookupService;
    const osForwardLookup = options.osForwardLookup ?? defaultOsForwardLookup;
    const systemReverse = options.systemReverse ?? dnsReverse;
    const systemForward = options.systemForward ?? defaultSystemForward;
    const tailscaleReverse = options.tailscaleReverse ?? defaultTailscaleReverse;
    const tailscaleForward = options.tailscaleForward ?? defaultTailscaleForward;

    const deadlineAt = clock.now() + totalBudgetMs;
    const remainingBudgetMs = (): number => Math.max(0, deadlineAt - clock.now());
    const maxPtrInspect = Math.max(1, Math.min(MAX_PTR_INSPECT_CAP, maxCandidates * 2));

    const candidates: VerifiedServeCandidate[] = [];
    const seenCandidateKeys = new Set<string>();

    const confirmTierNames = async (
        local: LocalOverlayAddress,
        canonicalLocalIp: string,
        rawNames: readonly string[],
        forwardLookup: (
            hostname: string,
            family: 4 | 6,
            timeoutMs: number,
        ) => Promise<readonly string[]>,
    ): Promise<number> => {
        const inspected = rawNames.slice(0, maxPtrInspect);
        const tierHostnames = new Map<string, string>();

        for (const rawName of inspected) {
            const normalized = normalizeTailscaleMagicDnsHostname(rawName);

            if (normalized !== null && !tierHostnames.has(normalized.hostname)) {
                tierHostnames.set(normalized.hostname, normalized.url);
            }
        }

        let confirmedCount = 0;

        for (const [hostname, url] of tierHostnames) {
            if (candidates.length >= maxCandidates) {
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

            const forwardIps = await withBoundedTimeout(
                () => forwardLookup(hostname, local.family, callTimeout),
                callTimeout,
            );

            if (!Array.isArray(forwardIps)) {
                continue;
            }

            const confirmed = forwardIps.some(
                (entry) =>
                    typeof entry === "string" && canonicalizeIpAddress(entry) === canonicalLocalIp,
            );

            if (confirmed) {
                seenCandidateKeys.add(dedupeKey);
                candidates.push(
                    Object.freeze({
                        hostname,
                        url,
                        address: local.address,
                        family: local.family,
                    }),
                );
                confirmedCount += 1;
            }
        }

        return confirmedCount;
    };

    for (const local of localAddresses) {
        if (candidates.length >= maxCandidates || remainingBudgetMs() <= 0) {
            break;
        }

        const canonicalLocalIp = canonicalizeIpAddress(local.address);

        if (canonicalLocalIp === null) {
            continue;
        }

        // Tier 1: OS resolver (`getnameinfo` / `lookupService` + `lookup`).
        const tier1Timeout = Math.min(dnsTimeoutMs, remainingBudgetMs());

        if (tier1Timeout <= 0) {
            break;
        }

        const lookupServiceResult = await withBoundedTimeout(
            () => osLookupService(local.address, 443),
            tier1Timeout,
        );

        if (
            lookupServiceResult !== null &&
            typeof lookupServiceResult.hostname === "string" &&
            (await confirmTierNames(
                local,
                canonicalLocalIp,
                [lookupServiceResult.hostname],
                (hostname, family) => osForwardLookup(hostname, family),
            )) > 0
        ) {
            continue;
        }

        if (candidates.length >= maxCandidates || remainingBudgetMs() <= 0) {
            break;
        }

        // Tier 2: System c-ares resolver (`dns.reverse` + `resolve4`/`resolve6`).
        const tier2Timeout = Math.min(dnsTimeoutMs, remainingBudgetMs());

        if (tier2Timeout <= 0) {
            break;
        }

        const systemNames = await withBoundedTimeout(
            () => systemReverse(local.address),
            tier2Timeout,
        );

        if (
            Array.isArray(systemNames) &&
            systemNames.length > 0 &&
            (await confirmTierNames(local, canonicalLocalIp, systemNames, (hostname, family) =>
                systemForward(hostname, family),
            )) > 0
        ) {
            continue;
        }

        if (candidates.length >= maxCandidates || remainingBudgetMs() <= 0) {
            break;
        }

        // Tier 3: Direct Tailscale MagicDNS resolver (`100.100.100.100` / `fd7a:115c:a1e0::53`).
        const tier3Timeout = Math.min(dnsTimeoutMs, remainingBudgetMs());

        if (tier3Timeout <= 0) {
            break;
        }

        const tailscaleNames = await withBoundedTimeout(
            () => tailscaleReverse(local.address, local.family, tier3Timeout),
            tier3Timeout,
        );

        if (Array.isArray(tailscaleNames) && tailscaleNames.length > 0) {
            await confirmTierNames(local, canonicalLocalIp, tailscaleNames, tailscaleForward);
        }
    }

    const probeLimit = Math.min(candidates.length, maxProbes);

    for (let i = 0; i < probeLimit; i += 1) {
        const candidate = candidates[i]!;
        const remaining = remainingBudgetMs();

        if (remaining <= 0) {
            break;
        }

        const thisProbeTimeout = Math.min(probeTimeoutMs, remaining);

        if (thisProbeTimeout <= 0) {
            break;
        }

        let attempt: SelfProbeAttemptHandle | undefined;

        try {
            attempt = input.beginSelfProbeAttempt({
                candidateUrl: candidate.url,
                ttlMs: thisProbeTimeout,
            });
            const probeResult = await probeHttpsDescriptor(
                candidate,
                attempt.nonce,
                thisProbeTimeout,
                options,
            );

            if (probeResult === null) {
                continue;
            }

            const untrusted = parseUntrustedDescriptor(probeResult.rawBody);
            const pinned = pinPeerDescriptor(untrusted, input.expectedIdentity.fingerprint, clock);

            if (
                pinned.peerId !== input.expectedIdentity.id ||
                pinned.publicKey !== input.expectedIdentity.publicKey
            ) {
                continue;
            }

            if (
                !attempt.verifyResponse(probeResult.proofHeader, probeResult.rawBody, pinned.peerId)
            ) {
                continue;
            }

            return Object.freeze({
                url: candidate.url,
                source: "discovered",
                accessMode: "tailscale-serve",
                accessLabel: "Tailscale Serve",
                tlsTerminatingTunnel: null,
            });
        } catch {
            // Fail closed on any candidate error and try the next candidate.
        } finally {
            attempt?.dispose();
        }
    }

    return null;
}

interface CacheEntry {
    readonly fingerprint: string;
    readonly value: DefaultPeerEndpoint | null;
    readonly expiresAt: number;
}

interface InFlightDiscovery {
    readonly fingerprint: string;
    readonly generation: number;
    readonly forced: boolean;
    readonly promise: Promise<DefaultPeerEndpoint | null>;
}

/**
 * Generation-scoped, single-flight positive/negative cache for passive external Tailscale Serve
 * discovery.
 */
export class ExternalServeDiscoveryCache {
    readonly #options: ExternalServeDiscoveryOptions;
    readonly #clock: Clock;
    readonly #positiveCacheTtlMs: number;
    readonly #negativeCacheTtlMs: number;
    #generation = 0;
    #cached: CacheEntry | null = null;
    #inFlight: InFlightDiscovery | null = null;

    constructor(options: ExternalServeDiscoveryOptions = {}) {
        this.#options = options;
        this.#clock = options.clock ?? SYSTEM_CLOCK;
        this.#positiveCacheTtlMs = normalizeNonNegativeInt(
            options.positiveCacheTtlMs,
            EXTERNAL_SERVE_POSITIVE_CACHE_TTL_MS,
        );
        this.#negativeCacheTtlMs = normalizeNonNegativeInt(
            options.negativeCacheTtlMs,
            EXTERNAL_SERVE_NEGATIVE_CACHE_TTL_MS,
        );
    }

    /** Synchronous non-expired cache lookup matching `expectedFingerprint`. */
    peek(expectedFingerprint: string | null): DefaultPeerEndpoint | null {
        if (expectedFingerprint === null || this.#cached === null) {
            return null;
        }

        if (this.#cached.fingerprint !== expectedFingerprint) {
            return null;
        }

        if (this.#clock.now() >= this.#cached.expiresAt) {
            return null;
        }

        return this.#cached.value;
    }

    /**
     * Resolve the verified external Tailscale Serve endpoint with positive/negative caching and
     * single-flight coalescing.
     */
    async resolve(input: ExternalServeCacheResolveInput): Promise<DefaultPeerEndpoint | null> {
        if (input.expectedIdentity === null || input.beginSelfProbeAttempt === null) {
            return null;
        }

        const expectedIdentity = input.expectedIdentity;
        const beginSelfProbeAttempt = input.beginSelfProbeAttempt;
        const fingerprint = expectedIdentity.fingerprint;
        const forceRefresh = input.forceRefresh === true;

        if (!forceRefresh) {
            if (
                this.#cached !== null &&
                this.#cached.fingerprint === fingerprint &&
                this.#clock.now() < this.#cached.expiresAt
            ) {
                return this.#cached.value;
            }

            if (
                this.#inFlight !== null &&
                this.#inFlight.fingerprint === fingerprint &&
                this.#inFlight.generation === this.#generation
            ) {
                return await this.#inFlight.promise;
            }
        } else if (
            this.#inFlight !== null &&
            this.#inFlight.fingerprint === fingerprint &&
            this.#inFlight.generation === this.#generation &&
            this.#inFlight.forced
        ) {
            return await this.#inFlight.promise;
        }

        if (forceRefresh || this.#inFlight !== null) {
            this.#generation += 1;
        }

        const runGeneration = this.#generation;

        const runPromise = (async (): Promise<DefaultPeerEndpoint | null> => {
            let result: DefaultPeerEndpoint | null = null;

            try {
                result = await discoverExternalTailscaleServe(
                    {
                        expectedIdentity,
                        beginSelfProbeAttempt,
                    },
                    this.#options,
                );
            } catch {
                result = null;
            }

            if (this.#generation === runGeneration) {
                const ttlMs = result !== null ? this.#positiveCacheTtlMs : this.#negativeCacheTtlMs;

                this.#cached = {
                    fingerprint,
                    value: result,
                    expiresAt: this.#clock.now() + ttlMs,
                };
            }

            return result;
        })();

        const flight: InFlightDiscovery = {
            fingerprint,
            generation: runGeneration,
            forced: forceRefresh,
            promise: runPromise,
        };

        this.#inFlight = flight;

        try {
            return await runPromise;
        } finally {
            if (this.#inFlight === flight) {
                this.#inFlight = null;
            }
        }
    }

    /** Invalidate cached results and detach any older in-flight discovery runs. */
    invalidate(): void {
        this.#generation += 1;
        this.#cached = null;
        this.#inFlight = null;
    }
}
