// `pocket.data` (beta 5 design §2.1): reads of the tables that a module's manifest declares for the browser
// (`browser.reads`), as this tab's person, and live watches. The host sends a `records.delta` event `{ watchId, kind:
// "data" }` when a watched table changes (`src/server/http/data-routes.ts`); `record-watch.js` hands it here. The watch
// reads the query again, and tells its listener: `changed` for the store tier, the rows that came and went for a table
// with `live: "deltas"`.
import { api, store } from "./store.js";

const MOST = 32;
// By the id of each registration: a registration that went never applies a late event to the next.
const watches = new Map();
const entries = new Set();
let counter = 0;
let stream;

const read = (module, table, op) => api(`data/${encodeURIComponent(module)}/read`, { table, op });

/** The rows of `next` that are new or changed since `before`, and the ids of those that went. */
function delta(before, next) {
    const old = new Map(before.map((row) => [row.id, JSON.stringify(row)]));
    const ids = new Set(next.map((row) => row.id));

    return {
        type: "delta",
        put: next.filter((row) => old.get(row.id) !== JSON.stringify(row)),
        removed: [...old.keys()].filter((id) => !ids.has(id)),
    };
}

function tell(entry, event) {
    if (entry.stopped) {
        return;
    }

    try {
        entry.listener(event);
    } catch (error) {
        console.error(`pocket.data.watch of ${entry.table}: its listener failed`, error);
    }
}

/** Reads the query again, and tells the listener what changed. One read at a time; a change meanwhile reads again. */
async function refresh(entry) {
    if (entry.reading) {
        entry.again = true;

        return;
    }

    entry.reading = true;

    try {
        do {
            entry.again = false;

            if (entry.live !== "deltas") {
                tell(entry, { type: "changed" });
                continue;
            }

            const page = await read(entry.module, entry.table, {
                kind: "query",
                query: entry.query,
            });

            if (entry.stopped) {
                return;
            }

            const event = delta(entry.rows, page.rows);

            entry.rows = page.rows;

            if (event.put.length > 0 || event.removed.length > 0) {
                tell(entry, event);
            }
        } while (entry.again && !entry.stopped);
    } catch (error) {
        tell(entry, { type: "error", error });
    } finally {
        entry.reading = false;
    }
}

function forget(entry) {
    const connection = store.state.streamId;

    watches.delete(entry.serverId);

    if (connection && entry.serverId) {
        void api(
            `data/${encodeURIComponent(entry.module)}/watch/${entry.serverId}?connection=${encodeURIComponent(connection)}`,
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

    if (!connection || entry.stopped) {
        return;
    }

    const serverId = `d${entry.watchId}_${turn.toString(36)}`;

    entry.serverId = serverId;
    watches.set(serverId, entry);

    try {
        const answer = await api(`data/${encodeURIComponent(entry.module)}/watch`, {
            table: entry.table,
            connection,
            watchId: serverId,
        });

        if (turn !== entry.turn || entry.stopped) {
            return;
        }

        entry.live = answer.live;
        // A new stream may have missed changes: read again.
        void refresh(entry);
    } catch (error) {
        if (turn === entry.turn && !entry.stopped) {
            tell(entry, { type: "error", error });
        }
    }
}

/** A `records.delta` event of a data watch (`kind: "data"` or `"revoked"`): true when it is one of this tab's. */
export function receiveDataEvent(event) {
    const entry = watches.get(event?.watchId);

    if (!entry) {
        return false;
    }

    if (event.kind === "revoked") {
        watches.delete(event.watchId);
        tell(entry, {
            type: "error",
            error: Object.assign(new Error("This table is no longer shared with you."), {
                status: 403,
            }),
        });
    } else {
        void refresh(entry);
    }

    return true;
}

store.subscribe((state) => {
    const now = state.connection === "closed" ? null : state.streamId;

    if (now === stream) {
        return;
    }

    stream = now;

    // The host forgets a tab's watches with its stream: register each again.
    for (const entry of entries) {
        void register(entry);
    }
});

/**
 * `pocket.data` of the browser part of `module`. `guard`: how its module wraps a member (`later` holds it until a tried
 * version is live, so that a setup that awaits a read is refused; `whenLive` starts a watch once it is live; `signal`
 * ends its watches with the version).
 */
export function createPocketData(module, guard = {}) {
    const later = guard.later ?? ((_member, run) => run());
    const whenLive = guard.whenLive ?? ((run) => run());

    const table = (name, member) => {
        if (typeof name !== "string" || name === "") {
            throw new Error(`pocket.data.${member}: name a table`);
        }

        return name;
    };

    return Object.freeze({
        get: (name, key) =>
            later("data", () =>
                read(module, table(name, "get"), { kind: "get", key }).then(
                    (answer) => answer.row ?? undefined,
                ),
            ),
        query: (name, query = {}) =>
            later("data", () => read(module, table(name, "query"), { kind: "query", query })),
        watch(name, query, listener) {
            table(name, "watch");

            if (typeof listener !== "function") {
                throw new Error("pocket.data.watch: give a function");
            }

            if (entries.size >= MOST) {
                throw new Error(`pocket.data.watch: this tab already watches ${MOST} tables`);
            }

            const entry = {
                watchId: `${Date.now().toString(36)}${(counter++).toString(36)}`,
                module,
                table: name,
                query: query ?? {},
                listener,
                live: undefined,
                rows: [],
                reading: false,
                again: false,
                turn: 0,
                serverId: undefined,
                stopped: false,
            };

            const stop = () => {
                if (entry.stopped) {
                    return;
                }

                entry.stopped = true;
                entries.delete(entry);
                guard.signal?.removeEventListener("abort", stop);
                forget(entry);
            };

            if (guard.signal?.aborted) {
                return () => {};
            }

            entries.add(entry);
            guard.signal?.addEventListener("abort", stop, { once: true });
            whenLive(() => {
                if (!entry.stopped) {
                    void register(entry);
                }
            });

            return stop;
        },
    });
}
