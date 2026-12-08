/**
 * A-side persisted local receive opt-in and deduplicated monotonic report inbox at
 * `<dataDir>/x.pocket-peers/reports-inbox.json` (mode 0600).
 *
 * Security invariants:
 * - Off by default (`enabled: false`) for every link; zero disk writes until `setReceiveEnabled`
 *   or `ingestReport` is called.
 * - Bound to `localPeerId`: fails closed with `STORAGE_DAMAGED` on corrupt JSON, unexpected keys,
 *   symlink, bad permissions, oversize file, or `localPeerId` mismatch so identity replacement
 *   never inherits stale report state.
 * - Local receive opt-in never dials B and never touches `links.json`.
 * - Disabling receive opt-in immediately clears visible sessions and recent reports and causes
 *   subsequent `verifyHandshake` / `ingestReport` calls to fail closed with `REPORTS_DISABLED`.
 * - Deduplicates persisted `reportId` values across restarts and prevents stale status regressions
 *   per `(linkId, sessionId)` with bounded retention and per-link caps.
 */
import { join } from "node:path";
import type { PeerRunStopBy } from "../docs.ts";
import { parsePeerId, type PeerId, peerIdsEqual } from "./identity.ts";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
    type Clock,
    isLowerHex32,
    isPlainRecord,
    MAX_OUTGOING_LINKS,
    MAX_PEER_REPORTS_INBOX_BYTES,
    MAX_RUNNING_SESSIONS_LIMIT,
    parseBoundedJson,
    PEER_REPORTS_INBOX_FILE,
    PEER_STORAGE_DIR,
    PeerProtocolError,
    SYSTEM_CLOCK,
} from "./limits.ts";
import {
    buildPeerReportId,
    isTerminalPeerReportStatus,
    PEER_REPORT_STATUSES,
    type PeerReportAck,
    type PeerReportOutcome,
    type PeerReportStatus,
    type PeerReportStatusPayload,
    validatePeerReportAck,
    validatePeerReportId,
    validatePeerReportPayload,
} from "./reports-codec.ts";
import { atomicWritePrivateFile, readBoundedPrivateFile } from "./storage-fs.ts";

export const MAX_REPORT_SEEN_IDS_PER_LINK = 256;
export const MAX_REPORT_SESSIONS_PER_LINK = 64;
export const MAX_REPORT_RECENT_PER_LINK = 32;
export const REPORT_RETENTION_MS = 7 * 24 * 3_600_000;

const REPORT_EPOCH_RE = /^[a-f0-9]{24}$/;
const REPORT_STATUS_SET = new Set<string>(PEER_REPORT_STATUSES);
const REPORT_STOP_BY_SET = new Set<PeerRunStopBy>([
    "person",
    "lead",
    "spend",
    "interrupt",
    "access",
    "deadline",
    "unknown",
]);

const FILE_KEYS = new Set(["version", "localPeerId", "links"]);
const LINK_RECORD_KEYS = new Set([
    "linkId",
    "peerId",
    "enabled",
    "enabledAt",
    "sessions",
    "recent",
    "seenIds",
]);
const SESSION_REPORT_KEYS = new Set([
    "reportId",
    "sessionId",
    "status",
    "outcome",
    "stopBy",
    "occurredAt",
    "receivedAt",
    "seq",
    "epoch",
]);
const RECENT_ENTRY_KEYS = new Set([
    "reportId",
    "sessionId",
    "status",
    "outcome",
    "stopBy",
    "occurredAt",
    "receivedAt",
    "activeRuns",
]);
const SEEN_ID_KEYS = new Set(["reportId", "receivedAt"]);

export interface PeerReceivedSessionReport {
    readonly reportId: string;
    readonly sessionId: number;
    readonly status: PeerReportStatus;
    readonly outcome: PeerReportOutcome | null;
    readonly stopBy: PeerRunStopBy | null;
    readonly occurredAt: number;
    readonly receivedAt: number;
    readonly seq: number;
    readonly epoch: string;
}

