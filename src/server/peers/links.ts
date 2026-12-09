/**
 * Persistent, fail-closed store for confirmed incoming and outgoing peer links at
 * `<dataDir>/x.pocket-peers/links.json` (mode 0600, rules 34, 37, 38, 40, and 50).
 *
 * Security invariants:
 * - Incoming records NEVER store a home address, endpoint, or credential (rule 38: one-way).
 * - Only confirmed incoming links are persisted; pending unconfirmed pairings stay volatile.
 * - Ceilings narrow monotonically (`assertNarrowedCeiling`); outgoing endpoints never downgrade
 *   from `https:` to `http:`.
 * - Links unused for more than 30 days (`IDLE_LINK_EXPIRY_MS`) expire and cannot authorize or be
 *   resurrected by `touch`.
 * - Corrupt, symlinked, or insecurely-permissioned `links.json` fails closed (`STORAGE_DAMAGED`).
 */
import { join } from "node:path";
import { assertNarrowedCeiling, type PeerCeiling, validatePeerCeiling } from "./descriptor.ts";
import {
    pruneFolderBindingsToCeiling,
    pruneWorktreeRepoRootsToCeiling,
    validateStoredFolderBindings,
    validateStoredWorktreeRepoRoots,
} from "./fence.ts";
import {
    detectTlsTerminatingTunnel,
    normalizePeerEndpoint,
    type NormalizePeerEndpointOptions,
    type PeerEndpointTransport,
} from "./endpoint.ts";
import {
    parsePeerId,
    type PeerFingerprint,
    type PeerId,
    peerIdsEqual,
    verifySelfCertifyingPublicIdentity,
} from "./identity.ts";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
    IDLE_LINK_EXPIRY_MS,
    isLowerHex32,
    isPlainRecord,
    MAX_INCOMING_LINKS,
    MAX_LINKS_FILE_BYTES,
    MAX_OUTGOING_LINKS,
    parseBoundedJson,
    PEER_LINKS_FILE,
    PEER_STORAGE_DIR,
    PeerProtocolError,
    validatePeerDisplayName,
} from "./limits.ts";
import type { ConfirmedIncomingLink, VerifiedPairingResult } from "./pairing.ts";
import { atomicWritePrivateFile, readBoundedPrivateFile } from "./storage-fs.ts";

const FILE_KEYS = new Set(["version", "localPeerId", "incoming", "outgoing"]);
const INCOMING_LINK_KEYS = new Set([
    "direction",
    "linkId",
    "peerId",
    "publicKey",
    "fingerprint",
    "peerName",
    "ceiling",
    "folderBindings",
    "worktreeRepoRoots",
    "confirmedAt",
    "lastUsedAt",
]);
const OUTGOING_LINK_KEYS = new Set([
    "direction",
    "linkId",
    "peerId",
    "publicKey",
    "fingerprint",
    "peerName",
    "endpoint",
    "transportMode",
    "allowTlsTerminatingTunnel",
    "endpointGeneration",
    "confirmation",
    "ceiling",
    "agentsEnabled",
    "pairedAt",
    "lastUsedAt",
]);

const INCOMING_LIMIT_KEYS = new Set([
    "maxSpendUsd",
    "maxRunningSessions",
    "maxStartsPerHour",
    "maxMessagesPerHour",
]);

/** Receiver-owned numeric limit update (never widens scopes, reach, folders, models, or opt-in modes). */
export interface PeerLinkLimitsUpdate {
    readonly maxSpendUsd?: number | null;
    readonly maxRunningSessions?: number | null;
    readonly maxStartsPerHour?: number | null;
    readonly maxMessagesPerHour?: number | null;
}

function isLimitTightened(current: number | null, next: number | null): boolean {
    if (next === null) {
        return false;
    }

    return current === null || next < current;
}

/** True when any numeric limit in `next` is strictly tighter than in `current`. */
export function arePeerLimitsTightened(current: PeerCeiling, next: PeerCeiling): boolean {
    return (
        isLimitTightened(current.maxSpendUsd, next.maxSpendUsd) ||
        isLimitTightened(current.maxRunningSessions, next.maxRunningSessions) ||
        isLimitTightened(current.maxStartsPerHour, next.maxStartsPerHour) ||
        isLimitTightened(current.maxMessagesPerHour, next.maxMessagesPerHour)
    );
}

/** Validate a receiver-owned numeric limit update against an existing incoming link's ceiling. */
export function resolveIncomingLimitsCeiling(
    existing: PeerCeiling,
    rawLimits: unknown,
): PeerCeiling {
    if (!isPlainRecord(rawLimits)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Peer limits update must be an object.");
    }

    assertAllowedKeys(rawLimits, INCOMING_LIMIT_KEYS, "Peer limits update");

    const resolvedLimits: {
        maxSpendUsd?: unknown;
        maxRunningSessions?: unknown;
        maxStartsPerHour?: unknown;
        maxMessagesPerHour?: unknown;
    } = {};

    if (Object.hasOwn(rawLimits, "maxSpendUsd")) {
        resolvedLimits.maxSpendUsd = rawLimits.maxSpendUsd;
    }

    if (Object.hasOwn(rawLimits, "maxRunningSessions")) {
        resolvedLimits.maxRunningSessions = rawLimits.maxRunningSessions;
    }

    if (Object.hasOwn(rawLimits, "maxStartsPerHour")) {
        resolvedLimits.maxStartsPerHour = rawLimits.maxStartsPerHour;
    }

    if (Object.hasOwn(rawLimits, "maxMessagesPerHour")) {
        resolvedLimits.maxMessagesPerHour = rawLimits.maxMessagesPerHour;
    }

    if (Object.keys(resolvedLimits).length === 0) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Peer limits update must specify at least one limit.",
        );
    }

    const nextCeiling = validatePeerCeiling({
        ...existing,
        ...resolvedLimits,
    });
    const canExecute = existing.scopes.includes("start") || existing.scopes.includes("message");

    if (
        !canExecute &&
        (nextCeiling.maxRunningSessions !== 0 ||
            nextCeiling.maxStartsPerHour !== 0 ||
            nextCeiling.maxMessagesPerHour !== 0)
    ) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "View-only links cannot enable execution limits.",
        );
    }

    return nextCeiling;
}

