/**
 * Allow-listed, owner-operated outbound peer client for home server A (M3 slices 2b.2 and 3c,
 * §C–§E, §G, §H, rules 34–45, 47, 49, 50, and 52).
 *
 * Hardcoded P1 operations only (no free URL/path/header/verb/body relay, no agents):
 * 1. `pair`: parse pairing string (secret stays volatile & zeroed in `finally`), fetch untrusted
 *    `GET /peer/v1/descriptor`, pin B's public key to the pasted fingerprint BEFORE posting any
 *    proof, send `POST /peer/v1/pair`, verify reciprocal HMAC + Ed25519 signature, revalidate
 *    service generation, persist outgoing link (`confirmation: "awaiting_peer_owner"`), and seed
 *    the partitioned capability cache.
 * 2. `probe`: send signed empty `POST /peer/v1/probe` as `"person"`, verify B's signed response
 *    and strict schema, revalidate `(serviceGeneration, linkId, endpointGeneration)`, and record
 *    probe verification + B-owner confirmation. Distinguishes pending B-owner confirmation from
 *    outages, revocations, and unverified responses without auto-deleting pending links.
 * 3. `unlink`: durably delete A's local outgoing link FIRST (cancelling live work & purging
 *    partitioned caches), then make a best-effort signed empty `POST /peer/v1/unlink` call and
 *    verify B's signed reply, returning honest distinct results.
 * 4. Owner-only human P1 relay (`linkStatus`, `listLinkStatuses`, `listSessions`, `listAllSessions`,
 *    `listSessionEntries`, `pollEvents`, `listFolders`, `listModels`, `startSession`, `sendMessage`,
 *    `stopSession`, `archiveSession`):
 *    - Enforces confirmed + probed endpoint before ANY signed content or discovery request.
 *    - Enforces BOTH pinned B-advertised capabilities (including `peer.fence.v1`) AND current link
 *      ceiling grants; caches are partitioned by `(localPeerId, serviceGeneration, linkId, peerId,
 *      endpointGeneration, endpoint)` and never widened by advertisements.
 *    - Validates and redacts every request and reply DTO fail-closed even for a signed malicious B.
 *    - Isolates links, bounds per-link/global concurrency (with separate poller slots), cancels
 *      in-flight waits on unlink/endpoint-change/disable/fault/close/disconnect, applies exponential
 *      backoff on protocol defects, and never blind-retries or duplicates mutations.
 */
import type { HiddenValues } from "../hidden.ts";
import { hashPeerMutationIntent, validatePositiveSessionId } from "./admission-codec.ts";
import type { PeerAuditOp } from "./audit.ts";
import {
    type P1PeerScope,
    parseUntrustedDescriptor,
    PEER_CAPABILITY_AGENT_READ_V1,
    PEER_CAPABILITY_AGENT_SESSIONS_V1,
    PEER_CAPABILITY_EVENTS_V1,
    PEER_CAPABILITY_FENCE_V1,
    PEER_CAPABILITY_READ_V1,
    PEER_CAPABILITY_SESSIONS_V1,
    PEER_CAPABILITY_SPEND_V1,
    type PeerCeiling,
    pinPeerDescriptor,
} from "./descriptor.ts";
import { normalizePeerEndpoint, type PeerHeaderMap, type PeerHttpMethod } from "./endpoint.ts";
import type { PeerFolderDescriptor } from "./fence.ts";
import { type PeerFingerprint, type PeerId, peerIdsEqual } from "./identity.ts";
import {
    assertAllowedKeys,
    type Clock,
    isPlainRecord,
    MAX_DESCRIPTOR_BYTES,
    MAX_PAIR_RESPONSE_BYTES,
    MAX_PEER_DISCOVERY_RESPONSE_BYTES,
    MAX_PEER_EVENT_POLL_WAIT_MS,
    MAX_PEER_MUTATION_RESPONSE_BYTES,
    MAX_PEER_RELAY_CACHE_ENTRIES,
    MAX_PEER_SPEND_RESPONSE_BYTES,
    MAX_PROBE_RESPONSE_BYTES,
    MAX_RELAY_IN_FLIGHT_GLOBAL,
    MAX_RELAY_IN_FLIGHT_PER_LINK,
    MAX_RELAY_POLLERS_GLOBAL,
    MAX_RELAY_POLLERS_PER_LINK,
    MAX_RESPONSE_BYTES,
    MAX_UNLINK_RESPONSE_BYTES,
    parseBoundedJson,
    PEER_ACTION_TIMEOUT_MS,
    PEER_CAPABILITY_CACHE_TTL_MS,
    PEER_DEFECT_BACKOFF_BASE_MS,
    PEER_DEFECT_BACKOFF_MAX_MS,
    PEER_DISCOVERY_CACHE_TTL_MS,
    PEER_LIST_TIMEOUT_MS,
    PEER_MAX_TIMEOUT_MS,
    PEER_PROBE_TIMEOUT_MS,
    PEER_SPEND_CACHE_TTL_MS,
    PeerProtocolError,
    type PeerProtocolErrorCode,
    SYSTEM_CLOCK,
} from "./limits.ts";
import {
    formatTlsTunnelWarning,
    type OutgoingLinkConfirmation,
    type StoredOutgoingLink,
} from "./links.ts";
import { parsePairingString } from "./pairing.ts";
import type { PeerModelDescriptor, PeerStateEvent, PeerTranscriptEntry } from "./projection.ts";
import {
    buildCanonicalEntriesQuery,
    buildCanonicalEventsQuery,
    buildPeerOpenOnMachine,
    computePeerEffectiveActions,
    enrichRelayedSessionSummary,
    mapRemoteErrorResponse,
    parseVerifiedArchiveReply,
    parseVerifiedEntriesReply,
    parseVerifiedEventsReply,
    parseVerifiedFoldersReply,
    parseVerifiedMessageReply,
    parseVerifiedModelsReply,
    parseVerifiedSessionsListReply,
    parseVerifiedSpendReply,
    parseVerifiedStartReply,
    parseVerifiedStopReply,
    type PeerEffectiveActions,
    type PeerMutationOutcomeStatus,
    type PeerObservedSpend,
    type PeerOpenOnMachine,
    type RelayedPeerSessionSummary,
    validateRelayArchiveInput,
    validateRelayMessageInput,
    validateRelayStartInput,
    validateRelayStopInput,
} from "./relay-codec.ts";
import type { OutgoingLinkView, PeerService } from "./service.ts";
import {
    type PeerTransport,
    type PeerTransportRequest,
    type PeerTransportResponse,
    type PeerWireOperation,
    validateTransportRequest,
    validateTransportResponseBounds,
} from "./transport.ts";
import { type PeerCallerRole, PEER_RESPONSE_HEADER, verifyPeerResponse } from "./wire.ts";

const PROBE_RESPONSE_KEYS = new Set(["ok", "peerId"]);
const UNLINK_RESPONSE_KEYS = new Set(["ok", "unlinked"]);

export interface PeerRelayLimits {
    readonly maxInFlightPerLink?: number;
    readonly maxInFlightGlobal?: number;
    readonly maxPollersPerLink?: number;
    readonly maxPollersGlobal?: number;
    readonly capabilityCacheTtlMs?: number;
    readonly discoveryCacheTtlMs?: number;
    readonly defectBackoffBaseMs?: number;
    readonly defectBackoffMaxMs?: number;
    readonly maxResponseBytes?: number;
}

export interface PeerClientOptions {
    readonly getService: () => PeerService | undefined;
    readonly transport: PeerTransport;
    readonly clock?: Clock;
    readonly hiddenValues?: Pick<HiddenValues, "replace">;
    readonly actionTimeoutMs?: number;
    readonly probeTimeoutMs?: number;
    readonly listTimeoutMs?: number;
    readonly relayLimits?: PeerRelayLimits;
}

export interface PeerClientCallOptions {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
}

export interface PairWithPeerInput extends PeerClientCallOptions {
    readonly pairingString: unknown;
    readonly allowTlsTerminatingTunnel?: boolean;
    readonly agentsEnabled?: boolean;
}

export interface OutboundPairResult {
    readonly link: OutgoingLinkView;
    readonly confirmation: "awaiting_peer_owner";
    readonly capabilities: readonly string[];
}

export type OutboundProbeResult =
    | {
          readonly ok: true;
          readonly outcome: "verified";
          readonly link: OutgoingLinkView;
          readonly peerId: PeerId;
          readonly probedAt: number;
          readonly endpointGeneration: number;
      }
    | {
          readonly ok: false;
          readonly outcome: "awaiting_peer_confirmation";
          readonly link: OutgoingLinkView;
          readonly endpointGeneration: number;
          readonly message: string;
      }
    | {
          readonly ok: false;
          readonly outcome: "rejected";
          readonly link: OutgoingLinkView;
          readonly endpointGeneration: number;
          readonly status: number;
          readonly signed: boolean;
          readonly code: PeerProtocolErrorCode;
          readonly message: string;
      }
    | {
          readonly ok: false;
          readonly outcome: "unreachable";
          readonly link: OutgoingLinkView;
          readonly endpointGeneration: number;
          readonly code: PeerProtocolErrorCode;
          readonly message: string;
      }
    | {
          readonly ok: false;
          readonly outcome: "unverified_response";
          readonly link: OutgoingLinkView;
          readonly endpointGeneration: number;
          readonly code: PeerProtocolErrorCode;
          readonly message: string;
      };

export interface OutboundUnlinkResult {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly localRemoved: true;
    readonly remoteUnlink:
        | {
              readonly status: "confirmed";
              readonly unlinked: boolean;
          }
        | {
              readonly status: "unconfirmed";
              readonly reason: "unreachable" | "rejected" | "unverified_response" | "aborted";
              readonly code: PeerProtocolErrorCode;
              readonly message: string;
          };
}

export type PeerLinkRelayState =
    "awaiting_peer_owner" | "probe_required" | "ready" | "offline" | "rejected" | "degraded";

export interface PeerLinkStatusError {
    readonly code: PeerProtocolErrorCode;
    readonly message: string;
    readonly at: number;
    readonly remoteStatus?: number;
}

export interface PeerLinkStatusSnapshot {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly fingerprint: PeerFingerprint;
    readonly endpointGeneration: number;
    readonly confirmation: OutgoingLinkConfirmation;
    readonly endpointProbed: boolean;
    readonly endpointProbedAt: number | null;
    readonly tlsTerminatingTunnel: string | null;
    readonly tunnelWarning: string | null;
    readonly state: PeerLinkRelayState;
    readonly ceiling: PeerCeiling;
    readonly agentsEnabled: boolean;
    readonly capabilities: readonly string[] | null;
    readonly actions: PeerEffectiveActions;
    readonly openOnMachine: PeerOpenOnMachine;
    readonly pairedAt: number;
    readonly lastUsedAt: number;
    readonly lastReachableAt: number | null;
    readonly backoffUntil: number | null;
    readonly lastError: PeerLinkStatusError | null;
    readonly observedSpend: PeerObservedSpend | null;
    readonly observedSpendFetchedAt: number | null;
}

export interface RelayedPeerSessionsResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly status: PeerLinkStatusSnapshot;
    readonly sessions: readonly RelayedPeerSessionSummary[];
    readonly truncated: boolean;
    readonly fetchedAt: number;
}

export interface PeerSessionsGroupResult {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly status: PeerLinkStatusSnapshot;
    readonly ok: boolean;
    readonly sessions: readonly RelayedPeerSessionSummary[];
    readonly truncated: boolean;
    readonly error: {
        readonly code: PeerProtocolErrorCode;
        readonly message: string;
        readonly retryAfterMs?: number;
    } | null;
}

export interface RelayedAllPeerSessionsResponse {
    readonly peers: readonly PeerSessionsGroupResult[];
    readonly fetchedAt: number;
}

export interface RelayedPeerEntriesResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly sessionId: number;
    readonly entries: readonly PeerTranscriptEntry[];
    readonly nextAfter: number;
    readonly hasMore: boolean;
    readonly openOnMachine: PeerOpenOnMachine;
    readonly actions: {
        readonly canMessage: boolean;
        readonly canStop: boolean;
        readonly canArchive: boolean;
    };
}

export interface RelayedPeerEventsResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly events: readonly PeerStateEvent[];
    readonly nextCursor: string;
    readonly hasMore: boolean;
    readonly reset: boolean;
}

export interface RelayedPeerFoldersResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly folders: readonly PeerFolderDescriptor[];
    readonly cached: boolean;
    readonly fetchedAt: number;
}

export interface RelayedPeerModelsResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly models: readonly PeerModelDescriptor[];
    readonly cached: boolean;
    readonly fetchedAt: number;
}

export interface RelayedPeerSpendResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly spend: PeerObservedSpend;
    readonly cached: boolean;
    readonly fetchedAt: number;
}

export interface RelayedPeerStartResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly op: "start";
    readonly sessionId: number;
    readonly submissionId?: string;
    readonly status: PeerMutationOutcomeStatus;
    readonly operationKey: string;
    readonly openOnMachine: PeerOpenOnMachine;
}

export interface RelayedPeerMessageResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly op: "message";
    readonly sessionId: number;
    readonly submissionId: string;
    readonly status: PeerMutationOutcomeStatus;
    readonly operationKey: string;
}

export interface RelayedPeerStopResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly op: "stop";
    readonly sessionId: number;
    readonly stopped: boolean;
    readonly withdrawn: number;
    readonly status: PeerMutationOutcomeStatus;
    readonly operationKey: string;
}

export interface RelayedPeerArchiveResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly op: "archive";
    readonly sessionId: number;
    readonly archived: boolean;
    readonly repeating: number;
    readonly status: PeerMutationOutcomeStatus;
    readonly operationKey: string;
}

