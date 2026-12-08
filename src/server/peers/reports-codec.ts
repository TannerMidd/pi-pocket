/**
 * Strict bounded wire codec and pinned identity/direction checks for one-way opt-in peer status
 * and completion reports (`POST /peer/v1/reports`) and constrained signed acknowledgements.
 *
 * Security invariants:
 * - Zero free-text, prompts, transcripts, tool output, paths, callback URLs, or arbitrary commands.
 * - Closed status/outcome/stopBy/disposition enums and bounded integer/ID fields only.
 * - Unknown fields are rejected fail-closed (`assertAllowedKeys`) on both reports and acks so
 *   instruction-like or callback material is strictly refused and inert.
 * - Verifies exact `linkId`, `senderPeerId`, and `receiverPeerId` binding against the verified
 *   signed wire headers before accepting any payload.
 * - Zero-metadata `"verify"` handshake proves pinned receiver Ed25519 possession prior to sharing
 *   any private run/session metadata.
 */
import type { PeerRunStopBy } from "../docs.ts";
import { parsePeerId, type PeerId, peerIdsEqual } from "./identity.ts";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
    isLowerHex32,
    isPlainRecord,
    MAX_PEER_REPORT_ACK_BYTES,
    MAX_PEER_REPORT_BODY_BYTES,
    MAX_RUNNING_SESSIONS_LIMIT,
    parseBoundedJson,
    PeerProtocolError,
} from "./limits.ts";

export const PEER_REPORTS_PATH = "/peer/v1/reports" as const;
export const PEER_REPORT_PROTOCOL_VERSION = 1 as const;

export const PEER_REPORT_STATUSES = ["working", "waiting", "done", "failed", "aborted"] as const;

export type PeerReportStatus = (typeof PEER_REPORT_STATUSES)[number];

export const PEER_REPORT_OUTCOMES = ["done", "failed", "aborted"] as const;

export type PeerReportOutcome = (typeof PEER_REPORT_OUTCOMES)[number];

export const PEER_REPORT_ACK_DISPOSITIONS = ["accepted", "duplicate", "stale", "verified"] as const;

export type PeerReportAckDisposition = (typeof PEER_REPORT_ACK_DISPOSITIONS)[number];

const REPORT_STATUS_SET = new Set<string>(PEER_REPORT_STATUSES);
const REPORT_OUTCOME_SET = new Set<string>(PEER_REPORT_OUTCOMES);
const REPORT_STOP_BY_SET = new Set<PeerRunStopBy>([
    "person",
    "lead",
    "spend",
    "interrupt",
    "access",
    "deadline",
    "unknown",
]);
const REPORT_EPOCH_RE = /^[a-f0-9]{24}$/;
const REPORT_ID_RE = /^r1:[a-f0-9]{24}:[1-9][0-9]{0,14}$/;

const VERIFY_PAYLOAD_KEYS = new Set([
    "version",
    "kind",
    "linkId",
    "senderPeerId",
    "receiverPeerId",
]);

const STATUS_PAYLOAD_KEYS = new Set([
    "version",
    "kind",
    "reportId",
    "linkId",
    "senderPeerId",
    "receiverPeerId",
    "epoch",
    "seq",
    "sessionId",
    "status",
    "outcome",
    "stopBy",
    "occurredAt",
    "activeRuns",
]);

const ACK_VERIFY_KEYS = new Set(["version", "ok", "kind", "linkId", "disposition", "receivedAt"]);

const ACK_STATUS_KEYS = new Set([
    "version",
    "ok",
    "kind",
    "linkId",
    "reportId",
    "disposition",
    "receivedAt",
]);

/** Zero-metadata pinned-identity handshake sent by B before sharing private run metadata. */
export interface PeerReportVerifyPayload {
    readonly version: 1;
    readonly kind: "verify";
    readonly linkId: string;
    readonly senderPeerId: PeerId;
    readonly receiverPeerId: PeerId;
}