/** Remote B-owner confirmation status tracked locally on home server A (distinct from link storage). */
export type OutgoingLinkConfirmation = "awaiting_peer_owner" | "confirmed";

/** Confirmed incoming link stored on server B. Never carries a home address or credential (rule 38). */
export interface StoredIncomingLink {
    readonly direction: "incoming";
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly publicKey: string;
    readonly fingerprint: PeerFingerprint;
    readonly peerName: string;
    readonly ceiling: PeerCeiling;
    /** B-only pinned canonical local folder bindings (never sent on wire). */
    readonly folderBindings?: Readonly<Record<string, string>>;
    /** B-only pinned canonical local git repository roots eligible for worktree starts (never sent on wire). */
    readonly worktreeRepoRoots?: Readonly<Record<string, string>>;
    readonly confirmedAt: number;
    readonly lastUsedAt: number;
}

/** Paired outgoing link stored on home server A. */
export interface StoredOutgoingLink {
    readonly direction: "outgoing";
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly publicKey: string;
    readonly fingerprint: PeerFingerprint;
    readonly peerName: string;
    readonly endpoint: string;
    readonly transportMode: PeerEndpointTransport;
    readonly allowTlsTerminatingTunnel: boolean;
    readonly endpointGeneration: number;
    readonly confirmation: OutgoingLinkConfirmation;
    readonly ceiling: PeerCeiling;
    /** A-owner per-link agent switch; never widens a ceiling with `allowAgents: false`. */
    readonly agentsEnabled: boolean;
    readonly pairedAt: number;
    readonly lastUsedAt: number;
}

export interface SaveOutgoingLinkOptions {
    readonly allowTlsTerminatingTunnel?: boolean;
    readonly agentsEnabled?: boolean;
    readonly transportMode?: PeerEndpointTransport;
}

/** Non-mutating review result for changing an outgoing link's endpoint (downgrade & tunnel consent). */
export interface OutgoingEndpointReview {
    readonly currentEndpoint: string;
    readonly currentProtocol: "https:" | "http:";
    readonly currentTransportMode: PeerEndpointTransport;
    readonly candidateEndpoint: string | null;
    readonly candidateProtocol: "https:" | "http:" | null;
    readonly candidateTransportMode: PeerEndpointTransport | null;
    readonly allowed: boolean;
    readonly downgrade: boolean;
    readonly tlsTerminatingTunnel: string | null;
    readonly requiresTunnelOptIn: boolean;
    readonly tunnelWarning: string | null;
    readonly requiresProbe: boolean;
    readonly errorCode: PeerProtocolError["code"] | null;
    readonly message: string | null;
}

/**
 * Determine the effective transport mode for a candidate outgoing endpoint update.
 * When `explicitTransportMode` is omitted and the existing link uses `"tailnet-pin"`, keeps
 * `"tailnet-pin"` if the candidate is a valid direct Tailscale overlay IP (or loopback under
 * `allowLoopbackPeerPin`) with an explicit port, and otherwise treats it as `"https"` for a clean
 * upgrade to CA-verified HTTPS / Tailscale Serve.
 */
export function resolveNextOutgoingTransportMode(
    existingTransportMode: PeerEndpointTransport,
    nextEndpoint: unknown,
    explicitTransportMode: PeerEndpointTransport | undefined,
    options: {
        readonly allowLoopbackHttp?: boolean;
        readonly allowLoopbackPeerPin?: boolean;
    } = {},
): PeerEndpointTransport {
    if (explicitTransportMode !== undefined) {
        if (explicitTransportMode !== "https" && explicitTransportMode !== "tailnet-pin") {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Unsupported peer transport mode.");
        }

        return explicitTransportMode;
    }

    if (existingTransportMode !== "tailnet-pin") {
        return "https";
    }

    try {
        normalizePeerEndpoint(nextEndpoint, {
            allowLoopbackHttp: options.allowLoopbackHttp ?? true,
            allowLoopbackPeerPin: options.allowLoopbackPeerPin === true,
            allowTlsTerminatingTunnel: false,
            transportMode: "tailnet-pin",
        });

        return "tailnet-pin";
    } catch {
        return "https";
    }
}

/** Warning text shown to A's owner before opting into a third-party TLS-terminating tunnel (§H). */
export function formatTlsTunnelWarning(tunnelLabel: string): string {
    return `${tunnelLabel} terminates TLS at a third party: signatures stop forgery and replay, but the tunnel provider can read traffic.`;
}

/**
 * Evaluate a proposed outgoing endpoint change without mutating storage or cancelling live work.
 * Surfaces transport downgrade refusal and third-party TLS tunnel consent warnings explicitly.
 */
