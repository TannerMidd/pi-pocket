/**
 * Signed peer request and response bindings, header serialization/parsing, and aligned replay
 * protection (§C, rule 36).
 *
 * Every signature is checked against the pinned Ed25519 key and raw body SHA-256 BEFORE any
 * request or response body is parsed. Acceptance windows are bound directly to the replay store
 * so an acceptance window can never outlive nonce retention.
 *
 * Note on restart replay safety (rule 36): `ReplayCache` is volatile in-memory state for slice 1
 * unit tests. Slice 2 MUST supply a durable `PeerReplayStore` that atomically persists both live
 * `(replayKey, expiresAtMs)` entries and the monotonic `maxObservedNowMs` watermark BEFORE
 * dispatching any route handler.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { DOMAIN_REQUEST, DOMAIN_RESPONSE, encodeCanonicalFrame } from "./canonical.ts";
import {
    assertNoForbiddenPeerHeaders,
    normalizePeerRoute,
    type NormalizedPeerRoute,
    type PeerHeaderMap,
    type PeerHttpMethod,
} from "./endpoint.ts";
import {
    parseEd25519PublicKey,
    parsePeerId,
    type PeerId,
    type PeerIdentity,
    peerIdsEqual,
    verifyEd25519Signature,
} from "./identity.ts";
import {
    assertSafeNonNegativeInt,
    type Clock,
    encodeBase64Url,
    isLowerHex64,
    MAX_LINK_ID_LENGTH,
    MAX_NONCE_LENGTH,
    MAX_REQUEST_BODY_BYTES,
    MAX_RESPONSE_BYTES,
    MIN_LINK_ID_LENGTH,
    MIN_NONCE_LENGTH,
    PEER_NONCE_BYTES,
    PEER_PROTOCOL_VERSION,
    PeerProtocolError,
    REPLAY_CACHE_MAX_ENTRIES,
    SIGNATURE_WINDOW_MS,
    SYSTEM_CLOCK,
} from "./limits.ts";

/** Caller role carried in the signed request envelope (§C, rule 36). */
export type PeerCallerRole = "person" | "agent";

export const PEER_REQUEST_HEADER = {
    version: "x-peer-version",
    callerId: "x-peer-id",
    targetId: "x-peer-target",
    linkId: "x-peer-link",
    role: "x-peer-as",
    timestamp: "x-peer-ts",
    nonce: "x-peer-nonce",
    bodySha256: "x-peer-body-sha256",
    signature: "x-peer-sig",
} as const;

export const PEER_RESPONSE_HEADER = {
    version: "x-peer-version",
    responderId: "x-peer-id",
    callerId: "x-peer-caller",
    linkId: "x-peer-link",
    requestNonce: "x-peer-req-nonce",
    timestamp: "x-peer-ts",
    bodySha256: "x-peer-body-sha256",
    signature: "x-peer-sig",
} as const;

const LINK_ID_RE = new RegExp(`^[A-Za-z0-9_-]{${MIN_LINK_ID_LENGTH},${MAX_LINK_ID_LENGTH}}$`);
const NONCE_RE = new RegExp(`^[A-Za-z0-9_-]{${MIN_NONCE_LENGTH},${MAX_NONCE_LENGTH}}$`);
const DECIMAL_INT_RE = /^(?:0|[1-9][0-9]{0,15})$/;

export function validateLinkId(value: unknown, label = "Link id"): string {
    if (typeof value !== "string" || !LINK_ID_RE.test(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be ${MIN_LINK_ID_LENGTH} to ${MAX_LINK_ID_LENGTH} URL-safe characters.`,
        );
    }

    return value;
}

export function validateNonce(value: unknown, label = "Nonce"): string {
    if (typeof value !== "string" || !NONCE_RE.test(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be ${MIN_NONCE_LENGTH} to ${MAX_NONCE_LENGTH} URL-safe characters.`,
        );
    }

    return value;
}

export function generatePeerNonce(): string {
    return encodeBase64Url(randomBytes(PEER_NONCE_BYTES));
}

function sha256Bytes(raw: Uint8Array): Buffer {
    return createHash("sha256").update(raw).digest();
}

