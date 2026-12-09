/**
 * Public `/peer/v1/*` HTTP ingress for server B (M3 slices 2b.1, 3a, and 3b.3b, §D, §E,
 * rules 34–36, 39–41, 43–45, 47, 49–52).
 *
 * Security invariants:
 * - Off by default: when Peers is disabled, EVERY `/peer/v1/*` request returns 404 with zero
 *   body reads, crypto, or disk I/O.
 * - Matches the exact raw request target against a small fixed operation table (never decodes or
 *   normalizes paths into a different operation).
 * - Enforces bounded per-address + global rate limits (from `socket.remoteAddress`, never
 *   client-supplied forwarded headers), bounded in-flight body reads, read deadlines, and raw
 *   byte limits (including chunked bodies) BEFORE any cryptography or disk audit.
 * - Rejects cookie/bearer/credential headers on every peer ingress (401).
 * - Enforces per-route P1 scope, fence, operation-key idempotency, B limits, and pinned live
 *   principal/generation checks using the non-owner per-link `PeerPrincipal`.
 * - Rechecks link generation, scope, and session reach after any asynchronous read or mutation
 *   BEFORE releasing any response bytes, especially across narrow/revoke/disable.
 * - Signs every response to an authenticated request (including post-auth errors) over exact
 *   uncompressed response bytes using compact redacted DTOs and static safe error messages.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import { HttpError } from "../errors.ts";
import { disconnectSignal } from "./io.ts";
import {
    assertAllowedKeys,
    assertNoForbiddenPeerHeaders,
    assertPeerIncomingOperationAccess,
    assertPeerScope,
    createPeerPrincipal,
    DEFAULT_LOCAL_PEER_CAPABILITIES,
    DEFAULT_PEER_ENTRIES_PAGE,
    DEFAULT_PEER_EVENTS_PAGE,
    encodePeerReportAck,
    isLowerHex64,
    isPlainRecord,
    MAX_PAIR_REQUEST_BYTES,
    MAX_PEER_APPROVAL_ANSWER_BYTES,
    MAX_PEER_CONTROL_BODY_BYTES,
    MAX_PEER_CURSOR_LENGTH,
    MAX_PEER_ENTRIES_PAGE,
    MAX_PEER_EVENT_POLL_WAIT_MS,
    MAX_PEER_EVENTS_PAGE,
    MAX_PEER_MESSAGE_BODY_BYTES,
    MAX_PEER_REPORT_ACK_BYTES,
    MAX_PEER_REPORT_BODY_BYTES,
    MAX_PEER_START_BODY_BYTES,
    MAX_PEER_TRANSFER_BODY_BYTES,
    MAX_PEER_TRANSFER_RECONCILE_BODY_BYTES,
    MAX_RESPONSE_BYTES,
    parseBoundedJson,
    parsePeerReportPayload,
    PEER_SELF_PROBE_NONCE_HEADER,
    PEER_SELF_PROBE_PROOF_HEADER,
    type PeerApprovalDecideRequest,
    type PeerArchiveRequest,
    type PeerAuditOp,
    type PeerHttpMethod,
    peerIdsEqual,
    type PeerMessageRequest,
    type PeerMutationCaller,
    type PeerMutationDelivery,
    PeerProtocolError,
    type PeerProtocolErrorCode,
    type PeerScope,
    type PeerStartRequest,
    type PeerStopRequest,
    type PeerTransferDestination,
    projectPeerFolders,
    projectPeerModels,
    projectPeerSessionEntries,
    projectPeerSessionsList,
    validatePeerMutationRequest,
} from "../peers/index.ts";

/**
 * Capabilities implemented and advertised on B when all safety checks pass.
 * Capability advertisement is NOT a grant; each link remains bounded by its B-owner ceiling.
 * `GET /peer/v1/descriptor` computes live capabilities via `app.peerAdvertisedCapabilities()` so
 * `peer.worktree.v1` stays off whenever managed worktree destination safety cannot be guaranteed.
 */
export const PEER_ADVERTISED_CAPABILITIES: readonly string[] = DEFAULT_LOCAL_PEER_CAPABILITIES;

/** Static redacted public error messages by protocol code (never leaks local paths, OS/DB errors, or secrets). */
const PUBLIC_PEER_ERROR_MESSAGES: Readonly<Record<PeerProtocolErrorCode, string>> = Object.freeze({
    INVALID_INPUT: "Invalid peer request.",
    INVALID_ENDPOINT: "Invalid peer endpoint.",
    HTTP_FORBIDDEN: "Plain HTTP is forbidden.",
    TLS_TUNNEL_OPT_IN_REQUIRED: "Tunnel opt-in is required.",
    DOWNGRADE_FORBIDDEN: "Transport downgrade is forbidden.",
    CREDENTIALS_FORBIDDEN: "Credential headers are forbidden on peer links.",
    INVALID_ROUTE: "Invalid peer route.",
    SIZE_LIMIT: "Peer payload exceeded size limit.",
    IDENTITY_NOT_FOUND: "Peer service unavailable.",
    IDENTITY_ALREADY_EXISTS: "Peer service unavailable.",
    IDENTITY_DAMAGED: "Peer service unavailable.",
    INVALID_KEY: "Invalid peer key.",
    PEER_ID_MISMATCH: "Peer identity mismatch.",
    FINGERPRINT_MISMATCH: "Peer fingerprint mismatch.",
    UNPINNED_DESCRIPTOR: "Peer descriptor is not pinned.",
    SELF_PAIRING: "Self-pairing is forbidden.",
    INVALID_SIGNATURE: "Unauthorized peer request.",
    INVALID_HMAC: "Pairing authentication failed.",
    BODY_DIGEST_MISMATCH: "Request body digest mismatch.",
    CLOCK_SKEW: "Request timestamp is outside the allowed window.",
    REPLAY: "Duplicate request nonce.",
    REPLAY_CACHE_FULL: "Peer service busy.",
    ROLE_FORBIDDEN: "Caller role is not allowed.",
    PAIRING_NOT_FOUND: "Pairing offer not found.",
    PAIRING_EXPIRED: "Pairing offer expired.",
    PAIRING_USED: "Pairing offer already used.",
    PAIRING_INVALIDATED: "Pairing offer invalidated.",
    PAIRING_CAPACITY: "Too many active pairing offers.",
    PENDING_CONFIRMATION_NOT_FOUND: "Pending confirmation not found.",
    PENDING_CONFIRMATION_EXPIRED: "Pending confirmation expired.",
    PAIRING_REJECTED: "Pairing request was declined by the peer's owner.",
    RESPONSE_MISMATCH: "Peer response mismatch.",
    CEILING_WIDENING: "Peer ceiling cannot be widened.",
    CAPABILITY_REQUIRED: "Required peer capability is missing.",
    PEERS_DISABLED: "Not found",
    STORAGE_DAMAGED: "Peer service unavailable.",
    LINK_NOT_FOUND: "Peer link not found.",
    LINK_EXPIRED: "Peer link expired.",
    LINK_CAPACITY: "Peer link limit reached.",
    REDIRECT_FORBIDDEN: "Peer redirects are forbidden.",
    TRANSPORT_TIMEOUT: "Peer request timed out.",
    TRANSPORT_ERROR: "Peer transport error.",
    TRANSPORT_ABORTED: "Peer request cancelled.",
    PROBE_REQUIRED: "Peer probe required.",
    AWAITING_PEER_CONFIRMATION: "Awaiting peer confirmation.",
    REMOTE_REJECTED: "Peer request rejected.",
    UNVERIFIED_RESPONSE: "Unverified peer response.",
    GENERATION_MISMATCH: "Peer link permissions changed.",
    SCOPE_FORBIDDEN: "Peer link does not grant the required scope.",
    SESSION_NOT_FOUND: "Session not found.",
    SESSION_FORBIDDEN: "Session access is forbidden.",
    WORKSPACE_FORBIDDEN: "Workspace sessions cannot be accessed through a peer link.",
    MODEL_FORBIDDEN: "Model is not allowed for this peer link.",
    FOLDER_FORBIDDEN: "Folder is not allowed for this peer link.",
    OPERATION_KEY_CONFLICT: "Operation key was already used with a different request.",
    OPERATION_KEY_EXPIRED: "Operation key has expired.",
    OPERATION_CANCELLED: "Operation was cancelled.",
    RECEIPT_CAPACITY: "Peer receipt capacity reached.",
    QUEUE_CAPACITY: "Peer queue capacity reached.",
    RUNNING_SESSION_LIMIT: "Peer running session limit reached.",
    RATE_LIMITED: "Peer rate limit exceeded.",
    SPEND_LIMIT_EXCEEDED: "Peer spend limit exceeded.",
    OPERATION_PENDING: "Operation is already in progress.",
    APPROVAL_STALE: "Approval request is no longer pending or valid.",
    APPROVAL_LOCAL_ONLY: "Approval request must be answered locally on the peer.",
    SANDBOX_UNAVAILABLE: "Sandbox execution is unavailable on this server.",
    TRANSFER_UNSUPPORTED: "Session transfer is not supported for this request.",
    TRANSFER_COMMIT_MISSING: "Required Git commit is not locally present on this peer.",
    TRANSFER_PATCH_REJECTED: "Transferred Git changes failed safety or patch verification.",
    TRANSFER_SECRET_REJECTED:
        "Transferred content was rejected due to secret or credential checks.",
    SOURCE_MODIFIED: "Source session changed before transfer confirmation.",
    REPORTS_DISABLED: "Peer status reports are disabled.",
});

