/**
 * Protocol constants, fail-closed limits, typed errors, text validation, and strict decoding
 * helpers for peer-to-peer Pi Pocket links (M3 P1).
 */

/** Injectable clock for deterministic fake-clock tests and expiry checks. */
export interface Clock {
    now(): number;
}

export const SYSTEM_CLOCK: Clock = {
    now: () => Date.now(),
};

/** Wire protocol version bound into canonical signatures and descriptors (not app version). */
export const PEER_PROTOCOL_VERSION = 1 as const;

/** Private folder under `<dataDir>` for peer identity and link state (protected by `x.*` guard). */
export const PEER_STORAGE_DIR = "x.pocket-peers";

/** Identity file inside `PEER_STORAGE_DIR` (0600). */
export const PEER_IDENTITY_FILE = "identity.json";

/** Persisted confirmed incoming/outgoing links inside `PEER_STORAGE_DIR` (0600). */
export const PEER_LINKS_FILE = "links.json";

/** Durable SQLite replay store inside `PEER_STORAGE_DIR` (0600; separate from `pocket.sqlite`). */
export const PEER_REPLAY_FILE = "replay.sqlite";

/** Redacted rotating JSONL audit log inside `PEER_STORAGE_DIR` (0600, 5 MiB rotation). */
export const PEER_AUDIT_FILE = "audit.jsonl";

/** Persisted opt-in report send/receive configuration inside `PEER_STORAGE_DIR` (0600). */
export const PEER_REPORTS_CONFIG_FILE = "reports-config.json";

/** Persisted A-side received report inbox & dedup store inside `PEER_STORAGE_DIR` (0600). */
export const PEER_REPORTS_INBOX_FILE = "reports-inbox.json";

/** Persisted dedicated direct tailnet peer listener state inside `PEER_STORAGE_DIR` (0600). */
export const PEER_DIRECT_LISTENER_FILE = "direct-listener.json";

/** Core route prefix for peer-to-peer calls (§E). */
export const PEER_ROUTE_PREFIX = "/peer/v1/";

/** Prefix for copy-pasted one-time pairing strings. */
export const PAIRING_STRING_PREFIX = "pocket-pair-v1:";

/** Cryptographic byte sizes. */
export const ED25519_PUBLIC_KEY_BYTES = 32;
export const ED25519_SIGNATURE_BYTES = 64;
export const SHA256_BYTES = 32;
export const HMAC_SHA256_BYTES = 32;
export const PAIRING_SECRET_BYTES = 32;
export const PAIRING_MIN_SECRET_BYTES = 16;
export const PAIRING_MAX_SECRET_BYTES = 64;
export const PAIRING_OFFER_ID_BYTES = 16;
export const PEER_LINK_ID_BYTES = 16;
export const PEER_NONCE_BYTES = 32;

