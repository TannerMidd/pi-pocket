// How what the server sends joins what the tab has: a session's view and its updates, and the lists and facts each
// connect sends again, kept as they were when they are the same.
import { emptyView, store, transport } from "./store-state.js";
import { liveMessage } from "./live.js";
import { fitClock, moment } from "./clock.js";

/**
 * Whether a view that goes on from `orderFrom` goes on from what this tab has: the same session, with that much order.
 * A full one goes on from what this tab kept (`have`); an update from the order the tab has, all of it.
 */
export function goesOn(view, data) {
    return (
        view.conversation?.id === data.conversation.id &&
        (data.full ? view.order.length >= data.orderFrom : view.order.length === data.orderFrom)
    );
}

/**
 * A view after an update from the server: the full view, or what changed since the last one. A full view of the same
 * conversation, as after a reconnect, keeps the entries loaded before (`loadEarlier`): it brings only the newest.
 */
export function mergeView(current, data) {
    const same = current.conversation?.id === data.conversation.id;
    const base = data.full || !same ? emptyView() : current;
    const build = store.state.server?.build;

    // Nothing came after what this tab kept (`have`): the same order and Map, as for an update that brings none.
    const nothingNew =
        data.full &&
        same &&
        data.orderFrom === current.order.length &&
        data.order.length === 0 &&
        data.entries.length === 0;
    // Most updates while Pi writes bring no entries: the same Map then, so what is built from it (the transcript's rows)
    // is not built again for each of them.
    const unchanged =
        nothingNew || (!data.full && same && data.entries.length === 0 && !data.order);
    const entries = unchanged
        ? current.entries
        : new Map(data.full && same ? current.entries : base.entries);

    // A light one held from before (the tab left before the whole one came) goes: past the newest rows, the server
    // counts it as sent, so only `loadEarlier` brings it whole, and it asks for what is missing.
    if (data.full && same && !unchanged) {
        for (const [id, entry] of entries) {
            if (entry.partial) {
                entries.delete(id);
            }
        }
    }

    for (const entry of data.entries) {
        // A light one (`partial`) does not replace the whole one this tab has, as after a reconnect: it is sent whole
        // again right after.
        const had = entries.get(entry.id);

        if (entry.partial && had !== undefined && !had.partial) {
            continue;
        }

        entries.set(entry.id, entry);
    }

    // Only the end of the order comes after what this tab kept (`have`): it goes on from `orderFrom`.
    const order = nothingNew
        ? current.order
        : data.order === undefined
          ? base.order
          : data.orderFrom === undefined
            ? data.order
            : current.order.slice(0, data.orderFrom).concat(data.order);

    if (data.order && !nothingNew) {
        const keep = new Set(order);

        for (const id of entries.keys()) {
            if (!keep.has(id)) {
                entries.delete(id);
            }
        }
    }

    return {
        ...base,
        conversation: data.conversation,
        entries,
        order,
        // The build of the server that made these entries (an entry is as its code projects it), for what this tab tells
        // the next one it has (`have`). A full view from another build, after a restart with new code, over entries the
        // tab kept, mixes the two: null, and such a view is neither kept nor named.
        build: !data.full
            ? base.build
            : !same || current.build === build || data.orderFrom !== undefined
              ? build
              : null,
        live: mergeLive(base.live, data.live),
        agent: data.agent,
        stats: data.stats,
        clients: data.clients,
        viewers: data.viewers,
        approvals: data.approvals,
        // The server sends these again only when they change: a missing one keeps its last value.
        inbox: data.inbox ?? base.inbox,
        artifacts: data.artifacts ?? base.artifacts,
        artifactsEnded: data.artifactsEnded ?? base.artifactsEnded,
        surfaces: mergeSurfaces(base.surfaces, data),
        subagents: data.subagents ?? base.subagents,
        peerWorkers: data.peerWorkers ?? base.peerWorkers,
        authors: data.authors ?? base.authors,
        linkedPeers: data.linkedPeers ?? base.linkedPeers,
        reactions: data.reactions ?? base.reactions,
        pins: data.pins ?? base.pins,
        turns: data.turns ?? base.turns,
        decisions: data.decisions ?? base.decisions,
        plan: data.plan ?? base.plan,
        delegationPlans: data.delegationPlans ?? base.delegationPlans,
        schedules: data.schedules ?? base.schedules,
        // What a Stop held out of the queue: it waits until someone sends it.
        held: data.held ?? base.held,
        // No goal is null, which the server sends too: only a missing field keeps the last value.
        goal: data.goal === undefined ? base.goal : data.goal,
        // The session's PR watch, or null: the same.
        watch: data.watch === undefined ? base.watch : data.watch,
        // Why subagents' reports wait (a spend limit), or null when none do: the subagents bar says it.
        subagentsHeld: data.subagentsHeld === undefined ? base.subagentsHeld : data.subagentsHeld,
        // Why linked-session reports wait (a spend limit), or null when none do.
        linkedReportsHeld:
            data.linkedReportsHeld === undefined ? base.linkedReportsHeld : data.linkedReportsHeld,
        // What the folder has checked out: `{ branch }` or `{ detached }`, and null outside a repository.
        branch: data.branch === undefined ? base.branch : data.branch,
        // Per-client read-only capability summary for remote workspaces, or null.
        workspaceRead: data.workspaceRead === undefined ? base.workspaceRead : data.workspaceRead,
        // Per-client operation-scoped remote write capabilities + generation, or null.
        workspaceWrite:
            data.workspaceWrite === undefined ? base.workspaceWrite : data.workspaceWrite,
        // Why a workspace session is unavailable or read-only for this person, or null.
        workspaceUnavailable:
            data.workspaceUnavailable === undefined
                ? base.workspaceUnavailable
                : data.workspaceUnavailable,
        steerBlocked: data.steerBlocked === undefined ? base.steerBlocked : data.steerBlocked,
        uploads: data.uploads === undefined ? base.uploads : data.uploads,
    };
}

