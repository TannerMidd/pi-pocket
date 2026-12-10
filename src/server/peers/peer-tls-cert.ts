/**
 * Pure zero-dependency DER X.509 v3 Ed25519 self-signed certificate builder and pinned peer
 * certificate verifier for dedicated `tailnet-pin` TLS 1.3 peer listeners.
 *
 * Security invariants:
 * - Binds the peer's existing Ed25519 identity key (RFC 8410 OID `1.3.101.112`, no ASN.1 NULL)
 *   directly into the TLS leaf certificate; zero CA trust or hostname matching is relied on.
 * - Verifies Ed25519 key type, exact 44-byte SPKI prefix, constant-time SHA-256 fingerprint match,
 *   self-signature (`cert.verify(cert.publicKey)`), and validity window BEFORE any HTTP bytes are
 *   sent over the TLS socket.
 */
import { createHash, type X509Certificate } from "node:crypto";
import {
    fingerprintsEqual,
    parseFingerprint,
    parsePeerId,
    type PeerFingerprint,
} from "./identity.ts";
import { ED25519_PUBLIC_KEY_BYTES, ED25519_SIGNATURE_BYTES, PeerProtocolError } from "./limits.ts";

/** ASN.1 DER SubjectPublicKeyInfo header for a 32-byte Ed25519 public key (RFC 8410). */
export const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const ONE_DAY_MS = 24 * 60 * 60 * 1_000;
const TEN_YEARS_MS = 10 * 365 * ONE_DAY_MS;

const OID_ED25519 = Buffer.from("2b6570", "hex"); // 1.3.101.112
const OID_COMMON_NAME = Buffer.from("550403", "hex"); // 2.5.4.3
const OID_BASIC_CONSTRAINTS = Buffer.from("551d13", "hex"); // 2.5.29.19
const OID_KEY_USAGE = Buffer.from("551d0f", "hex"); // 2.5.29.15
const OID_EXT_KEY_USAGE = Buffer.from("551d25", "hex"); // 2.5.29.37
const OID_SERVER_AUTH = Buffer.from("2b06010505070301", "hex"); // 1.3.6.1.5.5.7.3.1

export interface BuildPeerSelfSignedCertInput {
    readonly publicKeyRaw: Uint8Array;
    readonly peerId: string;
    readonly sign: (data: Uint8Array) => Uint8Array;
    readonly nowMs?: number;
}

export type VerifyPeerPinnedCertResult =
    { readonly ok: true } | { readonly ok: false; readonly reason: string };

function derLength(length: number): Buffer {
    if (length < 0x80) {
        return Buffer.from([length]);
    }

    const bytes: number[] = [];
    let remaining = length;

    while (remaining > 0) {
        bytes.unshift(remaining & 0xff);
        remaining >>>= 8;
    }

    return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Uint8Array): Buffer {
    return Buffer.concat([Buffer.from([tag]), derLength(content.byteLength), content]);
}

function derSequence(items: readonly Uint8Array[]): Buffer {
    return derTag(0x30, Buffer.concat(items));
}

function derSet(items: readonly Uint8Array[]): Buffer {
    return derTag(0x31, Buffer.concat(items));
}

function derExplicit(tagNumber: number, content: Uint8Array): Buffer {
    return derTag(0xa0 | tagNumber, content);
}

function derOid(encodedValue: Uint8Array): Buffer {
    return derTag(0x06, encodedValue);
}

function derBooleanTrue(): Buffer {
    return Buffer.from([0x01, 0x01, 0xff]);
}

function derOctetString(content: Uint8Array): Buffer {
    return derTag(0x04, content);
}

function derUtf8String(value: string): Buffer {
    return derTag(0x0c, Buffer.from(value, "utf8"));
}

