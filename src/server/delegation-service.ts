/**
 * Durable delegation provenance service (Step 1B): atomic `[ref: mN]` stamping at admission,
 * queue/hold/interrupt ref lifecycle rebinding, submission-driven watermark & entry-id tracking,
 * fork-safe entry resolution, and `host.delegation` operations over `RequestRefsDoc` and
 * `DelegationDoc`.
 */
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { relative, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
    type Conversation,
    type ConversationId,
    type ConversationRecord,
    type Cursor,
    type EntryId,
    type EntryRecord,
    InboxDoc,
    type InputEntry,
    type InputSubmissionDraft,
    LiveDoc,
    type Storage,
    type SubmissionId,
    type SubmissionRecord,
    type Tx,
    type UserInput,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import {
    allocateRequestRef,
    attachRefEntryId,
    bindHandoffWorker,
    confirmPlanRelay,
    decidePlan,
    decidePlanFromRelay,
    DelegationError,
    type DelegationPlan,
    type DelegationRole,
    type DelegationState,
    expireStalePlans,
    finalizeFollowUpForDestination,
    finalizeHandoffForDestination,
    finalizeHelperForDestination,
    type FollowUpRequest,
    type FollowUpResult,
    type HandoffRecord,
    type HandoffRequest,
    type HandoffResult,
    type HandoffTarget,
    type HelperRequest,
    type HelperResult,
    type InheritedProvenance,
    markAssistantTurnEnded,
    markHandoffRunning,
    markHandoffSettled,
    markRequestRefRequeuing,
    mergeInherited,
    parseAppPlanDecision,
    PENDING_WORKER_PREFIX,
    PLAN_TTL_MS,
    type PlanSlotInput,
    type PlanStatus,
    prepareFollowUp,
    prepareHandoff,
    prepareHelper,
    preparePlannedHandoff,
    preparePlanForRelay,
    proposePlan,
    rawEntryText,
    rebindRequestRef,
    redactDelegationCard,
    redactInheritedProvenance,
    redactResolvedMessages,
    type RelayPlanDecisionInput,
    type RelayPlanDecisionOutcome,
    type RelayPlanPayload,
    releaseFailedHandoff,
    removeRequestRefByRef,
    removeUnsettledRefBySubmission,
    renderPlanFull,
    type RequestedSlotConfig,
    type RequestRefSource,
    type ResolvedMessage,
    resolvePlanMessages,
    rollbackFollowUpWake,
    type SlotStatus,
    stampWebMessageRef,
    supersedePendingPlans,
    toCardRequests,
} from "./delegation.ts";
import {
    BackgroundDoc,
    type BackgroundTask,
    DelegationDoc,
    PeerWorkerProxiesDoc,
    RequestRefsDoc,
    type RequestChannel,
    type RequestRef,
    type RequestRefsState,
} from "./docs.ts";
import {
    attachDelegationCard,
    attachInputStamp,
    type DelegationCardData,
    type DelegationCardRequest,
    type InputStamp,
    readInputStamp,
} from "./entry-format.ts";
import { describe, HttpError } from "./errors.ts";
import { isThinkingLevel } from "./models.ts";
import { evaluateAgentPeerSourceAuthority } from "./peers/agent-authority.ts";
import {
    assertAgentSourceEligibleBeforeLookup,
    isPeerWorkerAddress,
    resolveOutgoingPeerMachine,
} from "./peers/agent-read.ts";
import {
    resolveStartFolderLabel,
    resolveStartModelSpec,
    settledStatusForPeerProxy,
} from "./peers/agent-sessions.ts";
import { PeerProtocolError } from "./peers/limits.ts";

const context = BACKGROUND_CONTEXT;

export type AdmittableConversation = Pick<Conversation, "id" | "admit">;

/** Authoritative stamping plan computed at message preparation time and applied inside the admitting `tx`. */
export type StampPlan =
    | {
          readonly kind: "unstamped";
          readonly serverFromPrefixLength: number;
      }
    | {
          readonly kind: "web";
          /** Person currently performing the submit/retry (defaults to `by` when omitted). */
          readonly actorBy?: string;
          readonly by: string;
          readonly name: string;
          readonly role: DelegationRole;
          readonly serverFromPrefixLength: number;
          readonly textLength: number;
          readonly attachmentCount: number;
          readonly authoredAt?: number;
          readonly cut?: true;
          readonly expanded?: true;
          readonly redacted?: true;
          readonly trimmed?: true;
          readonly normalized?: true;
          readonly omittedContext?: true;
      }
    | {
          readonly kind: "relay";
          /** Person currently performing the retry (undefined for direct relay delivery, which requires live owner). */
          readonly actorBy?: string;
          readonly by: string;
          readonly name: string;
          readonly role?: DelegationRole;
          readonly connector: string;
          readonly serverFromPrefixLength: number;
          readonly beforeRef: string;
          readonly afterRefBeforeBody: string;
          readonly body: string;
          readonly afterBody: string;
          readonly attachmentCount: number;
          readonly authoredAt?: number;
          readonly cut?: true;
          readonly redacted?: true;
          readonly trimmed?: true;
          readonly normalized?: true;
      }
    | {
          readonly kind: "standing";
          /** Person currently performing the retry (undefined for automated schedule/webhook/watch firing). */
          readonly actorBy?: string;
          readonly channel: Extract<RequestChannel, "schedule" | "watch" | "webhook">;
          readonly by: string;
          readonly name: string;
          readonly role: DelegationRole;
          readonly serverFromPrefixLength: number;
          readonly beforeRef: string;
          readonly afterRefBeforeBody: string;
          readonly body: string;
          readonly afterBody: string;
          readonly authoredAt?: number;
          readonly redacted?: true;
          readonly trimmed?: true;
      };

export type RoomDelegationPlanView = {
    id: string;
    status: DelegationPlan["status"];
    summary: string;
    planHash: string;
    ownerOnly?: true;
    duplicateWarning?: string;
    proposedAt: number;
    expiresAt: number;
    decidedAt?: number;
    decidedByName?: string;
    decidedVia?: "web" | "relay";
    canApprove: boolean;
    canCancel: boolean;
    requestsUnavailable?: true;
    requests: DelegationCardRequest[];
    slots: {
        slot: string;
        target: HandoffTarget;
        title: string;
        request?: string[];
        notes?: string;
        dependsOn?: string[];
        on?: string;
        model?: string;
        thinking?: string;
        folder?: string;
        worktree?: boolean;
        status: DelegationPlan["slots"][number]["status"];
        retries?: number;
    }[];
    relay?: {
        connector: string;
        deliveryMode: "inline" | "attachment" | "web_only";
        deliveredFull: boolean;
    };
};

export type AdmitResult = {
    submissionId: SubmissionId;
    existed: boolean;
    ref?: string;
    entryId?: number;
    idlePlaced: boolean;
};

export type RecoveredRefChanges = {
    placed: Map<number, number>;
    aborted: Set<number>;
    answeredThrough?: number;
};

/** Internal sentinel thrown inside an atomic typed-decision tx when the candidate plan changed concurrently. */
export class TypedDecisionFallbackError extends Error {
    readonly expired: boolean;

    constructor(expired: boolean) {
        super("Typed delegation plan decision fell back to normal message admission.");
        this.name = "TypedDecisionFallbackError";
        this.expired = expired;
    }
}

class RelayDecisionFallbackError extends Error {
    readonly outcome: RelayPlanDecisionOutcome;

    constructor(outcome: RelayPlanDecisionOutcome) {
        super("Relay delegation plan decision fell back.");
        this.name = "RelayDecisionFallbackError";
        this.outcome = outcome;
    }
}

function replacePrimaryText(content: UserInput, nextText: string): UserInput {
    if (typeof content === "string") {
        return nextText;
    }

    const parts = content as readonly (TextContent | ImageContent)[];

    if (parts.length === 0 || parts[0]?.type !== "text") {
        return content;
    }

    return [{ ...parts[0], text: nextText }, ...parts.slice(1)] as UserInput;
}

function primaryTextOf(content: UserInput): string {
    if (typeof content === "string") {
        return content;
    }

    const first = (content as readonly (TextContent | ImageContent)[])[0];

    return first?.type === "text" ? first.text : "";
}

/**
 * Fork-aware visible entry lookup executed inside an active read phase of a Pi Durable `Tx`.
 * Mirrors `Transcripts.visibleEntry` without opening a nested transaction (which would deadlock).
 */
async function visibleEntryInTx(
    tx: Tx,
    id: ConversationId,
    entryId: number,
): Promise<EntryRecord | undefined> {
    if (!Number.isInteger(entryId)) {
        return undefined;
    }

    const entry = await tx.entry(entryId as unknown as EntryId);

    if (entry === undefined) {
        return undefined;
    }

    let conversation = id;
    let through = Number.POSITIVE_INFINITY;
    const seen = new Set<ConversationId>();

    while (!seen.has(conversation)) {
        seen.add(conversation);

        if (entry.conversationId === conversation) {
            return entryId <= through ? entry : undefined;
        }

        const parent: ConversationRecord["parent"] = (await tx.conversation(conversation))?.parent;

        if (parent === undefined || !Number.isSafeInteger(parent.at) || Number(parent.at) <= 0) {
            return undefined;
        }

        through = Math.min(through, parent.at as unknown as number);
        conversation = parent.conversationId;
    }

    return undefined;
}

/** Reconciles unsettled/unanswered refs and loads visible entry texts strictly before any write. */
async function prepareStateInTx(
    tx: Tx,
    id: ConversationId,
    refsDoc: RequestRefsState,
    extraEntryIds: readonly number[] = [],
): Promise<{
    visibleRefs: Set<string>;
    entryTexts: Map<number, string>;
}> {
    const subLookups: {
        submissionId: number;
        entryId?: number;
        requeuing?: true;
        record: SubmissionRecord | undefined;
    }[] = [];

    for (const item of refsDoc.items) {
        const needsCheck =
            item.entryId === undefined ||
            refsDoc.lastAnsweredEntryId === undefined ||
            item.entryId > refsDoc.lastAnsweredEntryId;

        if (!needsCheck) {
            continue;
        }

        const record = await tx.submission(item.submissionId as unknown as SubmissionId);

        subLookups.push({
            submissionId: item.submissionId,
            entryId: item.entryId,
            requeuing: item.requeuing,
            record,
        });
    }

    for (const dropped of refsDoc.droppedActive ?? []) {
        const needsCheck =
            dropped.entryId === undefined ||
            refsDoc.lastAnsweredEntryId === undefined ||
            dropped.entryId > refsDoc.lastAnsweredEntryId;

        if (!needsCheck) {
            continue;
        }

        const record = await tx.submission(dropped.submissionId as unknown as SubmissionId);

        subLookups.push({
            submissionId: dropped.submissionId,
            entryId: dropped.entryId,
            record,
        });
    }

    const placed = new Map<number, number>();
    const aborted = new Set<number>();
    let answeredThrough: number | undefined;

    for (const { submissionId, entryId, requeuing, record } of subLookups) {
        if (record === undefined) {
            continue;
        }

        if (record.entry !== undefined && entryId === undefined) {
            placed.set(submissionId, Number(record.entry));
        }

        if (record.type === "input" && record.status === "done") {
            const entry = Number(record.entry);

            if (answeredThrough === undefined || entry > answeredThrough) {
                answeredThrough = entry;
            }
        } else if (
            record.status === "unanswered" &&
            record.entry === undefined &&
            requeuing !== true
        ) {
            aborted.add(submissionId);
        }
    }

    const entryIds = new Set<number>(extraEntryIds);

    for (const item of refsDoc.items) {
        if (aborted.has(item.submissionId)) {
            continue;
        }

        const resolvedEntryId = item.entryId ?? placed.get(item.submissionId);

        if (resolvedEntryId !== undefined) {
            entryIds.add(resolvedEntryId);
        }
    }

    const entryTexts = new Map<number, string>();

    for (const entryId of entryIds) {
        const entry = await visibleEntryInTx(tx, id, entryId);
        const text = rawEntryText(entry);

        if (text !== undefined) {
            entryTexts.set(entryId, text);
        }
    }

    // All table reads finished; apply reconciled doc updates now.
    for (const [submissionId, entryId] of placed) {
        attachRefEntryId(refsDoc, submissionId, entryId);
    }

    for (const submissionId of aborted) {
        removeUnsettledRefBySubmission(refsDoc, submissionId);
    }

    if (answeredThrough !== undefined) {
        markAssistantTurnEnded(refsDoc, { answeredThroughEntryId: answeredThrough });
    }

    const visibleRefs = new Set<string>();

    for (const item of refsDoc.items) {
        if (item.entryId !== undefined && entryTexts.has(item.entryId)) {
            visibleRefs.add(item.ref);
        }
    }

    return { visibleRefs, entryTexts };
}

export class Delegation {
    readonly #app: PocketApp;
    readonly #pending = new Map<ConversationId, SubmissionRecord[]>();
    readonly #flushing = new Set<ConversationId>();
    readonly #workerLeads = new Map<string, Set<ConversationId>>();
    readonly #settledChecks = new Set<ConversationId>();
    readonly #directSettled = new Map<string, "finished" | "failed" | "stopped">();
    #directSettledScheduled = false;
    #confirmNotes: boolean | undefined;
    #antigravityClassifier:
        ((item: BackgroundTask, tail: string) => "finished" | "failed" | "stopped") | undefined;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** Registers the Antigravity output classifier used to settle ended runs accurately. */
    registerAntigravityOutcome(
        classify: (item: BackgroundTask, tail: string) => "finished" | "failed" | "stopped",
    ): () => void {
        this.#antigravityClassifier = classify;

        return () => {
            if (this.#antigravityClassifier === classify) {
                this.#antigravityClassifier = undefined;
            }
        };
    }

    /** Reconciles any running Antigravity handoffs in `leadId` against persisted `BackgroundDoc` state. */
    async reconcileAntigravityHandoffs(leadId: ConversationId): Promise<void> {
        const doc = await this.#app.harness.snapshot(DelegationDoc, leadId, context);
        const runningAgy = Object.values(doc?.handoffs ?? {}).filter(
            (record) =>
                record.target === "antigravity" &&
                record.status === "running" &&
                !record.workerId.startsWith(PENDING_WORKER_PREFIX),
        );

        if (runningAgy.length === 0) {
            return;
        }

        const bgDoc = await this.#app.harness.snapshot(BackgroundDoc, leadId, context);
        const settled: { workerId: string; status: "finished" | "failed" | "stopped" }[] = [];

        for (const record of runningAgy) {
            const item = bgDoc?.items?.[record.workerId];

            if (item === undefined) {
                settled.push({ workerId: record.workerId, status: "stopped" });
                continue;
            }

            if (item.status === "running" || item.status === "starting") {
                continue;
            }

            let status: "finished" | "failed" | "stopped";

            if (item.status === "stopped") {
                status = "stopped";
            } else if (item.status === "lost" || item.code !== 0) {
                status = "failed";
            } else if (this.#antigravityClassifier !== undefined) {
                const tail =
                    (await this.#app.background.output(leadId, record.workerId, { chars: 200_000 }))
                        ?.text ?? "";

                status = this.#antigravityClassifier(item, tail);
            } else {
                // Fail closed when no Antigravity output classifier is registered: never infer success from exit 0 alone.
                status = "failed";
            }

            settled.push({ workerId: record.workerId, status });
        }

        if (settled.length === 0) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            const fresh = await tx.doc(DelegationDoc, leadId);
            const now = this.#app.now();

            for (const item of settled) {
                markHandoffSettled(fresh, item.workerId, item.status, now);
            }
        }, context);
    }

    /** Reconciles any running remote peer (`peerw:`) handoffs in `leadId` against persisted `PeerWorkerProxiesDoc` state. */
    async reconcilePeerWorkerHandoffs(leadId: ConversationId): Promise<void> {
        const doc = await this.#app.harness.snapshot(DelegationDoc, leadId, context);
        const runningPeer = Object.values(doc?.handoffs ?? {}).filter(
            (record) =>
                record.status === "running" &&
                isPeerWorkerAddress(record.workerId) &&
                !record.workerId.startsWith(PENDING_WORKER_PREFIX),
        );

        if (runningPeer.length === 0) {
            return;
        }

        const proxiesDoc = await this.#app.harness.snapshot(PeerWorkerProxiesDoc, leadId, context);
        const settled: { workerId: string; status: "finished" | "failed" | "stopped" }[] = [];

        for (const record of runningPeer) {
            const proxy = proxiesDoc?.items?.[record.workerId];

            if (proxy === undefined) {
                settled.push({ workerId: record.workerId, status: "stopped" });
                continue;
            }

            if (
                proxy.controlledRunActive === true ||
                (proxy.controlledSubmissionIds?.length ?? 0) > 0
            ) {
                continue;
            }

            settled.push({
                workerId: record.workerId,
                status: settledStatusForPeerProxy(proxy),
            });
        }

        if (settled.length === 0) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            const fresh = await tx.doc(DelegationDoc, leadId);
            const now = this.#app.now();

            for (const item of settled) {
                markHandoffSettled(fresh, item.workerId, item.status, now);
            }
        }, context);
    }

    /** Atomically settles a tracked remote peer (`peerw:`) handoff inside an existing transaction. */
    async markPeerWorkerSettledInTx(
        tx: Tx,
        leadId: ConversationId,
        proxyAddress: string,
        status: "finished" | "failed" | "stopped",
    ): Promise<void> {
        const doc = await tx.doc(DelegationDoc, leadId);

        if (doc.handoffs?.[proxyAddress] === undefined) {
            return;
        }

        markHandoffSettled(doc, proxyAddress, status, this.#app.now());
    }

    /** Updates the Step 2 strict confirmation setting owned by `extensions/delegation.ts` (Policy C8). */
    setConfirmNotes(enabled: boolean): void {
        this.#confirmNotes = enabled;
    }

    /** Whether strict confirmation ("Confirm every handoff that has notes") is currently enabled. */
    confirmNotesEnabled(): boolean {
        if (this.#confirmNotes !== undefined) {
            return this.#confirmNotes;
        }

        return this.#app.config.extensionSettings("delegation")?.confirmNotes === true;
    }

    /** Tracks the reverse mapping from a concrete `workerId` back to its lead conversation(s). */
    trackWorker(leadId: ConversationId, workerId: string): void {
        let leads = this.#workerLeads.get(workerId);

        if (leads === undefined) {
            leads = new Set();
            this.#workerLeads.set(workerId, leads);
        }

        leads.add(leadId);
    }

    /** Restores worker-to-lead indices on startup from recovered `DelegationDoc` snapshots. */
    seedRecovery(leadId: ConversationId, doc: DelegationState | undefined): void {
        if (doc?.handoffs === undefined) {
            return;
        }

        for (const record of Object.values(doc.handoffs)) {
            if (record.target !== "antigravity") {
                this.trackWorker(leadId, record.workerId);
            }
        }
    }

    /**
     * Atomically stamps `[ref: mN]` (when authoritative) + `InputStamp`, admits `draft`, and
     * records the `RequestRef` in `RequestRefsDoc` inside the caller's single Pi Durable `tx`.
     * All table reads run before `conversation.admit`; only `tx.doc` reads/writes run after.
     */
    async admitInTx(
        tx: Tx,
        conversation: AdmittableConversation,
        draft: InputSubmissionDraft & { requestId: string },
        plan: StampPlan,
        hooks?: {
            beforeAdmit?: (tx: Tx) => Promise<void> | void;
            onExisting?: (tx: Tx, existing: SubmissionRecord) => Promise<void> | void;
            afterAdmit?: () => void;
            delegationCard?: DelegationCardData;
            inheritedAdditions?: readonly ResolvedMessage[];
        },
    ): Promise<AdmitResult> {
        const id = conversation.id;
        const existing = await tx.submissionByRequest(id, draft.requestId);

        if (existing !== undefined) {
            await hooks?.onExisting?.(tx, existing);

            const submissionId = await conversation.admit(tx, draft);

            return {
                submissionId,
                existed: true,
                ...(existing.entry === undefined ? {} : { entryId: Number(existing.entry) }),
                idlePlaced: false,
            };
        }

        await hooks?.beforeAdmit?.(tx);

        const liveBefore = await tx.doc(LiveDoc, id);
        const inboxBefore = await tx.doc(InboxDoc, id);
        const idleEmpty = liveBefore.run === undefined && inboxBefore.items.length === 0;

        let stampedDraft: InputSubmissionDraft & { requestId: string } = draft;
        let refsDoc: RequestRefsState | undefined;
        let allocatedRef: string | undefined;
        let pendingRef: Omit<RequestRef, "ref" | "submissionId" | "entryId"> | undefined;

        if (plan.kind === "unstamped") {
            if (plan.serverFromPrefixLength > 0) {
                const stamp: InputStamp = {
                    fromLen: plan.serverFromPrefixLength,
                    refLen: 0,
                };

                stampedDraft = {
                    ...draft,
                    entry: attachInputStamp(draft.entry, stamp) as InputEntry,
                };
            }
        } else if (plan.kind === "web") {
            const actorId = plan.actorBy ?? plan.by;
            const liveActor = this.#app.steeringUser(id, actorId);

            if (
                liveActor === undefined ||
                (liveActor.role !== "owner" && liveActor.role !== "guest")
            ) {
                throw new HttpError(403, "This person can no longer steer this session.");
            }

            const liveAuthor = this.#app.config.userById(plan.by);
            const authorRole: DelegationRole =
                plan.role === "owner" && liveAuthor?.role !== "owner" ? "guest" : plan.role;
            const authorName = plan.actorBy === undefined ? liveActor.name : plan.name;

            refsDoc = await tx.doc(RequestRefsDoc, id);
            allocatedRef = `m${String(refsDoc.next)}`;

            const stamped = stampWebMessageRef(
                primaryTextOf(draft.content),
                allocatedRef,
                plan.serverFromPrefixLength,
            );
            const refTagLen = `[ref: ${allocatedRef}] `.length;
            const stamp: InputStamp = {
                fromLen: plan.serverFromPrefixLength,
                ref: allocatedRef,
                refLen: refTagLen,
            };

            stampedDraft = {
                ...draft,
                content: replacePrimaryText(draft.content, stamped.text),
                entry: attachInputStamp(draft.entry, stamp) as InputEntry,
            };
            pendingRef = {
                by: plan.by,
                name: authorName,
                role: authorRole,
                channel: "web",
                at: plan.authoredAt ?? this.#app.now(),
                textStart: stamped.prefixEnd,
                textEnd: stamped.prefixEnd + plan.textLength,
                attachmentCount: plan.attachmentCount,
                ...(plan.cut === true ? { cut: true } : {}),
                ...(plan.expanded === true ? { expanded: true } : {}),
                ...(plan.redacted === true ? { redacted: true } : {}),
                ...(plan.trimmed === true ? { trimmed: true } : {}),
                ...(plan.normalized === true ? { normalized: true } : {}),
                ...(plan.omittedContext === true ? { omittedContext: true } : {}),
            };
        } else if (plan.kind === "standing") {
            if (plan.actorBy !== undefined) {
                const liveActor = this.#app.steeringUser(id, plan.actorBy);

                if (
                    liveActor === undefined ||
                    (liveActor.role !== "owner" && liveActor.role !== "guest")
                ) {
                    throw new HttpError(403, "This person can no longer steer this session.");
                }
            }

            const liveAuthor = this.#app.config.userById(plan.by);
            const authorRole: DelegationRole =
                plan.role === "owner" && liveAuthor?.role !== "owner" ? "guest" : plan.role;
            const authorName = liveAuthor?.name ?? plan.name;

            refsDoc = await tx.doc(RequestRefsDoc, id);
            allocatedRef = `m${String(refsDoc.next)}`;

            const refTag = `[ref: ${allocatedRef}] `;
            const finalText = `${plan.beforeRef}${refTag}${plan.afterRefBeforeBody}${plan.body}${plan.afterBody}`;
            const textStart =
                plan.beforeRef.length + refTag.length + plan.afterRefBeforeBody.length;
            const textEnd = textStart + plan.body.length;
            const stamp: InputStamp = {
                fromLen: plan.serverFromPrefixLength,
                ref: allocatedRef,
                refLen: refTag.length,
            };

            stampedDraft = {
                ...draft,
                content: replacePrimaryText(draft.content, finalText),
                entry: attachInputStamp(draft.entry, stamp) as InputEntry,
            };
            pendingRef = {
                by: plan.by,
                name: authorName,
                role: authorRole,
                channel: plan.channel,
                at: plan.authoredAt ?? this.#app.now(),
                textStart,
                textEnd,
                attachmentCount: 0,
                ...(plan.redacted === true ? { redacted: true } : {}),
                ...(plan.trimmed === true ? { trimmed: true } : {}),
            };
        } else {
            const actorId = plan.actorBy ?? plan.by;
            const liveActor = this.#app.steeringUser(id, actorId);

            if (
                liveActor === undefined ||
                (plan.actorBy === undefined
                    ? liveActor.role !== "owner"
                    : liveActor.role !== "owner" && liveActor.role !== "guest")
            ) {
                throw new HttpError(
                    403,
                    plan.actorBy === undefined
                        ? "Relay owner authority is no longer active."
                        : "This person can no longer steer this session.",
                );
            }

            const liveAuthor = this.#app.config.userById(plan.by);
            const recordedRole: DelegationRole = plan.role ?? "owner";
            const authorRole: DelegationRole =
                recordedRole === "owner" && liveAuthor?.role !== "owner" ? "guest" : recordedRole;
            const authorName = plan.actorBy === undefined ? liveActor.name : plan.name;

            refsDoc = await tx.doc(RequestRefsDoc, id);
            allocatedRef = `m${String(refsDoc.next)}`;

            const refToken = `[ref: ${allocatedRef}]`;
            const finalText = `${plan.beforeRef}${refToken}${plan.afterRefBeforeBody}${plan.body}${plan.afterBody}`;
            const textStart =
                plan.beforeRef.length + refToken.length + plan.afterRefBeforeBody.length;
            const textEnd = textStart + plan.body.length;
            const leadingSpace = plan.beforeRef.endsWith(" ") && plan.beforeRef.length > 0;
            const stamp: InputStamp = {
                fromLen: plan.serverFromPrefixLength,
                ref: allocatedRef,
                refStart: leadingSpace ? plan.beforeRef.length - 1 : plan.beforeRef.length,
                refLen: leadingSpace ? refToken.length + 1 : refToken.length,
            };

            stampedDraft = {
                ...draft,
                content: replacePrimaryText(draft.content, finalText),
                entry: attachInputStamp(draft.entry, stamp) as InputEntry,
            };
            pendingRef = {
                by: plan.by,
                name: authorName,
                role: authorRole,
                channel: "relay",
                connector: plan.connector,
                at: plan.authoredAt ?? this.#app.now(),
                textStart,
                textEnd,
                attachmentCount: plan.attachmentCount,
                ...(plan.cut === true ? { cut: true } : {}),
                ...(plan.redacted === true ? { redacted: true } : {}),
                ...(plan.trimmed === true ? { trimmed: true } : {}),
                ...(plan.normalized === true ? { normalized: true } : {}),
            };
        }

        if (hooks?.delegationCard !== undefined) {
            const safeCard = this.redactCard(id, hooks.delegationCard);

            stampedDraft = {
                ...stampedDraft,
                entry: attachDelegationCard(stampedDraft.entry, safeCard) as InputEntry,
            };
        }

        if (hooks?.inheritedAdditions !== undefined && hooks.inheritedAdditions.length > 0) {
            const delegationDoc = await tx.doc(DelegationDoc, id);
            const { messages: safeAdditions } = redactResolvedMessages(
                hooks.inheritedAdditions,
                (value) => this.#app.hidden.replace(value, id),
            );

            delegationDoc.inherited = mergeInherited(
                delegationDoc.inherited,
                safeAdditions,
                this.#app.now(),
            );
        }

        if (plan.kind === "web" || plan.kind === "relay") {
            const delegationDoc = await tx.doc(DelegationDoc, id);

            supersedePendingPlans(delegationDoc, this.#app.now());
        }

        const submissionId = await conversation.admit(tx, stampedDraft);
        const liveAfter = await tx.doc(LiveDoc, id);
        const idlePlaced = idleEmpty && liveAfter.run?.inputs.includes(submissionId) === true;
        const entryId =
            idleEmpty &&
            liveAfter.run?.inputs.length === 1 &&
            liveAfter.run.inputs[0] === submissionId &&
            liveAfter.run.first !== undefined
                ? Number(liveAfter.run.first)
                : undefined;

        if (refsDoc !== undefined && pendingRef !== undefined) {
            allocateRequestRef(refsDoc, {
                submissionId: Number(submissionId),
                ...(entryId === undefined ? {} : { entryId }),
                ...pendingRef,
            });
        }

        hooks?.afterAdmit?.();

        return {
            submissionId,
            existed: false,
            ...(allocatedRef === undefined ? {} : { ref: allocatedRef }),
            ...(entryId === undefined ? {} : { entryId }),
            idlePlaced,
        };
    }

    /**
     * Re-admits a previously stamped held or interrupted queued input and re-binds its existing
     * `RequestRef` to the new `submissionId` (and `entryId` if immediately placed) in one commit.
     */
    async rebindInTx(
        tx: Tx,
        conversation: AdmittableConversation,
        draft: InputSubmissionDraft & { requestId: string },
    ): Promise<SubmissionId> {
        const id = conversation.id;
        const existing = await tx.submissionByRequest(id, draft.requestId);

        if (existing !== undefined) {
            return existing.id;
        }

        const liveBefore = await tx.doc(LiveDoc, id);
        const inboxBefore = await tx.doc(InboxDoc, id);
        const idleEmpty = liveBefore.run === undefined && inboxBefore.items.length === 0;
        const submissionId = await conversation.admit(tx, draft);
        const stamp = readInputStamp(draft.entry);

        if (stamp?.ref !== undefined) {
            const liveAfter = await tx.doc(LiveDoc, id);
            const entryId =
                idleEmpty &&
                liveAfter.run?.inputs.length === 1 &&
                liveAfter.run.inputs[0] === submissionId &&
                liveAfter.run.first !== undefined
                    ? Number(liveAfter.run.first)
                    : undefined;

            rebindRequestRef(
                await tx.doc(RequestRefsDoc, id),
                stamp.ref,
                Number(submissionId),
                entryId,
            );
        }

        return submissionId;
    }

    /** Marks a queued submission's ref as requeuing inside Hold/Interrupt commits. */
    async markRequeuingInTx(tx: Tx, id: ConversationId, submissionId: number): Promise<void> {
        markRequestRefRequeuing(await tx.doc(RequestRefsDoc, id), submissionId);
    }

    /** Drops an unsettled ref when a held/pruned message is discarded before reaching the transcript. */
    async dropEntryRefInTx(tx: Tx, id: ConversationId, entry: unknown): Promise<void> {
        const ref = readInputStamp(entry)?.ref;

        if (ref !== undefined) {
            removeRequestRefByRef(await tx.doc(RequestRefsDoc, id), ref);
        }
    }

    /** Tracks placed, answered, and aborted input submissions from `PocketApp.#committed`. */
    submissionCommitted(record: SubmissionRecord): void {
        if (record.type !== "input") {
            return;
        }

        if (
            record.status !== "placed" &&
            record.status !== "done" &&
            record.status !== "unanswered"
        ) {
            return;
        }

        const id = record.conversationId;
        const list = this.#pending.get(id) ?? [];

        list.push(record);
        this.#pending.set(id, list);

        if (this.#flushing.has(id)) {
            return;
        }

        this.#flushing.add(id);
        setImmediate(() => {
            void this.#flush(id);
        });
    }

    async #flush(id: ConversationId): Promise<void> {
        try {
            while (this.#pending.has(id)) {
                const batch = this.#pending.get(id)!;

                this.#pending.delete(id);

                const current = await this.#app.harness.snapshot(RequestRefsDoc, id, context);

                if (
                    current === undefined ||
                    (current.items.length === 0 && (current.droppedActive?.length ?? 0) === 0)
                ) {
                    continue;
                }

                await this.#app.harness.commit(async (tx) => {
                    const refsDoc = await tx.doc(RequestRefsDoc, id);
                    let answeredThrough: number | undefined;

                    for (const record of batch) {
                        const subId = Number(record.id);

                        if (record.entry !== undefined) {
                            attachRefEntryId(refsDoc, subId, Number(record.entry));
                        }

                        if (record.type === "input" && record.status === "done") {
                            const entry = Number(record.entry);

                            if (answeredThrough === undefined || entry > answeredThrough) {
                                answeredThrough = entry;
                            }
                        } else if (record.status === "unanswered" && record.entry === undefined) {
                            removeUnsettledRefBySubmission(refsDoc, subId);
                        }
                    }

                    if (answeredThrough !== undefined) {
                        markAssistantTurnEnded(refsDoc, {
                            answeredThroughEntryId: answeredThrough,
                        });
                    }
                }, context);
            }
        } catch (error) {
            if (!this.#app.isClosingError(error)) {
                this.#app.log(`delegation refs not updated: ${describe(error)}`);
            }
        } finally {
            this.#flushing.delete(id);

            if (this.#pending.has(id)) {
                this.#flushing.add(id);
                setImmediate(() => {
                    void this.#flush(id);
                });
            }
        }
    }

    /**
     * Startup recovery (`PocketApp.#recover`): reconciles unsettled `entryId`s, aborted queued
     * refs, and missed `lastAnsweredEntryId` updates after a crash or restart.
     */
    async recover(
        storage: Storage,
        id: ConversationId,
        refsDoc: RequestRefsState | undefined,
    ): Promise<RecoveredRefChanges | undefined> {
        if (
            refsDoc === undefined ||
            (refsDoc.items.length === 0 && (refsDoc.droppedActive?.length ?? 0) === 0)
        ) {
            return undefined;
        }

        const bySubmission = new Map<number, { entryId?: number; requeuing?: true }>();

        for (const item of refsDoc.items) {
            bySubmission.set(item.submissionId, {
                entryId: item.entryId,
                requeuing: item.requeuing,
            });
        }

        for (const dropped of refsDoc.droppedActive ?? []) {
            if (!bySubmission.has(dropped.submissionId)) {
                bySubmission.set(dropped.submissionId, { entryId: dropped.entryId });
            }
        }

        const placed = new Map<number, number>();
        const aborted = new Set<number>();
        let answeredThrough: number | undefined;
        let cursor: Cursor | undefined;

        do {
            const page = await storage.scanSubmissions(
                { conversationId: id },
                256,
                cursor,
                context,
            );

            for (const record of page.items) {
                if (record.type !== "input") {
                    continue;
                }

                const subId = Number(record.id);
                const item = bySubmission.get(subId);

                if (record.status === "done") {
                    const entry = Number(record.entry);

                    if (item !== undefined && item.entryId === undefined) {
                        placed.set(subId, entry);
                    }

                    if (
                        (refsDoc.lastAnsweredEntryId === undefined ||
                            entry > refsDoc.lastAnsweredEntryId) &&
                        (answeredThrough === undefined || entry > answeredThrough)
                    ) {
                        answeredThrough = entry;
                    }
                } else if (item !== undefined) {
                    if (record.entry !== undefined && item.entryId === undefined) {
                        placed.set(subId, Number(record.entry));
                    } else if (
                        record.status === "unanswered" &&
                        record.entry === undefined &&
                        item.requeuing !== true
                    ) {
                        aborted.add(subId);
                    }
                }
            }

            cursor = page.next;
        } while (cursor !== undefined);

        if (placed.size === 0 && aborted.size === 0 && answeredThrough === undefined) {
            return undefined;
        }

        return {
            placed,
            aborted,
            ...(answeredThrough === undefined ? {} : { answeredThrough }),
        };
    }

    /** Applies all recovered ref updates from `recover` in one commit. */
    async repair(pending: ReadonlyMap<ConversationId, RecoveredRefChanges>): Promise<void> {
        if (pending.size === 0) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            for (const [id, changes] of pending) {
                const refsDoc = await tx.doc(RequestRefsDoc, id);

                for (const [subId, entryId] of changes.placed) {
                    attachRefEntryId(refsDoc, subId, entryId);
                }

                for (const subId of changes.aborted) {
                    removeUnsettledRefBySubmission(refsDoc, subId);
                }

                if (changes.answeredThrough !== undefined) {
                    markAssistantTurnEnded(refsDoc, {
                        answeredThroughEntryId: changes.answeredThrough,
                    });
                }
            }
        }, context);
    }

    /** Prepares a Step 1 handoff envelope + child provenance, durably saving its call receipt. */
    async prepareHandoff(id: ConversationId, request: HandoffRequest): Promise<HandoffResult> {
        await this.reconcileAntigravityHandoffs(id);
        await this.reconcilePeerWorkerHandoffs(id);

        // Redact source-hidden values from agent notes before persisting receipts unless the caller
        // enforces its own fail-closed pre-persist check (such as Antigravity's refuseSecrets).
        const safeNotes =
            request.notes === undefined || request.beforePersist !== undefined
                ? request.notes
                : this.#app.hidden.replace(request.notes, id);

        return this.#app.harness.commit(async (tx) => {
            const refsDoc = await tx.doc(RequestRefsDoc, id);
            const delegationDoc = await tx.doc(DelegationDoc, id);
            const receiptEntryIds =
                delegationDoc.calls[request.callKey]?.ownRefs
                    ?.map((item) => item.entryId)
                    .filter((entryId): entryId is number => entryId !== undefined) ?? [];
            const { visibleRefs, entryTexts } = await prepareStateInTx(
                tx,
                id,
                refsDoc,
                receiptEntryIds,
            );

            // Detach from Pi Durable's transactional overlay proxies before the commit closes.
            const prepared = JSON.parse(
                JSON.stringify(
                    prepareHandoff(refsDoc, delegationDoc, {
                        ...request,
                        ...(safeNotes === undefined ? {} : { notes: safeNotes }),
                        confirmNotes: request.confirmNotes ?? this.confirmNotesEnabled(),
                        sourceOrigin: request.sourceOrigin ?? String(id),
                        visibleRefs,
                        readEntryText: (entryId) => entryTexts.get(entryId),
                        currentRoleOf: (userId) => this.#app.config.userById(userId)?.role,
                        now: this.#app.now(),
                    }),
                ),
            ) as HandoffResult;

            if (prepared.workerId !== undefined && request.target !== "antigravity") {
                this.trackWorker(id, prepared.workerId);
            }

            return prepared;
        }, context);
    }

    /** Prepares a Step 1/2 follow-up envelope + inherited additions for an existing worker. */
    async prepareFollowUp(id: ConversationId, request: FollowUpRequest): Promise<FollowUpResult> {
        await this.reconcileAntigravityHandoffs(id);
        await this.reconcilePeerWorkerHandoffs(id);

        const result = await this.#app.harness.commit(async (tx) => {
            const refsDoc = await tx.doc(RequestRefsDoc, id);
            const delegationDoc = await tx.doc(DelegationDoc, id);
            const { visibleRefs, entryTexts } = await prepareStateInTx(tx, id, refsDoc);

            return JSON.parse(
                JSON.stringify(
                    prepareFollowUp(refsDoc, delegationDoc, {
                        ...request,
                        now: request.now ?? this.#app.now(),
                        sourceOrigin: request.sourceOrigin ?? String(id),
                        visibleRefs,
                        readEntryText: (entryId) => entryTexts.get(entryId),
                        currentRoleOf: (userId) => this.#app.config.userById(userId)?.role,
                    }),
                ),
            ) as FollowUpResult;
        }, context);

        if (request.workerId !== undefined && request.target !== "antigravity") {
            this.trackWorker(id, request.workerId);
        }

        return result;
    }

    /** Resolves and pins execution-affecting slot defaults (`on`, `folder`, `model`, `thinking`, `worktree`) before approval. */
    async #pinSlotDefaults(
        id: ConversationId,
        slots: readonly PlanSlotInput[],
        requestedBy: string,
    ): Promise<PlanSlotInput[]> {
        const expandTilde = (value: string): string =>
            value === "~"
                ? homedir()
                : value.startsWith("~/")
                  ? resolve(homedir(), value.slice(2))
                  : value;
        const isRemote = (value: string): boolean => /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
        const leadCwd = this.#app.cwdOf(id);
        const leadAgent = await this.#app.agentState(id);
        const leadModel =
            leadAgent?.model === undefined
                ? undefined
                : `${leadAgent.model.provider}/${leadAgent.model.modelId}`;
        const rawAgyModel = this.#app.config.extensionSettings("antigravity")?.model;
        const agyDefaultModel =
            typeof rawAgyModel === "string" && rawAgyModel.trim() !== ""
                ? rawAgyModel.trim()
                : undefined;

        const out: PlanSlotInput[] = [];

        for (const rawSlot of slots) {
            // Strip any caller-supplied internal peer link ids; server pins them strictly from live links.
            const { peerLinkId: _ignoredLinkId, peerId: _ignoredPeerId, ...slot } = rawSlot;
            const rawOn = slot.on?.trim();
            const rawFolder = slot.folder?.trim();
            const rawModel = slot.model?.trim();
            const rawThinking = slot.thinking?.trim();
            const safeTitle = this.#app.hidden.replace(slot.title, id);
            const safeNotes =
                slot.notes === undefined ? undefined : this.#app.hidden.replace(slot.notes, id);

            if (rawThinking !== undefined && rawThinking !== "") {
                if (slot.target === "antigravity") {
                    throw new DelegationError(
                        "unsupported_slot_option",
                        `Slot "${slot.slot}" targets "antigravity", which does not support thinking.`,
                        400,
                    );
                }

                if (!isThinkingLevel(rawThinking)) {
                    throw new DelegationError(
                        "unsupported_slot_option",
                        `Slot "${slot.slot}" has invalid thinking level "${rawThinking}".`,
                        400,
                    );
                }
            }

            if (rawOn !== undefined && rawOn !== "") {
                if (slot.target === "antigravity") {
                    throw new DelegationError(
                        "unsupported_slot_option",
                        `Slot "${slot.slot}" targets "antigravity", which only runs locally and cannot use "on".`,
                        400,
                    );
                }

                try {
                    await assertAgentSourceEligibleBeforeLookup(this.#app, id);
                    const link = resolveOutgoingPeerMachine(this.#app, rawOn);
                    const decision = await evaluateAgentPeerSourceAuthority(this.#app, {
                        sourceConversationId: id,
                        linkId: link.linkId,
                        operation: "start",
                    });

                    if (!decision.allowed) {
                        throw new DelegationError(
                            "peer_not_authorized",
                            decision.message,
                            decision.status,
                        );
                    }

                    const sandboxOnly = link.ceiling.sandboxOnly === true;

                    if (sandboxOnly) {
                        if (rawFolder !== undefined && rawFolder !== "") {
                            throw new DelegationError(
                                "unsupported_slot_option",
                                `Slot "${slot.slot}" targets sandbox-only peer "${link.peerName}", which does not allow host folder selections.`,
                                403,
                            );
                        }

                        if (slot.worktree === true) {
                            throw new DelegationError(
                                "unsupported_slot_option",
                                `Slot "${slot.slot}" targets sandbox-only peer "${link.peerName}", which does not allow host git worktrees.`,
                                403,
                            );
                        }
                    }

                    const pinnedFolder = sandboxOnly
                        ? "sandbox"
                        : resolveStartFolderLabel(rawFolder, link);

                    if (slot.worktree === true) {
                        if (link.ceiling.allowWorktree !== true) {
                            throw new DelegationError(
                                "unsupported_slot_option",
                                `Slot "${slot.slot}" requests worktree: true, which is not granted on peer "${link.peerName}".`,
                                403,
                            );
                        }

                        if (!this.#app.peerAgentSessions.canWorktreeLink(link.linkId)) {
                            throw new DelegationError(
                                "unsupported_slot_option",
                                `Slot "${slot.slot}" requests worktree: true, which is not supported on peer "${link.peerName}".`,
                                400,
                            );
                        }
                    }

                    const pinnedModel = await resolveStartModelSpec(this.#app, id, rawModel, link);

                    out.push({
                        ...slot,
                        on: link.peerName,
                        peerLinkId: link.linkId,
                        peerId: link.peerId,
                        title: safeTitle,
                        ...(safeNotes === undefined ? {} : { notes: safeNotes }),
                        folder: pinnedFolder,
                        model: pinnedModel,
                        ...(rawThinking !== undefined && rawThinking !== ""
                            ? { thinking: rawThinking }
                            : {}),
                    });
                    continue;
                } catch (error) {
                    if (error instanceof DelegationError) {
                        throw error;
                    }

                    if (error instanceof PeerProtocolError) {
                        throw new DelegationError(
                            "invalid_slot_destination",
                            error.message,
                            error.status,
                        );
                    }

                    throw new DelegationError(
                        "invalid_slot_destination",
                        `Slot "${slot.slot}" remote peer "${rawOn}" could not be verified: ${describe(error)}`,
                        400,
                    );
                }
            }

            const requireRemoteWorkspaceOwner = () => {
                const reqUser = this.#app.config.userById(requestedBy);

                if (
                    reqUser === undefined ||
                    reqUser.role !== "owner" ||
                    reqUser.sessions !== undefined
                ) {
                    throw new DelegationError(
                        "owner_only_plan",
                        `Slot "${slot.slot}" targets a remote workspace and can only be requested by the owner.`,
                        403,
                    );
                }
            };

            if (slot.target === "antigravity") {
                if (slot.worktree === true) {
                    throw new DelegationError(
                        "unsupported_slot_option",
                        `Slot "${slot.slot}" targets "antigravity", which does not support worktree: true.`,
                        400,
                    );
                }

                if (isRemote(leadCwd)) {
                    throw new DelegationError(
                        "unsupported_slot_option",
                        "Antigravity runs only in a session on this machine.",
                        400,
                    );
                }

                if (rawFolder !== undefined && rawFolder !== "" && isRemote(rawFolder)) {
                    throw new DelegationError(
                        "unsupported_slot_option",
                        `Slot "${slot.slot}" targets "antigravity", which only runs in a local folder.`,
                        400,
                    );
                }

                let pinnedFolder: string;

                try {
                    const root = await realpath(leadCwd);
                    const candidate =
                        rawFolder === undefined || rawFolder === ""
                            ? root
                            : resolve(root, expandTilde(rawFolder));
                    const found = await realpath(candidate);
                    const rel = relative(root, found);

                    if (rel.startsWith("..") || rel.startsWith("/") || rel === "..") {
                        throw new DelegationError(
                            "invalid_slot_folder",
                            `Slot "${slot.slot}" folder "${rawFolder ?? ""}" must stay inside the session folder.`,
                            400,
                        );
                    }

                    if (!(await stat(found)).isDirectory()) {
                        throw new DelegationError(
                            "invalid_slot_folder",
                            `Slot "${slot.slot}" folder "${rawFolder ?? ""}" is not a directory.`,
                            400,
                        );
                    }

                    pinnedFolder = found;
                } catch (error) {
                    if (error instanceof DelegationError) {
                        throw error;
                    }

                    throw new DelegationError(
                        "invalid_slot_folder",
                        `Slot "${slot.slot}" folder "${rawFolder ?? leadCwd}" is not available: ${describe(error)}`,
                        400,
                    );
                }

                const pinnedModel =
                    rawModel !== undefined && rawModel !== "" ? rawModel : agyDefaultModel;

                out.push({
                    ...slot,
                    title: safeTitle,
                    ...(safeNotes === undefined ? {} : { notes: safeNotes }),
                    folder: pinnedFolder,
                    ...(pinnedModel === undefined ? {} : { model: pinnedModel }),
                });
                continue;
            }

            if (slot.target === "team") {
                let pinnedFolder: string;

                if (rawFolder !== undefined && rawFolder !== "") {
                    if (isRemote(rawFolder) || isRemote(leadCwd)) {
                        requireRemoteWorkspaceOwner();

                        if (slot.worktree === true) {
                            throw new DelegationError(
                                "unsupported_slot_option",
                                `Slot "${slot.slot}" cannot use worktree: true with a remote folder.`,
                                400,
                            );
                        }

                        pinnedFolder = rawFolder;
                    } else {
                        pinnedFolder = resolve(leadCwd, expandTilde(rawFolder));
                    }
                } else {
                    if (isRemote(leadCwd)) {
                        requireRemoteWorkspaceOwner();

                        if (slot.worktree === true) {
                            throw new DelegationError(
                                "unsupported_slot_option",
                                `Slot "${slot.slot}" cannot use worktree: true with a remote folder.`,
                                400,
                            );
                        }
                    }

                    pinnedFolder = leadCwd;
                }

                const pinnedModel =
                    rawModel !== undefined && rawModel !== "" ? rawModel : leadModel;

                out.push({
                    ...slot,
                    title: safeTitle,
                    ...(safeNotes === undefined ? {} : { notes: safeNotes }),
                    folder: pinnedFolder,
                    ...(pinnedModel === undefined ? {} : { model: pinnedModel }),
                    ...(rawThinking !== undefined && rawThinking !== ""
                        ? { thinking: rawThinking }
                        : {}),
                });
                continue;
            }

            // target === "session" (PiP)
            const baseCwd = this.#app.defaultCwd;
            let pinnedFolder: string;

            if (rawFolder !== undefined && rawFolder !== "") {
                if (isRemote(rawFolder)) {
                    requireRemoteWorkspaceOwner();

                    if (slot.worktree === true) {
                        throw new DelegationError(
                            "unsupported_slot_option",
                            `Slot "${slot.slot}" cannot use worktree: true with a remote folder.`,
                            400,
                        );
                    }

                    pinnedFolder = rawFolder;
                } else {
                    pinnedFolder = resolve(baseCwd, expandTilde(rawFolder));
                }
            } else {
                pinnedFolder = baseCwd;
            }

            out.push({
                ...slot,
                title: safeTitle,
                ...(safeNotes === undefined ? {} : { notes: safeNotes }),
                folder: pinnedFolder,
                ...(rawModel !== undefined && rawModel !== "" ? { model: rawModel } : {}),
                ...(rawThinking !== undefined && rawThinking !== ""
                    ? { thinking: rawThinking }
                    : {}),
            });
        }

        return out;
    }

    /** Proposes a new Step 2 delegation plan (pinning execution defaults and redacting hidden values). */
    async proposePlan(
        id: ConversationId,
        request: {
            callKey?: string;
            summary: string;
            slots: readonly PlanSlotInput[];
            requestedBy: string;
            requireConfirmation?: boolean;
        },
    ): Promise<{ plan: DelegationPlan; messages: ResolvedMessage[]; fullMarkdown: string }> {
        await this.reconcileAntigravityHandoffs(id);
        await this.reconcilePeerWorkerHandoffs(id);
        const safeSummary = this.#app.hidden.replace(request.summary, id);
        const safeSlots = await this.#pinSlotDefaults(id, request.slots, request.requestedBy);

        return this.#app.harness.commit(async (tx) => {
            const refsDoc = await tx.doc(RequestRefsDoc, id);
            const delegationDoc = await tx.doc(DelegationDoc, id);
            const replayPinnedIds =
                request.callKey === undefined
                    ? []
                    : (Object.values(delegationDoc.plans ?? {})
                          .find((each) => each.callKey === request.callKey)
                          ?.pinnedOwnRefs?.map((item) => item.entryId)
                          .filter((entryId): entryId is number => entryId !== undefined) ?? []);
            const { visibleRefs, entryTexts } = await prepareStateInTx(
                tx,
                id,
                refsDoc,
                replayPinnedIds,
            );
            const reqUser = this.#app.config.userById(request.requestedBy);
            const proposed = proposePlan(refsDoc, delegationDoc, {
                ...(request.callKey === undefined ? {} : { callKey: request.callKey }),
                summary: safeSummary,
                slots: safeSlots,
                requestedBy: request.requestedBy,
                ...(request.requireConfirmation === true ? { requireConfirmation: true } : {}),
                confirmNotes: this.confirmNotesEnabled(),
                requesterCanAutoApprove:
                    reqUser?.role === "owner" && reqUser.sessions === undefined,
                ...(reqUser?.name === undefined ? {} : { requesterName: reqUser.name }),
                visibleRefs,
                readEntryText: (entryId) => entryTexts.get(entryId),
                currentRoleOf: (userId) => this.#app.config.userById(userId)?.role,
                sourceOrigin: String(id),
                now: this.#app.now(),
            });
            const fullMarkdown = renderPlanFull(proposed.plan, proposed.messages);

            return JSON.parse(JSON.stringify({ ...proposed, fullMarkdown })) as {
                plan: DelegationPlan;
                messages: ResolvedMessage[];
                fullMarkdown: string;
            };
        }, context);
    }

    /** Durably expires any past-deadline `pending` or `approved` plans in a conversation. */
    async expirePlans(id: ConversationId): Promise<string[]> {
        return this.#app.harness.commit(async (tx) => {
            const delegationDoc = await tx.doc(DelegationDoc, id);

            return expireStalePlans(delegationDoc, this.#app.now());
        }, context);
    }

    /**
     * Approves or cancels a delegation plan from the Web UI HTTP route, atomically committing the
     * plan decision and its durable wake submission in one transaction.
     */
    async decidePlanFromWeb(
        id: ConversationId,
        user: User,
        planId: string,
        input: { decision: "approve" | "cancel"; planHash?: string; requestId?: string },
    ): Promise<DelegationPlan> {
        this.#app.requireSee(user, id);
        this.#app.requireSteer(user);
        await this.#app.requireDriver(id, user);

        const initialUser = this.#app.config.userById(user.id);

        if (initialUser === undefined) {
            throw new HttpError(403, "This person can no longer steer this session.");
        }

        const wakeText =
            input.decision === "approve"
                ? `[delegation] Plan ${planId} approved by ${initialUser.name}. Dispatch its slots using plan: "${planId}" and each slot name.`
                : `[delegation] Plan ${planId} cancelled by ${initialUser.name}. Do not start unstarted slots from this plan.`;
        const wakeRequestId = `delegation-plan-${planId}-${input.decision}`;
        const clientReqId =
            typeof input.requestId === "string" && input.requestId.trim() !== ""
                ? input.requestId.trim()
                : undefined;

        let decided: DelegationPlan | undefined;
        let actor: User | undefined;
        let alreadyDecided = false;

        const verifyLiveActor = async (tx: Tx): Promise<User> => {
            const liveUser = this.#app.config.userById(user.id);

            if (liveUser === undefined) {
                throw new HttpError(403, "This person can no longer steer this session.");
            }

            this.#app.requireSee(liveUser, id);
            this.#app.requireSteerIn(id, liveUser);
            await this.#app.requireDriver(id, liveUser, tx);

            return liveUser;
        };

        const applyDecision = async (tx: Tx): Promise<void> => {
            const liveUser = await verifyLiveActor(tx);
            const role: DelegationRole =
                liveUser.role === "owner" && liveUser.sessions === undefined ? "owner" : "guest";
            const delegationDoc = await tx.doc(DelegationDoc, id);
            const plan = decidePlan(delegationDoc, {
                planId,
                decision: input.decision,
                actorId: liveUser.id,
                actorName: liveUser.name,
                actorRole: role,
                via: "web",
                ...(input.decision === "approve" ? { expectedPlanHash: input.planHash ?? "" } : {}),
                now: this.#app.now(),
            });

            if (clientReqId !== undefined) {
                if (input.decision === "approve") {
                    plan.approveRequestId = clientReqId;
                } else {
                    plan.cancelRequestId = clientReqId;
                }
            }

            decided = JSON.parse(JSON.stringify(plan)) as DelegationPlan;
            actor = liveUser;
            alreadyDecided = false;
        };

        const checkExistingDecision = async (tx: Tx): Promise<void> => {
            const liveUser = await verifyLiveActor(tx);
            const delegationDoc = await tx.doc(DelegationDoc, id);
            const plan = delegationDoc.plans?.[planId];
            const recordedReqId =
                input.decision === "approve" ? plan?.approveRequestId : plan?.cancelRequestId;
            const hashMatches =
                input.decision !== "approve" || (input.planHash ?? "") === plan?.planHash;

            if (
                plan !== undefined &&
                clientReqId !== undefined &&
                recordedReqId === clientReqId &&
                hashMatches
            ) {
                decided = JSON.parse(JSON.stringify(plan)) as DelegationPlan;
                actor = liveUser;
                alreadyDecided = true;

                return;
            }

            const role: DelegationRole = liveUser.role === "owner" ? "owner" : "guest";

            decidePlan(delegationDoc, {
                planId,
                decision: input.decision,
                actorId: liveUser.id,
                actorName: liveUser.name,
                actorRole: role,
                via: "web",
                ...(input.decision === "approve" ? { expectedPlanHash: input.planHash ?? "" } : {}),
                now: this.#app.now(),
            });
        };

        try {
            await this.#app.commands.submit(
                id,
                initialUser,
                { text: wakeText, requestId: wakeRequestId, mode: "followUp" },
                undefined,
                undefined,
                undefined,
                applyDecision,
                {
                    authoritative: false,
                    serverRequest: true,
                    onExisting: checkExistingDecision,
                },
            );
        } catch (error) {
            if (error instanceof DelegationError && error.code === "plan_expired") {
                await this.expirePlans(id);
            }

            throw error;
        }

        if (decided === undefined || actor === undefined) {
            throw new HttpError(500, `Delegation plan "${planId}" decision did not commit.`);
        }

        if (!alreadyDecided) {
            const verbPast = input.decision === "approve" ? "approved" : "cancelled";

            await this.#app.collab.activity(id, actor, `${verbPast} delegation plan ${decided.id}`);
        }

        return decided;
    }

    /** Cancels a `pending` or `approved` plan on behalf of the agent (`delegation(action: "cancel")`). */
    async cancelPlanByAgent(
        id: ConversationId,
        planId: string,
        actorId: string,
    ): Promise<DelegationPlan> {
        return this.#app.harness.commit(async (tx) => {
            const delegationDoc = await tx.doc(DelegationDoc, id);
            const plan = decidePlan(delegationDoc, {
                planId,
                decision: "cancel",
                actorId,
                actorRole: "owner",
                via: "web",
                byAgent: true,
                now: this.#app.now(),
            });

            return JSON.parse(JSON.stringify(plan)) as DelegationPlan;
        }, context);
    }

    /**
     * Read-only pre-check for exact web message-box text (`yes`/`approve`/`no`/`cancel`).
     * Recognizes already-recorded `requestId` replays without mutating state, persists overdue
     * pending-plan expiry if needed, and identifies a single authorized pending plan to decide
     * atomically inside `commands.submit`'s admission transaction.
     */
    async prepareTypedPlanDecision(
        id: ConversationId,
        user: User,
        typed: string,
        requestId?: string,
    ): Promise<
        | { kind: "none" }
        | {
              kind: "replayed";
              planId: string;
              decision: "approve" | "cancel";
              wakeText: string;
          }
        | {
              kind: "decide";
              planId: string;
              decision: "approve" | "cancel";
              wakeText: string;
          }
    > {
        const decision = parseAppPlanDecision(typed);

        if (decision === undefined) {
            return { kind: "none" };
        }

        const liveUser = this.#app.config.userById(user.id);

        if (liveUser === undefined) {
            return { kind: "none" };
        }

        try {
            this.#app.requireSee(liveUser, id);
            this.#app.requireSteerIn(id, liveUser);
            await this.#app.requireDriver(id, liveUser);
        } catch {
            return { kind: "none" };
        }

        const snap = await this.#app.harness.snapshot(DelegationDoc, id, context);

        if (snap === undefined) {
            return { kind: "none" };
        }

        if (requestId !== undefined) {
            const previous = snap.typedDecisions?.[requestId];

            if (previous !== undefined) {
                return {
                    kind: "replayed",
                    planId: previous.planId,
                    decision: previous.decision,
                    wakeText: previous.wakeText,
                };
            }
        }

        const now = this.#app.now();
        const allPending = Object.values(snap.plans ?? {}).filter(
            (each) => each.status === "pending",
        );

        if (allPending.some((each) => now > each.expiresAt)) {
            await this.expirePlans(id);
        }

        const livePending = allPending.filter((each) => now <= each.expiresAt);

        if (livePending.length !== 1) {
            return { kind: "none" };
        }

        const plan = livePending[0]!;
        const role: DelegationRole =
            liveUser.role === "owner" && liveUser.sessions === undefined ? "owner" : "guest";

        if (decision === "approve") {
            if (plan.ownerOnly === true && role !== "owner") {
                return { kind: "none" };
            }

            if (role !== "owner" && liveUser.id !== plan.requestedBy) {
                return { kind: "none" };
            }
        } else if (role !== "owner" && liveUser.id !== plan.requestedBy) {
            return { kind: "none" };
        }

        const wakeText =
            decision === "approve"
                ? `[delegation] Plan ${plan.id} approved by ${liveUser.name}. Dispatch its slots using plan: "${plan.id}" and each slot name.`
                : `[delegation] Plan ${plan.id} cancelled by ${liveUser.name}. Do not start unstarted slots from this plan.`;

        return {
            kind: "decide",
            planId: plan.id,
            decision,
            wakeText,
        };
    }

    /**
     * Atomically applies a typed plan decision and records its `typedDecisions[requestId]`
     * idempotency marker inside `commands.submit`'s admitting transaction (only called when
     * `tx.submissionByRequest` found no prior submission for `requestId`).
     */
    async applyTypedPlanDecisionInTx(
        tx: Tx,
        id: ConversationId,
        user: User,
        target: {
            planId: string;
            decision: "approve" | "cancel";
            wakeText: string;
            requestId?: string;
        },
    ): Promise<{ decidedNow: boolean }> {
        const liveUser = this.#app.config.userById(user.id);

        if (liveUser === undefined) {
            throw new TypedDecisionFallbackError(false);
        }

        try {
            this.#app.requireSee(liveUser, id);
            this.#app.requireSteerIn(id, liveUser);
            await this.#app.requireDriver(id, liveUser, tx);
        } catch {
            throw new TypedDecisionFallbackError(false);
        }

        const now = this.#app.now();
        const delegationDoc = await tx.doc(DelegationDoc, id);

        if (
            target.requestId !== undefined &&
            delegationDoc.typedDecisions?.[target.requestId] !== undefined
        ) {
            return { decidedNow: false };
        }

        const expiredIds = expireStalePlans(delegationDoc, now);
        const pending = Object.values(delegationDoc.plans ?? {}).filter(
            (each) => each.status === "pending",
        );

        if (pending.length !== 1 || pending[0]!.id !== target.planId) {
            throw new TypedDecisionFallbackError(expiredIds.length > 0);
        }

        const plan = pending[0]!;
        const role: DelegationRole =
            liveUser.role === "owner" && liveUser.sessions === undefined ? "owner" : "guest";

        if (target.decision === "approve") {
            if (plan.ownerOnly === true && role !== "owner") {
                throw new TypedDecisionFallbackError(expiredIds.length > 0);
            }

            if (role !== "owner" && liveUser.id !== plan.requestedBy) {
                throw new TypedDecisionFallbackError(expiredIds.length > 0);
            }
        } else if (role !== "owner" && liveUser.id !== plan.requestedBy) {
            throw new TypedDecisionFallbackError(expiredIds.length > 0);
        }

        const decided = decidePlan(delegationDoc, {
            planId: plan.id,
            decision: target.decision,
            actorId: liveUser.id,
            actorName: liveUser.name,
            actorRole: role,
            via: "web",
            now,
        });

        if (target.requestId !== undefined) {
            if (delegationDoc.typedDecisions === undefined) {
                delegationDoc.typedDecisions = {};
            }

            delegationDoc.typedDecisions[target.requestId] = {
                planId: decided.id,
                decision: target.decision,
                wakeText: target.wakeText,
                at: now,
            };

            const keys = Object.keys(delegationDoc.typedDecisions);

            if (keys.length > 32) {
                const oldest = keys.sort(
                    (a, b) =>
                        (delegationDoc.typedDecisions![a]?.at ?? 0) -
                        (delegationDoc.typedDecisions![b]?.at ?? 0),
                );

                for (const key of oldest.slice(0, keys.length - 32)) {
                    delete delegationDoc.typedDecisions[key];
                }
            }
        }

        return { decidedNow: true };
    }

    /** Atomically prepares and reserves one slot of an approved delegation plan. */
    async preparePlannedHandoff(
        id: ConversationId,
        request: {
            callKey: string;
            planId: string;
            slot: string;
            target: HandoffTarget;
            handoff?: string;
            requestedConfig?: RequestedSlotConfig;
            workerId?: string;
            sourceOrigin?: string;
            beforePersist?: (result: HandoffResult) => void;
        },
    ): Promise<HandoffResult> {
        await this.reconcileAntigravityHandoffs(id);
        await this.reconcilePeerWorkerHandoffs(id);

        const safeHandoff =
            request.handoff === undefined || request.beforePersist !== undefined
                ? request.handoff
                : this.#app.hidden.replace(request.handoff, id);
        const outcome = await this.#app.harness.commit(async (tx) => {
            const refsDoc = await tx.doc(RequestRefsDoc, id);
            const delegationDoc = await tx.doc(DelegationDoc, id);
            const receiptEntryIds =
                delegationDoc.calls[request.callKey]?.ownRefs
                    ?.map((item) => item.entryId)
                    .filter((entryId): entryId is number => entryId !== undefined) ?? [];
            const planPinnedIds =
                delegationDoc.plans?.[request.planId]?.pinnedOwnRefs
                    ?.map((item) => item.entryId)
                    .filter((entryId): entryId is number => entryId !== undefined) ?? [];
            const extraEntryIds = [...new Set([...receiptEntryIds, ...planPinnedIds])];
            const { entryTexts } = await prepareStateInTx(tx, id, refsDoc, extraEntryIds);

            try {
                const prepared = JSON.parse(
                    JSON.stringify(
                        preparePlannedHandoff(refsDoc, delegationDoc, {
                            ...request,
                            ...(safeHandoff === undefined ? {} : { handoff: safeHandoff }),
                            sourceOrigin: request.sourceOrigin ?? String(id),
                            readEntryText: (entryId) => entryTexts.get(entryId),
                            currentRoleOf: (userId) => this.#app.config.userById(userId)?.role,
                            now: this.#app.now(),
                        }),
                    ),
                ) as HandoffResult;

                return { prepared };
            } catch (error) {
                if (error instanceof DelegationError && error.code === "plan_expired") {
                    return { expiredError: error };
                }

                throw error;
            }
        }, context);

        if ("expiredError" in outcome && outcome.expiredError !== undefined) {
            throw outcome.expiredError;
        }

        const prepared = outcome.prepared!;

        if (prepared.workerId !== undefined && request.target !== "antigravity") {
            this.trackWorker(id, prepared.workerId);
        }

        return prepared;
    }

    /**
     * Re-validates right before external worker launch (e.g. after Antigravity's per-tool rights
     * prompt) that a provisionally reserved planned handoff's plan is still `approved` and unexpired.
     * If cancelled or expired while waiting, durably releases the provisional reservation and throws.
     */
    async assertPlannedHandoffStillActive(id: ConversationId, callKey: string): Promise<void> {
        const errorToThrow = await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(DelegationDoc, id);
            const call = doc.calls[callKey];

            if (call?.planId === undefined) {
                return undefined;
            }

            const now = this.#app.now();

            expireStalePlans(doc, now);

            const plan = doc.plans?.[call.planId];

            if (plan === undefined || plan.status !== "approved") {
                releaseFailedHandoff(doc, callKey, { onlyProvisional: true });

                if (plan?.status === "expired") {
                    return new DelegationError(
                        "plan_expired",
                        `Approved plan "${call.planId}" expired before the worker could start.`,
                        409,
                    );
                }

                return new DelegationError(
                    "plan_inactive",
                    `Plan "${call.planId}" is ${plan?.status ?? "missing"} and can no longer launch unstarted workers.`,
                    409,
                );
            }

            return undefined;
        }, context);

        if (errorToThrow !== undefined) {
            throw errorToThrow;
        }
    }

    /**
     * Verifies inside an existing Pi Durable transaction (`tx`) that a planned handoff reservation's
     * plan is still `approved` and unexpired. Throws `DelegationError` (`plan_expired` or
     * `plan_inactive`) without mutating so the caller's transaction rolls back cleanly.
     */
    async assertPlannedHandoffStillActiveInTx(
        tx: Tx,
        leadId: ConversationId,
        callKey: string,
        expectedPlanId?: string,
    ): Promise<void> {
        const doc = await tx.doc(DelegationDoc, leadId);
        const call = doc.calls[callKey];
        const planId = call?.planId ?? expectedPlanId;

        if (planId === undefined) {
            return;
        }

        const plan = doc.plans?.[planId];

        if (plan === undefined || plan.status !== "approved") {
            if (plan?.status === "expired") {
                throw new DelegationError(
                    "plan_expired",
                    `Approved plan "${planId}" expired before the worker could start.`,
                    409,
                );
            }

            throw new DelegationError(
                "plan_inactive",
                `Plan "${planId}" is ${plan?.status ?? "missing"} and can no longer launch unstarted workers.`,
                409,
            );
        }

        const approvedAt = plan.decidedAt ?? plan.proposedAt;

        if (this.#app.now() > approvedAt + PLAN_TTL_MS) {
            throw new DelegationError(
                "plan_expired",
                `Approved plan "${planId}" expired before the worker could start.`,
                409,
            );
        }

        if (call === undefined) {
            throw new DelegationError(
                "plan_inactive",
                `Planned handoff reservation for plan "${planId}" is no longer active.`,
                409,
            );
        }
    }

    /**
     * Atomically verifies plan eligibility (for planned handoffs) and binds `pending:<callKey>` to
     * `realWorkerId` inside the worker's first-message admission transaction.
     */
    async assertAndBindHandoffInTx(
        tx: Tx,
        leadId: ConversationId,
        callKey: string,
        realWorkerId: string,
        expectedPlanId?: string,
    ): Promise<void> {
        await this.assertPlannedHandoffStillActiveInTx(tx, leadId, callKey, expectedPlanId);

        const doc = await tx.doc(DelegationDoc, leadId);

        bindHandoffWorker(doc, callKey, realWorkerId);
    }

    /** Binds a provisional `pending:<callKey>` handoff reservation to its real `workerId`. */
    async bindHandoffWorker(
        leadId: ConversationId,
        callKey: string,
        realWorkerId: string,
    ): Promise<void> {
        let track = true;

        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(DelegationDoc, leadId);
            const targetKind =
                doc.handoffs?.[`${PENDING_WORKER_PREFIX}${callKey}`]?.target ??
                doc.handoffs?.[realWorkerId]?.target ??
                doc.calls[callKey]?.target;

            if (targetKind === "antigravity") {
                track = false;
            }

            bindHandoffWorker(doc, callKey, realWorkerId);
        }, context);

        if (track) {
            this.trackWorker(leadId, realWorkerId);

            const workerConvId = Number(realWorkerId);

            if (Number.isSafeInteger(workerConvId) && workerConvId > 0) {
                this.scheduleSettledCheck(workerConvId as unknown as ConversationId);
            }
        }
    }

    /** Releases a reserved handoff and rolls back any planned slot if spawn fails or is denied. */
    async releaseFailedHandoff(
        leadId: ConversationId,
        callKey: string,
        options?: { onlyProvisional?: boolean },
    ): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(DelegationDoc, leadId);

            releaseFailedHandoff(doc, callKey, options);
        }, context);
    }

    /** Rolls back a follow-up wake reservation (and any bound slot/plan status) when delivery fails. */
    async rollbackFollowUpWake(
        leadId: ConversationId,
        workerId: string,
        previousHandoff: HandoffRecord | undefined,
        previousSlotStatus?: SlotStatus,
        previousPlanStatus?: PlanStatus,
    ): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(DelegationDoc, leadId);

            rollbackFollowUpWake(
                doc,
                workerId,
                previousHandoff,
                previousSlotStatus,
                previousPlanStatus,
            );
        }, context);
    }

    /** Explicitly settles a tracked handoff (e.g. from Antigravity background exit hook). */
    async markHandoffSettled(
        leadId: ConversationId,
        workerId: string,
        status: "finished" | "failed" | "stopped",
    ): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(DelegationDoc, leadId);

            markHandoffSettled(doc, workerId, status, this.#app.now());
        }, context);
    }

    /** Schedules an async settlement update for a non-conversation worker (e.g. Antigravity run id). */
    noteWorkerSettled(workerId: string, status: "finished" | "failed" | "stopped"): void {
        if (!this.#workerLeads.has(workerId)) {
            return;
        }

        this.#directSettled.set(workerId, status);

        if (this.#directSettledScheduled) {
            return;
        }

        this.#directSettledScheduled = true;
        setImmediate(() => {
            void this.#flushDirectSettled();
        });
    }

    async #flushDirectSettled(): Promise<void> {
        try {
            while (this.#directSettled.size > 0) {
                const entries = [...this.#directSettled.entries()];

                this.#directSettled.clear();

                for (const [workerId, status] of entries) {
                    const leads = this.#workerLeads.get(workerId);

                    if (leads === undefined) {
                        continue;
                    }

                    for (const leadId of [...leads]) {
                        await this.markHandoffSettled(leadId, workerId, status);
                    }
                }
            }
        } catch (error) {
            if (!this.#app.isClosingError(error)) {
                this.#app.log(`delegation direct settle failed: ${describe(error)}`);
            }
        } finally {
            this.#directSettledScheduled = false;

            if (this.#directSettled.size > 0) {
                this.#directSettledScheduled = true;
                setImmediate(() => {
                    void this.#flushDirectSettled();
                });
            }
        }
    }

    /** Marks any tracked lead handoff for `workerId` back to `running` when a new run begins. */
    noteWorkerRunning(workerId: string): void {
        const leads = this.#workerLeads.get(workerId);

        if (leads === undefined || leads.size === 0) {
            return;
        }

        const leadList = [...leads];

        setImmediate(() => {
            void this.#markLeadsRunning(leadList, workerId);
        });
    }

    async #markLeadsRunning(leads: readonly ConversationId[], workerId: string): Promise<void> {
        try {
            for (const leadId of leads) {
                const current = await this.#app.harness.snapshot(DelegationDoc, leadId, context);
                const record = current?.handoffs?.[workerId];

                if (record === undefined || record.status === "running") {
                    continue;
                }

                await this.#app.harness.commit(async (tx) => {
                    const doc = await tx.doc(DelegationDoc, leadId);

                    markHandoffRunning(doc, workerId);
                }, context);
            }
        } catch (error) {
            if (!this.#app.isClosingError(error)) {
                this.#app.log(`delegation running sync failed: ${describe(error)}`);
            }
        }
    }

    /** Schedules an async settled-idle check for a conversation tracked as a handoff worker. */
    scheduleSettledCheck(workerConversationId: ConversationId): void {
        const workerKey = String(workerConversationId);

        if (!this.#workerLeads.has(workerKey)) {
            return;
        }

        if (this.#settledChecks.has(workerConversationId)) {
            return;
        }

        this.#settledChecks.add(workerConversationId);
        setImmediate(() => {
            void this.#runSettledCheck(workerConversationId);
        });
    }

    async #runSettledCheck(workerId: ConversationId): Promise<void> {
        this.#settledChecks.delete(workerId);

        try {
            if (!this.#app.isSettledIdle(workerId)) {
                return;
            }

            const workerKey = String(workerId);
            const leads = this.#workerLeads.get(workerKey);

            if (leads === undefined || leads.size === 0) {
                return;
            }

            const failed = this.#app.runFailed(workerId);
            const stopped = this.#app.runStopped(workerId);
            const status: "finished" | "failed" | "stopped" = failed
                ? "failed"
                : stopped
                  ? "stopped"
                  : "finished";

            for (const leadId of [...leads]) {
                // Re-check settled-idle right before committing in case a new message arrived.
                if (!this.#app.isSettledIdle(workerId)) {
                    return;
                }

                const snap = await this.#app.harness.snapshot(DelegationDoc, leadId, context);
                const record = snap?.handoffs?.[workerKey];

                if (
                    record === undefined ||
                    (record.status === status && record.activeWake === undefined)
                ) {
                    continue;
                }

                await this.#app.harness.commit(async (tx) => {
                    if (!this.#app.isSettledIdle(workerId)) {
                        return;
                    }

                    // Confirm durably inside the commit that no run or queued input is active on the worker,
                    // preventing premature settlement if an admission publication has not reached memory yet.
                    const live = await tx.doc(LiveDoc, workerId);
                    const inbox = await tx.doc(InboxDoc, workerId);

                    if (live.run !== undefined || inbox.items.length > 0) {
                        return;
                    }

                    const doc = await tx.doc(DelegationDoc, leadId);

                    markHandoffSettled(doc, workerKey, status, this.#app.now());
                }, context);
            }
        } catch (error) {
            if (!this.#app.isClosingError(error)) {
                this.#app.log(`delegation settled check failed: ${describe(error)}`);
            }
        }
    }

    /** Formats a pending plan for relay delivery (inline, `plan-<id>.md` attachment, or `web_only`). */
    async preparePlanForRelay(
        id: ConversationId,
        planId: string,
        options: { supportsFiles: boolean; maxCoverChars?: number },
    ): Promise<RelayPlanPayload & { plan: DelegationPlan }> {
        return this.#app.harness.commit(async (tx) => {
            const refsDoc = await tx.doc(RequestRefsDoc, id);
            const delegationDoc = await tx.doc(DelegationDoc, id);
            const plan = delegationDoc.plans?.[planId];

            if (plan === undefined) {
                throw new HttpError(404, `Unknown delegation plan "${planId}".`);
            }

            const pinnedIds =
                plan.pinnedOwnRefs
                    ?.map((item) => item.entryId)
                    .filter((entryId): entryId is number => entryId !== undefined) ?? [];
            const { entryTexts } = await prepareStateInTx(tx, id, refsDoc, pinnedIds);
            const resolved =
                plan.requestRefs.length > 0
                    ? resolvePlanMessages(
                          plan,
                          refsDoc,
                          delegationDoc,
                          (entryId) => entryTexts.get(entryId),
                          (userId) => this.#app.config.userById(userId)?.role,
                      ).messages
                    : [];
            const payload = preparePlanForRelay(plan, resolved, options);

            return JSON.parse(JSON.stringify({ ...payload, plan })) as RelayPlanPayload & {
                plan: DelegationPlan;
            };
        }, context);
    }

    /** Records a verified relay delivery receipt on a delegation plan. */
    async confirmPlanRelay(
        id: ConversationId,
        planId: string,
        receipt: {
            connector: string;
            routeRevision: string;
            channel: string;
            thread?: string;
            msgId?: string;
            deliveryMode: "inline" | "attachment" | "web_only";
            attachmentsConfirmed: boolean;
            sentAt?: number;
        },
    ): Promise<DelegationPlan> {
        return this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(DelegationDoc, id);
            const updated = confirmPlanRelay(doc, planId, {
                ...receipt,
                sentAt: receipt.sentAt ?? this.#app.now(),
            });

            return JSON.parse(JSON.stringify(updated)) as DelegationPlan;
        }, context);
    }

    /**
     * Evaluates an inbound relay message as a plan approve/cancel decision and atomically commits
     * both the plan state transition and its durable wake submission in one transaction.
     */
    async decidePlanFromRelay(
        id: ConversationId,
        input: Omit<RelayPlanDecisionInput, "now"> & { eventId?: string },
    ): Promise<RelayPlanDecisionOutcome> {
        const ownerUser = this.#app.config.userById(input.ownerUserId);

        if (ownerUser === undefined) {
            return { handled: false };
        }

        try {
            this.#app.requireSee(ownerUser, id);
            this.#app.requireSteerIn(id, ownerUser);
            await this.#app.requireDriver(id, ownerUser);
        } catch {
            // Another person currently holds driver lock or access changed: do not decide plans from relay.
            return { handled: false };
        }

        const snap = await this.#app.harness.snapshot(DelegationDoc, id, context);

        if (snap === undefined) {
            return { handled: false };
        }

        const eventId =
            typeof input.eventId === "string" && input.eventId.trim() !== ""
                ? input.eventId.trim()
                : undefined;

        if (eventId !== undefined) {
            const previous = snap.relayDecisions?.[eventId];

            if (previous !== undefined) {
                return {
                    handled: true,
                    planId: previous.planId,
                    decision: previous.decision,
                    reply: previous.reply,
                    wakeMessage: previous.wakeMessage,
                };
            }
        }

        const preview = decidePlanFromRelay(JSON.parse(JSON.stringify(snap)) as DelegationState, {
            ...input,
            now: this.#app.now(),
        });

        if (!preview.handled || preview.refused === true) {
            return preview;
        }

        const wakeRequestId = `delegation-plan-${preview.planId}-${preview.decision}`;
        let committed:
            Extract<RelayPlanDecisionOutcome, { handled: true; refused?: false }> | undefined;
        let committedOwner: User | undefined;
        let alreadyDecided = false;

        const verifyLiveOwner = async (tx: Tx): Promise<User> => {
            const liveOwner = this.#app.config.userById(input.ownerUserId);

            if (liveOwner === undefined) {
                throw new RelayDecisionFallbackError({ handled: false });
            }

            try {
                this.#app.requireSee(liveOwner, id);
                this.#app.requireSteerIn(id, liveOwner);
                await this.#app.requireDriver(id, liveOwner, tx);
            } catch {
                throw new RelayDecisionFallbackError({ handled: false });
            }

            return liveOwner;
        };

        const applyRelayDecision = async (tx: Tx): Promise<void> => {
            const liveOwner = await verifyLiveOwner(tx);
            const doc = await tx.doc(DelegationDoc, id);

            if (eventId !== undefined) {
                const previous = doc.relayDecisions?.[eventId];

                if (previous !== undefined) {
                    throw new RelayDecisionFallbackError({
                        handled: true,
                        planId: previous.planId,
                        decision: previous.decision,
                        reply: previous.reply,
                        wakeMessage: previous.wakeMessage,
                    });
                }
            }

            const now = this.#app.now();
            const actual = decidePlanFromRelay(doc, { ...input, now });

            if (
                !actual.handled ||
                actual.refused === true ||
                actual.planId !== preview.planId ||
                actual.decision !== preview.decision
            ) {
                throw new RelayDecisionFallbackError(actual);
            }

            if (eventId !== undefined) {
                if (doc.relayDecisions === undefined) {
                    doc.relayDecisions = {};
                }

                doc.relayDecisions[eventId] = {
                    planId: actual.planId,
                    decision: actual.decision,
                    reply: actual.reply,
                    wakeMessage: actual.wakeMessage,
                    at: now,
                };

                const keys = Object.keys(doc.relayDecisions);

                if (keys.length > 32) {
                    const oldest = keys.sort(
                        (a, b) =>
                            (doc.relayDecisions![a]?.at ?? 0) - (doc.relayDecisions![b]?.at ?? 0),
                    );

                    for (const key of oldest.slice(0, keys.length - 32)) {
                        delete doc.relayDecisions[key];
                    }
                }
            }

            committed = actual;
            committedOwner = liveOwner;
            alreadyDecided = false;
        };

        const checkExistingRelayDecision = async (tx: Tx): Promise<void> => {
            const liveOwner = await verifyLiveOwner(tx);
            const doc = await tx.doc(DelegationDoc, id);

            if (eventId !== undefined) {
                const previous = doc.relayDecisions?.[eventId];

                if (previous !== undefined) {
                    committed = {
                        handled: true,
                        planId: previous.planId,
                        decision: previous.decision,
                        reply: previous.reply,
                        wakeMessage: previous.wakeMessage,
                    };
                    committedOwner = liveOwner;
                    alreadyDecided = true;

                    return;
                }
            }

            throw new RelayDecisionFallbackError({ handled: false });
        };

        try {
            await this.#app.commands.submit(
                id,
                ownerUser,
                { text: preview.wakeMessage, requestId: wakeRequestId, mode: "followUp" },
                undefined,
                undefined,
                undefined,
                applyRelayDecision,
                {
                    authoritative: false,
                    serverRequest: true,
                    onExisting: checkExistingRelayDecision,
                },
            );
        } catch (error) {
            if (error instanceof RelayDecisionFallbackError) {
                return error.outcome;
            }

            throw error;
        }

        if (committed === undefined || committedOwner === undefined) {
            return { handled: false };
        }

        if (!alreadyDecided) {
            const verbPast = committed.decision === "approve" ? "approved" : "cancelled";

            await this.#app.collab.activity(
                id,
                committedOwner,
                `${verbPast} delegation plan ${committed.planId} via relay`,
            );
        }

        return committed;
    }

    /** Returns current active handoffs and recent delegation plans for `delegation(action: "status")`. */
    async status(id: ConversationId): Promise<{
        confirmNotes: boolean;
        handoffs: HandoffRecord[];
        plans: DelegationPlan[];
    }> {
        await this.reconcileAntigravityHandoffs(id);
        await this.reconcilePeerWorkerHandoffs(id);

        const doc = await this.#app.harness.snapshot(DelegationDoc, id, context);

        return {
            confirmNotes: this.confirmNotesEnabled(),
            handoffs: Object.values(doc?.handoffs ?? {}).sort((a, b) => b.startedAt - a.startedAt),
            plans: Object.values(doc?.plans ?? {}).sort((a, b) => b.proposedAt - a.proposedAt),
        };
    }

    /** Resolves and caches plan request texts for `Room` without async calls during synchronous `Room.push`. */
    async loadPlanRequests(
        id: ConversationId,
        doc: DelegationState | undefined,
    ): Promise<Map<string, DelegationCardRequest[]>> {
        const result = new Map<string, DelegationCardRequest[]>();
        const plans = Object.values(doc?.plans ?? {}).filter(
            (plan) =>
                plan.status === "pending" ||
                (plan.status === "approved" &&
                    plan.slots.some(
                        (slot) => slot.status === "pending" || slot.status === "running",
                    )),
        );

        if (plans.length === 0) {
            return result;
        }

        await this.#app.harness.commit(async (tx) => {
            const freshRefs = await tx.doc(RequestRefsDoc, id);
            const freshDelegation = await tx.doc(DelegationDoc, id);
            const extraEntryIds = [
                ...new Set(
                    plans.flatMap(
                        (plan) =>
                            plan.pinnedOwnRefs
                                ?.map((item) => item.entryId)
                                .filter((entryId): entryId is number => entryId !== undefined) ??
                            [],
                    ),
                ),
            ];
            const { entryTexts } = await prepareStateInTx(tx, id, freshRefs, extraEntryIds);

            for (const plan of plans) {
                if (plan.requestRefs.length === 0) {
                    result.set(plan.id, []);
                    continue;
                }

                try {
                    const resolved = resolvePlanMessages(
                        plan,
                        freshRefs,
                        freshDelegation,
                        (entryId) => entryTexts.get(entryId),
                        (userId) => this.#app.config.userById(userId)?.role,
                    ).messages;

                    result.set(
                        plan.id,
                        toCardRequests(
                            redactResolvedMessages(resolved, (v) => this.#app.hidden.replace(v, id))
                                .messages,
                        ),
                    );
                } catch {
                    // Omit from map so projectPlansSync marks requestsUnavailable and withholds approval.
                }
            }
        }, context);

        return result;
    }

    /** Synchronously projects cached plan requests and per-user capabilities for `Room.push`. */
    projectPlansSync(
        doc: DelegationState | undefined,
        requestsByPlan: ReadonlyMap<string, DelegationCardRequest[]>,
        user: User,
        conversationId?: ConversationId,
    ): RoomDelegationPlanView[] {
        const plans = Object.values(doc?.plans ?? {}).filter(
            (plan) =>
                plan.status === "pending" ||
                (plan.status === "approved" &&
                    plan.slots.some(
                        (slot) => slot.status === "pending" || slot.status === "running",
                    )),
        );

        if (plans.length === 0) {
            return [];
        }

        const now = this.#app.now();
        const role = user.role;
        const isUnscopedOwner = role === "owner" && user.sessions === undefined;
        const canSteer =
            conversationId !== undefined
                ? this.#app.maySteerConversation(conversationId, user)
                : role === "owner" || role === "guest";
        const out: RoomDelegationPlanView[] = [];

        for (const plan of plans.sort((a, b) => b.proposedAt - a.proposedAt)) {
            if (plan.status === "pending" && now > plan.expiresAt) {
                continue;
            }

            const loadedRequests = requestsByPlan.get(plan.id);
            const requestsUnavailable = plan.requestRefs.length > 0 && loadedRequests === undefined;
            const isDecider =
                canSteer &&
                (plan.ownerOnly === true
                    ? isUnscopedOwner
                    : isUnscopedOwner || user.id === plan.requestedBy);
            const canApprove = plan.status === "pending" && isDecider && !requestsUnavailable;
            const canCancel =
                (plan.status === "pending" || plan.status === "approved") &&
                canSteer &&
                (isUnscopedOwner || user.id === plan.requestedBy);

            out.push({
                id: plan.id,
                status: plan.status,
                summary: plan.summary,
                planHash: plan.planHash,
                ...(plan.ownerOnly === true ? { ownerOnly: true } : {}),
                ...(plan.duplicateWarning === undefined
                    ? {}
                    : { duplicateWarning: plan.duplicateWarning }),
                proposedAt: plan.proposedAt,
                expiresAt: plan.expiresAt,
                ...(plan.decidedAt === undefined ? {} : { decidedAt: plan.decidedAt }),
                ...(plan.decidedByName === undefined ? {} : { decidedByName: plan.decidedByName }),
                ...(plan.decidedVia === undefined ? {} : { decidedVia: plan.decidedVia }),
                canApprove,
                canCancel,
                ...(requestsUnavailable ? { requestsUnavailable: true as const } : {}),
                requests: loadedRequests ?? [],
                slots: plan.slots.map((slot) => ({
                    slot: slot.slot,
                    target: slot.target,
                    title: slot.title,
                    ...(slot.request === undefined ? {} : { request: slot.request }),
                    ...(slot.notes === undefined ? {} : { notes: slot.notes }),
                    ...(slot.dependsOn === undefined ? {} : { dependsOn: slot.dependsOn }),
                    ...(slot.on === undefined ? {} : { on: slot.on }),
                    ...(slot.model === undefined ? {} : { model: slot.model }),
                    ...(slot.thinking === undefined ? {} : { thinking: slot.thinking }),
                    ...(slot.folder === undefined ? {} : { folder: slot.folder }),
                    ...(slot.worktree === true ? { worktree: true } : {}),
                    status: slot.status,
                    ...(slot.retries === undefined ? {} : { retries: slot.retries }),
                })),
                ...(plan.relay === undefined
                    ? {}
                    : {
                          relay: {
                              connector: plan.relay.connector,
                              deliveryMode: plan.relay.deliveryMode,
                              deliveredFull: plan.relay.deliveredFull,
                          },
                      }),
            });
        }

        return out;
    }

    /** Prepares a Step 1 helper (`subagent`) envelope with bounded background context. */
    async prepareHelper(id: ConversationId, request: HelperRequest): Promise<HelperResult> {
        return this.#app.harness.commit(async (tx) => {
            const refsDoc = await tx.doc(RequestRefsDoc, id);
            const delegationDoc = await tx.doc(DelegationDoc, id);
            const { visibleRefs, entryTexts } = await prepareStateInTx(tx, id, refsDoc);

            return JSON.parse(
                JSON.stringify(
                    prepareHelper(refsDoc, delegationDoc, {
                        ...request,
                        visibleRefs,
                        readEntryText: (entryId) => entryTexts.get(entryId),
                        currentRoleOf: (userId) => this.#app.config.userById(userId)?.role,
                    }),
                ),
            ) as HelperResult;
        }, context);
    }

    /** Applies a destination conversation's hidden-value policy to a prepared handoff (envelope, messages, notes, inherited). */
    finalizeHandoffForDestination(targetId: ConversationId, result: HandoffResult): HandoffResult {
        return finalizeHandoffForDestination(result, (value) =>
            this.#app.hidden.replace(value, targetId),
        );
    }

    /** Applies a destination conversation's hidden-value policy to a prepared follow-up (envelope, updates, notes, inherited). */
    finalizeFollowUpForDestination(
        targetId: ConversationId,
        result: FollowUpResult,
    ): FollowUpResult {
        return finalizeFollowUpForDestination(result, (value) =>
            this.#app.hidden.replace(value, targetId),
        );
    }

    /** Applies a conversation's hidden-value policy to a prepared helper (envelope, context messages, task). */
    finalizeHelperForDestination(targetId: ConversationId, result: HelperResult): HelperResult {
        return finalizeHelperForDestination(result, (value) =>
            this.#app.hidden.replace(value, targetId),
        );
    }

    /** Applies a conversation's hidden-value policy to server-authored card metadata. */
    redactCard(conversationId: ConversationId, card: DelegationCardData): DelegationCardData {
        return redactDelegationCard(card, (value) =>
            this.#app.hidden.replace(value, conversationId),
        );
    }

    /** Stores initial inherited provenance on a newly delegated worker session, redacted for the target. */
    async setInherited(targetId: ConversationId, inherited: InheritedProvenance): Promise<void> {
        const safeInherited = redactInheritedProvenance(inherited, (value) =>
            this.#app.hidden.replace(value, targetId),
        );

        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(DelegationDoc, targetId);

            doc.inherited = safeInherited;
        }, context);
    }

    /** Appends follow-up human updates onto a delegated worker's inherited provenance, redacted for the target. */
    async appendInherited(
        targetId: ConversationId,
        additions: readonly ResolvedMessage[],
    ): Promise<void> {
        if (additions.length === 0) {
            return;
        }

        const { messages: safeAdditions } = redactResolvedMessages(additions, (value) =>
            this.#app.hidden.replace(value, targetId),
        );

        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(DelegationDoc, targetId);

            doc.inherited = mergeInherited(doc.inherited, safeAdditions, this.#app.now());
        }, context);
    }

    /** Lists visible human request refs in a conversation (for diagnostics and UI metadata). */
    async listRefs(id: ConversationId): Promise<RequestRefSource[]> {
        return this.#app.harness.commit(async (tx) => {
            const refsDoc = await tx.doc(RequestRefsDoc, id);
            const delegationDoc = await tx.doc(DelegationDoc, id);
            const { entryTexts } = await prepareStateInTx(tx, id, refsDoc);
            const out: RequestRefSource[] = [];

            for (const msg of delegationDoc.inherited?.messages ?? []) {
                out.push({
                    ref: msg.ref,
                    from: msg.from,
                    role: msg.role,
                    channel: msg.channel,
                    ...(msg.connector === undefined ? {} : { connector: msg.connector }),
                    at: msg.at,
                    preview: msg.text.replace(/\s+/g, " ").trim().slice(0, 140),
                    attachmentCount: msg.attachmentCount,
                    ...(msg.cut === true ? { cut: true } : {}),
                    ...(msg.expanded === true ? { expanded: true } : {}),
                    ...(msg.redacted === true ? { redacted: true } : {}),
                    ...(msg.trimmed === true ? { trimmed: true } : {}),
                    ...(msg.normalized === true ? { normalized: true } : {}),
                    ...(msg.omittedContext === true ? { omittedContext: true } : {}),
                });
            }

            for (const item of refsDoc.items) {
                if (item.entryId === undefined) {
                    continue;
                }

                const raw = entryTexts.get(item.entryId);

                if (raw === undefined) {
                    continue;
                }

                const liveRole = this.#app.config.userById(item.by)?.role;
                const role: DelegationRole =
                    item.role === "owner" && liveRole !== "owner" ? "guest" : item.role;
                const body = raw.slice(item.textStart, item.textEnd);

                out.push({
                    ref: item.ref,
                    from: item.name,
                    role,
                    channel: item.channel,
                    ...(item.connector === undefined ? {} : { connector: item.connector }),
                    at: item.at,
                    preview: body.replace(/\s+/g, " ").trim().slice(0, 140),
                    attachmentCount: item.attachmentCount,
                    ...(item.cut === true ? { cut: true } : {}),
                    ...(item.expanded === true ? { expanded: true } : {}),
                    ...(item.redacted === true ? { redacted: true } : {}),
                    ...(item.trimmed === true ? { trimmed: true } : {}),
                    ...(item.normalized === true ? { normalized: true } : {}),
                    ...(item.omittedContext === true ? { omittedContext: true } : {}),
                });
            }

            return out;
        }, context);
    }
}