function publicPeerErrorMessage(code: PeerProtocolErrorCode): string {
    return PUBLIC_PEER_ERROR_MESSAGES[code] ?? "Peer request failed.";
}

export interface PeerIngressLimits {
    readonly windowMs: number;
    readonly maxPerAddress: number;
    readonly maxGlobal: number;
    readonly maxRateKeys: number;
    readonly maxInFlight: number;
    readonly maxInFlightPerAddress: number;
    readonly readTimeoutMs: number;
    /** Optional response byte cap override (defaults to MAX_RESPONSE_BYTES = 4 MiB). */
    readonly maxResponseBytes?: number;
    /** Optional test-only body reader override for deterministic pre-auth concurrency tests. */
    readonly readBody?: (
        request: IncomingMessage,
        maxBytes: number,
        timeoutMs: number,
    ) => Promise<Buffer>;
    /** Optional test-only delivery adapter override for deterministic crash/recovery tests. */
    readonly peerMutations?: PeerMutationDelivery;
    /** Optional test-only transfer destination adapter override for deterministic crash/recovery tests. */
    readonly peerTransfer?: PeerTransferDestination;
    /** Optional test-only hook invoked after signature verification and BEFORE mutation execution. */
    readonly beforeMutation?: (op: PeerAuditOp, linkId: string) => Promise<void> | void;
    /** Optional test-only hook invoked after each storage page during async entries read. */
    readonly onEntriesPage?: (
        pageIndex: number,
        sessionId: number,
        linkId: string,
    ) => Promise<void> | void;
    /** Optional test-only hook invoked after async entries read and BEFORE post-read revalidation. */
    readonly afterEntriesRead?: (sessionId: number, linkId: string) => Promise<void> | void;
    /** Optional test-only hook invoked after signature verify and BEFORE atomic approval decision. */
    readonly beforeApprovalDecide?: (linkId: string, challenge: string) => Promise<void> | void;
    /** Optional test-only hook invoked right after durable intent commit and BEFORE atomic guard consume. */
    readonly afterApprovalIntentPersisted?: (
        linkId: string,
        challenge: string,
    ) => Promise<void> | void;
}

export const DEFAULT_PEER_INGRESS_LIMITS: PeerIngressLimits = Object.freeze({
    windowMs: 60_000,
    maxPerAddress: 30,
    maxGlobal: 120,
    maxRateKeys: 1024,
    maxInFlight: 8,
    maxInFlightPerAddress: 2,
    readTimeoutMs: 10_000,
});

interface PeerOperationSpec {
    readonly op: Exclude<PeerAuditOp, "peer.unknown">;
    readonly path: string;
    readonly method: PeerHttpMethod;
    readonly auth: "public" | "pair" | "signed" | "report";
    readonly scope?: PeerScope;
    readonly maxBodyBytes: number;
    readonly allowQuery: boolean;
    readonly sessionId?: number;
    readonly challenge?: string;
}

/** Fixed exact-path Slice 2b.1 + 3a + 3b.3b operations (no generic proxy/relay). */
const STATIC_PEER_OPERATIONS: ReadonlyMap<
    string,
    Readonly<Partial<Record<PeerHttpMethod, PeerOperationSpec>>>
> = new Map([
    [
        "/peer/v1/descriptor",
        {
            GET: {
                op: "peer.descriptor",
                path: "/peer/v1/descriptor",
                method: "GET",
                auth: "public",
                maxBodyBytes: 0,
                allowQuery: false,
            },
        },
    ],
    [
        "/peer/v1/pair",
        {
            POST: {
                op: "peer.pair",
                path: "/peer/v1/pair",
                method: "POST",
                auth: "pair",
                maxBodyBytes: MAX_PAIR_REQUEST_BYTES,
                allowQuery: false,
            },
        },
    ],
    [
        "/peer/v1/probe",
        {
            POST: {
                op: "peer.probe",
                path: "/peer/v1/probe",
                method: "POST",
                auth: "signed",
                maxBodyBytes: 0,
                allowQuery: false,
            },
        },
    ],
    [
        "/peer/v1/unlink",
        {
            POST: {
                op: "peer.unlink",
                path: "/peer/v1/unlink",
                method: "POST",
                auth: "signed",
                maxBodyBytes: 0,
                allowQuery: false,
            },
        },
    ],
    [
        "/peer/v1/reports",
        {
            POST: {
                op: "peer.reports.deliver",
                path: "/peer/v1/reports",
                method: "POST",
                auth: "report",
                maxBodyBytes: MAX_PEER_REPORT_BODY_BYTES,
                allowQuery: false,
            },
        },
    ],
    [
        "/peer/v1/sessions",
        {
            GET: {
                op: "peer.sessions.list",
                path: "/peer/v1/sessions",
                method: "GET",
                auth: "signed",
                scope: "list",
                maxBodyBytes: 0,
                allowQuery: false,
            },
            POST: {
                op: "peer.sessions.start",
                path: "/peer/v1/sessions",
                method: "POST",
                auth: "signed",
                scope: "start",
                maxBodyBytes: MAX_PEER_START_BODY_BYTES,
                allowQuery: false,
            },
        },
    ],
    [
        "/peer/v1/sessions/transfer",
        {
            POST: {
                op: "peer.sessions.transfer",
                path: "/peer/v1/sessions/transfer",
                method: "POST",
                auth: "signed",
                scope: "start",
                maxBodyBytes: MAX_PEER_TRANSFER_BODY_BYTES,
                allowQuery: false,
            },
        },
    ],
    [
        "/peer/v1/events",
        {
            GET: {
                op: "peer.events",
                path: "/peer/v1/events",
                method: "GET",
                auth: "signed",
                scope: "list",
                maxBodyBytes: 0,
                allowQuery: true,
            },
        },
    ],
    [
        "/peer/v1/folders",
        {
            GET: {
                op: "peer.folders",
                path: "/peer/v1/folders",
                method: "GET",
                auth: "signed",
                scope: "start",
                maxBodyBytes: 0,
                allowQuery: false,
            },
        },
    ],
    [
        "/peer/v1/models",
        {
            GET: {
                op: "peer.models",
                path: "/peer/v1/models",
                method: "GET",
                auth: "signed",
                scope: "start",
                maxBodyBytes: 0,
                allowQuery: false,
            },
        },
    ],
    [
        "/peer/v1/spend",
        {
            GET: {
                op: "peer.spend",
                path: "/peer/v1/spend",
                method: "GET",
                auth: "signed",
                scope: "list",
                maxBodyBytes: 0,
                allowQuery: false,
            },
        },
    ],
    [
        "/peer/v1/approvals",
        {
            GET: {
                op: "peer.approvals.list",
                path: "/peer/v1/approvals",
                method: "GET",
                auth: "signed",
                scope: "approve",
                maxBodyBytes: 0,
                allowQuery: true,
            },
        },
    ],
]);

/** Exact raw matchers for per-session `/peer/v1/sessions/:id/*` and `/peer/v1/approvals/:challenge` routes. */
const SESSION_ENTRIES_PATH_RE = /^\/peer\/v1\/sessions\/([1-9][0-9]{0,14})\/entries$/;
const SESSION_MESSAGES_PATH_RE = /^\/peer\/v1\/sessions\/([1-9][0-9]{0,14})\/messages$/;
const SESSION_STOP_PATH_RE = /^\/peer\/v1\/sessions\/([1-9][0-9]{0,14})\/stop$/;
const SESSION_ARCHIVE_PATH_RE = /^\/peer\/v1\/sessions\/([1-9][0-9]{0,14})\/archive$/;
const APPROVAL_DECIDE_PATH_RE = /^\/peer\/v1\/approvals\/([a-f0-9]{64})$/;

type MatchedPeerRoute =
    | { readonly kind: "matched"; readonly spec: PeerOperationSpec }
    | {
          readonly kind: "method_not_allowed";
          readonly allowedMethods: readonly PeerHttpMethod[];
          readonly auditOp: PeerAuditOp;
      }
    | { readonly kind: "not_found" };

function matchDynamicSessionSpec(rawPath: string): PeerOperationSpec | undefined {
    const entriesMatch = SESSION_ENTRIES_PATH_RE.exec(rawPath);

    if (entriesMatch !== null) {
        const sessionId = Number(entriesMatch[1]);

        if (Number.isSafeInteger(sessionId) && sessionId > 0) {
            return {
                op: "peer.sessions.entries",
                path: rawPath,
                method: "GET",
                auth: "signed",
                scope: "read",
                maxBodyBytes: 0,
                allowQuery: true,
                sessionId,
            };
        }
    }

    const messagesMatch = SESSION_MESSAGES_PATH_RE.exec(rawPath);

    if (messagesMatch !== null) {
        const sessionId = Number(messagesMatch[1]);

        if (Number.isSafeInteger(sessionId) && sessionId > 0) {
            return {
                op: "peer.sessions.message",
                path: rawPath,
                method: "POST",
                auth: "signed",
                scope: "message",
                maxBodyBytes: MAX_PEER_MESSAGE_BODY_BYTES,
                allowQuery: false,
                sessionId,
            };
        }
    }

    const stopMatch = SESSION_STOP_PATH_RE.exec(rawPath);

    if (stopMatch !== null) {
        const sessionId = Number(stopMatch[1]);

        if (Number.isSafeInteger(sessionId) && sessionId > 0) {
            return {
                op: "peer.sessions.stop",
                path: rawPath,
                method: "POST",
                auth: "signed",
                scope: "stop",
                maxBodyBytes: MAX_PEER_CONTROL_BODY_BYTES,
                allowQuery: false,
                sessionId,
            };
        }
    }

    const archiveMatch = SESSION_ARCHIVE_PATH_RE.exec(rawPath);

    if (archiveMatch !== null) {
        const sessionId = Number(archiveMatch[1]);

        if (Number.isSafeInteger(sessionId) && sessionId > 0) {
            return {
                op: "peer.sessions.archive",
                path: rawPath,
                method: "POST",
                auth: "signed",
                scope: "stop",
                maxBodyBytes: MAX_PEER_CONTROL_BODY_BYTES,
                allowQuery: false,
                sessionId,
            };
        }
    }

    const approvalMatch = APPROVAL_DECIDE_PATH_RE.exec(rawPath);

    if (approvalMatch !== null) {
        const challenge = approvalMatch[1]!;

        return {
            op: "peer.approvals.decide",
            path: rawPath,
            method: "POST",
            auth: "signed",
            scope: "approve",
            maxBodyBytes: MAX_PEER_APPROVAL_ANSWER_BYTES,
            allowQuery: false,
            challenge,
        };
    }

    return undefined;
}

