/**
 * Human-only two-Pi-Pocket pairing state machine (§C, rules 34 and 35).
 *
 * Security invariants enforced here:
 * - One-time secret (>=128 bits, generated at 256 bits) is kept in volatile memory only, never
 *   persisted or logged, and zeroed on use, expiry, 5th failed proof, revocation, or restart reset.
 * - A must locally pin B's descriptor (unforgeable runtime proof + offer fingerprint check) before
 *   producing any HMAC proof.
 * - Both sides prove the secret via domain-separated HMAC-SHA256 without sending the secret, and
 *   sign the pairing request and reply (including the granted ceiling) with their Ed25519 keys.
 * - Redeeming an offer enters `pending_owner_confirmation`; the link does not activate until B's
 *   owner explicitly confirms the redeeming peer's identity and fingerprint.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
    DOMAIN_PAIR_HMAC_A,
    DOMAIN_PAIR_HMAC_B,
    DOMAIN_PAIR_SIG_A,
    DOMAIN_PAIR_SIG_B,
    encodeCanonicalFrame,
} from "./canonical.ts";
import {
    assertPinnedDescriptor,
    type PeerCeiling,
    type PinnedPeerDescriptor,
    validatePeerCeiling,
} from "./descriptor.ts";
import {
    assertNarrowedFolderBindings,
    pruneWorktreeRepoRootsToCeiling,
    validateStoredFolderBindings,
    validateStoredWorktreeRepoRoots,
} from "./fence.ts";
import {
    assertNoForbiddenPeerHeaders,
    type NormalizedPeerEndpoint,
    normalizePeerEndpoint,
    type NormalizePeerEndpointOptions,
    type PeerEndpointTransport,
    type PeerHeaderMap,
} from "./endpoint.ts";
import {
    fingerprintsEqual,
    parseFingerprint,
    type PeerFingerprint,
    type PeerId,
    type PeerIdentity,
    peerIdsEqual,
    verifyEd25519Signature,
    verifySelfCertifyingPublicIdentity,
} from "./identity.ts";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
    type Clock,
    decodeBase64Url,
    encodeBase64Url,
    HMAC_SHA256_BYTES,
    IDLE_LINK_EXPIRY_MS,
    isLowerHex32,
    isPlainRecord,
    MAX_PAIR_REQUEST_BYTES,
    MAX_PAIR_RESPONSE_BYTES,
    MAX_PAIRING_STRING_LENGTH,
    PAIRING_CONFIRM_TTL_MS,
    PAIRING_DEFAULT_TTL_MS,
    PAIRING_MAX_ACTIVE_OFFERS,
    PAIRING_MAX_FAILURES,
    PAIRING_MAX_PENDING_CONFIRMATIONS,
    PAIRING_MAX_REJECTED_CONFIRMATIONS,
    PAIRING_MAX_SECRET_BYTES,
    PAIRING_MAX_TTL_MS,
    PAIRING_MIN_SECRET_BYTES,
    PAIRING_OFFER_ID_BYTES,
    PAIRING_SECRET_BYTES,
    PAIRING_STRING_PREFIX,
    parseBoundedJson,
    PEER_LINK_ID_BYTES,
    PEER_PROTOCOL_VERSION,
    PeerProtocolError,
    SIGNATURE_WINDOW_MS,
    SYSTEM_CLOCK,
    validatePeerDisplayName,
} from "./limits.ts";
import { generatePeerNonce, validateNonce } from "./wire.ts";

const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");

const PAIRING_STRING_KEYS = new Set(["v", "u", "fp", "o", "s", "t"]);
const PAIR_REQUEST_KEYS = new Set([
    "protocolVersion",
    "offerId",
    "callerPeerId",
    "callerPublicKey",
    "targetPeerId",
    "targetPublicKey",
    "callerName",
    "nonceA",
    "timestampMs",
    "hmacA",
    "sigA",
]);
const PAIR_RESPONSE_KEYS = new Set([
    "protocolVersion",
    "offerId",
    "linkId",
    "targetPeerId",
    "targetPublicKey",
    "callerPeerId",
    "callerPublicKey",
    "targetName",
    "nonceA",
    "nonceB",
    "timestampMs",
    "ceiling",
    "hmacB",
    "sigB",
]);

/** Module-private secret store so parsed pairing strings never expose secret bytes on properties or logs. */
const PAIRING_SECRETS = new WeakMap<ParsedPairingString, Buffer>();

function canonicalSpend(maxSpendUsd: number | null): string | null {
    return maxSpendUsd === null ? null : String(Math.round(maxSpendUsd * 1_000_000));
}

function computeHmac(secret: Uint8Array, frame: Uint8Array): Buffer {
    return createHmac("sha256", secret).update(frame).digest();
}

function pairHmacAFrame(
    offerId: string,
    callerId: PeerId,
    callerPub: string,
    targetId: PeerId,
    targetPub: string,
    nonceA: string,
    timestampMs: number,
): Buffer {
    return encodeCanonicalFrame(DOMAIN_PAIR_HMAC_A, [
        PEER_PROTOCOL_VERSION,
        offerId,
        callerId,
        callerPub,
        targetId,
        targetPub,
        nonceA,
        timestampMs,
    ]);
}

function pairSigAFrame(
    offerId: string,
    callerId: PeerId,
    callerPub: string,
    targetId: PeerId,
    targetPub: string,
    callerName: string,
    nonceA: string,
    timestampMs: number,
    hmacA: Uint8Array,
): Buffer {
    return encodeCanonicalFrame(DOMAIN_PAIR_SIG_A, [
        PEER_PROTOCOL_VERSION,
        offerId,
        callerId,
        callerPub,
        targetId,
        targetPub,
        callerName,
        nonceA,
        timestampMs,
        hmacA,
    ]);
}

function pairHmacBFrame(
    offerId: string,
    linkId: string,
    targetId: PeerId,
    targetPub: string,
    callerId: PeerId,
    callerPub: string,
    nonceA: string,
    nonceB: string,
    timestampMs: number,
): Buffer {
    return encodeCanonicalFrame(DOMAIN_PAIR_HMAC_B, [
        PEER_PROTOCOL_VERSION,
        offerId,
        linkId,
        targetId,
        targetPub,
        callerId,
        callerPub,
        nonceA,
        nonceB,
        timestampMs,
    ]);
}

