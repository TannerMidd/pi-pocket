// Live record queries (`recordsV2`): the host sends each change of a watched query as a delta on this tab's event
// stream (`records.delta`). Apply it in order; on a gap, a reset, or a new stream, read the query again in full.
import { receiveDataEvent } from "./data-watch.js";
import { api, store } from "./store.js";

const MOST = 32;
// By the id of each registration: a registration that went never applies a late event to the next.
const watches = new Map();
const entries = new Set();
let counter = 0;
let stream;

function notify(entry) {
    if (!entry.stopped) {
        entry.onChange?.(entry.current, entry.error);
    }
}

/** Apply ops to a copy of the rows: a row that left carries no data; a patch merges fields and joins. */
function applyOps(rows, ops) {
    const next = [...rows];

    for (const op of ops) {
        const at = op.op === "insert" ? -1 : next.findIndex((row) => row.id === op.id);

        if (op.op === "insert") {
            next.splice(op.index, 0, op.row);
        } else if (at < 0) {
            return undefined;
        } else if (op.op === "remove" || op.op === "evict") {
            next.splice(at, 1);
        } else {
            const old = next[at];
            const row = {
                ...old,
                fields: { ...old.fields, ...op.fields },
                ...(op.joined ? { joined: { ...old.joined, ...op.joined } } : {}),
            };

            if (op.toIndex === undefined) {
                next[at] = row;
            } else {
                next.splice(at, 1);
                next.splice(op.toIndex, 0, row);
            }
        }
    }

    return next;
}

function apply(entry, event) {
    if (event.seq <= entry.seq) {
        return;
    }

    if (event.kind === "revoked") {
        entry.current = undefined;
        entry.seq = event.seq;
        entry.error = Object.assign(new Error("These records are no longer shared with you."), {
            status: 403,
        });
        notify(entry);

        return;
    }

    const rows =
        event.kind === "delta" &&
        event.seq === entry.seq + 1 &&
        entry.current?.revision === event.baseRevision
            ? applyOps(entry.current.rows, event.ops)
            : undefined;

    if (!rows) {
        void register(entry);

        return;
    }

    const { next: _next, ...kept } = entry.current;

    entry.seq = event.seq;
    entry.current = {
        ...kept,
        rows,
        revision: event.revision,
        ...(event.linkedRevision === undefined ? {} : { linkedRevision: event.linkedRevision }),
        ...(event.linkedRevisions ? { linkedRevisions: event.linkedRevisions } : {}),
        ...(event.count === undefined ? {} : { count: event.count }),
        ...(event.aggregate === undefined ? {} : { aggregate: event.aggregate }),
    };
    notify(entry);
}

function forget(entry) {
    const connection = store.state.streamId;

    watches.delete(entry.serverId);

    if (connection && entry.serverId) {
        void api(
            `extension-records/watch-query/${entry.serverId}?connection=${encodeURIComponent(connection)}`,
            undefined,
            { method: "DELETE" },
        ).catch(() => {});
    }

    entry.serverId = undefined;
}

async function register(entry) {
    const connection = store.state.connection === "closed" ? null : store.state.streamId;
    const turn = ++entry.turn;

    forget(entry);
    entry.pending = [];

    if (!connection || entry.stopped) {
        return;
    }

    const serverId = `${entry.watchId}_${turn.toString(36)}`;

    entry.serverId = serverId;
    entry.seq = 0;
    watches.set(serverId, entry);

    try {
        const answer = await api("extension-records/watch-query", {
            ...entry.spec,
            connection,
            watchId: serverId,
        });

        if (turn !== entry.turn || entry.stopped) {
            return;
        }

        const pending = entry.pending;

        entry.pending = null;
        entry.seq = answer.seq;
        entry.current = answer.result;
        entry.error = undefined;
        notify(entry);

        for (const event of pending.sort((a, b) => a.seq - b.seq)) {
            apply(entry, event);
        }
    } catch (error) {
        if (turn === entry.turn && !entry.stopped) {
            entry.pending = null;
            entry.current = undefined;
            entry.error = error;
            notify(entry);
        }
    }
}

/** A `records.delta` event: true when it belongs to a live query of this tab. */
export function receiveQueryEvent(event) {
    // A `pocket.data` watch (`data-watch.js`).
    if (event?.kind === "data" || (event?.kind === "revoked" && /^d/.test(event.watchId ?? ""))) {
        return receiveDataEvent(event);
    }

    const entry = watches.get(event?.watchId);

    if (!entry) {
        return false;
    }

    if (entry.pending) {
        entry.pending.push(event);
    } else {
        apply(entry, event);
    }

    return true;
}

store.subscribe((state) => {
    const now = state.connection === "closed" ? null : state.streamId;

    if (now === stream) {
        return;
    }

    stream = now;

    // The host forgets a tab's live queries with its stream: register each again.
    for (const entry of entries) {
        void register(entry);
    }
});

/**
 * Watch a record query of `module`'s `collection`, read as the browser module `consumer` reads it. `onChange(current,
 * error)` runs with each new result. Gives a handle with the `watchId`, the `current` result, and `stop()`.
 */
export function watchQuery(spec, onChange) {
    if (entries.size >= MOST) {
        throw new Error(`pocket.watchQuery: this tab already watches ${MOST} queries`);
    }

    const { consumer, module, collection, conversationId, query } = spec ?? {};
    const watchId = `q${Date.now().toString(36)}${(counter++).toString(36)}`;
    const entry = {
        watchId,
        spec: {
            consumer,
            module,
            collection,
            ...(conversationId === undefined ? {} : { conversationId }),
            query,
        },
        onChange,
        current: undefined,
        error: undefined,
        seq: 0,
        turn: 0,
        pending: null,
        stopped: false,
        serverId: undefined,
    };

    entries.add(entry);
    void register(entry);

    return {
        watchId,
        get current() {
            return entry.current;
        },
        stop() {
            if (entry.stopped) {
                return;
            }

            entry.stopped = true;
            entries.delete(entry);
            forget(entry);
        },
    };
}
