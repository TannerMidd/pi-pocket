// What changed in the session's folder: one answer for each session, and one request at a time, shared by all that show it.

/** How long after the session moves on the changes are read again: soon when quiet, less often while Pi works. */
const QUIET_WAIT = 1200;
const BUSY_WAIT = 4000;
/** While Pi works, the longest the changes go without being read again. */
const BUSY_MAX = 8000;

/** The files to review, and their lines: outside a repository Pi's edits are all there is. */
export function totalsOf(changes) {
    // In a repository, Pi's other edits are what was committed since.
    const files = [...(changes?.files ?? []), ...(changes?.repo ? [] : (changes?.piOnly ?? []))];
    const sum = (field) => files.reduce((total, file) => total + (file[field] ?? 0), 0);

    return {
        // The server lists only the first: `more` is how many it left out.
        count: files.length === 0 ? 0 : files.length + (changes.more ?? 0),
        added: sum("added"),
        removed: sum("removed"),
    };
}

export function createChanges(pocket, kit) {
    const { useEffect, useRef } = pocket;
    const { files, session, useSession } = kit;
    /** By session: `{ data, error, pending, at, entry }`. */
    const cache = new Map();
    const listeners = new Set();

    const subscribe = (run) => {
        const listener = () => run();

        listeners.add(listener);

        return () => listeners.delete(listener);
    };

    /** Ask again for what changed in a session's folder, at most once at a time. */
    function reload(id = session().id) {
        const known = cache.get(id) ?? { data: null, error: null, pending: null };

        if (known.pending) {
            return known.pending;
        }

        // The session's newest entry when it asked: nothing newer, and Pi quiet, what it said still holds.
        const entry = id === session().id ? session().latest : null;
        const before = [known.data, known.error];

        known.pending = files()
            .changes(id)
            .then(
                (data) => {
                    // The same answer keeps its object, so what is built from it is not built again.
                    const same = JSON.stringify(data) === JSON.stringify(known.data);

                    Object.assign(known, {
                        data: same ? known.data : data,
                        error: null,
                        at: Date.now(),
                        entry,
                    });
                },
                (failure) => {
                    // The person went to another session: this one is read again when it shows.
                    if (failure.name !== "AbortError") {
                        known.error = failure.message;
                    }
                },
            )
            .then(() => {
                known.pending = null;

                if (known.data !== before[0] || known.error !== before[1]) {
                    for (const run of [...listeners]) {
                        run();
                    }
                }
            });
        cache.set(id, known);

        return known.pending;
    }

    /**
     * What changed in this session's folder, `{ changes, error }`, fetched when first wanted and again a moment after the
     * session moves on (Pi's edits show up on their own) while `live`. A tab out of sight waits until it shows again;
     * with nothing new since the last answer and Pi quiet, the answer holds (Refresh asks again).
     */
    function useChanges(live = true) {
        const { id, ready, latest, busy } = useSession();
        const known = cache.get(id);
        // Before the session's facts arrive, a request could be for a folder on another machine.
        const active = live && ready;
        // The first look after it shows (or turns live) always asks: the folder can have changed outside the session (an
        // editor, a terminal, another session), and so can it while the tab was out of sight.
        const first = useRef(true);

        kit.useChanges(subscribe);
        useEffect(() => {
            if (active && !cache.get(id)?.data) {
                first.current = false;
                reload(id);
            }
        }, [id, active]);
        useEffect(() => {
            if (!active) {
                first.current = true;

                return;
            }

            const look = (always) => {
                const known = cache.get(id);

                if (
                    document.hidden ||
                    (!always && !busy && known?.data && known.entry === latest)
                ) {
                    return;
                }

                reload(id);
            };

            const shown = () => !document.hidden && look(true);
            // While Pi works, entries come quickly: look less often then, but at least every few seconds.
            const since = Date.now() - (cache.get(id)?.at ?? 0);
            const wait = busy ? Math.max(0, Math.min(BUSY_WAIT, BUSY_MAX - since)) : QUIET_WAIT;
            const timer = setTimeout(() => {
                look(first.current);
                first.current = false;
            }, wait);

            document.addEventListener("visibilitychange", shown);

            return () => {
                clearTimeout(timer);
                document.removeEventListener("visibilitychange", shown);
            };
        }, [latest, busy, active, id]);

        return { changes: known?.data ?? null, error: known?.error ?? null };
    }

    return { reload, useChanges };
}