function pairSigBFrame(
    offerId: string,
    linkId: string,
    targetId: PeerId,
    targetPub: string,
    callerId: PeerId,
    callerPub: string,
    targetName: string,
    nonceA: string,
    nonceB: string,
    timestampMs: number,
    hmacB: Uint8Array,
    ceiling: PeerCeiling,
): Buffer {
    return encodeCanonicalFrame(DOMAIN_PAIR_SIG_B, [
        PEER_PROTOCOL_VERSION,
        offerId,
        linkId,
        targetId,
        targetPub,
        callerId,
        callerPub,
        targetName,
        nonceA,
        nonceB,
        timestampMs,
        hmacB,
        ceiling.scopes,
        ceiling.reach,
        ceiling.folders,
        ceiling.models,
        canonicalSpend(ceiling.maxSpendUsd),
        ceiling.maxRunningSessions,
        ceiling.maxStartsPerHour,
        ceiling.maxMessagesPerHour,
        ceiling.allowAgents,
        ...(ceiling.allowWorktree === true ? [true] : []),
        ...(ceiling.allowTransfer === true ? ["allowTransfer", true] : []),
        ...(ceiling.sandboxOnly === true ? ["sandboxOnly", true] : []),
    ]);
}

/** Parsed, validated pairing string whose proof secret is opaque and redacted from serialization. */
export class ParsedPairingString {
    readonly endpoint: NormalizedPeerEndpoint;
    readonly fingerprint: PeerFingerprint;
    readonly offerId: string;
    readonly transportMode: PeerEndpointTransport;

    constructor(
        endpoint: NormalizedPeerEndpoint,
        fingerprint: PeerFingerprint,
        offerId: string,
        secret: Buffer,
        transportMode: PeerEndpointTransport = "https",
    ) {
        this.endpoint = endpoint;
        this.fingerprint = fingerprint;
        this.offerId = offerId;
        this.transportMode = transportMode;
        PAIRING_SECRETS.set(this, Buffer.from(secret));
        Object.freeze(this);
    }

    /** Zero and discard the in-memory secret when the pairing string is no longer needed. */
    dispose(): void {
        const secret = PAIRING_SECRETS.get(this);

        if (secret !== undefined) {
            secret.fill(0);
            PAIRING_SECRETS.delete(this);
        }
    }

    toJSON(): {
        readonly endpoint: string;
        readonly fingerprint: PeerFingerprint;
        readonly offerId: string;
        readonly transportMode: PeerEndpointTransport;
    } {
        return {
            endpoint: this.endpoint.url,
            fingerprint: this.fingerprint,
            offerId: this.offerId,
            transportMode: this.transportMode,
        };
    }

    [INSPECT_CUSTOM](): ReturnType<ParsedPairingString["toJSON"]> {
        return this.toJSON();
    }
}

/** Parse and validate a copy-pasted one-time pairing string (`pocket-pair-v1:<base64url>`). */
export function parsePairingString(
    input: unknown,
    endpointOptions: NormalizePeerEndpointOptions = {},
): ParsedPairingString {
    if (typeof input !== "string") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Pairing string must be text.");
    }

    const trimmed = input.trim();

    if (trimmed.length === 0 || trimmed.length > MAX_PAIRING_STRING_LENGTH) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            400,
            `Pairing string must be 1 to ${MAX_PAIRING_STRING_LENGTH} characters.`,
        );
    }

    if (!trimmed.startsWith(PAIRING_STRING_PREFIX)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `Pairing string must start with ${PAIRING_STRING_PREFIX}`,
        );
    }

    const jsonBytes = decodeBase64Url(
        trimmed.slice(PAIRING_STRING_PREFIX.length),
        "Pairing payload",
        {
            minBytes: 16,
            maxBytes: MAX_PAIRING_STRING_LENGTH,
        },
    );
    const parsed = parseBoundedJson(jsonBytes, MAX_PAIRING_STRING_LENGTH, "Pairing payload");

    if (!isPlainRecord(parsed)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Pairing payload must be a JSON object.");
    }

    assertAllowedKeys(parsed, PAIRING_STRING_KEYS, "Pairing payload");

    if (parsed.v !== PEER_PROTOCOL_VERSION) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Unsupported pairing payload version.");
    }

    let transportMode: PeerEndpointTransport = "https";

    if (parsed.t !== undefined) {
        if (parsed.t !== "tailnet-pin") {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Unsupported pairing transport mode.",
            );
        }

        transportMode = "tailnet-pin";
    }

    const endpoint = normalizePeerEndpoint(parsed.u, {
        ...endpointOptions,
        transportMode,
    });
    const fingerprint = parseFingerprint(parsed.fp, "Pairing fingerprint");

    if (!isLowerHex32(parsed.o)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Pairing offer id is invalid.");
    }

    const secret = decodeBase64Url(parsed.s, "Pairing secret", {
        minBytes: PAIRING_MIN_SECRET_BYTES,
        maxBytes: PAIRING_MAX_SECRET_BYTES,
    });

    try {
        return new ParsedPairingString(endpoint, fingerprint, parsed.o, secret, transportMode);
    } finally {
        secret.fill(0);
    }
}

export interface PairRequestPayload {
    readonly protocolVersion: typeof PEER_PROTOCOL_VERSION;
    readonly offerId: string;
    readonly callerPeerId: PeerId;
    readonly callerPublicKey: string;
    readonly targetPeerId: PeerId;
    readonly targetPublicKey: string;
    readonly callerName: string;
    readonly nonceA: string;
    readonly timestampMs: number;
    readonly hmacA: string;
    readonly sigA: string;
}

export interface PairResponsePayload {
    readonly protocolVersion: typeof PEER_PROTOCOL_VERSION;
    readonly offerId: string;
    readonly linkId: string;
    readonly targetPeerId: PeerId;
    readonly targetPublicKey: string;
    readonly callerPeerId: PeerId;
    readonly callerPublicKey: string;
    readonly targetName: string;
    readonly nonceA: string;
    readonly nonceB: string;
    readonly timestampMs: number;
    readonly ceiling: PeerCeiling;
    readonly hmacB: string;
    readonly sigB: string;
}

