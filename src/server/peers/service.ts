/**
 * Narrow production lifecycle and storage boundary for owner-operated Pi Pocket peers (M3 slice 2a).
 *
 * Security invariants:
 * - Off by default and inert on import/construction: zero disk I/O until `enable()` is called.
 * - `enable()` distinguishes provably fresh initialization from existing/incomplete state: never
 *   generates a replacement identity when links, replay, or audit state already exist, and binds
 *   both `links.json` and `replay.sqlite` to the local peer id.
 * - Only confirmed, non-expired incoming links may authorize incoming requests; pending pairings
 *   and open offers remain strictly volatile and are wiped on `disable()` / `dispose()`.
 * - Any trust persistence failure latches a whole-service fail-closed storage fault (cancelling
 *   live work and refusing authorization/grants until recovered via retry + `disable()`/`enable()`).
 * - Outgoing `lastUsedAt` advances ONLY after an authenticated response on the active link, never
 *   when signing an attempted request.
 */
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { HiddenValues } from "../hidden.ts";
import { PeerAuditLog, type PeerAuditOp, type PeerAuditRecord } from "./audit.ts";
import {
    assertNarrowedCeiling,
    buildPeerDescriptor,
    type PeerDescriptorWire,
    type PinnedPeerDescriptor,
    validatePeerCeiling,
} from "./descriptor.ts";
import {
    detectTlsTerminatingTunnel,
    normalizePeerEndpoint,
    normalizePeerRoute,
    type NormalizePeerEndpointOptions,
    type PeerHeaderMap,
    type PeerHttpMethod,
} from "./endpoint.ts";
import { type SelfProbeAttemptHandle, SelfProbeCoordinator } from "./external-serve-discovery.ts";
import {
    createPeerIdentity,
    loadPeerIdentity,
    type PeerFingerprint,
    type PeerId,
    type PeerIdentity,
    peerIdentityPath,
    type PeerPublicIdentity,
} from "./identity.ts";
import { normalizeFolderBindingSubset, snapshotDefaultPeerModels } from "./fence.ts";
import {
    assertSafeNonNegativeInt,
    type Clock,
    isLowerHex32,
    isPlainRecord,
    MAX_PEER_REPORT_ACK_BYTES,
    MAX_PEER_REPORT_BODY_BYTES,
    PEER_AUDIT_FILE,
    PEER_DIRECT_LISTENER_FILE,
    PEER_IDENTITY_FILE,
    PEER_LINKS_FILE,
    PEER_REPLAY_FILE,
    PEER_REPORTS_CONFIG_FILE,
    PEER_REPORTS_INBOX_FILE,
    PEER_STORAGE_DIR,
    PeerProtocolError,
    type PeerProtocolErrorCode,
    SYSTEM_CLOCK,
    validatePeerDisplayName,
} from "./limits.ts";
import {
    arePeerLimitsTightened,
    type OutgoingEndpointReview,
    PeerLinkStore,
    resolveIncomingLimitsCeiling,
    resolveNextOutgoingTransportMode,
    reviewOutgoingEndpointChange,
    type SaveOutgoingLinkOptions,
    type StoredIncomingLink,
    type StoredOutgoingLink,
} from "./links.ts";
import {
    type ClientPairExchange,
    type CreateOfferInput,
    createPairRequest,
    PairingAuthority,
    type PairingOfferResult,
    type PairingOfferSummary,
    type PairRequestPayload,
    type PairResponsePayload,
    type ParsedPairingString,
    type PendingPairingConfirmation,
    type RejectedPairingConfirmation,
    type VerifiedPairingResult,
} from "./pairing.ts";
import { DurableReplayStore, peerReplayPath } from "./replay-store.ts";
import { errnoCode, verifyExistingPeerDir } from "./storage-fs.ts";
import {
    PEER_REQUEST_HEADER,
    type PeerCallerRole,
    type SignedPeerRequest,
    type SignedPeerResponse,
    signPeerRequest,
    signPeerResponse,
    type VerifiedPeerRequest,
    type VerifiedPeerResponse,
    verifyPeerRequest,
    verifyPeerResponse,
} from "./wire.ts";

/** Minimal timer interface so `PeerService` uses one bounded idle-expiry timer and supports fake clocks. */
export interface PeerServiceTimer {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}

/** Synchronous B-side lifecycle notification emitted by `PeerService` on committed transitions and faults. */
export type PeerLifecycleEvent =
    | {
          readonly kind: "service.enabled";
          readonly generation: number;
          readonly policyGeneration: number;
      }
    | {
          readonly kind: "service.disabled";
          readonly generation: number;
          readonly policyGeneration: number;
      }
    | {
          readonly kind: "service.faulted";
          readonly generation: number;
          readonly policyGeneration: number;
          readonly message: string;
      }
    | {
          readonly kind: "link.narrowed";
          readonly linkId: string;
          readonly peerId: PeerId;
          readonly generation: number;
          readonly policyGeneration: number;
      }
    | {
          readonly kind: "link.limits_updated";
          readonly linkId: string;
          readonly peerId: PeerId;
          readonly tightened: boolean;
          readonly generation: number;
          readonly policyGeneration: number;
      }
    | {
          readonly kind: "link.revoked";
          readonly linkId: string;
          readonly peerId: PeerId;
          readonly generation: number;
          readonly policyGeneration: number;
      }
    | {
          readonly kind: "link.expired";
          readonly linkId: string;
          readonly peerId: PeerId;
          readonly generation: number;
          readonly policyGeneration: number;
          readonly triggeredByTimer: boolean;
      }
    | {
          readonly kind: "outgoing.revoked";
          readonly linkId: string;
          readonly peerId: PeerId;
          readonly generation: number;
          readonly policyGeneration: number;
      }
    | {
          readonly kind: "outgoing.expired";
          readonly linkId: string;
          readonly peerId: PeerId;
          readonly generation: number;
          readonly policyGeneration: number;
          readonly triggeredByTimer: boolean;
      };

const MAX_TIMER_DELAY_MS = 2_147_483_647;

const NODE_PEER_TIMER: PeerServiceTimer = {
    setTimeout(fn, ms) {
        const handle = setTimeout(fn, ms);

        handle.unref?.();

        return handle;
    },
    clearTimeout(handle) {
        clearTimeout(handle as NodeJS.Timeout);
    },
};

export interface PeerServiceOptions {
    readonly dataDir: string;
    readonly displayName: string;
    readonly clock?: Clock;
    readonly timers?: PeerServiceTimer;
    readonly hiddenValues?: Pick<HiddenValues, "replace">;
    readonly auditMaxBytes?: number;
    readonly replayMaxEntries?: number;
    readonly replayWindowMs?: number;
    /** Passed to outgoing endpoint validation (default: true). */
    readonly allowLoopbackHttp?: boolean;
    /** Test-only opt-in allowing loopback endpoints for `tailnet-pin` transport (default: false). */
    readonly allowLoopbackPeerPin?: boolean;
    /** Owner's current default model list snapshotted when an offer omits `ceiling.models`. */
    readonly defaultModels?: () => readonly string[];
    /** Validate and canonicalize B-only local folder bindings before pinning to an offer/link. */
    readonly validateFolderBindings?: (
        bindings: Readonly<Record<string, string>>,
    ) => ReadonlyMap<string, string>;
    /** Owner's persisted opt-in local folder bindings (when configured on B), snapshotted at offer time. */
    readonly defaultFolderBindings?: () => ReadonlyMap<string, string> | undefined;
    /** Optional startup folder bindings (for snapshotting eligible worktree repo roots when offer has no explicit bindings). */
    readonly fallbackStartupFolderBindings?: () => ReadonlyMap<string, string>;
    /** Pure-FS check deciding whether a canonical local directory is an eligible standalone git repo root (zero git subprocesses). */
    readonly inspectWorktreeRepoRoot?: (canonicalDir: string) => boolean;
    /** Optional synchronous lifecycle observer for B-side enforcement (never throws out of `PeerService`). */
    readonly onLifecycleEvent?: (event: PeerLifecycleEvent) => void;
}

/** Cancellable handle bound to an active link; aborted on revoke, narrow, expiry, fault, or disable. */
export interface PeerLinkWorkHandle {
    readonly signal: AbortSignal;
    release(): void;
}

export interface VerifyServiceRequestInput {
    readonly method: unknown;
    readonly path: unknown;
    readonly query?: unknown;
    readonly headers: PeerHeaderMap;
    readonly rawBody: Uint8Array;
    readonly maxBodyBytes?: number;
    readonly allowAgentRole?: boolean;
    /** Fixed audit operation template (preferred over raw path in HTTP ingress). */
    readonly op?: PeerAuditOp;
}

export interface SignServiceRequestInput {
    readonly linkId: string;
    readonly role: PeerCallerRole;
    readonly method: PeerHttpMethod;
    readonly path: string;
    readonly query?: string;
    readonly rawBody?: Uint8Array;
    readonly nonce?: string;
    readonly maxBodyBytes?: number;
}

/** Owner-facing view of an outgoing link including volatile endpoint-probe and tunnel status. */
export interface OutgoingLinkView extends StoredOutgoingLink {
    readonly endpointProbed: boolean;
    readonly endpointProbedAt: number | null;
    readonly tlsTerminatingTunnel: string | null;
}

export interface VerifyServiceResponseInput {
    readonly linkId: string;
    readonly requestNonce: string;
    readonly method: PeerHttpMethod;
    readonly path: string;
    readonly status: number;
    readonly headers: PeerHeaderMap;
    readonly rawBody: Uint8Array;
    readonly maxBodyBytes?: number;
    readonly expectedServiceGeneration?: number;
    readonly expectedEndpointGeneration?: number;
    readonly expectedEndpoint?: string;
    readonly skipTouch?: boolean;
}

export interface SignServiceResponseInput {
    readonly callerPeerId: PeerId;
    readonly linkId: string;
    readonly requestNonce: string;
    readonly method: PeerHttpMethod;
    readonly path: string;
    readonly status: number;
    readonly rawBody?: Uint8Array;
    readonly maxBodyBytes?: number;
}