export function reviewOutgoingEndpointChange(
    existing: StoredOutgoingLink,
    nextEndpoint: unknown,
    options: {
        readonly allowLoopbackHttp?: boolean;
        readonly allowLoopbackPeerPin?: boolean;
        readonly allowTlsTerminatingTunnel?: boolean;
        readonly transportMode?: PeerEndpointTransport;
    } = {},
): OutgoingEndpointReview {
    const allowLoopbackHttp = options.allowLoopbackHttp ?? true;
    const allowLoopbackPeerPin = options.allowLoopbackPeerPin === true;
    const previous = normalizePeerEndpoint(existing.endpoint, {
        allowLoopbackHttp,
        allowLoopbackPeerPin,
        allowTlsTerminatingTunnel: existing.allowTlsTerminatingTunnel,
        transportMode: existing.transportMode,
    });
    const allowTunnel = options.allowTlsTerminatingTunnel === true;
    let nextTransportMode: PeerEndpointTransport | null = null;

    try {
        nextTransportMode = resolveNextOutgoingTransportMode(
            existing.transportMode,
            nextEndpoint,
            options.transportMode,
            { allowLoopbackHttp, allowLoopbackPeerPin },
        );

        const normalized = normalizePeerEndpoint(nextEndpoint, {
            allowLoopbackHttp,
            allowLoopbackPeerPin,
            allowTlsTerminatingTunnel: allowTunnel,
            transportMode: nextTransportMode,
            previousEndpoint: {
                endpoint: previous,
                transportMode: existing.transportMode,
            },
        });
        const tunnel = normalized.tlsTerminatingTunnel ?? null;

        return Object.freeze({
            currentEndpoint: previous.url,
            currentProtocol: previous.protocol,
            currentTransportMode: existing.transportMode,
            candidateEndpoint: normalized.url,
            candidateProtocol: normalized.protocol,
            candidateTransportMode: nextTransportMode,
            allowed: true,
            downgrade: false,
            tlsTerminatingTunnel: tunnel,
            requiresTunnelOptIn: false,
            tunnelWarning: tunnel === null ? null : formatTlsTunnelWarning(tunnel),
            requiresProbe: true,
            errorCode: null,
            message: null,
        });
    } catch (error) {
        const protocolError =
            error instanceof PeerProtocolError
                ? error
                : new PeerProtocolError("INVALID_ENDPOINT", 400, "Peer endpoint is invalid.");

        // Inspect candidate syntax without downgrade/tunnel gates so the review can name the tunnel or protocol.
        let candidateEndpoint: string | null = null;
        let candidateProtocol: "https:" | "http:" | null = null;
        let tunnel: string | null = null;

        try {
            const inspected = normalizePeerEndpoint(nextEndpoint, {
                allowLoopbackHttp,
                allowLoopbackPeerPin,
                allowTlsTerminatingTunnel: true,
                ...(nextTransportMode === null ? {} : { transportMode: nextTransportMode }),
            });

            candidateEndpoint = inspected.url;
            candidateProtocol = inspected.protocol;
            tunnel =
                inspected.tlsTerminatingTunnel ??
                detectTlsTerminatingTunnel(inspected.hostname) ??
                null;
        } catch {
            // Leave candidate fields null when the URL itself is structurally invalid or non-loopback http.
        }

        const downgrade = protocolError.code === "DOWNGRADE_FORBIDDEN";
        const requiresTunnelOptIn = protocolError.code === "TLS_TUNNEL_OPT_IN_REQUIRED";

        return Object.freeze({
            currentEndpoint: previous.url,
            currentProtocol: previous.protocol,
            currentTransportMode: existing.transportMode,
            candidateEndpoint,
            candidateProtocol,
            candidateTransportMode: nextTransportMode,
            allowed: false,
            downgrade,
            tlsTerminatingTunnel: tunnel,
            requiresTunnelOptIn,
            tunnelWarning: tunnel === null ? null : formatTlsTunnelWarning(tunnel),
            requiresProbe: true,
            errorCode: protocolError.code,
            message: protocolError.message,
        });
    }
}

export interface PeerLinkStoreOptions {
    readonly dataDir: string;
    readonly localPeerId: PeerId;
    /** Passed to `normalizePeerEndpoint` when validating outgoing endpoints (default: true). */
    readonly allowLoopbackHttp?: boolean;
    /** Test-only opt-in allowing loopback endpoints for `tailnet-pin` links (default: false). */
    readonly allowLoopbackPeerPin?: boolean;
}

/** Path to `<dataDir>/x.pocket-peers/links.json`. */
export function peerLinksPath(dataDir: string): string {
    return join(dataDir, PEER_STORAGE_DIR, PEER_LINKS_FILE);
}

/** True when a link has been idle strictly longer than `IDLE_LINK_EXPIRY_MS` (30 days). */
export function isLinkIdleExpired(lastUsedAt: number, nowMs: number): boolean {
    return nowMs > lastUsedAt && nowMs - lastUsedAt > IDLE_LINK_EXPIRY_MS;
}

function damagedLinks(message: string): never {
    throw new PeerProtocolError("STORAGE_DAMAGED", 503, message);
}

function parseStoredIncoming(raw: unknown, localPeerId: PeerId): StoredIncomingLink {
    if (!isPlainRecord(raw)) {
        damagedLinks("Stored incoming link must be an object.");
    }

    try {
        assertAllowedKeys(raw, INCOMING_LINK_KEYS, "Stored incoming link");

        if (raw.direction !== "incoming" || !isLowerHex32(raw.linkId)) {
            throw new Error("Invalid incoming link direction or id.");
        }

        const identity = verifySelfCertifyingPublicIdentity({
            id: raw.peerId,
            publicKey: raw.publicKey,
            fingerprint: raw.fingerprint,
        });

        if (peerIdsEqual(identity.id, localPeerId)) {
            throw new Error("Self-link is forbidden.");
        }

        const peerName = validatePeerDisplayName(raw.peerName, "Peer name");
        const ceiling = validatePeerCeiling(raw.ceiling);
        const folderBindings =
            raw.folderBindings === undefined
                ? undefined
                : validateStoredFolderBindings(raw.folderBindings, ceiling.folders);
        const worktreeRepoRoots =
            raw.worktreeRepoRoots === undefined
                ? undefined
                : validateStoredWorktreeRepoRoots(raw.worktreeRepoRoots, ceiling, folderBindings);
        const confirmedAt = assertSafeNonNegativeInt(raw.confirmedAt, "confirmedAt");
        const lastUsedAt = assertSafeNonNegativeInt(raw.lastUsedAt, "lastUsedAt");

        if (lastUsedAt < confirmedAt) {
            throw new Error("lastUsedAt predates confirmedAt.");
        }

        return Object.freeze({
            direction: "incoming",
            linkId: raw.linkId,
            peerId: identity.id,
            publicKey: identity.publicKey,
            fingerprint: identity.fingerprint,
            peerName,
            ceiling,
            ...(folderBindings === undefined ? {} : { folderBindings }),
            ...(worktreeRepoRoots === undefined ? {} : { worktreeRepoRoots }),
            confirmedAt,
            lastUsedAt,
        });
    } catch {
        damagedLinks("Stored incoming link record is damaged.");
    }
}