export interface VerifiedPairingResult {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly publicKey: string;
    readonly fingerprint: PeerFingerprint;
    readonly peerName: string;
    readonly endpoint: NormalizedPeerEndpoint;
    readonly transportMode: PeerEndpointTransport;
    readonly ceiling: PeerCeiling;
    readonly pairedAt: number;
    readonly status: "awaiting_peer_owner_confirmation";
}

/** Opaque client-side state for one in-flight pairing exchange on A; holds secret in private memory. */
export class ClientPairExchange {
    readonly offerId: string;
    readonly callerPeerId: PeerId;
    readonly callerPublicKey: string;
    readonly targetPeerId: PeerId;
    readonly targetPublicKey: string;
    readonly targetFingerprint: PeerFingerprint;
    readonly endpoint: NormalizedPeerEndpoint;
    readonly transportMode: PeerEndpointTransport;
    readonly nonceA: string;
    #secret: Buffer | null;
    #consumed = false;

    constructor(input: {
        readonly offerId: string;
        readonly callerPeerId: PeerId;
        readonly callerPublicKey: string;
        readonly targetPeerId: PeerId;
        readonly targetPublicKey: string;
        readonly targetFingerprint: PeerFingerprint;
        readonly endpoint: NormalizedPeerEndpoint;
        readonly transportMode?: PeerEndpointTransport;
        readonly nonceA: string;
        readonly secret: Buffer;
    }) {
        this.offerId = input.offerId;
        this.callerPeerId = input.callerPeerId;
        this.callerPublicKey = input.callerPublicKey;
        this.targetPeerId = input.targetPeerId;
        this.targetPublicKey = input.targetPublicKey;
        this.targetFingerprint = input.targetFingerprint;
        this.endpoint = input.endpoint;
        this.transportMode = input.transportMode ?? "https";
        this.nonceA = input.nonceA;
        this.#secret = Buffer.from(input.secret);
    }

    get consumed(): boolean {
        return this.#consumed;
    }

    /** Zero and discard the secret immediately. */
    dispose(): void {
        if (this.#secret !== null) {
            this.#secret.fill(0);
            this.#secret = null;
        }

        this.#consumed = true;
    }