function derBitString(bytes: Uint8Array, unusedBits = 0): Buffer {
    return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derUnsignedInteger(raw: Uint8Array): Buffer {
    let start = 0;

    while (start < raw.byteLength - 1 && raw[start] === 0) {
        start += 1;
    }

    const trimmed = raw.subarray(start);

    if ((trimmed[0]! & 0x80) !== 0) {
        return derTag(0x02, Buffer.concat([Buffer.from([0x00]), trimmed]));
    }

    return derTag(0x02, trimmed);
}

function pad2(value: number): string {
    return String(value).padStart(2, "0");
}

function pad4(value: number): string {
    return String(value).padStart(4, "0");
}

function derTime(timestampMs: number): Buffer {
    const date = new Date(timestampMs);
    const year = date.getUTCFullYear();
    const month = pad2(date.getUTCMonth() + 1);
    const day = pad2(date.getUTCDate());
    const hour = pad2(date.getUTCHours());
    const minute = pad2(date.getUTCMinutes());
    const second = pad2(date.getUTCSeconds());

    if (year >= 1950 && year <= 2049) {
        const yy = pad2(year % 100);

        return derTag(0x17, Buffer.from(`${yy}${month}${day}${hour}${minute}${second}Z`, "ascii"));
    }

    return derTag(
        0x18,
        Buffer.from(`${pad4(year)}${month}${day}${hour}${minute}${second}Z`, "ascii"),
    );
}

function buildDeterministicSerial(peerId: string): Buffer {
    const digest = createHash("sha256")
        .update(`pi-pocket-tls-serial-v1\0${peerId}`, "utf8")
        .digest();
    const serial = Buffer.from(digest.subarray(0, 16));

    serial[0] = serial[0]! & 0x7f;

    if (serial.every((byte) => byte === 0)) {
        serial[15] = 1;
    }

    return derUnsignedInteger(serial);
}

function derToPem(der: Buffer): string {
    const base64 = der.toString("base64");
    const lines: string[] = [];

    for (let offset = 0; offset < base64.length; offset += 64) {
        lines.push(base64.slice(offset, offset + 64));
    }

    return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}

/**
 * Build a deterministic, self-signed X.509 v3 Ed25519 PEM certificate for a local peer identity.
 * Uses RFC 8410 Ed25519 AlgorithmIdentifier (`1.3.101.112` without ASN.1 NULL) and minimal
 * end-entity TLS server extensions (`BasicConstraints(CA=false, critical)`,
 * `KeyUsage(digitalSignature, critical)`, `ExtKeyUsage(serverAuth)`).
 */
export function buildPeerSelfSignedCertPem(input: BuildPeerSelfSignedCertInput): string {
    const peerId = parsePeerId(input.peerId, "Peer id");

    if (
        !(input.publicKeyRaw instanceof Uint8Array) ||
        input.publicKeyRaw.byteLength !== ED25519_PUBLIC_KEY_BYTES
    ) {
        throw new PeerProtocolError(
            "INVALID_KEY",
            400,
            `Ed25519 public key must be ${ED25519_PUBLIC_KEY_BYTES} bytes.`,
        );
    }

    const nowMs = input.nowMs ?? Date.now();

    if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Certificate timestamp must be finite.");
    }

    const ed25519AlgId = derSequence([derOid(OID_ED25519)]);
    const commonName = `pi-pocket-peer-${peerId.slice(0, 16)}`;
    const name = derSequence([
        derSet([derSequence([derOid(OID_COMMON_NAME), derUtf8String(commonName)])]),
    ]);
    const validity = derSequence([derTime(nowMs - ONE_DAY_MS), derTime(nowMs + TEN_YEARS_MS)]);
    const spki = Buffer.concat([ED25519_SPKI_PREFIX, input.publicKeyRaw]);

    const basicConstraintsExt = derSequence([
        derOid(OID_BASIC_CONSTRAINTS),
        derBooleanTrue(),
        derOctetString(derSequence([])),
    ]);
    const keyUsageExt = derSequence([
        derOid(OID_KEY_USAGE),
        derBooleanTrue(),
        derOctetString(derBitString(Buffer.from([0x80]), 7)),
    ]);
    const extKeyUsageExt = derSequence([
        derOid(OID_EXT_KEY_USAGE),
        derOctetString(derSequence([derOid(OID_SERVER_AUTH)])),
    ]);
    const extensions = derExplicit(
        3,
        derSequence([basicConstraintsExt, keyUsageExt, extKeyUsageExt]),
    );

    const tbsCertificate = derSequence([
        derExplicit(0, Buffer.from([0x02, 0x01, 0x02])), // v3
        buildDeterministicSerial(peerId),
        ed25519AlgId,
        name, // issuer
        validity,
        name, // subject
        spki,
        extensions,
    ]);

    const signature = input.sign(tbsCertificate);

    if (!(signature instanceof Uint8Array) || signature.byteLength !== ED25519_SIGNATURE_BYTES) {
        throw new PeerProtocolError(
            "INVALID_SIGNATURE",
            400,
            `Ed25519 certificate signature must be ${ED25519_SIGNATURE_BYTES} bytes.`,
        );
    }

    const certificateDer = derSequence([tbsCertificate, ed25519AlgId, derBitString(signature, 0)]);

    return derToPem(certificateDer);
}

