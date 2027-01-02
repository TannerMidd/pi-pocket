// `core:sessions`: what modules know of the session this tab shows (`pocket.use("core:sessions")`). Only facts that the
// server sent this person for this session. Not the machine's home folder: `short` shortens a path without it.
import { changingAccount } from "./api-client.js";
import { canSteer, scoped } from "./people-state.js";
import { provideCore } from "./points.js";
import { headLabel } from "./sheets/branch.js";
import { store, worktreeReleasedOf } from "./store-state.js";
import { shortPath } from "./ui.js";

const REMOTE = /^[a-z][a-z0-9+.-]+:\/\//i;
let last = null;

function read() {
    const state = store.state;
    const { conversationId: id, me, view } = state;
    // A view that is still another session's says nothing of this one.
    const ready = id !== null && view.conversation?.id === id;
    const cwd = ready ? (view.agent?.cwd ?? view.conversation.cwd ?? null) : null;
    const steers = Boolean(me) && canSteer();

    return {
        id,
        ready,
        cwd,
        folder: cwd === null ? null : shortPath(cwd, state.server?.home),
        // Another machine's folder (`ssh://…`): the server reads no files there.
        remote: ready && (REMOTE.test(cwd ?? "") || REMOTE.test(view.conversation.cwd ?? "")),
        branch: (ready && headLabel(view.branch)) || null,
        busy: ready && view.live?.busy === true,
        latest: (ready && view.order.at(-1)) || null,
        canSteer: steers,
        // With turns on, only the driver acts.
        drives: steers && (!view.turns?.on || view.turns.driver === me.id),
        owner: me?.role === "owner",
        missing: Boolean(state.missing),
        released: Boolean(worktreeReleasedOf(id, state)),
    };
}

/** The same frozen object until a fact changes, so that effects can depend on it. */
function get() {
    const next = read();

    if (last === null || Object.keys(next).some((key) => !Object.is(next[key], last[key]))) {
        last = Object.freeze(next);
    }

    return last;
}

/** A live local folder for a module's change feed or step action. Never a peek or a scoped invitation. */
export function fileSession(id) {
    const now = get();
    const { connection, holding, board, page } = store.state;

    return Number.isSafeInteger(id) &&
        id > 0 &&
        now.id === id &&
        now.ready &&
        now.canSteer &&
        now.cwd &&
        !scoped() &&
        !now.missing &&
        !now.remote &&
        !now.released &&
        !changingAccount &&
        !holding &&
        !board &&
        !page &&
        connection === "open"
        ? now
        : null;
}

provideCore(
    "sessions",
    Object.freeze({
        get,
        /** Calls `run` when a fact changes. Returns how to stop. */
        subscribe(run) {
            let seen = get();

            return store.subscribe(() => {
                const now = get();

                if (now !== seen) {
                    seen = now;
                    run();
                }
            });
        },
        short: (path) => shortPath(path, store.state.server?.home),
    }),
);
