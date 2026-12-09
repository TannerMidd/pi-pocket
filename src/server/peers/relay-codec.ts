/**
 * A-side strict request/reply DTO validation, sanitization, redaction, safe Open-on-machine
 * metadata synthesis, Priority classification, effective capability+grant intersection, and
 * static remote error mapping for the human P1 relay (M3 slice 3c, §D, §E, §G, rules 39–45, 47,
 * and 49–52).
 *
 * Security invariants:
 * - Never trusts even a cryptographically signed reply from peer B: every reply byte, key,
 *   array bound, enum, string length, text character class, sessionId, and ceiling bound is
 *   validated fail-closed on A.
 * - Never accepts peer-supplied URLs, HTML, local filesystem paths, raw provider errors, raw
 *   tool outputs/details/arguments, or raw remote error text.
 * - Synthesizes `openOnMachine` strictly locally from A's validated normalized endpoint and
 *   positive integer sessionId (zero credentials, query string, or fragment).
 * - Never widens grants from B's capability claims or discovery replies: capabilities intersect
 *   with `link.ceiling.scopes`, discovered folders intersect with `link.ceiling.folders`, and
 *   discovered models intersect with `link.ceiling.models`.
 */
import type { PeerRunStopBy } from "../docs.ts";
import type { HiddenValues } from "../hidden.ts";
import {
    computePeerApprovalPayloadHash,
    evaluateExactSafeApprovalDisplay,
    PEER_APPROVAL_LOCAL_ONLY_REASONS,
    PEER_APPROVAL_TOOLS,
    type PeerApprovalDecideRequest,
    type PeerApprovalDecideResponse,
    type PeerApprovalDecision,
    type PeerApprovalItem,
    type PeerApprovalLocalOnlyReason,
    type PeerApprovalsListResponse,
    type PeerApprovalTool,
} from "./approvals.ts";
import {
    parsePeerOperationKey,
    type PeerArchivePayload,
    type PeerArchiveRequest,
    type PeerMessagePayload,
    type PeerMessageRequest,
    type PeerStartPayload,
    type PeerStartRequest,
    type PeerStopPayload,
    type PeerStopRequest,
    validatePeerArchivePayload,
    validatePeerMessagePayload,
    validatePeerStartPayload,
    validatePeerStopPayload,
    validatePositiveSessionId,
} from "./admission-codec.ts";
import { negotiatePeerCapabilities, type PeerCeiling } from "./descriptor.ts";
import {
    normalizePeerEndpoint,
    type PeerEndpointTransport,
    type PeerHeaderMap,
} from "./endpoint.ts";
import { isSafePeerWorktreeBranch, type PeerFolderDescriptor } from "./fence.ts";
import type { PeerId } from "./identity.ts";
import type { PeerSandboxNegotiationDenialCode } from "./sandbox-policy.ts";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
    FORBIDDEN_PEER_TEXT,
    isLowerHex64,
    isPlainRecord,
    MAX_EVENT_BYTES,
    MAX_FOLDERS,
    MAX_MODELS,
    MAX_PEER_APPROVAL_DECIDE_RESPONSE_BYTES,
    MAX_PEER_APPROVALS_LIST,
    MAX_PEER_APPROVALS_RESPONSE_BYTES,
    MAX_PEER_CURSOR_LENGTH,
    MAX_PEER_DISCOVERY_RESPONSE_BYTES,
    MAX_PEER_ENTRIES_PAGE,
    MAX_PEER_ENTRY_TEXT_BYTES,
    MAX_PEER_ERROR_RESPONSE_BYTES,
    MAX_PEER_EVENTS_PAGE,
    MAX_PEER_MUTATION_RESPONSE_BYTES,
    MAX_PEER_RETRY_AFTER_MS,
    MAX_PEER_SESSIONS_LIST,
    MAX_PEER_SPEND_RESPONSE_BYTES,
    MAX_PEER_TRANSFER_RESPONSE_BYTES,
    MAX_RESPONSE_BYTES,
    MAX_RUNNING_SESSIONS_LIMIT,
    MAX_SPEND_USD_LIMIT,
    MAX_STARTS_PER_HOUR_LIMIT,
    MAX_MESSAGES_PER_HOUR_LIMIT,
    parseBoundedJson,
    type PeerHttpStatus,
    PeerProtocolError,
    type PeerProtocolErrorCode,
    validatePeerDisplayName,
    validatePeerModelId,
} from "./limits.ts";
import type { StoredOutgoingLink } from "./links.ts";
import { type PeerTransferWireReply, validatePeerTransferWireReply } from "./transfer-contract.ts";
import {
    GENERIC_PEER_MODEL_ERROR,
    GENERIC_PEER_RUN_FAILURE,
    type PeerEntriesResponse,
    type PeerEventsResponse,
    type PeerFoldersResponse,
    type PeerModelDescriptor,
    type PeerModelsResponse,
    type PeerSessionSpendPoint,
    type PeerSessionsListResponse,
    type PeerSessionSummary,
    type PeerStateEvent,
    type PeerStateEventType,
    type PeerToolCallSummary,
    type PeerTranscriptEntry,
    sanitizePeerOneLine,
    sanitizePeerPlainText,
} from "./projection.ts";

const MAX_TOOL_SUMMARIES_PER_ENTRY = 32;
const MAX_NOTICE_TEXT_BYTES = 2 * 1024;
const MAX_RECEIPT_ID_LENGTH = 128;

const CURSOR_TOKEN_RE = /^[A-Za-z0-9_-]{1,128}$/;

const REMOTE_ERROR_KEYS = new Set(["error", "code"]);
const SESSIONS_LIST_KEYS = new Set(["sessions", "truncated"]);
const SESSION_SUMMARY_KEYS = new Set([
    "id",
    "title",
    "ownOrigin",
    "archived",
    "createdAt",
    "updatedAt",
    "status",
    "busy",
    "waiting",
    "model",
    "step",
    "failure",
    "endedAt",
    "activeRunSubmissionIds",
    "spendUsd",
    "stopBy",
    "worktreeBranch",
    "sandboxed",
]);
const SESSION_STATUSES = new Set<string>(["working", "waiting", "failed", "stopped", "idle"]);
const STOP_BY_VALUES = new Set<string>([
    "person",
    "lead",
    "spend",
    "interrupt",
    "access",
    "deadline",
    "unknown",
]);
const POSITIVE_INT_STRING_RE = /^[1-9][0-9]{0,14}$/;
const MAX_SUBMISSION_IDS_PER_EVENT = 32;
const MAX_SESSION_SPEND_POINTS = 100;
const MAX_FINAL_TEXT_CHARS = 6_000;
const MAX_FINAL_TEXT_BYTES = 24 * 1024;

const ENTRIES_RESPONSE_KEYS = new Set(["sessionId", "entries", "nextAfter", "hasMore"]);
const USER_ENTRY_KEYS = new Set(["id", "kind", "text", "truncated", "hasAttachments", "at"]);
const ASSISTANT_ENTRY_KEYS = new Set([
    "id",
    "kind",
    "text",
    "truncated",
    "tools",
    "stopReason",
    "error",
    "model",
    "at",
]);
const TOOL_CALL_SUMMARY_KEYS = new Set(["id", "name"]);
const TOOL_SUMMARY_ENTRY_KEYS = new Set([
    "id",
    "kind",
    "callId",
    "name",
    "isError",
    "summary",
    "at",
]);
const NOTICE_ENTRY_KEYS = new Set(["id", "kind", "category", "text", "truncated", "at"]);
const NOTICE_CATEGORIES = new Set<string>(["compaction", "reset", "note", "command", "shell"]);

const EVENTS_RESPONSE_KEYS = new Set(["events", "nextCursor", "hasMore", "reset", "sessionSpend"]);
const SESSION_SPEND_POINT_KEYS = new Set(["sessionId", "spendUsd"]);
const EVENT_ITEM_KEYS = new Set([
    "seq",
    "type",
    "sessionId",
    "at",
    "title",
    "archived",
    "outcome",
    "failure",
    "entryId",
    "submissionIds",
    "stopBy",
    "finalText",
    "finalTextTruncated",
    "runCostUsd",
    "sessionSpendUsd",
]);
const EVENT_TYPES = new Set<string>([
    "session.created",
    "session.updated",
    "session.archived",
    "session.removed",
    "run.started",
    "run.ended",
]);
const EVENT_OUTCOMES = new Set<string>(["done", "failed", "aborted"]);

const FOLDERS_RESPONSE_KEYS = new Set(["folders"]);
const FOLDER_ITEM_KEYS = new Set(["label", "worktree"]);
const MODELS_RESPONSE_KEYS = new Set(["models"]);
const MODEL_ITEM_KEYS = new Set(["id", "provider", "modelId", "name"]);
const SPEND_RESPONSE_KEYS = new Set([
    "observedSpendUsd",
    "maxSpendUsd",
    "runningSessions",
    "maxRunningSessions",
    "startsInHour",
    "maxStartsPerHour",
    "messagesInHour",
    "maxMessagesPerHour",
    "observedAt",
]);

const START_REPLY_KEYS = new Set([
    "op",
    "sessionId",
    "submissionId",
    "status",
    "worktreeBranch",
    "sandboxed",
]);
const MESSAGE_REPLY_KEYS = new Set(["op", "sessionId", "submissionId", "status"]);
const STOP_REPLY_KEYS = new Set(["op", "sessionId", "stopped", "withdrawn", "status"]);
const ARCHIVE_REPLY_KEYS = new Set(["op", "sessionId", "archived", "repeating", "status"]);
const MUTATION_STATUSES = new Set<string>(["executed", "replayed", "recovered"]);

const RELAY_START_INPUT_KEYS = new Set([
    "operationKey",
    "folder",
    "sandbox",
    "model",
    "message",
    "delegation",
    "title",
    "thinking",
    "worktree",
]);
const RELAY_MESSAGE_INPUT_KEYS = new Set(["operationKey", "text", "mode", "delegation"]);
const RELAY_STOP_INPUT_KEYS = new Set([
    "operationKey",
    "expectedSubmissionIds",
    "requireControlledRun",
]);
const RELAY_ARCHIVE_INPUT_KEYS = new Set(["operationKey", "archived"]);

/** Safe locally synthesized link to open the remote Pi Pocket or one session in B's own origin (rule 49). */
export interface PeerOpenOnMachine {
    readonly available: boolean;
    readonly origin: string | null;
    readonly url: string | null;
    readonly machineName: string;
}