/** Match a raw (undecoded, unnormalized) path + method against the fixed peer operation table. */
function matchPeerOperation(rawPath: string, method: string): MatchedPeerRoute {
    const byMethod = STATIC_PEER_OPERATIONS.get(rawPath);

    if (byMethod !== undefined) {
        const spec = method === "GET" || method === "POST" ? byMethod[method] : undefined;

        if (spec !== undefined) {
            return { kind: "matched", spec };
        }

        const allowedMethods = Object.keys(byMethod) as PeerHttpMethod[];
        const firstSpec = byMethod[allowedMethods[0]!];

        return {
            kind: "method_not_allowed",
            allowedMethods,
            auditOp: firstSpec?.op ?? "peer.unknown",
        };
    }

    const dynamic = matchDynamicSessionSpec(rawPath);

    if (dynamic !== undefined) {
        if (method === dynamic.method) {
            return { kind: "matched", spec: dynamic };
        }

        return {
            kind: "method_not_allowed",
            allowedMethods: [dynamic.method],
            auditOp: dynamic.op,
        };
    }

    return { kind: "not_found" };
}

const HTTP_START_BODY_KEYS = new Set([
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
const HTTP_MESSAGE_BODY_KEYS = new Set(["operationKey", "text", "mode", "delegation"]);
const HTTP_STOP_BODY_KEYS = new Set([
    "operationKey",
    "expectedSubmissionIds",
    "requireControlledRun",
]);
const HTTP_ARCHIVE_BODY_KEYS = new Set(["operationKey", "archived"]);
const HTTP_APPROVAL_DECIDE_BODY_KEYS = new Set([
    "challenge",
    "sessionId",
    "decision",
    "payloadHash",
]);

function parseSignedJsonObject(
    rawBody: Uint8Array,
    maxBytes: number,
    allowedKeys: ReadonlySet<string>,
    label: string,
): Record<string, unknown> {
    const parsed = parseBoundedJson(rawBody, maxBytes, label);

    if (!isPlainRecord(parsed)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must be a JSON object.`);
    }

    assertAllowedKeys(parsed, allowedKeys, label);

    return parsed;
}

function parseStartHttpRequest(rawBody: Uint8Array): PeerStartRequest {
    const body = parseSignedJsonObject(
        rawBody,
        MAX_PEER_START_BODY_BYTES,
        HTTP_START_BODY_KEYS,
        "Start request",
    );
    const validated = validatePeerMutationRequest({
        op: "start",
        operationKey: body.operationKey,
        payload: {
            ...(body.folder === undefined ? {} : { folder: body.folder }),
            ...(body.sandbox === undefined ? {} : { sandbox: body.sandbox }),
            model: body.model,
            message: body.message,
            ...(body.delegation === undefined ? {} : { delegation: body.delegation }),
            ...(body.title === undefined ? {} : { title: body.title }),
            ...(body.thinking === undefined ? {} : { thinking: body.thinking }),
            ...(body.worktree === undefined ? {} : { worktree: body.worktree }),
        },
    });

    if (validated.op !== "start") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid start request.");
    }

    return validated;
}

function parseMessageHttpRequest(rawBody: Uint8Array, sessionId: number): PeerMessageRequest {
    const body = parseSignedJsonObject(
        rawBody,
        MAX_PEER_MESSAGE_BODY_BYTES,
        HTTP_MESSAGE_BODY_KEYS,
        "Message request",
    );
    const validated = validatePeerMutationRequest({
        op: "message",
        sessionId,
        operationKey: body.operationKey,
        payload: {
            text: body.text,
            ...(body.mode === undefined ? {} : { mode: body.mode }),
            ...(body.delegation === undefined ? {} : { delegation: body.delegation }),
        },
    });

    if (validated.op !== "message") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid message request.");
    }

    return validated;
}

function parseStopHttpRequest(rawBody: Uint8Array, sessionId: number): PeerStopRequest {
    const body = parseSignedJsonObject(
        rawBody,
        MAX_PEER_CONTROL_BODY_BYTES,
        HTTP_STOP_BODY_KEYS,
        "Stop request",
    );
    const validated = validatePeerMutationRequest({
        op: "stop",
        sessionId,
        operationKey: body.operationKey,
        payload: {
            ...(body.expectedSubmissionIds === undefined
                ? {}
                : { expectedSubmissionIds: body.expectedSubmissionIds }),
            ...(body.requireControlledRun === undefined
                ? {}
                : { requireControlledRun: body.requireControlledRun }),
        },
    });

    if (validated.op !== "stop") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid stop request.");
    }

    return validated;
}

function parseArchiveHttpRequest(rawBody: Uint8Array, sessionId: number): PeerArchiveRequest {
    const body = parseSignedJsonObject(
        rawBody,
        MAX_PEER_CONTROL_BODY_BYTES,
        HTTP_ARCHIVE_BODY_KEYS,
        "Archive request",
    );
    const validated = validatePeerMutationRequest({
        op: "archive",
        sessionId,
        operationKey: body.operationKey,
        payload: {
            ...(body.archived === undefined ? {} : { archived: body.archived }),
        },
    });

    if (validated.op !== "archive") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid archive request.");
    }

    return validated;
}

function parseApprovalDecideHttpRequest(
    rawBody: Uint8Array,
    expectedChallenge: string,
): PeerApprovalDecideRequest {
    const body = parseSignedJsonObject(
        rawBody,
        MAX_PEER_APPROVAL_ANSWER_BYTES,
        HTTP_APPROVAL_DECIDE_BODY_KEYS,
        "Approval decision request",
    );

    if (!isLowerHex64(body.challenge) || body.challenge !== expectedChallenge) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Approval challenge in body must match route challenge.",
        );
    }

    if (
        typeof body.sessionId !== "number" ||
        !Number.isSafeInteger(body.sessionId) ||
        body.sessionId < 1
    ) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid approval session id.");
    }

    if (body.decision !== "allow" && body.decision !== "deny") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Approval decision must be allow or deny.",
        );
    }

    if (!isLowerHex64(body.payloadHash)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid approval payload hash.");
    }

    return Object.freeze({
        challenge: body.challenge,
        sessionId: body.sessionId,
        decision: body.decision,
        payloadHash: body.payloadHash,
    });
}

/** Parse a verified canonical query string strictly against an allowlist of parameter keys. */
function parseAllowedQuery(
    canonicalQuery: string,
    allowedKeys: ReadonlySet<string>,
): Map<string, string> {
    const out = new Map<string, string>();

    if (canonicalQuery === "") {
        return out;
    }

    for (const part of canonicalQuery.split("&")) {
        const eq = part.indexOf("=");
        const key = decodeURIComponent(eq === -1 ? part : part.slice(0, eq));
        const value = decodeURIComponent(eq === -1 ? "" : part.slice(eq + 1));

        if (!allowedKeys.has(key) || out.has(key)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Unexpected or duplicate query parameter.",
            );
        }

        out.set(key, value);
    }

    return out;
}

function parseNonNegativeIntParam(
    raw: string | undefined,
    fallback: number,
    label: string,
): number {
    if (raw === undefined || raw === "") {
        return fallback;
    }

    if (!/^(?:0|[1-9][0-9]{0,14})$/.test(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `Invalid ${label} query parameter.`);
    }

    const value = Number(raw);

    if (!Number.isSafeInteger(value) || value < 0) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `Invalid ${label} query parameter.`);
    }

    return value;
}

function parseBoundedLimitParam(raw: string | undefined, fallback: number, max: number): number {
    const value = parseNonNegativeIntParam(raw, fallback, "limit");

    if (value < 1 || value > max) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `limit must be an integer between 1 and ${max}.`,
        );
    }

    return value;
}

const ENTRIES_QUERY_KEYS = new Set(["after", "before", "limit", "tail"]);
const EVENTS_QUERY_KEYS = new Set(["cursor", "limit", "waitMs"]);
const APPROVALS_QUERY_KEYS = new Set(["sessionId"]);

interface RateBucket {
    count: number;
    resetAt: number;
}

/** Bounded fixed-window per-address + global rate limiter (no client-supplied forwarded headers). */
class BoundedRateLimiter {
    readonly #windowMs: number;
    readonly #maxPerAddress: number;
    readonly #maxGlobal: number;
    readonly #maxKeys: number;
    readonly #byAddress = new Map<string, RateBucket>();
    #global: RateBucket = { count: 0, resetAt: 0 };

    constructor(limits: PeerIngressLimits) {
        this.#windowMs = limits.windowMs;
        this.#maxPerAddress = limits.maxPerAddress;
        this.#maxGlobal = limits.maxGlobal;
        this.#maxKeys = limits.maxRateKeys;
    }

    take(address: string, nowMs: number): boolean {
        if (nowMs >= this.#global.resetAt) {
            this.#global = { count: 0, resetAt: nowMs + this.#windowMs };
        }

        if (this.#global.count >= this.#maxGlobal) {
            return false;
        }

        let bucket = this.#byAddress.get(address);

        if (bucket !== undefined && nowMs >= bucket.resetAt) {
            this.#byAddress.delete(address);
            bucket = undefined;
        }

        if (bucket === undefined) {
            if (this.#byAddress.size >= this.#maxKeys) {
                for (const [key, entry] of this.#byAddress) {
                    if (nowMs >= entry.resetAt) {
                        this.#byAddress.delete(key);
                    }
                }
            }

            if (this.#byAddress.size >= this.#maxKeys) {
                const oldest = this.#byAddress.keys().next().value;

                if (oldest !== undefined) {
                    this.#byAddress.delete(oldest);
                }
            }

            bucket = { count: 0, resetAt: nowMs + this.#windowMs };
            this.#byAddress.set(address, bucket);
        }

        if (bucket.count >= this.#maxPerAddress) {
            return false;
        }

        this.#global.count += 1;
        bucket.count += 1;

        return true;
    }
}

function sendRawJson(
    response: ServerResponse,
    status: number,
    rawBody: Buffer,
    extraHeaders: Readonly<Record<string, string>> = {},
): void {
    if (response.headersSent || response.destroyed) {
        return;
    }

    response.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...extraHeaders,
    });
    response.end(rawBody);
}

function sendPeerJson(
    response: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Readonly<Record<string, string>> = {},
): void {
    sendRawJson(response, status, Buffer.from(JSON.stringify(payload), "utf8"), extraHeaders);
}

/** Read raw request bytes up to `maxBytes` (handles both Content-Length and chunked transfer) with deadline. */
async function readBoundedPeerBody(
    request: IncomingMessage,
    maxBytes: number,
    timeoutMs: number,
): Promise<Buffer> {
    const rawLength = request.headers["content-length"];

    if (rawLength !== undefined) {
        if (Array.isArray(rawLength) || !/^\d+$/.test(rawLength.trim())) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid Content-Length header.");
        }

        const declared = Number(rawLength.trim());

        if (!Number.isSafeInteger(declared) || declared > maxBytes) {
            throw new PeerProtocolError(
                "SIZE_LIMIT",
                413,
                `Request body exceeds the ${maxBytes}-byte limit.`,
            );
        }
    }

    const timer = setTimeout(() => {
        request.destroy(new HttpError(408, "Peer request body timed out."));
    }, timeoutMs);

    timer.unref?.();

    try {
        const chunks: Buffer[] = [];
        let total = 0;

        for await (const chunk of request) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);

            total += buf.length;

            if (total > maxBytes) {
                throw new PeerProtocolError(
                    "SIZE_LIMIT",
                    413,
                    `Request body exceeds the ${maxBytes}-byte limit.`,
                );
            }

            if (buf.length > 0) {
                chunks.push(buf);
            }
        }

        return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
    } catch (error) {
        if (error instanceof PeerProtocolError || error instanceof HttpError) {
            throw error;
        }

        throw new PeerProtocolError("INVALID_INPUT", 400, "Request body did not arrive complete.");
    } finally {
        clearTimeout(timer);
    }
}

/** True when a raw target or decoded path belongs to the `/peer/v1/*` namespace. */
export function isPeerIngressPath(rawTarget: string, decodedPath?: string): boolean {
    if (
        rawTarget === "/peer/v1" ||
        rawTarget.startsWith("/peer/v1/") ||
        rawTarget.startsWith("/peer/v1?")
    ) {
        return true;
    }

    return decodedPath === "/peer/v1" || (decodedPath?.startsWith("/peer/v1/") ?? false);
}

/** Create the standalone `/peer/v1/*` ingress handler scoped to one HTTP server instance. */
export function createPeerIngress(app: PocketApp, overrides: Partial<PeerIngressLimits> = {}) {
    const limits: PeerIngressLimits = { ...DEFAULT_PEER_INGRESS_LIMITS, ...overrides };
    const maxResponseBytes = Math.min(
        limits.maxResponseBytes ?? MAX_RESPONSE_BYTES,
        MAX_RESPONSE_BYTES,
    );
    const readBody = limits.readBody ?? readBoundedPeerBody;
    const rateLimiter = new BoundedRateLimiter(limits);
    let inFlight = 0;
    const inFlightByAddress = new Map<string, number>();

    const dispatch = async (
        request: IncomingMessage,
        response: ServerResponse,
        rawTarget: string,
    ): Promise<void> => {
        // Rule 52: when Peers is off, the entire /peer/v1/* namespace answers 404 with zero disk/crypto.
        const service = app.peerService();

        if (service === undefined) {
            return sendPeerJson(response, 404, { error: "Not found" });
        }

        // Rate limit by direct socket remoteAddress ONLY (never trust X-Forwarded-For / Forwarded).
        const address = request.socket.remoteAddress ?? "unknown";

        if (!rateLimiter.take(address, app.now())) {
            return sendPeerJson(
                response,
                429,
                { error: "Too many peer requests." },
                { "retry-after": String(Math.max(1, Math.ceil(limits.windowMs / 1000))) },
            );
        }

        // Split exact raw target on '?' without decoding or normalizing so encoded paths cannot redirect.
        const hashIdx = rawTarget.indexOf("#");

        if (hashIdx !== -1) {
            service.recordIngressRefusal({ op: "peer.unknown", code: "INVALID_ROUTE" });

            return sendPeerJson(response, 400, { error: "Invalid peer route." });
        }

        const qIdx = rawTarget.indexOf("?");
        const rawPath = qIdx === -1 ? rawTarget : rawTarget.slice(0, qIdx);
        const rawQuery = qIdx === -1 ? "" : rawTarget.slice(qIdx + 1);
        const method = request.method ?? "GET";
        const auditMethod: PeerHttpMethod | undefined =
            method === "GET" || method === "POST" ? method : undefined;
        const matched = matchPeerOperation(rawPath, method);
        const auditOp: PeerAuditOp =
            matched.kind === "matched"
                ? matched.spec.op
                : matched.kind === "method_not_allowed"
                  ? matched.auditOp
                  : "peer.unknown";

        // Rule 34: reject cookie, bearer, and credential headers on EVERY peer ingress route.
        try {
            assertNoForbiddenPeerHeaders(request.headers);
        } catch (error) {
            const code = error instanceof PeerProtocolError ? error.code : "CREDENTIALS_FORBIDDEN";

            service.recordIngressRefusal({ op: auditOp, code, method: auditMethod });

            return sendPeerJson(response, 401, {
                error: publicPeerErrorMessage(code),
                code,
            });
        }

        if (matched.kind === "not_found") {
            service.recordIngressRefusal({
                op: "peer.unknown",
                code: "INVALID_ROUTE",
                method: auditMethod,
            });

            return sendPeerJson(response, 404, { error: "Not found" });
        }

        if (matched.kind === "method_not_allowed") {
            service.recordIngressRefusal({
                op: matched.auditOp,
                code: "INVALID_ROUTE",
                method: auditMethod,
            });

            return sendPeerJson(
                response,
                405,
                { error: "Method not allowed." },
                { allow: matched.allowedMethods.join(", ") },
            );
        }

        const spec = matched.spec;

        if (!spec.allowQuery && rawQuery !== "") {
            service.recordIngressRefusal({
                op: spec.op,
                code: "INVALID_ROUTE",
                method: spec.method,
            });

            return sendPeerJson(response, 400, { error: "Unexpected query string." });
        }

        // Bound concurrent unverified body reads before reading, crypto, or audit using the
        // actual configured global and per-address limits across every route class.
        const addressInFlight = inFlightByAddress.get(address) ?? 0;

        if (inFlight >= limits.maxInFlight || addressInFlight >= limits.maxInFlightPerAddress) {
            return sendPeerJson(
                response,
                503,
                { error: "Busy: try again soon." },
                { "retry-after": "5" },
            );
        }

        let rawBody: Buffer;

        inFlight += 1;
        inFlightByAddress.set(address, addressInFlight + 1);

        try {
            rawBody = await readBody(request, spec.maxBodyBytes, limits.readTimeoutMs);
        } catch (error) {
            if (error instanceof HttpError && error.status === 408) {
                return sendPeerJson(response, 408, { error: "Peer request timed out." });
            }

            if (error instanceof PeerProtocolError) {
                return sendPeerJson(
                    response,
                    error.status,
                    {
                        error: publicPeerErrorMessage(error.code),
                        code: error.code,
                    },
                    error.status === 413 ? { connection: "close" } : {},
                );
            }

            return sendPeerJson(response, 400, { error: "Invalid peer request body." });
        } finally {
            inFlight -= 1;
            const remaining = (inFlightByAddress.get(address) ?? 1) - 1;

            if (remaining > 0) {
                inFlightByAddress.set(address, remaining);
            } else {
                inFlightByAddress.delete(address);
            }
        }

        // Public descriptor (dynamically excludes peer.worktree.v1 if destination safety cannot be
        // guaranteed and includes peer.sandbox.only.v1 ONLY when Gondolin peer sandboxes are ready).
        if (spec.auth === "public") {
            try {
                if (typeof app.refreshPeerSandboxAvailability === "function") {
                    await app.refreshPeerSandboxAvailability();
                }

                const capabilities =
                    typeof app.peerAdvertisedCapabilities === "function"
                        ? app.peerAdvertisedCapabilities()
                        : undefined;
                const descriptor = service.descriptor(capabilities);
                const rawBody = Buffer.from(JSON.stringify(descriptor), "utf8");
                const proof =
                    typeof service.fulfillSelfProbeRequest === "function"
                        ? service.fulfillSelfProbeRequest(
                              request.headers[PEER_SELF_PROBE_NONCE_HEADER],
                              rawBody,
                          )
                        : null;

                return sendRawJson(
                    response,
                    200,
                    rawBody,
                    proof !== null ? { [PEER_SELF_PROBE_PROOF_HEADER]: proof } : {},
                );
            } catch (error) {
                const status = error instanceof PeerProtocolError ? error.status : 503;

                return sendPeerJson(response, status, { error: "Peer service unavailable." });
            }
        }

        // One-time HMAC + Ed25519 pairing redemption.
        if (spec.auth === "pair") {
            try {
                const redeemed = service.redeemPairingOffer(rawBody, { headers: request.headers });

                return sendRawJson(response, 200, Buffer.from(redeemed.rawResponse));
            } catch (error) {
                if (error instanceof PeerProtocolError) {
                    return sendPeerJson(response, error.status, {
                        error: publicPeerErrorMessage(error.code),
                        code: error.code,
                    });
                }

                return sendPeerJson(response, 400, { error: "Pairing request rejected." });
            }
        }

        // Strictly one-way opt-in status/completion reports mapped back to A's matching outgoing link.
        if (spec.auth === "report") {
            let verifiedReport: ReturnType<typeof service.verifyOutgoingReportRequest>;

            try {
                verifiedReport = service.verifyOutgoingReportRequest({
                    method: spec.method,
                    path: spec.path,
                    query: rawQuery,
                    headers: request.headers,
                    rawBody,
                    maxBodyBytes: spec.maxBodyBytes,
                });
            } catch (error) {
                if (error instanceof PeerProtocolError) {
                    return sendPeerJson(
                        response,
                        error.status,
                        {
                            error: publicPeerErrorMessage(error.code),
                            code: error.code,
                        },
                        error.status === 413 ? { connection: "close" } : {},
                    );
                }

                return sendPeerJson(response, 401, { error: "Unauthorized peer report." });
            }

            const { verified, link } = verifiedReport;

            const sendSignedReportBytes = (status: number, bytes: Buffer): void => {
                const signed = service.signOutgoingReportResponse({
                    callerPeerId: verified.callerPeerId,
                    linkId: link.linkId,
                    requestNonce: verified.nonce,
                    status,
                    rawBody: bytes,
                    maxBodyBytes: MAX_PEER_REPORT_ACK_BYTES,
                });

                sendRawJson(response, status, bytes, signed.headers);
            };

            const sendSignedReportError = (status: number, code: PeerProtocolErrorCode): void => {
                const bytes = Buffer.from(
                    JSON.stringify({
                        error: publicPeerErrorMessage(code),
                        code,
                    }),
                    "utf8",
                );

                sendSignedReportBytes(status, bytes);
            };

            try {
                const inbox = app.peerReportsInbox();

                if (inbox === undefined) {
                    throw new PeerProtocolError(
                        "REPORTS_DISABLED",
                        403,
                        "Peer status reports are disabled.",
                    );
                }

                const payload = parsePeerReportPayload(verified.rawBody, {
                    linkId: link.linkId,
                    senderPeerId: link.peerId,
                    receiverPeerId: service.publicIdentity().id,
                });

                if (payload.kind === "verify") {
                    const ack = inbox.verifyHandshake({
                        linkId: link.linkId,
                        senderPeerId: link.peerId,
                    });

                    service.recordReportAudit({
                        event: "reports.received",
                        direction: "outgoing",
                        linkId: link.linkId,
                        peerId: link.peerId,
                        peerName: link.peerName,
                        reason: "verified",
                    });

                    return sendSignedReportBytes(200, encodePeerReportAck(ack));
                }

                const { ack } = inbox.ingestReport({
                    payload,
                    expectedPeerId: link.peerId,
                });

                service.recordReportAudit({
                    event: "reports.received",
                    direction: "outgoing",
                    linkId: link.linkId,
                    peerId: link.peerId,
                    peerName: link.peerName,
                    reason: ack.disposition,
                });
                app.refreshPeerWorkerViews();

                return sendSignedReportBytes(200, encodePeerReportAck(ack));
            } catch (error) {
                const protocolError =
                    error instanceof PeerProtocolError
                        ? error
                        : new PeerProtocolError("INVALID_INPUT", 400, "Invalid peer report.");

                service.recordReportAudit({
                    event: "reports.refused",
                    direction: "outgoing",
                    linkId: link.linkId,
                    peerId: link.peerId,
                    peerName: link.peerName,
                    code: protocolError.code,
                });

                return sendSignedReportError(protocolError.status, protocolError.code);
            }
        }

        // Authenticated signed routes: verify BEFORE acting, then sign EVERY response (including errors).
        // Slice 2a/2b/3 enables `role: "agent"` ONLY on the 6 fixed session routes plus durable
        // own-origin `peer.events` (for A's remote worker followers); B independently enforces pinned
        // `ceiling.allowAgents === true`, scope, and own-origin fencing inside `verifyIncomingRequest`,
        // `PeerMutationAdmission`, `PeerRunOutcomesJournal`, and post-await revalidation.
        // Folders, models, spend, probe, and unlink remain forbidden for `role: "agent"`.
        const allowAgentRole =
            spec.op === "peer.sessions.list" ||
            spec.op === "peer.sessions.entries" ||
            spec.op === "peer.sessions.start" ||
            spec.op === "peer.sessions.message" ||
            spec.op === "peer.sessions.stop" ||
            spec.op === "peer.sessions.archive" ||
            spec.op === "peer.events";
        let verifiedResult: ReturnType<typeof service.verifyIncomingRequest>;

        try {
            verifiedResult = service.verifyIncomingRequest({
                method: spec.method,
                path: spec.path,
                query: rawQuery,
                headers: request.headers,
                rawBody,
                maxBodyBytes: spec.maxBodyBytes,
                allowAgentRole,
                op: spec.op,
            });
        } catch (error) {
            if (
                spec.op === "peer.probe" &&
                error instanceof PeerProtocolError &&
                error.code === "INVALID_SIGNATURE"
            ) {
                try {
                    const rejectedProbe = service.verifyRejectedPairingProbe({
                        method: spec.method,
                        path: spec.path,
                        query: rawQuery,
                        headers: request.headers,
                        rawBody,
                        maxBodyBytes: spec.maxBodyBytes,
                    });

                    if (rejectedProbe !== undefined) {
                        const bytes = Buffer.from(
                            JSON.stringify({
                                error: publicPeerErrorMessage("PAIRING_REJECTED"),
                                code: "PAIRING_REJECTED",
                            }),
                            "utf8",
                        );
                        const signed = service.signIncomingResponse({
                            callerPeerId: rejectedProbe.verified.callerPeerId,
                            linkId: rejectedProbe.rejected.linkId,
                            requestNonce: rejectedProbe.verified.nonce,
                            method: spec.method,
                            path: spec.path,
                            status: 403,
                            rawBody: bytes,
                        });

                        return sendRawJson(response, 403, bytes, signed.headers);
                    }
                } catch (rejectedError) {
                    if (rejectedError instanceof PeerProtocolError) {
                        return sendPeerJson(response, rejectedError.status, {
                            error: publicPeerErrorMessage(rejectedError.code),
                            code: rejectedError.code,
                        });
                    }
                }
            }

            if (error instanceof PeerProtocolError) {
                return sendPeerJson(
                    response,
                    error.status,
                    {
                        error: publicPeerErrorMessage(error.code),
                        code: error.code,
                    },
                    error.status === 413 ? { connection: "close" } : {},
                );
            }

            return sendPeerJson(response, 401, { error: "Unauthorized peer request." });
        }

        const { verified, link } = verifiedResult;
        const serviceGeneration = service.generation;
        const servicePolicyGeneration = service.policyGeneration;
        const linkPolicyGeneration = service.linkPolicyGeneration(link.linkId);

        const sendSigned = (status: number, payload: unknown): void => {
            const bytes = Buffer.from(JSON.stringify(payload), "utf8");

            if (bytes.byteLength > maxResponseBytes) {
                const overflow = Buffer.from(
                    JSON.stringify({
                        error: publicPeerErrorMessage("SIZE_LIMIT"),
                        code: "SIZE_LIMIT",
                    }),
                    "utf8",
                );
                const signedOverflow = service.signIncomingResponse({
                    callerPeerId: verified.callerPeerId,
                    linkId: link.linkId,
                    requestNonce: verified.nonce,
                    method: spec.method,
                    path: spec.path,
                    status: 413,
                    rawBody: overflow,
                });

                sendRawJson(response, 413, overflow, signedOverflow.headers);

                return;
            }

            const signed = service.signIncomingResponse({
                callerPeerId: verified.callerPeerId,
                linkId: link.linkId,
                requestNonce: verified.nonce,
                method: spec.method,
                path: spec.path,
                status,
                rawBody: bytes,
            });

            sendRawJson(response, status, bytes, signed.headers);
        };

        const sendSignedFailure = (error: unknown): void => {
            const protocolError =
                error instanceof PeerProtocolError
                    ? error
                    : new PeerProtocolError("STORAGE_DAMAGED", 503, "Peer request failed.");

            service.recordIngressRefusal({
                op: spec.op,
                code: protocolError.code,
                method: spec.method,
                linkId: link.linkId,
                peerId: link.peerId,
            });

            if (app.peerService() === service) {
                sendSigned(protocolError.status, {
                    error: publicPeerErrorMessage(protocolError.code),
                    code: protocolError.code,
                });

                return;
            }

            sendPeerJson(response, 404, { error: "Not found" });
        };

        if (spec.op === "peer.probe") {
            return sendSigned(200, { ok: true, peerId: service.publicIdentity().id });
        }

        if (spec.op === "peer.unlink") {
            try {
                // Rule 50: B always applies its default policy (stopPeerOriginRuns: true) on a
                // signed incoming unlink; an outgoing peer must never choose a weaker B policy.
                const { revoked: unlinked } = await app.revokeIncomingPeerLink(link.linkId);

                if (app.peerService() !== service) {
                    return sendPeerJson(response, 404, { error: "Not found" });
                }

                return sendSigned(200, { ok: true, unlinked });
            } catch (error) {
                return sendSignedFailure(error);
            }
        }

        // Fenced read and session mutation routes: construct non-owner per-link PeerPrincipal and check scope.
        const principal = createPeerPrincipal(link);

        try {
            if (spec.scope !== undefined) {
                assertPeerScope(principal, spec.scope);
            }

            if (spec.op === "peer.sessions.transfer") {
                if (principal.ceiling.sandboxOnly === true) {
                    throw new PeerProtocolError(
                        "WORKSPACE_FORBIDDEN",
                        403,
                        "Session transfer is not supported on sandbox-only peer links.",
                    );
                }

                if (principal.ceiling.allowTransfer !== true) {
                    throw new PeerProtocolError(
                        "SCOPE_FORBIDDEN",
                        403,
                        "This peer link does not grant session transfers.",
                    );
                }

                const parsedBody = parseBoundedJson(
                    rawBody,
                    MAX_PEER_TRANSFER_BODY_BYTES,
                    "Transfer request",
                );
                const isReconcileLookup =
                    isPlainRecord(parsedBody) && parsedBody.mode === "reconcile";

                if (
                    isReconcileLookup &&
                    rawBody.byteLength > MAX_PEER_TRANSFER_RECONCILE_BODY_BYTES
                ) {
                    throw new PeerProtocolError(
                        "SIZE_LIMIT",
                        413,
                        "Transfer receipt lookup exceeded size limit.",
                    );
                }

                const caller: PeerMutationCaller = {
                    callerPeerId: verified.callerPeerId,
                    linkId: link.linkId,
                    role: verified.role,
                    service,
                    expectedServiceGeneration: serviceGeneration,
                    expectedPolicyGeneration: servicePolicyGeneration,
                };
                const destination = limits.peerTransfer ?? app.peerTransferDestination;
                const work = service.registerLinkWork(link.linkId);
                const disconnect = disconnectSignal(request, response);
                const signal = AbortSignal.any([work.signal, disconnect.signal]);

                try {
                    await limits.beforeMutation?.(spec.op, link.linkId);

                    if (isReconcileLookup) {
                        const lookup = await destination.lookupTransferReceipt(caller, parsedBody, {
                            signal,
                        });

                        if (app.peerService() !== service) {
                            return sendPeerJson(response, 404, { error: "Not found" });
                        }

                        if (service.storageFaulted) {
                            throw new PeerProtocolError(
                                "STORAGE_DAMAGED",
                                503,
                                "Peer storage is unavailable.",
                            );
                        }

                        const currentLink = service.getIncomingLink(link.linkId);

                        if (
                            currentLink === undefined ||
                            !peerIdsEqual(currentLink.peerId, link.peerId)
                        ) {
                            throw new PeerProtocolError(
                                "INVALID_SIGNATURE",
                                401,
                                "Peer link is no longer active.",
                            );
                        }

                        const currentPrincipal = createPeerPrincipal(currentLink);

                        if (
                            currentPrincipal.ceiling.sandboxOnly === true ||
                            currentPrincipal.ceiling.allowTransfer !== true
                        ) {
                            throw new PeerProtocolError(
                                "SCOPE_FORBIDDEN",
                                403,
                                "Peer link permissions changed.",
                            );
                        }

                        if (lookup.status === "replayed") {
                            assertPeerIncomingOperationAccess({
                                principal: currentPrincipal,
                                role: verified.role,
                                operation: "start",
                                subject: app.peerSessionSubject(
                                    lookup.result.sessionId as unknown as ConversationId,
                                ),
                            });
                        } else {
                            assertPeerScope(currentPrincipal, "start");
                            assertPeerIncomingOperationAccess({
                                principal: currentPrincipal,
                                role: verified.role,
                                operation: "start",
                            });
                        }

                        if (
                            work.signal.aborted ||
                            service.generation !== serviceGeneration ||
                            service.policyGeneration !== servicePolicyGeneration ||
                            service.linkPolicyGeneration(link.linkId) !== linkPolicyGeneration
                        ) {
                            throw new PeerProtocolError(
                                "GENERATION_MISMATCH",
                                403,
                                "Peer link permissions changed.",
                            );
                        }

                        if (lookup.status === "not_found") {
                            return sendSigned(200, {
                                op: "transfer",
                                status: "not_found",
                            });
                        }

                        return sendSigned(200, {
                            ...lookup.result,
                            status: "replayed",
                        });
                    }

                    const outcome = await destination.admitTransfer(caller, parsedBody, { signal });

                    if (app.peerService() !== service) {
                        return sendPeerJson(response, 404, { error: "Not found" });
                    }

                    if (service.storageFaulted) {
                        throw new PeerProtocolError(
                            "STORAGE_DAMAGED",
                            503,
                            "Peer storage is unavailable.",
                        );
                    }

                    const currentLink = service.getIncomingLink(link.linkId);

                    if (
                        currentLink === undefined ||
                        !peerIdsEqual(currentLink.peerId, link.peerId)
                    ) {
                        throw new PeerProtocolError(
                            "INVALID_SIGNATURE",
                            401,
                            "Peer link is no longer active.",
                        );
                    }

                    const currentPrincipal = createPeerPrincipal(currentLink);

                    if (
                        currentPrincipal.ceiling.sandboxOnly === true ||
                        currentPrincipal.ceiling.allowTransfer !== true
                    ) {
                        throw new PeerProtocolError(
                            "SCOPE_FORBIDDEN",
                            403,
                            "Peer link permissions changed.",
                        );
                    }

                    assertPeerIncomingOperationAccess({
                        principal: currentPrincipal,
                        role: verified.role,
                        operation: "start",
                        subject: app.peerSessionSubject(
                            outcome.result.sessionId as unknown as ConversationId,
                        ),
                    });

                    if (
                        work.signal.aborted ||
                        service.generation !== serviceGeneration ||
                        service.policyGeneration !== servicePolicyGeneration ||
                        service.linkPolicyGeneration(link.linkId) !== linkPolicyGeneration
                    ) {
                        throw new PeerProtocolError(
                            "GENERATION_MISMATCH",
                            403,
                            "Peer link permissions changed.",
                        );
                    }

                    return sendSigned(outcome.status === "replayed" ? 200 : 201, {
                        ...outcome.result,
                        status: outcome.status,
                    });
                } finally {
                    disconnect.dispose();
                    work.release();
                }
            }

            if (
                spec.op === "peer.sessions.start" ||
                spec.op === "peer.sessions.message" ||
                spec.op === "peer.sessions.stop" ||
                spec.op === "peer.sessions.archive"
            ) {
                const caller: PeerMutationCaller = {
                    callerPeerId: verified.callerPeerId,
                    linkId: link.linkId,
                    role: verified.role,
                    service,
                    expectedServiceGeneration: serviceGeneration,
                    expectedPolicyGeneration: servicePolicyGeneration,
                };
                const delivery = limits.peerMutations ?? app.peerMutations;
                const work = service.registerLinkWork(link.linkId);

                const mutationIntent =
                    spec.op === "peer.sessions.start"
                        ? ("start" as const)
                        : spec.op === "peer.sessions.message"
                          ? ("message" as const)
                          : spec.op === "peer.sessions.stop"
                            ? ("stop" as const)
                            : ("archive" as const);

                try {
                    const revalidateAfterMutation = (
                        targetSessionId: number,
                    ): "disabled" | "ok" => {
                        if (app.peerService() !== service) {
                            return "disabled";
                        }

                        if (service.storageFaulted) {
                            throw new PeerProtocolError(
                                "STORAGE_DAMAGED",
                                503,
                                "Peer storage is unavailable.",
                            );
                        }

                        const currentLink = service.getIncomingLink(link.linkId);

                        if (
                            currentLink === undefined ||
                            !peerIdsEqual(currentLink.peerId, link.peerId)
                        ) {
                            throw new PeerProtocolError(
                                "INVALID_SIGNATURE",
                                401,
                                "Peer link is no longer active.",
                            );
                        }

                        const currentPrincipal = createPeerPrincipal(currentLink);

                        assertPeerIncomingOperationAccess({
                            principal: currentPrincipal,
                            role: verified.role,
                            operation: mutationIntent,
                            subject: app.peerSessionSubject(
                                targetSessionId as unknown as ConversationId,
                            ),
                        });

                        if (
                            work.signal.aborted ||
                            service.generation !== serviceGeneration ||
                            service.policyGeneration !== servicePolicyGeneration ||
                            service.linkPolicyGeneration(link.linkId) !== linkPolicyGeneration
                        ) {
                            throw new PeerProtocolError(
                                "GENERATION_MISMATCH",
                                403,
                                "Peer link permissions changed.",
                            );
                        }

                        return "ok";
                    };

                    if (spec.op === "peer.sessions.start") {
                        const startRequest = parseStartHttpRequest(rawBody);

                        await limits.beforeMutation?.(spec.op, link.linkId);

                        const outcome = await delivery.startSession(caller, startRequest);

                        if (revalidateAfterMutation(outcome.result.sessionId) === "disabled") {
                            return sendPeerJson(response, 404, { error: "Not found" });
                        }

                        return sendSigned(outcome.status === "replayed" ? 200 : 201, {
                            ...outcome.result,
                            status: outcome.status,
                        });
                    }

                    if (spec.op === "peer.sessions.message") {
                        const messageRequest = parseMessageHttpRequest(rawBody, spec.sessionId!);

                        await limits.beforeMutation?.(spec.op, link.linkId);

                        const outcome = await delivery.sendMessage(caller, messageRequest);

                        if (revalidateAfterMutation(outcome.result.sessionId) === "disabled") {
                            return sendPeerJson(response, 404, { error: "Not found" });
                        }

                        return sendSigned(200, {
                            ...outcome.result,
                            status: outcome.status,
                        });
                    }

                    if (spec.op === "peer.sessions.stop") {
                        const stopRequest = parseStopHttpRequest(rawBody, spec.sessionId!);

                        await limits.beforeMutation?.(spec.op, link.linkId);

                        const outcome = await delivery.stopSession(caller, stopRequest);

                        if (revalidateAfterMutation(outcome.result.sessionId) === "disabled") {
                            return sendPeerJson(response, 404, { error: "Not found" });
                        }

                        return sendSigned(200, {
                            ...outcome.result,
                            status: outcome.status,
                        });
                    }

                    const archiveRequest = parseArchiveHttpRequest(rawBody, spec.sessionId!);

                    await limits.beforeMutation?.(spec.op, link.linkId);

                    const outcome = await delivery.archiveSession(caller, archiveRequest);

                    if (revalidateAfterMutation(outcome.result.sessionId) === "disabled") {
                        return sendPeerJson(response, 404, { error: "Not found" });
                    }

                    return sendSigned(200, {
                        ...outcome.result,
                        status: outcome.status,
                    });
                } finally {
                    work.release();
                }
            }

            if (spec.op === "peer.sessions.list") {
                assertPeerIncomingOperationAccess({
                    principal,
                    role: verified.role,
                    operation: "list",
                });

                const list = projectPeerSessionsList(app, principal, {
                    maxResponseBytes,
                    callerRole: verified.role,
                });

                return sendSigned(200, list);
            }

            if (spec.op === "peer.folders") {
                const folders = projectPeerFolders(app, principal);

                return sendSigned(200, folders);
            }

            if (spec.op === "peer.models") {
                const models = projectPeerModels(app, principal);

                return sendSigned(200, models);
            }

            if (spec.op === "peer.approvals.list") {
                const bridge = app.peerApprovals();

                if (bridge === undefined) {
                    throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
                }

                const params = parseAllowedQuery(verified.route.query, APPROVALS_QUERY_KEYS);
                const rawSessionId = params.get("sessionId");
                let sessionId: number | undefined;

                if (rawSessionId !== undefined && rawSessionId !== "") {
                    if (!/^[1-9][0-9]{0,14}$/.test(rawSessionId)) {
                        throw new PeerProtocolError(
                            "INVALID_INPUT",
                            400,
                            "Invalid sessionId query parameter.",
                        );
                    }

                    sessionId = Number(rawSessionId);

                    if (!Number.isSafeInteger(sessionId) || sessionId < 1) {
                        throw new PeerProtocolError(
                            "INVALID_INPUT",
                            400,
                            "Invalid sessionId query parameter.",
                        );
                    }
                }

                const list = bridge.listForPrincipal({
                    principal,
                    role: verified.role,
                    service,
                    serviceGeneration,
                    linkPolicyGeneration,
                    ...(sessionId === undefined ? {} : { sessionId }),
                });

                return sendSigned(200, list);
            }

            if (spec.op === "peer.approvals.decide") {
                const bridge = app.peerApprovals();

                if (bridge === undefined) {
                    throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
                }

                const decideRequest = parseApprovalDecideHttpRequest(rawBody, spec.challenge!);
                const work = service.registerLinkWork(link.linkId);

                try {
                    await limits.beforeApprovalDecide?.(link.linkId, spec.challenge!);

                    const outcome = await bridge.decide({
                        principal,
                        role: verified.role,
                        service,
                        serviceGeneration,
                        linkPolicyGeneration,
                        request: decideRequest,
                        ...(limits.afterApprovalIntentPersisted === undefined
                            ? {}
                            : {
                                  afterIntentPersisted: () =>
                                      limits.afterApprovalIntentPersisted!(
                                          link.linkId,
                                          spec.challenge!,
                                      ),
                              }),
                    });

                    if (app.peerService() !== service) {
                        return sendPeerJson(response, 404, { error: "Not found" });
                    }

                    return sendSigned(200, outcome);
                } finally {
                    work.release();
                }
            }

            if (spec.op === "peer.spend") {
                const work = service.registerLinkWork(link.linkId);

                try {
                    const accounting = await app.peerMutations.admission.getLinkAccounting(
                        link.linkId,
                    );

                    if (app.peerService() !== service) {
                        return sendPeerJson(response, 404, { error: "Not found" });
                    }

                    if (service.storageFaulted) {
                        throw new PeerProtocolError(
                            "STORAGE_DAMAGED",
                            503,
                            "Peer storage is unavailable.",
                        );
                    }

                    const currentLink = service.getIncomingLink(link.linkId);

                    if (
                        currentLink === undefined ||
                        !peerIdsEqual(currentLink.peerId, link.peerId)
                    ) {
                        throw new PeerProtocolError(
                            "INVALID_SIGNATURE",
                            401,
                            "Peer link is no longer active.",
                        );
                    }

                    const currentPrincipal = createPeerPrincipal(currentLink);

                    assertPeerScope(currentPrincipal, "list");

                    if (
                        work.signal.aborted ||
                        service.generation !== serviceGeneration ||
                        service.linkPolicyGeneration(link.linkId) !== linkPolicyGeneration
                    ) {
                        throw new PeerProtocolError(
                            "GENERATION_MISMATCH",
                            403,
                            "Peer link permissions changed while reading spend.",
                        );
                    }

                    return sendSigned(200, {
                        observedSpendUsd:
                            Math.round(accounting.observedSpendUsd * 1_000_000) / 1_000_000,
                        maxSpendUsd: currentPrincipal.ceiling.maxSpendUsd,
                        runningSessions: accounting.activeSessionIds.length,
                        maxRunningSessions: currentPrincipal.ceiling.maxRunningSessions,
                        startsInHour: accounting.recentStartsInHour,
                        maxStartsPerHour: currentPrincipal.ceiling.maxStartsPerHour,
                        messagesInHour: accounting.recentMessagesInHour,
                        maxMessagesPerHour: currentPrincipal.ceiling.maxMessagesPerHour,
                        observedAt: accounting.monotoneNowMs,
                    });
                } finally {
                    work.release();
                }
            }

            if (spec.op === "peer.events") {
                const params = parseAllowedQuery(verified.route.query, EVENTS_QUERY_KEYS);
                const cursor = params.get("cursor");

                if (cursor !== undefined && cursor.length > MAX_PEER_CURSOR_LENGTH) {
                    throw new PeerProtocolError("INVALID_INPUT", 400, "Event cursor is too long.");
                }

                const limit = parseBoundedLimitParam(
                    params.get("limit"),
                    DEFAULT_PEER_EVENTS_PAGE,
                    MAX_PEER_EVENTS_PAGE,
                );
                const waitMs = parseNonNegativeIntParam(params.get("waitMs"), 0, "waitMs");

                if (waitMs > MAX_PEER_EVENT_POLL_WAIT_MS) {
                    throw new PeerProtocolError(
                        "INVALID_INPUT",
                        400,
                        `waitMs must be between 0 and ${MAX_PEER_EVENT_POLL_WAIT_MS}.`,
                    );
                }

                if (verified.role === "agent") {
                    assertPeerIncomingOperationAccess({
                        principal,
                        role: "agent",
                        operation: "list",
                    });

                    const journal = app.peerRunOutcomes();

                    if (journal === undefined) {
                        throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
                    }

                    const work = service.registerLinkWork(link.linkId);
                    const disconnect = disconnectSignal(request, response);
                    const signal = AbortSignal.any([work.signal, disconnect.signal]);

                    const revalidateAfterAgentEventPoll = (): "disabled" | "ok" => {
                        if (app.peerService() !== service) {
                            return "disabled";
                        }

                        if (service.storageFaulted) {
                            throw new PeerProtocolError(
                                "STORAGE_DAMAGED",
                                503,
                                "Peer storage is unavailable.",
                            );
                        }

                        const currentLink = service.getIncomingLink(link.linkId);

                        if (
                            currentLink === undefined ||
                            !peerIdsEqual(currentLink.peerId, link.peerId)
                        ) {
                            throw new PeerProtocolError(
                                "INVALID_SIGNATURE",
                                401,
                                "Peer link is no longer active.",
                            );
                        }

                        const currentPrincipal = createPeerPrincipal(currentLink);

                        assertPeerIncomingOperationAccess({
                            principal: currentPrincipal,
                            role: "agent",
                            operation: "list",
                        });

                        if (
                            work.signal.aborted ||
                            service.generation !== serviceGeneration ||
                            service.policyGeneration !== servicePolicyGeneration ||
                            service.linkPolicyGeneration(link.linkId) !== linkPolicyGeneration
                        ) {
                            throw new PeerProtocolError(
                                "GENERATION_MISMATCH",
                                403,
                                "Peer link permissions changed while polling.",
                            );
                        }

                        return "ok";
                    };

                    try {
                        let events: Awaited<ReturnType<typeof journal.waitForAgentEvents>>;

                        try {
                            events =
                                waitMs === 0
                                    ? await journal.readAgentEvents(principal, {
                                          cursor,
                                          limit,
                                          maxResponseBytes,
                                      })
                                    : await journal.waitForAgentEvents(principal, {
                                          cursor,
                                          limit,
                                          maxResponseBytes,
                                          waitMs,
                                          signal,
                                      });
                        } catch (error) {
                            if (disconnect.signal.aborted && !work.signal.aborted) {
                                return;
                            }

                            if (work.signal.aborted) {
                                if (revalidateAfterAgentEventPoll() === "disabled") {
                                    return sendPeerJson(response, 404, { error: "Not found" });
                                }
                            }

                            throw error;
                        }

                        if (disconnect.signal.aborted && !work.signal.aborted) {
                            return;
                        }

                        if (revalidateAfterAgentEventPoll() === "disabled") {
                            return sendPeerJson(response, 404, { error: "Not found" });
                        }

                        return sendSigned(200, events);
                    } finally {
                        disconnect.dispose();
                        work.release();
                    }
                }

                const feed = app.peerEvents();

                if (feed === undefined) {
                    throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
                }

                if (waitMs === 0) {
                    const events = feed.read(principal, { cursor, limit, maxResponseBytes });

                    return sendSigned(200, events);
                }

                const work = service.registerLinkWork(link.linkId);
                const disconnect = disconnectSignal(request, response);
                const signal = AbortSignal.any([work.signal, disconnect.signal]);

                const revalidateAfterEventPoll = (): "disabled" | "ok" => {
                    if (app.peerService() !== service) {
                        return "disabled";
                    }

                    if (service.storageFaulted) {
                        throw new PeerProtocolError(
                            "STORAGE_DAMAGED",
                            503,
                            "Peer storage is unavailable.",
                        );
                    }

                    const currentLink = service.getIncomingLink(link.linkId);

                    if (
                        currentLink === undefined ||
                        !peerIdsEqual(currentLink.peerId, link.peerId)
                    ) {
                        throw new PeerProtocolError(
                            "INVALID_SIGNATURE",
                            401,
                            "Peer link is no longer active.",
                        );
                    }

                    const currentPrincipal = createPeerPrincipal(currentLink);

                    assertPeerScope(currentPrincipal, "list");

                    if (
                        work.signal.aborted ||
                        service.generation !== serviceGeneration ||
                        service.linkPolicyGeneration(link.linkId) !== linkPolicyGeneration
                    ) {
                        throw new PeerProtocolError(
                            "GENERATION_MISMATCH",
                            403,
                            "Peer link permissions changed while polling.",
                        );
                    }

                    return "ok";
                };

                try {
                    let events: Awaited<ReturnType<typeof feed.waitForEvents>>;

                    try {
                        events = await feed.waitForEvents(principal, {
                            cursor,
                            limit,
                            maxResponseBytes,
                            waitMs,
                            signal,
                        });
                    } catch (error) {
                        if (disconnect.signal.aborted && !work.signal.aborted) {
                            return;
                        }

                        if (work.signal.aborted) {
                            if (revalidateAfterEventPoll() === "disabled") {
                                return sendPeerJson(response, 404, { error: "Not found" });
                            }
                        }

                        throw error;
                    }

                    if (disconnect.signal.aborted && !work.signal.aborted) {
                        return;
                    }

                    if (revalidateAfterEventPoll() === "disabled") {
                        return sendPeerJson(response, 404, { error: "Not found" });
                    }

                    return sendSigned(200, events);
                } finally {
                    disconnect.dispose();
                    work.release();
                }
            }

            // spec.op === "peer.sessions.entries" (asynchronous storage read with pre & post-read revalidation)
            const sessionId = spec.sessionId!;
            const params = parseAllowedQuery(verified.route.query, ENTRIES_QUERY_KEYS);
            const rawTail = params.get("tail");
            const rawBefore = params.get("before");
            const rawAfter = params.get("after");

            if (rawTail !== undefined && rawTail !== "1") {
                throw new PeerProtocolError("INVALID_INPUT", 400, "tail must be '1' when set.");
            }

            const tail = rawTail === "1";

            if (tail && rawAfter !== undefined) {
                throw new PeerProtocolError(
                    "INVALID_INPUT",
                    400,
                    "after cannot be combined with tail=1.",
                );
            }

            if (!tail && rawBefore !== undefined) {
                throw new PeerProtocolError("INVALID_INPUT", 400, "before requires tail=1.");
            }

            const after = parseNonNegativeIntParam(rawAfter, 0, "after");
            const before =
                rawBefore === undefined
                    ? undefined
                    : parseNonNegativeIntParam(rawBefore, 0, "before");

            if (before !== undefined && before < 1) {
                throw new PeerProtocolError(
                    "INVALID_INPUT",
                    400,
                    "before must be a positive integer.",
                );
            }

            const limit = parseBoundedLimitParam(
                params.get("limit"),
                DEFAULT_PEER_ENTRIES_PAGE,
                MAX_PEER_ENTRIES_PAGE,
            );

            assertPeerIncomingOperationAccess({
                principal,
                role: verified.role,
                operation: "read",
                subject: app.peerSessionSubject(sessionId as unknown as ConversationId),
            });

            const work = service.registerLinkWork(link.linkId);
            const disconnect = disconnectSignal(request, response);
            const signal = AbortSignal.any([work.signal, disconnect.signal]);

            const revalidateAfterEntriesRead = (): "disabled" | "ok" => {
                // Recheck active service, link generation, live allowAgents, scope, and session reach BEFORE releasing bytes.
                if (app.peerService() !== service) {
                    return "disabled";
                }

                if (service.storageFaulted) {
                    throw new PeerProtocolError(
                        "STORAGE_DAMAGED",
                        503,
                        "Peer storage is unavailable.",
                    );
                }

                const currentLink = service.getIncomingLink(link.linkId);

                if (currentLink === undefined || !peerIdsEqual(currentLink.peerId, link.peerId)) {
                    throw new PeerProtocolError(
                        "INVALID_SIGNATURE",
                        401,
                        "Peer link is no longer active.",
                    );
                }

                const currentPrincipal = createPeerPrincipal(currentLink);

                assertPeerIncomingOperationAccess({
                    principal: currentPrincipal,
                    role: verified.role,
                    operation: "read",
                    subject: app.peerSessionSubject(sessionId as unknown as ConversationId),
                });

                if (
                    work.signal.aborted ||
                    service.generation !== serviceGeneration ||
                    service.linkPolicyGeneration(link.linkId) !== linkPolicyGeneration
                ) {
                    throw new PeerProtocolError(
                        "GENERATION_MISMATCH",
                        403,
                        "Peer link permissions changed while reading.",
                    );
                }

                return "ok";
            };

            try {
                let entries: Awaited<ReturnType<typeof projectPeerSessionEntries>>;

                try {
                    entries = await projectPeerSessionEntries(app, principal, sessionId, {
                        ...(tail ? { tail: true } : { after }),
                        ...(before === undefined ? {} : { before }),
                        limit,
                        maxResponseBytes,
                        signal,
                        ...(limits.onEntriesPage === undefined
                            ? {}
                            : {
                                  onPage: (pageIndex) =>
                                      limits.onEntriesPage!(pageIndex, sessionId, link.linkId),
                              }),
                    });
                } catch (error) {
                    if (disconnect.signal.aborted && !work.signal.aborted) {
                        return;
                    }

                    if (work.signal.aborted) {
                        if (revalidateAfterEntriesRead() === "disabled") {
                            return sendPeerJson(response, 404, { error: "Not found" });
                        }
                    }

                    throw error;
                }

                await limits.afterEntriesRead?.(sessionId, link.linkId);

                if (disconnect.signal.aborted && !work.signal.aborted) {
                    return;
                }

                if (revalidateAfterEntriesRead() === "disabled") {
                    return sendPeerJson(response, 404, { error: "Not found" });
                }

                return sendSigned(200, entries);
            } finally {
                disconnect.dispose();
                work.release();
            }
        } catch (error) {
            return sendSignedFailure(error);
        }
    };

    return async (request: IncomingMessage, response: ServerResponse, rawTarget: string) => {
        try {
            await dispatch(request, response, rawTarget);
        } catch {
            // Socket handlers must not reject or expose local storage and signing errors to a peer.
            sendPeerJson(response, 503, { error: "Peer service unavailable." });
        }
    };
}
