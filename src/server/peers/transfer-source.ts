/**
 * Read-only session-move source preview and bounded export helper for server A (M5 P3).
 *
 * Security invariants:
 * - Strictly read-only: NEVER sends bytes over the network, NEVER mutates source sessions,
 *   durable documents (read-only snapshot aborts its transaction before commit so zero missing
 *   docs are created), or the local Git working tree.
 * - Live unscoped owner only (`user.role === "owner" && user.sessions === undefined`, cross-checked
 *   against `app.config.userById(user.id)` and `tokenHash`); guests, viewers, scoped invitees, and
 *   agents are refused fail-closed.
 * - Atomic read-only idle verification across root and subagent conversations, paired with an
 *   immutable concurrency anchor and deterministic SHA-256 `confirmationHash`.
 * - Bounded recent portable text conversation ONLY (`pi.user`, `pocket.upload-input` text, and
 *   `pi.assistant` prose); `HiddenValues` redaction runs BEFORE truncation, followed by
 *   `findLikelySecret` fail-closed refusal.
 * - Exact local Git repository root inspection (`inspectEligibleLocalGitRepoRootSync`) and Rule 33
 *   hardened Git commands with driver neutralization; explicitly refuses untracked files,
 *   conflicts, symlinks (`120000`), submodules (`160000` / dirty `.gitmodules`), binaries, secret
 *   paths, secret content in diffs, and size/file-count overruns.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
    type ConversationId,
    type Cursor,
    type EntryRecord,
    InboxDoc,
    LiveDoc,
    type TaskId,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import { parseNumstat, parseStatus } from "../changes.ts";
import type { User } from "../config.ts";
import {
    BackgroundDoc,
    DeletedDoc,
    HeldDoc,
    InterruptsDoc,
    PeerQueueDoc,
    PeerWorkerProxiesDoc,
    type SessionMeta,
    SessionsDoc,
    SubagentsDoc,
    SurfacesDoc,
} from "../docs.ts";
import {
    COMMAND_ENTRY,
    CONTEXT_BLOCK,
    FILE_BLOCK,
    FROM_PI_ENTRY,
    FROM_PREFIX,
    NOTE_ENTRY,
    SHELL_ENTRY,
    splitAttachments,
    TURN_NOTE_ENTRY,
    UPLOAD_INPUT,
} from "../entry-format.ts";
import { git, GitError } from "../git.ts";
import { workspaceScheme } from "../paths.ts";
import { findLikelySecret } from "../secret-scan.ts";
import { isEnvFile } from "../secrets.ts";
import { isPortableSecretPath } from "../workspace-access.ts";
import { inspectEligibleLocalGitRepoRootSync, parseDriverConfigKeys } from "../worktrees.ts";
import { isPeerPrincipalId } from "./fence.ts";
import type { PeerId } from "./identity.ts";
import { isLowerHex32, isPlainRecord, PeerProtocolError } from "./limits.ts";
import { sanitizePeerOneLine, sanitizePeerPlainText } from "./projection.ts";

export const TRANSFER_EXPORT_VERSION = 1 as const;

export const DEFAULT_TRANSFER_MAX_ENTRIES = 200;
export const DEFAULT_TRANSFER_MAX_ENTRY_BYTES = 16 * 1024;
export const DEFAULT_TRANSFER_MAX_TOTAL_BYTES = 512 * 1024;
export const DEFAULT_TRANSFER_MAX_GIT_FILES = 200;
export const DEFAULT_TRANSFER_MAX_GIT_DIFF_BYTES = 512 * 1024;

const HARD_MAX_ENTRIES = 200;
const HARD_MAX_ENTRY_BYTES = 16 * 1024;
const HARD_MAX_TOTAL_BYTES = 512 * 1024;
const HARD_MAX_GIT_FILES = 200;
const HARD_MAX_GIT_DIFF_BYTES = 512 * 1024;

const MAX_DRIVER_CONFIG_BYTES = 64 * 1024;
const DRIVER_CONFIG_TIMEOUT_MS = 10_000;
const GIT_INSPECT_TIMEOUT_MS = 15_000;
const MAX_GIT_STATUS_BYTES = 2 * 1024 * 1024;
const MAX_GIT_RAW_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_ANCESTOR_HOPS = 32;
const MAX_FS_WALK_DEPTH = 64;
const ENTRY_SCAN_PAGE_SIZE = 200;

const DRIVER_CONFIG_KEY_REGEX =
    "^(filter\\..*\\.(clean|smudge|process|required)|diff\\..*\\.(textconv|command))$";
const SHA1_HEX_RE = /^[0-9a-f]{40}$/;
const RAW_DIFF_HEADER_RE = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/;

const DIFF_SAFE_FLAGS = [
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--src-prefix=a/",
    "--dst-prefix=b/",
] as const;

const IN_PROGRESS_GIT_MARKERS = [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "BISECT_START",
    "rebase-merge",
    "rebase-apply",
] as const;

const SENSITIVE_BASENAMES = new Set([
    "auth.json",
    "config.json",
    "push.json",
    "identity.json",
    "links.json",
    "replay.sqlite",
    "replay.sqlite-wal",
    "replay.sqlite-shm",
    "pocket.sqlite",
    "pocket.sqlite-wal",
    "pocket.sqlite-shm",
    "credentials.json",
    ".worktreeinclude",
    ".npmrc",
    ".netrc",
    ".pypirc",
    ".dockercfg",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
]);

const SENSITIVE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"] as const;

const ALWAYS_EXCLUDED_CARRIERS = [
    "system_prompt",
    "tool_calls_and_args",
    "tool_results",
    "assistant_thinking",
    "raw_provider_errors",
    "attachments_and_uploads",
    "model_file_and_context_blocks",
    "internal_and_extension_docs",
    "host_paths_and_credentials",
] as const;

export type PeerTransferSourceErrorCode =
    | "INVALID_INPUT"
    | "OWNER_REQUIRED"
    | "PEERS_DISABLED"
    | "LINK_NOT_FOUND"
    | "LINK_NOT_CONFIRMED"
    | "SANDBOX_TRANSFER_UNSUPPORTED"
    | "SESSION_NOT_FOUND"
    | "SESSION_INELIGIBLE"
    | "SOURCE_NOT_IDLE"
    | "SOURCE_CWD_INVALID"
    | "SECRET_CONTENT_DETECTED"
    | "GIT_UNSUPPORTED"
    | "GIT_UNTRACKED_FILES"
    | "GIT_CONFLICT"
    | "GIT_SYMLINK_FORBIDDEN"
    | "GIT_SUBMODULE_FORBIDDEN"
    | "GIT_BINARY_FORBIDDEN"
    | "GIT_SECRET_PATH"
    | "GIT_LIMIT_EXCEEDED";

export type PeerTransferSourceHttpStatus = 400 | 403 | 404 | 409 | 413 | 503;

/** Typed fail-closed error for read-only session-move source preview/export. Never carries secrets. */
export class PeerTransferSourceError extends Error {
    readonly code: PeerTransferSourceErrorCode;
    readonly status: PeerTransferSourceHttpStatus;

    constructor(
        code: PeerTransferSourceErrorCode,
        status: PeerTransferSourceHttpStatus,
        message: string,
    ) {
        super(message);
        this.name = "PeerTransferSourceError";
        this.code = code;
        this.status = status;
    }
}