/** Effective P1 actions computed strictly from BOTH B-advertised capabilities and A's stored ceiling grants. */
export interface PeerEffectiveActions {
    readonly hasFenceCapability: boolean;
    readonly capabilitiesKnown: boolean;
    readonly canList: boolean;
    readonly canRead: boolean;
    readonly canEvents: boolean;
    readonly canSpend: boolean;
    readonly canStart: boolean;
    readonly canMessage: boolean;
    readonly canStop: boolean;
    readonly canArchive: boolean;
    readonly canApprove: boolean;
    readonly canWorktree: boolean;
    readonly canTransfer: boolean;
    readonly canTransferGit: boolean;
    readonly sandboxOnly: boolean;
    readonly sandboxOnlyReady: boolean;
    readonly sandboxDenialCode: PeerSandboxNegotiationDenialCode | null;
    readonly sandboxDenialReason: string | null;
}

/** Narrow typed B-observed per-link spend and limit-usage DTO (never confuses cap with actual spend). */
export interface PeerObservedSpend {
    readonly observedSpendUsd: number;
    readonly maxSpendUsd: number | null;
    readonly runningSessions: number;
    readonly maxRunningSessions: number;
    readonly startsInHour: number;
    readonly maxStartsPerHour: number;
    readonly messagesInHour: number;
    readonly maxMessagesPerHour: number;
    readonly observedAt: number;
}

/** UI priority bucket aligned with Priority view (Needs you, Working, Ready to read, Other). */
export type PeerSessionPriorityBucket = "needs_you" | "working" | "ready_to_read" | "other";

export type PeerMutationOutcomeStatus = "executed" | "replayed" | "recovered";

export interface RelayedPeerSessionSummary extends PeerSessionSummary {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
    readonly priority: PeerSessionPriorityBucket;
    readonly waitingApprovalOnMachine: boolean;
    readonly openOnMachine: PeerOpenOnMachine;
    readonly actions: {
        readonly canRead: boolean;
        readonly canMessage: boolean;
        readonly canStop: boolean;
        readonly canArchive: boolean;
        readonly canApprove: boolean;
    };
}

export interface ParsedPeerStartReply {
    readonly op: "start";
    readonly sessionId: number;
    readonly submissionId?: string;
    readonly status: PeerMutationOutcomeStatus;
    readonly worktreeBranch?: string;
    readonly sandboxed?: true;
}

export interface ParsedPeerMessageReply {
    readonly op: "message";
    readonly sessionId: number;
    readonly submissionId: string;
    readonly status: PeerMutationOutcomeStatus;
}

export interface ParsedPeerStopReply {
    readonly op: "stop";
    readonly sessionId: number;
    readonly stopped: boolean;
    readonly withdrawn: number;
    readonly status: PeerMutationOutcomeStatus;
}

export interface ParsedPeerArchiveReply {
    readonly op: "archive";
    readonly sessionId: number;
    readonly archived: boolean;
    readonly repeating: number;
    readonly status: PeerMutationOutcomeStatus;
}

/** Closed allowlist of remote protocol error codes mapped to static redacted A-side messages + statuses. */
const REMOTE_ERROR_MAP: Readonly<
    Partial<
        Record<
            PeerProtocolErrorCode,
            {
                readonly code: PeerProtocolErrorCode;
                readonly status: PeerHttpStatus;
                readonly message: string;
                readonly invalidateDiscovery?: boolean;
                readonly linkRejected?: boolean;
            }
        >
    >
> = Object.freeze({
    INVALID_INPUT: {
        code: "INVALID_INPUT",
        status: 400,
        message: "Remote peer rejected the request parameters.",
    },
    SIZE_LIMIT: {
        code: "SIZE_LIMIT",
        status: 413,
        message: "Request or response exceeded the peer size limit.",
    },
    PEERS_DISABLED: {
        code: "REMOTE_REJECTED",
        status: 503,
        message: "Remote peer has Peers disabled.",
        linkRejected: true,
    },
    STORAGE_DAMAGED: {
        code: "REMOTE_REJECTED",
        status: 503,
        message: "Remote peer storage is temporarily unavailable.",
    },
    INVALID_SIGNATURE: {
        code: "REMOTE_REJECTED",
        status: 502,
        message:
            "Remote peer rejected this link (it may have been revoked or expired on the peer).",
        linkRejected: true,
    },
    LINK_NOT_FOUND: {
        code: "REMOTE_REJECTED",
        status: 502,
        message: "Remote peer no longer recognizes this link.",
        linkRejected: true,
    },
    LINK_EXPIRED: {
        code: "LINK_EXPIRED",
        status: 502,
        message: "Remote peer expired this link due to inactivity.",
        linkRejected: true,
    },
    CLOCK_SKEW: {
        code: "CLOCK_SKEW",
        status: 502,
        message: "Clocks between this server and the remote peer are out of sync.",
    },
    REPLAY: {
        code: "REMOTE_REJECTED",
        status: 502,
        message: "Remote peer rejected the request nonce.",
    },
    REPLAY_CACHE_FULL: {
        code: "RATE_LIMITED",
        status: 503,
        message: "Remote peer is temporarily busy.",
    },
    ROLE_FORBIDDEN: {
        code: "ROLE_FORBIDDEN",
        status: 403,
        message: "Remote peer refused the caller role.",
    },
    GENERATION_MISMATCH: {
        code: "GENERATION_MISMATCH",
        status: 409,
        message: "Remote peer link permissions changed while the request was in flight.",
        invalidateDiscovery: true,
    },
    SCOPE_FORBIDDEN: {
        code: "SCOPE_FORBIDDEN",
        status: 403,
        message: "Remote peer link does not grant permission for this action.",
        invalidateDiscovery: true,
    },
    SESSION_NOT_FOUND: {
        code: "SESSION_NOT_FOUND",
        status: 404,
        message: "Session not found on the remote peer.",
    },
    SESSION_FORBIDDEN: {
        code: "SESSION_FORBIDDEN",
        status: 403,
        message: "This peer link cannot access that session on the remote peer.",
    },
    WORKSPACE_FORBIDDEN: {
        code: "WORKSPACE_FORBIDDEN",
        status: 403,
        message: "Workspace sessions cannot be accessed through a peer link.",
    },
    MODEL_FORBIDDEN: {
        code: "MODEL_FORBIDDEN",
        status: 403,
        message: "That model is not allowed on the remote peer link.",
        invalidateDiscovery: true,
    },
    FOLDER_FORBIDDEN: {
        code: "FOLDER_FORBIDDEN",
        status: 403,
        message: "That folder label is not allowed on the remote peer link.",
        invalidateDiscovery: true,
    },
    OPERATION_KEY_CONFLICT: {
        code: "OPERATION_KEY_CONFLICT",
        status: 409,
        message: "That operation key was already used for a different request on the remote peer.",
    },
    OPERATION_KEY_EXPIRED: {
        code: "OPERATION_KEY_EXPIRED",
        status: 409,
        message: "That operation key has expired on the remote peer.",
    },
    OPERATION_CANCELLED: {
        code: "OPERATION_CANCELLED",
        status: 409,
        message: "Operation was cancelled on the remote peer.",
    },
    OPERATION_PENDING: {
        code: "OPERATION_PENDING",
        status: 409,
        message: "That operation is already in progress on the remote peer.",
    },
    RECEIPT_CAPACITY: {
        code: "RECEIPT_CAPACITY",
        status: 429,
        message: "Remote peer reached its operation receipt limit.",
    },
    QUEUE_CAPACITY: {
        code: "QUEUE_CAPACITY",
        status: 429,
        message: "Remote peer message queue is full for this session or link.",
    },
    RUNNING_SESSION_LIMIT: {
        code: "RUNNING_SESSION_LIMIT",
        status: 409,
        message: "Remote peer reached its running session limit for this link.",
    },
    RATE_LIMITED: {
        code: "RATE_LIMITED",
        status: 429,
        message: "Remote peer rate limit exceeded.",
    },
    SPEND_LIMIT_EXCEEDED: {
        code: "SPEND_LIMIT_EXCEEDED",
        status: 403,
        message: "Remote peer spend limit exceeded for this link.",
    },
    CAPABILITY_REQUIRED: {
        code: "CAPABILITY_REQUIRED",
        status: 400,
        message: "Remote peer does not support the required capability.",
    },
    TRANSPORT_ABORTED: {
        code: "TRANSPORT_ABORTED",
        status: 409,
        message: "Remote peer cancelled the wait.",
    },
    APPROVAL_STALE: {
        code: "APPROVAL_STALE",
        status: 409,
        message: "That approval is no longer pending on the remote peer.",
    },
    APPROVAL_LOCAL_ONLY: {
        code: "APPROVAL_LOCAL_ONLY",
        status: 409,
        message:
            "This approval cannot be displayed safely in full here and must be answered on the remote peer.",
    },
    TRANSFER_UNSUPPORTED: {
        code: "TRANSFER_UNSUPPORTED",
        status: 400,
        message: "Session transfer is not supported for this request on the remote peer.",
    },
    TRANSFER_COMMIT_MISSING: {
        code: "TRANSFER_COMMIT_MISSING",
        status: 409,
        message:
            "The required Git commit is not locally present in the destination folder on the remote peer.",
    },
    TRANSFER_PATCH_REJECTED: {
        code: "TRANSFER_PATCH_REJECTED",
        status: 409,
        message: "Transferred Git changes failed safety or patch verification on the remote peer.",
    },
    TRANSFER_SECRET_REJECTED: {
        code: "TRANSFER_SECRET_REJECTED",
        status: 403,
        message:
            "Transferred content was rejected due to secret or credential checks on the remote peer.",
    },
    SOURCE_MODIFIED: {
        code: "SOURCE_MODIFIED",
        status: 409,
        message: "Source session changed before transfer confirmation.",
    },
});

/** Fail-closed helper for any malformed or policy-violating reply from B (even when signed). */
function unverified(message: string): never {
    throw new PeerProtocolError("UNVERIFIED_RESPONSE", 502, message);
}

