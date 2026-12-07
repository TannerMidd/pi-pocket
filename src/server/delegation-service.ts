/**
 * Durable delegation provenance service (Step 1B): atomic `[ref: mN]` stamping at admission,
 * queue/hold/interrupt ref lifecycle rebinding, submission-driven watermark & entry-id tracking,
 * fork-safe entry resolution, and `host.delegation` operations over `RequestRefsDoc` and
 * `DelegationDoc`.
 */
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
import {
    allocateRequestRef,
    attachRefEntryId,
    type DelegationRole,
    finalizeFollowUpForDestination,
    finalizeHandoffForDestination,
    finalizeHelperForDestination,
    type FollowUpRequest,
    type FollowUpResult,
    type HandoffRequest,
    type HandoffResult,
    type HelperRequest,
    type HelperResult,
    type InheritedProvenance,
    markAssistantTurnEnded,
    markRequestRefRequeuing,
    mergeInherited,
    prepareFollowUp,
    prepareHandoff,
    prepareHelper,
    rawEntryText,
    rebindRequestRef,
    redactDelegationCard,
    redactInheritedProvenance,
    redactResolvedMessages,
    removeRequestRefByRef,
    removeUnsettledRefBySubmission,
    type RequestRefSource,
    type ResolvedMessage,
    stampWebMessageRef,
} from "./delegation.ts";
import { DelegationDoc, RequestRefsDoc, type RequestRef, type RequestRefsState } from "./docs.ts";
import {
    attachDelegationCard,
    attachInputStamp,
    type DelegationCardData,
    type InputStamp,
    readInputStamp,
} from "./entry-format.ts";
import { describe, HttpError } from "./errors.ts";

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

    constructor(app: PocketApp) {
        this.#app = app;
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
            afterAdmit?: () => void;
            delegationCard?: DelegationCardData;
            inheritedAdditions?: readonly ResolvedMessage[];
        },
    ): Promise<AdmitResult> {
        const id = conversation.id;
        const existing = await tx.submissionByRequest(id, draft.requestId);

        if (existing !== undefined) {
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
            return JSON.parse(
                JSON.stringify(
                    prepareHandoff(refsDoc, delegationDoc, {
                        ...request,
                        ...(safeNotes === undefined ? {} : { notes: safeNotes }),
                        sourceOrigin: request.sourceOrigin ?? String(id),
                        visibleRefs,
                        readEntryText: (entryId) => entryTexts.get(entryId),
                        currentRoleOf: (userId) => this.#app.config.userById(userId)?.role,
                        now: this.#app.now(),
                    }),
                ),
            ) as HandoffResult;
        }, context);
    }

    /** Prepares a Step 1 follow-up envelope + inherited additions for an existing worker. */
    async prepareFollowUp(id: ConversationId, request: FollowUpRequest): Promise<FollowUpResult> {
        return this.#app.harness.commit(async (tx) => {
            const refsDoc = await tx.doc(RequestRefsDoc, id);
            const delegationDoc = await tx.doc(DelegationDoc, id);
            const { visibleRefs, entryTexts } = await prepareStateInTx(tx, id, refsDoc);

            return JSON.parse(
                JSON.stringify(
                    prepareFollowUp(refsDoc, delegationDoc, {
                        ...request,
                        sourceOrigin: request.sourceOrigin ?? String(id),
                        visibleRefs,
                        readEntryText: (entryId) => entryTexts.get(entryId),
                        currentRoleOf: (userId) => this.#app.config.userById(userId)?.role,
                    }),
                ),
            ) as FollowUpResult;
        }, context);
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
