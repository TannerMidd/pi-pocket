/**
 * Pure delegation provenance core (Step 1): authoritative message refs, zero-copy resolution from
 * immutable stored entries, honest-fidelity handoff/follow-up/helper envelopes, owner-only guest
 * omission, inherited provenance (`lead:mN`), and replay receipts. No I/O.
 */
import type { EntryRecord } from "@earendil-works/pi-durable";
import type {
    DelegationCallRecord,
    DelegationRole,
    DelegationState,
    DroppedActiveRef,
    InheritedProvenance,
    RequestChannel,
    RequestRef,
    RequestRefsState,
    ResolvedMessage,
} from "./docs.ts";
import type { DelegationCardData, DelegationCardRequest } from "./entry-format.ts";
import { attribute, defang, INVISIBLE_CLASS } from "./fence.ts";

export type {
    DelegationCallRecord,
    DelegationRole,
    DelegationState,
    DroppedActiveRef,
    InheritedProvenance,
    RequestChannel,
    RequestRef,
    RequestRefsState,
    ResolvedMessage,
};

export const MAX_REQUEST_REFS = 200;
export const MAX_DROPPED_ACTIVE = 256;
export const MAX_DELEGATION_CALLS = 64;
export const MAX_RETIRED_CALLS = 1_024;
export const MAX_INHERITED_MESSAGES = 20;
export const MAX_INHERITED_CHARS = 32_000;
export const MAX_HELPER_CONTEXT_CHARS = 8_000;
export const INHERITED_REF_PREFIX = "lead:";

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

export type HandoffRequest = {
    callKey: string;
    request: readonly string[];
    notes?: string;
    ownerOnly?: boolean;
    workerId?: string;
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
    replayed: boolean;
};

export type FollowUpRequest = {
    request?: readonly string[];
    notes?: string;
    ownerOnly?: boolean;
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

    if (safeNotes !== card.notes || safeTask !== card.task) {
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
    };
}

/** Derives a single destination-checked handoff envelope, messages, notes, and inherited copy after applying destination redaction. */
export function finalizeHandoffForDestination(
    result: HandoffResult,
    replace: (text: string) => string,
): HandoffResult {
    const { messages, changed: msgChanged } = redactResolvedMessages(result.messages, replace);
    const safeNotes = result.notes === undefined ? undefined : replace(result.notes);
    const notesChanged = safeNotes !== result.notes;

    if (!msgChanged && !notesChanged) {
        return result;
    }

    const envelope = buildHandoffEnvelope({
        messages,
        ...(safeNotes === undefined ? {} : { notes: safeNotes }),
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
        !contextMessages.some((msg) => msg.cut === true)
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

export class DelegationError extends Error {
    readonly code: string;
    readonly status: number;

    constructor(code: string, message: string, status = 400) {
        super(message);
        this.name = "DelegationError";
        this.code = code;
        this.status = status;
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
    } else {
        sections.push("No request from a person is attached. This text is from an agent.");
    }

    sections.push(...disclosureNotes(params));

    const notes = params.notes?.trim() ?? "";

    if (notes !== "") {
        sections.push(`<agent-notes>\n${sanitizeAgentText(notes)}\n</agent-notes>`);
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

    const envelope = buildHandoffEnvelope({
        messages,
        ...(existing.notes === undefined ? {} : { notes: existing.notes }),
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

    if (finalMessages.length === 0 && notes === "") {
        throw new DelegationError(
            "empty_handoff",
            "A handoff with request: [] needs notes explaining the task.",
            400,
        );
    }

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
        replayed: false,
    };

    params.beforePersist?.(result);

    delegationState.calls[params.callKey] = {
        refs: finalRefs,
        ...(finalOwnRefs.length > 0 ? { ownRefs: finalOwnRefs } : {}),
        ...(finalInheritedMessages.length > 0 ? { inheritedMessages: finalInheritedMessages } : {}),
        ...(params.sourceOrigin === undefined ? {} : { sourceOrigin: params.sourceOrigin }),
        ...(notes === "" ? {} : { notes }),
        ...(params.workerId === undefined ? {} : { workerId: params.workerId }),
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
    const { envelope, deliveredRefs, deliveredMessages, omittedContext } = formatHelperEnvelope({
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
        ...(droppedActiveCount > 0 ? { droppedActiveCount } : {}),
    };
}