function parseReplyObject(
    rawBody: Uint8Array,
    maxBytes: number,
    allowedKeys: ReadonlySet<string>,
    label: string,
): Record<string, unknown> {
    if (rawBody.byteLength > maxBytes) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `${label} exceeds the ${maxBytes}-byte cap.`,
        );
    }

    let parsed: unknown;

    try {
        parsed = parseBoundedJson(rawBody, maxBytes, label);
    } catch (error) {
        if (error instanceof PeerProtocolError && error.code === "SIZE_LIMIT") {
            throw error;
        }

        unverified(`${label} is not valid JSON.`);
    }

    if (!isPlainRecord(parsed)) {
        unverified(`${label} must be a JSON object.`);
    }

    try {
        assertAllowedKeys(parsed, allowedKeys, label);
    } catch {
        unverified(`${label} contains an unexpected field.`);
    }

    return parsed;
}

function requireBool(value: unknown, label: string): boolean {
    if (typeof value !== "boolean") {
        unverified(`${label} must be a boolean.`);
    }

    return value;
}

function requireNonNegInt(value: unknown, label: string): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        unverified(`${label} must be a non-negative integer.`);
    }

    return value;
}

function requirePositiveInt(value: unknown, label: string): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        unverified(`${label} must be a positive integer.`);
    }

    return value;
}

function requireNullableNonNegInt(value: unknown, label: string): number | null {
    if (value === null) {
        return null;
    }

    return requireNonNegInt(value, label);
}

function requireNullablePositiveInt(value: unknown, label: string): number | null {
    if (value === null) {
        return null;
    }

    return requirePositiveInt(value, label);
}

function requireString(value: unknown, label: string): string {
    if (typeof value !== "string" || !value.isWellFormed()) {
        unverified(`${label} must be valid UTF-8 text.`);
    }

    return value;
}

function requireBoundedId(value: unknown, label: string): string {
    const str = requireString(value, label);

    if (str.length === 0 || str.length > MAX_RECEIPT_ID_LENGTH || FORBIDDEN_PEER_TEXT.test(str)) {
        unverified(`${label} is invalid.`);
    }

    return str;
}

function assertItemByteBound(item: unknown, label: string): void {
    const bytes = Buffer.byteLength(JSON.stringify(item), "utf8");

    if (bytes > MAX_EVENT_BYTES) {
        unverified(`${label} exceeded the ${MAX_EVENT_BYTES}-byte per-item cap.`);
    }
}

/**
 * Synthesize safe "Open on <machine>" metadata strictly locally from A's validated link endpoint
 * and an optional positive integer sessionId. Never consumes any URL from B and never carries
 * credentials, query parameters, or fragments (rule 49).
 */
export function buildPeerOpenOnMachine(
    link: Pick<StoredOutgoingLink, "endpoint" | "allowTlsTerminatingTunnel" | "peerName"> & {
        readonly transportMode?: PeerEndpointTransport;
    },
    sessionId?: number,
    allowLoopbackHttp = true,
): PeerOpenOnMachine {
    const machineName = validatePeerDisplayName(link.peerName, "Peer name");

    if (sessionId !== undefined) {
        validatePositiveSessionId(sessionId);
    }

    if (link.transportMode === "tailnet-pin") {
        return Object.freeze({
            available: false,
            origin: null,
            url: null,
            machineName,
        });
    }

    const normalized = normalizePeerEndpoint(link.endpoint, {
        allowLoopbackHttp,
        allowTlsTerminatingTunnel: link.allowTlsTerminatingTunnel,
    });
    const url =
        sessionId === undefined
            ? `${normalized.origin}/`
            : `${normalized.origin}/s/${validatePositiveSessionId(sessionId)}`;

    return Object.freeze({
        available: true,
        origin: normalized.origin,
        url,
        machineName,
    });
}

/**
 * Compute effective P1 human actions strictly as the intersection of B's pinned advertised
 * capabilities and A's stored ceiling grants. Capability claims NEVER widen grants, and absence
 * of `peer.fence.v1` disables all actions fail-closed (rule 44).
 */
export function computePeerEffectiveActions(
    ceiling: PeerCeiling,
    capabilities: readonly string[] | null,
): PeerEffectiveActions {
    const negotiated = negotiatePeerCapabilities({
        remoteAdvertised: capabilities,
        ceiling,
        agentsEnabled: false,
    });

    return Object.freeze({
        hasFenceCapability: negotiated.hasFence,
        capabilitiesKnown: negotiated.capabilitiesKnown,
        canList: negotiated.human.canList,
        canRead: negotiated.human.canRead,
        canEvents: negotiated.human.canEvents,
        canSpend: negotiated.human.canSpend,
        canStart: negotiated.human.canStart,
        canMessage: negotiated.human.canMessage,
        canStop: negotiated.human.canStop,
        canArchive: negotiated.human.canArchive,
        canApprove: negotiated.human.canApprove,
        canWorktree: negotiated.human.canWorktree,
        canTransfer: negotiated.human.canTransfer,
        canTransferGit: negotiated.human.canTransferGit,
        sandboxOnly: negotiated.sandbox.sandboxOnlyRequired,
        sandboxOnlyReady: negotiated.sandbox.sandboxOnlyReady,
        sandboxDenialCode: negotiated.sandbox.denialCode,
        sandboxDenialReason: negotiated.sandbox.denialReason,
    });
}

/** Classify a relayed peer session summary into UI Priority buckets (Needs you / Working / Ready to read / Other). */
export function computePeerSessionPriority(summary: PeerSessionSummary): PeerSessionPriorityBucket {
    if (summary.archived) {
        return "other";
    }

    if (summary.waiting || summary.status === "waiting" || summary.status === "failed") {
        return "needs_you";
    }

    if (summary.busy || summary.status === "working") {
        return "working";
    }

    if (summary.endedAt !== null) {
        return "ready_to_read";
    }

    return "other";
}

/** Enrich a validated `PeerSessionSummary` with safe local `openOnMachine`, `priority`, and effective session actions. */
export function enrichRelayedSessionSummary(
    summary: PeerSessionSummary,
    link: StoredOutgoingLink,
    actions: PeerEffectiveActions,
    allowLoopbackHttp = true,
): RelayedPeerSessionSummary {
    const inReach = link.ceiling.reach === "all" || summary.ownOrigin;

    return Object.freeze({
        ...summary,
        linkId: link.linkId,
        peerId: link.peerId,
        peerName: link.peerName,
        priority: computePeerSessionPriority(summary),
        waitingApprovalOnMachine: summary.waiting || summary.status === "waiting",
        openOnMachine: buildPeerOpenOnMachine(link, summary.id, allowLoopbackHttp),
        actions: Object.freeze({
            canRead: actions.canRead && inReach,
            canMessage: actions.canMessage && inReach,
            canStop: actions.canStop && inReach,
            canArchive: actions.canArchive && inReach,
            canApprove: actions.canApprove && summary.ownOrigin,
        }),
    });
}

/**
 * Parse a `Retry-After` response header (delta-seconds or HTTP-date) into bounded milliseconds.
 * Clamped to `[0, MAX_PEER_RETRY_AFTER_MS]` so a malicious or misconfigured peer cannot pin A forever.
 */
export function parsePeerRetryAfterMs(headers: PeerHeaderMap, nowMs: number): number | undefined {
    let rawHeader: string | undefined;

    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === "retry-after" && value !== undefined) {
            rawHeader = Array.isArray(value) ? value[0] : value;
            break;
        }
    }

    if (typeof rawHeader !== "string") {
        return undefined;
    }

    const trimmed = rawHeader.trim();

    if (trimmed.length === 0 || trimmed.length > 64) {
        return undefined;
    }

    if (/^\d+$/.test(trimmed)) {
        const seconds = Number(trimmed);

        if (!Number.isFinite(seconds) || seconds < 0) {
            return undefined;
        }

        return Math.min(MAX_PEER_RETRY_AFTER_MS, Math.round(seconds * 1_000));
    }

    const parsedDate = Date.parse(trimmed);

    if (!Number.isFinite(parsedDate)) {
        return undefined;
    }

    return Math.min(MAX_PEER_RETRY_AFTER_MS, Math.max(0, Math.round(parsedDate - nowMs)));
}

/**
 * Map a non-200/201 response from B to a typed `PeerProtocolError` with a static redacted A-side
 * message. Never forwards raw remote error strings to A's owner or browser.
 */
export function mapRemoteErrorResponse(
    status: number,
    rawBody: Uint8Array,
    signed: boolean,
    retryAfterMs?: number,
): {
    readonly error: PeerProtocolError;
    readonly invalidateDiscovery: boolean;
    readonly linkRejected: boolean;
    readonly protocolDefect: boolean;
} {
    const retryOpts = retryAfterMs === undefined ? undefined : { retryAfterMs };
    let remoteCode: PeerProtocolErrorCode | undefined;

    if (rawBody.byteLength > 0 && rawBody.byteLength <= MAX_PEER_ERROR_RESPONSE_BYTES) {
        try {
            const parsed = parseBoundedJson(
                rawBody,
                MAX_PEER_ERROR_RESPONSE_BYTES,
                "Peer error response",
            );

            if (isPlainRecord(parsed)) {
                assertAllowedKeys(parsed, REMOTE_ERROR_KEYS, "Peer error response");

                if (typeof parsed.code === "string" && parsed.code in REMOTE_ERROR_MAP) {
                    remoteCode = parsed.code as PeerProtocolErrorCode;
                }
            }
        } catch {
            // Non-JSON or malformed error body: fall through to status-based static mapping.
        }
    }

    if (remoteCode !== undefined) {
        const mapped = REMOTE_ERROR_MAP[remoteCode]!;

        return {
            error: new PeerProtocolError(
                mapped.code,
                mapped.status,
                mapped.message,
                mapped.status === 429 || mapped.status === 503 ? retryOpts : undefined,
            ),
            invalidateDiscovery: mapped.invalidateDiscovery === true,
            linkRejected: mapped.linkRejected === true,
            protocolDefect: false,
        };
    }

    if (status === 401) {
        return {
            error: new PeerProtocolError(
                "REMOTE_REJECTED",
                502,
                "Remote peer rejected this link (it may have been revoked or expired on the peer).",
            ),
            invalidateDiscovery: true,
            linkRejected: true,
            protocolDefect: false,
        };
    }

    if (status === 403) {
        return {
            error: new PeerProtocolError(
                "SCOPE_FORBIDDEN",
                403,
                "Remote peer refused this operation under the link permissions.",
            ),
            invalidateDiscovery: true,
            linkRejected: false,
            protocolDefect: false,
        };
    }

    if (status === 404) {
        // Unsigned 404 on a claimed route usually means Peers is off or endpoint does not implement the route.
        return {
            error: new PeerProtocolError(
                "REMOTE_REJECTED",
                signed ? 404 : 503,
                signed
                    ? "Requested resource was not found on the remote peer."
                    : "Remote peer has Peers disabled or does not implement this operation.",
            ),
            invalidateDiscovery: false,
            linkRejected: !signed,
            protocolDefect: !signed,
        };
    }

    if (status === 405) {
        return {
            error: new PeerProtocolError(
                "REMOTE_REJECTED",
                502,
                "Remote peer rejected the operation method.",
            ),
            invalidateDiscovery: false,
            linkRejected: false,
            protocolDefect: true,
        };
    }

    if (status === 429) {
        return {
            error: new PeerProtocolError(
                "RATE_LIMITED",
                429,
                "Remote peer rate limit exceeded.",
                retryOpts,
            ),
            invalidateDiscovery: false,
            linkRejected: false,
            protocolDefect: false,
        };
    }

    if (status === 413) {
        return {
            error: new PeerProtocolError(
                "SIZE_LIMIT",
                413,
                "Request or response exceeded the peer size limit.",
            ),
            invalidateDiscovery: false,
            linkRejected: false,
            protocolDefect: false,
        };
    }

    if (status === 503) {
        return {
            error: new PeerProtocolError(
                "REMOTE_REJECTED",
                503,
                "Remote peer is temporarily unavailable.",
                retryOpts,
            ),
            invalidateDiscovery: false,
            linkRejected: false,
            protocolDefect: false,
        };
    }

    return {
        error: new PeerProtocolError(
            "REMOTE_REJECTED",
            502,
            `Remote peer rejected the request (HTTP ${status}).`,
        ),
        invalidateDiscovery: false,
        linkRejected: false,
        protocolDefect: status >= 500 || !signed,
    };
}

