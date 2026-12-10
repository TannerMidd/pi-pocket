/**
 * B-side opt-in one-way peer status/completion report sender (`POST /peer/v1/reports`).
 *
 * Security invariants:
 * - Off by default for every incoming link; NEVER creates an outgoing command link in `links.json`,
 *   NEVER learns callback addresses automatically, and performs ZERO disk writes until B's owner
 *   explicitly opts in via `configureSend({ enabled: true, ... })`.
 * - Persisted config (`<dataDir>/x.pocket-peers/reports-config.json`, mode 0600) is strictly bound
 *   to `localPeerId` and fails closed (`STORAGE_DAMAGED`) on corruption, symlinks, insecure mode,
 *   unexpected keys, or `localPeerId` mismatch.
 * - Verifies A's pinned Ed25519 identity at the owner-entered endpoint via a zero-metadata
 *   `"verify"` handshake BEFORE persisting config or sharing any private run/session metadata
 *   (and re-verifies once per process lifetime after restart or identity/signature anomalies).
 * - Strict bounded FIFO delivery/retry queue per link with monotonic persisted `(epoch, seq)` /
 *   `reportId`, fresh signature nonce per attempt, strict ack validation (never executing or
 *   following response content), and immediate fail-closed cancellation on revoke, expiry,
 *   narrowing, disable, fault, or opt-out.
 */
import { randomBytes } from "node:crypto";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import type { PeerRunStopBy } from "../docs.ts";
import { normalizePeerEndpoint, type NormalizedPeerEndpoint } from "./endpoint.ts";
import {
    createPeerPrincipal,
    evaluatePeerSessionAccess,
    hasPeerScope,
    type PeerPrincipal,
    type PeerSessionSubject,
} from "./fence.ts";
import {
    parsePeerId,
    type PeerFingerprint,
    type PeerId,
    peerIdsEqual,
    verifySelfCertifyingPublicIdentity,
} from "./identity.ts";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
    type Clock,
    isLowerHex32,
    isPlainRecord,
    MAX_INCOMING_LINKS,
    MAX_PEER_ERROR_RESPONSE_BYTES,
    MAX_PEER_REPORT_ACK_BYTES,
    MAX_PEER_REPORT_BODY_BYTES,
    MAX_PEER_REPORTS_CONFIG_BYTES,
    MAX_RUNNING_SESSIONS_LIMIT,
    parseBoundedJson,
    PEER_MAX_TIMEOUT_MS,
    PEER_REPORTS_CONFIG_FILE,
    PeerProtocolError,
    type PeerProtocolErrorCode,
    SYSTEM_CLOCK,
} from "./limits.ts";
import {
    buildPeerReportId,
    encodePeerReportPayload,
    isTerminalPeerReportStatus,
    parsePeerReportAck,
    PEER_REPORTS_PATH,
    type PeerReportAckDisposition,
    type PeerReportOutcome,
    type PeerReportStatus,
    type PeerReportStatusPayload,
} from "./reports-codec.ts";
import type { PeerLifecycleEvent, PeerService, PeerServiceTimer } from "./service.ts";
import { atomicWritePrivateFile, readBoundedPrivateFile } from "./storage-fs.ts";
import { type PeerTransport, validateTransportResponseBounds } from "./transport.ts";

export const MAX_PENDING_REPORTS_PER_LINK = 64;
export const MAX_REPORT_DELIVERY_ATTEMPTS = 5;
export const DEFAULT_REPORT_RETRY_BASE_MS = 1_500;
export const DEFAULT_REPORT_RETRY_MAX_MS = 30_000;
export const DEFAULT_REPORT_SEND_TIMEOUT_MS = 5_000;

const CONFIG_FILE_VERSION = 1 as const;
const REPORT_EPOCH_RE = /^[a-f0-9]{24}$/;
const CONFIG_FILE_KEYS = new Set(["version", "localPeerId", "send"]);
const SEND_CONFIG_KEYS = new Set([
    "enabled",
    "endpoint",
    "allowTlsTerminatingTunnel",
    "receiverPeerId",
    "receiverPublicKey",
    "receiverFingerprint",
    "verifiedAt",
    "updatedAt",
    "epoch",
    "nextSeq",
]);
const REMOTE_ERROR_KEYS = new Set(["error", "code", "message"]);

const NODE_REPORT_TIMER: PeerServiceTimer = {
    setTimeout(fn, ms) {
        const handle = setTimeout(fn, ms);

        handle.unref?.();

        return handle;
    },
    clearTimeout(handle) {
        clearTimeout(handle as NodeJS.Timeout);
    },
};

const REVERIFICATION_ERROR_CODES = new Set<PeerProtocolErrorCode>([
    "PEER_ID_MISMATCH",
    "INVALID_SIGNATURE",
    "INVALID_INPUT",
    "UNVERIFIED_RESPONSE",
    "RESPONSE_MISMATCH",
    "REDIRECT_FORBIDDEN",
    "BODY_DIGEST_MISMATCH",
    "CREDENTIALS_FORBIDDEN",
    "DOWNGRADE_FORBIDDEN",
    "HTTP_FORBIDDEN",
    "TLS_TUNNEL_OPT_IN_REQUIRED",
    "GENERATION_MISMATCH",
    "REPORTS_DISABLED",
    "LINK_NOT_FOUND",
    "LINK_EXPIRED",
]);

const TRANSIENT_ERROR_CODES = new Set<PeerProtocolErrorCode>([
    "TRANSPORT_TIMEOUT",
    "TRANSPORT_ERROR",
    "RATE_LIMITED",
]);

export interface PeerReportSendView {
    readonly enabled: boolean;
    readonly endpoint: string | null;
    readonly allowTlsTerminatingTunnel: boolean;
    readonly tlsTerminatingTunnel: string | null;
    readonly verifiedAt: number | null;
    readonly updatedAt: number | null;
    readonly pendingCount: number;
    readonly deliveredCount: number;
    readonly lastDeliveredAt: number | null;
    readonly lastErrorCode: string | null;
    readonly lastErrorAt: number | null;
}

export interface PeerReportSourceEvent {
    readonly sessionId: number;
    readonly linkId: string;
    readonly status: PeerReportStatus;
    readonly outcome?: PeerReportOutcome;
    readonly stopBy?: PeerRunStopBy;
    readonly occurredAt: number;
}

export interface PeerReportSourceAdapter {
    observe(listener: (event: PeerReportSourceEvent) => void): () => void;
    isSessionEligibleForLink(sessionId: number, linkId: string): boolean;
    countActiveEligibleRuns(linkId: string): number;
}

export interface PeerReportDeliveryEvent {
    readonly linkId: string;
    readonly reportId: string;
    readonly sessionId: number;
    readonly status: PeerReportStatus;
    readonly disposition: Exclude<PeerReportAckDisposition, "verified">;
    readonly deliveredAt: number;
}

export interface PeerReportSenderOptions {
    readonly dataDir: string;
    readonly service: PeerService;
    readonly transport: PeerTransport;
    readonly source: PeerReportSourceAdapter;
    readonly clock?: Clock;
    readonly timers?: PeerServiceTimer;
    readonly allowLoopbackHttp?: boolean;
    readonly timeoutMs?: number;
    readonly maxQueuePerLink?: number;
    readonly maxAttempts?: number;
    readonly retryBaseMs?: number;
    readonly retryMaxMs?: number;
    readonly onDeliveryEvent?: (event: PeerReportDeliveryEvent) => void;
}

