// Record invalidations share this tab's event stream. Send the set only when it changes or the stream reconnects.
import { api, onRecords, store } from "./store.js";

const groups = new Map();
const keyOf = ({ consumer, module, collection, conversationId }) =>
    `${consumer}\0${module}\0${collection}\0${conversationId ?? ""}`;
const retry = [1000, 3000, 10_000];
let failures = 0;
let timer;
let stream;
let seq = 0;
let scheduled;
let sending;

function notify(group) {
    for (const run of [...group.listeners]) {
        if (group.listeners.has(run)) {
            run();
        }
    }
}

onRecords((message) => {
    const group = groups.get(keyOf(message));

    if (group) {
        notify(group);
    }
});

async function send() {
    const connection = store.state.streamId;

    if (!connection || store.state.connection === "closed") {
        return;
    }

    const turn = ++seq;
    const watches = [...groups.values()].map((group) => group.spec);

    try {
        await api("extension-records/watch", { connection, seq: turn, watches });
    } catch (error) {
        if (turn === seq && ![400, 401, 403, 404].includes(error.status)) {
            // The first read can finish while the subscription is missing. Re-read once after recovery.
            for (const group of groups.values()) {
                group.refresh = true;
            }

            timer = setTimeout(schedule, retry[Math.min(failures++, retry.length - 1)]);
        }

        return;
    }

    if (turn !== seq || connection !== store.state.streamId) {
        return;
    }

    failures = 0;

    // An edit or revoke may have happened while disconnected. Never replay an old result.
    for (const group of [...groups.values()]) {
        if (group.refresh) {
            group.refresh = false;
            notify(group);
        }
    }
}

function schedule() {
    clearTimeout(timer);
    scheduled ??= Promise.resolve().then(() => {
        scheduled = null;
        const task = send();

        sending = task;

        return task.finally(() => {
            if (sending === task) {
                sending = null;
            }
        });
    });
}

store.subscribe((state) => {
    const now = state.connection === "closed" ? null : state.streamId;

    if (now === stream) {
        return;
    }

    stream = now;
    failures = 0;

    for (const group of groups.values()) {
        group.refresh = true;
    }

    if (now && groups.size) {
        schedule();
    }
});

/** Order a subscribing module's first read after registration, so an intervening write cannot be missed. */
export function recordsReady(consumer) {
    const pending = scheduled ?? sending;

    if (pending && [...groups.values()].some((group) => group.spec.consumer === consumer)) {
        return pending;
    }
}

/** A live read never retains one person's result while a new scope, provider or permission settles. */
export function useRecordQuery(pocket, path, targets) {
    if (
        typeof path !== "string" ||
        !Array.isArray(targets) ||
        !targets.length ||
        targets.length > 64
    ) {
        throw new Error("pocket.useRecordQuery: give a GET path and 1 to 64 record targets");
    }

    const { me } = store.state;
    const key = JSON.stringify([path, targets, me?.id, me?.role]);
    const [answer, set] = pocket.useState(null);
    const [turn, refresh] = pocket.useReducer((n) => n + 1, 0);

    pocket.useLayoutEffect(() => {
        const stops = [];
        let current;

        const clear = () => {
            current?.abort();
            set(null);
        };

        const read = async () => {
            clear();
            const request = new AbortController();
            const { signal } = request;

            current = request;

            try {
                const data = await pocket.api(path, undefined, { signal });

                if (!signal.aborted) {
                    set({ key, turn, data });
                }
            } catch (error) {
                if (!signal.aborted) {
                    set({ key, turn, error });
                }
            }
        };

        const stop = () => {
            current?.abort();

            for (const off of stops) {
                off();
            }
        };

        try {
            for (const target of targets) {
                stops.push(pocket.onRecords(target, read));
            }

            stops.push(
                store.subscribe((state) => {
                    if (
                        state.connection === "closed" ||
                        state.me?.id !== me?.id ||
                        state.me?.role !== me?.role
                    ) {
                        clear();
                    }
                }),
            );
            void read();
        } catch (error) {
            stop();
            set({ key, turn, error });
        }

        return stop;
    }, [key, turn]);

    return answer?.key === key && answer.turn === turn
        ? { loading: false, data: answer.data, error: answer.error, refresh }
        : { loading: true, refresh };
}

export function watchRecords(spec, run) {
    const key = keyOf(spec);
    let group = groups.get(key);

    if (!group) {
        if (groups.size >= 64) {
            throw new Error("pocket.onRecords: this tab already watches 64 targets");
        }

        group = { spec, listeners: new Set(), refresh: false };
        groups.set(key, group);
        schedule();
    }

    group.listeners.add(run);

    return () => {
        if (group.listeners.delete(run) && !group.listeners.size) {
            groups.delete(key);
            schedule();
        }
    };
}