// ─── Strict A-side Request Validators (before signing/sending) ──────────────

export function validateRelayStartInput(raw: unknown): PeerStartRequest {
    if (!isPlainRecord(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Start request must be a JSON object.");
    }

    assertAllowedKeys(raw, RELAY_START_INPUT_KEYS, "Start request");

    const operationKey = parsePeerOperationKey(raw.operationKey).token;
    const payload: PeerStartPayload = validatePeerStartPayload({
        ...(raw.folder === undefined ? {} : { folder: raw.folder }),
        ...(raw.sandbox === undefined ? {} : { sandbox: raw.sandbox }),
        model: raw.model,
        message: raw.message,
        ...(raw.delegation === undefined ? {} : { delegation: raw.delegation }),
        ...(raw.title === undefined ? {} : { title: raw.title }),
        ...(raw.thinking === undefined ? {} : { thinking: raw.thinking }),
        ...(raw.worktree === undefined ? {} : { worktree: raw.worktree }),
    });

    return Object.freeze({ op: "start", operationKey, payload });
}

export function validateRelayMessageInput(sessionId: unknown, raw: unknown): PeerMessageRequest {
    const validSessionId = validatePositiveSessionId(sessionId);

    if (!isPlainRecord(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Message request must be a JSON object.");
    }

    assertAllowedKeys(raw, RELAY_MESSAGE_INPUT_KEYS, "Message request");

    const operationKey = parsePeerOperationKey(raw.operationKey).token;
    const payload: PeerMessagePayload = validatePeerMessagePayload({
        text: raw.text,
        ...(raw.mode === undefined ? {} : { mode: raw.mode }),
        ...(raw.delegation === undefined ? {} : { delegation: raw.delegation }),
    });

    return Object.freeze({
        op: "message",
        sessionId: validSessionId,
        operationKey,
        payload,
    });
}

export function validateRelayStopInput(sessionId: unknown, raw: unknown): PeerStopRequest {
    const validSessionId = validatePositiveSessionId(sessionId);

    if (!isPlainRecord(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Stop request must be a JSON object.");
    }

    assertAllowedKeys(raw, RELAY_STOP_INPUT_KEYS, "Stop request");

    const operationKey = parsePeerOperationKey(raw.operationKey).token;
    const payload: PeerStopPayload = validatePeerStopPayload({
        ...(raw.expectedSubmissionIds === undefined
            ? {}
            : { expectedSubmissionIds: raw.expectedSubmissionIds }),
        ...(raw.requireControlledRun === undefined
            ? {}
            : { requireControlledRun: raw.requireControlledRun }),
    });

    return Object.freeze({
        op: "stop",
        sessionId: validSessionId,
        operationKey,
        payload,
    });
}

export function validateRelayArchiveInput(sessionId: unknown, raw: unknown): PeerArchiveRequest {
    const validSessionId = validatePositiveSessionId(sessionId);

    if (!isPlainRecord(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Archive request must be a JSON object.");
    }

    assertAllowedKeys(raw, RELAY_ARCHIVE_INPUT_KEYS, "Archive request");

    const operationKey = parsePeerOperationKey(raw.operationKey).token;
    const payload: PeerArchivePayload = validatePeerArchivePayload(
        raw.archived === undefined ? {} : { archived: raw.archived },
    );

    return Object.freeze({
        op: "archive",
        sessionId: validSessionId,
        operationKey,
        payload,
    });
}

// ─── Strict A-side Reply Validators & Redactors (even for signed malicious B) ──

/** Validate, sanitize, redact, and reach-check `GET /peer/v1/sessions` reply from B. */
export function parseVerifiedSessionsListReply(
    rawBody: Uint8Array,
    link: StoredOutgoingLink,
    redact?: (text: string) => string,
    maxBytes = MAX_RESPONSE_BYTES,
): PeerSessionsListResponse {
    const parsed = parseReplyObject(rawBody, maxBytes, SESSIONS_LIST_KEYS, "Peer sessions reply");

    if (!Array.isArray(parsed.sessions) || parsed.sessions.length > MAX_PEER_SESSIONS_LIST) {
        unverified("Peer sessions reply contains an invalid or oversized sessions list.");
    }

    const truncated = requireBool(parsed.truncated, "sessions.truncated");
    const seenIds = new Set<number>();
    const sessions: PeerSessionSummary[] = [];

    for (const rawItem of parsed.sessions) {
        if (!isPlainRecord(rawItem)) {
            unverified("Peer session item must be an object.");
        }

        try {
            assertAllowedKeys(rawItem, SESSION_SUMMARY_KEYS, "Peer session item");
        } catch {
            unverified("Peer session item contains an unexpected field.");
        }

        assertItemByteBound(rawItem, "Peer session item");

        const id = requirePositiveInt(rawItem.id, "session.id");

        if (seenIds.has(id)) {
            unverified("Peer sessions reply contains a duplicate session id.");
        }

        seenIds.add(id);

        const ownOrigin = requireBool(rawItem.ownOrigin, "session.ownOrigin");

        // Fail closed if a malicious B returns non-own sessions on an `own`-reach link.
        if (link.ceiling.reach === "own" && !ownOrigin) {
            unverified("Peer sessions reply violated the link reach ceiling.");
        }

        const rawTitle = requireString(rawItem.title, "session.title");
        const title = sanitizePeerOneLine(rawTitle, 120, redact) || "New session";
        const archived = requireBool(rawItem.archived, "session.archived");
        const createdAt = requireNonNegInt(rawItem.createdAt, "session.createdAt");
        const updatedAt = requireNonNegInt(rawItem.updatedAt, "session.updatedAt");
        const status = rawItem.status;

        if (typeof status !== "string" || !SESSION_STATUSES.has(status)) {
            unverified("Peer session item has an invalid status.");
        }

        const busy = requireBool(rawItem.busy, "session.busy");
        const waiting = requireBool(rawItem.waiting, "session.waiting");
        const model =
            rawItem.model === null
                ? null
                : sanitizePeerOneLine(requireString(rawItem.model, "session.model"), 120, redact) ||
                  null;
        const step =
            rawItem.step === null
                ? null
                : sanitizePeerOneLine(requireString(rawItem.step, "session.step"), 160, redact) ||
                  null;
        let failure: string | null = null;

        if (rawItem.failure !== null) {
            const rawFailure = requireString(rawItem.failure, "session.failure");

            failure = rawFailure.trim() === "" ? null : GENERIC_PEER_RUN_FAILURE;
        }

        const endedAt = requireNullableNonNegInt(rawItem.endedAt, "session.endedAt");
        let activeRunSubmissionIds: readonly string[] | undefined;

        if (rawItem.activeRunSubmissionIds !== undefined) {
            if (
                !Array.isArray(rawItem.activeRunSubmissionIds) ||
                rawItem.activeRunSubmissionIds.length > MAX_SUBMISSION_IDS_PER_EVENT
            ) {
                unverified("Peer session activeRunSubmissionIds is invalid or oversized.");
            }

            const ids: string[] = [];

            for (const sub of rawItem.activeRunSubmissionIds) {
                if (typeof sub !== "string" || !POSITIVE_INT_STRING_RE.test(sub)) {
                    unverified("Peer session activeRunSubmissionIds entry is invalid.");
                }

                ids.push(sub);
            }

            activeRunSubmissionIds = Object.freeze(ids);
        }

        let spendUsd: number | undefined;

        if (rawItem.spendUsd !== undefined) {
            if (
                typeof rawItem.spendUsd !== "number" ||
                !Number.isFinite(rawItem.spendUsd) ||
                rawItem.spendUsd < 0 ||
                rawItem.spendUsd > MAX_SPEND_USD_LIMIT
            ) {
                unverified("Peer session spendUsd is invalid or negative.");
            }

            spendUsd = Math.round(rawItem.spendUsd * 1_000_000) / 1_000_000;
        }

        let stopBy: PeerRunStopBy | undefined;

        if (rawItem.stopBy !== undefined) {
            if (typeof rawItem.stopBy !== "string" || !STOP_BY_VALUES.has(rawItem.stopBy)) {
                unverified("Peer session stopBy is invalid.");
            }

            stopBy = rawItem.stopBy as PeerRunStopBy;
        }

        let worktreeBranch: string | undefined;

        if (rawItem.worktreeBranch !== undefined) {
            if (!isSafePeerWorktreeBranch(rawItem.worktreeBranch)) {
                unverified("Peer session worktreeBranch is invalid.");
            }

            if (ownOrigin) {
                worktreeBranch = rawItem.worktreeBranch;
            }
        }

        let sandboxed: true | undefined;

        if (rawItem.sandboxed !== undefined) {
            if (rawItem.sandboxed !== true || worktreeBranch !== undefined) {
                unverified("Peer session sandboxed flag is invalid.");
            }

            if (ownOrigin) {
                sandboxed = true;
            }
        }

        sessions.push(
            Object.freeze({
                id,
                title,
                ownOrigin,
                archived,
                createdAt,
                updatedAt,
                status: status as PeerSessionSummary["status"],
                busy,
                waiting,
                model,
                step,
                failure,
                endedAt,
                ...(activeRunSubmissionIds === undefined ? {} : { activeRunSubmissionIds }),
                ...(spendUsd === undefined ? {} : { spendUsd }),
                ...(stopBy === undefined ? {} : { stopBy }),
                ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
                ...(sandboxed === true ? { sandboxed: true } : {}),
            }),
        );
    }

    return Object.freeze({
        sessions: Object.freeze(sessions),
        truncated,
    });
}

function parseVerifiedTranscriptEntry(
    raw: unknown,
    redact?: (text: string) => string,
): PeerTranscriptEntry {
    if (!isPlainRecord(raw)) {
        unverified("Peer transcript entry must be an object.");
    }

    assertItemByteBound(raw, "Peer transcript entry");

    const kind = raw.kind;

    if (kind === "user") {
        try {
            assertAllowedKeys(raw, USER_ENTRY_KEYS, "Peer user entry");
        } catch {
            unverified("Peer user entry contains an unexpected field.");
        }

        const id = requirePositiveInt(raw.id, "entry.id");
        const rawText = requireString(raw.text, "entry.text");
        const sanitized = sanitizePeerPlainText(rawText, MAX_PEER_ENTRY_TEXT_BYTES, redact);
        const truncated = requireBool(raw.truncated, "entry.truncated") || sanitized.truncated;
        const hasAttachments = requireBool(raw.hasAttachments, "entry.hasAttachments");
        const at = requireNullablePositiveInt(raw.at, "entry.at");

        return Object.freeze({
            id,
            kind: "user",
            text: sanitized.text,
            truncated,
            hasAttachments,
            at,
        });
    }

    if (kind === "assistant") {
        try {
            assertAllowedKeys(raw, ASSISTANT_ENTRY_KEYS, "Peer assistant entry");
        } catch {
            unverified("Peer assistant entry contains an unexpected field.");
        }

        const id = requirePositiveInt(raw.id, "entry.id");
        const rawText = requireString(raw.text, "entry.text");
        const sanitized = sanitizePeerPlainText(rawText, MAX_PEER_ENTRY_TEXT_BYTES, redact);
        const truncated = requireBool(raw.truncated, "entry.truncated") || sanitized.truncated;

        if (!Array.isArray(raw.tools) || raw.tools.length > MAX_TOOL_SUMMARIES_PER_ENTRY) {
            unverified("Peer assistant entry tools list is invalid or oversized.");
        }

        const tools: PeerToolCallSummary[] = [];

        for (const rawTool of raw.tools) {
            if (!isPlainRecord(rawTool)) {
                unverified("Peer tool call summary must be an object.");
            }

            try {
                assertAllowedKeys(rawTool, TOOL_CALL_SUMMARY_KEYS, "Peer tool call summary");
            } catch {
                unverified("Peer tool call summary contains an unexpected field.");
            }

            const callId =
                sanitizePeerOneLine(requireString(rawTool.id, "tool.id"), 64, redact) || "call";
            const name =
                sanitizePeerOneLine(requireString(rawTool.name, "tool.name"), 64, redact) || "tool";

            tools.push(Object.freeze({ id: callId, name }));
        }

        const stopReason =
            raw.stopReason === null
                ? null
                : sanitizePeerOneLine(
                      requireString(raw.stopReason, "entry.stopReason"),
                      32,
                      redact,
                  ) || null;
        let error: string | null = null;

        if (raw.error !== null) {
            const rawError = requireString(raw.error, "entry.error");

            error = rawError.trim() === "" ? null : GENERIC_PEER_MODEL_ERROR;
        }

        const model =
            raw.model === null
                ? null
                : sanitizePeerOneLine(requireString(raw.model, "entry.model"), 120, redact) || null;
        const at = requireNullablePositiveInt(raw.at, "entry.at");

        return Object.freeze({
            id,
            kind: "assistant",
            text: sanitized.text,
            truncated,
            tools: Object.freeze(tools),
            stopReason,
            error,
            model,
            at,
        });
    }

    if (kind === "tool_summary") {
        try {
            assertAllowedKeys(raw, TOOL_SUMMARY_ENTRY_KEYS, "Peer tool_summary entry");
        } catch {
            unverified("Peer tool_summary entry contains an unexpected field.");
        }

        const id = requirePositiveInt(raw.id, "entry.id");
        const callId =
            sanitizePeerOneLine(requireString(raw.callId, "entry.callId"), 64, redact) || "call";
        const name =
            sanitizePeerOneLine(requireString(raw.name, "entry.name"), 64, redact) || "tool";
        const isError = requireBool(raw.isError, "entry.isError");

        // Validate summary is a string, then ALWAYS normalize to static text (never relay raw tool output).
        requireString(raw.summary, "entry.summary");

        const at = requireNullablePositiveInt(raw.at, "entry.at");

        return Object.freeze({
            id,
            kind: "tool_summary",
            callId,
            name,
            isError,
            summary: isError ? "Tool call failed." : "Tool call completed.",
            at,
        });
    }

    if (kind === "notice") {
        try {
            assertAllowedKeys(raw, NOTICE_ENTRY_KEYS, "Peer notice entry");
        } catch {
            unverified("Peer notice entry contains an unexpected field.");
        }

        const id = requirePositiveInt(raw.id, "entry.id");
        const category = raw.category;

        if (typeof category !== "string" || !NOTICE_CATEGORIES.has(category)) {
            unverified("Peer notice entry has an invalid category.");
        }

        const rawText = requireString(raw.text, "entry.text");
        const sanitized = sanitizePeerPlainText(rawText, MAX_NOTICE_TEXT_BYTES, redact);
        const truncated = requireBool(raw.truncated, "entry.truncated") || sanitized.truncated;
        const at = requireNullablePositiveInt(raw.at, "entry.at");

        return Object.freeze({
            id,
            kind: "notice",
            category: category as Extract<PeerTranscriptEntry, { kind: "notice" }>["category"],
            text: sanitized.text,
            truncated,
            at,
        });
    }

    unverified("Peer transcript entry has an unsupported kind.");
}

/** Validate, sanitize, and redact `GET /peer/v1/sessions/:id/entries` reply from B. */
export function parseVerifiedEntriesReply(
    rawBody: Uint8Array,
    expectedSessionId: number,
    redact?: (text: string) => string,
    maxBytes = MAX_RESPONSE_BYTES,
): PeerEntriesResponse {
    const parsed = parseReplyObject(rawBody, maxBytes, ENTRIES_RESPONSE_KEYS, "Peer entries reply");
    const sessionId = requirePositiveInt(parsed.sessionId, "entries.sessionId");

    if (sessionId !== expectedSessionId) {
        unverified("Peer entries reply sessionId does not match the requested session.");
    }

    if (!Array.isArray(parsed.entries) || parsed.entries.length > MAX_PEER_ENTRIES_PAGE) {
        unverified("Peer entries reply contains an invalid or oversized entries list.");
    }

    const nextAfter = requireNonNegInt(parsed.nextAfter, "entries.nextAfter");
    const hasMore = requireBool(parsed.hasMore, "entries.hasMore");
    const entries = parsed.entries.map((entry) => parseVerifiedTranscriptEntry(entry, redact));

    return Object.freeze({
        sessionId,
        entries: Object.freeze(entries),
        nextAfter,
        hasMore,
    });
}

/** Validate, sanitize, and redact `GET /peer/v1/events` reply from B. */
export function parseVerifiedEventsReply(
    rawBody: Uint8Array,
    redact?: (text: string) => string,
    maxBytes = MAX_RESPONSE_BYTES,
): PeerEventsResponse {
    const parsed = parseReplyObject(rawBody, maxBytes, EVENTS_RESPONSE_KEYS, "Peer events reply");
    const nextCursor = requireString(parsed.nextCursor, "events.nextCursor");

    if (
        nextCursor.length === 0 ||
        nextCursor.length > MAX_PEER_CURSOR_LENGTH ||
        !CURSOR_TOKEN_RE.test(nextCursor)
    ) {
        unverified("Peer events reply returned an invalid cursor.");
    }

    const hasMore = requireBool(parsed.hasMore, "events.hasMore");
    const reset = requireBool(parsed.reset, "events.reset");

    if (!Array.isArray(parsed.events) || parsed.events.length > MAX_PEER_EVENTS_PAGE) {
        unverified("Peer events reply contains an invalid or oversized events list.");
    }

    const events: PeerStateEvent[] = [];

    for (const rawItem of parsed.events) {
        if (!isPlainRecord(rawItem)) {
            unverified("Peer event item must be an object.");
        }

        try {
            assertAllowedKeys(rawItem, EVENT_ITEM_KEYS, "Peer event item");
        } catch {
            unverified("Peer event item contains an unexpected field.");
        }

        assertItemByteBound(rawItem, "Peer event item");

        const seq = requirePositiveInt(rawItem.seq, "event.seq");
        const type = rawItem.type;

        if (typeof type !== "string" || !EVENT_TYPES.has(type)) {
            unverified("Peer event item has an invalid event type.");
        }

        const sessionId = requirePositiveInt(rawItem.sessionId, "event.sessionId");
        const at = requireNonNegInt(rawItem.at, "event.at");
        let title: string | undefined;

        if (rawItem.title !== undefined) {
            const cleaned = sanitizePeerOneLine(
                requireString(rawItem.title, "event.title"),
                120,
                redact,
            );

            if (cleaned !== "") {
                title = cleaned;
            }
        }

        const archived =
            rawItem.archived === undefined
                ? undefined
                : requireBool(rawItem.archived, "event.archived");
        let outcome: "done" | "failed" | "aborted" | undefined;

        if (rawItem.outcome !== undefined) {
            if (typeof rawItem.outcome !== "string" || !EVENT_OUTCOMES.has(rawItem.outcome)) {
                unverified("Peer event item has an invalid outcome.");
            }

            outcome = rawItem.outcome as "done" | "failed" | "aborted";
        }

        let failure: string | undefined;

        if (rawItem.failure !== undefined) {
            const rawFailure = requireString(rawItem.failure, "event.failure");

            if (rawFailure.trim() !== "") {
                failure = GENERIC_PEER_RUN_FAILURE;
            }
        }

        let entryId: number | null | undefined;

        if (rawItem.entryId !== undefined) {
            entryId =
                rawItem.entryId === null
                    ? null
                    : requirePositiveInt(rawItem.entryId, "event.entryId");
        }

        let submissionIds: readonly string[] | undefined;

        if (rawItem.submissionIds !== undefined) {
            if (
                !Array.isArray(rawItem.submissionIds) ||
                rawItem.submissionIds.length > MAX_SUBMISSION_IDS_PER_EVENT
            ) {
                unverified("Peer event submissionIds is invalid or oversized.");
            }

            const ids: string[] = [];

            for (const sub of rawItem.submissionIds) {
                if (typeof sub !== "string" || !POSITIVE_INT_STRING_RE.test(sub)) {
                    unverified("Peer event submissionIds entry is invalid.");
                }

                ids.push(sub);
            }

            submissionIds = Object.freeze(ids);
        }

        let stopBy: PeerRunStopBy | undefined;

        if (rawItem.stopBy !== undefined) {
            if (typeof rawItem.stopBy !== "string" || !STOP_BY_VALUES.has(rawItem.stopBy)) {
                unverified("Peer event stopBy is invalid.");
            }

            stopBy = rawItem.stopBy as PeerRunStopBy;
        }

        let finalText: string | undefined;
        let finalTextTruncated =
            rawItem.finalTextTruncated === undefined
                ? undefined
                : requireBool(rawItem.finalTextTruncated, "event.finalTextTruncated");

        if (rawItem.finalText !== undefined) {
            const rawFinal = requireString(rawItem.finalText, "event.finalText");
            const sanitized = sanitizePeerPlainText(rawFinal, MAX_FINAL_TEXT_BYTES, redact);
            const chars = [...sanitized.text];
            const clipped =
                chars.length > MAX_FINAL_TEXT_CHARS
                    ? chars.slice(0, MAX_FINAL_TEXT_CHARS).join("")
                    : sanitized.text;

            finalText = clipped;

            if (sanitized.truncated || chars.length > MAX_FINAL_TEXT_CHARS) {
                finalTextTruncated = true;
            }
        }

        let runCostUsd: number | undefined;

        if (rawItem.runCostUsd !== undefined) {
            if (
                typeof rawItem.runCostUsd !== "number" ||
                !Number.isFinite(rawItem.runCostUsd) ||
                rawItem.runCostUsd < 0 ||
                rawItem.runCostUsd > MAX_SPEND_USD_LIMIT
            ) {
                unverified("Peer event runCostUsd is invalid or negative.");
            }

            runCostUsd = Math.round(rawItem.runCostUsd * 1_000_000) / 1_000_000;
        }

        let sessionSpendUsd: number | undefined;

        if (rawItem.sessionSpendUsd !== undefined) {
            if (
                typeof rawItem.sessionSpendUsd !== "number" ||
                !Number.isFinite(rawItem.sessionSpendUsd) ||
                rawItem.sessionSpendUsd < 0 ||
                rawItem.sessionSpendUsd > MAX_SPEND_USD_LIMIT
            ) {
                unverified("Peer event sessionSpendUsd is invalid or negative.");
            }

            sessionSpendUsd = Math.round(rawItem.sessionSpendUsd * 1_000_000) / 1_000_000;
        }

        events.push(
            Object.freeze({
                seq,
                type: type as PeerStateEventType,
                sessionId,
                at,
                ...(title === undefined ? {} : { title }),
                ...(archived === undefined ? {} : { archived }),
                ...(outcome === undefined ? {} : { outcome }),
                ...(failure === undefined ? {} : { failure }),
                ...(entryId === undefined ? {} : { entryId }),
                ...(submissionIds === undefined ? {} : { submissionIds }),
                ...(stopBy === undefined ? {} : { stopBy }),
                ...(finalText === undefined ? {} : { finalText }),
                ...(finalTextTruncated === undefined ? {} : { finalTextTruncated }),
                ...(runCostUsd === undefined ? {} : { runCostUsd }),
                ...(sessionSpendUsd === undefined ? {} : { sessionSpendUsd }),
            }),
        );
    }

    let sessionSpend: readonly PeerSessionSpendPoint[] | undefined;

    if (parsed.sessionSpend !== undefined) {
        if (
            !Array.isArray(parsed.sessionSpend) ||
            parsed.sessionSpend.length > MAX_SESSION_SPEND_POINTS
        ) {
            unverified("Peer events sessionSpend is invalid or oversized.");
        }

        const points: PeerSessionSpendPoint[] = [];

        for (const rawPoint of parsed.sessionSpend) {
            if (!isPlainRecord(rawPoint)) {
                unverified("Peer events sessionSpend point must be an object.");
            }

            try {
                assertAllowedKeys(rawPoint, SESSION_SPEND_POINT_KEYS, "Peer session spend point");
            } catch {
                unverified("Peer events sessionSpend point contains an unexpected field.");
            }

            const sessionId = requirePositiveInt(rawPoint.sessionId, "sessionSpend.sessionId");

            if (
                typeof rawPoint.spendUsd !== "number" ||
                !Number.isFinite(rawPoint.spendUsd) ||
                rawPoint.spendUsd < 0 ||
                rawPoint.spendUsd > MAX_SPEND_USD_LIMIT
            ) {
                unverified("Peer events sessionSpend.spendUsd is invalid or negative.");
            }

            points.push(
                Object.freeze({
                    sessionId,
                    spendUsd: Math.round(rawPoint.spendUsd * 1_000_000) / 1_000_000,
                }),
            );
        }

        sessionSpend = Object.freeze(points);
    }

    return Object.freeze({
        events: Object.freeze(events),
        nextCursor,
        hasMore,
        reset,
        ...(sessionSpend === undefined ? {} : { sessionSpend }),
    });
}

/**
 * Validate `GET /peer/v1/folders` reply from B: label-only (rejects paths/extra fields) and
 * strictly intersected with `link.ceiling.folders` so B can never widen discovered folders.
 */
export function parseVerifiedFoldersReply(
    rawBody: Uint8Array,
    link: StoredOutgoingLink,
    maxBytes = MAX_PEER_DISCOVERY_RESPONSE_BYTES,
): PeerFoldersResponse {
    const parsed = parseReplyObject(rawBody, maxBytes, FOLDERS_RESPONSE_KEYS, "Peer folders reply");

    if (!Array.isArray(parsed.folders) || parsed.folders.length > MAX_FOLDERS) {
        unverified("Peer folders reply contains an invalid or oversized folders list.");
    }

    const allowedLabels = new Set(link.ceiling.folders);
    const seen = new Set<string>();
    const folders: PeerFolderDescriptor[] = [];

    for (const rawItem of parsed.folders) {
        if (!isPlainRecord(rawItem)) {
            unverified("Peer folder descriptor must be an object.");
        }

        try {
            assertAllowedKeys(rawItem, FOLDER_ITEM_KEYS, "Peer folder descriptor");
        } catch {
            unverified("Peer folder descriptor contains an unexpected field.");
        }

        let label: string;

        try {
            label = validatePeerDisplayName(rawItem.label, "Folder label");
        } catch {
            unverified("Peer folder label is invalid.");
        }

        if (rawItem.worktree !== undefined && typeof rawItem.worktree !== "boolean") {
            unverified("Peer folder worktree flag must be a boolean.");
        }

        if (!allowedLabels.has(label) || seen.has(label)) {
            continue;
        }

        const worktree = rawItem.worktree === true && link.ceiling.allowWorktree === true;

        seen.add(label);
        folders.push(Object.freeze(worktree ? { label, worktree: true } : { label }));
    }

    folders.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));

    return Object.freeze({ folders: Object.freeze(folders) });
}

/**
 * Validate `GET /peer/v1/models` reply from B: strictly checks `id === "${provider}/${modelId}"`
 * and strictly intersects with `link.ceiling.models` so B can never widen discovered models.
 */
export function parseVerifiedModelsReply(
    rawBody: Uint8Array,
    link: StoredOutgoingLink,
    redact?: (text: string) => string,
    maxBytes = MAX_PEER_DISCOVERY_RESPONSE_BYTES,
): PeerModelsResponse {
    const parsed = parseReplyObject(rawBody, maxBytes, MODELS_RESPONSE_KEYS, "Peer models reply");

    if (!Array.isArray(parsed.models) || parsed.models.length > MAX_MODELS) {
        unverified("Peer models reply contains an invalid or oversized models list.");
    }

    const allowedModels = new Set(link.ceiling.models);
    const seen = new Set<string>();
    const models: PeerModelDescriptor[] = [];

    for (const rawItem of parsed.models) {
        if (!isPlainRecord(rawItem)) {
            unverified("Peer model descriptor must be an object.");
        }

        try {
            assertAllowedKeys(rawItem, MODEL_ITEM_KEYS, "Peer model descriptor");
        } catch {
            unverified("Peer model descriptor contains an unexpected field.");
        }

        let id: string;

        try {
            id = validatePeerModelId(rawItem.id);
        } catch {
            unverified("Peer model descriptor id is invalid.");
        }

        const provider = sanitizePeerOneLine(
            requireString(rawItem.provider, "model.provider"),
            40,
            redact,
        );
        const modelId = sanitizePeerOneLine(
            requireString(rawItem.modelId, "model.modelId"),
            80,
            redact,
        );
        const name =
            sanitizePeerOneLine(requireString(rawItem.name, "model.name"), 120, redact) || modelId;

        if (`${provider}/${modelId}` !== id) {
            unverified("Peer model descriptor provider/modelId does not match id.");
        }

        if (!allowedModels.has(id) || seen.has(id)) {
            continue;
        }

        seen.add(id);
        models.push(Object.freeze({ id, provider, modelId, name }));
    }

    models.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    return Object.freeze({ models: Object.freeze(models) });
}

function requireMutationStatus(value: unknown, label: string): PeerMutationOutcomeStatus {
    if (typeof value !== "string" || !MUTATION_STATUSES.has(value)) {
        unverified(`${label} has an invalid mutation status.`);
    }

    return value as PeerMutationOutcomeStatus;
}

/** Validate `POST /peer/v1/sessions` reply from B. */
export function parseVerifiedStartReply(
    rawBody: Uint8Array,
    maxBytes = MAX_PEER_MUTATION_RESPONSE_BYTES,
): ParsedPeerStartReply {
    const parsed = parseReplyObject(rawBody, maxBytes, START_REPLY_KEYS, "Peer start reply");

    if (parsed.op !== "start") {
        unverified("Peer start reply op mismatch.");
    }

    const sessionId = requirePositiveInt(parsed.sessionId, "start.sessionId");
    const submissionId =
        parsed.submissionId === undefined
            ? undefined
            : requireBoundedId(parsed.submissionId, "start.submissionId");
    const status = requireMutationStatus(parsed.status, "start.status");
    let worktreeBranch: string | undefined;

    if (parsed.worktreeBranch !== undefined) {
        if (!isSafePeerWorktreeBranch(parsed.worktreeBranch)) {
            unverified("Peer start reply worktreeBranch is invalid.");
        }

        worktreeBranch = parsed.worktreeBranch;
    }

    let sandboxed: true | undefined;

    if (parsed.sandboxed !== undefined) {
        if (parsed.sandboxed !== true || worktreeBranch !== undefined) {
            unverified("Peer start reply sandboxed flag is invalid.");
        }

        sandboxed = true;
    }

    return Object.freeze({
        op: "start",
        sessionId,
        ...(submissionId === undefined ? {} : { submissionId }),
        status,
        ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
        ...(sandboxed === true ? { sandboxed: true } : {}),
    });
}

/** Validate `POST /peer/v1/sessions/:id/messages` reply from B. */
export function parseVerifiedMessageReply(
    rawBody: Uint8Array,
    expectedSessionId: number,
    maxBytes = MAX_PEER_MUTATION_RESPONSE_BYTES,
): ParsedPeerMessageReply {
    const parsed = parseReplyObject(rawBody, maxBytes, MESSAGE_REPLY_KEYS, "Peer message reply");

    if (parsed.op !== "message") {
        unverified("Peer message reply op mismatch.");
    }

    const sessionId = requirePositiveInt(parsed.sessionId, "message.sessionId");

    if (sessionId !== expectedSessionId) {
        unverified("Peer message reply sessionId does not match target session.");
    }

    const submissionId = requireBoundedId(parsed.submissionId, "message.submissionId");
    const status = requireMutationStatus(parsed.status, "message.status");

    return Object.freeze({
        op: "message",
        sessionId,
        submissionId,
        status,
    });
}

/** Validate `POST /peer/v1/sessions/:id/stop` reply from B. */
export function parseVerifiedStopReply(
    rawBody: Uint8Array,
    expectedSessionId: number,
    maxBytes = MAX_PEER_MUTATION_RESPONSE_BYTES,
): ParsedPeerStopReply {
    const parsed = parseReplyObject(rawBody, maxBytes, STOP_REPLY_KEYS, "Peer stop reply");

    if (parsed.op !== "stop") {
        unverified("Peer stop reply op mismatch.");
    }

    const sessionId = requirePositiveInt(parsed.sessionId, "stop.sessionId");

    if (sessionId !== expectedSessionId) {
        unverified("Peer stop reply sessionId does not match target session.");
    }

    const stopped = requireBool(parsed.stopped, "stop.stopped");
    const withdrawn = requireNonNegInt(parsed.withdrawn, "stop.withdrawn");
    const status = requireMutationStatus(parsed.status, "stop.status");

    return Object.freeze({
        op: "stop",
        sessionId,
        stopped,
        withdrawn,
        status,
    });
}

/** Validate `POST /peer/v1/sessions/:id/archive` reply from B. */
export function parseVerifiedArchiveReply(
    rawBody: Uint8Array,
    expectedSessionId: number,
    maxBytes = MAX_PEER_MUTATION_RESPONSE_BYTES,
): ParsedPeerArchiveReply {
    const parsed = parseReplyObject(rawBody, maxBytes, ARCHIVE_REPLY_KEYS, "Peer archive reply");

    if (parsed.op !== "archive") {
        unverified("Peer archive reply op mismatch.");
    }

    const sessionId = requirePositiveInt(parsed.sessionId, "archive.sessionId");

    if (sessionId !== expectedSessionId) {
        unverified("Peer archive reply sessionId does not match target session.");
    }

    const archived = requireBool(parsed.archived, "archive.archived");
    const repeating = requireNonNegInt(parsed.repeating, "archive.repeating");
    const status = requireMutationStatus(parsed.status, "archive.status");

    return Object.freeze({
        op: "archive",
        sessionId,
        archived,
        repeating,
        status,
    });
}

/** Strict query validator for `listSessionEntries` / `listSessionEntriesAsAgent` on A. */
export function buildCanonicalEntriesQuery(options: {
    readonly after?: number;
    readonly before?: number;
    readonly limit?: number;
    readonly tail?: boolean;
}): string {
    const tail = options.tail === true;

    if (tail && options.after !== undefined) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "after cannot be combined with tail.");
    }

    if (!tail && options.before !== undefined) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "before requires tail.");
    }

    const parts: string[] = [];

    if (options.after !== undefined) {
        const after = assertSafeNonNegativeInt(options.after, "after");

        parts.push(`after=${after}`);
    }

    if (options.before !== undefined) {
        const before = assertSafeNonNegativeInt(options.before, "before");

        if (before < 1) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "before must be a positive integer.");
        }

        parts.push(`before=${before}`);
    }

    if (options.limit !== undefined) {
        const limit = assertSafeNonNegativeInt(options.limit, "limit", MAX_PEER_ENTRIES_PAGE);

        if (limit < 1) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                `limit must be an integer between 1 and ${MAX_PEER_ENTRIES_PAGE}.`,
            );
        }

        parts.push(`limit=${limit}`);
    }

    if (tail) {
        parts.push("tail=1");
    }

    // Already sorted alphabetically: "after" < "before" < "limit" < "tail"
    return parts.join("&");
}