export interface ConfigurePeerReportSendInput {
    readonly linkId: string;
    readonly enabled: boolean;
    readonly endpoint?: unknown;
    readonly allowTlsTerminatingTunnel?: boolean;
    readonly signal?: AbortSignal;
}

interface StoredSendConfig {
    readonly enabled: true;
    readonly endpoint: string;
    readonly allowTlsTerminatingTunnel: boolean;
    readonly receiverPeerId: PeerId;
    readonly receiverPublicKey: string;
    readonly receiverFingerprint: PeerFingerprint;
    readonly verifiedAt: number;
    readonly updatedAt: number;
    readonly epoch: string;
    readonly nextSeq: number;
}

interface StoredReportsConfigFile {
    readonly version: 1;
    readonly localPeerId: PeerId;
    readonly send: Readonly<Record<string, StoredSendConfig>>;
}

interface VerifiedReceiverRecord {
    readonly endpoint: string;
    readonly receiverPublicKey: string;
}

interface QueuedReportItem {
    readonly payload: PeerReportStatusPayload;
    readonly rawBody: Buffer;
    attempts: number;
}

interface LinkRuntimeState {
    readonly queue: QueuedReportItem[];
    inFlightItem: QueuedReportItem | null;
    inFlightAbort: AbortController | null;
    retryTimer: unknown;
    pumping: boolean;
    deliveredCount: number;
    lastDeliveredAt: number | null;
    lastErrorCode: string | null;
    lastErrorAt: number | null;
}

function damagedConfig(message: string): never {
    throw new PeerProtocolError("STORAGE_DAMAGED", 503, message);
}

function resolveReportLinkPrincipal(app: PocketApp, linkId: string): PeerPrincipal | undefined {
    if (!isLowerHex32(linkId)) {
        return undefined;
    }

    const service = app.peerService();

    if (service === undefined || service.enabled === false || service.storageFaulted === true) {
        return undefined;
    }

    let link;

    try {
        link = service.getIncomingLink(linkId);
    } catch {
        return undefined;
    }

    if (link === undefined) {
        return undefined;
    }

    let principal: PeerPrincipal;

    try {
        principal = createPeerPrincipal(link);
    } catch {
        return undefined;
    }

    if (!hasPeerScope(principal, "list")) {
        return undefined;
    }

    return principal;
}

function isEligibleReportSubjectForPrincipal(
    principal: PeerPrincipal,
    subject: PeerSessionSubject,
): subject is PeerSessionSubject & {
    readonly peerOrigin: NonNullable<PeerSessionSubject["peerOrigin"]>;
} {
    if (subject.peerOrigin === undefined || !isLowerHex32(subject.peerOrigin.linkId)) {
        return false;
    }

    if (subject.peerOrigin.linkId !== principal.linkId) {
        return false;
    }

    if (subject.peerOrigin.principalId !== principal.id) {
        return false;
    }

    return evaluatePeerSessionAccess(principal, subject).allowed;
}

function isEligibleReportSubject(
    app: PocketApp,
    subject: PeerSessionSubject,
    expectedLinkId?: string,
): subject is PeerSessionSubject & {
    readonly peerOrigin: NonNullable<PeerSessionSubject["peerOrigin"]>;
} {
    if (subject.peerOrigin === undefined || !isLowerHex32(subject.peerOrigin.linkId)) {
        return false;
    }

    const linkId = subject.peerOrigin.linkId;

    if (expectedLinkId !== undefined && linkId !== expectedLinkId) {
        return false;
    }

    const principal = resolveReportLinkPrincipal(app, linkId);

    if (principal === undefined) {
        return false;
    }

    return isEligibleReportSubjectForPrincipal(principal, subject);
}

/**
 * Real B-side report source adapter wired to `PocketApp` run lifecycle events and pending
 * approvals. Strictly fences reports to exact same-link `peerOrigin` sessions AND evaluates the
 * live M5 peer session fence (`evaluatePeerSessionAccess`, including `"list"` scope and
 * `ceiling.sandboxOnly` against a verified bound sandbox), so unrelated ordinary sessions (even on
 * Drive), PiP, removed, subagent/internal, foreign-link, historic pre-narrowing non-sandbox
 * sessions, and forbidden workspaces are never reported.
 */
export function createAppReportSourceAdapter(app: PocketApp): PeerReportSourceAdapter {
    return {
        observe(listener: (event: PeerReportSourceEvent) => void): () => void {
            const offStarted = app.events.on("run.started", (data) => {
                if (data.conversationId !== data.session) {
                    return;
                }

                const subject = app.peerSessionSubject(data.session as unknown as ConversationId);

                if (!isEligibleReportSubject(app, subject)) {
                    return;
                }

                listener({
                    sessionId: data.session,
                    linkId: subject.peerOrigin.linkId,
                    status: "working",
                    occurredAt: app.now(),
                });
            });

            const offEnded = app.events.on("run.ended", (data) => {
                if (data.conversationId !== data.session) {
                    return;
                }

                const subject = app.peerSessionSubject(data.session as unknown as ConversationId);

                if (!isEligibleReportSubject(app, subject)) {
                    return;
                }

                listener({
                    sessionId: data.session,
                    linkId: subject.peerOrigin.linkId,
                    status: data.outcome,
                    outcome: data.outcome,
                    ...(data.outcome === "aborted" && data.stop?.by !== undefined
                        ? { stopBy: data.stop.by }
                        : {}),
                    occurredAt: app.now(),
                });
            });

            const offApprovals = app.approvals.observe((change) => {
                const cid = change.request.conversationId;

                if (app.rootOf(cid) !== cid) {
                    return;
                }

                const subject = app.peerSessionSubject(cid);

                if (!isEligibleReportSubject(app, subject)) {
                    return;
                }

                if (!app.isBusy(cid)) {
                    return;
                }

                const hasPending = app.approvals.forConversation(cid).length > 0;

                listener({
                    sessionId: Number(cid),
                    linkId: subject.peerOrigin.linkId,
                    status: hasPending ? "waiting" : "working",
                    occurredAt: app.now(),
                });
            });

            return () => {
                offStarted();
                offEnded();
                offApprovals();
            };
        },

        isSessionEligibleForLink(sessionId: number, linkId: string): boolean {
            if (!Number.isSafeInteger(sessionId) || sessionId < 1 || !isLowerHex32(linkId)) {
                return false;
            }

            const subject = app.peerSessionSubject(sessionId as unknown as ConversationId);

            return isEligibleReportSubject(app, subject, linkId);
        },

        countActiveEligibleRuns(linkId: string): number {
            const principal = resolveReportLinkPrincipal(app, linkId);

            if (principal === undefined) {
                return 0;
            }

            let active = 0;

            for (const row of app.sessions()) {
                if (row.busy !== true) {
                    continue;
                }

                const subject = app.peerSessionSubject(row.id as unknown as ConversationId);

                if (!isEligibleReportSubjectForPrincipal(principal, subject)) {
                    continue;
                }

                active += 1;

                if (active >= MAX_RUNNING_SESSIONS_LIMIT) {
                    return MAX_RUNNING_SESSIONS_LIMIT;
                }
            }

            return active;
        },
    };
}