interface ActiveState {
    readonly identity: PeerIdentity;
    readonly links: PeerLinkStore;
    readonly replay: DurableReplayStore;
    readonly pairing: PairingAuthority;
    readonly audit: PeerAuditLog;
}

interface StorePresence {
    readonly fresh: boolean;
    readonly hasIdentity: boolean;
    readonly hasReplay: boolean;
}

function inspectPeerStorePresence(dataDir: string): StorePresence {
    if (verifyExistingPeerDir(dataDir, "STORAGE_DAMAGED") === "missing") {
        return { fresh: true, hasIdentity: false, hasReplay: false };
    }

    const peerDir = join(dataDir, PEER_STORAGE_DIR);
    let entries: string[];

    try {
        entries = readdirSync(peerDir);
    } catch {
        throw new PeerProtocolError(
            "STORAGE_DAMAGED",
            503,
            "Peer storage directory is unreadable.",
        );
    }

    const known = new Set<string>([
        PEER_IDENTITY_FILE,
        PEER_LINKS_FILE,
        PEER_REPLAY_FILE,
        PEER_AUDIT_FILE,
        `${PEER_AUDIT_FILE}.1`,
        PEER_REPORTS_CONFIG_FILE,
        PEER_REPORTS_INBOX_FILE,
        PEER_DIRECT_LISTENER_FILE,
    ]);

    for (const name of known) {
        try {
            const stat = lstatSync(join(peerDir, name));

            if (stat.isSymbolicLink()) {
                throw new PeerProtocolError(
                    "STORAGE_DAMAGED",
                    503,
                    `Peer storage entry ${name} must not be a symbolic link.`,
                );
            }
        } catch (error) {
            if (error instanceof PeerProtocolError) {
                throw error;
            }

            if (errnoCode(error) !== "ENOENT") {
                throw new PeerProtocolError(
                    "STORAGE_DAMAGED",
                    503,
                    "Peer storage directory entry is unreadable.",
                );
            }
        }
    }

    const entrySet = new Set(entries);

    return {
        fresh: entries.length === 0,
        hasIdentity: entrySet.has(PEER_IDENTITY_FILE),
        hasReplay: entrySet.has(PEER_REPLAY_FILE),
    };
}

function isStorageFailure(error: unknown): boolean {
    if (!(error instanceof PeerProtocolError)) {
        return true;
    }

    return (
        error.code === "STORAGE_DAMAGED" ||
        error.code === "IDENTITY_DAMAGED" ||
        error.code === "SIZE_LIMIT"
    );
}

function safeAuditRoute(
    method: unknown,
    path: unknown,
): { readonly method?: PeerHttpMethod; readonly path?: string } {
    try {
        const route = normalizePeerRoute(method, path, "");

        return { method: route.method, path: route.path };
    } catch {
        if (typeof method === "string") {
            const upper = method.toUpperCase();

            if (upper === "GET" || upper === "POST") {
                return { method: upper };
            }
        }

        return {};
    }
}

function safeHeaderLinkId(headers: PeerHeaderMap): string | undefined {
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === PEER_REQUEST_HEADER.linkId && typeof value === "string") {
            return isLowerHex32(value) ? value : undefined;
        }
    }

    return undefined;
}

export class PeerService {
    readonly #dataDir: string;
    readonly #displayName: string;
    readonly #clock: Clock;
    readonly #timers: PeerServiceTimer;
    readonly #hiddenValues: Pick<HiddenValues, "replace"> | undefined;
    readonly #auditMaxBytes: number | undefined;
    readonly #replayMaxEntries: number | undefined;
    readonly #replayWindowMs: number | undefined;
    readonly #allowLoopbackHttp: boolean;
    readonly #allowLoopbackPeerPin: boolean;
    readonly #defaultModels: (() => readonly string[]) | undefined;
    readonly #validateFolderBindings:
        ((bindings: Readonly<Record<string, string>>) => ReadonlyMap<string, string>) | undefined;
    readonly #defaultFolderBindings: (() => ReadonlyMap<string, string> | undefined) | undefined;
    readonly #fallbackStartupFolderBindings: (() => ReadonlyMap<string, string>) | undefined;
    readonly #inspectWorktreeRepoRoot: ((canonicalDir: string) => boolean) | undefined;
    readonly #onLifecycleEvent: ((event: PeerLifecycleEvent) => void) | undefined;
    readonly #selfProbes: SelfProbeCoordinator;
    readonly #linkWork = new Map<string, Set<AbortController>>();
    readonly #pendingWork = new Set<AbortController>();
    readonly #linkPolicyGenerations = new Map<string, number>();
    readonly #probedEndpoints = new Map<
        string,
        {
            readonly endpointGeneration: number;
            readonly endpoint: string;
            readonly probedAt: number;
        }
    >();
    #idleExpiryTimer: unknown;
    #generation = 0;
    #policyGeneration = 0;
    #active: ActiveState | null = null;
    #storageFault: string | null = null;

    constructor(options: PeerServiceOptions) {
        this.#dataDir = options.dataDir;
        this.#displayName = validatePeerDisplayName(options.displayName, "Server display name");
        this.#clock = options.clock ?? SYSTEM_CLOCK;
        this.#timers = options.timers ?? NODE_PEER_TIMER;
        this.#hiddenValues = options.hiddenValues;
        this.#auditMaxBytes = options.auditMaxBytes;
        this.#replayMaxEntries = options.replayMaxEntries;
        this.#replayWindowMs = options.replayWindowMs;
        this.#allowLoopbackHttp = options.allowLoopbackHttp ?? true;
        this.#allowLoopbackPeerPin = options.allowLoopbackPeerPin === true;
        this.#defaultModels = options.defaultModels;
        this.#validateFolderBindings = options.validateFolderBindings;
        this.#defaultFolderBindings = options.defaultFolderBindings;
        this.#fallbackStartupFolderBindings = options.fallbackStartupFolderBindings;
        this.#inspectWorktreeRepoRoot = options.inspectWorktreeRepoRoot;
        this.#onLifecycleEvent = options.onLifecycleEvent;
        this.#selfProbes = new SelfProbeCoordinator({ clock: this.#clock });
    }

    get enabled(): boolean {
        return this.#active !== null;
    }

    /** Validated display name for this server (shared in pairing exchanges and owner UI). */
    get displayName(): string {
        return this.#displayName;
    }

    /** Monotonic lifecycle generation incremented on enable, disable, dispose, and storage fault. */
    get generation(): number {
        return this.#generation;
    }

    /** Monotonic policy generation incremented on lifecycle transitions AND incoming narrow/revoke/expiry. */
    get policyGeneration(): number {
        return this.#policyGeneration;
    }

    /** Per-link monotonic policy generation incremented ONLY on transitions affecting `linkId`. */
    linkPolicyGeneration(linkId: string): number {
        return this.#linkPolicyGenerations.get(linkId) ?? 0;
    }

    /** Whether loopback plain `http://` peer endpoints are allowed (for test profiles). */
    get allowLoopbackHttp(): boolean {
        return this.#allowLoopbackHttp;
    }

    /** Whether loopback endpoints are allowed for `tailnet-pin` transport (test-only opt-in). */
    get allowLoopbackPeerPin(): boolean {
        return this.#allowLoopbackPeerPin;
    }

    /** True when a storage write fault has latched the service fail-closed until re-enabled. */
    get storageFaulted(): boolean {
        return this.#storageFault !== null;
    }

    /** Earliest timestamp (ms) at which any active link expires due to idleness, or `undefined`. */
    nextLinkExpiryAt(): number | undefined {
        if (this.#active === null || this.#storageFault !== null) {
            return undefined;
        }

        return this.#active.links.nextExpiryAt();
    }

    /** True while the single bounded idle-expiry timer is armed (diagnostic/test helper). */
    hasScheduledExpiryTimer(): boolean {
        return this.#idleExpiryTimer !== undefined;
    }

