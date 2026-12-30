// The board as the server has it, and what this browser remembers about reading it. Nothing loads until the page opens.
import { activeAt, firstNew } from "./model.js";

/** What this browser keeps between visits: thread ids and times, never words. */
const SEEN = "x.agent-board-starter.seen";
/** Several posts at once are one reading of the board. */
const SETTLE_MS = 120;

function stored() {
    try {
        const { since, through } = JSON.parse(localStorage.getItem(SEEN)) ?? {};

        return Number.isFinite(since) ? { since, through: { ...through } } : null;
    } catch {
        return null;
    }
}

export function createLive(pocket) {
    const listeners = new Set();
    // `marks` counts what was read here, so that what shows it draws again.
    const state = { threads: null, error: "", news: false, marks: 0 };
    let seen = stored();
    let open = 0;
    let reading = null;
    let again = false;
    let timer = 0;

    function tell(change) {
        Object.assign(state, change);

        for (const run of [...listeners]) {
            run();
        }
    }

    function remember() {
        // Another tab can have read more: keep the later time of each thread.
        for (const [id, at] of Object.entries(stored()?.through ?? {})) {
            seen.through[id] = Math.max(at, seen.through[id] ?? 0);
        }

        const ids = new Set(state.threads?.map((thread) => thread.id));

        seen.through = Object.fromEntries(
            Object.entries(seen.through).filter(([id, at]) => ids.has(id) && at > seen.since),
        );

        try {
            localStorage.setItem(SEEN, JSON.stringify(seen));
        } catch {
            // A browser that keeps nothing still knows until the page reloads.
        }
    }

    async function read() {
        do {
            again = false;

            try {
                const threads = await pocket.api("threads");

                // What was there before the first visit is not news.
                if (!seen) {
                    seen = { since: Math.max(Date.now(), ...threads.map(activeAt)), through: {} };
                    state.threads = threads;
                    remember();
                }

                tell({ threads, error: "", news: false });
            } catch (failure) {
                tell({ error: failure.message });
            }
        } while (again);

        reading = null;
    }

    /** The board now. One reading at a time: a change during one makes it read again. */
    function refresh() {
        clearTimeout(timer);

        if (reading) {
            again = true;
        } else {
            reading = read();
        }

        return reading;
    }

    const readAt = (id) => seen?.through[id] ?? seen?.since ?? Infinity;

    pocket.on("changed", () => {
        clearTimeout(timer);

        if (open) {
            timer = setTimeout(refresh, SETTLE_MS);
        } else if (!state.news) {
            tell({ news: true });
        }
    });

    return {
        state,
        refresh,
        readAt,
        firstNew: (thread) => firstNew(thread, readAt(thread.id)),

        subscribe(run) {
            listeners.add(run);

            return () => listeners.delete(run);
        },

        markRead(thread) {
            const at = activeAt(thread);

            if (seen && at > readAt(thread.id)) {
                seen.through[thread.id] = at;
                remember();
                tell({ marks: state.marks + 1 });
            }
        },

        /** While the page shows: events, and what an event could not tell while this tab slept or was offline. */
        watch() {
            const sessions = pocket.use?.("core:session-list");
            let connection = sessions?.connection();

            const wake = () => document.visibilityState === "visible" && refresh();

            const unlisten = sessions?.subscribe(() => {
                const now = sessions.connection();

                if (now === "open" && connection !== "open") {
                    void refresh();
                }

                connection = now;
            });

            const elsewhere = (event) => {
                if (event.key === SEEN && stored()) {
                    seen = stored();
                    tell({ marks: state.marks + 1 });
                }
            };

            open += 1;
            void refresh();
            document.addEventListener("visibilitychange", wake);
            addEventListener("storage", elsewhere);

            return () => {
                open -= 1;
                clearTimeout(timer);
                unlisten?.();
                document.removeEventListener("visibilitychange", wake);
                removeEventListener("storage", elsewhere);
            };
        },

        /** Change the board, then read it, so that the page shows what it did. */
        async send(action) {
            const answer = await pocket.api("threads", action);

            await refresh();

            return answer;
        },
    };
}
