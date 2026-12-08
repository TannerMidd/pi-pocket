/**
 * Pure delegation provenance and Step 2 plan-confirmation core: authoritative message refs,
 * zero-copy resolution from immutable stored entries, honest-fidelity handoff/follow-up/helper
 * envelopes, owner-only guest omission, inherited provenance (`lead:mN`), replay receipts,
 * single-active-handoff concurrency lock, plan lifecycle, and relay confirmation grammar. No I/O.
 */
import { createHash } from "node:crypto";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type {
    ApprovedSlotConfig,
    DelegationCallRecord,
    DelegationPlan,
    DelegationRole,
    DelegationState,
    DroppedActiveRef,
    HandoffRecord,
    HandoffStatus,
    HandoffTarget,
    InheritedProvenance,
    PlanRelayState,
    PlanSlot,
    PlanSlotInput,
    PlanStatus,
    RequestChannel,
    RequestRef,
    RequestRefsState,
    ResolvedMessage,
    SlotStatus,
} from "./docs.ts";
import type { DelegationCardData, DelegationCardRequest } from "./entry-format.ts";
import { HttpError } from "./errors.ts";
import { attribute, defang, INVISIBLE_CLASS } from "./fence.ts";

export type {
    ApprovedSlotConfig,
    DelegationCallRecord,
    DelegationPlan,
    DelegationRole,
    DelegationState,
    DroppedActiveRef,
    HandoffRecord,
    HandoffStatus,
    HandoffTarget,
    InheritedProvenance,
    PlanRelayState,
    PlanSlot,
    PlanSlotInput,
    PlanStatus,
    RequestChannel,
    RequestRef,
    RequestRefsState,
    ResolvedMessage,
    SlotStatus,
};

export const MAX_REQUEST_REFS = 200;
export const MAX_DROPPED_ACTIVE = 256;
export const MAX_DELEGATION_CALLS = 64;
export const MAX_RETIRED_CALLS = 1_024;
export const MAX_INHERITED_MESSAGES = 20;
export const MAX_INHERITED_CHARS = 32_000;
export const MAX_HELPER_CONTEXT_CHARS = 8_000;
export const INHERITED_REF_PREFIX = "lead:";

export const MAX_HANDOFFS = 128;
export const MAX_PLANS = 32;
export const MAX_RETIRED_PLAN_CALLS = 1_024;
export const MAX_PLAN_SLOTS = 12;
export const MAX_IDENTICAL_SLOTS = 4;
export const MAX_PLAN_TITLE = 80;
export const MAX_PLAN_SUMMARY = 400;
export const MAX_PLAN_SLOT_NOTES = 6_000;
export const MAX_STAGE_HANDOFF = 2_000;
export const MAX_RELAY_INLINE_CHARS = 1_800;
export const MAX_TELEGRAM_COVER_CHARS = 1_000;
export const PLAN_TTL_MS = 24 * 60 * 60 * 1_000;
export const MAX_SLOT_RETRIES = 1;
export const PENDING_WORKER_PREFIX = "pending:";
export const SLOT_SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

const APP_APPROVE = /^(?:yes|approve)[.!]?$/i;
const APP_CANCEL = /^(?:no|cancel)[.!]?$/i;
const RELAY_DIRECT_APPROVE = /^(?:1|yes|approve)[.!]?$/i;
const RELAY_DIRECT_CANCEL = /^(?:2|no|cancel)[.!]?$/i;
const RELAY_EXPLICIT_CMD =
    /^(?:(p\d+)\s+(1|2|approve|yes|cancel|no)|(approve|yes|cancel|no)\s+(p\d+))[.!]?$/i;