/** Strict query validator for `pollEvents` on A. */
export function buildCanonicalEventsQuery(
    options: {
        readonly cursor?: string;
        readonly limit?: number;
        readonly waitMs?: number;
    },
    maxWaitMs: number,
): { readonly query: string; readonly waitMs: number } {
    const parts: string[] = [];

    if (options.cursor !== undefined && options.cursor !== "") {
        if (
            typeof options.cursor !== "string" ||
            options.cursor.length > MAX_PEER_CURSOR_LENGTH ||
            !CURSOR_TOKEN_RE.test(options.cursor)
        ) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Event cursor is invalid.");
        }

        parts.push(`cursor=${encodeURIComponent(options.cursor)}`);
    }

    if (options.limit !== undefined) {
        const limit = assertSafeNonNegativeInt(options.limit, "limit", MAX_PEER_EVENTS_PAGE);

        if (limit < 1) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                `limit must be an integer between 1 and ${MAX_PEER_EVENTS_PAGE}.`,
            );
        }

        parts.push(`limit=${limit}`);
    }

    const waitMs =
        options.waitMs === undefined
            ? 0
            : assertSafeNonNegativeInt(options.waitMs, "waitMs", maxWaitMs);

    if (options.waitMs !== undefined) {
        parts.push(`waitMs=${waitMs}`);
    }

    // Already sorted alphabetically: "cursor" < "limit" < "waitMs"
    return { query: parts.join("&"), waitMs };
}