/** Bounded enum-only status/completion report for one eligible exact same-link peer-origin run. */
export interface PeerReportStatusPayload {
    readonly version: 1;
    readonly kind: "status";
    readonly reportId: string;
    readonly linkId: string;
    readonly senderPeerId: PeerId;
    readonly receiverPeerId: PeerId;
    readonly epoch: string;
    readonly seq: number;
    readonly sessionId: number;
    readonly status: PeerReportStatus;
    readonly outcome?: PeerReportOutcome;
    readonly stopBy?: PeerRunStopBy;
    readonly occurredAt: number;
    readonly activeRuns: number;
}

export type PeerReportWirePayload = PeerReportVerifyPayload | PeerReportStatusPayload;

/** Constrained signed acknowledgement returned by A for `POST /peer/v1/reports`. */
export interface PeerReportAck {
    readonly version: 1;
    readonly ok: true;
    readonly kind: "verify" | "status";
    readonly linkId: string;
    readonly reportId?: string;
    readonly disposition: PeerReportAckDisposition;
    readonly receivedAt: number;
}

export function isTerminalPeerReportStatus(status: PeerReportStatus): status is PeerReportOutcome {
    return status === "done" || status === "failed" || status === "aborted";
}

/** Build a deterministic, stable report ID from sender stream `epoch` and monotonic `seq`. */
export function buildPeerReportId(epoch: string, seq: number): string {
    if (!REPORT_EPOCH_RE.test(epoch)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid report epoch.");
    }

    const safeSeq = assertSafeNonNegativeInt(seq, "seq");

    if (safeSeq < 1) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Report seq must be >= 1.");
    }

    return `r1:${epoch}:${safeSeq}`;
}