export interface PeerTransferSourceBounds {
    readonly maxEntries?: number;
    readonly maxEntryBytes?: number;
    readonly maxTotalBytes?: number;
    readonly maxGitFiles?: number;
    readonly maxGitDiffBytes?: number;
}

export interface PreparePeerTransferSourceInput {
    readonly user: User | undefined;
    readonly sessionId: number;
    readonly targetLinkId: string;
    readonly bounds?: PeerTransferSourceBounds;
    readonly signal?: AbortSignal;
}

export interface PeerTransferSourceInfo {
    readonly sessionId: number;
    readonly title: string;
    readonly createdAt: number;
    readonly updatedAt: number;
}

export interface PeerTransferTargetInfo {
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly peerName: string;
}

export interface PeerTransferSourceAnchor {
    readonly lastEntryId: number | null;
    readonly entryCount: number;
    readonly metaUpdatedAt: number;
    readonly gitHeadSha: string | null;
    readonly gitStatusHash: string | null;
}

export interface PeerTransferTranscriptEntry {
    readonly id: number;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly truncated: boolean;
    readonly at: number | null;
}

export interface PeerTransferGitChangedFile {
    readonly path: string;
    readonly status: "added" | "modified" | "deleted";
    readonly added: number;
    readonly removed: number;
}

export interface PeerTransferGitSnapshot {
    readonly headSha: string;
    readonly branch: string;
    readonly changedFiles: readonly PeerTransferGitChangedFile[];
    readonly diffPatch: string;
    readonly diffBytes: number;
}

export interface PeerTransferExportPayload {
    readonly version: typeof TRANSFER_EXPORT_VERSION;
    readonly title: string;
    readonly entries: readonly PeerTransferTranscriptEntry[];
    readonly git: PeerTransferGitSnapshot | null;
}

export interface PeerTransferIncludedGitSummary {
    readonly headSha: string;
    readonly branch: string;
    readonly changedFileCount: number;
    readonly changedFiles: readonly PeerTransferGitChangedFile[];
    readonly diffBytes: number;
}

export interface PeerTransferIncludedSummary {
    readonly title: string;
    readonly entryCount: number;
    readonly totalEntriesInSession: number;
    readonly truncatedOlderEntries: number;
    readonly transcriptBytes: number;
    readonly git: PeerTransferIncludedGitSummary | null;
}

export interface PeerTransferExcludedCounts {
    readonly olderPortableEntries: number;
    readonly systemEntries: number;
    readonly toolResultEntries: number;
    readonly assistantThinkingBlocks: number;
    readonly assistantToolCallBlocks: number;
    readonly attachmentParts: number;
    readonly contextBlocks: number;
    readonly internalEntries: number;
    readonly emptyOrOmittedEntries: number;
}

export interface PeerTransferExcludedSummary {
    readonly carriers: readonly string[];
    readonly counts: PeerTransferExcludedCounts;
}

export interface PeerTransferSourcePreview {
    readonly source: PeerTransferSourceInfo;
    readonly target: PeerTransferTargetInfo;
    readonly anchor: PeerTransferSourceAnchor;
    readonly confirmationHash: string;
    readonly included: PeerTransferIncludedSummary;
    readonly excluded: PeerTransferExcludedSummary;
    readonly exportPayload: PeerTransferExportPayload;
}

interface ResolvedBounds {
    readonly maxEntries: number;
    readonly maxEntryBytes: number;
    readonly maxTotalBytes: number;
    readonly maxGitFiles: number;
    readonly maxGitDiffBytes: number;
}

interface AtomicConversationSnapshot {
    readonly meta: SessionMeta;
    readonly rawEntriesDesc: readonly EntryRecord[];
    readonly lastEntryId: number | null;
    readonly totalEntryCount: number;
}

interface MutableExcludedCounts {
    olderPortableEntries: number;
    systemEntries: number;
    toolResultEntries: number;
    assistantThinkingBlocks: number;
    assistantToolCallBlocks: number;
    attachmentParts: number;
    contextBlocks: number;
    internalEntries: number;
    emptyOrOmittedEntries: number;
}

interface GitInspectionResult {
    readonly snapshot: PeerTransferGitSnapshot | null;
    readonly statusHash: string | null;
}

/** Internal sentinel thrown to abort the read-only Pi Durable transaction without writing any doc. */
class ReadOnlySnapshotResult<T> {
    readonly value: T;

    constructor(value: T) {
        this.value = value;
    }
}

function validateBound(
    raw: number | undefined,
    fallback: number,
    hardMax: number,
    label: string,
): number {
    if (raw === undefined) {
        return fallback;
    }

    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > hardMax) {
        throw new PeerTransferSourceError(
            "INVALID_INPUT",
            400,
            `${label} must be an integer between 1 and ${hardMax}.`,
        );
    }

    return raw;
}

function resolveBounds(bounds: PeerTransferSourceBounds | undefined): ResolvedBounds {
    return {
        maxEntries: validateBound(
            bounds?.maxEntries,
            DEFAULT_TRANSFER_MAX_ENTRIES,
            HARD_MAX_ENTRIES,
            "maxEntries",
        ),
        maxEntryBytes: validateBound(
            bounds?.maxEntryBytes,
            DEFAULT_TRANSFER_MAX_ENTRY_BYTES,
            HARD_MAX_ENTRY_BYTES,
            "maxEntryBytes",
        ),
        maxTotalBytes: validateBound(
            bounds?.maxTotalBytes,
            DEFAULT_TRANSFER_MAX_TOTAL_BYTES,
            HARD_MAX_TOTAL_BYTES,
            "maxTotalBytes",
        ),
        maxGitFiles: validateBound(
            bounds?.maxGitFiles,
            DEFAULT_TRANSFER_MAX_GIT_FILES,
            HARD_MAX_GIT_FILES,
            "maxGitFiles",
        ),
        maxGitDiffBytes: validateBound(
            bounds?.maxGitDiffBytes,
            DEFAULT_TRANSFER_MAX_GIT_DIFF_BYTES,
            HARD_MAX_GIT_DIFF_BYTES,
            "maxGitDiffBytes",
        ),
    };
}

function assertLiveUnscopedOwner(app: PocketApp, user: User | undefined): void {
    if (
        user === undefined ||
        typeof user !== "object" ||
        user === null ||
        typeof user.id !== "string" ||
        user.id === "" ||
        user.role !== "owner" ||
        user.sessions !== undefined
    ) {
        throw new PeerTransferSourceError(
            "OWNER_REQUIRED",
            403,
            "Only a live unscoped owner may preview or export a session for transfer.",
        );
    }

    const live = app.config.userById(user.id);

    if (
        live === undefined ||
        live.role !== "owner" ||
        live.sessions !== undefined ||
        (typeof user.tokenHash === "string" && live.tokenHash !== user.tokenHash)
    ) {
        throw new PeerTransferSourceError(
            "OWNER_REQUIRED",
            403,
            "Only a live unscoped owner may preview or export a session for transfer.",
        );
    }
}