/** Validate a signed `GET /peer/v1/spend` reply fail-closed on A. */
export function parseVerifiedSpendReply(
    rawBody: Uint8Array,
    maxBytes = MAX_PEER_SPEND_RESPONSE_BYTES,
): PeerObservedSpend {
    const parsed = parseBoundedJson(rawBody, maxBytes, "Peer spend response");

    if (!isPlainRecord(parsed)) {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Peer spend response must be a JSON object.",
        );
    }

    assertAllowedKeys(parsed, SPEND_RESPONSE_KEYS, "Peer spend response");

    if (
        typeof parsed.observedSpendUsd !== "number" ||
        !Number.isFinite(parsed.observedSpendUsd) ||
        parsed.observedSpendUsd < 0 ||
        parsed.observedSpendUsd > MAX_SPEND_USD_LIMIT * 10
    ) {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Peer spend observedSpendUsd is invalid.",
        );
    }

    let maxSpendUsd: number | null;

    if (parsed.maxSpendUsd === null) {
        maxSpendUsd = null;
    } else if (
        typeof parsed.maxSpendUsd === "number" &&
        Number.isFinite(parsed.maxSpendUsd) &&
        parsed.maxSpendUsd >= 0 &&
        parsed.maxSpendUsd <= MAX_SPEND_USD_LIMIT
    ) {
        maxSpendUsd = Math.round(parsed.maxSpendUsd * 1_000_000) / 1_000_000;
    } else {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Peer spend maxSpendUsd is invalid.",
        );
    }

    const runningSessions = assertSafeNonNegativeInt(
        parsed.runningSessions,
        "runningSessions",
        MAX_RUNNING_SESSIONS_LIMIT * 10,
    );
    const maxRunningSessions = assertSafeNonNegativeInt(
        parsed.maxRunningSessions,
        "maxRunningSessions",
        MAX_RUNNING_SESSIONS_LIMIT,
    );
    const startsInHour = assertSafeNonNegativeInt(
        parsed.startsInHour,
        "startsInHour",
        MAX_STARTS_PER_HOUR_LIMIT * 10,
    );
    const maxStartsPerHour = assertSafeNonNegativeInt(
        parsed.maxStartsPerHour,
        "maxStartsPerHour",
        MAX_STARTS_PER_HOUR_LIMIT,
    );
    const messagesInHour = assertSafeNonNegativeInt(
        parsed.messagesInHour,
        "messagesInHour",
        MAX_MESSAGES_PER_HOUR_LIMIT * 10,
    );
    const maxMessagesPerHour = assertSafeNonNegativeInt(
        parsed.maxMessagesPerHour,
        "maxMessagesPerHour",
        MAX_MESSAGES_PER_HOUR_LIMIT,
    );
    const observedAt = assertSafeNonNegativeInt(parsed.observedAt, "observedAt");

    return Object.freeze({
        observedSpendUsd: Math.round(parsed.observedSpendUsd * 1_000_000) / 1_000_000,
        maxSpendUsd,
        runningSessions,
        maxRunningSessions,
        startsInHour,
        maxStartsPerHour,
        messagesInHour,
        maxMessagesPerHour,
        observedAt,
    });
}