export function validatePeerReportId(value: unknown): string {
    if (typeof value !== "string" || !REPORT_ID_RE.test(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid peer report id.");
    }

    return value;
}

/** Validate a report payload object (either `"verify"` or `"status"`) strictly and fail-closed. */
export function validatePeerReportPayload(
    raw: unknown,
    expected?: {
        readonly linkId: string;
        readonly senderPeerId: PeerId;
        readonly receiverPeerId: PeerId;
    },
): PeerReportWirePayload {
    if (!isPlainRecord(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Peer report payload must be an object.");
    }

    if (raw.version !== PEER_REPORT_PROTOCOL_VERSION) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Unsupported peer report version.");
    }

    const kind = raw.kind;

    if (kind !== "verify" && kind !== "status") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid peer report kind.");
    }

    assertAllowedKeys(
        raw,
        kind === "verify" ? VERIFY_PAYLOAD_KEYS : STATUS_PAYLOAD_KEYS,
        "Peer report payload",
    );

    if (!isLowerHex32(raw.linkId)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid peer report linkId.");
    }

    const senderPeerId = parsePeerId(raw.senderPeerId, "Report sender peer id");
    const receiverPeerId = parsePeerId(raw.receiverPeerId, "Report receiver peer id");

    if (peerIdsEqual(senderPeerId, receiverPeerId)) {
        throw new PeerProtocolError(
            "PEER_ID_MISMATCH",
            400,
            "Report sender and receiver peer ids must differ.",
        );
    }

    if (expected !== undefined) {
        if (raw.linkId !== expected.linkId) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Report linkId does not match authenticated link.",
            );
        }

        if (
            !peerIdsEqual(senderPeerId, expected.senderPeerId) ||
            !peerIdsEqual(receiverPeerId, expected.receiverPeerId)
        ) {
            throw new PeerProtocolError(
                "PEER_ID_MISMATCH",
                401,
                "Report peer identities do not match authenticated direction.",
            );
        }
    }

    if (kind === "verify") {
        return Object.freeze({
            version: 1,
            kind: "verify",
            linkId: raw.linkId,
            senderPeerId,
            receiverPeerId,
        });
    }

    if (typeof raw.epoch !== "string" || !REPORT_EPOCH_RE.test(raw.epoch)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid peer report epoch.");
    }

    const seq = assertSafeNonNegativeInt(raw.seq, "seq");

    if (seq < 1) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Report seq must be >= 1.");
    }

    const reportId = validatePeerReportId(raw.reportId);

    if (reportId !== buildPeerReportId(raw.epoch, seq)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Report id does not match epoch and sequence.",
        );
    }

    const sessionId = assertSafeNonNegativeInt(raw.sessionId, "sessionId");

    if (sessionId < 1) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Report sessionId must be >= 1.");
    }

    if (typeof raw.status !== "string" || !REPORT_STATUS_SET.has(raw.status)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid peer report status.");
    }

    const status = raw.status as PeerReportStatus;
    let outcome: PeerReportOutcome | undefined;

    if (isTerminalPeerReportStatus(status)) {
        if (typeof raw.outcome !== "string" || !REPORT_OUTCOME_SET.has(raw.outcome)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Terminal peer report requires a matching outcome.",
            );
        }

        if (raw.outcome !== status) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Terminal peer report outcome must match status.",
            );
        }

        outcome = raw.outcome as PeerReportOutcome;
    } else if (raw.outcome !== undefined) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Non-terminal peer report must not include an outcome.",
        );
    }

    let stopBy: PeerRunStopBy | undefined;

    if (raw.stopBy !== undefined) {
        if (outcome !== "aborted") {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "stopBy is only allowed on aborted terminal peer reports.",
            );
        }

        if (
            typeof raw.stopBy !== "string" ||
            !REPORT_STOP_BY_SET.has(raw.stopBy as PeerRunStopBy)
        ) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid peer report stopBy.");
        }

        stopBy = raw.stopBy as PeerRunStopBy;
    }

    const occurredAt = assertSafeNonNegativeInt(raw.occurredAt, "occurredAt");
    const activeRuns = assertSafeNonNegativeInt(
        raw.activeRuns,
        "activeRuns",
        MAX_RUNNING_SESSIONS_LIMIT,
    );

    return Object.freeze({
        version: 1,
        kind: "status",
        reportId,
        linkId: raw.linkId,
        senderPeerId,
        receiverPeerId,
        epoch: raw.epoch,
        seq,
        sessionId,
        status,
        ...(outcome === undefined ? {} : { outcome }),
        ...(stopBy === undefined ? {} : { stopBy }),
        occurredAt,
        activeRuns,
    });
}

