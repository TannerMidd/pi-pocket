/**
 * Canonical A-side durable source-bound worker proxy registry and bounded agent session lifecycle
 * service for M4/P2 Slice 2b (§D, §E, §F, rules 39–45, 47, 48).
 *
 * Security invariants:
 * - Stores durable source-family worker proxies (`peerw:<16-hex>`) and namespaced per-tool
 *   invocation receipts in conversation-scoped Pi Durable documents (`fork: "initial"`): forks
 *   never inherit remote workers or receipts, and raw B session IDs never leak into A transcripts.
 * - Strictly refuses `worktree: true`, raw numeric IDs, read-only `peer:` handles on mutations,
 *   cross-source addresses, cross-link `on:` mismatches, and conflicting key reuse BEFORE any
 *   network call (zero local fallback).
 * - Persists the canonical B `operationKey` and pre-allocated `proxyAddress` BEFORE sending any
 *   mutating HTTP call so crashes, timeouts, and server restarts reuse the exact same key and
 *   intent without duplicating remote sessions, messages, stops, or archives.
 * - Re-evaluates canonical A-side authority before sending and after the final network await,
 *   and cross-checks live remote status before granting the controlled-run Stop exception in
 *   plan mode (handling status drift fail-closed).
 */
import { createHash, randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ConversationId, TaskId, Tx } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import {
    type PeerMutationOp,
    PeerWorkerCallsDoc,
    PeerWorkerProxiesDoc,
    type PeerWorkerCallRecord,
    type PeerWorkerCallResult,
    type PeerWorkerProxy,
    SessionsDoc,
} from "../docs.ts";
import { quoted } from "../fence.ts";
import { isThinkingLevel } from "../models.ts";
import { formatPeerOperationKey } from "./admission-codec.ts";
import {
    evaluateAgentPeerSourceAuthority,
    type PeerAgentSourceAuthorityGrant,
} from "./agent-authority.ts";
import {
    assertAgentSourceEligibleBeforeLookup,
    clampInt,
    DEFAULT_ENTRIES_LIMIT,
    fetchBoundedAgentEntriesTail,
    formatPeerAgentReadForTool,
    isPeerWorkerAddress,
    MAX_ENTRIES_LIMIT,
    MAX_FORMATTED_READ_BYTES,
    MAX_MACHINE_NAME_LENGTH,
    PEER_WORKER_ADDRESS_PREFIX,
    type PeerAgentReadSessionResult,
    type PeerAgentReadSurface,
    renderProjectedEntries,
    resolveOutgoingPeerMachine,
    sliceSafely,
} from "./agent-read.ts";
import { type CanonicalValue, encodeCanonicalFrame } from "./canonical.ts";
import {
    canonicalPeerDelegationValues,
    type PeerDelegationPayload,
    validatePeerDelegationPayload,
} from "./delegation-codec.ts";
import { type PeerId, peerIdsEqual } from "./identity.ts";
import {
    FORBIDDEN_PEER_TEXT,
    MAX_PEER_MESSAGE_BODY_BYTES,
    MAX_PEER_MUTATION_MESSAGE_BYTES,
    MAX_PEER_START_BODY_BYTES,
    MAX_PEER_START_TITLE_LENGTH,
    MAX_SPEND_USD_LIMIT,
    PeerProtocolError,
    type PeerProtocolErrorCode,
    validatePeerDisplayName,
    validatePeerModelId,
} from "./limits.ts";
import {
    negotiatePeerCapabilities,
    PEER_CAPABILITY_AGENT_DELEGATION_V1,
    PEER_CAPABILITY_AGENT_ORCHESTRATE_V1,
    PEER_CAPABILITY_EVENTS_V1,
} from "./descriptor.ts";
import {
    GENERIC_PEER_RUN_FAILURE,
    sanitizePeerOneLine,
    sanitizePeerPlainText,
} from "./projection.ts";
import type { OutgoingLinkView } from "./service.ts";

const context = BACKGROUND_CONTEXT;

const DOMAIN_AGENT_CALL_KEY = "pocket-peer-agent-call:v1";
const DOMAIN_AGENT_OP_KEY_ID = "pocket-peer-agent-opkey:v1";
const DOMAIN_AGENT_CALL_INTENT = "pocket-peer-agent-intent:v1";

const MAX_CALL_RECEIPTS_PER_SOURCE = 1_000;
const CALL_RECEIPT_TTL_MS = 30 * 24 * 3_600_000;
const STATUS_REFRESH_TIMEOUT_MS = 2_500;
const MAX_CONTROLLED_SUBMISSION_IDS = 16;
const STOP_PENDING_HEADROOM = 8;
const MAX_PENDING_WITHDRAWN_STOPS = 8;
const BUDGET_STOP_RETRY_BASE_MS = 2_000;
const BUDGET_STOP_RETRY_MAX_MS = 30_000;
const MAX_BUDGET_STOP_RETRY_ENTRIES = 256;

/** Optional explicit per-source admission caps (unset/null means no implicit source quota). */
export interface PeerAgentSessionsLimits {
    readonly maxPendingCallsPerSource?: number | null;
    readonly maxProxiesPerSource?: number | null;
}

function normalizeOptionalSourceCap(value: number | null | undefined): number | undefined {
    if (value === undefined || value === null || !Number.isFinite(value)) {
        return undefined;
    }

    return Math.max(1, Math.floor(value));
}

/** Verified pre-effect rejection codes where clearing a freshly-created pending call record is safe. */
const DEFINITE_PRE_EFFECT_ERROR_CODES: ReadonlySet<PeerProtocolErrorCode> = new Set([
    "INVALID_INPUT",
    "SIZE_LIMIT",
    "ROLE_FORBIDDEN",
    "SCOPE_FORBIDDEN",
    "FOLDER_FORBIDDEN",
    "MODEL_FORBIDDEN",
    "SESSION_NOT_FOUND",
    "SESSION_FORBIDDEN",
    "WORKSPACE_FORBIDDEN",
    "SPEND_LIMIT_EXCEEDED",
    "RATE_LIMITED",
    "RUNNING_SESSION_LIMIT",
    "QUEUE_CAPACITY",
    "CAPABILITY_REQUIRED",
    "AWAITING_PEER_CONFIRMATION",
    "PROBE_REQUIRED",
    "LINK_NOT_FOUND",
    "LINK_EXPIRED",
    "PEERS_DISABLED",
]);

export interface PeerAgentStartRequest {
    readonly on: string;
    readonly folder?: string;
    readonly title?: string;
    readonly message: string;
    readonly delegation?: PeerDelegationPayload;
    readonly model?: string;
    readonly thinking?: string;
    readonly worktree?: boolean;
    readonly report?: boolean;
    readonly surface: PeerAgentReadSurface;
    readonly signal?: AbortSignal;
    /** Optional hook invoked ONLY for a genuinely fresh non-replay call. */
    readonly onBeforeFreshCall?: () => void;
    /** Optional transactional guard invoked inside Commit 1 BEFORE dispatching any non-completed start (fresh reservation or pending retry; skipped on completed replays). */
    readonly onBeforeReserveInTx?: (tx: Tx) => Promise<void>;
    /** Optional transactional callback invoked inside Commit 2 when persisting the owned proxy. */
    readonly onCommitInTx?: (tx: Tx, proxyAddress: string) => Promise<void>;
}

export interface PeerAgentStartResult {
    readonly address: string;
    readonly machine: string;
    readonly folder: string;
    readonly model: string;
    readonly title: string;
    readonly submissionId?: string;
    readonly worktreeBranch?: string;
    readonly sandboxed?: true;
    readonly replayed: boolean;
    /** True when durable run-end automatic reporting is armed for this remote worker. */
    readonly answers: boolean;
}

export interface PeerAgentSendRequest {
    readonly on?: string;
    readonly to: string;
    readonly message: string;
    readonly delegation?: PeerDelegationPayload;
    readonly steer?: boolean;
    readonly report?: boolean;
    readonly surface: PeerAgentReadSurface;
    readonly signal?: AbortSignal;
    readonly onBeforeFreshCall?: () => void;
}

export interface PeerAgentSendResult {
    readonly address: string;
    readonly machine: string;
    readonly submissionId: string;
    readonly replayed: boolean;
    readonly answers: boolean;
}

export interface PeerAgentFollowRequest {
    readonly on?: string;
    readonly to: string;
    readonly surface: PeerAgentReadSurface;
    readonly signal?: AbortSignal;
}

export interface PeerAgentFollowResult {
    readonly address: string;
    readonly machine: string;
    readonly following: boolean;
    readonly now?: string;
}

export interface PeerAgentStopRequest {
    readonly on?: string;
    readonly to: string;
    readonly surface: PeerAgentReadSurface;
    readonly signal?: AbortSignal;
}

export interface PeerAgentStopResult {
    readonly address: string;
    readonly machine: string;
    readonly stopped: boolean;
    readonly withdrawn: number;
    readonly replayed: boolean;
}

export interface PeerAgentArchiveRequest {
    readonly on?: string;
    readonly to: string;
    readonly archived?: boolean;
    readonly surface: PeerAgentReadSurface;
    readonly signal?: AbortSignal;
    readonly onBeforeFreshCall?: () => void;
}

export interface PeerAgentArchiveResult {
    readonly address: string;
    readonly machine: string;
    readonly archived: boolean;
    readonly repeating: number;
    readonly replayed: boolean;
}

export interface PeerAgentReadOwnWorkerRequest {
    readonly on?: string;
    readonly to: string;
    readonly entries?: number;
    readonly from?: number;
    readonly limit?: number;
    readonly surface: PeerAgentReadSurface;
    readonly signal?: AbortSignal;
}

export interface PeerOwnedWorkerListItem {
    readonly address: string;
    readonly machine: string;
    readonly title: string;
    readonly folder: string;
    readonly model: string;
    readonly status:
        "working" | "waiting" | "failed" | "stopped" | "idle" | "missing" | "unavailable";
    readonly archived: boolean;
    readonly failure: string | null;
    readonly step: string | null;
    readonly updatedAt: number;
    readonly worktreeBranch?: string;
    readonly sandboxed?: true;
}

function sha256Hex(bytes: Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
}

function validateCallKey(raw: string): string {
    if (typeof raw !== "string" || raw.trim().length === 0 || raw.length > 256) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Tool invocation key is invalid.");
    }

    return raw;
}

function deriveCallToken(
    sourceConversationId: ConversationId,
    surface: PeerAgentReadSurface,
    callKey: string,
): string {
    return sha256Hex(
        encodeCanonicalFrame(DOMAIN_AGENT_CALL_KEY, [
            String(sourceConversationId),
            surface,
            validateCallKey(callKey),
        ]),
    );
}

function derivePeerOpKeyId(
    localPeerId: PeerId,
    sourceConversationId: ConversationId,
    surface: PeerAgentReadSurface,
    op: PeerMutationOp,
    callKey: string,
): string {
    return sha256Hex(
        encodeCanonicalFrame(DOMAIN_AGENT_OP_KEY_ID, [
            localPeerId,
            String(sourceConversationId),
            surface,
            op,
            callKey,
        ]),
    ).slice(0, 48);
}

function hashAgentCallIntent(fields: readonly CanonicalValue[]): string {
    return sha256Hex(encodeCanonicalFrame(DOMAIN_AGENT_CALL_INTENT, ["agent", ...fields]));
}

const COMPACT_DELEGATION_FALLBACK_TEXT = "Structured delegation attached.";
const WIRE_BODY_HEADROOM_BYTES = 2_048;

function wireTextForDelegation(
    message: string,
    delegation: PeerDelegationPayload | undefined,
    maxBodyBytes: number,
): string {
    if (delegation === undefined) {
        return message;
    }

    const combinedBytes = Buffer.byteLength(JSON.stringify({ message, delegation }), "utf8");

    if (combinedBytes <= maxBodyBytes - WIRE_BODY_HEADROOM_BYTES) {
        return message;
    }

    return COMPACT_DELEGATION_FALLBACK_TEXT;
}