function parseStoredOutgoing(
    raw: unknown,
    localPeerId: PeerId,
    allowLoopbackHttp: boolean,
    allowLoopbackPeerPin: boolean,
): StoredOutgoingLink {
    if (!isPlainRecord(raw)) {
        damagedLinks("Stored outgoing link must be an object.");
    }

    try {
        assertAllowedKeys(raw, OUTGOING_LINK_KEYS, "Stored outgoing link");

        if (raw.direction !== "outgoing" || !isLowerHex32(raw.linkId)) {
            throw new Error("Invalid outgoing link direction or id.");
        }

        if (typeof raw.allowTlsTerminatingTunnel !== "boolean") {
            throw new Error("Invalid allowTlsTerminatingTunnel flag.");
        }

        let transportMode: PeerEndpointTransport = "https";

        if (raw.transportMode !== undefined) {
            if (raw.transportMode !== "https" && raw.transportMode !== "tailnet-pin") {
                throw new Error("Invalid outgoing transportMode.");
            }

            transportMode = raw.transportMode;
        }

        if (transportMode === "tailnet-pin" && raw.allowTlsTerminatingTunnel !== false) {
            throw new Error("Direct tailnet-pin link cannot enable TLS-terminating tunnels.");
        }

        const endpointGeneration = assertSafeNonNegativeInt(
            raw.endpointGeneration,
            "endpointGeneration",
        );

        if (endpointGeneration < 1) {
            throw new Error("Invalid endpointGeneration.");
        }

        if (raw.confirmation !== "awaiting_peer_owner" && raw.confirmation !== "confirmed") {
            throw new Error("Invalid outgoing confirmation state.");
        }

        const identity = verifySelfCertifyingPublicIdentity({
            id: raw.peerId,
            publicKey: raw.publicKey,
            fingerprint: raw.fingerprint,
        });

        if (peerIdsEqual(identity.id, localPeerId)) {
            throw new Error("Self-link is forbidden.");
        }

        const peerName = validatePeerDisplayName(raw.peerName, "Peer name");
        const endpoint = normalizePeerEndpoint(raw.endpoint, {
            allowLoopbackHttp,
            allowLoopbackPeerPin,
            allowTlsTerminatingTunnel: raw.allowTlsTerminatingTunnel,
            transportMode,
        });
        const ceiling = validatePeerCeiling(raw.ceiling);

        // Legacy P1 links lack `agentsEnabled` and MUST fail closed to `false`.
        if (raw.agentsEnabled !== undefined && typeof raw.agentsEnabled !== "boolean") {
            throw new Error("Invalid agentsEnabled flag.");
        }

        const agentsEnabled = raw.agentsEnabled === true;

        if (agentsEnabled && !ceiling.allowAgents) {
            throw new Error("agentsEnabled cannot be true when ceiling disallows agents.");
        }

        const pairedAt = assertSafeNonNegativeInt(raw.pairedAt, "pairedAt");
        const lastUsedAt = assertSafeNonNegativeInt(raw.lastUsedAt, "lastUsedAt");

        if (lastUsedAt < pairedAt) {
            throw new Error("lastUsedAt predates pairedAt.");
        }

        return Object.freeze({
            direction: "outgoing",
            linkId: raw.linkId,
            peerId: identity.id,
            publicKey: identity.publicKey,
            fingerprint: identity.fingerprint,
            peerName,
            endpoint: endpoint.url,
            transportMode,
            allowTlsTerminatingTunnel: raw.allowTlsTerminatingTunnel,
            endpointGeneration,
            confirmation: raw.confirmation,
            ceiling,
            agentsEnabled,
            pairedAt,
            lastUsedAt,
        });
    } catch {
        damagedLinks("Stored outgoing link record is damaged.");
    }
}

export class PeerLinkStore {
    readonly #dataDir: string;
    readonly #localPeerId: PeerId;
    readonly #allowLoopbackHttp: boolean;
    readonly #allowLoopbackPeerPin: boolean;
    #incoming = new Map<string, StoredIncomingLink>();
    #outgoing = new Map<string, StoredOutgoingLink>();
    #persistedFileExisted = false;

    constructor(options: PeerLinkStoreOptions) {
        this.#dataDir = options.dataDir;
        this.#localPeerId = parsePeerId(options.localPeerId, "Local peer id");
        this.#allowLoopbackHttp = options.allowLoopbackHttp ?? true;
        this.#allowLoopbackPeerPin = options.allowLoopbackPeerPin === true;
        this.#load();
    }

    /** True if `links.json` already existed on disk when loaded (or has been saved). */
    hasPersistedFile(): boolean {
        return this.#persistedFileExisted;
    }

    /** True if any incoming links are stored (including ones pending expiry prune). */
    hasIncomingLinks(): boolean {
        return this.#incoming.size > 0;
    }