function constantTimeStringsEqual(a: string, b: string): boolean {
    const aBuf = Buffer.from(a, "utf8");
    const bBuf = Buffer.from(b, "utf8");

    return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

/** Normalize an incoming header map to single-valued lowercase keys; fail closed on duplicates. */
function normalizeSingleHeaders(headers: PeerHeaderMap): Map<string, string> {
    assertNoForbiddenPeerHeaders(headers);

    const out = new Map<string, string>();

    for (const [rawKey, rawValue] of Object.entries(headers)) {
        if (rawValue === undefined) {
            continue;
        }

        const key = rawKey.toLowerCase();

        if (out.has(key) || Array.isArray(rawValue) || typeof rawValue !== "string") {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                `Invalid or duplicate header: ${key}.`,
            );
        }

        out.set(key, rawValue);
    }

    return out;
}

function requireHeader(headers: Map<string, string>, name: string): string {
    const value = headers.get(name);

    if (value === undefined || value.length === 0) {
        throw new PeerProtocolError("INVALID_INPUT", 401, `Missing required header: ${name}.`);
    }

    return value;
}

function parseTimestampHeader(raw: string): number {
    if (!DECIMAL_INT_RE.test(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid timestamp header.");
    }

    return assertSafeNonNegativeInt(Number(raw), "Timestamp");
}

function validateWindowMs(windowMs: number): number {
    const valid = assertSafeNonNegativeInt(windowMs, "windowMs", SIGNATURE_WINDOW_MS);

    if (valid < 1) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `windowMs must be between 1 and ${SIGNATURE_WINDOW_MS}.`,
        );
    }

    return valid;
}

function buildRequestFrame(
    callerPeerId: PeerId,
    targetPeerId: PeerId,
    linkId: string,
    role: PeerCallerRole,
    route: NormalizedPeerRoute,
    bodyDigest: Uint8Array,
    timestampMs: number,
    nonce: string,
): Buffer {
    return encodeCanonicalFrame(DOMAIN_REQUEST, [
        PEER_PROTOCOL_VERSION,
        callerPeerId,
        targetPeerId,
        linkId,
        role,
        route.method,
        route.path,
        route.query,
        bodyDigest,
        timestampMs,
        nonce,
    ]);
}

function buildResponseFrame(
    responderPeerId: PeerId,
    callerPeerId: PeerId,
    linkId: string,
    requestNonce: string,
    route: NormalizedPeerRoute,
    status: number,
    bodyDigest: Uint8Array,
    timestampMs: number,
): Buffer {
    return encodeCanonicalFrame(DOMAIN_RESPONSE, [
        PEER_PROTOCOL_VERSION,
        responderPeerId,
        callerPeerId,
        linkId,
        requestNonce,
        route.method,
        route.path,
        status,
        bodyDigest,
        timestampMs,
    ]);
}

/**
 * Replay protection store contract used by `verifyPeerRequest`.
 *
 * `windowMs` governs BOTH clock-skew acceptance and nonce retention so they can never diverge.
 * `effectiveNow()` is monotonic (`max(wallClock, highWaterMark)`) to defeat wall-clock rollback.
 * For restart safety (rule 36), Slice 2 must implement this over durable storage committed before
 * route dispatch.
 */
export interface PeerReplayStore {
    readonly windowMs: number;
    effectiveNow(): number;
    has(key: string): boolean;
    accept(key: string, expiresAtMs: number): void;
}

export interface ReplayCacheOptions {
    readonly clock?: Clock;
    readonly windowMs?: number;
    readonly maxEntries?: number;
}

/**
 * Bounded, monotonic in-memory `PeerReplayStore` for offline unit tests (volatile; not durable
 * across server restarts).
 */
export class ReplayCache implements PeerReplayStore {
    readonly #clock: Clock;
    readonly #windowMs: number;
    readonly #maxEntries: number;
    readonly #entries = new Map<string, number>();
    #maxObservedNowMs = 0;