function resolveTargetLink(app: PocketApp, targetLinkId: string): PeerTransferTargetInfo {
    if (!isLowerHex32(targetLinkId)) {
        throw new PeerTransferSourceError(
            "INVALID_INPUT",
            400,
            "Target peer link id must be 32 lowercase hex characters.",
        );
    }

    const service = app.peerService();

    if (service === undefined) {
        throw new PeerTransferSourceError(
            "PEERS_DISABLED",
            503,
            "Peer links are disabled on this server.",
        );
    }

    let link;

    try {
        link = service.getOutgoingLink(targetLinkId);
    } catch (error) {
        if (error instanceof PeerProtocolError) {
            if (error.code === "PEERS_DISABLED" || error.code === "STORAGE_DAMAGED") {
                throw new PeerTransferSourceError("PEERS_DISABLED", 503, error.message);
            }
        }

        throw new PeerTransferSourceError(
            "PEERS_DISABLED",
            503,
            "Target peer link could not be verified.",
        );
    }

    if (link === undefined) {
        throw new PeerTransferSourceError(
            "LINK_NOT_FOUND",
            404,
            "Target outgoing peer link was not found or has expired.",
        );
    }

    if (link.confirmation !== "confirmed") {
        throw new PeerTransferSourceError(
            "LINK_NOT_CONFIRMED",
            409,
            "Target peer link is not yet confirmed by the remote owner.",
        );
    }

    if (link.ceiling.sandboxOnly === true) {
        throw new PeerTransferSourceError(
            "SANDBOX_TRANSFER_UNSUPPORTED",
            403,
            "Session transfer to a sandbox-only peer link is not supported.",
        );
    }

    const peerName = sanitizePeerOneLine(link.peerName, 60) || "Peer";

    return Object.freeze({
        linkId: link.linkId,
        peerId: link.peerId,
        peerName,
    });
}

function hasPeerOriginLineage(
    sessions: Readonly<Record<string, SessionMeta>>,
    startKey: string,
    startMeta: SessionMeta,
): boolean {
    if (startMeta.peerOrigin !== undefined || isPeerPrincipalId(startMeta.createdBy)) {
        return true;
    }

    const queue: string[] = [];
    const seen = new Set<string>([startKey]);

    if (startMeta.forkedFrom !== undefined) {
        queue.push(String(startMeta.forkedFrom.id));
    }

    if (startMeta.linkedFrom !== undefined) {
        queue.push(String(startMeta.linkedFrom.id));
    }

    let hops = 0;

    while (queue.length > 0 && hops < MAX_ANCESTOR_HOPS) {
        const key = queue.shift()!;

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        hops += 1;

        const ancestor = sessions[key];

        if (ancestor === undefined) {
            continue;
        }

        if (ancestor.peerOrigin !== undefined || isPeerPrincipalId(ancestor.createdBy)) {
            return true;
        }

        if (ancestor.forkedFrom !== undefined) {
            queue.push(String(ancestor.forkedFrom.id));
        }

        if (ancestor.linkedFrom !== undefined) {
            queue.push(String(ancestor.linkedFrom.id));
        }
    }

    return false;
}

function isNonTerminalTaskStatus(status: string | undefined): boolean {
    return status !== undefined && status !== "terminal";
}

async function readAtomicIdleSnapshot(
    app: PocketApp,
    sessionId: number,
    signal: AbortSignal | undefined,
): Promise<AtomicConversationSnapshot> {
    const cid = sessionId as unknown as ConversationId;
    const subject = app.peerSessionSubject(cid);

    if (subject.isSubagentOrInternal || app.parentOf(cid) !== undefined) {
        throw new PeerTransferSourceError(
            "SESSION_INELIGIBLE",
            403,
            "Subagent or internal conversations cannot be transferred.",
        );
    }

    if (subject.removed || !subject.exists) {
        throw new PeerTransferSourceError("SESSION_NOT_FOUND", 404, "Source session not found.");
    }

    if (subject.isPip) {
        throw new PeerTransferSourceError(
            "SESSION_INELIGIBLE",
            403,
            "PiP assistant sessions cannot be transferred.",
        );
    }

    if (subject.isWorkspace) {
        throw new PeerTransferSourceError(
            "SESSION_INELIGIBLE",
            403,
            "Remote or sandbox workspace sessions cannot be transferred.",
        );
    }

    if (subject.peerOrigin !== undefined) {
        throw new PeerTransferSourceError(
            "SESSION_INELIGIBLE",
            403,
            "Peer-originated sessions cannot be transferred.",
        );
    }

    const readContext =
        signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);

    try {
        await app.harness.commit(async (tx) => {
            const key = String(sessionId);
            const [sessionsDoc, deletedDoc] = await Promise.all([
                tx.doc(SessionsDoc),
                tx.doc(DeletedDoc),
            ]);

            if (deletedDoc.items[key] !== undefined) {
                throw new PeerTransferSourceError(
                    "SESSION_NOT_FOUND",
                    404,
                    "Source session has been removed.",
                );
            }

            const meta = sessionsDoc.items[key];

            if (meta === undefined) {
                throw new PeerTransferSourceError(
                    "SESSION_NOT_FOUND",
                    404,
                    "Source session not found.",
                );
            }

            if (meta.pip !== undefined) {
                throw new PeerTransferSourceError(
                    "SESSION_INELIGIBLE",
                    403,
                    "PiP assistant sessions cannot be transferred.",
                );
            }

            if (workspaceScheme(meta.cwd) !== undefined || meta.peerSandbox !== undefined) {
                throw new PeerTransferSourceError(
                    "SESSION_INELIGIBLE",
                    403,
                    "Remote or sandbox workspace sessions cannot be transferred.",
                );
            }

            if (hasPeerOriginLineage(sessionsDoc.items, key, meta)) {
                throw new PeerTransferSourceError(
                    "SESSION_INELIGIBLE",
                    403,
                    "Peer-originated sessions and their descendants cannot be transferred.",
                );
            }

            // Clone durable metadata before aborting the read-only tx so draft revocation is safe.
            const clonedMeta = JSON.parse(JSON.stringify(meta)) as SessionMeta;
            const subagentsRoot = await tx.doc(SubagentsDoc, cid);
            const conversationSet = new Set<ConversationId>(app.conversationsOf(cid));

            for (const record of Object.values(subagentsRoot.agents)) {
                conversationSet.add(record.conversationId);
            }

            // Check root subagent outbox / sending / courier state.
            if ((subagentsRoot.outbox?.length ?? 0) > 0) {
                throw new PeerTransferSourceError(
                    "SOURCE_NOT_IDLE",
                    409,
                    "Source session has pending subagent reports waiting to be delivered.",
                );
            }

            if (
                subagentsRoot.sending !== undefined &&
                subagentsRoot.sending.discarded !== true &&
                subagentsRoot.sending.reports.length > 0
            ) {
                throw new PeerTransferSourceError(
                    "SOURCE_NOT_IDLE",
                    409,
                    "Source session is actively delivering subagent reports.",
                );
            }

            if (subagentsRoot.courier !== undefined) {
                const courierTask = await tx.task(subagentsRoot.courier);

                if (isNonTerminalTaskStatus(courierTask?.state.status)) {
                    throw new PeerTransferSourceError(
                        "SOURCE_NOT_IDLE",
                        409,
                        "Source session has an active subagent report courier.",
                    );
                }
            }

            // Check root + every subagent conversation atomically for active work.
            for (const convId of conversationSet) {
                if (app.isBusy(convId) || app.isCompacting(convId)) {
                    throw new PeerTransferSourceError(
                        "SOURCE_NOT_IDLE",
                        409,
                        "Source session is currently busy.",
                    );
                }

                if (app.approvals.forConversation(convId).length > 0) {
                    throw new PeerTransferSourceError(
                        "SOURCE_NOT_IDLE",
                        409,
                        "Source session has pending approval requests.",
                    );
                }

                const [live, inbox, held, peerQueue, interrupts, surfaces, background, proxies] =
                    await Promise.all([
                        tx.doc(LiveDoc, convId),
                        tx.doc(InboxDoc, convId),
                        tx.doc(HeldDoc, convId),
                        tx.doc(PeerQueueDoc, convId),
                        tx.doc(InterruptsDoc, convId),
                        tx.doc(SurfacesDoc, convId),
                        tx.doc(BackgroundDoc, convId),
                        tx.doc(PeerWorkerProxiesDoc, convId),
                    ]);

                if (
                    live.run !== undefined ||
                    (live.compactions !== undefined && live.compactions.length > 0)
                ) {
                    throw new PeerTransferSourceError(
                        "SOURCE_NOT_IDLE",
                        409,
                        "Source session has an active run or compaction.",
                    );
                }

                if (inbox.items.length > 0) {
                    throw new PeerTransferSourceError(
                        "SOURCE_NOT_IDLE",
                        409,
                        "Source session has queued inbox messages.",
                    );
                }

                if (held.items.length > 0) {
                    throw new PeerTransferSourceError(
                        "SOURCE_NOT_IDLE",
                        409,
                        "Source session has held messages.",
                    );
                }

                if (peerQueue.items.length > 0) {
                    throw new PeerTransferSourceError(
                        "SOURCE_NOT_IDLE",
                        409,
                        "Source session has queued peer messages.",
                    );
                }

                if (peerQueue.courier !== undefined) {
                    const pqCourier = await tx.task(peerQueue.courier as unknown as TaskId);

                    if (isNonTerminalTaskStatus(pqCourier?.state.status)) {
                        throw new PeerTransferSourceError(
                            "SOURCE_NOT_IDLE",
                            409,
                            "Source session has an active peer queue courier.",
                        );
                    }
                }

                if (Object.keys(interrupts.pending).length > 0) {
                    throw new PeerTransferSourceError(
                        "SOURCE_NOT_IDLE",
                        409,
                        "Source session has pending interrupt handoffs.",
                    );
                }

                for (const surface of Object.values(surfaces.items)) {
                    if (
                        surface.status === "open" &&
                        (surface.wait !== undefined || (surface.pending?.length ?? 0) > 0)
                    ) {
                        throw new PeerTransferSourceError(
                            "SOURCE_NOT_IDLE",
                            409,
                            "Source session has an open waiting interactive surface card.",
                        );
                    }
                }

                for (const job of Object.values(background.items)) {
                    if (job.status === "starting" || job.status === "running") {
                        throw new PeerTransferSourceError(
                            "SOURCE_NOT_IDLE",
                            409,
                            "Source session has an active background job.",
                        );
                    }
                }

                for (const proxy of Object.values(proxies.items)) {
                    if (
                        proxy.controlledRunActive === true ||
                        (proxy.controlledSubmissionIds !== undefined &&
                            proxy.controlledSubmissionIds.length > 0)
                    ) {
                        throw new PeerTransferSourceError(
                            "SOURCE_NOT_IDLE",
                            409,
                            "Source session has an active remote peer worker run.",
                        );
                    }
                }
            }

            // Capture exact anchor and full raw entry stream (descending) within the same atomic tx.
            const latestId = await tx.latestEntryId(cid);
            const rawEntriesDesc: EntryRecord[] = [];
            let cursor: Cursor | undefined;

            while (true) {
                signal?.throwIfAborted();

                const page = await tx.scanEntries(
                    { conversationId: cid, order: "descending" },
                    ENTRY_SCAN_PAGE_SIZE,
                    cursor,
                );

                for (const entry of page.items) {
                    rawEntriesDesc.push(entry);
                }

                if (page.next === undefined || page.items.length === 0) {
                    break;
                }

                cursor = page.next;
            }

            const snapshot: AtomicConversationSnapshot = {
                meta: clonedMeta,
                rawEntriesDesc,
                lastEntryId: latestId === undefined ? null : (latestId as unknown as number),
                totalEntryCount: rawEntriesDesc.length,
            };

            // Abort the transaction intentionally so ZERO missing documents are ever created in SQLite.
            throw new ReadOnlySnapshotResult(snapshot);
        }, readContext);
    } catch (error) {
        if (error instanceof ReadOnlySnapshotResult) {
            return error.value as AtomicConversationSnapshot;
        }

        throw error;
    }

    throw new PeerTransferSourceError("SOURCE_NOT_IDLE", 409, "Source snapshot did not complete.");
}