    /**
     * Earliest timestamp (ms) at which any stored incoming or outgoing link becomes idle-expired
     * (`lastUsedAt + IDLE_LINK_EXPIRY_MS + 1`), or `undefined` when no links are stored.
     * Scans only the bounded in-memory link maps (at most `MAX_INCOMING_LINKS + MAX_OUTGOING_LINKS`).
     */
    nextExpiryAt(): number | undefined {
        let earliest: number | undefined;

        for (const link of this.#incoming.values()) {
            const at = link.lastUsedAt + IDLE_LINK_EXPIRY_MS + 1;

            if (earliest === undefined || at < earliest) {
                earliest = at;
            }
        }

        for (const link of this.#outgoing.values()) {
            const at = link.lastUsedAt + IDLE_LINK_EXPIRY_MS + 1;

            if (earliest === undefined || at < earliest) {
                earliest = at;
            }
        }

        return earliest;
    }

    /** Persist a newly confirmed incoming link (never accepts unconfirmed pending records). */
    addIncoming(confirmed: ConfirmedIncomingLink): StoredIncomingLink {
        if (confirmed.status !== "active") {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Only confirmed incoming links may be persisted.",
            );
        }

        if (!isLowerHex32(confirmed.linkId)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid incoming link id.");
        }

        if (this.#incoming.has(confirmed.linkId) || this.#outgoing.has(confirmed.linkId)) {
            throw new PeerProtocolError("INVALID_INPUT", 409, "Link id already exists.");
        }

        if (this.#incoming.size >= MAX_INCOMING_LINKS) {
            throw new PeerProtocolError(
                "LINK_CAPACITY",
                409,
                `At most ${MAX_INCOMING_LINKS} incoming peer links may be stored.`,
            );
        }

        const identity = verifySelfCertifyingPublicIdentity({
            id: confirmed.callerPeerId,
            publicKey: confirmed.callerPublicKey,
            fingerprint: confirmed.callerFingerprint,
        });

        if (peerIdsEqual(identity.id, this.#localPeerId)) {
            throw new PeerProtocolError("SELF_PAIRING", 400, "Self-links are forbidden.");
        }

        const ceiling = validatePeerCeiling(confirmed.ceiling);
        const folderBindings =
            confirmed.folderBindings === undefined
                ? undefined
                : validateStoredFolderBindings(confirmed.folderBindings, ceiling.folders);
        const worktreeRepoRoots =
            confirmed.worktreeRepoRoots === undefined
                ? undefined
                : validateStoredWorktreeRepoRoots(
                      confirmed.worktreeRepoRoots,
                      ceiling,
                      folderBindings,
                  );
        const record: StoredIncomingLink = Object.freeze({
            direction: "incoming",
            linkId: confirmed.linkId,
            peerId: identity.id,
            publicKey: identity.publicKey,
            fingerprint: identity.fingerprint,
            peerName: validatePeerDisplayName(confirmed.callerName, "Peer name"),
            ceiling,
            ...(folderBindings === undefined ? {} : { folderBindings }),
            ...(worktreeRepoRoots === undefined ? {} : { worktreeRepoRoots }),
            confirmedAt: assertSafeNonNegativeInt(confirmed.confirmedAt, "confirmedAt"),
            lastUsedAt: assertSafeNonNegativeInt(confirmed.lastUsedAt, "lastUsedAt"),
        });

        const nextIncoming = new Map(this.#incoming);

        nextIncoming.set(record.linkId, record);
        this.#commit(nextIncoming, this.#outgoing);

        return record;
    }

    /** Persist a paired outgoing link on home server A. */
    addOutgoing(
        verified: VerifiedPairingResult,
        options: SaveOutgoingLinkOptions = {},
    ): StoredOutgoingLink {
        if (!isLowerHex32(verified.linkId)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid outgoing link id.");
        }

        if (this.#outgoing.has(verified.linkId) || this.#incoming.has(verified.linkId)) {
            throw new PeerProtocolError("INVALID_INPUT", 409, "Link id already exists.");
        }

        if (this.#outgoing.size >= MAX_OUTGOING_LINKS) {
            throw new PeerProtocolError(
                "LINK_CAPACITY",
                409,
                `At most ${MAX_OUTGOING_LINKS} outgoing peer links may be stored.`,
            );
        }

        const identity = verifySelfCertifyingPublicIdentity({
            id: verified.peerId,
            publicKey: verified.publicKey,
            fingerprint: verified.fingerprint,
        });

        if (peerIdsEqual(identity.id, this.#localPeerId)) {
            throw new PeerProtocolError("SELF_PAIRING", 400, "Self-links are forbidden.");
        }

        const verifiedTransport: PeerEndpointTransport = verified.transportMode ?? "https";

        if (
            options.transportMode !== undefined &&
            options.transportMode !== "https" &&
            options.transportMode !== "tailnet-pin"
        ) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Unsupported peer transport mode.");
        }

        if (options.transportMode !== undefined && options.transportMode !== verifiedTransport) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Conflicting outgoing transport modes.",
            );
        }

        const transportMode: PeerEndpointTransport = options.transportMode ?? verifiedTransport;
        const allowTunnel = options.allowTlsTerminatingTunnel === true;
        const endpoint = normalizePeerEndpoint(verified.endpoint.url, {
            allowLoopbackHttp: this.#allowLoopbackHttp,
            allowLoopbackPeerPin: this.#allowLoopbackPeerPin,
            allowTlsTerminatingTunnel: allowTunnel,
            transportMode,
        });
        const ceiling = validatePeerCeiling(verified.ceiling);

