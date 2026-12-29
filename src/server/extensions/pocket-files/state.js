// What the Files panel shows: its tab, kept for each session, and what someone asked it to show. No imports, so Node
// tests it.

/** This device's tabs, for a browser tab that never showed the session: `[[id, tab], …]`, the newest last. */
const DEVICE = "pocket.filesTabs";
const KEPT = 200;
const own = (id) => `pocket.filesTab.${id}`;
const isTab = (tab) => tab === "files" || tab === "changes";

/**
 * `session` and `device` give the browser's storages: a refused one costs the memory of a tab, no more. `older(id)`: the
 * tab that the app kept for a session before this module did.
 */
export function createState({ session, device, older = () => undefined }) {
    let state = Object.freeze({ tab: "files", target: null, ask: null });
    let shown = null;
    const listeners = new Set();

    const attempt = (run) => {
        try {
            return run();
        } catch {
            return undefined;
        }
    };

    const pairs = () => {
        const kept = attempt(() => JSON.parse(device().getItem(DEVICE)));

        return Array.isArray(kept) ? kept.filter(Array.isArray) : [];
    };

    const kept = (id) =>
        [
            attempt(() => session().getItem(own(id))),
            pairs().find(([each]) => each === id)?.[1],
            attempt(() => older(id)),
        ].find(isTab) ?? "files";

    function keep(id, tab) {
        const others = pairs().filter(([each]) => each !== id);

        attempt(() => session().setItem(own(id), tab));
        attempt(() =>
            device().setItem(DEVICE, JSON.stringify([...others, [id, tab]].slice(-KEPT))),
        );
    }

    function set(patch) {
        const next = { ...state, ...patch };

        if (shown !== null && next.tab !== state.tab) {
            keep(shown, next.tab);
        }

        state = Object.freeze(next);

        for (const run of [...listeners]) {
            run();
        }
    }

    return {
        get: () => state,
        set,
        subscribe(run) {
            const listener = () => run();

            listeners.add(listener);

            return () => listeners.delete(listener);
        },
        /** The browser's tab shows another session: that one's tab, and nothing asked for yet. */
        follow(id) {
            if (id !== shown) {
                shown = null;
                set({ tab: id === null ? "files" : kept(id), target: null, ask: null });
                shown = id;
            }
        },
    };
}