export interface PeerReceivedReportEntry {
    readonly reportId: string;
    readonly sessionId: number;
    readonly status: PeerReportStatus;
    readonly outcome: PeerReportOutcome | null;
    readonly stopBy: PeerRunStopBy | null;
    readonly occurredAt: number;
    readonly receivedAt: number;
    readonly activeRuns: number;
}

export interface PeerReportReceiveView {
    readonly enabled: boolean;
    readonly enabledAt: number | null;
    readonly latest: PeerReceivedReportEntry | null;
    readonly sessions: readonly PeerReceivedSessionReport[];
    readonly recent: readonly PeerReceivedReportEntry[];
}

export interface PeerReportsInboxOptions {
    readonly dataDir: string;
    readonly localPeerId: PeerId;
    readonly clock?: Clock;
    readonly retentionMs?: number;
    readonly maxSeenPerLink?: number;
    readonly maxSessionsPerLink?: number;
    readonly maxRecentPerLink?: number;
}

export interface IngestPeerReportResult {
    readonly ack: PeerReportAck;
    readonly view: PeerReportReceiveView;
}

interface StoredSeenReportId {
    readonly reportId: string;
    readonly receivedAt: number;
}

interface StoredLinkInboxRecord {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly enabled: boolean;
    readonly enabledAt: number | null;
    readonly sessions: readonly PeerReceivedSessionReport[];
    readonly recent: readonly PeerReceivedReportEntry[];
    readonly seenIds: readonly StoredSeenReportId[];
}

const DISABLED_VIEW: PeerReportReceiveView = Object.freeze({
    enabled: false,
    enabledAt: null,
    latest: null,
    sessions: Object.freeze([]),
    recent: Object.freeze([]),
});

/** Path to `<dataDir>/x.pocket-peers/reports-inbox.json`. */
export function peerReportsInboxPath(dataDir: string): string {
    return join(dataDir, PEER_STORAGE_DIR, PEER_REPORTS_INBOX_FILE);
}

function damagedInbox(message: string): never {
    throw new PeerProtocolError("STORAGE_DAMAGED", 503, message);
}