function entryTimestamp(message: Record<string, unknown> | undefined): number | null {
    const at = message?.timestamp;

    return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null;
}

function hasUploadRefData(data: unknown): boolean {
    if (!isPlainRecord(data)) {
        return false;
    }

    return Array.isArray(data.uploads) && data.uploads.length > 0;
}

function extractPortableTextEntry(
    raw: EntryRecord,
    counts: MutableExcludedCounts,
):
    | {
          readonly id: number;
          readonly role: "user" | "assistant";
          readonly rawText: string;
          readonly at: number | null;
      }
    | undefined {
    const id = raw.id as unknown as number;
    const message = raw.model?.[0] as Record<string, unknown> | undefined;

    switch (raw.kind) {
        case UPLOAD_INPUT:

        case "pi.user": {
            const content = message?.content;

            if (raw.kind === UPLOAD_INPUT && hasUploadRefData(raw.data)) {
                counts.attachmentParts += 1;
            }

            let rawText = "";

            if (typeof content === "string") {
                if (content.startsWith(FILE_BLOCK)) {
                    counts.attachmentParts += 1;
                    rawText = "";
                } else if (content.startsWith(CONTEXT_BLOCK)) {
                    counts.contextBlocks += 1;
                    rawText = "";
                } else {
                    rawText = content;
                }
            } else if (Array.isArray(content)) {
                const textParts: string[] = [];

                for (const rawPart of content) {
                    const part = rawPart as { type?: unknown; text?: unknown } | undefined;

                    if (part === undefined || part === null || typeof part !== "object") {
                        continue;
                    }

                    if (part.type === "image") {
                        counts.attachmentParts += 1;
                        continue;
                    }

                    if (part.type !== "text" || typeof part.text !== "string") {
                        counts.attachmentParts += 1;
                        continue;
                    }

                    if (part.text.startsWith(FILE_BLOCK)) {
                        counts.attachmentParts += 1;
                        continue;
                    }

                    if (part.text.startsWith(CONTEXT_BLOCK)) {
                        counts.contextBlocks += 1;
                        continue;
                    }

                    textParts.push(part.text);
                }

                rawText = textParts.join("\n");
            }

            const stripped = rawText.replace(FROM_PREFIX, "");
            const [written, attachmentBlock] = splitAttachments(stripped);

            if (attachmentBlock !== undefined) {
                counts.attachmentParts += 1;
            }

            const trimmed = written.trim();

            if (trimmed === "") {
                counts.emptyOrOmittedEntries += 1;

                return undefined;
            }

            return {
                id,
                role: "user",
                rawText: trimmed,
                at: entryTimestamp(message),
            };
        }

        case "pi.assistant": {
            const content = message?.content;
            const textParts: string[] = [];

            if (Array.isArray(content)) {
                for (const rawPart of content) {
                    const part = rawPart as { type?: unknown; text?: unknown } | undefined;

                    if (part === undefined || part === null || typeof part !== "object") {
                        continue;
                    }

                    if (part.type === "text" && typeof part.text === "string") {
                        if (part.text.trim() !== "") {
                            textParts.push(part.text);
                        }
                    } else if (part.type === "thinking") {
                        counts.assistantThinkingBlocks += 1;
                    } else if (part.type === "toolCall") {
                        counts.assistantToolCallBlocks += 1;
                    }
                }
            }

            const joined = textParts.join("\n").trim();

            if (joined === "") {
                counts.emptyOrOmittedEntries += 1;

                return undefined;
            }

            return {
                id,
                role: "assistant",
                rawText: joined,
                at: entryTimestamp(message),
            };
        }

        case "pi.system": {
            counts.systemEntries += 1;

            return undefined;
        }

        case "pi.tool-result": {
            counts.toolResultEntries += 1;

            return undefined;
        }

        case TURN_NOTE_ENTRY:
        case FROM_PI_ENTRY:
        case SHELL_ENTRY:
        case COMMAND_ENTRY:
        case NOTE_ENTRY:
        case "pi.compaction":

        case "pi.reset": {
            counts.internalEntries += 1;

            return undefined;
        }

        default: {
            counts.internalEntries += 1;

            return undefined;
        }
    }
}

