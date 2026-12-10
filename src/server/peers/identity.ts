/**
 * Explicit Ed25519 server identity, self-certifying peer IDs, fingerprints, and private 0600
 * storage under `<dataDir>/x.pocket-peers/identity.json` (§C, rules 34 and 52).
 *
 * Security invariants:
 * - Loading never creates directories or keys; creation is always explicit.
 * - Reads verify directory confinement and private mode, then open and read a single bounded
 *   no-follow file handle (`openNoFollowSync` from `../no-follow.ts`).
 * - Creation uses exclusive, non-replacing semantics (`linkSync` from a 0600 temp file on POSIX,
 *   `O_CREAT | O_EXCL` on Windows or filesystems without hard links), never overwriting an
 *   existing identity and never chmodding through symlinks.
 */
import {
    createHash,
    createPrivateKey,
    createPublicKey,
    generateKeyPairSync,
    type KeyObject,
    randomBytes,
    sign as cryptoSign,
    timingSafeEqual,
    verify as cryptoVerify,
} from "node:crypto";
import type { RequestListener } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { linkSync, lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
    type Clock,
    decodeBase64Url,
    ED25519_PUBLIC_KEY_BYTES,
    ED25519_SIGNATURE_BYTES,
    encodeBase64Url,
    isLowerHex64,
    isPlainRecord,
    MAX_IDENTITY_FILE_BYTES,
    parseBoundedJson,
    PEER_IDENTITY_FILE,
    PEER_STORAGE_DIR,
    PeerProtocolError,
    SYSTEM_CLOCK,
} from "./limits.ts";
import { buildPeerSelfSignedCertPem, ED25519_SPKI_PREFIX } from "./peer-tls-cert.ts";
import {
    ensureVerifiedPeerDir,
    errnoCode,
    fsyncDirBestEffort,
    POSIX,
    readBoundedPrivateFile,
    writeExclusivePrivateFd,
} from "./storage-fs.ts";

/** Module-private key lookup so `createPeerTlsServer` accesses private keys without exposing them. */
const LOCAL_IDENTITY_PRIVATE_KEYS = new WeakMap<PeerIdentity, KeyObject>();

const FINGERPRINT_PREFIX = "sha256:";
const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");
const STORED_IDENTITY_KEYS = new Set([
    "version",
    "algorithm",
    "id",
    "publicKey",
    "privateKeyPkcs8",
    "createdAt",
]);

/** Self-certifying server id: 64-char lowercase hex SHA-256 of the raw 32-byte Ed25519 public key. */
export type PeerId = string;

/** Canonical full 256-bit fingerprint: `sha256:<64-char lowercase hex>`. */
export type PeerFingerprint = `sha256:${string}`;

/** Non-secret public view of a server's peer identity. */
export interface PeerPublicIdentity {
    readonly id: PeerId;
    readonly publicKey: string;
    readonly fingerprint: PeerFingerprint;
}

/** Narrow callable signing identity; private key material is non-enumerable and never logged. */
export interface PeerIdentity extends PeerPublicIdentity {
    readonly createdAt: number;
    sign(payload: Uint8Array): string;
    publicIdentity(): PeerPublicIdentity;
}

interface StoredIdentityFile {
    readonly version: 1;
    readonly algorithm: "ed25519";
    readonly id: PeerId;
    readonly publicKey: string;
    readonly privateKeyPkcs8: string;
    readonly createdAt: number;
}

/** Path to `<dataDir>/x.pocket-peers/identity.json`. */
export function peerIdentityPath(dataDir: string): string {
    return join(dataDir, PEER_STORAGE_DIR, PEER_IDENTITY_FILE);
}

function rawPublicKeyBytes(publicKey: KeyObject): Buffer {
    if (publicKey.asymmetricKeyType !== "ed25519") {
        throw new PeerProtocolError("INVALID_KEY", 400, "Peer key must be Ed25519.");
    }

    const spki = publicKey.export({ format: "der", type: "spki" });

    if (
        spki.length !== ED25519_SPKI_PREFIX.length + ED25519_PUBLIC_KEY_BYTES ||
        !spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
    ) {
        throw new PeerProtocolError("INVALID_KEY", 400, "Unexpected Ed25519 SPKI encoding.");
    }

    return Buffer.from(spki.subarray(ED25519_SPKI_PREFIX.length));
}