/** Validate and encode a report payload to bounded UTF-8 JSON bytes. */
export function encodePeerReportPayload(payload: PeerReportWirePayload): Buffer {
    const validated = validatePeerReportPayload(payload);
    const bytes = Buffer.from(JSON.stringify(validated), "utf8");

    if (bytes.byteLength > MAX_PEER_REPORT_BODY_BYTES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Peer report exceeds the ${MAX_PEER_REPORT_BODY_BYTES}-byte limit.`,
        );
    }

    return bytes;
}

/** Decode and strictly validate raw `POST /peer/v1/reports` body bytes. */
export function parsePeerReportPayload(
    rawBody: Uint8Array,
    expected?: {
        readonly linkId: string;
        readonly senderPeerId: PeerId;
        readonly receiverPeerId: PeerId;
    },
): PeerReportWirePayload {
    const parsed = parseBoundedJson(rawBody, MAX_PEER_REPORT_BODY_BYTES, "Peer report");

    return validatePeerReportPayload(parsed, expected);
}

/** Validate a constrained signed acknowledgement object strictly and fail-closed. */
export function validatePeerReportAck(
    raw: unknown,
    expected?: {
        readonly kind: "verify" | "status";
        readonly linkId: string;
        readonly reportId?: string;
    },
): PeerReportAck {
    if (!isPlainRecord(raw)) {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Peer report ack must be an object.",
        );
    }

    if (raw.version !== PEER_REPORT_PROTOCOL_VERSION || raw.ok !== true) {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Invalid peer report ack envelope.",
        );
    }

    const kind = raw.kind;

    if (kind !== "verify" && kind !== "status") {
        throw new PeerProtocolError("UNVERIFIED_RESPONSE", 502, "Invalid peer report ack kind.");
    }

    try {
        assertAllowedKeys(
            raw,
            kind === "verify" ? ACK_VERIFY_KEYS : ACK_STATUS_KEYS,
            "Peer report ack",
        );
    } catch {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Peer report ack contains unexpected fields.",
        );
    }

    if (!isLowerHex32(raw.linkId)) {
        throw new PeerProtocolError("UNVERIFIED_RESPONSE", 502, "Invalid peer report ack linkId.");
    }

    let reportId: string | undefined;

    if (kind === "verify") {
        if (raw.disposition !== "verified") {
            throw new PeerProtocolError(
                "UNVERIFIED_RESPONSE",
                502,
                "Verify report ack must have disposition 'verified'.",
            );
        }
    } else {
        try {
            reportId = validatePeerReportId(raw.reportId);
        } catch {
            throw new PeerProtocolError(
                "UNVERIFIED_RESPONSE",
                502,
                "Status report ack requires a valid reportId.",
            );
        }

        if (
            raw.disposition !== "accepted" &&
            raw.disposition !== "duplicate" &&
            raw.disposition !== "stale"
        ) {
            throw new PeerProtocolError(
                "UNVERIFIED_RESPONSE",
                502,
                "Invalid status report ack disposition.",
            );
        }
    }

    let receivedAt: number;

    try {
        receivedAt = assertSafeNonNegativeInt(raw.receivedAt, "receivedAt");
    } catch {
        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Invalid peer report ack timestamp.",
        );
    }

    if (expected !== undefined) {
        if (kind !== expected.kind || raw.linkId !== expected.linkId) {
            throw new PeerProtocolError(
                "RESPONSE_MISMATCH",
                502,
                "Peer report ack does not match request kind or link.",
            );
        }

        if (
            kind === "status" &&
            expected.reportId !== undefined &&
            reportId !== expected.reportId
        ) {
            throw new PeerProtocolError(
                "RESPONSE_MISMATCH",
                502,
                "Peer report ack reportId does not match sent report.",
            );
        }
    }

    return Object.freeze({
        version: 1,
        ok: true,
        kind,
        linkId: raw.linkId,
        ...(reportId === undefined ? {} : { reportId }),
        disposition: raw.disposition as PeerReportAckDisposition,
        receivedAt,
    });
}

/** Validate and encode a constrained signed acknowledgement to bounded UTF-8 JSON bytes. */
export function encodePeerReportAck(ack: PeerReportAck): Buffer {
    const validated = validatePeerReportAck(ack);
    const bytes = Buffer.from(JSON.stringify(validated), "utf8");

    if (bytes.byteLength > MAX_PEER_REPORT_ACK_BYTES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Peer report ack exceeds the ${MAX_PEER_REPORT_ACK_BYTES}-byte limit.`,
        );
    }

    return bytes;
}

/** Decode and strictly validate raw signed acknowledgement bytes on B. */
export function parsePeerReportAck(
    rawBody: Uint8Array,
    expected?: {
        readonly kind: "verify" | "status";
        readonly linkId: string;
        readonly reportId?: string;
    },
): PeerReportAck {
    let parsed: unknown;

    try {
        parsed = parseBoundedJson(rawBody, MAX_PEER_REPORT_ACK_BYTES, "Peer report ack");
    } catch (error) {
        if (error instanceof PeerProtocolError && error.code === "SIZE_LIMIT") {
            throw error;
        }

        throw new PeerProtocolError(
            "UNVERIFIED_RESPONSE",
            502,
            "Peer report ack is malformed JSON.",
        );
    }

    return validatePeerReportAck(parsed, expected);
}