    constructor(options: ReplayCacheOptions = {}) {
        this.#clock = options.clock ?? SYSTEM_CLOCK;
        this.#windowMs = validateWindowMs(options.windowMs ?? SIGNATURE_WINDOW_MS);
        this.#maxEntries = assertSafeNonNegativeInt(
            options.maxEntries ?? REPLAY_CACHE_MAX_ENTRIES,
            "maxEntries",
        );

        if (this.#maxEntries < 1) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Replay cache maxEntries must be >= 1.",
            );
        }
    }

    get windowMs(): number {
        return this.#windowMs;
    }

    get maxEntries(): number {
        return this.#maxEntries;
    }

    /** Monotonic current timestamp; never decreases if the underlying wall clock rolls back. */
    effectiveNow(): number {
        const now = assertSafeNonNegativeInt(this.#clock.now(), "Timestamp");

        if (now > this.#maxObservedNowMs) {
            this.#maxObservedNowMs = now;
        }

        return this.#maxObservedNowMs;
    }

    /** Pure check: true if `key` is currently cached and unexpired relative to `effectiveNow()`. */
    has(key: string): boolean {
        const expiresAt = this.#entries.get(key);

        return expiresAt !== undefined && expiresAt >= this.effectiveNow();
    }

    /**
     * Atomically record a verified nonce until `max(expiresAtMs, now + windowMs)`.
     * Throws `REPLAY` on duplicate or `REPLAY_CACHE_FULL` if at capacity after pruning.
     */
    accept(key: string, expiresAtMs: number): void {
        const now = this.effectiveNow();

        this.prune(now);

        if (this.#entries.has(key)) {
            throw new PeerProtocolError("REPLAY", 401, "Replayed peer request nonce.");
        }

        if (this.#entries.size >= this.#maxEntries) {
            throw new PeerProtocolError(
                "REPLAY_CACHE_FULL",
                503,
                "Peer replay cache is at capacity.",
            );
        }

        const safeExpiry = assertSafeNonNegativeInt(expiresAtMs, "expiresAtMs");

        this.#entries.set(key, Math.max(safeExpiry, now + this.#windowMs));
    }

    /** Remove entries strictly older than `nowMs` and return the number of live entries remaining. */
    prune(nowMs = this.effectiveNow()): number {
        for (const [key, expiresAt] of this.#entries) {
            if (expiresAt < nowMs) {
                this.#entries.delete(key);
            }
        }

        return this.#entries.size;
    }

    size(): number {
        return this.prune();
    }

    clear(): void {
        this.#entries.clear();
    }
}

export interface SignPeerRequestInput {
    readonly identity: PeerIdentity;
    readonly targetPeerId: PeerId;
    readonly linkId: string;
    readonly role: PeerCallerRole;
    readonly method: PeerHttpMethod;
    readonly path: string;
    readonly query?: string;
    readonly rawBody?: Uint8Array;
    readonly clock?: Clock;
    readonly nonce?: string;
    readonly maxBodyBytes?: number;
}

export interface SignedPeerRequest {
    readonly headers: Readonly<Record<string, string>>;
    readonly route: NormalizedPeerRoute;
    readonly callerPeerId: PeerId;
    readonly targetPeerId: PeerId;
    readonly linkId: string;
    readonly role: PeerCallerRole;
    readonly timestampMs: number;
    readonly nonce: string;
    readonly bodySha256Hex: string;
}