/** Parse and validate a canonical base64url raw 32-byte Ed25519 public key into a `KeyObject`. */
export function parseEd25519PublicKey(publicKey: unknown): {
    readonly raw: Buffer;
    readonly keyObject: KeyObject;
    readonly encoded: string;
} {
    const raw = decodeBase64Url(publicKey, "Ed25519 public key", {
        exactBytes: ED25519_PUBLIC_KEY_BYTES,
    });
    const spki = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
    let keyObject: KeyObject;

    try {
        keyObject = createPublicKey({ key: spki, format: "der", type: "spki" });
    } catch {
        throw new PeerProtocolError("INVALID_KEY", 400, "Invalid Ed25519 public key.");
    }

    if (keyObject.asymmetricKeyType !== "ed25519") {
        throw new PeerProtocolError("INVALID_KEY", 400, "Peer key must be Ed25519.");
    }

    return { raw, keyObject, encoded: encodeBase64Url(raw) };
}

/** Compute the self-certifying peer id (`sha256` hex) of a canonical base64url Ed25519 public key. */
export function peerIdFromPublicKey(publicKey: unknown): PeerId {
    return createHash("sha256").update(parseEd25519PublicKey(publicKey).raw).digest("hex");
}

/** Validate a peer id (64 lowercase hex characters). */
export function parsePeerId(value: unknown, label = "Peer id"): PeerId {
    if (!isLowerHex64(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be 64 lowercase hex characters.`,
        );
    }

    return value;
}

/** Build the canonical 256-bit fingerprint (`sha256:<peerId>`) from a peer id. */
export function fingerprintFromPeerId(peerId: unknown): PeerFingerprint {
    return `${FINGERPRINT_PREFIX}${parsePeerId(peerId)}`;
}

/** Validate a canonical `sha256:<64 lowercase hex>` fingerprint. */
export function parseFingerprint(value: unknown, label = "Fingerprint"): PeerFingerprint {
    if (typeof value !== "string" || !value.startsWith(FINGERPRINT_PREFIX)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must start with ${FINGERPRINT_PREFIX}`,
        );
    }

    const digest = value.slice(FINGERPRINT_PREFIX.length);

    if (!isLowerHex64(digest)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must contain 64 lowercase hex characters.`,
        );
    }

    return `${FINGERPRINT_PREFIX}${digest}`;
}

/** Constant-time equality on two validated 64-hex peer ids. */
export function peerIdsEqual(a: string, b: string): boolean {
    if (!isLowerHex64(a) || !isLowerHex64(b)) {
        return false;
    }

    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

/** Constant-time equality on two canonical 256-bit fingerprints. */
export function fingerprintsEqual(a: string, b: string): boolean {
    if (!a.startsWith(FINGERPRINT_PREFIX) || !b.startsWith(FINGERPRINT_PREFIX)) {
        return false;
    }

    return peerIdsEqual(a.slice(FINGERPRINT_PREFIX.length), b.slice(FINGERPRINT_PREFIX.length));
}

/** Format a canonical fingerprint into uppercase 4-character groups for human confirmation UI. */
export function formatFingerprintDisplay(fingerprint: PeerFingerprint): string {
    const upper = parseFingerprint(fingerprint).slice(FINGERPRINT_PREFIX.length).toUpperCase();
    const groups: string[] = [];

    for (let index = 0; index < upper.length; index += 4) {
        groups.push(upper.slice(index, index + 4));
    }

    return groups.join(" ");
}

/** Validate that `id`, `publicKey`, and optional `fingerprint` are mutually self-certifying. */
export function verifySelfCertifyingPublicIdentity(input: {
    readonly id: unknown;
    readonly publicKey: unknown;
    readonly fingerprint?: unknown;
}): PeerPublicIdentity {
    const id = parsePeerId(input.id);
    const { encoded } = parseEd25519PublicKey(input.publicKey);
    const derivedId = peerIdFromPublicKey(encoded);

    if (!peerIdsEqual(id, derivedId)) {
        throw new PeerProtocolError(
            "INVALID_KEY",
            400,
            "Peer id does not match the SHA-256 of its public key.",
        );
    }

    const fingerprint = fingerprintFromPeerId(derivedId);

    if (
        input.fingerprint !== undefined &&
        !fingerprintsEqual(fingerprint, parseFingerprint(input.fingerprint))
    ) {
        throw new PeerProtocolError(
            "FINGERPRINT_MISMATCH",
            400,
            "Peer fingerprint does not match its public key.",
        );
    }

    return { id: derivedId, publicKey: encoded, fingerprint };
}

/** Verify a base64url Ed25519 signature against a canonical base64url raw public key. */
export function verifyEd25519Signature(
    publicKey: string,
    payload: Uint8Array,
    signatureBase64Url: unknown,
): boolean {
    if (!(payload instanceof Uint8Array)) {
        return false;
    }

    try {
        const keyObject = parseEd25519PublicKey(publicKey).keyObject;
        const sigBytes = decodeBase64Url(signatureBase64Url, "Signature", {
            exactBytes: ED25519_SIGNATURE_BYTES,
        });

        return cryptoVerify(null, payload, keyObject, sigBytes);
    } catch {
        return false;
    }
}

class LocalPeerIdentity implements PeerIdentity {
    readonly id: PeerId;
    readonly publicKey: string;
    readonly fingerprint: PeerFingerprint;
    readonly createdAt: number;
    readonly #privateKey: KeyObject;

    constructor(
        id: PeerId,
        publicKey: string,
        fingerprint: PeerFingerprint,
        createdAt: number,
        privateKey: KeyObject,
    ) {
        this.id = id;
        this.publicKey = publicKey;
        this.fingerprint = fingerprint;
        this.createdAt = createdAt;
        this.#privateKey = privateKey;
        LOCAL_IDENTITY_PRIVATE_KEYS.set(this, privateKey);
        Object.freeze(this);
    }

    sign(payload: Uint8Array): string {
        if (!(payload instanceof Uint8Array)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Signature payload must be bytes.");
        }

        return encodeBase64Url(cryptoSign(null, payload, this.#privateKey));
    }

    publicIdentity(): PeerPublicIdentity {
        return { id: this.id, publicKey: this.publicKey, fingerprint: this.fingerprint };
    }

    toJSON(): PeerPublicIdentity & { readonly createdAt: number } {
        return {
            id: this.id,
            publicKey: this.publicKey,
            fingerprint: this.fingerprint,
            createdAt: this.createdAt,
        };
    }

    [INSPECT_CUSTOM](): PeerPublicIdentity & { readonly createdAt: number } {
        return this.toJSON();
    }
}

function buildIdentityFromKeys(
    privateKey: KeyObject,
    publicKey: KeyObject,
    createdAt: number,
): { readonly identity: PeerIdentity; readonly stored: StoredIdentityFile } {
    const rawPub = rawPublicKeyBytes(publicKey);
    const encodedPub = encodeBase64Url(rawPub);
    const id = createHash("sha256").update(rawPub).digest("hex");
    const fingerprint = fingerprintFromPeerId(id);
    const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });

    return {
        identity: new LocalPeerIdentity(id, encodedPub, fingerprint, createdAt, privateKey),
        stored: {
            version: 1,
            algorithm: "ed25519",
            id,
            publicKey: encodedPub,
            privateKeyPkcs8: encodeBase64Url(pkcs8),
            createdAt,
        },
    };
}

/** Generate an in-memory disposable Ed25519 identity without touching the filesystem. */
export function generateEphemeralPeerIdentity(clock: Clock = SYSTEM_CLOCK): PeerIdentity {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const createdAt = assertSafeNonNegativeInt(clock.now(), "Timestamp");

    return buildIdentityFromKeys(privateKey, publicKey, createdAt).identity;
}

/**
 * Publish a complete 0600 identity file with strictly non-replacing semantics:
 * - On POSIX, writes to a private temp file and publishes atomically via `linkSync` (fails with
 *   `EEXIST` on any existing file or symlink, never replacing the first identity).
 * - On Windows (or filesystems without hard links), writes directly with `O_CREAT | O_EXCL`.
 */
function publishExclusiveIdentity(peerDir: string, filePath: string, payload: Buffer): void {
    const classifyExists = (): never => {
        try {
            if (lstatSync(filePath).isSymbolicLink()) {
                throw new PeerProtocolError(
                    "IDENTITY_DAMAGED",
                    503,
                    "Peer identity path is a symbolic link.",
                );
            }
        } catch (error) {
            if (error instanceof PeerProtocolError) {
                throw error;
            }
        }

        throw new PeerProtocolError(
            "IDENTITY_ALREADY_EXISTS",
            409,
            "Peer identity already exists.",
        );
    };

    if (!POSIX) {
        try {
            writeExclusivePrivateFd(filePath, payload, "IDENTITY_DAMAGED");
        } catch (error) {
            if (errnoCode(error) === "EEXIST") {
                classifyExists();
            }

            throw error;
        }

        return;
    }

    const tmpPath = join(peerDir, `.identity.${randomBytes(8).toString("hex")}.tmp`);

    writeExclusivePrivateFd(tmpPath, payload, "IDENTITY_DAMAGED");

    try {
        linkSync(tmpPath, filePath);
        fsyncDirBestEffort(peerDir);
    } catch (error) {
        const code = errnoCode(error);

        if (code === "EEXIST") {
            classifyExists();
        }

        if (code === "ENOTSUP" || code === "EPERM" || code === "ENOSYS" || code === "EXDEV") {
            try {
                writeExclusivePrivateFd(filePath, payload, "IDENTITY_DAMAGED");
                fsyncDirBestEffort(peerDir);
            } catch (directError) {
                if (errnoCode(directError) === "EEXIST") {
                    classifyExists();
                }

                throw directError;
            }

            return;
        }

        throw error;
    } finally {
        rmSync(tmpPath, { force: true });
    }
}

/**
 * Load an existing Ed25519 identity from `<dataDir>/x.pocket-peers/identity.json`.
 *
 * Returns `undefined` when absent and NEVER creates directories or keys. Verifies directory
 * confinement, private permissions, and reads from a single bounded `openNoFollowSync` handle.
 */
export function loadPeerIdentity(dataDir: string): PeerIdentity | undefined {
    const raw = readBoundedPrivateFile(
        dataDir,
        PEER_IDENTITY_FILE,
        MAX_IDENTITY_FILE_BYTES,
        "IDENTITY_DAMAGED",
        "Peer identity file",
    );

    if (raw === undefined) {
        return undefined;
    }

    let parsed: unknown;

    try {
        parsed = parseBoundedJson(raw, MAX_IDENTITY_FILE_BYTES, "Peer identity");
    } catch {
        throw new PeerProtocolError("IDENTITY_DAMAGED", 503, "Peer identity file is damaged.");
    }

    if (!isPlainRecord(parsed)) {
        throw new PeerProtocolError("IDENTITY_DAMAGED", 503, "Peer identity file is damaged.");
    }

    try {
        assertAllowedKeys(parsed, STORED_IDENTITY_KEYS, "Peer identity");

        if (parsed.version !== 1 || parsed.algorithm !== "ed25519") {
            throw new Error("Unsupported identity version or algorithm.");
        }

        const createdAt = assertSafeNonNegativeInt(parsed.createdAt, "createdAt");
        const publicIdentity = verifySelfCertifyingPublicIdentity({
            id: parsed.id,
            publicKey: parsed.publicKey,
        });
        const pkcs8 = decodeBase64Url(parsed.privateKeyPkcs8, "privateKeyPkcs8", {
            minBytes: 32,
            maxBytes: 256,
        });
        const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });

        if (privateKey.asymmetricKeyType !== "ed25519") {
            throw new Error("Private key is not Ed25519.");
        }

        if (
            encodeBase64Url(rawPublicKeyBytes(createPublicKey(privateKey))) !==
            publicIdentity.publicKey
        ) {
            throw new Error("Private key does not match stored public key.");
        }

        return new LocalPeerIdentity(
            publicIdentity.id,
            publicIdentity.publicKey,
            publicIdentity.fingerprint,
            createdAt,
            privateKey,
        );
    } catch {
        throw new PeerProtocolError("IDENTITY_DAMAGED", 503, "Peer identity file is damaged.");
    }
}

/**
 * Explicitly generate and persist a new Ed25519 identity at `<dataDir>/x.pocket-peers/identity.json`
 * (0700 directory, 0600 file). Uses strictly non-replacing creation; never overwrites an existing
 * identity.
 */
export function createPeerIdentity(
    dataDir: string,
    options: { readonly clock?: Clock } = {},
): PeerIdentity {
    const peerDir = ensureVerifiedPeerDir(dataDir, "IDENTITY_DAMAGED");
    const filePath = join(peerDir, PEER_IDENTITY_FILE);
    const clock = options.clock ?? SYSTEM_CLOCK;
    const createdAt = assertSafeNonNegativeInt(clock.now(), "Timestamp");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const { identity, stored } = buildIdentityFromKeys(privateKey, publicKey, createdAt);
    const payload = Buffer.from(`${JSON.stringify(stored, null, 4)}\n`, "utf8");

    publishExclusiveIdentity(peerDir, filePath, payload);

    return identity;
}

export interface CreatePeerTlsServerOptions {
    readonly headersTimeout?: number;
    readonly requestTimeout?: number;
    readonly keepAliveTimeout?: number;
    readonly maxHeaderSize?: number;
    readonly nowMs?: number;
}

/**
 * Create a TLS 1.3 HTTPS server authenticated with a deterministic self-signed X.509 v3 Ed25519
 * certificate derived from `identity`. Zero-fills the exported PKCS#8 PEM buffer immediately in
 * `finally` so key bytes are never retained beyond server construction.
 */
export function createPeerTlsServer(
    identity: PeerIdentity,
    requestListener: RequestListener,
    options: CreatePeerTlsServerOptions = {},
): HttpsServer {
    const privateKey = LOCAL_IDENTITY_PRIVATE_KEYS.get(identity);

    if (privateKey === undefined) {
        throw new PeerProtocolError(
            "INVALID_KEY",
            400,
            "Peer identity is not a local signing identity.",
        );
    }

    const { raw: publicKeyRaw } = parseEd25519PublicKey(identity.publicKey);
    const certPem = buildPeerSelfSignedCertPem({
        publicKeyRaw,
        peerId: identity.id,
        sign: (data) => cryptoSign(null, data, privateKey),
        nowMs: options.nowMs,
    });
    const keyPem = privateKey.export({ format: "pem", type: "pkcs8" });
    const keyBuf = Buffer.isBuffer(keyPem) ? keyPem : Buffer.from(keyPem, "utf8");

    try {
        const server = createHttpsServer(
            {
                key: keyBuf,
                cert: certPem,
                minVersion: "TLSv1.3",
                ...(options.maxHeaderSize === undefined
                    ? {}
                    : { maxHeaderSize: options.maxHeaderSize }),
            },
            requestListener,
        );

        if (options.headersTimeout !== undefined) {
            server.headersTimeout = options.headersTimeout;
        }

        if (options.requestTimeout !== undefined) {
            server.requestTimeout = options.requestTimeout;
        }

        if (options.keepAliveTimeout !== undefined) {
            server.keepAliveTimeout = options.keepAliveTimeout;
        }

        return server;
    } finally {
        keyBuf.fill(0);
    }
}

/**
 * Explicitly load an existing identity or create one when the owner enables Peers (rule 52).
 * Never regenerates over a damaged or insecure identity file.
 */
export function ensurePeerIdentity(
    dataDir: string,
    options: { readonly clock?: Clock } = {},
): PeerIdentity {
    const existing = loadPeerIdentity(dataDir);

    if (existing !== undefined) {
        return existing;
    }

    return createPeerIdentity(dataDir, options);
}