        if (options.agentsEnabled !== undefined && typeof options.agentsEnabled !== "boolean") {
            throw new PeerProtocolError("INVALID_INPUT", 400, "agentsEnabled must be a boolean.");
        }

        if (options.agentsEnabled === true && !ceiling.allowAgents) {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Cannot enable agent access on a link whose peer ceiling forbids agents.",
            );
        }

        // Watch / read-only defaults off; Orchestrate & Drive default on when B approved agents.
        const agentsEnabled =
            options.agentsEnabled !== undefined
                ? options.agentsEnabled
                : ceiling.allowAgents && ceiling.scopes.includes("start");
        const pairedAt = assertSafeNonNegativeInt(verified.pairedAt, "pairedAt");
        const record: StoredOutgoingLink = Object.freeze({
            direction: "outgoing",
            linkId: verified.linkId,
            peerId: identity.id,
            publicKey: identity.publicKey,
            fingerprint: identity.fingerprint,
            peerName: validatePeerDisplayName(verified.peerName, "Peer name"),
            endpoint: endpoint.url,
            transportMode,
            allowTlsTerminatingTunnel:
                transportMode === "tailnet-pin"
                    ? false
                    : allowTunnel && endpoint.tlsTerminatingTunnel !== undefined,
            endpointGeneration: 1,
            confirmation: "awaiting_peer_owner",
            ceiling,
            agentsEnabled,
            pairedAt,
            lastUsedAt: pairedAt,
        });

        const nextOutgoing = new Map(this.#outgoing);

        nextOutgoing.set(record.linkId, record);
        this.#commit(this.#incoming, nextOutgoing);

        return record;
    }

    /** Return an active (non-expired) incoming link, or `undefined` if missing/expired. */
    getIncoming(linkId: string, nowMs: number): StoredIncomingLink | undefined {
        const record = this.#incoming.get(linkId);

        if (record === undefined || isLinkIdleExpired(record.lastUsedAt, nowMs)) {
            return undefined;
        }

        return record;
    }

    /** Return an active (non-expired) outgoing link, or `undefined` if missing/expired. */
    getOutgoing(linkId: string, nowMs: number): StoredOutgoingLink | undefined {
        const record = this.#outgoing.get(linkId);

        if (record === undefined || isLinkIdleExpired(record.lastUsedAt, nowMs)) {
            return undefined;
        }

        return record;
    }

    listIncoming(nowMs: number): readonly StoredIncomingLink[] {
        return [...this.#incoming.values()].filter(
            (link) => !isLinkIdleExpired(link.lastUsedAt, nowMs),
        );
    }

    listOutgoing(nowMs: number): readonly StoredOutgoingLink[] {
        return [...this.#outgoing.values()].filter(
            (link) => !isLinkIdleExpired(link.lastUsedAt, nowMs),
        );
    }

    /** Monotonically narrow an active incoming link's ceiling (never widens, rule 40). */
    narrowIncoming(linkId: string, nextCeiling: unknown, nowMs: number): StoredIncomingLink {
        const existing = this.#incoming.get(linkId);

        if (existing === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Incoming peer link not found.");
        }

        if (isLinkIdleExpired(existing.lastUsedAt, nowMs)) {
            throw new PeerProtocolError("LINK_EXPIRED", 401, "Incoming peer link has expired.");
        }

        const narrowed = assertNarrowedCeiling(existing.ceiling, nextCeiling);
        const folderBindings = pruneFolderBindingsToCeiling(existing.folderBindings, narrowed);
        const worktreeRepoRoots = pruneWorktreeRepoRootsToCeiling(
            existing.worktreeRepoRoots,
            narrowed,
            folderBindings,
        );
        const updated: StoredIncomingLink = Object.freeze({
            direction: existing.direction,
            linkId: existing.linkId,
            peerId: existing.peerId,
            publicKey: existing.publicKey,
            fingerprint: existing.fingerprint,
            peerName: existing.peerName,
            ceiling: narrowed,
            ...(folderBindings === undefined ? {} : { folderBindings }),
            ...(worktreeRepoRoots === undefined ? {} : { worktreeRepoRoots }),
            confirmedAt: existing.confirmedAt,
            lastUsedAt: existing.lastUsedAt,
        });

        const nextIncoming = new Map(this.#incoming);

        nextIncoming.set(linkId, updated);
        this.#commit(nextIncoming, this.#outgoing);

        return updated;
    }

    /**
     * Receiver-owner-only update for numeric limits (`maxSpendUsd`, `maxRunningSessions`,
     * `maxStartsPerHour`, `maxMessagesPerHour`). Never changes scopes, reach, folders, models,
     * `allowAgents`, `allowWorktree`, `allowTransfer`, `sandboxOnly`, or folder bindings.
     */
    updateIncomingLimits(linkId: string, limits: unknown, nowMs: number): StoredIncomingLink {
        const existing = this.#incoming.get(linkId);

        if (existing === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Incoming peer link not found.");
        }

        if (isLinkIdleExpired(existing.lastUsedAt, nowMs)) {
            throw new PeerProtocolError("LINK_EXPIRED", 401, "Incoming peer link has expired.");
        }

        const nextCeiling = resolveIncomingLimitsCeiling(existing.ceiling, limits);
        const updated: StoredIncomingLink = Object.freeze({
            direction: existing.direction,
            linkId: existing.linkId,
            peerId: existing.peerId,
            publicKey: existing.publicKey,
            fingerprint: existing.fingerprint,
            peerName: existing.peerName,
            ceiling: nextCeiling,
            ...(existing.folderBindings === undefined
                ? {}
                : { folderBindings: existing.folderBindings }),
            ...(existing.worktreeRepoRoots === undefined
                ? {}
                : { worktreeRepoRoots: existing.worktreeRepoRoots }),
            confirmedAt: existing.confirmedAt,
            lastUsedAt: existing.lastUsedAt,
        });

        const nextIncoming = new Map(this.#incoming);

        nextIncoming.set(linkId, updated);
        this.#commit(nextIncoming, this.#outgoing);

        return updated;
    }

    /** Update an outgoing link's endpoint URL, enforcing transport downgrade rules and tunnel opt-in. */
    updateOutgoingEndpoint(
        linkId: string,
        nextEndpoint: unknown,
        options: Omit<
            NormalizePeerEndpointOptions,
            "previousEndpoint" | "allowLoopbackHttp" | "allowLoopbackPeerPin"
        > = {},
        nowMs: number,
    ): StoredOutgoingLink {
        const existing = this.#outgoing.get(linkId);

        if (existing === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        if (isLinkIdleExpired(existing.lastUsedAt, nowMs)) {
            throw new PeerProtocolError("LINK_EXPIRED", 401, "Outgoing peer link has expired.");
        }

        const previous = normalizePeerEndpoint(existing.endpoint, {
            allowLoopbackHttp: this.#allowLoopbackHttp,
            allowLoopbackPeerPin: this.#allowLoopbackPeerPin,
            allowTlsTerminatingTunnel: existing.allowTlsTerminatingTunnel,
            transportMode: existing.transportMode,
        });
        const nextTransportMode = resolveNextOutgoingTransportMode(
            existing.transportMode,
            nextEndpoint,
            options.transportMode,
            {
                allowLoopbackHttp: this.#allowLoopbackHttp,
                allowLoopbackPeerPin: this.#allowLoopbackPeerPin,
            },
        );
        const allowTunnel = options.allowTlsTerminatingTunnel === true;
        const normalized = normalizePeerEndpoint(nextEndpoint, {
            allowLoopbackHttp: this.#allowLoopbackHttp,
            allowLoopbackPeerPin: this.#allowLoopbackPeerPin,
            allowTlsTerminatingTunnel: allowTunnel,
            transportMode: nextTransportMode,
            previousEndpoint: {
                endpoint: previous,
                transportMode: existing.transportMode,
            },
        });
        const updated: StoredOutgoingLink = Object.freeze({
            ...existing,
            endpoint: normalized.url,
            transportMode: nextTransportMode,
            allowTlsTerminatingTunnel:
                nextTransportMode === "tailnet-pin"
                    ? false
                    : allowTunnel && normalized.tlsTerminatingTunnel !== undefined,
            endpointGeneration: existing.endpointGeneration + 1,
        });

        const nextOutgoing = new Map(this.#outgoing);

        nextOutgoing.set(linkId, updated);
        this.#commit(this.#incoming, nextOutgoing);

        return updated;
    }

    /** Toggle A's per-link agent switch; refuses enabling when B's ceiling forbids agents. */
    setOutgoingAgentsEnabled(linkId: string, enabled: boolean, nowMs: number): StoredOutgoingLink {
        if (typeof enabled !== "boolean") {
            throw new PeerProtocolError("INVALID_INPUT", 400, "agentsEnabled must be a boolean.");
        }

        const existing = this.#outgoing.get(linkId);

        if (existing === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        if (isLinkIdleExpired(existing.lastUsedAt, nowMs)) {
            throw new PeerProtocolError("LINK_EXPIRED", 401, "Outgoing peer link has expired.");
        }

        if (enabled && !existing.ceiling.allowAgents) {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Cannot enable agent access on a link whose peer ceiling forbids agents.",
            );
        }

        if (existing.agentsEnabled === enabled) {
            return existing;
        }

        const updated: StoredOutgoingLink = Object.freeze({
            ...existing,
            agentsEnabled: enabled,
        });

        const nextOutgoing = new Map(this.#outgoing);

        nextOutgoing.set(linkId, updated);
        this.#commit(this.#incoming, nextOutgoing);

        return updated;
    }

    /** Advance `lastUsedAt` monotonically on an active incoming link; refuses expired links. */
    touchIncoming(linkId: string, nowMs: number): StoredIncomingLink {
        const existing = this.#incoming.get(linkId);

        if (existing === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Incoming peer link not found.");
        }

        const safeNow = assertSafeNonNegativeInt(nowMs, "Timestamp");

        if (isLinkIdleExpired(existing.lastUsedAt, safeNow)) {
            throw new PeerProtocolError("LINK_EXPIRED", 401, "Incoming peer link has expired.");
        }

        if (safeNow <= existing.lastUsedAt) {
            return existing;
        }

        const updated: StoredIncomingLink = Object.freeze({ ...existing, lastUsedAt: safeNow });

        const nextIncoming = new Map(this.#incoming);

        nextIncoming.set(linkId, updated);
        this.#commit(nextIncoming, this.#outgoing);

        return updated;
    }

    /** Advance `lastUsedAt` monotonically (and optionally confirm) on an active outgoing link; refuses expired links. */
    touchOutgoing(
        linkId: string,
        nowMs: number,
        options: { readonly confirm?: boolean } = {},
    ): StoredOutgoingLink {
        const existing = this.#outgoing.get(linkId);

        if (existing === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        const safeNow = assertSafeNonNegativeInt(nowMs, "Timestamp");

        if (isLinkIdleExpired(existing.lastUsedAt, safeNow)) {
            throw new PeerProtocolError("LINK_EXPIRED", 401, "Outgoing peer link has expired.");
        }

        const nextLastUsedAt = Math.max(existing.lastUsedAt, safeNow);
        const nextConfirmation: OutgoingLinkConfirmation =
            options.confirm === true ? "confirmed" : existing.confirmation;

        if (nextLastUsedAt === existing.lastUsedAt && nextConfirmation === existing.confirmation) {
            return existing;
        }

        const updated: StoredOutgoingLink = Object.freeze({
            ...existing,
            confirmation: nextConfirmation,
            lastUsedAt: nextLastUsedAt,
        });

        const nextOutgoing = new Map(this.#outgoing);

        nextOutgoing.set(linkId, updated);
        this.#commit(this.#incoming, nextOutgoing);

        return updated;
    }

    /** Remove an incoming link immediately and persist. */
    revokeIncoming(linkId: string): StoredIncomingLink | undefined {
        const existing = this.#incoming.get(linkId);

        if (existing === undefined) {
            return undefined;
        }

        const nextIncoming = new Map(this.#incoming);

        nextIncoming.delete(linkId);
        this.#commit(nextIncoming, this.#outgoing);

        return existing;
    }

    /** Remove an outgoing link immediately and persist. */
    revokeOutgoing(linkId: string): StoredOutgoingLink | undefined {
        const existing = this.#outgoing.get(linkId);

        if (existing === undefined) {
            return undefined;
        }

        const nextOutgoing = new Map(this.#outgoing);

        nextOutgoing.delete(linkId);
        this.#commit(this.#incoming, nextOutgoing);

        return existing;
    }

    /** Remove and return all links that exceeded 30-day idle expiry, persisting if any changed. */
    pruneExpired(nowMs: number): {
        readonly incoming: readonly StoredIncomingLink[];
        readonly outgoing: readonly StoredOutgoingLink[];
    } {
        const safeNow = assertSafeNonNegativeInt(nowMs, "Timestamp");
        const expiredIncoming: StoredIncomingLink[] = [];
        const expiredOutgoing: StoredOutgoingLink[] = [];

        const nextIncoming = new Map(this.#incoming);
        const nextOutgoing = new Map(this.#outgoing);

        for (const [id, link] of this.#incoming) {
            if (isLinkIdleExpired(link.lastUsedAt, safeNow)) {
                nextIncoming.delete(id);
                expiredIncoming.push(link);
            }
        }

        for (const [id, link] of this.#outgoing) {
            if (isLinkIdleExpired(link.lastUsedAt, safeNow)) {
                nextOutgoing.delete(id);
                expiredOutgoing.push(link);
            }
        }

        if (expiredIncoming.length > 0 || expiredOutgoing.length > 0) {
            this.#commit(nextIncoming, nextOutgoing);
        }

        return { incoming: expiredIncoming, outgoing: expiredOutgoing };
    }

    #load(): void {
        const raw = readBoundedPrivateFile(
            this.#dataDir,
            PEER_LINKS_FILE,
            MAX_LINKS_FILE_BYTES,
            "STORAGE_DAMAGED",
            "Peer links store",
        );

        if (raw === undefined) {
            return;
        }

        this.#persistedFileExisted = true;

        let parsed: unknown;

        try {
            parsed = parseBoundedJson(raw, MAX_LINKS_FILE_BYTES, "Peer links store");
        } catch {
            damagedLinks("Peer links store is not valid JSON.");
        }

        if (!isPlainRecord(parsed)) {
            damagedLinks("Peer links store must be a JSON object.");
        }

        try {
            assertAllowedKeys(parsed, FILE_KEYS, "Peer links store");
        } catch {
            damagedLinks("Peer links store contains unexpected top-level fields.");
        }

        if (
            parsed.version !== 1 ||
            typeof parsed.localPeerId !== "string" ||
            !peerIdsEqual(parsed.localPeerId, this.#localPeerId) ||
            !Array.isArray(parsed.incoming) ||
            !Array.isArray(parsed.outgoing)
        ) {
            damagedLinks("Peer links store has an invalid schema or mismatched local identity.");
        }

        if (
            parsed.incoming.length > MAX_INCOMING_LINKS ||
            parsed.outgoing.length > MAX_OUTGOING_LINKS
        ) {
            damagedLinks("Peer links store exceeds maximum link count.");
        }

        const seenIds = new Set<string>();

        for (const item of parsed.incoming) {
            const record = parseStoredIncoming(item, this.#localPeerId);

            if (seenIds.has(record.linkId)) {
                damagedLinks("Peer links store contains duplicate link ids.");
            }

            seenIds.add(record.linkId);
            this.#incoming.set(record.linkId, record);
        }

        for (const item of parsed.outgoing) {
            const record = parseStoredOutgoing(
                item,
                this.#localPeerId,
                this.#allowLoopbackHttp,
                this.#allowLoopbackPeerPin,
            );

            if (seenIds.has(record.linkId)) {
                damagedLinks("Peer links store contains duplicate link ids.");
            }

            seenIds.add(record.linkId);
            this.#outgoing.set(record.linkId, record);
        }
    }

    /** Persist candidate maps durably BEFORE publishing them to live in-memory state. */
    #commit(
        nextIncoming: Map<string, StoredIncomingLink>,
        nextOutgoing: Map<string, StoredOutgoingLink>,
    ): void {
        const payload = Buffer.from(
            `${JSON.stringify(
                {
                    version: 1,
                    localPeerId: this.#localPeerId,
                    incoming: [...nextIncoming.values()],
                    outgoing: [...nextOutgoing.values()],
                },
                null,
                4,
            )}\n`,
            "utf8",
        );

        if (payload.byteLength > MAX_LINKS_FILE_BYTES) {
            throw new PeerProtocolError(
                "SIZE_LIMIT",
                503,
                "Serialized peer links store exceeds size limit.",
            );
        }

        atomicWritePrivateFile(this.#dataDir, PEER_LINKS_FILE, payload, "STORAGE_DAMAGED");
        this.#incoming = nextIncoming;
        this.#outgoing = nextOutgoing;
        this.#persistedFileExisted = true;
    }
}
