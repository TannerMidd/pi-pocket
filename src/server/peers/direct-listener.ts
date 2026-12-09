/**
 * Zero-preconfiguration same-tailnet dedicated peer-protocol-only TLS 1.3 listener (`tailnet-pin`).
 *
 * Security invariants:
 * - Zero CLI calls, zero privileged sockets/APIs, and zero reads of OS/Tailscale config files.
 * - Binds exclusively (`exclusive: true`) to a verified local Tailscale overlay interface address
 *   (or an explicit test-only override), never to `0.0.0.0`, `::`, LAN/WAN, or link-local.
 * - Serves ONLY `/peer/v1/*` via the server's existing `peerIngress` handler; all other paths
 *   immediately receive `404` JSON with `cache-control: no-store` and `x-content-type-options: nosniff`.
 * - Authenticates TLS 1.3 directly with the server's Ed25519 peer identity via
 *   `createPeerTlsServer` (private key PEM buffer zero-filled immediately after creation).
 * - Persists `{ version: 1, localPeerId, port }` at `<dataDir>/x.pocket-peers/direct-listener.json`
 *   with `0600` atomic private writes, refusing symlinks and foreign peer ids.
 */
import { Resolver as DnsResolver } from "node:dns/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Server as HttpsServer } from "node:https";
import { isIP } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces as osNetworkInterfaces } from "node:os";
import {
    canonicalizeIpAddress,
    isTailscaleOverlayIpv4,
    isTailscaleOverlayIpv6,
    TAILSCALE_DNS_IPV4,
} from "./endpoint.ts";
import { normalizeTailscaleMagicDnsHostname } from "./external-serve-discovery.ts";
import { createPeerTlsServer, type PeerId, type PeerIdentity, peerIdsEqual } from "./identity.ts";
import {
    assertAllowedKeys,
    isPlainRecord,
    parseBoundedJson,
    PEER_DIRECT_LISTENER_FILE,
    PEER_ROUTE_PREFIX,
} from "./limits.ts";
import { atomicWritePrivateFile, errnoCode, readBoundedPrivateFile } from "./storage-fs.ts";

const MAX_DIRECT_LISTENER_FILE_BYTES = 4 * 1024;
const DIRECT_LISTENER_FILE_KEYS = new Set(["version", "localPeerId", "port"]);
const TAILSCALE_IFACE_RE = /^tailscale/i;
const TUNNEL_IFACE_RE = /^(?:utun|tun)\d+$/i;
const NON_TUNNEL_IFACE_RE = /^(?:eth|en|wl|enp|ens|docker|veth|br-|ethernet|wi-fi)/i;
const DEFAULT_DNS_TIMEOUT_MS = 600;
const MAX_TIER2_CANDIDATES = 4;
const MAX_PTR_CHECK = 8;

const DIRECT_HEADERS_TIMEOUT_MS = 15_000;
const DIRECT_REQUEST_TIMEOUT_MS = 60_000;
const DIRECT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const DIRECT_MAX_HEADER_SIZE = 16_384;

export interface SelectedTailscaleBindAddress {
    readonly address: string;
    readonly family: 4 | 6;
    readonly interfaceName: string;
    readonly tier: 1 | 2;
}

export interface SelectLocalTailscaleBindAddressOptions {
    readonly networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
    readonly reverseLookup?: (
        address: string,
        family: 4 | 6,
        timeoutMs: number,
    ) => Promise<readonly string[]>;
    readonly forwardLookup?: (
        hostname: string,
        family: 4 | 6,
        timeoutMs: number,
    ) => Promise<readonly string[]>;
    readonly dnsTimeoutMs?: number;
}

export interface ActiveDirectListenerEndpoint {
    readonly origin: string;
    readonly url: string;
    readonly advertiseHost: string;
    readonly bindHost: string;
    readonly port: number;
    readonly interfaceName: string;
    readonly transportMode: "tailnet-pin";
}

export interface PeerDirectListenerOptions extends SelectLocalTailscaleBindAddressOptions {
    readonly enabled?: boolean;
    readonly bindHostOverride?: string;
    readonly preferredPort?: number;
    readonly nowMs?: () => number;
    readonly log?: (line: string) => void;
}

