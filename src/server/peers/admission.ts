/**
 * Transaction-bound B-side peer mutation admission, durable receipts, running-session cap,
 * sliding-hour rates, per-peer spend checks, and transaction-bound two-commit start completion.
 *
 * Security invariants:
 * - Explicit per-link `PeerPrincipal` (`peer:<linkId>`).
 * - Requires pinned `PeerService` + captured `expectedServiceGeneration`/`expectedPolicyGeneration`;
 *   runs a final synchronous live authority check after the last `await` in every `tx` (rolling
 *   back staged DB writes, receipts, slots, and rates on policy change) and rechecks post-commit.
 * - Unified key retirement across all ops and both receipt buckets (`operationKeyWindowMs` +
 *   persisted `minIssuedAtMs` against persisted monotone clock `monotoneNowMs`).
 * - Pending start receipts are NOT authorization to start deferred work: Commit 2 repairs
 *   already-committed inputs via `tx.submissionByRequest`, rechecks fresh live guards + exact
 *   own-origin target before calling `admitInitialInput(tx, ctx)`, and retires unusable pending
 *   receipts without keeping quota reserved forever.
 * - Temporary disable or storage fault never discards durable receipts, rate history, or slots.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    AgentDoc,
    type Conversation,
    type ConversationId,
    InboxDoc,
    LiveDoc,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import {
    DeletedDoc,
    PeerAdmissionDoc,
    type PeerAdmissionState,
    type PeerLinkAccounting,
    type PeerLinkAdmissionState,
    type PeerMutationOp,
    type PeerMutationReceipt,
    type PeerMutationReceiptResult,
    type PeerOrigin,
    type PeerPendingRecovery,
    PeerQueueDoc,
    type PeerSandboxBinding,
    type PeerStagedWorktree,
    PeerStartInputDoc,
    type PeerStartReceiptResult,
    type PeerStopReceiptResult,
    SessionsDoc,
    SpendDoc,
} from "../docs.ts";
import { inspectEligibleLocalGitRepoRootSync, type Worktree } from "../worktrees.ts";
import {
    cloneReceiptResult,
    derivePeerOperationKey,
    hashPeerMutationIntent,
    parsePeerOperationKey,
    type ParsedPeerOperationKey,
    type PeerMutationRequest,
    type PeerMutationResultFor,
    type PeerStartPending,
    type PeerStartRequest,
    type PeerStopPending,
    type PeerStopRequest,
    requiredScopeForOp,
    targetSessionIdOf,
    validateCompactReceiptResult,
    validatePeerMutationRequest,
    validatePositiveSessionId,
    validateStartStage,
    validateStopStage,
} from "./admission-codec.ts";
import type { P1PeerScope } from "./descriptor.ts";
import {
    assertPeerIncomingOperationAccess,
    assertPeerModelAllowed,
    assertPeerScope,
    assertPeerSessionAccess,
    createPeerOrigin,
    createPeerPrincipal,
    evaluatePeerIncomingOperationAccess,
    isForbiddenPeerWorkspace,
    isPeerPrincipalId,
    isSafePeerWorktreeBranch,
    peerPrincipalId,
    resolveCanonicalPeerLocalDir,
    type PeerPrincipal,
    type PeerSessionSubject,
} from "./fence.ts";
import { parsePeerId, type PeerId, peerIdsEqual } from "./identity.ts";
import {
    assertSafeNonNegativeInt,
    type Clock,
    DEFAULT_MAX_RECEIPTS_PER_LINK,
    DEFAULT_MAX_STOP_RECEIPTS_PER_LINK,
    DEFAULT_OPERATION_KEY_WINDOW_MS,
    isLowerHex32,
    isLowerHex64,
    ONE_HOUR_MS,
    OPERATION_KEY_FUTURE_SKEW_MS,
    PeerProtocolError,
    type PeerHttpStatus,
    type PeerProtocolErrorCode,
} from "./limits.ts";
import type { PeerService } from "./service.ts";
import type { PeerCallerRole } from "./wire.ts";
import {
    enqueuePeerInputInTx,
    isPeerQueueCourierWorking,
    verifyExclusivePeerRunInTx,
} from "./queue.ts";

const context = BACKGROUND_CONTEXT;

export interface PeerMutationCaller {
    readonly callerPeerId: PeerId;
    readonly linkId: string;
    readonly role: PeerCallerRole;
    readonly service: PeerService;
    readonly expectedServiceGeneration: number;
    readonly expectedPolicyGeneration: number;
}

interface ValidatedCaller {
    readonly callerPeerId: PeerId;
    readonly linkId: string;
    readonly role: PeerCallerRole;
    readonly service: PeerService;
    readonly expectedServiceGeneration: number;
    readonly expectedPolicyGeneration: number;
}

export interface PeerAdmissionTxContext {
    readonly principal: PeerPrincipal;
    readonly role: PeerCallerRole;
    /** Always `peer:<linkId>`; never falls back to owner or People. */
    readonly effectivePayer: string;
    readonly effectiveNowMs: number;
    readonly durableKey: string;
    readonly intentHash: string;
    readonly resolvedFolderPath?: string;
    readonly resolvedModel?: string;
    readonly peerOrigin?: PeerOrigin;
}

export interface PeerStartCompleteTxContext extends PeerAdmissionTxContext {
    readonly resolvedFolderPath?: string;
    readonly sandboxMode?: boolean;
    readonly resolvedModel: string;
    readonly peerOrigin: PeerOrigin;
    readonly sessionId: number;
    readonly initialRequestId: string;
    readonly conversation: Conversation;
}

export interface PeerAdmissionOutcome<T extends PeerMutationReceiptResult> {
    readonly status: "executed" | "replayed" | "recovered";
    readonly result: T;
    readonly principal: PeerPrincipal;
    readonly effectiveNowMs: number;
}

export interface PeerLinkAccountingSnapshot {
    readonly linkId: string;
    readonly principalId: string;
    readonly monotoneNowMs: number;
    readonly observedSpendUsd: number;
    readonly activeSessionIds: readonly number[];
    readonly recentStartsInHour: number;
    readonly recentMessagesInHour: number;
    readonly receiptsCount: number;
    readonly stopReceiptsCount: number;
    readonly pendingCount: number;
    readonly minIssuedAtMs: number;
    readonly accounting: Readonly<PeerLinkAccounting>;
}

export interface PendingPeerReceiptView {
    readonly linkId: string;
    readonly durableKey: string;
    readonly op: PeerMutationOp;
    readonly targetSessionId: number | null;
    readonly issuedAtMs: number;
    readonly acceptedAtMs: number;
    readonly pending: Readonly<PeerPendingRecovery>;
}

export interface PeerMutationAdmissionOptions {
    readonly clock?: Clock;
    readonly operationKeyWindowMs?: number;
    readonly futureSkewMs?: number;
    readonly maxReceiptsPerLink?: number;
    readonly maxStopReceiptsPerLink?: number;
}

function fail(code: PeerProtocolErrorCode, status: PeerHttpStatus, message: string): never {
    throw new PeerProtocolError(code, status, message);
}

function createEmptyLinkState(linkId: string): PeerLinkAdmissionState {
    const principalId = peerPrincipalId(linkId);

    return {
        principalId,
        receipts: {},
        stopReceipts: {},
        minIssuedAtMs: 0,
        activeSlots: {},
        startTimestampsMs: [],
        messageTimestampsMs: [],
        accounting: {
            principalId,
            startsTotal: 0,
            messagesTotal: 0,
            stopsTotal: 0,
            archivesTotal: 0,
            lastAdmittedAtMs: null,
        },
    };
}

function ensureLinkState(doc: PeerAdmissionState, linkId: string): PeerLinkAdmissionState {
    if (!Object.hasOwn(doc.links, linkId)) {
        doc.links[linkId] = createEmptyLinkState(linkId);
    }

    return doc.links[linkId]!;
}

export type PeerReceiptBucketKind = "general" | "stop";

export interface PeerReceiptCapacityPlan {
    readonly ok: true;
    readonly pruneReceiptKeys: readonly string[];
    readonly pruneStopReceiptKeys: readonly string[];
    readonly evictBucketKeys: readonly string[];
    readonly nextMinIssuedAtMs: number;
}

export type PeerReceiptCapacityResult =
    | PeerReceiptCapacityPlan
    | {
          readonly ok: false;
          readonly message: string;
      };

export function isPeerOperationKeyWindowExpired(
    issuedAtMs: number,
    effectiveNowMs: number,
    windowMs: number,
): boolean {
    return effectiveNowMs - issuedAtMs > windowMs;
}

export function isPeerOperationKeyRetired(
    issuedAtMs: number,
    effectiveNowMs: number,
    minIssuedAtMs: number,
    windowMs: number,
): boolean {
    return (
        issuedAtMs < minIssuedAtMs ||
        isPeerOperationKeyWindowExpired(issuedAtMs, effectiveNowMs, windowMs)
    );
}

function isTerminalPendingFailure(error: unknown): boolean {
    return (
        error instanceof PeerProtocolError &&
        error.code !== "PEERS_DISABLED" &&
        error.code !== "STORAGE_DAMAGED" &&
        error.code !== "GENERATION_MISMATCH" &&
        error.code !== "QUEUE_CAPACITY"
    );
}

function assertOwnPeerOrigin(principal: PeerPrincipal, subject: PeerSessionSubject): void {
    if (
        subject.peerOrigin?.linkId !== principal.linkId ||
        subject.peerOrigin?.principalId !== principal.id
    ) {
        fail("SESSION_FORBIDDEN", 403, "Start session target is not owned by this peer link.");
    }
}

function isDeletedInTx(
    deletedItems: Readonly<Record<string, { conversations: readonly number[] }>>,
    sessionId: number,
): boolean {
    if (Object.hasOwn(deletedItems, String(sessionId))) {
        return true;
    }

    return Object.values(deletedItems).some((record) => record.conversations.includes(sessionId));
}

async function readTransactionalSessionSubject(
    app: PocketApp,
    tx: Tx,
    sessionId: number,
    sessionsItems: Readonly<
        Record<
            string,
            {
                cwd?: string;
                pip?: string;
                peerOrigin?: PeerOrigin;
                peerSandbox?: PeerSandboxBinding;
                worktree?: Worktree;
            }
        >
    >,
    deletedItems: Readonly<Record<string, { conversations: readonly number[] }>>,
    options: { readonly allowProvisioning?: boolean } = {},
): Promise<{
    readonly subject: PeerSessionSubject;
    readonly agentModel: { readonly provider: string; readonly modelId: string } | undefined;
    readonly metaCwd: string;
    readonly agentCwd: string;
    readonly metaWorktree: Worktree | undefined;
    readonly metaPeerSandbox: PeerSandboxBinding | undefined;
}> {
    const sidStr = String(sessionId);
    const cid = sessionId as unknown as ConversationId;
    const appSubject = app.peerSessionSubject(cid);
    const meta = Object.hasOwn(sessionsItems, sidStr) ? sessionsItems[sidStr] : undefined;
    const removed = appSubject.removed || isDeletedInTx(deletedItems, sessionId);
    const isSubagentOrInternal =
        appSubject.isSubagentOrInternal || (meta === undefined && appSubject.exists && !removed);
    const isPip = appSubject.isPip || meta?.pip !== undefined;
    let agentCwd = "";
    let agentModel: { readonly provider: string; readonly modelId: string } | undefined;

    if (meta !== undefined && !removed && !isSubagentOrInternal && !isPip) {
        const agent = await tx.doc(AgentDoc, cid);

        agentCwd = typeof agent.cwd === "string" ? agent.cwd.trim() : "";

        if (
            agent.model !== undefined &&
            typeof agent.model.provider === "string" &&
            typeof agent.model.modelId === "string"
        ) {
            agentModel = { provider: agent.model.provider, modelId: agent.model.modelId };
        }
    }

    const metaCwd = typeof meta?.cwd === "string" ? meta.cwd.trim() : "";
    const isWorkspace =
        appSubject.isWorkspace ||
        (metaCwd !== "" && app.workspaceScheme(metaCwd) !== undefined) ||
        (agentCwd !== "" && app.workspaceScheme(agentCwd) !== undefined);
    const peerSandboxLinkId =
        isWorkspace && !removed && !isSubagentOrInternal && !isPip && meta !== undefined
            ? app.verifyPeerSandboxSessionBinding(
                  sessionId,
                  {
                      cwd: metaCwd,
                      peerOrigin: meta.peerOrigin,
                      peerSandbox: meta.peerSandbox,
                  },
                  {
                      metaCwd,
                      agentCwd,
                      allowProvisioning: options.allowProvisioning === true,
                  },
              )
            : undefined;

    return {
        subject: Object.freeze({
            sessionId,
            exists: meta !== undefined || removed || isSubagentOrInternal || appSubject.exists,
            removed,
            isSubagentOrInternal,
            isPip,
            isWorkspace,
            peerOrigin: meta?.peerOrigin,
            ...(peerSandboxLinkId === undefined ? {} : { peerSandboxLinkId }),
        }),
        agentModel,
        metaCwd,
        agentCwd,
        metaWorktree: meta?.worktree,
        metaPeerSandbox: meta?.peerSandbox,
    };
}

async function isConversationLiveInTx(tx: Tx, sessionId: number): Promise<boolean> {
    const cid = sessionId as unknown as ConversationId;

    if ((await tx.doc(LiveDoc, cid)).run !== undefined) {
        return true;
    }

    if ((await tx.doc(PeerQueueDoc, cid)).items.length > 0) {
        return true;
    }

    return (await tx.doc(InboxDoc, cid)).items.some((item) => item.mode !== "write");
}

function hasPendingReceiptForSession(
    linkState: PeerLinkAdmissionState,
    sessionId: number,
    ignoreDurableKey?: string,
): boolean {
    for (const [key, receipt] of Object.entries(linkState.receipts)) {
        if (
            key !== ignoreDurableKey &&
            receipt.status === "pending" &&
            receipt.pending?.sessionId === sessionId
        ) {
            return true;
        }
    }

    return false;
}

async function reconcileLinkActiveSlots(
    tx: Tx,
    linkId: string,
    linkState: PeerLinkAdmissionState,
    effectiveNowMs: number,
    sessionsItems: Readonly<Record<string, { peerOrigin?: PeerOrigin }>>,
    deletedItems: Readonly<Record<string, { conversations: readonly number[] }>>,
): Promise<number> {
    for (const [sidStr, slot] of Object.entries(linkState.activeSlots)) {
        if (isDeletedInTx(deletedItems, slot.sessionId)) {
            delete linkState.activeSlots[sidStr];
            continue;
        }

        if (!Object.hasOwn(sessionsItems, sidStr)) {
            if (slot.trackLive) {
                delete linkState.activeSlots[sidStr];
            }

            continue;
        }

        const liveNow = await isConversationLiveInTx(tx, slot.sessionId);

        if (liveNow) {
            slot.trackLive = true;
        } else if (slot.trackLive && !hasPendingReceiptForSession(linkState, slot.sessionId)) {
            delete linkState.activeSlots[sidStr];
        }
    }

    for (const [sidStr, meta] of Object.entries(sessionsItems)) {
        if (meta.peerOrigin?.linkId !== linkId || Object.hasOwn(linkState.activeSlots, sidStr)) {
            continue;
        }

        const sessionId = Number(sidStr);

        if (
            Number.isSafeInteger(sessionId) &&
            sessionId >= 1 &&
            (await isConversationLiveInTx(tx, sessionId))
        ) {
            linkState.activeSlots[sidStr] = {
                sessionId,
                reservedAtMs: effectiveNowMs,
                reservationKey: "live",
                trackLive: true,
            };
        }
    }

    return Object.keys(linkState.activeSlots).length;
}

function pruneSlidingHour(timestamps: number[], effectiveNowMs: number): number[] {
    const cutoff = effectiveNowMs - ONE_HOUR_MS;

    return timestamps.filter((ts) => ts > cutoff);
}

export function pruneWindowExpiredPeerReceiptsMap(
    map: Record<string, PeerMutationReceipt>,
    effectiveNowMs: number,
    windowMs: number,
): number {
    let pruned = 0;

    for (const [key, receipt] of Object.entries(map)) {
        if (
            receipt.status !== "pending" &&
            isPeerOperationKeyWindowExpired(receipt.issuedAtMs, effectiveNowMs, windowMs)
        ) {
            delete map[key];
            pruned += 1;
        }
    }

    return pruned;
}

/**
 * Pure planner for bounded per-link durable receipt storage (shared by read-only preflights and
 * atomic commits across `PeerMutationAdmission` and `PeerTransferDestination`).
 *
 * Invariants:
 * - Only prunes settled receipts whose `operationKeyWindowMs` has elapsed (never deletes pending
 *   receipts and never strips recent retained receipts from the other bucket).
 * - When the target bucket is at capacity (`>= maxEntries`), evicts the oldest settled
 *   millisecond group(s) from that bucket and advances link-wide `minIssuedAtMs` to
 *   `max(minIssuedAtMs, highestEvictedIssuedAt + 1)` so evicted keys can never be re-executed
 *   across any operation.
 * - Fails closed (`ok: false` -> `503 RECEIPT_CAPACITY`) whenever safe eviction cannot free a slot
 *   without advancing `minIssuedAtMs` past `incomingIssuedAtMs` or past any active `pending`
 *   receipt in either `receipts` or `stopReceipts`.
 */
