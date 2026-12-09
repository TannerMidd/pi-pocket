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
import type { PeerApprovalDecision, PeerApprovalItem } from "./approvals.ts";
import {
    parseUntrustedDescriptor,
    PEER_CAPABILITY_AGENT_DELEGATION_V1,
    PEER_CAPABILITY_AGENT_ORCHESTRATE_V1,
    PEER_CAPABILITY_AGENT_READ_V1,
    PEER_CAPABILITY_AGENT_SESSIONS_V1,
    PEER_CAPABILITY_APPROVE_V1,
    PEER_CAPABILITY_EVENTS_V1,
    PEER_CAPABILITY_FENCE_V1,
    PEER_CAPABILITY_READ_V1,
    PEER_CAPABILITY_SANDBOX_ONLY_V1,
    PEER_CAPABILITY_SESSIONS_V1,
    PEER_CAPABILITY_SPEND_V1,
    PEER_CAPABILITY_TRANSFER_V1,
    PEER_CAPABILITY_WORKTREE_V1,
    type PeerCeiling,
    type PeerScope,
    pinPeerDescriptor,
} from "./descriptor.ts";
import {
    normalizePeerEndpoint,
    type PeerEndpointTransport,
    type PeerHeaderMap,
    type PeerHttpMethod,
} from "./endpoint.ts";
import type { PeerFolderDescriptor } from "./fence.ts";
import { type PeerFingerprint, type PeerId, peerIdsEqual } from "./identity.ts";
import {
    assertAllowedKeys,
    type Clock,
    decodeBase64Url,
    isLowerHex32,
    isPlainRecord,
    MAX_DESCRIPTOR_BYTES,
    MAX_PAIR_RESPONSE_BYTES,
    MAX_PEER_APPROVAL_DECIDE_RESPONSE_BYTES,
    MAX_PEER_APPROVALS_RESPONSE_BYTES,
    MAX_PEER_CURSOR_LENGTH,
    MAX_PEER_DISCOVERY_RESPONSE_BYTES,
    MAX_PEER_EVENT_POLL_WAIT_MS,
    MAX_PEER_MESSAGE_BODY_BYTES,
    MAX_PEER_MUTATION_RESPONSE_BYTES,
    MAX_PEER_RELAY_CACHE_ENTRIES,
    MAX_PEER_RETRY_AFTER_MS,
    MAX_PEER_SPEND_RESPONSE_BYTES,
    MAX_PEER_START_BODY_BYTES,
    MAX_PEER_TRANSFER_BODY_BYTES,
    MAX_PEER_TRANSFER_RESPONSE_BYTES,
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
import type {
    PeerModelDescriptor,
    PeerSessionSpendPoint,
    PeerStateEvent,
    PeerTranscriptEntry,
} from "./projection.ts";
import {
    buildCanonicalApprovalsQuery,
    buildCanonicalEntriesQuery,
    buildCanonicalEventsQuery,
    buildPeerOpenOnMachine,
    computePeerEffectiveActions,
    enrichRelayedSessionSummary,
    mapRemoteErrorResponse,
    parsePeerRetryAfterMs,
    parseVerifiedApprovalDecideReply,
    parseVerifiedApprovalsReply,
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
    parseVerifiedTransferReply,
    type PeerEffectiveActions,
    type PeerMutationOutcomeStatus,
    type PeerObservedSpend,
    type PeerOpenOnMachine,
    type RelayedPeerSessionSummary,
    validateRelayApprovalDecideInput,
    validateRelayArchiveInput,
    validateRelayMessageInput,
    validateRelayStartInput,
    validateRelayStopInput,
} from "./relay-codec.ts";
import type { OutgoingLinkView, PeerService } from "./service.ts";
import {
    hashPeerTransferIntent,
    MAX_PEER_TRANSFER_RECONCILE_BODY_BYTES,
    type PeerTransferWireRequest,
    validatePeerTransferReceiptLookupWireReply,
    validatePeerTransferReceiptLookupWireRequest,
    validatePeerTransferWireRequest,
} from "./transfer-contract.ts";
import {
    type PeerTlsPin,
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
    /** Optional non-blocking hook called when an outgoing link's runtime state or pairing changes. */
    readonly onLinkStateChange?: (linkId: string) => void;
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
          readonly retryAfterMs?: number;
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
    readonly transportMode: PeerEndpointTransport;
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
        readonly canApprove: boolean;
    };
}

export type RelayedPeerApprovalItem = PeerApprovalItem & {
    readonly openOnMachine: PeerOpenOnMachine;
};

export interface RelayedPeerApprovalsResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly approvals: readonly RelayedPeerApprovalItem[];
    readonly truncated: boolean;
}

export interface RelayedPeerApprovalDecideResponse {
    readonly ok: true;
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly sessionId: number;
    readonly decision: PeerApprovalDecision;
    readonly status: "decided";
}

export interface RelayedPeerEventsResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly events: readonly PeerStateEvent[];
    readonly nextCursor: string;
    readonly hasMore: boolean;
    readonly reset: boolean;
    readonly sessionSpend?: readonly PeerSessionSpendPoint[];
}

export interface RelayedPeerFoldersResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly folders: readonly PeerFolderDescriptor[];
    readonly canWorktree: boolean;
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
    readonly worktreeBranch?: string;
    readonly sandboxed?: true;
    readonly status: PeerMutationOutcomeStatus;
    readonly operationKey: string;
    readonly openOnMachine: PeerOpenOnMachine;
}

export interface RelayedPeerTransferResponse {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly op: "transfer";
    readonly sessionId: number;
    readonly importedEntries: number;
    readonly worktreeBranch?: string;
    readonly status: "executed" | "replayed";
    readonly operationKey: string;
    readonly openOnMachine: PeerOpenOnMachine;
}

export type RelayedPeerTransferReceiptResponse =
    | {
          readonly found: true;
          readonly linkId: string;
          readonly peerId: PeerId;
          readonly peerName: string;
          readonly op: "transfer";
          readonly sessionId: number;
          readonly importedEntries: number;
          readonly worktreeBranch?: string;
          readonly status: "replayed";
          readonly operationKey: string;
          readonly openOnMachine: PeerOpenOnMachine;
      }
    | {
          readonly found: false;
          readonly linkId: string;
          readonly peerId: PeerId;
          readonly peerName: string;
          readonly op: "transfer";
          readonly status: "not_found";
          readonly operationKey: string;
      };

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
    readonly transportMode: PeerEndpointTransport;
    readonly endpoint: string;
    capabilities?: { readonly list: readonly string[]; readonly fetchedAt: number };
    folders?: { readonly list: readonly PeerFolderDescriptor[]; readonly fetchedAt: number };
    models?: { readonly list: readonly PeerModelDescriptor[]; readonly fetchedAt: number };
    observedSpend?: { readonly spend: PeerObservedSpend; readonly fetchedAt: number };
    agentSessionsCache?: {
        readonly response: RelayedPeerSessionsResponse;
        readonly fetchedAt: number;
    };
    lastReachableAt: number | null;
    health: "ready" | "offline" | "rejected" | "degraded";
    defectCount: number;
    backoffUntil: number | null;
    rateLimitUntil: number | null;
    lastAgentPollEmptyAt: number | null;
    recentOutboundAt: number[];
    lastError: PeerLinkStatusError | null;
}

interface CoalescedFlight<T> {
    readonly controller: AbortController;
    readonly promise: Promise<T>;
    waiters: number;
}

interface ParsedV2EventCursor {
    readonly epoch: string;
    readonly seq: number;
}

interface AgentEventMuxWaiter {
    readonly rawCursor: string | undefined;
    readonly parsedCursor: ParsedV2EventCursor | undefined;
    readonly limit: number | undefined;
    readonly waitMs: number;
    readonly timeoutMs: number | undefined;
    readonly resolve: (value: RelayedPeerEventsResponse) => void;
    readonly reject: (error: unknown) => void;
    readonly cleanup: () => void;
    settled: boolean;
}

interface AgentEventMuxActive {
    readonly rawCursor: string | undefined;
    readonly parsedCursor: ParsedV2EventCursor | undefined;
    readonly controller: AbortController;
    readonly waiters: Set<AgentEventMuxWaiter>;
}

interface AgentEventMuxPending {
    timer: ReturnType<typeof setTimeout> | undefined;
    readonly waiters: Set<AgentEventMuxWaiter>;
    readonly cancel: () => void;
}

interface AgentEventLinkMux {
    active: AgentEventMuxActive | undefined;
    pending: AgentEventMuxPending | undefined;
}

const DURABLE_V2_CURSOR_KEYS = new Set(["v", "e", "l", "s"]);
const EPOCH_RE = /^[a-f0-9]{16,64}$/;
const AGENT_PACER_WINDOW_MS = 60_000;
const AGENT_PACER_SOFT_LIMIT = 20;
const AGENT_PACER_HARD_LIMIT = 26;

function parseDurableV2Cursor(
    raw: string | undefined,
    expectedLinkId: string,
): ParsedV2EventCursor | undefined {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_PEER_CURSOR_LENGTH) {
        return undefined;
    }

    try {
        const bytes = decodeBase64Url(raw, "Event cursor", {
            minBytes: 8,
            maxBytes: MAX_PEER_CURSOR_LENGTH,
        });
        const parsed = parseBoundedJson(bytes, MAX_PEER_CURSOR_LENGTH, "Event cursor");

        if (!isPlainRecord(parsed)) {
            return undefined;
        }

        assertAllowedKeys(parsed, DURABLE_V2_CURSOR_KEYS, "Event cursor");

        if (
            parsed.v !== 2 ||
            typeof parsed.e !== "string" ||
            !EPOCH_RE.test(parsed.e) ||
            !isLowerHex32(parsed.l) ||
            parsed.l !== expectedLinkId ||
            typeof parsed.s !== "number" ||
            !Number.isSafeInteger(parsed.s) ||
            parsed.s < 0
        ) {
            return undefined;
        }

        return { epoch: parsed.e, seq: parsed.s };
    } catch {
        return undefined;
    }
}

function isCompatibleMuxCursor(
    activeRaw: string | undefined,
    activeParsed: ParsedV2EventCursor | undefined,
    waiterRaw: string | undefined,
    waiterParsed: ParsedV2EventCursor | undefined,
): boolean {
    if (waiterRaw === activeRaw) {
        return true;
    }

    if (activeRaw === undefined && waiterParsed !== undefined) {
        return true;
    }

    return (
        activeParsed !== undefined &&
        waiterParsed !== undefined &&
        activeParsed.epoch === waiterParsed.epoch &&
        waiterParsed.seq >= activeParsed.seq
    );
}