/** Fail-closed field and payload size bounds (rules 35, 36, 43, 52). */
export const MIN_NONCE_LENGTH = 22;
export const MAX_NONCE_LENGTH = 128;
export const MIN_LINK_ID_LENGTH = 16;
export const MAX_LINK_ID_LENGTH = 64;
export const MAX_IDENTITY_FILE_BYTES = 8 * 1024;
export const MAX_LINKS_FILE_BYTES = 256 * 1024;
export const MAX_INCOMING_LINKS = 32;
export const MAX_OUTGOING_LINKS = 32;
export const MAX_AUDIT_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_AUDIT_READ_LIMIT = 500;
export const MAX_AUDIT_REASON_CHARS = 200;
export const MAX_DESCRIPTOR_BYTES = 16 * 1024;
export const MAX_PAIR_REQUEST_BYTES = 16 * 1024;
export const MAX_PAIR_RESPONSE_BYTES = 16 * 1024;
export const MAX_PROBE_RESPONSE_BYTES = 16 * 1024;
export const MAX_UNLINK_RESPONSE_BYTES = 16 * 1024;
export const MAX_PEER_DISCOVERY_RESPONSE_BYTES = 256 * 1024;
export const MAX_PEER_SPEND_RESPONSE_BYTES = 4 * 1024;
export const MAX_PEER_MUTATION_RESPONSE_BYTES = 16 * 1024;
export const MAX_PEER_TRANSFER_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_PEER_TRANSFER_RESPONSE_BYTES = 16 * 1024;
export const MAX_PEER_ERROR_RESPONSE_BYTES = 4 * 1024;
export const MAX_PEER_RESPONSE_HEADER_BYTES = 16 * 1024;
export const MAX_REQUEST_BODY_BYTES = 256 * 1024;
export const MAX_PEER_START_BODY_BYTES = 128 * 1024;
export const MAX_PEER_MESSAGE_BODY_BYTES = 128 * 1024;
export const MAX_PEER_CONTROL_BODY_BYTES = 4 * 1024;
export const MAX_PEER_APPROVAL_ANSWER_BYTES = 1024;
export const MAX_PEER_APPROVAL_DECIDE_RESPONSE_BYTES = 2 * 1024;
export const MAX_PEER_REPORT_BODY_BYTES = 4 * 1024;
export const MAX_PEER_REPORT_ACK_BYTES = 1024;
export const MAX_PEER_REPORTS_CONFIG_BYTES = 64 * 1024;
export const MAX_PEER_REPORTS_INBOX_BYTES = 256 * 1024;
export const MAX_PEER_APPROVALS_RESPONSE_BYTES = 256 * 1024;
export const MAX_PEER_APPROVALS_LIST = 32;
export const MAX_PEER_APPROVAL_SUBJECT_BYTES = 4 * 1024;
export const MAX_PEER_APPROVAL_SUBJECT_LINES = 40;
export const MAX_PEER_APPROVAL_REASON_BYTES = 1024;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_EVENT_BYTES = 64 * 1024;
export const MAX_PEER_SESSIONS_LIST = 200;
export const MAX_PEER_ENTRIES_PAGE = 100;
export const DEFAULT_PEER_ENTRIES_PAGE = 50;
export const MAX_PEER_ENTRIES_SCAN = 200;
export const MAX_PEER_ENTRY_TEXT_BYTES = 16 * 1024;
export const MAX_PEER_EVENTS_PAGE = 100;
export const DEFAULT_PEER_EVENTS_PAGE = 50;
export const MAX_PEER_EVENTS_BUFFER = 500;
export const MAX_PEER_CURSOR_LENGTH = 128;
export const MAX_URL_LENGTH = 2048;
export const MAX_PATH_LENGTH = 512;
export const MAX_QUERY_LENGTH = 1024;
export const MAX_QUERY_PARAMS = 32;
export const MAX_PAIRING_STRING_LENGTH = 4096;
export const MAX_DISPLAY_NAME_LENGTH = 60;
export const MAX_CAPABILITIES = 32;
export const MAX_CAPABILITY_LENGTH = 48;
export const MAX_FOLDERS = 50;
export const MAX_PEER_FOLDER_PATH_LENGTH = 4096;
export const MAX_MODELS = 100;
export const MAX_MODEL_ID_LENGTH = 120;
export const MAX_RUNNING_SESSIONS_LIMIT = 50;
export const MAX_STARTS_PER_HOUR_LIMIT = 1000;
export const MAX_MESSAGES_PER_HOUR_LIMIT = 10_000;
export const MAX_SPEND_USD_LIMIT = 1_000_000;

/** Legacy P1 ceiling rate and concurrency defaults (preserved on existing stored links; new links default to `null`). */
export const DEFAULT_MAX_RUNNING_SESSIONS = 4;
export const DEFAULT_MAX_STARTS_PER_HOUR = 20;
export const DEFAULT_MAX_MESSAGES_PER_HOUR = 120;

/** Durable B-side peer mutation admission bounds (M3 slice 3b.1, rules 45 and 47). */
export const MIN_OPERATION_KEY_LENGTH = 16;
export const MAX_OPERATION_KEY_LENGTH = 128;
export const MAX_PEER_MUTATION_MESSAGE_BYTES = 64 * 1024;
export const MAX_PEER_START_TITLE_LENGTH = 120;
export const ONE_HOUR_MS = 60 * 60_000;
export const DEFAULT_OPERATION_KEY_WINDOW_MS = 24 * ONE_HOUR_MS;
export const OPERATION_KEY_FUTURE_SKEW_MS = 60_000;
export const DEFAULT_MAX_RECEIPTS_PER_LINK = 512;
export const DEFAULT_MAX_STOP_RECEIPTS_PER_LINK = 64;