interface PartitionedLinkState {
    readonly localPeerId: PeerId;
    readonly serviceGeneration: number;
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly endpointGeneration: number;
    readonly endpoint: string;
    capabilities?: { readonly list: readonly string[]; readonly fetchedAt: number };
    folders?: { readonly list: readonly PeerFolderDescriptor[]; readonly fetchedAt: number };
    models?: { readonly list: readonly PeerModelDescriptor[]; readonly fetchedAt: number };
    observedSpend?: { readonly spend: PeerObservedSpend; readonly fetchedAt: number };
    lastReachableAt: number | null;
    health: "ready" | "offline" | "rejected" | "degraded";
    defectCount: number;
    backoffUntil: number | null;
    lastError: PeerLinkStatusError | null;
}

function combineSignals(
    primary: AbortSignal,
    secondary?: AbortSignal,
): { readonly signal: AbortSignal; dispose(): void } {
    if (secondary === undefined) {
        return { signal: primary, dispose: () => {} };
    }

    const controller = new AbortController();

    const abortFromPrimary = (): void => {
        if (!controller.signal.aborted) {
            controller.abort(primary.reason);
        }
    };

    const abortFromSecondary = (): void => {
        if (!controller.signal.aborted) {
            controller.abort(secondary.reason);
        }
    };

    if (primary.aborted) {
        abortFromPrimary();
    } else if (secondary.aborted) {
        abortFromSecondary();
    } else {
        primary.addEventListener("abort", abortFromPrimary, { once: true });
        secondary.addEventListener("abort", abortFromSecondary, { once: true });
    }

    return {
        signal: controller.signal,
        dispose: () => {
            primary.removeEventListener("abort", abortFromPrimary);
            secondary.removeEventListener("abort", abortFromSecondary);
        },
    };
}

function hasPeerSignatureHeader(headers: PeerHeaderMap): boolean {
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === PEER_RESPONSE_HEADER.signature && value !== undefined) {
            return true;
        }
    }

    return false;
}

function protocolCodeOf(
    error: unknown,
    fallback: PeerProtocolErrorCode = "TRANSPORT_ERROR",
): PeerProtocolErrorCode {
    return error instanceof PeerProtocolError ? error.code : fallback;
}

function isLifecycleError(error: unknown): boolean {
    return (
        error instanceof PeerProtocolError &&
        (error.code === "GENERATION_MISMATCH" ||
            error.code === "LINK_NOT_FOUND" ||
            error.code === "PEERS_DISABLED" ||
            error.code === "STORAGE_DAMAGED")
    );
}

function isDefectCode(code: PeerProtocolErrorCode): boolean {
    return (
        code === "UNVERIFIED_RESPONSE" ||
        code === "PEER_ID_MISMATCH" ||
        code === "FINGERPRINT_MISMATCH" ||
        code === "RESPONSE_MISMATCH" ||
        code === "SIZE_LIMIT" ||
        code === "REDIRECT_FORBIDDEN" ||
        code === "CREDENTIALS_FORBIDDEN"
    );
}

function mapPairRejection(status: number): PeerProtocolError {
    if (status === 401) {
        return new PeerProtocolError(
            "REMOTE_REJECTED",
            401,
            "Remote peer rejected the pairing proof or offer.",
        );
    }

    if (status === 429) {
        return new PeerProtocolError(
            "REMOTE_REJECTED",
            429,
            "Remote peer rate-limited the pairing request.",
        );
    }

    if (status === 404) {
        return new PeerProtocolError(
            "REMOTE_REJECTED",
            502,
            "Remote peer has Peers disabled or does not support pairing.",
        );
    }

    return new PeerProtocolError("REMOTE_REJECTED", 502, "Remote peer rejected pairing.");
}

function parseVerifiedProbeBody(rawBody: Uint8Array, expectedPeerId: PeerId): PeerId {
    const parsed = parseBoundedJson(rawBody, MAX_PROBE_RESPONSE_BYTES, "Peer probe response");

    if (!isPlainRecord(parsed)) {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Peer probe response must be a JSON object.",
        );
    }

    assertAllowedKeys(parsed, PROBE_RESPONSE_KEYS, "Peer probe response");

    if (parsed.ok !== true || typeof parsed.peerId !== "string") {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Peer probe response payload is invalid.",
        );
    }

    if (!peerIdsEqual(parsed.peerId, expectedPeerId)) {
        throw new PeerProtocolError(
            "PEER_ID_MISMATCH",
            502,
            "Peer probe response peerId does not match the pinned link.",
        );
    }

    return expectedPeerId;
}

function parseVerifiedUnlinkBody(rawBody: Uint8Array): boolean {
    const parsed = parseBoundedJson(rawBody, MAX_UNLINK_RESPONSE_BYTES, "Peer unlink response");

    if (!isPlainRecord(parsed)) {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Peer unlink response must be a JSON object.",
        );
    }

    assertAllowedKeys(parsed, UNLINK_RESPONSE_KEYS, "Peer unlink response");

    if (parsed.ok !== true || typeof parsed.unlinked !== "boolean") {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Peer unlink response payload is invalid.",
        );
    }

    return parsed.unlinked;
}

function makePartitionKey(
    localPeerId: PeerId,
    serviceGeneration: number,
    link: Pick<StoredOutgoingLink, "linkId" | "peerId" | "endpointGeneration" | "endpoint">,
): string {
    return `${localPeerId}:${serviceGeneration}:${link.linkId}:${link.peerId}:${link.endpointGeneration}:${link.endpoint}`;
}

export class PeerClient {
    readonly #getService: () => PeerService | undefined;
    readonly #transport: PeerTransport;
    readonly #clock: Clock;
    readonly #hiddenValues: Pick<HiddenValues, "replace"> | undefined;
    readonly #actionTimeoutMs: number;
    readonly #probeTimeoutMs: number;
    readonly #listTimeoutMs: number;
    readonly #maxInFlightPerLink: number;
    readonly #maxInFlightGlobal: number;
    readonly #maxPollersPerLink: number;
    readonly #maxPollersGlobal: number;
    readonly #capabilityCacheTtlMs: number;
    readonly #discoveryCacheTtlMs: number;
    readonly #defectBackoffBaseMs: number;
    readonly #defectBackoffMaxMs: number;
    readonly #maxResponseBytes: number;
    readonly #partitions = new Map<string, PartitionedLinkState>();
    readonly #inFlightByLink = new Map<string, number>();
    readonly #pollersByLink = new Map<string, number>();
    readonly #inFlightMutations = new Map<string, string>();
    #inFlightGlobal = 0;
    #pollersGlobal = 0;