function validateAgentMessageText(raw: unknown, label: string): string {
    if (typeof raw !== "string") {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must be text.`);
    }

    if (!raw.isWellFormed() || raw.includes("\u0000")) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be valid UTF-8 text without NUL bytes.`,
        );
    }

    if (Buffer.byteLength(raw, "utf8") > MAX_PEER_MUTATION_MESSAGE_BYTES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `${label} exceeds the ${MAX_PEER_MUTATION_MESSAGE_BYTES}-byte limit.`,
        );
    }

    if (raw.trim().length === 0) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must not be empty.`);
    }

    return raw;
}

function validateOptionalStartTitle(raw: unknown): string | undefined {
    if (raw === undefined) {
        return undefined;
    }

    if (typeof raw !== "string") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Start title must be text.");
    }

    const trimmed = raw.trim();

    if (trimmed.length === 0) {
        return undefined;
    }

    if (FORBIDDEN_PEER_TEXT.test(trimmed)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Start title must be on one line without control, invisible, or direction characters.",
        );
    }

    if ([...trimmed].length > MAX_PEER_START_TITLE_LENGTH) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `Start title must be at most ${MAX_PEER_START_TITLE_LENGTH} characters.`,
        );
    }

    return trimmed;
}

function validateOptionalThinking(raw: unknown): ModelThinkingLevel | undefined {
    if (raw === undefined) {
        return undefined;
    }

    if (!isThinkingLevel(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Start thinking level is invalid.");
    }

    return raw;
}

export function resolveStartFolderLabel(rawFolder: unknown, link: OutgoingLinkView): string {
    const allowed = link.ceiling.folders;

    if (allowed.length === 0) {
        throw new PeerProtocolError(
            "FOLDER_FORBIDDEN",
            403,
            "Peer link grants no allowed folders for starting sessions.",
        );
    }

    if (rawFolder === undefined || (typeof rawFolder === "string" && rawFolder.trim() === "")) {
        if (allowed.length === 1) {
            return allowed[0]!;
        }

        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `Specify an allowed folder label on ${quoted(link.peerName, 80)}: ${allowed.join(", ")}.`,
        );
    }

    if (typeof rawFolder !== "string") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Remote start folder must be a B-approved folder label.",
        );
    }

    const trimmed = rawFolder.trim();

    if (
        trimmed.includes("://") ||
        trimmed.includes("/") ||
        trimmed.includes("\\") ||
        trimmed.startsWith("~")
    ) {
        throw new PeerProtocolError(
            "FOLDER_FORBIDDEN",
            403,
            `Remote start requires an allowed folder label (not a path). Allowed labels on ${quoted(link.peerName, 80)}: ${allowed.join(", ")}.`,
        );
    }

    const label = validatePeerDisplayName(trimmed, "Folder label");

    if (!allowed.includes(label)) {
        throw new PeerProtocolError(
            "FOLDER_FORBIDDEN",
            403,
            `Folder label ${quoted(label, 80)} is not allowed on ${quoted(link.peerName, 80)}. Allowed labels: ${allowed.join(", ")}.`,
        );
    }

    return label;
}

export async function resolveStartModelSpec(
    app: PocketApp,
    sourceConversationId: ConversationId,
    rawModel: unknown,
    link: OutgoingLinkView,
): Promise<string> {
    const allowed = link.ceiling.models;

    if (allowed.length === 0) {
        throw new PeerProtocolError(
            "MODEL_FORBIDDEN",
            403,
            "Peer link grants no allowed models for starting sessions.",
        );
    }

    if (rawModel !== undefined && (typeof rawModel !== "string" || rawModel.trim() !== "")) {
        const model = validatePeerModelId(rawModel);

        if (!allowed.includes(model)) {
            throw new PeerProtocolError(
                "MODEL_FORBIDDEN",
                403,
                `Model ${quoted(model, 80)} is not allowed on ${quoted(link.peerName, 80)}. Allowed models: ${allowed.join(", ")}.`,
            );
        }

        return model;
    }

    const sourceAgent = await app.agentState(sourceConversationId);
    const sourceSpec =
        sourceAgent?.model === undefined
            ? undefined
            : `${sourceAgent.model.provider}/${sourceAgent.model.modelId}`;

    if (sourceSpec !== undefined && allowed.includes(sourceSpec)) {
        return sourceSpec;
    }

    if (allowed.length === 1) {
        return allowed[0]!;
    }

    throw new PeerProtocolError(
        "INVALID_INPUT",
        400,
        `Specify an allowed model on ${quoted(link.peerName, 80)}: ${allowed.join(", ")}.`,
    );
}

function pruneSettledCallReceipts(items: Record<string, PeerWorkerCallRecord>, now: number): void {
    const cutoff = now - CALL_RECEIPT_TTL_MS;

    for (const [token, record] of Object.entries(items)) {
        if (record.status === "completed" && record.updatedAt < cutoff) {
            delete items[token];
        }
    }

    const completed = Object.entries(items)
        .filter(([, record]) => record.status === "completed")
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt);

    while (completed.length > MAX_CALL_RECEIPTS_PER_SOURCE) {
        const oldest = completed.shift();

        if (oldest !== undefined) {
            delete items[oldest[0]];
        }
    }
}

function allocateProxyAddress(
    existing: Readonly<Record<string, PeerWorkerProxy>>,
    calls?: Readonly<Record<string, PeerWorkerCallRecord>>,
): string {
    const reserved = new Set<string>(Object.keys(existing));

    if (calls !== undefined) {
        for (const record of Object.values(calls)) {
            if (record.status === "pending" && record.op === "start") {
                reserved.add(record.proxyAddress);
            }
        }
    }

    let address = `${PEER_WORKER_ADDRESS_PREFIX}${randomBytes(8).toString("hex")}`;

    while (reserved.has(address)) {
        address = `${PEER_WORKER_ADDRESS_PREFIX}${randomBytes(8).toString("hex")}`;
    }

    return address;
}

function grantsStillPinnedForOwnWorker(
    pre: PeerAgentSourceAuthorityGrant,
    post: PeerAgentSourceAuthorityGrant,
): boolean {
    return (
        post.requesterId === pre.requesterId &&
        post.sourceClass === pre.sourceClass &&
        post.targetScope === "own_worker" &&
        post.linkId === pre.linkId &&
        peerIdsEqual(post.peerId, pre.peerId) &&
        post.serviceGeneration === pre.serviceGeneration &&
        post.policyGeneration === pre.policyGeneration &&
        post.linkPolicyGeneration === pre.linkPolicyGeneration &&
        post.endpointGeneration === pre.endpointGeneration
    );
}

function grantsStillPinnedForMutation(
    pre: PeerAgentSourceAuthorityGrant,
    post: PeerAgentSourceAuthorityGrant,
): boolean {
    return (
        post.requesterId === pre.requesterId &&
        post.sourceClass === pre.sourceClass &&
        post.linkId === pre.linkId &&
        peerIdsEqual(post.peerId, pre.peerId) &&
        post.serviceGeneration === pre.serviceGeneration &&
        post.policyGeneration === pre.policyGeneration &&
        post.linkPolicyGeneration === pre.linkPolicyGeneration &&
        post.endpointGeneration === pre.endpointGeneration
    );
}

function formatOwnedWorkerStatus(item: PeerOwnedWorkerListItem): string {
    if (item.status === "unavailable") {
        return "peer unavailable";
    }

    if (item.status === "missing") {
        return "removed or unavailable on peer";
    }

    if (item.status === "waiting") {
        return "needs approval on peer";
    }

    if (item.status === "working") {
        return item.step === null ? "working" : `working, step ${quoted(item.step, 80)}`;
    }

    if (item.status === "failed") {
        return `failed: ${quoted(item.failure ?? GENERIC_PEER_RUN_FAILURE, 80)}`;
    }

    if (item.status === "stopped") {
        return "stopped";
    }

    return "idle";
}

/** Format one owned remote proxy worker line for `team list` / PiP `sessions`. */
export function formatOwnedPeerWorkerLine(item: PeerOwnedWorkerListItem): string {
    return [
        item.address,
        quoted(item.title, 120),
        `on ${quoted(item.machine, 80)}`,
        formatOwnedWorkerStatus(item),
        item.sandboxed === true ? "sandbox-only" : `folder ${quoted(item.folder, 80)}`,
        ...(item.worktreeBranch === undefined ? [] : [`branch ${item.worktreeBranch}`]),
        item.model,
        ...(item.archived ? ["archived"] : []),
    ].join(" · ");
}

/**
 * Core A-side durable source-bound remote worker proxy and bounded session lifecycle coordinator
 * shared by Agent Teams (`team`) and PiP (`session_start`/`send`/`stop`/`archive`/`read`).
 */
function clampReportedSpendUsd(raw: number | undefined): number {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
        return 0;
    }

    return Math.min(MAX_SPEND_USD_LIMIT, Math.round(raw * 1_000_000) / 1_000_000);
}

function appendControlledSubmissionId(
    existing: readonly string[] | undefined,
    submissionId: string | undefined,
): string[] {
    const out = [...(existing ?? [])];

    if (submissionId !== undefined && !out.includes(submissionId)) {
        out.push(submissionId);
    }

    if (out.length > MAX_CONTROLLED_SUBMISSION_IDS) {
        out.splice(0, out.length - MAX_CONTROLLED_SUBMISSION_IDS);
    }

    return out;
}

function activeRunMatchesControlled(
    activeRunSubmissionIds: readonly string[] | undefined,
    controlledSubmissionIds: readonly string[] | undefined,
): boolean {
    if (
        activeRunSubmissionIds === undefined ||
        activeRunSubmissionIds.length === 0 ||
        controlledSubmissionIds === undefined ||
        controlledSubmissionIds.length === 0
    ) {
        return false;
    }

    const controlledSet = new Set(controlledSubmissionIds);

    return activeRunSubmissionIds.every((subId) => controlledSet.has(subId));
}

/**
 * Resolve partial-withdrawal stop records only once the remaining tracked submission IDs within
 * an entry have shrunk to `<= entry.withdrawn` (proving every remaining ID in that entry was
 * withdrawn on B and will never emit `run.ended`). Never invents settlement for non-withdrawn IDs.
 */
export function reconcilePendingWithdrawnStops(
    controlled: Set<string>,
    pending:
        | readonly { readonly submissionIds: readonly string[]; readonly withdrawn: number }[]
        | undefined,
): {
    readonly remaining: { submissionIds: string[]; withdrawn: number }[];
    readonly prunedIds: string[];
} {
    if (pending === undefined || pending.length === 0) {
        return { remaining: [], prunedIds: [] };
    }

    let entries = pending
        .filter((entry) => entry.withdrawn > 0 && entry.submissionIds.length > 0)
        .map((entry) => ({
            submissionIds: [...new Set(entry.submissionIds)],
            withdrawn: entry.withdrawn,
        }));
    const prunedIds: string[] = [];
    let changed = true;

    while (changed) {
        changed = false;
        const next: { submissionIds: string[]; withdrawn: number }[] = [];

        for (const entry of entries) {
            const stillTracked = entry.submissionIds.filter((id) => controlled.has(id));

            if (stillTracked.length === 0) {
                continue;
            }

            if (stillTracked.length <= entry.withdrawn) {
                for (const id of stillTracked) {
                    controlled.delete(id);
                    prunedIds.push(id);
                }

                changed = true;
                continue;
            }

            next.push({ submissionIds: stillTracked, withdrawn: entry.withdrawn });
        }

        entries = next;
    }

    return { remaining: entries.slice(-MAX_PENDING_WITHDRAWN_STOPS), prunedIds };
}

function applyConfirmedStopWithdrawalToProxy(
    proxy: PeerWorkerProxy,
    expectedIds: readonly string[],
    withdrawn: number,
): string[] {
    if (withdrawn <= 0 || expectedIds.length === 0) {
        return [];
    }

    const controlled = new Set<string>(proxy.controlledSubmissionIds ?? []);
    const trackedInExpected = [...new Set(expectedIds)].filter((id) => controlled.has(id));

    if (trackedInExpected.length === 0) {
        return [];
    }

    const pending = [...(proxy.pendingWithdrawnStops ?? [])];
    const key = trackedInExpected.slice().sort().join(",");
    const existingIdx = pending.findIndex(
        (entry) => entry.submissionIds.slice().sort().join(",") === key,
    );

    if (existingIdx >= 0) {
        pending[existingIdx] = {
            submissionIds: trackedInExpected,
            withdrawn: Math.max(pending[existingIdx]!.withdrawn, withdrawn),
        };
    } else {
        pending.push({ submissionIds: trackedInExpected, withdrawn });
    }

    const reconciled = reconcilePendingWithdrawnStops(controlled, pending);

    proxy.controlledSubmissionIds = [...controlled];

    if (reconciled.remaining.length === 0) {
        delete proxy.pendingWithdrawnStops;
    } else {
        proxy.pendingWithdrawnStops = reconciled.remaining;
    }

    return reconciled.prunedIds;
}

function collectOtherSuppressedTeamStopIds(
    items: Readonly<Record<string, PeerWorkerCallRecord>>,
    proxyAddress: string,
    excludeCallToken: string,
): Set<string> {
    const keep = new Set<string>();

    for (const [token, record] of Object.entries(items)) {
        if (
            token === excludeCallToken ||
            record.op !== "stop" ||
            record.surface !== "team" ||
            record.proxyAddress !== proxyAddress
        ) {
            continue;
        }

        const ids = record.stopIntent?.expectedSubmissionIds;

        if (ids === undefined || ids.length === 0) {
            continue;
        }

        const activelySuppressing =
            (record.status === "pending" && record.stopIntent?.suppressReport !== false) ||
            (record.status === "completed" &&
                record.result?.op === "stop" &&
                record.result.stopped === true &&
                record.stopIntent?.suppressReport !== false);

        if (activelySuppressing) {
            for (const id of ids) {
                keep.add(id);
            }
        }
    }

    return keep;
}

function rollbackSuppressedStopIds(
    proxy: PeerWorkerProxy,
    candidateIds: readonly string[],
    callsItems: Readonly<Record<string, PeerWorkerCallRecord>>,
    excludeCallToken: string,
): void {
    const existing = proxy.suppressedStopSubmissionIds;

    if (existing === undefined || existing.length === 0 || candidateIds.length === 0) {
        return;
    }

    const candidateSet = new Set(candidateIds);
    const keepFromOthers = collectOtherSuppressedTeamStopIds(
        callsItems,
        proxy.address,
        excludeCallToken,
    );
    const next = existing.filter((id) => !candidateSet.has(id) || keepFromOthers.has(id));

    if (next.length === 0) {
        delete proxy.suppressedStopSubmissionIds;
    } else {
        proxy.suppressedStopSubmissionIds = next;
    }
}

async function isFollowTaskAliveInTx(tx: Tx, taskId: number | undefined): Promise<boolean> {
    if (taskId === undefined || !Number.isSafeInteger(taskId) || taskId < 1) {
        return false;
    }

    const status = (await tx.task(taskId as unknown as TaskId))?.state.status;

    return (
        status === "pending" ||
        status === "running" ||
        status === "waiting" ||
        status === "sleeping"
    );
}

export class PeerAgentSessionsService {
    readonly #app: PocketApp;
    readonly #maxPendingCallsPerSource: number | undefined;
    readonly #maxProxiesPerSource: number | undefined;
    readonly #activeBudgetStops = new Set<string>();
    readonly #budgetStopRetryState = new Map<
        string,
        { readonly nextAllowedAtMs: number; readonly attempts: number }
    >();

    constructor(app: PocketApp, limits: PeerAgentSessionsLimits = {}) {
        this.#app = app;
        this.#maxPendingCallsPerSource = normalizeOptionalSourceCap(
            limits.maxPendingCallsPerSource,
        );
        this.#maxProxiesPerSource = normalizeOptionalSourceCap(limits.maxProxiesPerSource);
    }

    /** Whether a link currently negotiates worktree creation (`allowWorktree` + `peer.worktree.v1`). */
    canWorktreeLink(linkId: string): boolean {
        return this.#canWorktreeLink(linkId);
    }

    /** Whether a conversation currently holds an unresolved pending call receipt for `(surface, callKey)`. */
    async hasPendingCall(
        sourceConversationId: ConversationId,
        surface: PeerAgentReadSurface,
        callKey: string,
    ): Promise<boolean> {
        const callToken = deriveCallToken(sourceConversationId, surface, callKey);
        const doc = await this.#app.harness.snapshot(
            PeerWorkerCallsDoc,
            sourceConversationId,
            context,
        );

        return doc?.items[callToken]?.status === "pending";
    }

    /** Verifies that `to` is an owned remote proxy of `sourceConversationId` (and matches optional `on`). */
    async verifyOwnedProxy(
        sourceConversationId: ConversationId,
        to: string,
        on?: string,
    ): Promise<{ readonly proxy: PeerWorkerProxy; readonly link: OutgoingLinkView }> {
        await assertAgentSourceEligibleBeforeLookup(this.#app, sourceConversationId);

        return this.#requireOwnedProxy(sourceConversationId, to, on);
    }

    /** Whether a link has negotiated `peer.agent.orchestrate.v1` + `peer.events.v1` + `list` scope. */
    #canWorktreeLink(linkId: string): boolean {
        const service = this.#app.peerService();
        const link = service?.getOutgoingLink(linkId);

        if (
            link === undefined ||
            link.agentsEnabled !== true ||
            link.ceiling.allowAgents !== true ||
            link.ceiling.allowWorktree !== true
        ) {
            return false;
        }

        let remoteCapabilities: readonly string[] | null = null;

        try {
            remoteCapabilities = this.#app.peerClient().linkStatus(linkId).capabilities;
        } catch {
            return false;
        }

        return negotiatePeerCapabilities({
            remoteAdvertised: remoteCapabilities,
            ceiling: link.ceiling,
            agentsEnabled: link.agentsEnabled,
        }).agent.canWorktree;
    }

    #canDelegationLink(linkId: string): boolean {
        const service = this.#app.peerService();
        const link = service?.getOutgoingLink(linkId);

        if (
            link === undefined ||
            link.agentsEnabled !== true ||
            link.ceiling.allowAgents !== true
        ) {
            return false;
        }

        let remoteCapabilities: readonly string[] | null = null;

        try {
            remoteCapabilities = this.#app.peerClient().linkStatus(linkId).capabilities;
        } catch {
            return false;
        }

        return (
            remoteCapabilities !== null &&
            remoteCapabilities.includes(PEER_CAPABILITY_AGENT_DELEGATION_V1)
        );
    }

    #canFollowLink(linkId: string): boolean {
        const service = this.#app.peerService();
        const link = service?.getOutgoingLink(linkId);

        if (
            link === undefined ||
            link.agentsEnabled !== true ||
            link.ceiling.allowAgents !== true
        ) {
            return false;
        }

        let remoteCapabilities: readonly string[] | null = null;

        try {
            remoteCapabilities = this.#app.peerClient().linkStatus(linkId).capabilities;
        } catch {
            return false;
        }

        const negotiated = negotiatePeerCapabilities({
            remoteAdvertised: remoteCapabilities,
            ceiling: link.ceiling,
            agentsEnabled: link.agentsEnabled,
        });

        return (
            negotiated.hasFence &&
            negotiated.commonCapabilities.includes(PEER_CAPABILITY_EVENTS_V1) &&
            negotiated.commonCapabilities.includes(PEER_CAPABILITY_AGENT_ORCHESTRATE_V1) &&
            link.ceiling.scopes.includes("list")
        );
    }

    /** Clear any bounded retry backoff for budget stops on `(sourceConversationId, proxyAddress)`. */
    clearBudgetStopBackoff(sourceConversationId: ConversationId, proxyAddress: string): void {
        const prefix = `${String(sourceConversationId)}:${proxyAddress}:`;

        for (const key of this.#budgetStopRetryState.keys()) {
            if (key.startsWith(prefix)) {
                this.#budgetStopRetryState.delete(key);
            }
        }
    }

    #setBudgetStopRetryState(retryKey: string, nextAllowedAtMs: number, attempts: number): void {
        this.#budgetStopRetryState.delete(retryKey);
        this.#budgetStopRetryState.set(retryKey, { nextAllowedAtMs, attempts });

        while (this.#budgetStopRetryState.size > MAX_BUDGET_STOP_RETRY_ENTRIES) {
            const oldest = this.#budgetStopRetryState.keys().next().value;

            if (oldest === undefined) {
                break;
            }

            this.#budgetStopRetryState.delete(oldest);
        }
    }

    /**
     * Promptly send an exact-controlled-run Stop to B for an owned remote worker when A's lead or
     * team budget is exceeded. Never stops another requester's or replacement run, never clears
     * live tracking on cancellation, and backs off between retries unless a session state change
     * triggers an immediate retry.
     */
    async stopForBudgetOverrun(
        sourceConversationId: ConversationId,
        proxyAddress: string,
        options: { readonly forceRetry?: boolean } = {},
    ): Promise<boolean> {
        const proxyKey = `${String(sourceConversationId)}:${proxyAddress}`;

        if (this.#activeBudgetStops.has(proxyKey)) {
            return false;
        }

        this.#activeBudgetStops.add(proxyKey);

        try {
            const doc = await this.#app.harness.snapshot(
                PeerWorkerProxiesDoc,
                sourceConversationId,
                context,
            );
            const proxy =
                doc !== undefined && Object.hasOwn(doc.items, proxyAddress)
                    ? doc.items[proxyAddress]
                    : undefined;

            if (proxy === undefined) {
                return false;
            }

            const controlled = proxy.controlledSubmissionIds ?? [];

            if (controlled.length === 0) {
                return false;
            }

            if (this.#app.spend.heldBack(sourceConversationId, proxy.requesterId) === undefined) {
                return false;
            }

            const service = this.#app.peerService();

            if (service === undefined || service.storageFaulted) {
                return false;
            }

            const link = service.getOutgoingLink(proxy.linkId);

            if (
                link === undefined ||
                !peerIdsEqual(link.peerId, proxy.peerId as PeerId) ||
                link.agentsEnabled !== true ||
                link.ceiling.allowAgents !== true ||
                !link.ceiling.scopes.includes("stop")
            ) {
                return false;
            }

            const sortedSubs = [...new Set(controlled)].sort();
            const retryKey = `${proxyKey}:${sortedSubs.join(",")}`;

            if (options.forceRetry === true) {
                this.#budgetStopRetryState.delete(retryKey);
            } else {
                const retryState = this.#budgetStopRetryState.get(retryKey);

                if (retryState !== undefined && Date.now() < retryState.nextAllowedAtMs) {
                    return false;
                }
            }

            try {
                const localPeerId = service.publicIdentity().id;
                const opKeyId = derivePeerOpKeyId(
                    localPeerId,
                    sourceConversationId,
                    proxy.sourceClass === "pip" ? "pip" : "team",
                    "stop",
                    `budget-stop:${proxy.address}:${sortedSubs.join(",")}`,
                );
                const operationKey = formatPeerOperationKey(this.#app.now(), opKeyId);
                const relayed = await this.#app
                    .peerClient()
                    .stopSessionAsAgent(proxy.linkId, proxy.remoteSessionId, {
                        operationKey,
                        expectedSubmissionIds: sortedSubs,
                        requireControlledRun: true,
                    });

                let fullyCleared = false;

                await this.#app.harness
                    .commit(async (tx) => {
                        const proxiesDoc = await tx.doc(PeerWorkerProxiesDoc, sourceConversationId);
                        const current = proxiesDoc.items[proxy.address];

                        if (current === undefined) {
                            return;
                        }

                        const stoppedSet = new Set(sortedSubs);

                        applyConfirmedStopWithdrawalToProxy(current, sortedSubs, relayed.withdrawn);

                        const remaining = current.controlledSubmissionIds ?? [];
                        const hasOtherControlled = remaining.some((id) => !stoppedSet.has(id));

                        if (remaining.length === 0) {
                            current.controlledRunActive = false;
                            current.lastStatus = relayed.stopped ? "stopped" : "idle";
                            delete current.pendingWithdrawnStops;
                            fullyCleared = true;
                        } else if (!hasOtherControlled && relayed.stopped) {
                            current.controlledRunActive = false;
                            current.lastStatus = "stopped";
                        }

                        if (current.controlledRunActive !== true) {
                            await this.#app.delegation?.markPeerWorkerSettledInTx(
                                tx,
                                sourceConversationId,
                                proxy.address,
                                settledStatusForPeerProxy(current),
                            );
                        }

                        current.updatedAt = this.#app.now();
                    }, context)
                    .catch(() => {});

                if (fullyCleared) {
                    this.#budgetStopRetryState.delete(retryKey);
                } else {
                    // Wait for `worker-follow` to observe `run.ended` without spamming duplicate stops.
                    this.#setBudgetStopRetryState(
                        retryKey,
                        Date.now() + BUDGET_STOP_RETRY_MAX_MS,
                        1,
                    );
                }

                return relayed.stopped || relayed.withdrawn > 0;
            } catch {
                // Cancellation (e.g. local B owner active while our followUp is queued) or transient
                // failure NEVER confirms settlement/withdrawal: retain controlled tracking and back off.
                const prevAttempts = this.#budgetStopRetryState.get(retryKey)?.attempts ?? 0;
                const attempts = Math.min(prevAttempts + 1, 10);
                const delayMs = Math.min(
                    BUDGET_STOP_RETRY_MAX_MS,
                    BUDGET_STOP_RETRY_BASE_MS * 2 ** (attempts - 1),
                );

                this.#setBudgetStopRetryState(retryKey, Date.now() + delayMs, attempts);

                return false;
            }
        } finally {
            this.#activeBudgetStops.delete(proxyKey);
        }
    }

    /**
     * Scan owned remote workers across live source conversations and promptly request
     * exact-controlled-run Stop for any active remote worker whose lead/team exceeded its budget.
     */
    async stopOverBudgetWorkers(): Promise<void> {
        const sessions = this.#app.sessionCatalogue();

        for (const sidStr of Object.keys(sessions)) {
            const sidNum = Number(sidStr);

            if (!Number.isSafeInteger(sidNum) || sidNum < 1) {
                continue;
            }

            const cid = sidNum as unknown as ConversationId;
            const doc = await this.#app.harness
                .snapshot(PeerWorkerProxiesDoc, cid, context)
                .catch(() => undefined);

            if (doc === undefined) {
                continue;
            }

            for (const proxy of Object.values(doc.items)) {
                if (
                    proxy.controlledRunActive === true &&
                    (proxy.controlledSubmissionIds?.length ?? 0) > 0 &&
                    this.#app.spend.heldBack(cid, proxy.requesterId) !== undefined
                ) {
                    void this.stopForBudgetOverrun(cid, proxy.address).catch(() => {});
                }
            }
        }
    }

    /**
     * Ensure an owned remote worker is followed by its single durable follow task with reports
     * enabled (used by PiP `session_follow` for `peerw:...` handles).
     */
    async followOwnWorker(
        sourceConversationId: ConversationId,
        request: PeerAgentFollowRequest,
    ): Promise<PeerAgentFollowResult> {
        await assertAgentSourceEligibleBeforeLookup(this.#app, sourceConversationId);

        const { proxy, link } = await this.#requireOwnedProxy(
            sourceConversationId,
            request.to,
            request.on,
        );
        const verifyOwn = (target: {
            readonly sourceConversationId: ConversationId;
            readonly linkId: string;
            readonly remoteSessionId?: number;
        }) => this.verifyOwnWorkerOwnership(target);

        await this.#authorizeWithPinnedCapabilities(sourceConversationId, link.linkId, "list", {
            targetScope: "own_worker",
            remoteSessionId: proxy.remoteSessionId,
            verifyOwnWorkerOwnership: verifyOwn,
            signal: request.signal,
        });

        if (!this.#canFollowLink(link.linkId)) {
            throw new PeerProtocolError(
                "CAPABILITY_REQUIRED",
                400,
                "Remote peer does not support durable orchestration event following.",
            );
        }

        const listed = await this.#app.peerClient().listSessionsAsAgent(link.linkId, {
            timeoutMs: STATUS_REFRESH_TIMEOUT_MS,
            signal: request.signal,
        });
        const summary = listed.sessions.find((item) => item.id === proxy.remoteSessionId);
        const machineName =
            sanitizePeerOneLine(listed.peerName, MAX_MACHINE_NAME_LENGTH) || link.peerName;
        const controlledNow = activeRunMatchesControlled(
            summary?.activeRunSubmissionIds,
            proxy.controlledSubmissionIds,
        );

        if (summary === undefined) {
            return Object.freeze({
                address: proxy.address,
                machine: machineName,
                following: false,
                now: `Remote worker ${proxy.address} on ${quoted(machineName, 80)} is no longer present on the peer.`,
            });
        }

        if (!controlledNow && !(summary.busy || summary.waiting)) {
            await this.#updateProxyCache(sourceConversationId, proxy.address, {
                controlledRunActive: false,
                lastStatus: summary.status,
                archived: summary.archived,
                ...(summary.spendUsd === undefined
                    ? {}
                    : {
                          countedSpendUsd: Math.max(
                              clampReportedSpendUsd(proxy.countedSpendUsd),
                              clampReportedSpendUsd(summary.spendUsd),
                          ),
                      }),
            });

            return Object.freeze({
                address: proxy.address,
                machine: machineName,
                following: false,
                now: `Remote worker ${proxy.address} on ${quoted(machineName, 80)} is currently ${summary.status}; use ${request.surface === "pip" ? "session_read" : "team read"} with ${proxy.address} to read its latest entries.`,
            });
        }

        await this.#app.harness.commit(async (tx) => {
            const proxiesDoc = await tx.doc(PeerWorkerProxiesDoc, sourceConversationId);
            const current = proxiesDoc.items[proxy.address];

            if (current === undefined) {
                return;
            }

            current.reportEnabled = true;
            current.peerName = machineName;
            current.updatedAt = this.#app.now();

            if (controlledNow) {
                current.controlledRunActive = true;
            }

            const alive = await isFollowTaskAliveInTx(tx, current.followTaskId);

            if (!alive) {
                const taskId = await tx.createTask(
                    this.#app.peerWorkerFollowTask,
                    {
                        proxyAddress: current.address,
                        linkId: current.linkId,
                        peerId: current.peerId,
                        remoteSessionId: current.remoteSessionId,
                        sourceClass: current.sourceClass,
                        requesterId: current.requesterId,
                    },
                    {
                        ownership: { kind: "conversation" },
                        background: true,
                        conversationId: sourceConversationId,
                    },
                );

                current.followTaskId = Number(taskId);
            }
        }, context);

        return Object.freeze({
            address: proxy.address,
            machine: machineName,
            following: true,
        });
    }

    /**
     * Durable source-specific ownership verifier proving `sourceConversationId` owns a remote
     * worker proxy on `(linkId, remoteSessionId)` inside its own `PeerWorkerProxiesDoc`.
     */
    async verifyOwnWorkerOwnership(target: {
        readonly sourceConversationId: ConversationId;
        readonly linkId: string;
        readonly remoteSessionId?: number;
        readonly tx?: Tx;
    }): Promise<boolean> {
        const doc =
            target.tx !== undefined
                ? await target.tx.doc(PeerWorkerProxiesDoc, target.sourceConversationId)
                : await this.#app.harness.snapshot(
                      PeerWorkerProxiesDoc,
                      target.sourceConversationId,
                      context,
                  );

        if (doc === undefined) {
            return false;
        }

        const service = this.#app.peerService();
        const link = service?.getOutgoingLink(target.linkId);

        if (link === undefined) {
            return false;
        }

        const proxies = Object.values(doc.items);

        if (target.remoteSessionId === undefined) {
            return proxies.some(
                (proxy) =>
                    proxy.linkId === target.linkId &&
                    peerIdsEqual(link.peerId, proxy.peerId as PeerId),
            );
        }

        return proxies.some(
            (proxy) =>
                proxy.linkId === target.linkId &&
                proxy.remoteSessionId === target.remoteSessionId &&
                peerIdsEqual(link.peerId, proxy.peerId as PeerId),
        );
    }

    /**
     * Verify whether `sourceConversationId` currently controls an ACTIVE run on B for the owned
     * worker `(linkId, remoteSessionId)` before allowing the safe-direction Stop exception in
     * plan mode / take-turns / spend-held state. Fails closed on drift to idle, removal, or error.
     */
    async isControlledActiveRun(
        target: {
            readonly sourceConversationId: ConversationId;
            readonly linkId: string;
            readonly remoteSessionId: number;
        },
        signal?: AbortSignal,
    ): Promise<boolean> {
        const doc = await this.#app.harness.snapshot(
            PeerWorkerProxiesDoc,
            target.sourceConversationId,
            context,
        );

        if (doc === undefined) {
            return false;
        }

        const service = this.#app.peerService();
        const link = service?.getOutgoingLink(target.linkId);

        if (link === undefined) {
            return false;
        }

        const matched = Object.values(doc.items).find(
            (proxy) =>
                proxy.linkId === target.linkId &&
                proxy.remoteSessionId === target.remoteSessionId &&
                peerIdsEqual(link.peerId, proxy.peerId as PeerId),
        );

        if (
            matched === undefined ||
            matched.controlledRunActive !== true ||
            (matched.controlledSubmissionIds?.length ?? 0) === 0
        ) {
            return false;
        }

        // Cross-check live B run identity (`activeRunSubmissionIds` MUST prove this exact source
        // controls the active run — a busy session owned by a local person or replacement run fails closed).
        try {
            const relayed = await this.#app.peerClient().listSessionsAsAgent(target.linkId, {
                timeoutMs: STATUS_REFRESH_TIMEOUT_MS,
                signal,
            });
            const summary = relayed.sessions.find((item) => item.id === target.remoteSessionId);
            const controlledActiveNow =
                summary !== undefined &&
                (summary.busy || summary.waiting) &&
                activeRunMatchesControlled(
                    summary.activeRunSubmissionIds,
                    matched.controlledSubmissionIds,
                );

            if (!controlledActiveNow) {
                const anotherRequesterBusy =
                    summary !== undefined && (summary.busy || summary.waiting);

                if (!anotherRequesterBusy) {
                    await this.#updateProxyCache(target.sourceConversationId, matched.address, {
                        controlledRunActive: false,
                        lastStatus: summary?.status ?? "idle",
                        ...(summary === undefined ? {} : { archived: summary.archived }),
                        ...(summary?.spendUsd === undefined
                            ? {}
                            : {
                                  countedSpendUsd: Math.max(
                                      clampReportedSpendUsd(matched.countedSpendUsd),
                                      clampReportedSpendUsd(summary.spendUsd),
                                  ),
                              }),
                    });
                }

                return false;
            }

            return true;
        } catch {
            return false;
        }
    }

    /**
     * Start a new remote worker session on an approved paired peer B and persist a durable
     * source-bound proxy (`peerw:<16-hex>`) + per-tool invocation receipt BEFORE calling B.
     */
    async start(
        sourceConversationId: ConversationId,
        request: PeerAgentStartRequest,
        callKey: string,
    ): Promise<PeerAgentStartResult> {
        const validKey = validateCallKey(callKey);

        // 1. Validate source eligibility BEFORE resolving machine names or revealing ceilings.
        await assertAgentSourceEligibleBeforeLookup(this.#app, sourceConversationId);

        if (request.worktree !== undefined && typeof request.worktree !== "boolean") {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Start worktree must be a boolean.");
        }

        const worktree = request.worktree === true;
        const link = resolveOutgoingPeerMachine(this.#app, request.on);
        const sandboxOnly = link.ceiling.sandboxOnly === true;
        const message = validateAgentMessageText(request.message, "Start message");
        const title = validateOptionalStartTitle(request.title);
        const thinking = validateOptionalThinking(request.thinking);

        if (sandboxOnly) {
            if (request.folder !== undefined) {
                throw new PeerProtocolError(
                    "FOLDER_FORBIDDEN",
                    403,
                    "Sandbox-only peer links do not allow host folder selections.",
                );
            }

            if (worktree) {
                throw new PeerProtocolError(
                    "FOLDER_FORBIDDEN",
                    403,
                    "Sandbox-only peer links do not allow host git worktrees.",
                );
            }
        }

        const folder = sandboxOnly ? "sandbox" : resolveStartFolderLabel(request.folder, link);
        const model = await resolveStartModelSpec(
            this.#app,
            sourceConversationId,
            request.model,
            link,
        );

        // 2. Enforce canonical A-side authority + pinned capabilities (`peer.agent.sessions.v1`, plus `peer.worktree.v1` when requested).
        const preGrant = await this.#authorizeWithPinnedCapabilities(
            sourceConversationId,
            link.linkId,
            "start",
            { signal: request.signal },
        );

        if (worktree) {
            if (link.ceiling.allowWorktree !== true) {
                throw new PeerProtocolError(
                    "SCOPE_FORBIDDEN",
                    403,
                    "This peer link does not grant git worktree starts.",
                );
            }

            if (!this.#canWorktreeLink(preGrant.linkId)) {
                throw new PeerProtocolError(
                    "CAPABILITY_REQUIRED",
                    400,
                    "Remote peer does not support git worktree starts on this link.",
                );
            }
        }

        const validatedDelegation =
            request.delegation === undefined
                ? undefined
                : validatePeerDelegationPayload(request.delegation, "handoff");
        const canSendDelegation =
            validatedDelegation !== undefined && this.#canDelegationLink(preGrant.linkId);
        const service = this.#app.peerService()!;
        const localPeerId = service.publicIdentity().id;
        const callToken = deriveCallToken(sourceConversationId, request.surface, validKey);
        const intentHash = hashAgentCallIntent([
            localPeerId,
            String(sourceConversationId),
            request.surface,
            preGrant.linkId,
            preGrant.peerId,
            "start",
            null,
            folder,
            model,
            message,
            title ?? null,
            thinking ?? null,
            worktree,
            ...(validatedDelegation === undefined
                ? []
                : canonicalPeerDelegationValues(validatedDelegation)),
        ]);

        // 4. Commit 1 on A: atomically check replay / conflict or persist durable pending receipt & opKey.
        const reserved = await this.#app.harness.commit(async (tx) => {
            const callsDoc = await tx.doc(PeerWorkerCallsDoc, sourceConversationId);
            const proxiesDoc = await tx.doc(PeerWorkerProxiesDoc, sourceConversationId);
            const existing = Object.hasOwn(callsDoc.items, callToken)
                ? callsDoc.items[callToken]
                : undefined;

            if (existing !== undefined) {
                if (
                    existing.op !== "start" ||
                    existing.surface !== request.surface ||
                    existing.requesterId !== preGrant.requesterId ||
                    existing.linkId !== preGrant.linkId ||
                    existing.peerId !== preGrant.peerId ||
                    existing.intentHash !== intentHash
                ) {
                    throw new PeerProtocolError(
                        "OPERATION_KEY_CONFLICT",
                        409,
                        "This tool call key was already used with a different peer operation or parameters.",
                    );
                }

                if (existing.status === "completed" && existing.result?.op === "start") {
                    return { kind: "replayed" as const, result: { ...existing.result } };
                }

                await request.onBeforeReserveInTx?.(tx);

                return {
                    kind: "send" as const,
                    fresh: false,
                    operationKey: existing.operationKey,
                    proxyAddress: existing.proxyAddress,
                    useDelegation: existing.useDelegation === true,
                };
            }

            // Enforce optional explicit admission caps BEFORE accepting fresh work (never evicts
            // live/pending records; replays of an existing `callToken` were already handled above
            // to preserve replay safety). By default, authorized local sources have no implicit
            // pending-call or proxy count quotas.
            if (this.#maxPendingCallsPerSource !== undefined) {
                const pendingCount = Object.values(callsDoc.items).filter(
                    (record) => record.status === "pending",
                ).length;

                if (pendingCount >= this.#maxPendingCallsPerSource) {
                    throw new PeerProtocolError(
                        "RECEIPT_CAPACITY",
                        429,
                        "Too many unresolved remote worker calls are pending for this session; retry an existing call or wait for recovery.",
                    );
                }
            }

            if (this.#maxProxiesPerSource !== undefined) {
                const reservedProxyCount =
                    Object.keys(proxiesDoc.items).length +
                    Object.values(callsDoc.items).filter(
                        (record) =>
                            record.status === "pending" &&
                            record.op === "start" &&
                            !Object.hasOwn(proxiesDoc.items, record.proxyAddress),
                    ).length;

                if (reservedProxyCount >= this.#maxProxiesPerSource) {
                    throw new PeerProtocolError(
                        "RECEIPT_CAPACITY",
                        429,
                        "This session has reached its maximum number of remote worker proxies.",
                    );
                }
            }

            await request.onBeforeReserveInTx?.(tx);
            request.onBeforeFreshCall?.();

            const now = this.#app.now();

            pruneSettledCallReceipts(callsDoc.items, now);

            const opKeyId = derivePeerOpKeyId(
                localPeerId,
                sourceConversationId,
                request.surface,
                "start",
                validKey,
            );
            const operationKey = formatPeerOperationKey(now, opKeyId);
            const proxyAddress = allocateProxyAddress(proxiesDoc.items, callsDoc.items);

            callsDoc.items[callToken] = {
                op: "start",
                surface: request.surface,
                requesterId: preGrant.requesterId,
                linkId: preGrant.linkId,
                peerId: preGrant.peerId,
                operationKey,
                intentHash,
                proxyAddress,
                ...(validatedDelegation === undefined ? {} : { useDelegation: canSendDelegation }),
                status: "pending",
                createdAt: now,
                updatedAt: now,
            };

            return {
                kind: "send" as const,
                fresh: true,
                operationKey,
                proxyAddress,
                useDelegation: canSendDelegation,
            };
        }, context);

        if (reserved.kind === "replayed") {
            const reportEnabled =
                request.surface === "pip"
                    ? request.report !== false
                    : this.#app.sessionMeta(sourceConversationId)?.linkedReports !== false;

            return Object.freeze({
                address: reserved.result.address,
                machine: reserved.result.machine,
                folder: reserved.result.folder,
                model: reserved.result.model,
                title: reserved.result.title,
                ...(reserved.result.submissionId === undefined
                    ? {}
                    : { submissionId: reserved.result.submissionId }),
                ...(reserved.result.worktreeBranch === undefined
                    ? {}
                    : { worktreeBranch: reserved.result.worktreeBranch }),
                ...(sandboxOnly ? { sandboxed: true as const } : {}),
                replayed: true,
                answers: reportEnabled && this.#canFollowLink(preGrant.linkId),
            });
        }

        // 5. Execute typed signed `role: "agent"` POST /peer/v1/sessions on B with durable operationKey.
        const wireDelegation = reserved.useDelegation ? validatedDelegation : undefined;
        const wireMessage = wireTextForDelegation(
            message,
            wireDelegation,
            MAX_PEER_START_BODY_BYTES,
        );
        let relayed: Awaited<
            ReturnType<ReturnType<PocketApp["peerClient"]>["startSessionAsAgent"]>
        >;

        try {
            relayed = await this.#app.peerClient().startSessionAsAgent(
                preGrant.linkId,
                {
                    operationKey: reserved.operationKey,
                    ...(sandboxOnly ? { sandbox: true as const } : { folder, worktree }),
                    model,
                    message: wireMessage,
                    ...(wireDelegation === undefined ? {} : { delegation: wireDelegation }),
                    ...(title === undefined ? {} : { title }),
                    ...(thinking === undefined ? {} : { thinking }),
                },
                { signal: request.signal },
            );
        } catch (error) {
            if (reserved.fresh && isDefinitePreEffectRejection(error)) {
                await this.#clearPendingCallReceipt(sourceConversationId, callToken, intentHash);
            }

            throw error;
        }

        const machineName =
            sanitizePeerOneLine(relayed.peerName, MAX_MACHINE_NAME_LENGTH) || link.peerName;
        const displayTitle =
            title ??
            (sanitizePeerOneLine(message.split(/\r?\n/, 1)[0] ?? "", 80, (t) =>
                this.#app.hidden.replace(t, 0),
            ) ||
                "Remote worker");

        // 6. Commit 2 on A: durably persist owned proxy record + completed receipt BEFORE returning.
        const settledResult: Extract<PeerWorkerCallResult, { op: "start" }> = {
            op: "start",
            address: reserved.proxyAddress,
            machine: machineName,
            folder,
            model,
            title: displayTitle,
            ...(relayed.submissionId === undefined ? {} : { submissionId: relayed.submissionId }),
            ...(relayed.worktreeBranch === undefined
                ? {}
                : { worktreeBranch: relayed.worktreeBranch }),
        };

        const canFollow = this.#canFollowLink(preGrant.linkId);
        const pipReportEnabled = request.surface === "pip" ? request.report !== false : true;
        let answers = false;

        await this.#app.harness.commit(async (tx) => {
            const now = this.#app.now();
            const proxiesDoc = await tx.doc(PeerWorkerProxiesDoc, sourceConversationId);
            const callsDoc = await tx.doc(PeerWorkerCallsDoc, sourceConversationId);
            const sessionsDoc = await tx.doc(SessionsDoc);
            const sourceMeta = sessionsDoc.items[String(sourceConversationId)];
            const existingProxy = proxiesDoc.items[reserved.proxyAddress];
            const followAlive = await isFollowTaskAliveInTx(tx, existingProxy?.followTaskId);
            const controlledIds = appendControlledSubmissionId(
                existingProxy?.controlledSubmissionIds,
                relayed.submissionId,
            );
            const proxy: PeerWorkerProxy = {
                ...(existingProxy ?? {}),
                address: reserved.proxyAddress,
                sourceClass: preGrant.sourceClass,
                requesterId: preGrant.requesterId,
                linkId: preGrant.linkId,
                peerId: preGrant.peerId,
                peerName: machineName,
                remoteSessionId: relayed.sessionId,
                folder,
                model,
                title: displayTitle,
                createdAt: existingProxy?.createdAt ?? now,
                updatedAt: now,
                archived: false,
                controlledRunActive: controlledIds.length > 0,
                controlledSubmissionIds: controlledIds,
                reportEnabled: pipReportEnabled,
                countedSpendUsd: existingProxy?.countedSpendUsd ?? 0,
                lastStatus: "working",
                ...(relayed.worktreeBranch === undefined
                    ? {}
                    : { worktreeBranch: relayed.worktreeBranch }),
            };

            if (canFollow && !followAlive && controlledIds.length > 0) {
                const taskId = await tx.createTask(
                    this.#app.peerWorkerFollowTask,
                    {
                        proxyAddress: proxy.address,
                        linkId: proxy.linkId,
                        peerId: proxy.peerId,
                        remoteSessionId: proxy.remoteSessionId,
                        sourceClass: proxy.sourceClass,
                        requesterId: proxy.requesterId,
                    },
                    {
                        ownership: { kind: "conversation" },
                        background: true,
                        conversationId: sourceConversationId,
                    },
                );

                proxy.followTaskId = Number(taskId);
            }

            proxiesDoc.items[reserved.proxyAddress] = proxy;

            const callRecord = callsDoc.items[callToken];

            if (callRecord !== undefined && callRecord.intentHash === intentHash) {
                callRecord.remoteSessionId = relayed.sessionId;
                callRecord.status = "completed";
                callRecord.updatedAt = now;
                callRecord.result = settledResult;
            }

            await request.onCommitInTx?.(tx, reserved.proxyAddress);

            answers =
                canFollow &&
                (request.surface === "pip"
                    ? pipReportEnabled
                    : sourceMeta?.linkedReports !== false);
        }, context);

        // 7. Post-await authority recheck (durable state stays consistent even if authority drifted).
        const postDecision = await evaluateAgentPeerSourceAuthority(this.#app, {
            sourceConversationId,
            linkId: preGrant.linkId,
            operation: "start",
        });

        if (!postDecision.allowed || !grantsStillPinnedForMutation(preGrant, postDecision)) {
            throw postDecision.allowed
                ? new PeerProtocolError(
                      "GENERATION_MISMATCH",
                      403,
                      "Source or peer link authority changed while starting remote worker.",
                  )
                : new PeerProtocolError(
                      postDecision.code,
                      postDecision.status,
                      postDecision.message,
                  );
        }

        return Object.freeze({
            address: settledResult.address,
            machine: settledResult.machine,
            folder: settledResult.folder,
            model: settledResult.model,
            title: settledResult.title,
            ...(settledResult.submissionId === undefined
                ? {}
                : { submissionId: settledResult.submissionId }),
            ...(settledResult.worktreeBranch === undefined
                ? {}
                : { worktreeBranch: settledResult.worktreeBranch }),
            ...(sandboxOnly || relayed.sandboxed === true ? { sandboxed: true as const } : {}),
            replayed: relayed.status === "replayed",
            answers,
        });
    }

    /** Send a bounded message to an owned durable remote worker proxy (`peerw:<16-hex>`). */
    async send(
        sourceConversationId: ConversationId,
        request: PeerAgentSendRequest,
        callKey: string,
    ): Promise<PeerAgentSendResult> {
        const validKey = validateCallKey(callKey);

        await assertAgentSourceEligibleBeforeLookup(this.#app, sourceConversationId);

        const message = validateAgentMessageText(request.message, "Message text");
        const mode: "steer" | "followUp" =
            request.surface === "team"
                ? request.steer === false
                    ? "followUp"
                    : "steer"
                : request.steer === true
                  ? "steer"
                  : "followUp";
        const { proxy, link } = await this.#requireOwnedProxy(
            sourceConversationId,
            request.to,
            request.on,
        );
        const preGrant = await this.#authorizeWithPinnedCapabilities(
            sourceConversationId,
            link.linkId,
            "message",
            {
                remoteSessionId: proxy.remoteSessionId,
                signal: request.signal,
            },
        );
        const validatedDelegation =
            request.delegation === undefined
                ? undefined
                : validatePeerDelegationPayload(request.delegation, "followUp");
        const canSendDelegation =
            validatedDelegation !== undefined && this.#canDelegationLink(preGrant.linkId);
        const service = this.#app.peerService()!;
        const localPeerId = service.publicIdentity().id;
        const callToken = deriveCallToken(sourceConversationId, request.surface, validKey);
        const intentHash = hashAgentCallIntent([
            localPeerId,
            String(sourceConversationId),
            request.surface,
            preGrant.linkId,
            preGrant.peerId,
            "message",
            proxy.address,
            proxy.remoteSessionId,
            message,
            mode,
            ...(validatedDelegation === undefined
                ? []
                : canonicalPeerDelegationValues(validatedDelegation)),
        ]);

        const reserved = await this.#reserveTargetedCall(
            sourceConversationId,
            callToken,
            {
                op: "message",
                surface: request.surface,
                requesterId: preGrant.requesterId,
                linkId: preGrant.linkId,
                peerId: preGrant.peerId,
                proxyAddress: proxy.address,
                remoteSessionId: proxy.remoteSessionId,
                intentHash,
                localPeerId,
                callKey: validKey,
                ...(validatedDelegation === undefined ? {} : { useDelegation: canSendDelegation }),
            },
            request.onBeforeFreshCall,
        );

        if (reserved.kind === "replayed" && reserved.result.op === "message") {
            const reportEnabled =
                request.surface === "pip"
                    ? request.report !== false
                    : this.#app.sessionMeta(sourceConversationId)?.linkedReports !== false;

            return Object.freeze({
                address: reserved.result.address,
                machine: reserved.result.machine,
                submissionId: reserved.result.submissionId,
                replayed: true,
                answers: reportEnabled && this.#canFollowLink(preGrant.linkId),
            });
        }

        if (reserved.kind !== "send") {
            throw new PeerProtocolError(
                "OPERATION_KEY_CONFLICT",
                409,
                "This tool call key was already used with a different peer operation.",
            );
        }

        const wireDelegation = reserved.useDelegation === true ? validatedDelegation : undefined;
        const wireText = wireTextForDelegation(
            message,
            wireDelegation,
            MAX_PEER_MESSAGE_BODY_BYTES,
        );
        let relayed: Awaited<ReturnType<ReturnType<PocketApp["peerClient"]>["sendMessageAsAgent"]>>;

        try {
            relayed = await this.#app.peerClient().sendMessageAsAgent(
                preGrant.linkId,
                proxy.remoteSessionId,
                {
                    operationKey: reserved.operationKey,
                    text: wireText,
                    mode,
                    ...(wireDelegation === undefined ? {} : { delegation: wireDelegation }),
                },
                { signal: request.signal },
            );
        } catch (error) {
            if (reserved.fresh && isDefinitePreEffectRejection(error)) {
                await this.#clearPendingCallReceipt(sourceConversationId, callToken, intentHash);
            }

            throw error;
        }

        const machineName =
            sanitizePeerOneLine(relayed.peerName, MAX_MACHINE_NAME_LENGTH) || link.peerName;
        const settledResult: Extract<PeerWorkerCallResult, { op: "message" }> = {
            op: "message",
            address: proxy.address,
            machine: machineName,
            submissionId: relayed.submissionId,
        };

        const canFollow = this.#canFollowLink(preGrant.linkId);
        let answers = false;

        await this.#app.harness.commit(async (tx) => {
            const now = this.#app.now();
            const callsDoc = await tx.doc(PeerWorkerCallsDoc, sourceConversationId);
            const proxiesDoc = await tx.doc(PeerWorkerProxiesDoc, sourceConversationId);
            const sessionsDoc = await tx.doc(SessionsDoc);
            const sourceMeta = sessionsDoc.items[String(sourceConversationId)];
            const existingProxy = proxiesDoc.items[proxy.address];
            const followAlive = await isFollowTaskAliveInTx(tx, existingProxy?.followTaskId);
            const record = callsDoc.items[callToken];

            if (record !== undefined && record.intentHash === intentHash) {
                record.status = "completed";
                record.updatedAt = now;
                record.result = settledResult;
            }

            if (existingProxy !== undefined) {
                existingProxy.peerName = machineName;
                existingProxy.controlledRunActive = true;
                existingProxy.controlledSubmissionIds = appendControlledSubmissionId(
                    existingProxy.controlledSubmissionIds,
                    relayed.submissionId,
                );
                delete existingProxy.followTerminalError;
                existingProxy.lastStatus = "working";

                if (request.surface === "pip" && request.report !== undefined) {
                    existingProxy.reportEnabled = request.report !== false;
                }

                if (canFollow && !followAlive) {
                    const taskId = await tx.createTask(
                        this.#app.peerWorkerFollowTask,
                        {
                            proxyAddress: existingProxy.address,
                            linkId: existingProxy.linkId,
                            peerId: existingProxy.peerId,
                            remoteSessionId: existingProxy.remoteSessionId,
                            sourceClass: existingProxy.sourceClass,
                            requesterId: existingProxy.requesterId,
                        },
                        {
                            ownership: { kind: "conversation" },
                            background: true,
                            conversationId: sourceConversationId,
                        },
                    );

                    existingProxy.followTaskId = Number(taskId);
                }

                existingProxy.updatedAt = now;
                answers =
                    canFollow &&
                    (request.surface === "pip"
                        ? existingProxy.reportEnabled !== false
                        : sourceMeta?.linkedReports !== false);
            }

            this.clearBudgetStopBackoff(sourceConversationId, proxy.address);
        }, context);

        const postDecision = await evaluateAgentPeerSourceAuthority(this.#app, {
            sourceConversationId,
            linkId: preGrant.linkId,
            operation: "message",
            remoteSessionId: proxy.remoteSessionId,
        });

        if (!postDecision.allowed || !grantsStillPinnedForMutation(preGrant, postDecision)) {
            throw postDecision.allowed
                ? new PeerProtocolError(
                      "GENERATION_MISMATCH",
                      403,
                      "Source or peer link authority changed while messaging remote worker.",
                  )
                : new PeerProtocolError(
                      postDecision.code,
                      postDecision.status,
                      postDecision.message,
                  );
        }

        return Object.freeze({
            address: settledResult.address,
            machine: settledResult.machine,
            submissionId: settledResult.submissionId,
            replayed: relayed.status === "replayed",
            answers,
        });
    }

    /**
     * Stop the active run and withdraw queued agent messages of an owned remote worker proxy.
     * Bypasses plan mode / take-turns / spend limit ONLY when live verification confirms an active
     * controlled run owned by this source (the safe direction).
     */
    async stop(
        sourceConversationId: ConversationId,
        request: PeerAgentStopRequest,
        callKey: string,
    ): Promise<PeerAgentStopResult> {
        const validKey = validateCallKey(callKey);

        await assertAgentSourceEligibleBeforeLookup(this.#app, sourceConversationId);

        const { proxy, link } = await this.#requireOwnedProxy(
            sourceConversationId,
            request.to,
            request.on,
        );
        const service = this.#app.peerService()!;
        const localPeerId = service.publicIdentity().id;
        const callToken = deriveCallToken(sourceConversationId, request.surface, validKey);
        const intentHash = hashAgentCallIntent([
            localPeerId,
            String(sourceConversationId),
            request.surface,
            link.linkId,
            link.peerId,
            "stop",
            proxy.address,
            proxy.remoteSessionId,
        ]);

        // Inspect any saved durable call record before running plan-mode / mutable submission checks
        // so completed stop replays and unfinished stop retries use their saved immutable intent.
        const callsSnapshot = await this.#app.harness.snapshot(
            PeerWorkerCallsDoc,
            sourceConversationId,
            context,
        );
        const existingRecord =
            callsSnapshot !== undefined && Object.hasOwn(callsSnapshot.items, callToken)
                ? callsSnapshot.items[callToken]
                : undefined;
        const existingMatchesImmutableTarget =
            existingRecord !== undefined &&
            existingRecord.op === "stop" &&
            existingRecord.surface === request.surface &&
            existingRecord.linkId === link.linkId &&
            peerIdsEqual(existingRecord.peerId as PeerId, link.peerId) &&
            existingRecord.proxyAddress === proxy.address &&
            existingRecord.remoteSessionId === proxy.remoteSessionId;
        const isExistingCompletedStop =
            existingMatchesImmutableTarget &&
            existingRecord.status === "completed" &&
            existingRecord.result?.op === "stop" &&
            (existingRecord.intentHash === intentHash || existingRecord.stopIntent === undefined);
        const isExistingRecoverablePendingStop =
            existingMatchesImmutableTarget &&
            existingRecord.status === "pending" &&
            existingRecord.intentHash === intentHash &&
            existingRecord.stopIntent !== undefined;

        const preGrant = await this.#authorizeWithPinnedCapabilities(
            sourceConversationId,
            link.linkId,
            "stop",
            {
                remoteSessionId: proxy.remoteSessionId,
                isControlledActiveRun: isExistingCompletedStop
                    ? () => true
                    : isExistingRecoverablePendingStop
                      ? () =>
                            existingRecord.stopIntent!.expectedSubmissionIds.length > 0 ||
                            existingRecord.stopIntent!.requireControlledRun
                      : (target) => this.isControlledActiveRun(target, request.signal),
                signal: request.signal,
            },
        );

        // Re-read fresh proxy state after preGrant for fresh stop intents; saved retries always
        // reuse their persisted stopIntent rather than current mutable controlledSubmissionIds.
        const freshProxyDoc = await this.#app.harness.snapshot(
            PeerWorkerProxiesDoc,
            sourceConversationId,
            context,
        );
        const freshProxy =
            freshProxyDoc !== undefined && Object.hasOwn(freshProxyDoc.items, proxy.address)
                ? freshProxyDoc.items[proxy.address]!
                : proxy;
        const freshStopIntent = {
            expectedSubmissionIds: [...(freshProxy.controlledSubmissionIds ?? [])].sort(),
            requireControlledRun: preGrant.stopExceptionApplied,
        };

        const reserved = await this.#reserveTargetedCall(sourceConversationId, callToken, {
            op: "stop",
            surface: request.surface,
            requesterId: preGrant.requesterId,
            linkId: preGrant.linkId,
            peerId: preGrant.peerId,
            proxyAddress: proxy.address,
            remoteSessionId: proxy.remoteSessionId,
            intentHash,
            localPeerId,
            callKey: validKey,
            stopIntent: freshStopIntent,
            ...(request.surface === "team" && freshStopIntent.expectedSubmissionIds.length > 0
                ? { suppressStopSubmissionIds: freshStopIntent.expectedSubmissionIds }
                : {}),
        });

        if (reserved.kind === "replayed" && reserved.result.op === "stop") {
            return Object.freeze({
                address: reserved.result.address,
                machine: reserved.result.machine,
                stopped: reserved.result.stopped,
                withdrawn: reserved.result.withdrawn,
                replayed: true,
            });
        }

        if (reserved.kind !== "send" || reserved.stopIntent === undefined) {
            throw new PeerProtocolError(
                "OPERATION_KEY_CONFLICT",
                409,
                "This tool call key was already used with a different peer operation.",
            );
        }

        const effectiveExpectedSubmissionIds = [...reserved.stopIntent.expectedSubmissionIds];
        const effectiveRequireControlledRun = reserved.stopIntent.requireControlledRun;

        let relayed: Awaited<ReturnType<ReturnType<PocketApp["peerClient"]>["stopSessionAsAgent"]>>;

        try {
            relayed = await this.#app.peerClient().stopSessionAsAgent(
                preGrant.linkId,
                proxy.remoteSessionId,
                {
                    operationKey: reserved.operationKey,
                    expectedSubmissionIds: effectiveExpectedSubmissionIds,
                    ...(effectiveRequireControlledRun ? { requireControlledRun: true } : {}),
                },
                { signal: request.signal },
            );
        } catch (error) {
            const isPreEffectOrCancelled =
                isDefinitePreEffectRejection(error) ||
                (error instanceof PeerProtocolError && error.code === "OPERATION_CANCELLED");

            if (isPreEffectOrCancelled) {
                // B rejected the Stop before confirming any settlement or withdrawal:
                // NEVER prune `controlledSubmissionIds` or clear `controlledRunActive`.
                // Clear a fresh pending receipt (keep a retry receipt's saved stopIntent), and
                // roll back Team `suppressedStopSubmissionIds` unless another stop still holds them.
                await this.#rollbackRejectedStopCall(
                    sourceConversationId,
                    callToken,
                    intentHash,
                    proxy.address,
                    reserved.fresh,
                    request.surface,
                    effectiveExpectedSubmissionIds,
                );
            }

            throw error;
        }

        const machineName =
            sanitizePeerOneLine(relayed.peerName, MAX_MACHINE_NAME_LENGTH) || link.peerName;
        const settledResult: Extract<PeerWorkerCallResult, { op: "stop" }> = {
            op: "stop",
            address: proxy.address,
            machine: machineName,
            stopped: relayed.stopped,
            withdrawn: relayed.withdrawn,
        };

        await this.#completeTargetedCall(
            sourceConversationId,
            callToken,
            intentHash,
            proxy.address,
            settledResult,
            { peerName: machineName },
            (currentProxy, callsItems, record) => {
                if (record?.stopIntent !== undefined) {
                    record.stopIntent.suppressReport =
                        request.surface === "team" && relayed.stopped === true;
                }

                const stoppedSet = new Set(effectiveExpectedSubmissionIds);
                const prunedWithdrawn = applyConfirmedStopWithdrawalToProxy(
                    currentProxy,
                    effectiveExpectedSubmissionIds,
                    relayed.withdrawn,
                );
                const remainingControlled = currentProxy.controlledSubmissionIds ?? [];
                const hasOtherControlled = remainingControlled.some((id) => !stoppedSet.has(id));

                if (remainingControlled.length === 0) {
                    currentProxy.controlledRunActive = false;
                    currentProxy.lastStatus = relayed.stopped ? "stopped" : "idle";
                    delete currentProxy.pendingWithdrawnStops;
                } else if (!hasOtherControlled && relayed.stopped) {
                    currentProxy.controlledRunActive = false;
                    currentProxy.lastStatus = "stopped";
                }

                if (request.surface === "team" && effectiveExpectedSubmissionIds.length > 0) {
                    if (relayed.stopped) {
                        const prunedSet = new Set(prunedWithdrawn);
                        const mergedSuppressed = new Set<string>(
                            currentProxy.suppressedStopSubmissionIds ?? [],
                        );

                        for (const id of effectiveExpectedSubmissionIds) {
                            if (!prunedSet.has(id)) {
                                mergedSuppressed.add(id);
                            }
                        }

                        if (mergedSuppressed.size === 0) {
                            delete currentProxy.suppressedStopSubmissionIds;
                        } else {
                            currentProxy.suppressedStopSubmissionIds = [...mergedSuppressed];
                        }

                        if (prunedWithdrawn.length > 0) {
                            rollbackSuppressedStopIds(
                                currentProxy,
                                prunedWithdrawn,
                                callsItems,
                                callToken,
                            );
                        }
                    } else {
                        // This stop did not abort an active run; roll back its suppression reservation
                        // so a later real completion or independent stop is never suppressed.
                        rollbackSuppressedStopIds(
                            currentProxy,
                            effectiveExpectedSubmissionIds,
                            callsItems,
                            callToken,
                        );
                    }
                }
            },
        );

        const postDecision = await evaluateAgentPeerSourceAuthority(this.#app, {
            sourceConversationId,
            linkId: preGrant.linkId,
            operation: "stop",
            remoteSessionId: proxy.remoteSessionId,
            // If preGrant already qualified for controlled-run Stop (and we just stopped or recovered it),
            // allow post-check to validate live link/requester/switch/generations cleanly.
            isControlledActiveRun: preGrant.stopExceptionApplied ? () => true : undefined,
        });

        if (!postDecision.allowed || !grantsStillPinnedForMutation(preGrant, postDecision)) {
            throw postDecision.allowed
                ? new PeerProtocolError(
                      "GENERATION_MISMATCH",
                      403,
                      "Source or peer link authority changed while stopping remote worker.",
                  )
                : new PeerProtocolError(
                      postDecision.code,
                      postDecision.status,
                      postDecision.message,
                  );
        }

        return Object.freeze({
            address: settledResult.address,
            machine: settledResult.machine,
            stopped: settledResult.stopped,
            withdrawn: settledResult.withdrawn,
            replayed: relayed.status === "replayed",
        });
    }

    /** Archive or restore an owned remote worker proxy (strictly obeys plan mode / turns / spend). */
    async archive(
        sourceConversationId: ConversationId,
        request: PeerAgentArchiveRequest,
        callKey: string,
    ): Promise<PeerAgentArchiveResult> {
        const validKey = validateCallKey(callKey);
        const archived = request.archived !== false;

        await assertAgentSourceEligibleBeforeLookup(this.#app, sourceConversationId);

        const { proxy, link } = await this.#requireOwnedProxy(
            sourceConversationId,
            request.to,
            request.on,
        );
        const preGrant = await this.#authorizeWithPinnedCapabilities(
            sourceConversationId,
            link.linkId,
            "archive",
            {
                remoteSessionId: proxy.remoteSessionId,
                signal: request.signal,
            },
        );
        const service = this.#app.peerService()!;
        const localPeerId = service.publicIdentity().id;
        const callToken = deriveCallToken(sourceConversationId, request.surface, validKey);
        const intentHash = hashAgentCallIntent([
            localPeerId,
            String(sourceConversationId),
            request.surface,
            preGrant.linkId,
            preGrant.peerId,
            "archive",
            proxy.address,
            proxy.remoteSessionId,
            archived,
        ]);

        const reserved = await this.#reserveTargetedCall(
            sourceConversationId,
            callToken,
            {
                op: "archive",
                surface: request.surface,
                requesterId: preGrant.requesterId,
                linkId: preGrant.linkId,
                peerId: preGrant.peerId,
                proxyAddress: proxy.address,
                remoteSessionId: proxy.remoteSessionId,
                intentHash,
                localPeerId,
                callKey: validKey,
            },
            request.onBeforeFreshCall,
        );

        if (reserved.kind === "replayed" && reserved.result.op === "archive") {
            return Object.freeze({
                address: reserved.result.address,
                machine: reserved.result.machine,
                archived: reserved.result.archived,
                repeating: reserved.result.repeating,
                replayed: true,
            });
        }

        if (reserved.kind !== "send") {
            throw new PeerProtocolError(
                "OPERATION_KEY_CONFLICT",
                409,
                "This tool call key was already used with a different peer operation.",
            );
        }

        let relayed: Awaited<
            ReturnType<ReturnType<PocketApp["peerClient"]>["archiveSessionAsAgent"]>
        >;

        try {
            relayed = await this.#app.peerClient().archiveSessionAsAgent(
                preGrant.linkId,
                proxy.remoteSessionId,
                {
                    operationKey: reserved.operationKey,
                    archived,
                },
                { signal: request.signal },
            );
        } catch (error) {
            if (reserved.fresh && isDefinitePreEffectRejection(error)) {
                await this.#clearPendingCallReceipt(sourceConversationId, callToken, intentHash);
            }

            throw error;
        }

        const machineName =
            sanitizePeerOneLine(relayed.peerName, MAX_MACHINE_NAME_LENGTH) || link.peerName;
        const settledResult: Extract<PeerWorkerCallResult, { op: "archive" }> = {
            op: "archive",
            address: proxy.address,
            machine: machineName,
            archived: relayed.archived,
            repeating: relayed.repeating,
        };

        await this.#completeTargetedCall(
            sourceConversationId,
            callToken,
            intentHash,
            proxy.address,
            settledResult,
            {
                peerName: machineName,
                archived: relayed.archived,
            },
        );

        const postDecision = await evaluateAgentPeerSourceAuthority(this.#app, {
            sourceConversationId,
            linkId: preGrant.linkId,
            operation: "archive",
            remoteSessionId: proxy.remoteSessionId,
        });

        if (!postDecision.allowed || !grantsStillPinnedForMutation(preGrant, postDecision)) {
            throw postDecision.allowed
                ? new PeerProtocolError(
                      "GENERATION_MISMATCH",
                      403,
                      "Source or peer link authority changed while archiving remote worker.",
                  )
                : new PeerProtocolError(
                      postDecision.code,
                      postDecision.status,
                      postDecision.message,
                  );
        }

        return Object.freeze({
            address: settledResult.address,
            machine: settledResult.machine,
            archived: settledResult.archived,
            repeating: settledResult.repeating,
            replayed: relayed.status === "replayed",
        });
    }

    /**
     * Read bounded projected entries of an OWNED remote worker proxy (`peerw:<16-hex>`).
     * Allowed even for a shared A lead or Orchestrate (`reach: "own"`) link because durable
     * source-specific ownership is proven via `PeerWorkerProxiesDoc`, without exposing other B
     * sessions. Re-verifies authority asynchronously AFTER the final await and fences all text.
     */
    async readOwnWorker(
        sourceConversationId: ConversationId,
        request: PeerAgentReadOwnWorkerRequest,
    ): Promise<PeerAgentReadSessionResult> {
        await assertAgentSourceEligibleBeforeLookup(this.#app, sourceConversationId);

        const { proxy, link } = await this.#requireOwnedProxy(
            sourceConversationId,
            request.to,
            request.on,
        );
        const verifyOwn = (target: {
            readonly sourceConversationId: ConversationId;
            readonly linkId: string;
            readonly remoteSessionId?: number;
        }) => this.verifyOwnWorkerOwnership(target);
        const preGrant = await this.#authorizeWithPinnedCapabilities(
            sourceConversationId,
            link.linkId,
            "read",
            {
                targetScope: "own_worker",
                remoteSessionId: proxy.remoteSessionId,
                verifyOwnWorkerOwnership: verifyOwn,
                signal: request.signal,
            },
        );
        const wantedEntries = clampInt(
            request.entries,
            DEFAULT_ENTRIES_LIMIT,
            1,
            MAX_ENTRIES_LIMIT,
        );
        const { entries: recentEntries, hasMore } = await fetchBoundedAgentEntriesTail(
            this.#app,
            link.linkId,
            proxy.remoteSessionId,
            {
                wantedEntries,
                signal: request.signal,
            },
        );

        const postDecision = await evaluateAgentPeerSourceAuthority(this.#app, {
            sourceConversationId,
            linkId: link.linkId,
            operation: "read",
            targetScope: "own_worker",
            remoteSessionId: proxy.remoteSessionId,
            verifyOwnWorkerOwnership: verifyOwn,
        });

        if (!postDecision.allowed || !grantsStillPinnedForOwnWorker(preGrant, postDecision)) {
            throw postDecision.allowed
                ? new PeerProtocolError(
                      "GENERATION_MISMATCH",
                      403,
                      "Source or peer link authority changed while reading remote worker.",
                  )
                : new PeerProtocolError(
                      postDecision.code,
                      postDecision.status,
                      postDecision.message,
                  );
        }

        const rawRendered = renderProjectedEntries(recentEntries);
        const sanitized = sanitizePeerPlainText(rawRendered, MAX_FORMATTED_READ_BYTES, (text) =>
            this.#app.hidden.replace(text, 0),
        );
        const sliced = sliceSafely(sanitized.text, request.from, request.limit);
        const machineName =
            sanitizePeerOneLine(link.peerName, MAX_MACHINE_NAME_LENGTH) || proxy.peerName;
        const base = {
            machine: machineName,
            handle: proxy.address,
            title: proxy.title,
            text: sliced.slice,
            total: sanitized.text.length,
            from: sliced.from,
            end: sliced.end,
            more: sliced.more,
            entriesTruncated: hasMore || sanitized.truncated,
        };

        return Object.freeze({
            ...base,
            formatted: formatPeerAgentReadForTool(base, request.surface, { ownedWorker: true }),
        });
    }

    /**
     * List ONLY the owned durable remote proxy workers belonging to `sourceConversationId`
     * (never exposing any other B sessions or another A source's workers). Best-effort refreshes
     * live status per link and falls back cleanly to `"unavailable"` when a peer is offline or
     * revoked so local `team list` / `sessions` never fails.
     */
    async listOwnWorkers(
        sourceConversationId: ConversationId,
        options: { readonly refresh?: boolean; readonly signal?: AbortSignal } = {},
    ): Promise<readonly PeerOwnedWorkerListItem[]> {
        const doc = await this.#app.harness.snapshot(
            PeerWorkerProxiesDoc,
            sourceConversationId,
            context,
        );

        if (doc === undefined) {
            return Object.freeze([]);
        }

        const proxies = Object.values(doc.items);

        if (proxies.length === 0) {
            return Object.freeze([]);
        }

        const byLink = new Map<string, PeerWorkerProxy[]>();

        for (const proxy of proxies) {
            const list = byLink.get(proxy.linkId) ?? [];

            list.push(proxy);
            byLink.set(proxy.linkId, list);
        }

        const liveByLink = new Map<
            string,
            | {
                  readonly ok: true;
                  readonly peerName: string;
                  readonly bySessionId: ReadonlyMap<
                      number,
                      {
                          readonly status: "working" | "waiting" | "failed" | "stopped" | "idle";
                          readonly busy: boolean;
                          readonly waiting: boolean;
                          readonly archived: boolean;
                          readonly failure: string | null;
                          readonly step: string | null;
                          readonly updatedAt: number;
                          readonly title: string;
                          readonly activeRunSubmissionIds?: readonly string[];
                          readonly spendUsd?: number;
                          readonly sandboxed?: true;
                      }
                  >;
              }
            | { readonly ok: false }
        >();

        if (options.refresh !== false) {
            const verifyOwn = (target: {
                readonly sourceConversationId: ConversationId;
                readonly linkId: string;
                readonly remoteSessionId?: number;
            }) => this.verifyOwnWorkerOwnership(target);

            await Promise.all(
                [...byLink.keys()].map(async (linkId) => {
                    try {
                        const grant = await this.#authorizeWithPinnedCapabilities(
                            sourceConversationId,
                            linkId,
                            "list",
                            {
                                targetScope: "own_worker",
                                verifyOwnWorkerOwnership: verifyOwn,
                                signal: options.signal,
                            },
                        );
                        const relayed = await this.#app.peerClient().listSessionsAsAgent(linkId, {
                            timeoutMs: STATUS_REFRESH_TIMEOUT_MS,
                            signal: options.signal,
                        });
                        const post = await evaluateAgentPeerSourceAuthority(this.#app, {
                            sourceConversationId,
                            linkId,
                            operation: "list",
                            targetScope: "own_worker",
                            verifyOwnWorkerOwnership: verifyOwn,
                        });

                        if (!post.allowed || !grantsStillPinnedForOwnWorker(grant, post)) {
                            liveByLink.set(linkId, { ok: false });

                            return;
                        }

                        const ownedIds = new Set(
                            (byLink.get(linkId) ?? []).map((proxy) => proxy.remoteSessionId),
                        );
                        const filtered = new Map<
                            number,
                            {
                                readonly status:
                                    "working" | "waiting" | "failed" | "stopped" | "idle";
                                readonly busy: boolean;
                                readonly waiting: boolean;
                                readonly archived: boolean;
                                readonly failure: string | null;
                                readonly step: string | null;
                                readonly updatedAt: number;
                                readonly title: string;
                                readonly activeRunSubmissionIds?: readonly string[];
                                readonly spendUsd?: number;
                                readonly sandboxed?: true;
                            }
                        >();

                        for (const summary of relayed.sessions) {
                            if (ownedIds.has(summary.id)) {
                                filtered.set(summary.id, {
                                    status: summary.status,
                                    busy: summary.busy,
                                    waiting: summary.waiting,
                                    archived: summary.archived,
                                    failure:
                                        summary.failure === null ? null : GENERIC_PEER_RUN_FAILURE,
                                    step: summary.step,
                                    updatedAt: summary.updatedAt,
                                    title:
                                        sanitizePeerOneLine(summary.title, 120, (t) =>
                                            this.#app.hidden.replace(t, 0),
                                        ) || "Remote worker",
                                    ...(summary.activeRunSubmissionIds === undefined
                                        ? {}
                                        : {
                                              activeRunSubmissionIds:
                                                  summary.activeRunSubmissionIds,
                                          }),
                                    ...(summary.spendUsd === undefined
                                        ? {}
                                        : { spendUsd: summary.spendUsd }),
                                    ...(summary.sandboxed === true
                                        ? { sandboxed: true as const }
                                        : {}),
                                });
                            }
                        }

                        liveByLink.set(linkId, {
                            ok: true,
                            peerName:
                                sanitizePeerOneLine(relayed.peerName, MAX_MACHINE_NAME_LENGTH) ||
                                (this.#app.peerService()?.getOutgoingLink(linkId)?.peerName ??
                                    "Peer"),
                            bySessionId: filtered,
                        });
                    } catch {
                        liveByLink.set(linkId, { ok: false });
                    }
                }),
            );
        }

        const cacheUpdates: {
            readonly address: string;
            readonly patch: Partial<
                Pick<
                    PeerWorkerProxy,
                    | "peerName"
                    | "title"
                    | "archived"
                    | "controlledRunActive"
                    | "countedSpendUsd"
                    | "lastStatus"
                >
            >;
        }[] = [];
        const service = this.#app.peerService();
        const items: PeerOwnedWorkerListItem[] = [];

        for (const proxy of proxies) {
            const link = service?.getOutgoingLink(proxy.linkId);
            const linkMatches =
                link !== undefined && peerIdsEqual(link.peerId, proxy.peerId as PeerId);
            const live = linkMatches ? liveByLink.get(proxy.linkId) : undefined;

            if (live?.ok === true) {
                const summary = live.bySessionId.get(proxy.remoteSessionId);

                if (summary === undefined) {
                    if (proxy.controlledRunActive === true) {
                        cacheUpdates.push({
                            address: proxy.address,
                            patch: { controlledRunActive: false, lastStatus: "idle" },
                        });
                    }

                    items.push(
                        Object.freeze({
                            address: proxy.address,
                            machine: live.peerName,
                            title: proxy.title,
                            folder: proxy.folder,
                            model: proxy.model,
                            status: "missing" as const,
                            archived: proxy.archived === true,
                            failure: null,
                            step: null,
                            updatedAt: proxy.updatedAt,
                            ...(proxy.worktreeBranch === undefined
                                ? {}
                                : { worktreeBranch: proxy.worktreeBranch }),
                            ...(linkMatches &&
                            link.ceiling.sandboxOnly === true &&
                            proxy.worktreeBranch === undefined
                                ? { sandboxed: true as const }
                                : {}),
                        }),
                    );
                } else {
                    // Never treat a local person's or another requester's busy turn on B as controlled by this source,
                    // and never clear active tracking while another requester is busy ahead of our queued submissions.
                    const controlledActiveNow =
                        (summary.busy || summary.waiting) &&
                        activeRunMatchesControlled(
                            summary.activeRunSubmissionIds,
                            proxy.controlledSubmissionIds,
                        );
                    const nextControlledActive = controlledActiveNow
                        ? true
                        : (summary.busy || summary.waiting) &&
                            (proxy.controlledSubmissionIds?.length ?? 0) > 0
                          ? proxy.controlledRunActive === true
                          : false;
                    const nextSpend = Math.max(
                        clampReportedSpendUsd(proxy.countedSpendUsd),
                        clampReportedSpendUsd(summary.spendUsd),
                    );

                    if (
                        proxy.controlledRunActive !== nextControlledActive ||
                        proxy.lastStatus !== summary.status ||
                        proxy.archived !== summary.archived ||
                        proxy.peerName !== live.peerName ||
                        nextSpend > clampReportedSpendUsd(proxy.countedSpendUsd)
                    ) {
                        cacheUpdates.push({
                            address: proxy.address,
                            patch: {
                                peerName: live.peerName,
                                archived: summary.archived,
                                controlledRunActive: nextControlledActive,
                                countedSpendUsd: nextSpend,
                                lastStatus: summary.status,
                            },
                        });
                    }

                    items.push(
                        Object.freeze({
                            address: proxy.address,
                            machine: live.peerName,
                            title: summary.title || proxy.title,
                            folder: proxy.folder,
                            model: proxy.model,
                            status: summary.status,
                            archived: summary.archived,
                            failure: summary.failure,
                            step: summary.step,
                            updatedAt: summary.updatedAt,
                            ...(proxy.worktreeBranch === undefined
                                ? {}
                                : { worktreeBranch: proxy.worktreeBranch }),
                            ...(summary.sandboxed === true ||
                            (linkMatches &&
                                link.ceiling.sandboxOnly === true &&
                                proxy.worktreeBranch === undefined)
                                ? { sandboxed: true as const }
                                : {}),
                        }),
                    );
                }
            } else {
                items.push(
                    Object.freeze({
                        address: proxy.address,
                        machine: linkMatches ? link.peerName : proxy.peerName,
                        title: proxy.title,
                        folder: proxy.folder,
                        model: proxy.model,
                        status: "unavailable" as const,
                        archived: proxy.archived === true,
                        failure: null,
                        step: null,
                        updatedAt: proxy.updatedAt,
                        ...(proxy.worktreeBranch === undefined
                            ? {}
                            : { worktreeBranch: proxy.worktreeBranch }),
                        ...(linkMatches &&
                        link.ceiling.sandboxOnly === true &&
                        proxy.worktreeBranch === undefined
                            ? { sandboxed: true as const }
                            : {}),
                    }),
                );
            }
        }

        if (cacheUpdates.length > 0) {
            await this.#app.harness
                .commit(async (tx) => {
                    const proxiesDoc = await tx.doc(PeerWorkerProxiesDoc, sourceConversationId);
                    const now = this.#app.now();

                    for (const update of cacheUpdates) {
                        const existing = proxiesDoc.items[update.address];

                        if (existing !== undefined) {
                            Object.assign(existing, update.patch);
                            existing.updatedAt = now;
                        }
                    }
                }, context)
                .catch(() => {});
        }

        items.sort((a, b) => b.updatedAt - a.updatedAt);

        return Object.freeze(items);
    }

    async #requireOwnedProxy(
        sourceConversationId: ConversationId,
        rawAddress: unknown,
        rawOn?: unknown,
    ): Promise<{ readonly proxy: PeerWorkerProxy; readonly link: OutgoingLinkView }> {
        if (!isPeerWorkerAddress(rawAddress)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Remote worker operations require a durable owned worker address (peerw:<id>) started by this session.",
            );
        }

        const doc = await this.#app.harness.snapshot(
            PeerWorkerProxiesDoc,
            sourceConversationId,
            context,
        );
        const proxy =
            doc !== undefined && Object.hasOwn(doc.items, rawAddress)
                ? doc.items[rawAddress]
                : undefined;

        if (proxy === undefined) {
            throw new PeerProtocolError(
                "SESSION_NOT_FOUND",
                404,
                "No remote worker with that address belongs to this session.",
            );
        }

        if (rawOn !== undefined) {
            const explicitLink = resolveOutgoingPeerMachine(this.#app, rawOn);

            if (
                explicitLink.linkId !== proxy.linkId ||
                !peerIdsEqual(explicitLink.peerId, proxy.peerId as PeerId)
            ) {
                throw new PeerProtocolError(
                    "SESSION_FORBIDDEN",
                    403,
                    "Remote worker address belongs to a different peer machine.",
                );
            }
        }

        const service = this.#app.peerService();

        if (service === undefined) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        if (service.storageFaulted) {
            throw new PeerProtocolError("STORAGE_DAMAGED", 503, "Peer storage is unavailable.");
        }

        const link = service.outgoingLinkView(proxy.linkId);

        if (link === undefined) {
            throw new PeerProtocolError(
                "LINK_NOT_FOUND",
                404,
                "The peer link for this remote worker no longer exists.",
            );
        }

        if (!peerIdsEqual(link.peerId, proxy.peerId as PeerId)) {
            throw new PeerProtocolError(
                "PEER_ID_MISMATCH",
                403,
                "The peer link identity no longer matches this remote worker.",
            );
        }

        return { proxy, link };
    }

    async #authorizeWithPinnedCapabilities(
        sourceConversationId: ConversationId,
        linkId: string,
        operation: "list" | "read" | "start" | "message" | "stop" | "archive",
        options: {
            readonly targetScope?: "own_worker" | "other_ordinary";
            readonly remoteSessionId?: number;
            readonly verifyOwnWorkerOwnership?: (target: {
                readonly sourceConversationId: ConversationId;
                readonly linkId: string;
                readonly remoteSessionId?: number;
            }) => Promise<boolean> | boolean;
            readonly isControlledActiveRun?: (target: {
                readonly sourceConversationId: ConversationId;
                readonly linkId: string;
                readonly remoteSessionId: number;
            }) => Promise<boolean> | boolean;
            readonly signal?: AbortSignal;
        } = {},
    ): Promise<PeerAgentSourceAuthorityGrant> {
        let decision = await evaluateAgentPeerSourceAuthority(this.#app, {
            sourceConversationId,
            linkId,
            operation,
            ...(options.targetScope === undefined ? {} : { targetScope: options.targetScope }),
            ...(options.remoteSessionId === undefined
                ? {}
                : { remoteSessionId: options.remoteSessionId }),
            ...(options.verifyOwnWorkerOwnership === undefined
                ? {}
                : { verifyOwnWorkerOwnership: options.verifyOwnWorkerOwnership }),
            ...(options.isControlledActiveRun === undefined
                ? {}
                : { isControlledActiveRun: options.isControlledActiveRun }),
        });

        if (!decision.allowed && decision.reason === "capabilities_unverified") {
            await this.#app.peerClient().ensurePinnedCapabilities(linkId, {
                signal: options.signal,
            });
            decision = await evaluateAgentPeerSourceAuthority(this.#app, {
                sourceConversationId,
                linkId,
                operation,
                ...(options.targetScope === undefined ? {} : { targetScope: options.targetScope }),
                ...(options.remoteSessionId === undefined
                    ? {}
                    : { remoteSessionId: options.remoteSessionId }),
                ...(options.verifyOwnWorkerOwnership === undefined
                    ? {}
                    : { verifyOwnWorkerOwnership: options.verifyOwnWorkerOwnership }),
                ...(options.isControlledActiveRun === undefined
                    ? {}
                    : { isControlledActiveRun: options.isControlledActiveRun }),
            });
        }

        if (!decision.allowed) {
            throw new PeerProtocolError(decision.code, decision.status, decision.message);
        }

        return decision;
    }

    async #reserveTargetedCall(
        sourceConversationId: ConversationId,
        callToken: string,
        input: {
            readonly op: Exclude<PeerMutationOp, "start">;
            readonly surface: PeerAgentReadSurface;
            readonly requesterId: string;
            readonly linkId: string;
            readonly peerId: PeerId;
            readonly proxyAddress: string;
            readonly remoteSessionId: number;
            readonly intentHash: string;
            readonly localPeerId: PeerId;
            readonly callKey: string;
            readonly stopIntent?: {
                readonly expectedSubmissionIds: readonly string[];
                readonly requireControlledRun: boolean;
            };
            readonly suppressStopSubmissionIds?: readonly string[];
            readonly useDelegation?: boolean;
        },
        onBeforeFreshCall?: () => void,
    ): Promise<
        | { readonly kind: "replayed"; readonly result: PeerWorkerCallResult }
        | {
              readonly kind: "send";
              readonly fresh: boolean;
              readonly operationKey: string;
              readonly useDelegation?: boolean;
              readonly stopIntent?: {
                  readonly expectedSubmissionIds: readonly string[];
                  readonly requireControlledRun: boolean;
              };
          }
    > {
        return this.#app.harness.commit(async (tx) => {
            const callsDoc = await tx.doc(PeerWorkerCallsDoc, sourceConversationId);
            const proxiesDoc =
                input.suppressStopSubmissionIds !== undefined ||
                (input.op === "stop" && input.surface === "team")
                    ? await tx.doc(PeerWorkerProxiesDoc, sourceConversationId)
                    : undefined;
            const existing = Object.hasOwn(callsDoc.items, callToken)
                ? callsDoc.items[callToken]
                : undefined;

            if (existing !== undefined) {
                const legacyCompletedStopMatch =
                    input.op === "stop" &&
                    existing.status === "completed" &&
                    existing.stopIntent === undefined;

                if (
                    existing.op !== input.op ||
                    existing.surface !== input.surface ||
                    existing.requesterId !== input.requesterId ||
                    existing.linkId !== input.linkId ||
                    existing.peerId !== input.peerId ||
                    existing.proxyAddress !== input.proxyAddress ||
                    existing.remoteSessionId !== input.remoteSessionId ||
                    (!legacyCompletedStopMatch && existing.intentHash !== input.intentHash)
                ) {
                    throw new PeerProtocolError(
                        "OPERATION_KEY_CONFLICT",
                        409,
                        "This tool call key was already used with a different peer operation or parameters.",
                    );
                }

                if (existing.status === "completed" && existing.result !== undefined) {
                    return { kind: "replayed" as const, result: { ...existing.result } };
                }

                if (input.op === "stop" && existing.stopIntent === undefined) {
                    throw new PeerProtocolError(
                        "OPERATION_KEY_CONFLICT",
                        409,
                        "This unfinished stop receipt lacks saved stop intent and cannot be retried safely.",
                    );
                }

                // Re-arm suppression before retrying a pending Team stop whose prior attempt was rejected.
                if (
                    input.op === "stop" &&
                    input.surface === "team" &&
                    existing.stopIntent !== undefined &&
                    existing.stopIntent.expectedSubmissionIds.length > 0 &&
                    proxiesDoc !== undefined
                ) {
                    existing.stopIntent.suppressReport = true;
                    const targetProxy = proxiesDoc.items[input.proxyAddress];

                    if (targetProxy !== undefined) {
                        const merged = new Set<string>(
                            targetProxy.suppressedStopSubmissionIds ?? [],
                        );

                        for (const id of existing.stopIntent.expectedSubmissionIds) {
                            merged.add(id);
                        }

                        targetProxy.suppressedStopSubmissionIds = [...merged];
                    }
                }

                return {
                    kind: "send" as const,
                    fresh: false,
                    operationKey: existing.operationKey,
                    ...(existing.useDelegation === undefined
                        ? {}
                        : { useDelegation: existing.useDelegation }),
                    ...(existing.stopIntent === undefined
                        ? {}
                        : {
                              stopIntent: {
                                  expectedSubmissionIds: [
                                      ...existing.stopIntent.expectedSubmissionIds,
                                  ],
                                  requireControlledRun: existing.stopIntent.requireControlledRun,
                              },
                          }),
                };
            }

            // Enforce optional explicit pending-call cap before accepting fresh work (preserving
            // replays above and giving emergency stops small dedicated headroom). By default,
            // authorized local sources have no implicit pending-call quota.
            if (this.#maxPendingCallsPerSource !== undefined) {
                const pendingCount = Object.values(callsDoc.items).filter(
                    (record) => record.status === "pending",
                ).length;
                const pendingLimit =
                    this.#maxPendingCallsPerSource +
                    (input.op === "stop" ? STOP_PENDING_HEADROOM : 0);

                if (pendingCount >= pendingLimit) {
                    throw new PeerProtocolError(
                        "RECEIPT_CAPACITY",
                        429,
                        "Too many unresolved remote worker calls are pending for this session; retry an existing call or wait for recovery.",
                    );
                }
            }

            onBeforeFreshCall?.();

            const now = this.#app.now();

            pruneSettledCallReceipts(callsDoc.items, now);

            const opKeyId = derivePeerOpKeyId(
                input.localPeerId,
                sourceConversationId,
                input.surface,
                input.op,
                input.callKey,
            );
            const operationKey = formatPeerOperationKey(now, opKeyId);
            const savedStopIntent =
                input.stopIntent === undefined
                    ? undefined
                    : {
                          expectedSubmissionIds: [...input.stopIntent.expectedSubmissionIds],
                          requireControlledRun: input.stopIntent.requireControlledRun,
                          ...(input.surface === "team" &&
                          input.stopIntent.expectedSubmissionIds.length > 0
                              ? { suppressReport: true }
                              : {}),
                      };

            callsDoc.items[callToken] = {
                op: input.op,
                surface: input.surface,
                requesterId: input.requesterId,
                linkId: input.linkId,
                peerId: input.peerId,
                operationKey,
                intentHash: input.intentHash,
                proxyAddress: input.proxyAddress,
                remoteSessionId: input.remoteSessionId,
                ...(savedStopIntent === undefined ? {} : { stopIntent: savedStopIntent }),
                ...(input.useDelegation === undefined
                    ? {}
                    : { useDelegation: input.useDelegation }),
                status: "pending",
                createdAt: now,
                updatedAt: now,
            };

            // Mark manual Team `team stop` submissions suppressed BEFORE sending Stop to B so the
            // follower never races ahead of Commit 2 with a redundant stop report.
            if (
                proxiesDoc !== undefined &&
                input.suppressStopSubmissionIds !== undefined &&
                input.suppressStopSubmissionIds.length > 0
            ) {
                const targetProxy = proxiesDoc.items[input.proxyAddress];

                if (targetProxy !== undefined) {
                    const merged = new Set<string>(targetProxy.suppressedStopSubmissionIds ?? []);

                    for (const id of input.suppressStopSubmissionIds) {
                        merged.add(id);
                    }

                    targetProxy.suppressedStopSubmissionIds = [...merged];
                }
            }

            return {
                kind: "send" as const,
                fresh: true,
                operationKey,
                ...(input.useDelegation === undefined
                    ? {}
                    : { useDelegation: input.useDelegation }),
                ...(savedStopIntent === undefined ? {} : { stopIntent: savedStopIntent }),
            };
        }, context);
    }

    async #completeTargetedCall(
        sourceConversationId: ConversationId,
        callToken: string,
        intentHash: string,
        proxyAddress: string,
        result: PeerWorkerCallResult,
        proxyPatch: Partial<
            Pick<
                PeerWorkerProxy,
                | "peerName"
                | "archived"
                | "controlledRunActive"
                | "controlledSubmissionIds"
                | "suppressedStopSubmissionIds"
                | "countedSpendUsd"
                | "lastStatus"
            >
        >,
        updateProxy?: (
            proxy: PeerWorkerProxy,
            callsItems: Readonly<Record<string, PeerWorkerCallRecord>>,
            record: PeerWorkerCallRecord | undefined,
        ) => void,
    ): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const now = this.#app.now();
            const callsDoc = await tx.doc(PeerWorkerCallsDoc, sourceConversationId);
            const proxiesDoc = await tx.doc(PeerWorkerProxiesDoc, sourceConversationId);
            const record = callsDoc.items[callToken];

            if (record !== undefined && record.intentHash === intentHash) {
                record.status = "completed";
                record.updatedAt = now;
                record.result = result;
            }

            const proxy = proxiesDoc.items[proxyAddress];

            if (proxy !== undefined) {
                Object.assign(proxy, proxyPatch);
                updateProxy?.(proxy, callsDoc.items, record);
                proxy.updatedAt = now;

                if (
                    proxy.controlledRunActive !== true &&
                    (proxy.controlledSubmissionIds?.length ?? 0) === 0
                ) {
                    await this.#app.delegation?.markPeerWorkerSettledInTx(
                        tx,
                        sourceConversationId,
                        proxyAddress,
                        settledStatusForPeerProxy(proxy),
                    );
                }
            }
        }, context);
    }

    async #rollbackRejectedStopCall(
        sourceConversationId: ConversationId,
        callToken: string,
        intentHash: string,
        proxyAddress: string,
        fresh: boolean,
        surface: PeerAgentReadSurface,
        expectedSubmissionIds: readonly string[],
    ): Promise<void> {
        await this.#app.harness
            .commit(async (tx) => {
                const callsDoc = await tx.doc(PeerWorkerCallsDoc, sourceConversationId);
                const proxiesDoc = await tx.doc(PeerWorkerProxiesDoc, sourceConversationId);
                const record = callsDoc.items[callToken];

                if (
                    record !== undefined &&
                    record.status === "pending" &&
                    record.intentHash === intentHash
                ) {
                    if (fresh) {
                        delete callsDoc.items[callToken];
                    } else if (record.stopIntent !== undefined) {
                        record.stopIntent.suppressReport = false;
                        record.updatedAt = this.#app.now();
                    }
                }

                if (surface === "team" && expectedSubmissionIds.length > 0) {
                    const proxy = proxiesDoc.items[proxyAddress];

                    if (proxy !== undefined) {
                        rollbackSuppressedStopIds(
                            proxy,
                            expectedSubmissionIds,
                            callsDoc.items,
                            callToken,
                        );
                        proxy.updatedAt = this.#app.now();
                    }
                }
            }, context)
            .catch(() => {});
    }

    async #clearPendingCallReceipt(
        sourceConversationId: ConversationId,
        callToken: string,
        intentHash: string,
    ): Promise<void> {
        await this.#app.harness
            .commit(async (tx) => {
                const callsDoc = await tx.doc(PeerWorkerCallsDoc, sourceConversationId);
                const record = callsDoc.items[callToken];

                if (
                    record !== undefined &&
                    record.status === "pending" &&
                    record.intentHash === intentHash
                ) {
                    delete callsDoc.items[callToken];
                }
            }, context)
            .catch(() => {});
    }

    async #updateProxyCache(
        sourceConversationId: ConversationId,
        proxyAddress: string,
        patch: Partial<
            Pick<
                PeerWorkerProxy,
                "archived" | "controlledRunActive" | "countedSpendUsd" | "lastStatus"
            >
        >,
    ): Promise<void> {
        await this.#app.harness
            .commit(async (tx) => {
                const proxiesDoc = await tx.doc(PeerWorkerProxiesDoc, sourceConversationId);
                const proxy = proxiesDoc.items[proxyAddress];

                if (proxy !== undefined) {
                    Object.assign(proxy, patch);
                    proxy.updatedAt = this.#app.now();
                }
            }, context)
            .catch(() => {});
    }
}

export function settledStatusForPeerProxy(
    proxy: Pick<PeerWorkerProxy, "followTerminalError" | "lastStatus">,
): "finished" | "failed" | "stopped" {
    if (proxy.followTerminalError !== undefined || proxy.lastStatus === "failed") {
        return "failed";
    }

    if (proxy.lastStatus === "stopped") {
        return "stopped";
    }

    return "finished";
}

export function isDefinitePreEffectRejection(error: unknown): boolean {
    return error instanceof PeerProtocolError && DEFINITE_PRE_EFFECT_ERROR_CODES.has(error.code);
}