/** Bounded durable peer-only queue caps per conversation / link and per courier batch scan. */
export const DEFAULT_MAX_PEER_QUEUE_ITEMS_PER_CONVERSATION = 64;
export const DEFAULT_MAX_PEER_QUEUE_ITEMS_PER_LINK = 32;
export const DEFAULT_MAX_PEER_QUEUE_BYTES_PER_CONVERSATION = 512 * 1024;
export const DEFAULT_MAX_PEER_QUEUE_BYTES_PER_LINK = 256 * 1024;
export const DEFAULT_MAX_PEER_QUEUE_BATCH_SCAN = 32;

/** Bounded long-poll limits for `/peer/v1/events` (§F OPEN-9, rule 50). */
export const MAX_PEER_EVENT_POLL_WAIT_MS = 45_000;
export const MAX_PEER_EVENT_POLLERS_PER_LINK = 4;
export const MAX_PEER_EVENT_POLLERS_GLOBAL = 32;

/** Timing and volatile-state bounds (§C, rules 35, 36, 50). */
export const SIGNATURE_WINDOW_MS = 60_000;
export const PAIRING_DEFAULT_TTL_MS = 10 * 60_000;
export const PAIRING_MAX_TTL_MS = 15 * 60_000;
export const PAIRING_CONFIRM_TTL_MS = 15 * 60_000;
export const PAIRING_MAX_FAILURES = 5;
export const PAIRING_MAX_ACTIVE_OFFERS = 8;
export const PAIRING_MAX_PENDING_CONFIRMATIONS = 8;
export const PAIRING_MAX_REJECTED_CONFIRMATIONS = 32;
export const REPLAY_CACHE_MAX_ENTRIES = 10_000;
export const IDLE_LINK_EXPIRY_MS = 30 * 24 * 60 * 60_000;

/** Default outbound peer HTTP timeouts (§G: 2-3s list/probe, 10s action). */
export const PEER_PROBE_TIMEOUT_MS = 3_000;
export const PEER_LIST_TIMEOUT_MS = 3_000;
export const PEER_ACTION_TIMEOUT_MS = 10_000;
export const PEER_MAX_TIMEOUT_MS = 60_000;

/** A-side volatile relay cache, defect backoff, and concurrency bounds (rules 43, 44, 49, 50). */
export const PEER_CAPABILITY_CACHE_TTL_MS = 5 * 60_000;
export const PEER_DISCOVERY_CACHE_TTL_MS = 30_000;
export const PEER_SPEND_CACHE_TTL_MS = 15_000;
export const PEER_DEFECT_BACKOFF_BASE_MS = 2_000;
export const PEER_DEFECT_BACKOFF_MAX_MS = 60_000;
export const MAX_PEER_RETRY_AFTER_MS = 5 * 60_000;
export const MAX_RELAY_IN_FLIGHT_PER_LINK = 6;
export const MAX_RELAY_IN_FLIGHT_GLOBAL = 32;
export const MAX_RELAY_POLLERS_PER_LINK = 2;
export const MAX_RELAY_POLLERS_GLOBAL = 16;
export const MAX_PEER_RELAY_CACHE_ENTRIES = 64;

/** Control, invisible/format, bidirectional control, and Unicode line/paragraph separator characters. */
export const FORBIDDEN_PEER_TEXT = /[\p{Cc}\p{Cf}\p{Bidi_Control}\u2028\u2029]/u;

const MODEL_ID_RE = /^[A-Za-z0-9._-]{1,40}\/[A-Za-z0-9._:@-]{1,79}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const HEX_64_RE = /^[a-f0-9]{64}$/;
const HEX_32_RE = /^[a-f0-9]{32}$/;