function assertPositiveInt(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
    const safe = assertSafeNonNegativeInt(value, label, max);

    if (safe < 1) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must be >= 1.`);
    }

    return safe;
}

function parseStoredOutcomeAndStopBy(
    status: PeerReportStatus,
    rawOutcome: unknown,
    rawStopBy: unknown,
): { readonly outcome: PeerReportOutcome | null; readonly stopBy: PeerRunStopBy | null } {
    let outcome: PeerReportOutcome | null;

    if (isTerminalPeerReportStatus(status)) {
        if (rawOutcome !== status) {
            throw new Error("Terminal report outcome must match status.");
        }

        outcome = status;
    } else {
        if (rawOutcome !== null) {
            throw new Error("Non-terminal report outcome must be null.");
        }

        outcome = null;
    }

    let stopBy: PeerRunStopBy | null;

    if (rawStopBy === null) {
        stopBy = null;
    } else if (
        outcome === "aborted" &&
        typeof rawStopBy === "string" &&
        REPORT_STOP_BY_SET.has(rawStopBy as PeerRunStopBy)
    ) {
        stopBy = rawStopBy as PeerRunStopBy;
    } else {
        throw new Error("Invalid stored report stopBy.");
    }

    return { outcome, stopBy };
}

function parseStoredSessionReport(raw: unknown): PeerReceivedSessionReport {
    if (!isPlainRecord(raw)) {
        damagedInbox("Stored session report must be an object.");
    }

    try {
        assertAllowedKeys(raw, SESSION_REPORT_KEYS, "Stored session report");

        if (typeof raw.epoch !== "string" || !REPORT_EPOCH_RE.test(raw.epoch)) {
            throw new Error("Invalid session report epoch.");
        }

        const seq = assertPositiveInt(raw.seq, "seq");
        const reportId = validatePeerReportId(raw.reportId);

        if (reportId !== buildPeerReportId(raw.epoch, seq)) {
            throw new Error("Session report id does not match epoch and seq.");
        }

        const sessionId = assertPositiveInt(raw.sessionId, "sessionId");

        if (typeof raw.status !== "string" || !REPORT_STATUS_SET.has(raw.status)) {
            throw new Error("Invalid session report status.");
        }

        const status = raw.status as PeerReportStatus;
        const { outcome, stopBy } = parseStoredOutcomeAndStopBy(status, raw.outcome, raw.stopBy);
        const occurredAt = assertSafeNonNegativeInt(raw.occurredAt, "occurredAt");
        const receivedAt = assertSafeNonNegativeInt(raw.receivedAt, "receivedAt");

        return Object.freeze({
            reportId,
            sessionId,
            status,
            outcome,
            stopBy,
            occurredAt,
            receivedAt,
            seq,
            epoch: raw.epoch,
        });
    } catch {
        damagedInbox("Stored session report record is damaged.");
    }
}

function parseStoredRecentEntry(raw: unknown): PeerReceivedReportEntry {
    if (!isPlainRecord(raw)) {
        damagedInbox("Stored recent report entry must be an object.");
    }

    try {
        assertAllowedKeys(raw, RECENT_ENTRY_KEYS, "Stored recent report entry");

        const reportId = validatePeerReportId(raw.reportId);
        const sessionId = assertPositiveInt(raw.sessionId, "sessionId");

        if (typeof raw.status !== "string" || !REPORT_STATUS_SET.has(raw.status)) {
            throw new Error("Invalid recent report status.");
        }

        const status = raw.status as PeerReportStatus;
        const { outcome, stopBy } = parseStoredOutcomeAndStopBy(status, raw.outcome, raw.stopBy);
        const occurredAt = assertSafeNonNegativeInt(raw.occurredAt, "occurredAt");
        const receivedAt = assertSafeNonNegativeInt(raw.receivedAt, "receivedAt");
        const activeRuns = assertSafeNonNegativeInt(
            raw.activeRuns,
            "activeRuns",
            MAX_RUNNING_SESSIONS_LIMIT,
        );

        return Object.freeze({
            reportId,
            sessionId,
            status,
            outcome,
            stopBy,
            occurredAt,
            receivedAt,
            activeRuns,
        });
    } catch {
        damagedInbox("Stored recent report entry is damaged.");
    }
}

function parseStoredSeenId(raw: unknown): StoredSeenReportId {
    if (!isPlainRecord(raw)) {
        damagedInbox("Stored seen report id must be an object.");
    }

    try {
        assertAllowedKeys(raw, SEEN_ID_KEYS, "Stored seen report id");

        const reportId = validatePeerReportId(raw.reportId);
        const receivedAt = assertSafeNonNegativeInt(raw.receivedAt, "receivedAt");

        return Object.freeze({ reportId, receivedAt });
    } catch {
        damagedInbox("Stored seen report id record is damaged.");
    }
}

function parseStoredLinkRecord(
    raw: unknown,
    localPeerId: PeerId,
    caps: {
        readonly maxSessionsPerLink: number;
        readonly maxRecentPerLink: number;
        readonly maxSeenPerLink: number;
    },
): StoredLinkInboxRecord {
    if (!isPlainRecord(raw)) {
        damagedInbox("Stored link inbox record must be an object.");
    }

    try {
        assertAllowedKeys(raw, LINK_RECORD_KEYS, "Stored link inbox record");

        if (!isLowerHex32(raw.linkId)) {
            throw new Error("Invalid linkId.");
        }

        const peerId = parsePeerId(raw.peerId, "Stored peer id");

        if (peerIdsEqual(peerId, localPeerId)) {
            throw new Error("Self-link is forbidden.");
        }

        if (typeof raw.enabled !== "boolean") {
            throw new Error("Invalid enabled flag.");
        }

        let enabledAt: number | null;

        if (raw.enabled) {
            enabledAt = assertSafeNonNegativeInt(raw.enabledAt, "enabledAt");
        } else {
            if (raw.enabledAt !== null) {
                throw new Error("Disabled link must have null enabledAt.");
            }

            enabledAt = null;
        }

        if (
            !Array.isArray(raw.sessions) ||
            !Array.isArray(raw.recent) ||
            !Array.isArray(raw.seenIds)
        ) {
            throw new Error("Link inbox collections must be arrays.");
        }

        if (
            raw.sessions.length > caps.maxSessionsPerLink ||
            raw.recent.length > caps.maxRecentPerLink ||
            raw.seenIds.length > caps.maxSeenPerLink
        ) {
            throw new Error("Link inbox collection exceeds configured cap.");
        }

        if (!raw.enabled && (raw.sessions.length > 0 || raw.recent.length > 0)) {
            throw new Error("Disabled link must not retain visible reports.");
        }

        const seenSessionIds = new Set<number>();
        const sessions: PeerReceivedSessionReport[] = [];

        for (const item of raw.sessions) {
            const session = parseStoredSessionReport(item);

            if (seenSessionIds.has(session.sessionId)) {
                throw new Error("Duplicate sessionId in stored link inbox.");
            }

            seenSessionIds.add(session.sessionId);
            sessions.push(session);
        }

        const recent: PeerReceivedReportEntry[] = [];

        for (const item of raw.recent) {
            recent.push(parseStoredRecentEntry(item));
        }

        const seenReportIdSet = new Set<string>();
        const seenIds: StoredSeenReportId[] = [];

        for (const item of raw.seenIds) {
            const entry = parseStoredSeenId(item);

            if (seenReportIdSet.has(entry.reportId)) {
                throw new Error("Duplicate reportId in stored seenIds.");
            }

            seenReportIdSet.add(entry.reportId);
            seenIds.push(entry);
        }

        return Object.freeze({
            linkId: raw.linkId,
            peerId,
            enabled: raw.enabled,
            enabledAt,
            sessions: Object.freeze(sessions),
            recent: Object.freeze(recent),
            seenIds: Object.freeze(seenIds),
        });
    } catch (error) {
        if (error instanceof PeerProtocolError && error.code === "STORAGE_DAMAGED") {
            throw error;
        }

        damagedInbox("Stored link inbox record is damaged.");
    }
}

export class PeerReportsInbox {
    readonly #dataDir: string;
    readonly #localPeerId: PeerId;
    readonly #clock: Clock;
    readonly #retentionMs: number;
    readonly #maxSeenPerLink: number;
    readonly #maxSessionsPerLink: number;
    readonly #maxRecentPerLink: number;
    #links = new Map<string, StoredLinkInboxRecord>();
    #maxObservedNowMs = 0;
    #disposed = false;

    constructor(options: PeerReportsInboxOptions) {
        this.#dataDir = options.dataDir;
        this.#localPeerId = parsePeerId(options.localPeerId, "Local peer id");
        this.#clock = options.clock ?? SYSTEM_CLOCK;
        this.#retentionMs =
            options.retentionMs === undefined
                ? REPORT_RETENTION_MS
                : assertPositiveInt(options.retentionMs, "retentionMs");
        this.#maxSeenPerLink =
            options.maxSeenPerLink === undefined
                ? MAX_REPORT_SEEN_IDS_PER_LINK
                : assertPositiveInt(options.maxSeenPerLink, "maxSeenPerLink");
        this.#maxSessionsPerLink =
            options.maxSessionsPerLink === undefined
                ? MAX_REPORT_SESSIONS_PER_LINK
                : assertPositiveInt(options.maxSessionsPerLink, "maxSessionsPerLink");
        this.#maxRecentPerLink =
            options.maxRecentPerLink === undefined
                ? MAX_REPORT_RECENT_PER_LINK
                : assertPositiveInt(options.maxRecentPerLink, "maxRecentPerLink");
        this.#load();
    }

    /** Toggle A's local receive opt-in for an outgoing link without dialing B or touching `links.json`. */
    setReceiveEnabled(input: {
        readonly linkId: string;
        readonly peerId: PeerId;
        readonly enabled: boolean;
    }): PeerReportReceiveView {
        this.#assertLive();

        if (!isLowerHex32(input.linkId)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid peer linkId.");
        }

        const peerId = parsePeerId(input.peerId, "Peer id");

        if (peerIdsEqual(peerId, this.#localPeerId)) {
            throw new PeerProtocolError("SELF_PAIRING", 400, "Self-links are forbidden.");
        }

        if (typeof input.enabled !== "boolean") {
            throw new PeerProtocolError("INVALID_INPUT", 400, "enabled must be a boolean.");
        }

        const now = this.#now();
        const existing = this.#links.get(input.linkId);

        if (!input.enabled) {
            if (existing === undefined) {
                return DISABLED_VIEW;
            }

            const nextLinks = new Map(this.#links);

            nextLinks.delete(input.linkId);
            this.#commit(nextLinks);

            return DISABLED_VIEW;
        }

        if (existing !== undefined && existing.enabled && peerIdsEqual(existing.peerId, peerId)) {
            return this.#toView(existing, now);
        }

        if (existing === undefined && this.#links.size >= MAX_OUTGOING_LINKS) {
            throw new PeerProtocolError(
                "LINK_CAPACITY",
                409,
                `At most ${MAX_OUTGOING_LINKS} peer report inbox links may be stored.`,
            );
        }

        const created: StoredLinkInboxRecord = Object.freeze({
            linkId: input.linkId,
            peerId,
            enabled: true,
            enabledAt: now,
            sessions: Object.freeze([]),
            recent: Object.freeze([]),
            seenIds: Object.freeze([]),
        });
        const nextLinks = new Map(this.#links);

        nextLinks.set(input.linkId, created);
        this.#commit(nextLinks);

        return this.#toView(created, now);
    }

    /** Completely purge a link's config, visible reports, and seenIds (e.g. on revoke/expiry). */
    purgeLink(linkId: string): boolean {
        this.#assertLive();

        if (!this.#links.has(linkId)) {
            return false;
        }

        const nextLinks = new Map(this.#links);

        nextLinks.delete(linkId);
        this.#commit(nextLinks);

        return true;
    }

    /** Verify B's zero-metadata handshake against A's local receive opt-in and pinned peerId. */
    verifyHandshake(input: {
        readonly linkId: string;
        readonly senderPeerId: PeerId;
    }): PeerReportAck {
        this.#assertLive();

        if (!isLowerHex32(input.linkId)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid peer linkId.");
        }

        const senderPeerId = parsePeerId(input.senderPeerId, "Report sender peer id");
        const stored = this.#links.get(input.linkId);

        if (stored === undefined || !stored.enabled) {
            throw new PeerProtocolError(
                "REPORTS_DISABLED",
                403,
                "Peer status reports are disabled for this link.",
            );
        }

        if (!peerIdsEqual(senderPeerId, stored.peerId)) {
            throw new PeerProtocolError(
                "PEER_ID_MISMATCH",
                401,
                "Report sender peer identity does not match link.",
            );
        }

        const now = this.#now();

        return validatePeerReportAck({
            version: 1,
            ok: true,
            kind: "verify",
            linkId: input.linkId,
            disposition: "verified",
            receivedAt: now,
        });
    }

    /** Ingest a verified `"status"` report with persisted dedup, stale-regression protection, and retention pruning. */
    ingestReport(input: {
        readonly payload: PeerReportStatusPayload;
        readonly expectedPeerId: PeerId;
    }): IngestPeerReportResult {
        this.#assertLive();

        const expectedPeerId = parsePeerId(input.expectedPeerId, "Expected sender peer id");
        const validated = validatePeerReportPayload(input.payload);

        if (validated.kind !== "status") {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "ingestReport requires a status report payload.",
            );
        }

        const stored = this.#links.get(validated.linkId);

        if (stored === undefined || !stored.enabled) {
            throw new PeerProtocolError(
                "REPORTS_DISABLED",
                403,
                "Peer status reports are disabled for this link.",
            );
        }

        if (
            !peerIdsEqual(validated.receiverPeerId, this.#localPeerId) ||
            !peerIdsEqual(validated.senderPeerId, expectedPeerId) ||
            !peerIdsEqual(stored.peerId, expectedPeerId)
        ) {
            throw new PeerProtocolError(
                "PEER_ID_MISMATCH",
                401,
                "Report peer identity does not match link.",
            );
        }

        const now = this.#now();
        const { record: pruned, changed: prunedChanged } = this.#pruneRecord(stored, now);
        const alreadySeen = pruned.seenIds.some((entry) => entry.reportId === validated.reportId);

        if (alreadySeen) {
            if (prunedChanged) {
                const nextLinks = new Map(this.#links);

                nextLinks.set(validated.linkId, pruned);
                this.#commit(nextLinks);
            }

            const ack = validatePeerReportAck({
                version: 1,
                ok: true,
                kind: "status",
                linkId: validated.linkId,
                reportId: validated.reportId,
                disposition: "duplicate",
                receivedAt: now,
            });

            return Object.freeze({
                ack,
                view: this.#toView(pruned, now),
            });
        }

        const prev = pruned.sessions.find((session) => session.sessionId === validated.sessionId);
        const isStale =
            prev !== undefined &&
            ((validated.epoch === prev.epoch && validated.seq <= prev.seq) ||
                (validated.epoch !== prev.epoch && validated.occurredAt < prev.occurredAt) ||
                (validated.epoch !== prev.epoch &&
                    validated.occurredAt === prev.occurredAt &&
                    isTerminalPeerReportStatus(prev.status) &&
                    !isTerminalPeerReportStatus(validated.status)));
        const nextSeenIds = Object.freeze(
            [
                ...pruned.seenIds,
                Object.freeze({ reportId: validated.reportId, receivedAt: now }),
            ].slice(-this.#maxSeenPerLink),
        );

        if (isStale) {
            const updated: StoredLinkInboxRecord = Object.freeze({
                ...pruned,
                seenIds: nextSeenIds,
            });
            const nextLinks = new Map(this.#links);

            nextLinks.set(validated.linkId, updated);
            this.#commit(nextLinks);

            const ack = validatePeerReportAck({
                version: 1,
                ok: true,
                kind: "status",
                linkId: validated.linkId,
                reportId: validated.reportId,
                disposition: "stale",
                receivedAt: now,
            });

            return Object.freeze({
                ack,
                view: this.#toView(updated, now),
            });
        }

        const nextSession: PeerReceivedSessionReport = Object.freeze({
            reportId: validated.reportId,
            sessionId: validated.sessionId,
            status: validated.status,
            outcome: validated.outcome ?? null,
            stopBy: validated.stopBy ?? null,
            occurredAt: validated.occurredAt,
            receivedAt: now,
            seq: validated.seq,
            epoch: validated.epoch,
        });
        const otherSessions = pruned.sessions.filter(
            (session) => session.sessionId !== validated.sessionId,
        );
        const sortedSessions = [nextSession, ...otherSessions]
            .sort((a, b) => b.receivedAt - a.receivedAt)
            .slice(0, this.#maxSessionsPerLink);
        const nextRecentEntry: PeerReceivedReportEntry = Object.freeze({
            reportId: validated.reportId,
            sessionId: validated.sessionId,
            status: validated.status,
            outcome: validated.outcome ?? null,
            stopBy: validated.stopBy ?? null,
            occurredAt: validated.occurredAt,
            receivedAt: now,
            activeRuns: validated.activeRuns,
        });
        const nextRecent = [nextRecentEntry, ...pruned.recent].slice(0, this.#maxRecentPerLink);
        const updated: StoredLinkInboxRecord = Object.freeze({
            ...pruned,
            sessions: Object.freeze(sortedSessions),
            recent: Object.freeze(nextRecent),
            seenIds: nextSeenIds,
        });
        const nextLinks = new Map(this.#links);

        nextLinks.set(validated.linkId, updated);
        this.#commit(nextLinks);

        const ack = validatePeerReportAck({
            version: 1,
            ok: true,
            kind: "status",
            linkId: validated.linkId,
            reportId: validated.reportId,
            disposition: "accepted",
            receivedAt: now,
        });

        return Object.freeze({
            ack,
            view: this.#toView(updated, now),
        });
    }

    /** Return the current receive view for one outgoing link, purging stale state on peerId mismatch. */
    getLinkView(linkId: string, activeLink?: { readonly peerId: PeerId }): PeerReportReceiveView {
        this.#assertLive();

        const stored = this.#links.get(linkId);

        if (stored === undefined) {
            return DISABLED_VIEW;
        }

        if (activeLink !== undefined) {
            const activePeerId = parsePeerId(activeLink.peerId, "Active link peer id");

            if (!peerIdsEqual(stored.peerId, activePeerId)) {
                this.purgeLink(linkId);

                return DISABLED_VIEW;
            }
        }

        return this.#toView(stored, this.#now());
    }

    /** Return receive views keyed by `linkId` for all active outgoing links, purging orphans/mismatches. */
    listViews(
        activeOutgoingLinks: readonly { readonly linkId: string; readonly peerId: PeerId }[],
    ): Readonly<Record<string, PeerReportReceiveView>> {
        this.#assertLive();

        const activeMap = new Map<string, PeerId>();

        for (const link of activeOutgoingLinks) {
            if (!isLowerHex32(link.linkId)) {
                throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid peer linkId.");
            }

            const peerId = parsePeerId(link.peerId, "Active link peer id");

            activeMap.set(link.linkId, peerId);
        }

        const toPurge: string[] = [];

        for (const [linkId, stored] of this.#links) {
            const activePeerId = activeMap.get(linkId);

            if (activePeerId === undefined || !peerIdsEqual(stored.peerId, activePeerId)) {
                toPurge.push(linkId);
            }
        }

        if (toPurge.length > 0) {
            const nextLinks = new Map(this.#links);

            for (const linkId of toPurge) {
                nextLinks.delete(linkId);
            }

            this.#commit(nextLinks);
        }

        const now = this.#now();
        const views: Record<string, PeerReportReceiveView> = {};

        for (const linkId of activeMap.keys()) {
            views[linkId] = this.#toView(this.#links.get(linkId), now);
        }

        return Object.freeze(views);
    }

    /** Mark disposed and clear all in-memory state without writing to disk. */
    dispose(): void {
        this.#disposed = true;
        this.#links.clear();
    }

    #assertLive(): void {
        if (this.#disposed) {
            throw new PeerProtocolError(
                "PEERS_DISABLED",
                404,
                "Peer reports inbox has been disposed.",
            );
        }
    }

    #now(): number {
        const raw = assertSafeNonNegativeInt(this.#clock.now(), "Timestamp");

        if (raw > this.#maxObservedNowMs) {
            this.#maxObservedNowMs = raw;
        }

        return this.#maxObservedNowMs;
    }

    #isExpired(receivedAt: number, now: number): boolean {
        return now > receivedAt && now - receivedAt > this.#retentionMs;
    }

    #pruneRecord(
        record: StoredLinkInboxRecord,
        now: number,
    ): { readonly record: StoredLinkInboxRecord; readonly changed: boolean } {
        const sessions = record.sessions.filter((item) => !this.#isExpired(item.receivedAt, now));
        const recent = record.recent.filter((item) => !this.#isExpired(item.receivedAt, now));
        const seenIds = record.seenIds.filter((item) => !this.#isExpired(item.receivedAt, now));

        if (
            sessions.length === record.sessions.length &&
            recent.length === record.recent.length &&
            seenIds.length === record.seenIds.length
        ) {
            return { record, changed: false };
        }

        return {
            record: Object.freeze({
                ...record,
                sessions: Object.freeze(sessions),
                recent: Object.freeze(recent),
                seenIds: Object.freeze(seenIds),
            }),
            changed: true,
        };
    }

    #toView(record: StoredLinkInboxRecord | undefined, now: number): PeerReportReceiveView {
        if (record === undefined || !record.enabled) {
            return DISABLED_VIEW;
        }

        const sessions = record.sessions.filter((item) => !this.#isExpired(item.receivedAt, now));
        const recent = record.recent.filter((item) => !this.#isExpired(item.receivedAt, now));

        return Object.freeze({
            enabled: true,
            enabledAt: record.enabledAt,
            latest: recent[0] ?? null,
            sessions: Object.freeze(sessions),
            recent: Object.freeze(recent),
        });
    }

    #load(): void {
        const raw = readBoundedPrivateFile(
            this.#dataDir,
            PEER_REPORTS_INBOX_FILE,
            MAX_PEER_REPORTS_INBOX_BYTES,
            "STORAGE_DAMAGED",
            "Peer reports inbox",
        );

        if (raw === undefined) {
            return;
        }

        let parsed: unknown;

        try {
            parsed = parseBoundedJson(raw, MAX_PEER_REPORTS_INBOX_BYTES, "Peer reports inbox");
        } catch {
            damagedInbox("Peer reports inbox is not valid JSON.");
        }

        if (!isPlainRecord(parsed)) {
            damagedInbox("Peer reports inbox must be a JSON object.");
        }

        try {
            assertAllowedKeys(parsed, FILE_KEYS, "Peer reports inbox");
        } catch {
            damagedInbox("Peer reports inbox contains unexpected top-level fields.");
        }

        let storedLocalPeerId: PeerId;

        try {
            storedLocalPeerId = parsePeerId(parsed.localPeerId, "Stored local peer id");
        } catch {
            damagedInbox("Peer reports inbox has an invalid localPeerId.");
        }

        if (
            parsed.version !== 1 ||
            !peerIdsEqual(storedLocalPeerId, this.#localPeerId) ||
            !Array.isArray(parsed.links)
        ) {
            damagedInbox("Peer reports inbox has an invalid schema or mismatched local identity.");
        }

        if (parsed.links.length > MAX_OUTGOING_LINKS) {
            damagedInbox("Peer reports inbox exceeds maximum link count.");
        }

        const seenLinkIds = new Set<string>();
        const caps = {
            maxSessionsPerLink: this.#maxSessionsPerLink,
            maxRecentPerLink: this.#maxRecentPerLink,
            maxSeenPerLink: this.#maxSeenPerLink,
        };

        for (const item of parsed.links) {
            const record = parseStoredLinkRecord(item, this.#localPeerId, caps);

            if (seenLinkIds.has(record.linkId)) {
                damagedInbox("Peer reports inbox contains duplicate link ids.");
            }

            seenLinkIds.add(record.linkId);
            this.#links.set(record.linkId, record);

            if (record.enabledAt !== null && record.enabledAt > this.#maxObservedNowMs) {
                this.#maxObservedNowMs = record.enabledAt;
            }

            for (const session of record.sessions) {
                if (session.receivedAt > this.#maxObservedNowMs) {
                    this.#maxObservedNowMs = session.receivedAt;
                }
            }

            for (const entry of record.recent) {
                if (entry.receivedAt > this.#maxObservedNowMs) {
                    this.#maxObservedNowMs = entry.receivedAt;
                }
            }

            for (const seen of record.seenIds) {
                if (seen.receivedAt > this.#maxObservedNowMs) {
                    this.#maxObservedNowMs = seen.receivedAt;
                }
            }
        }
    }

    /** Persist candidate inbox state durably BEFORE publishing to live in-memory state. */
    #commit(nextLinks: Map<string, StoredLinkInboxRecord>): void {
        const payload = Buffer.from(
            `${JSON.stringify({
                version: 1,
                localPeerId: this.#localPeerId,
                links: [...nextLinks.values()],
            })}\n`,
            "utf8",
        );

        if (payload.byteLength > MAX_PEER_REPORTS_INBOX_BYTES) {
            throw new PeerProtocolError(
                "SIZE_LIMIT",
                503,
                "Serialized peer reports inbox exceeds size limit.",
            );
        }

        atomicWritePrivateFile(this.#dataDir, PEER_REPORTS_INBOX_FILE, payload, "STORAGE_DAMAGED");
        this.#links = nextLinks;
    }
}