export interface PeerDirectListenerManagerConfig extends PeerDirectListenerOptions {
    readonly dataDir: string;
    readonly peerIngress: (
        request: IncomingMessage,
        response: ServerResponse,
        rawTarget: string,
    ) => Promise<void> | void;
}

interface AddressRecord {
    readonly address: string;
    readonly canonical: string;
    readonly family: 4 | 6;
}

interface Tier1InterfaceCandidate {
    readonly interfaceName: string;
    readonly isTailscaleNamed: boolean;
    readonly chosen: AddressRecord;
}

interface Tier2AddressCandidate {
    readonly interfaceName: string;
    readonly address: string;
    readonly canonical: string;
}

function isDirectPeerIngressPath(rawTarget: string): boolean {
    return (
        rawTarget === "/peer/v1" ||
        rawTarget.startsWith(PEER_ROUTE_PREFIX) ||
        rawTarget.startsWith("/peer/v1?")
    );
}

async function defaultMagicDnsReverse(
    address: string,
    _family: 4 | 6,
    timeoutMs: number,
): Promise<readonly string[]> {
    const resolver = new DnsResolver({
        timeout: Math.max(1, Math.floor(timeoutMs)),
        tries: 1,
    });

    resolver.setServers([TAILSCALE_DNS_IPV4]);

    let timer: NodeJS.Timeout | undefined;

    try {
        return await Promise.race([
            resolver.reverse(address),
            new Promise<readonly string[]>((_, reject) => {
                timer = setTimeout(
                    () => {
                        try {
                            resolver.cancel();
                        } catch {
                            // Ignore cancel errors if c-ares already settled.
                        }

                        reject(new Error("MagicDNS reverse lookup timed out"));
                    },
                    Math.max(1, Math.floor(timeoutMs)),
                );
                timer.unref?.();
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function defaultMagicDnsForward(
    hostname: string,
    family: 4 | 6,
    timeoutMs: number,
): Promise<readonly string[]> {
    const resolver = new DnsResolver({
        timeout: Math.max(1, Math.floor(timeoutMs)),
        tries: 1,
    });

    resolver.setServers([TAILSCALE_DNS_IPV4]);

    let timer: NodeJS.Timeout | undefined;

    try {
        return await Promise.race([
            family === 4 ? resolver.resolve4(hostname) : resolver.resolve6(hostname),
            new Promise<readonly string[]>((_, reject) => {
                timer = setTimeout(
                    () => {
                        try {
                            resolver.cancel();
                        } catch {
                            // Ignore cancel errors if c-ares already settled.
                        }

                        reject(new Error("MagicDNS forward lookup timed out"));
                    },
                    Math.max(1, Math.floor(timeoutMs)),
                );
                timer.unref?.();
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

function compareAddressRecords(a: AddressRecord, b: AddressRecord): number {
    if (a.canonical !== b.canonical) {
        return a.canonical < b.canonical ? -1 : 1;
    }

    return a.address < b.address ? -1 : a.address > b.address ? 1 : 0;
}

function dedupeAndSortAddresses(records: readonly AddressRecord[]): AddressRecord[] {
    const sorted = [...records].sort(compareAddressRecords);
    const seen = new Set<string>();
    const out: AddressRecord[] = [];

    for (const item of sorted) {
        if (seen.has(item.canonical)) {
            continue;
        }

        seen.add(item.canonical);
        out.push(item);
    }

    return out;
}

/**
 * Select a local Tailscale overlay IP address suitable for binding the dedicated `tailnet-pin`
 * peer listener, using only `os.networkInterfaces()` and (only for Tier 2 tunnel interfaces without
 * a co-located Tailscale IPv6 ULA) bounded MagicDNS reverse+forward corroboration.
 */
export async function selectLocalTailscaleBindAddress(
    options: SelectLocalTailscaleBindAddressOptions = {},
): Promise<SelectedTailscaleBindAddress | null> {
    let ifaceMap: NodeJS.Dict<NetworkInterfaceInfo[]>;

    try {
        ifaceMap = (options.networkInterfaces ?? osNetworkInterfaces)();
    } catch {
        return null;
    }

    const tier1: Tier1InterfaceCandidate[] = [];
    const tier2: Tier2AddressCandidate[] = [];

    for (const [interfaceName, entries] of Object.entries(ifaceMap)) {
        if (!Array.isArray(entries)) {
            continue;
        }

        const rawIpv4: AddressRecord[] = [];
        const rawIpv6: AddressRecord[] = [];

        for (const entry of entries) {
            if (entry === undefined || entry === null || entry.internal === true) {
                continue;
            }

            if (typeof entry.address !== "string") {
                continue;
            }

            if (isTailscaleOverlayIpv4(entry.address)) {
                const canonical = canonicalizeIpAddress(entry.address);

                if (canonical !== null) {
                    rawIpv4.push({ address: entry.address, canonical, family: 4 });
                }
            } else if (isTailscaleOverlayIpv6(entry.address)) {
                const canonical = canonicalizeIpAddress(entry.address);

                if (canonical !== null) {
                    rawIpv6.push({ address: entry.address, canonical, family: 6 });
                }
            }
        }

        const ipv4s = dedupeAndSortAddresses(rawIpv4);
        const ipv6s = dedupeAndSortAddresses(rawIpv6);

        if (ipv4s.length === 0 && ipv6s.length === 0) {
            continue;
        }

        const isTailscaleNamed = TAILSCALE_IFACE_RE.test(interfaceName);
        const hasTailscaleUla = ipv6s.length > 0;

        // Tier 1: co-located Tailscale IPv6 ULA OR explicit `tailscale*` interface name.
        if (hasTailscaleUla || isTailscaleNamed) {
            const chosen = ipv4s[0] ?? ipv6s[0]!;

            tier1.push({
                interfaceName,
                isTailscaleNamed,
                chosen,
            });
            continue;
        }

        // Hard-reject non-tunnel interfaces carrying only 100.64.0.0/10 (e.g. CGNAT WAN/LAN/Docker).
        if (NON_TUNNEL_IFACE_RE.test(interfaceName) || !TUNNEL_IFACE_RE.test(interfaceName)) {
            continue;
        }

        // Tier 2 candidate: utunN/tunN carrying 100.64/10 without IPv6 ULA -> needs MagicDNS proof.
        for (const v4 of ipv4s) {
            tier2.push({
                interfaceName,
                address: v4.address,
                canonical: v4.canonical,
            });
        }
    }

    if (tier1.length > 0) {
        tier1.sort((a, b) => {
            // Prefer IPv4 over IPv6, then `tailscale*` interfaces, then deterministic lexical order.
            if (a.chosen.family !== b.chosen.family) {
                return a.chosen.family - b.chosen.family;
            }

            if (a.isTailscaleNamed !== b.isTailscaleNamed) {
                return a.isTailscaleNamed ? -1 : 1;
            }

            if (a.interfaceName !== b.interfaceName) {
                return a.interfaceName < b.interfaceName ? -1 : 1;
            }

            return compareAddressRecords(a.chosen, b.chosen);
        });

        const winner = tier1[0]!;

        return Object.freeze({
            address: winner.chosen.address,
            family: winner.chosen.family,
            interfaceName: winner.interfaceName,
            tier: 1,
        });
    }

    if (tier2.length === 0) {
        return null;
    }

    tier2.sort((a, b) => {
        if (a.interfaceName !== b.interfaceName) {
            return a.interfaceName < b.interfaceName ? -1 : 1;
        }

        if (a.canonical !== b.canonical) {
            return a.canonical < b.canonical ? -1 : 1;
        }

        return a.address < b.address ? -1 : a.address > b.address ? 1 : 0;
    });

    const reverseLookup = options.reverseLookup ?? defaultMagicDnsReverse;
    const forwardLookup = options.forwardLookup ?? defaultMagicDnsForward;
    const dnsTimeoutMs =
        options.dnsTimeoutMs !== undefined && Number.isFinite(options.dnsTimeoutMs)
            ? Math.max(1, Math.floor(options.dnsTimeoutMs))
            : DEFAULT_DNS_TIMEOUT_MS;

    const bounded = tier2.slice(0, MAX_TIER2_CANDIDATES);

    for (const candidate of bounded) {
        let ptrs: readonly string[];

        try {
            ptrs = await reverseLookup(candidate.address, 4, dnsTimeoutMs);
        } catch {
            continue;
        }

        if (!Array.isArray(ptrs)) {
            continue;
        }

        for (const ptr of ptrs.slice(0, MAX_PTR_CHECK)) {
            const normalized = normalizeTailscaleMagicDnsHostname(ptr);

            if (normalized === null) {
                continue;
            }

            let forwardIps: readonly string[];

            try {
                forwardIps = await forwardLookup(normalized.hostname, 4, dnsTimeoutMs);
            } catch {
                continue;
            }

            if (!Array.isArray(forwardIps)) {
                continue;
            }

            const confirmed = forwardIps.some(
                (ip) => canonicalizeIpAddress(ip) === candidate.canonical,
            );

            if (confirmed) {
                return Object.freeze({
                    address: candidate.address,
                    family: 4,
                    interfaceName: candidate.interfaceName,
                    tier: 2,
                });
            }
        }
    }

    return null;
}

function formatDirectOrigin(host: string, port: number): string {
    const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    const formattedHost = isIP(bare) === 6 ? `[${bare}]` : bare;

    return `https://${formattedHost}:${port}`;
}

function listenExclusive(server: HttpsServer, host: string, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException): void => {
            server.off("listening", onListening);
            reject(error);
        };

        const onListening = (): void => {
            server.off("error", onError);

            const addr = server.address();

            if (addr === null || typeof addr === "string") {
                reject(new Error("Direct peer listener did not bind a TCP port."));

                return;
            }

            resolve(addr.port);
        };

        server.once("error", onError);
        server.once("listening", onListening);
        server.listen({ host, port, exclusive: true });
    });
}

async function closeHttpsServer(server: HttpsServer): Promise<void> {
    try {
        server.closeAllConnections?.();
    } catch {
        // Ignore errors when connections are already closed.
    }

    await new Promise<void>((resolve) => {
        try {
            server.close(() => resolve());
        } catch {
            resolve();
        }
    });
}

/**
 * Lifecycle manager for the dedicated peer-protocol-only Ed25519-pinned TLS 1.3 listener.
 * Lazy-started when needed, auto-started on boot when previously persisted, rebinds cleanly on
 * Tailscale IP changes, and shuts down cleanly on Peers disable, storage fault, or app close.
 */
export class PeerDirectListenerManager {
    readonly #dataDir: string;
    readonly #peerIngress: PeerDirectListenerManagerConfig["peerIngress"];
    readonly #enabled: boolean;
    readonly #networkInterfaces: PeerDirectListenerOptions["networkInterfaces"];
    readonly #reverseLookup: PeerDirectListenerOptions["reverseLookup"];
    readonly #forwardLookup: PeerDirectListenerOptions["forwardLookup"];
    readonly #dnsTimeoutMs: number | undefined;
    readonly #bindHostOverride: string | undefined;
    readonly #preferredPort: number | undefined;
    readonly #nowMs: (() => number) | undefined;
    readonly #log: ((line: string) => void) | undefined;

    #server: HttpsServer | null = null;
    #active: ActiveDirectListenerEndpoint | null = null;
    #activePeerId: PeerId | null = null;
    #generation = 0;
    #inFlight: Promise<unknown> = Promise.resolve();

    constructor(config: PeerDirectListenerManagerConfig) {
        this.#dataDir = config.dataDir;
        this.#peerIngress = config.peerIngress;
        this.#enabled = config.enabled !== false;
        this.#networkInterfaces = config.networkInterfaces;
        this.#reverseLookup = config.reverseLookup;
        this.#forwardLookup = config.forwardLookup;
        this.#dnsTimeoutMs = config.dnsTimeoutMs;
        this.#bindHostOverride = config.bindHostOverride;
        this.#preferredPort = config.preferredPort;
        this.#nowMs = config.nowMs;
        this.#log = config.log;
    }

    /** Currently bound direct listener endpoint, or `null` when stopped. */
    activeEndpoint(): ActiveDirectListenerEndpoint | null {
        return this.#active;
    }

    /**
     * True iff `<dataDir>/x.pocket-peers/direct-listener.json` exists as a valid, private,
     * non-symlink config belonging to `localPeerId`.
     */
    hasPersistedState(localPeerId: PeerId): boolean {
        if (!this.#enabled) {
            return false;
        }

        return this.#readPersistedPort(localPeerId).port !== null;
    }

    /**
     * Ensure the dedicated TLS 1.3 peer listener is bound for `identity`.
     * Returns the active endpoint or `null` if disabled or no local Tailscale address is available.
     */
    ensureStarted(identity: PeerIdentity): Promise<ActiveDirectListenerEndpoint | null> {
        if (!this.#enabled) {
            return Promise.resolve(null);
        }

        const run = async (): Promise<ActiveDirectListenerEndpoint | null> => {
            const gen = this.#generation;
            const target = await this.#resolveBindTarget();

            if (this.#generation !== gen) {
                return null;
            }

            if (target === null) {
                await this.#closeActiveServer();

                return null;
            }

            if (
                this.#server !== null &&
                this.#active !== null &&
                this.#activePeerId !== null &&
                peerIdsEqual(this.#activePeerId, identity.id) &&
                this.#active.bindHost === target.bindHost
            ) {
                return this.#active;
            }

            // IP address or identity changed: cleanly stop previous listener before binding.
            await this.#closeActiveServer();

            if (this.#generation !== gen) {
                return null;
            }

            const persisted = this.#readPersistedPort(identity.id);

            if (persisted.tampered) {
                this.#log?.("Direct peer listener config is damaged or belongs to another peer.");

                return null;
            }

            const desiredPort = persisted.port ?? this.#preferredPort ?? 0;
            const server = this.#createServer(identity);
            let boundPort: number;

            try {
                try {
                    boundPort = await listenExclusive(server, target.bindHost, desiredPort);
                } catch (error) {
                    const code = errnoCode(error);

                    if (desiredPort !== 0 && (code === "EADDRINUSE" || code === "EACCES")) {
                        boundPort = await listenExclusive(server, target.bindHost, 0);
                    } else {
                        throw error;
                    }
                }
            } catch (error) {
                await closeHttpsServer(server);
                this.#log?.(
                    `Direct peer listener could not bind ${target.bindHost}: ${(error as Error).message}`,
                );

                return null;
            }

            server.on("error", (error: Error) => {
                this.#log?.(`Direct peer listener error: ${error.message}`);
            });

            if (this.#generation !== gen) {
                await closeHttpsServer(server);

                return null;
            }

            if (persisted.port !== boundPort) {
                try {
                    this.#writePersistedPort(identity.id, boundPort);
                } catch (error) {
                    await closeHttpsServer(server);
                    this.#log?.(
                        `Direct peer listener failed to persist port: ${(error as Error).message}`,
                    );

                    return null;
                }
            }

            if (this.#generation !== gen) {
                await closeHttpsServer(server);

                return null;
            }

            const origin = formatDirectOrigin(target.advertiseHost, boundPort);
            const active: ActiveDirectListenerEndpoint = Object.freeze({
                origin,
                url: origin,
                advertiseHost: target.advertiseHost,
                bindHost: target.bindHost,
                port: boundPort,
                interfaceName: target.interfaceName,
                transportMode: "tailnet-pin",
            });

            this.#server = server;
            this.#active = active;
            this.#activePeerId = identity.id;

            return active;
        };

        const chained = this.#inFlight.then(run, run);

        this.#inFlight = chained.then(
            () => undefined,
            () => undefined,
        );

        return chained;
    }

    /** Immediately stop the dedicated TLS 1.3 peer listener and close all active connections. */
    async stop(): Promise<void> {
        const stopGen = (this.#generation += 1);

        const currentServer = this.#server;

        this.#server = null;
        this.#active = null;
        this.#activePeerId = null;

        if (currentServer !== null) {
            await closeHttpsServer(currentServer);
        }

        await this.#inFlight;

        if (this.#generation === stopGen) {
            await this.#closeActiveServer();
        }
    }

    async #closeActiveServer(): Promise<void> {
        const server = this.#server;

        this.#server = null;
        this.#active = null;
        this.#activePeerId = null;

        if (server !== null) {
            await closeHttpsServer(server);
        }
    }

    async #resolveBindTarget(): Promise<{
        readonly bindHost: string;
        readonly advertiseHost: string;
        readonly interfaceName: string;
    } | null> {
        if (this.#bindHostOverride !== undefined) {
            const bare =
                this.#bindHostOverride.startsWith("[") && this.#bindHostOverride.endsWith("]")
                    ? this.#bindHostOverride.slice(1, -1)
                    : this.#bindHostOverride;

            if (isIP(bare) === 0) {
                return null;
            }

            return {
                bindHost: bare,
                advertiseHost: bare,
                interfaceName: "override",
            };
        }

        const selected = await selectLocalTailscaleBindAddress({
            networkInterfaces: this.#networkInterfaces,
            reverseLookup: this.#reverseLookup,
            forwardLookup: this.#forwardLookup,
            dnsTimeoutMs: this.#dnsTimeoutMs,
        });

        if (selected === null) {
            return null;
        }

        return {
            bindHost: selected.address,
            advertiseHost: selected.address,
            interfaceName: selected.interfaceName,
        };
    }

    #createServer(identity: PeerIdentity): HttpsServer {
        const handler = (request: IncomingMessage, response: ServerResponse): void => {
            const rawTarget = request.url ?? "/";

            response.setHeader("x-content-type-options", "nosniff");

            if (isDirectPeerIngressPath(rawTarget)) {
                Promise.resolve(this.#peerIngress(request, response, rawTarget)).catch(() => {
                    if (!response.headersSent && !response.destroyed && !response.writableEnded) {
                        response.writeHead(500, {
                            "content-type": "application/json; charset=utf-8",
                            "cache-control": "no-store",
                            "x-content-type-options": "nosniff",
                        });
                        response.end(JSON.stringify({ error: "Internal server error" }));
                    } else if (!response.destroyed && !response.writableEnded) {
                        response.end();
                    }
                });

                return;
            }

            response.writeHead(404, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
            });
            response.end(JSON.stringify({ error: "Not found" }));
        };

        return createPeerTlsServer(identity, handler, {
            headersTimeout: DIRECT_HEADERS_TIMEOUT_MS,
            requestTimeout: DIRECT_REQUEST_TIMEOUT_MS,
            keepAliveTimeout: DIRECT_KEEP_ALIVE_TIMEOUT_MS,
            maxHeaderSize: DIRECT_MAX_HEADER_SIZE,
            ...(this.#nowMs === undefined ? {} : { nowMs: this.#nowMs() }),
        });
    }

    #readPersistedPort(localPeerId: PeerId): {
        readonly port: number | null;
        readonly tampered: boolean;
    } {
        let raw: Buffer | undefined;

        try {
            raw = readBoundedPrivateFile(
                this.#dataDir,
                PEER_DIRECT_LISTENER_FILE,
                MAX_DIRECT_LISTENER_FILE_BYTES,
                "STORAGE_DAMAGED",
                "Peer direct listener config",
            );
        } catch {
            return { port: null, tampered: true };
        }

        if (raw === undefined) {
            return { port: null, tampered: false };
        }

        try {
            const parsed = parseBoundedJson(
                raw,
                MAX_DIRECT_LISTENER_FILE_BYTES,
                "Peer direct listener config",
            );

            if (!isPlainRecord(parsed)) {
                return { port: null, tampered: true };
            }

            assertAllowedKeys(parsed, DIRECT_LISTENER_FILE_KEYS, "Peer direct listener config");

            if (
                parsed.version !== 1 ||
                typeof parsed.localPeerId !== "string" ||
                !peerIdsEqual(parsed.localPeerId, localPeerId) ||
                typeof parsed.port !== "number" ||
                !Number.isInteger(parsed.port) ||
                parsed.port < 1 ||
                parsed.port > 65535
            ) {
                return { port: null, tampered: true };
            }

            return { port: parsed.port, tampered: false };
        } catch {
            return { port: null, tampered: true };
        }
    }

    #writePersistedPort(localPeerId: PeerId, port: number): void {
        const payload = Buffer.from(
            `${JSON.stringify({ version: 1, localPeerId, port }, null, 4)}\n`,
            "utf8",
        );

        atomicWritePrivateFile(
            this.#dataDir,
            PEER_DIRECT_LISTENER_FILE,
            payload,
            "STORAGE_DAMAGED",
        );
    }
}