function linkSignals(signals: readonly (AbortSignal | undefined)[]): {
    readonly signal: AbortSignal;
    cleanup(): void;
} {
    const controller = new AbortController();
    const listeners: { readonly target: AbortSignal; readonly fn: () => void }[] = [];

    for (const target of signals) {
        if (target === undefined) {
            continue;
        }

        if (target.aborted) {
            controller.abort(target.reason);

            return { signal: controller.signal, cleanup: () => {} };
        }

        const fn = (): void => {
            if (!controller.signal.aborted) {
                controller.abort(target.reason);
            }
        };

        target.addEventListener("abort", fn, { once: true });
        listeners.push({ target, fn });
    }

    return {
        signal: controller.signal,
        cleanup: () => {
            for (const entry of listeners) {
                entry.target.removeEventListener("abort", entry.fn);
            }
        },
    };
}

function mapReportRemoteError(status: number, rawBody: Uint8Array): PeerProtocolError {
    let remoteCode: string | undefined;

    if (rawBody.byteLength > 0 && rawBody.byteLength <= MAX_PEER_ERROR_RESPONSE_BYTES) {
        try {
            const parsed = parseBoundedJson(
                rawBody,
                MAX_PEER_ERROR_RESPONSE_BYTES,
                "Peer report error response",
            );

            if (isPlainRecord(parsed)) {
                assertAllowedKeys(parsed, REMOTE_ERROR_KEYS, "Peer report error response");

                if (typeof parsed.code === "string") {
                    remoteCode = parsed.code;
                }
            }
        } catch {
            // Fall through to status-based static error mapping.
        }
    }

    switch (remoteCode) {
        case "REPORTS_DISABLED":
            return new PeerProtocolError(
                "REPORTS_DISABLED",
                403,
                "Remote peer has not enabled receiving reports for this link.",
            );

        case "LINK_NOT_FOUND":
            return new PeerProtocolError(
                "LINK_NOT_FOUND",
                404,
                "Remote peer does not recognize this link.",
            );

        case "LINK_EXPIRED":
            return new PeerProtocolError("LINK_EXPIRED", 401, "Remote peer link has expired.");

        case "SCOPE_FORBIDDEN":
            return new PeerProtocolError(
                "SCOPE_FORBIDDEN",
                403,
                "Remote peer refused reports under link permissions.",
            );

        case "RATE_LIMITED":
            return new PeerProtocolError(
                "RATE_LIMITED",
                429,
                "Remote peer rate-limited report delivery.",
            );

        case "PEERS_DISABLED":
            return new PeerProtocolError("PEERS_DISABLED", 503, "Remote peer has Peers disabled.");

        case "INVALID_INPUT":
            return new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Remote peer rejected report payload.",
            );

        default:
            break;
    }

    if (status === 403) {
        return new PeerProtocolError(
            "REPORTS_DISABLED",
            403,
            "Remote peer refused report delivery.",
        );
    }

    if (status === 404) {
        return new PeerProtocolError(
            "LINK_NOT_FOUND",
            404,
            "Remote peer report endpoint or link was not found.",
        );
    }

    if (status === 401) {
        return new PeerProtocolError(
            "REMOTE_REJECTED",
            502,
            "Remote peer rejected report authentication.",
        );
    }

    if (status === 429) {
        return new PeerProtocolError(
            "RATE_LIMITED",
            429,
            "Remote peer rate-limited report delivery.",
        );
    }

    if (status === 502 || status === 503 || status === 504) {
        return new PeerProtocolError(
            "TRANSPORT_ERROR",
            status,
            "Remote peer is temporarily unavailable.",
        );
    }

    return new PeerProtocolError("REMOTE_REJECTED", 502, "Remote peer rejected report delivery.");
}

function classifyDeliveryFailure(error: unknown): {
    readonly code: PeerProtocolErrorCode;
    readonly transient: boolean;
    readonly clearVerified: boolean;
} {
    if (error instanceof PeerProtocolError) {
        const transient = TRANSIENT_ERROR_CODES.has(error.code);
        const clearVerified = REVERIFICATION_ERROR_CODES.has(error.code);

        return { code: error.code, transient, clearVerified };
    }

    return {
        code: "TRANSPORT_ERROR",
        transient: true,
        clearVerified: false,
    };
}

function parseStoredSendConfig(raw: unknown, allowLoopbackHttp: boolean): StoredSendConfig {
    if (!isPlainRecord(raw)) {
        damagedConfig("Peer reports config entry must be an object.");
    }

    try {
        assertAllowedKeys(raw, SEND_CONFIG_KEYS, "Peer reports config entry");
    } catch {
        damagedConfig("Peer reports config entry contains unexpected fields.");
    }

    if (raw.enabled !== true || typeof raw.allowTlsTerminatingTunnel !== "boolean") {
        damagedConfig("Peer reports config entry has invalid flags.");
    }

    let normalizedEndpoint: NormalizedPeerEndpoint;

    try {
        normalizedEndpoint = normalizePeerEndpoint(raw.endpoint, {
            allowLoopbackHttp,
            allowTlsTerminatingTunnel: raw.allowTlsTerminatingTunnel,
        });
    } catch {
        damagedConfig("Peer reports config entry has an invalid endpoint.");
    }

    if (normalizedEndpoint.url !== raw.endpoint) {
        damagedConfig("Peer reports config entry endpoint is not canonical.");
    }

    let receiverIdentity;

    try {
        receiverIdentity = verifySelfCertifyingPublicIdentity({
            id: raw.receiverPeerId,
            publicKey: raw.receiverPublicKey,
            fingerprint: raw.receiverFingerprint,
        });
    } catch {
        damagedConfig("Peer reports config entry has an invalid receiver identity.");
    }

    let verifiedAt: number;
    let updatedAt: number;
    let nextSeq: number;

    try {
        verifiedAt = assertSafeNonNegativeInt(raw.verifiedAt, "verifiedAt");
        updatedAt = assertSafeNonNegativeInt(raw.updatedAt, "updatedAt");
        nextSeq = assertSafeNonNegativeInt(raw.nextSeq, "nextSeq");
    } catch {
        damagedConfig("Peer reports config entry has invalid timestamps or sequence.");
    }

    if (nextSeq < 1) {
        damagedConfig("Peer reports config entry nextSeq must be >= 1.");
    }

    if (typeof raw.epoch !== "string" || !REPORT_EPOCH_RE.test(raw.epoch)) {
        damagedConfig("Peer reports config entry has an invalid epoch.");
    }

    return Object.freeze({
        enabled: true,
        endpoint: normalizedEndpoint.url,
        allowTlsTerminatingTunnel: raw.allowTlsTerminatingTunnel,
        receiverPeerId: receiverIdentity.id,
        receiverPublicKey: receiverIdentity.publicKey,
        receiverFingerprint: receiverIdentity.fingerprint,
        verifiedAt,
        updatedAt,
        epoch: raw.epoch,
        nextSeq,
    });
}