export type PeerProtocolErrorCode =
    | "INVALID_INPUT"
    | "INVALID_ENDPOINT"
    | "HTTP_FORBIDDEN"
    | "TLS_TUNNEL_OPT_IN_REQUIRED"
    | "DOWNGRADE_FORBIDDEN"
    | "CREDENTIALS_FORBIDDEN"
    | "INVALID_ROUTE"
    | "SIZE_LIMIT"
    | "IDENTITY_NOT_FOUND"
    | "IDENTITY_ALREADY_EXISTS"
    | "IDENTITY_DAMAGED"
    | "INVALID_KEY"
    | "PEER_ID_MISMATCH"
    | "FINGERPRINT_MISMATCH"
    | "UNPINNED_DESCRIPTOR"
    | "SELF_PAIRING"
    | "INVALID_SIGNATURE"
    | "INVALID_HMAC"
    | "BODY_DIGEST_MISMATCH"
    | "CLOCK_SKEW"
    | "REPLAY"
    | "REPLAY_CACHE_FULL"
    | "ROLE_FORBIDDEN"
    | "PAIRING_NOT_FOUND"
    | "PAIRING_EXPIRED"
    | "PAIRING_USED"
    | "PAIRING_INVALIDATED"
    | "PAIRING_CAPACITY"
    | "PENDING_CONFIRMATION_NOT_FOUND"
    | "PENDING_CONFIRMATION_EXPIRED"
    | "PAIRING_REJECTED"
    | "RESPONSE_MISMATCH"
    | "CEILING_WIDENING"
    | "CAPABILITY_REQUIRED"
    | "PEERS_DISABLED"
    | "STORAGE_DAMAGED"
    | "LINK_NOT_FOUND"
    | "LINK_EXPIRED"
    | "LINK_CAPACITY"
    | "REDIRECT_FORBIDDEN"
    | "TRANSPORT_TIMEOUT"
    | "TRANSPORT_ERROR"
    | "TRANSPORT_ABORTED"
    | "PROBE_REQUIRED"
    | "AWAITING_PEER_CONFIRMATION"
    | "REMOTE_REJECTED"
    | "UNVERIFIED_RESPONSE"
    | "GENERATION_MISMATCH"
    | "SCOPE_FORBIDDEN"
    | "SESSION_NOT_FOUND"
    | "SESSION_FORBIDDEN"
    | "WORKSPACE_FORBIDDEN"
    | "MODEL_FORBIDDEN"
    | "FOLDER_FORBIDDEN"
    | "OPERATION_KEY_CONFLICT"
    | "OPERATION_KEY_EXPIRED"
    | "OPERATION_CANCELLED"
    | "RECEIPT_CAPACITY"
    | "QUEUE_CAPACITY"
    | "RUNNING_SESSION_LIMIT"
    | "RATE_LIMITED"
    | "SPEND_LIMIT_EXCEEDED"
    | "OPERATION_PENDING"
    | "APPROVAL_STALE"
    | "APPROVAL_LOCAL_ONLY"
    | "SANDBOX_UNAVAILABLE"
    | "TRANSFER_UNSUPPORTED"
    | "TRANSFER_COMMIT_MISSING"
    | "TRANSFER_PATCH_REJECTED"
    | "TRANSFER_SECRET_REJECTED"
    | "SOURCE_MODIFIED"
    | "REPORTS_DISABLED";

export type PeerHttpStatus = 400 | 401 | 403 | 404 | 409 | 413 | 429 | 502 | 503 | 504;

/** Typed protocol failure with a stable error code and suggested HTTP status. Never carries secrets. */
export class PeerProtocolError extends Error {
    readonly code: PeerProtocolErrorCode;
    readonly status: PeerHttpStatus;
    readonly retryAfterMs?: number;

    constructor(
        code: PeerProtocolErrorCode,
        status: PeerHttpStatus,
        message: string,
        options?: { readonly retryAfterMs?: number },
    ) {
        super(message);
        this.name = "PeerProtocolError";
        this.code = code;
        this.status = status;

        if (
            options?.retryAfterMs !== undefined &&
            Number.isFinite(options.retryAfterMs) &&
            options.retryAfterMs >= 0
        ) {
            this.retryAfterMs = Math.min(MAX_PEER_RETRY_AFTER_MS, Math.round(options.retryAfterMs));
        }
    }
}