    constructor(options: PeerClientOptions) {
        this.#getService = options.getService;
        this.#transport = options.transport;
        this.#clock = options.clock ?? SYSTEM_CLOCK;
        this.#hiddenValues = options.hiddenValues;
        this.#actionTimeoutMs = options.actionTimeoutMs ?? PEER_ACTION_TIMEOUT_MS;
        this.#probeTimeoutMs = options.probeTimeoutMs ?? PEER_PROBE_TIMEOUT_MS;
        this.#listTimeoutMs =
            options.listTimeoutMs ?? options.probeTimeoutMs ?? PEER_LIST_TIMEOUT_MS;
        const limits = options.relayLimits ?? {};

        this.#maxInFlightPerLink = Math.max(
            1,
            limits.maxInFlightPerLink ?? MAX_RELAY_IN_FLIGHT_PER_LINK,
        );
        this.#maxInFlightGlobal = Math.max(
            1,
            limits.maxInFlightGlobal ?? MAX_RELAY_IN_FLIGHT_GLOBAL,
        );
        this.#maxPollersPerLink = Math.max(
            1,
            limits.maxPollersPerLink ?? MAX_RELAY_POLLERS_PER_LINK,
        );
        this.#maxPollersGlobal = Math.max(1, limits.maxPollersGlobal ?? MAX_RELAY_POLLERS_GLOBAL);
        this.#capabilityCacheTtlMs = Math.max(
            1,
            limits.capabilityCacheTtlMs ?? PEER_CAPABILITY_CACHE_TTL_MS,
        );
        this.#discoveryCacheTtlMs = Math.max(
            1,
            limits.discoveryCacheTtlMs ?? PEER_DISCOVERY_CACHE_TTL_MS,
        );
        this.#defectBackoffBaseMs = Math.max(
            1,
            limits.defectBackoffBaseMs ?? PEER_DEFECT_BACKOFF_BASE_MS,
        );
        this.#defectBackoffMaxMs = Math.max(
            this.#defectBackoffBaseMs,
            limits.defectBackoffMaxMs ?? PEER_DEFECT_BACKOFF_MAX_MS,
        );
        this.#maxResponseBytes = Math.min(
            Math.max(1024, limits.maxResponseBytes ?? MAX_RESPONSE_BYTES),
            MAX_RESPONSE_BYTES,
        );
    }

    /** Wipe all volatile partitioned caches and runtime peer statuses (called on disable/close). */
    clearCaches(): void {
        this.#partitions.clear();
    }

    /**
     * Pair home server A with peer server B from an owner-pasted pairing string:
     * 1. Parse pairing string (secret stays in private memory and is always zeroed).
     * 2. Fetch untrusted `GET /peer/v1/descriptor` and pin B's public key to the pasted
     *    fingerprint BEFORE posting any proof.
     * 3. Send signed + HMAC-authenticated `POST /peer/v1/pair` and verify B's reciprocal reply.
     * 4. Revalidate service generation, save local outgoing link (`awaiting_peer_owner`), and
     *    seed the partitioned capability cache.
     */
    async pair(input: PairWithPeerInput): Promise<OutboundPairResult> {
        const service = this.#requireHealthyService();
        const serviceGeneration = service.generation;
        const localPeerId = service.publicIdentity().id;
        const allowTunnel = input.allowTlsTerminatingTunnel === true;
        let parsedPairing: ReturnType<typeof parsePairingString>;

        try {
            parsedPairing = parsePairingString(input.pairingString, {
                allowLoopbackHttp: service.allowLoopbackHttp,
                allowTlsTerminatingTunnel: allowTunnel,
            });
        } catch (error) {
            service.recordOutgoingAudit({
                event: "pairing.failed",
                op: "peer.pair",
                method: "POST",
                code: protocolCodeOf(error, "INVALID_INPUT"),
            });

            throw error;
        }

        const work = service.registerPendingWork();
        const combined = combineSignals(work.signal, input.signal);
        const timeoutMs = input.timeoutMs ?? this.#actionTimeoutMs;
        let stage: "peer.descriptor" | "peer.pair" = "peer.descriptor";

        try {
            // Step 1: Fetch untrusted descriptor and pin to pasted fingerprint BEFORE posting proof.
            const descRes = await this.#sendBounded(service, {
                operation: "descriptor",
                endpoint: parsedPairing.endpoint,
                method: "GET",
                path: "/peer/v1/descriptor",
                headers: {},
                rawBody: new Uint8Array(0),
                maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                timeoutMs,
                signal: combined.signal,
            });

            this.#assertServiceGeneration(service, serviceGeneration, work.signal);

            if (descRes.status !== 200) {
                throw new PeerProtocolError(
                    "REMOTE_REJECTED",
                    502,
                    "Remote peer refused descriptor request.",
                );
            }

            const untrusted = parseUntrustedDescriptor(descRes.rawBody);
            const pinnedB = pinPeerDescriptor(untrusted, parsedPairing.fingerprint, this.#clock);

            this.#assertServiceGeneration(service, serviceGeneration, work.signal);

            // Step 2: Build proof only AFTER fingerprint pin succeeded, then immediately drop pairing copy.
            stage = "peer.pair";

            const { rawBody, exchange } = service.beginOutgoingPairing({
                parsedPairing,
                pinnedDescriptorB: pinnedB,
            });

            parsedPairing.dispose();

            try {
                const pairRes = await this.#sendBounded(service, {
                    operation: "pair",
                    endpoint: parsedPairing.endpoint,
                    method: "POST",
                    path: "/peer/v1/pair",
                    headers: { "content-type": "application/json" },
                    rawBody,
                    maxResponseBytes: MAX_PAIR_RESPONSE_BYTES,
                    timeoutMs,
                    signal: combined.signal,
                });

                this.#assertServiceGeneration(service, serviceGeneration, work.signal);

                if (pairRes.status !== 200) {
                    throw mapPairRejection(pairRes.status);
                }

                const verified = exchange.verifyResponse(pairRes.rawBody, {
                    headers: pairRes.headers,
                    clock: this.#clock,
                });

                // Revalidate generation BEFORE persisting so disable/restart while pending cannot save trust.
                this.#assertServiceGeneration(service, serviceGeneration, work.signal);

                const saved = service.saveOutgoingLink(verified, {
                    allowTlsTerminatingTunnel: allowTunnel,
                    ...(input.agentsEnabled === undefined
                        ? {}
                        : { agentsEnabled: input.agentsEnabled }),
                });
                const view = service.outgoingLinkView(saved.linkId);

                if (view === undefined) {
                    throw new PeerProtocolError(
                        "LINK_NOT_FOUND",
                        404,
                        "Outgoing peer link disappeared after saving.",
                    );
                }

                // Seed the strictly partitioned capability cache from the pinned descriptor.
                const part = this.#getOrCreatePartition(localPeerId, serviceGeneration, saved);

                part.capabilities = {
                    list: pinnedB.capabilities,
                    fetchedAt: this.#clock.now(),
                };

                return Object.freeze({
                    link: view,
                    confirmation: "awaiting_peer_owner",
                    capabilities: pinnedB.capabilities,
                });
            } finally {
                exchange.dispose();
            }
        } catch (error) {
            if (
                this.#getService() === service &&
                service.generation === serviceGeneration &&
                !service.storageFaulted
            ) {
                service.recordOutgoingAudit({
                    event: "pairing.failed",
                    op: stage,
                    method: stage === "peer.descriptor" ? "GET" : "POST",
                    code: protocolCodeOf(error, "TRANSPORT_ERROR"),
                });
            }

            throw error;
        } finally {
            parsedPairing.dispose();
            combined.dispose();
            work.release();
        }
    }

    /**
     * Send an empty signed `POST /peer/v1/probe` on A to verify reachability, remote key identity,
     * and B-owner confirmation before sending any future content to a new, changed, or post-restart
     * address. Never auto-deletes a pending link on initial refusal.
     */
    async probe(linkId: string, options: PeerClientCallOptions = {}): Promise<OutboundProbeResult> {
        const service = this.#requireHealthyService();
        const serviceGeneration = service.generation;
        const localPeerId = service.publicIdentity().id;
        const { signed, link } = service.signOutgoingRequest({
            linkId,
            role: "person",
            method: "POST",
            path: "/peer/v1/probe",
            rawBody: new Uint8Array(0),
        });
        const expectedEndpointGeneration = link.endpointGeneration;
        const expectedEndpoint = link.endpoint;
        const endpoint = normalizePeerEndpoint(link.endpoint, {
            allowLoopbackHttp: service.allowLoopbackHttp,
            allowTlsTerminatingTunnel: link.allowTlsTerminatingTunnel,
        });
        const work = service.registerLinkWork(link.linkId);
        const combined = combineSignals(work.signal, options.signal);
        const timeoutMs = options.timeoutMs ?? this.#probeTimeoutMs;

        const revalidateCurrentLink = (): OutgoingLinkView => {
            this.#assertServiceGeneration(service, serviceGeneration);

            const current = service.outgoingLinkView(link.linkId);

            if (current === undefined) {
                throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
            }

            if (
                current.endpointGeneration !== expectedEndpointGeneration ||
                current.endpoint !== expectedEndpoint
            ) {
                throw new PeerProtocolError(
                    "GENERATION_MISMATCH",
                    409,
                    "Outgoing peer endpoint changed while the probe was in flight.",
                );
            }

            if (work.signal.aborted) {
                throw new PeerProtocolError(
                    "GENERATION_MISMATCH",
                    409,
                    "Peer operation was cancelled due to a state change.",
                );
            }

            return current;
        };

        try {
            let res: PeerTransportResponse;

            try {
                res = await this.#sendBounded(service, {
                    operation: "probe",
                    endpoint,
                    method: "POST",
                    path: "/peer/v1/probe",
                    headers: signed.headers,
                    rawBody: new Uint8Array(0),
                    maxResponseBytes: MAX_PROBE_RESPONSE_BYTES,
                    timeoutMs,
                    signal: combined.signal,
                });
            } catch (error) {
                const current = revalidateCurrentLink();

                // Caller cancelled (e.g. browser disconnected) while link remained valid.
                if (options.signal?.aborted) {
                    throw error instanceof PeerProtocolError
                        ? error
                        : new PeerProtocolError("TRANSPORT_ABORTED", 503, "Peer probe cancelled.");
                }

                const code = protocolCodeOf(error, "TRANSPORT_ERROR");
                const message =
                    error instanceof Error ? error.message : "Could not reach peer for probe.";

                service.recordOutgoingAudit({
                    event: "request.refused",
                    op: "peer.probe",
                    method: "POST",
                    linkId: current.linkId,
                    peerId: current.peerId,
                    peerName: current.peerName,
                    code,
                });

                if (code === "TRANSPORT_TIMEOUT" || code === "TRANSPORT_ERROR") {
                    this.#recordOffline(localPeerId, serviceGeneration, current, code, message);

                    return Object.freeze({
                        ok: false,
                        outcome: "unreachable",
                        link: current,
                        endpointGeneration: expectedEndpointGeneration,
                        code,
                        message,
                    });
                }

                this.#recordDefect(localPeerId, serviceGeneration, current, code, message);

                return Object.freeze({
                    ok: false,
                    outcome: "unverified_response",
                    link: current,
                    endpointGeneration: expectedEndpointGeneration,
                    code,
                    message,
                });
            }

            const current = revalidateCurrentLink();

            if (res.status === 200) {
                let verifiedPeerId: PeerId;

                try {
                    const verified = service.verifyOutgoingResponse({
                        linkId: link.linkId,
                        requestNonce: signed.nonce,
                        method: "POST",
                        path: "/peer/v1/probe",
                        status: 200,
                        headers: res.headers,
                        rawBody: res.rawBody,
                        maxBodyBytes: MAX_PROBE_RESPONSE_BYTES,
                        expectedServiceGeneration: serviceGeneration,
                        expectedEndpointGeneration,
                        expectedEndpoint,
                        skipTouch: true,
                    });

                    verifiedPeerId = parseVerifiedProbeBody(verified.rawBody, link.peerId);
                } catch (error) {
                    if (isLifecycleError(error)) {
                        throw error;
                    }

                    const code = protocolCodeOf(error, "UNVERIFIED_RESPONSE");
                    const message =
                        error instanceof Error
                            ? error.message
                            : "Peer probe response failed verification.";

                    service.recordOutgoingAudit({
                        event: "request.refused",
                        op: "peer.probe",
                        method: "POST",
                        linkId: current.linkId,
                        peerId: current.peerId,
                        peerName: current.peerName,
                        code,
                    });
                    this.#recordDefect(localPeerId, serviceGeneration, current, code, message);

                    return Object.freeze({
                        ok: false,
                        outcome: "unverified_response",
                        link: current,
                        endpointGeneration: expectedEndpointGeneration,
                        code,
                        message,
                    });
                }

                const updated = service.recordOutgoingProbeVerified({
                    linkId: link.linkId,
                    expectedServiceGeneration: serviceGeneration,
                    expectedEndpointGeneration,
                    expectedEndpoint,
                });

                this.#recordHealthy(localPeerId, serviceGeneration, updated);

                return Object.freeze({
                    ok: true,
                    outcome: "verified",
                    link: updated,
                    peerId: verifiedPeerId,
                    probedAt: updated.endpointProbedAt ?? this.#clock.now(),
                    endpointGeneration: updated.endpointGeneration,
                });
            }

            // If B attached a response signature to a non-200 reply, verify it strictly.
            let signedReply = false;

            if (hasPeerSignatureHeader(res.headers)) {
                try {
                    service.verifyOutgoingResponse({
                        linkId: link.linkId,
                        requestNonce: signed.nonce,
                        method: "POST",
                        path: "/peer/v1/probe",
                        status: res.status,
                        headers: res.headers,
                        rawBody: res.rawBody,
                        maxBodyBytes: MAX_PROBE_RESPONSE_BYTES,
                        expectedServiceGeneration: serviceGeneration,
                        expectedEndpointGeneration,
                        expectedEndpoint,
                        skipTouch: true,
                    });
                    signedReply = true;
                } catch (error) {
                    if (isLifecycleError(error)) {
                        throw error;
                    }

                    const code = protocolCodeOf(error, "UNVERIFIED_RESPONSE");

                    service.recordOutgoingAudit({
                        event: "request.refused",
                        op: "peer.probe",
                        method: "POST",
                        linkId: current.linkId,
                        peerId: current.peerId,
                        peerName: current.peerName,
                        code,
                    });
                    this.#recordDefect(
                        localPeerId,
                        serviceGeneration,
                        current,
                        code,
                        "Remote peer returned an invalidly signed error response.",
                    );

                    return Object.freeze({
                        ok: false,
                        outcome: "unverified_response",
                        link: current,
                        endpointGeneration: expectedEndpointGeneration,
                        code,
                        message: "Remote peer returned an invalidly signed error response.",
                    });
                }
            }

            // Pending B-owner confirmation is explicitly distinct from revocation or permanent outage.
            if (res.status === 401 && current.confirmation === "awaiting_peer_owner") {
                service.recordOutgoingAudit({
                    event: "request.refused",
                    op: "peer.probe",
                    method: "POST",
                    linkId: current.linkId,
                    peerId: current.peerId,
                    peerName: current.peerName,
                    code: "AWAITING_PEER_CONFIRMATION",
                });

                return Object.freeze({
                    ok: false,
                    outcome: "awaiting_peer_confirmation",
                    link: current,
                    endpointGeneration: expectedEndpointGeneration,
                    message:
                        "Remote peer has not confirmed this link yet. Confirm it on the peer machine and probe again.",
                });
            }

            service.recordOutgoingAudit({
                event: "request.refused",
                op: "peer.probe",
                method: "POST",
                linkId: current.linkId,
                peerId: current.peerId,
                peerName: current.peerName,
                code: "REMOTE_REJECTED",
            });

            const message =
                res.status === 401
                    ? "Remote peer rejected this link (it may have been revoked or expired on the peer)."
                    : res.status === 404
                      ? "Remote peer has Peers disabled."
                      : `Remote peer rejected probe with HTTP ${res.status}.`;

            this.#recordRejected(
                localPeerId,
                serviceGeneration,
                current,
                "REMOTE_REJECTED",
                message,
                res.status,
            );

            return Object.freeze({
                ok: false,
                outcome: "rejected",
                link: current,
                endpointGeneration: expectedEndpointGeneration,
                status: res.status,
                signed: signedReply,
                code: "REMOTE_REJECTED",
                message,
            });
        } finally {
            combined.dispose();
            work.release();
        }
    }

    /**
     * Rule 50 A-first unlink:
     * 1. Durably delete A's local outgoing link FIRST (cancelling active work & purging caches).
     * 2. Best-effort send signed empty `POST /peer/v1/unlink` to B and verify B's signed reply,
     *    returning an honest distinction between confirmed and unconfirmed remote unlink.
     */
    async unlink(
        linkId: string,
        options: PeerClientCallOptions = {},
    ): Promise<OutboundUnlinkResult> {
        const service = this.#getService();

        if (service === undefined) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        const removed = service.revokeOutgoingLinkAndSignUnlink(linkId);

        if (removed === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        this.#purgeLinkPartitions(linkId);

        const { link, signedUnlink } = removed;

        if (this.#getService() !== service || service.storageFaulted) {
            return Object.freeze({
                linkId: link.linkId,
                peerId: link.peerId,
                peerName: link.peerName,
                localRemoved: true,
                remoteUnlink: Object.freeze({
                    status: "unconfirmed",
                    reason: "aborted",
                    code: "TRANSPORT_ABORTED",
                    message:
                        "Local link was removed, but remote unlink could not be sent because peer service is unavailable.",
                }),
            });
        }

        const endpoint = normalizePeerEndpoint(link.endpoint, {
            allowLoopbackHttp: service.allowLoopbackHttp,
            allowTlsTerminatingTunnel: link.allowTlsTerminatingTunnel,
        });
        const work = service.registerPendingWork();
        const combined = combineSignals(work.signal, options.signal);
        const timeoutMs = options.timeoutMs ?? this.#actionTimeoutMs;

        try {
            let res: PeerTransportResponse;

            try {
                res = await this.#sendBounded(service, {
                    operation: "unlink",
                    endpoint,
                    method: "POST",
                    path: "/peer/v1/unlink",
                    headers: signedUnlink.headers,
                    rawBody: new Uint8Array(0),
                    maxResponseBytes: MAX_UNLINK_RESPONSE_BYTES,
                    timeoutMs,
                    signal: combined.signal,
                });
            } catch (error) {
                const code = protocolCodeOf(error, "TRANSPORT_ERROR");
                const reason =
                    code === "TRANSPORT_ABORTED"
                        ? "aborted"
                        : code === "TRANSPORT_TIMEOUT" || code === "TRANSPORT_ERROR"
                          ? "unreachable"
                          : "unverified_response";

                service.recordOutgoingAudit({
                    event: "request.refused",
                    op: "peer.unlink",
                    method: "POST",
                    linkId: link.linkId,
                    peerId: link.peerId,
                    peerName: link.peerName,
                    code,
                });

                return Object.freeze({
                    linkId: link.linkId,
                    peerId: link.peerId,
                    peerName: link.peerName,
                    localRemoved: true,
                    remoteUnlink: Object.freeze({
                        status: "unconfirmed",
                        reason,
                        code,
                        message:
                            "Local link was removed, but remote peer unlink could not be confirmed.",
                    }),
                });
            }

            if (res.status === 200) {
                try {
                    const verified = verifyPeerResponse({
                        expectedResponderPeerId: link.peerId,
                        expectedResponderPublicKey: link.publicKey,
                        expectedCallerPeerId: signedUnlink.callerPeerId,
                        expectedLinkId: link.linkId,
                        expectedRequestNonce: signedUnlink.nonce,
                        method: "POST",
                        path: "/peer/v1/unlink",
                        status: 200,
                        headers: res.headers,
                        rawBody: res.rawBody,
                        clock: this.#clock,
                        maxBodyBytes: MAX_UNLINK_RESPONSE_BYTES,
                    });
                    const unlinked = parseVerifiedUnlinkBody(verified.rawBody);

                    service.recordOutgoingAudit({
                        event: "request.verified",
                        op: "peer.unlink",
                        method: "POST",
                        linkId: link.linkId,
                        peerId: link.peerId,
                        peerName: link.peerName,
                    });

                    return Object.freeze({
                        linkId: link.linkId,
                        peerId: link.peerId,
                        peerName: link.peerName,
                        localRemoved: true,
                        remoteUnlink: Object.freeze({
                            status: "confirmed",
                            unlinked,
                        }),
                    });
                } catch (error) {
                    const code = protocolCodeOf(error, "UNVERIFIED_RESPONSE");

                    service.recordOutgoingAudit({
                        event: "request.refused",
                        op: "peer.unlink",
                        method: "POST",
                        linkId: link.linkId,
                        peerId: link.peerId,
                        peerName: link.peerName,
                        code,
                    });

                    return Object.freeze({
                        linkId: link.linkId,
                        peerId: link.peerId,
                        peerName: link.peerName,
                        localRemoved: true,
                        remoteUnlink: Object.freeze({
                            status: "unconfirmed",
                            reason: "unverified_response",
                            code,
                            message:
                                "Local link was removed, but remote unlink reply failed cryptographic verification.",
                        }),
                    });
                }
            }

            service.recordOutgoingAudit({
                event: "request.refused",
                op: "peer.unlink",
                method: "POST",
                linkId: link.linkId,
                peerId: link.peerId,
                peerName: link.peerName,
                code: "REMOTE_REJECTED",
            });

            return Object.freeze({
                linkId: link.linkId,
                peerId: link.peerId,
                peerName: link.peerName,
                localRemoved: true,
                remoteUnlink: Object.freeze({
                    status: "unconfirmed",
                    reason: "rejected",
                    code: "REMOTE_REJECTED",
                    message:
                        res.status === 401
                            ? "Local link was removed; remote peer rejected unlink (link may be unconfirmed or already revoked on the peer)."
                            : `Local link was removed; remote peer rejected unlink with HTTP ${res.status}.`,
                }),
            });
        } finally {
            combined.dispose();
            work.release();
        }
    }

    // ─── Owner-only P1 Human Relay Operations (Slice 3c) ────────────────────

    /** Non-blocking status + safe Open-on-machine snapshot for one outgoing link (zero network I/O). */
    linkStatus(linkId: string): PeerLinkStatusSnapshot {
        const service = this.#requireHealthyService();
        const localPeerId = service.publicIdentity().id;
        const view = service.outgoingLinkView(linkId);

        if (view === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        this.#pruneStalePartitions(service, localPeerId);

        return this.#buildStatusSnapshot(service, localPeerId, view);
    }

    /** Non-blocking status + safe Open-on-machine snapshots for all outgoing links (zero network I/O). */
    listLinkStatuses(): readonly PeerLinkStatusSnapshot[] {
        const service = this.#requireHealthyService();
        const localPeerId = service.publicIdentity().id;

        this.#pruneStalePartitions(service, localPeerId);

        return Object.freeze(
            service
                .listOutgoingLinkViews()
                .map((view) => this.#buildStatusSnapshot(service, localPeerId, view)),
        );
    }

    /** Relay `GET /peer/v1/sessions` for one probed outgoing link (3s default timeout, §G). */
    async listSessions(
        linkId: string,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerSessionsResponse> {
        const { service, localPeerId, view, actions, rawBody } = await this.#executeSignedRelay({
            linkId,
            operation: "sessions.list",
            auditOp: "peer.sessions.list",
            method: "GET",
            path: "/peer/v1/sessions",
            query: "",
            rawBody: new Uint8Array(0),
            requiredScope: "list",
            requiredCapability: PEER_CAPABILITY_READ_V1,
            maxResponseBytes: this.#maxResponseBytes,
            timeoutMs: options.timeoutMs ?? this.#listTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: false,
        });
        const parsed = this.#parseReplyOrDefect(
            localPeerId,
            service,
            view,
            "peer.sessions.list",
            () =>
                parseVerifiedSessionsListReply(
                    rawBody,
                    view,
                    this.#redactFn(),
                    this.#maxResponseBytes,
                ),
        );
        const sessions = Object.freeze(
            parsed.sessions.map((summary) =>
                enrichRelayedSessionSummary(summary, view, actions, service.allowLoopbackHttp),
            ),
        );

        return Object.freeze({
            linkId: view.linkId,
            peerId: view.peerId,
            peerName: view.peerName,
            status: this.#buildStatusSnapshot(service, localPeerId, view),
            sessions,
            truncated: parsed.truncated,
            fetchedAt: this.#clock.now(),
        });
    }

    /**
     * Isolated parallel session list across all outgoing links for List / Priority / Peek.
     * Dead, unprobed, unconfirmed, unscoped, or backed-off peers never stall healthy peers or
     * local sessions.
     */
    async listAllSessions(
        options: PeerClientCallOptions = {},
    ): Promise<RelayedAllPeerSessionsResponse> {
        const service = this.#requireHealthyService();
        const localPeerId = service.publicIdentity().id;

        this.#pruneStalePartitions(service, localPeerId);

        const views = service.listOutgoingLinkViews();
        const rawGroups = await Promise.all(
            views.map(async (initialView): Promise<PeerSessionsGroupResult | undefined> => {
                try {
                    const listed = await this.listSessions(initialView.linkId, options);

                    return Object.freeze({
                        linkId: listed.linkId,
                        peerId: listed.peerId,
                        peerName: listed.peerName,
                        status: listed.status,
                        ok: true,
                        sessions: listed.sessions,
                        truncated: listed.truncated,
                        error: null,
                    });
                } catch (error) {
                    if (
                        options.signal?.aborted ||
                        (error instanceof PeerProtocolError &&
                            (error.code === "PEERS_DISABLED" || error.code === "STORAGE_DAMAGED"))
                    ) {
                        throw error;
                    }

                    const currentService = this.#getService();

                    if (currentService === undefined) {
                        throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
                    }

                    if (currentService.storageFaulted) {
                        throw new PeerProtocolError(
                            "STORAGE_DAMAGED",
                            503,
                            "Peer storage is faulted.",
                        );
                    }

                    const latestView = currentService.outgoingLinkView(initialView.linkId);

                    if (latestView === undefined) {
                        // Link was unlinked or expired while in flight: omit rather than emitting a ghost group.
                        return undefined;
                    }

                    const status = this.#buildStatusSnapshot(
                        currentService,
                        localPeerId,
                        latestView,
                    );
                    const code = protocolCodeOf(error, "TRANSPORT_ERROR");
                    const message =
                        error instanceof PeerProtocolError
                            ? error.message
                            : "Could not load sessions from remote peer.";
                    const retryAfterMs =
                        status.backoffUntil !== null && status.backoffUntil > this.#clock.now()
                            ? status.backoffUntil - this.#clock.now()
                            : undefined;

                    return Object.freeze({
                        linkId: latestView.linkId,
                        peerId: latestView.peerId,
                        peerName: latestView.peerName,
                        status,
                        ok: false,
                        sessions: Object.freeze([]),
                        truncated: false,
                        error: Object.freeze({
                            code,
                            message,
                            ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
                        }),
                    });
                }
            }),
        );
        const groups = rawGroups.filter(
            (group): group is PeerSessionsGroupResult => group !== undefined,
        );

        return Object.freeze({
            peers: Object.freeze(groups),
            fetchedAt: this.#clock.now(),
        });
    }

    /** Relay `GET /peer/v1/sessions/:id/entries?after=&limit=` with strict DTO validation & redaction. */
    async listSessionEntries(
        linkId: string,
        sessionId: number,
        options: PeerClientCallOptions & {
            readonly after?: number;
            readonly limit?: number;
        } = {},
    ): Promise<RelayedPeerEntriesResponse> {
        const validSessionId = validatePositiveSessionId(sessionId);
        const query = buildCanonicalEntriesQuery({ after: options.after, limit: options.limit });
        const { service, localPeerId, view, actions, rawBody } = await this.#executeSignedRelay({
            linkId,
            operation: "sessions.entries",
            auditOp: "peer.sessions.entries",
            method: "GET",
            path: `/peer/v1/sessions/${validSessionId}/entries`,
            query,
            rawBody: new Uint8Array(0),
            requiredScope: "read",
            requiredCapability: PEER_CAPABILITY_READ_V1,
            maxResponseBytes: this.#maxResponseBytes,
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: false,
        });
        const parsed = this.#parseReplyOrDefect(
            localPeerId,
            service,
            view,
            "peer.sessions.entries",
            () =>
                parseVerifiedEntriesReply(
                    rawBody,
                    validSessionId,
                    this.#redactFn(),
                    this.#maxResponseBytes,
                ),
        );

        return Object.freeze({
            linkId: view.linkId,
            peerId: view.peerId,
            peerName: view.peerName,
            sessionId: parsed.sessionId,
            entries: parsed.entries,
            nextAfter: parsed.nextAfter,
            hasMore: parsed.hasMore,
            openOnMachine: buildPeerOpenOnMachine(
                view,
                parsed.sessionId,
                service.allowLoopbackHttp,
            ),
            actions: Object.freeze({
                canMessage: actions.canMessage,
                canStop: actions.canStop,
                canArchive: actions.canArchive,
            }),
        });
    }

    /**
     * Relay `GET /peer/v1/events?cursor=&limit=&waitMs=` bounded long-poll.
     * Uses dedicated poller concurrency slots and cancels immediately on disconnect, unlink,
     * endpoint change, Peers disable, fault, or app close.
     */
    async pollEvents(
        linkId: string,
        options: PeerClientCallOptions & {
            readonly cursor?: string;
            readonly limit?: number;
            readonly waitMs?: number;
        } = {},
    ): Promise<RelayedPeerEventsResponse> {
        const { query, waitMs } = buildCanonicalEventsQuery(
            {
                cursor: options.cursor,
                limit: options.limit,
                waitMs: options.waitMs,
            },
            MAX_PEER_EVENT_POLL_WAIT_MS,
        );
        const defaultTimeout =
            waitMs > 0
                ? Math.min(PEER_MAX_TIMEOUT_MS, waitMs + Math.min(this.#actionTimeoutMs, 10_000))
                : this.#listTimeoutMs;
        const { service, localPeerId, view, rawBody } = await this.#executeSignedRelay({
            linkId,
            operation: "events",
            auditOp: "peer.events",
            method: "GET",
            path: "/peer/v1/events",
            query,
            rawBody: new Uint8Array(0),
            requiredScope: "list",
            requiredCapability: PEER_CAPABILITY_EVENTS_V1,
            maxResponseBytes: this.#maxResponseBytes,
            timeoutMs: Math.min(options.timeoutMs ?? defaultTimeout, PEER_MAX_TIMEOUT_MS),
            signal: options.signal,
            isPoller: waitMs > 0,
            auditSuccess: false,
        });
        const parsed = this.#parseReplyOrDefect(localPeerId, service, view, "peer.events", () =>
            parseVerifiedEventsReply(rawBody, this.#redactFn(), this.#maxResponseBytes),
        );

        return Object.freeze({
            linkId: view.linkId,
            peerId: view.peerId,
            peerName: view.peerName,
            events: parsed.events,
            nextCursor: parsed.nextCursor,
            hasMore: parsed.hasMore,
            reset: parsed.reset,
        });
    }

    /**
     * Relay `GET /peer/v1/folders` (discovered label-only folders intersected with `link.ceiling.folders`).
     * Cached strictly per `(localPeerId, serviceGeneration, linkId, peerId, endpointGeneration, endpoint)`.
     */
    async listFolders(
        linkId: string,
        options: PeerClientCallOptions & { readonly refresh?: boolean } = {},
    ): Promise<RelayedPeerFoldersResponse> {
        const service = this.#requireHealthyService();
        const localPeerId = service.publicIdentity().id;
        const serviceGeneration = service.generation;
        const view = this.#requireReadyLinkView(service, linkId, "start", "peer.folders");
        const now = this.#clock.now();
        const part = this.#getPartition(localPeerId, serviceGeneration, view);

        if (
            options.refresh !== true &&
            part?.folders !== undefined &&
            now - part.folders.fetchedAt <= this.#discoveryCacheTtlMs &&
            part.capabilities !== undefined &&
            now - part.capabilities.fetchedAt <= this.#capabilityCacheTtlMs &&
            part.capabilities.list.includes(PEER_CAPABILITY_FENCE_V1) &&
            part.capabilities.list.includes(PEER_CAPABILITY_READ_V1) &&
            (part.backoffUntil === null || now >= part.backoffUntil)
        ) {
            return Object.freeze({
                linkId: view.linkId,
                peerId: view.peerId,
                peerName: view.peerName,
                folders: part.folders.list,
                cached: true,
                fetchedAt: part.folders.fetchedAt,
            });
        }

        const result = await this.#executeSignedRelay({
            linkId,
            operation: "folders",
            auditOp: "peer.folders",
            method: "GET",
            path: "/peer/v1/folders",
            query: "",
            rawBody: new Uint8Array(0),
            requiredScope: "start",
            requiredCapability: PEER_CAPABILITY_READ_V1,
            maxResponseBytes: Math.min(MAX_PEER_DISCOVERY_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#listTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: false,
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.folders",
            () =>
                parseVerifiedFoldersReply(
                    result.rawBody,
                    result.view,
                    Math.min(MAX_PEER_DISCOVERY_RESPONSE_BYTES, this.#maxResponseBytes),
                ),
        );
        const fetchedAt = this.#clock.now();
        const latestPart = this.#getOrCreatePartition(
            result.localPeerId,
            result.service.generation,
            result.view,
        );

        latestPart.folders = { list: parsed.folders, fetchedAt };

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            folders: parsed.folders,
            cached: false,
            fetchedAt,
        });
    }

    /**
     * Relay `GET /peer/v1/models` (discovered models intersected with `link.ceiling.models`).
     * Cached strictly per `(localPeerId, serviceGeneration, linkId, peerId, endpointGeneration, endpoint)`.
     */
    async listModels(
        linkId: string,
        options: PeerClientCallOptions & { readonly refresh?: boolean } = {},
    ): Promise<RelayedPeerModelsResponse> {
        const service = this.#requireHealthyService();
        const localPeerId = service.publicIdentity().id;
        const serviceGeneration = service.generation;
        const view = this.#requireReadyLinkView(service, linkId, "start", "peer.models");
        const now = this.#clock.now();
        const part = this.#getPartition(localPeerId, serviceGeneration, view);

        if (
            options.refresh !== true &&
            part?.models !== undefined &&
            now - part.models.fetchedAt <= this.#discoveryCacheTtlMs &&
            part.capabilities !== undefined &&
            now - part.capabilities.fetchedAt <= this.#capabilityCacheTtlMs &&
            part.capabilities.list.includes(PEER_CAPABILITY_FENCE_V1) &&
            part.capabilities.list.includes(PEER_CAPABILITY_READ_V1) &&
            (part.backoffUntil === null || now >= part.backoffUntil)
        ) {
            return Object.freeze({
                linkId: view.linkId,
                peerId: view.peerId,
                peerName: view.peerName,
                models: part.models.list,
                cached: true,
                fetchedAt: part.models.fetchedAt,
            });
        }

        const result = await this.#executeSignedRelay({
            linkId,
            operation: "models",
            auditOp: "peer.models",
            method: "GET",
            path: "/peer/v1/models",
            query: "",
            rawBody: new Uint8Array(0),
            requiredScope: "start",
            requiredCapability: PEER_CAPABILITY_READ_V1,
            maxResponseBytes: Math.min(MAX_PEER_DISCOVERY_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#listTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: false,
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.models",
            () =>
                parseVerifiedModelsReply(
                    result.rawBody,
                    result.view,
                    this.#redactFn(),
                    Math.min(MAX_PEER_DISCOVERY_RESPONSE_BYTES, this.#maxResponseBytes),
                ),
        );
        const fetchedAt = this.#clock.now();
        const latestPart = this.#getOrCreatePartition(
            result.localPeerId,
            result.service.generation,
            result.view,
        );

        latestPart.models = { list: parsed.models, fetchedAt };

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            models: parsed.models,
            cached: false,
            fetchedAt,
        });
    }

    /**
     * Relay `GET /peer/v1/spend` (actual B-observed per-link spend and limit usage).
     * Requires both `peer.fence.v1` + `peer.spend.v1` capabilities and `list` scope.
     */
    async getLinkSpend(
        linkId: string,
        options: PeerClientCallOptions & { readonly refresh?: boolean } = {},
    ): Promise<RelayedPeerSpendResponse> {
        const service = this.#requireHealthyService();
        const localPeerId = service.publicIdentity().id;
        const serviceGeneration = service.generation;
        const view = this.#requireReadyLinkView(service, linkId, "list", "peer.spend");
        const now = this.#clock.now();
        const part = this.#getPartition(localPeerId, serviceGeneration, view);

        if (
            options.refresh !== true &&
            part?.observedSpend !== undefined &&
            now - part.observedSpend.fetchedAt <= PEER_SPEND_CACHE_TTL_MS &&
            part.capabilities !== undefined &&
            now - part.capabilities.fetchedAt <= this.#capabilityCacheTtlMs &&
            part.capabilities.list.includes(PEER_CAPABILITY_FENCE_V1) &&
            part.capabilities.list.includes(PEER_CAPABILITY_SPEND_V1) &&
            (part.backoffUntil === null || now >= part.backoffUntil)
        ) {
            return Object.freeze({
                linkId: view.linkId,
                peerId: view.peerId,
                peerName: view.peerName,
                spend: part.observedSpend.spend,
                cached: true,
                fetchedAt: part.observedSpend.fetchedAt,
            });
        }

        const result = await this.#executeSignedRelay({
            linkId,
            operation: "spend",
            auditOp: "peer.spend",
            method: "GET",
            path: "/peer/v1/spend",
            query: "",
            rawBody: new Uint8Array(0),
            requiredScope: "list",
            requiredCapability: PEER_CAPABILITY_SPEND_V1,
            maxResponseBytes: Math.min(MAX_PEER_SPEND_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#listTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: false,
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.spend",
            () =>
                parseVerifiedSpendReply(
                    result.rawBody,
                    Math.min(MAX_PEER_SPEND_RESPONSE_BYTES, this.#maxResponseBytes),
                ),
        );
        const fetchedAt = this.#clock.now();
        const latestPart = this.#getOrCreatePartition(
            result.localPeerId,
            result.service.generation,
            result.view,
        );

        latestPart.observedSpend = { spend: parsed, fetchedAt };

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            spend: parsed,
            cached: false,
            fetchedAt,
        });
    }

    /**
     * Relay `POST /peer/v1/sessions` (human start with explicit caller-supplied `operationKey`).
     * Never auto-retries or synthesizes a fresh key; caller reconciles same-intent timeouts explicitly.
     */
    async startSession(
        linkId: string,
        rawInput: unknown,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerStartResponse> {
        const validated = validateRelayStartInput(rawInput);
        const intentHash = hashPeerMutationIntent(validated);
        const wireBody = Buffer.from(
            JSON.stringify({
                operationKey: validated.operationKey,
                folder: validated.payload.folder,
                model: validated.payload.model,
                message: validated.payload.message,
                ...(validated.payload.title === undefined
                    ? {}
                    : { title: validated.payload.title }),
                ...(validated.payload.thinking === undefined
                    ? {}
                    : { thinking: validated.payload.thinking }),
                worktree: false,
            }),
            "utf8",
        );
        const result = await this.#executeSignedRelay({
            linkId,
            operation: "sessions.start",
            auditOp: "peer.sessions.start",
            method: "POST",
            path: "/peer/v1/sessions",
            query: "",
            rawBody: wireBody,
            requiredScope: "start",
            requiredCapability: PEER_CAPABILITY_SESSIONS_V1,
            maxResponseBytes: Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: true,
            acceptStatuses: new Set([200, 201]),
            mutationDedup: { operationKey: validated.operationKey, intentHash },
            preCheckLink: (view) => {
                if (!view.ceiling.folders.includes(validated.payload.folder)) {
                    throw new PeerProtocolError(
                        "FOLDER_FORBIDDEN",
                        403,
                        "That folder label is not allowed by this peer link ceiling.",
                    );
                }

                if (!view.ceiling.models.includes(validated.payload.model)) {
                    throw new PeerProtocolError(
                        "MODEL_FORBIDDEN",
                        403,
                        "That model is not allowed by this peer link ceiling.",
                    );
                }
            },
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.sessions.start",
            () =>
                parseVerifiedStartReply(
                    result.rawBody,
                    Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
                ),
        );

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            op: "start",
            sessionId: parsed.sessionId,
            ...(parsed.submissionId === undefined ? {} : { submissionId: parsed.submissionId }),
            status: parsed.status,
            operationKey: validated.operationKey,
            openOnMachine: buildPeerOpenOnMachine(
                result.view,
                parsed.sessionId,
                result.service.allowLoopbackHttp,
            ),
        });
    }

    /** Relay `POST /peer/v1/sessions/:id/messages` with explicit caller-supplied `operationKey`. */
    async sendMessage(
        linkId: string,
        sessionId: number,
        rawInput: unknown,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerMessageResponse> {
        const validated = validateRelayMessageInput(sessionId, rawInput);
        const intentHash = hashPeerMutationIntent(validated);
        const wireBody = Buffer.from(
            JSON.stringify({
                operationKey: validated.operationKey,
                text: validated.payload.text,
                mode: validated.payload.mode,
            }),
            "utf8",
        );
        const result = await this.#executeSignedRelay({
            linkId,
            operation: "sessions.message",
            auditOp: "peer.sessions.message",
            method: "POST",
            path: `/peer/v1/sessions/${validated.sessionId}/messages`,
            query: "",
            rawBody: wireBody,
            requiredScope: "message",
            requiredCapability: PEER_CAPABILITY_SESSIONS_V1,
            maxResponseBytes: Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: true,
            mutationDedup: { operationKey: validated.operationKey, intentHash },
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.sessions.message",
            () =>
                parseVerifiedMessageReply(
                    result.rawBody,
                    validated.sessionId,
                    Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
                ),
        );

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            op: "message",
            sessionId: parsed.sessionId,
            submissionId: parsed.submissionId,
            status: parsed.status,
            operationKey: validated.operationKey,
        });
    }

    /** Relay `POST /peer/v1/sessions/:id/stop` with explicit caller-supplied `operationKey`. */
    async stopSession(
        linkId: string,
        sessionId: number,
        rawInput: unknown,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerStopResponse> {
        const validated = validateRelayStopInput(sessionId, rawInput);
        const intentHash = hashPeerMutationIntent(validated);
        const wireBody = Buffer.from(
            JSON.stringify({ operationKey: validated.operationKey }),
            "utf8",
        );
        const result = await this.#executeSignedRelay({
            linkId,
            operation: "sessions.stop",
            auditOp: "peer.sessions.stop",
            method: "POST",
            path: `/peer/v1/sessions/${validated.sessionId}/stop`,
            query: "",
            rawBody: wireBody,
            requiredScope: "stop",
            requiredCapability: PEER_CAPABILITY_SESSIONS_V1,
            maxResponseBytes: Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: true,
            mutationDedup: { operationKey: validated.operationKey, intentHash },
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.sessions.stop",
            () =>
                parseVerifiedStopReply(
                    result.rawBody,
                    validated.sessionId,
                    Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
                ),
        );

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            op: "stop",
            sessionId: parsed.sessionId,
            stopped: parsed.stopped,
            withdrawn: parsed.withdrawn,
            status: parsed.status,
            operationKey: validated.operationKey,
        });
    }

    /** Relay `POST /peer/v1/sessions/:id/archive` with explicit caller-supplied `operationKey`. */
    async archiveSession(
        linkId: string,
        sessionId: number,
        rawInput: unknown,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerArchiveResponse> {
        const validated = validateRelayArchiveInput(sessionId, rawInput);
        const intentHash = hashPeerMutationIntent(validated);
        const wireBody = Buffer.from(
            JSON.stringify({
                operationKey: validated.operationKey,
                archived: validated.payload.archived,
            }),
            "utf8",
        );
        const result = await this.#executeSignedRelay({
            linkId,
            operation: "sessions.archive",
            auditOp: "peer.sessions.archive",
            method: "POST",
            path: `/peer/v1/sessions/${validated.sessionId}/archive`,
            query: "",
            rawBody: wireBody,
            requiredScope: "stop",
            requiredCapability: PEER_CAPABILITY_SESSIONS_V1,
            maxResponseBytes: Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: true,
            mutationDedup: { operationKey: validated.operationKey, intentHash },
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.sessions.archive",
            () =>
                parseVerifiedArchiveReply(
                    result.rawBody,
                    validated.sessionId,
                    Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
                ),
        );

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            op: "archive",
            sessionId: parsed.sessionId,
            archived: parsed.archived,
            repeating: parsed.repeating,
            status: parsed.status,
            operationKey: validated.operationKey,
        });
    }

    // ─── Scoped P2 Agent Read Operations (Slice 2a, read-only) ──────────────

    /**
     * Fetch and pin remote capabilities for a confirmed, probed outgoing link without sending
     * any session data. Enforces backoff, generation pinning, and fingerprint verification.
     */
    async ensurePinnedCapabilities(
        linkId: string,
        options: PeerClientCallOptions = {},
    ): Promise<readonly string[]> {
        const service = this.#requireHealthyService();
        const serviceGeneration = service.generation;
        const localPeerId = service.publicIdentity().id;

        this.#pruneStalePartitions(service, localPeerId);

        const initialView = service.outgoingLinkView(linkId);

        if (initialView === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        if (initialView.confirmation !== "confirmed") {
            throw new PeerProtocolError(
                "AWAITING_PEER_CONFIRMATION",
                409,
                "Remote peer has not confirmed this link yet. Confirm it on the peer machine and probe first.",
            );
        }

        if (!initialView.endpointProbed) {
            throw new PeerProtocolError(
                "PROBE_REQUIRED",
                409,
                "A signed empty probe is required before sending content to this peer endpoint.",
            );
        }

        const expectedEndpointGeneration = initialView.endpointGeneration;
        const expectedEndpoint = initialView.endpoint;
        const expectedPeerId = initialView.peerId;
        const existingPart = this.#getPartition(localPeerId, serviceGeneration, initialView);
        const nowBefore = this.#clock.now();

        if (
            existingPart !== undefined &&
            existingPart.backoffUntil !== null &&
            nowBefore < existingPart.backoffUntil
        ) {
            throw new PeerProtocolError(
                "UNVERIFIED_RESPONSE",
                502,
                "Peer is temporarily in backoff after a protocol defect. Probe the peer or retry after backoff.",
            );
        }

        if (
            existingPart?.capabilities !== undefined &&
            nowBefore - existingPart.capabilities.fetchedAt <= this.#capabilityCacheTtlMs
        ) {
            return existingPart.capabilities.list;
        }

        const releaseSlot = this.#acquireRelaySlot(initialView.linkId, false);
        const work = service.registerLinkWork(initialView.linkId);
        const combined = combineSignals(work.signal, options.signal);

        const revalidateLink = (): OutgoingLinkView => {
            this.#assertServiceGeneration(service, serviceGeneration, work.signal);

            const current = service.outgoingLinkView(initialView.linkId);

            if (current === undefined) {
                throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
            }

            if (
                !peerIdsEqual(current.peerId, expectedPeerId) ||
                current.endpointGeneration !== expectedEndpointGeneration ||
                current.endpoint !== expectedEndpoint ||
                !current.endpointProbed
            ) {
                throw new PeerProtocolError(
                    "GENERATION_MISMATCH",
                    409,
                    "Outgoing peer endpoint or probe state changed while verifying capabilities.",
                );
            }

            return current;
        };

        try {
            const endpoint = normalizePeerEndpoint(initialView.endpoint, {
                allowLoopbackHttp: service.allowLoopbackHttp,
                allowTlsTerminatingTunnel: initialView.allowTlsTerminatingTunnel,
            });

            return await this.#ensurePinnedCapabilities({
                service,
                serviceGeneration,
                localPeerId,
                view: initialView,
                endpoint,
                timeoutMs: Math.min(options.timeoutMs ?? this.#listTimeoutMs, this.#listTimeoutMs),
                signal: combined.signal,
                callerSignal: options.signal,
                revalidateLink,
            });
        } finally {
            combined.dispose();
            work.release();
            releaseSlot();
        }
    }

    /**
     * Scoped read-only agent `GET /peer/v1/sessions`: signs with `role: "agent"`, requires both
     * B-owner `ceiling.allowAgents === true` and A-owner `agentsEnabled === true`, confirmed +
     * probed endpoint, and pinned `peer.fence.v1` + `peer.read.v1` + `peer.agent.read.v1`.
     */
    async listSessionsAsAgent(
        linkId: string,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerSessionsResponse> {
        const { service, localPeerId, view, actions, rawBody } = await this.#executeSignedRelay({
            linkId,
            role: "agent",
            operation: "sessions.list",
            auditOp: "peer.sessions.list",
            method: "GET",
            path: "/peer/v1/sessions",
            query: "",
            rawBody: new Uint8Array(0),
            requiredScope: "list",
            requiredCapabilities: [PEER_CAPABILITY_READ_V1, PEER_CAPABILITY_AGENT_READ_V1],
            maxResponseBytes: this.#maxResponseBytes,
            timeoutMs: options.timeoutMs ?? this.#listTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: false,
            preCheckLink: (current) => {
                if (current.ceiling.allowAgents !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Peer ceiling does not allow agent access on this link.",
                    );
                }

                if (current.agentsEnabled !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Agent access is switched off for this peer link.",
                    );
                }
            },
        });
        const parsed = this.#parseReplyOrDefect(
            localPeerId,
            service,
            view,
            "peer.sessions.list",
            () =>
                parseVerifiedSessionsListReply(
                    rawBody,
                    view,
                    this.#redactFn(),
                    this.#maxResponseBytes,
                ),
        );
        const sessions = Object.freeze(
            parsed.sessions.map((summary) =>
                enrichRelayedSessionSummary(summary, view, actions, service.allowLoopbackHttp),
            ),
        );

        return Object.freeze({
            linkId: view.linkId,
            peerId: view.peerId,
            peerName: view.peerName,
            status: this.#buildStatusSnapshot(service, localPeerId, view),
            sessions,
            truncated: parsed.truncated,
            fetchedAt: this.#clock.now(),
        });
    }

    /**
     * Scoped read-only agent `GET /peer/v1/sessions/:id/entries?after=&limit=`: signs with
     * `role: "agent"`, requires pinned `peer.fence.v1` + `peer.read.v1` + `peer.agent.read.v1`,
     * and validates/redacts every entry fail-closed on A.
     */
    async listSessionEntriesAsAgent(
        linkId: string,
        sessionId: number,
        options: PeerClientCallOptions & {
            readonly after?: number;
            readonly limit?: number;
        } = {},
    ): Promise<RelayedPeerEntriesResponse> {
        const validSessionId = validatePositiveSessionId(sessionId);
        const query = buildCanonicalEntriesQuery({ after: options.after, limit: options.limit });
        const { service, localPeerId, view, actions, rawBody } = await this.#executeSignedRelay({
            linkId,
            role: "agent",
            operation: "sessions.entries",
            auditOp: "peer.sessions.entries",
            method: "GET",
            path: `/peer/v1/sessions/${validSessionId}/entries`,
            query,
            rawBody: new Uint8Array(0),
            requiredScope: "read",
            requiredCapabilities: [PEER_CAPABILITY_READ_V1, PEER_CAPABILITY_AGENT_READ_V1],
            maxResponseBytes: this.#maxResponseBytes,
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: false,
            preCheckLink: (current) => {
                if (current.ceiling.allowAgents !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Peer ceiling does not allow agent access on this link.",
                    );
                }

                if (current.agentsEnabled !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Agent access is switched off for this peer link.",
                    );
                }
            },
        });
        const parsed = this.#parseReplyOrDefect(
            localPeerId,
            service,
            view,
            "peer.sessions.entries",
            () =>
                parseVerifiedEntriesReply(
                    rawBody,
                    validSessionId,
                    this.#redactFn(),
                    this.#maxResponseBytes,
                ),
        );

        return Object.freeze({
            linkId: view.linkId,
            peerId: view.peerId,
            peerName: view.peerName,
            sessionId: parsed.sessionId,
            entries: parsed.entries,
            nextAfter: parsed.nextAfter,
            hasMore: parsed.hasMore,
            openOnMachine: buildPeerOpenOnMachine(
                view,
                parsed.sessionId,
                service.allowLoopbackHttp,
            ),
            actions: Object.freeze({
                canMessage: actions.canMessage,
                canStop: actions.canStop,
                canArchive: actions.canArchive,
            }),
        });
    }

    // ─── Scoped P2 Agent Session Mutations (Slice 2b, own-origin fenced) ────

    /**
     * Scoped agent `POST /peer/v1/sessions` with caller-supplied durable `operationKey`:
     * signs with `role: "agent"`, requires `allowAgents === true`, `agentsEnabled === true`,
     * pinned `peer.fence.v1` + `peer.sessions.v1` + `peer.agent.sessions.v1`, and enforces
     * `worktree: false` plus folder/model ceiling bounds.
     */
    async startSessionAsAgent(
        linkId: string,
        rawInput: unknown,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerStartResponse> {
        const validated = validateRelayStartInput(rawInput);
        const intentHash = hashPeerMutationIntent(validated, "agent");
        const wireBody = Buffer.from(
            JSON.stringify({
                operationKey: validated.operationKey,
                folder: validated.payload.folder,
                model: validated.payload.model,
                message: validated.payload.message,
                ...(validated.payload.title === undefined
                    ? {}
                    : { title: validated.payload.title }),
                ...(validated.payload.thinking === undefined
                    ? {}
                    : { thinking: validated.payload.thinking }),
                worktree: false,
            }),
            "utf8",
        );
        const result = await this.#executeSignedRelay({
            linkId,
            role: "agent",
            operation: "sessions.start",
            auditOp: "peer.sessions.start",
            method: "POST",
            path: "/peer/v1/sessions",
            query: "",
            rawBody: wireBody,
            requiredScope: "start",
            requiredCapabilities: [PEER_CAPABILITY_SESSIONS_V1, PEER_CAPABILITY_AGENT_SESSIONS_V1],
            maxResponseBytes: Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: true,
            acceptStatuses: new Set([200, 201]),
            mutationDedup: { operationKey: validated.operationKey, intentHash },
            preCheckLink: (view) => {
                if (view.ceiling.allowAgents !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Peer ceiling does not allow agent access on this link.",
                    );
                }

                if (view.agentsEnabled !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Agent access is switched off for this peer link.",
                    );
                }

                if (!view.ceiling.folders.includes(validated.payload.folder)) {
                    throw new PeerProtocolError(
                        "FOLDER_FORBIDDEN",
                        403,
                        "That folder label is not allowed by this peer link ceiling.",
                    );
                }

                if (!view.ceiling.models.includes(validated.payload.model)) {
                    throw new PeerProtocolError(
                        "MODEL_FORBIDDEN",
                        403,
                        "That model is not allowed by this peer link ceiling.",
                    );
                }
            },
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.sessions.start",
            () =>
                parseVerifiedStartReply(
                    result.rawBody,
                    Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
                ),
        );

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            op: "start",
            sessionId: parsed.sessionId,
            ...(parsed.submissionId === undefined ? {} : { submissionId: parsed.submissionId }),
            status: parsed.status,
            operationKey: validated.operationKey,
            openOnMachine: buildPeerOpenOnMachine(
                result.view,
                parsed.sessionId,
                result.service.allowLoopbackHttp,
            ),
        });
    }

    /**
     * Scoped agent `POST /peer/v1/sessions/:id/messages` with caller-supplied durable `operationKey`:
     * signs with `role: "agent"`, requires pinned `peer.agent.sessions.v1`, and B independently
     * enforces own-origin fencing even on Drive links.
     */
    async sendMessageAsAgent(
        linkId: string,
        sessionId: number,
        rawInput: unknown,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerMessageResponse> {
        const validated = validateRelayMessageInput(sessionId, rawInput);
        const intentHash = hashPeerMutationIntent(validated, "agent");
        const wireBody = Buffer.from(
            JSON.stringify({
                operationKey: validated.operationKey,
                text: validated.payload.text,
                mode: validated.payload.mode,
            }),
            "utf8",
        );
        const result = await this.#executeSignedRelay({
            linkId,
            role: "agent",
            operation: "sessions.message",
            auditOp: "peer.sessions.message",
            method: "POST",
            path: `/peer/v1/sessions/${validated.sessionId}/messages`,
            query: "",
            rawBody: wireBody,
            requiredScope: "message",
            requiredCapabilities: [PEER_CAPABILITY_SESSIONS_V1, PEER_CAPABILITY_AGENT_SESSIONS_V1],
            maxResponseBytes: Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: true,
            mutationDedup: { operationKey: validated.operationKey, intentHash },
            preCheckLink: (view) => {
                if (view.ceiling.allowAgents !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Peer ceiling does not allow agent access on this link.",
                    );
                }

                if (view.agentsEnabled !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Agent access is switched off for this peer link.",
                    );
                }
            },
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.sessions.message",
            () =>
                parseVerifiedMessageReply(
                    result.rawBody,
                    validated.sessionId,
                    Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
                ),
        );

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            op: "message",
            sessionId: parsed.sessionId,
            submissionId: parsed.submissionId,
            status: parsed.status,
            operationKey: validated.operationKey,
        });
    }

    /**
     * Scoped agent `POST /peer/v1/sessions/:id/stop` with caller-supplied durable `operationKey`.
     */
    async stopSessionAsAgent(
        linkId: string,
        sessionId: number,
        rawInput: unknown,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerStopResponse> {
        const validated = validateRelayStopInput(sessionId, rawInput);
        const intentHash = hashPeerMutationIntent(validated, "agent");
        const wireBody = Buffer.from(
            JSON.stringify({ operationKey: validated.operationKey }),
            "utf8",
        );
        const result = await this.#executeSignedRelay({
            linkId,
            role: "agent",
            operation: "sessions.stop",
            auditOp: "peer.sessions.stop",
            method: "POST",
            path: `/peer/v1/sessions/${validated.sessionId}/stop`,
            query: "",
            rawBody: wireBody,
            requiredScope: "stop",
            requiredCapabilities: [PEER_CAPABILITY_SESSIONS_V1, PEER_CAPABILITY_AGENT_SESSIONS_V1],
            maxResponseBytes: Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: true,
            mutationDedup: { operationKey: validated.operationKey, intentHash },
            preCheckLink: (view) => {
                if (view.ceiling.allowAgents !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Peer ceiling does not allow agent access on this link.",
                    );
                }

                if (view.agentsEnabled !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Agent access is switched off for this peer link.",
                    );
                }
            },
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.sessions.stop",
            () =>
                parseVerifiedStopReply(
                    result.rawBody,
                    validated.sessionId,
                    Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
                ),
        );

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            op: "stop",
            sessionId: parsed.sessionId,
            stopped: parsed.stopped,
            withdrawn: parsed.withdrawn,
            status: parsed.status,
            operationKey: validated.operationKey,
        });
    }

    /**
     * Scoped agent `POST /peer/v1/sessions/:id/archive` with caller-supplied durable `operationKey`.
     */
    async archiveSessionAsAgent(
        linkId: string,
        sessionId: number,
        rawInput: unknown,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerArchiveResponse> {
        const validated = validateRelayArchiveInput(sessionId, rawInput);
        const intentHash = hashPeerMutationIntent(validated, "agent");
        const wireBody = Buffer.from(
            JSON.stringify({
                operationKey: validated.operationKey,
                archived: validated.payload.archived,
            }),
            "utf8",
        );
        const result = await this.#executeSignedRelay({
            linkId,
            role: "agent",
            operation: "sessions.archive",
            auditOp: "peer.sessions.archive",
            method: "POST",
            path: `/peer/v1/sessions/${validated.sessionId}/archive`,
            query: "",
            rawBody: wireBody,
            requiredScope: "stop",
            requiredCapabilities: [PEER_CAPABILITY_SESSIONS_V1, PEER_CAPABILITY_AGENT_SESSIONS_V1],
            maxResponseBytes: Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: true,
            mutationDedup: { operationKey: validated.operationKey, intentHash },
            preCheckLink: (view) => {
                if (view.ceiling.allowAgents !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Peer ceiling does not allow agent access on this link.",
                    );
                }

                if (view.agentsEnabled !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Agent access is switched off for this peer link.",
                    );
                }
            },
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.sessions.archive",
            () =>
                parseVerifiedArchiveReply(
                    result.rawBody,
                    validated.sessionId,
                    Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
                ),
        );

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            op: "archive",
            sessionId: parsed.sessionId,
            archived: parsed.archived,
            repeating: parsed.repeating,
            status: parsed.status,
            operationKey: validated.operationKey,
        });
    }

    // ─── Internal Signed Relay Core ─────────────────────────────────────────

    async #executeSignedRelay(input: {
        readonly linkId: string;
        readonly role?: PeerCallerRole;
        readonly operation: PeerWireOperation;
        readonly auditOp: PeerAuditOp;
        readonly method: PeerHttpMethod;
        readonly path: string;
        readonly query: string;
        readonly rawBody: Uint8Array;
        readonly requiredScope: P1PeerScope;
        readonly requiredCapability?: string;
        readonly requiredCapabilities?: readonly string[];
        readonly maxResponseBytes: number;
        readonly timeoutMs: number;
        readonly signal?: AbortSignal;
        readonly isPoller: boolean;
        readonly auditSuccess: boolean;
        readonly acceptStatuses?: ReadonlySet<number>;
        readonly mutationDedup?: { readonly operationKey: string; readonly intentHash: string };
        readonly preCheckLink?: (view: OutgoingLinkView) => void;
    }): Promise<{
        readonly service: PeerService;
        readonly localPeerId: PeerId;
        readonly view: OutgoingLinkView;
        readonly actions: PeerEffectiveActions;
        readonly status: number;
        readonly rawBody: Uint8Array;
    }> {
        const callerRole: PeerCallerRole = input.role ?? "person";
        const requiredCapabilities =
            input.requiredCapabilities ??
            (input.requiredCapability === undefined ? [] : [input.requiredCapability]);
        const service = this.#requireHealthyService();
        const serviceGeneration = service.generation;
        const localPeerId = service.publicIdentity().id;

        this.#pruneStalePartitions(service, localPeerId);

        const initialView = this.#requireReadyLinkView(
            service,
            input.linkId,
            input.requiredScope,
            input.auditOp,
        );

        try {
            input.preCheckLink?.(initialView);
        } catch (error) {
            service.recordOutgoingAudit({
                event: "request.refused",
                op: input.auditOp,
                method: input.method,
                linkId: initialView.linkId,
                peerId: initialView.peerId,
                peerName: initialView.peerName,
                code: protocolCodeOf(error, "SCOPE_FORBIDDEN"),
            });

            throw error;
        }

        const expectedEndpointGeneration = initialView.endpointGeneration;
        const expectedEndpoint = initialView.endpoint;
        const expectedPeerId = initialView.peerId;
        const partKey = makePartitionKey(localPeerId, serviceGeneration, initialView);
        const existingPart = this.#partitions.get(partKey);
        const nowBefore = this.#clock.now();

        if (
            existingPart !== undefined &&
            existingPart.backoffUntil !== null &&
            nowBefore < existingPart.backoffUntil
        ) {
            service.recordOutgoingAudit({
                event: "request.refused",
                op: input.auditOp,
                method: input.method,
                linkId: initialView.linkId,
                peerId: initialView.peerId,
                peerName: initialView.peerName,
                code: "UNVERIFIED_RESPONSE",
            });

            throw new PeerProtocolError(
                "UNVERIFIED_RESPONSE",
                502,
                "Peer is temporarily in backoff after a protocol defect. Probe the peer or retry after backoff.",
            );
        }

        const dedupKey =
            input.mutationDedup === undefined
                ? undefined
                : `${partKey}:op:${input.mutationDedup.operationKey}`;

        if (dedupKey !== undefined && input.mutationDedup !== undefined) {
            const activeIntent = this.#inFlightMutations.get(dedupKey);

            if (activeIntent !== undefined) {
                const conflict = activeIntent !== input.mutationDedup.intentHash;
                const code = conflict ? "OPERATION_KEY_CONFLICT" : "OPERATION_PENDING";

                service.recordOutgoingAudit({
                    event: "request.refused",
                    op: input.auditOp,
                    method: input.method,
                    linkId: initialView.linkId,
                    peerId: initialView.peerId,
                    peerName: initialView.peerName,
                    code,
                });

                throw new PeerProtocolError(
                    code,
                    409,
                    conflict
                        ? "That operation key is already in flight with a different request."
                        : "That operation is already in progress for this link.",
                );
            }
        }

        const releaseSlot = this.#acquireRelaySlot(initialView.linkId, input.isPoller);
        const work = service.registerLinkWork(initialView.linkId);
        const combined = combineSignals(work.signal, input.signal);

        if (dedupKey !== undefined && input.mutationDedup !== undefined) {
            this.#inFlightMutations.set(dedupKey, input.mutationDedup.intentHash);
        }

        const revalidateLink = (): OutgoingLinkView => {
            this.#assertServiceGeneration(service, serviceGeneration, work.signal);

            const current = service.outgoingLinkView(initialView.linkId);

            if (current === undefined) {
                throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
            }

            if (
                !peerIdsEqual(current.peerId, expectedPeerId) ||
                current.endpointGeneration !== expectedEndpointGeneration ||
                current.endpoint !== expectedEndpoint ||
                !current.endpointProbed
            ) {
                throw new PeerProtocolError(
                    "GENERATION_MISMATCH",
                    409,
                    "Outgoing peer endpoint or probe state changed while the request was in flight.",
                );
            }

            if (
                callerRole === "agent" &&
                (current.ceiling.allowAgents !== true || current.agentsEnabled !== true)
            ) {
                throw new PeerProtocolError(
                    "ROLE_FORBIDDEN",
                    403,
                    "Agent access is disabled for this peer link.",
                );
            }

            return current;
        };

        try {
            const endpoint = normalizePeerEndpoint(initialView.endpoint, {
                allowLoopbackHttp: service.allowLoopbackHttp,
                allowTlsTerminatingTunnel: initialView.allowTlsTerminatingTunnel,
            });
            const capabilities = await this.#ensurePinnedCapabilities({
                service,
                serviceGeneration,
                localPeerId,
                view: initialView,
                endpoint,
                timeoutMs: Math.min(input.timeoutMs, this.#listTimeoutMs),
                signal: combined.signal,
                callerSignal: input.signal,
                revalidateLink,
            });
            const postCapView = revalidateLink();

            const missingCapability = !capabilities.includes(PEER_CAPABILITY_FENCE_V1)
                ? PEER_CAPABILITY_FENCE_V1
                : requiredCapabilities.find((cap) => !capabilities.includes(cap));

            if (missingCapability !== undefined) {
                service.recordOutgoingAudit({
                    event: "request.refused",
                    op: input.auditOp,
                    method: input.method,
                    role: callerRole,
                    linkId: postCapView.linkId,
                    peerId: postCapView.peerId,
                    peerName: postCapView.peerName,
                    code: "CAPABILITY_REQUIRED",
                });

                throw new PeerProtocolError(
                    "CAPABILITY_REQUIRED",
                    400,
                    `Remote peer does not advertise the required ${missingCapability} capability.`,
                );
            }

            const actions = computePeerEffectiveActions(postCapView.ceiling, capabilities);
            const { signed } = service.signOutgoingRequest({
                linkId: postCapView.linkId,
                role: callerRole,
                method: input.method,
                path: input.path,
                query: input.query,
                rawBody: input.rawBody,
            });
            const wireHeaders: Record<string, string> =
                input.rawBody.byteLength > 0
                    ? { ...signed.headers, "content-type": "application/json" }
                    : { ...signed.headers };
            let res: PeerTransportResponse;

            try {
                res = await this.#sendBounded(service, {
                    operation: input.operation,
                    endpoint,
                    method: input.method,
                    path: input.path,
                    ...(input.query === "" ? {} : { query: input.query }),
                    headers: wireHeaders,
                    rawBody: input.rawBody,
                    maxResponseBytes: input.maxResponseBytes,
                    timeoutMs: input.timeoutMs,
                    signal: combined.signal,
                });
            } catch (error) {
                const current = revalidateLink();

                if (input.signal?.aborted) {
                    throw error instanceof PeerProtocolError
                        ? error
                        : new PeerProtocolError(
                              "TRANSPORT_ABORTED",
                              503,
                              "Peer request was cancelled.",
                          );
                }

                const code = protocolCodeOf(error, "TRANSPORT_ERROR");
                const message =
                    error instanceof PeerProtocolError
                        ? error.message
                        : "Could not reach remote peer.";

                service.recordOutgoingAudit({
                    event: "request.refused",
                    op: input.auditOp,
                    method: input.method,
                    linkId: current.linkId,
                    peerId: current.peerId,
                    peerName: current.peerName,
                    code,
                });

                if (code === "TRANSPORT_TIMEOUT" || code === "TRANSPORT_ERROR") {
                    this.#recordOffline(localPeerId, serviceGeneration, current, code, message);
                } else if (isDefectCode(code)) {
                    this.#recordDefect(localPeerId, serviceGeneration, current, code, message);
                }

                throw error instanceof PeerProtocolError
                    ? error
                    : new PeerProtocolError(code, 502, message);
            }

            const current = revalidateLink();
            const okStatuses = input.acceptStatuses ?? new Set([200]);

            if (okStatuses.has(res.status)) {
                let verifiedRawBody: Uint8Array;

                try {
                    const rawContentType = Object.entries(res.headers).find(
                        ([key]) => key.toLowerCase() === "content-type",
                    )?.[1];

                    if (rawContentType !== undefined) {
                        const ct =
                            typeof rawContentType === "string"
                                ? rawContentType
                                : rawContentType.join(",");
                        const mediaType = ct.split(";", 1)[0]?.trim().toLowerCase() ?? "";

                        if (mediaType !== "application/json") {
                            throw new PeerProtocolError(
                                "UNVERIFIED_RESPONSE",
                                502,
                                "Peer response must have application/json content-type.",
                            );
                        }
                    }

                    const verified = service.verifyOutgoingResponse({
                        linkId: current.linkId,
                        requestNonce: signed.nonce,
                        method: input.method,
                        path: input.path,
                        status: res.status,
                        headers: res.headers,
                        rawBody: res.rawBody,
                        maxBodyBytes: input.maxResponseBytes,
                        expectedServiceGeneration: serviceGeneration,
                        expectedEndpointGeneration,
                        expectedEndpoint,
                    });

                    verifiedRawBody = verified.rawBody;
                } catch (error) {
                    if (isLifecycleError(error)) {
                        throw error;
                    }

                    const code = protocolCodeOf(error, "UNVERIFIED_RESPONSE");
                    const message =
                        error instanceof PeerProtocolError
                            ? error.message
                            : "Peer response failed cryptographic verification.";

                    service.recordOutgoingAudit({
                        event: "request.refused",
                        op: input.auditOp,
                        method: input.method,
                        linkId: current.linkId,
                        peerId: current.peerId,
                        peerName: current.peerName,
                        code,
                    });
                    this.#recordDefect(localPeerId, serviceGeneration, current, code, message);

                    throw new PeerProtocolError(code, 502, message);
                }

                const refreshedView = revalidateLink();

                this.#recordHealthy(localPeerId, serviceGeneration, refreshedView);

                if (input.auditSuccess) {
                    service.recordOutgoingAudit({
                        event: "request.verified",
                        op: input.auditOp,
                        method: input.method,
                        linkId: refreshedView.linkId,
                        peerId: refreshedView.peerId,
                        peerName: refreshedView.peerName,
                    });
                }

                return {
                    service,
                    localPeerId,
                    view: refreshedView,
                    actions,
                    status: res.status,
                    rawBody: verifiedRawBody,
                };
            }

            // Non-success status: verify signature strictly if present (never touch lastUsedAt).
            let signedReply = false;

            if (hasPeerSignatureHeader(res.headers)) {
                try {
                    service.verifyOutgoingResponse({
                        linkId: current.linkId,
                        requestNonce: signed.nonce,
                        method: input.method,
                        path: input.path,
                        status: res.status,
                        headers: res.headers,
                        rawBody: res.rawBody,
                        maxBodyBytes: input.maxResponseBytes,
                        expectedServiceGeneration: serviceGeneration,
                        expectedEndpointGeneration,
                        expectedEndpoint,
                        skipTouch: true,
                    });
                    signedReply = true;
                } catch (error) {
                    if (isLifecycleError(error)) {
                        throw error;
                    }

                    const code = protocolCodeOf(error, "UNVERIFIED_RESPONSE");

                    service.recordOutgoingAudit({
                        event: "request.refused",
                        op: input.auditOp,
                        method: input.method,
                        linkId: current.linkId,
                        peerId: current.peerId,
                        peerName: current.peerName,
                        code,
                    });
                    this.#recordDefect(
                        localPeerId,
                        serviceGeneration,
                        current,
                        code,
                        "Remote peer returned an invalidly signed error response.",
                    );

                    throw new PeerProtocolError(
                        code,
                        502,
                        "Remote peer returned an invalidly signed error response.",
                    );
                }
            }

            const mapped = mapRemoteErrorResponse(res.status, res.rawBody, signedReply);

            if (mapped.invalidateDiscovery) {
                this.#invalidateDiscovery(localPeerId, serviceGeneration, current);
            }

            if (mapped.protocolDefect) {
                this.#recordDefect(
                    localPeerId,
                    serviceGeneration,
                    current,
                    mapped.error.code,
                    mapped.error.message,
                );
            } else if (mapped.linkRejected) {
                this.#recordRejected(
                    localPeerId,
                    serviceGeneration,
                    current,
                    mapped.error.code,
                    mapped.error.message,
                    res.status,
                );
            }

            service.recordOutgoingAudit({
                event: "request.refused",
                op: input.auditOp,
                method: input.method,
                linkId: current.linkId,
                peerId: current.peerId,
                peerName: current.peerName,
                code: mapped.error.code,
            });

            throw mapped.error;
        } finally {
            if (dedupKey !== undefined) {
                this.#inFlightMutations.delete(dedupKey);
            }

            combined.dispose();
            work.release();
            releaseSlot();
        }
    }

    async #ensurePinnedCapabilities(input: {
        readonly service: PeerService;
        readonly serviceGeneration: number;
        readonly localPeerId: PeerId;
        readonly view: OutgoingLinkView;
        readonly endpoint: ReturnType<typeof normalizePeerEndpoint>;
        readonly timeoutMs: number;
        readonly signal: AbortSignal;
        readonly callerSignal?: AbortSignal;
        readonly revalidateLink: () => OutgoingLinkView;
    }): Promise<readonly string[]> {
        const now = this.#clock.now();
        const existing = this.#getPartition(input.localPeerId, input.serviceGeneration, input.view);

        if (
            existing?.capabilities !== undefined &&
            now - existing.capabilities.fetchedAt <= this.#capabilityCacheTtlMs
        ) {
            return existing.capabilities.list;
        }

        let descRes: PeerTransportResponse;

        try {
            descRes = await this.#sendBounded(input.service, {
                operation: "descriptor",
                endpoint: input.endpoint,
                method: "GET",
                path: "/peer/v1/descriptor",
                headers: {},
                rawBody: new Uint8Array(0),
                maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                timeoutMs: input.timeoutMs,
                signal: input.signal,
            });
        } catch (error) {
            const current = input.revalidateLink();

            if (input.callerSignal?.aborted) {
                throw error instanceof PeerProtocolError
                    ? error
                    : new PeerProtocolError(
                          "TRANSPORT_ABORTED",
                          503,
                          "Peer request was cancelled.",
                      );
            }

            const code = protocolCodeOf(error, "TRANSPORT_ERROR");
            const message =
                error instanceof PeerProtocolError
                    ? error.message
                    : "Could not fetch peer descriptor.";

            input.service.recordOutgoingAudit({
                event: "request.refused",
                op: "peer.descriptor",
                method: "GET",
                linkId: current.linkId,
                peerId: current.peerId,
                peerName: current.peerName,
                code,
            });

            if (code === "TRANSPORT_TIMEOUT" || code === "TRANSPORT_ERROR") {
                this.#recordOffline(
                    input.localPeerId,
                    input.serviceGeneration,
                    current,
                    code,
                    message,
                );
            } else if (isDefectCode(code)) {
                this.#recordDefect(
                    input.localPeerId,
                    input.serviceGeneration,
                    current,
                    code,
                    message,
                );
            }

            throw error instanceof PeerProtocolError
                ? error
                : new PeerProtocolError(code, 502, message);
        }

        const current = input.revalidateLink();

        if (descRes.status !== 200) {
            const code: PeerProtocolErrorCode = "REMOTE_REJECTED";
            const message =
                descRes.status === 404
                    ? "Remote peer has Peers disabled."
                    : "Remote peer refused descriptor request.";

            input.service.recordOutgoingAudit({
                event: "request.refused",
                op: "peer.descriptor",
                method: "GET",
                linkId: current.linkId,
                peerId: current.peerId,
                peerName: current.peerName,
                code,
            });
            this.#recordRejected(
                input.localPeerId,
                input.serviceGeneration,
                current,
                code,
                message,
                descRes.status,
            );

            throw new PeerProtocolError(code, descRes.status === 404 ? 503 : 502, message);
        }

        let pinned: ReturnType<typeof pinPeerDescriptor>;

        try {
            const untrusted = parseUntrustedDescriptor(descRes.rawBody);

            pinned = pinPeerDescriptor(untrusted, current.fingerprint, this.#clock);

            if (!peerIdsEqual(pinned.peerId, current.peerId)) {
                throw new PeerProtocolError(
                    "PEER_ID_MISMATCH",
                    401,
                    "Peer descriptor peerId does not match the pinned link.",
                );
            }
        } catch (error) {
            const code = protocolCodeOf(error, "UNVERIFIED_RESPONSE");
            const message =
                error instanceof PeerProtocolError
                    ? error.message
                    : "Peer descriptor failed fingerprint pin verification.";

            input.service.recordOutgoingAudit({
                event: "request.refused",
                op: "peer.descriptor",
                method: "GET",
                linkId: current.linkId,
                peerId: current.peerId,
                peerName: current.peerName,
                code,
            });
            this.#recordDefect(input.localPeerId, input.serviceGeneration, current, code, message);

            throw error instanceof PeerProtocolError
                ? error
                : new PeerProtocolError("UNVERIFIED_RESPONSE", 502, message);
        }

        const finalView = input.revalidateLink();
        const part = this.#getOrCreatePartition(
            input.localPeerId,
            input.serviceGeneration,
            finalView,
        );

        part.capabilities = { list: pinned.capabilities, fetchedAt: this.#clock.now() };

        return pinned.capabilities;
    }

    #parseReplyOrDefect<T>(
        localPeerId: PeerId,
        service: PeerService,
        view: OutgoingLinkView,
        auditOp: PeerAuditOp,
        parseFn: () => T,
    ): T {
        try {
            return parseFn();
        } catch (error) {
            const code = protocolCodeOf(error, "UNVERIFIED_RESPONSE");
            const message =
                error instanceof PeerProtocolError
                    ? error.message
                    : "Peer reply failed DTO validation.";

            service.recordOutgoingAudit({
                event: "request.refused",
                op: auditOp,
                linkId: view.linkId,
                peerId: view.peerId,
                peerName: view.peerName,
                code,
            });
            this.#recordDefect(localPeerId, service.generation, view, code, message);

            throw error instanceof PeerProtocolError
                ? error
                : new PeerProtocolError("UNVERIFIED_RESPONSE", 502, message);
        }
    }

    #requireReadyLinkView(
        service: PeerService,
        linkId: string,
        requiredScope: P1PeerScope,
        auditOp: PeerAuditOp,
    ): OutgoingLinkView {
        const view = service.outgoingLinkView(linkId);

        if (view === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        if (view.confirmation !== "confirmed") {
            service.recordOutgoingAudit({
                event: "request.refused",
                op: auditOp,
                linkId: view.linkId,
                peerId: view.peerId,
                peerName: view.peerName,
                code: "AWAITING_PEER_CONFIRMATION",
            });

            throw new PeerProtocolError(
                "AWAITING_PEER_CONFIRMATION",
                409,
                "Remote peer has not confirmed this link yet. Confirm it on the peer machine and probe first.",
            );
        }

        if (!view.endpointProbed) {
            service.recordOutgoingAudit({
                event: "request.refused",
                op: auditOp,
                linkId: view.linkId,
                peerId: view.peerId,
                peerName: view.peerName,
                code: "PROBE_REQUIRED",
            });

            throw new PeerProtocolError(
                "PROBE_REQUIRED",
                409,
                "A signed empty probe is required before sending content to this peer endpoint.",
            );
        }

        if (!view.ceiling.scopes.includes(requiredScope)) {
            service.recordOutgoingAudit({
                event: "request.refused",
                op: auditOp,
                linkId: view.linkId,
                peerId: view.peerId,
                peerName: view.peerName,
                code: "SCOPE_FORBIDDEN",
            });

            throw new PeerProtocolError(
                "SCOPE_FORBIDDEN",
                403,
                `Peer link ceiling does not grant the '${requiredScope}' scope.`,
            );
        }

        return view;
    }

    #acquireRelaySlot(linkId: string, isPoller: boolean): () => void {
        if (isPoller) {
            const linkCount = this.#pollersByLink.get(linkId) ?? 0;

            if (
                this.#pollersGlobal >= this.#maxPollersGlobal ||
                linkCount >= this.#maxPollersPerLink
            ) {
                throw new PeerProtocolError(
                    "RATE_LIMITED",
                    429,
                    "Too many concurrent peer event polls are open.",
                );
            }

            this.#pollersGlobal += 1;
            this.#pollersByLink.set(linkId, linkCount + 1);

            let released = false;

            return () => {
                if (released) {
                    return;
                }

                released = true;
                this.#pollersGlobal = Math.max(0, this.#pollersGlobal - 1);
                const next = (this.#pollersByLink.get(linkId) ?? 1) - 1;

                if (next > 0) {
                    this.#pollersByLink.set(linkId, next);
                } else {
                    this.#pollersByLink.delete(linkId);
                }
            };
        }

        const linkCount = this.#inFlightByLink.get(linkId) ?? 0;

        if (
            this.#inFlightGlobal >= this.#maxInFlightGlobal ||
            linkCount >= this.#maxInFlightPerLink
        ) {
            throw new PeerProtocolError(
                "RATE_LIMITED",
                429,
                "Too many concurrent peer relay requests are in flight.",
            );
        }

        this.#inFlightGlobal += 1;
        this.#inFlightByLink.set(linkId, linkCount + 1);

        let released = false;

        return () => {
            if (released) {
                return;
            }

            released = true;
            this.#inFlightGlobal = Math.max(0, this.#inFlightGlobal - 1);
            const next = (this.#inFlightByLink.get(linkId) ?? 1) - 1;

            if (next > 0) {
                this.#inFlightByLink.set(linkId, next);
            } else {
                this.#inFlightByLink.delete(linkId);
            }
        };
    }

    #buildStatusSnapshot(
        service: PeerService,
        localPeerId: PeerId,
        view: OutgoingLinkView,
    ): PeerLinkStatusSnapshot {
        const now = this.#clock.now();
        const part = this.#getPartition(localPeerId, service.generation, view);
        const caps =
            part?.capabilities !== undefined &&
            now - part.capabilities.fetchedAt <= this.#capabilityCacheTtlMs
                ? part.capabilities.list
                : null;
        const backoffUntil =
            part !== undefined && part.backoffUntil !== null && part.backoffUntil > now
                ? part.backoffUntil
                : null;
        let state: PeerLinkRelayState;

        if (view.confirmation !== "confirmed") {
            state = "awaiting_peer_owner";
        } else if (!view.endpointProbed) {
            state = "probe_required";
        } else if (backoffUntil !== null) {
            state = "degraded";
        } else if (part?.health === "offline") {
            state = "offline";
        } else if (part?.health === "rejected") {
            state = "rejected";
        } else {
            state = "ready";
        }

        return Object.freeze({
            linkId: view.linkId,
            peerId: view.peerId,
            peerName: view.peerName,
            fingerprint: view.fingerprint,
            endpointGeneration: view.endpointGeneration,
            confirmation: view.confirmation,
            endpointProbed: view.endpointProbed,
            endpointProbedAt: view.endpointProbedAt,
            tlsTerminatingTunnel: view.tlsTerminatingTunnel,
            tunnelWarning:
                view.tlsTerminatingTunnel === null
                    ? null
                    : formatTlsTunnelWarning(view.tlsTerminatingTunnel),
            state,
            ceiling: view.ceiling,
            agentsEnabled: view.agentsEnabled,
            capabilities: caps,
            actions: computePeerEffectiveActions(view.ceiling, caps),
            openOnMachine: buildPeerOpenOnMachine(view, undefined, service.allowLoopbackHttp),
            pairedAt: view.pairedAt,
            lastUsedAt: view.lastUsedAt,
            lastReachableAt: part?.lastReachableAt ?? view.endpointProbedAt ?? null,
            backoffUntil,
            lastError: part?.lastError ?? null,
            observedSpend: part?.observedSpend?.spend ?? null,
            observedSpendFetchedAt: part?.observedSpend?.fetchedAt ?? null,
        });
    }

    #getPartition(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: Pick<StoredOutgoingLink, "linkId" | "peerId" | "endpointGeneration" | "endpoint">,
    ): PartitionedLinkState | undefined {
        return this.#partitions.get(makePartitionKey(localPeerId, serviceGeneration, link));
    }

    #getOrCreatePartition(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: Pick<StoredOutgoingLink, "linkId" | "peerId" | "endpointGeneration" | "endpoint">,
    ): PartitionedLinkState {
        const key = makePartitionKey(localPeerId, serviceGeneration, link);
        let existing = this.#partitions.get(key);

        if (existing !== undefined) {
            return existing;
        }

        if (this.#partitions.size >= MAX_PEER_RELAY_CACHE_ENTRIES) {
            const oldest = this.#partitions.keys().next().value;

            if (oldest !== undefined) {
                this.#partitions.delete(oldest);
            }
        }

        existing = {
            localPeerId,
            serviceGeneration,
            linkId: link.linkId,
            peerId: link.peerId,
            endpointGeneration: link.endpointGeneration,
            endpoint: link.endpoint,
            lastReachableAt: null,
            health: "ready",
            defectCount: 0,
            backoffUntil: null,
            lastError: null,
        };
        this.#partitions.set(key, existing);

        return existing;
    }

    #pruneStalePartitions(service: PeerService, localPeerId: PeerId): void {
        const activeKeys = new Set<string>();

        for (const link of service.listOutgoingLinks()) {
            activeKeys.add(makePartitionKey(localPeerId, service.generation, link));
        }

        for (const key of [...this.#partitions.keys()]) {
            if (!activeKeys.has(key)) {
                this.#partitions.delete(key);
            }
        }
    }

    #purgeLinkPartitions(linkId: string): void {
        for (const [key, entry] of [...this.#partitions.entries()]) {
            if (entry.linkId === linkId) {
                this.#partitions.delete(key);
            }
        }
    }

    #recordHealthy(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: Pick<StoredOutgoingLink, "linkId" | "peerId" | "endpointGeneration" | "endpoint">,
    ): void {
        const part = this.#getOrCreatePartition(localPeerId, serviceGeneration, link);

        part.lastReachableAt = this.#clock.now();
        part.health = "ready";
        part.defectCount = 0;
        part.backoffUntil = null;
        part.lastError = null;
    }

    #recordOffline(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: Pick<StoredOutgoingLink, "linkId" | "peerId" | "endpointGeneration" | "endpoint">,
        code: PeerProtocolErrorCode,
        message: string,
    ): void {
        const part = this.#getOrCreatePartition(localPeerId, serviceGeneration, link);

        part.health = "offline";
        part.lastError = Object.freeze({ code, message, at: this.#clock.now() });
    }

    #recordRejected(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: Pick<StoredOutgoingLink, "linkId" | "peerId" | "endpointGeneration" | "endpoint">,
        code: PeerProtocolErrorCode,
        message: string,
        remoteStatus?: number,
    ): void {
        const part = this.#getOrCreatePartition(localPeerId, serviceGeneration, link);

        part.health = "rejected";
        part.folders = undefined;
        part.models = undefined;
        part.lastError = Object.freeze({
            code,
            message,
            at: this.#clock.now(),
            ...(remoteStatus === undefined ? {} : { remoteStatus }),
        });
    }

    #recordDefect(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: Pick<StoredOutgoingLink, "linkId" | "peerId" | "endpointGeneration" | "endpoint">,
        code: PeerProtocolErrorCode,
        message: string,
    ): void {
        const part = this.#getOrCreatePartition(localPeerId, serviceGeneration, link);
        const now = this.#clock.now();

        part.defectCount += 1;
        const delay = Math.min(
            this.#defectBackoffMaxMs,
            this.#defectBackoffBaseMs * 2 ** Math.min(part.defectCount - 1, 10),
        );

        part.health = "degraded";
        part.backoffUntil = now + delay;
        part.folders = undefined;
        part.models = undefined;
        part.lastError = Object.freeze({ code, message, at: now });
    }

    #invalidateDiscovery(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: Pick<StoredOutgoingLink, "linkId" | "peerId" | "endpointGeneration" | "endpoint">,
    ): void {
        const part = this.#getPartition(localPeerId, serviceGeneration, link);

        if (part !== undefined) {
            part.folders = undefined;
            part.models = undefined;
        }
    }

    #redactFn(): ((text: string) => string) | undefined {
        const hidden = this.#hiddenValues;

        return hidden === undefined ? undefined : (text: string) => hidden.replace(text, 0);
    }

    async #sendBounded(
        service: PeerService,
        request: PeerTransportRequest,
    ): Promise<PeerTransportResponse> {
        const validated = validateTransportRequest(request, service.allowLoopbackHttp);
        const response = await this.#transport.send(request);

        return validateTransportResponseBounds(response, validated.maxResponseBytes);
    }

    #requireHealthyService(): PeerService {
        const service = this.#getService();

        if (service === undefined) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        if (service.storageFaulted) {
            throw new PeerProtocolError("STORAGE_DAMAGED", 503, "Peer storage is faulted.");
        }

        return service;
    }

    #assertServiceGeneration(
        service: PeerService,
        expectedGeneration: number,
        workSignal?: AbortSignal,
    ): void {
        const current = this.#getService();

        if (current === undefined) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        if (current !== service || service.generation !== expectedGeneration) {
            throw new PeerProtocolError(
                "GENERATION_MISMATCH",
                409,
                "Peers state changed while the request was in flight.",
            );
        }

        if (service.storageFaulted) {
            throw new PeerProtocolError("STORAGE_DAMAGED", 503, "Peer storage is faulted.");
        }

        if (workSignal?.aborted) {
            throw new PeerProtocolError(
                "GENERATION_MISMATCH",
                409,
                "Peer operation was cancelled due to a state change.",
            );
        }
    }
}