function assertNoLikelySecret(text: string, location: string): void {
    if (findLikelySecret(text) !== undefined) {
        throw new PeerTransferSourceError(
            "SECRET_CONTENT_DETECTED",
            403,
            `Export refused: likely secret content detected in ${location}.`,
        );
    }
}

function buildPortableTranscript(
    rawEntriesDesc: readonly EntryRecord[],
    redact: (text: string) => string,
    bounds: ResolvedBounds,
): {
    readonly entries: readonly PeerTransferTranscriptEntry[];
    readonly transcriptBytes: number;
    readonly counts: PeerTransferExcludedCounts;
} {
    const counts: MutableExcludedCounts = {
        olderPortableEntries: 0,
        systemEntries: 0,
        toolResultEntries: 0,
        assistantThinkingBlocks: 0,
        assistantToolCallBlocks: 0,
        attachmentParts: 0,
        contextBlocks: 0,
        internalEntries: 0,
        emptyOrOmittedEntries: 0,
    };
    const effectiveEntryMaxBytes = Math.min(bounds.maxEntryBytes, bounds.maxTotalBytes);
    const selectedDesc: PeerTransferTranscriptEntry[] = [];
    let transcriptBytes = 0;
    let windowFull = false;

    for (const raw of rawEntriesDesc) {
        const extracted = extractPortableTextEntry(raw, counts);

        if (extracted === undefined) {
            continue;
        }

        if (windowFull || selectedDesc.length >= bounds.maxEntries) {
            windowFull = true;
            counts.olderPortableEntries += 1;
            continue;
        }

        // Redact via HiddenValues FIRST, scan FULL uncapped text BEFORE truncation, then sanitize/cap.
        const redacted = redact(extracted.rawText);

        assertNoLikelySecret(redacted, "session transcript");

        const { text, truncated } = sanitizePeerPlainText(redacted, effectiveEntryMaxBytes);

        assertNoLikelySecret(text, "session transcript");

        const entryBytes = Buffer.byteLength(text, "utf8");

        if (transcriptBytes + entryBytes > bounds.maxTotalBytes) {
            windowFull = true;
            counts.olderPortableEntries += 1;
            continue;
        }

        transcriptBytes += entryBytes;
        selectedDesc.push(
            Object.freeze({
                id: extracted.id,
                role: extracted.role,
                text,
                truncated,
                at: extracted.at,
            }),
        );
    }

    selectedDesc.reverse();

    return {
        entries: Object.freeze(selectedDesc),
        transcriptBytes,
        counts: Object.freeze({ ...counts }),
    };
}

function resolveCanonicalLocalCwd(rawCwd: string): string {
    if (workspaceScheme(rawCwd) !== undefined || !isAbsolute(rawCwd)) {
        throw new PeerTransferSourceError(
            "SOURCE_CWD_INVALID",
            400,
            "Source session folder must be a local absolute directory.",
        );
    }

    let real: string;

    try {
        real = realpathSync(rawCwd);

        if (!statSync(real).isDirectory()) {
            throw new Error("not a directory");
        }
    } catch {
        throw new PeerTransferSourceError(
            "SOURCE_CWD_INVALID",
            400,
            "Source session folder is not an accessible local directory.",
        );
    }

    if (workspaceScheme(real) !== undefined) {
        throw new PeerTransferSourceError(
            "SESSION_INELIGIBLE",
            403,
            "Remote or sandbox workspace sessions cannot be transferred.",
        );
    }

    return real;
}

function isBareRepoDirSync(dir: string): boolean {
    try {
        const head = lstatSync(join(dir, "HEAD"), { throwIfNoEntry: false });
        const objects = lstatSync(join(dir, "objects"), { throwIfNoEntry: false });
        const refs = lstatSync(join(dir, "refs"), { throwIfNoEntry: false });
        const config = lstatSync(join(dir, "config"), { throwIfNoEntry: false });

        if (
            head === undefined ||
            !head.isFile() ||
            objects === undefined ||
            !objects.isDirectory() ||
            refs === undefined ||
            !refs.isDirectory() ||
            config === undefined ||
            !config.isFile() ||
            config.size > 256 * 1024
        ) {
            return false;
        }

        const configText = readFileSync(join(dir, "config"), "utf8");

        return /^\s*bare\s*=\s*(?:true|yes|1|on)\b/im.test(configText);
    } catch {
        return false;
    }
}

function findAncestorDotGitSync(canonicalDir: string): string | undefined {
    let current = dirname(canonicalDir);

    for (let depth = 0; depth < MAX_FS_WALK_DEPTH; depth += 1) {
        if (current === canonicalDir) {
            return undefined;
        }

        const dotGit = lstatSync(join(current, ".git"), { throwIfNoEntry: false });

        if (dotGit !== undefined) {
            return current;
        }

        const parent = dirname(current);

        if (parent === current) {
            return undefined;
        }

        current = parent;
    }

    return undefined;
}

async function disableGitDriverFlags(repoRoot: string): Promise<string[]> {
    let out: string;

    try {
        out = await git(
            repoRoot,
            [
                "config",
                "--includes",
                "--name-only",
                "--null",
                "--get-regexp",
                DRIVER_CONFIG_KEY_REGEX,
            ],
            {
                hardened: true,
                maxBuffer: MAX_DRIVER_CONFIG_BYTES,
                timeoutMs: DRIVER_CONFIG_TIMEOUT_MS,
                rejectStderr: true,
            },
        );
    } catch (error) {
        if (error instanceof GitError && error.exitCode === 1 && error.quiet) {
            return [];
        }

        throw new PeerTransferSourceError(
            "GIT_UNSUPPORTED",
            400,
            "Git transfer refused: effective Git driver configuration could not be verified.",
        );
    }

    let parsed: { readonly filters: readonly string[]; readonly diffs: readonly string[] };

    try {
        parsed = parseDriverConfigKeys(out);
    } catch {
        throw new PeerTransferSourceError(
            "GIT_UNSUPPORTED",
            400,
            "Git transfer refused: effective Git driver configuration exceeds safety limits.",
        );
    }

    const flags: string[] = [];

    for (const name of parsed.filters) {
        flags.push(
            "-c",
            `filter.${name}.clean=`,
            "-c",
            `filter.${name}.smudge=`,
            "-c",
            `filter.${name}.process=`,
            "-c",
            `filter.${name}.required=false`,
        );
    }

    for (const name of parsed.diffs) {
        flags.push("-c", `diff.${name}.textconv=`, "-c", `diff.${name}.command=`);
    }

    return flags;
}