    /**
     * Explicitly enable Peers: initialize provably fresh storage or verify and reload existing
     * identity-bound links and durable replay state. Never generates a replacement identity when
     * peer state already exists.
     */
    enable(): PeerPublicIdentity {
        if (this.#active !== null) {
            if (this.#storageFault !== null) {
                throw new PeerProtocolError("STORAGE_DAMAGED", 503, this.#storageFault);
            }

            return this.#active.identity.publicIdentity();
        }

        const presence = inspectPeerStorePresence(this.#dataDir);

        if (!presence.fresh && !presence.hasIdentity) {
            throw new PeerProtocolError(
                "IDENTITY_NOT_FOUND",
                503,
                "Peer identity is missing while existing peer state is present; refusing to generate a replacement identity.",
            );
        }

        if (!presence.fresh && !presence.hasReplay) {
            throw new PeerProtocolError(
                "STORAGE_DAMAGED",
                503,
                "Incomplete peer storage: identity exists without replay store; refusing to reset replay protection.",
            );
        }

        let createdFreshIdentity = false;
        let createdFreshReplay = false;
        let replay: DurableReplayStore | undefined;

        try {
            let identity: PeerIdentity;

            if (presence.fresh) {
                identity = createPeerIdentity(this.#dataDir, { clock: this.#clock });
                createdFreshIdentity = true;
            } else {
                const loaded = loadPeerIdentity(this.#dataDir);

                if (loaded === undefined) {
                    throw new PeerProtocolError(
                        "IDENTITY_NOT_FOUND",
                        503,
                        "Peer identity could not be loaded.",
                    );
                }

                identity = loaded;
            }

            const links = new PeerLinkStore({
                dataDir: this.#dataDir,
                localPeerId: identity.id,
                allowLoopbackHttp: this.#allowLoopbackHttp,
                allowLoopbackPeerPin: this.#allowLoopbackPeerPin,
            });

            replay = new DurableReplayStore({
                dataDir: this.#dataDir,
                localPeerId: identity.id,
                clock: this.#clock,
                windowMs: this.#replayWindowMs,
                maxEntries: this.#replayMaxEntries,
                expectExisting: !presence.fresh,
            });
            createdFreshReplay = presence.fresh;

            const pairing = new PairingAuthority({
                identity,
                displayName: this.#displayName,
                clock: this.#clock,
            });
            const audit = new PeerAuditLog({
                dataDir: this.#dataDir,
                clock: this.#clock,
                hiddenValues: this.#hiddenValues,
                maxFileBytes: this.#auditMaxBytes,
            });

            audit.record({ event: "peers.enabled", peerId: identity.id });
            this.#storageFault = null;
            this.#probedEndpoints.clear();
            this.#generation += 1;
            this.#policyGeneration += 1;
            this.#active = { identity, links, replay, pairing, audit };
            this.pruneExpiredLinks();
            this.#rescheduleIdleExpiry();
            this.#emitLifecycle({
                kind: "service.enabled",
                generation: this.#generation,
                policyGeneration: this.#policyGeneration,
            });

            return identity.publicIdentity();
        } catch (error) {
            if (replay !== undefined) {
                replay.close();
            }

            // Roll back files created during an aborted provably-fresh initialization only.
            if (createdFreshReplay) {
                rmSync(peerReplayPath(this.#dataDir), { force: true });
            }

            if (createdFreshIdentity) {
                rmSync(peerIdentityPath(this.#dataDir), { force: true });
            }

            this.#active = null;

            throw error;
        }
    }

    /** Disable Peers: abort active work, wipe volatile pairing secrets, close replay store, clear fault latch. */
    disable(): void {
        this.#clearIdleExpiryTimer();
        this.#selfProbes.clear();

        if (this.#active === null) {
            this.#storageFault = null;
            this.#probedEndpoints.clear();
            this.#cancelPendingWork("peers_disabled");

            return;
        }

        const state = this.#active;

        this.#generation += 1;
        this.#policyGeneration += 1;
        this.#probedEndpoints.clear();
        this.#cancelPendingWork("peers_disabled");
        this.#cancelAllLinkWork("peers_disabled");

        try {
            if (this.#storageFault === null) {
                state.audit.record({ event: "peers.disabled", peerId: state.identity.id });
            }
        } finally {
            this.#teardown(state);
        }

        this.#emitLifecycle({
            kind: "service.disabled",
            generation: this.#generation,
            policyGeneration: this.#policyGeneration,
        });
    }

    /** Idempotent process teardown: abort active work, wipe volatile state, close handles; never writes. */
    dispose(): void {
        this.#clearIdleExpiryTimer();
        this.#selfProbes.clear();
        this.#generation += 1;
        this.#policyGeneration += 1;
        this.#probedEndpoints.clear();
        this.#cancelPendingWork("peers_disposed");
        this.#cancelAllLinkWork("peers_disposed");

        if (this.#active !== null) {
            this.#teardown(this.#active);
        } else {
            this.#storageFault = null;
        }
    }

    publicIdentity(): PeerPublicIdentity {
        return this.#requireHealthy().identity.publicIdentity();
    }

    /** Return the live local signing identity handle (private key remains strictly private). */
    localIdentity(): PeerIdentity {
        return this.#requireHealthy().identity;
    }

    /** Build the unauthenticated descriptor; defaults to advertising no capabilities until wired. */
    descriptor(capabilities: readonly string[] = []): PeerDescriptorWire {
        return buildPeerDescriptor(this.#requireHealthy().identity, capabilities);
    }

    /** Begin a single-use, bounded ephemeral self-probe attempt for external Serve discovery. */
    beginSelfProbeAttempt(input: {
        readonly candidateUrl: string;
        readonly ttlMs: number;
    }): SelfProbeAttemptHandle {
        this.#requireHealthy();

        return this.#selfProbes.beginAttempt(input);
    }

    /** Fulfill a matching pending self-probe nonce against exact descriptor response bytes. */
    fulfillSelfProbeRequest(
        nonceHeader: string | readonly string[] | undefined,
        rawBody: Uint8Array,
    ): string | null {
        const { identity } = this.#requireHealthy();

        return this.#selfProbes.fulfillRequest(nonceHeader, rawBody, identity.id);
    }

    /** Register volatile cancellable work not yet bound to an active link (e.g., outbound pair/unlink). */
    registerPendingWork(): PeerLinkWorkHandle {
        this.#requireHealthy();

        const controller = new AbortController();

        this.#pendingWork.add(controller);

        return {
            signal: controller.signal,
            release: () => {
                this.#pendingWork.delete(controller);
            },
        };
    }

    /** Register cancellable local work scoped to an active incoming or outgoing link. */
    registerLinkWork(linkId: string): PeerLinkWorkHandle {
        const state = this.#requireHealthy();
        const now = this.#now();

        this.pruneExpiredLinks();

        if (
            state.links.getIncoming(linkId, now) === undefined &&
            state.links.getOutgoing(linkId, now) === undefined
        ) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Active peer link not found.");
        }

        const controller = new AbortController();
        let set = this.#linkWork.get(linkId);

        if (set === undefined) {
            set = new Set();
            this.#linkWork.set(linkId, set);
        }

        set.add(controller);

        return {
            signal: controller.signal,
            release: () => {
                const current = this.#linkWork.get(linkId);

                if (current !== undefined) {
                    current.delete(controller);

                    if (current.size === 0) {
                        this.#linkWork.delete(linkId);
                    }
                }
            },
        };
    }

    /** Create a short-lived volatile pairing offer on B (secret never written or logged). */
    createPairingOffer(input: CreateOfferInput): PairingOfferResult {
        const state = this.#requireHealthy();
        let ceiling = input.ceiling;

        // Snapshot B's current default models ONLY when `ceiling.models` was omitted. An explicitly
        // provided empty array `[]` stays empty and authorizes zero models (rules 40 and 47).
        if (
            isPlainRecord(ceiling) &&
            (!Object.hasOwn(ceiling, "models") || ceiling.models === undefined)
        ) {
            const grantsStart = Array.isArray(ceiling.scopes) && ceiling.scopes.includes("start");
            const defaults =
                grantsStart && this.#defaultModels !== undefined
                    ? snapshotDefaultPeerModels(this.#defaultModels())
                    : [];

            ceiling = { ...ceiling, models: defaults };
        }

        const validatedCeiling = validatePeerCeiling(ceiling);
        let pinnedFolderBindings: Readonly<Record<string, string>> | undefined;

        if (input.folderBindings !== undefined) {
            if (this.#validateFolderBindings === undefined) {
                throw new PeerProtocolError(
                    "FOLDER_FORBIDDEN",
                    400,
                    "Peer folder binding validation is not configured on this server.",
                );
            }

            const canonical = this.#validateFolderBindings(input.folderBindings);

            pinnedFolderBindings = normalizeFolderBindingSubset(
                canonical,
                validatedCeiling.folders,
            );
        } else if (this.#defaultFolderBindings !== undefined) {
            const configured = this.#defaultFolderBindings();

            if (configured !== undefined) {
                const matched: Record<string, string> = {};

                for (const label of validatedCeiling.folders) {
                    const bound = configured.get(label);

                    if (bound !== undefined) {
                        matched[label] = bound;
                    }
                }

                if (Object.keys(matched).length > 0) {
                    if (this.#validateFolderBindings === undefined) {
                        throw new PeerProtocolError(
                            "FOLDER_FORBIDDEN",
                            400,
                            "Peer folder binding validation is not configured on this server.",
                        );
                    }

                    const reverified = this.#validateFolderBindings(matched);

                    for (const [label, expectedPath] of Object.entries(matched)) {
                        if (reverified.get(label) !== expectedPath) {
                            throw new PeerProtocolError(
                                "FOLDER_FORBIDDEN",
                                403,
                                `Configured peer folder '${label}' no longer resolves to its pinned real directory.`,
                            );
                        }
                    }

                    pinnedFolderBindings = normalizeFolderBindingSubset(
                        reverified,
                        validatedCeiling.folders,
                    );
                } else {
                    pinnedFolderBindings = Object.freeze({});
                }
            }
        }

        let pinnedWorktreeRepoRoots: Readonly<Record<string, string>> | undefined;

        if (validatedCeiling.allowWorktree === true) {
            const roots: Record<string, string> = {};
            const candidates: Readonly<Record<string, string>> =
                pinnedFolderBindings !== undefined
                    ? pinnedFolderBindings
                    : this.#fallbackStartupFolderBindings !== undefined
                      ? Object.fromEntries(this.#fallbackStartupFolderBindings().entries())
                      : {};

            if (this.#inspectWorktreeRepoRoot !== undefined) {
                for (const label of validatedCeiling.folders) {
                    if (!Object.hasOwn(candidates, label)) {
                        continue;
                    }

                    const candidatePath = candidates[label]!;

                    if (this.#inspectWorktreeRepoRoot(candidatePath)) {
                        roots[label] = candidatePath;
                    }
                }
            }

            pinnedWorktreeRepoRoots = Object.freeze(roots);
        }

        const created = state.pairing.createOffer({
            ...input,
            endpointOptions: {
                allowLoopbackPeerPin: this.#allowLoopbackPeerPin,
                ...input.endpointOptions,
            },
            ceiling: validatedCeiling,
            ...(pinnedFolderBindings === undefined ? {} : { folderBindings: pinnedFolderBindings }),
            ...(pinnedWorktreeRepoRoots === undefined
                ? {}
                : { worktreeRepoRoots: pinnedWorktreeRepoRoots }),
        });

        this.#auditOrFault(state, {
            event: "pairing.offer_created",
            direction: "incoming",
            offerId: created.offerId,
        });

        return created;
    }

    listOpenPairingOffers(): readonly PairingOfferSummary[] {
        return this.#requireHealthy().pairing.listOpenOffers();
    }

    revokePairingOffer(offerId: string): boolean {
        const state = this.#requireActiveAllowFault();
        const revoked = state.pairing.revokeOffer(offerId);

        if (revoked && isLowerHex32(offerId) && this.#storageFault === null) {
            this.#auditOrFault(state, {
                event: "pairing.offer_revoked",
                direction: "incoming",
                offerId,
            });
        }

        return revoked;
    }

    /**
     * Redeem a pairing request on B. Enters volatile `pending_owner_confirmation` only; does NOT
     * persist or authorize until `confirmPendingPairing()` is called by B's owner.
     */
    redeemPairingOffer(
        rawBody: Uint8Array,
        options: { readonly headers?: PeerHeaderMap } = {},
    ): {
        readonly response: PairResponsePayload;
        readonly rawResponse: Uint8Array;
        readonly pendingConfirmation: PendingPairingConfirmation;
    } {
        const state = this.#requireHealthy();

        try {
            const redeemed = state.pairing.redeemOffer(rawBody, options);

            this.#auditOrFault(state, {
                event: "pairing.redeemed",
                direction: "incoming",
                offerId: redeemed.pendingConfirmation.offerId,
                linkId: redeemed.pendingConfirmation.linkId,
                peerId: redeemed.pendingConfirmation.callerPeerId,
                peerName: redeemed.pendingConfirmation.callerName,
            });

            return redeemed;
        } catch (error) {
            if (this.#storageFault === null) {
                try {
                    state.audit.record({
                        event: "pairing.failed",
                        direction: "incoming",
                        code: error instanceof PeerProtocolError ? error.code : "INVALID_INPUT",
                    });
                } catch {
                    this.#latchFault("Failed to record peer pairing audit entry.");
                }
            }

            throw error;
        }
    }