export function planPeerReceiptCapacity(
    linkState: Readonly<PeerLinkAdmissionState>,
    bucketKind: PeerReceiptBucketKind,
    incomingIssuedAtMs: number,
    effectiveNowMs: number,
    windowMs: number,
    maxEntries: number,
): PeerReceiptCapacityResult {
    const pruneReceiptKeys: string[] = [];
    const pruneStopReceiptKeys: string[] = [];
    let minPendingIssuedAt: number | undefined;

    for (const [key, receipt] of Object.entries(linkState.receipts)) {
        if (receipt.status === "pending") {
            if (minPendingIssuedAt === undefined || receipt.issuedAtMs < minPendingIssuedAt) {
                minPendingIssuedAt = receipt.issuedAtMs;
            }
        } else if (isPeerOperationKeyWindowExpired(receipt.issuedAtMs, effectiveNowMs, windowMs)) {
            pruneReceiptKeys.push(key);
        }
    }

    for (const [key, receipt] of Object.entries(linkState.stopReceipts)) {
        if (receipt.status === "pending") {
            if (minPendingIssuedAt === undefined || receipt.issuedAtMs < minPendingIssuedAt) {
                minPendingIssuedAt = receipt.issuedAtMs;
            }
        } else if (isPeerOperationKeyWindowExpired(receipt.issuedAtMs, effectiveNowMs, windowMs)) {
            pruneStopReceiptKeys.push(key);
        }
    }

    const targetMap = bucketKind === "stop" ? linkState.stopReceipts : linkState.receipts;
    const prunedTargetSet = new Set(
        bucketKind === "stop" ? pruneStopReceiptKeys : pruneReceiptKeys,
    );
    let remainingCount = Object.keys(targetMap).length - prunedTargetSet.size;

    if (remainingCount < maxEntries) {
        return {
            ok: true,
            pruneReceiptKeys,
            pruneStopReceiptKeys,
            evictBucketKeys: [],
            nextMinIssuedAtMs: linkState.minIssuedAtMs,
        };
    }

    const upperBoundExclusive =
        minPendingIssuedAt === undefined
            ? incomingIssuedAtMs
            : Math.min(incomingIssuedAtMs, minPendingIssuedAt);
    const evictableByIssuedAt = new Map<number, string[]>();

    for (const [key, receipt] of Object.entries(targetMap)) {
        if (
            receipt.status === "pending" ||
            prunedTargetSet.has(key) ||
            receipt.issuedAtMs >= upperBoundExclusive
        ) {
            continue;
        }

        const group = evictableByIssuedAt.get(receipt.issuedAtMs);

        if (group === undefined) {
            evictableByIssuedAt.set(receipt.issuedAtMs, [key]);
        } else {
            group.push(key);
        }
    }

    const sortedTimestamps = [...evictableByIssuedAt.keys()].sort((a, b) => a - b);
    const evictBucketKeys: string[] = [];
    let highestEvictedIssuedAt: number | undefined;

    for (const ts of sortedTimestamps) {
        const group = evictableByIssuedAt.get(ts)!;

        evictBucketKeys.push(...group);
        highestEvictedIssuedAt = ts;
        remainingCount -= group.length;

        if (remainingCount < maxEntries) {
            break;
        }
    }

    if (remainingCount >= maxEntries || highestEvictedIssuedAt === undefined) {
        return {
            ok: false,
            message:
                bucketKind === "stop"
                    ? "Peer stop receipt store is at capacity."
                    : "Peer operation receipt store is at capacity.",
        };
    }

    return {
        ok: true,
        pruneReceiptKeys,
        pruneStopReceiptKeys,
        evictBucketKeys,
        nextMinIssuedAtMs: Math.max(linkState.minIssuedAtMs, highestEvictedIssuedAt + 1),
    };
}

export function enforcePeerReceiptCapacityInTx(
    linkState: PeerLinkAdmissionState,
    bucketKind: PeerReceiptBucketKind,
    incomingIssuedAtMs: number,
    effectiveNowMs: number,
    windowMs: number,
    maxEntries: number,
): void {
    const plan = planPeerReceiptCapacity(
        linkState,
        bucketKind,
        incomingIssuedAtMs,
        effectiveNowMs,
        windowMs,
        maxEntries,
    );

    if (!plan.ok) {
        fail("RECEIPT_CAPACITY", 503, plan.message);
    }

    for (const key of plan.pruneReceiptKeys) {
        delete linkState.receipts[key];
    }

    for (const key of plan.pruneStopReceiptKeys) {
        delete linkState.stopReceipts[key];
    }

    const targetMap = bucketKind === "stop" ? linkState.stopReceipts : linkState.receipts;

    for (const key of plan.evictBucketKeys) {
        delete targetMap[key];
    }

    linkState.minIssuedAtMs = Math.max(linkState.minIssuedAtMs, plan.nextMinIssuedAtMs);
}

function incrementAccounting(
    accounting: PeerLinkAccounting,
    op: PeerMutationOp,
    effectiveNowMs: number,
): void {
    if (op === "start") {
        accounting.startsTotal += 1;
    } else if (op === "message") {
        accounting.messagesTotal += 1;
    } else if (op === "stop") {
        accounting.stopsTotal += 1;
    } else {
        accounting.archivesTotal += 1;
    }

    accounting.lastAdmittedAtMs = effectiveNowMs;
}

export class PeerMutationAdmission {
    readonly #app: PocketApp;
    readonly #clock: Clock;
    readonly #operationKeyWindowMs: number;
    readonly #futureSkewMs: number;
    readonly #maxReceiptsPerLink: number;
    readonly #maxStopReceiptsPerLink: number;

