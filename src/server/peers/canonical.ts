/**
 * Typed, length-unambiguous binary canonical framing for every signed and MACed peer message
 * (§C, rule 36).
 *
 * Frame layout:
 *   u32be(domainLen) || domainUtf8 || u32be(fieldCount) || field_0 || ... || field_n
 * Each field carries a 1-byte type tag followed by fixed-width or u32be length-prefixed payload,
 * making every `(domain, fields)` tuple bijectively represented with zero delimiter ambiguity.
 */
import { assertSafeNonNegativeInt, PeerProtocolError } from "./limits.ts";

const TAG_STRING = 0x01;
const TAG_BYTES = 0x02;
const TAG_UINT64 = 0x03;
const TAG_STRING_LIST = 0x04;
const TAG_BOOL = 0x05;
const TAG_NULL = 0x06;

export const DOMAIN_REQUEST = "pi-pocket-peer-v1:request";
export const DOMAIN_RESPONSE = "pi-pocket-peer-v1:response";
export const DOMAIN_PAIR_HMAC_A = "pi-pocket-peer-v1:pair-hmac-a";
export const DOMAIN_PAIR_HMAC_B = "pi-pocket-peer-v1:pair-hmac-b";
export const DOMAIN_PAIR_SIG_A = "pi-pocket-peer-v1:pair-sig-a";
export const DOMAIN_PAIR_SIG_B = "pi-pocket-peer-v1:pair-sig-b";
export const DOMAIN_OPERATION_KEY = "pi-pocket-peer-v1:op-key";
export const DOMAIN_OPERATION_INTENT = "pi-pocket-peer-v1:op-intent";
export const DOMAIN_APPROVAL_PAYLOAD = "pi-pocket-peer-v1:approval-payload";
export const DOMAIN_APPROVAL_CHALLENGE = "pi-pocket-peer-v1:approval-challenge";

export type CanonicalValue = string | Uint8Array | number | boolean | null | readonly string[];

function u32be(value: number): Buffer {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Canonical frame length out of range.");
    }

    const buf = Buffer.allocUnsafe(4);

    buf.writeUInt32BE(value, 0);

    return buf;
}

function utf8Bytes(value: string): Buffer {
    if (!value.isWellFormed()) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Canonical strings must be valid Unicode.",
        );
    }

    return Buffer.from(value, "utf8");
}

function encodeString(value: string): Buffer {
    const utf8 = utf8Bytes(value);

    return Buffer.concat([Buffer.from([TAG_STRING]), u32be(utf8.length), utf8]);
}

function encodeValue(value: CanonicalValue): Buffer {
    if (value === null) {
        return Buffer.from([TAG_NULL]);
    }

    if (typeof value === "string") {
        return encodeString(value);
    }

    if (typeof value === "number") {
        const safe = assertSafeNonNegativeInt(value, "Canonical integer");
        const buf = Buffer.allocUnsafe(9);

        buf[0] = TAG_UINT64;
        buf.writeBigUInt64BE(BigInt(safe), 1);

        return buf;
    }

    if (typeof value === "boolean") {
        return Buffer.from([TAG_BOOL, value ? 1 : 0]);
    }

    if (value instanceof Uint8Array) {
        const raw = Buffer.from(value);

        return Buffer.concat([Buffer.from([TAG_BYTES]), u32be(raw.length), raw]);
    }

    const parts: Buffer[] = [Buffer.from([TAG_STRING_LIST]), u32be(value.length)];

    for (const item of value) {
        parts.push(encodeString(item));
    }

    return Buffer.concat(parts);
}

/** Encode a domain-separated, typed, length-prefixed canonical binary frame. */
export function encodeCanonicalFrame(domain: string, values: readonly CanonicalValue[]): Buffer {
    const domainBytes = utf8Bytes(domain);
    const parts: Buffer[] = [u32be(domainBytes.length), domainBytes, u32be(values.length)];

    for (const value of values) {
        parts.push(encodeValue(value));
    }

    return Buffer.concat(parts);
}