function projectMuxEventsForWaiter(
    response: RelayedPeerEventsResponse,
    activeRaw: string | undefined,
    waiterRaw: string | undefined,
    waiterParsed: ParsedV2EventCursor | undefined,
    linkId: string,
): RelayedPeerEventsResponse {
    if (waiterRaw === activeRaw || waiterParsed === undefined) {
        return response;
    }

    const nextParsed = parseDurableV2Cursor(response.nextCursor, linkId);

    if (nextParsed === undefined || nextParsed.epoch !== waiterParsed.epoch) {
        return response;
    }

    if (waiterParsed.seq > nextParsed.seq) {
        if (response.hasMore) {
            return Object.freeze({
                ...response,
                events: Object.freeze([]),
                nextCursor: waiterRaw!,
                reset: false,
            });
        }

        return response;
    }

    const filteredEvents = Object.freeze(response.events.filter((ev) => ev.seq > waiterParsed.seq));
    const reset =
        response.reset &&
        !(response.events.length > 0 && response.events[0]!.seq <= waiterParsed.seq + 1);

    return Object.freeze({
        ...response,
        events: filteredEvents,
        reset,
    });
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

function parseSignedPeerErrorCode(rawBody: Uint8Array): string | undefined {
    try {
        const parsed = parseBoundedJson(rawBody, MAX_PROBE_RESPONSE_BYTES, "Peer error response");

        if (isPlainRecord(parsed) && typeof parsed.code === "string") {
            return parsed.code;
        }
    } catch {
        return undefined;
    }

    return undefined;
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

type PartitionLinkKeyInput = Pick<
    StoredOutgoingLink,
    "linkId" | "peerId" | "endpointGeneration" | "endpoint" | "transportMode"
>;

function makePartitionKey(
    localPeerId: PeerId,
    serviceGeneration: number,
    link: PartitionLinkKeyInput,
): string {
    return `${localPeerId}:${serviceGeneration}:${link.linkId}:${link.peerId}:${link.endpointGeneration}:${link.transportMode}:${link.endpoint}`;
}

function tlsPinFor(
    transportMode: PeerEndpointTransport,
    fingerprint: PeerFingerprint,
): PeerTlsPin | undefined {
    return transportMode === "tailnet-pin" ? { mode: "peer_key_pin", fingerprint } : undefined;
}

export class PeerClient {
    readonly #getService: () => PeerService | undefined;
    readonly #transport: PeerTransport;
    readonly #clock: Clock;
    readonly #hiddenValues: Pick<HiddenValues, "replace"> | undefined;
    readonly #onLinkStateChange: ((linkId: string) => void) | undefined;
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
    readonly #agentPollersByLink = new Map<string, number>();
    readonly #inFlightMutations = new Map<string, string>();
    readonly #inFlightProbes = new Map<string, CoalescedFlight<OutboundProbeResult>>();
    readonly #inFlightCapabilities = new Map<string, CoalescedFlight<readonly string[]>>();
    readonly #inFlightAgentLists = new Map<string, CoalescedFlight<RelayedPeerSessionsResponse>>();
    readonly #inFlightAgentCatchups = new Map<string, CoalescedFlight<RelayedPeerEventsResponse>>();
    readonly #agentEventMux = new Map<string, AgentEventLinkMux>();
    #inFlightGlobal = 0;
    #pollersGlobal = 0;
    #agentPollersGlobal = 0;

    constructor(options: PeerClientOptions) {
        this.#getService = options.getService;
        this.#transport = options.transport;
        this.#clock = options.clock ?? SYSTEM_CLOCK;
        this.#hiddenValues = options.hiddenValues;
        this.#onLinkStateChange = options.onLinkStateChange;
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
        this.#abortAllCoalesced();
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
                allowLoopbackPeerPin: service.allowLoopbackPeerPin,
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
        const pairTlsPin = tlsPinFor(parsedPairing.transportMode, parsedPairing.fingerprint);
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
                ...(pairTlsPin === undefined ? {} : { tlsPin: pairTlsPin }),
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

            if (combined.signal.aborted) {
                throw new PeerProtocolError(
                    "TRANSPORT_ABORTED",
                    503,
                    "Peer pairing was cancelled.",
                );
            }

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
                    ...(pairTlsPin === undefined ? {} : { tlsPin: pairTlsPin }),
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

                if (combined.signal.aborted) {
                    throw new PeerProtocolError(
                        "TRANSPORT_ABORTED",
                        503,
                        "Peer pairing was cancelled.",
                    );
                }

                const saved = service.saveOutgoingLink(verified, {
                    allowTlsTerminatingTunnel: allowTunnel,
                    transportMode: parsedPairing.transportMode,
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
                this.#recordOutboundRequest(localPeerId, serviceGeneration, saved, 2);
                this.#notifyLinkStateChange(saved.linkId);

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
                !service.storageFaulted &&
                !work.signal.aborted
            ) {
                service.recordOutgoingAudit({
                    event: "pairing.failed",
                    op: stage,
                    method: stage === "peer.descriptor" ? "GET" : "POST",
                    code: protocolCodeOf(error, "TRANSPORT_ERROR"),
                });

                throw error;
            }

            if (error instanceof PeerProtocolError && error.code === "TRANSPORT_ABORTED") {
                this.#assertServiceGeneration(service, serviceGeneration, work.signal);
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
        const initialLink = service.outgoingLinkView(linkId);

        if (initialLink === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        const partKey = makePartitionKey(localPeerId, serviceGeneration, initialLink);
        const rateLimitRemaining = this.#activeRateLimitRemainingMs(partKey);

        if (rateLimitRemaining !== undefined) {
            return Object.freeze({
                ok: false,
                outcome: "rejected",
                link: initialLink,
                endpointGeneration: initialLink.endpointGeneration,
                status: 429,
                signed: false,
                code: "RATE_LIMITED",
                message: "Remote peer rate limit cooldown active.",
                retryAfterMs: rateLimitRemaining,
            });
        }

        return this.#coalesceFlight(this.#inFlightProbes, partKey, options.signal, (sharedSignal) =>
            this.#probeOnce(linkId, {
                signal: sharedSignal,
                timeoutMs: options.timeoutMs,
            }),
        );
    }

    async #probeOnce(
        linkId: string,
        options: PeerClientCallOptions = {},
    ): Promise<OutboundProbeResult> {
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
            allowLoopbackPeerPin: service.allowLoopbackPeerPin,
            allowTlsTerminatingTunnel: link.allowTlsTerminatingTunnel,
            transportMode: link.transportMode,
        });
        const probeTlsPin = tlsPinFor(link.transportMode, link.fingerprint);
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

            this.#recordOutboundRequest(localPeerId, serviceGeneration, link);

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
                    ...(probeTlsPin === undefined ? {} : { tlsPin: probeTlsPin }),
                });
            } catch (error) {
                const current = revalidateCurrentLink();

                // Caller cancelled (e.g. browser disconnected) while link remained valid.
                if (options.signal?.aborted || combined.signal.aborted) {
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

            if (combined.signal.aborted) {
                throw new PeerProtocolError("TRANSPORT_ABORTED", 503, "Peer probe cancelled.");
            }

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

                const wasAlreadyProbed = current.endpointProbed === true;
                const updated = service.recordOutgoingProbeVerified({
                    linkId: link.linkId,
                    expectedServiceGeneration: serviceGeneration,
                    expectedEndpointGeneration,
                    expectedEndpoint,
                });

                this.#recordHealthy(localPeerId, serviceGeneration, updated);
                this.#notifyLinkStateChange(updated.linkId);

                if (wasAlreadyProbed && !combined.signal.aborted) {
                    await this.#refreshCapabilitiesAfterProbe({
                        service,
                        serviceGeneration,
                        localPeerId,
                        view: updated,
                        endpoint,
                        timeoutMs,
                        signal: combined.signal,
                        revalidateLink: revalidateCurrentLink,
                    });
                }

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

            // Authenticated owner decline of a pending pairing: accepted ONLY when cryptographically
            // signed by B's pinned Ed25519 key (bound to A's probe nonce, linkId, status 403, and body).
            // Unsigned 403s or unrelated 401s can never spoof a specific owner decline.
            if (
                signedReply &&
                res.status === 403 &&
                current.confirmation === "awaiting_peer_owner" &&
                parseSignedPeerErrorCode(res.rawBody) === "PAIRING_REJECTED"
            ) {
                const message = `${current.peerName}'s owner declined this pairing request.`;

                service.recordOutgoingAudit({
                    event: "request.refused",
                    op: "peer.probe",
                    method: "POST",
                    linkId: current.linkId,
                    peerId: current.peerId,
                    peerName: current.peerName,
                    code: "PAIRING_REJECTED",
                });
                this.#recordRejected(
                    localPeerId,
                    serviceGeneration,
                    current,
                    "PAIRING_REJECTED",
                    message,
                    res.status,
                );

                return Object.freeze({
                    ok: false,
                    outcome: "rejected",
                    link: current,
                    endpointGeneration: expectedEndpointGeneration,
                    status: res.status,
                    signed: true,
                    code: "PAIRING_REJECTED",
                    message,
                });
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

            const retryAfterMs = parsePeerRetryAfterMs(res.headers, this.#clock.now());

            if (res.status === 429 || (res.status === 503 && retryAfterMs !== undefined)) {
                const code: PeerProtocolErrorCode =
                    res.status === 429 ? "RATE_LIMITED" : "REMOTE_REJECTED";
                const message =
                    res.status === 429
                        ? "Remote peer rate limit exceeded."
                        : "Remote peer is temporarily unavailable.";

                service.recordOutgoingAudit({
                    event: "request.refused",
                    op: "peer.probe",
                    method: "POST",
                    linkId: current.linkId,
                    peerId: current.peerId,
                    peerName: current.peerName,
                    code,
                });
                this.#recordRateLimited(localPeerId, serviceGeneration, current, retryAfterMs);

                return Object.freeze({
                    ok: false,
                    outcome: "rejected",
                    link: current,
                    endpointGeneration: expectedEndpointGeneration,
                    status: res.status,
                    signed: signedReply,
                    code,
                    message,
                    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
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
        if (options.signal?.aborted) {
            throw new PeerProtocolError("TRANSPORT_ABORTED", 503, "Peer unlink was cancelled.");
        }

        const service = this.#getService();

        if (service === undefined) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        const removed = service.revokeOutgoingLinkAndSignUnlink(linkId);

        if (removed === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        this.#purgeLinkPartitions(linkId);
        this.#notifyLinkStateChange(linkId);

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
            allowLoopbackPeerPin: service.allowLoopbackPeerPin,
            allowTlsTerminatingTunnel: link.allowTlsTerminatingTunnel,
            transportMode: link.transportMode,
        });
        const unlinkTlsPin = tlsPinFor(link.transportMode, link.fingerprint);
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
                    ...(unlinkTlsPin === undefined ? {} : { tlsPin: unlinkTlsPin }),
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
                canApprove: actions.canApprove,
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
            ...(parsed.sessionSpend === undefined ? {} : { sessionSpend: parsed.sessionSpend }),
        });
    }

    /**
     * Scoped agent durable long-poll `GET /peer/v1/events?cursor=&limit=&waitMs=` for remote
     * worker followers (§F, rules 45, 46). Multiplexes and paces all concurrent followers on the
     * same verified link partition onto at most one shared long-poll and honors 429/Retry-After.
     */
    async pollEventsAsAgent(
        linkId: string,
        options: PeerClientCallOptions & {
            readonly cursor?: string;
            readonly limit?: number;
            readonly waitMs?: number;
        } = {},
    ): Promise<RelayedPeerEventsResponse> {
        const { waitMs } = buildCanonicalEventsQuery(
            {
                cursor: options.cursor,
                limit: options.limit,
                waitMs: options.waitMs,
            },
            MAX_PEER_EVENT_POLL_WAIT_MS,
        );
        const service = this.#requireHealthyService();
        const serviceGeneration = service.generation;
        const localPeerId = service.publicIdentity().id;

        this.#pruneStalePartitions(service, localPeerId);

        const initialView = this.#requireReadyLinkView(service, linkId, "list", "peer.events");

        if (initialView.ceiling.allowAgents !== true) {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Peer ceiling does not allow agent access on this link.",
            );
        }

        if (initialView.agentsEnabled !== true) {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Agent access is switched off for this peer link.",
            );
        }

        const partKey = makePartitionKey(localPeerId, serviceGeneration, initialView);
        const rateLimitRemaining = this.#activeRateLimitRemainingMs(partKey);

        if (rateLimitRemaining !== undefined) {
            throw new PeerProtocolError(
                "RATE_LIMITED",
                429,
                "Remote peer rate limit cooldown active.",
                { retryAfterMs: rateLimitRemaining },
            );
        }

        const expectedEndpointGeneration = initialView.endpointGeneration;
        const expectedEndpoint = initialView.endpoint;
        const expectedPeerId = initialView.peerId;

        const verifyAfterAwait = (): void => {
            this.#assertServiceGeneration(service, serviceGeneration);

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
                    "Outgoing peer endpoint or probe state changed while polling.",
                );
            }

            if (current.ceiling.allowAgents !== true || current.agentsEnabled !== true) {
                throw new PeerProtocolError(
                    "ROLE_FORBIDDEN",
                    403,
                    "Agent access is disabled for this peer link.",
                );
            }
        };

        const rawCursor =
            options.cursor !== undefined && options.cursor !== "" ? options.cursor : undefined;
        let response: RelayedPeerEventsResponse;

        if (waitMs === 0) {
            const catchupKey = `${partKey}:c:${rawCursor ?? ""}`;

            response = await this.#coalesceFlight(
                this.#inFlightAgentCatchups,
                catchupKey,
                options.signal,
                (sharedSignal) =>
                    this.#pollEventsAsAgentDirect(initialView.linkId, {
                        ...(rawCursor === undefined ? {} : { cursor: rawCursor }),
                        ...(options.limit === undefined ? {} : { limit: options.limit }),
                        waitMs: 0,
                        timeoutMs: options.timeoutMs,
                        signal: sharedSignal,
                    }),
            );
        } else {
            response = await this.#pollAgentEventsMultiplexed({
                service,
                serviceGeneration,
                localPeerId,
                view: initialView,
                partKey,
                rawCursor,
                limit: options.limit,
                waitMs,
                timeoutMs: options.timeoutMs,
                signal: options.signal,
            });
        }

        verifyAfterAwait();

        return response;
    }

    async #pollEventsAsAgentDirect(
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
            role: "agent",
            operation: "events",
            auditOp: "peer.events",
            method: "GET",
            path: "/peer/v1/events",
            query,
            rawBody: new Uint8Array(0),
            requiredScope: "list",
            requiredCapabilities: [PEER_CAPABILITY_EVENTS_V1, PEER_CAPABILITY_AGENT_ORCHESTRATE_V1],
            maxResponseBytes: this.#maxResponseBytes,
            timeoutMs: Math.min(options.timeoutMs ?? defaultTimeout, PEER_MAX_TIMEOUT_MS),
            signal: options.signal,
            isPoller: waitMs > 0,
            isAgentPoller: waitMs > 0,
            auditSuccess: false,
            preCheckLink: (linkView) => {
                if (linkView.ceiling.allowAgents !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Peer ceiling does not allow agent access on this link.",
                    );
                }

                if (linkView.agentsEnabled !== true) {
                    throw new PeerProtocolError(
                        "ROLE_FORBIDDEN",
                        403,
                        "Agent access is switched off for this peer link.",
                    );
                }
            },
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
            ...(parsed.sessionSpend === undefined ? {} : { sessionSpend: parsed.sessionSpend }),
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
            const canWorktree = computePeerEffectiveActions(
                view.ceiling,
                part.capabilities.list,
            ).canWorktree;
            const effectiveFolders = canWorktree
                ? part.folders.list
                : Object.freeze(
                      part.folders.list.map((item) => Object.freeze({ label: item.label })),
                  );

            return Object.freeze({
                linkId: view.linkId,
                peerId: view.peerId,
                peerName: view.peerName,
                folders: effectiveFolders,
                canWorktree,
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
        const canWorktree = computePeerEffectiveActions(
            result.view.ceiling,
            latestPart.capabilities?.list ?? null,
        ).canWorktree;
        const effectiveFolders = canWorktree
            ? parsed.folders
            : Object.freeze(parsed.folders.map((item) => Object.freeze({ label: item.label })));

        latestPart.folders = { list: effectiveFolders, fetchedAt };

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            folders: effectiveFolders,
            canWorktree,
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

        if (validated.payload.delegation !== undefined) {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Structured delegation is only permitted for agent requests.",
            );
        }

        const intentHash = hashPeerMutationIntent(validated);
        const isSandbox = validated.payload.sandbox === true;
        const wireBody = Buffer.from(
            JSON.stringify({
                operationKey: validated.operationKey,
                ...(isSandbox ? { sandbox: true } : { folder: validated.payload.folder }),
                model: validated.payload.model,
                message: validated.payload.message,
                ...(validated.payload.title === undefined
                    ? {}
                    : { title: validated.payload.title }),
                ...(validated.payload.thinking === undefined
                    ? {}
                    : { thinking: validated.payload.thinking }),
                ...(isSandbox ? {} : { worktree: validated.payload.worktree }),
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
            requiredCapabilities: isSandbox
                ? [PEER_CAPABILITY_SESSIONS_V1, PEER_CAPABILITY_SANDBOX_ONLY_V1]
                : validated.payload.worktree
                  ? [PEER_CAPABILITY_SESSIONS_V1, PEER_CAPABILITY_WORKTREE_V1]
                  : [PEER_CAPABILITY_SESSIONS_V1],
            maxResponseBytes: Math.min(MAX_PEER_MUTATION_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: true,
            acceptStatuses: new Set([200, 201]),
            mutationDedup: { operationKey: validated.operationKey, intentHash },
            preCheckLink: (view) => {
                if (view.ceiling.sandboxOnly === true) {
                    if (!isSandbox) {
                        throw new PeerProtocolError(
                            "CAPABILITY_REQUIRED",
                            403,
                            "Sandbox-only peer links require sandbox: true on start requests.",
                        );
                    }
                } else {
                    if (isSandbox) {
                        throw new PeerProtocolError(
                            "WORKSPACE_FORBIDDEN",
                            403,
                            "Sandbox execution is only permitted on sandbox-only peer links.",
                        );
                    }

                    if (validated.payload.worktree && view.ceiling.allowWorktree !== true) {
                        throw new PeerProtocolError(
                            "SCOPE_FORBIDDEN",
                            403,
                            "This peer link does not grant git worktree starts.",
                        );
                    }

                    if (!view.ceiling.folders.includes(validated.payload.folder!)) {
                        throw new PeerProtocolError(
                            "FOLDER_FORBIDDEN",
                            403,
                            "That folder label is not allowed by this peer link ceiling.",
                        );
                    }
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

        this.#invalidateAgentListCache(result.localPeerId, result.service.generation, result.view);

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            op: "start",
            sessionId: parsed.sessionId,
            ...(parsed.submissionId === undefined ? {} : { submissionId: parsed.submissionId }),
            ...(parsed.worktreeBranch === undefined
                ? {}
                : { worktreeBranch: parsed.worktreeBranch }),
            ...(parsed.sandboxed === true ? { sandboxed: true } : {}),
            status: parsed.status,
            operationKey: validated.operationKey,
            openOnMachine: buildPeerOpenOnMachine(
                result.view,
                parsed.sessionId,
                result.service.allowLoopbackHttp,
            ),
        });
    }

    /** Relay `POST /peer/v1/sessions/transfer` for an owner-confirmed idle session move. */
    async transferSession(
        linkId: string,
        rawInput: PeerTransferWireRequest | unknown,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerTransferResponse> {
        const validated = validatePeerTransferWireRequest(rawInput);
        const intentHash = hashPeerTransferIntent(validated, "person");
        const wireBody = Buffer.from(
            JSON.stringify({
                operationKey: validated.operationKey,
                folder: validated.folder,
                model: validated.model,
                ...(validated.thinking === undefined ? {} : { thinking: validated.thinking }),
                payload: validated.payload,
            }),
            "utf8",
        );

        if (wireBody.byteLength > MAX_PEER_TRANSFER_BODY_BYTES) {
            throw new PeerProtocolError(
                "SIZE_LIMIT",
                413,
                `Transfer request exceeds the ${MAX_PEER_TRANSFER_BODY_BYTES}-byte limit.`,
            );
        }

        const hasGit = validated.payload.git !== null;
        const result = await this.#executeSignedRelay({
            linkId,
            operation: "sessions.transfer",
            auditOp: "peer.sessions.transfer",
            method: "POST",
            path: "/peer/v1/sessions/transfer",
            query: "",
            rawBody: wireBody,
            maxRequestBytes: MAX_PEER_TRANSFER_BODY_BYTES,
            requiredScope: "start",
            requiredCapabilities: hasGit
                ? [PEER_CAPABILITY_TRANSFER_V1, PEER_CAPABILITY_WORKTREE_V1]
                : [PEER_CAPABILITY_TRANSFER_V1],
            maxResponseBytes: Math.min(MAX_PEER_TRANSFER_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? Math.max(this.#actionTimeoutMs, 30_000),
            signal: options.signal,
            isPoller: false,
            auditSuccess: true,
            acceptStatuses: new Set([200, 201]),
            mutationDedup: { operationKey: validated.operationKey, intentHash },
            preCheckLink: (view) => {
                if (view.ceiling.sandboxOnly === true) {
                    throw new PeerProtocolError(
                        "WORKSPACE_FORBIDDEN",
                        403,
                        "Session transfer to a sandbox-only peer link is not supported.",
                    );
                }

                if (view.ceiling.allowTransfer !== true) {
                    throw new PeerProtocolError(
                        "SCOPE_FORBIDDEN",
                        403,
                        "This peer link does not grant session transfers.",
                    );
                }

                if (hasGit && view.ceiling.allowWorktree !== true) {
                    throw new PeerProtocolError(
                        "SCOPE_FORBIDDEN",
                        403,
                        "This peer link does not grant git worktrees for Git-state transfers.",
                    );
                }

                if (!view.ceiling.folders.includes(validated.folder)) {
                    throw new PeerProtocolError(
                        "FOLDER_FORBIDDEN",
                        403,
                        "That folder label is not allowed by this peer link ceiling.",
                    );
                }

                if (!view.ceiling.models.includes(validated.model)) {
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
            "peer.sessions.transfer",
            () =>
                parseVerifiedTransferReply(
                    result.rawBody,
                    Math.min(MAX_PEER_TRANSFER_RESPONSE_BYTES, this.#maxResponseBytes),
                ),
        );

        this.#invalidateAgentListCache(result.localPeerId, result.service.generation, result.view);

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            op: "transfer",
            sessionId: parsed.sessionId,
            importedEntries: parsed.importedEntries,
            ...(parsed.worktreeBranch === undefined
                ? {}
                : { worktreeBranch: parsed.worktreeBranch }),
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
     * Strictly read-only signed receipt reconciliation over `POST /peer/v1/sessions/transfer`
     * (`mode: "reconcile"`). Never resends raw payloads and never creates a destination session.
     */
    async reconcileTransferReceipt(
        linkId: string,
        rawInput: { readonly operationKey: string; readonly intentHash: string } | unknown,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerTransferReceiptResponse> {
        const lookupInput = isPlainRecord(rawInput) ? { mode: "reconcile", ...rawInput } : rawInput;
        const validated = validatePeerTransferReceiptLookupWireRequest(lookupInput);
        const wireBody = Buffer.from(
            JSON.stringify({
                mode: "reconcile",
                operationKey: validated.operationKey,
                intentHash: validated.intentHash,
            }),
            "utf8",
        );

        if (wireBody.byteLength > MAX_PEER_TRANSFER_RECONCILE_BODY_BYTES) {
            throw new PeerProtocolError(
                "SIZE_LIMIT",
                413,
                `Transfer receipt lookup exceeds the ${MAX_PEER_TRANSFER_RECONCILE_BODY_BYTES}-byte limit.`,
            );
        }

        const result = await this.#executeSignedRelay({
            linkId,
            role: "person",
            operation: "sessions.transfer",
            auditOp: "peer.sessions.transfer",
            method: "POST",
            path: "/peer/v1/sessions/transfer",
            query: "",
            rawBody: wireBody,
            maxRequestBytes: MAX_PEER_TRANSFER_RECONCILE_BODY_BYTES,
            requiredScope: "start",
            requiredCapabilities: [PEER_CAPABILITY_TRANSFER_V1],
            maxResponseBytes: Math.min(MAX_PEER_TRANSFER_RESPONSE_BYTES, this.#maxResponseBytes),
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: true,
            acceptStatuses: new Set([200]),
            mutationDedup: {
                operationKey: validated.operationKey,
                intentHash: validated.intentHash,
            },
            preCheckLink: (view) => {
                if (view.ceiling.sandboxOnly === true) {
                    throw new PeerProtocolError(
                        "WORKSPACE_FORBIDDEN",
                        403,
                        "Session transfer to a sandbox-only peer link is not supported.",
                    );
                }

                if (view.ceiling.allowTransfer !== true) {
                    throw new PeerProtocolError(
                        "SCOPE_FORBIDDEN",
                        403,
                        "This peer link does not grant session transfers.",
                    );
                }
            },
        });
        const maxReplyBytes = Math.min(MAX_PEER_TRANSFER_RESPONSE_BYTES, this.#maxResponseBytes);
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.sessions.transfer",
            () => {
                let rawParsed: unknown;

                try {
                    rawParsed = parseBoundedJson(
                        result.rawBody,
                        maxReplyBytes,
                        "Peer transfer receipt reply",
                    );
                } catch (error) {
                    if (error instanceof PeerProtocolError && error.code === "SIZE_LIMIT") {
                        throw error;
                    }

                    throw new PeerProtocolError(
                        "UNVERIFIED_RESPONSE",
                        502,
                        "Peer transfer receipt reply is not valid JSON.",
                    );
                }

                return validatePeerTransferReceiptLookupWireReply(rawParsed);
            },
        );

        if (parsed.status === "not_found") {
            return Object.freeze({
                found: false,
                linkId: result.view.linkId,
                peerId: result.view.peerId,
                peerName: result.view.peerName,
                op: "transfer",
                status: "not_found",
                operationKey: validated.operationKey,
            });
        }

        this.#invalidateAgentListCache(result.localPeerId, result.service.generation, result.view);

        return Object.freeze({
            found: true,
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            op: "transfer",
            sessionId: parsed.sessionId,
            importedEntries: parsed.importedEntries,
            ...(parsed.worktreeBranch === undefined
                ? {}
                : { worktreeBranch: parsed.worktreeBranch }),
            status: "replayed",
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

        if (validated.payload.delegation !== undefined) {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Structured delegation is only permitted for agent requests.",
            );
        }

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

        this.#invalidateAgentListCache(result.localPeerId, result.service.generation, result.view);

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

        this.#invalidateAgentListCache(result.localPeerId, result.service.generation, result.view);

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

        this.#invalidateAgentListCache(result.localPeerId, result.service.generation, result.view);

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

    /**
     * Relay human-owner-only `GET /peer/v1/approvals?sessionId=` (rule 48).
     * Never exposed to agents; requires BOTH `peer.approve.v1` capability AND `approve` scope.
     */
    async listApprovals(
        linkId: string,
        options: PeerClientCallOptions & { readonly sessionId?: number } = {},
    ): Promise<RelayedPeerApprovalsResponse> {
        const expectedSessionId =
            options.sessionId === undefined
                ? undefined
                : validatePositiveSessionId(options.sessionId);
        const query = buildCanonicalApprovalsQuery({
            ...(expectedSessionId === undefined ? {} : { sessionId: expectedSessionId }),
        });
        const maxBytes = Math.min(MAX_PEER_APPROVALS_RESPONSE_BYTES, this.#maxResponseBytes);
        const result = await this.#executeSignedRelay({
            linkId,
            role: "person",
            operation: "approvals.list",
            auditOp: "peer.approvals.list",
            method: "GET",
            path: "/peer/v1/approvals",
            query,
            rawBody: new Uint8Array(0),
            requiredScope: "approve",
            requiredCapability: PEER_CAPABILITY_APPROVE_V1,
            maxResponseBytes: maxBytes,
            timeoutMs: options.timeoutMs ?? this.#listTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: false,
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.approvals.list",
            () =>
                parseVerifiedApprovalsReply(result.rawBody, {
                    ...(expectedSessionId === undefined ? {} : { expectedSessionId }),
                    ...(this.#hiddenValues === undefined ? {} : { hidden: this.#hiddenValues }),
                    maxBytes,
                }),
        );
        const approvals: RelayedPeerApprovalItem[] = parsed.approvals.map((item) =>
            Object.freeze({
                ...item,
                openOnMachine: buildPeerOpenOnMachine(
                    result.view,
                    item.sessionId,
                    result.service.allowLoopbackHttp,
                ),
            }),
        );

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            approvals: Object.freeze(approvals),
            truncated: parsed.truncated,
        });
    }

    /**
     * Relay human-owner-only `POST /peer/v1/approvals/:challenge` (rule 48).
     * Single explicit attempt (no auto-retry, no auto-allow, no browser credentials forwarded).
     */
    async decideApproval(
        linkId: string,
        challenge: string,
        rawInput: unknown,
        options: PeerClientCallOptions = {},
    ): Promise<RelayedPeerApprovalDecideResponse> {
        const validated = validateRelayApprovalDecideInput(challenge, rawInput);
        const wireBody = Buffer.from(
            JSON.stringify({
                challenge: validated.challenge,
                sessionId: validated.sessionId,
                decision: validated.decision,
                payloadHash: validated.payloadHash,
            }),
            "utf8",
        );
        const maxBytes = Math.min(MAX_PEER_APPROVAL_DECIDE_RESPONSE_BYTES, this.#maxResponseBytes);
        const result = await this.#executeSignedRelay({
            linkId,
            role: "person",
            operation: "approvals.decide",
            auditOp: "peer.approvals.decide",
            method: "POST",
            path: `/peer/v1/approvals/${validated.challenge}`,
            query: "",
            rawBody: wireBody,
            requiredScope: "approve",
            requiredCapability: PEER_CAPABILITY_APPROVE_V1,
            maxResponseBytes: maxBytes,
            timeoutMs: options.timeoutMs ?? this.#actionTimeoutMs,
            signal: options.signal,
            isPoller: false,
            auditSuccess: false,
        });
        const parsed = this.#parseReplyOrDefect(
            result.localPeerId,
            result.service,
            result.view,
            "peer.approvals.decide",
            () =>
                parseVerifiedApprovalDecideReply(
                    result.rawBody,
                    validated.sessionId,
                    validated.decision,
                    maxBytes,
                ),
        );

        result.service.recordOutgoingAudit({
            event: "approval.decided",
            op: "peer.approvals.decide",
            method: "POST",
            role: "person",
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            reason: `${parsed.decision === "allow" ? "allowed" : "denied"}:session=${parsed.sessionId}`,
        });

        return Object.freeze({
            ok: true,
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            sessionId: parsed.sessionId,
            decision: parsed.decision,
            status: parsed.status,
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
        const partKey = makePartitionKey(localPeerId, serviceGeneration, initialView);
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

        const rateLimitRemaining = this.#activeRateLimitRemainingMs(partKey);

        if (rateLimitRemaining !== undefined) {
            throw new PeerProtocolError(
                "RATE_LIMITED",
                429,
                "Remote peer rate limit cooldown active.",
                { retryAfterMs: rateLimitRemaining },
            );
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
                allowLoopbackPeerPin: service.allowLoopbackPeerPin,
                allowTlsTerminatingTunnel: initialView.allowTlsTerminatingTunnel,
                transportMode: initialView.transportMode,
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
     * Coalesces concurrent in-flight refreshes per verified link partition and honors 429 cooldowns.
     */
    async listSessionsAsAgent(
        linkId: string,
        options: PeerClientCallOptions & { readonly maxAgeMs?: number } = {},
    ): Promise<RelayedPeerSessionsResponse> {
        const service = this.#requireHealthyService();
        const serviceGeneration = service.generation;
        const localPeerId = service.publicIdentity().id;

        this.#pruneStalePartitions(service, localPeerId);

        const initialView = this.#requireReadyLinkView(
            service,
            linkId,
            "list",
            "peer.sessions.list",
        );

        if (initialView.ceiling.allowAgents !== true) {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Peer ceiling does not allow agent access on this link.",
            );
        }

        if (initialView.agentsEnabled !== true) {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Agent access is switched off for this peer link.",
            );
        }

        const partKey = makePartitionKey(localPeerId, serviceGeneration, initialView);
        const existingPart = this.#partitions.get(partKey);
        const maxAgeMs =
            typeof options.maxAgeMs === "number" && options.maxAgeMs > 0 ? options.maxAgeMs : 0;

        if (
            maxAgeMs > 0 &&
            existingPart?.agentSessionsCache !== undefined &&
            this.#clock.now() - existingPart.agentSessionsCache.fetchedAt <= maxAgeMs
        ) {
            return existingPart.agentSessionsCache.response;
        }

        const rateLimitRemaining = this.#activeRateLimitRemainingMs(partKey);

        if (rateLimitRemaining !== undefined) {
            throw new PeerProtocolError(
                "RATE_LIMITED",
                429,
                "Remote peer rate limit cooldown active.",
                { retryAfterMs: rateLimitRemaining },
            );
        }

        const expectedEndpointGeneration = initialView.endpointGeneration;
        const expectedEndpoint = initialView.endpoint;
        const expectedPeerId = initialView.peerId;
        const response = await this.#coalesceFlight(
            this.#inFlightAgentLists,
            partKey,
            options.signal,
            async (sharedSignal) => {
                const {
                    service: svc,
                    localPeerId: lpid,
                    view,
                    actions,
                    rawBody,
                } = await this.#executeSignedRelay({
                    linkId: initialView.linkId,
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
                    signal: sharedSignal,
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
                const parsed = this.#parseReplyOrDefect(lpid, svc, view, "peer.sessions.list", () =>
                    parseVerifiedSessionsListReply(
                        rawBody,
                        view,
                        this.#redactFn(),
                        this.#maxResponseBytes,
                    ),
                );
                const sessions = Object.freeze(
                    parsed.sessions.map((summary) =>
                        enrichRelayedSessionSummary(summary, view, actions, svc.allowLoopbackHttp),
                    ),
                );
                const fetchedAt = this.#clock.now();
                const result = Object.freeze({
                    linkId: view.linkId,
                    peerId: view.peerId,
                    peerName: view.peerName,
                    status: this.#buildStatusSnapshot(svc, lpid, view),
                    sessions,
                    truncated: parsed.truncated,
                    fetchedAt,
                });
                const part = this.#getOrCreatePartition(lpid, svc.generation, view);

                part.agentSessionsCache = { response: result, fetchedAt };

                return result;
            },
        );

        this.#assertServiceGeneration(service, serviceGeneration);

        const currentView = service.outgoingLinkView(initialView.linkId);

        if (currentView === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Outgoing peer link not found.");
        }

        if (
            !peerIdsEqual(currentView.peerId, expectedPeerId) ||
            currentView.endpointGeneration !== expectedEndpointGeneration ||
            currentView.endpoint !== expectedEndpoint ||
            !currentView.endpointProbed
        ) {
            throw new PeerProtocolError(
                "GENERATION_MISMATCH",
                409,
                "Outgoing peer endpoint or probe state changed while listing sessions.",
            );
        }

        if (currentView.ceiling.allowAgents !== true || currentView.agentsEnabled !== true) {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Agent access is disabled for this peer link.",
            );
        }

        return response;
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
            readonly before?: number;
            readonly tail?: boolean;
            readonly limit?: number;
        } = {},
    ): Promise<RelayedPeerEntriesResponse> {
        const validSessionId = validatePositiveSessionId(sessionId);
        const query = buildCanonicalEntriesQuery({
            ...(options.after === undefined ? {} : { after: options.after }),
            ...(options.before === undefined ? {} : { before: options.before }),
            ...(options.limit === undefined ? {} : { limit: options.limit }),
            ...(options.tail === true ? { tail: true } : {}),
        });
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
                canApprove: actions.canApprove,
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
        const isSandbox = validated.payload.sandbox === true;
        const hasDelegation = validated.payload.delegation !== undefined;
        const wireBody = Buffer.from(
            JSON.stringify({
                operationKey: validated.operationKey,
                ...(isSandbox ? { sandbox: true } : { folder: validated.payload.folder }),
                model: validated.payload.model,
                message: validated.payload.message,
                ...(hasDelegation ? { delegation: validated.payload.delegation } : {}),
                ...(validated.payload.title === undefined
                    ? {}
                    : { title: validated.payload.title }),
                ...(validated.payload.thinking === undefined
                    ? {}
                    : { thinking: validated.payload.thinking }),
                ...(isSandbox ? {} : { worktree: validated.payload.worktree }),
            }),
            "utf8",
        );

        if (wireBody.byteLength > MAX_PEER_START_BODY_BYTES) {
            throw new PeerProtocolError(
                "SIZE_LIMIT",
                413,
                `Start request exceeds the ${MAX_PEER_START_BODY_BYTES}-byte limit.`,
            );
        }

        const requiredCapabilities = [
            PEER_CAPABILITY_SESSIONS_V1,
            PEER_CAPABILITY_AGENT_SESSIONS_V1,
            ...(isSandbox
                ? [PEER_CAPABILITY_SANDBOX_ONLY_V1]
                : validated.payload.worktree
                  ? [PEER_CAPABILITY_WORKTREE_V1]
                  : []),
            ...(hasDelegation ? [PEER_CAPABILITY_AGENT_DELEGATION_V1] : []),
        ];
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
            requiredCapabilities,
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

                if (view.ceiling.sandboxOnly === true) {
                    if (!isSandbox) {
                        throw new PeerProtocolError(
                            "CAPABILITY_REQUIRED",
                            403,
                            "Sandbox-only peer links require sandbox: true on start requests.",
                        );
                    }
                } else {
                    if (isSandbox) {
                        throw new PeerProtocolError(
                            "WORKSPACE_FORBIDDEN",
                            403,
                            "Sandbox execution is only permitted on sandbox-only peer links.",
                        );
                    }

                    if (validated.payload.worktree && view.ceiling.allowWorktree !== true) {
                        throw new PeerProtocolError(
                            "SCOPE_FORBIDDEN",
                            403,
                            "This peer link does not grant git worktree starts.",
                        );
                    }

                    if (!view.ceiling.folders.includes(validated.payload.folder!)) {
                        throw new PeerProtocolError(
                            "FOLDER_FORBIDDEN",
                            403,
                            "That folder label is not allowed by this peer link ceiling.",
                        );
                    }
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

        this.#invalidateAgentListCache(result.localPeerId, result.service.generation, result.view);

        return Object.freeze({
            linkId: result.view.linkId,
            peerId: result.view.peerId,
            peerName: result.view.peerName,
            op: "start",
            sessionId: parsed.sessionId,
            ...(parsed.submissionId === undefined ? {} : { submissionId: parsed.submissionId }),
            ...(parsed.worktreeBranch === undefined
                ? {}
                : { worktreeBranch: parsed.worktreeBranch }),
            ...(parsed.sandboxed === true ? { sandboxed: true } : {}),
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
        const hasDelegation = validated.payload.delegation !== undefined;
        const wireBody = Buffer.from(
            JSON.stringify({
                operationKey: validated.operationKey,
                text: validated.payload.text,
                mode: validated.payload.mode,
                ...(hasDelegation ? { delegation: validated.payload.delegation } : {}),
            }),
            "utf8",
        );

        if (wireBody.byteLength > MAX_PEER_MESSAGE_BODY_BYTES) {
            throw new PeerProtocolError(
                "SIZE_LIMIT",
                413,
                `Message request exceeds the ${MAX_PEER_MESSAGE_BODY_BYTES}-byte limit.`,
            );
        }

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
            requiredCapabilities: [
                PEER_CAPABILITY_SESSIONS_V1,
                PEER_CAPABILITY_AGENT_SESSIONS_V1,
                ...(hasDelegation ? [PEER_CAPABILITY_AGENT_DELEGATION_V1] : []),
            ],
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

        this.#invalidateAgentListCache(result.localPeerId, result.service.generation, result.view);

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
            JSON.stringify({
                operationKey: validated.operationKey,
                ...(validated.payload.expectedSubmissionIds === undefined
                    ? {}
                    : { expectedSubmissionIds: validated.payload.expectedSubmissionIds }),
                ...(validated.payload.requireControlledRun === undefined
                    ? {}
                    : { requireControlledRun: validated.payload.requireControlledRun }),
            }),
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

        this.#invalidateAgentListCache(result.localPeerId, result.service.generation, result.view);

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

        this.#invalidateAgentListCache(result.localPeerId, result.service.generation, result.view);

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
        readonly maxRequestBytes?: number;
        readonly requiredScope: PeerScope;
        readonly requiredCapability?: string;
        readonly requiredCapabilities?: readonly string[];
        readonly maxResponseBytes: number;
        readonly timeoutMs: number;
        readonly signal?: AbortSignal;
        readonly isPoller: boolean;
        readonly isAgentPoller?: boolean;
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
        if (input.signal?.aborted) {
            throw new PeerProtocolError("TRANSPORT_ABORTED", 503, "Peer request was cancelled.");
        }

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

        const releaseSlot = this.#acquireRelaySlot(
            initialView.linkId,
            input.isPoller,
            input.isAgentPoller === true,
        );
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
                allowLoopbackPeerPin: service.allowLoopbackPeerPin,
                allowTlsTerminatingTunnel: initialView.allowTlsTerminatingTunnel,
                transportMode: initialView.transportMode,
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

            if (combined.signal.aborted) {
                throw new PeerProtocolError(
                    "TRANSPORT_ABORTED",
                    503,
                    "Peer request was cancelled.",
                );
            }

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
                ...(input.maxRequestBytes === undefined
                    ? {}
                    : { maxBodyBytes: input.maxRequestBytes }),
            });
            const wireHeaders: Record<string, string> =
                input.rawBody.byteLength > 0
                    ? { ...signed.headers, "content-type": "application/json" }
                    : { ...signed.headers };
            let res: PeerTransportResponse;

            const relayTlsPin = tlsPinFor(postCapView.transportMode, postCapView.fingerprint);

            this.#recordOutboundRequest(localPeerId, serviceGeneration, postCapView);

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
                    ...(relayTlsPin === undefined ? {} : { tlsPin: relayTlsPin }),
                });
            } catch (error) {
                const current = revalidateLink();

                if (input.signal?.aborted || combined.signal.aborted) {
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

            if (combined.signal.aborted) {
                throw new PeerProtocolError(
                    "TRANSPORT_ABORTED",
                    503,
                    "Peer request was cancelled.",
                );
            }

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

            const retryAfterMs = parsePeerRetryAfterMs(res.headers, this.#clock.now());
            const mapped = mapRemoteErrorResponse(
                res.status,
                res.rawBody,
                signedReply,
                retryAfterMs,
            );

            if (
                (res.status === 429 && (retryAfterMs !== undefined || !signedReply)) ||
                (res.status === 503 && retryAfterMs !== undefined)
            ) {
                this.#recordRateLimited(localPeerId, serviceGeneration, current, retryAfterMs);
            }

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

        const partKey = makePartitionKey(input.localPeerId, input.serviceGeneration, input.view);
        const rateLimitRemaining = this.#activeRateLimitRemainingMs(partKey);

        if (rateLimitRemaining !== undefined) {
            throw new PeerProtocolError(
                "RATE_LIMITED",
                429,
                "Remote peer rate limit cooldown active.",
                { retryAfterMs: rateLimitRemaining },
            );
        }

        const caps = await this.#coalesceFlight(
            this.#inFlightCapabilities,
            partKey,
            input.signal,
            (sharedSignal) =>
                this.#fetchPinnedCapabilitiesOnce({
                    ...input,
                    signal: sharedSignal,
                }),
        );

        input.revalidateLink();

        return caps;
    }

    async #fetchPinnedCapabilitiesOnce(input: {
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
        let descRes: PeerTransportResponse;
        const capTlsPin = tlsPinFor(input.view.transportMode, input.view.fingerprint);

        this.#recordOutboundRequest(input.localPeerId, input.serviceGeneration, input.view);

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
                ...(capTlsPin === undefined ? {} : { tlsPin: capTlsPin }),
            });
        } catch (error) {
            const current = input.revalidateLink();

            if (input.callerSignal?.aborted || input.signal.aborted) {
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

        if (input.signal.aborted) {
            throw new PeerProtocolError("TRANSPORT_ABORTED", 503, "Peer request was cancelled.");
        }

        if (descRes.status !== 200) {
            const retryAfterMs = parsePeerRetryAfterMs(descRes.headers, this.#clock.now());

            if (descRes.status === 429 || (descRes.status === 503 && retryAfterMs !== undefined)) {
                const code: PeerProtocolErrorCode =
                    descRes.status === 429 ? "RATE_LIMITED" : "REMOTE_REJECTED";
                const message =
                    descRes.status === 429
                        ? "Remote peer rate limit exceeded."
                        : "Remote peer is temporarily unavailable.";

                input.service.recordOutgoingAudit({
                    event: "request.refused",
                    op: "peer.descriptor",
                    method: "GET",
                    linkId: current.linkId,
                    peerId: current.peerId,
                    peerName: current.peerName,
                    code,
                });
                this.#recordRateLimited(
                    input.localPeerId,
                    input.serviceGeneration,
                    current,
                    retryAfterMs,
                );

                throw new PeerProtocolError(
                    code,
                    descRes.status === 429 ? 429 : 503,
                    message,
                    retryAfterMs === undefined ? undefined : { retryAfterMs },
                );
            }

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

    async #refreshCapabilitiesAfterProbe(input: {
        readonly service: PeerService;
        readonly serviceGeneration: number;
        readonly localPeerId: PeerId;
        readonly view: OutgoingLinkView;
        readonly endpoint: ReturnType<typeof normalizePeerEndpoint>;
        readonly timeoutMs: number;
        readonly signal: AbortSignal;
        readonly revalidateLink: () => OutgoingLinkView;
    }): Promise<void> {
        try {
            const probeCapTlsPin = tlsPinFor(input.view.transportMode, input.view.fingerprint);

            this.#recordOutboundRequest(input.localPeerId, input.serviceGeneration, input.view);

            const descRes = await this.#sendBounded(input.service, {
                operation: "descriptor",
                endpoint: input.endpoint,
                method: "GET",
                path: "/peer/v1/descriptor",
                headers: {},
                rawBody: new Uint8Array(0),
                maxResponseBytes: MAX_DESCRIPTOR_BYTES,
                timeoutMs: input.timeoutMs,
                signal: input.signal,
                ...(probeCapTlsPin === undefined ? {} : { tlsPin: probeCapTlsPin }),
            });

            if (input.signal.aborted || descRes.status !== 200) {
                return;
            }

            const current = input.revalidateLink();
            const untrusted = parseUntrustedDescriptor(descRes.rawBody);
            const pinned = pinPeerDescriptor(untrusted, current.fingerprint, this.#clock);

            if (input.signal.aborted || !peerIdsEqual(pinned.peerId, current.peerId)) {
                return;
            }

            const finalView = input.revalidateLink();

            if (input.signal.aborted) {
                return;
            }

            const part = this.#getOrCreatePartition(
                input.localPeerId,
                input.serviceGeneration,
                finalView,
            );

            part.capabilities = { list: pinned.capabilities, fetchedAt: this.#clock.now() };
        } catch {
            // Best-effort refresh after verified probe: leave existing cache untouched if descriptor
            // fetch fails (for example on minimal unit-test stubs that mock only /peer/v1/probe).
        }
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
        requiredScope: PeerScope,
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

    #acquireRelaySlot(linkId: string, isPoller: boolean, isAgentPoller = false): () => void {
        if (isAgentPoller) {
            const maxPerLink = Math.max(8, this.#maxPollersPerLink);
            const maxGlobal = Math.max(32, this.#maxPollersGlobal);
            const linkCount = this.#agentPollersByLink.get(linkId) ?? 0;

            if (this.#agentPollersGlobal >= maxGlobal || linkCount >= maxPerLink) {
                throw new PeerProtocolError(
                    "RATE_LIMITED",
                    429,
                    "Too many concurrent peer agent event polls are open.",
                );
            }

            this.#agentPollersGlobal += 1;
            this.#agentPollersByLink.set(linkId, linkCount + 1);

            let released = false;

            return () => {
                if (released) {
                    return;
                }

                released = true;
                this.#agentPollersGlobal = Math.max(0, this.#agentPollersGlobal - 1);
                const next = (this.#agentPollersByLink.get(linkId) ?? 1) - 1;

                if (next > 0) {
                    this.#agentPollersByLink.set(linkId, next);
                } else {
                    this.#agentPollersByLink.delete(linkId);
                }
            };
        }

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
            if (part?.health === "rejected" && part.lastError?.code === "PAIRING_REJECTED") {
                state = "rejected";
            } else {
                state = "awaiting_peer_owner";
            }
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
            transportMode: view.transportMode,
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
        link: PartitionLinkKeyInput,
    ): PartitionedLinkState | undefined {
        return this.#partitions.get(makePartitionKey(localPeerId, serviceGeneration, link));
    }

    #getOrCreatePartition(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: PartitionLinkKeyInput,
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
            transportMode: link.transportMode,
            endpoint: link.endpoint,
            lastReachableAt: null,
            health: "ready",
            defectCount: 0,
            backoffUntil: null,
            rateLimitUntil: null,
            lastAgentPollEmptyAt: null,
            recentOutboundAt: [],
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
                this.#abortPartitionCoalesced(key);
                this.#partitions.delete(key);
            }
        }
    }

    #purgeLinkPartitions(linkId: string): void {
        for (const [key, entry] of [...this.#partitions.entries()]) {
            if (entry.linkId === linkId) {
                this.#abortPartitionCoalesced(key);
                this.#partitions.delete(key);
            }
        }
    }

    #notifyLinkStateChange(linkId: string): void {
        if (this.#onLinkStateChange === undefined) {
            return;
        }

        try {
            this.#onLinkStateChange(linkId);
        } catch {
            // View-refresh hooks must never disrupt peer client state transitions.
        }
    }

    #recordHealthy(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: PartitionLinkKeyInput,
    ): void {
        const hadPartition = this.#getPartition(localPeerId, serviceGeneration, link) !== undefined;
        const part = this.#getOrCreatePartition(localPeerId, serviceGeneration, link);
        const changed = !hadPartition || part.health !== "ready" || part.backoffUntil !== null;

        part.lastReachableAt = this.#clock.now();
        part.health = "ready";
        part.defectCount = 0;
        part.backoffUntil = null;
        part.rateLimitUntil = null;
        part.lastError = null;

        if (changed) {
            this.#notifyLinkStateChange(link.linkId);
        }
    }

    #recordRateLimited(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: PartitionLinkKeyInput,
        retryAfterMs: number | undefined,
    ): void {
        const part = this.#getOrCreatePartition(localPeerId, serviceGeneration, link);
        const now = this.#clock.now();
        const delayMs = Math.min(
            MAX_PEER_RETRY_AFTER_MS,
            Math.max(50, retryAfterMs ?? this.#defectBackoffBaseMs),
        );

        part.rateLimitUntil = Math.max(part.rateLimitUntil ?? 0, now + delayMs);
    }

    #activeRateLimitRemainingMs(partKey: string): number | undefined {
        const part = this.#partitions.get(partKey);

        if (part === undefined || part.rateLimitUntil === null) {
            return undefined;
        }

        const remaining = part.rateLimitUntil - this.#clock.now();

        if (remaining <= 0) {
            part.rateLimitUntil = null;

            return undefined;
        }

        return remaining;
    }

    #recordOutboundRequest(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: PartitionLinkKeyInput,
        count = 1,
    ): void {
        const part = this.#getOrCreatePartition(localPeerId, serviceGeneration, link);
        const now = this.#clock.now();
        const cutoff = now - AGENT_PACER_WINDOW_MS;

        part.recentOutboundAt = part.recentOutboundAt.filter((ts) => ts > cutoff);

        for (let i = 0; i < count; i += 1) {
            part.recentOutboundAt.push(now);
        }

        if (part.recentOutboundAt.length > 64) {
            part.recentOutboundAt.splice(0, part.recentOutboundAt.length - 64);
        }
    }

    #invalidateAgentListCache(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: PartitionLinkKeyInput,
    ): void {
        const part = this.#getPartition(localPeerId, serviceGeneration, link);

        if (part !== undefined) {
            part.agentSessionsCache = undefined;
        }
    }

    #computeAgentPollDelayMs(part: PartitionedLinkState, waitMs: number): number {
        const now = this.#clock.now();
        const cutoff = now - AGENT_PACER_WINDOW_MS;

        part.recentOutboundAt = part.recentOutboundAt.filter((ts) => ts > cutoff);

        let delayMs = Math.min(20, Math.max(5, Math.floor(waitMs / 6)));

        if (part.lastAgentPollEmptyAt !== null) {
            const minEmptyGapMs = Math.min(1_500, Math.max(80, Math.floor(waitMs)));
            const elapsed = now - part.lastAgentPollEmptyAt;

            if (elapsed < minEmptyGapMs) {
                delayMs = Math.max(delayMs, minEmptyGapMs - elapsed);
            }
        }

        const recentCount = part.recentOutboundAt.length;

        if (recentCount >= AGENT_PACER_SOFT_LIMIT) {
            if (recentCount >= AGENT_PACER_HARD_LIMIT) {
                const slotToExpire = part.recentOutboundAt[recentCount - AGENT_PACER_HARD_LIMIT]!;
                const windowRemaining = Math.min(
                    AGENT_PACER_WINDOW_MS,
                    Math.max(100, slotToExpire + AGENT_PACER_WINDOW_MS - now),
                );

                delayMs = Math.max(delayMs, windowRemaining);
            } else {
                const oldest = part.recentOutboundAt[0]!;
                const windowRemaining = Math.min(
                    AGENT_PACER_WINDOW_MS,
                    Math.max(100, oldest + AGENT_PACER_WINDOW_MS - now),
                );
                const slotsLeft = Math.max(1, AGENT_PACER_HARD_LIMIT - recentCount);

                delayMs = Math.max(
                    delayMs,
                    Math.min(2_500, Math.max(300, Math.ceil(windowRemaining / slotsLeft))),
                );
            }
        }

        return delayMs;
    }

    #coalesceFlight<T>(
        map: Map<string, CoalescedFlight<T>>,
        key: string,
        callerSignal: AbortSignal | undefined,
        factory: (sharedSignal: AbortSignal) => Promise<T>,
    ): Promise<T> {
        if (callerSignal?.aborted) {
            return Promise.reject(
                new PeerProtocolError("TRANSPORT_ABORTED", 503, "Peer request was cancelled."),
            );
        }

        let flight = map.get(key);

        if (flight === undefined) {
            const controller = new AbortController();
            const created: CoalescedFlight<T> = {
                controller,
                waiters: 0,
                promise: Promise.resolve() as Promise<T>,
            };
            const promise = factory(controller.signal).finally(() => {
                if (map.get(key) === created) {
                    map.delete(key);
                }
            });

            // Prevent unhandled rejection when all waiters cancel early.
            promise.catch(() => {});
            (created as { promise: Promise<T> }).promise = promise;
            flight = created;
            map.set(key, flight);
        }

        flight.waiters += 1;
        const activeFlight = flight;

        return new Promise<T>((resolve, reject) => {
            let done = false;

            const finish = (fn: () => void) => {
                if (done) {
                    return;
                }

                done = true;
                callerSignal?.removeEventListener("abort", onAbort);
                activeFlight.waiters = Math.max(0, activeFlight.waiters - 1);
                fn();
            };

            const onAbort = () => {
                finish(() => {
                    if (activeFlight.waiters === 0 && !activeFlight.controller.signal.aborted) {
                        activeFlight.controller.abort();
                    }

                    reject(
                        new PeerProtocolError(
                            "TRANSPORT_ABORTED",
                            503,
                            "Peer request was cancelled.",
                        ),
                    );
                });
            };

            callerSignal?.addEventListener("abort", onAbort, { once: true });
            activeFlight.promise.then(
                (value) => finish(() => resolve(value)),
                (error) => finish(() => reject(error)),
            );
        });
    }

    #pollAgentEventsMultiplexed(input: {
        readonly service: PeerService;
        readonly serviceGeneration: number;
        readonly localPeerId: PeerId;
        readonly view: OutgoingLinkView;
        readonly partKey: string;
        readonly rawCursor: string | undefined;
        readonly limit: number | undefined;
        readonly waitMs: number;
        readonly timeoutMs: number | undefined;
        readonly signal: AbortSignal | undefined;
    }): Promise<RelayedPeerEventsResponse> {
        if (input.signal?.aborted) {
            return Promise.reject(
                new PeerProtocolError("TRANSPORT_ABORTED", 503, "Peer event poll was cancelled."),
            );
        }

        const parsedCursor = parseDurableV2Cursor(input.rawCursor, input.view.linkId);
        let mux = this.#agentEventMux.get(input.partKey);

        if (mux === undefined) {
            mux = { active: undefined, pending: undefined };
            this.#agentEventMux.set(input.partKey, mux);
        }

        // If a shared long-poll is ALREADY in flight on this link partition:
        // - Compatible waiters (same or newer cursor on same epoch) attach with ZERO extra HTTP calls.
        // - Waiters with an older/uninitialized cursor run ONE coalesced `waitMs: 0` catchup so they
        //   catch up immediately and join the shared long-poll on their next tick.
        if (mux.active !== undefined) {
            if (
                !isCompatibleMuxCursor(
                    mux.active.rawCursor,
                    mux.active.parsedCursor,
                    input.rawCursor,
                    parsedCursor,
                )
            ) {
                const catchupKey = `${input.partKey}:c:${input.rawCursor ?? ""}`;

                return this.#coalesceFlight(
                    this.#inFlightAgentCatchups,
                    catchupKey,
                    input.signal,
                    (sharedSignal) =>
                        this.#pollEventsAsAgentDirect(input.view.linkId, {
                            ...(input.rawCursor === undefined ? {} : { cursor: input.rawCursor }),
                            ...(input.limit === undefined ? {} : { limit: input.limit }),
                            waitMs: 0,
                            timeoutMs: input.timeoutMs,
                            signal: sharedSignal,
                        }),
                );
            }

            const active = mux.active;

            return new Promise<RelayedPeerEventsResponse>((resolve, reject) => {
                const onAbort = () => {
                    if (waiter.settled) {
                        return;
                    }

                    waiter.settled = true;
                    waiter.cleanup();
                    active.waiters.delete(waiter);

                    if (active.waiters.size === 0 && !active.controller.signal.aborted) {
                        active.controller.abort();
                    }

                    reject(
                        new PeerProtocolError(
                            "TRANSPORT_ABORTED",
                            503,
                            "Peer event poll was cancelled.",
                        ),
                    );
                };

                const waiter: AgentEventMuxWaiter = {
                    rawCursor: input.rawCursor,
                    parsedCursor,
                    limit: input.limit,
                    waitMs: input.waitMs,
                    timeoutMs: input.timeoutMs,
                    resolve,
                    reject,
                    cleanup: () => input.signal?.removeEventListener("abort", onAbort),
                    settled: false,
                };

                active.waiters.add(waiter);
                input.signal?.addEventListener("abort", onAbort, { once: true });
            });
        }

        // No active shared long-poll yet: batch into `mux.pending` during the short coalesce/pacing window.
        const part = this.#getOrCreatePartition(
            input.localPeerId,
            input.serviceGeneration,
            input.view,
        );
        const linkMux = mux;

        return new Promise<RelayedPeerEventsResponse>((resolve, reject) => {
            let pending = linkMux.pending;

            if (pending === undefined) {
                const work = input.service.registerLinkWork(input.view.linkId);
                let disposed = false;

                const cancelPending = () => {
                    if (disposed) {
                        return;
                    }

                    disposed = true;

                    if (created.timer !== undefined) {
                        clearTimeout(created.timer);
                        created.timer = undefined;
                    }

                    work.signal.removeEventListener("abort", onLinkWorkAbort);
                    work.release();

                    if (linkMux.pending === created) {
                        linkMux.pending = undefined;
                    }
                };

                const created: AgentEventMuxPending = {
                    timer: undefined,
                    waiters: new Set(),
                    cancel: cancelPending,
                };

                const onLinkWorkAbort = () => {
                    cancelPending();
                    const cancelled = new PeerProtocolError(
                        "GENERATION_MISMATCH",
                        409,
                        "Peer link state changed while polling.",
                    );

                    for (const w of [...created.waiters]) {
                        if (!w.settled) {
                            w.settled = true;
                            w.cleanup();
                            w.reject(cancelled);
                        }
                    }

                    created.waiters.clear();
                };

                work.signal.addEventListener("abort", onLinkWorkAbort, { once: true });
                const delayMs = this.#computeAgentPollDelayMs(part, input.waitMs);

                created.timer = setTimeout(() => {
                    cancelPending();
                    this.#launchMuxBatch(
                        input.partKey,
                        input.view.linkId,
                        linkMux,
                        created.waiters,
                    );
                }, delayMs);
                created.timer.unref?.();
                linkMux.pending = created;
                pending = created;
            }

            const currentPending = pending;

            const onAbort = () => {
                if (waiter.settled) {
                    return;
                }

                waiter.settled = true;
                waiter.cleanup();
                currentPending.waiters.delete(waiter);

                if (currentPending.waiters.size === 0) {
                    currentPending.cancel();
                }

                reject(
                    new PeerProtocolError(
                        "TRANSPORT_ABORTED",
                        503,
                        "Peer event poll was cancelled.",
                    ),
                );
            };

            const waiter: AgentEventMuxWaiter = {
                rawCursor: input.rawCursor,
                parsedCursor,
                limit: input.limit,
                waitMs: input.waitMs,
                timeoutMs: input.timeoutMs,
                resolve,
                reject,
                cleanup: () => input.signal?.removeEventListener("abort", onAbort),
                settled: false,
            };

            currentPending.waiters.add(waiter);
            input.signal?.addEventListener("abort", onAbort, { once: true });
        });
    }

    #launchMuxBatch(
        partKey: string,
        linkId: string,
        mux: AgentEventLinkMux,
        waiters: Set<AgentEventMuxWaiter>,
    ): void {
        const liveWaiters = [...waiters].filter((w) => !w.settled);

        if (liveWaiters.length === 0) {
            if (mux.active === undefined && mux.pending === undefined) {
                this.#agentEventMux.delete(partKey);
            }

            return;
        }

        const rateLimitRemaining = this.#activeRateLimitRemainingMs(partKey);

        if (rateLimitRemaining !== undefined) {
            const err = new PeerProtocolError(
                "RATE_LIMITED",
                429,
                "Remote peer rate limit cooldown active.",
                { retryAfterMs: rateLimitRemaining },
            );

            for (const waiter of liveWaiters) {
                if (!waiter.settled) {
                    waiter.settled = true;
                    waiter.cleanup();
                    waiter.reject(err);
                }
            }

            return;
        }

        // Choose the earliest cursor across all batched waiters so ONE HTTP poll serves every compatible waiter.
        let chosen = liveWaiters[0]!;

        for (const candidate of liveWaiters) {
            if (candidate.rawCursor === undefined) {
                chosen = candidate;
                break;
            }

            if (
                chosen.parsedCursor !== undefined &&
                candidate.parsedCursor !== undefined &&
                candidate.parsedCursor.epoch === chosen.parsedCursor.epoch &&
                candidate.parsedCursor.seq < chosen.parsedCursor.seq
            ) {
                chosen = candidate;
            }
        }

        const attached = new Set<AgentEventMuxWaiter>();
        const deferred: AgentEventMuxWaiter[] = [];
        let batchWaitMs = chosen.waitMs;
        let batchLimit = chosen.limit;
        let batchTimeoutMs = chosen.timeoutMs;

        for (const waiter of liveWaiters) {
            if (
                isCompatibleMuxCursor(
                    chosen.rawCursor,
                    chosen.parsedCursor,
                    waiter.rawCursor,
                    waiter.parsedCursor,
                )
            ) {
                attached.add(waiter);
                batchWaitMs = Math.min(batchWaitMs, waiter.waitMs);

                if (waiter.limit !== undefined) {
                    batchLimit =
                        batchLimit === undefined
                            ? waiter.limit
                            : Math.max(batchLimit, waiter.limit);
                }

                if (waiter.timeoutMs !== undefined) {
                    batchTimeoutMs =
                        batchTimeoutMs === undefined
                            ? waiter.timeoutMs
                            : Math.max(batchTimeoutMs, waiter.timeoutMs);
                }
            } else {
                deferred.push(waiter);
            }
        }

        const controller = new AbortController();
        const active: AgentEventMuxActive = {
            rawCursor: chosen.rawCursor,
            parsedCursor: chosen.parsedCursor,
            controller,
            waiters: attached,
        };

        mux.active = active;

        const finishActive = (
            outcome:
                | { readonly ok: true; readonly response: RelayedPeerEventsResponse }
                | { readonly ok: false; readonly error: unknown },
        ): void => {
            if (mux.active === active) {
                mux.active = undefined;
            }

            if (outcome.ok) {
                const part = this.#partitions.get(partKey);

                if (part !== undefined) {
                    if (
                        outcome.response.events.length === 0 &&
                        !outcome.response.reset &&
                        !outcome.response.hasMore
                    ) {
                        part.lastAgentPollEmptyAt = this.#clock.now();
                    } else {
                        part.lastAgentPollEmptyAt = null;
                    }
                }

                for (const waiter of [...active.waiters]) {
                    if (waiter.settled) {
                        continue;
                    }

                    waiter.settled = true;
                    waiter.cleanup();
                    waiter.resolve(
                        projectMuxEventsForWaiter(
                            outcome.response,
                            active.rawCursor,
                            waiter.rawCursor,
                            waiter.parsedCursor,
                            linkId,
                        ),
                    );
                }
            } else {
                for (const waiter of [...active.waiters]) {
                    if (waiter.settled) {
                        continue;
                    }

                    waiter.settled = true;
                    waiter.cleanup();
                    waiter.reject(outcome.error);
                }
            }

            active.waiters.clear();

            if (deferred.length > 0) {
                const stillLive = new Set(deferred.filter((w) => !w.settled));

                if (stillLive.size > 0) {
                    this.#launchMuxBatch(partKey, linkId, mux, stillLive);

                    return;
                }
            }

            if (mux.active === undefined && mux.pending === undefined) {
                this.#agentEventMux.delete(partKey);
            }
        };

        this.#pollEventsAsAgentDirect(linkId, {
            ...(chosen.rawCursor === undefined ? {} : { cursor: chosen.rawCursor }),
            ...(batchLimit === undefined ? {} : { limit: batchLimit }),
            waitMs: batchWaitMs,
            ...(batchTimeoutMs === undefined ? {} : { timeoutMs: batchTimeoutMs }),
            signal: controller.signal,
        }).then(
            (response) => finishActive({ ok: true, response }),
            (error) => finishActive({ ok: false, error }),
        );
    }

    #abortPartitionCoalesced(partKey: string): void {
        const abortMap = <T>(map: Map<string, CoalescedFlight<T>>, exactOnly: boolean): void => {
            for (const [key, flight] of [...map.entries()]) {
                if (
                    exactOnly ? key === partKey : key === partKey || key.startsWith(`${partKey}:`)
                ) {
                    map.delete(key);

                    if (!flight.controller.signal.aborted) {
                        flight.controller.abort();
                    }
                }
            }
        };

        abortMap(this.#inFlightProbes, true);
        abortMap(this.#inFlightCapabilities, true);
        abortMap(this.#inFlightAgentLists, true);
        abortMap(this.#inFlightAgentCatchups, false);

        const mux = this.#agentEventMux.get(partKey);

        if (mux !== undefined) {
            this.#agentEventMux.delete(partKey);

            if (mux.pending !== undefined) {
                const pendingToCancel = mux.pending;

                pendingToCancel.cancel();

                const cancelled = new PeerProtocolError(
                    "GENERATION_MISMATCH",
                    409,
                    "Peer link state changed while polling.",
                );

                for (const waiter of [...pendingToCancel.waiters]) {
                    if (!waiter.settled) {
                        waiter.settled = true;
                        waiter.cleanup();
                        waiter.reject(cancelled);
                    }
                }

                pendingToCancel.waiters.clear();
            }

            if (mux.active !== undefined && !mux.active.controller.signal.aborted) {
                mux.active.controller.abort();
            }
        }
    }

    #abortAllCoalesced(): void {
        const keys = new Set<string>([
            ...this.#partitions.keys(),
            ...this.#inFlightProbes.keys(),
            ...this.#inFlightCapabilities.keys(),
            ...this.#inFlightAgentLists.keys(),
            ...this.#agentEventMux.keys(),
        ]);

        for (const key of keys) {
            this.#abortPartitionCoalesced(key);
        }

        for (const [key, flight] of [...this.#inFlightAgentCatchups.entries()]) {
            this.#inFlightAgentCatchups.delete(key);

            if (!flight.controller.signal.aborted) {
                flight.controller.abort();
            }
        }
    }

    #recordOffline(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: PartitionLinkKeyInput,
        code: PeerProtocolErrorCode,
        message: string,
    ): void {
        const hadPartition = this.#getPartition(localPeerId, serviceGeneration, link) !== undefined;
        const part = this.#getOrCreatePartition(localPeerId, serviceGeneration, link);
        const changed = !hadPartition || part.health !== "offline";

        part.health = "offline";
        part.lastError = Object.freeze({ code, message, at: this.#clock.now() });

        if (changed) {
            this.#notifyLinkStateChange(link.linkId);
        }
    }

    #recordRejected(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: PartitionLinkKeyInput,
        code: PeerProtocolErrorCode,
        message: string,
        remoteStatus?: number,
    ): void {
        const hadPartition = this.#getPartition(localPeerId, serviceGeneration, link) !== undefined;
        const part = this.#getOrCreatePartition(localPeerId, serviceGeneration, link);
        const changed = !hadPartition || part.health !== "rejected";

        part.health = "rejected";
        part.folders = undefined;
        part.models = undefined;
        part.lastError = Object.freeze({
            code,
            message,
            at: this.#clock.now(),
            ...(remoteStatus === undefined ? {} : { remoteStatus }),
        });

        if (changed) {
            this.#notifyLinkStateChange(link.linkId);
        }
    }

    #recordDefect(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: PartitionLinkKeyInput,
        code: PeerProtocolErrorCode,
        message: string,
    ): void {
        const hadPartition = this.#getPartition(localPeerId, serviceGeneration, link) !== undefined;
        const part = this.#getOrCreatePartition(localPeerId, serviceGeneration, link);
        const now = this.#clock.now();
        const changed = !hadPartition || part.health !== "degraded" || part.backoffUntil === null;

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

        if (changed) {
            this.#notifyLinkStateChange(link.linkId);
        }
    }

    #invalidateDiscovery(
        localPeerId: PeerId,
        serviceGeneration: number,
        link: PartitionLinkKeyInput,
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
        const validated = validateTransportRequest(
            request,
            service.allowLoopbackHttp,
            service.allowLoopbackPeerPin,
        );

        if (request.signal?.aborted) {
            throw new PeerProtocolError("TRANSPORT_ABORTED", 503, "Peer request was cancelled.");
        }

        const response = await this.#transport.send(request);

        if (request.signal?.aborted) {
            throw new PeerProtocolError("TRANSPORT_ABORTED", 503, "Peer request was cancelled.");
        }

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