    constructor(app: PocketApp, options: PeerMutationAdmissionOptions = {}) {
        this.#app = app;
        this.#clock = options.clock ?? { now: () => app.now() };
        this.#operationKeyWindowMs = assertSafeNonNegativeInt(
            options.operationKeyWindowMs ?? DEFAULT_OPERATION_KEY_WINDOW_MS,
            "operationKeyWindowMs",
        );
        this.#futureSkewMs = assertSafeNonNegativeInt(
            options.futureSkewMs ?? OPERATION_KEY_FUTURE_SKEW_MS,
            "futureSkewMs",
        );
        this.#maxReceiptsPerLink = assertSafeNonNegativeInt(
            options.maxReceiptsPerLink ?? DEFAULT_MAX_RECEIPTS_PER_LINK,
            "maxReceiptsPerLink",
        );
        this.#maxStopReceiptsPerLink = assertSafeNonNegativeInt(
            options.maxStopReceiptsPerLink ?? DEFAULT_MAX_STOP_RECEIPTS_PER_LINK,
            "maxStopReceiptsPerLink",
        );

        if (this.#operationKeyWindowMs < 1) {
            fail("INVALID_INPUT", 400, "Operation key window must be at least 1 ms.");
        }

        if (this.#maxReceiptsPerLink < 1 || this.#maxStopReceiptsPerLink < 1) {
            fail("INVALID_INPUT", 400, "Receipt capacity bounds must be at least 1.");
        }
    }

    #validateCallerPreTx(caller: PeerMutationCaller): ValidatedCaller {
        if (caller.role !== "person" && caller.role !== "agent") {
            fail("ROLE_FORBIDDEN", 403, "Invalid peer caller role for mutation admission.");
        }

        const callerPeerId = parsePeerId(caller.callerPeerId, "Caller peer id");

        if (!isLowerHex32(caller.linkId)) {
            fail("INVALID_INPUT", 400, "Peer link id must be 32 hex chars.");
        }

        if (
            caller.service === undefined ||
            caller.service === null ||
            typeof caller.service !== "object"
        ) {
            fail(
                "INVALID_INPUT",
                400,
                "Pinned active PeerService is required for mutation admission.",
            );
        }

        return {
            callerPeerId,
            linkId: caller.linkId,
            role: caller.role,
            service: caller.service,
            expectedServiceGeneration: assertSafeNonNegativeInt(
                caller.expectedServiceGeneration,
                "expectedServiceGeneration",
            ),
            expectedPolicyGeneration: assertSafeNonNegativeInt(
                caller.expectedPolicyGeneration,
                "expectedPolicyGeneration",
            ),
        };
    }

    #verifyLiveAuthoritySync(caller: ValidatedCaller, requiredScope: P1PeerScope): PeerPrincipal {
        const activeService = this.#app.peerService();

        if (activeService === undefined || activeService !== caller.service) {
            fail("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        if (activeService.storageFaulted) {
            fail("STORAGE_DAMAGED", 503, "Peer storage is unavailable.");
        }

        const currentLink = activeService.getIncomingLink(caller.linkId);

        if (currentLink === undefined) {
            fail("INVALID_SIGNATURE", 401, "Peer link is no longer active.");
        }

        if (!peerIdsEqual(currentLink.peerId, caller.callerPeerId)) {
            fail("PEER_ID_MISMATCH", 401, "Caller peer id does not match the active link.");
        }

        if (
            activeService.generation !== caller.expectedServiceGeneration ||
            activeService.policyGeneration !== caller.expectedPolicyGeneration
        ) {
            fail(
                "GENERATION_MISMATCH",
                403,
                "Peer service or link policy generation changed before admission.",
            );
        }

        const principal = createPeerPrincipal(currentLink);

        if (!isPeerPrincipalId(principal.id)) {
            fail("ROLE_FORBIDDEN", 403, "Effective peer payer could not be resolved.");
        }

        if (caller.role === "agent" && principal.ceiling.allowAgents !== true) {
            fail("ROLE_FORBIDDEN", 403, "Agent access is not allowed by this peer link's ceiling.");
        }

        assertPeerScope(principal, requiredScope);

        return principal;
    }

    #availableModelIds(): readonly string[] {
        return this.#app.models
            .getAvailableSnapshot()
            .map((model) => `${model.provider}/${model.id}`);
    }

    #checkCanonicalLocalDirSync(
        rawPath: string | undefined,
        workspaceMessage: string,
        folderMessage: string,
    ): string {
        return resolveCanonicalPeerLocalDir(rawPath, {
            isWorkspaceUri: (path) => this.#app.workspaceScheme(path) !== undefined,
            checkLocalDirectory: (path) => this.#app.workspace.checkDirectory(path),
            workspaceMessage,
            folderMessage,
            status: 403,
        });
    }

    #resolveAllowedStartFolderSync(principal: PeerPrincipal, folderLabel: string): string {
        if (!principal.ceiling.folders.includes(folderLabel)) {
            fail(
                "FOLDER_FORBIDDEN",
                403,
                "Folder label is outside the peer link's allowed folders.",
            );
        }

        const boundPath = this.#app.peerFolderBindingsFor(principal).get(folderLabel);

        if (boundPath === undefined) {
            fail(
                "FOLDER_FORBIDDEN",
                403,
                "Folder label is not bound to an owner-configured local directory.",
            );
        }

        const resolved = this.#checkCanonicalLocalDirSync(
            boundPath,
            "Bound peer folder cannot target a remote or sandbox workspace.",
            "Bound peer folder is not an accessible local directory.",
        );

        if (resolved !== boundPath) {
            fail(
                "FOLDER_FORBIDDEN",
                403,
                "Bound peer folder no longer resolves to its pinned real directory.",
            );
        }

        return resolved;
    }

    #resolveAllowedWorktreeRepoRootSync(principal: PeerPrincipal, folderLabel: string): string {
        if (principal.ceiling.allowWorktree !== true) {
            fail("SCOPE_FORBIDDEN", 403, "Peer link does not allow git worktree starts.");
        }

        if (!this.#app.peerWorktreeDestinationSafety().safe) {
            fail(
                "STORAGE_DAMAGED",
                503,
                "Worktree destination safety cannot be guaranteed on this server.",
            );
        }

        const resolved = this.#resolveAllowedStartFolderSync(principal, folderLabel);

        if (
            principal.worktreeRepoRoots === undefined ||
            !Object.hasOwn(principal.worktreeRepoRoots, folderLabel) ||
            principal.worktreeRepoRoots[folderLabel] !== resolved
        ) {
            fail(
                "FOLDER_FORBIDDEN",
                403,
                "Folder label is not pinned as an eligible git repository root for worktree starts.",
            );
        }

        const inspected = inspectEligibleLocalGitRepoRootSync(resolved);

        if (!inspected.eligible) {
            fail(
                "FOLDER_FORBIDDEN",
                403,
                "Selected folder is not an eligible git repository root for worktree starts.",
            );
        }

        if (!inspected.hasHeadCommit) {
            fail("INVALID_INPUT", 400, "Selected git repository has no commits yet.");
        }

        return resolved;
    }

    /**
     * Enforce B-selected sandbox-only vs normal start mode against `principal.ceiling`.
     * Never falls back to host execution on a `sandboxOnly: true` link and never allows A to
     * opt into sandbox execution on a normal link.
     */
    #assertStartExecutionModeSync(principal: PeerPrincipal, request: PeerStartRequest): void {
        if (principal.ceiling.sandboxOnly === true) {
            if (request.payload.sandbox !== true) {
                fail(
                    "CAPABILITY_REQUIRED",
                    403,
                    "Sandbox-only peer links require sandbox: true on start requests.",
                );
            }

            if (request.payload.folder !== undefined || request.payload.worktree === true) {
                fail(
                    "FOLDER_FORBIDDEN",
                    403,
                    "Sandbox-only peer links do not allow host folders or git worktrees.",
                );
            }

            if (this.#app.peerSandboxProvisioner() === undefined) {
                fail(
                    "SANDBOX_UNAVAILABLE",
                    503,
                    "Sandbox-only execution is unavailable because Gondolin sandboxes are not active on this server.",
                );
            }

            return;
        }

        if (request.payload.sandbox === true) {
            fail(
                "WORKSPACE_FORBIDDEN",
                403,
                "Sandbox execution is only permitted on sandbox-only peer links.",
            );
        }
    }

    #assertCanonicalStartSandboxSync(
        principal: PeerPrincipal,
        sessionId: number,
        durableKey: string,
        metaCwd: string,
        agentCwd: string,
        metaPeerSandbox: PeerSandboxBinding | undefined,
        expectedCanonicalCwd?: string,
        expectedSandboxId?: string,
        allowProvisioning = false,
    ): void {
        if (principal.ceiling.sandboxOnly !== true) {
            fail(
                "WORKSPACE_FORBIDDEN",
                403,
                "Sandbox execution is only permitted on sandbox-only peer links.",
            );
        }

        if (
            metaPeerSandbox === undefined ||
            metaPeerSandbox.kind !== "gondolin" ||
            metaPeerSandbox.networkMode !== "off" ||
            metaPeerSandbox.linkId !== principal.linkId ||
            metaPeerSandbox.operationKey !== durableKey ||
            (expectedSandboxId !== undefined && metaPeerSandbox.sandboxId !== expectedSandboxId)
        ) {
            fail(
                "WORKSPACE_FORBIDDEN",
                403,
                "Start session sandbox binding does not match this peer link and operation.",
            );
        }

        const expectedCwd = `gondolin://${metaPeerSandbox.sandboxId}/workspace`;

        if (
            metaCwd !== expectedCwd ||
            agentCwd !== expectedCwd ||
            (expectedCanonicalCwd !== undefined && expectedCanonicalCwd !== expectedCwd)
        ) {
            fail(
                "WORKSPACE_FORBIDDEN",
                403,
                "Start session directory no longer matches its bound private sandbox.",
            );
        }

        const verifiedLinkId = this.#app.verifyPeerSandboxSessionBinding(
            sessionId,
            {
                cwd: metaCwd,
                peerOrigin: createPeerOrigin(principal.linkId),
                peerSandbox: metaPeerSandbox,
            },
            {
                metaCwd,
                agentCwd,
                allowProvisioning,
            },
        );

        if (verifiedLinkId !== principal.linkId) {
            fail(
                "SANDBOX_UNAVAILABLE",
                503,
                "Bound Gondolin peer sandbox is no longer active or verified on this server.",
            );
        }
    }

    #assertCanonicalStartCwdSync(
        resolvedFolderPath: string,
        metaCwd: string,
        agentCwd: string,
        expectedCanonicalCwd?: string,
        worktree?: {
            readonly metaWorktree: Worktree | undefined;
            readonly expectedBranch?: string;
            readonly expectedSource?: string;
        },
    ): void {
        if (worktree !== undefined) {
            const metaWt = worktree.metaWorktree;

            if (
                metaWt === undefined ||
                !isSafePeerWorktreeBranch(metaWt.branch) ||
                metaWt.source !== resolvedFolderPath ||
                (worktree.expectedSource !== undefined &&
                    worktree.expectedSource !== resolvedFolderPath) ||
                (worktree.expectedBranch !== undefined && worktree.expectedBranch !== metaWt.branch)
            ) {
                fail(
                    "FOLDER_FORBIDDEN",
                    403,
                    "Start session worktree no longer matches the pinned repository root or branch.",
                );
            }

            const verifiedWorktreePath = this.#app.verifyPeerWorktreeFolder(metaWt);
            const metaCanonical = this.#checkCanonicalLocalDirSync(
                metaCwd,
                "Start session metadata directory cannot target a remote or sandbox workspace.",
                "Start session worktree metadata directory is missing or inaccessible.",
            );
            const agentCanonical = this.#checkCanonicalLocalDirSync(
                agentCwd,
                "Start session agent directory cannot target a remote or sandbox workspace.",
                "Start session worktree agent directory is missing or inaccessible.",
            );
            const expectedCanonical =
                expectedCanonicalCwd === undefined
                    ? undefined
                    : this.#checkCanonicalLocalDirSync(
                          expectedCanonicalCwd,
                          "Start session pinned directory cannot target a remote or sandbox workspace.",
                          "Start session worktree directory is missing or inaccessible.",
                      );

            if (
                metaCwd !== verifiedWorktreePath ||
                agentCwd !== verifiedWorktreePath ||
                metaCanonical !== verifiedWorktreePath ||
                agentCanonical !== verifiedWorktreePath ||
                (expectedCanonicalCwd !== undefined &&
                    (expectedCanonicalCwd !== verifiedWorktreePath ||
                        expectedCanonical !== verifiedWorktreePath))
            ) {
                fail(
                    "FOLDER_FORBIDDEN",
                    403,
                    "Start session directory no longer matches its B-managed git worktree.",
                );
            }

            return;
        }

        const metaCanonical = this.#checkCanonicalLocalDirSync(
            metaCwd,
            "Start session metadata directory cannot target a remote or sandbox workspace.",
            "Start session metadata directory is missing or inaccessible.",
        );
        const agentCanonical = this.#checkCanonicalLocalDirSync(
            agentCwd,
            "Start session agent directory cannot target a remote or sandbox workspace.",
            "Start session agent directory is missing or inaccessible.",
        );
        const expectedCanonical =
            expectedCanonicalCwd === undefined
                ? undefined
                : this.#checkCanonicalLocalDirSync(
                      expectedCanonicalCwd,
                      "Start session pinned directory cannot target a remote or sandbox workspace.",
                      "Start session pinned directory is missing or inaccessible.",
                  );

        if (
            metaCwd !== resolvedFolderPath ||
            agentCwd !== resolvedFolderPath ||
            metaCanonical !== resolvedFolderPath ||
            agentCanonical !== resolvedFolderPath ||
            (expectedCanonicalCwd !== undefined &&
                (expectedCanonicalCwd !== resolvedFolderPath ||
                    expectedCanonical !== resolvedFolderPath))
        ) {
            fail(
                "FOLDER_FORBIDDEN",
                403,
                "Start session directory no longer matches the original bound local folder.",
            );
        }
    }

    /** Final synchronous authority check executed after the last `await` inside a `tx` callback. */
    #verifyFinalTxAuthoritySync(
        caller: ValidatedCaller,
        request: PeerMutationRequest,
        resolvedModel: string | undefined,
        targetSubject: PeerSessionSubject | undefined,
        isReplay: boolean,
    ): PeerPrincipal {
        const principal = this.#verifyLiveAuthoritySync(caller, requiredScopeForOp(request.op));

        if (!isReplay) {
            if (request.op === "start") {
                this.#assertStartExecutionModeSync(principal, request);

                if (request.payload.sandbox === true) {
                    // Sandbox binding verified against live Gondolin provisioner; no host folder.
                } else if (request.payload.worktree) {
                    this.#resolveAllowedWorktreeRepoRootSync(principal, request.payload.folder!);
                } else {
                    this.#resolveAllowedStartFolderSync(principal, request.payload.folder!);
                }

                assertPeerModelAllowed(
                    principal.ceiling,
                    request.payload.model,
                    this.#availableModelIds(),
                );
            } else if (request.op === "message") {
                if (resolvedModel === undefined) {
                    fail("MODEL_FORBIDDEN", 403, "Target session has no resolvable allowed model.");
                }

                assertPeerModelAllowed(principal.ceiling, resolvedModel, this.#availableModelIds());
            }
        }

        if (targetSubject !== undefined) {
            assertPeerIncomingOperationAccess({
                principal,
                role: caller.role,
                operation: request.op,
                subject: targetSubject,
            });
        }

        return principal;
    }

    /** Post-commit synchronous recheck before releasing protected receipt/session data to caller. */
    #verifyPostCommitAuthoritySync(
        caller: ValidatedCaller,
        request: PeerMutationRequest,
        sessionId: number,
    ): PeerPrincipal {
        const principal = this.#verifyLiveAuthoritySync(caller, requiredScopeForOp(request.op));
        const liveSubject = this.#app.peerSessionSubject(sessionId as unknown as ConversationId);

        assertPeerIncomingOperationAccess({
            principal,
            role: caller.role,
            operation: request.op,
            subject: liveSubject,
        });

        return principal;
    }

    /** Single-commit atomic admission: stages only reversible DB changes, then runs final sync authority check. */
    async admit<R extends PeerMutationRequest>(
        caller: PeerMutationCaller,
        rawRequest: R,
        effect: (
            tx: Tx,
            ctx: PeerAdmissionTxContext,
        ) => Promise<PeerMutationResultFor<R>> | PeerMutationResultFor<R>,
    ): Promise<PeerAdmissionOutcome<PeerMutationResultFor<R>>> {
        const validatedCaller = this.#validateCallerPreTx(caller);
        const request = validatePeerMutationRequest(rawRequest) as R;

        if (
            (request.op === "start" || request.op === "message") &&
            request.payload.delegation !== undefined &&
            validatedCaller.role !== "agent"
        ) {
            fail(
                "ROLE_FORBIDDEN",
                403,
                "Structured delegation is only permitted for agent requests.",
            );
        }

        const parsedKey = parsePeerOperationKey(request.operationKey);
        const durableKey = derivePeerOperationKey(
            validatedCaller.callerPeerId,
            validatedCaller.linkId,
            parsedKey.token,
        );
        const intentHash = hashPeerMutationIntent(request, validatedCaller.role);
        const committed = await this.#app.harness.commit(async (tx) => {
            const prepared = await this.#prepareInTx(
                tx,
                validatedCaller,
                request,
                parsedKey,
                durableKey,
                intentHash,
            );

            if (prepared.kind === "replayed") {
                const finalPrincipal = this.#verifyFinalTxAuthoritySync(
                    validatedCaller,
                    request,
                    undefined,
                    prepared.targetSubject,
                    true,
                );

                return {
                    status: "replayed" as const,
                    result: cloneReceiptResult(prepared.result) as PeerMutationResultFor<R>,
                    principal: finalPrincipal,
                    effectiveNowMs: prepared.effectiveNowMs,
                };
            }

            if (prepared.kind === "pending") {
                fail(
                    "OPERATION_PENDING",
                    409,
                    "Operation is pending two-phase completion and must complete through its two-phase handler.",
                );
            }

            const validated = validateCompactReceiptResult(
                request,
                await effect(tx, prepared.txContext),
            ) as PeerMutationResultFor<R>;
            let targetSubject = prepared.targetSubject;

            if (request.op === "start") {
                const sessionsDoc = await tx.doc(SessionsDoc);
                const deletedDoc = await tx.doc(DeletedDoc);
                const staged = await readTransactionalSessionSubject(
                    this.#app,
                    tx,
                    validated.sessionId,
                    sessionsDoc.items,
                    deletedDoc.items,
                );

                assertPeerSessionAccess(prepared.principal, staged.subject);
                assertOwnPeerOrigin(prepared.principal, staged.subject);

                if (request.payload.sandbox === true) {
                    this.#assertCanonicalStartSandboxSync(
                        prepared.principal,
                        validated.sessionId,
                        durableKey,
                        staged.metaCwd,
                        staged.agentCwd,
                        staged.metaPeerSandbox,
                        undefined,
                        undefined,
                        true,
                    );
                } else {
                    this.#assertCanonicalStartCwdSync(
                        prepared.txContext.resolvedFolderPath!,
                        staged.metaCwd,
                        staged.agentCwd,
                        undefined,
                        request.payload.worktree
                            ? { metaWorktree: staged.metaWorktree }
                            : undefined,
                    );
                }

                targetSubject = staged.subject;
            }

            await this.#finalizeInTx(
                tx,
                request,
                validatedCaller.role,
                parsedKey,
                durableKey,
                intentHash,
                prepared.doc,
                prepared.linkState,
                prepared.effectiveNowMs,
                { kind: "completed", result: validated },
            );

            const finalPrincipal = this.#verifyFinalTxAuthoritySync(
                validatedCaller,
                request,
                prepared.txContext.resolvedModel,
                targetSubject,
                false,
            );

            return {
                status: "executed" as const,
                result: cloneReceiptResult(validated),
                principal: finalPrincipal,
                effectiveNowMs: prepared.effectiveNowMs,
            };
        }, context);

        const postPrincipal = this.#verifyPostCommitAuthoritySync(
            validatedCaller,
            request,
            committed.result.sessionId,
        );

        return {
            status: committed.status,
            result: committed.result,
            principal: postPrincipal,
            effectiveNowMs: committed.effectiveNowMs,
        };
    }

    /**
     * Transaction-bound two-commit `start` seam (Commit 1 creates the session + pending receipt;
     * Commit 2 repairs any already-committed input via `tx.submissionByRequest` or rechecks fresh
     * live guards before running `admitInitialInput(tx, ctx)` inside `tx`).
     */
    async admitStart(
        caller: PeerMutationCaller,
        rawRequest: PeerStartRequest,
        handlers: {
            readonly createSession: (
                tx: Tx,
                ctx: PeerAdmissionTxContext,
            ) =>
                | Promise<{ readonly sessionId: number; readonly initialRequestId: string }>
                | { readonly sessionId: number; readonly initialRequestId: string };
            readonly afterCommit1?: (
                sessionId: number,
                isRecovery: boolean,
            ) => Promise<void> | void;
            readonly admitInitialInput: (
                tx: Tx,
                ctx: PeerStartCompleteTxContext,
            ) => Promise<PeerStartReceiptResult> | PeerStartReceiptResult;
        },
    ): Promise<PeerAdmissionOutcome<PeerStartReceiptResult>> {
        const validatedCaller = this.#validateCallerPreTx(caller);
        const validated = validatePeerMutationRequest(rawRequest);

        if (validated.op !== "start") {
            fail("INVALID_INPUT", 400, "admitStart only accepts 'start' requests.");
        }

        const request: PeerStartRequest = validated;

        if (request.payload.delegation !== undefined && validatedCaller.role !== "agent") {
            fail(
                "ROLE_FORBIDDEN",
                403,
                "Structured delegation is only permitted for agent requests.",
            );
        }

        const parsedKey = parsePeerOperationKey(request.operationKey);
        const durableKey = derivePeerOperationKey(
            validatedCaller.callerPeerId,
            validatedCaller.linkId,
            parsedKey.token,
        );
        const intentHash = hashPeerMutationIntent(request, validatedCaller.role);
        const commit1 = await this.#app.harness.commit(async (tx) => {
            try {
                this.#verifyLiveAuthoritySync(validatedCaller, "start");
            } catch (error) {
                if (
                    error instanceof PeerProtocolError &&
                    (error.code === "INVALID_SIGNATURE" ||
                        error.code === "SCOPE_FORBIDDEN" ||
                        error.code === "ROLE_FORBIDDEN")
                ) {
                    await this.#repairOrRetireDeniedPendingStartInTx(
                        tx,
                        validatedCaller.linkId,
                        durableKey,
                        intentHash,
                    );

                    return { kind: "denied" as const, error };
                }

                throw error;
            }

            const prepared = await this.#prepareInTx(
                tx,
                validatedCaller,
                request,
                parsedKey,
                durableKey,
                intentHash,
            );

            if (prepared.kind === "replayed") {
                const finalPrincipal = this.#verifyFinalTxAuthoritySync(
                    validatedCaller,
                    request,
                    undefined,
                    prepared.targetSubject,
                    true,
                );

                return {
                    kind: "done" as const,
                    status: "replayed" as const,
                    result: cloneReceiptResult(prepared.result as PeerStartReceiptResult),
                    principal: finalPrincipal,
                    effectiveNowMs: prepared.effectiveNowMs,
                };
            }

            if (prepared.kind === "pending") {
                if (prepared.pending.op !== "start") {
                    fail(
                        "STORAGE_DAMAGED",
                        503,
                        "Pending start receipt has an invalid recovery op.",
                    );
                }

                return {
                    kind: "staged" as const,
                    sessionId: prepared.pending.sessionId,
                    isRecovery: true,
                };
            }

            const pending = validateStartStage(
                await handlers.createSession(tx, prepared.txContext),
            );
            const sessionsDoc = await tx.doc(SessionsDoc);
            const deletedDoc = await tx.doc(DeletedDoc);
            const staged = await readTransactionalSessionSubject(
                this.#app,
                tx,
                pending.sessionId,
                sessionsDoc.items,
                deletedDoc.items,
                { allowProvisioning: request.payload.sandbox === true },
            );

            assertPeerSessionAccess(prepared.principal, staged.subject);
            assertOwnPeerOrigin(prepared.principal, staged.subject);

            if (request.payload.sandbox === true) {
                this.#assertCanonicalStartSandboxSync(
                    prepared.principal,
                    pending.sessionId,
                    durableKey,
                    staged.metaCwd,
                    staged.agentCwd,
                    staged.metaPeerSandbox,
                    undefined,
                    undefined,
                    true,
                );
            } else {
                this.#assertCanonicalStartCwdSync(
                    prepared.txContext.resolvedFolderPath!,
                    staged.metaCwd,
                    staged.agentCwd,
                    undefined,
                    request.payload.worktree ? { metaWorktree: staged.metaWorktree } : undefined,
                );
            }

            await this.#finalizeInTx(
                tx,
                request,
                validatedCaller.role,
                parsedKey,
                durableKey,
                intentHash,
                prepared.doc,
                prepared.linkState,
                prepared.effectiveNowMs,
                { kind: "pending", pending },
            );

            this.#verifyFinalTxAuthoritySync(
                validatedCaller,
                request,
                prepared.txContext.resolvedModel,
                staged.subject,
                false,
            );

            return { kind: "staged" as const, sessionId: pending.sessionId, isRecovery: false };
        }, context);

        if (commit1.kind === "denied") {
            throw commit1.error;
        }

        if (commit1.kind === "done") {
            const postPrincipal = this.#verifyPostCommitAuthoritySync(
                validatedCaller,
                request,
                commit1.result.sessionId,
            );

            return {
                status: commit1.status,
                result: commit1.result,
                principal: postPrincipal,
                effectiveNowMs: commit1.effectiveNowMs,
            };
        }

        if (handlers.afterCommit1 !== undefined) {
            await handlers.afterCommit1(commit1.sessionId, commit1.isRecovery);
        }

        const conversation = await this.#app.harness.conversation(
            commit1.sessionId as unknown as ConversationId,
            context,
        );
        const commit2 = await this.#app.harness.commit(
            (tx) =>
                this.#completePendingStartInTx(
                    tx,
                    validatedCaller,
                    request,
                    parsedKey,
                    durableKey,
                    intentHash,
                    conversation,
                    handlers.admitInitialInput,
                    commit1.isRecovery,
                ),
            context,
        );

        if (commit2.kind === "denied") {
            throw commit2.error;
        }

        const postPrincipal = this.#verifyPostCommitAuthoritySync(
            validatedCaller,
            request,
            commit2.result.sessionId,
        );

        return {
            status: commit2.status,
            result: commit2.result,
            principal: postPrincipal,
            effectiveNowMs: commit2.effectiveNowMs,
        };
    }

    /**
     * Read-only pre-flight before running `git worktree add` for a peer worktree start:
     * - Detects any existing receipt (completed, pending, cancelled, or conflicting) so retries and
     *   recoveries NEVER create a duplicate worktree.
     * - Enforces live authority, `allowWorktree`, destination safety, pinned eligible git repo root,
     *   model ceiling, key window, spend cap, and hourly start rate BEFORE touching git.
     */
    async preflightWorktreeStart(
        caller: PeerMutationCaller,
        rawRequest: PeerStartRequest,
    ): Promise<
        | {
              readonly kind: "existing_receipt";
              readonly durableKey: string;
              readonly intentHash: string;
          }
        | {
              readonly kind: "fresh";
              readonly durableKey: string;
              readonly intentHash: string;
              readonly repoRoot: string;
              readonly principal: PeerPrincipal;
              readonly effectiveNowMs: number;
          }
    > {
        const validatedCaller = this.#validateCallerPreTx(caller);
        const validated = validatePeerMutationRequest(rawRequest);

        if (validated.op !== "start" || validated.payload.worktree !== true) {
            fail(
                "INVALID_INPUT",
                400,
                "preflightWorktreeStart only accepts worktree start requests.",
            );
        }

        const request: PeerStartRequest = validated;

        if (request.payload.delegation !== undefined && validatedCaller.role !== "agent") {
            fail(
                "ROLE_FORBIDDEN",
                403,
                "Structured delegation is only permitted for agent requests.",
            );
        }

        const parsedKey = parsePeerOperationKey(request.operationKey);
        const durableKey = derivePeerOperationKey(
            validatedCaller.callerPeerId,
            validatedCaller.linkId,
            parsedKey.token,
        );
        const intentHash = hashPeerMutationIntent(request, validatedCaller.role);
        const principal = this.#verifyLiveAuthoritySync(validatedCaller, "start");
        const doc = await this.#app.harness.snapshot(PeerAdmissionDoc, context);
        const effectiveNowMs = Math.max(
            doc?.monotoneNowMs ?? 0,
            assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
        );
        const existingLinkState =
            doc !== undefined && Object.hasOwn(doc.links, validatedCaller.linkId)
                ? doc.links[validatedCaller.linkId]
                : undefined;
        const existingReceipt =
            existingLinkState === undefined
                ? undefined
                : Object.hasOwn(existingLinkState.receipts, durableKey)
                  ? existingLinkState.receipts[durableKey]
                  : Object.hasOwn(existingLinkState.stopReceipts, durableKey)
                    ? existingLinkState.stopReceipts[durableKey]
                    : undefined;

        if (existingReceipt !== undefined) {
            return { kind: "existing_receipt", durableKey, intentHash };
        }

        this.#assertStartExecutionModeSync(principal, request);

        if (parsedKey.issuedAtMs > effectiveNowMs + this.#futureSkewMs) {
            fail("CLOCK_SKEW", 401, "Operation key timestamp is too far in the future.");
        }

        const minIssuedAtMs = existingLinkState?.minIssuedAtMs ?? 0;

        if (
            isPeerOperationKeyRetired(
                parsedKey.issuedAtMs,
                effectiveNowMs,
                minIssuedAtMs,
                this.#operationKeyWindowMs,
            )
        ) {
            fail(
                "OPERATION_KEY_EXPIRED",
                409,
                "Operation key is retired or outside the allowed server time window.",
            );
        }

        const repoRoot = this.#resolveAllowedWorktreeRepoRootSync(
            principal,
            request.payload.folder!,
        );

        assertPeerModelAllowed(principal.ceiling, request.payload.model, this.#availableModelIds());

        if (principal.ceiling.maxSpendUsd !== null) {
            const spendDoc = await this.#app.harness.snapshot(SpendDoc, context);
            const peerSpentUsd =
                spendDoc === undefined
                    ? 0
                    : this.#app.spend.effectivePersonSpentInTx(spendDoc, principal.id);

            if (!Number.isFinite(peerSpentUsd) || peerSpentUsd < 0) {
                fail("STORAGE_DAMAGED", 503, "Peer spend accounting state is invalid.");
            }

            if (peerSpentUsd >= principal.ceiling.maxSpendUsd) {
                fail("SPEND_LIMIT_EXCEEDED", 409, "Peer link has reached its spend limit.");
            }
        }

        if (existingLinkState !== undefined) {
            const recentStarts = pruneSlidingHour(
                existingLinkState.startTimestampsMs,
                effectiveNowMs,
            );

            if (
                principal.ceiling.maxStartsPerHour !== null &&
                recentStarts.length >= principal.ceiling.maxStartsPerHour
            ) {
                fail("RATE_LIMITED", 429, "Peer link exceeded its hourly session start limit.");
            }

            const capacityPlan = planPeerReceiptCapacity(
                existingLinkState,
                "general",
                parsedKey.issuedAtMs,
                effectiveNowMs,
                this.#operationKeyWindowMs,
                this.#maxReceiptsPerLink,
            );

            if (!capacityPlan.ok) {
                fail("RECEIPT_CAPACITY", 503, capacityPlan.message);
            }
        }

        return {
            kind: "fresh",
            durableKey,
            intentHash,
            repoRoot,
            principal,
            effectiveNowMs,
        };
    }

    /**
     * Read-only pre-flight before provisioning a B-internal Gondolin sandbox for a `sandboxOnly`
     * peer start:
     * - Detects any existing receipt so retries/recoveries NEVER leak a duplicate micro-VM.
     * - Enforces live authority, `ceiling.sandboxOnly === true`, `request.payload.sandbox === true`,
     *   active Gondolin provisioner, model ceiling, key window, spend cap, hourly start rate, and
     *   receipt capacity BEFORE provisioning.
     */
    async preflightSandboxStart(
        caller: PeerMutationCaller,
        rawRequest: PeerStartRequest,
    ): Promise<
        | {
              readonly kind: "existing_receipt";
              readonly durableKey: string;
              readonly intentHash: string;
          }
        | {
              readonly kind: "fresh";
              readonly durableKey: string;
              readonly intentHash: string;
              readonly principal: PeerPrincipal;
              readonly effectiveNowMs: number;
          }
    > {
        const validatedCaller = this.#validateCallerPreTx(caller);
        const validated = validatePeerMutationRequest(rawRequest);

        if (validated.op !== "start" || validated.payload.sandbox !== true) {
            fail(
                "INVALID_INPUT",
                400,
                "preflightSandboxStart only accepts sandbox start requests.",
            );
        }

        const request: PeerStartRequest = validated;

        if (request.payload.delegation !== undefined && validatedCaller.role !== "agent") {
            fail(
                "ROLE_FORBIDDEN",
                403,
                "Structured delegation is only permitted for agent requests.",
            );
        }

        const parsedKey = parsePeerOperationKey(request.operationKey);
        const durableKey = derivePeerOperationKey(
            validatedCaller.callerPeerId,
            validatedCaller.linkId,
            parsedKey.token,
        );
        const intentHash = hashPeerMutationIntent(request, validatedCaller.role);
        const principal = this.#verifyLiveAuthoritySync(validatedCaller, "start");

        this.#assertStartExecutionModeSync(principal, request);

        const doc = await this.#app.harness.snapshot(PeerAdmissionDoc, context);
        const effectiveNowMs = Math.max(
            doc?.monotoneNowMs ?? 0,
            assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
        );
        const existingLinkState =
            doc !== undefined && Object.hasOwn(doc.links, validatedCaller.linkId)
                ? doc.links[validatedCaller.linkId]
                : undefined;
        const existingReceipt =
            existingLinkState === undefined
                ? undefined
                : Object.hasOwn(existingLinkState.receipts, durableKey)
                  ? existingLinkState.receipts[durableKey]
                  : Object.hasOwn(existingLinkState.stopReceipts, durableKey)
                    ? existingLinkState.stopReceipts[durableKey]
                    : undefined;

        if (existingReceipt !== undefined) {
            return { kind: "existing_receipt", durableKey, intentHash };
        }

        this.#assertStartExecutionModeSync(principal, request);

        if (parsedKey.issuedAtMs > effectiveNowMs + this.#futureSkewMs) {
            fail("CLOCK_SKEW", 401, "Operation key timestamp is too far in the future.");
        }

        const minIssuedAtMs = existingLinkState?.minIssuedAtMs ?? 0;

        if (
            isPeerOperationKeyRetired(
                parsedKey.issuedAtMs,
                effectiveNowMs,
                minIssuedAtMs,
                this.#operationKeyWindowMs,
            )
        ) {
            fail(
                "OPERATION_KEY_EXPIRED",
                409,
                "Operation key is retired or outside the allowed server time window.",
            );
        }

        assertPeerModelAllowed(principal.ceiling, request.payload.model, this.#availableModelIds());

        if (principal.ceiling.maxSpendUsd !== null) {
            const spendDoc = await this.#app.harness.snapshot(SpendDoc, context);
            const peerSpentUsd =
                spendDoc === undefined
                    ? 0
                    : this.#app.spend.effectivePersonSpentInTx(spendDoc, principal.id);

            if (!Number.isFinite(peerSpentUsd) || peerSpentUsd < 0) {
                fail("STORAGE_DAMAGED", 503, "Peer spend accounting state is invalid.");
            }

            if (peerSpentUsd >= principal.ceiling.maxSpendUsd) {
                fail("SPEND_LIMIT_EXCEEDED", 409, "Peer link has reached its spend limit.");
            }
        }

        if (existingLinkState !== undefined) {
            const recentStarts = pruneSlidingHour(
                existingLinkState.startTimestampsMs,
                effectiveNowMs,
            );

            if (
                principal.ceiling.maxStartsPerHour !== null &&
                recentStarts.length >= principal.ceiling.maxStartsPerHour
            ) {
                fail("RATE_LIMITED", 429, "Peer link exceeded its hourly session start limit.");
            }

            const capacityPlan = planPeerReceiptCapacity(
                existingLinkState,
                "general",
                parsedKey.issuedAtMs,
                effectiveNowMs,
                this.#operationKeyWindowMs,
                this.#maxReceiptsPerLink,
            );

            if (!capacityPlan.ok) {
                fail("RECEIPT_CAPACITY", 503, capacityPlan.message);
            }
        }

        return {
            kind: "fresh",
            durableKey,
            intentHash,
            principal,
            effectiveNowMs,
        };
    }

    /** Record a B-managed peer worktree BEFORE `git worktree add` so crashes leave zero orphans. */
    async recordStagedWorktree(entry: PeerStagedWorktree): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerAdmissionDoc);

            doc.stagedWorktrees ??= {};
            doc.stagedWorktrees[entry.name] = { ...entry };
        }, context);
    }

    async clearStagedWorktree(name: string): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerAdmissionDoc);

            if (doc.stagedWorktrees !== undefined && Object.hasOwn(doc.stagedWorktrees, name)) {
                delete doc.stagedWorktrees[name];

                if (Object.keys(doc.stagedWorktrees).length === 0) {
                    delete doc.stagedWorktrees;
                }
            }
        }, context);
    }

    async listStagedWorktrees(linkId?: string): Promise<readonly PeerStagedWorktree[]> {
        const snapshot = await this.#app.harness.snapshot(PeerAdmissionDoc, context);

        if (snapshot?.stagedWorktrees === undefined) {
            return Object.freeze([]);
        }

        const out: PeerStagedWorktree[] = [];

        for (const entry of Object.values(snapshot.stagedWorktrees)) {
            if (linkId !== undefined && entry.linkId !== linkId) {
                continue;
            }

            out.push(Object.freeze({ ...entry }));
        }

        return Object.freeze(out);
    }

    /**
     * Transaction-bound target-specific `stop` seam:
     * - Commit 1 verifies live `stop` scope and session fence (bypassing spend, rate, and running-session
     *   limits), snapshots and atomically withdraws/holds applicable existing queued inputs, records `RunFailureDoc.stop`,
     *   and either completes immediately (if idle) or writes a `pending` receipt with the exact captured
     *   `targetRunTaskId` and `targetQueuedIds`.
     * - Phase 2 (only when a run task was captured) rechecks live authority if the task is not already aborted/terminal
     *   and aborts ONLY that exact captured `targetRunTaskId`.
     * - Commit 2 settles the original compact receipt idempotently without touching any later run or later arrivals.
     */
    async admitStop(
        caller: PeerMutationCaller,
        rawRequest: PeerStopRequest,
        handlers: {
            readonly captureAndWithdraw: (
                tx: Tx,
                ctx: PeerAdmissionTxContext,
            ) =>
                | Promise<{
                      readonly targetRunTaskId: number | null;
                      readonly targetQueuedIds: readonly number[];
                      readonly withdrawn: number;
                  }>
                | {
                      readonly targetRunTaskId: number | null;
                      readonly targetQueuedIds: readonly number[];
                      readonly withdrawn: number;
                  };
            readonly abortCapturedTask: (
                targetRunTaskId: number,
                options: { readonly isRecovery: boolean },
            ) => Promise<void>;
        },
    ): Promise<PeerAdmissionOutcome<PeerStopReceiptResult>> {
        const validatedCaller = this.#validateCallerPreTx(caller);
        const validated = validatePeerMutationRequest(rawRequest);

        if (validated.op !== "stop") {
            fail("INVALID_INPUT", 400, "admitStop only accepts 'stop' requests.");
        }

        const request: PeerStopRequest = validated;
        const parsedKey = parsePeerOperationKey(request.operationKey);
        const durableKey = derivePeerOperationKey(
            validatedCaller.callerPeerId,
            validatedCaller.linkId,
            parsedKey.token,
        );
        const intentHash = hashPeerMutationIntent(request, validatedCaller.role);
        const commit1 = await this.#app.harness.commit(async (tx) => {
            try {
                this.#verifyLiveAuthoritySync(validatedCaller, "stop");
            } catch (error) {
                if (
                    error instanceof PeerProtocolError &&
                    (error.code === "INVALID_SIGNATURE" ||
                        error.code === "SCOPE_FORBIDDEN" ||
                        error.code === "ROLE_FORBIDDEN")
                ) {
                    await this.#repairOrRetireDeniedPendingStopInTx(
                        tx,
                        validatedCaller.linkId,
                        durableKey,
                        intentHash,
                    );

                    return { kind: "denied" as const, error };
                }

                throw error;
            }

            const prepared = await this.#prepareInTx(
                tx,
                validatedCaller,
                request,
                parsedKey,
                durableKey,
                intentHash,
            );

            if (prepared.kind === "replayed") {
                const finalPrincipal = this.#verifyFinalTxAuthoritySync(
                    validatedCaller,
                    request,
                    undefined,
                    prepared.targetSubject,
                    true,
                );

                return {
                    kind: "done" as const,
                    status: "replayed" as const,
                    result: cloneReceiptResult(prepared.result as PeerStopReceiptResult),
                    principal: finalPrincipal,
                    effectiveNowMs: prepared.effectiveNowMs,
                };
            }

            if (prepared.kind === "pending") {
                if (
                    prepared.pending.op !== "stop" ||
                    prepared.pending.sessionId !== request.sessionId
                ) {
                    fail(
                        "STORAGE_DAMAGED",
                        503,
                        "Pending stop receipt has an invalid recovery payload.",
                    );
                }

                return {
                    kind: "staged" as const,
                    targetRunTaskId: prepared.pending.targetRunTaskId,
                    isRecovery: true,
                };
            }

            const stage = validateStopStage(
                request.sessionId,
                validatedCaller.callerPeerId,
                await handlers.captureAndWithdraw(tx, prepared.txContext),
                validatedCaller.role,
                request.payload.expectedSubmissionIds,
            );

            if (stage.targetRunTaskId === null) {
                const result: PeerStopReceiptResult = {
                    op: "stop",
                    sessionId: request.sessionId,
                    stopped: false,
                    withdrawn: stage.withdrawn,
                };

                await this.#finalizeInTx(
                    tx,
                    request,
                    validatedCaller.role,
                    parsedKey,
                    durableKey,
                    intentHash,
                    prepared.doc,
                    prepared.linkState,
                    prepared.effectiveNowMs,
                    { kind: "completed", result },
                );

                const finalPrincipal = this.#verifyFinalTxAuthoritySync(
                    validatedCaller,
                    request,
                    undefined,
                    prepared.targetSubject,
                    false,
                );

                return {
                    kind: "done" as const,
                    status: "executed" as const,
                    result: cloneReceiptResult(result),
                    principal: finalPrincipal,
                    effectiveNowMs: prepared.effectiveNowMs,
                };
            }

            await this.#finalizeInTx(
                tx,
                request,
                validatedCaller.role,
                parsedKey,
                durableKey,
                intentHash,
                prepared.doc,
                prepared.linkState,
                prepared.effectiveNowMs,
                { kind: "pending", pending: stage.pending },
            );

            this.#verifyFinalTxAuthoritySync(
                validatedCaller,
                request,
                undefined,
                prepared.targetSubject,
                false,
            );

            return {
                kind: "staged" as const,
                targetRunTaskId: stage.targetRunTaskId,
                isRecovery: false,
            };
        }, context);

        if (commit1.kind === "denied") {
            throw commit1.error;
        }

        if (commit1.kind === "done") {
            const postPrincipal = this.#verifyPostCommitAuthoritySync(
                validatedCaller,
                request,
                commit1.result.sessionId,
            );

            return {
                status: commit1.status,
                result: commit1.result,
                principal: postPrincipal,
                effectiveNowMs: commit1.effectiveNowMs,
            };
        }

        let targetTaskId = commit1.targetRunTaskId;
        let stopped = false;
        const expectedSubmissionIds = request.payload.expectedSubmissionIds;
        const maxSuccessorHops = expectedSubmissionIds === undefined ? 1 : 5;

        for (let hop = 0; hop < maxSuccessorHops && targetTaskId !== null; hop += 1) {
            const taskId = targetTaskId as unknown as TaskId;
            const before = await this.#app.harness.getTask(taskId, context);

            if (before !== undefined && before.state.status !== "terminal") {
                if (!before.abortRequested) {
                    try {
                        const livePrincipal = this.#verifyLiveAuthoritySync(
                            validatedCaller,
                            "stop",
                        );
                        const liveSubject = this.#app.peerSessionSubject(
                            request.sessionId as unknown as ConversationId,
                        );

                        assertPeerIncomingOperationAccess({
                            principal: livePrincipal,
                            role: validatedCaller.role,
                            operation: "stop",
                            subject: liveSubject,
                        });
                    } catch (error) {
                        if (isTerminalPendingFailure(error)) {
                            await this.#app.harness.commit(
                                (tx) =>
                                    this.#repairOrRetireDeniedPendingStopInTx(
                                        tx,
                                        validatedCaller.linkId,
                                        durableKey,
                                        intentHash,
                                    ),
                                context,
                            );
                        }

                        throw error;
                    }
                }

                await handlers.abortCapturedTask(targetTaskId, { isRecovery: commit1.isRecovery });
            }

            const after = await this.#app.harness.getTask(taskId, context);

            if (
                after?.abortRequested === true ||
                (after?.state.status === "terminal" && after.state.outcome.status === "aborted")
            ) {
                stopped = true;
                break;
            }

            if (expectedSubmissionIds === undefined) {
                break;
            }

            // If the captured generation task handed over to a successor round of the EXACT SAME
            // controlled run before abort landed, follow only that verified controlled run (never
            // a replacement or other requester's run).
            const nextTaskId = await this.#app.harness.commit(
                (tx) =>
                    this.#findActiveControlledSuccessorInTx(
                        tx,
                        request.sessionId,
                        validatedCaller.linkId,
                        validatedCaller.callerPeerId,
                        validatedCaller.role,
                        expectedSubmissionIds,
                        targetTaskId!,
                    ),
                context,
            );

            if (nextTaskId === null) {
                break;
            }

            targetTaskId = nextTaskId;
        }

        const commit2 = await this.#app.harness.commit(
            (tx) =>
                this.#completePendingStopInTx(
                    tx,
                    validatedCaller,
                    request,
                    parsedKey,
                    durableKey,
                    intentHash,
                    stopped,
                    commit1.isRecovery,
                ),
            context,
        );

        if (commit2.kind === "denied") {
            throw commit2.error;
        }

        const postPrincipal = this.#verifyPostCommitAuthoritySync(
            validatedCaller,
            request,
            commit2.result.sessionId,
        );

        return {
            status: commit2.status,
            result: commit2.result,
            principal: postPrincipal,
            effectiveNowMs: commit2.effectiveNowMs,
        };
    }

    async #reconcileStoppedSlotInTx(
        tx: Tx,
        linkState: PeerLinkAdmissionState,
        sessionId: number,
    ): Promise<void> {
        const sidStr = String(sessionId);

        if (
            !Object.hasOwn(linkState.activeSlots, sidStr) ||
            hasPendingReceiptForSession(linkState, sessionId)
        ) {
            return;
        }

        const sessionsDoc = await tx.doc(SessionsDoc);

        if (
            !Object.hasOwn(sessionsDoc.items, sidStr) ||
            !(await isConversationLiveInTx(tx, sessionId))
        ) {
            delete linkState.activeSlots[sidStr];
        }
    }

    async #findActiveControlledSuccessorInTx(
        tx: Tx,
        sessionId: number,
        linkId: string,
        callerPeerId: string,
        role: PeerCallerRole,
        expectedSubmissionIds: readonly string[],
        previousTaskId: number,
    ): Promise<number | null> {
        const cid = sessionId as unknown as ConversationId;
        const live = await tx.doc(LiveDoc, cid);

        if (live.run === undefined || Number(live.run.taskId) === previousTaskId) {
            return null;
        }

        const expectedSet = new Set(expectedSubmissionIds);
        const verified = await verifyExclusivePeerRunInTx(tx, this.#app, cid, live.run, {
            expected: {
                linkId,
                principalId: `peer:${linkId}`,
                callerPeerId,
                role,
            },
        });

        if (
            verified === undefined ||
            live.run.inputs.length === 0 ||
            !live.run.inputs.every((subId) => expectedSet.has(String(subId)))
        ) {
            return null;
        }

        return Number(live.run.taskId);
    }

    async #tryRepairPendingStopInTx(
        tx: Tx,
        linkState: PeerLinkAdmissionState,
        receipt: PeerMutationReceipt,
        pending: PeerStopPending,
    ): Promise<PeerStopReceiptResult | undefined> {
        const withdrawn = pending.withdrawn ?? 0;

        if (pending.targetRunTaskId === null) {
            const result: PeerStopReceiptResult = {
                op: "stop",
                sessionId: pending.sessionId,
                stopped: false,
                withdrawn,
            };

            receipt.status = "completed";
            delete receipt.pending;
            receipt.result = result;
            await this.#reconcileStoppedSlotInTx(tx, linkState, pending.sessionId);

            return result;
        }

        const taskRecord = await tx.task(pending.targetRunTaskId as unknown as TaskId);

        if (
            taskRecord !== undefined &&
            taskRecord.state.status !== "terminal" &&
            !taskRecord.abortRequested
        ) {
            return undefined;
        }

        const stopped =
            taskRecord?.abortRequested === true ||
            (taskRecord?.state.status === "terminal" &&
                taskRecord.state.outcome.status === "aborted");

        if (
            !stopped &&
            pending.expectedSubmissionIds !== undefined &&
            pending.callerPeerId !== undefined
        ) {
            const linkId = linkState.principalId.startsWith("peer:")
                ? linkState.principalId.slice("peer:".length)
                : "";
            const successorTaskId =
                linkId === ""
                    ? null
                    : await this.#findActiveControlledSuccessorInTx(
                          tx,
                          pending.sessionId,
                          linkId,
                          pending.callerPeerId,
                          pending.role ?? receipt.role ?? "person",
                          pending.expectedSubmissionIds,
                          pending.targetRunTaskId,
                      );

            if (successorTaskId !== null) {
                pending.targetRunTaskId = successorTaskId;

                return undefined;
            }
        }

        const result: PeerStopReceiptResult = {
            op: "stop",
            sessionId: pending.sessionId,
            stopped,
            withdrawn,
        };

        receipt.status = "completed";
        delete receipt.pending;
        receipt.result = result;
        await this.#reconcileStoppedSlotInTx(tx, linkState, pending.sessionId);

        return result;
    }

    async #completePendingStopInTx(
        tx: Tx,
        caller: ValidatedCaller,
        request: PeerStopRequest,
        parsedKey: ParsedPeerOperationKey,
        durableKey: string,
        intentHash: string,
        observedStopped: boolean,
        isRecovery: boolean,
    ): Promise<
        | {
              readonly kind: "done";
              readonly status: "executed" | "replayed" | "recovered";
              readonly result: PeerStopReceiptResult;
              readonly principal: PeerPrincipal;
              readonly effectiveNowMs: number;
          }
        | { readonly kind: "denied"; readonly error: unknown }
    > {
        const doc = await tx.doc(PeerAdmissionDoc);
        const effectiveNowMs = Math.max(
            doc.monotoneNowMs,
            assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
        );

        doc.monotoneNowMs = effectiveNowMs;

        const linkState = Object.hasOwn(doc.links, caller.linkId)
            ? doc.links[caller.linkId]
            : undefined;
        const receipt =
            linkState !== undefined && Object.hasOwn(linkState.stopReceipts, durableKey)
                ? linkState.stopReceipts[durableKey]
                : undefined;

        if (linkState === undefined || receipt === undefined) {
            fail("STORAGE_DAMAGED", 503, "Pending stop receipt disappeared before completion.");
        }

        if (receipt.intentHash !== intentHash || (receipt.role ?? "person") !== caller.role) {
            fail(
                "OPERATION_KEY_CONFLICT",
                409,
                "Operation key was already used with a different operation, role, target, or payload.",
            );
        }

        if (receipt.status !== "pending") {
            const sessionsDoc = await tx.doc(SessionsDoc);
            const deletedDoc = await tx.doc(DeletedDoc);
            const target = await readTransactionalSessionSubject(
                this.#app,
                tx,
                request.sessionId,
                sessionsDoc.items,
                deletedDoc.items,
            );
            const settled = await this.#validateSettledReplayInTx(
                tx,
                request,
                parsedKey,
                effectiveNowMs,
                receipt,
                this.#verifyLiveAuthoritySync(caller, "stop"),
                target.subject,
            );
            const finalPrincipal = this.#verifyFinalTxAuthoritySync(
                caller,
                request,
                undefined,
                settled.targetSubject,
                true,
            );

            return {
                kind: "done",
                status: "replayed",
                result: cloneReceiptResult(settled.result as PeerStopReceiptResult),
                principal: finalPrincipal,
                effectiveNowMs,
            };
        }

        if (receipt.pending?.op !== "stop") {
            fail("STORAGE_DAMAGED", 503, "Pending stop receipt is missing its recovery payload.");
        }

        const pending: PeerStopPending = receipt.pending;
        const taskRecord =
            pending.targetRunTaskId === null
                ? undefined
                : await tx.task(pending.targetRunTaskId as unknown as TaskId);
        const stopped =
            observedStopped ||
            taskRecord?.abortRequested === true ||
            (taskRecord?.state.status === "terminal" &&
                taskRecord.state.outcome.status === "aborted");
        const result: PeerStopReceiptResult = {
            op: "stop",
            sessionId: request.sessionId,
            stopped,
            withdrawn: pending.withdrawn ?? 0,
        };

        receipt.status = "completed";
        delete receipt.pending;
        receipt.result = result;
        await this.#reconcileStoppedSlotInTx(tx, linkState, pending.sessionId);

        try {
            const sessionsDoc = await tx.doc(SessionsDoc);
            const deletedDoc = await tx.doc(DeletedDoc);
            const target = await readTransactionalSessionSubject(
                this.#app,
                tx,
                request.sessionId,
                sessionsDoc.items,
                deletedDoc.items,
            );
            const finalPrincipal = this.#verifyFinalTxAuthoritySync(
                caller,
                request,
                undefined,
                target.subject,
                true,
            );

            return {
                kind: "done",
                status: isRecovery ? "recovered" : "executed",
                result: cloneReceiptResult(result),
                principal: finalPrincipal,
                effectiveNowMs,
            };
        } catch (error) {
            return { kind: "denied", error };
        }
    }

    async #repairOrRetireDeniedPendingStopInTx(
        tx: Tx,
        linkId: string,
        durableKey: string,
        intentHash: string,
    ): Promise<void> {
        const doc = await tx.doc(PeerAdmissionDoc);
        const linkState = Object.hasOwn(doc.links, linkId) ? doc.links[linkId] : undefined;
        const receipt =
            linkState !== undefined && Object.hasOwn(linkState.stopReceipts, durableKey)
                ? linkState.stopReceipts[durableKey]
                : undefined;

        if (
            linkState === undefined ||
            receipt === undefined ||
            receipt.status !== "pending" ||
            receipt.pending?.op !== "stop" ||
            receipt.intentHash !== intentHash
        ) {
            return;
        }

        if (
            (await this.#tryRepairPendingStopInTx(tx, linkState, receipt, receipt.pending)) !==
            undefined
        ) {
            return;
        }

        receipt.status = "cancelled";
        delete receipt.pending;
    }

    async #tryRepairPendingStartInTx(
        tx: Tx,
        linkState: PeerLinkAdmissionState,
        receipt: PeerMutationReceipt,
        pending: PeerStartPending,
    ): Promise<PeerStartReceiptResult | undefined> {
        const existingSubmission = await tx.submissionByRequest(
            pending.sessionId as unknown as ConversationId,
            pending.initialRequestId,
        );

        if (existingSubmission === undefined) {
            return undefined;
        }

        const sessionsDoc = await tx.doc(SessionsDoc);
        const sessionMeta = sessionsDoc.items[String(pending.sessionId)];
        const branch = sessionMeta?.worktree?.branch;
        const sandboxed = sessionMeta?.peerSandbox !== undefined;
        const repaired: PeerStartReceiptResult = {
            op: "start",
            sessionId: pending.sessionId,
            submissionId: String(existingSubmission.id),
            ...(isSafePeerWorktreeBranch(branch) ? { worktreeBranch: branch } : {}),
            ...(sandboxed && !isSafePeerWorktreeBranch(branch) ? { sandboxed: true } : {}),
        };

        receipt.status = "completed";
        delete receipt.pending;
        receipt.result = repaired;
        await this.#clearPendingStartInputInTx(tx, pending.sessionId);
        await this.#markSlotLiveIfActiveInTx(tx, linkState, pending.sessionId);

        return repaired;
    }

    async #completePendingStartInTx(
        tx: Tx,
        caller: ValidatedCaller,
        request: PeerStartRequest,
        parsedKey: ParsedPeerOperationKey,
        durableKey: string,
        intentHash: string,
        conversation: Conversation | undefined,
        admitInitialInput: (
            tx: Tx,
            ctx: PeerStartCompleteTxContext,
        ) => Promise<PeerStartReceiptResult> | PeerStartReceiptResult,
        isRecovery: boolean,
    ): Promise<
        | {
              readonly kind: "done";
              readonly status: "executed" | "replayed" | "recovered";
              readonly result: PeerStartReceiptResult;
              readonly principal: PeerPrincipal;
              readonly effectiveNowMs: number;
          }
        | { readonly kind: "denied"; readonly error: unknown }
    > {
        const doc = await tx.doc(PeerAdmissionDoc);
        const effectiveNowMs = Math.max(
            doc.monotoneNowMs,
            assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
        );

        doc.monotoneNowMs = effectiveNowMs;

        const linkState = Object.hasOwn(doc.links, caller.linkId)
            ? doc.links[caller.linkId]
            : undefined;
        const receipt =
            linkState !== undefined && Object.hasOwn(linkState.receipts, durableKey)
                ? linkState.receipts[durableKey]
                : undefined;

        if (linkState === undefined || receipt === undefined) {
            fail("STORAGE_DAMAGED", 503, "Pending start receipt disappeared before completion.");
        }

        if (receipt.intentHash !== intentHash || (receipt.role ?? "person") !== caller.role) {
            fail(
                "OPERATION_KEY_CONFLICT",
                409,
                "Operation key was already used with a different operation, role, target, or payload.",
            );
        }

        if (receipt.status !== "pending") {
            const settled = await this.#validateSettledReplayInTx(
                tx,
                request,
                parsedKey,
                effectiveNowMs,
                receipt,
                this.#verifyLiveAuthoritySync(caller, "start"),
                undefined,
            );
            const finalPrincipal = this.#verifyFinalTxAuthoritySync(
                caller,
                request,
                undefined,
                settled.targetSubject,
                true,
            );

            return {
                kind: "done",
                status: "replayed",
                result: cloneReceiptResult(settled.result as PeerStartReceiptResult),
                principal: finalPrincipal,
                effectiveNowMs,
            };
        }

        if (receipt.pending?.op !== "start") {
            fail("STORAGE_DAMAGED", 503, "Pending start receipt is missing its recovery payload.");
        }

        const pending: PeerStartPending = receipt.pending;
        const repaired = await this.#tryRepairPendingStartInTx(tx, linkState, receipt, pending);

        if (repaired !== undefined) {
            try {
                const sessionsDoc = await tx.doc(SessionsDoc);
                const deletedDoc = await tx.doc(DeletedDoc);
                const target = await readTransactionalSessionSubject(
                    this.#app,
                    tx,
                    pending.sessionId,
                    sessionsDoc.items,
                    deletedDoc.items,
                );
                const finalPrincipal = this.#verifyFinalTxAuthoritySync(
                    caller,
                    request,
                    undefined,
                    target.subject,
                    true,
                );

                return {
                    kind: "done",
                    status: isRecovery ? "recovered" : "executed",
                    result: cloneReceiptResult(repaired),
                    principal: finalPrincipal,
                    effectiveNowMs,
                };
            } catch (error) {
                return { kind: "denied", error };
            }
        }

        // Deferred first-input path: recheck ALL live guards JUST before calling admitInitialInput.
        let principal: PeerPrincipal;
        let resolvedFolderPath: string | undefined = undefined;
        let targetSubject: PeerSessionSubject;

        try {
            principal = this.#verifyLiveAuthoritySync(caller, "start");

            if (
                isPeerOperationKeyRetired(
                    receipt.issuedAtMs,
                    effectiveNowMs,
                    linkState.minIssuedAtMs,
                    this.#operationKeyWindowMs,
                )
            ) {
                fail("OPERATION_KEY_EXPIRED", 409, "Pending start operation key has expired.");
            }

            const sessionsDoc = await tx.doc(SessionsDoc);
            const deletedDoc = await tx.doc(DeletedDoc);
            const target = await readTransactionalSessionSubject(
                this.#app,
                tx,
                pending.sessionId,
                sessionsDoc.items,
                deletedDoc.items,
            );

            assertPeerSessionAccess(principal, target.subject);
            assertOwnPeerOrigin(principal, target.subject);

            if (conversation === undefined || Number(conversation.id) !== pending.sessionId) {
                fail(
                    "SESSION_NOT_FOUND",
                    404,
                    "Pending start conversation is no longer available.",
                );
            }

            this.#assertStartExecutionModeSync(principal, request);

            if (request.payload.sandbox !== true) {
                resolvedFolderPath = request.payload.worktree
                    ? this.#resolveAllowedWorktreeRepoRootSync(principal, request.payload.folder!)
                    : this.#resolveAllowedStartFolderSync(principal, request.payload.folder!);
            }

            const startInput = (
                await tx.doc(PeerStartInputDoc, pending.sessionId as unknown as ConversationId)
            ).pending;

            if (startInput !== undefined) {
                const expectedFolderLabel =
                    request.payload.sandbox === true ? "" : request.payload.folder!;

                if (
                    startInput.linkId !== caller.linkId ||
                    !peerIdsEqual(startInput.callerPeerId as PeerId, caller.callerPeerId) ||
                    startInput.durableKey !== durableKey ||
                    startInput.initialRequestId !== pending.initialRequestId ||
                    startInput.folderLabel !== expectedFolderLabel ||
                    startInput.model !== request.payload.model ||
                    (startInput.worktree === true) !== request.payload.worktree ||
                    (startInput.sandbox === true) !== (request.payload.sandbox === true)
                ) {
                    fail(
                        "FOLDER_FORBIDDEN",
                        403,
                        "Pending start work item does not match the recorded start operation.",
                    );
                }
            }

            if (request.payload.sandbox === true) {
                this.#assertCanonicalStartSandboxSync(
                    principal,
                    pending.sessionId,
                    durableKey,
                    target.metaCwd,
                    target.agentCwd,
                    target.metaPeerSandbox,
                    startInput?.canonicalCwd,
                    startInput?.sandboxId,
                    false,
                );
            } else {
                this.#assertCanonicalStartCwdSync(
                    resolvedFolderPath!,
                    target.metaCwd,
                    target.agentCwd,
                    startInput?.canonicalCwd,
                    request.payload.worktree
                        ? {
                              metaWorktree: target.metaWorktree,
                              expectedBranch: startInput?.worktreeBranch,
                              expectedSource: startInput?.worktreeSource,
                          }
                        : undefined,
                );
            }

            assertPeerModelAllowed(
                principal.ceiling,
                request.payload.model,
                this.#availableModelIds(),
            );

            if (
                target.agentModel === undefined ||
                `${target.agentModel.provider}/${target.agentModel.modelId}` !==
                    request.payload.model
            ) {
                fail(
                    "MODEL_FORBIDDEN",
                    403,
                    "Pending start session model no longer matches the allowed start model.",
                );
            }

            await this.#assertPerPeerSpendAllowedInTx(tx, principal);

            if (
                this.#app.spend.heldBack(
                    pending.sessionId as unknown as ConversationId,
                    principal.id,
                ) !== undefined
            ) {
                fail("SPEND_LIMIT_EXCEEDED", 409, "Session has reached its spend limit.");
            }

            targetSubject = target.subject;
        } catch (error) {
            if (isTerminalPendingFailure(error)) {
                await this.#retirePendingStartInTx(tx, linkState, durableKey, receipt);

                return { kind: "denied", error };
            }

            throw error;
        }

        const completeCtx: PeerStartCompleteTxContext = Object.freeze({
            principal,
            role: caller.role,
            effectivePayer: principal.id,
            effectiveNowMs,
            durableKey,
            intentHash,
            ...(resolvedFolderPath === undefined ? {} : { resolvedFolderPath }),
            ...(request.payload.sandbox === true ? { sandboxMode: true } : {}),
            resolvedModel: request.payload.model,
            peerOrigin: createPeerOrigin(caller.linkId),
            sessionId: pending.sessionId,
            initialRequestId: pending.initialRequestId,
            conversation: conversation!,
        });
        const validated = validateCompactReceiptResult(
            request,
            await admitInitialInput(tx, completeCtx),
            pending.sessionId,
        ) as PeerStartReceiptResult;

        receipt.status = "completed";
        delete receipt.pending;
        receipt.result = validated;
        await this.#markSlotLiveIfActiveInTx(tx, linkState, pending.sessionId);

        const finalPrincipal = this.#verifyFinalTxAuthoritySync(
            caller,
            request,
            request.payload.model,
            targetSubject,
            false,
        );

        return {
            kind: "done",
            status: isRecovery ? "recovered" : "executed",
            result: cloneReceiptResult(validated),
            principal: finalPrincipal,
            effectiveNowMs,
        };
    }

    async #repairOrRetireDeniedPendingStartInTx(
        tx: Tx,
        linkId: string,
        durableKey: string,
        intentHash: string,
    ): Promise<void> {
        const doc = await tx.doc(PeerAdmissionDoc);
        const linkState = Object.hasOwn(doc.links, linkId) ? doc.links[linkId] : undefined;
        const receipt =
            linkState !== undefined && Object.hasOwn(linkState.receipts, durableKey)
                ? linkState.receipts[durableKey]
                : undefined;

        if (
            linkState === undefined ||
            receipt === undefined ||
            receipt.status !== "pending" ||
            receipt.pending?.op !== "start" ||
            receipt.intentHash !== intentHash
        ) {
            return;
        }

        if (
            (await this.#tryRepairPendingStartInTx(tx, linkState, receipt, receipt.pending)) !==
            undefined
        ) {
            return;
        }

        await this.#retirePendingStartInTx(tx, linkState, durableKey, receipt);
    }

    async #clearPendingStartInputInTx(tx: Tx, sessionId: number): Promise<void> {
        const sessionsDoc = await tx.doc(SessionsDoc);

        if (!Object.hasOwn(sessionsDoc.items, String(sessionId))) {
            return;
        }

        const inputDoc = await tx.doc(PeerStartInputDoc, sessionId as unknown as ConversationId);

        if (inputDoc.pending !== undefined) {
            delete inputDoc.pending;
        }
    }

    async #retirePendingStartInTx(
        tx: Tx,
        linkState: PeerLinkAdmissionState,
        durableKey: string,
        receipt: PeerMutationReceipt,
    ): Promise<void> {
        const pendingSessionId = receipt.pending?.sessionId;

        receipt.status = "cancelled";
        delete receipt.pending;

        if (pendingSessionId === undefined) {
            return;
        }

        await this.#clearPendingStartInputInTx(tx, pendingSessionId);

        const sidStr = String(pendingSessionId);
        const slot = linkState.activeSlots[sidStr];

        if (
            slot !== undefined &&
            slot.reservationKey === durableKey &&
            !hasPendingReceiptForSession(linkState, pendingSessionId, durableKey)
        ) {
            const sessionsDoc = await tx.doc(SessionsDoc);
            const liveNow = Object.hasOwn(sessionsDoc.items, sidStr)
                ? await isConversationLiveInTx(tx, pendingSessionId)
                : false;

            if (!liveNow) {
                delete linkState.activeSlots[sidStr];
            }
        }
    }

    async #markSlotLiveIfActiveInTx(
        tx: Tx,
        linkState: PeerLinkAdmissionState,
        sessionId: number,
    ): Promise<void> {
        const sidStr = String(sessionId);
        const slot = linkState.activeSlots[sidStr];

        if (slot === undefined) {
            return;
        }

        const sessionsDoc = await tx.doc(SessionsDoc);

        if (
            Object.hasOwn(sessionsDoc.items, sidStr) &&
            (await isConversationLiveInTx(tx, sessionId))
        ) {
            slot.trackLive = true;
        }
    }

    async #validateSettledReplayInTx(
        tx: Tx,
        request: PeerMutationRequest,
        parsedKey: ParsedPeerOperationKey,
        effectiveNowMs: number,
        receipt: PeerMutationReceipt,
        principal: PeerPrincipal,
        targetSubject: PeerSessionSubject | undefined,
    ): Promise<{
        readonly result: PeerMutationReceiptResult;
        readonly targetSubject: PeerSessionSubject | undefined;
    }> {
        if (
            isPeerOperationKeyWindowExpired(
                parsedKey.issuedAtMs,
                effectiveNowMs,
                this.#operationKeyWindowMs,
            )
        ) {
            fail(
                "OPERATION_KEY_EXPIRED",
                409,
                "Operation key has expired and can no longer be replayed.",
            );
        }

        if (receipt.status === "cancelled") {
            fail(
                "OPERATION_CANCELLED",
                409,
                "Operation was cancelled before completion and cannot be retried with the same key.",
            );
        }

        if (receipt.result === undefined) {
            fail(
                "STORAGE_DAMAGED",
                503,
                "Completed peer operation receipt is missing its stored result.",
            );
        }

        if (receipt.result.op === "transfer") {
            fail(
                "OPERATION_KEY_CONFLICT",
                409,
                "Operation key was already used for a session transfer.",
            );
        }

        let replaySubject = targetSubject;

        if (receipt.result.op === "start") {
            const sessionsDoc = await tx.doc(SessionsDoc);
            const deletedDoc = await tx.doc(DeletedDoc);
            const created = await readTransactionalSessionSubject(
                this.#app,
                tx,
                receipt.result.sessionId,
                sessionsDoc.items,
                deletedDoc.items,
            );

            assertPeerSessionAccess(principal, created.subject);
            assertOwnPeerOrigin(principal, created.subject);
            replaySubject = created.subject;
        }

        return { result: receipt.result, targetSubject: replaySubject };
    }

    #enforceReceiptCapacityInTx(
        linkState: PeerLinkAdmissionState,
        op: PeerMutationOp,
        issuedAtMs: number,
        effectiveNowMs: number,
    ): void {
        enforcePeerReceiptCapacityInTx(
            linkState,
            op === "stop" ? "stop" : "general",
            issuedAtMs,
            effectiveNowMs,
            this.#operationKeyWindowMs,
            op === "stop" ? this.#maxStopReceiptsPerLink : this.#maxReceiptsPerLink,
        );
    }

    async #prepareInTx(
        tx: Tx,
        caller: ValidatedCaller,
        request: PeerMutationRequest,
        parsedKey: ParsedPeerOperationKey,
        durableKey: string,
        intentHash: string,
    ): Promise<
        | {
              readonly kind: "replayed";
              readonly result: PeerMutationReceiptResult;
              readonly principal: PeerPrincipal;
              readonly effectiveNowMs: number;
              readonly targetSubject: PeerSessionSubject | undefined;
          }
        | {
              readonly kind: "pending";
              readonly pending: PeerPendingRecovery;
              readonly principal: PeerPrincipal;
              readonly effectiveNowMs: number;
          }
        | {
              readonly kind: "admit";
              readonly doc: PeerAdmissionState;
              readonly linkState: PeerLinkAdmissionState;
              readonly principal: PeerPrincipal;
              readonly effectiveNowMs: number;
              readonly targetSubject: PeerSessionSubject | undefined;
              readonly txContext: PeerAdmissionTxContext;
          }
    > {
        const principal = this.#verifyLiveAuthoritySync(caller, requiredScopeForOp(request.op));
        const sessionsDoc = await tx.doc(SessionsDoc);
        const deletedDoc = await tx.doc(DeletedDoc);
        let targetSubject: PeerSessionSubject | undefined;
        let targetAgentModel: { readonly provider: string; readonly modelId: string } | undefined;

        if (request.op !== "start") {
            const target = await readTransactionalSessionSubject(
                this.#app,
                tx,
                request.sessionId,
                sessionsDoc.items,
                deletedDoc.items,
            );

            assertPeerIncomingOperationAccess({
                principal,
                role: caller.role,
                operation: request.op,
                subject: target.subject,
            });
            targetSubject = target.subject;
            targetAgentModel = target.agentModel;
        }

        const doc = await tx.doc(PeerAdmissionDoc);
        const effectiveNowMs = Math.max(
            doc.monotoneNowMs,
            assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
        );

        if (parsedKey.issuedAtMs > effectiveNowMs + this.#futureSkewMs) {
            fail("CLOCK_SKEW", 401, "Operation key timestamp is too far in the future.");
        }

        const existingLinkState = Object.hasOwn(doc.links, caller.linkId)
            ? doc.links[caller.linkId]
            : undefined;
        const minIssuedAtMs = existingLinkState?.minIssuedAtMs ?? 0;
        const existingReceipt =
            existingLinkState === undefined
                ? undefined
                : Object.hasOwn(existingLinkState.receipts, durableKey)
                  ? existingLinkState.receipts[durableKey]
                  : Object.hasOwn(existingLinkState.stopReceipts, durableKey)
                    ? existingLinkState.stopReceipts[durableKey]
                    : undefined;

        if (existingReceipt !== undefined) {
            if (
                existingReceipt.intentHash !== intentHash ||
                (existingReceipt.role ?? "person") !== caller.role
            ) {
                fail(
                    "OPERATION_KEY_CONFLICT",
                    409,
                    "Operation key was already used with a different operation, role, target, or payload.",
                );
            }

            if (existingReceipt.status === "pending" && existingReceipt.pending !== undefined) {
                return {
                    kind: "pending",
                    pending: existingReceipt.pending,
                    principal,
                    effectiveNowMs,
                };
            }

            const settled = await this.#validateSettledReplayInTx(
                tx,
                request,
                parsedKey,
                effectiveNowMs,
                existingReceipt,
                principal,
                targetSubject,
            );

            return {
                kind: "replayed",
                result: settled.result,
                principal,
                effectiveNowMs,
                targetSubject: settled.targetSubject,
            };
        }

        if (
            isPeerOperationKeyRetired(
                parsedKey.issuedAtMs,
                effectiveNowMs,
                minIssuedAtMs,
                this.#operationKeyWindowMs,
            )
        ) {
            fail(
                "OPERATION_KEY_EXPIRED",
                409,
                "Operation key is retired or outside the allowed server time window.",
            );
        }

        const linkState = ensureLinkState(doc, caller.linkId);

        doc.monotoneNowMs = effectiveNowMs;
        this.#enforceReceiptCapacityInTx(
            linkState,
            request.op,
            parsedKey.issuedAtMs,
            effectiveNowMs,
        );

        let resolvedFolderPath: string | undefined;
        let resolvedModel: string | undefined;
        let peerOrigin: PeerOrigin | undefined;

        if (request.op === "start") {
            this.#assertStartExecutionModeSync(principal, request);

            if (request.payload.sandbox !== true) {
                resolvedFolderPath = request.payload.worktree
                    ? this.#resolveAllowedWorktreeRepoRootSync(principal, request.payload.folder!)
                    : this.#resolveAllowedStartFolderSync(principal, request.payload.folder!);
            }

            assertPeerModelAllowed(
                principal.ceiling,
                request.payload.model,
                this.#availableModelIds(),
            );
            await this.#assertPerPeerSpendAllowedInTx(tx, principal);
            linkState.startTimestampsMs = pruneSlidingHour(
                linkState.startTimestampsMs,
                effectiveNowMs,
            );

            if (
                principal.ceiling.maxStartsPerHour !== null &&
                linkState.startTimestampsMs.length >= principal.ceiling.maxStartsPerHour
            ) {
                fail("RATE_LIMITED", 429, "Peer link exceeded its hourly session start limit.");
            }

            const activeCount = await reconcileLinkActiveSlots(
                tx,
                caller.linkId,
                linkState,
                effectiveNowMs,
                sessionsDoc.items,
                deletedDoc.items,
            );

            if (
                principal.ceiling.maxRunningSessions !== null &&
                activeCount >= principal.ceiling.maxRunningSessions
            ) {
                fail(
                    "RUNNING_SESSION_LIMIT",
                    429,
                    "Peer link has reached its running session cap.",
                );
            }

            resolvedModel = request.payload.model;
            peerOrigin = createPeerOrigin(caller.linkId);
        } else if (request.op === "message") {
            if (targetAgentModel === undefined) {
                fail("MODEL_FORBIDDEN", 403, "Target session has no resolvable allowed model.");
            }

            const modelSpec = `${targetAgentModel.provider}/${targetAgentModel.modelId}`;

            assertPeerModelAllowed(principal.ceiling, modelSpec, this.#availableModelIds());
            await this.#assertPerPeerSpendAllowedInTx(tx, principal);
            linkState.messageTimestampsMs = pruneSlidingHour(
                linkState.messageTimestampsMs,
                effectiveNowMs,
            );

            if (
                principal.ceiling.maxMessagesPerHour !== null &&
                linkState.messageTimestampsMs.length >= principal.ceiling.maxMessagesPerHour
            ) {
                fail("RATE_LIMITED", 429, "Peer link exceeded its hourly message limit.");
            }

            const activeCount = await reconcileLinkActiveSlots(
                tx,
                caller.linkId,
                linkState,
                effectiveNowMs,
                sessionsDoc.items,
                deletedDoc.items,
            );

            if (
                principal.ceiling.maxRunningSessions !== null &&
                !Object.hasOwn(linkState.activeSlots, String(request.sessionId)) &&
                activeCount >= principal.ceiling.maxRunningSessions
            ) {
                fail(
                    "RUNNING_SESSION_LIMIT",
                    429,
                    "Peer link has reached its running session cap.",
                );
            }

            resolvedModel = modelSpec;
        }

        return {
            kind: "admit",
            doc,
            linkState,
            principal,
            effectiveNowMs,
            targetSubject,
            txContext: Object.freeze({
                principal,
                role: caller.role,
                effectivePayer: principal.id,
                effectiveNowMs,
                durableKey,
                intentHash,
                ...(resolvedFolderPath === undefined ? {} : { resolvedFolderPath }),
                ...(resolvedModel === undefined ? {} : { resolvedModel }),
                ...(peerOrigin === undefined ? {} : { peerOrigin }),
            }),
        };
    }

    async #assertPerPeerSpendAllowedInTx(tx: Tx, principal: PeerPrincipal): Promise<void> {
        if (principal.ceiling.maxSpendUsd === null) {
            return;
        }

        const spendDoc = await tx.doc(SpendDoc);
        const durableUsd = Object.hasOwn(spendDoc.people, principal.id)
            ? spendDoc.people[principal.id]!
            : 0;
        const peerSpentUsd = this.#app.spend.effectivePersonSpentInTx(spendDoc, principal.id);

        if (
            !Number.isFinite(durableUsd) ||
            durableUsd < 0 ||
            !Number.isFinite(peerSpentUsd) ||
            peerSpentUsd < 0
        ) {
            fail("STORAGE_DAMAGED", 503, "Peer spend accounting state is invalid.");
        }

        if (peerSpentUsd >= principal.ceiling.maxSpendUsd) {
            fail("SPEND_LIMIT_EXCEEDED", 409, "Peer link has reached its spend limit.");
        }
    }

    async #finalizeInTx(
        tx: Tx,
        request: PeerMutationRequest,
        role: PeerCallerRole,
        parsedKey: ParsedPeerOperationKey,
        durableKey: string,
        intentHash: string,
        doc: PeerAdmissionState,
        linkState: PeerLinkAdmissionState,
        effectiveNowMs: number,
        outcome:
            | { readonly kind: "completed"; readonly result: PeerMutationReceiptResult }
            | { readonly kind: "pending"; readonly pending: PeerPendingRecovery },
    ): Promise<void> {
        doc.monotoneNowMs = Math.max(doc.monotoneNowMs, effectiveNowMs);

        const receipt: PeerMutationReceipt =
            outcome.kind === "completed"
                ? {
                      op: request.op,
                      role,
                      targetSessionId: targetSessionIdOf(request),
                      issuedAtMs: parsedKey.issuedAtMs,
                      acceptedAtMs: effectiveNowMs,
                      intentHash,
                      status: "completed",
                      result: outcome.result,
                  }
                : {
                      op: request.op,
                      role,
                      targetSessionId: targetSessionIdOf(request),
                      issuedAtMs: parsedKey.issuedAtMs,
                      acceptedAtMs: effectiveNowMs,
                      intentHash,
                      status: "pending",
                      pending: outcome.pending,
                  };

        if (request.op === "stop") {
            linkState.stopReceipts[durableKey] = receipt;
        } else {
            linkState.receipts[durableKey] = receipt;
        }

        if (request.op === "start") {
            linkState.startTimestampsMs.push(effectiveNowMs);

            const sessionId =
                outcome.kind === "completed" ? outcome.result.sessionId : outcome.pending.sessionId;
            const sessionsDoc = await tx.doc(SessionsDoc);
            const trackLive = Object.hasOwn(sessionsDoc.items, String(sessionId))
                ? await isConversationLiveInTx(tx, sessionId)
                : false;

            linkState.activeSlots[String(sessionId)] = {
                sessionId,
                reservedAtMs: effectiveNowMs,
                reservationKey: durableKey,
                trackLive,
            };
        } else if (request.op === "message") {
            linkState.messageTimestampsMs.push(effectiveNowMs);

            const sidStr = String(request.sessionId);
            const sessionsDoc = await tx.doc(SessionsDoc);
            const trackLive = Object.hasOwn(sessionsDoc.items, sidStr)
                ? await isConversationLiveInTx(tx, request.sessionId)
                : false;
            const existingSlot = linkState.activeSlots[sidStr];

            linkState.activeSlots[sidStr] = {
                sessionId: request.sessionId,
                reservedAtMs: existingSlot?.reservedAtMs ?? effectiveNowMs,
                reservationKey: durableKey,
                trackLive: (existingSlot?.trackLive ?? false) || trackLive,
            };
        } else if (request.op === "stop" && outcome.kind === "completed") {
            const stopResult = outcome.result as PeerStopReceiptResult;
            const sidStr = String(request.sessionId);

            if (
                stopResult.stopped &&
                Object.hasOwn(linkState.activeSlots, sidStr) &&
                !hasPendingReceiptForSession(linkState, request.sessionId)
            ) {
                const sessionsDoc = await tx.doc(SessionsDoc);

                if (
                    !Object.hasOwn(sessionsDoc.items, sidStr) ||
                    !(await isConversationLiveInTx(tx, request.sessionId))
                ) {
                    delete linkState.activeSlots[sidStr];
                }
            }
        }

        incrementAccounting(linkState.accounting, request.op, effectiveNowMs);
    }

    async releaseObsoleteSlot(
        linkId: string,
        sessionId: number,
        reservationKey: string,
    ): Promise<boolean> {
        if (!isLowerHex32(linkId)) {
            fail("INVALID_INPUT", 400, "Peer link id must be 32 hex chars.");
        }

        const validSessionId = validatePositiveSessionId(sessionId);

        if (!isLowerHex64(reservationKey)) {
            fail("INVALID_INPUT", 400, "Reservation key must be a 64-hex durable operation key.");
        }

        return this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerAdmissionDoc);
            const linkState = Object.hasOwn(doc.links, linkId) ? doc.links[linkId] : undefined;
            const sidStr = String(validSessionId);
            const slot = linkState?.activeSlots[sidStr];

            if (
                linkState === undefined ||
                slot === undefined ||
                slot.reservationKey !== reservationKey ||
                hasPendingReceiptForSession(linkState, validSessionId)
            ) {
                return false;
            }

            const sessionsDoc = await tx.doc(SessionsDoc);

            if (
                Object.hasOwn(sessionsDoc.items, sidStr) &&
                (await isConversationLiveInTx(tx, validSessionId))
            ) {
                slot.trackLive = true;

                return false;
            }

            delete linkState.activeSlots[sidStr];

            return true;
        }, context);
    }

    /** Repair already-committed pending starts and retire unusable ones (never discards active state on disable/fault). */
    async retireUnusablePending(linkId?: string): Promise<{
        readonly repaired: number;
        readonly retired: number;
    }> {
        if (linkId !== undefined && !isLowerHex32(linkId)) {
            fail("INVALID_INPUT", 400, "Peer link id must be 32 hex chars.");
        }

        return this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerAdmissionDoc);
            const sessionsDoc = await tx.doc(SessionsDoc);
            const deletedDoc = await tx.doc(DeletedDoc);
            const effectiveNowMs = Math.max(
                doc.monotoneNowMs,
                assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
            );

            doc.monotoneNowMs = effectiveNowMs;

            const activeService = this.#app.peerService();
            const canCheckLiveLinks = activeService !== undefined && !activeService.storageFaulted;
            const targetEntries =
                linkId === undefined
                    ? Object.entries(doc.links)
                    : Object.hasOwn(doc.links, linkId)
                      ? [[linkId, doc.links[linkId]!] as const]
                      : [];
            let repaired = 0;
            let retired = 0;

            for (const [entryLinkId, linkState] of targetEntries) {
                const liveLink = canCheckLiveLinks
                    ? activeService.getIncomingLink(entryLinkId)
                    : undefined;
                const livePrincipal =
                    liveLink === undefined ? undefined : createPeerPrincipal(liveLink);

                for (const [durableKey, receipt] of Object.entries(linkState.receipts)) {
                    if (receipt.status !== "pending" || receipt.pending?.op !== "start") {
                        continue;
                    }

                    const pending = receipt.pending;

                    if (
                        (await this.#tryRepairPendingStartInTx(tx, linkState, receipt, pending)) !==
                        undefined
                    ) {
                        repaired += 1;
                        continue;
                    }

                    const expired = isPeerOperationKeyRetired(
                        receipt.issuedAtMs,
                        effectiveNowMs,
                        linkState.minIssuedAtMs,
                        this.#operationKeyWindowMs,
                    );
                    const target = await readTransactionalSessionSubject(
                        this.#app,
                        tx,
                        pending.sessionId,
                        sessionsDoc.items,
                        deletedDoc.items,
                    );
                    const targetInvalid =
                        !target.subject.exists ||
                        target.subject.removed ||
                        target.subject.isSubagentOrInternal ||
                        target.subject.isPip ||
                        isForbiddenPeerWorkspace(target.subject, entryLinkId) ||
                        target.subject.peerOrigin?.linkId !== entryLinkId ||
                        target.subject.peerOrigin?.principalId !== linkState.principalId;
                    const pendingRole: PeerCallerRole = receipt.role ?? "person";
                    const revokedOrUnscoped =
                        canCheckLiveLinks &&
                        (livePrincipal === undefined ||
                            !evaluatePeerIncomingOperationAccess({
                                principal: livePrincipal,
                                role: pendingRole,
                                operation: "start",
                                subject: target.subject,
                            }).allowed);

                    if (expired || targetInvalid || revokedOrUnscoped) {
                        await this.#retirePendingStartInTx(tx, linkState, durableKey, receipt);
                        retired += 1;
                    }
                }

                for (const receipt of Object.values(linkState.stopReceipts)) {
                    if (receipt.status !== "pending" || receipt.pending?.op !== "stop") {
                        continue;
                    }

                    const pending = receipt.pending;

                    if (
                        (await this.#tryRepairPendingStopInTx(tx, linkState, receipt, pending)) !==
                        undefined
                    ) {
                        repaired += 1;
                        continue;
                    }

                    const expired = isPeerOperationKeyRetired(
                        receipt.issuedAtMs,
                        effectiveNowMs,
                        linkState.minIssuedAtMs,
                        this.#operationKeyWindowMs,
                    );
                    const target = await readTransactionalSessionSubject(
                        this.#app,
                        tx,
                        pending.sessionId,
                        sessionsDoc.items,
                        deletedDoc.items,
                    );
                    const pendingStopRole: PeerCallerRole =
                        pending.role ?? receipt.role ?? "person";
                    const targetInvalid =
                        !target.subject.exists ||
                        target.subject.removed ||
                        target.subject.isSubagentOrInternal ||
                        target.subject.isPip ||
                        isForbiddenPeerWorkspace(target.subject, entryLinkId) ||
                        (target.subject.peerOrigin !== undefined &&
                            target.subject.peerOrigin.linkId !== entryLinkId) ||
                        (livePrincipal !== undefined &&
                            !evaluatePeerIncomingOperationAccess({
                                principal: livePrincipal,
                                role: pendingStopRole,
                                operation: "stop",
                                subject: target.subject,
                            }).allowed);
                    const revokedOrUnscoped =
                        canCheckLiveLinks &&
                        (livePrincipal === undefined ||
                            !evaluatePeerIncomingOperationAccess({
                                principal: livePrincipal,
                                role: pendingStopRole,
                                operation: "stop",
                                subject: target.subject,
                            }).allowed);

                    if (expired || targetInvalid || revokedOrUnscoped) {
                        receipt.status = "cancelled";
                        delete receipt.pending;
                        retired += 1;
                    }
                }
            }

            return { repaired, retired };
        }, context);
    }

    async pruneExpiredReceipts(): Promise<{
        readonly pruned: number;
        readonly monotoneNowMs: number;
    }> {
        return this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerAdmissionDoc);
            const effectiveNowMs = Math.max(
                doc.monotoneNowMs,
                assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
            );

            doc.monotoneNowMs = effectiveNowMs;

            let pruned = 0;

            for (const linkState of Object.values(doc.links)) {
                pruned += pruneWindowExpiredPeerReceiptsMap(
                    linkState.receipts,
                    effectiveNowMs,
                    this.#operationKeyWindowMs,
                );
                pruned += pruneWindowExpiredPeerReceiptsMap(
                    linkState.stopReceipts,
                    effectiveNowMs,
                    this.#operationKeyWindowMs,
                );
                linkState.startTimestampsMs = pruneSlidingHour(
                    linkState.startTimestampsMs,
                    effectiveNowMs,
                );
                linkState.messageTimestampsMs = pruneSlidingHour(
                    linkState.messageTimestampsMs,
                    effectiveNowMs,
                );
            }

            return { pruned, monotoneNowMs: effectiveNowMs };
        }, context);
    }

    async getLinkAccounting(linkId: string): Promise<PeerLinkAccountingSnapshot> {
        const principalId = peerPrincipalId(linkId);

        return this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerAdmissionDoc);
            const spendDoc = await tx.doc(SpendDoc);
            const sessionsDoc = await tx.doc(SessionsDoc);
            const deletedDoc = await tx.doc(DeletedDoc);
            const effectiveNowMs = Math.max(
                doc.monotoneNowMs,
                assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
            );
            const observedSpendUsd = this.#app.spend.effectivePersonSpentInTx(
                spendDoc,
                principalId,
            );
            const linkState = Object.hasOwn(doc.links, linkId) ? doc.links[linkId] : undefined;

            if (linkState === undefined) {
                const empty = createEmptyLinkState(linkId);

                return Object.freeze({
                    linkId,
                    principalId,
                    monotoneNowMs: effectiveNowMs,
                    observedSpendUsd,
                    activeSessionIds: Object.freeze([]),
                    recentStartsInHour: 0,
                    recentMessagesInHour: 0,
                    receiptsCount: 0,
                    stopReceiptsCount: 0,
                    pendingCount: 0,
                    minIssuedAtMs: 0,
                    accounting: Object.freeze({ ...empty.accounting }),
                });
            }

            await reconcileLinkActiveSlots(
                tx,
                linkId,
                linkState,
                effectiveNowMs,
                sessionsDoc.items,
                deletedDoc.items,
            );

            const receiptsList = Object.values(linkState.receipts);
            const stopReceiptsList = Object.values(linkState.stopReceipts);

            return Object.freeze({
                linkId,
                principalId,
                monotoneNowMs: effectiveNowMs,
                observedSpendUsd,
                activeSessionIds: Object.freeze(
                    Object.values(linkState.activeSlots)
                        .map((slot) => slot.sessionId)
                        .sort((a, b) => a - b),
                ),
                recentStartsInHour: pruneSlidingHour(linkState.startTimestampsMs, effectiveNowMs)
                    .length,
                recentMessagesInHour: pruneSlidingHour(
                    linkState.messageTimestampsMs,
                    effectiveNowMs,
                ).length,
                receiptsCount: receiptsList.length,
                stopReceiptsCount: stopReceiptsList.length,
                pendingCount:
                    receiptsList.filter((item) => item.status === "pending").length +
                    stopReceiptsList.filter((item) => item.status === "pending").length,
                minIssuedAtMs: linkState.minIssuedAtMs,
                accounting: Object.freeze({ ...linkState.accounting }),
            });
        }, context);
    }

    async listPendingReceipts(): Promise<readonly PendingPeerReceiptView[]> {
        const snapshot = await this.#app.harness.snapshot(PeerAdmissionDoc, context);

        if (snapshot === undefined) {
            return Object.freeze([]);
        }

        const out: PendingPeerReceiptView[] = [];

        for (const [linkId, linkState] of Object.entries(snapshot.links)) {
            for (const bucket of [linkState.receipts, linkState.stopReceipts]) {
                for (const [durableKey, receipt] of Object.entries(bucket)) {
                    if (
                        receipt.status === "pending" &&
                        receipt.pending !== undefined &&
                        receipt.op !== "transfer"
                    ) {
                        out.push(
                            Object.freeze({
                                linkId,
                                durableKey,
                                op: receipt.op,
                                targetSessionId: receipt.targetSessionId,
                                issuedAtMs: receipt.issuedAtMs,
                                acceptedAtMs: receipt.acceptedAtMs,
                                pending: Object.freeze({ ...receipt.pending }),
                            }),
                        );
                    }
                }
            }
        }

        return Object.freeze(out);
    }

    /**
     * Recover one pending two-commit `start` receipt from its conversation-scoped `PeerStartInputDoc`
     * work item (without A resupplying the prompt). Repairs already-submitted inputs first, preserves
     * active pending starts while Peers is disabled or storage-faulted, retires terminal denials
     * (clearing the work item and obsolete slot), and admits the original message once under live
     * authority, cwd/canonical-path, model, and spend checks.
     */
    async recoverPendingStart(
        linkId: string,
        durableKey: string,
        conversation: Conversation | undefined,
        options: { readonly repairOrExpireOnly?: boolean } = {},
    ): Promise<"completed" | "repaired" | "cancelled" | "deferred" | "skipped"> {
        if (!isLowerHex32(linkId)) {
            fail("INVALID_INPUT", 400, "Peer link id must be 32 hex chars.");
        }

        if (!isLowerHex64(durableKey)) {
            fail("INVALID_INPUT", 400, "Durable operation key must be 64 hex chars.");
        }

        return this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerAdmissionDoc);
            const effectiveNowMs = Math.max(
                doc.monotoneNowMs,
                assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
            );

            doc.monotoneNowMs = effectiveNowMs;

            const linkState = Object.hasOwn(doc.links, linkId) ? doc.links[linkId] : undefined;
            const receipt =
                linkState !== undefined && Object.hasOwn(linkState.receipts, durableKey)
                    ? linkState.receipts[durableKey]
                    : undefined;

            if (
                linkState === undefined ||
                receipt === undefined ||
                receipt.status !== "pending" ||
                receipt.pending?.op !== "start"
            ) {
                return "skipped";
            }

            const pending: PeerStartPending = receipt.pending;

            if (
                (await this.#tryRepairPendingStartInTx(tx, linkState, receipt, pending)) !==
                undefined
            ) {
                return "repaired";
            }

            const sessionsDoc = await tx.doc(SessionsDoc);
            const deletedDoc = await tx.doc(DeletedDoc);
            const target = await readTransactionalSessionSubject(
                this.#app,
                tx,
                pending.sessionId,
                sessionsDoc.items,
                deletedDoc.items,
            );
            const expired = isPeerOperationKeyRetired(
                receipt.issuedAtMs,
                effectiveNowMs,
                linkState.minIssuedAtMs,
                this.#operationKeyWindowMs,
            );
            const targetInvalid =
                !target.subject.exists ||
                target.subject.removed ||
                target.subject.isSubagentOrInternal ||
                target.subject.isPip ||
                isForbiddenPeerWorkspace(target.subject, linkId) ||
                target.subject.peerOrigin?.linkId !== linkId ||
                target.subject.peerOrigin?.principalId !== linkState.principalId;

            if (expired || targetInvalid) {
                await this.#retirePendingStartInTx(tx, linkState, durableKey, receipt);

                return "cancelled";
            }

            const cid = pending.sessionId as unknown as ConversationId;
            const inputDoc = await tx.doc(PeerStartInputDoc, cid);
            const workItem = inputDoc.pending;
            const activeService =
                options.repairOrExpireOnly === true ? undefined : this.#app.peerService();
            const canCheckLive = activeService !== undefined && !activeService.storageFaulted;

            if (workItem === undefined) {
                if (canCheckLive) {
                    const liveLink = activeService.getIncomingLink(linkId);
                    const livePrincipal =
                        liveLink === undefined ? undefined : createPeerPrincipal(liveLink);
                    const pendingStartRole: PeerCallerRole = receipt.role ?? "person";

                    if (
                        livePrincipal === undefined ||
                        !evaluatePeerIncomingOperationAccess({
                            principal: livePrincipal,
                            role: pendingStartRole,
                            operation: "start",
                            subject: target.subject,
                        }).allowed
                    ) {
                        await this.#retirePendingStartInTx(tx, linkState, durableKey, receipt);

                        return "cancelled";
                    }
                }

                return "deferred";
            }

            if (
                workItem.linkId !== linkId ||
                workItem.durableKey !== durableKey ||
                workItem.initialRequestId !== pending.initialRequestId ||
                typeof workItem.callerPeerId !== "string" ||
                typeof workItem.folderLabel !== "string" ||
                (workItem.sandbox !== true && workItem.folderLabel.length === 0) ||
                (workItem.sandbox === true &&
                    (workItem.folderLabel.length !== 0 ||
                        typeof workItem.sandboxId !== "string" ||
                        workItem.sandboxId.length === 0)) ||
                typeof workItem.canonicalCwd !== "string" ||
                workItem.canonicalCwd.length === 0 ||
                typeof workItem.model !== "string" ||
                workItem.model.length === 0 ||
                typeof workItem.content !== "string" ||
                workItem.content.trim().length === 0
            ) {
                await this.#retirePendingStartInTx(tx, linkState, durableKey, receipt);

                return "cancelled";
            }

            if (!canCheckLive) {
                return "deferred";
            }

            let expectedCallerPeerId: PeerId;
            let verifiedPrincipal: PeerPrincipal | undefined;

            try {
                expectedCallerPeerId = parsePeerId(workItem.callerPeerId, "Caller peer id");

                const liveLink = activeService.getIncomingLink(linkId);

                if (liveLink === undefined) {
                    fail("INVALID_SIGNATURE", 401, "Peer link is no longer active.");
                }

                if (!peerIdsEqual(liveLink.peerId, expectedCallerPeerId)) {
                    fail("PEER_ID_MISMATCH", 401, "Caller peer id does not match the active link.");
                }

                const principal = createPeerPrincipal(liveLink);

                verifiedPrincipal = principal;

                if (!isPeerPrincipalId(principal.id)) {
                    fail("ROLE_FORBIDDEN", 403, "Effective peer payer could not be resolved.");
                }

                const pendingStartRole: PeerCallerRole = workItem.role ?? receipt.role ?? "person";

                assertPeerIncomingOperationAccess({
                    principal,
                    role: pendingStartRole,
                    operation: "start",
                    subject: target.subject,
                });

                if (conversation === undefined || Number(conversation.id) !== pending.sessionId) {
                    fail(
                        "SESSION_NOT_FOUND",
                        404,
                        "Pending start conversation is no longer available.",
                    );
                }

                if (workItem.sandbox === true) {
                    this.#assertCanonicalStartSandboxSync(
                        principal,
                        pending.sessionId,
                        durableKey,
                        target.metaCwd,
                        target.agentCwd,
                        target.metaPeerSandbox,
                        workItem.canonicalCwd,
                        workItem.sandboxId,
                        false,
                    );
                } else {
                    if (principal.ceiling.sandboxOnly === true) {
                        fail(
                            "WORKSPACE_FORBIDDEN",
                            403,
                            "Sandbox-only peer links do not allow host folder or worktree starts.",
                        );
                    }

                    const resolvedFolderPath =
                        workItem.worktree === true
                            ? this.#resolveAllowedWorktreeRepoRootSync(
                                  principal,
                                  workItem.folderLabel,
                              )
                            : this.#resolveAllowedStartFolderSync(principal, workItem.folderLabel);

                    this.#assertCanonicalStartCwdSync(
                        resolvedFolderPath,
                        target.metaCwd,
                        target.agentCwd,
                        workItem.canonicalCwd,
                        workItem.worktree === true
                            ? {
                                  metaWorktree: target.metaWorktree,
                                  expectedBranch: workItem.worktreeBranch,
                                  expectedSource: workItem.worktreeSource,
                              }
                            : undefined,
                    );
                }

                assertPeerModelAllowed(
                    principal.ceiling,
                    workItem.model,
                    this.#availableModelIds(),
                );

                if (
                    target.agentModel === undefined ||
                    `${target.agentModel.provider}/${target.agentModel.modelId}` !== workItem.model
                ) {
                    fail(
                        "MODEL_FORBIDDEN",
                        403,
                        "Pending start session model no longer matches the allowed start model.",
                    );
                }

                await this.#assertPerPeerSpendAllowedInTx(tx, principal);

                if (this.#app.spend.heldBack(cid, principal.id) !== undefined) {
                    fail("SPEND_LIMIT_EXCEEDED", 409, "Session has reached its spend limit.");
                }
            } catch (error) {
                if (isTerminalPendingFailure(error)) {
                    await this.#retirePendingStartInTx(tx, linkState, durableKey, receipt);

                    return "cancelled";
                }

                throw error;
            }

            const live = await tx.doc(LiveDoc, cid);
            const inbox = await tx.doc(InboxDoc, cid);
            const peerQueue = await tx.doc(PeerQueueDoc, cid);
            const courierAlive = await isPeerQueueCourierWorking(tx, peerQueue.courier);
            const pendingStartRole: PeerCallerRole = workItem.role ?? receipt.role ?? "person";
            const submissionId =
                live.run === undefined && inbox.items.length === 0 && peerQueue.items.length === 0
                    ? await conversation!.admit(tx, {
                          type: "input",
                          content: workItem.content,
                          requestId: pending.initialRequestId,
                      })
                    : await enqueuePeerInputInTx(
                          tx,
                          cid,
                          this.#app.peerQueueTask,
                          {
                              requestId: pending.initialRequestId,
                              linkId: verifiedPrincipal!.linkId,
                              principalId: verifiedPrincipal!.id,
                              callerPeerId: verifiedPrincipal!.peerId,
                              role: pendingStartRole,
                              op: "start",
                              mode: "followUp",
                              content: workItem.content,
                              queuedAtMs: effectiveNowMs,
                          },
                          courierAlive,
                          this.#app.peerQueueLimits(),
                      );
            const result: PeerStartReceiptResult = {
                op: "start",
                sessionId: pending.sessionId,
                submissionId: String(submissionId),
                ...(workItem.worktree === true && isSafePeerWorktreeBranch(workItem.worktreeBranch)
                    ? { worktreeBranch: workItem.worktreeBranch }
                    : {}),
                ...(workItem.sandbox === true ? { sandboxed: true } : {}),
            };

            delete inputDoc.pending;
            receipt.status = "completed";
            delete receipt.pending;
            receipt.result = result;
            await this.#markSlotLiveIfActiveInTx(tx, linkState, pending.sessionId);

            // Final synchronous live authority recheck after the last `await` in this transaction.
            const finalService = this.#app.peerService();

            if (finalService === undefined || finalService !== activeService) {
                fail("PEERS_DISABLED", 404, "Peers are disabled.");
            }

            if (finalService.storageFaulted) {
                fail("STORAGE_DAMAGED", 503, "Peer storage is unavailable.");
            }

            const finalLink = finalService.getIncomingLink(linkId);

            if (finalLink === undefined) {
                fail("INVALID_SIGNATURE", 401, "Peer link is no longer active.");
            }

            if (!peerIdsEqual(finalLink.peerId, expectedCallerPeerId)) {
                fail("PEER_ID_MISMATCH", 401, "Caller peer id does not match the active link.");
            }

            const finalPrincipal = createPeerPrincipal(finalLink);

            assertPeerIncomingOperationAccess({
                principal: finalPrincipal,
                role: pendingStartRole,
                operation: "start",
                subject: target.subject,
            });

            if (workItem.sandbox === true) {
                this.#assertCanonicalStartSandboxSync(
                    finalPrincipal,
                    pending.sessionId,
                    durableKey,
                    target.metaCwd,
                    target.agentCwd,
                    target.metaPeerSandbox,
                    workItem.canonicalCwd,
                    workItem.sandboxId,
                    false,
                );
            } else {
                if (finalPrincipal.ceiling.sandboxOnly === true) {
                    fail(
                        "WORKSPACE_FORBIDDEN",
                        403,
                        "Sandbox-only peer links do not allow host folder or worktree starts.",
                    );
                }

                const finalFolder =
                    workItem.worktree === true
                        ? this.#resolveAllowedWorktreeRepoRootSync(
                              finalPrincipal,
                              workItem.folderLabel,
                          )
                        : this.#resolveAllowedStartFolderSync(finalPrincipal, workItem.folderLabel);

                this.#assertCanonicalStartCwdSync(
                    finalFolder,
                    target.metaCwd,
                    target.agentCwd,
                    workItem.canonicalCwd,
                    workItem.worktree === true
                        ? {
                              metaWorktree: target.metaWorktree,
                              expectedBranch: workItem.worktreeBranch,
                              expectedSource: workItem.worktreeSource,
                          }
                        : undefined,
                );
            }

            assertPeerModelAllowed(
                finalPrincipal.ceiling,
                workItem.model,
                this.#availableModelIds(),
            );

            return "completed";
        }, context);
    }

    /**
     * Recover one pending two-phase `stop` receipt without touching any later run or later queued
     * arrivals. Repairs already-terminal or already-abort-marked tasks first, preserves pending
     * stops while Peers is disabled or storage-faulted, cancels expired/revoked/out-of-fence stops
     * without aborting, and otherwise aborts ONLY `targetRunTaskId` and settles the compact receipt.
     */
    async recoverPendingStop(
        linkId: string,
        durableKey: string,
        options: {
            readonly waitForTask?: boolean;
            readonly repairOrExpireOnly?: boolean;
        } = {},
    ): Promise<"completed" | "repaired" | "cancelled" | "deferred" | "skipped"> {
        if (!isLowerHex32(linkId)) {
            fail("INVALID_INPUT", 400, "Peer link id must be 32 hex chars.");
        }

        if (!isLowerHex64(durableKey)) {
            fail("INVALID_INPUT", 400, "Durable operation key must be 64 hex chars.");
        }

        const inspection = await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerAdmissionDoc);
            const effectiveNowMs = Math.max(
                doc.monotoneNowMs,
                assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
            );

            doc.monotoneNowMs = effectiveNowMs;

            const linkState = Object.hasOwn(doc.links, linkId) ? doc.links[linkId] : undefined;
            const receipt =
                linkState !== undefined && Object.hasOwn(linkState.stopReceipts, durableKey)
                    ? linkState.stopReceipts[durableKey]
                    : undefined;

            if (
                linkState === undefined ||
                receipt === undefined ||
                receipt.status !== "pending" ||
                receipt.pending?.op !== "stop"
            ) {
                return { kind: "done" as const, outcome: "skipped" as const };
            }

            const pending: PeerStopPending = receipt.pending;

            if (
                (await this.#tryRepairPendingStopInTx(tx, linkState, receipt, pending)) !==
                undefined
            ) {
                return {
                    kind: "repaired" as const,
                    targetRunTaskId: pending.targetRunTaskId,
                };
            }

            const expired = isPeerOperationKeyRetired(
                receipt.issuedAtMs,
                effectiveNowMs,
                linkState.minIssuedAtMs,
                this.#operationKeyWindowMs,
            );
            const sessionsDoc = await tx.doc(SessionsDoc);
            const deletedDoc = await tx.doc(DeletedDoc);
            const target = await readTransactionalSessionSubject(
                this.#app,
                tx,
                pending.sessionId,
                sessionsDoc.items,
                deletedDoc.items,
            );

            if (
                expired ||
                !target.subject.exists ||
                target.subject.removed ||
                target.subject.isSubagentOrInternal ||
                target.subject.isPip ||
                isForbiddenPeerWorkspace(target.subject, linkId)
            ) {
                receipt.status = "cancelled";
                delete receipt.pending;

                return { kind: "done" as const, outcome: "cancelled" as const };
            }

            if (options.repairOrExpireOnly === true) {
                return { kind: "done" as const, outcome: "deferred" as const };
            }

            const activeService = this.#app.peerService();

            if (activeService === undefined || activeService.storageFaulted) {
                return { kind: "done" as const, outcome: "deferred" as const };
            }

            try {
                const liveLink = activeService.getIncomingLink(linkId);

                if (liveLink === undefined) {
                    fail("INVALID_SIGNATURE", 401, "Peer link is no longer active.");
                }

                if (
                    pending.callerPeerId !== undefined &&
                    !peerIdsEqual(
                        liveLink.peerId,
                        parsePeerId(pending.callerPeerId, "Caller peer id"),
                    )
                ) {
                    fail("PEER_ID_MISMATCH", 401, "Caller peer id does not match the active link.");
                }

                const principal = createPeerPrincipal(liveLink);
                const pendingStopRole: PeerCallerRole = pending.role ?? receipt.role ?? "person";

                assertPeerIncomingOperationAccess({
                    principal,
                    role: pendingStopRole,
                    operation: "stop",
                    subject: target.subject,
                });
            } catch (error) {
                if (isTerminalPendingFailure(error)) {
                    receipt.status = "cancelled";
                    delete receipt.pending;

                    return { kind: "done" as const, outcome: "cancelled" as const };
                }

                throw error;
            }

            return {
                kind: "abort" as const,
                targetRunTaskId: pending.targetRunTaskId!,
                sessionId: pending.sessionId,
                withdrawn: pending.withdrawn ?? 0,
            };
        }, context);

        if (inspection.kind === "done") {
            return inspection.outcome;
        }

        if (inspection.kind === "repaired") {
            if (options.waitForTask === true && inspection.targetRunTaskId !== null) {
                const taskId = inspection.targetRunTaskId as unknown as TaskId;
                const rec = await this.#app.harness.getTask(taskId, context);

                if (rec !== undefined && rec.state.status !== "terminal") {
                    await this.#app.harness.waitForTask(taskId, context);
                }
            }

            return "repaired";
        }

        const taskId = inspection.targetRunTaskId as unknown as TaskId;

        await this.#app.harness.abortTask(taskId, context);

        if (options.waitForTask === true) {
            await this.#app.harness.waitForTask(taskId, context);
        }

        const after = await this.#app.harness.getTask(taskId, context);
        const observedStopped =
            after?.abortRequested === true ||
            (after?.state.status === "terminal" && after.state.outcome.status === "aborted");

        return this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(PeerAdmissionDoc);
            const linkState = Object.hasOwn(doc.links, linkId) ? doc.links[linkId] : undefined;
            const receipt =
                linkState !== undefined && Object.hasOwn(linkState.stopReceipts, durableKey)
                    ? linkState.stopReceipts[durableKey]
                    : undefined;

            if (
                linkState === undefined ||
                receipt === undefined ||
                receipt.status !== "pending" ||
                receipt.pending?.op !== "stop"
            ) {
                return "skipped" as const;
            }

            const result: PeerStopReceiptResult = {
                op: "stop",
                sessionId: inspection.sessionId,
                stopped: observedStopped,
                withdrawn: receipt.pending.withdrawn ?? inspection.withdrawn,
            };

            receipt.status = "completed";
            delete receipt.pending;
            receipt.result = result;
            await this.#reconcileStoppedSlotInTx(tx, linkState, inspection.sessionId);

            return "completed" as const;
        }, context);
    }
}