    listPendingConfirmations(): readonly PendingPairingConfirmation[] {
        return this.#requireHealthy().pairing.listPendingConfirmations();
    }

    /** B's owner explicitly confirms a redeemed pairing, persisting it durably before publishing. */
    confirmPendingPairing(
        linkId: string,
        expectedCallerFingerprint?: PeerFingerprint,
        options: { readonly folderBindings?: Readonly<Record<string, string>> } = {},
    ): StoredIncomingLink {
        const state = this.#requireHealthy();
        let confirmedFolderBindings: Readonly<Record<string, string>> | undefined;

        if (options.folderBindings !== undefined) {
            if (this.#validateFolderBindings === undefined) {
                throw new PeerProtocolError(
                    "FOLDER_FORBIDDEN",
                    400,
                    "Peer folder binding validation is not configured on this server.",
                );
            }

            const canonical = this.#validateFolderBindings(options.folderBindings);
            const out: Record<string, string> = {};

            for (const key of [...canonical.keys()].sort()) {
                out[key] = canonical.get(key)!;
            }

            confirmedFolderBindings = Object.freeze(out);
        } else {
            const pending = state.pairing
                .listPendingConfirmations()
                .find((entry) => entry.linkId === linkId);

            if (
                pending?.folderBindings !== undefined &&
                Object.keys(pending.folderBindings).length > 0 &&
                this.#validateFolderBindings !== undefined
            ) {
                const reverified = this.#validateFolderBindings(pending.folderBindings);

                for (const [label, expectedPath] of Object.entries(pending.folderBindings)) {
                    if (reverified.get(label) !== expectedPath) {
                        throw new PeerProtocolError(
                            "FOLDER_FORBIDDEN",
                            403,
                            `Pinned peer folder '${label}' no longer resolves to its real directory.`,
                        );
                    }
                }
            }
        }

        let confirmedWorktreeRepoRoots: Readonly<Record<string, string>> | undefined;
        const pendingRecord = state.pairing
            .listPendingConfirmations()
            .find((entry) => entry.linkId === linkId);

        if (
            confirmedFolderBindings !== undefined &&
            pendingRecord?.ceiling.allowWorktree === true &&
            pendingRecord.worktreeRepoRoots === undefined &&
            this.#inspectWorktreeRepoRoot !== undefined
        ) {
            const roots: Record<string, string> = {};

            for (const label of pendingRecord.ceiling.folders) {
                if (!Object.hasOwn(confirmedFolderBindings, label)) {
                    continue;
                }

                const candidatePath = confirmedFolderBindings[label]!;

                if (this.#inspectWorktreeRepoRoot(candidatePath)) {
                    roots[label] = candidatePath;
                }
            }

            confirmedWorktreeRepoRoots = Object.freeze(roots);
        }

        const confirmed = state.pairing.confirmPendingPairing(
            linkId,
            expectedCallerFingerprint,
            confirmedFolderBindings === undefined && confirmedWorktreeRepoRoots === undefined
                ? undefined
                : {
                      ...(confirmedFolderBindings === undefined
                          ? {}
                          : { folderBindings: confirmedFolderBindings }),
                      ...(confirmedWorktreeRepoRoots === undefined
                          ? {}
                          : { worktreeRepoRoots: confirmedWorktreeRepoRoots }),
                  },
        );
        let stored: StoredIncomingLink;

        try {
            stored = state.links.addIncoming(confirmed);
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Failed to persist confirmed incoming peer link.");
            }

            throw error;
        }