/** Sign an outbound peer request over its canonical typed length-prefixed frame. */
export function signPeerRequest(input: SignPeerRequestInput): SignedPeerRequest {
    const targetPeerId = parsePeerId(input.targetPeerId, "Target peer id");
    const linkId = validateLinkId(input.linkId);

    if (input.role !== "person" && input.role !== "agent") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Caller role must be 'person' or 'agent'.",
        );
    }

    const route = normalizePeerRoute(input.method, input.path, input.query ?? "");
    const rawBody = input.rawBody ?? new Uint8Array(0);
    const maxBodyBytes = input.maxBodyBytes ?? MAX_REQUEST_BODY_BYTES;

    if (!(rawBody instanceof Uint8Array)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Request body must be raw bytes.");
    }

    if (rawBody.byteLength > maxBodyBytes) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Request body exceeds the ${maxBodyBytes}-byte limit.`,
        );
    }

    const timestampMs = assertSafeNonNegativeInt((input.clock ?? SYSTEM_CLOCK).now(), "Timestamp");
    const nonce = input.nonce === undefined ? generatePeerNonce() : validateNonce(input.nonce);
    const bodyDigest = sha256Bytes(rawBody);
    const bodySha256Hex = bodyDigest.toString("hex");
    const frame = buildRequestFrame(
        input.identity.id,
        targetPeerId,
        linkId,
        input.role,
        route,
        bodyDigest,
        timestampMs,
        nonce,
    );
    const headers: Record<string, string> = {
        [PEER_REQUEST_HEADER.version]: String(PEER_PROTOCOL_VERSION),
        [PEER_REQUEST_HEADER.callerId]: input.identity.id,
        [PEER_REQUEST_HEADER.targetId]: targetPeerId,
        [PEER_REQUEST_HEADER.linkId]: linkId,
        [PEER_REQUEST_HEADER.role]: input.role,
        [PEER_REQUEST_HEADER.timestamp]: String(timestampMs),
        [PEER_REQUEST_HEADER.nonce]: nonce,
        [PEER_REQUEST_HEADER.bodySha256]: bodySha256Hex,
        [PEER_REQUEST_HEADER.signature]: input.identity.sign(frame),
    };

    return {
        headers,
        route,
        callerPeerId: input.identity.id,
        targetPeerId,
        linkId,
        role: input.role,
        timestampMs,
        nonce,
        bodySha256Hex,
    };
}

export interface PinnedLinkKey {
    readonly callerPeerId: PeerId;
    readonly callerPublicKey: string;
    /** Must be explicitly `true` to permit agent calls on this link (`false` or `undefined` fails closed). */
    readonly allowAgents?: boolean;
}

export interface VerifyPeerRequestInput {
    readonly method: unknown;
    readonly path: unknown;
    readonly query?: unknown;
    readonly headers: PeerHeaderMap;
    readonly rawBody: Uint8Array;
    readonly expectedTargetPeerId: PeerId;
    readonly resolveLink: (linkId: string) => PinnedLinkKey | undefined;
    readonly replayCache: PeerReplayStore;
    readonly maxBodyBytes?: number;
    /** P1 is human-only; defaults to `false` so agent calls fail closed unless explicitly enabled. */
    readonly allowAgentRole?: boolean;
}

export interface VerifiedPeerRequest {
    readonly linkId: string;
    readonly callerPeerId: PeerId;
    readonly targetPeerId: PeerId;
    readonly role: PeerCallerRole;
    readonly route: NormalizedPeerRoute;
    readonly timestampMs: number;
    readonly nonce: string;
    readonly bodySha256Hex: string;
    readonly rawBody: Uint8Array;
}

/**
 * Verify an inbound signed peer request against a pinned link key and replay store BEFORE
 * parsing the body (§C, rule 36).
 *
 * Uses `replayCache.windowMs` and `replayCache.effectiveNow()` as the single source of truth so
 * acceptance windows never exceed nonce retention. A missing `x-peer-as` header defaults to
 * `"agent"` (fail safe), breaking the signature if stripped from a `"person"` request.
 */
export function verifyPeerRequest(input: VerifyPeerRequestInput): VerifiedPeerRequest {
    const expectedTargetPeerId = parsePeerId(input.expectedTargetPeerId, "Expected target peer id");
    const windowMs = validateWindowMs(input.replayCache.windowMs);
    const headers = normalizeSingleHeaders(input.headers);

    if (!(input.rawBody instanceof Uint8Array)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Request body must be raw bytes.");
    }

    const maxBodyBytes = input.maxBodyBytes ?? MAX_REQUEST_BODY_BYTES;

    if (input.rawBody.byteLength > maxBodyBytes) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Request body exceeds the ${maxBodyBytes}-byte limit.`,
        );
    }

    const route = normalizePeerRoute(input.method, input.path, input.query ?? "");

    if (requireHeader(headers, PEER_REQUEST_HEADER.version) !== String(PEER_PROTOCOL_VERSION)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Unsupported peer protocol version.");
    }

    const callerPeerId = parsePeerId(
        requireHeader(headers, PEER_REQUEST_HEADER.callerId),
        "Caller peer id",
    );
    const targetPeerId = parsePeerId(
        requireHeader(headers, PEER_REQUEST_HEADER.targetId),
        "Target peer id",
    );
    const linkId = validateLinkId(requireHeader(headers, PEER_REQUEST_HEADER.linkId));
    const rawRole = headers.get(PEER_REQUEST_HEADER.role);
    let role: PeerCallerRole;

    if (rawRole === undefined) {
        // §C: B treats a call without `as` as an agent's call (fail safe).
        role = "agent";
    } else if (rawRole === "person" || rawRole === "agent") {
        role = rawRole;
    } else {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid caller role header.");
    }

    const timestampMs = parseTimestampHeader(requireHeader(headers, PEER_REQUEST_HEADER.timestamp));
    const nonce = validateNonce(requireHeader(headers, PEER_REQUEST_HEADER.nonce));
    const claimedSha256Hex = requireHeader(headers, PEER_REQUEST_HEADER.bodySha256);

    if (!isLowerHex64(claimedSha256Hex)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid body SHA-256 header.");
    }

    const signature = requireHeader(headers, PEER_REQUEST_HEADER.signature);

    if (!peerIdsEqual(targetPeerId, expectedTargetPeerId)) {
        throw new PeerProtocolError("PEER_ID_MISMATCH", 401, "Target peer id does not match.");
    }

    const nowMs = input.replayCache.effectiveNow();

    if (Math.abs(nowMs - timestampMs) > windowMs) {
        throw new PeerProtocolError(
            "CLOCK_SKEW",
            401,
            `Timestamp is outside the ${windowMs}ms acceptance window.`,
        );
    }

    const actualDigest = sha256Bytes(input.rawBody);

    if (!timingSafeEqual(actualDigest, Buffer.from(claimedSha256Hex, "hex"))) {
        throw new PeerProtocolError(
            "BODY_DIGEST_MISMATCH",
            401,
            "Request body digest does not match header.",
        );
    }

    const pinned = input.resolveLink(linkId);

    if (pinned === undefined) {
        throw new PeerProtocolError("INVALID_SIGNATURE", 401, "Unknown or revoked peer link.");
    }

    if (!peerIdsEqual(callerPeerId, pinned.callerPeerId)) {
        throw new PeerProtocolError(
            "PEER_ID_MISMATCH",
            401,
            "Caller peer id does not match the pinned link.",
        );
    }

    const replayKey = `${callerPeerId}:${linkId}:${nonce}`;

    if (input.replayCache.has(replayKey)) {
        throw new PeerProtocolError("REPLAY", 401, "Replayed peer request nonce.");
    }

    const frame = buildRequestFrame(
        callerPeerId,
        targetPeerId,
        linkId,
        role,
        route,
        actualDigest,
        timestampMs,
        nonce,
    );

    if (!verifyEd25519Signature(pinned.callerPublicKey, frame, signature)) {
        throw new PeerProtocolError("INVALID_SIGNATURE", 401, "Peer request signature is invalid.");
    }

    // Record nonce only after Ed25519 verification succeeds; retain through full validity window.
    input.replayCache.accept(replayKey, Math.max(nowMs, timestampMs) + windowMs);

    if (role === "agent" && (input.allowAgentRole !== true || pinned.allowAgents !== true)) {
        throw new PeerProtocolError(
            "ROLE_FORBIDDEN",
            403,
            "Agent peer calls are not enabled on this link.",
        );
    }

    return {
        linkId,
        callerPeerId,
        targetPeerId,
        role,
        route,
        timestampMs,
        nonce,
        bodySha256Hex: claimedSha256Hex,
        rawBody: input.rawBody,
    };
}