const APPROVALS_RESPONSE_KEYS = new Set(["approvals", "truncated"]);
const DISPLAYABLE_APPROVAL_ITEM_KEYS = new Set([
    "displayable",
    "challenge",
    "payloadHash",
    "sessionId",
    "tool",
    "subject",
    "reason",
    "score",
    "createdAt",
]);
const LOCAL_ONLY_APPROVAL_ITEM_KEYS = new Set([
    "displayable",
    "sessionId",
    "tool",
    "createdAt",
    "localOnlyReason",
]);
const APPROVAL_DECIDE_INPUT_KEYS = new Set(["sessionId", "decision", "payloadHash"]);
const APPROVAL_DECIDE_REPLY_KEYS = new Set(["ok", "sessionId", "decision", "status"]);
const APPROVAL_TOOL_SET = new Set<string>(PEER_APPROVAL_TOOLS);
const LOCAL_ONLY_REASON_SET = new Set<string>(PEER_APPROVAL_LOCAL_ONLY_REASONS);

/** Build canonical query string for `GET /peer/v1/approvals?sessionId=`. */
export function buildCanonicalApprovalsQuery(
    options: { readonly sessionId?: number } = {},
): string {
    if (options.sessionId === undefined) {
        return "";
    }

    return `sessionId=${validatePositiveSessionId(options.sessionId)}`;
}