        this.#auditOrFault(state, {
            event: "pairing.confirmed",
            direction: "incoming",
            linkId: stored.linkId,
            peerId: stored.peerId,
            peerName: stored.peerName,
        });
        this.#rescheduleIdleExpiry();

        return stored;
    }

    /** B's owner rejects a pending pairing; it is discarded and never authorized. */
    rejectPendingPairing(linkId: string): boolean {
        const state = this.#requireActiveAllowFault();
        const rejected = state.pairing.rejectPendingPairing(linkId);

        if (rejected && isLowerHex32(linkId) && this.#storageFault === null) {
            this.#auditOrFault(state, {
                event: "pairing.rejected",
                direction: "incoming",
                linkId,
            });
        }

        return rejected;
    }

    /** Initiate pairing on A using a locally pinned descriptor for B (secret stays volatile). */
    beginOutgoingPairing(input: {
        readonly parsedPairing: ParsedPairingString;
        readonly pinnedDescriptorB: PinnedPeerDescriptor;
        readonly nonceA?: string;
    }): {
        readonly payload: PairRequestPayload;
        readonly rawBody: Uint8Array;
        readonly exchange: ClientPairExchange;
    } {
        const state = this.#requireHealthy();

        return createPairRequest({
            identityA: state.identity,
            parsedPairing: input.parsedPairing,
            pinnedDescriptorB: input.pinnedDescriptorB,
            callerName: this.#displayName,
            clock: this.#clock,
            nonceA: input.nonceA,
        });
    }

    /** Persist a verified outgoing pairing result on home server A before publishing. */
    saveOutgoingLink(
        verified: VerifiedPairingResult,
        options: SaveOutgoingLinkOptions = {},
    ): StoredOutgoingLink {
        const state = this.#requireHealthy();
        let stored: StoredOutgoingLink;

        try {
            stored = state.links.addOutgoing(verified, options);
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Failed to persist outgoing peer link.");
            }

            throw error;
        }

        this.#auditOrFault(state, {
            event: "link.outgoing_added",
            direction: "outgoing",
            linkId: stored.linkId,
            peerId: stored.peerId,
            peerName: stored.peerName,
        });
        this.#rescheduleIdleExpiry();

        return stored;
    }

    /** Evaluate a candidate outgoing endpoint change without mutating storage or cancelling live work. */
    reviewOutgoingEndpoint(
        linkId: string,
        nextEndpoint: unknown,
        options: Omit<
            NormalizePeerEndpointOptions,
            "previousEndpoint" | "allowLoopbackHttp" | "allowLoopbackPeerPin"
        > = {},
    ): OutgoingEndpointReview {
        const state = this.#requireHealthy();

        this.pruneExpiredLinks();

        const existing = state.links.getOutgoing(linkId, this.#now());

        if (existing === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        return reviewOutgoingEndpointChange(existing, nextEndpoint, {
            allowLoopbackHttp: this.#allowLoopbackHttp,
            allowLoopbackPeerPin: this.#allowLoopbackPeerPin,
            allowTlsTerminatingTunnel: options.allowTlsTerminatingTunnel,
            transportMode: options.transportMode,
        });
    }

    updateOutgoingEndpoint(
        linkId: string,
        nextEndpoint: unknown,
        options: Omit<
            NormalizePeerEndpointOptions,
            "previousEndpoint" | "allowLoopbackHttp" | "allowLoopbackPeerPin"
        > = {},
    ): StoredOutgoingLink {
        const state = this.#requireHealthy();
        const now = this.#now();

        this.pruneExpiredLinks();

        const existing = state.links.getOutgoing(linkId, now);

        if (existing === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        // Validate downgrade and tunnel consent BEFORE cancelling live work so invalid inputs don't disrupt it.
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

        normalizePeerEndpoint(nextEndpoint, {
            allowLoopbackHttp: this.#allowLoopbackHttp,
            allowLoopbackPeerPin: this.#allowLoopbackPeerPin,
            allowTlsTerminatingTunnel: options.allowTlsTerminatingTunnel === true,
            transportMode: nextTransportMode,
            previousEndpoint: {
                endpoint: previous,
                transportMode: existing.transportMode,
            },
        });

        this.#cancelLinkWork(linkId, "endpoint_updated");
        this.#probedEndpoints.delete(linkId);

        let updated: StoredOutgoingLink;

        try {
            updated = state.links.updateOutgoingEndpoint(linkId, nextEndpoint, options, now);
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Failed to persist updated peer endpoint.");
            }

            throw error;
        }

        this.#auditOrFault(state, {
            event: "link.endpoint_updated",
            direction: "outgoing",
            linkId: updated.linkId,
            peerId: updated.peerId,
            peerName: updated.peerName,
        });

        return updated;
    }

    /** Toggle A's per-link agent switch; turning it off immediately cancels active link work. */
    setOutgoingAgentsEnabled(linkId: string, enabled: boolean): OutgoingLinkView {
        const state = this.#requireHealthy();
        const now = this.#now();

        this.pruneExpiredLinks();

        const existing = state.links.getOutgoing(linkId, now);

        if (existing === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        if (typeof enabled !== "boolean") {
            throw new PeerProtocolError("INVALID_INPUT", 400, "agentsEnabled must be a boolean.");
        }

        if (enabled && !existing.ceiling.allowAgents) {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Cannot enable agent access on a link whose peer ceiling forbids agents.",
            );
        }

        if (existing.agentsEnabled === enabled) {
            return this.#toOutgoingView(existing);
        }

        if (!enabled) {
            this.#cancelLinkWork(linkId, "agents_disabled");
        }

        this.#policyGeneration += 1;
        this.#bumpLinkPolicyGeneration(linkId);

        let updated: StoredOutgoingLink;

        try {
            updated = state.links.setOutgoingAgentsEnabled(linkId, enabled, now);
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Failed to persist outgoing peer agent setting.");
            }

            throw error;
        }

        this.#auditOrFault(state, {
            event: "link.agents_updated",
            direction: "outgoing",
            linkId: updated.linkId,
            peerId: updated.peerId,
            peerName: updated.peerName,
            reason: enabled ? "agents_enabled" : "agents_disabled",
        });

        return this.#toOutgoingView(updated);
    }

    /** Owner-facing view of an active outgoing link including volatile endpoint-probe and tunnel status. */
    outgoingLinkView(linkId: string): OutgoingLinkView | undefined {
        const link = this.getOutgoingLink(linkId);

        return link === undefined ? undefined : this.#toOutgoingView(link);
    }

    /** Owner-facing list of active outgoing links including volatile endpoint-probe and tunnel status. */
    listOutgoingLinkViews(): readonly OutgoingLinkView[] {
        return this.listOutgoingLinks().map((link) => this.#toOutgoingView(link));
    }

    /**
     * True iff the outgoing link is confirmed AND its current endpoint generation has passed a
     * signed empty probe during this enabled lifetime (reset on endpoint change, disable, or restart).
     */
    isOutgoingEndpointProbed(linkId: string): boolean {
        if (this.#active === null || this.#storageFault !== null) {
            return false;
        }

        const link = this.#active.links.getOutgoing(linkId, this.#now());

        if (link === undefined || link.confirmation !== "confirmed") {
            return false;
        }

        const probed = this.#probedEndpoints.get(link.linkId);

        return (
            probed !== undefined &&
            probed.endpointGeneration === link.endpointGeneration &&
            probed.endpoint === link.endpoint
        );
    }

    /** Enforce that a signed empty probe succeeded for this link's current endpoint before content calls. */
    assertOutgoingEndpointProbed(linkId: string): StoredOutgoingLink {
        const state = this.#requireHealthy();

        this.pruneExpiredLinks();

        const link = state.links.getOutgoing(linkId, this.#now());

        if (link === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        if (!this.isOutgoingEndpointProbed(linkId)) {
            throw new PeerProtocolError(
                "PROBE_REQUIRED",
                409,
                "A signed empty probe is required before sending content to this peer endpoint.",
            );
        }

        return link;
    }

    /**
     * Record a verified signed empty probe for an outgoing link after strictly revalidating
     * service generation, active link presence, and endpoint generation.
     */
    recordOutgoingProbeVerified(input: {
        readonly linkId: string;
        readonly expectedServiceGeneration: number;
        readonly expectedEndpointGeneration: number;
        readonly expectedEndpoint: string;
    }): OutgoingLinkView {
        const state = this.#requireHealthy();

        if (this.#generation !== input.expectedServiceGeneration) {
            throw new PeerProtocolError(
                "GENERATION_MISMATCH",
                409,
                "Peers state changed while the probe was in flight.",
            );
        }

        this.pruneExpiredLinks();

        const now = this.#now();
        const existing = state.links.getOutgoing(input.linkId, now);

        if (existing === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        if (
            existing.endpointGeneration !== input.expectedEndpointGeneration ||
            existing.endpoint !== input.expectedEndpoint
        ) {
            throw new PeerProtocolError(
                "GENERATION_MISMATCH",
                409,
                "Outgoing peer endpoint changed while the probe was in flight.",
            );
        }

        let updated: StoredOutgoingLink;

        try {
            updated = state.links.touchOutgoing(existing.linkId, now, { confirm: true });
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Failed to persist verified peer probe state.");
            }

            throw error;
        }

        this.#probedEndpoints.set(updated.linkId, {
            endpointGeneration: updated.endpointGeneration,
            endpoint: updated.endpoint,
            probedAt: now,
        });
        this.#auditOrFault(state, {
            event: "request.verified",
            op: "peer.probe",
            direction: "outgoing",
            linkId: updated.linkId,
            peerId: updated.peerId,
            peerName: updated.peerName,
            role: "person",
            method: "POST",
        });
        this.#rescheduleIdleExpiry();

        return this.#toOutgoingView(updated);
    }

    listIncomingLinks(): readonly StoredIncomingLink[] {
        const state = this.#requireActiveAllowFault();

        if (this.#storageFault === null) {
            this.pruneExpiredLinks();
        }

        return state.links.listIncoming(this.#now());
    }

    listOutgoingLinks(): readonly StoredOutgoingLink[] {
        const state = this.#requireActiveAllowFault();

        if (this.#storageFault === null) {
            this.pruneExpiredLinks();
        }

        return state.links.listOutgoing(this.#now());
    }

    getIncomingLink(linkId: string): StoredIncomingLink | undefined {
        const state = this.#requireActiveAllowFault();

        if (this.#storageFault === null) {
            this.pruneExpiredLinks();
        }

        return state.links.getIncoming(linkId, this.#now());
    }

    getOutgoingLink(linkId: string): StoredOutgoingLink | undefined {
        const state = this.#requireActiveAllowFault();

        if (this.#storageFault === null) {
            this.pruneExpiredLinks();
        }

        return state.links.getOutgoing(linkId, this.#now());
    }

    /**
     * Monotonically narrow an active incoming link's ceiling (never widens).
     * Cancels live work for the link BEFORE persisting so no in-flight work uses a stale ceiling,
     * and latches a storage fault on write failure without publishing the uncommitted ceiling.
     * May be retried while fault-latched; call `disable()` + `enable()` to resume normal traffic.
     */
    narrowIncomingLink(linkId: string, nextCeiling: unknown): StoredIncomingLink {
        const state = this.#requireActiveAllowFault();
        const now = this.#now();

        if (this.#storageFault === null) {
            this.pruneExpiredLinks();
        }

        const existing = state.links.getIncoming(linkId, now);

        if (existing === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Incoming peer link not found.");
        }

        // Validate monotone narrowing before cancelling live work so bad widening inputs don't disrupt it.
        const narrowed = assertNarrowedCeiling(existing.ceiling, nextCeiling);

        this.#cancelLinkWork(linkId, "link_narrowed");
        this.#policyGeneration += 1;
        this.#bumpLinkPolicyGeneration(linkId);

        let updated: StoredIncomingLink;

        try {
            updated = state.links.narrowIncoming(linkId, narrowed, now);
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Failed to persist narrowed peer ceiling.");
            }

            throw error;
        }

        this.#auditOrFault(state, {
            event: "link.narrowed",
            direction: "incoming",
            linkId: updated.linkId,
            peerId: updated.peerId,
            peerName: updated.peerName,
        });
        this.#emitLifecycle({
            kind: "link.narrowed",
            linkId: updated.linkId,
            peerId: updated.peerId,
            generation: this.#generation,
            policyGeneration: this.#policyGeneration,
        });

        return updated;
    }

    /**
     * Receiver-owner-only update for an active incoming link's numeric limits (`maxSpendUsd`,
     * `maxRunningSessions`, `maxStartsPerHour`, `maxMessagesPerHour`). Never widens scopes, reach,
     * folders, models, or opt-in execution modes.
     */
    updateIncomingLinkLimits(linkId: string, limits: unknown): StoredIncomingLink {
        const state = this.#requireActiveAllowFault();
        const now = this.#now();

        if (this.#storageFault === null) {
            this.pruneExpiredLinks();
        }

        const existing = state.links.getIncoming(linkId, now);

        if (existing === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Incoming peer link not found.");
        }

        // Validate before cancelling live work or bumping policy generations.
        const nextCeiling = resolveIncomingLimitsCeiling(existing.ceiling, limits);
        const tightened = arePeerLimitsTightened(existing.ceiling, nextCeiling);

        if (tightened) {
            this.#cancelLinkWork(linkId, "link_limits_updated");
        }

        this.#policyGeneration += 1;
        this.#bumpLinkPolicyGeneration(linkId);

        let updated: StoredIncomingLink;

        try {
            updated = state.links.updateIncomingLimits(linkId, limits, now);
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Failed to persist updated peer link limits.");
            }

            throw error;
        }

        this.#auditOrFault(state, {
            event: "link.limits_updated",
            direction: "incoming",
            linkId: updated.linkId,
            peerId: updated.peerId,
            peerName: updated.peerName,
        });
        this.#emitLifecycle({
            kind: "link.limits_updated",
            linkId: updated.linkId,
            peerId: updated.peerId,
            tightened,
            generation: this.#generation,
            policyGeneration: this.#policyGeneration,
        });

        return updated;
    }

    /**
     * Revoke an incoming link: immediately cancels live work BEFORE attempting durable commit.
     * Never claims durable revocation on write failure (latches storage fault and leaves record
     * intact for explicit retry or `disable()` + `enable()`).
     */
    revokeIncomingLink(linkId: string): boolean {
        const state = this.#requireActiveAllowFault();

        this.#cancelLinkWork(linkId, "link_revoked");
        this.#policyGeneration += 1;
        this.#bumpLinkPolicyGeneration(linkId);

        let removed: StoredIncomingLink | undefined;

        try {
            removed = state.links.revokeIncoming(linkId);
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Failed to persist incoming peer link revocation.");
            }

            throw error;
        }

        if (removed !== undefined) {
            this.#rescheduleIdleExpiry();
            this.#auditOrFault(state, {
                event: "link.revoked",
                direction: "incoming",
                linkId: removed.linkId,
                peerId: removed.peerId,
                peerName: removed.peerName,
            });
            this.#emitLifecycle({
                kind: "link.revoked",
                linkId: removed.linkId,
                peerId: removed.peerId,
                generation: this.#generation,
                policyGeneration: this.#policyGeneration,
            });

            return true;
        }

        return false;
    }

    /**
     * Revoke an outgoing link: immediately cancels live work BEFORE attempting durable commit.
     * Never claims durable revocation on write failure.
     */
    revokeOutgoingLink(linkId: string): boolean {
        return this.#revokeOutgoingInternal(linkId) !== undefined;
    }

    /**
     * Rule 50 A-side unlink helper: durably deletes A's outgoing link FIRST (cancelling live work),
     * then returns a signed `POST /peer/v1/unlink` bound to that removed link's pinned peer id.
     * Returns `undefined` if the link did not exist; throws and latches fault if deletion fails.
     */
    revokeOutgoingLinkAndSignUnlink(linkId: string):
        | {
              readonly link: StoredOutgoingLink;
              readonly signedUnlink: SignedPeerRequest;
          }
        | undefined {
        const state = this.#requireActiveAllowFault();
        const removed = this.#revokeOutgoingInternal(linkId);

        if (removed === undefined) {
            return undefined;
        }

        const signedUnlink = signPeerRequest({
            identity: state.identity,
            targetPeerId: removed.peerId,
            linkId: removed.linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/unlink",
            rawBody: new Uint8Array(0),
            clock: this.#clock,
        });

        return { link: removed, signedUnlink };
    }

    /** Expire all links idle past 30 days, cancelling their active work and recording audit entries. */
    pruneExpiredLinks(): {
        readonly incoming: readonly StoredIncomingLink[];
        readonly outgoing: readonly StoredOutgoingLink[];
    } {
        return this.#pruneExpiredInternal(false);
    }

    #pruneExpiredInternal(triggeredByTimer: boolean): {
        readonly incoming: readonly StoredIncomingLink[];
        readonly outgoing: readonly StoredOutgoingLink[];
    } {
        const state = this.#requireHealthy();
        let expired: {
            readonly incoming: readonly StoredIncomingLink[];
            readonly outgoing: readonly StoredOutgoingLink[];
        };

        try {
            expired = state.links.pruneExpired(this.#now());
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Failed to persist expired peer link pruning.");
            }

            throw error;
        }

        for (const link of expired.incoming) {
            this.#policyGeneration += 1;
            this.#bumpLinkPolicyGeneration(link.linkId);
            this.#cancelLinkWork(link.linkId, "link_expired");
            this.#auditOrFault(state, {
                event: "link.expired",
                direction: "incoming",
                linkId: link.linkId,
                peerId: link.peerId,
                peerName: link.peerName,
            });
            this.#emitLifecycle({
                kind: "link.expired",
                linkId: link.linkId,
                peerId: link.peerId,
                generation: this.#generation,
                policyGeneration: this.#policyGeneration,
                triggeredByTimer,
            });
        }

        for (const link of expired.outgoing) {
            this.#policyGeneration += 1;
            this.#bumpLinkPolicyGeneration(link.linkId);
            this.#cancelLinkWork(link.linkId, "link_expired");
            this.#probedEndpoints.delete(link.linkId);
            this.#auditOrFault(state, {
                event: "link.expired",
                direction: "outgoing",
                linkId: link.linkId,
                peerId: link.peerId,
                peerName: link.peerName,
            });
            this.#emitLifecycle({
                kind: "outgoing.expired",
                linkId: link.linkId,
                peerId: link.peerId,
                generation: this.#generation,
                policyGeneration: this.#policyGeneration,
                triggeredByTimer,
            });
        }

        this.#rescheduleIdleExpiry();

        return expired;
    }

    /**
     * Verify an incoming signed peer request against confirmed, non-expired incoming links and
     * durably commit its replay nonce BEFORE returning to the caller.
     */
    verifyIncomingRequest(input: VerifyServiceRequestInput): {
        readonly verified: VerifiedPeerRequest;
        readonly link: StoredIncomingLink;
    } {
        const state = this.#requireHealthy();

        this.pruneExpiredLinks();

        const now = state.replay.effectiveNow();

        try {
            const verified = verifyPeerRequest({
                method: input.method,
                path: input.path,
                query: input.query,
                headers: input.headers,
                rawBody: input.rawBody,
                expectedTargetPeerId: state.identity.id,
                resolveLink: (linkId) => {
                    const link = state.links.getIncoming(linkId, now);

                    return link === undefined
                        ? undefined
                        : {
                              callerPeerId: link.peerId,
                              callerPublicKey: link.publicKey,
                              allowAgents: link.ceiling.allowAgents,
                          };
                },
                replayCache: state.replay,
                maxBodyBytes: input.maxBodyBytes,
                allowAgentRole: input.allowAgentRole,
            });
            const touched = state.links.touchIncoming(verified.linkId, now);

            this.#rescheduleIdleExpiry();

            if (verified.route.method === "POST") {
                this.#auditOrFault(state, {
                    event: "request.verified",
                    ...(input.op === undefined ? {} : { op: input.op }),
                    direction: "incoming",
                    linkId: touched.linkId,
                    peerId: touched.peerId,
                    peerName: touched.peerName,
                    role: verified.role,
                    method: verified.route.method,
                    ...(input.op === undefined ? { path: verified.route.path } : {}),
                });
            }

            return { verified, link: touched };
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Peer storage fault during incoming request verification.");
            } else {
                const route =
                    input.op === undefined ? safeAuditRoute(input.method, input.path) : {};
                const linkId = safeHeaderLinkId(input.headers);
                const method =
                    input.method === "GET" || input.method === "POST" ? input.method : route.method;

                try {
                    state.audit.record({
                        event: "request.refused",
                        ...(input.op === undefined ? {} : { op: input.op }),
                        direction: "incoming",
                        ...(linkId === undefined ? {} : { linkId }),
                        ...(method === undefined ? {} : { method }),
                        ...(route.path === undefined ? {} : { path: route.path }),
                        code: error instanceof PeerProtocolError ? error.code : "INVALID_INPUT",
                    });
                } catch {
                    this.#latchFault("Failed to record peer refusal audit entry.");
                }
            }

            throw error;
        }
    }

    /**
     * Identity-bound check ONLY for `POST /peer/v1/probe` after `LINK_NOT_FOUND`: verifies that
     * the exact redeeming peer proved its Ed25519 key (with replay protection and `role: "person"`)
     * for a recently owner-rejected pending pairing. Returns `undefined` on ANY mismatch or failure
     * so unauthenticated callers or other machines never get a rejection or link-discovery oracle.
     */
    verifyRejectedPairingProbe(input: Omit<VerifyServiceRequestInput, "allowAgentRole" | "op">):
        | {
              readonly verified: VerifiedPeerRequest;
              readonly rejected: RejectedPairingConfirmation;
          }
        | undefined {
        if (input.method !== "POST" || input.path !== "/peer/v1/probe") {
            return undefined;
        }

        const state = this.#requireHealthy();
        const linkId = safeHeaderLinkId(input.headers);

        if (linkId === undefined) {
            return undefined;
        }

        const rejected = state.pairing.getRejectedConfirmation(linkId);

        if (rejected === undefined) {
            return undefined;
        }

        try {
            const verified = verifyPeerRequest({
                method: input.method,
                path: input.path,
                query: input.query,
                headers: input.headers,
                rawBody: input.rawBody,
                expectedTargetPeerId: state.identity.id,
                resolveLink: (requestedLinkId) =>
                    requestedLinkId === rejected.linkId
                        ? {
                              callerPeerId: rejected.callerPeerId,
                              callerPublicKey: rejected.callerPublicKey,
                              allowAgents: false,
                          }
                        : undefined,
                replayCache: state.replay,
                maxBodyBytes: input.maxBodyBytes,
                allowAgentRole: false,
            });

            this.#auditOrFault(state, {
                event: "request.refused",
                op: "peer.probe",
                direction: "incoming",
                linkId: rejected.linkId,
                peerId: rejected.callerPeerId,
                role: verified.role,
                method: "POST",
                code: "PAIRING_REJECTED",
            });

            return { verified, rejected };
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Peer storage fault during rejected pairing probe verification.");

                throw error;
            }

            return undefined;
        }
    }

    /** Record a fixed-operation refusal on `/peer/v1/*` ingress without logging untrusted paths/headers. */
    recordIngressRefusal(input: {
        readonly op: PeerAuditOp;
        readonly code: PeerProtocolErrorCode;
        readonly method?: PeerHttpMethod;
        readonly linkId?: string;
        readonly peerId?: PeerId;
    }): void {
        if (this.#active === null || this.#storageFault !== null) {
            return;
        }

        try {
            this.#active.audit.record({
                event: "request.refused",
                op: input.op,
                direction: "incoming",
                ...(input.method === undefined ? {} : { method: input.method }),
                ...(input.linkId === undefined ? {} : { linkId: input.linkId }),
                ...(input.peerId === undefined ? {} : { peerId: input.peerId }),
                code: input.code,
            });
        } catch {
            this.#latchFault("Failed to record peer ingress refusal audit entry.");
        }
    }

    /** Record a bounded/redacted incoming audit event with a fixed allowlisted operation label. */
    recordIncomingAudit(input: {
        readonly event: "approval.decided" | "request.verified" | "request.refused";
        readonly op: PeerAuditOp;
        readonly method?: PeerHttpMethod;
        readonly role?: PeerCallerRole;
        readonly linkId?: string;
        readonly peerId?: PeerId;
        readonly peerName?: string;
        readonly code?: PeerProtocolErrorCode;
        readonly reason?: string;
    }): void {
        if (this.#active === null || this.#storageFault !== null) {
            return;
        }

        try {
            this.#active.audit.record({
                event: input.event,
                op: input.op,
                direction: "incoming",
                ...(input.method === undefined ? {} : { method: input.method }),
                ...(input.linkId === undefined ? {} : { linkId: input.linkId }),
                ...(input.peerId === undefined ? {} : { peerId: input.peerId }),
                ...(input.peerName === undefined ? {} : { peerName: input.peerName }),
                ...(input.role === undefined ? {} : { role: input.role }),
                ...(input.code === undefined ? {} : { code: input.code }),
                ...(input.reason === undefined ? {} : { reason: input.reason }),
            });
        } catch {
            this.#latchFault("Failed to record incoming peer audit entry.");
        }
    }

    /**
     * Record a bounded/redacted incoming audit event and fail closed (`STORAGE_DAMAGED`) if
     * peer storage is unavailable or the audit write fails.
     */
    recordIncomingAuditStrict(input: {
        readonly event: "approval.decided" | "request.verified" | "request.refused";
        readonly op: PeerAuditOp;
        readonly method?: PeerHttpMethod;
        readonly role?: PeerCallerRole;
        readonly linkId?: string;
        readonly peerId?: PeerId;
        readonly peerName?: string;
        readonly code?: PeerProtocolErrorCode;
        readonly reason?: string;
    }): void {
        if (this.#active === null) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        if (this.#storageFault !== null) {
            throw new PeerProtocolError("STORAGE_DAMAGED", 503, "Peer storage is unavailable.");
        }

        try {
            this.#active.audit.record({
                event: input.event,
                op: input.op,
                direction: "incoming",
                ...(input.method === undefined ? {} : { method: input.method }),
                ...(input.linkId === undefined ? {} : { linkId: input.linkId }),
                ...(input.peerId === undefined ? {} : { peerId: input.peerId }),
                ...(input.peerName === undefined ? {} : { peerName: input.peerName }),
                ...(input.role === undefined ? {} : { role: input.role }),
                ...(input.code === undefined ? {} : { code: input.code }),
                ...(input.reason === undefined ? {} : { reason: input.reason }),
            });
        } catch {
            this.#latchFault("Failed to record incoming peer audit entry.");

            throw new PeerProtocolError("STORAGE_DAMAGED", 503, "Peer storage is unavailable.");
        }
    }

    /** Record a bounded/redacted outgoing audit event with a fixed allowlisted operation label. */
    recordOutgoingAudit(input: {
        readonly event:
            "pairing.failed" | "request.verified" | "request.refused" | "approval.decided";
        readonly op: PeerAuditOp;
        readonly method?: PeerHttpMethod;
        readonly role?: PeerCallerRole;
        readonly linkId?: string;
        readonly peerId?: PeerId;
        readonly peerName?: string;
        readonly code?: PeerProtocolErrorCode;
        readonly reason?: string;
    }): void {
        if (this.#active === null || this.#storageFault !== null) {
            return;
        }

        try {
            this.#active.audit.record({
                event: input.event,
                op: input.op,
                direction: "outgoing",
                ...(input.method === undefined ? {} : { method: input.method }),
                ...(input.linkId === undefined ? {} : { linkId: input.linkId }),
                ...(input.peerId === undefined ? {} : { peerId: input.peerId }),
                ...(input.peerName === undefined ? {} : { peerName: input.peerName }),
                ...(input.role !== undefined
                    ? { role: input.role }
                    : input.event === "request.verified" || input.event === "approval.decided"
                      ? { role: "person" as const }
                      : {}),
                ...(input.code === undefined ? {} : { code: input.code }),
                ...(input.reason === undefined ? {} : { reason: input.reason }),
            });
        } catch {
            this.#latchFault("Failed to record outgoing peer audit entry.");
        }
    }

    /** Sign B's response (including signed error replies) for an already-verified incoming request. */
    signIncomingResponse(input: SignServiceResponseInput): SignedPeerResponse {
        const state = this.#requireActiveAllowFault();

        return signPeerResponse({
            identity: state.identity,
            callerPeerId: input.callerPeerId,
            linkId: input.linkId,
            requestNonce: input.requestNonce,
            method: input.method,
            path: input.path,
            status: input.status,
            rawBody: input.rawBody,
            clock: this.#clock,
            maxBodyBytes: input.maxBodyBytes,
        });
    }

    /**
     * Sign an outbound request on A for an active, non-expired outgoing link.
     * Does NOT extend `lastUsedAt`: only an authenticated reply in `verifyOutgoingResponse()` does.
     */
    signOutgoingRequest(input: SignServiceRequestInput): {
        readonly signed: SignedPeerRequest;
        readonly link: StoredOutgoingLink;
    } {
        const state = this.#requireHealthy();

        this.pruneExpiredLinks();

        const link = state.links.getOutgoing(input.linkId, this.#now());

        if (link === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        const signed = signPeerRequest({
            identity: state.identity,
            targetPeerId: link.peerId,
            linkId: link.linkId,
            role: input.role,
            method: input.method,
            path: input.path,
            query: input.query,
            rawBody: input.rawBody,
            clock: this.#clock,
            nonce: input.nonce,
            maxBodyBytes: input.maxBodyBytes,
        });

        return { signed, link };
    }

    /**
     * Verify a signed response from B against an active, non-expired pinned outgoing link on A,
     * and advance `lastUsedAt` ONLY after authenticated verification succeeds (rule 50).
     */
    verifyOutgoingResponse(input: VerifyServiceResponseInput): VerifiedPeerResponse {
        const state = this.#requireHealthy();

        if (
            input.expectedServiceGeneration !== undefined &&
            this.#generation !== input.expectedServiceGeneration
        ) {
            throw new PeerProtocolError(
                "GENERATION_MISMATCH",
                409,
                "Peers state changed while the request was in flight.",
            );
        }

        this.pruneExpiredLinks();

        const now = this.#now();
        const link = state.links.getOutgoing(input.linkId, now);

        if (link === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        if (
            (input.expectedEndpointGeneration !== undefined &&
                link.endpointGeneration !== input.expectedEndpointGeneration) ||
            (input.expectedEndpoint !== undefined && link.endpoint !== input.expectedEndpoint)
        ) {
            throw new PeerProtocolError(
                "GENERATION_MISMATCH",
                409,
                "Outgoing peer endpoint changed while the request was in flight.",
            );
        }

        const verified = verifyPeerResponse({
            expectedResponderPeerId: link.peerId,
            expectedResponderPublicKey: link.publicKey,
            expectedCallerPeerId: state.identity.id,
            expectedLinkId: link.linkId,
            expectedRequestNonce: input.requestNonce,
            method: input.method,
            path: input.path,
            status: input.status,
            headers: input.headers,
            rawBody: input.rawBody,
            clock: this.#clock,
            maxBodyBytes: input.maxBodyBytes,
        });

        if (input.skipTouch !== true) {
            try {
                state.links.touchOutgoing(link.linkId, now, { confirm: true });
            } catch (error) {
                if (isStorageFailure(error)) {
                    this.#latchFault("Failed to persist outgoing peer link last-use timestamp.");
                }

                throw error;
            }

            this.#rescheduleIdleExpiry();
        }

        return verified;
    }

    /**
     * Sign a one-way `POST /peer/v1/reports` request on B for an active, confirmed, non-expired
     * incoming link without creating an outgoing command link or mutating link `lastUsedAt`.
     */
    signIncomingReportRequest(input: {
        readonly linkId: string;
        readonly rawBody: Uint8Array;
        readonly nonce?: string;
        readonly maxBodyBytes?: number;
    }): {
        readonly signed: SignedPeerRequest;
        readonly link: StoredIncomingLink;
        readonly generation: number;
        readonly policyGeneration: number;
    } {
        const state = this.#requireHealthy();

        this.pruneExpiredLinks();

        const link = state.links.getIncoming(input.linkId, this.#now());

        if (link === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Incoming peer link not found.");
        }

        if (!link.ceiling.scopes.includes("list")) {
            throw new PeerProtocolError(
                "SCOPE_FORBIDDEN",
                403,
                "Peer link does not grant status visibility.",
            );
        }

        const signed = signPeerRequest({
            identity: state.identity,
            targetPeerId: link.peerId,
            linkId: link.linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/reports",
            query: "",
            rawBody: input.rawBody,
            clock: this.#clock,
            nonce: input.nonce,
            maxBodyBytes: input.maxBodyBytes ?? MAX_PEER_REPORT_BODY_BYTES,
        });

        return {
            signed,
            link,
            generation: this.#generation,
            policyGeneration: this.linkPolicyGeneration(link.linkId),
        };
    }

    /**
     * Verify A's signed acknowledgement for `POST /peer/v1/reports` on B against the pinned
     * incoming link key, failing closed on generation change, expiry, revoke, or key mismatch.
     */
    verifyIncomingReportResponse(input: {
        readonly linkId: string;
        readonly requestNonce: string;
        readonly status: number;
        readonly headers: PeerHeaderMap;
        readonly rawBody: Uint8Array;
        readonly maxBodyBytes?: number;
        readonly expectedServiceGeneration?: number;
        readonly expectedPolicyGeneration?: number;
    }): VerifiedPeerResponse {
        const state = this.#requireHealthy();

        if (
            input.expectedServiceGeneration !== undefined &&
            this.#generation !== input.expectedServiceGeneration
        ) {
            throw new PeerProtocolError(
                "GENERATION_MISMATCH",
                409,
                "Peers state changed while the report was in flight.",
            );
        }

        this.pruneExpiredLinks();

        const link = state.links.getIncoming(input.linkId, this.#now());

        if (link === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Incoming peer link not found.");
        }

        if (
            input.expectedPolicyGeneration !== undefined &&
            this.linkPolicyGeneration(link.linkId) !== input.expectedPolicyGeneration
        ) {
            throw new PeerProtocolError(
                "GENERATION_MISMATCH",
                409,
                "Incoming peer link policy changed while the report was in flight.",
            );
        }

        return verifyPeerResponse({
            expectedResponderPeerId: link.peerId,
            expectedResponderPublicKey: link.publicKey,
            expectedCallerPeerId: state.identity.id,
            expectedLinkId: link.linkId,
            expectedRequestNonce: input.requestNonce,
            method: "POST",
            path: "/peer/v1/reports",
            status: input.status,
            headers: input.headers,
            rawBody: input.rawBody,
            clock: this.#clock,
            maxBodyBytes: input.maxBodyBytes ?? MAX_PEER_REPORT_ACK_BYTES,
        });
    }

    /**
     * Verify an inbound `POST /peer/v1/reports` request on A against A's matching active,
     * non-expired outgoing link (mapping B's incoming link back to A's outgoing link without
     * granting normal incoming command authority, probing B, or extending outgoing `lastUsedAt`).
     */
    verifyOutgoingReportRequest(input: {
        readonly method: unknown;
        readonly path: unknown;
        readonly query?: unknown;
        readonly headers: PeerHeaderMap;
        readonly rawBody: Uint8Array;
        readonly maxBodyBytes?: number;
    }): {
        readonly verified: VerifiedPeerRequest;
        readonly link: StoredOutgoingLink;
        readonly generation: number;
        readonly policyGeneration: number;
    } {
        const state = this.#requireHealthy();

        this.pruneExpiredLinks();

        const now = state.replay.effectiveNow();

        try {
            const route = normalizePeerRoute(input.method, input.path, input.query ?? "");

            if (
                route.method !== "POST" ||
                route.path !== "/peer/v1/reports" ||
                route.query !== ""
            ) {
                throw new PeerProtocolError("INVALID_ROUTE", 400, "Invalid peer report route.");
            }

            const verified = verifyPeerRequest({
                method: route.method,
                path: route.path,
                query: route.query,
                headers: input.headers,
                rawBody: input.rawBody,
                expectedTargetPeerId: state.identity.id,
                resolveLink: (linkId) => {
                    const link = state.links.getOutgoing(linkId, now);

                    return link === undefined
                        ? undefined
                        : {
                              callerPeerId: link.peerId,
                              callerPublicKey: link.publicKey,
                              allowAgents: false,
                          };
                },
                replayCache: state.replay,
                maxBodyBytes: input.maxBodyBytes ?? MAX_PEER_REPORT_BODY_BYTES,
                allowAgentRole: false,
            });
            const link = state.links.getOutgoing(verified.linkId, now);

            if (link === undefined) {
                throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
            }

            return {
                verified,
                link,
                generation: this.#generation,
                policyGeneration: this.linkPolicyGeneration(link.linkId),
            };
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Peer storage fault during report verification.");
            } else {
                const linkId = safeHeaderLinkId(input.headers);

                try {
                    state.audit.record({
                        event: "reports.refused",
                        op: "peer.reports.deliver",
                        direction: "outgoing",
                        ...(linkId === undefined ? {} : { linkId }),
                        method: "POST",
                        code: error instanceof PeerProtocolError ? error.code : "INVALID_INPUT",
                    });
                } catch {
                    this.#latchFault("Failed to record peer report refusal audit entry.");
                }
            }

            throw error;
        }
    }

    /** Sign A's constrained acknowledgement (or post-auth error) for `POST /peer/v1/reports`. */
    signOutgoingReportResponse(input: {
        readonly callerPeerId: PeerId;
        readonly linkId: string;
        readonly requestNonce: string;
        readonly status: number;
        readonly rawBody?: Uint8Array;
        readonly maxBodyBytes?: number;
    }): SignedPeerResponse {
        const state = this.#requireActiveAllowFault();

        return signPeerResponse({
            identity: state.identity,
            callerPeerId: input.callerPeerId,
            linkId: input.linkId,
            requestNonce: input.requestNonce,
            method: "POST",
            path: "/peer/v1/reports",
            status: input.status,
            rawBody: input.rawBody,
            clock: this.#clock,
            maxBodyBytes: input.maxBodyBytes ?? MAX_PEER_REPORT_ACK_BYTES,
        });
    }

    /** Record a bounded/redacted report lifecycle audit entry when Peers is enabled and healthy. */
    recordReportAudit(input: {
        readonly event:
            "reports.config_updated" | "reports.delivered" | "reports.received" | "reports.refused";
        readonly direction: "incoming" | "outgoing";
        readonly linkId?: string;
        readonly peerId?: PeerId;
        readonly peerName?: string;
        readonly code?: PeerProtocolErrorCode;
        readonly reason?: string;
    }): void {
        if (this.#active === null || this.#storageFault !== null) {
            return;
        }

        try {
            this.#active.audit.record({
                event: input.event,
                op: "peer.reports.deliver",
                direction: input.direction,
                ...(input.linkId === undefined ? {} : { linkId: input.linkId }),
                ...(input.peerId === undefined ? {} : { peerId: input.peerId }),
                ...(input.peerName === undefined ? {} : { peerName: input.peerName }),
                ...(input.code === undefined ? {} : { code: input.code }),
                ...(input.reason === undefined ? {} : { reason: input.reason }),
            });
        } catch {
            this.#latchFault("Failed to record peer report audit entry.");
        }
    }

    /** Read recent audit records read-only without creating any files on disk. */
    readAudit(limit?: number): readonly PeerAuditRecord[] {
        const audit =
            this.#active?.audit ??
            new PeerAuditLog({
                dataDir: this.#dataDir,
                clock: this.#clock,
                hiddenValues: this.#hiddenValues,
                maxFileBytes: this.#auditMaxBytes,
            });

        return audit.readRecent(limit);
    }

    #revokeOutgoingInternal(linkId: string): StoredOutgoingLink | undefined {
        const state = this.#requireActiveAllowFault();

        this.#cancelLinkWork(linkId, "link_revoked");
        this.#policyGeneration += 1;
        this.#bumpLinkPolicyGeneration(linkId);
        this.#probedEndpoints.delete(linkId);

        let removed: StoredOutgoingLink | undefined;

        try {
            removed = state.links.revokeOutgoing(linkId);
        } catch (error) {
            if (isStorageFailure(error)) {
                this.#latchFault("Failed to persist outgoing peer link revocation.");
            }

            throw error;
        }

        if (removed !== undefined) {
            this.#rescheduleIdleExpiry();
            this.#auditOrFault(state, {
                event: "link.revoked",
                direction: "outgoing",
                linkId: removed.linkId,
                peerId: removed.peerId,
                peerName: removed.peerName,
            });
            this.#emitLifecycle({
                kind: "outgoing.revoked",
                linkId: removed.linkId,
                peerId: removed.peerId,
                generation: this.#generation,
                policyGeneration: this.#policyGeneration,
            });
        }

        return removed;
    }

    #auditOrFault(state: ActiveState, entry: Parameters<PeerAuditLog["record"]>[0]): void {
        try {
            state.audit.record(entry);
        } catch (error) {
            this.#latchFault("Failed to write peer audit log.");

            throw error;
        }
    }

    #now(): number {
        return assertSafeNonNegativeInt(this.#clock.now(), "Timestamp");
    }

    #requireActiveAllowFault(): ActiveState {
        if (this.#active === null) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        return this.#active;
    }

    #requireHealthy(): ActiveState {
        const state = this.#requireActiveAllowFault();

        if (this.#storageFault !== null) {
            throw new PeerProtocolError("STORAGE_DAMAGED", 503, this.#storageFault);
        }

        return state;
    }

    #latchFault(message: string): void {
        this.#clearIdleExpiryTimer();

        if (this.#storageFault === null) {
            this.#storageFault = message;
        }

        this.#generation += 1;
        this.#policyGeneration += 1;
        this.#probedEndpoints.clear();
        this.#selfProbes.clear();
        this.#cancelPendingWork("storage_fault");
        this.#cancelAllLinkWork("storage_fault");
        this.#emitLifecycle({
            kind: "service.faulted",
            generation: this.#generation,
            policyGeneration: this.#policyGeneration,
            message,
        });
    }

    #bumpLinkPolicyGeneration(linkId: string): void {
        this.#linkPolicyGenerations.set(linkId, (this.#linkPolicyGenerations.get(linkId) ?? 0) + 1);
    }

    #clearIdleExpiryTimer(): void {
        if (this.#idleExpiryTimer !== undefined) {
            const handle = this.#idleExpiryTimer;

            this.#idleExpiryTimer = undefined;
            this.#timers.clearTimeout(handle);
        }
    }

    #rescheduleIdleExpiry(): void {
        this.#clearIdleExpiryTimer();

        if (this.#active === null || this.#storageFault !== null) {
            return;
        }

        const nextAt = this.#active.links.nextExpiryAt();

        if (nextAt === undefined) {
            return;
        }

        const remaining = Math.max(0, nextAt - this.#now());
        const delay = Math.min(remaining, MAX_TIMER_DELAY_MS);

        this.#idleExpiryTimer = this.#timers.setTimeout(() => {
            this.#idleExpiryTimer = undefined;

            if (this.#active === null || this.#storageFault !== null) {
                return;
            }

            try {
                this.#pruneExpiredInternal(true);
            } catch {
                // Storage faults already latch fail-closed inside `#pruneExpiredInternal`.
            }
        }, delay);
    }

    #emitLifecycle(event: PeerLifecycleEvent): void {
        if (this.#onLifecycleEvent === undefined) {
            return;
        }

        try {
            this.#onLifecycleEvent(event);
        } catch {
            // Observer failures must never leave PeerService's trust state inconsistent.
        }
    }

    #teardown(state: ActiveState): void {
        this.#active = null;
        this.#storageFault = null;
        this.#probedEndpoints.clear();
        state.pairing.clearAllVolatileState();
        state.replay.close();
    }

    #toOutgoingView(link: StoredOutgoingLink): OutgoingLinkView {
        const probed = this.#probedEndpoints.get(link.linkId);
        const endpointProbed =
            link.confirmation === "confirmed" &&
            probed !== undefined &&
            probed.endpointGeneration === link.endpointGeneration &&
            probed.endpoint === link.endpoint;
        let tlsTerminatingTunnel: string | null = null;

        try {
            const parsed = new URL(link.endpoint);

            tlsTerminatingTunnel = detectTlsTerminatingTunnel(parsed.hostname) ?? null;
        } catch {
            // Validated links always parse cleanly; fail safe to null.
        }

        return Object.freeze({
            ...link,
            endpointProbed,
            endpointProbedAt: endpointProbed ? probed.probedAt : null,
            tlsTerminatingTunnel,
        });
    }

    #cancelPendingWork(reason: string): void {
        if (this.#pendingWork.size === 0) {
            return;
        }

        const pending = [...this.#pendingWork];

        this.#pendingWork.clear();

        for (const controller of pending) {
            if (!controller.signal.aborted) {
                controller.abort(reason);
            }
        }
    }

    #cancelLinkWork(linkId: string, reason: string): void {
        const set = this.#linkWork.get(linkId);

        if (set === undefined) {
            return;
        }

        this.#linkWork.delete(linkId);

        for (const controller of set) {
            if (!controller.signal.aborted) {
                controller.abort(reason);
            }
        }
    }

    #cancelAllLinkWork(reason: string): void {
        for (const linkId of [...this.#linkWork.keys()]) {
            this.#cancelLinkWork(linkId, reason);
        }
    }
}