function parseStoredConfigFile(
    rawBytes: Buffer,
    expectedLocalPeerId: PeerId,
    allowLoopbackHttp: boolean,
): Map<string, StoredSendConfig> {
    let parsed: unknown;

    try {
        parsed = parseBoundedJson(rawBytes, MAX_PEER_REPORTS_CONFIG_BYTES, "Peer reports config");
    } catch {
        damagedConfig("Peer reports config is not valid UTF-8 JSON.");
    }

    if (!isPlainRecord(parsed)) {
        damagedConfig("Peer reports config must be a JSON object.");
    }

    try {
        assertAllowedKeys(parsed, CONFIG_FILE_KEYS, "Peer reports config");
    } catch {
        damagedConfig("Peer reports config contains unexpected fields.");
    }

    if (parsed.version !== CONFIG_FILE_VERSION) {
        damagedConfig("Peer reports config has an unsupported version.");
    }

    let fileLocalPeerId: PeerId;

    try {
        fileLocalPeerId = parsePeerId(parsed.localPeerId, "Peer reports config localPeerId");
    } catch {
        damagedConfig("Peer reports config has an invalid localPeerId.");
    }

    if (!peerIdsEqual(fileLocalPeerId, expectedLocalPeerId)) {
        damagedConfig("Peer reports config localPeerId does not match this server.");
    }

    if (!isPlainRecord(parsed.send)) {
        damagedConfig("Peer reports config send map must be an object.");
    }

    const entries = Object.entries(parsed.send);

    if (entries.length > MAX_INCOMING_LINKS) {
        damagedConfig("Peer reports config exceeds maximum link count.");
    }

    const out = new Map<string, StoredSendConfig>();

    for (const [linkId, rawEntry] of entries) {
        if (!isLowerHex32(linkId)) {
            damagedConfig("Peer reports config contains an invalid linkId.");
        }

        out.set(linkId, parseStoredSendConfig(rawEntry, allowLoopbackHttp));
    }

    return out;
}

function disabledSendView(): PeerReportSendView {
    return Object.freeze({
        enabled: false,
        endpoint: null,
        allowTlsTerminatingTunnel: false,
        tlsTerminatingTunnel: null,
        verifiedAt: null,
        updatedAt: null,
        pendingCount: 0,
        deliveredCount: 0,
        lastDeliveredAt: null,
        lastErrorCode: null,
        lastErrorAt: null,
    });
}

export class PeerReportSender {
    readonly #dataDir: string;
    readonly #service: PeerService;
    readonly #transport: PeerTransport;
    readonly #source: PeerReportSourceAdapter;
    readonly #clock: Clock;
    readonly #timers: PeerServiceTimer;
    readonly #allowLoopbackHttp: boolean;
    readonly #timeoutMs: number;
    readonly #maxQueuePerLink: number;
    readonly #maxAttempts: number;
    readonly #retryBaseMs: number;
    readonly #retryMaxMs: number;
    readonly #onDeliveryEvent: ((event: PeerReportDeliveryEvent) => void) | undefined;
    readonly #configs = new Map<string, StoredSendConfig>();
    readonly #verifiedEndpoints = new Map<string, VerifiedReceiverRecord>();
    readonly #runtime = new Map<string, LinkRuntimeState>();
    readonly #activePumps = new Map<string, Promise<void>>();
    readonly #pendingVerifyAborts = new Map<string, Set<AbortController>>();
    readonly #configGenerations = new Map<string, number>();
    readonly #pendingDurableDisables = new Set<string>();
    readonly #sourceUnsub: () => void;
    #loaded = false;
    #loadedPeerId: PeerId | null = null;
    #disposed = false;