export interface SignPeerResponseInput {
    readonly identity: PeerIdentity;
    readonly callerPeerId: PeerId;
    readonly linkId: string;
    readonly requestNonce: string;
    readonly method: PeerHttpMethod;
    readonly path: string;
    readonly status: number;
    readonly rawBody?: Uint8Array;
    readonly clock?: Clock;
    readonly maxBodyBytes?: number;
}

export interface SignedPeerResponse {
    readonly headers: Readonly<Record<string, string>>;
    readonly responderPeerId: PeerId;
    readonly callerPeerId: PeerId;
    readonly linkId: string;
    readonly requestNonce: string;
    readonly status: number;
    readonly timestampMs: number;
    readonly bodySha256Hex: string;
}

/** Sign an outbound peer response bound to the caller's request nonce, status, and body digest (§C, OPEN-4). */
export function signPeerResponse(input: SignPeerResponseInput): SignedPeerResponse {
    const callerPeerId = parsePeerId(input.callerPeerId, "Caller peer id");
    const linkId = validateLinkId(input.linkId);
    const requestNonce = validateNonce(input.requestNonce, "Request nonce");
    const route = normalizePeerRoute(input.method, input.path, "");

    if (!Number.isInteger(input.status) || input.status < 100 || input.status > 599) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Response status must be 100..599.");
    }

    const rawBody = input.rawBody ?? new Uint8Array(0);
    const maxBodyBytes = input.maxBodyBytes ?? MAX_RESPONSE_BYTES;

    if (!(rawBody instanceof Uint8Array)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Response body must be raw bytes.");
    }

    if (rawBody.byteLength > maxBodyBytes) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Response body exceeds the ${maxBodyBytes}-byte limit.`,
        );
    }

    const timestampMs = assertSafeNonNegativeInt((input.clock ?? SYSTEM_CLOCK).now(), "Timestamp");
    const bodyDigest = sha256Bytes(rawBody);
    const bodySha256Hex = bodyDigest.toString("hex");
    const frame = buildResponseFrame(
        input.identity.id,
        callerPeerId,
        linkId,
        requestNonce,
        route,
        input.status,
        bodyDigest,
        timestampMs,
    );
    const headers: Record<string, string> = {
        [PEER_RESPONSE_HEADER.version]: String(PEER_PROTOCOL_VERSION),
        [PEER_RESPONSE_HEADER.responderId]: input.identity.id,
        [PEER_RESPONSE_HEADER.callerId]: callerPeerId,
        [PEER_RESPONSE_HEADER.linkId]: linkId,
        [PEER_RESPONSE_HEADER.requestNonce]: requestNonce,
        [PEER_RESPONSE_HEADER.timestamp]: String(timestampMs),
        [PEER_RESPONSE_HEADER.bodySha256]: bodySha256Hex,
        [PEER_RESPONSE_HEADER.signature]: input.identity.sign(frame),
    };

    return {
        headers,
        responderPeerId: input.identity.id,
        callerPeerId,
        linkId,
        requestNonce,
        status: input.status,
        timestampMs,
        bodySha256Hex,
    };
}

export interface VerifyPeerResponseInput {
    readonly expectedResponderPeerId: PeerId;
    readonly expectedResponderPublicKey: string;
    readonly expectedCallerPeerId: PeerId;
    readonly expectedLinkId: string;
    readonly expectedRequestNonce: string;
    readonly method: PeerHttpMethod;
    readonly path: string;
    readonly status: number;
    readonly headers: PeerHeaderMap;
    readonly rawBody: Uint8Array;
    readonly clock?: Clock;
    readonly maxBodyBytes?: number;
}

export interface VerifiedPeerResponse {
    readonly responderPeerId: PeerId;
    readonly callerPeerId: PeerId;
    readonly linkId: string;
    readonly requestNonce: string;
    readonly status: number;
    readonly timestampMs: number;
    readonly bodySha256Hex: string;
    readonly rawBody: Uint8Array;
}

/**
 * Verify an inbound signed peer response against the pinned peer key and the originating request
 * BEFORE parsing the response body (§C OPEN-4, rules 36 and 43).
 */
export function verifyPeerResponse(input: VerifyPeerResponseInput): VerifiedPeerResponse {
    const expectedResponderPeerId = parsePeerId(
        input.expectedResponderPeerId,
        "Expected responder peer id",
    );
    const { encoded: pinnedPublicKey } = parseEd25519PublicKey(input.expectedResponderPublicKey);
    const expectedCallerPeerId = parsePeerId(input.expectedCallerPeerId, "Expected caller peer id");
    const expectedLinkId = validateLinkId(input.expectedLinkId);
    const expectedRequestNonce = validateNonce(
        input.expectedRequestNonce,
        "Expected request nonce",
    );
    const route = normalizePeerRoute(input.method, input.path, "");

    if (!Number.isInteger(input.status) || input.status < 100 || input.status > 599) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Response status must be 100..599.");
    }

    const headers = normalizeSingleHeaders(input.headers);

    if (!(input.rawBody instanceof Uint8Array)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Response body must be raw bytes.");
    }

    const maxBodyBytes = input.maxBodyBytes ?? MAX_RESPONSE_BYTES;

    if (input.rawBody.byteLength > maxBodyBytes) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Response body exceeds the ${maxBodyBytes}-byte limit.`,
        );
    }

    if (requireHeader(headers, PEER_RESPONSE_HEADER.version) !== String(PEER_PROTOCOL_VERSION)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Unsupported peer protocol version.");
    }

    const responderPeerId = parsePeerId(
        requireHeader(headers, PEER_RESPONSE_HEADER.responderId),
        "Responder peer id",
    );
    const callerPeerId = parsePeerId(
        requireHeader(headers, PEER_RESPONSE_HEADER.callerId),
        "Caller peer id",
    );
    const linkId = validateLinkId(requireHeader(headers, PEER_RESPONSE_HEADER.linkId));
    const requestNonce = validateNonce(
        requireHeader(headers, PEER_RESPONSE_HEADER.requestNonce),
        "Response request nonce",
    );
    const timestampMs = parseTimestampHeader(
        requireHeader(headers, PEER_RESPONSE_HEADER.timestamp),
    );
    const claimedSha256Hex = requireHeader(headers, PEER_RESPONSE_HEADER.bodySha256);

    if (!isLowerHex64(claimedSha256Hex)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid response body SHA-256 header.");
    }

    const signature = requireHeader(headers, PEER_RESPONSE_HEADER.signature);

    if (
        !peerIdsEqual(responderPeerId, expectedResponderPeerId) ||
        !peerIdsEqual(callerPeerId, expectedCallerPeerId) ||
        !constantTimeStringsEqual(linkId, expectedLinkId) ||
        !constantTimeStringsEqual(requestNonce, expectedRequestNonce)
    ) {
        throw new PeerProtocolError(
            "RESPONSE_MISMATCH",
            401,
            "Peer response does not match the originating request.",
        );
    }

    const nowMs = assertSafeNonNegativeInt((input.clock ?? SYSTEM_CLOCK).now(), "Timestamp");

    if (Math.abs(nowMs - timestampMs) > SIGNATURE_WINDOW_MS) {
        throw new PeerProtocolError(
            "CLOCK_SKEW",
            401,
            `Response timestamp is outside the ${SIGNATURE_WINDOW_MS}ms acceptance window.`,
        );
    }

    const actualDigest = sha256Bytes(input.rawBody);

    if (!timingSafeEqual(actualDigest, Buffer.from(claimedSha256Hex, "hex"))) {
        throw new PeerProtocolError(
            "BODY_DIGEST_MISMATCH",
            401,
            "Response body digest does not match header.",
        );
    }

    const frame = buildResponseFrame(
        responderPeerId,
        callerPeerId,
        linkId,
        requestNonce,
        route,
        input.status,
        actualDigest,
        timestampMs,
    );

    if (!verifyEd25519Signature(pinnedPublicKey, frame, signature)) {
        throw new PeerProtocolError(
            "INVALID_SIGNATURE",
            401,
            "Peer response signature is invalid.",
        );
    }

    return {
        responderPeerId,
        callerPeerId,
        linkId,
        requestNonce,
        status: input.status,
        timestampMs,
        bodySha256Hex: claimedSha256Hex,
        rawBody: input.rawBody,
    };
}