function assertSafeTransferGitPath(app: PocketApp, repoRoot: string, relPath: string): void {
    const normalized = relPath.normalize("NFC");

    if (
        normalized === "" ||
        normalized.startsWith("/") ||
        normalized.includes("\\") ||
        normalized.includes("\0") ||
        /[\x00-\x1f\x7f]/.test(normalized)
    ) {
        throw new PeerTransferSourceError(
            "GIT_UNSUPPORTED",
            400,
            "Repository contains an unsafe relative file path.",
        );
    }

    const segments = normalized.split("/");

    for (const segment of segments) {
        const lower = segment.toLowerCase();

        if (segment === "" || segment === "." || segment === "..") {
            throw new PeerTransferSourceError(
                "GIT_UNSUPPORTED",
                400,
                "Repository contains an invalid relative file path.",
            );
        }

        if (lower === ".git") {
            throw new PeerTransferSourceError(
                "GIT_SECRET_PATH",
                403,
                "Repository changes touching .git internals cannot be transferred.",
            );
        }

        if (lower === ".gitmodules") {
            throw new PeerTransferSourceError(
                "GIT_SUBMODULE_FORBIDDEN",
                400,
                "Repository contains dirty .gitmodules, which is not supported for transfer.",
            );
        }

        if (isEnvFile(segment)) {
            throw new PeerTransferSourceError(
                "GIT_SECRET_PATH",
                403,
                "Repository contains changes to an environment secret file, which cannot be transferred.",
            );
        }
    }

    if (isPortableSecretPath(`/${normalized}`)) {
        throw new PeerTransferSourceError(
            "GIT_SECRET_PATH",
            403,
            "Repository contains changes to a protected secret path, which cannot be transferred.",
        );
    }

    const baseLower = segments[segments.length - 1]!.toLowerCase();

    if (
        SENSITIVE_BASENAMES.has(baseLower) ||
        SENSITIVE_EXTENSIONS.some((ext) => baseLower.endsWith(ext))
    ) {
        throw new PeerTransferSourceError(
            "GIT_SECRET_PATH",
            403,
            "Repository contains changes to a sensitive configuration or credential file, which cannot be transferred.",
        );
    }

    if (app.secrets.blocked("read", { path: normalized }, repoRoot) !== undefined) {
        throw new PeerTransferSourceError(
            "GIT_SECRET_PATH",
            403,
            "Repository contains changes to a protected secret file, which cannot be transferred.",
        );
    }
}

interface RawDiffRecord {
    readonly path: string;
    readonly status: "added" | "modified" | "deleted";
}

function parseAndVerifyRawDiff(app: PocketApp, repoRoot: string, rawOut: string): RawDiffRecord[] {
    if (rawOut === "") {
        return [];
    }

    if (!rawOut.endsWith("\0")) {
        throw new PeerTransferSourceError(
            "GIT_UNSUPPORTED",
            400,
            "Git diff metadata output was malformed.",
        );
    }

    const fields = rawOut.slice(0, -1).split("\0");

    if (fields.length % 2 !== 0) {
        throw new PeerTransferSourceError(
            "GIT_UNSUPPORTED",
            400,
            "Git diff metadata output was malformed.",
        );
    }

    const records: RawDiffRecord[] = [];

    for (let index = 0; index < fields.length; index += 2) {
        const header = fields[index]!;
        const path = fields[index + 1]!;
        const match = RAW_DIFF_HEADER_RE.exec(header);

        if (match === null) {
            throw new PeerTransferSourceError(
                "GIT_UNSUPPORTED",
                400,
                "Git diff metadata contained an unsupported entry.",
            );
        }

        const oldMode = match[1]!;
        const newMode = match[2]!;
        const code = match[3]!;

        if (oldMode === "120000" || newMode === "120000") {
            throw new PeerTransferSourceError(
                "GIT_SYMLINK_FORBIDDEN",
                400,
                "Repository contains symbolic link changes (mode 120000), which are not supported for transfer.",
            );
        }

        if (oldMode === "160000" || newMode === "160000") {
            throw new PeerTransferSourceError(
                "GIT_SUBMODULE_FORBIDDEN",
                400,
                "Repository contains submodule/gitlink changes (mode 160000), which are not supported for transfer.",
            );
        }

        const allowedModes = new Set(["000000", "100644", "100755"]);

        if (!allowedModes.has(oldMode) || !allowedModes.has(newMode)) {
            throw new PeerTransferSourceError(
                "GIT_UNSUPPORTED",
                400,
                "Repository contains unsupported Git file modes.",
            );
        }

        assertSafeTransferGitPath(app, repoRoot, path);

        const status: "added" | "modified" | "deleted" =
            code === "A" ? "added" : code === "D" ? "deleted" : "modified";

        records.push({ path, status });
    }

    return records;
}

function assertNoBinaryInNumstat(
    numstatRaw: string,
): Map<string, { added: number; removed: number }> {
    if (numstatRaw === "") {
        return new Map();
    }

    const fields = numstatRaw.split("\0");

    for (const field of fields) {
        if (field === "") {
            continue;
        }

        if (field.startsWith("-\t-\t")) {
            throw new PeerTransferSourceError(
                "GIT_BINARY_FORBIDDEN",
                400,
                "Repository contains binary file changes, which are not supported for transfer.",
            );
        }
    }

    const parsed = parseNumstat(numstatRaw);
    const out = new Map<string, { added: number; removed: number }>();

    for (const [path, counts] of parsed) {
        if (counts.added === undefined || counts.removed === undefined) {
            throw new PeerTransferSourceError(
                "GIT_BINARY_FORBIDDEN",
                400,
                "Repository contains binary file changes, which are not supported for transfer.",
            );
        }

        out.set(path, { added: counts.added, removed: counts.removed });
    }

    return out;
}

