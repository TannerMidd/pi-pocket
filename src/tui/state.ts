/**
 * What pocket-tui knows of the session it shows, built from the server's `view` events as `web/view-merge.js` builds
 * the web app's, and what it shows of it: the transcript as rows, and the program status for the terminal. Pure: no
 * I/O, so the tests run it with made-up events.
 */
import type { AskForm } from "../server/host.ts";
import type { ClientBlock, ClientEntry, ClientLive } from "../server/projection.ts";

/** A call waiting for a person: an approval, or an ask's card (`form`). */
export interface Approval {
    id: string;
    callId?: string;
    tool: string;
    subject: string;
    reason: string;
    requestedBy?: string;
    ownerOnly?: boolean;
    form?: AskForm;
}

/** A message waiting in the queue. */
export interface Queued {
    id: number;
    text?: string;
    mode?: string;
    by?: string;
    name?: string;
    label?: string;
    summary?: string;
    reports?: string[];
}

/** A message held out of the queue when Stop ran. */
export interface HeldMessage {
    key: string;
    mode: string;
    by?: string;
    text: string;
}

/** The agent configuration attached to a view (`agentInfo` in `models.ts`). */
export interface AgentView {
    model: { provider: string; modelId: string } | null;
    modelName?: string;
    thinkingLevel: string;
    cwd?: string;
    instructions?: string;
    available?: boolean;
    contextWindow?: number;
    reasoning?: boolean;
    images?: boolean;
    levels?: string[];
}

/** Usage and timing statistics attached to a view (`projectStats` in `projection.ts`). */
export interface SessionStats {
    cost?: number;
    contextTokens?: number;
    contextEstimated?: boolean;
    tokensPerSec?: number;
    ttftMs?: number;
}

/** Git HEAD of the session folder (`Head` in `branches.ts`). */
export type BranchHead = { branch: string } | { detached: string };

/** One subagent as the view reports it (`subagentView` in `room.ts`). */
export interface SubagentSummary {
    name: string;
    conversationId: number;
    busy: boolean;
    runsOn?: { name: string; thinking?: string; other?: true };
    limited?: number;
    asked?: string;
    askedAt?: number;
    answeredAt?: number;
    failed?: boolean;
    stopped?: boolean;
    error?: string;
    dealt?: boolean;
    hidden?: boolean;
    reporting?: boolean;
    waiting?: boolean;
    approval?: { tool: string; subject: string };
}

/** A live message as a view of protocol 3+ sends it: whole, or what changed (`LiveMessageDelta` in `projection.ts`). */
type LiveUpdate = Omit<ClientLive, "generation"> & {
    generation?: Omit<NonNullable<ClientLive["generation"]>, "message"> & {
        message?:
            | { blocks: ClientBlock[] }
            | {
                  keep: number;
                  blocks: (
                      ClientBlock | { type: "text" | "thinking"; from: number; text: string }
                  )[];
              };
    };
};

/** A `view` event, as much of it as pocket-tui reads. */
export interface ViewEvent {
    full: boolean;
    conversation: { id: number; title: string; cwd: string; kind?: string };
    entries: ClientEntry[];
    order?: number[];
    orderFrom?: number;
    live: LiveUpdate;
    agent?: AgentView;
    stats?: SessionStats;
    branch?: BranchHead | null;
    clients?: number;
    approvals: Approval[];
    viewers?: string[];
    inbox?: Queued[];
    held?: HeldMessage[];
    plan?: { on: boolean; by?: string; at?: number };
    subagents?: SubagentSummary[];
    surfaces?: Record<string, { id: string; title?: string; callId?: string; status?: string }>;
    surfacesGone?: string[];
}

/** The session pocket-tui shows. */
export interface SessionView {
    id: number;
    title: string;
    cwd: string;
    kind?: string;
    entries: Map<number, ClientEntry>;
    order: number[];
    live: ClientLive;
    agent?: AgentView;
    stats?: SessionStats;
    branch: BranchHead | null;
    clients: number;
    approvals: Approval[];
    viewers: string[];
    inbox: Queued[];
    held: HeldMessage[];
    plan: { on: boolean; by?: string; at?: number };
    subagents: SubagentSummary[];
    surfaces: Record<string, { id: string; title?: string; callId?: string; status?: string }>;
}

/**
 * The live message after `update`, given the blocks the client has: the update whole, or what changed put after the
 * blocks kept. Null when the update does not fit what the client has: it must connect again for a whole view.
 */
export function mergeLiveMessage(
    had: { blocks: ClientBlock[] } | undefined,
    update: NonNullable<NonNullable<LiveUpdate["generation"]>["message"]> | undefined,
): { blocks: ClientBlock[] } | undefined | null {
    if (update === undefined || !("keep" in update)) {
        return update;
    }

    const blocks = had?.blocks ?? [];
    const [first, ...rest] = update.blocks;

    if (update.keep > blocks.length) {
        return null;
    }

    if (first !== undefined && "from" in first) {
        const base = blocks[update.keep];

        if (base === undefined || base.type !== first.type || base.text.length !== first.from) {
            return null;
        }

        return {
            blocks: [
                ...blocks.slice(0, update.keep),
                { ...base, text: base.text + first.text } as ClientBlock,
                ...(rest as ClientBlock[]),
            ],
        };
    }

    return { blocks: [...blocks.slice(0, update.keep), ...(update.blocks as ClientBlock[])] };
}