/**
 * The surfaces after a view: a full one (`base` is empty then) holds them all; an update brings the ones whose revision
 * is new (`surfaces`) and names the ones that left (`surfacesGone`). The same map when nothing changed.
 */
function mergeSurfaces(had, data) {
    const gone = data.surfacesGone ?? [];

    if (data.surfaces === undefined && gone.length === 0) {
        return had;
    }

    const next = { ...had, ...data.surfaces };

    for (const id of gone) {
        delete next[id];
    }

    return next;
}

let reconnecting = false;

/**
 * The live run from an update, whose message may come as what changed (`liveMessage`). One that does not fit what this
 * tab has, which should not happen, keeps the message as it was and connects again for a full view.
 */
function mergeLive(current, live) {
    if (live.generation?.message?.keep === undefined) {
        return live;
    }

    const had = current.generation?.message;
    let message = liveMessage(had, live.generation.message);

    if (message === null) {
        message = had;

        // One batch of events may hold several such updates: connect once.
        if (!reconnecting) {
            reconnecting = true;
            setTimeout(() => {
                reconnecting = false;
                transport.connect();
            });
        }
    }

    return { ...live, generation: { ...live.generation, message } };
}

/** The `moving` marks that a session list has not caught up with yet: it still shows those sessions where they were. */
export function stillMoving(moving, sessions) {
    const next = { ...moving };

    for (const session of sessions) {
        if (next[session.id] === Boolean(session.archived)) {
            delete next[session.id];
        }
    }

    return next;
}

/** Whether two values the server sent as JSON are the same: the same plain values, arrays, and objects, all the way down. */
export function sameJson(a, b) {
    if (a === b) {
        return true;
    }

    if (
        typeof a !== "object" ||
        typeof b !== "object" ||
        a === null ||
        b === null ||
        Array.isArray(a) !== Array.isArray(b)
    ) {
        return false;
    }

    const keys = Object.keys(a);

    return (
        keys.length === Object.keys(b).length &&
        keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
    );
}

/**
 * What the server sent, or what the store has when it is the same. Each connect sends hello and the lists again, mostly
 * as they were: what did not change keeps its identity, so memos hold and identity checks (`theme.js`) see no change.
 */
export const kept = (had, next) => (sameJson(had, next) ? had : next);

/** A list of items with ids, each item kept where it is the same, and the list itself when all are: one session changed draws one row again. */
export function keptEach(had, next) {
    if (!Array.isArray(had) || !Array.isArray(next)) {
        return next;
    }

    const byId = new Map(had.map((item) => [item?.id, item]));
    const items = next.map((item) => kept(byId.get(item?.id), item));

    return items.length === had.length && items.every((item, index) => item === had[index])
        ? had
        : items;
}

/** How far the server's clock is ahead of this browser's, from its hellos (`seen.js`); undefined before the first. */
let clockOffset;

export const serverClockOffset = () => clockOffset ?? 0;

/**
 * The server's facts from a hello. Its clock (`now`) is new in each one and is no change to them: the clock goes to
 * `clockOffset`, and the facts keep the clock of the hello that brought them. `asked`: when this tab asked for it.
 */
export function keptServer(had, next, asked) {
    if (typeof next?.now === "number") {
        clockOffset = fitClock(clockOffset, next.now, moment(), asked);
    }

    return had && next && sameJson({ ...had, now: 0 }, { ...next, now: 0 }) ? had : next;
}

/** Set only what changed, and nothing when nothing did: data sent again as it was draws nothing again. */
export function setChanged(change) {
    const changed = Object.entries(change).filter(([key, value]) => store.state[key] !== value);

    if (changed.length > 0) {
        store.set(Object.fromEntries(changed));
    }
}

/**
 * Where the entries this tab has begin in the session's order: a view brings only the newest (protocol 4), and earlier
 * ones come as they are shown (`loadEarlier`). 0 when it has all of them.
 */
export function loadedFrom(view) {
    let at = view.order.length;

    while (at > 0 && view.entries.has(view.order[at - 1])) {
        at--;
    }

    return at;
}

/**
 * Whether the transcript can draw an entry: it is in the unbroken run of entries at the end of the order. An entry kept
 * from before a gap (a reconnect after many new rows, or a compaction) is held but not drawn.
 */
export function isLoaded(view, entryId) {
    const at = view.order.indexOf(entryId);

    return at !== -1 && at >= loadedFrom(view);
}