/** Validate a one-line peer display name or folder label (rule 43). */
export function validatePeerDisplayName(value: unknown, label = "Peer name"): string {
    if (typeof value !== "string") {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must be text.`);
    }

    if (FORBIDDEN_PEER_TEXT.test(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be on one line without control, invisible, or direction characters.`,
        );
    }

    const trimmed = value.trim();
    const length = [...trimmed].length;

    if (length === 0 || length > MAX_DISPLAY_NAME_LENGTH) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be 1 to ${MAX_DISPLAY_NAME_LENGTH} characters.`,
        );
    }

    return trimmed;
}

/** Validate a `provider/modelId` entry in a peer ceiling. */
export function validatePeerModelId(value: unknown): string {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > MAX_MODEL_ID_LENGTH ||
        FORBIDDEN_PEER_TEXT.test(value) ||
        !MODEL_ID_RE.test(value)
    ) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Model id must be a valid provider/model identifier.",
        );
    }

    return value;
}

/** True only for plain non-array JSON-like objects. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }

    const proto = Object.getPrototypeOf(value) as unknown;

    return proto === Object.prototype || proto === null;
}

/** Reject unknown keys on untrusted protocol payloads (fail closed). */
export function assertAllowedKeys(
    record: Record<string, unknown>,
    allowed: ReadonlySet<string>,
    context: string,
): void {
    for (const key of Object.keys(record)) {
        if (!allowed.has(key)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                `${context} contains an unexpected field.`,
            );
        }
    }
}

/** Encode raw bytes as unpadded base64url. */
export function encodeBase64Url(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString("base64url");
}

/**
 * Decode strict canonical unpadded base64url, rejecting padding, whitespace, and non-canonical
 * trailing bits.
 */
export function decodeBase64Url(
    value: unknown,
    label: string,
    bounds?: {
        readonly exactBytes?: number;
        readonly minBytes?: number;
        readonly maxBytes?: number;
    },
): Buffer {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length % 4 === 1 ||
        !BASE64URL_RE.test(value)
    ) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must be valid base64url.`);
    }

    const decoded = Buffer.from(value, "base64url");

    if (decoded.toString("base64url") !== value) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} is not canonical base64url.`);
    }

    if (bounds?.exactBytes !== undefined && decoded.length !== bounds.exactBytes) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be exactly ${bounds.exactBytes} bytes.`,
        );
    }

    if (bounds?.minBytes !== undefined && decoded.length < bounds.minBytes) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be at least ${bounds.minBytes} bytes.`,
        );
    }

    if (bounds?.maxBytes !== undefined && decoded.length > bounds.maxBytes) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be at most ${bounds.maxBytes} bytes.`,
        );
    }

    return decoded;
}

export function isLowerHex64(value: unknown): value is string {
    return typeof value === "string" && HEX_64_RE.test(value);
}

export function isLowerHex32(value: unknown): value is string {
    return typeof value === "string" && HEX_32_RE.test(value);
}

export function assertSafeNonNegativeInt(
    value: unknown,
    label: string,
    max = Number.MAX_SAFE_INTEGER,
): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be an integer between 0 and ${max}.`,
        );
    }

    return value;
}

export function assertOptionalSafeNonNegativeInt(
    value: unknown,
    label: string,
    max = Number.MAX_SAFE_INTEGER,
): number | null {
    if (value === null) {
        return null;
    }

    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be null or an integer between 0 and ${max}.`,
        );
    }

    return value;
}

/** Decode a bounded UTF-8 JSON buffer strictly before parsing. */
export function parseBoundedJson(raw: Uint8Array, maxBytes: number, label: string): unknown {
    if (!(raw instanceof Uint8Array)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must be raw bytes.`);
    }

    if (raw.byteLength > maxBytes) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `${label} exceeds the ${maxBytes}-byte limit.`,
        );
    }

    try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);

        return JSON.parse(text) as unknown;
    } catch {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} is not valid UTF-8 JSON.`);
    }
}