    /** Verify B's reciprocal HMAC and Ed25519 signature over the pairing response. One-use. */
    verifyResponse(
        rawBody: Uint8Array,
        options: { readonly headers?: PeerHeaderMap; readonly clock?: Clock } = {},
    ): VerifiedPairingResult {
        if (this.#consumed || this.#secret === null) {
            throw new PeerProtocolError(
                "PAIRING_USED",
                409,
                "This pairing exchange has already been completed or disposed.",
            );
        }

        const secretCopy = Buffer.from(this.#secret);

        this.dispose();

        try {
            if (options.headers !== undefined) {
                assertNoForbiddenPeerHeaders(options.headers);
            }

            const parsed = parseBoundedJson(rawBody, MAX_PAIR_RESPONSE_BYTES, "Pairing response");

            if (!isPlainRecord(parsed)) {
                throw new PeerProtocolError(
                    "INVALID_INPUT",
                    400,
                    "Pairing response must be a JSON object.",
                );
            }

            assertAllowedKeys(parsed, PAIR_RESPONSE_KEYS, "Pairing response");

            if (parsed.protocolVersion !== PEER_PROTOCOL_VERSION) {
                throw new PeerProtocolError(
                    "INVALID_INPUT",
                    400,
                    "Unsupported pairing response version.",
                );
            }

            if (!isLowerHex32(parsed.offerId) || parsed.offerId !== this.offerId) {
                throw new PeerProtocolError(
                    "RESPONSE_MISMATCH",
                    401,
                    "Pairing response offer id does not match.",
                );
            }

            if (!isLowerHex32(parsed.linkId)) {
                throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid pairing link id.");
            }

            const targetIdentity = verifySelfCertifyingPublicIdentity({
                id: parsed.targetPeerId,
                publicKey: parsed.targetPublicKey,
            });
            const callerIdentity = verifySelfCertifyingPublicIdentity({
                id: parsed.callerPeerId,
                publicKey: parsed.callerPublicKey,
            });

            if (
                !peerIdsEqual(targetIdentity.id, this.targetPeerId) ||
                targetIdentity.publicKey !== this.targetPublicKey ||
                !peerIdsEqual(callerIdentity.id, this.callerPeerId) ||
                callerIdentity.publicKey !== this.callerPublicKey
            ) {
                throw new PeerProtocolError(
                    "RESPONSE_MISMATCH",
                    401,
                    "Pairing response identities do not match the pinned exchange.",
                );
            }

            const targetName = validatePeerDisplayName(parsed.targetName, "Peer display name");
            const nonceA = validateNonce(parsed.nonceA, "nonceA");

            if (nonceA !== this.nonceA) {
                throw new PeerProtocolError(
                    "RESPONSE_MISMATCH",
                    401,
                    "Pairing response nonceA does not match.",
                );
            }

            const nonceB = validateNonce(parsed.nonceB, "nonceB");
            const timestampMs = assertSafeNonNegativeInt(parsed.timestampMs, "timestampMs");
            const nowMs = assertSafeNonNegativeInt(
                (options.clock ?? SYSTEM_CLOCK).now(),
                "Timestamp",
            );

            if (Math.abs(nowMs - timestampMs) > SIGNATURE_WINDOW_MS) {
                throw new PeerProtocolError(
                    "CLOCK_SKEW",
                    401,
                    "Pairing response timestamp is outside the acceptance window.",
                );
            }

            const ceiling = validatePeerCeiling(parsed.ceiling);
            const receivedHmacB = decodeBase64Url(parsed.hmacB, "hmacB", {
                exactBytes: HMAC_SHA256_BYTES,
            });
            const expectedHmacB = computeHmac(
                secretCopy,
                pairHmacBFrame(
                    this.offerId,
                    parsed.linkId,
                    targetIdentity.id,
                    targetIdentity.publicKey,
                    callerIdentity.id,
                    callerIdentity.publicKey,
                    nonceA,
                    nonceB,
                    timestampMs,
                ),
            );

            if (!timingSafeEqual(receivedHmacB, expectedHmacB)) {
                throw new PeerProtocolError(
                    "INVALID_HMAC",
                    401,
                    "Peer pairing response HMAC proof is invalid.",
                );
            }

            const sigFrame = pairSigBFrame(
                this.offerId,
                parsed.linkId,
                targetIdentity.id,
                targetIdentity.publicKey,
                callerIdentity.id,
                callerIdentity.publicKey,
                targetName,
                nonceA,
                nonceB,
                timestampMs,
                expectedHmacB,
                ceiling,
            );

            if (!verifyEd25519Signature(this.targetPublicKey, sigFrame, parsed.sigB)) {
                throw new PeerProtocolError(
                    "INVALID_SIGNATURE",
                    401,
                    "Peer pairing response signature is invalid.",
                );
            }

            return Object.freeze({
                linkId: parsed.linkId,
                peerId: targetIdentity.id,
                publicKey: targetIdentity.publicKey,
                fingerprint: targetIdentity.fingerprint,
                peerName: targetName,
                endpoint: this.endpoint,
                transportMode: this.transportMode,
                ceiling,
                pairedAt: nowMs,
                status: "awaiting_peer_owner_confirmation",
            });
        } finally {
            secretCopy.fill(0);
        }
    }

    toJSON(): {
        readonly offerId: string;
        readonly targetPeerId: PeerId;
        readonly targetFingerprint: PeerFingerprint;
        readonly endpoint: string;
        readonly consumed: boolean;
    } {
        return {
            offerId: this.offerId,
            targetPeerId: this.targetPeerId,
            targetFingerprint: this.targetFingerprint,
            endpoint: this.endpoint.url,
            consumed: this.#consumed,
        };
    }

    [INSPECT_CUSTOM](): ReturnType<ClientPairExchange["toJSON"]> {
        return this.toJSON();
    }
}

export interface CreatePairRequestInput {
    readonly identityA: PeerIdentity;
    readonly parsedPairing: ParsedPairingString;
    readonly pinnedDescriptorB: PinnedPeerDescriptor;
    readonly callerName: string;
    readonly clock?: Clock;
    readonly nonceA?: string;
}

/**
 * Build A's signed + HMAC-authenticated pairing request.
 *
 * Requires an unforgeable local pin proof on `pinnedDescriptorB` matching the offer's fingerprint
 * (rule 35). Never includes the pairing secret in the returned payload.
 */
export function createPairRequest(input: CreatePairRequestInput): {
    readonly payload: PairRequestPayload;
    readonly rawBody: Uint8Array;
    readonly exchange: ClientPairExchange;
} {
    const pinnedB = assertPinnedDescriptor(
        input.pinnedDescriptorB,
        input.parsedPairing.fingerprint,
    );

    if (peerIdsEqual(input.identityA.id, pinnedB.peerId)) {
        throw new PeerProtocolError(
            "SELF_PAIRING",
            400,
            "A Pi Pocket server cannot pair with itself.",
        );
    }

    const secret = PAIRING_SECRETS.get(input.parsedPairing);

    if (secret === undefined) {
        throw new PeerProtocolError(
            "PAIRING_USED",
            400,
            "Pairing string secret has already been disposed.",
        );
    }

    const callerName = validatePeerDisplayName(input.callerName, "Caller display name");
    const timestampMs = assertSafeNonNegativeInt((input.clock ?? SYSTEM_CLOCK).now(), "Timestamp");
    const nonceA = input.nonceA === undefined ? generatePeerNonce() : validateNonce(input.nonceA);
    const hmacBytes = computeHmac(
        secret,
        pairHmacAFrame(
            input.parsedPairing.offerId,
            input.identityA.id,
            input.identityA.publicKey,
            pinnedB.peerId,
            pinnedB.publicKey,
            nonceA,
            timestampMs,
        ),
    );
    const sigA = input.identityA.sign(
        pairSigAFrame(
            input.parsedPairing.offerId,
            input.identityA.id,
            input.identityA.publicKey,
            pinnedB.peerId,
            pinnedB.publicKey,
            callerName,
            nonceA,
            timestampMs,
            hmacBytes,
        ),
    );
    const payload: PairRequestPayload = Object.freeze({
        protocolVersion: PEER_PROTOCOL_VERSION,
        offerId: input.parsedPairing.offerId,
        callerPeerId: input.identityA.id,
        callerPublicKey: input.identityA.publicKey,
        targetPeerId: pinnedB.peerId,
        targetPublicKey: pinnedB.publicKey,
        callerName,
        nonceA,
        timestampMs,
        hmacA: encodeBase64Url(hmacBytes),
        sigA,
    });
    const rawBody = Buffer.from(JSON.stringify(payload), "utf8");

    if (rawBody.byteLength > MAX_PAIR_REQUEST_BYTES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Pairing request exceeds ${MAX_PAIR_REQUEST_BYTES} bytes.`,
        );
    }

    const exchange = new ClientPairExchange({
        offerId: input.parsedPairing.offerId,
        callerPeerId: input.identityA.id,
        callerPublicKey: input.identityA.publicKey,
        targetPeerId: pinnedB.peerId,
        targetPublicKey: pinnedB.publicKey,
        targetFingerprint: pinnedB.fingerprint,
        endpoint: input.parsedPairing.endpoint,
        transportMode: input.parsedPairing.transportMode,
        nonceA,
        secret,
    });

    return { payload, rawBody, exchange };
}

export type PairingOfferState = "open" | "used" | "invalidated" | "expired";

/** Non-secret public summary of an in-memory pairing offer on B. */
export interface PairingOfferSummary {
    readonly offerId: string;
    readonly endpoint: string;
    readonly transportMode: PeerEndpointTransport;
    readonly fingerprint: PeerFingerprint;
    readonly ceiling: PeerCeiling;
    /** B-only pinned canonical local folder bindings (never sent in pairing string or wire reply). */
    readonly folderBindings?: Readonly<Record<string, string>>;
    /** B-only pinned canonical local git repository roots eligible for worktree starts (never sent on wire). */
    readonly worktreeRepoRoots?: Readonly<Record<string, string>>;
    readonly createdAt: number;
    readonly expiresAt: number;
    readonly failedAttempts: number;
    readonly state: PairingOfferState;
}

/** Pending B-owner confirmation record created after a valid pairing redemption (§C.4, rule 35). */
export interface PendingPairingConfirmation {
    readonly linkId: string;
    readonly offerId: string;
    readonly callerPeerId: PeerId;
    readonly callerPublicKey: string;
    readonly callerFingerprint: PeerFingerprint;
    readonly callerName: string;
    readonly ceiling: PeerCeiling;
    /** B-only pinned canonical local folder bindings (never sent on wire). */
    readonly folderBindings?: Readonly<Record<string, string>>;
    /** B-only pinned canonical local git repository roots eligible for worktree starts (never sent on wire). */
    readonly worktreeRepoRoots?: Readonly<Record<string, string>>;
    readonly redeemedAt: number;
    readonly expiresAt: number;
    readonly status: "pending_owner_confirmation";
}

/**
 * Volatile, bounded tombstone recorded when B's owner explicitly rejects a pending pairing.
 * Holds only the redeeming peer's public identity (never any pairing secret), expires within the
 * original confirmation TTL (<=15m), is FIFO-capped, and is cleared on restart/disable so only the
 * exact redeeming peer proving its Ed25519 key on `/peer/v1/probe` receives a signed decline.
 */
export interface RejectedPairingConfirmation {
    readonly linkId: string;
    readonly callerPeerId: PeerId;
    readonly callerPublicKey: string;
    readonly rejectedAt: number;
    readonly expiresAt: number;
}

/** Active incoming link produced ONLY after B's owner confirms a pending pairing. */
export interface ConfirmedIncomingLink {
    readonly linkId: string;
    readonly callerPeerId: PeerId;
    readonly callerPublicKey: string;
    readonly callerFingerprint: PeerFingerprint;
    readonly callerName: string;
    readonly ceiling: PeerCeiling;
    /** B-only pinned canonical local folder bindings (never sent on wire). */
    readonly folderBindings?: Readonly<Record<string, string>>;
    /** B-only pinned canonical local git repository roots eligible for worktree starts (never sent on wire). */
    readonly worktreeRepoRoots?: Readonly<Record<string, string>>;
    readonly confirmedAt: number;
    readonly lastUsedAt: number;
    readonly idleExpiresAt: number;
    readonly status: "active";
}

interface InternalOffer {
    readonly offerId: string;
    readonly endpoint: NormalizedPeerEndpoint;
    readonly transportMode: PeerEndpointTransport;
    readonly ceiling: PeerCeiling;
    readonly folderBindings?: Readonly<Record<string, string>>;
    readonly worktreeRepoRoots?: Readonly<Record<string, string>>;
    readonly createdAt: number;
    readonly expiresAt: number;
    secret: Buffer | null;
    failedAttempts: number;
    state: PairingOfferState;
}

export interface PairingAuthorityOptions {
    readonly identity: PeerIdentity;
    readonly displayName: string;
    readonly clock?: Clock;
    readonly maxActiveOffers?: number;
    readonly maxPendingConfirmations?: number;
    readonly confirmTtlMs?: number;
}

export interface CreateOfferInput {
    readonly endpoint: unknown;
    readonly transportMode?: PeerEndpointTransport;
    readonly endpointOptions?: NormalizePeerEndpointOptions;
    readonly ceiling: unknown;
    /** Optional B-only canonical local folder bindings pinned to this offer (never sent on wire). */
    readonly folderBindings?: Readonly<Record<string, string>>;
    /** Optional B-only pinned canonical local git repository roots eligible for worktree starts (never sent on wire). */
    readonly worktreeRepoRoots?: Readonly<Record<string, string>>;
    readonly ttlMs?: number;
}

export type CreatePairingOfferInput = CreateOfferInput;

export interface PairingOfferResult {
    readonly offerId: string;
    readonly pairingString: string;
    readonly expiresAt: number;
    readonly transportMode: PeerEndpointTransport;
    readonly summary: PairingOfferSummary;
}

/**
 * In-memory pairing authority on server B (§C, rule 35).
 *
 * Keeps all one-time pairing secrets and pending owner confirmations strictly in volatile memory.
 * Never persists secrets to disk; enforces short TTL (<=15 min), one-time redemption, 5-strike
 * invalidation, reciprocal signed HMAC, and explicit B-owner confirmation before activation.
 */
export class PairingAuthority {
    readonly #identity: PeerIdentity;
    readonly #displayName: string;
    readonly #clock: Clock;
    readonly #maxActiveOffers: number;
    readonly #maxPendingConfirmations: number;
    readonly #maxRejectedConfirmations: number;
    readonly #confirmTtlMs: number;
    readonly #offers = new Map<string, InternalOffer>();
    readonly #pendingConfirmations = new Map<string, PendingPairingConfirmation>();
    readonly #rejectedConfirmations = new Map<string, RejectedPairingConfirmation>();

    constructor(options: PairingAuthorityOptions) {
        this.#identity = options.identity;
        this.#displayName = validatePeerDisplayName(options.displayName, "Server display name");
        this.#clock = options.clock ?? SYSTEM_CLOCK;
        this.#maxActiveOffers = assertSafeNonNegativeInt(
            options.maxActiveOffers ?? PAIRING_MAX_ACTIVE_OFFERS,
            "maxActiveOffers",
            64,
        );
        this.#maxPendingConfirmations = assertSafeNonNegativeInt(
            options.maxPendingConfirmations ?? PAIRING_MAX_PENDING_CONFIRMATIONS,
            "maxPendingConfirmations",
            64,
        );
        this.#maxRejectedConfirmations = PAIRING_MAX_REJECTED_CONFIRMATIONS;
        this.#confirmTtlMs = assertSafeNonNegativeInt(
            options.confirmTtlMs ?? PAIRING_CONFIRM_TTL_MS,
            "confirmTtlMs",
            PAIRING_MAX_TTL_MS,
        );

        if (this.#maxActiveOffers < 1 || this.#maxPendingConfirmations < 1) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Pairing authority capacities must be at least 1.",
            );
        }
    }

    /** Create a short-lived one-time pairing offer in memory only. */
    createOffer(input: CreateOfferInput): PairingOfferResult {
        const now = assertSafeNonNegativeInt(this.#clock.now(), "Timestamp");

        this.#prune(now);

        let openCount = 0;

        for (const offer of this.#offers.values()) {
            if (offer.state === "open") {
                openCount += 1;
            }
        }

        if (openCount >= this.#maxActiveOffers) {
            throw new PeerProtocolError(
                "PAIRING_CAPACITY",
                429,
                `At most ${this.#maxActiveOffers} active pairing offers may exist at once.`,
            );
        }

        const explicitTransport = input.transportMode;
        const optionTransport = input.endpointOptions?.transportMode;

        if (
            explicitTransport !== undefined &&
            explicitTransport !== "https" &&
            explicitTransport !== "tailnet-pin"
        ) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Unsupported pairing transport mode.",
            );
        }

        if (
            optionTransport !== undefined &&
            optionTransport !== "https" &&
            optionTransport !== "tailnet-pin"
        ) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Unsupported pairing transport mode.",
            );
        }

        if (
            explicitTransport !== undefined &&
            optionTransport !== undefined &&
            explicitTransport !== optionTransport
        ) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Conflicting pairing transport modes.",
            );
        }

        const transportMode: PeerEndpointTransport =
            explicitTransport ?? optionTransport ?? "https";
        const endpoint = normalizePeerEndpoint(input.endpoint, {
            ...input.endpointOptions,
            transportMode,
        });
        const ceiling = validatePeerCeiling(input.ceiling);
        const folderBindings =
            input.folderBindings === undefined
                ? undefined
                : validateStoredFolderBindings(input.folderBindings, ceiling.folders);
        const worktreeRepoRoots =
            input.worktreeRepoRoots === undefined
                ? undefined
                : validateStoredWorktreeRepoRoots(input.worktreeRepoRoots, ceiling, folderBindings);
        const ttlMs = input.ttlMs ?? PAIRING_DEFAULT_TTL_MS;

        if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > PAIRING_MAX_TTL_MS) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                `Pairing TTL must be between 1ms and ${PAIRING_MAX_TTL_MS}ms.`,
            );
        }

        const offerId = randomBytes(PAIRING_OFFER_ID_BYTES).toString("hex");
        const secret = randomBytes(PAIRING_SECRET_BYTES);
        const expiresAt = now + ttlMs;
        const internal: InternalOffer = {
            offerId,
            endpoint,
            transportMode,
            ceiling,
            ...(folderBindings === undefined ? {} : { folderBindings }),
            ...(worktreeRepoRoots === undefined ? {} : { worktreeRepoRoots }),
            createdAt: now,
            expiresAt,
            secret,
            failedAttempts: 0,
            state: "open",
        };

        this.#offers.set(offerId, internal);

        const pairingPayload = JSON.stringify({
            v: PEER_PROTOCOL_VERSION,
            u: endpoint.url,
            fp: this.#identity.fingerprint,
            o: offerId,
            s: encodeBase64Url(secret),
            ...(transportMode === "tailnet-pin" ? { t: "tailnet-pin" } : {}),
        });
        const pairingString = `${PAIRING_STRING_PREFIX}${encodeBase64Url(Buffer.from(pairingPayload, "utf8"))}`;

        return {
            offerId,
            pairingString,
            expiresAt,
            transportMode,
            summary: this.#summarizeOffer(internal),
        };
    }

    /** List non-secret summaries of active open pairing offers. */
    listOpenOffers(): readonly PairingOfferSummary[] {
        this.#prune(this.#clock.now());

        return [...this.#offers.values()]
            .filter((offer) => offer.state === "open")
            .map((offer) => this.#summarizeOffer(offer));
    }

    /** Revoke an open offer and zero its in-memory secret immediately. */
    revokeOffer(offerId: string): boolean {
        const offer = this.#offers.get(offerId);

        if (offer === undefined || offer.state !== "open") {
            return false;
        }

        this.#wipeOfferSecret(offer, "invalidated");

        return true;
    }

    /**
     * Redeem an incoming signed pairing request from A.
     *
     * Enforces body size cap before JSON parsing, checks HMAC and A's Ed25519 signature, counts
     * failed proofs toward 5-strike invalidation, consumes the offer on success, and puts the
     * resulting link into `pending_owner_confirmation` until B's owner confirms it.
     */
    redeemOffer(
        rawBody: Uint8Array,
        options: { readonly headers?: PeerHeaderMap } = {},
    ): {
        readonly response: PairResponsePayload;
        readonly rawResponse: Uint8Array;
        readonly pendingConfirmation: PendingPairingConfirmation;
    } {
        if (options.headers !== undefined) {
            assertNoForbiddenPeerHeaders(options.headers);
        }

        const parsed = parseBoundedJson(rawBody, MAX_PAIR_REQUEST_BYTES, "Pairing request");

        if (!isPlainRecord(parsed)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Pairing request must be a JSON object.",
            );
        }

        assertAllowedKeys(parsed, PAIR_REQUEST_KEYS, "Pairing request");

        if (parsed.protocolVersion !== PEER_PROTOCOL_VERSION) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Unsupported pairing request version.",
            );
        }

        if (!isLowerHex32(parsed.offerId)) {
            throw new PeerProtocolError("PAIRING_NOT_FOUND", 401, "Invalid pairing offer id.");
        }

        const callerIdentity = verifySelfCertifyingPublicIdentity({
            id: parsed.callerPeerId,
            publicKey: parsed.callerPublicKey,
        });
        const targetIdentity = verifySelfCertifyingPublicIdentity({
            id: parsed.targetPeerId,
            publicKey: parsed.targetPublicKey,
        });

        if (
            !peerIdsEqual(targetIdentity.id, this.#identity.id) ||
            targetIdentity.publicKey !== this.#identity.publicKey
        ) {
            throw new PeerProtocolError(
                "PEER_ID_MISMATCH",
                401,
                "Pairing request target does not match this server.",
            );
        }

        if (peerIdsEqual(callerIdentity.id, this.#identity.id)) {
            throw new PeerProtocolError(
                "SELF_PAIRING",
                400,
                "A Pi Pocket server cannot pair with itself.",
            );
        }

        const callerName = validatePeerDisplayName(parsed.callerName, "Caller display name");
        const nonceA = validateNonce(parsed.nonceA, "nonceA");
        const timestampMs = assertSafeNonNegativeInt(parsed.timestampMs, "timestampMs");
        const receivedHmacA = decodeBase64Url(parsed.hmacA, "hmacA", {
            exactBytes: HMAC_SHA256_BYTES,
        });
        const now = assertSafeNonNegativeInt(this.#clock.now(), "Timestamp");

        if (Math.abs(now - timestampMs) > SIGNATURE_WINDOW_MS) {
            throw new PeerProtocolError(
                "CLOCK_SKEW",
                401,
                "Pairing request timestamp is outside the acceptance window.",
            );
        }

        this.#prune(now);

        const offer = this.#offers.get(parsed.offerId);

        if (offer === undefined) {
            throw new PeerProtocolError("PAIRING_NOT_FOUND", 401, "Pairing code is unknown.");
        }

        if (offer.state === "used") {
            throw new PeerProtocolError("PAIRING_USED", 401, "Pairing code has already been used.");
        }

        if (offer.state === "invalidated") {
            throw new PeerProtocolError(
                "PAIRING_INVALIDATED",
                401,
                "Pairing code has been invalidated.",
            );
        }

        if (offer.state === "expired" || now > offer.expiresAt || offer.secret === null) {
            this.#wipeOfferSecret(offer, "expired");

            throw new PeerProtocolError("PAIRING_EXPIRED", 401, "Pairing code has expired.");
        }

        const expectedHmacA = computeHmac(
            offer.secret,
            pairHmacAFrame(
                offer.offerId,
                callerIdentity.id,
                callerIdentity.publicKey,
                this.#identity.id,
                this.#identity.publicKey,
                nonceA,
                timestampMs,
            ),
        );

        if (!timingSafeEqual(receivedHmacA, expectedHmacA)) {
            this.#recordFailedProof(offer);

            throw new PeerProtocolError("INVALID_HMAC", 401, "Pairing HMAC proof is invalid.");
        }

        const sigFrameA = pairSigAFrame(
            offer.offerId,
            callerIdentity.id,
            callerIdentity.publicKey,
            this.#identity.id,
            this.#identity.publicKey,
            callerName,
            nonceA,
            timestampMs,
            expectedHmacA,
        );

        if (!verifyEd25519Signature(callerIdentity.publicKey, sigFrameA, parsed.sigA)) {
            this.#recordFailedProof(offer);

            throw new PeerProtocolError(
                "INVALID_SIGNATURE",
                401,
                "Pairing request signature is invalid.",
            );
        }

        if (this.#pendingConfirmations.size >= this.#maxPendingConfirmations) {
            throw new PeerProtocolError(
                "PAIRING_CAPACITY",
                503,
                "Too many pending pairing confirmations awaiting owner review.",
            );
        }

        const secretCopy = Buffer.from(offer.secret);

        this.#wipeOfferSecret(offer, "used");

        let response: PairResponsePayload;

        try {
            const linkId = randomBytes(PEER_LINK_ID_BYTES).toString("hex");
            const nonceB = generatePeerNonce();
            const hmacBBytes = computeHmac(
                secretCopy,
                pairHmacBFrame(
                    offer.offerId,
                    linkId,
                    this.#identity.id,
                    this.#identity.publicKey,
                    callerIdentity.id,
                    callerIdentity.publicKey,
                    nonceA,
                    nonceB,
                    now,
                ),
            );
            const sigB = this.#identity.sign(
                pairSigBFrame(
                    offer.offerId,
                    linkId,
                    this.#identity.id,
                    this.#identity.publicKey,
                    callerIdentity.id,
                    callerIdentity.publicKey,
                    this.#displayName,
                    nonceA,
                    nonceB,
                    now,
                    hmacBBytes,
                    offer.ceiling,
                ),
            );

            response = Object.freeze({
                protocolVersion: PEER_PROTOCOL_VERSION,
                offerId: offer.offerId,
                linkId,
                targetPeerId: this.#identity.id,
                targetPublicKey: this.#identity.publicKey,
                callerPeerId: callerIdentity.id,
                callerPublicKey: callerIdentity.publicKey,
                targetName: this.#displayName,
                nonceA,
                nonceB,
                timestampMs: now,
                ceiling: offer.ceiling,
                hmacB: encodeBase64Url(hmacBBytes),
                sigB,
            });
        } finally {
            secretCopy.fill(0);
        }

        const pendingConfirmation: PendingPairingConfirmation = Object.freeze({
            linkId: response.linkId,
            offerId: offer.offerId,
            callerPeerId: callerIdentity.id,
            callerPublicKey: callerIdentity.publicKey,
            callerFingerprint: callerIdentity.fingerprint,
            callerName,
            ceiling: offer.ceiling,
            ...(offer.folderBindings === undefined ? {} : { folderBindings: offer.folderBindings }),
            ...(offer.worktreeRepoRoots === undefined
                ? {}
                : { worktreeRepoRoots: offer.worktreeRepoRoots }),
            redeemedAt: now,
            expiresAt: now + this.#confirmTtlMs,
            status: "pending_owner_confirmation",
        });

        this.#pendingConfirmations.set(pendingConfirmation.linkId, pendingConfirmation);

        return {
            response,
            rawResponse: Buffer.from(JSON.stringify(response), "utf8"),
            pendingConfirmation,
        };
    }

    /** List all live redeemed pairings waiting for B's owner to confirm. */
    listPendingConfirmations(): readonly PendingPairingConfirmation[] {
        this.#prune(this.#clock.now());

        return [...this.#pendingConfirmations.values()];
    }

    /** B's owner explicitly confirms a redeemed pairing, transitioning it to an active link (§C.4). */
    confirmPendingPairing(
        linkId: string,
        expectedCallerFingerprint?: PeerFingerprint,
        options: {
            readonly folderBindings?: Readonly<Record<string, string>>;
            readonly worktreeRepoRoots?: Readonly<Record<string, string>>;
        } = {},
    ): ConfirmedIncomingLink {
        const now = assertSafeNonNegativeInt(this.#clock.now(), "Timestamp");
        const pending = this.#pendingConfirmations.get(linkId);

        if (pending === undefined) {
            throw new PeerProtocolError(
                "PENDING_CONFIRMATION_NOT_FOUND",
                404,
                "No pending pairing confirmation found for that link.",
            );
        }

        if (now > pending.expiresAt) {
            this.#pendingConfirmations.delete(linkId);

            throw new PeerProtocolError(
                "PENDING_CONFIRMATION_EXPIRED",
                401,
                "Pending pairing confirmation has expired.",
            );
        }

        if (
            expectedCallerFingerprint !== undefined &&
            !fingerprintsEqual(
                pending.callerFingerprint,
                parseFingerprint(expectedCallerFingerprint, "Expected caller fingerprint"),
            )
        ) {
            throw new PeerProtocolError(
                "FINGERPRINT_MISMATCH",
                401,
                "Caller fingerprint does not match the pending pairing.",
            );
        }

        let folderBindings = pending.folderBindings;

        if (options.folderBindings !== undefined) {
            const validated = validateStoredFolderBindings(
                options.folderBindings,
                pending.ceiling.folders,
            );

            folderBindings =
                pending.folderBindings === undefined
                    ? validated
                    : assertNarrowedFolderBindings(
                          pending.folderBindings,
                          new Map(Object.entries(validated)),
                      );
        }

        let worktreeRepoRoots = pruneWorktreeRepoRootsToCeiling(
            pending.worktreeRepoRoots,
            pending.ceiling,
            folderBindings,
        );

        if (options.worktreeRepoRoots !== undefined) {
            const validatedRoots = validateStoredWorktreeRepoRoots(
                options.worktreeRepoRoots,
                pending.ceiling,
                folderBindings,
            );

            worktreeRepoRoots =
                pending.worktreeRepoRoots === undefined
                    ? validatedRoots
                    : assertNarrowedFolderBindings(
                          pending.worktreeRepoRoots,
                          new Map(Object.entries(validatedRoots)),
                      );
        }

        this.#pendingConfirmations.delete(linkId);

        return Object.freeze({
            linkId: pending.linkId,
            callerPeerId: pending.callerPeerId,
            callerPublicKey: pending.callerPublicKey,
            callerFingerprint: pending.callerFingerprint,
            callerName: pending.callerName,
            ceiling: pending.ceiling,
            ...(folderBindings === undefined ? {} : { folderBindings }),
            ...(worktreeRepoRoots === undefined ? {} : { worktreeRepoRoots }),
            confirmedAt: now,
            lastUsedAt: now,
            idleExpiresAt: now + IDLE_LINK_EXPIRY_MS,
            status: "active",
        });
    }

    /** B's owner rejects a redeemed pairing; it is discarded, never activated, and recorded in a bounded volatile tombstone. */
    rejectPendingPairing(linkId: string): boolean {
        const now = assertSafeNonNegativeInt(this.#clock.now(), "Timestamp");

        this.#prune(now);

        const pending = this.#pendingConfirmations.get(linkId);

        if (pending === undefined) {
            return false;
        }

        this.#pendingConfirmations.delete(linkId);

        const expiresAt = Math.min(pending.expiresAt, now + this.#confirmTtlMs);

        if (now <= expiresAt) {
            this.#rejectedConfirmations.set(
                linkId,
                Object.freeze({
                    linkId: pending.linkId,
                    callerPeerId: pending.callerPeerId,
                    callerPublicKey: pending.callerPublicKey,
                    rejectedAt: now,
                    expiresAt,
                }),
            );

            while (this.#rejectedConfirmations.size > this.#maxRejectedConfirmations) {
                const oldestKey = this.#rejectedConfirmations.keys().next().value;

                if (oldestKey === undefined) {
                    break;
                }

                this.#rejectedConfirmations.delete(oldestKey);
            }
        }

        return true;
    }

    /** Look up a non-expired volatile owner-rejection tombstone for identity-bound probe verification. */
    getRejectedConfirmation(linkId: string): RejectedPairingConfirmation | undefined {
        const now = assertSafeNonNegativeInt(this.#clock.now(), "Timestamp");

        this.#prune(now);

        return this.#rejectedConfirmations.get(linkId);
    }

    /** Zero all volatile secrets and drop all in-memory offers, pending confirmations, and rejection tombstones (restart). */
    clearAllVolatileState(): void {
        for (const offer of this.#offers.values()) {
            this.#wipeOfferSecret(offer, "invalidated");
        }

        this.#offers.clear();
        this.#pendingConfirmations.clear();
        this.#rejectedConfirmations.clear();
    }

    #recordFailedProof(offer: InternalOffer): void {
        offer.failedAttempts += 1;

        if (offer.failedAttempts >= PAIRING_MAX_FAILURES) {
            this.#wipeOfferSecret(offer, "invalidated");
        }
    }

    #wipeOfferSecret(offer: InternalOffer, nextState: Exclude<PairingOfferState, "open">): void {
        if (offer.secret !== null) {
            offer.secret.fill(0);
            offer.secret = null;
        }

        offer.state = nextState;
    }

    #prune(now: number): void {
        for (const [offerId, offer] of this.#offers) {
            if (offer.state === "open" && now > offer.expiresAt) {
                this.#wipeOfferSecret(offer, "expired");
            }

            if (offer.state !== "open" && now > offer.expiresAt + PAIRING_MAX_TTL_MS) {
                this.#offers.delete(offerId);
            }
        }

        for (const [linkId, pending] of this.#pendingConfirmations) {
            if (now > pending.expiresAt) {
                this.#pendingConfirmations.delete(linkId);
            }
        }

        for (const [linkId, rejected] of this.#rejectedConfirmations) {
            if (now > rejected.expiresAt) {
                this.#rejectedConfirmations.delete(linkId);
            }
        }

        const maxTotalOffers = this.#maxActiveOffers + 64;

        if (this.#offers.size > maxTotalOffers) {
            for (const [offerId, offer] of this.#offers) {
                if (offer.state !== "open") {
                    this.#offers.delete(offerId);

                    if (this.#offers.size <= maxTotalOffers) {
                        break;
                    }
                }
            }
        }
    }

    #summarizeOffer(offer: InternalOffer): PairingOfferSummary {
        return Object.freeze({
            offerId: offer.offerId,
            endpoint: offer.endpoint.url,
            transportMode: offer.transportMode,
            fingerprint: this.#identity.fingerprint,
            ceiling: offer.ceiling,
            ...(offer.folderBindings === undefined ? {} : { folderBindings: offer.folderBindings }),
            ...(offer.worktreeRepoRoots === undefined
                ? {}
                : { worktreeRepoRoots: offer.worktreeRepoRoots }),
            createdAt: offer.createdAt,
            expiresAt: offer.expiresAt,
            failedAttempts: offer.failedAttempts,
            state: offer.state,
        });
    }

    toJSON(): {
        readonly peerId: PeerId;
        readonly openOfferCount: number;
        readonly pendingConfirmationCount: number;
    } {
        return {
            peerId: this.#identity.id,
            openOfferCount: this.listOpenOffers().length,
            pendingConfirmationCount: this.listPendingConfirmations().length,
        };
    }

    [INSPECT_CUSTOM](): ReturnType<PairingAuthority["toJSON"]> {
        return this.toJSON();
    }
}
