/**
 * Strict, bounded, redacted, rotating owner audit log at `<dataDir>/x.pocket-peers/audit.jsonl`
 * (mode 0600, 5 MiB rotation keeping `audit.jsonl.1`, rules 34 and 50).
 *
 * Only allowlisted structured fields are accepted; raw payloads, headers, pairing strings, and
 * hidden owner values (`HiddenValues`) are never written.
 */
import {
    closeSync,
    constants as fsConstants,
    fsyncSync,
    openSync,
    renameSync,
    rmSync,
    writeSync,
} from "node:fs";
import { join } from "node:path";
import type { HiddenValues } from "../hidden.ts";
import { openNoFollowSync } from "../no-follow.ts";
import { normalizePeerRoute, type PeerHttpMethod } from "./endpoint.ts";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
    type Clock,
    FORBIDDEN_PEER_TEXT,
    isLowerHex32,
    isLowerHex64,
    isPlainRecord,
    MAX_AUDIT_FILE_BYTES,
    MAX_AUDIT_READ_LIMIT,
    MAX_AUDIT_REASON_CHARS,
    MAX_DISPLAY_NAME_LENGTH,
    PEER_AUDIT_FILE,
    PEER_STORAGE_DIR,
    PeerProtocolError,
    type PeerProtocolErrorCode,
    SYSTEM_CLOCK,
} from "./limits.ts";
import {
    assertPrivateRegularFd,
    ensureVerifiedPeerDir,
    errnoCode,
    fsyncDirBestEffort,
    readBoundedFd,
    verifyExistingPeerDir,
} from "./storage-fs.ts";
import type { PeerCallerRole } from "./wire.ts";

