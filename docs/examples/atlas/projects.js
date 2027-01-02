// What Atlas shows, worked out from the sessions a view gets: no drawing and no app here, so a test can call it.

const DAY = 86_400_000;

/** How much a state wants to be seen: what waits for the person, then what works, then what is new, then the rest. */
const RANK = { waiting: 0, failed: 1, done: 2, limited: 3, working: 3, idle: 4 };

export const rank = (session) => (session.needsYou ? 0 : (RANK[session.state] ?? 4));

/** A state in words, for the board and for screen readers. An idle session says nothing. */
export const WORDS = {
    waiting: "waits for you",
    failed: "stopped with an error",
    done: "is done",
    limited: "waits for a usage limit",
    working: "is working",
    idle: "",
};

const parts = (folder) => folder.split(/[/\\]/).filter(Boolean);

/** A folder's name; with its parent's when 2 projects would read the same. */
function names(folders) {
    const last = (folder) => parts(folder).at(-1) ?? folder;
    const seen = new Map();

    for (const folder of folders) {
        seen.set(last(folder), (seen.get(last(folder)) ?? 0) + 1);
    }

    return new Map(
        folders.map((folder) => [
            folder,
            seen.get(last(folder)) > 1
                ? parts(folder).slice(-2).join("/")
                : last(folder) || "No folder",
        ]),
    );
}

/**
 * The projects, one for each folder: those with something to see first, then the latest. `quiet` marks one where nothing
 * happened for `quietDays`. A linked session shows under its parent's project only while it needs the person or is new.
 */
export function projectsOf(sessions, { quietDays = 14, now = Date.now() } = {}) {
    const ids = new Set(sessions.map((session) => session.id));
    const shown = sessions.filter(
        (session) =>
            !session.archived &&
            !(ids.has(session.parentId) && rank(session) > RANK.done && !session.pinned),
    );
    const byFolder = new Map();

    for (const session of shown) {
        byFolder.set(session.cwd, [...(byFolder.get(session.cwd) ?? []), session]);
    }

    const called = names([...byFolder.keys()]);

    return [...byFolder]
        .map(([folder, members]) => {
            const latest = Math.max(...members.map((each) => each.updatedAt));
            const first = Math.min(...members.map(rank));

            return {
                folder,
                name: called.get(folder),
                latest,
                first,
                quiet:
                    first === RANK.idle &&
                    now - latest > quietDays * DAY &&
                    !members.some((each) => each.pinned),
                sessions: members.sort(
                    (a, b) =>
                        Number(b.pinned) - Number(a.pinned) ||
                        rank(a) - rank(b) ||
                        b.updatedAt - a.updatedAt,
                ),
            };
        })
        .sort((a, b) => a.first - b.first || b.latest - a.latest);
}

/** What the board says first: what needs the person, else what works now. */
export function nowOf(sessions) {
    const live = sessions
        .filter((session) => !session.archived && rank(session) < RANK.idle)
        .sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);

    return live.slice(0, 5);
}

/** How long ago, in the least room: "now", "5m", "3h", "12d". */
export function shortAgo(at, now = Date.now()) {
    const minutes = Math.max(0, Math.round((now - at) / 60_000));

    return minutes < 1
        ? "now"
        : minutes < 60
          ? `${minutes}m`
          : minutes < 48 * 60
            ? `${Math.round(minutes / 60)}h`
            : `${Math.round(minutes / 1440)}d`;
}