/**
 * Verify a peer's TLS X.509 certificate against its pinned Ed25519 identity fingerprint:
 * 1. Certificate is present and uses an Ed25519 public key.
 * 2. DER SPKI is exactly 44 bytes with `ED25519_SPKI_PREFIX`.
 * 3. Constant-time SHA-256 fingerprint of raw 32-byte key equals `expectedFingerprint`.
 * 4. Self-signature verifies (`cert.verify(cert.publicKey) === true`).
 * 5. `nowMs` falls within `[validFrom, validTo]`.
 */
export function verifyPeerPinnedX509Certificate(
    cert: X509Certificate | undefined,
    expectedFingerprint: PeerFingerprint,
    nowMs: number = Date.now(),
): VerifyPeerPinnedCertResult {
    if (cert === undefined) {
        return { ok: false, reason: "Peer presented no TLS certificate." };
    }

    let expected: PeerFingerprint;

    try {
        expected = parseFingerprint(expectedFingerprint, "Expected peer fingerprint");
    } catch {
        return { ok: false, reason: "Expected peer fingerprint is invalid." };
    }

    if (cert.publicKey.asymmetricKeyType !== "ed25519") {
        return { ok: false, reason: "Peer TLS certificate does not use an Ed25519 key." };
    }

    let spki: Buffer;

    try {
        const exported = cert.publicKey.export({ format: "der", type: "spki" });

        if (!Buffer.isBuffer(exported)) {
            return { ok: false, reason: "Peer TLS certificate SPKI export failed." };
        }

        spki = exported;
    } catch {
        return { ok: false, reason: "Peer TLS certificate SPKI export failed." };
    }

    if (
        spki.length !== ED25519_SPKI_PREFIX.length + ED25519_PUBLIC_KEY_BYTES ||
        !spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
    ) {
        return { ok: false, reason: "Peer TLS certificate SPKI encoding is invalid." };
    }

    const rawPub = spki.subarray(ED25519_SPKI_PREFIX.length);
    const actualFingerprint = `sha256:${createHash("sha256").update(rawPub).digest("hex")}`;

    if (!fingerprintsEqual(actualFingerprint, expected)) {
        return { ok: false, reason: "Peer TLS certificate fingerprint does not match." };
    }

    let selfSignedOk = false;

    try {
        selfSignedOk = cert.verify(cert.publicKey) === true;
    } catch {
        selfSignedOk = false;
    }

    if (!selfSignedOk) {
        return { ok: false, reason: "Peer TLS certificate signature verification failed." };
    }

    const validFromMs = Date.parse(cert.validFrom);
    const validToMs = Date.parse(cert.validTo);

    if (
        !Number.isFinite(nowMs) ||
        !Number.isFinite(validFromMs) ||
        !Number.isFinite(validToMs) ||
        nowMs < validFromMs ||
        nowMs > validToMs
    ) {
        return { ok: false, reason: "Peer TLS certificate is outside its validity window." };
    }

    return { ok: true };
}