/** ANSI/VT escape sequences stripped from audit text fields. */
const TERMINAL_ESCAPES =
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*(?:\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

/** Defense-in-depth scrubbers for accidental pairing strings or credential tokens in reasons. */
const PAIRING_STRING_PATTERN = /pocket-pair-v1:[A-Za-z0-9_-]+/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const COOKIE_TOKEN_PATTERN = /\bpocket_(?:auth|push)=[^;\s]+/gi;

export type PeerAuditEvent =
    | "peers.enabled"
    | "peers.disabled"
    | "pairing.offer_created"
    | "pairing.offer_revoked"
    | "pairing.redeemed"
    | "pairing.confirmed"
    | "pairing.rejected"
    | "pairing.failed"
    | "link.outgoing_added"
    | "link.narrowed"
    | "link.limits_updated"
    | "link.agents_updated"
    | "link.endpoint_updated"
    | "link.revoked"
    | "link.expired"
    | "request.verified"
    | "request.refused"
    | "approval.decided"
    | "reports.config_updated"
    | "reports.delivered"
    | "reports.received"
    | "reports.refused";

const ALLOWED_EVENTS = new Set<string>([
    "peers.enabled",
    "peers.disabled",
    "pairing.offer_created",
    "pairing.offer_revoked",
    "pairing.redeemed",
    "pairing.confirmed",
    "pairing.rejected",
    "pairing.failed",
    "link.outgoing_added",
    "link.narrowed",
    "link.limits_updated",
    "link.agents_updated",
    "link.endpoint_updated",
    "link.revoked",
    "link.expired",
    "request.verified",
    "request.refused",
    "approval.decided",
    "reports.config_updated",
    "reports.delivered",
    "reports.received",
    "reports.refused",
]);

export type PeerAuditOp =
    | "peer.descriptor"
    | "peer.pair"
    | "peer.probe"
    | "peer.unlink"
    | "peer.sessions.list"
    | "peer.sessions.entries"
    | "peer.sessions.start"
    | "peer.sessions.message"
    | "peer.sessions.stop"
    | "peer.sessions.archive"
    | "peer.sessions.transfer"
    | "peer.events"
    | "peer.folders"
    | "peer.models"
    | "peer.spend"
    | "peer.approvals.list"
    | "peer.approvals.decide"
    | "peer.reports.deliver"
    | "peer.unknown";

const ALLOWED_AUDIT_OPS = new Set<string>([
    "peer.descriptor",
    "peer.pair",
    "peer.probe",
    "peer.unlink",
    "peer.sessions.list",
    "peer.sessions.entries",
    "peer.sessions.start",
    "peer.sessions.message",
    "peer.sessions.stop",
    "peer.sessions.archive",
    "peer.sessions.transfer",
    "peer.events",
    "peer.folders",
    "peer.models",
    "peer.spend",
    "peer.approvals.list",
    "peer.approvals.decide",
    "peer.reports.deliver",
    "peer.unknown",
]);

const ALLOWED_INPUT_KEYS = new Set([
    "event",
    "op",
    "direction",
    "linkId",
    "offerId",
    "peerId",
    "peerName",
    "role",
    "method",
    "path",
    "code",
    "reason",
]);

export interface PeerAuditInput {
    readonly event: PeerAuditEvent;
    readonly op?: PeerAuditOp;
    readonly direction?: "incoming" | "outgoing";
    readonly linkId?: string;
    readonly offerId?: string;
    readonly peerId?: string;
    readonly peerName?: string;
    readonly role?: PeerCallerRole;
    readonly method?: PeerHttpMethod;
    readonly path?: string;
    readonly code?: PeerProtocolErrorCode;
    readonly reason?: string;
}

export interface PeerAuditRecord extends PeerAuditInput {
    readonly at: string;
}

export interface PeerAuditLogOptions {
    readonly dataDir: string;
    readonly clock?: Clock;
    readonly hiddenValues?: Pick<HiddenValues, "replace">;
    /** Rotation threshold in bytes (defaults to 5 MiB; lowerable in tests). */
    readonly maxFileBytes?: number;
}

/** Path to `<dataDir>/x.pocket-peers/audit.jsonl`. */
export function peerAuditPath(dataDir: string): string {
    return join(dataDir, PEER_STORAGE_DIR, PEER_AUDIT_FILE);
}

function cleanAuditText(
    value: string,
    maxChars: number,
    hiddenValues?: Pick<HiddenValues, "replace">,
): string {
    let out = hiddenValues ? hiddenValues.replace(value, 0) : value;

    out = out.replace(TERMINAL_ESCAPES, "");
    out = out.replace(/[\r\n\t]+/g, " ");
    out = out.replace(new RegExp(FORBIDDEN_PEER_TEXT.source, "gu"), "");
    out = out.replace(PAIRING_STRING_PATTERN, "[redacted-pairing]");
    out = out.replace(BEARER_PATTERN, "Bearer [redacted]");
    out = out.replace(COOKIE_TOKEN_PATTERN, "[redacted-cookie]");

    if (hiddenValues) {
        // Re-run redaction in case an escape sequence sat inside a hidden value.
        out = hiddenValues.replace(out, 0);
    }

    out = out.trim();

    if ([...out].length > maxChars) {
        out = [...out].slice(0, maxChars).join("");
    }

    return out;
}

function assertNotSymlinkOrInsecure(
    filePath: string,
    label: string,
): { exists: boolean; size: number } {
    try {
        const fd = openNoFollowSync(filePath);

        try {
            const stat = assertPrivateRegularFd(fd, "STORAGE_DAMAGED", label);

            return { exists: true, size: stat.size };
        } finally {
            closeSync(fd);
        }
    } catch (error) {
        if (error instanceof PeerProtocolError) {
            throw error;
        }

        if (errnoCode(error) === "ENOENT") {
            return { exists: false, size: 0 };
        }

        throw new PeerProtocolError("STORAGE_DAMAGED", 503, `${label} cannot be opened safely.`);
    }
}

export class PeerAuditLog {
    readonly #dataDir: string;
    readonly #clock: Clock;
    readonly #hiddenValues: Pick<HiddenValues, "replace"> | undefined;
    readonly #maxFileBytes: number;

    constructor(options: PeerAuditLogOptions) {
        this.#dataDir = options.dataDir;
        this.#clock = options.clock ?? SYSTEM_CLOCK;
        this.#hiddenValues = options.hiddenValues;
        this.#maxFileBytes = assertSafeNonNegativeInt(
            options.maxFileBytes ?? MAX_AUDIT_FILE_BYTES,
            "maxFileBytes",
            MAX_AUDIT_FILE_BYTES,
        );

        if (this.#maxFileBytes < 256) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Audit maxFileBytes must be at least 256 bytes.",
            );
        }
    }

    /** Format, validate, redact, and append one structured audit record. Rotates at `maxFileBytes`. */
    record(input: PeerAuditInput): PeerAuditRecord {
        if (!isPlainRecord(input)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Audit entry must be a plain object.",
            );
        }

        assertAllowedKeys(input, ALLOWED_INPUT_KEYS, "Audit entry");

        if (typeof input.event !== "string" || !ALLOWED_EVENTS.has(input.event)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Unknown peer audit event.");
        }

        const nowMs = assertSafeNonNegativeInt(this.#clock.now(), "Timestamp");
        const entry: Record<string, string> = {
            at: new Date(nowMs).toISOString(),
            event: input.event,
        };

        if (input.op !== undefined) {
            if (typeof input.op !== "string" || !ALLOWED_AUDIT_OPS.has(input.op)) {
                throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid audit operation label.");
            }

            entry.op = input.op;
        }

        if (input.direction !== undefined) {
            if (input.direction !== "incoming" && input.direction !== "outgoing") {
                throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid audit direction.");
            }

            entry.direction = input.direction;
        }

        if (input.linkId !== undefined) {
            if (!isLowerHex32(input.linkId)) {
                throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid audit linkId.");
            }

            entry.linkId = input.linkId;
        }

        if (input.offerId !== undefined) {
            if (!isLowerHex32(input.offerId)) {
                throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid audit offerId.");
            }

            entry.offerId = input.offerId;
        }

        if (input.peerId !== undefined) {
            if (!isLowerHex64(input.peerId)) {
                throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid audit peerId.");
            }

            entry.peerId = input.peerId;
        }

        if (input.peerName !== undefined) {
            const cleaned = cleanAuditText(
                String(input.peerName),
                MAX_DISPLAY_NAME_LENGTH,
                this.#hiddenValues,
            );

            if (cleaned !== "") {
                entry.peerName = cleaned;
            }
        }

        if (input.role !== undefined) {
            if (input.role !== "person" && input.role !== "agent") {
                throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid audit role.");
            }

            entry.role = input.role;
        }

        if (input.method !== undefined) {
            if (input.method !== "GET" && input.method !== "POST") {
                throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid audit method.");
            }

            entry.method = input.method;
        }

        if (input.path !== undefined) {
            const route = normalizePeerRoute(input.method ?? "GET", input.path, "");

            entry.path = route.path;
        }

        if (input.code !== undefined) {
            if (typeof input.code !== "string" || !/^[A-Z0-9_]{1,48}$/.test(input.code)) {
                throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid audit error code.");
            }

            entry.code = input.code;
        }

        if (input.reason !== undefined) {
            const cleaned = cleanAuditText(
                String(input.reason),
                MAX_AUDIT_REASON_CHARS,
                this.#hiddenValues,
            );

            if (cleaned !== "") {
                entry.reason = cleaned;
            }
        }

        const line = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
        const peerDir = ensureVerifiedPeerDir(this.#dataDir, "STORAGE_DAMAGED");
        const activePath = join(peerDir, PEER_AUDIT_FILE);
        const backupPath = `${activePath}.1`;
        const current = assertNotSymlinkOrInsecure(activePath, "Peer audit log");

        if (current.exists && current.size + line.byteLength > this.#maxFileBytes) {
            const backup = assertNotSymlinkOrInsecure(backupPath, "Rotated peer audit log");

            if (backup.exists) {
                rmSync(backupPath, { force: true });
            }

            renameSync(activePath, backupPath);
            fsyncDirBestEffort(peerDir);
        }

        const flags =
            fsConstants.O_WRONLY |
            fsConstants.O_APPEND |
            fsConstants.O_CREAT |
            (fsConstants.O_NOFOLLOW ?? 0);
        let fd: number;

        try {
            fd = openSync(activePath, flags, 0o600);
        } catch {
            throw new PeerProtocolError(
                "STORAGE_DAMAGED",
                503,
                "Peer audit log cannot be opened for append.",
            );
        }

        try {
            assertPrivateRegularFd(fd, "STORAGE_DAMAGED", "Peer audit log");

            let offset = 0;

            while (offset < line.length) {
                offset += writeSync(fd, line, offset, line.length - offset);
            }

            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }

        return Object.freeze(entry as unknown as PeerAuditRecord);
    }

    /** Read newest-first recent audit records across `audit.jsonl` and `audit.jsonl.1` (bounded). */
    readRecent(limit = 200): readonly PeerAuditRecord[] {
        const cap = Math.min(
            Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 200),
            MAX_AUDIT_READ_LIMIT,
        );

        if (verifyExistingPeerDir(this.#dataDir, "STORAGE_DAMAGED") === "missing") {
            return [];
        }

        const activePath = peerAuditPath(this.#dataDir);
        const backupPath = `${activePath}.1`;
        const records: PeerAuditRecord[] = [];
        const maxReadBytes = this.#maxFileBytes + 4096;

        for (const filePath of [activePath, backupPath]) {
            if (records.length >= cap) {
                break;
            }

            let fd: number;

            try {
                fd = openNoFollowSync(filePath);
            } catch (error) {
                if (errnoCode(error) === "ENOENT") {
                    continue;
                }

                throw new PeerProtocolError(
                    "STORAGE_DAMAGED",
                    503,
                    "Peer audit log cannot be opened safely.",
                );
            }

            let raw: Buffer;

            try {
                const stat = assertPrivateRegularFd(fd, "STORAGE_DAMAGED", "Peer audit log");

                if (stat.size > maxReadBytes) {
                    throw new PeerProtocolError(
                        "STORAGE_DAMAGED",
                        503,
                        "Peer audit log exceeds maximum bounded read size.",
                    );
                }

                raw = readBoundedFd(fd, maxReadBytes, "STORAGE_DAMAGED", "Peer audit log");
            } finally {
                closeSync(fd);
            }

            const lines = raw
                .toString("utf8")
                .split("\n")
                .filter((line) => line.length > 0);

            for (let index = lines.length - 1; index >= 0 && records.length < cap; index -= 1) {
                try {
                    const parsed = JSON.parse(lines[index]!) as unknown;

                    if (
                        isPlainRecord(parsed) &&
                        typeof parsed.at === "string" &&
                        typeof parsed.event === "string" &&
                        ALLOWED_EVENTS.has(parsed.event)
                    ) {
                        records.push(Object.freeze(parsed as unknown as PeerAuditRecord));
                    }
                } catch {
                    // Ignore an incomplete trailing line after a crash while keeping valid lines.
                }
            }
        }

        return records;
    }
}