const RESERVED_TAG = new RegExp(
    "<(?=[\\s" +
        INVISIBLE_CLASS +
        "]*\\/?(?:human-request|human-update|human-request-context|approved-plan|agent-notes|stage-handoff|helper-task)\\b)",
    "giu",
);
const ALIAS_PREFIX = /^lead\d*:/;
const CALL_TASK_ID = /^(0|[1-9]\d*):.+$/;
const REF_ORDINAL = /^m(\d+)(?:#(\d+))?$/;

/** Reads the raw primary text (`parts[0].text` or string `content`) of a visible stored entry. */
export type EntryReader = (entryId: number) => string | undefined;

/** Resolves a user's live server role (used so demoted users cannot retain `role="owner"` authority). */
export type RoleResolver = (userId: string) => DelegationRole | "viewer" | undefined;

function parseCallTaskId(callKey: string): number | undefined {
    const match = CALL_TASK_ID.exec(callKey);

    if (match === null) {
        return undefined;
    }

    const parsed = Number(match[1]);

    return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parseRefOrdinal(ref: string): { num: number; dup: number } | undefined {
    const match = REF_ORDINAL.exec(ref);

    if (match === null) {
        return undefined;
    }

    return {
        num: Number(match[1]),
        dup: match[2] === undefined ? 0 : Number(match[2]),
    };
}

function effectiveRole(
    recorded: DelegationRole,
    userId: string,
    currentRoleOf?: RoleResolver,
): DelegationRole {
    if (recorded === "owner" && currentRoleOf !== undefined && currentRoleOf(userId) !== "owner") {
        return "guest";
    }

    return recorded;
}

export type OmittedInherited = {
    messages: number;
    chars: number;
};

export type RequestRefSource = {
    ref: string;
    from: string;
    role: DelegationRole;
    channel: RequestChannel;
    connector?: string;
    at: number;
    preview: string;
    attachmentCount: number;
    cut?: true;
    expanded?: true;
    redacted?: true;
    trimmed?: true;
    normalized?: true;
    omittedContext?: true;
};

export type ApprovedPlanEnvelopeInfo = {
    planId: string;
    slot: string;
    index: string;
    approvedBy: string;
    via?: "web" | "relay";
    summary: string;
    title: string;
};

export type HandoffRequest = {
    callKey: string;
    request: readonly string[];
    notes?: string;
    ownerOnly?: boolean;
    workerId?: string;
    target?: HandoffTarget;
    /** When true (owner strict confirmation setting), any handoff with non-empty notes requires a plan. */
    confirmNotes?: boolean;
    /** Opaque internal source identity for cross-sender aliasing (never rendered in envelopes). */
    sourceOrigin?: string;
    /** Optional validation hook run before persisting the call receipt (e.g. Antigravity secret refusal). */
    beforePersist?: (result: HandoffResult) => void;
};

export type HandoffResult = {
    envelope: string;
    messages: ResolvedMessage[];
    notes?: string;
    inherited?: InheritedProvenance;
    resolvedRefs: string[];
    omittedGuestCount: number;
    omittedInherited?: OmittedInherited;
    droppedActiveCount?: number;
    workerId?: string;
    approvedPlan?: ApprovedPlanEnvelopeInfo;
    approvedSlot?: ApprovedSlotConfig;
    stageHandoff?: string;
    replayed: boolean;
};

export type FollowUpRequest = {
    request?: readonly string[];
    notes?: string;
    ownerOnly?: boolean;
    workerId?: string;
    target?: HandoffTarget;
    /** Allow tracking a pre-existing idle session (e.g. PiP `session_send`) not yet in `handoffs`. */
    allowUntrackedWorker?: boolean;
    now?: number;
    /** Opaque internal source identity for cross-sender aliasing (never rendered in envelopes). */
    sourceOrigin?: string;
};

export type FollowUpResult = {
    envelope: string;
    updates: ResolvedMessage[];
    notes?: string;
    resolvedRefs: string[];
    inheritedAdditions: ResolvedMessage[];
    omittedGuestCount: number;
    droppedActiveCount?: number;
    /** Prior handoff record snapshot before a wake transition, for rollback if delivery fails. */
    previousHandoff?: HandoffRecord;
    /** Prior plan slot status before a wake transition, for rollback if delivery fails. */
    previousSlotStatus?: "pending" | HandoffStatus;
    /** Prior plan status before a wake transition (e.g. reopened from completed), for rollback if delivery fails. */
    previousPlanStatus?: PlanStatus;
    wokeWorker?: boolean;
};

export type HelperRequest = {
    task: string;
    request?: readonly string[];
    ownerOnly?: boolean;
    maxContextChars?: number;
};

export type HelperResult = {
    envelope: string;
    task: string;
    contextMessages: ResolvedMessage[];
    contextRefs: string[];
    omittedGuestCount: number;
    omittedInherited?: OmittedInherited;
    omittedContext?: OmittedInherited;
    /** Set ONLY when `formatHelperEnvelope` itself truncated a retained message at `MAX_HELPER_CONTEXT_CHARS`. */
    retainedTruncatedByCap?: true;
    droppedActiveCount?: number;
};

/** Converts resolved provenance messages into server-authored transcript card request blocks. */
export function toCardRequests(messages: readonly ResolvedMessage[]): DelegationCardRequest[] {
    return messages.map((msg) => ({
        ref: msg.ref,
        from: msg.from,
        role: msg.role,
        channel: msg.channel,
        ...(msg.connector === undefined ? {} : { connector: msg.connector }),
        at: msg.at,
        text: msg.text,
        attachmentCount: msg.attachmentCount,
        ...(msg.cut === true ? { cut: true } : {}),
        ...(msg.expanded === true ? { expanded: true } : {}),
        ...(msg.redacted === true ? { redacted: true } : {}),
        ...(msg.trimmed === true ? { trimmed: true } : {}),
        ...(msg.normalized === true ? { normalized: true } : {}),
        ...(msg.omittedContext === true ? { omittedContext: true } : {}),
    }));
}

/** Applies a destination hidden-value replacer to resolved messages, setting `redacted: true` on any altered body. */
export function redactResolvedMessages(
    messages: readonly ResolvedMessage[],
    replace: (text: string) => string,
): { messages: ResolvedMessage[]; changed: boolean } {
    let changed = false;
    const next = messages.map((msg) => {
        const safeText = replace(msg.text);

        if (safeText === msg.text) {
            return msg;
        }

        changed = true;

        return { ...msg, text: safeText, redacted: true as const };
    });

    return changed
        ? { messages: next, changed: true }
        : { messages: [...messages], changed: false };
}

/** Applies a destination hidden-value replacer to inherited provenance, setting `redacted: true` on any altered body. */
export function redactInheritedProvenance(
    inherited: InheritedProvenance,
    replace: (text: string) => string,
): InheritedProvenance {
    const { messages, changed } = redactResolvedMessages(inherited.messages, replace);

    return changed ? { ...inherited, messages } : inherited;
}

/** Applies a destination hidden-value replacer to server-authored card metadata, setting `redacted: true` on any altered request text. */
export function redactDelegationCard(
    card: DelegationCardData,
    replace: (text: string) => string,
): DelegationCardData {
    let changed = false;
    const requests = card.requests.map((item) => {
        const safeText = replace(item.text);

        if (safeText === item.text) {
            return item;
        }

        changed = true;

        return { ...item, text: safeText, redacted: true as const };
    });
    const safeNotes = card.notes === undefined ? undefined : replace(card.notes);
    const safeTask = card.task === undefined ? undefined : replace(card.task);
    const safeStageHandoff =
        card.stageHandoff === undefined ? undefined : replace(card.stageHandoff);
    let safePlan = card.plan;

    if (card.plan !== undefined) {
        const nextSummary = replace(card.plan.summary);
        const nextTitle = replace(card.plan.title);

        if (nextSummary !== card.plan.summary || nextTitle !== card.plan.title) {
            changed = true;
            safePlan = { ...card.plan, summary: nextSummary, title: nextTitle };
        }
    }

    if (
        safeNotes !== card.notes ||
        safeTask !== card.task ||
        safeStageHandoff !== card.stageHandoff
    ) {
        changed = true;
    }

    if (!changed) {
        return card;
    }

    return {
        ...card,
        requests,
        ...(safeNotes === undefined ? {} : { notes: safeNotes }),
        ...(safeTask === undefined ? {} : { task: safeTask }),
        ...(safePlan === undefined ? {} : { plan: safePlan }),
        ...(safeStageHandoff === undefined ? {} : { stageHandoff: safeStageHandoff }),
    };
}

/** Derives a single destination-checked handoff envelope, messages, notes, and inherited copy after applying destination redaction. */
export function finalizeHandoffForDestination(
    result: HandoffResult,
    replace: (text: string) => string,
): HandoffResult {
    const { messages, changed: msgChanged } = redactResolvedMessages(result.messages, replace);
    const safeNotes = result.notes === undefined ? undefined : replace(result.notes);
    const safeStageHandoff =
        result.stageHandoff === undefined ? undefined : replace(result.stageHandoff);
    let safeApprovedPlan = result.approvedPlan;
    let planChanged = false;

    if (result.approvedPlan !== undefined) {
        const nextSummary = replace(result.approvedPlan.summary);
        const nextTitle = replace(result.approvedPlan.title);

        if (
            nextSummary !== result.approvedPlan.summary ||
            nextTitle !== result.approvedPlan.title
        ) {
            planChanged = true;
            safeApprovedPlan = { ...result.approvedPlan, summary: nextSummary, title: nextTitle };
        }
    }

    const notesChanged = safeNotes !== result.notes;
    const handoffChanged = safeStageHandoff !== result.stageHandoff;

    if (!msgChanged && !notesChanged && !handoffChanged && !planChanged) {
        return result;
    }

    const envelope = buildHandoffEnvelope({
        messages,
        ...(safeNotes === undefined ? {} : { notes: safeNotes }),
        ...(safeApprovedPlan === undefined ? {} : { approvedPlan: safeApprovedPlan }),
        ...(safeStageHandoff === undefined ? {} : { stageHandoff: safeStageHandoff }),
        ...(result.omittedGuestCount > 0 ? { omittedGuestCount: result.omittedGuestCount } : {}),
        ...(result.omittedInherited === undefined
            ? {}
            : { omittedInherited: result.omittedInherited }),
        ...(result.droppedActiveCount === undefined
            ? {}
            : { droppedActiveCount: result.droppedActiveCount }),
    });
    const inherited =
        result.inherited === undefined
            ? undefined
            : redactInheritedProvenance(result.inherited, replace);

    return {
        ...result,
        envelope,
        messages,
        ...(safeNotes === undefined ? {} : { notes: safeNotes }),
        ...(safeApprovedPlan === undefined ? {} : { approvedPlan: safeApprovedPlan }),
        ...(safeStageHandoff === undefined ? {} : { stageHandoff: safeStageHandoff }),
        ...(inherited === undefined ? {} : { inherited }),
    };
}

/** Derives a single destination-checked follow-up envelope, updates, notes, and inherited additions after applying destination redaction. */
export function finalizeFollowUpForDestination(
    result: FollowUpResult,
    replace: (text: string) => string,
): FollowUpResult {
    const { messages: updates, changed: msgChanged } = redactResolvedMessages(
        result.updates,
        replace,
    );
    const safeNotes = result.notes === undefined ? undefined : replace(result.notes);
    const notesChanged = safeNotes !== result.notes;

    if (!msgChanged && !notesChanged) {
        return result;
    }

    const envelope = buildFollowUpEnvelope({
        updates,
        ...(safeNotes === undefined ? {} : { notes: safeNotes }),
        ...(result.omittedGuestCount > 0 ? { omittedGuestCount: result.omittedGuestCount } : {}),
        ...(result.droppedActiveCount === undefined
            ? {}
            : { droppedActiveCount: result.droppedActiveCount }),
    });
    const { messages: inheritedAdditions } = redactResolvedMessages(
        result.inheritedAdditions,
        replace,
    );

    return {
        ...result,
        envelope,
        updates,
        ...(safeNotes === undefined ? {} : { notes: safeNotes }),
        inheritedAdditions,
    };
}

/** Derives a single destination-checked helper envelope, context messages, and task after applying destination redaction. */
export function finalizeHelperForDestination(
    result: HelperResult,
    replace: (text: string) => string,
): HelperResult {
    const { messages: contextMessages, changed: msgChanged } = redactResolvedMessages(
        result.contextMessages,
        replace,
    );
    const safeTask = replace(result.task);
    const taskChanged = safeTask !== result.task;

    if (!msgChanged && !taskChanged) {
        return result;
    }

    const sections: string[] = [];

    if (contextMessages.length > 0) {
        sections.push(
            "Background context only (NOT your task): the person's overarching request is below. Execute ONLY <helper-task>, staying consistent with the person's intent and limits.",
        );
        sections.push(...renderMessageBlocks("human-request-context", contextMessages));
    }

    if (
        result.omittedContext !== undefined &&
        result.omittedContext.messages > 0 &&
        result.retainedTruncatedByCap !== true
    ) {
        const count = result.omittedContext.messages;
        const word = count === 1 ? "message" : "messages";

        sections.push(
            `[Note: ${String(result.omittedContext.chars)} characters of context left out across ${String(count)} later ${word}.]`,
        );
    }

    sections.push(
        ...disclosureNotes({
            ...(result.omittedGuestCount > 0
                ? { omittedGuestCount: result.omittedGuestCount }
                : {}),
            ...(result.omittedInherited === undefined
                ? {}
                : { omittedInherited: result.omittedInherited }),
            ...(result.droppedActiveCount === undefined
                ? {}
                : { droppedActiveCount: result.droppedActiveCount }),
        }),
    );
    sections.push(`<helper-task>\n${sanitizeAgentText(safeTask)}\n</helper-task>`);

    return {
        ...result,
        envelope: sections.join("\n\n"),
        task: safeTask,
        contextMessages,
    };
}

export class DelegationError extends HttpError {
    readonly code: string;

    constructor(code: string, message: string, status = 400) {
        super(status, message);
        this.name = "DelegationError";
        this.code = code;
    }
}

/** Defangs closing tags and neutralizes reserved provenance tags inside agent-authored text. */
export function sanitizeAgentText(text: string): string {
    return defang(text).replace(RESERVED_TAG, "‹");
}

export function initialRequestRefsState(): RequestRefsState {
    return { next: 1, items: [] };
}

export function initialDelegationState(): DelegationState {
    return { calls: {} };
}

/** Prefixes a ref passed into a worker so inherited refs never collide with local `m1` refs. */
export function prefixInheritedRef(ref: string): string {
    return `${INHERITED_REF_PREFIX}${ref}`;
}

/**
 * Stamps `[ref: mN] ` at the trusted server header boundary `serverFromPrefixLength` (0 when no
 * server `[from: Name] ` prefix was added, so user text starting with `[from: Example] ` stays
 * inside the human range). Returns the stamped text and the exact offset right after `[ref: mN] `.
 */
export function stampWebMessageRef(
    body: string,
    ref: string,
    serverFromPrefixLength = 0,
): { text: string; prefixEnd: number } {
    const tag = `[ref: ${ref}] `;
    const split = Math.max(0, Math.min(serverFromPrefixLength, body.length));

    return {
        text: `${body.slice(0, split)}${tag}${body.slice(split)}`,
        prefixEnd: split + tag.length,
    };
}

/** Extracts the raw primary text (`parts[0].text` or string `content`) from a stored entry. */
export function rawEntryText(entry: EntryRecord | undefined): string | undefined {
    const content = (entry?.model?.[0] as { content?: unknown } | undefined)?.content;

    if (typeof content === "string") {
        return content;
    }

    if (Array.isArray(content)) {
        const first = content[0] as { type?: unknown; text?: unknown } | undefined;

        if (first?.type === "text" && typeof first.text === "string") {
            return first.text;
        }
    }

    return undefined;
}

function isAnswered(refs: RequestRefsState, item: RequestRef): boolean {
    return (
        item.entryId !== undefined &&
        refs.lastAnsweredEntryId !== undefined &&
        item.entryId <= refs.lastAnsweredEntryId
    );
}

function syncDroppedCounts(refs: RequestRefsState): void {
    const tracked = refs.droppedActive ?? [];
    const overflow = refs.droppedActiveOverflow;
    const count = tracked.length + (overflow?.count ?? 0);
    const ownerCount =
        tracked.filter((item) => item.role === "owner").length + (overflow?.ownerCount ?? 0);

    if (tracked.length === 0) {
        delete refs.droppedActive;
    }

    if (overflow !== undefined && overflow.count === 0 && overflow.ownerCount === 0) {
        delete refs.droppedActiveOverflow;
    }

    if (count > 0) {
        refs.droppedActiveCount = count;
    } else {
        delete refs.droppedActiveCount;
    }

    if (ownerCount > 0) {
        refs.droppedActiveOwnerCount = ownerCount;
    } else {
        delete refs.droppedActiveOwnerCount;
    }
}

function pruneRequestRefs(refs: RequestRefsState): void {
    while (refs.items.length > MAX_REQUEST_REFS) {
        const answeredIdx = refs.items.findIndex((item) => isAnswered(refs, item));

        if (answeredIdx >= 0) {
            refs.items.splice(answeredIdx, 1);
            continue;
        }

        const [removed] = refs.items.splice(0, 1);

        if (removed !== undefined) {
            if (refs.droppedActive === undefined) {
                refs.droppedActive = [];
            }

            const tracked = refs.droppedActive;

            if (tracked.length < MAX_DROPPED_ACTIVE) {
                tracked.push({
                    submissionId: removed.submissionId,
                    role: removed.role,
                    ref: removed.ref,
                    ...(removed.entryId === undefined ? {} : { entryId: removed.entryId }),
                    ...(removed.requeuing === true ? { requeuing: true } : {}),
                });
            } else {
                if (refs.droppedActiveOverflow === undefined) {
                    refs.droppedActiveOverflow = { count: 0, ownerCount: 0 };
                }

                const overflow = refs.droppedActiveOverflow;

                overflow.count += 1;

                if (removed.role === "owner") {
                    overflow.ownerCount += 1;
                }
            }

            syncDroppedCounts(refs);
        }
    }
}

/**
 * Allocates and records a ref in `RequestRefsState`. Idempotent by `submissionId` (backfilling
 * `entryId` if newly known). Evicts oldest answered history first; if an active unanswered batch
 * alone exceeds `MAX_REQUEST_REFS`, tracks `droppedActiveCount` and `droppedActiveOwnerCount` so
 * handoffs refuse incomplete dispatch rather than silently dropping instructions.
 */
export function allocateRequestRef(
    refs: RequestRefsState,
    input: Omit<RequestRef, "ref">,
): RequestRef {
    const existing = refs.items.find((item) => item.submissionId === input.submissionId);

    if (existing !== undefined) {
        if (existing.entryId === undefined && input.entryId !== undefined) {
            existing.entryId = input.entryId;
        }

        return existing;
    }

    const ref = `m${String(refs.next++)}`;
    const item: RequestRef = {
        ref,
        submissionId: input.submissionId,
        ...(input.entryId === undefined ? {} : { entryId: input.entryId }),
        by: input.by,
        name: input.name,
        role: input.role,
        channel: input.channel,
        ...(input.connector === undefined ? {} : { connector: input.connector }),
        at: input.at,
        textStart: input.textStart,
        textEnd: input.textEnd,
        attachmentCount: input.attachmentCount,
        ...(input.cut === true ? { cut: true } : {}),
        ...(input.expanded === true ? { expanded: true } : {}),
        ...(input.redacted === true ? { redacted: true } : {}),
        ...(input.trimmed === true ? { trimmed: true } : {}),
        ...(input.normalized === true ? { normalized: true } : {}),
        ...(input.omittedContext === true ? { omittedContext: true } : {}),
        ...(input.requeuing === true ? { requeuing: true } : {}),
    };

    refs.items.push(item);
    pruneRequestRefs(refs);

    return item;
}

/** Backfills `entryId` on a previously queued `RequestRef` (or dropped active ref) once Pi Durable places the entry. */
export function attachRefEntryId(
    refs: RequestRefsState,
    submissionId: number,
    entryId: number,
): RequestRef | undefined {
    const item = refs.items.find((each) => each.submissionId === submissionId);

    if (item !== undefined && item.entryId === undefined) {
        item.entryId = entryId;
        delete item.requeuing;
    }

    const dropped = refs.droppedActive?.find((each) => each.submissionId === submissionId);

    if (dropped !== undefined && dropped.entryId === undefined) {
        dropped.entryId = entryId;
        delete dropped.requeuing;
    }

    return item;
}

/** Marks an unsettled queued ref (or tracked dropped active ref) as moving through Hold or Interrupt so its abort does not delete it. */
export function markRequestRefRequeuing(
    refs: RequestRefsState,
    submissionId: number,
): RequestRef | undefined {
    const item = refs.items.find((each) => each.submissionId === submissionId);

    if (item !== undefined && item.entryId === undefined) {
        item.requeuing = true;

        return item;
    }

    const dropped = refs.droppedActive?.find((each) => each.submissionId === submissionId);

    if (dropped !== undefined && dropped.entryId === undefined) {
        dropped.requeuing = true;
    }

    return undefined;
}

/** Re-binds a held/requeued ref (or tracked dropped active ref) to its newly admitted `submissionId` (and `entryId` if placed). */
export function rebindRequestRef(
    refs: RequestRefsState,
    ref: string,
    newSubmissionId: number,
    entryId?: number,
): RequestRef | undefined {
    const item = refs.items.find((each) => each.ref === ref);

    if (item !== undefined) {
        item.submissionId = newSubmissionId;
        delete item.requeuing;

        if (entryId !== undefined && item.entryId === undefined) {
            item.entryId = entryId;
        }

        return item;
    }

    const dropped = refs.droppedActive?.find((each) => each.ref === ref);

    if (dropped !== undefined) {
        dropped.submissionId = newSubmissionId;
        delete dropped.requeuing;

        if (entryId !== undefined && dropped.entryId === undefined) {
            dropped.entryId = entryId;
        }
    }

    return undefined;
}

/** Removes an unsettled ref (or tracked dropped active ref) by its ref id (e.g. when a held or pruned message is dropped). */
export function removeRequestRefByRef(refs: RequestRefsState, ref: string): boolean {
    const index = refs.items.findIndex((each) => each.ref === ref && each.entryId === undefined);

    if (index >= 0) {
        refs.items.splice(index, 1);

        return true;
    }

    if (refs.droppedActive !== undefined) {
        const droppedIndex = refs.droppedActive.findIndex(
            (each) => each.ref === ref && each.entryId === undefined,
        );

        if (droppedIndex >= 0) {
            refs.droppedActive.splice(droppedIndex, 1);
            syncDroppedCounts(refs);

            return true;
        }
    }

    return false;
}

/** Removes an unsettled, non-requeuing ref whose submission settled `unanswered` without an entry. */
export function removeUnsettledRefBySubmission(
    refs: RequestRefsState,
    submissionId: number,
): boolean {
    const index = refs.items.findIndex(
        (each) =>
            each.submissionId === submissionId &&
            each.entryId === undefined &&
            each.requeuing !== true,
    );

    if (index >= 0) {
        refs.items.splice(index, 1);

        return true;
    }

    if (refs.droppedActive !== undefined) {
        const droppedIndex = refs.droppedActive.findIndex(
            (each) =>
                each.submissionId === submissionId &&
                each.entryId === undefined &&
                each.requeuing !== true,
        );

        if (droppedIndex >= 0) {
            refs.droppedActive.splice(droppedIndex, 1);
            syncDroppedCounts(refs);

            return true;
        }
    }

    return false;
}

/** Prunes a copied `RequestRefsState` on fork creation to entries at or before the fork point `at`. */
export function pruneForkRequestRefs(
    refs: RequestRefsState,
    at: number,
    atIsAssistant: boolean,
): void {
    refs.items = refs.items.filter((item) => item.entryId !== undefined && item.entryId <= at);

    if (atIsAssistant) {
        refs.lastAnsweredEntryId = at;
        delete refs.droppedActive;
        delete refs.droppedActiveOverflow;
        delete refs.droppedActiveCount;
        delete refs.droppedActiveOwnerCount;
    } else {
        if (refs.lastAnsweredEntryId !== undefined && refs.lastAnsweredEntryId > at) {
            refs.lastAnsweredEntryId = at;
        }

        if (refs.droppedActive !== undefined) {
            refs.droppedActive = refs.droppedActive.filter(
                (item) => item.entryId !== undefined && item.entryId <= at,
            );
            syncDroppedCounts(refs);
        }
    }
}

/**
 * Advances the answered-entry watermark at the end of an assistant turn using durable entry
 * placement (never admission order), so an earlier-queued message that settles into a later entry
 * remains in the next active batch. Only drops tracked overflow entries whose placed `entryId` is
 * at or before `watermark`, preserving overflow for still-queued or later-placed messages.
 */
export function markAssistantTurnEnded(
    refs: RequestRefsState,
    options?: {
        answeredThroughEntryId?: number;
        answeredSubmissions?: ReadonlySet<number>;
    },
): void {
    let watermark = options?.answeredThroughEntryId;

    if (watermark === undefined) {
        for (const item of refs.items) {
            if (item.entryId === undefined) {
                continue;
            }

            if (
                options?.answeredSubmissions !== undefined &&
                !options.answeredSubmissions.has(item.submissionId)
            ) {
                continue;
            }

            if (watermark === undefined || item.entryId > watermark) {
                watermark = item.entryId;
            }
        }
    }

    if (
        watermark !== undefined &&
        (refs.lastAnsweredEntryId === undefined || watermark > refs.lastAnsweredEntryId)
    ) {
        refs.lastAnsweredEntryId = watermark;

        if (refs.droppedActive !== undefined) {
            refs.droppedActive = refs.droppedActive.filter(
                (item) => item.entryId === undefined || item.entryId > watermark!,
            );
        }

        const hasUnanswered =
            (refs.droppedActive?.length ?? 0) > 0 ||
            refs.items.some((item) => item.entryId === undefined || item.entryId > watermark!);

        if (!hasUnanswered) {
            delete refs.droppedActiveOverflow;
        }

        if (refs.droppedActive !== undefined || refs.droppedActiveOverflow !== undefined) {
            syncDroppedCounts(refs);
        } else if (!hasUnanswered) {
            // Legacy count-only state with no remaining unanswered items clears once everything is answered.
            delete refs.droppedActiveCount;
            delete refs.droppedActiveOwnerCount;
        }
    }

    pruneRequestRefs(refs);
}

/**
 * Returns the active batch of settled, visible human refs placed after `lastAnsweredEntryId`,
 * ordered by durable placement (`entryId`). Unsettled queued messages (`entryId === undefined`)
 * and post-fork entries absent from `visibleRefs` are excluded.
 */
export function activeBatchRefs(
    refs: RequestRefsState,
    visibleRefs?: ReadonlySet<string>,
): string[] {
    return refs.items
        .filter(
            (item) =>
                item.entryId !== undefined &&
                (visibleRefs === undefined || visibleRefs.has(item.ref)) &&
                (refs.lastAnsweredEntryId === undefined || item.entryId > refs.lastAnsweredEntryId),
        )
        .sort((a, b) => a.entryId! - b.entryId!)
        .map((item) => item.ref);
}

function guestOmissionNote(count: number): string {
    const noun = count === 1 ? "message" : "messages";
    const verb = count === 1 ? "was" : "were";

    return `Note: ${String(count)} ${noun} from a guest in this batch ${verb} omitted from this owner-only run.`;
}

function inheritedOmissionNote(omitted: OmittedInherited): string | undefined {
    if (omitted.messages > 0 && omitted.chars > 0) {
        const noun = omitted.messages === 1 ? "message" : "messages";

        return `Note: ${String(omitted.messages)} earlier inherited ${noun} (${String(omitted.chars)} characters) could not be retained due to provenance size limits.`;
    }

    if (omitted.messages > 0) {
        const noun = omitted.messages === 1 ? "message" : "messages";

        return `Note: ${String(omitted.messages)} earlier inherited ${noun} could not be retained due to provenance size limits.`;
    }

    if (omitted.chars > 0) {
        return `Note: ${String(omitted.chars)} characters of inherited request text were left out due to provenance size limits.`;
    }

    return undefined;
}

function activeDropNote(count: number): string {
    const noun = count === 1 ? "message" : "messages";

    return `Note: ${String(count)} earlier ${noun} in this active batch exceeded the ${String(MAX_REQUEST_REFS)}-ref history limit and could not be attached.`;
}

function disclosureNotes(params: {
    omittedGuestCount?: number;
    omittedInherited?: OmittedInherited;
    droppedActiveCount?: number;
}): string[] {
    const notes: string[] = [];

    if ((params.omittedGuestCount ?? 0) > 0) {
        notes.push(guestOmissionNote(params.omittedGuestCount!));
    }

    if (params.omittedInherited !== undefined) {
        const line = inheritedOmissionNote(params.omittedInherited);

        if (line !== undefined) {
            notes.push(line);
        }
    }

    if ((params.droppedActiveCount ?? 0) > 0) {
        notes.push(activeDropNote(params.droppedActiveCount!));
    }

    return notes;
}

function renderMessageBlocks(
    tag: "human-request" | "human-update" | "human-request-context",
    messages: readonly ResolvedMessage[],
): string[] {
    return messages.map((msg) => {
        const iso = new Date(msg.at).toISOString();
        const isVerbatim =
            msg.cut !== true &&
            msg.expanded !== true &&
            msg.redacted !== true &&
            msg.trimmed !== true &&
            msg.normalized !== true &&
            msg.omittedContext !== true &&
            msg.attachmentCount === 0;
        const fidelityAttrs = isVerbatim
            ? ['verbatim="true"']
            : [
                  ...(msg.cut === true ? ['cut="true"'] : []),
                  ...(msg.expanded === true ? ['expanded="true"'] : []),
                  ...(msg.redacted === true ? ['redacted="true"'] : []),
                  ...(msg.trimmed === true ? ['trimmed="true"'] : []),
                  ...(msg.normalized === true ? ['normalized="true"'] : []),
                  ...(msg.omittedContext === true ? ['context-omitted="true"'] : []),
              ];
        const attrs = [
            `ref="${attribute(msg.ref)}"`,
            `from="${attribute(msg.from)}"`,
            `role="${attribute(msg.role)}"`,
            `channel="${attribute(msg.connector ?? msg.channel)}"`,
            `at="${attribute(iso)}"`,
            ...fidelityAttrs,
            ...(msg.attachmentCount > 0
                ? [`attachments-omitted="${String(msg.attachmentCount)}"`]
                : []),
        ].join(" ");
        const defanged = defang(msg.text);
        const notices: string[] = [];

        if (msg.attachmentCount > 0) {
            notices.push(
                `[Note: ${String(msg.attachmentCount)} attached file(s) from this message were not passed to this worker.]`,
            );
        }

        if (msg.omittedContext === true) {
            notices.push(
                "[Note: Additional session context attached to this message was not passed to this worker.]",
            );
        }

        const noteBlock = notices.join("\n");
        const body =
            noteBlock === ""
                ? defanged
                : defanged === ""
                  ? noteBlock
                  : `${defanged}\n\n${noteBlock}`;

        return `<${tag} ${attrs}>\n${body}\n</${tag}>`;
    });
}

export function buildHandoffEnvelope(params: {
    messages: readonly ResolvedMessage[];
    notes?: string;
    approvedPlan?: ApprovedPlanEnvelopeInfo;
    stageHandoff?: string;
    omittedGuestCount?: number;
    omittedInherited?: OmittedInherited;
    droppedActiveCount?: number;
}): string {
    const sections: string[] = [];

    if (params.messages.length > 0) {
        sections.push(
            "The <human-request> block(s) below are the exact words of the person(s) named. Pi Pocket attached them. They govern scope, intent, and priority. <agent-notes> adds facts and limits only. If it disagrees with <human-request>, or narrows it, <human-request> wins: tell your lead.",
        );
        sections.push(...renderMessageBlocks("human-request", params.messages));
    } else if (params.approvedPlan !== undefined) {
        sections.push(
            `The <approved-plan> block below was explicitly confirmed by ${attribute(params.approvedPlan.approvedBy)} with no attached <human-request>. Follow the confirmed instructions in <approved-plan> and <agent-notes>.`,
        );
    } else {
        sections.push("No request from a person is attached. This text is from an agent.");
    }

    if (params.approvedPlan !== undefined) {
        const plan = params.approvedPlan;
        const attrs = [
            `plan="${attribute(plan.planId)}"`,
            `slot="${attribute(plan.slot)}"`,
            `index="${attribute(plan.index)}"`,
            `approved-by="${attribute(plan.approvedBy)}"`,
            ...(plan.via === undefined ? [] : [`via="${attribute(plan.via)}"`]),
        ].join(" ");

        sections.push(
            `<approved-plan ${attrs}>\nSummary: ${sanitizeAgentText(plan.summary)}\nRole: ${sanitizeAgentText(plan.title)}\n</approved-plan>`,
        );
    }

    sections.push(...disclosureNotes(params));

    const notes = params.notes?.trim() ?? "";

    if (notes !== "") {
        sections.push(`<agent-notes>\n${sanitizeAgentText(notes)}\n</agent-notes>`);
    }

    const stageHandoff = params.stageHandoff?.trim() ?? "";

    if (stageHandoff !== "") {
        sections.push(`<stage-handoff>\n${sanitizeAgentText(stageHandoff)}\n</stage-handoff>`);
    }

    return sections.join("\n\n");
}

export function buildFollowUpEnvelope(params: {
    updates: readonly ResolvedMessage[];
    notes?: string;
    omittedGuestCount?: number;
    droppedActiveCount?: number;
}): string {
    const sections: string[] = [];

    if (params.updates.length > 0) {
        sections.push(
            "The <human-update> block(s) below are exact follow-up words from the person(s) named, attached by Pi Pocket. Apply them directly; <agent-notes> adds context and limits only.",
        );
        sections.push(...renderMessageBlocks("human-update", params.updates));
    }

    sections.push(...disclosureNotes(params));

    const notes = params.notes?.trim() ?? "";

    if (notes !== "") {
        sections.push(`<agent-notes>\n${sanitizeAgentText(notes)}\n</agent-notes>`);
    }

    return sections.join("\n\n");
}

function formatHelperEnvelope(params: {
    task: string;
    contextMessages: readonly ResolvedMessage[];
    maxContextChars?: number;
    omittedGuestCount?: number;
    omittedInherited?: OmittedInherited;
    droppedActiveCount?: number;
}): {
    envelope: string;
    deliveredRefs: string[];
    deliveredMessages: ResolvedMessage[];
    omittedContext?: OmittedInherited;
    retainedTruncatedByCap?: true;
} {
    const task = params.task.trim();

    if (task === "") {
        throw new DelegationError("empty_helper_task", "A helper subagent needs a task.", 400);
    }

    const requestedMax = params.maxContextChars ?? MAX_HELPER_CONTEXT_CHARS;
    const maxChars = Math.min(Math.max(0, Math.floor(requestedMax)), MAX_HELPER_CONTEXT_CHARS);
    const capped: ResolvedMessage[] = [];
    let remaining = maxChars;
    let trailingOmission = "";
    let omittedContext: OmittedInherited | undefined;
    let retainedTruncatedByCap = false;

    for (let i = 0; i < params.contextMessages.length; i++) {
        const msg = params.contextMessages[i]!;

        if (msg.text.length <= remaining) {
            capped.push(msg);
            remaining -= msg.text.length;
            continue;
        }

        const later = params.contextMessages.slice(i + 1);
        const laterChars = later.reduce((sum, each) => sum + each.text.length, 0);

        if (remaining > 0) {
            const omitted = msg.text.length - remaining + laterChars;
            const laterWord = later.length === 1 ? "message" : "messages";
            const extra =
                later.length > 0 ? ` (including ${String(later.length)} later ${laterWord})` : "";
            const suffix = `… [${String(omitted)} characters of context left out${extra}]`;

            capped.push({ ...msg, text: `${msg.text.slice(0, remaining)}${suffix}`, cut: true });
            omittedContext = { messages: later.length, chars: omitted };
            retainedTruncatedByCap = true;
        } else {
            const omitted = msg.text.length + laterChars;
            const count = later.length + 1;
            const word = count === 1 ? "message" : "messages";

            trailingOmission = `[Note: ${String(omitted)} characters of context left out across ${String(count)} later ${word}.]`;
            omittedContext = { messages: count, chars: omitted };
        }

        break;
    }

    const sections: string[] = [];

    if (capped.length > 0) {
        sections.push(
            "Background context only (NOT your task): the person's overarching request is below. Execute ONLY <helper-task>, staying consistent with the person's intent and limits.",
        );
        sections.push(...renderMessageBlocks("human-request-context", capped));
    }

    if (trailingOmission !== "") {
        sections.push(trailingOmission);
    }

    sections.push(...disclosureNotes(params));
    sections.push(`<helper-task>\n${sanitizeAgentText(task)}\n</helper-task>`);

    return {
        envelope: sections.join("\n\n"),
        deliveredRefs: capped.map((msg) => msg.ref),
        deliveredMessages: capped,
        ...(omittedContext === undefined ? {} : { omittedContext }),
        ...(retainedTruncatedByCap ? { retainedTruncatedByCap: true as const } : {}),
    };
}

export function buildHelperEnvelope(params: {
    task: string;
    contextMessages: readonly ResolvedMessage[];
    maxContextChars?: number;
    omittedGuestCount?: number;
    omittedInherited?: OmittedInherited;
    droppedActiveCount?: number;
}): string {
    return formatHelperEnvelope(params).envelope;
}

type SortableMessage = {
    msg: ResolvedMessage;
    entryId?: number;
};

function compareSortable(a: SortableMessage, b: SortableMessage): number {
    if (a.msg.at !== b.msg.at) {
        return a.msg.at - b.msg.at;
    }

    const originA = a.msg.origin ?? "";
    const originB = b.msg.origin ?? "";

    if (originA === originB) {
        if (a.entryId !== undefined && b.entryId !== undefined && a.entryId !== b.entryId) {
            return a.entryId - b.entryId;
        }

        const ordA = parseRefOrdinal(a.msg.originRef ?? stripAliasPrefix(a.msg.ref));
        const ordB = parseRefOrdinal(b.msg.originRef ?? stripAliasPrefix(b.msg.ref));

        if (ordA !== undefined && ordB !== undefined) {
            if (ordA.num !== ordB.num) {
                return ordA.num - ordB.num;
            }

            if (ordA.dup !== ordB.dup) {
                return ordA.dup - ordB.dup;
            }
        }
    } else {
        const originCmp = originA.localeCompare(originB);

        if (originCmp !== 0) {
            return originCmp;
        }
    }

    return a.msg.ref.localeCompare(b.msg.ref);
}

function compareResolved(a: ResolvedMessage, b: ResolvedMessage): number {
    return compareSortable({ msg: a }, { msg: b });
}

function sliceOwnMessage(
    item: RequestRef,
    readEntryText: EntryReader,
    sourceOrigin?: string,
    currentRoleOf?: RoleResolver,
): ResolvedMessage {
    if (item.entryId === undefined) {
        throw new DelegationError(
            "entry_unavailable",
            `Message ref "${item.ref}" has not settled in the transcript yet.`,
            409,
        );
    }

    const fullEntry = readEntryText(item.entryId);

    if (fullEntry === undefined) {
        throw new DelegationError(
            "entry_unavailable",
            `Transcript entry for ref "${item.ref}" is not available in this session.`,
            404,
        );
    }

    return {
        ref: item.ref,
        from: item.name,
        role: effectiveRole(item.role, item.by, currentRoleOf),
        channel: item.channel,
        ...(item.connector === undefined ? {} : { connector: item.connector }),
        at: item.at,
        text: fullEntry.slice(item.textStart, item.textEnd),
        attachmentCount: item.attachmentCount,
        ...(item.cut === true ? { cut: true } : {}),
        ...(item.expanded === true ? { expanded: true } : {}),
        ...(item.redacted === true ? { redacted: true } : {}),
        ...(item.trimmed === true ? { trimmed: true } : {}),
        ...(item.normalized === true ? { normalized: true } : {}),
        ...(item.omittedContext === true ? { omittedContext: true } : {}),
        by: item.by,
        ...(sourceOrigin === undefined ? {} : { origin: sourceOrigin, originRef: item.ref }),
    };
}

function resolveInheritedRole(msg: ResolvedMessage, currentRoleOf?: RoleResolver): ResolvedMessage {
    if (msg.by === undefined || currentRoleOf === undefined) {
        return msg;
    }

    const role = effectiveRole(msg.role, msg.by, currentRoleOf);

    return role === msg.role ? msg : { ...msg, role };
}

function resolveRefsInternal(
    refsState: RequestRefsState,
    delegationState: DelegationState,
    refs: readonly string[],
    readEntryText: EntryReader,
    sourceOrigin?: string,
    currentRoleOf?: RoleResolver,
): {
    messages: ResolvedMessage[];
    resolvedRefs: string[];
    ownRefs: RequestRef[];
    inheritedMessages: ResolvedMessage[];
} {
    const clean = [...new Set(refs.map((each) => each.trim()).filter((each) => each !== ""))];

    if (clean.length === 0) {
        return { messages: [], resolvedRefs: [], ownRefs: [], inheritedMessages: [] };
    }

    const inheritedByRef = new Map<string, ResolvedMessage>();

    for (const msg of delegationState.inherited?.messages ?? []) {
        inheritedByRef.set(msg.ref, msg);
    }

    const ownByRef = new Map(refsState.items.map((item) => [item.ref, item]));
    const combined: SortableMessage[] = [];
    const ownRefs: RequestRef[] = [];
    const inheritedMessages: ResolvedMessage[] = [];

    for (const ref of clean) {
        const inherited = inheritedByRef.get(ref);

        if (inherited !== undefined) {
            const effective = resolveInheritedRole(inherited, currentRoleOf);

            inheritedMessages.push(effective);
            combined.push({ msg: effective });
            continue;
        }

        const own = ownByRef.get(ref);

        if (own !== undefined) {
            const msg = sliceOwnMessage(own, readEntryText, sourceOrigin, currentRoleOf);

            ownRefs.push({ ...own, role: msg.role });
            combined.push({ msg, ...(own.entryId === undefined ? {} : { entryId: own.entryId }) });
            continue;
        }

        throw new DelegationError(
            "unknown_request_ref",
            `Unknown message ref "${ref}". Cite exact [ref: mN] tags from this transcript (or lead:mN refs inherited from your lead).`,
            400,
        );
    }

    combined.sort(compareSortable);

    const messages = combined.map((each) => each.msg);

    return {
        messages,
        resolvedRefs: messages.map((msg) => msg.ref),
        ownRefs,
        inheritedMessages,
    };
}

/**
 * Resolves explicit refs from `DelegationState.inherited` (`lead:mN`) and `RequestRefsState` (`mN`)
 * in chronological order (by comparable server timestamp, with placement `entryId` and numeric ref
 * tie-breakers).
 */
export function resolveExplicitRefs(
    refsState: RequestRefsState,
    delegationState: DelegationState,
    refs: readonly string[],
    readEntryText: EntryReader,
    sourceOrigin?: string,
    currentRoleOf?: RoleResolver,
): { messages: ResolvedMessage[]; resolvedRefs: string[] } {
    const { messages, resolvedRefs } = resolveRefsInternal(
        refsState,
        delegationState,
        refs,
        readEntryText,
        sourceOrigin,
        currentRoleOf,
    );

    return { messages, resolvedRefs };
}

function messageIdentity(msg: ResolvedMessage): string {
    return msg.origin !== undefined ? `${msg.origin}\0${msg.originRef ?? msg.ref}` : msg.ref;
}

function nextAlias(aliases: Record<string, string>, origin: string): string {
    const existing = aliases[origin];

    if (existing !== undefined) {
        return existing;
    }

    const used = new Set(Object.values(aliases));

    if (!used.has("lead")) {
        aliases[origin] = "lead";

        return "lead";
    }

    let n = 2;

    while (used.has(`lead${String(n)}`)) {
        n += 1;
    }

    const alias = `lead${String(n)}`;

    aliases[origin] = alias;

    return alias;
}

function stripAliasPrefix(ref: string): string {
    return ref.replace(ALIAS_PREFIX, "");
}

/**
 * Merges newly forwarded messages into a worker's `InheritedProvenance`: deduplicates by source
 * identity (assigning non-colliding local aliases `lead:`, `lead2:`, … without leaking private
 * session IDs), sorts chronologically, bounds to `MAX_INHERITED_MESSAGES` / `MAX_INHERITED_CHARS`,
 * and tracks `omitted` and `omittedChars` across hops.
 */
export function mergeInherited(
    existing: InheritedProvenance | undefined,
    additions: readonly ResolvedMessage[],
    now: number,
    carryOmitted?: OmittedInherited,
): InheritedProvenance {
    const aliases: Record<string, string> = { ...(existing?.sourceAliases ?? {}) };
    const merged: ResolvedMessage[] = [...(existing?.messages ?? [])];
    const seen = new Set(merged.map((msg) => messageIdentity(msg)));
    const usedRefs = new Set(merged.map((msg) => msg.ref));

    for (const msg of additions) {
        const key = messageIdentity(msg);

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);

        if (msg.origin !== undefined) {
            const alias = nextAlias(aliases, msg.origin);
            const baseRef = msg.originRef ?? stripAliasPrefix(msg.ref);
            let ref = `${alias}:${baseRef}`;
            let suffix = 2;

            while (usedRefs.has(ref)) {
                ref = `${alias}:${baseRef}#${String(suffix++)}`;
            }

            usedRefs.add(ref);
            merged.push({ ...msg, ref, originRef: baseRef });
        } else {
            usedRefs.add(msg.ref);
            merged.push({ ...msg });
        }
    }

    merged.sort(compareResolved);

    let dropped = (existing?.omitted ?? 0) + (carryOmitted?.messages ?? 0);
    let droppedChars = (existing?.omittedChars ?? 0) + (carryOmitted?.chars ?? 0);

    while (merged.length > MAX_INHERITED_MESSAGES) {
        const removed = merged.shift()!;

        dropped += 1;
        droppedChars += removed.text.length;
    }

    let totalChars = merged.reduce((sum, msg) => sum + msg.text.length, 0);

    while (merged.length > 1 && totalChars > MAX_INHERITED_CHARS) {
        const removed = merged.shift()!;

        totalChars -= removed.text.length;
        dropped += 1;
        droppedChars += removed.text.length;
    }

    if (merged.length === 1 && merged[0]!.text.length > MAX_INHERITED_CHARS) {
        const only = merged[0]!;

        droppedChars += only.text.length - MAX_INHERITED_CHARS;
        merged[0] = { ...only, text: only.text.slice(0, MAX_INHERITED_CHARS), cut: true };
    }

    return {
        messages: merged,
        at: now,
        ...(dropped > 0 ? { omitted: dropped } : {}),
        ...(droppedChars > 0 ? { omittedChars: droppedChars } : {}),
        ...(Object.keys(aliases).length > 0 ? { sourceAliases: aliases } : {}),
    };
}

function currentOmittedInherited(delegationState: DelegationState): OmittedInherited | undefined {
    const messages = delegationState.inherited?.omitted ?? 0;
    const chars = delegationState.inherited?.omittedChars ?? 0;

    return messages > 0 || chars > 0 ? { messages, chars } : undefined;
}

function makeInheritedForChild(
    messages: readonly ResolvedMessage[],
    now: number,
    carryOmitted?: OmittedInherited,
): InheritedProvenance | undefined {
    if (messages.length === 0 && carryOmitted === undefined) {
        return undefined;
    }

    const prepared = messages.map((msg) =>
        msg.origin !== undefined ? { ...msg } : { ...msg, ref: prefixInheritedRef(msg.ref) },
    );

    return mergeInherited(undefined, prepared, now, carryOmitted);
}

function pruneCalls(delegationState: DelegationState): void {
    const entries = Object.entries(delegationState.calls);

    if (entries.length <= MAX_DELEGATION_CALLS) {
        return;
    }

    entries.sort((a, b) => {
        if (a[1].at !== b[1].at) {
            return a[1].at - b[1].at;
        }

        const taskA = parseCallTaskId(a[0]);
        const taskB = parseCallTaskId(b[0]);

        if (taskA !== undefined && taskB !== undefined && taskA !== taskB) {
            return taskA - taskB;
        }

        return a[0].localeCompare(b[0]);
    });

    const retired = delegationState.retiredCalls ?? [];
    const retiredSet = new Set(retired);

    for (const [key] of entries.slice(0, entries.length - MAX_DELEGATION_CALLS)) {
        delete delegationState.calls[key];

        if (!retiredSet.has(key)) {
            retiredSet.add(key);
            retired.push(key);
        }
    }

    if (retired.length > MAX_RETIRED_CALLS) {
        const overflowed = retired.splice(0, retired.length - MAX_RETIRED_CALLS);

        for (const evictedKey of overflowed) {
            const taskId = parseCallTaskId(evictedKey);

            if (taskId !== undefined) {
                delegationState.retiredTaskFloor = Math.max(
                    delegationState.retiredTaskFloor ?? -1,
                    taskId,
                );
            } else {
                delegationState.retiredOpaqueOverflow = true;
            }
        }
    }

    if (retired.length > 0) {
        delegationState.retiredCalls = retired;
    }
}

function assertCallKeyNotRetired(delegationState: DelegationState, callKey: string): void {
    if (delegationState.retiredCalls?.includes(callKey) === true) {
        throw new DelegationError(
            "call_receipt_expired",
            `Handoff call key "${callKey}" was already dispatched and its receipt expired; start a new call instead of replaying an expired key.`,
            409,
        );
    }

    const taskId = parseCallTaskId(callKey);

    if (taskId !== undefined) {
        if (
            delegationState.retiredTaskFloor !== undefined &&
            taskId <= delegationState.retiredTaskFloor
        ) {
            throw new DelegationError(
                "call_receipt_expired",
                `Handoff call key "${callKey}" belongs to a retired task (${String(taskId)} <= ${String(delegationState.retiredTaskFloor)}); start a new task instead of replaying an expired key.`,
                409,
            );
        }
    } else if (delegationState.retiredOpaqueOverflow === true) {
        throw new DelegationError(
            "call_receipt_expired",
            `Handoff call key "${callKey}" cannot be verified after retired-key buffer overflow; pass a monotonic "<taskId>:<callId>" key.`,
            409,
        );
    }
}

function rebuildFromReceipt(
    existing: DelegationCallRecord,
    refsState: RequestRefsState,
    delegationState: DelegationState,
    readEntryText: EntryReader,
    currentRoleOf?: RoleResolver,
): HandoffResult {
    let messages: ResolvedMessage[];

    if (existing.ownRefs !== undefined || existing.inheritedMessages !== undefined) {
        const combined: SortableMessage[] = [];

        for (const msg of existing.inheritedMessages ?? []) {
            combined.push({ msg });
        }

        for (const item of existing.ownRefs ?? []) {
            combined.push({
                msg: sliceOwnMessage(item, readEntryText, existing.sourceOrigin),
                ...(item.entryId === undefined ? {} : { entryId: item.entryId }),
            });
        }

        combined.sort(compareSortable);
        messages = combined.map((each) => each.msg);
    } else if (existing.refs.length > 0) {
        messages = resolveExplicitRefs(
            refsState,
            delegationState,
            existing.refs,
            readEntryText,
            existing.sourceOrigin,
            currentRoleOf,
        ).messages;
    } else {
        messages = [];
    }

    const approvedPlan: ApprovedPlanEnvelopeInfo | undefined =
        existing.planId !== undefined &&
        existing.slot !== undefined &&
        existing.planIndex !== undefined &&
        existing.approvedBy !== undefined &&
        existing.planSummary !== undefined &&
        existing.planTitle !== undefined
            ? {
                  planId: existing.planId,
                  slot: existing.slot,
                  index: existing.planIndex,
                  approvedBy: existing.approvedBy,
                  ...(existing.approvedVia === undefined ? {} : { via: existing.approvedVia }),
                  summary: existing.planSummary,
                  title: existing.planTitle,
              }
            : undefined;
    const envelope = buildHandoffEnvelope({
        messages,
        ...(existing.notes === undefined ? {} : { notes: existing.notes }),
        ...(approvedPlan === undefined ? {} : { approvedPlan }),
        ...(existing.stageHandoff === undefined ? {} : { stageHandoff: existing.stageHandoff }),
        ...(existing.omittedGuestCount === undefined
            ? {}
            : { omittedGuestCount: existing.omittedGuestCount }),
        ...(existing.omittedInherited === undefined
            ? {}
            : { omittedInherited: existing.omittedInherited }),
        ...(existing.droppedActiveCount === undefined
            ? {}
            : { droppedActiveCount: existing.droppedActiveCount }),
    });
    const inherited = makeInheritedForChild(messages, existing.at, existing.omittedInherited);

    return {
        envelope,
        messages,
        ...(existing.notes === undefined ? {} : { notes: existing.notes }),
        ...(inherited === undefined ? {} : { inherited }),
        resolvedRefs: messages.map((msg) => msg.ref),
        omittedGuestCount: existing.omittedGuestCount ?? 0,
        ...(existing.omittedInherited === undefined
            ? {}
            : { omittedInherited: existing.omittedInherited }),
        ...(existing.droppedActiveCount === undefined
            ? {}
            : { droppedActiveCount: existing.droppedActiveCount }),
        ...(existing.workerId === undefined ? {} : { workerId: existing.workerId }),
        ...(approvedPlan === undefined ? {} : { approvedPlan }),
        ...(existing.approvedSlot === undefined
            ? {}
            : { approvedSlot: { ...existing.approvedSlot } }),
        ...(existing.stageHandoff === undefined ? {} : { stageHandoff: existing.stageHandoff }),
        replayed: true,
    };
}

/**
 * Step 1 handoff preparation (pure): enforces both inherited provenance and active local batch
 * completeness, omits guest messages with an explicit note on owner-only runs, replays strictly
 * from stored receipts (surviving >200 newer refs while preserving access checks and failing
 * closed on evicted call keys), and builds the exact handoff envelope + child provenance.
 */
export function prepareHandoff(
    refsState: RequestRefsState,
    delegationState: DelegationState,
    params: HandoffRequest & {
        visibleRefs?: ReadonlySet<string>;
        readEntryText: EntryReader;
        currentRoleOf?: RoleResolver;
        now: number;
    },
): HandoffResult {
    const existing = delegationState.calls[params.callKey];

    if (existing !== undefined) {
        return rebuildFromReceipt(
            existing,
            refsState,
            delegationState,
            params.readEntryText,
            params.currentRoleOf,
        );
    }

    assertCallKeyNotRetired(delegationState, params.callKey);

    const droppedActiveCount = refsState.droppedActiveCount ?? 0;
    const droppedActiveOwnerCount = refsState.droppedActiveOwnerCount ?? 0;

    if (params.ownerOnly === true) {
        if (droppedActiveOwnerCount > 0) {
            throw new DelegationError(
                "incomplete_request_batch",
                `${String(droppedActiveOwnerCount)} earlier owner message(s) in this active batch exceeded the ${String(MAX_REQUEST_REFS)}-ref history limit and could not be attached; refusing incomplete handoff.`,
                409,
            );
        }
    } else if (droppedActiveCount > 0) {
        throw new DelegationError(
            "incomplete_request_batch",
            `${String(droppedActiveCount)} earlier message(s) in this active batch exceeded the ${String(MAX_REQUEST_REFS)}-ref history limit and could not be attached; refusing incomplete handoff.`,
            409,
        );
    }

    const notes = params.notes?.trim() ?? "";
    const resolved = resolveRefsInternal(
        refsState,
        delegationState,
        params.request,
        params.readEntryText,
        params.sourceOrigin,
        params.currentRoleOf,
    );
    const resolvedSet = new Set(resolved.resolvedRefs);
    const batch = activeBatchRefs(refsState, params.visibleRefs);
    const ownByRef = new Map(refsState.items.map((item) => [item.ref, item]));
    const inheritedAll = delegationState.inherited?.messages ?? [];
    let finalMessages = resolved.messages;
    let finalRefs = resolved.resolvedRefs;
    let finalOwnRefs = resolved.ownRefs;
    let finalInheritedMessages = resolved.inheritedMessages;
    let omittedGuestCount = 0;

    if (params.ownerOnly === true) {
        const roleOfRef = (ref: string): DelegationRole | undefined => {
            const item = ownByRef.get(ref);

            return item === undefined
                ? undefined
                : effectiveRole(item.role, item.by, params.currentRoleOf);
        };

        const inheritedEffective = inheritedAll.map((msg) =>
            resolveInheritedRole(msg, params.currentRoleOf),
        );
        const ownerInherited = inheritedEffective
            .filter((msg) => msg.role === "owner")
            .map((msg) => msg.ref);
        const guestInherited = inheritedEffective
            .filter((msg) => msg.role !== "owner")
            .map((msg) => msg.ref);
        const ownerBatch = batch.filter((ref) => roleOfRef(ref) === "owner");
        const guestBatch = batch.filter((ref) => roleOfRef(ref) !== "owner");
        const mandatoryOwner = [...ownerInherited, ...ownerBatch];
        const missingOwner = mandatoryOwner.filter((ref) => !resolvedSet.has(ref));

        if (missingOwner.length > 0) {
            throw new DelegationError(
                "incomplete_request_batch",
                `Include every required owner message (inherited and since your last answer): missing ${missingOwner.join(", ")} (pass request: ${JSON.stringify(mandatoryOwner)}).`,
                409,
            );
        }

        const ownerMessages = resolved.messages.filter((msg) => msg.role === "owner");
        const guestMessages = resolved.messages.filter((msg) => msg.role !== "owner");

        if (params.request.length > 0 && ownerMessages.length === 0 && guestMessages.length > 0) {
            throw new DelegationError(
                "owner_only_request_ref",
                "Only owner-authored message refs can be passed to an owner-only run.",
                403,
            );
        }

        const omittedGuests = new Set<string>([
            ...guestInherited,
            ...guestBatch,
            ...guestMessages.map((msg) => msg.ref),
        ]);
        const droppedActiveGuestCount = Math.max(0, droppedActiveCount - droppedActiveOwnerCount);

        omittedGuestCount = omittedGuests.size + droppedActiveGuestCount;
        finalMessages = ownerMessages;
        finalRefs = ownerMessages.map((msg) => msg.ref);
        finalOwnRefs = resolved.ownRefs.filter((item) => item.role === "owner");
        finalInheritedMessages = resolved.inheritedMessages.filter((msg) => msg.role === "owner");
    } else {
        const mandatory = [...inheritedAll.map((msg) => msg.ref), ...batch];
        const missing = mandatory.filter((ref) => !resolvedSet.has(ref));

        if (missing.length > 0) {
            throw new DelegationError(
                "incomplete_request_batch",
                `Include every required message (inherited and since your last answer): missing ${missing.join(", ")} (pass request: ${JSON.stringify(mandatory)}).`,
                409,
            );
        }
    }

    if (finalMessages.length === 0) {
        if (notes === "") {
            throw new DelegationError(
                "empty_handoff",
                "A handoff with request: [] needs notes explaining the task.",
                400,
            );
        }

        throw new DelegationError(
            "empty_request_requires_plan",
            'A handoff with no person\'s request (request: []) requires confirmation. Propose a delegation plan with delegation(action: "propose") and wait for confirmation.',
            409,
        );
    }

    const active = activeUnconfirmedHandoffs(delegationState, params.callKey);

    if (active.length > 0) {
        const names = active.map((each) => `${each.target}:${each.workerId}`).join(", ");

        throw new DelegationError(
            "concurrent_handoff_requires_plan",
            `An active handoff (${names}) is already running in this conversation. Wait for it to finish, or propose a delegation plan with delegation(action: "propose") and wait for confirmation.`,
            409,
        );
    }

    if (params.confirmNotes === true && notes !== "") {
        throw new DelegationError(
            "notes_require_confirmation",
            'Strict confirmation is enabled: any handoff with agent notes requires confirmation. Propose a delegation plan with delegation(action: "propose") and wait for confirmation, or omit notes.',
            409,
        );
    }

    const workerId = params.workerId ?? `${PENDING_WORKER_PREFIX}${params.callKey}`;
    const target: HandoffTarget = params.target ?? "team";
    const omittedInherited = currentOmittedInherited(delegationState);
    const envelope = buildHandoffEnvelope({
        messages: finalMessages,
        ...(notes === "" ? {} : { notes }),
        ...(omittedGuestCount > 0 ? { omittedGuestCount } : {}),
        ...(omittedInherited === undefined ? {} : { omittedInherited }),
    });
    const inherited = makeInheritedForChild(finalMessages, params.now, omittedInherited);
    const result: HandoffResult = {
        envelope,
        messages: finalMessages,
        ...(notes === "" ? {} : { notes }),
        ...(inherited === undefined ? {} : { inherited }),
        resolvedRefs: finalRefs,
        omittedGuestCount,
        ...(omittedInherited === undefined ? {} : { omittedInherited }),
        workerId,
        replayed: false,
    };

    params.beforePersist?.(result);

    if (delegationState.handoffs === undefined) {
        delegationState.handoffs = {};
    }

    delegationState.handoffs[workerId] = {
        workerId,
        callKey: params.callKey,
        target,
        requestRefs: [...finalRefs],
        ...(notes === "" ? {} : { notes }),
        status: "running",
        startedAt: params.now,
    };
    pruneHandoffs(delegationState);

    delegationState.calls[params.callKey] = {
        refs: finalRefs,
        ...(finalOwnRefs.length > 0 ? { ownRefs: finalOwnRefs } : {}),
        ...(finalInheritedMessages.length > 0 ? { inheritedMessages: finalInheritedMessages } : {}),
        ...(params.sourceOrigin === undefined ? {} : { sourceOrigin: params.sourceOrigin }),
        ...(notes === "" ? {} : { notes }),
        workerId,
        target,
        ...(params.ownerOnly === true ? { ownerOnly: true } : {}),
        ...(omittedGuestCount > 0 ? { omittedGuestCount } : {}),
        ...(omittedInherited === undefined ? {} : { omittedInherited }),
        at: params.now,
    };
    pruneCalls(delegationState);

    return result;
}

/**
 * Step 1 follow-up preparation (`team send`, `antigravity steer`, PiP `session_send`): requires
 * any active human batch since the last assistant answer (preventing notes-only rewrites of a
 * person's correction), while allowing notes-only replies when answering a worker (empty batch).
 */
export function prepareFollowUp(
    refsState: RequestRefsState,
    delegationState: DelegationState,
    params: FollowUpRequest & {
        visibleRefs?: ReadonlySet<string>;
        readEntryText: EntryReader;
        currentRoleOf?: RoleResolver;
    },
): FollowUpResult {
    const droppedActiveCount = refsState.droppedActiveCount ?? 0;
    const droppedActiveOwnerCount = refsState.droppedActiveOwnerCount ?? 0;

    if (params.ownerOnly === true) {
        if (droppedActiveOwnerCount > 0) {
            throw new DelegationError(
                "incomplete_request_batch",
                `${String(droppedActiveOwnerCount)} earlier owner message(s) in this active batch exceeded the ${String(MAX_REQUEST_REFS)}-ref history limit and could not be attached; refusing incomplete follow-up.`,
                409,
            );
        }
    } else if (droppedActiveCount > 0) {
        throw new DelegationError(
            "incomplete_request_batch",
            `${String(droppedActiveCount)} earlier message(s) in this active batch exceeded the ${String(MAX_REQUEST_REFS)}-ref history limit and could not be attached; refusing incomplete follow-up.`,
            409,
        );
    }

    const notes = params.notes?.trim() ?? "";
    const resolved =
        params.request !== undefined && params.request.length > 0
            ? resolveRefsInternal(
                  refsState,
                  delegationState,
                  params.request,
                  params.readEntryText,
                  params.sourceOrigin,
                  params.currentRoleOf,
              )
            : { messages: [], resolvedRefs: [], ownRefs: [], inheritedMessages: [] };
    const resolvedSet = new Set(resolved.resolvedRefs);
    const batch = activeBatchRefs(refsState, params.visibleRefs);
    const ownByRef = new Map(refsState.items.map((item) => [item.ref, item]));
    let updates = resolved.messages;
    let omittedGuestCount = 0;

    if (params.ownerOnly === true) {
        const roleOfRef = (ref: string): DelegationRole | undefined => {
            const item = ownByRef.get(ref);

            return item === undefined
                ? undefined
                : effectiveRole(item.role, item.by, params.currentRoleOf);
        };

        const ownerBatch = batch.filter((ref) => roleOfRef(ref) === "owner");
        const guestBatch = batch.filter((ref) => roleOfRef(ref) !== "owner");
        const missingOwner = ownerBatch.filter((ref) => !resolvedSet.has(ref));

        if (missingOwner.length > 0) {
            throw new DelegationError(
                "incomplete_request_batch",
                `Include every owner message since your last answer: missing ${missingOwner.join(", ")} (pass request: ${JSON.stringify(ownerBatch)}).`,
                409,
            );
        }

        const ownerUpdates = resolved.messages.filter((msg) => msg.role === "owner");
        const guestUpdates = resolved.messages.filter((msg) => msg.role !== "owner");

        if (
            (params.request?.length ?? 0) > 0 &&
            ownerUpdates.length === 0 &&
            guestUpdates.length > 0
        ) {
            throw new DelegationError(
                "owner_only_request_ref",
                "Only owner-authored message refs can be forwarded to an owner-only run.",
                403,
            );
        }

        const omittedGuests = new Set<string>([
            ...guestBatch,
            ...guestUpdates.map((msg) => msg.ref),
        ]);
        const droppedActiveGuestCount = Math.max(0, droppedActiveCount - droppedActiveOwnerCount);

        omittedGuestCount = omittedGuests.size + droppedActiveGuestCount;
        updates = ownerUpdates;
    } else if (batch.length > 0) {
        const missing = batch.filter((ref) => !resolvedSet.has(ref));

        if (missing.length > 0) {
            throw new DelegationError(
                "incomplete_request_batch",
                `Include every message from the person since your last answer: missing ${missing.join(", ")} (pass request: ${JSON.stringify(batch)}).`,
                409,
            );
        }
    }

    if (updates.length === 0 && notes === "") {
        throw new DelegationError("empty_follow_up", "Follow-up needs request refs or notes.", 400);
    }

    let previousHandoff: HandoffRecord | undefined;
    let previousSlotStatus: SlotStatus | undefined;
    let previousPlanStatus: PlanStatus | undefined;
    let wokeWorker = false;

    if (params.workerId !== undefined) {
        const handoffs = delegationState.handoffs;
        const existing = handoffs?.[params.workerId];

        if (existing === undefined) {
            if (params.allowUntrackedWorker !== true) {
                throw new DelegationError(
                    "unknown_worker",
                    `Unknown worker "${params.workerId}". Start a worker first or pass a valid worker id.`,
                    404,
                );
            }

            const active = activeUnconfirmedHandoffs(delegationState, undefined, params.workerId);

            if (active.length > 0) {
                const names = active.map((each) => `${each.target}:${each.workerId}`).join(", ");

                throw new DelegationError(
                    "concurrent_handoff_requires_plan",
                    `An active handoff (${names}) is already running in this conversation. Wait for it to finish before waking another worker, or propose a delegation plan.`,
                    409,
                );
            }

            if (delegationState.handoffs === undefined) {
                delegationState.handoffs = {};
            }

            const now = params.now ?? 0;

            delegationState.handoffs[params.workerId] = {
                workerId: params.workerId,
                callKey: `followup:${params.workerId}:${String(now)}`,
                target: params.target ?? "session",
                requestRefs: updates.map((msg) => msg.ref),
                status: "running",
                startedAt: now,
            };
            pruneHandoffs(delegationState);
            wokeWorker = true;
        } else if (existing.status !== "running") {
            const active = activeUnconfirmedHandoffs(delegationState, undefined, params.workerId);

            if (active.length > 0) {
                const names = active.map((each) => `${each.target}:${each.workerId}`).join(", ");

                throw new DelegationError(
                    "concurrent_handoff_requires_plan",
                    `An active handoff (${names}) is already running in this conversation. Wait for it to finish before waking "${params.workerId}", or propose a delegation plan.`,
                    409,
                );
            }

            previousHandoff = { ...existing, requestRefs: [...existing.requestRefs] };
            existing.status = "running";
            delete existing.endedAt;

            if (existing.planId !== undefined) {
                existing.activeWake = true;

                if (existing.slot !== undefined) {
                    const plan = delegationState.plans?.[existing.planId];
                    const slot = plan?.slots.find(
                        (each) => each.slot === existing.slot && each.workerId === params.workerId,
                    );

                    if (slot !== undefined && slot.status !== "running") {
                        previousSlotStatus = slot.status;
                        slot.status = "running";
                        delete slot.endedAt;

                        if (plan !== undefined && plan.status === "completed") {
                            previousPlanStatus = plan.status;
                            plan.status = "approved";
                        }
                    }
                }
            }

            wokeWorker = true;
        }
    }

    const envelope = buildFollowUpEnvelope({
        updates,
        ...(notes === "" ? {} : { notes }),
        ...(omittedGuestCount > 0 ? { omittedGuestCount } : {}),
    });
    const inheritedAdditions = updates.map((msg) =>
        msg.origin !== undefined ? { ...msg } : { ...msg, ref: prefixInheritedRef(msg.ref) },
    );

    return {
        envelope,
        updates,
        ...(notes === "" ? {} : { notes }),
        resolvedRefs: updates.map((msg) => msg.ref),
        inheritedAdditions,
        omittedGuestCount,
        ...(previousHandoff === undefined ? {} : { previousHandoff }),
        ...(previousSlotStatus === undefined ? {} : { previousSlotStatus }),
        ...(previousPlanStatus === undefined ? {} : { previousPlanStatus }),
        ...(wokeWorker ? { wokeWorker: true } : {}),
    };
}

/**
 * Step 1 helper (`subagent`) preparation: always includes inherited provenance and the active
 * local human batch; optional explicit `request` refs extend (never replace) that background.
 * Caps context at `MAX_HELPER_CONTEXT_CHARS` and reports only actually delivered refs.
 */
export function prepareHelper(
    refsState: RequestRefsState,
    delegationState: DelegationState,
    params: HelperRequest & {
        visibleRefs?: ReadonlySet<string>;
        readEntryText: EntryReader;
        currentRoleOf?: RoleResolver;
    },
): HelperResult {
    const combined: SortableMessage[] = [];
    const seen = new Set<string>();
    const ownByRef = new Map(refsState.items.map((item) => [item.ref, item]));

    for (const msg of delegationState.inherited?.messages ?? []) {
        const effective = resolveInheritedRole(msg, params.currentRoleOf);
        const key = messageIdentity(effective);

        if (!seen.has(key)) {
            seen.add(key);
            combined.push({ msg: effective });
        }
    }

    for (const ref of activeBatchRefs(refsState, params.visibleRefs)) {
        const item = ownByRef.get(ref);

        if (item === undefined || item.entryId === undefined) {
            continue;
        }

        const raw = params.readEntryText(item.entryId);

        if (raw === undefined) {
            continue;
        }

        const msg = sliceOwnMessage(item, () => raw, undefined, params.currentRoleOf);
        const key = messageIdentity(msg);

        if (!seen.has(key)) {
            seen.add(key);
            combined.push({ msg, entryId: item.entryId });
        }
    }

    if (params.request !== undefined && params.request.length > 0) {
        const extra = resolveRefsInternal(
            refsState,
            delegationState,
            params.request,
            params.readEntryText,
            undefined,
            params.currentRoleOf,
        );

        for (const msg of extra.messages) {
            const key = messageIdentity(msg);

            if (!seen.has(key)) {
                seen.add(key);
                const own = ownByRef.get(msg.ref);

                combined.push({
                    msg,
                    ...(own?.entryId === undefined ? {} : { entryId: own.entryId }),
                });
            }
        }
    }

    combined.sort(compareSortable);

    let contextMessages = combined.map((each) => each.msg);
    let omittedGuestCount = 0;

    if (params.ownerOnly === true) {
        const ownerOnlyMsgs = contextMessages.filter((msg) => msg.role === "owner");

        omittedGuestCount = contextMessages.length - ownerOnlyMsgs.length;
        contextMessages = ownerOnlyMsgs;
    }

    const omittedInherited = currentOmittedInherited(delegationState);
    const droppedActiveCount = refsState.droppedActiveCount ?? 0;
    const { envelope, deliveredRefs, deliveredMessages, omittedContext, retainedTruncatedByCap } =
        formatHelperEnvelope({
            task: params.task,
            contextMessages,
            ...(params.maxContextChars === undefined
                ? {}
                : { maxContextChars: params.maxContextChars }),
            ...(omittedGuestCount > 0 ? { omittedGuestCount } : {}),
            ...(omittedInherited === undefined ? {} : { omittedInherited }),
            ...(droppedActiveCount > 0 ? { droppedActiveCount } : {}),
        });

    return {
        envelope,
        task: params.task.trim(),
        contextMessages: deliveredMessages,
        contextRefs: deliveredRefs,
        omittedGuestCount,
        ...(omittedInherited === undefined ? {} : { omittedInherited }),
        ...(omittedContext === undefined ? {} : { omittedContext }),
        ...(retainedTruncatedByCap === true ? { retainedTruncatedByCap: true as const } : {}),
        ...(droppedActiveCount > 0 ? { droppedActiveCount } : {}),
    };
}

// ---------------------------------------------------------------------------
// Step 2: Concurrency lock, plan lifecycle, settlement, and relay confirmation
// ---------------------------------------------------------------------------

/** Returns all currently running handoffs (planned or unplanned) blocking an unconfirmed handoff or wake. */
export function activeUnconfirmedHandoffs(
    delegationState: DelegationState,
    excludeCallKey?: string,
    excludeWorkerId?: string,
): HandoffRecord[] {
    const handoffs = delegationState.handoffs;

    if (handoffs === undefined) {
        return [];
    }

    return Object.values(handoffs).filter(
        (record) =>
            record.status === "running" &&
            (excludeCallKey === undefined || record.callKey !== excludeCallKey) &&
            (excludeWorkerId === undefined || record.workerId !== excludeWorkerId),
    );
}

function pruneHandoffs(delegationState: DelegationState): void {
    const handoffs = delegationState.handoffs;

    if (handoffs === undefined) {
        return;
    }

    const keys = Object.keys(handoffs);

    if (keys.length <= MAX_HANDOFFS) {
        return;
    }

    const removable = Object.values(handoffs)
        .filter((record) => record.status !== "running")
        .sort((a, b) => a.startedAt - b.startedAt);
    let excess = keys.length - MAX_HANDOFFS;

    for (const record of removable) {
        if (excess <= 0) {
            break;
        }

        delete handoffs[record.workerId];
        excess -= 1;
    }
}

function isTerminalPlanStatus(status: PlanStatus): boolean {
    return (
        status === "cancelled" ||
        status === "superseded" ||
        status === "completed" ||
        status === "expired"
    );
}

function hasRunningWorkerForPlan(delegationState: DelegationState, plan: DelegationPlan): boolean {
    if (plan.slots.some((slot) => slot.status === "running")) {
        return true;
    }

    const handoffs = delegationState.handoffs;

    if (handoffs === undefined) {
        return false;
    }

    return Object.values(handoffs).some(
        (record) => record.planId === plan.id && record.status === "running",
    );
}

function isPlanReclaimable(delegationState: DelegationState, plan: DelegationPlan): boolean {
    return isTerminalPlanStatus(plan.status) && !hasRunningWorkerForPlan(delegationState, plan);
}

/** Transitions any past-deadline `pending` or `approved` plans to `expired` and prunes their notes. */
export function expireStalePlans(delegationState: DelegationState, now: number): string[] {
    const plans = delegationState.plans;

    if (plans === undefined) {
        return [];
    }

    const expired: string[] = [];

    for (const plan of Object.values(plans)) {
        if (plan.status === "pending" && now > plan.expiresAt) {
            plan.status = "expired";
            plan.decidedAt = now;
            pruneTerminalPlanNotes(plan);
            expired.push(plan.id);
        } else if (plan.status === "approved") {
            const approvedAt = plan.decidedAt ?? plan.proposedAt;

            if (now > approvedAt + PLAN_TTL_MS) {
                plan.status = "expired";
                pruneTerminalPlanNotes(plan);
                expired.push(plan.id);
            }
        }
    }

    return expired;
}

/** Strips slot notes and large transient payloads on terminal plans so stored `DelegationDoc` stays bounded. */
export function pruneTerminalPlanNotes(plan: DelegationPlan): void {
    if (!isTerminalPlanStatus(plan.status)) {
        return;
    }

    delete plan.pinnedInherited;

    for (const slot of plan.slots) {
        delete slot.notes;
        delete slot.firstStageHandoff;
    }
}

function prunePlans(delegationState: DelegationState): void {
    const plans = delegationState.plans;

    if (plans === undefined) {
        return;
    }

    const keys = Object.keys(plans);

    if (keys.length <= MAX_PLANS) {
        return;
    }

    const removable = Object.values(plans)
        .filter((plan) => isPlanReclaimable(delegationState, plan))
        .sort((a, b) => {
            if (a.proposedAt !== b.proposedAt) {
                return a.proposedAt - b.proposedAt;
            }

            return a.id.localeCompare(b.id, undefined, { numeric: true });
        });
    let excess = keys.length - MAX_PLANS;
    const retired = delegationState.retiredPlanCalls ?? [];
    const retiredSet = new Set(retired);

    for (const plan of removable) {
        if (excess <= 0) {
            break;
        }

        delete plans[plan.id];
        excess -= 1;

        if (plan.callKey !== undefined && !retiredSet.has(plan.callKey)) {
            retiredSet.add(plan.callKey);
            retired.push(plan.callKey);
        }
    }

    if (retired.length > MAX_RETIRED_PLAN_CALLS) {
        const overflowed = retired.splice(0, retired.length - MAX_RETIRED_PLAN_CALLS);

        for (const evictedKey of overflowed) {
            const taskId = parseCallTaskId(evictedKey);

            if (taskId !== undefined) {
                delegationState.retiredPlanTaskFloor = Math.max(
                    delegationState.retiredPlanTaskFloor ?? -1,
                    taskId,
                );
            } else {
                delegationState.retiredPlanOpaqueOverflow = true;
            }
        }
    }

    if (retired.length > 0) {
        delegationState.retiredPlanCalls = retired;
    }
}

function assertPlanCallKeyNotRetired(delegationState: DelegationState, callKey: string): void {
    if (delegationState.retiredPlanCalls?.includes(callKey) === true) {
        throw new DelegationError(
            "plan_proposal_expired",
            `Plan proposal call key "${callKey}" was already processed and its plan record was reclaimed; start a new proposal call instead of replaying an expired key.`,
            409,
        );
    }

    const taskId = parseCallTaskId(callKey);

    if (taskId !== undefined) {
        if (
            delegationState.retiredPlanTaskFloor !== undefined &&
            taskId <= delegationState.retiredPlanTaskFloor
        ) {
            throw new DelegationError(
                "plan_proposal_expired",
                `Plan proposal call key "${callKey}" belongs to a retired task (${String(taskId)} <= ${String(delegationState.retiredPlanTaskFloor)}); start a new task instead of replaying an expired key.`,
                409,
            );
        }
    } else if (delegationState.retiredPlanOpaqueOverflow === true) {
        throw new DelegationError(
            "plan_proposal_expired",
            `Plan proposal call key "${callKey}" cannot be verified after retired plan-key buffer overflow; pass a monotonic "<taskId>:<callId>" key.`,
            409,
        );
    }
}

/**
 * Resolves a plan's (or slot's) referenced messages using both live `refsState`/`delegationState`
 * and the plan's pinned zero-copy entry pointers (`pinnedOwnRefs`/`pinnedInherited`), always
 * reading the live immutable entry via `readEntryText` and evaluating live roles via `currentRoleOf`.
 */
export function resolvePlanMessages(
    plan: DelegationPlan,
    refsState: RequestRefsState,
    delegationState: DelegationState,
    readEntryText: EntryReader,
    currentRoleOf?: RoleResolver,
    subsetRefs?: readonly string[],
): {
    messages: ResolvedMessage[];
    resolvedRefs: string[];
    ownRefs: RequestRef[];
    inheritedMessages: ResolvedMessage[];
} {
    const targetRefs = subsetRefs ?? plan.requestRefs;

    if (targetRefs.length === 0) {
        return { messages: [], resolvedRefs: [], ownRefs: [], inheritedMessages: [] };
    }

    const effectiveRefs: RequestRefsState =
        plan.pinnedOwnRefs !== undefined && plan.pinnedOwnRefs.length > 0
            ? (() => {
                  const existing = new Set(refsState.items.map((each) => each.ref));
                  const missing = plan.pinnedOwnRefs.filter((each) => !existing.has(each.ref));

                  return missing.length > 0
                      ? { ...refsState, items: [...refsState.items, ...missing] }
                      : refsState;
              })()
            : refsState;
    const effectiveDelegation: DelegationState =
        plan.pinnedInherited !== undefined && plan.pinnedInherited.length > 0
            ? (() => {
                  const current = delegationState.inherited?.messages ?? [];
                  const existing = new Set(current.map((each) => each.ref));
                  const missing = plan.pinnedInherited.filter((each) => !existing.has(each.ref));

                  return missing.length > 0
                      ? {
                            ...delegationState,
                            inherited: {
                                messages: [...current, ...missing],
                                at: delegationState.inherited?.at ?? plan.proposedAt,
                                ...(delegationState.inherited?.omitted === undefined
                                    ? {}
                                    : { omitted: delegationState.inherited.omitted }),
                            },
                        }
                      : delegationState;
              })()
            : delegationState;

    return resolveRefsInternal(
        effectiveRefs,
        effectiveDelegation,
        targetRefs,
        readEntryText,
        plan.sourceOrigin,
        currentRoleOf,
    );
}

/** Whether a plan slot targets an owner-only destination (Antigravity, paired peer, or remote workspace URI). */
export function isOwnerOnlySlot(slot: Pick<PlanSlotInput, "target" | "on" | "folder">): boolean {
    if (slot.target === "antigravity") {
        return true;
    }

    if (slot.on !== undefined && slot.on.trim() !== "") {
        return true;
    }

    const folder = slot.folder?.trim();

    return folder !== undefined && /^[a-z][a-z0-9+.-]*:\/\//i.test(folder);
}

/** Computes the canonical SHA-256 hash binding a plan confirmation to exact resolved bytes and slot briefs. */
export function hashPlan(
    summary: string,
    messages: readonly ResolvedMessage[],
    slots: readonly Pick<
        PlanSlot,
        | "slot"
        | "target"
        | "title"
        | "request"
        | "notes"
        | "dependsOn"
        | "on"
        | "peerLinkId"
        | "peerId"
        | "model"
        | "thinking"
        | "folder"
        | "worktree"
    >[],
): string {
    const canonical = JSON.stringify({
        summary,
        messages: messages.map((msg) => ({
            ref: msg.ref,
            from: msg.from,
            role: msg.role,
            channel: msg.connector ?? msg.channel,
            at: msg.at,
            text: msg.text,
            attachmentCount: msg.attachmentCount,
            cut: msg.cut === true,
            expanded: msg.expanded === true,
            redacted: msg.redacted === true,
            trimmed: msg.trimmed === true,
            normalized: msg.normalized === true,
            omittedContext: msg.omittedContext === true,
        })),
        slots: slots.map((slot) => ({
            slot: slot.slot,
            target: slot.target,
            title: slot.title,
            request: slot.request ?? [],
            notes: slot.notes ?? "",
            dependsOn: slot.dependsOn ?? [],
            ...(slot.on === undefined ? {} : { on: slot.on }),
            ...(slot.peerLinkId === undefined ? {} : { peerLinkId: slot.peerLinkId }),
            ...(slot.peerId === undefined ? {} : { peerId: slot.peerId }),
            model: slot.model ?? "",
            ...(slot.thinking === undefined ? {} : { thinking: slot.thinking }),
            folder: slot.folder ?? "",
            worktree: slot.worktree === true,
        })),
    });

    return createHash("sha256").update(canonical).digest("hex");
}

function checkAcyclic(slots: readonly PlanSlot[]): void {
    const bySlug = new Map(slots.map((slot) => [slot.slot, slot]));
    const color = new Map<string, 0 | 1 | 2>();

    const visit = (slug: string): void => {
        const state = color.get(slug) ?? 0;

        if (state === 1) {
            throw new DelegationError(
                "cyclic_dependency",
                `Plan slots contain a dependency cycle involving "${slug}".`,
                400,
            );
        }

        if (state === 2) {
            return;
        }

        color.set(slug, 1);

        for (const dep of bySlug.get(slug)?.dependsOn ?? []) {
            visit(dep);
        }

        color.set(slug, 2);
    };

    for (const slot of slots) {
        visit(slot.slot);
    }
}

export type ProposePlanParams = {
    callKey?: string;
    summary: string;
    slots: readonly PlanSlotInput[];
    requestedBy: string;
    visibleRefs?: ReadonlySet<string>;
    readEntryText: EntryReader;
    currentRoleOf?: RoleResolver;
    sourceOrigin?: string;
    now: number;
};

/**
 * Validates and creates a new `pending` delegation plan, superseding any earlier `pending` plan.
 * Stores zero-copy entry pointers (`pinnedOwnRefs`) and canonical `planHash`, is idempotent by `callKey`,
 * and refuses at `MAX_PLANS` rather than evicting any active or running plan.
 */
export function proposePlan(
    refsState: RequestRefsState,
    delegationState: DelegationState,
    params: ProposePlanParams,
): { plan: DelegationPlan; messages: ResolvedMessage[] } {
    if (params.callKey !== undefined) {
        if (delegationState.plans !== undefined) {
            const existing = Object.values(delegationState.plans).find(
                (each) => each.callKey === params.callKey,
            );

            if (existing !== undefined) {
                const resolvedExisting = resolvePlanMessages(
                    existing,
                    refsState,
                    delegationState,
                    params.readEntryText,
                    params.currentRoleOf,
                );

                return { plan: existing, messages: resolvedExisting.messages };
            }
        }

        assertPlanCallKeyNotRetired(delegationState, params.callKey);
    }

    const summary = params.summary.trim();

    if (summary === "" || summary.length > MAX_PLAN_SUMMARY) {
        throw new DelegationError(
            "invalid_summary",
            `Plan summary must be 1 to ${String(MAX_PLAN_SUMMARY)} characters.`,
            400,
        );
    }

    if (!Array.isArray(params.slots) || params.slots.length === 0) {
        throw new DelegationError("empty_plan", "A delegation plan needs at least one slot.", 400);
    }

    if (params.slots.length > MAX_PLAN_SLOTS) {
        throw new DelegationError(
            "too_many_slots",
            `A delegation plan can have at most ${String(MAX_PLAN_SLOTS)} slots.`,
            400,
        );
    }

    const seenSlugs = new Set<string>();
    const builtSlots: PlanSlot[] = [];
    const allRefs = new Set<string>();
    let ownerOnly = false;
    const droppedActiveCount = refsState.droppedActiveCount ?? 0;
    const droppedActiveOwnerCount = refsState.droppedActiveOwnerCount ?? 0;
    const batch = activeBatchRefs(refsState, params.visibleRefs);
    const ownByRef = new Map(refsState.items.map((item) => [item.ref, item]));
    const inheritedAll = delegationState.inherited?.messages ?? [];

    const roleOfRef = (ref: string): DelegationRole | undefined => {
        const item = ownByRef.get(ref);

        return item === undefined
            ? undefined
            : effectiveRole(item.role, item.by, params.currentRoleOf);
    };

    const ownerInherited = inheritedAll
        .map((msg) => resolveInheritedRole(msg, params.currentRoleOf))
        .filter((msg) => msg.role === "owner")
        .map((msg) => msg.ref);
    const ownerBatch = batch.filter((ref) => roleOfRef(ref) === "owner");
    const mandatoryAll = [...inheritedAll.map((msg) => msg.ref), ...batch];
    const mandatoryOwner = [...ownerInherited, ...ownerBatch];

    for (const raw of params.slots as readonly PlanSlotInput[]) {
        const slug = raw.slot?.trim() ?? "";

        if (!SLOT_SLUG.test(slug)) {
            throw new DelegationError(
                "invalid_slot",
                `Invalid slot name "${slug}". Use 1-40 lowercase letters, digits, and hyphens.`,
                400,
            );
        }

        if (seenSlugs.has(slug)) {
            throw new DelegationError(
                "duplicate_slot",
                `Duplicate slot name "${slug}" in plan.`,
                400,
            );
        }

        seenSlugs.add(slug);

        if (raw.target !== "team" && raw.target !== "antigravity" && raw.target !== "session") {
            throw new DelegationError(
                "invalid_target",
                `Slot "${slug}" has invalid target "${String(raw.target)}". Use "team", "antigravity", or "session".`,
                400,
            );
        }

        if (raw.target === "antigravity" && raw.worktree === true) {
            throw new DelegationError(
                "unsupported_slot_option",
                `Slot "${slug}" targets "antigravity", which does not support worktree: true.`,
                400,
            );
        }

        const onMachine = raw.on?.trim();
        const pinnedPeerLinkId = raw.peerLinkId?.trim();
        const pinnedPeerId = raw.peerId?.trim();
        const thinking = raw.thinking?.trim();

        if (onMachine !== undefined && onMachine !== "") {
            if (raw.target === "antigravity") {
                throw new DelegationError(
                    "unsupported_slot_option",
                    `Slot "${slug}" targets "antigravity", which only runs locally and cannot use "on".`,
                    400,
                );
            }

            if (
                pinnedPeerLinkId === undefined ||
                pinnedPeerLinkId === "" ||
                pinnedPeerId === undefined ||
                pinnedPeerId === ""
            ) {
                throw new DelegationError(
                    "invalid_slot_destination",
                    `Slot "${slug}" specifies remote peer "${onMachine}", whose verified peer link identity could not be established.`,
                    400,
                );
            }
        }

        const folder = raw.folder?.trim();

        if (
            raw.worktree === true &&
            folder !== undefined &&
            /^[a-z][a-z0-9+.-]*:\/\//i.test(folder)
        ) {
            throw new DelegationError(
                "unsupported_slot_option",
                `Slot "${slug}" cannot use worktree: true with a remote folder.`,
                400,
            );
        }

        if (
            raw.target === "antigravity" &&
            folder !== undefined &&
            /^[a-z][a-z0-9+.-]*:\/\//i.test(folder)
        ) {
            throw new DelegationError(
                "unsupported_slot_option",
                `Slot "${slug}" targets "antigravity", which only runs in a local folder.`,
                400,
            );
        }

        const title = raw.title?.trim() ?? "";

        if (title === "") {
            throw new DelegationError("missing_title", `Slot "${slug}" needs a title.`, 400);
        }

        if (title.length > MAX_PLAN_TITLE) {
            throw new DelegationError(
                "title_too_long",
                `Slot "${slug}" title exceeds ${String(MAX_PLAN_TITLE)} characters.`,
                400,
            );
        }

        const notes = raw.notes?.trim() ?? "";

        if (notes.length > MAX_PLAN_SLOT_NOTES) {
            throw new DelegationError(
                "slot_notes_too_long",
                `Slot "${slug}" notes exceed ${String(MAX_PLAN_SLOT_NOTES)} characters.`,
                400,
            );
        }

        const requestRefs =
            raw.request === undefined
                ? []
                : [
                      ...new Set(
                          raw.request.map((each) => each.trim()).filter((each) => each !== ""),
                      ),
                  ];

        if (requestRefs.length === 0 && notes === "") {
            throw new DelegationError(
                "empty_slot",
                `Slot "${slug}" needs request refs or notes.`,
                400,
            );
        }

        const slotOwnerOnly = isOwnerOnlySlot(raw);

        if (slotOwnerOnly) {
            if (droppedActiveOwnerCount > 0) {
                throw new DelegationError(
                    "incomplete_request_batch",
                    `${String(droppedActiveOwnerCount)} earlier owner message(s) in this active batch exceeded the ${String(MAX_REQUEST_REFS)}-ref history limit and could not be attached; refusing incomplete plan.`,
                    409,
                );
            }

            const slotSet = new Set(requestRefs);
            const missingOwner = mandatoryOwner.filter((ref) => !slotSet.has(ref));

            if (missingOwner.length > 0) {
                throw new DelegationError(
                    "incomplete_request_batch",
                    `Slot "${slug}" must include every required owner message (inherited and since your last answer): missing ${missingOwner.join(", ")} (pass request: ${JSON.stringify(mandatoryOwner)}).`,
                    409,
                );
            }
        } else {
            if (droppedActiveCount > 0) {
                throw new DelegationError(
                    "incomplete_request_batch",
                    `${String(droppedActiveCount)} earlier message(s) in this active batch exceeded the ${String(MAX_REQUEST_REFS)}-ref history limit and could not be attached; refusing incomplete plan.`,
                    409,
                );
            }

            const slotSet = new Set(requestRefs);
            const missing = mandatoryAll.filter((ref) => !slotSet.has(ref));

            if (missing.length > 0) {
                throw new DelegationError(
                    "incomplete_request_batch",
                    `Slot "${slug}" must include every required message (inherited and since your last answer): missing ${missing.join(", ")} (pass request: ${JSON.stringify(mandatoryAll)}).`,
                    409,
                );
            }
        }

        if (requestRefs.length > 0) {
            const resolvedSlot = resolveRefsInternal(
                refsState,
                delegationState,
                requestRefs,
                params.readEntryText,
                params.sourceOrigin,
                params.currentRoleOf,
            );

            if (slotOwnerOnly) {
                const nonOwner = resolvedSlot.messages.filter((msg) => msg.role !== "owner");

                if (nonOwner.length > 0) {
                    const destLabel =
                        raw.target === "antigravity"
                            ? "Antigravity"
                            : onMachine !== undefined && onMachine !== ""
                              ? `remote peer "${onMachine}"`
                              : "a remote workspace";

                    throw new DelegationError(
                        "owner_only_request_ref",
                        `Slot "${slug}" targets ${destLabel} (owner-only) and cannot include non-owner ref(s): ${nonOwner.map((m) => m.ref).join(", ")}.`,
                        403,
                    );
                }
            }

            for (const ref of resolvedSlot.resolvedRefs) {
                allRefs.add(ref);
            }
        }

        if (slotOwnerOnly) {
            ownerOnly = true;
        }

        const dependsOn =
            raw.dependsOn === undefined
                ? []
                : [
                      ...new Set(
                          raw.dependsOn.map((each) => each.trim()).filter((each) => each !== ""),
                      ),
                  ];

        builtSlots.push({
            slot: slug,
            target: raw.target,
            title,
            ...(requestRefs.length > 0 ? { request: requestRefs } : {}),
            ...(notes === "" ? {} : { notes }),
            ...(dependsOn.length > 0 ? { dependsOn } : {}),
            ...(onMachine !== undefined && onMachine !== ""
                ? {
                      on: onMachine,
                      peerLinkId: pinnedPeerLinkId!,
                      peerId: pinnedPeerId!,
                  }
                : {}),
            ...(raw.model?.trim() ? { model: raw.model.trim() } : {}),
            ...(thinking !== undefined && thinking !== "" ? { thinking } : {}),
            ...(raw.folder?.trim() ? { folder: raw.folder.trim() } : {}),
            ...(raw.worktree === true ? { worktree: true } : {}),
            status: "pending",
        });
    }

    for (const slot of builtSlots) {
        for (const dep of slot.dependsOn ?? []) {
            if (!seenSlugs.has(dep)) {
                throw new DelegationError(
                    "unknown_dependency",
                    `Slot "${slot.slot}" depends on unknown slot "${dep}".`,
                    400,
                );
            }
        }
    }

    checkAcyclic(builtSlots);

    // Duplicate-broadcast check: warn >= 2 identical slots, refuse > MAX_IDENTICAL_SLOTS (4).
    const fingerprints = new Map<string, number>();
    let maxIdentical = 0;

    for (const slot of builtSlots) {
        const key = JSON.stringify([
            [...(slot.request ?? [])].sort(),
            slot.notes ?? "",
            slot.model ?? "",
            ...(slot.on === undefined ? [] : [slot.on]),
        ]);
        const count = (fingerprints.get(key) ?? 0) + 1;

        fingerprints.set(key, count);

        if (count > maxIdentical) {
            maxIdentical = count;
        }
    }

    if (maxIdentical > MAX_IDENTICAL_SLOTS) {
        throw new DelegationError(
            "duplicate_broadcast",
            `Plan duplicates the same brief across ${String(maxIdentical)} slots (maximum ${String(MAX_IDENTICAL_SLOTS)}). Give each worker a distinct brief or use one capable worker.`,
            400,
        );
    }

    const duplicateWarning =
        maxIdentical >= 2
            ? `Note: ${String(maxIdentical)} slots carry the exact same request, notes, and model.`
            : undefined;

    const resolvedAll =
        allRefs.size > 0
            ? resolveRefsInternal(
                  refsState,
                  delegationState,
                  [...allRefs],
                  params.readEntryText,
                  params.sourceOrigin,
                  params.currentRoleOf,
              )
            : { messages: [], resolvedRefs: [], ownRefs: [], inheritedMessages: [] };

    // Refuse at MAX_PLANS rather than evicting any active or running plan.
    if (delegationState.plans !== undefined) {
        const wouldBeReclaimable = (plan: DelegationPlan): boolean => {
            if (hasRunningWorkerForPlan(delegationState, plan)) {
                return false;
            }

            if (isTerminalPlanStatus(plan.status) || plan.status === "pending") {
                return true;
            }

            if (plan.status === "approved") {
                const approvedAt = plan.decidedAt ?? plan.proposedAt;

                return params.now > approvedAt + PLAN_TTL_MS;
            }

            return false;
        };

        const activeCount = Object.values(delegationState.plans).filter(
            (plan) => !wouldBeReclaimable(plan),
        ).length;

        if (activeCount >= MAX_PLANS) {
            throw new DelegationError(
                "plan_capacity_exceeded",
                `Cannot propose a new plan: ${String(MAX_PLANS)} active delegation plans are already in use. Cancel or wait for an existing plan to complete first.`,
                409,
            );
        }
    }

    expireStalePlans(delegationState, params.now);
    supersedePendingPlans(delegationState, params.now);

    const nextNum = delegationState.nextPlan ?? 1;

    delegationState.nextPlan = nextNum + 1;

    const planId = `p${String(nextNum)}`;
    const planHash = hashPlan(summary, resolvedAll.messages, builtSlots);
    const plan: DelegationPlan = {
        id: planId,
        ...(params.callKey === undefined ? {} : { callKey: params.callKey }),
        status: "pending",
        summary,
        requestRefs: resolvedAll.resolvedRefs,
        ...(resolvedAll.ownRefs.length > 0 ? { pinnedOwnRefs: resolvedAll.ownRefs } : {}),
        ...(resolvedAll.inheritedMessages.length > 0
            ? { pinnedInherited: resolvedAll.inheritedMessages }
            : {}),
        ...(params.sourceOrigin === undefined ? {} : { sourceOrigin: params.sourceOrigin }),
        planHash,
        slots: builtSlots,
        requestedBy: params.requestedBy,
        ...(ownerOnly ? { ownerOnly: true } : {}),
        ...(duplicateWarning === undefined ? {} : { duplicateWarning }),
        proposedAt: params.now,
        expiresAt: params.now + PLAN_TTL_MS,
    };

    if (delegationState.plans === undefined) {
        delegationState.plans = {};
    }

    delegationState.plans[planId] = plan;
    prunePlans(delegationState);

    return { plan, messages: resolvedAll.messages };
}

/** Supersedes every currently `pending` plan (e.g. when a steering person sends new input or a new plan is proposed). */
export function supersedePendingPlans(delegationState: DelegationState, now: number): string[] {
    const plans = delegationState.plans;

    if (plans === undefined) {
        return [];
    }

    const superseded: string[] = [];

    for (const plan of Object.values(plans)) {
        if (plan.status === "pending") {
            plan.status = "superseded";
            plan.decidedAt = now;
            pruneTerminalPlanNotes(plan);
            superseded.push(plan.id);
        }
    }

    return superseded;
}

export type DecidePlanParams = {
    planId: string;
    decision: "approve" | "cancel";
    actorId: string;
    actorName?: string;
    actorRole: DelegationRole;
    via: "web" | "relay";
    expectedPlanHash?: string;
    now: number;
    /** True when the agent itself cancels a plan via `delegation(action: "cancel")`. */
    byAgent?: boolean;
};

/**
 * Approves a `pending` plan or cancels a `pending` / `approved` plan.
 * Enforces owner-only / requester authority, 24h expiry, optional `planHash` match, and terminal note pruning.
 */
export function decidePlan(
    delegationState: DelegationState,
    params: DecidePlanParams,
): DelegationPlan {
    const plan = delegationState.plans?.[params.planId];

    if (plan === undefined) {
        throw new DelegationError(
            "plan_not_found",
            `Unknown delegation plan "${params.planId}".`,
            404,
        );
    }

    if (params.decision === "cancel") {
        if (plan.status !== "pending" && plan.status !== "approved") {
            throw new DelegationError(
                "plan_not_cancellable",
                `Plan "${plan.id}" is already ${plan.status} and cannot be cancelled.`,
                409,
            );
        }

        if (
            params.byAgent !== true &&
            params.actorRole !== "owner" &&
            params.actorId !== plan.requestedBy
        ) {
            throw new DelegationError(
                "forbidden_approver",
                "Only the owner or the person who requested this plan can cancel it.",
                403,
            );
        }

        plan.status = "cancelled";
        plan.decidedAt = params.now;
        plan.decidedBy = params.actorId;

        if (params.actorName !== undefined) {
            plan.decidedByName = params.actorName;
        }

        plan.decidedVia = params.via;
        pruneTerminalPlanNotes(plan);

        return plan;
    }

    if (plan.status !== "pending") {
        throw new DelegationError(
            "plan_not_pending",
            `Plan "${plan.id}" is ${plan.status} and cannot be approved.`,
            409,
        );
    }

    if (params.now > plan.expiresAt) {
        plan.status = "expired";
        plan.decidedAt = params.now;
        pruneTerminalPlanNotes(plan);

        throw new DelegationError(
            "plan_expired",
            `Plan "${plan.id}" expired after 24 hours. Propose a fresh plan.`,
            409,
        );
    }

    if (plan.ownerOnly === true && params.actorRole !== "owner") {
        throw new DelegationError(
            "owner_only_plan",
            "This plan includes an owner-only run and can only be approved by the owner.",
            403,
        );
    }

    if (params.actorRole !== "owner" && params.actorId !== plan.requestedBy) {
        throw new DelegationError(
            "forbidden_approver",
            "Only the owner or the person who requested this plan can approve it.",
            403,
        );
    }

    if (params.expectedPlanHash !== undefined && params.expectedPlanHash !== plan.planHash) {
        throw new DelegationError(
            "plan_hash_mismatch",
            "Plan contents do not match the revision shown on the confirmation card. Refresh and review the plan.",
            409,
        );
    }

    plan.status = "approved";
    plan.decidedAt = params.now;
    plan.decidedBy = params.actorId;

    if (params.actorName !== undefined) {
        plan.decidedByName = params.actorName;
    }

    plan.decidedVia = params.via;

    return plan;
}

export type RequestedSlotConfig = {
    on?: string;
    peerLinkId?: string;
    peerId?: string;
    folder?: string;
    model?: string;
    thinking?: string;
    worktree?: boolean;
};

export type PlannedHandoffRequest = {
    callKey: string;
    planId: string;
    slot: string;
    target: HandoffTarget;
    handoff?: string;
    requestedConfig?: RequestedSlotConfig;
    workerId?: string;
    sourceOrigin?: string;
    beforePersist?: (result: HandoffResult) => void;
    readEntryText: EntryReader;
    currentRoleOf?: RoleResolver;
    now: number;
};

/**
 * Prepares and atomically reserves a single slot from an `approved` delegation plan.
 * Enforces post-approval 24h expiry, strict `dependsOn` finished state (including follow-up wakes),
 * approved execution settings (`target`, `folder`, `model`, `worktree`), 1 retry after
 * `failed`/`stopped` with identical approved content and first-dispatch stage handoff, and idempotent replay.
 */
export function preparePlannedHandoff(
    refsState: RequestRefsState,
    delegationState: DelegationState,
    params: PlannedHandoffRequest,
): HandoffResult {
    const existing = delegationState.calls[params.callKey];

    if (existing !== undefined) {
        return rebuildFromReceipt(
            existing,
            refsState,
            delegationState,
            params.readEntryText,
            params.currentRoleOf,
        );
    }

    assertCallKeyNotRetired(delegationState, params.callKey);

    const plan = delegationState.plans?.[params.planId];

    if (plan === undefined) {
        throw new DelegationError(
            "plan_not_found",
            `Unknown delegation plan "${params.planId}".`,
            404,
        );
    }

    if (plan.status === "pending") {
        throw new DelegationError(
            "plan_unconfirmed",
            `Plan "${plan.id}" has not been confirmed yet. Wait for the person to approve it.`,
            409,
        );
    }

    if (plan.status !== "approved") {
        throw new DelegationError(
            "plan_inactive",
            `Plan "${plan.id}" is ${plan.status}; unstarted slots cannot be dispatched.`,
            409,
        );
    }

    const approvedAt = plan.decidedAt ?? plan.proposedAt;

    if (params.now > approvedAt + PLAN_TTL_MS) {
        plan.status = "expired";
        pruneTerminalPlanNotes(plan);

        throw new DelegationError(
            "plan_expired",
            `Approved plan "${plan.id}" expired 24 hours after confirmation; unstarted slots can no longer start.`,
            409,
        );
    }

    const slotIndex = plan.slots.findIndex((each) => each.slot === params.slot);

    if (slotIndex < 0) {
        throw new DelegationError(
            "slot_not_found",
            `Unknown slot "${params.slot}" in plan "${plan.id}".`,
            404,
        );
    }

    const slot = plan.slots[slotIndex]!;

    if (slot.target !== params.target) {
        throw new DelegationError(
            "slot_target_mismatch",
            `Slot "${slot.slot}" targets "${slot.target}", not "${params.target}".`,
            409,
        );
    }

    const reqCfg = params.requestedConfig;
    const slotIsRemote = slot.on !== undefined && slot.on !== "";
    const reqOn = reqCfg?.on?.trim();
    const reqIsRemote = reqOn !== undefined && reqOn !== "";

    if (slotIsRemote !== reqIsRemote) {
        throw new DelegationError(
            "slot_config_mismatch",
            slotIsRemote
                ? `Slot "${slot.slot}" is approved for remote machine "${slot.on}", not a local dispatch.`
                : `Slot "${slot.slot}" is approved for local execution, not remote machine "${reqOn ?? ""}".`,
            409,
        );
    }

    if (slotIsRemote) {
        if (
            slot.peerLinkId === undefined ||
            slot.peerLinkId === "" ||
            slot.peerId === undefined ||
            slot.peerId === ""
        ) {
            throw new DelegationError(
                "slot_config_mismatch",
                `Slot "${slot.slot}" is missing its pinned peer link identity and cannot launch.`,
                409,
            );
        }

        if (
            reqOn !== slot.on ||
            reqCfg?.peerLinkId !== slot.peerLinkId ||
            reqCfg?.peerId !== slot.peerId
        ) {
            throw new DelegationError(
                "slot_config_mismatch",
                `Slot "${slot.slot}" is approved for peer "${slot.on}" (pinned link), which does not match the requested destination.`,
                409,
            );
        }
    }

    if (reqCfg !== undefined) {
        const reqFolder = reqCfg.folder?.trim();

        if (reqFolder !== undefined && reqFolder !== "" && reqFolder !== (slot.folder ?? "")) {
            throw new DelegationError(
                "slot_config_mismatch",
                `Slot "${slot.slot}" is approved for folder "${slot.folder ?? "(default)"}", not "${reqFolder}".`,
                409,
            );
        }

        const reqModel = reqCfg.model?.trim();

        if (reqModel !== undefined && reqModel !== "" && reqModel !== (slot.model ?? "")) {
            throw new DelegationError(
                "slot_config_mismatch",
                `Slot "${slot.slot}" is approved for model "${slot.model ?? "(default)"}", not "${reqModel}".`,
                409,
            );
        }

        const reqThinking = reqCfg.thinking?.trim();

        if (
            reqThinking !== undefined &&
            reqThinking !== "" &&
            reqThinking !== (slot.thinking ?? "")
        ) {
            throw new DelegationError(
                "slot_config_mismatch",
                `Slot "${slot.slot}" is approved for thinking "${slot.thinking ?? "(default)"}", not "${reqThinking}".`,
                409,
            );
        }

        if (reqCfg.worktree !== undefined && reqCfg.worktree !== (slot.worktree === true)) {
            throw new DelegationError(
                "slot_config_mismatch",
                `Slot "${slot.slot}" is approved with worktree=${String(slot.worktree === true)}, not ${String(reqCfg.worktree)}.`,
                409,
            );
        }
    }

    const rawStageHandoff = params.handoff?.trim() ?? "";

    if (rawStageHandoff !== "") {
        if ((slot.dependsOn?.length ?? 0) === 0) {
            throw new DelegationError(
                "unexpected_handoff",
                `Slot "${slot.slot}" has no dependsOn stages and cannot take a stage handoff note.`,
                400,
            );
        }

        if (rawStageHandoff.length > MAX_STAGE_HANDOFF) {
            throw new DelegationError(
                "handoff_too_long",
                `Stage handoff text exceeds ${String(MAX_STAGE_HANDOFF)} characters.`,
                400,
            );
        }
    }

    // Check dependencies strictly: every prerequisite slot MUST be settled `"finished"` and not woken back to `"running"`.
    for (const depSlug of slot.dependsOn ?? []) {
        const depSlot = plan.slots.find((each) => each.slot === depSlug);
        const depHandoff =
            depSlot?.workerId === undefined
                ? undefined
                : delegationState.handoffs?.[depSlot.workerId];

        if (
            depSlot === undefined ||
            depSlot.status !== "finished" ||
            depHandoff?.status === "running"
        ) {
            const currentState =
                depHandoff?.status === "running" ? "running" : (depSlot?.status ?? "missing");

            throw new DelegationError(
                "dependency_not_finished",
                `Slot "${slot.slot}" cannot start until prerequisite slot "${depSlug}" is finished (currently ${currentState}).`,
                409,
            );
        }
    }

    // Check dispatch / retry state: pending -> initial dispatch; failed/stopped -> at most 1 retry.
    const isRetry = slot.status === "failed" || slot.status === "stopped";

    if (slot.status !== "pending" && !isRetry) {
        throw new DelegationError(
            "slot_already_dispatched",
            `Slot "${slot.slot}" in plan "${plan.id}" is already ${slot.status}.`,
            409,
        );
    }

    if (isRetry && (slot.retries ?? 0) >= MAX_SLOT_RETRIES) {
        throw new DelegationError(
            "slot_retry_exhausted",
            `Slot "${slot.slot}" in plan "${plan.id}" already used its single allowed retry after failing/stopping. Propose a new plan if you need another run.`,
            409,
        );
    }

    let stageHandoff = rawStageHandoff;

    if (isRetry && slot.firstDispatched === true) {
        const firstHandoff = slot.firstStageHandoff ?? "";

        if (params.handoff !== undefined && rawStageHandoff !== firstHandoff) {
            throw new DelegationError(
                "retry_handoff_mismatch",
                `Retry of slot "${slot.slot}" must use the exact stage handoff text from its first dispatch.`,
                409,
            );
        }

        stageHandoff = firstHandoff;
    }

    const slotRefs = slot.request ?? [];
    const resolved =
        slotRefs.length > 0
            ? resolvePlanMessages(
                  plan,
                  refsState,
                  delegationState,
                  params.readEntryText,
                  params.currentRoleOf,
                  slotRefs,
              )
            : { messages: [], resolvedRefs: [], ownRefs: [], inheritedMessages: [] };

    if (isOwnerOnlySlot(slot)) {
        const nonOwner = resolved.messages.filter((msg) => msg.role !== "owner");

        if (nonOwner.length > 0) {
            throw new DelegationError(
                "owner_only_request_ref",
                `Slot "${slot.slot}" targets an owner-only destination and cannot include non-owner ref(s).`,
                403,
            );
        }
    }

    const approvedSlot: ApprovedSlotConfig = {
        target: slot.target,
        ...(slot.on === undefined ? {} : { on: slot.on }),
        ...(slot.peerLinkId === undefined ? {} : { peerLinkId: slot.peerLinkId }),
        ...(slot.peerId === undefined ? {} : { peerId: slot.peerId }),
        ...(slot.folder === undefined ? {} : { folder: slot.folder }),
        ...(slot.model === undefined ? {} : { model: slot.model }),
        ...(slot.thinking === undefined ? {} : { thinking: slot.thinking }),
        worktree: slot.worktree === true,
    };
    const approvedBy = plan.decidedByName ?? plan.decidedBy ?? "owner";
    const planIndex = `${String(slotIndex + 1)}/${String(plan.slots.length)}`;
    const approvedPlan: ApprovedPlanEnvelopeInfo = {
        planId: plan.id,
        slot: slot.slot,
        index: planIndex,
        approvedBy,
        ...(plan.decidedVia === undefined ? {} : { via: plan.decidedVia }),
        summary: plan.summary,
        title: slot.title,
    };
    const notes = slot.notes?.trim() ?? "";
    const omittedInherited = currentOmittedInherited(delegationState);
    const workerId = params.workerId ?? `${PENDING_WORKER_PREFIX}${params.callKey}`;
    const envelope = buildHandoffEnvelope({
        messages: resolved.messages,
        ...(notes === "" ? {} : { notes }),
        approvedPlan,
        ...(stageHandoff === "" ? {} : { stageHandoff }),
        ...(omittedInherited === undefined ? {} : { omittedInherited }),
    });
    const inherited = makeInheritedForChild(resolved.messages, params.now, omittedInherited);
    const result: HandoffResult = {
        envelope,
        messages: resolved.messages,
        ...(notes === "" ? {} : { notes }),
        ...(inherited === undefined ? {} : { inherited }),
        resolvedRefs: resolved.resolvedRefs,
        omittedGuestCount: 0,
        ...(omittedInherited === undefined ? {} : { omittedInherited }),
        workerId,
        approvedPlan,
        approvedSlot,
        ...(stageHandoff === "" ? {} : { stageHandoff }),
        replayed: false,
    };

    params.beforePersist?.(result);

    slot.priorStatus = slot.status;
    slot.status = "running";
    slot.dispatchedKey = params.callKey;
    slot.workerId = workerId;
    slot.startedAt = params.now;
    delete slot.endedAt;

    if (isRetry) {
        slot.retries = (slot.retries ?? 0) + 1;
    } else {
        slot.firstDispatched = true;

        if (stageHandoff !== "") {
            slot.firstStageHandoff = stageHandoff;
        } else {
            delete slot.firstStageHandoff;
        }
    }

    if (delegationState.handoffs === undefined) {
        delegationState.handoffs = {};
    }

    delegationState.handoffs[workerId] = {
        workerId,
        callKey: params.callKey,
        target: slot.target,
        requestRefs: [...resolved.resolvedRefs],
        ...(notes === "" ? {} : { notes }),
        planId: plan.id,
        slot: slot.slot,
        status: "running",
        startedAt: params.now,
    };
    pruneHandoffs(delegationState);

    delegationState.calls[params.callKey] = {
        refs: resolved.resolvedRefs,
        ...(resolved.ownRefs.length > 0 ? { ownRefs: resolved.ownRefs } : {}),
        ...(resolved.inheritedMessages.length > 0
            ? { inheritedMessages: resolved.inheritedMessages }
            : {}),
        ...(params.sourceOrigin === undefined ? {} : { sourceOrigin: params.sourceOrigin }),
        ...(notes === "" ? {} : { notes }),
        workerId,
        target: slot.target,
        planId: plan.id,
        slot: slot.slot,
        planIndex,
        planSummary: plan.summary,
        planTitle: slot.title,
        approvedBy,
        ...(plan.decidedVia === undefined ? {} : { approvedVia: plan.decidedVia }),
        approvedSlot,
        ...(stageHandoff === "" ? {} : { stageHandoff }),
        ...(slot.target === "antigravity" ? { ownerOnly: true } : {}),
        ...(omittedInherited === undefined ? {} : { omittedInherited }),
        at: params.now,
    };
    pruneCalls(delegationState);

    return result;
}

/** Binds a provisional `pending:<callKey>` handoff reservation to its concrete `workerId` once spawned. */
export function bindHandoffWorker(
    delegationState: DelegationState,
    callKey: string,
    realWorkerId: string,
): boolean {
    const handoffs = delegationState.handoffs;
    let moved = false;

    if (handoffs !== undefined) {
        const pendingKey = `${PENDING_WORKER_PREFIX}${callKey}`;
        const existing =
            handoffs[pendingKey] ??
            Object.values(handoffs).find((each) => each.callKey === callKey);

        if (existing !== undefined) {
            const oldKey = existing.workerId;

            if (oldKey !== realWorkerId) {
                const updated: HandoffRecord = {
                    ...existing,
                    requestRefs: [...existing.requestRefs],
                    workerId: realWorkerId,
                };

                delete handoffs[oldKey];
                handoffs[realWorkerId] = updated;
            }

            if (existing.planId !== undefined && existing.slot !== undefined) {
                const plan = delegationState.plans?.[existing.planId];
                const slot = plan?.slots.find((each) => each.slot === existing.slot);

                if (slot !== undefined && slot.dispatchedKey === callKey) {
                    slot.workerId = realWorkerId;
                }
            }

            moved = true;
        }
    }

    const call = delegationState.calls[callKey];

    if (call !== undefined) {
        call.workerId = realWorkerId;
    }

    return moved;
}

/**
 * Releases a reserved handoff and rolls back a planned slot when underlying worker spawn fails or is denied.
 * When `onlyProvisional` is true, releases only unbound `pending:<callKey>` reservations so an already-started
 * worker is never dropped on replay.
 */
export function releaseFailedHandoff(
    delegationState: DelegationState,
    callKey: string,
    options?: { onlyProvisional?: boolean },
): boolean {
    const onlyProvisional = options?.onlyProvisional === true;
    let released = false;
    const handoffs = delegationState.handoffs;

    if (handoffs !== undefined) {
        for (const [key, record] of Object.entries(handoffs)) {
            if (record.callKey !== callKey) {
                continue;
            }

            if (onlyProvisional && !record.workerId.startsWith(PENDING_WORKER_PREFIX)) {
                return false;
            }

            if (record.planId !== undefined && record.slot !== undefined) {
                const plan = delegationState.plans?.[record.planId];
                const slot = plan?.slots.find((each) => each.slot === record.slot);

                if (slot !== undefined && slot.dispatchedKey === callKey) {
                    const prev = slot.priorStatus ?? "pending";

                    if (prev === "failed" || prev === "stopped") {
                        slot.retries = Math.max(0, (slot.retries ?? 1) - 1);
                    } else if (prev === "pending") {
                        delete slot.firstDispatched;
                        delete slot.firstStageHandoff;
                    }

                    slot.status = prev;
                    delete slot.priorStatus;
                    delete slot.dispatchedKey;
                    delete slot.workerId;
                    delete slot.startedAt;
                }
            }

            delete handoffs[key];
            released = true;
        }
    }

    if (Object.hasOwn(delegationState.calls, callKey)) {
        const call = delegationState.calls[callKey];

        if (!onlyProvisional || call?.workerId?.startsWith(PENDING_WORKER_PREFIX) === true) {
            delete delegationState.calls[callKey];
            released = true;
        }
    }

    return released;
}

/** Rolls back a follow-up wake reservation (and any bound plan slot / plan status) if message delivery fails. */
export function rollbackFollowUpWake(
    delegationState: DelegationState,
    workerId: string,
    previousHandoff: HandoffRecord | undefined,
    previousSlotStatus?: SlotStatus,
    previousPlanStatus?: PlanStatus,
): void {
    const handoffs = delegationState.handoffs;

    if (handoffs === undefined) {
        return;
    }

    if (previousHandoff === undefined) {
        delete handoffs[workerId];
    } else {
        handoffs[workerId] = {
            ...previousHandoff,
            requestRefs: [...previousHandoff.requestRefs],
        };

        if (
            previousHandoff.planId !== undefined &&
            previousHandoff.slot !== undefined &&
            previousSlotStatus !== undefined
        ) {
            const plan = delegationState.plans?.[previousHandoff.planId];
            const slot = plan?.slots.find(
                (each) => each.slot === previousHandoff.slot && each.workerId === workerId,
            );

            if (slot !== undefined) {
                slot.status = previousSlotStatus;

                if (previousHandoff.endedAt !== undefined) {
                    slot.endedAt = previousHandoff.endedAt;
                }
            }

            if (plan !== undefined && previousPlanStatus !== undefined) {
                plan.status = previousPlanStatus;
            }
        }
    }
}

/**
 * Transitions a tracked worker handoff to its settled terminal state (`finished`, `failed`, or `stopped`),
 * updating any bound plan slot and marking the plan `completed` (pruning slot notes) once all slots finish.
 */
export function markHandoffSettled(
    delegationState: DelegationState,
    workerId: string,
    status: "finished" | "failed" | "stopped",
    now: number,
): boolean {
    const record = delegationState.handoffs?.[workerId];

    if (record === undefined) {
        return false;
    }

    if (record.status === status && record.activeWake === undefined) {
        return false;
    }

    record.status = status;
    record.endedAt = now;
    delete record.activeWake;

    if (record.planId !== undefined && record.slot !== undefined) {
        const plan = delegationState.plans?.[record.planId];

        if (plan !== undefined) {
            const slot = plan.slots.find(
                (each) => each.slot === record.slot && each.workerId === workerId,
            );

            if (slot !== undefined) {
                slot.status = status;
                slot.endedAt = now;
                delete slot.priorStatus;
            }

            if (
                plan.status === "approved" &&
                plan.slots.every((each) => each.status === "finished")
            ) {
                plan.status = "completed";
                pruneTerminalPlanNotes(plan);
            }
        }
    }

    return true;
}

/** Transitions a previously settled tracked worker back to `running` when a new run starts on it. */
export function markHandoffRunning(delegationState: DelegationState, workerId: string): boolean {
    const record = delegationState.handoffs?.[workerId];

    if (record === undefined || record.status === "running") {
        return false;
    }

    record.status = "running";
    delete record.endedAt;

    if (record.planId !== undefined && record.slot !== undefined) {
        const plan = delegationState.plans?.[record.planId];

        if (plan !== undefined && plan.status === "approved") {
            const slot = plan.slots.find(
                (each) => each.slot === record.slot && each.workerId === workerId,
            );

            if (slot !== undefined && slot.status !== "running") {
                slot.status = "running";
                delete slot.endedAt;
            }
        }
    }

    return true;
}

function quoteLines(text: string): string {
    return text
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
}

function isMessageVerbatim(msg: ResolvedMessage): boolean {
    return (
        msg.cut !== true &&
        msg.expanded !== true &&
        msg.redacted !== true &&
        msg.trimmed !== true &&
        msg.normalized !== true &&
        msg.omittedContext !== true &&
        msg.attachmentCount === 0
    );
}

function messageFidelityNotices(msg: ResolvedMessage): string[] {
    const tags: string[] = [];

    if (msg.cut === true) {
        tags.push("cut");
    }

    if (msg.trimmed === true) {
        tags.push("trimmed");
    }

    if (msg.redacted === true) {
        tags.push("redacted");
    }

    if (msg.expanded === true) {
        tags.push("expanded");
    }

    if (msg.normalized === true) {
        tags.push("normalized");
    }

    if (msg.omittedContext === true) {
        tags.push("context omitted");
    }

    if (msg.attachmentCount > 0) {
        const noun = msg.attachmentCount === 1 ? "attachment" : "attachments";

        tags.push(`${String(msg.attachmentCount)} ${noun} omitted`);
    }

    return tags;
}

/** Renders the complete, uncut Markdown plan with every request body and slot note quote-blocked (`> `). */
export function renderPlanFull(plan: DelegationPlan, messages: readonly ResolvedMessage[]): string {
    const lines: string[] = [
        `# Delegation plan ${plan.id}`,
        "",
        `**Summary:** ${plan.summary}`,
        `**Status:** ${plan.status}${plan.ownerOnly === true ? " (owner-only)" : ""}`,
    ];

    if (plan.duplicateWarning !== undefined) {
        lines.push("", `**Warning:** ${plan.duplicateWarning}`);
    }

    const allVerbatim = messages.length > 0 && messages.every(isMessageVerbatim);

    lines.push("", allVerbatim ? "## Original request (verbatim)" : "## Original request");

    if (messages.length === 0) {
        lines.push("", "_NO verbatim human request attached._");
    } else {
        for (const msg of messages) {
            const channel = msg.connector ?? msg.channel;
            const iso = new Date(msg.at).toISOString();
            const notices = messageFidelityNotices(msg);
            const noticeSuffix = notices.length > 0 ? ` — [${notices.join(", ")}]` : "";

            lines.push(
                "",
                `### ${msg.ref} — ${msg.from} (${msg.role}, ${channel}, ${iso})${noticeSuffix}`,
                quoteLines(msg.text),
            );
        }
    }

    lines.push("", `## Workers (${String(plan.slots.length)})`);

    for (let i = 0; i < plan.slots.length; i++) {
        const slot = plan.slots[i]!;
        const meta = [
            `target: \`${slot.target}\``,
            ...(slot.on === undefined ? [] : [`machine: \`${slot.on}\``]),
            ...(slot.model === undefined ? [] : [`model: \`${slot.model}\``]),
            ...(slot.thinking === undefined ? [] : [`thinking: \`${slot.thinking}\``]),
            ...(slot.folder === undefined ? [] : [`folder: \`${slot.folder}\``]),
            ...(slot.worktree === true ? ["worktree: yes"] : []),
            ...(slot.dependsOn !== undefined && slot.dependsOn.length > 0
                ? [`waits for: ${slot.dependsOn.join(", ")}`]
                : []),
        ].join(" · ");
        const reqLabel =
            slot.request !== undefined && slot.request.length > 0
                ? `Request refs: ${slot.request.join(", ")}`
                : "Request refs: **NO verbatim human request attached**";

        lines.push("", `### ${String(i + 1)}. ${slot.slot} — ${slot.title}`, meta, reqLabel);

        if (slot.notes !== undefined && slot.notes !== "") {
            lines.push("", "Exact notes:", quoteLines(slot.notes));
        } else {
            lines.push("", "Exact notes: _(none)_");
        }
    }

    return lines.join("\n");
}

export type RelayPlanPayload = {
    deliveryMode: "inline" | "attachment" | "web_only";
    relayApprovable: boolean;
    text: string;
    attachment?: { filename: string; content: string };
};

/**
 * Formats a pending plan for relay delivery without ever truncating approved plan bytes or the
 * attachment footer. Inline <= 1,800 chars; Discord/Telegram > 1,800 attach `plan-<id>.md`
 * (keeping Telegram's cover <= 1,000 chars); Slack/Matrix > 1,800 require web UI approval (`web_only`).
 */
export function preparePlanForRelay(
    plan: DelegationPlan,
    messages: readonly ResolvedMessage[],
    options: { supportsFiles: boolean; maxCoverChars?: number },
): RelayPlanPayload {
    const fullText = renderPlanFull(plan, messages);
    const replyFooter = `Reply 1 / yes / approve to confirm plan ${plan.id}, or 2 / no / cancel to cancel.`;
    const inlineCandidate = `${fullText}\n\n${replyFooter}`;

    if (inlineCandidate.length <= MAX_RELAY_INLINE_CHARS) {
        return {
            deliveryMode: "inline",
            relayApprovable: true,
            text: inlineCandidate,
        };
    }

    const filename = `plan-${plan.id}.md`;
    const maxCover = Math.max(240, options.maxCoverChars ?? MAX_RELAY_INLINE_CHARS);

    if (!options.supportsFiles) {
        const footer = `Open Pi Pocket to review the full uncut plan ${plan.id} and approve or cancel (this connector cannot confirm attached plan files).`;
        const head = `Delegation plan ${plan.id}: ${plan.summary} (${String(plan.slots.length)} workers)`;
        const budget = Math.max(0, maxCover - footer.length - 2);
        const trimmedHead =
            head.length <= budget ? head : `${head.slice(0, Math.max(0, budget - 1))}…`;

        return {
            deliveryMode: "web_only",
            relayApprovable: false,
            text: `${trimmedHead}\n\n${footer}`,
        };
    }

    const footer = `Full uncut plan attached as ${filename} (${String(fullText.length)} chars). Read it, then reply 1 / yes / approve to confirm or 2 / no / cancel to cancel.`;
    const headerLines = [
        `Delegation plan ${plan.id}: ${plan.summary}`,
        ...(plan.duplicateWarning === undefined ? [] : [`Warning: ${plan.duplicateWarning}`]),
    ];
    const slotLines = plan.slots.map(
        (slot, idx) =>
            `${String(idx + 1)}. ${slot.slot} (${slot.target}): ${slot.title}${
                slot.dependsOn && slot.dependsOn.length > 0
                    ? ` [after ${slot.dependsOn.join(", ")}]`
                    : ""
            }`,
    );

    const buildCover = (includedSlots: readonly string[], omittedSlots: number): string => {
        const parts = [...headerLines];

        if (includedSlots.length > 0) {
            parts.push(includedSlots.join("\n"));
        }

        if (omittedSlots > 0) {
            parts.push(`… plus ${String(omittedSlots)} more worker(s) in ${filename}.`);
        }

        parts.push(footer);

        return parts.join("\n\n");
    };

    let cover = buildCover(slotLines, 0);

    if (cover.length > maxCover) {
        for (let keep = slotLines.length - 1; keep >= 0; keep--) {
            cover = buildCover(slotLines.slice(0, keep), slotLines.length - keep);

            if (cover.length <= maxCover) {
                break;
            }
        }
    }

    if (cover.length > maxCover) {
        const budget = Math.max(0, maxCover - footer.length - 2);
        const shortHead = `Delegation plan ${plan.id} (${String(plan.slots.length)} workers): ${plan.summary}`;
        const clippedHead =
            shortHead.length <= budget
                ? shortHead
                : `${shortHead.slice(0, Math.max(0, budget - 1))}…`;

        cover = `${clippedHead}\n\n${footer}`;
    }

    return {
        deliveryMode: "attachment",
        relayApprovable: true,
        text: cover,
        attachment: { filename, content: fullText },
    };
}

/** Records verified relay delivery metadata on a plan; `deliveredFull` is true ONLY when whole plan provably arrived. */
export function confirmPlanRelay(
    delegationState: DelegationState,
    planId: string,
    receipt: {
        connector: string;
        routeRevision: string;
        channel: string;
        thread?: string;
        msgId?: string;
        deliveryMode: "inline" | "attachment" | "web_only";
        attachmentsConfirmed: boolean;
        sentAt: number;
    },
): DelegationPlan {
    const plan = delegationState.plans?.[planId];

    if (plan === undefined) {
        throw new DelegationError("plan_not_found", `Unknown delegation plan "${planId}".`, 404);
    }

    const deliveredFull =
        receipt.deliveryMode === "inline" ||
        (receipt.deliveryMode === "attachment" && receipt.attachmentsConfirmed === true);

    plan.relay = {
        connector: receipt.connector,
        routeRevision: receipt.routeRevision,
        channel: receipt.channel,
        ...(receipt.thread === undefined ? {} : { thread: receipt.thread }),
        ...(receipt.msgId === undefined ? {} : { msgId: receipt.msgId }),
        deliveryMode: receipt.deliveryMode,
        deliveredFull,
        sentAt: receipt.sentAt,
    };

    return plan;
}

/** Parses exact web message-box text approval (`yes`/`approve`/`no`/`cancel`). Never matches bare `1`/`2`. */
export function parseAppPlanDecision(text: string): "approve" | "cancel" | undefined {
    const trimmed = text.trim();

    if (APP_APPROVE.test(trimmed)) {
        return "approve";
    }

    if (APP_CANCEL.test(trimmed)) {
        return "cancel";
    }

    return undefined;
}

export type RelayPlanDecisionInput = {
    connector: string;
    routeRevision: string;
    channel: string;
    thread?: string;
    replyTo?: string;
    text: string;
    authorId: string;
    authorName?: string;
    ownerIds: readonly string[];
    trusted: boolean;
    /** Pocket user ID of the owner account for audit attribution. */
    ownerUserId: string;
    now: number;
};

export type RelayPlanDecisionOutcome =
    | { handled: false }
    | {
          handled: true;
          refused: true;
          reason: "web_only" | "attachment_unconfirmed";
          planId: string;
          reply: string;
      }
    | {
          handled: true;
          refused?: false;
          planId: string;
          decision: "approve" | "cancel";
          reply: string;
          wakeMessage: string;
      };

function relayRouteMatches(relay: PlanRelayState, input: RelayPlanDecisionInput): boolean {
    if (
        relay.connector !== input.connector ||
        relay.routeRevision !== input.routeRevision ||
        relay.channel !== input.channel
    ) {
        return false;
    }

    if (relay.thread !== undefined && relay.thread !== input.thread) {
        return false;
    }

    return true;
}

/**
 * Evaluates an inbound relay message against pending (or approved-for-cancel) delegation plans.
 * Only trusted owner accounts on the matching route can decide; approvals require `deliveredFull === true`
 * and either a direct reply (`1`/`yes`/`approve`) to `plan.relay.msgId` or an explicit `pN approve` command.
 * Non-matching messages return `{ handled: false }` so no non-approval content is ever lost.
 */
export function decidePlanFromRelay(
    delegationState: DelegationState,
    input: RelayPlanDecisionInput,
): RelayPlanDecisionOutcome {
    if (!input.trusted || !input.ownerIds.includes(input.authorId)) {
        return { handled: false };
    }

    const plans = delegationState.plans;

    if (plans === undefined) {
        return { handled: false };
    }

    const trimmed = input.text.trim();

    if (trimmed === "") {
        return { handled: false };
    }

    // 1) Explicit command: `p3 approve`, `approve p3`, `p3 cancel`, `cancel p3`, `p3 1`, `p3 2`, etc.
    const explicit = RELAY_EXPLICIT_CMD.exec(trimmed);

    if (explicit !== null) {
        const planId = (explicit[1] ?? explicit[4] ?? "").toLowerCase();
        const verb = (explicit[2] ?? explicit[3] ?? "").toLowerCase();
        const decision: "approve" | "cancel" =
            verb === "1" || verb === "yes" || verb === "approve" ? "approve" : "cancel";
        const plan = plans[planId];

        if (plan === undefined || plan.relay === undefined) {
            return { handled: false };
        }

        if (!relayRouteMatches(plan.relay, input)) {
            return { handled: false };
        }

        if (decision === "approve") {
            if (plan.status !== "pending") {
                return { handled: false };
            }

            if (plan.relay.deliveredFull !== true) {
                const reason =
                    plan.relay.deliveryMode === "web_only" ? "web_only" : "attachment_unconfirmed";

                return {
                    handled: true,
                    refused: true,
                    reason,
                    planId: plan.id,
                    reply:
                        reason === "web_only"
                            ? `Plan ${plan.id} cannot be approved from chat on this connector; open Pi Pocket to review the full uncut plan and confirm.`
                            : `Plan ${plan.id} cannot be approved from chat because the full plan attachment was not confirmed; open Pi Pocket to review and confirm.`,
                };
            }
        } else if (plan.status !== "pending" && plan.status !== "approved") {
            return { handled: false };
        }

        try {
            const decided = decidePlan(delegationState, {
                planId: plan.id,
                decision,
                actorId: input.ownerUserId,
                ...(input.authorName === undefined ? {} : { actorName: input.authorName }),
                actorRole: "owner",
                via: "relay",
                now: input.now,
            });
            const who = decided.decidedByName ?? input.authorName ?? "Owner";
            const verbPast = decision === "approve" ? "approved" : "cancelled";

            return {
                handled: true,
                planId: decided.id,
                decision,
                reply: `Plan ${decided.id} ${verbPast}.`,
                wakeMessage:
                    decision === "approve"
                        ? `[delegation] Plan ${decided.id} approved by ${who} via relay. Dispatch its slots using plan: "${decided.id}" and each slot name.`
                        : `[delegation] Plan ${decided.id} cancelled by ${who} via relay. Do not start unstarted slots from this plan.`,
            };
        } catch {
            return { handled: false };
        }
    }

    // 2) Direct reply to the exact plan message id (`1`/`yes`/`approve` or `2`/`no`/`cancel`).
    if (input.replyTo === undefined || input.replyTo === "") {
        return { handled: false };
    }

    let decision: "approve" | "cancel" | undefined;

    if (RELAY_DIRECT_APPROVE.test(trimmed)) {
        decision = "approve";
    } else if (RELAY_DIRECT_CANCEL.test(trimmed)) {
        decision = "cancel";
    } else {
        return { handled: false };
    }

    const matched = Object.values(plans).find(
        (plan) =>
            (decision === "cancel"
                ? plan.status === "pending" || plan.status === "approved"
                : plan.status === "pending") &&
            plan.relay !== undefined &&
            plan.relay.msgId === input.replyTo &&
            relayRouteMatches(plan.relay, input),
    );

    if (matched === undefined) {
        return { handled: false };
    }

    if (decision === "approve" && matched.relay?.deliveredFull !== true) {
        const reason =
            matched.relay?.deliveryMode === "web_only" ? "web_only" : "attachment_unconfirmed";

        return {
            handled: true,
            refused: true,
            reason,
            planId: matched.id,
            reply:
                reason === "web_only"
                    ? `Plan ${matched.id} cannot be approved from chat on this connector; open Pi Pocket to review the full uncut plan and confirm.`
                    : `Plan ${matched.id} cannot be approved from chat because the full plan attachment was not confirmed; open Pi Pocket to review and confirm.`,
        };
    }

    try {
        const decided = decidePlan(delegationState, {
            planId: matched.id,
            decision,
            actorId: input.ownerUserId,
            ...(input.authorName === undefined ? {} : { actorName: input.authorName }),
            actorRole: "owner",
            via: "relay",
            now: input.now,
        });
        const who = decided.decidedByName ?? input.authorName ?? "Owner";
        const verbPast = decision === "approve" ? "approved" : "cancelled";

        return {
            handled: true,
            planId: decided.id,
            decision,
            reply: `Plan ${decided.id} ${verbPast}.`,
            wakeMessage:
                decision === "approve"
                    ? `[delegation] Plan ${decided.id} approved by ${who} via relay. Dispatch its slots using plan: "${decided.id}" and each slot name.`
                    : `[delegation] Plan ${decided.id} cancelled by ${who} via relay. Do not start unstarted slots from this plan.`,
        };
    } catch {
        return { handled: false };
    }
}