async function inspectSourceGitState(
    app: PocketApp,
    sessionId: number,
    canonicalCwd: string,
    bounds: ResolvedBounds,
    signal: AbortSignal | undefined,
): Promise<GitInspectionResult> {
    signal?.throwIfAborted();

    const dotGitStat = lstatSync(join(canonicalCwd, ".git"), { throwIfNoEntry: false });

    if (dotGitStat === undefined) {
        if (isBareRepoDirSync(canonicalCwd)) {
            throw new PeerTransferSourceError(
                "GIT_UNSUPPORTED",
                400,
                "Bare Git repositories are not supported for transfer.",
            );
        }

        if (findAncestorDotGitSync(canonicalCwd) !== undefined) {
            throw new PeerTransferSourceError(
                "GIT_UNSUPPORTED",
                400,
                "Session folder is a subdirectory of a Git repository; only repository roots are eligible for transfer.",
            );
        }

        return { snapshot: null, statusHash: null };
    }

    const eligibility = inspectEligibleLocalGitRepoRootSync(canonicalCwd);

    if (!eligibility.eligible) {
        throw new PeerTransferSourceError("GIT_UNSUPPORTED", 400, eligibility.reason);
    }

    if (!eligibility.hasHeadCommit) {
        throw new PeerTransferSourceError(
            "GIT_UNSUPPORTED",
            400,
            "Repository has an unborn HEAD (no commits yet).",
        );
    }

    // Pure-FS check for detached HEAD and in-progress merge/rebase/cherry-pick/revert/bisect.
    const headRaw = readFileSync(join(eligibility.gitDir, "HEAD"), "utf8").trim();

    if (!headRaw.startsWith("ref: refs/heads/")) {
        throw new PeerTransferSourceError(
            "GIT_UNSUPPORTED",
            400,
            "Detached HEAD is not supported for transfer; check out a branch first.",
        );
    }

    for (const marker of IN_PROGRESS_GIT_MARKERS) {
        if (lstatSync(join(eligibility.gitDir, marker), { throwIfNoEntry: false }) !== undefined) {
            throw new PeerTransferSourceError(
                "GIT_UNSUPPORTED",
                400,
                "Repository has an in-progress Git operation (merge, rebase, cherry-pick, revert, or bisect).",
            );
        }
    }

    const driverFlags = await disableGitDriverFlags(canonicalCwd);

    signal?.throwIfAborted();

    const runHardened = (args: readonly string[], maxBuffer = MAX_GIT_RAW_DIFF_BYTES) =>
        git(canonicalCwd, [...driverFlags, ...args], {
            hardened: true,
            timeoutMs: GIT_INSPECT_TIMEOUT_MS,
            maxBuffer,
        });

    let headSha: string;
    let rawBranch: string;

    try {
        headSha = (await runHardened(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).trim();
        rawBranch = (await runHardened(["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
    } catch {
        throw new PeerTransferSourceError(
            "GIT_UNSUPPORTED",
            400,
            "Repository HEAD or active branch could not be verified.",
        );
    }

    if (!SHA1_HEX_RE.test(headSha)) {
        throw new PeerTransferSourceError(
            "GIT_UNSUPPORTED",
            400,
            "Repository HEAD must resolve to a 40-character commit SHA.",
        );
    }

    const branch = sanitizePeerOneLine(rawBranch, 120);

    if (branch === "") {
        throw new PeerTransferSourceError(
            "GIT_UNSUPPORTED",
            400,
            "Repository branch name is empty or invalid.",
        );
    }

    if (app.hidden.replace(branch, sessionId) !== branch) {
        throw new PeerTransferSourceError(
            "SECRET_CONTENT_DETECTED",
            403,
            "Export refused: hidden secret value detected in Git branch name.",
        );
    }

    assertNoLikelySecret(branch, "Git branch name");

    signal?.throwIfAborted();

    let statusRaw: string;

    try {
        statusRaw = await runHardened(
            ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            MAX_GIT_STATUS_BYTES,
        );
    } catch (error) {
        if (error instanceof GitError && /maxBuffer/i.test(error.message)) {
            throw new PeerTransferSourceError(
                "GIT_LIMIT_EXCEEDED",
                413,
                "Repository status exceeds the transfer safety limit.",
            );
        }

        throw new PeerTransferSourceError(
            "GIT_UNSUPPORTED",
            400,
            "Repository working-tree status could not be inspected.",
        );
    }

    const statusEntries = parseStatus(statusRaw);

    if (statusEntries.length > bounds.maxGitFiles) {
        throw new PeerTransferSourceError(
            "GIT_LIMIT_EXCEEDED",
            413,
            `Repository has ${statusEntries.length} changed files, exceeding the ${bounds.maxGitFiles}-file transfer limit.`,
        );
    }

    for (const entry of statusEntries) {
        if (entry.code === "??") {
            throw new PeerTransferSourceError(
                "GIT_UNTRACKED_FILES",
                400,
                "Repository contains untracked files; commit, stash, or remove them before transferring.",
            );
        }

        if (entry.code.includes("U") || entry.code === "AA" || entry.code === "DD") {
            throw new PeerTransferSourceError(
                "GIT_CONFLICT",
                400,
                "Repository contains unmerged or conflicted files.",
            );
        }

        assertSafeTransferGitPath(app, canonicalCwd, entry.path);

        if (entry.from !== undefined) {
            assertSafeTransferGitPath(app, canonicalCwd, entry.from);
        }

        const worktreeStat = lstatSync(join(canonicalCwd, entry.path), { throwIfNoEntry: false });

        if (worktreeStat?.isSymbolicLink()) {
            throw new PeerTransferSourceError(
                "GIT_SYMLINK_FORBIDDEN",
                400,
                "Repository contains symbolic link changes (mode 120000), which are not supported for transfer.",
            );
        }

        if (worktreeStat?.isDirectory()) {
            throw new PeerTransferSourceError(
                "GIT_SUBMODULE_FORBIDDEN",
                400,
                "Repository contains submodule/gitlink changes (mode 160000), which are not supported for transfer.",
            );
        }
    }

    signal?.throwIfAborted();

    let rawHeadDiff: string;
    let rawCachedDiff: string;
    let numstatHead: string;
    let numstatCached: string;

    try {
        [rawHeadDiff, rawCachedDiff, numstatHead, numstatCached] = await Promise.all([
            runHardened(["diff", "--raw", "-z", ...DIFF_SAFE_FLAGS, "HEAD"]),
            runHardened(["diff", "--cached", "--raw", "-z", ...DIFF_SAFE_FLAGS, "HEAD"]),
            runHardened(["diff", "--numstat", "-z", ...DIFF_SAFE_FLAGS, "HEAD"]),
            runHardened(["diff", "--cached", "--numstat", "-z", ...DIFF_SAFE_FLAGS, "HEAD"]),
        ]);
    } catch (error) {
        if (error instanceof GitError && /maxBuffer/i.test(error.message)) {
            throw new PeerTransferSourceError(
                "GIT_LIMIT_EXCEEDED",
                413,
                "Repository diff metadata exceeds the transfer safety limit.",
            );
        }

        throw new PeerTransferSourceError(
            "GIT_UNSUPPORTED",
            400,
            "Repository diff metadata could not be inspected.",
        );
    }

    const headRecords = parseAndVerifyRawDiff(app, canonicalCwd, rawHeadDiff);

    parseAndVerifyRawDiff(app, canonicalCwd, rawCachedDiff);

    if (headRecords.length > bounds.maxGitFiles) {
        throw new PeerTransferSourceError(
            "GIT_LIMIT_EXCEEDED",
            413,
            `Repository has ${headRecords.length} changed files, exceeding the ${bounds.maxGitFiles}-file transfer limit.`,
        );
    }

    const headNumstat = assertNoBinaryInNumstat(numstatHead);

    assertNoBinaryInNumstat(numstatCached);

    signal?.throwIfAborted();

    let diffPatch = "";

    if (headRecords.length > 0) {
        try {
            diffPatch = await runHardened(
                ["diff", ...DIFF_SAFE_FLAGS, "HEAD"],
                bounds.maxGitDiffBytes + 64 * 1024,
            );
        } catch (error) {
            if (error instanceof GitError && /maxBuffer/i.test(error.message)) {
                throw new PeerTransferSourceError(
                    "GIT_LIMIT_EXCEEDED",
                    413,
                    `Git diff exceeds the ${bounds.maxGitDiffBytes}-byte transfer limit.`,
                );
            }

            throw new PeerTransferSourceError(
                "GIT_UNSUPPORTED",
                400,
                "Repository diff could not be generated.",
            );
        }
    }

    const diffBytes = Buffer.byteLength(diffPatch, "utf8");

    if (diffBytes > bounds.maxGitDiffBytes) {
        throw new PeerTransferSourceError(
            "GIT_LIMIT_EXCEEDED",
            413,
            `Git diff (${diffBytes} bytes) exceeds the ${bounds.maxGitDiffBytes}-byte transfer limit.`,
        );
    }

    if (
        diffPatch.includes("\0") ||
        /^Binary files .* differ$/m.test(diffPatch) ||
        /^GIT binary patch$/m.test(diffPatch)
    ) {
        throw new PeerTransferSourceError(
            "GIT_BINARY_FORBIDDEN",
            400,
            "Repository contains binary file changes, which are not supported for transfer.",
        );
    }

    if (diffPatch !== "") {
        if (app.hidden.replace(diffPatch, sessionId) !== diffPatch) {
            throw new PeerTransferSourceError(
                "SECRET_CONTENT_DETECTED",
                403,
                "Export refused: hidden secret value detected in Git diff.",
            );
        }

        assertNoLikelySecret(diffPatch, "Git diff");
    }

    const changedFiles: PeerTransferGitChangedFile[] = headRecords
        .map((record) => {
            const counts = headNumstat.get(record.path) ?? { added: 0, removed: 0 };

            return Object.freeze({
                path: record.path,
                status: record.status,
                added: counts.added,
                removed: counts.removed,
            });
        })
        .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

    const statusHash = createHash("sha256")
        .update(
            JSON.stringify({
                headSha,
                branch,
                statusRaw,
                diffPatch,
            }),
            "utf8",
        )
        .digest("hex");

    return {
        snapshot: Object.freeze({
            headSha,
            branch,
            changedFiles: Object.freeze(changedFiles),
            diffPatch,
            diffBytes,
        }),
        statusHash,
    };
}

/**
 * Compute the deterministic SHA-256 `confirmationHash` binding source identity, target peer link,
 * atomic concurrency anchor, and the exact bounded export payload.
 */
export function computePeerTransferConfirmationHash(input: {
    readonly source: PeerTransferSourceInfo;
    readonly target: PeerTransferTargetInfo;
    readonly anchor: PeerTransferSourceAnchor;
    readonly exportPayload: PeerTransferExportPayload;
}): string {
    const canonical = JSON.stringify({
        version: TRANSFER_EXPORT_VERSION,
        source: {
            sessionId: input.source.sessionId,
            title: input.source.title,
            createdAt: input.source.createdAt,
            updatedAt: input.source.updatedAt,
        },
        target: {
            linkId: input.target.linkId,
            peerId: input.target.peerId,
            peerName: input.target.peerName,
        },
        anchor: {
            lastEntryId: input.anchor.lastEntryId,
            entryCount: input.anchor.entryCount,
            metaUpdatedAt: input.anchor.metaUpdatedAt,
            gitHeadSha: input.anchor.gitHeadSha,
            gitStatusHash: input.anchor.gitStatusHash,
        },
        exportPayload: {
            version: input.exportPayload.version,
            title: input.exportPayload.title,
            entries: input.exportPayload.entries.map((entry) => ({
                id: entry.id,
                role: entry.role,
                text: entry.text,
                truncated: entry.truncated,
                at: entry.at,
            })),
            git:
                input.exportPayload.git === null
                    ? null
                    : {
                          headSha: input.exportPayload.git.headSha,
                          branch: input.exportPayload.git.branch,
                          changedFiles: input.exportPayload.git.changedFiles.map((file) => ({
                              path: file.path,
                              status: file.status,
                              added: file.added,
                              removed: file.removed,
                          })),
                          diffPatch: input.exportPayload.git.diffPatch,
                          diffBytes: input.exportPayload.git.diffBytes,
                      },
        },
    });

    return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Prepare a strictly read-only, bounded, secret-screened preview and portable export payload
 * for moving one idle local session to a confirmed non-sandbox outgoing peer link.
 */
export async function preparePeerTransferSource(
    app: PocketApp,
    input: PreparePeerTransferSourceInput,
): Promise<PeerTransferSourcePreview> {
    assertLiveUnscopedOwner(app, input.user);

    if (
        typeof input.sessionId !== "number" ||
        !Number.isSafeInteger(input.sessionId) ||
        input.sessionId < 1
    ) {
        throw new PeerTransferSourceError(
            "INVALID_INPUT",
            400,
            "Source session id must be a positive integer.",
        );
    }

    const bounds = resolveBounds(input.bounds);
    const target = resolveTargetLink(app, input.targetLinkId);

    input.signal?.throwIfAborted();

    // Ensure core secrets (owner token, auth.json, push.json, secret extension settings) are loaded.
    app.secrets.sync();

    const atomic = await readAtomicIdleSnapshot(app, input.sessionId, input.signal);
    const canonicalCwd = resolveCanonicalLocalCwd(atomic.meta.cwd);
    const redact = (text: string) => app.hidden.replace(text, input.sessionId);
    const redactedRawTitle = redact(atomic.meta.title ?? "New session");

    assertNoLikelySecret(redactedRawTitle, "session title");

    const title = sanitizePeerOneLine(redactedRawTitle, 120) || "New session";

    assertNoLikelySecret(title, "session title");

    const transcript = buildPortableTranscript(atomic.rawEntriesDesc, redact, bounds);
    const gitState = await inspectSourceGitState(
        app,
        input.sessionId,
        canonicalCwd,
        bounds,
        input.signal,
    );
    const source: PeerTransferSourceInfo = Object.freeze({
        sessionId: input.sessionId,
        title,
        createdAt: atomic.meta.createdAt,
        updatedAt: atomic.meta.updatedAt,
    });
    const anchor: PeerTransferSourceAnchor = Object.freeze({
        lastEntryId: atomic.lastEntryId,
        entryCount: atomic.totalEntryCount,
        metaUpdatedAt: atomic.meta.updatedAt,
        gitHeadSha: gitState.snapshot?.headSha ?? null,
        gitStatusHash: gitState.statusHash,
    });
    const exportPayload: PeerTransferExportPayload = Object.freeze({
        version: TRANSFER_EXPORT_VERSION,
        title,
        entries: transcript.entries,
        git: gitState.snapshot,
    });
    const confirmationHash = computePeerTransferConfirmationHash({
        source,
        target,
        anchor,
        exportPayload,
    });
    const includedGit: PeerTransferIncludedGitSummary | null =
        gitState.snapshot === null
            ? null
            : Object.freeze({
                  headSha: gitState.snapshot.headSha,
                  branch: gitState.snapshot.branch,
                  changedFileCount: gitState.snapshot.changedFiles.length,
                  changedFiles: gitState.snapshot.changedFiles,
                  diffBytes: gitState.snapshot.diffBytes,
              });
    const included: PeerTransferIncludedSummary = Object.freeze({
        title,
        entryCount: transcript.entries.length,
        totalEntriesInSession: atomic.totalEntryCount,
        truncatedOlderEntries: transcript.counts.olderPortableEntries,
        transcriptBytes: transcript.transcriptBytes,
        git: includedGit,
    });
    const excludedCarriers: string[] = [...ALWAYS_EXCLUDED_CARRIERS];

    if (transcript.counts.olderPortableEntries > 0) {
        excludedCarriers.push("older_transcript_entries");
    }

    if (gitState.snapshot === null) {
        excludedCarriers.push("git_state_not_a_repository");
    }

    const excluded: PeerTransferExcludedSummary = Object.freeze({
        carriers: Object.freeze(excludedCarriers),
        counts: transcript.counts,
    });

    return Object.freeze({
        source,
        target,
        anchor,
        confirmationHash,
        included,
        excluded,
        exportPayload,
    });
}