    constructor(options: PeerReportSenderOptions) {
        this.#dataDir = options.dataDir;
        this.#service = options.service;
        this.#transport = options.transport;
        this.#source = options.source;
        this.#clock = options.clock ?? SYSTEM_CLOCK;
        this.#timers = options.timers ?? NODE_REPORT_TIMER;
        this.#allowLoopbackHttp = options.allowLoopbackHttp ?? options.service.allowLoopbackHttp;
        this.#timeoutMs = assertSafeNonNegativeInt(
            options.timeoutMs ?? DEFAULT_REPORT_SEND_TIMEOUT_MS,
            "timeoutMs",
            PEER_MAX_TIMEOUT_MS,
        );
        this.#maxQueuePerLink = assertSafeNonNegativeInt(
            options.maxQueuePerLink ?? MAX_PENDING_REPORTS_PER_LINK,
            "maxQueuePerLink",
            MAX_PENDING_REPORTS_PER_LINK,
        );
        this.#maxAttempts = assertSafeNonNegativeInt(
            options.maxAttempts ?? MAX_REPORT_DELIVERY_ATTEMPTS,
            "maxAttempts",
            20,
        );
        this.#retryBaseMs = assertSafeNonNegativeInt(
            options.retryBaseMs ?? DEFAULT_REPORT_RETRY_BASE_MS,
            "retryBaseMs",
            PEER_MAX_TIMEOUT_MS,
        );
        this.#retryMaxMs = assertSafeNonNegativeInt(
            options.retryMaxMs ?? DEFAULT_REPORT_RETRY_MAX_MS,
            "retryMaxMs",
            5 * 60_000,
        );
        this.#onDeliveryEvent = options.onDeliveryEvent;

        if (this.#timeoutMs < 1 || this.#maxQueuePerLink < 1 || this.#maxAttempts < 1) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Peer report sender bounds must be >= 1.",
            );
        }

        if (this.#retryBaseMs < 1 || this.#retryMaxMs < this.#retryBaseMs) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Peer report sender retry bounds are invalid.",
            );
        }

        if (this.#service.enabled && !this.#service.storageFaulted) {
            this.#ensureLoaded();
        }

        this.#sourceUnsub = this.#source.observe((event) => {
            this.#onSourceEvent(event);
        });
    }

    /** Explicitly opt in or out of sending one-way status/completion reports for an incoming link. */
    async configureSend(input: ConfigurePeerReportSendInput): Promise<PeerReportSendView> {
        if (this.#disposed) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peer report sender is disposed.");
        }

        if (!isLowerHex32(input.linkId)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Peer link id must be 32 hex chars.");
        }

        if (typeof input.enabled !== "boolean") {
            throw new PeerProtocolError("INVALID_INPUT", 400, "enabled must be a boolean.");
        }

        const localIdentity = this.#service.publicIdentity();

        this.#ensureLoaded();

        const linkId = input.linkId;

        if (!input.enabled) {
            this.#cancelLinkRuntime(linkId, "reports_disabled");
            this.#verifiedEndpoints.delete(linkId);
            this.#runtime.delete(linkId);

            const deleted = this.#configs.delete(linkId);

            if (deleted) {
                this.#pendingDurableDisables.add(linkId);
            }

            if (deleted || this.#pendingDurableDisables.has(linkId)) {
                this.#persistConfigs(localIdentity.id);
            }

            const existingLink = this.#service.getIncomingLink(linkId);

            this.#service.recordReportAudit({
                event: "reports.config_updated",
                direction: "incoming",
                linkId,
                ...(existingLink === undefined
                    ? {}
                    : { peerId: existingLink.peerId, peerName: existingLink.peerName }),
                reason: "disabled",
            });

            return disabledSendView();
        }

        const incomingLink = this.#service.getIncomingLink(linkId);

        if (incomingLink === undefined) {
            throw new PeerProtocolError("LINK_NOT_FOUND", 404, "Incoming peer link not found.");
        }

        if (!incomingLink.ceiling.scopes.includes("list")) {
            throw new PeerProtocolError(
                "SCOPE_FORBIDDEN",
                403,
                "Peer link does not grant status visibility.",
            );
        }

        const existing = this.#configs.get(linkId);
        const previousEndpoint =
            existing === undefined
                ? undefined
                : normalizePeerEndpoint(existing.endpoint, {
                      allowLoopbackHttp: this.#allowLoopbackHttp,
                      allowTlsTerminatingTunnel: existing.allowTlsTerminatingTunnel,
                  });
        const allowTlsTerminatingTunnel = input.allowTlsTerminatingTunnel === true;
        const normalized = normalizePeerEndpoint(input.endpoint, {
            allowLoopbackHttp: this.#allowLoopbackHttp,
            allowTlsTerminatingTunnel,
            ...(previousEndpoint === undefined ? {} : { previousEndpoint }),
        });

        if (input.signal?.aborted) {
            throw new PeerProtocolError(
                "TRANSPORT_ABORTED",
                503,
                "Report receiver verification was cancelled.",
            );
        }

        const configGen = this.#bumpConfigGeneration(linkId);

        this.#abortPendingVerifies(linkId, "config_superseded");

        const verifyAbort = new AbortController();
        const work = this.#service.registerLinkWork(linkId);

        this.#registerVerifyAbort(linkId, verifyAbort);

        const combined = linkSignals([input.signal, verifyAbort.signal, work.signal]);

        try {
            const { generation, policyGeneration } = await this.#sendVerifyHandshake({
                linkId,
                senderPeerId: localIdentity.id,
                receiverPeerId: incomingLink.peerId,
                endpoint: normalized,
                signal: combined.signal,
            });

            if (this.#disposed) {
                throw new PeerProtocolError(
                    "TRANSPORT_ABORTED",
                    503,
                    "Report receiver verification was cancelled.",
                );
            }

            if (this.#configGenerations.get(linkId) !== configGen) {
                throw new PeerProtocolError(
                    "GENERATION_MISMATCH",
                    409,
                    "Report configuration was superseded while verifying receiver.",
                );
            }

            if (combined.signal.aborted) {
                throw new PeerProtocolError(
                    "TRANSPORT_ABORTED",
                    503,
                    "Report receiver verification was cancelled.",
                );
            }

            if (
                this.#service.generation !== generation ||
                this.#service.linkPolicyGeneration(linkId) !== policyGeneration
            ) {
                throw new PeerProtocolError(
                    "GENERATION_MISMATCH",
                    409,
                    "Incoming peer link changed while verifying report receiver.",
                );
            }

            const currentLink = this.#service.getIncomingLink(linkId);

            if (
                currentLink === undefined ||
                !currentLink.ceiling.scopes.includes("list") ||
                !peerIdsEqual(currentLink.peerId, incomingLink.peerId) ||
                currentLink.publicKey !== incomingLink.publicKey
            ) {
                throw new PeerProtocolError(
                    "GENERATION_MISMATCH",
                    409,
                    "Incoming peer link is no longer eligible for reports.",
                );
            }

            const now = this.#now();
            const latest = this.#configs.get(linkId);
            const preserveStream =
                latest !== undefined &&
                peerIdsEqual(latest.receiverPeerId, currentLink.peerId) &&
                latest.receiverPublicKey === currentLink.publicKey;
            const epoch = preserveStream ? latest.epoch : randomBytes(12).toString("hex");
            const nextSeq = preserveStream ? latest.nextSeq : 1;
            const endpointChanged = latest !== undefined && latest.endpoint !== normalized.url;
            const nextConfig: StoredSendConfig = Object.freeze({
                enabled: true,
                endpoint: normalized.url,
                allowTlsTerminatingTunnel,
                receiverPeerId: currentLink.peerId,
                receiverPublicKey: currentLink.publicKey,
                receiverFingerprint: currentLink.fingerprint,
                verifiedAt: now,
                updatedAt: now,
                epoch,
                nextSeq,
            });

            this.#configs.set(linkId, nextConfig);

            try {
                this.#persistConfigs(localIdentity.id);
            } catch (error) {
                if (latest === undefined) {
                    this.#configs.delete(linkId);
                } else {
                    this.#configs.set(linkId, latest);
                }

                throw error;
            }

            this.#verifiedEndpoints.set(linkId, {
                endpoint: normalized.url,
                receiverPublicKey: currentLink.publicKey,
            });

            const runtime = this.#runtime.get(linkId);

            if (runtime !== undefined) {
                runtime.lastErrorCode = null;
                runtime.lastErrorAt = null;
            }

            this.#service.recordReportAudit({
                event: "reports.config_updated",
                direction: "incoming",
                linkId,
                peerId: currentLink.peerId,
                peerName: currentLink.peerName,
                reason: "enabled",
            });

            if (endpointChanged) {
                this.#abortInFlightPumpOnly(linkId);
                this.#schedulePump(linkId);
            }

            return this.getSendView(linkId);
        } catch (error) {
            const code = error instanceof PeerProtocolError ? error.code : "TRANSPORT_ERROR";

            this.#service.recordReportAudit({
                event: "reports.refused",
                direction: "incoming",
                linkId,
                peerId: incomingLink.peerId,
                peerName: incomingLink.peerName,
                code,
                reason: "verify_failed",
            });

            throw error;
        } finally {
            combined.cleanup();
            work.release();
            this.#unregisterVerifyAbort(linkId, verifyAbort);
        }
    }

    /** Current owner-facing send configuration and delivery status for one incoming link. */
    getSendView(linkId: string): PeerReportSendView {
        if (!isLowerHex32(linkId)) {
            return disabledSendView();
        }

        if (this.#service.enabled && !this.#service.storageFaulted) {
            this.#ensureLoaded();
        }

        const config = this.#configs.get(linkId);
        const runtime = this.#runtime.get(linkId);

        if (config === undefined || !config.enabled) {
            return disabledSendView();
        }

        let tlsTerminatingTunnel: string | null = null;

        try {
            const normalized = normalizePeerEndpoint(config.endpoint, {
                allowLoopbackHttp: this.#allowLoopbackHttp,
                allowTlsTerminatingTunnel: config.allowTlsTerminatingTunnel,
            });

            tlsTerminatingTunnel = normalized.tlsTerminatingTunnel ?? null;
        } catch {
            tlsTerminatingTunnel = null;
        }

        return Object.freeze({
            enabled: true,
            endpoint: config.endpoint,
            allowTlsTerminatingTunnel: config.allowTlsTerminatingTunnel,
            tlsTerminatingTunnel,
            verifiedAt: config.verifiedAt,
            updatedAt: config.updatedAt,
            pendingCount: runtime?.queue.length ?? 0,
            deliveredCount: runtime?.deliveredCount ?? 0,
            lastDeliveredAt: runtime?.lastDeliveredAt ?? null,
            lastErrorCode: runtime?.lastErrorCode ?? null,
            lastErrorAt: runtime?.lastErrorAt ?? null,
        });
    }

    /** Snapshot of all configured per-link report send views, sorted by link id. */
    listSendViews(): Readonly<Record<string, PeerReportSendView>> {
        if (this.#service.enabled && !this.#service.storageFaulted) {
            this.#ensureLoaded();
        }

        const out: Record<string, PeerReportSendView> = {};

        for (const linkId of [...this.#configs.keys()].sort()) {
            out[linkId] = this.getSendView(linkId);
        }

        return Object.freeze(out);
    }

    /** Synchronously enforce PeerService lifecycle transitions fail-closed. */
    handleLifecycleEvent(event: PeerLifecycleEvent): void {
        if (this.#disposed) {
            return;
        }

        switch (event.kind) {
            case "service.enabled": {
                this.#verifiedEndpoints.clear();
                this.#loaded = false;
                this.#loadedPeerId = null;
                this.#configs.clear();

                try {
                    this.#ensureLoaded();
                } catch {
                    // Fail-closed: storage faults surface on explicit calls while keeping delivery stopped.
                }

                return;
            }

            case "service.disabled":

            case "service.faulted": {
                this.#cancelAllRuntime(event.kind);
                this.#verifiedEndpoints.clear();
                this.#runtime.clear();
                this.#configs.clear();
                this.#loaded = false;
                this.#loadedPeerId = null;

                return;
            }

            case "link.revoked":

            case "link.expired":

            case "link.narrowed": {
                const linkId = event.linkId;

                this.#cancelLinkRuntime(linkId, event.kind);
                this.#verifiedEndpoints.delete(linkId);
                this.#runtime.delete(linkId);

                if (this.#service.enabled && !this.#service.storageFaulted) {
                    try {
                        this.#ensureLoaded();
                    } catch {
                        return;
                    }
                }

                const deleted = this.#configs.delete(linkId);

                if (deleted) {
                    this.#pendingDurableDisables.add(linkId);
                }

                if (
                    (deleted || this.#pendingDurableDisables.has(linkId)) &&
                    this.#loadedPeerId !== null
                ) {
                    try {
                        this.#persistConfigs(this.#loadedPeerId);
                    } catch {
                        // Fail-closed: in-memory state is already cleared and cancelled.
                    }
                }

                return;
            }

            default:
                return;
        }
    }

    /** Wait for all currently active delivery pumps to settle (does not fire fake timers). */
    async flushPendingForTests(): Promise<void> {
        for (;;) {
            await Promise.resolve();

            const active = [...this.#activePumps.values()];

            if (active.length === 0) {
                return;
            }

            await Promise.allSettled(active);
        }
    }

    /** Unsubscribe from source events, abort in-flight work, and cancel all retry timers without writing. */
    dispose(): void {
        if (this.#disposed) {
            return;
        }

        this.#disposed = true;
        this.#sourceUnsub();
        this.#cancelAllRuntime("sender_disposed");
        this.#verifiedEndpoints.clear();
        this.#runtime.clear();
        this.#configs.clear();
        this.#pendingDurableDisables.clear();
    }

    #now(): number {
        return assertSafeNonNegativeInt(this.#clock.now(), "Timestamp");
    }

    #ensureLoaded(): void {
        const localPeerId = this.#service.publicIdentity().id;

        if (
            this.#loaded &&
            this.#loadedPeerId !== null &&
            peerIdsEqual(this.#loadedPeerId, localPeerId)
        ) {
            return;
        }

        this.#configs.clear();

        const raw = readBoundedPrivateFile(
            this.#dataDir,
            PEER_REPORTS_CONFIG_FILE,
            MAX_PEER_REPORTS_CONFIG_BYTES,
            "STORAGE_DAMAGED",
            "Peer reports config",
        );

        if (raw !== undefined) {
            const parsed = parseStoredConfigFile(raw, localPeerId, this.#allowLoopbackHttp);

            for (const [linkId, entry] of parsed) {
                if (!this.#pendingDurableDisables.has(linkId)) {
                    this.#configs.set(linkId, entry);
                }
            }
        }

        this.#loaded = true;
        this.#loadedPeerId = localPeerId;
    }

    #persistConfigs(localPeerId: PeerId): void {
        const send: Record<string, StoredSendConfig> = {};

        for (const linkId of [...this.#configs.keys()].sort()) {
            send[linkId] = this.#configs.get(linkId)!;
        }

        const file: StoredReportsConfigFile = {
            version: CONFIG_FILE_VERSION,
            localPeerId,
            send,
        };
        const bytes = Buffer.from(`${JSON.stringify(file, null, 2)}\n`, "utf8");

        if (bytes.byteLength > MAX_PEER_REPORTS_CONFIG_BYTES) {
            throw new PeerProtocolError(
                "STORAGE_DAMAGED",
                503,
                "Peer reports config exceeds maximum size.",
            );
        }

        atomicWritePrivateFile(this.#dataDir, PEER_REPORTS_CONFIG_FILE, bytes, "STORAGE_DAMAGED");
        this.#pendingDurableDisables.clear();
    }

    #getOrCreateRuntime(linkId: string): LinkRuntimeState {
        let state = this.#runtime.get(linkId);

        if (state === undefined) {
            state = {
                queue: [],
                inFlightItem: null,
                inFlightAbort: null,
                retryTimer: undefined,
                pumping: false,
                deliveredCount: 0,
                lastDeliveredAt: null,
                lastErrorCode: null,
                lastErrorAt: null,
            };
            this.#runtime.set(linkId, state);
        }

        return state;
    }

    #registerVerifyAbort(linkId: string, controller: AbortController): void {
        let set = this.#pendingVerifyAborts.get(linkId);

        if (set === undefined) {
            set = new Set();
            this.#pendingVerifyAborts.set(linkId, set);
        }

        set.add(controller);
    }

    #unregisterVerifyAbort(linkId: string, controller: AbortController): void {
        const set = this.#pendingVerifyAborts.get(linkId);

        if (set !== undefined) {
            set.delete(controller);

            if (set.size === 0) {
                this.#pendingVerifyAborts.delete(linkId);
            }
        }
    }

    #abortInFlightPumpOnly(linkId: string): void {
        const state = this.#runtime.get(linkId);

        if (state === undefined) {
            return;
        }

        if (state.retryTimer !== undefined) {
            const handle = state.retryTimer;

            state.retryTimer = undefined;
            this.#timers.clearTimeout(handle);
        }

        if (state.inFlightAbort !== null && !state.inFlightAbort.signal.aborted) {
            state.inFlightAbort.abort("endpoint_updated");
        }
    }

    #bumpConfigGeneration(linkId: string): number {
        const next = (this.#configGenerations.get(linkId) ?? 0) + 1;

        this.#configGenerations.set(linkId, next);

        return next;
    }

    #abortPendingVerifies(linkId: string, reason: string): void {
        const pendingVerifies = this.#pendingVerifyAborts.get(linkId);

        if (pendingVerifies !== undefined) {
            for (const controller of [...pendingVerifies]) {
                if (!controller.signal.aborted) {
                    controller.abort(reason);
                }
            }
        }
    }

    #cancelLinkRuntime(linkId: string, reason: string): void {
        this.#bumpConfigGeneration(linkId);
        this.#abortPendingVerifies(linkId, reason);

        const state = this.#runtime.get(linkId);

        if (state === undefined) {
            return;
        }

        if (state.retryTimer !== undefined) {
            const handle = state.retryTimer;

            state.retryTimer = undefined;
            this.#timers.clearTimeout(handle);
        }

        if (state.inFlightAbort !== null && !state.inFlightAbort.signal.aborted) {
            state.inFlightAbort.abort(reason);
        }

        state.queue.length = 0;
        state.inFlightItem = null;
    }

    #cancelAllRuntime(reason: string): void {
        for (const linkId of [...this.#configGenerations.keys()]) {
            this.#bumpConfigGeneration(linkId);
        }

        for (const linkId of [...this.#pendingVerifyAborts.keys()]) {
            this.#abortPendingVerifies(linkId, reason);
        }

        for (const linkId of [...this.#runtime.keys()]) {
            this.#cancelLinkRuntime(linkId, reason);
        }
    }

    #onSourceEvent(event: PeerReportSourceEvent): void {
        if (this.#disposed || !this.#service.enabled || this.#service.storageFaulted) {
            return;
        }

        if (!isLowerHex32(event.linkId)) {
            return;
        }

        try {
            this.#ensureLoaded();
        } catch {
            return;
        }

        const config = this.#configs.get(event.linkId);

        if (config === undefined || !config.enabled) {
            return;
        }

        let link;

        try {
            link = this.#service.getIncomingLink(event.linkId);
        } catch {
            return;
        }

        if (link === undefined || !link.ceiling.scopes.includes("list")) {
            return;
        }

        if (
            !peerIdsEqual(link.peerId, config.receiverPeerId) ||
            link.publicKey !== config.receiverPublicKey
        ) {
            return;
        }

        if (!this.#isSessionEligible(event.sessionId, event.linkId)) {
            return;
        }

        const localIdentity = this.#service.publicIdentity();
        const isTerminal = isTerminalPeerReportStatus(event.status);
        const outcome: PeerReportOutcome | undefined = isTerminal
            ? (event.outcome ?? event.status)
            : undefined;
        const stopBy: PeerRunStopBy | undefined = outcome === "aborted" ? event.stopBy : undefined;
        const rawActive = this.#source.countActiveEligibleRuns(event.linkId);
        const activeRuns = Math.min(
            MAX_RUNNING_SESSIONS_LIMIT,
            Math.max(0, Number.isFinite(rawActive) ? Math.floor(rawActive) : 0),
        );
        const seq = config.nextSeq;
        const reportId = buildPeerReportId(config.epoch, seq);
        const payload: PeerReportStatusPayload = Object.freeze({
            version: 1,
            kind: "status",
            reportId,
            linkId: event.linkId,
            senderPeerId: localIdentity.id,
            receiverPeerId: config.receiverPeerId,
            epoch: config.epoch,
            seq,
            sessionId: event.sessionId,
            status: event.status,
            ...(outcome === undefined ? {} : { outcome }),
            ...(stopBy === undefined ? {} : { stopBy }),
            occurredAt: event.occurredAt,
            activeRuns,
        });
        let rawBody: Buffer;

        try {
            rawBody = encodePeerReportPayload(payload);
        } catch {
            return;
        }

        const nextConfig: StoredSendConfig = Object.freeze({
            ...config,
            nextSeq: seq + 1,
        });

        this.#configs.set(event.linkId, nextConfig);

        try {
            this.#persistConfigs(localIdentity.id);
        } catch {
            this.#configs.set(event.linkId, config);

            const runtime = this.#getOrCreateRuntime(event.linkId);

            runtime.lastErrorCode = "STORAGE_DAMAGED";
            runtime.lastErrorAt = this.#now();

            return;
        }

        const state = this.#getOrCreateRuntime(event.linkId);

        this.#enqueueItem(state, { payload, rawBody, attempts: 0 });
        this.#schedulePump(event.linkId);
    }

    #enqueueItem(state: LinkRuntimeState, item: QueuedReportItem): void {
        while (state.queue.length >= this.#maxQueuePerLink) {
            const startIndex =
                state.inFlightItem !== null && state.queue[0] === state.inFlightItem ? 1 : 0;
            let evictIndex = -1;

            for (let index = startIndex; index < state.queue.length; index += 1) {
                if (!isTerminalPeerReportStatus(state.queue[index]!.payload.status)) {
                    evictIndex = index;
                    break;
                }
            }

            if (evictIndex !== -1) {
                state.queue.splice(evictIndex, 1);
            } else if (startIndex < state.queue.length) {
                state.queue.splice(startIndex, 1);
            } else {
                if (state.inFlightAbort !== null && !state.inFlightAbort.signal.aborted) {
                    state.inFlightAbort.abort("queue_evicted");
                }

                state.queue.shift();
                state.inFlightItem = null;
            }
        }

        state.queue.push(item);
    }

    #schedulePump(linkId: string): void {
        if (this.#disposed || !this.#service.enabled || this.#service.storageFaulted) {
            return;
        }

        const state = this.#runtime.get(linkId);

        if (
            state === undefined ||
            state.pumping ||
            state.retryTimer !== undefined ||
            state.queue.length === 0
        ) {
            return;
        }

        state.pumping = true;

        const promise = this.#pumpLink(linkId).finally(() => {
            state.pumping = false;
            this.#activePumps.delete(linkId);

            if (
                !this.#disposed &&
                state.retryTimer === undefined &&
                state.queue.length > 0 &&
                this.#configs.has(linkId)
            ) {
                this.#schedulePump(linkId);
            }
        });

        this.#activePumps.set(linkId, promise);
    }

    #isSessionEligible(sessionId: number, linkId: string): boolean {
        try {
            return this.#source.isSessionEligibleForLink(sessionId, linkId);
        } catch {
            return false;
        }
    }

    async #pumpLink(linkId: string): Promise<void> {
        const state = this.#runtime.get(linkId);

        if (state === undefined) {
            return;
        }

        while (
            !this.#disposed &&
            state.retryTimer === undefined &&
            state.queue.length > 0 &&
            this.#service.enabled &&
            !this.#service.storageFaulted
        ) {
            const config = this.#configs.get(linkId);

            if (config === undefined || !config.enabled) {
                state.queue.length = 0;

                return;
            }

            let incomingLink;

            try {
                incomingLink = this.#service.getIncomingLink(linkId);
            } catch {
                return;
            }

            if (
                incomingLink === undefined ||
                !incomingLink.ceiling.scopes.includes("list") ||
                !peerIdsEqual(incomingLink.peerId, config.receiverPeerId) ||
                incomingLink.publicKey !== config.receiverPublicKey
            ) {
                state.queue.length = 0;

                return;
            }

            const item = state.queue[0]!;

            if (!this.#isSessionEligible(item.payload.sessionId, linkId)) {
                state.queue.shift();

                continue;
            }

            let normalized: NormalizedPeerEndpoint;

            try {
                normalized = normalizePeerEndpoint(config.endpoint, {
                    allowLoopbackHttp: this.#allowLoopbackHttp,
                    allowTlsTerminatingTunnel: config.allowTlsTerminatingTunnel,
                });
            } catch (error) {
                this.#handlePermanentItemFailure(linkId, state, item, error, incomingLink);

                continue;
            }

            const attemptAbort = new AbortController();
            let work;

            try {
                work = this.#service.registerLinkWork(linkId);
            } catch {
                return;
            }

            state.inFlightItem = item;
            state.inFlightAbort = attemptAbort;

            const combined = linkSignals([attemptAbort.signal, work.signal]);

            try {
                const verifiedRecord = this.#verifiedEndpoints.get(linkId);
                const needsVerify =
                    verifiedRecord === undefined ||
                    verifiedRecord.endpoint !== normalized.url ||
                    verifiedRecord.receiverPublicKey !== config.receiverPublicKey;

                if (needsVerify) {
                    await this.#sendVerifyHandshake({
                        linkId,
                        senderPeerId: this.#service.publicIdentity().id,
                        receiverPeerId: config.receiverPeerId,
                        endpoint: normalized,
                        signal: combined.signal,
                    });

                    if (this.#disposed || combined.signal.aborted || state.queue[0] !== item) {
                        return;
                    }

                    this.#verifiedEndpoints.set(linkId, {
                        endpoint: normalized.url,
                        receiverPublicKey: config.receiverPublicKey,
                    });

                    if (!this.#isSessionEligible(item.payload.sessionId, linkId)) {
                        if (state.queue[0] === item) {
                            state.queue.shift();
                        }

                        continue;
                    }
                }

                const signed = this.#service.signIncomingReportRequest({
                    linkId,
                    rawBody: item.rawBody,
                    maxBodyBytes: MAX_PEER_REPORT_BODY_BYTES,
                });
                const rawResponse = await this.#transport.send({
                    operation: "reports.deliver",
                    endpoint: normalized,
                    method: "POST",
                    path: PEER_REPORTS_PATH,
                    headers: {
                        ...signed.signed.headers,
                        "content-type": "application/json",
                    },
                    rawBody: item.rawBody,
                    maxResponseBytes: MAX_PEER_REPORT_ACK_BYTES,
                    timeoutMs: this.#timeoutMs,
                    signal: combined.signal,
                });
                const bounded = validateTransportResponseBounds(
                    rawResponse,
                    MAX_PEER_REPORT_ACK_BYTES,
                );

                if (bounded.status === 429) {
                    throw new PeerProtocolError(
                        "RATE_LIMITED",
                        429,
                        "Remote peer rate-limited report delivery.",
                    );
                }

                if (bounded.status === 502 || bounded.status === 503 || bounded.status === 504) {
                    throw new PeerProtocolError(
                        "TRANSPORT_ERROR",
                        bounded.status,
                        "Remote peer is temporarily unavailable.",
                    );
                }

                const verified = this.#service.verifyIncomingReportResponse({
                    linkId,
                    requestNonce: signed.signed.nonce,
                    status: bounded.status,
                    headers: bounded.headers,
                    rawBody: bounded.rawBody,
                    maxBodyBytes: MAX_PEER_REPORT_ACK_BYTES,
                    expectedServiceGeneration: signed.generation,
                    expectedPolicyGeneration: signed.policyGeneration,
                });

                if (bounded.status !== 200) {
                    throw mapReportRemoteError(bounded.status, verified.rawBody);
                }

                const ack = parsePeerReportAck(verified.rawBody, {
                    kind: "status",
                    linkId,
                    reportId: item.payload.reportId,
                });

                if (this.#disposed || combined.signal.aborted || state.queue[0] !== item) {
                    return;
                }

                state.queue.shift();

                const deliveredAt = this.#now();

                state.deliveredCount += 1;
                state.lastDeliveredAt = deliveredAt;
                state.lastErrorCode = null;
                state.lastErrorAt = null;

                this.#service.recordReportAudit({
                    event: "reports.delivered",
                    direction: "incoming",
                    linkId,
                    peerId: signed.link.peerId,
                    peerName: signed.link.peerName,
                    reason: ack.disposition,
                });

                if (this.#onDeliveryEvent !== undefined) {
                    try {
                        this.#onDeliveryEvent(
                            Object.freeze({
                                linkId,
                                reportId: item.payload.reportId,
                                sessionId: item.payload.sessionId,
                                status: item.payload.status,
                                disposition: ack.disposition as Exclude<
                                    PeerReportAckDisposition,
                                    "verified"
                                >,
                                deliveredAt,
                            }),
                        );
                    } catch {
                        // Never allow observer errors to disrupt delivery pump.
                    }
                }
            } catch (error) {
                if (
                    this.#disposed ||
                    attemptAbort.signal.aborted ||
                    work.signal.aborted ||
                    state.queue[0] !== item
                ) {
                    return;
                }

                const failure = classifyDeliveryFailure(error);

                if (failure.clearVerified) {
                    this.#verifiedEndpoints.delete(linkId);
                }

                if (!failure.transient) {
                    this.#handlePermanentItemFailure(linkId, state, item, error, incomingLink);

                    continue;
                }

                item.attempts += 1;

                const now = this.#now();

                state.lastErrorCode = failure.code;
                state.lastErrorAt = now;

                if (item.attempts < this.#maxAttempts) {
                    const delayMs = Math.min(
                        this.#retryMaxMs,
                        this.#retryBaseMs * 2 ** (item.attempts - 1),
                    );

                    state.retryTimer = this.#timers.setTimeout(() => {
                        state.retryTimer = undefined;
                        this.#schedulePump(linkId);
                    }, delayMs);

                    return;
                }

                state.queue.shift();
                this.#service.recordReportAudit({
                    event: "reports.refused",
                    direction: "incoming",
                    linkId,
                    peerId: incomingLink.peerId,
                    peerName: incomingLink.peerName,
                    code: failure.code,
                    reason: "max_attempts_exceeded",
                });
            } finally {
                combined.cleanup();
                work.release();

                if (state.inFlightItem === item) {
                    state.inFlightItem = null;
                }

                if (state.inFlightAbort === attemptAbort) {
                    state.inFlightAbort = null;
                }
            }
        }
    }

    #handlePermanentItemFailure(
        linkId: string,
        state: LinkRuntimeState,
        item: QueuedReportItem,
        error: unknown,
        incomingLink: { readonly peerId: PeerId; readonly peerName: string },
    ): void {
        const failure = classifyDeliveryFailure(error);

        if (failure.clearVerified) {
            this.#verifiedEndpoints.delete(linkId);
        }

        if (state.queue[0] === item) {
            state.queue.shift();
        }

        state.lastErrorCode = failure.code;
        state.lastErrorAt = this.#now();

        this.#service.recordReportAudit({
            event: "reports.refused",
            direction: "incoming",
            linkId,
            peerId: incomingLink.peerId,
            peerName: incomingLink.peerName,
            code: failure.code,
        });
    }

    async #sendVerifyHandshake(input: {
        readonly linkId: string;
        readonly senderPeerId: PeerId;
        readonly receiverPeerId: PeerId;
        readonly endpoint: NormalizedPeerEndpoint;
        readonly signal: AbortSignal;
    }): Promise<{ readonly generation: number; readonly policyGeneration: number }> {
        const rawBody = encodePeerReportPayload({
            version: 1,
            kind: "verify",
            linkId: input.linkId,
            senderPeerId: input.senderPeerId,
            receiverPeerId: input.receiverPeerId,
        });
        const signed = this.#service.signIncomingReportRequest({
            linkId: input.linkId,
            rawBody,
            maxBodyBytes: MAX_PEER_REPORT_BODY_BYTES,
        });
        const rawResponse = await this.#transport.send({
            operation: "reports.deliver",
            endpoint: input.endpoint,
            method: "POST",
            path: PEER_REPORTS_PATH,
            headers: {
                ...signed.signed.headers,
                "content-type": "application/json",
            },
            rawBody,
            maxResponseBytes: MAX_PEER_REPORT_ACK_BYTES,
            timeoutMs: this.#timeoutMs,
            signal: input.signal,
        });
        const bounded = validateTransportResponseBounds(rawResponse, MAX_PEER_REPORT_ACK_BYTES);

        if (bounded.status === 429) {
            throw new PeerProtocolError(
                "RATE_LIMITED",
                429,
                "Remote peer rate-limited report verification.",
            );
        }

        if (bounded.status === 502 || bounded.status === 503 || bounded.status === 504) {
            throw new PeerProtocolError(
                "TRANSPORT_ERROR",
                bounded.status,
                "Remote peer is temporarily unavailable.",
            );
        }

        const verified = this.#service.verifyIncomingReportResponse({
            linkId: input.linkId,
            requestNonce: signed.signed.nonce,
            status: bounded.status,
            headers: bounded.headers,
            rawBody: bounded.rawBody,
            maxBodyBytes: MAX_PEER_REPORT_ACK_BYTES,
            expectedServiceGeneration: signed.generation,
            expectedPolicyGeneration: signed.policyGeneration,
        });

        if (bounded.status !== 200) {
            throw mapReportRemoteError(bounded.status, verified.rawBody);
        }

        parsePeerReportAck(verified.rawBody, {
            kind: "verify",
            linkId: input.linkId,
        });

        return {
            generation: signed.generation,
            policyGeneration: signed.policyGeneration,
        };
    }
}