/** Validate owner-supplied approval decision input on A before signing and sending to B. */
export function validateRelayApprovalDecideInput(
    challenge: unknown,
    rawInput: unknown,
): PeerApprovalDecideRequest {
    if (!isLowerHex64(challenge)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid approval challenge.");
    }

    if (!isPlainRecord(rawInput)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Approval decision must be an object.");
    }

    assertAllowedKeys(rawInput, APPROVAL_DECIDE_INPUT_KEYS, "Approval decision");

    const sessionId = validatePositiveSessionId(rawInput.sessionId);

    if (rawInput.decision !== "allow" && rawInput.decision !== "deny") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Approval decision must be 'allow' or 'deny'.",
        );
    }

    if (!isLowerHex64(rawInput.payloadHash)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid approval payload hash.");
    }

    return Object.freeze({
        challenge,
        sessionId,
        decision: rawInput.decision,
        payloadHash: rawInput.payloadHash,
    });
}

/**
 * Validate a signed `GET /peer/v1/approvals` reply fail-closed on A (rules 43, 48).
 * Independently verifies exact safe display and exact `payloadHash` match; downgrades to
 * `displayable: false` if A's own `HiddenValues` would redact the text.
 */
export function parseVerifiedApprovalsReply(
    rawBody: Uint8Array,
    options: {
        readonly expectedSessionId?: number;
        readonly hidden?: Pick<HiddenValues, "replace">;
        readonly maxBytes?: number;
    } = {},
): PeerApprovalsListResponse {
    const parsed = parseReplyObject(
        rawBody,
        options.maxBytes ?? MAX_PEER_APPROVALS_RESPONSE_BYTES,
        APPROVALS_RESPONSE_KEYS,
        "Peer approvals response",
    );

    if (!Array.isArray(parsed.approvals)) {
        unverified("Peer approvals response must contain an approvals array.");
    }

    if (parsed.approvals.length > MAX_PEER_APPROVALS_LIST) {
        unverified(`Peer approvals list exceeds the ${MAX_PEER_APPROVALS_LIST}-item cap.`);
    }

    const truncated = requireBool(parsed.truncated, "Peer approvals truncated");
    const items: PeerApprovalItem[] = [];

    for (const rawItem of parsed.approvals) {
        if (!isPlainRecord(rawItem)) {
            unverified("Peer approval item must be a JSON object.");
        }

        const displayable = requireBool(rawItem.displayable, "Approval displayable");

        if (displayable) {
            try {
                assertAllowedKeys(
                    rawItem,
                    DISPLAYABLE_APPROVAL_ITEM_KEYS,
                    "Displayable peer approval",
                );
            } catch {
                unverified("Displayable peer approval contains an unexpected field.");
            }

            if (!isLowerHex64(rawItem.challenge)) {
                unverified("Peer approval challenge is invalid.");
            }

            if (!isLowerHex64(rawItem.payloadHash)) {
                unverified("Peer approval payloadHash is invalid.");
            }

            const sessionId = requirePositiveInt(rawItem.sessionId, "Approval sessionId");

            if (
                options.expectedSessionId !== undefined &&
                sessionId !== options.expectedSessionId
            ) {
                unverified("Peer approval sessionId does not match requested session.");
            }

            if (typeof rawItem.tool !== "string" || !APPROVAL_TOOL_SET.has(rawItem.tool)) {
                unverified("Peer approval tool is invalid.");
            }

            const tool = rawItem.tool as PeerApprovalTool;
            const subject = requireString(rawItem.subject, "Approval subject");
            const reason = requireString(rawItem.reason, "Approval reason");
            const createdAt = requireNonNegInt(rawItem.createdAt, "Approval createdAt");
            let score: number | null;

            if (rawItem.score === null) {
                score = null;
            } else if (typeof rawItem.score === "number" && Number.isFinite(rawItem.score)) {
                score = Math.round(rawItem.score * 1_000_000) / 1_000_000;
            } else {
                unverified("Peer approval score is invalid.");
            }

            // Independently enforce exact safe display on A (fail closed on unsafe wire payloads).
            const safeWire = evaluateExactSafeApprovalDisplay({ subject, reason });

            if (!safeWire.ok) {
                unverified(
                    `Peer sent a displayable approval that failed exact safe display (${safeWire.reason}).`,
                );
            }

            // Independently verify B's exact payloadHash matches the exact displayed fields.
            const expectedHash = computePeerApprovalPayloadHash({
                sessionId,
                tool,
                subject,
                reason,
                score,
                createdAt,
            });

            if (expectedHash !== rawItem.payloadHash) {
                unverified("Peer approval payloadHash does not match displayed payload.");
            }

            // If A's own HiddenValues would redact the text, refuse remote display and direct to B.
            if (options.hidden !== undefined) {
                if (
                    options.hidden.replace(subject, 0) !== subject ||
                    options.hidden.replace(reason, 0) !== reason
                ) {
                    items.push(
                        Object.freeze({
                            displayable: false,
                            sessionId,
                            tool,
                            createdAt,
                            localOnlyReason: "hidden_value",
                        }),
                    );
                    continue;
                }
            }

            const item: PeerApprovalItem = Object.freeze({
                displayable: true,
                challenge: rawItem.challenge,
                payloadHash: rawItem.payloadHash,
                sessionId,
                tool,
                subject,
                reason,
                score,
                createdAt,
            });

            assertItemByteBound(item, "Peer approval item");
            items.push(item);
        } else {
            try {
                assertAllowedKeys(
                    rawItem,
                    LOCAL_ONLY_APPROVAL_ITEM_KEYS,
                    "Local-only peer approval",
                );
            } catch {
                unverified("Local-only peer approval contains an unexpected field.");
            }

            const sessionId = requirePositiveInt(rawItem.sessionId, "Approval sessionId");

            if (
                options.expectedSessionId !== undefined &&
                sessionId !== options.expectedSessionId
            ) {
                unverified("Peer approval sessionId does not match requested session.");
            }

            if (typeof rawItem.tool !== "string" || !APPROVAL_TOOL_SET.has(rawItem.tool)) {
                unverified("Peer approval tool is invalid.");
            }

            const tool = rawItem.tool as PeerApprovalTool;
            const createdAt = requireNonNegInt(rawItem.createdAt, "Approval createdAt");

            if (
                typeof rawItem.localOnlyReason !== "string" ||
                !LOCAL_ONLY_REASON_SET.has(rawItem.localOnlyReason)
            ) {
                unverified("Peer approval localOnlyReason is invalid.");
            }

            items.push(
                Object.freeze({
                    displayable: false,
                    sessionId,
                    tool,
                    createdAt,
                    localOnlyReason: rawItem.localOnlyReason as PeerApprovalLocalOnlyReason,
                }),
            );
        }
    }

    return Object.freeze({
        approvals: Object.freeze(items),
        truncated,
    });
}

/** Validate a signed `POST /peer/v1/approvals/:challenge` reply fail-closed on A. */
export function parseVerifiedApprovalDecideReply(
    rawBody: Uint8Array,
    expectedSessionId: number,
    expectedDecision: PeerApprovalDecision,
    maxBytes = MAX_PEER_APPROVAL_DECIDE_RESPONSE_BYTES,
): PeerApprovalDecideResponse {
    const parsed = parseReplyObject(
        rawBody,
        maxBytes,
        APPROVAL_DECIDE_REPLY_KEYS,
        "Peer approval decision reply",
    );

    if (parsed.ok !== true) {
        unverified("Peer approval decision reply ok must be true.");
    }

    const sessionId = requirePositiveInt(parsed.sessionId, "Approval decision sessionId");

    if (sessionId !== expectedSessionId) {
        unverified("Peer approval decision sessionId does not match request.");
    }

    if (parsed.decision !== expectedDecision) {
        unverified("Peer approval decision reply does not match requested decision.");
    }

    if (parsed.status !== "decided") {
        unverified("Peer approval decision reply status must be 'decided'.");
    }

    return Object.freeze({
        ok: true,
        sessionId,
        decision: expectedDecision,
        status: "decided",
    });
}

/** Validate a signed `POST /peer/v1/sessions/transfer` reply fail-closed on A. */
export function parseVerifiedTransferReply(
    rawBody: Uint8Array,
    maxBytes = MAX_PEER_TRANSFER_RESPONSE_BYTES,
): PeerTransferWireReply {
    if (rawBody.byteLength > maxBytes) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Peer transfer reply exceeds the ${maxBytes}-byte cap.`,
        );
    }

    let parsed: unknown;

    try {
        parsed = parseBoundedJson(rawBody, maxBytes, "Peer transfer reply");
    } catch (error) {
        if (error instanceof PeerProtocolError && error.code === "SIZE_LIMIT") {
            throw error;
        }

        unverified("Peer transfer reply is not valid JSON.");
    }

    return validatePeerTransferWireReply(parsed);
}