/**
 * The session after a `view` event: a full view starts afresh, an update adds its entries and keeps what it leaves out.
 * Null when the live message does not fit (connect again).
 */
export function applyView(current: SessionView | undefined, data: ViewEvent): SessionView | null {
    const same = current !== undefined && current.id === data.conversation.id;
    const base = data.full || !same ? undefined : current;
    const nothingNew =
        data.full &&
        same &&
        data.orderFrom === current.order.length &&
        (data.order?.length ?? 0) === 0 &&
        data.entries.length === 0;
    // Finding 20: live-only updates bring no entries or order changes; keep the same Map and order identity
    // (matching web/view-merge.js) so committed transcript rows and renders stay cached in O(1).
    const unchanged =
        nothingNew || (!data.full && same && data.entries.length === 0 && data.order === undefined);
    const entries = unchanged
        ? current.entries
        : new Map(data.full && same ? current.entries : (base?.entries ?? []));

    // Finding 30: on a full view after reconnect with new changes, discard old partial entries outside the
    // newest window (matching web/view-merge.js) so paging reloads them whole instead of keeping stale previews.
    if (data.full && same && !unchanged) {
        for (const [id, entry] of entries) {
            if ("partial" in entry && entry.partial === true) {
                entries.delete(id);
            }
        }
    }

    if (!unchanged) {
        for (const entry of data.entries) {
            const existing = entries.get(entry.id);

            // Keep an already-loaded full entry when a protocol-5 initial view arrives with a lighter `partial` copy.
            if (
                existing !== undefined &&
                "partial" in entry &&
                entry.partial === true &&
                !("partial" in existing && existing.partial === true)
            ) {
                continue;
            }

            entries.set(entry.id, entry);
        }
    }

    let order = unchanged ? current.order : (base?.order ?? []);

    if (!unchanged && data.order !== undefined) {
        order =
            data.orderFrom === undefined
                ? data.order
                : (current?.order ?? []).slice(0, data.orderFrom).concat(data.order);

        const keep = new Set(order);

        for (const id of entries.keys()) {
            if (!keep.has(id)) {
                entries.delete(id);
            }
        }
    }

    const message = mergeLiveMessage(base?.live.generation?.message, data.live.generation?.message);

    if (message === null) {
        return null;
    }

    const live: ClientLive = {
        ...data.live,
        ...(data.live.generation === undefined
            ? {}
            : {
                  generation: {
                      ...data.live.generation,
                      ...(message === undefined ? { message: undefined } : { message }),
                  },
              }),
    } as ClientLive;
    const surfaces = { ...(base?.surfaces ?? {}), ...(data.surfaces ?? {}) };

    for (const gone of data.surfacesGone ?? []) {
        delete surfaces[gone];
    }

    const branch = data.branch !== undefined ? data.branch : (base?.branch ?? null);
    const agent = data.agent ?? base?.agent;
    const stats = data.stats ?? base?.stats;

    return {
        id: data.conversation.id,
        title: data.conversation.title,
        cwd: data.conversation.cwd,
        ...(data.conversation.kind === undefined ? {} : { kind: data.conversation.kind }),
        entries,
        order,
        live,
        ...(agent === undefined ? {} : { agent }),
        ...(stats === undefined ? {} : { stats }),
        branch,
        clients: data.clients ?? base?.clients ?? 1,
        approvals: data.approvals ?? [],
        viewers: data.viewers ?? base?.viewers ?? [],
        inbox: data.inbox ?? base?.inbox ?? [],
        held: data.held ?? base?.held ?? [],
        plan: data.plan ?? base?.plan ?? { on: false },
        subagents: data.subagents ?? base?.subagents ?? [],
        surfaces,
    };
}

/** Merge a full single entry (from `GET /api/c/:id/entry/:entryId`) into `view`. */
export function mergeFullEntry(view: SessionView, entry: ClientEntry): SessionView {
    if (!view.entries.has(entry.id)) {
        return view;
    }

    const entries = new Map(view.entries);

    entries.set(entry.id, entry);

    return { ...view, entries };
}

/** Merge earlier paged entries (from `GET /api/c/:id/context`) into `view`. */
export function mergeEarlierEntries(
    view: SessionView,
    earlier: readonly ClientEntry[],
): SessionView {
    if (earlier.length === 0) {
        return view;
    }

    const keep = new Set(view.order);
    const entries = new Map(view.entries);

    for (const entry of earlier) {
        if (!keep.has(entry.id)) {
            continue;
        }

        const existing = entries.get(entry.id);

        if (existing === undefined || ("partial" in existing && existing.partial === true)) {
            entries.set(entry.id, entry);
        }
    }

    return { ...view, entries };
}

/**
 * Index in `view.order` where the unbroken loaded tail begins (`0` when every entry in `order` is loaded).
 * Matches `loadedFrom` in `web/view-merge.js`.
 */
export function loadedFrom(view: SessionView): number {
    let at = view.order.length;

    while (at > 0 && view.entries.has(view.order[at - 1]!)) {
        at--;
    }

    return at;
}

/** How many earlier entries in `view.order` have not been loaded yet. */
export function unloadedCount(view: SessionView): number {
    return loadedFrom(view);
}

export {
    callSummary,
    rowCopyText,
    sessionLink,
    transcript,
    transcriptParts,
    WEB_ONLY_TOOLS,
    type CallState,
    type Row,
} from "./transcript-rows.ts";
export { StatusTracker } from "./status-tracker.ts";
