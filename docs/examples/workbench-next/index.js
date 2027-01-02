// Next up's browser module. It fills Workbench's point `workbench.panel`, and asks Workbench's service to put a session
// beside. The 2 modules can load in any order, and either can go: a contribution waits for its point. Only the browser
// has a stylesheet, routes and services: without them, the same rows still show and open.
export const pocketApi = 2;

const RANK = { waiting: 0, failed: 1, done: 2 };
const WORDS = { waiting: "Waits for you", failed: "Failed", done: "Done" };
const COLORS = { waiting: "var(--warn)", failed: "var(--err)", done: "var(--muted)" };

// Where things stand is in the elements, for each client. What the mouse and the fingers change is in next.css.
const ROW = { display: "flex", alignItems: "stretch" };
const OPEN = {
    display: "flex",
    flex: 1,
    alignItems: "center",
    justifyContent: "flex-start",
    gap: "12px",
    minWidth: 0,
    padding: "0 8px",
};
const TITLE = {
    flex: 1,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
};

const stateOf = ({ needsYou, state }) =>
    needsYou === "ask" ? "waiting" : needsYou === "failed" ? "failed" : state;

/** The sessions that want the person, the most urgent first, without the one in front. */
export function nextOf(sessions, front) {
    return sessions
        .filter((each) => each.id !== front && !each.archived && stateOf(each) in RANK)
        .sort(
            (a, b) =>
                RANK[stateOf(a)] - RANK[stateOf(b)] || b.updatedAt - a.updatedAt || a.id - b.id,
        )
        .slice(0, 20);
}

export default function setup(pocket) {
    if (typeof pocket.contribute !== "function") {
        return;
    }

    const { html, useEffect, useState } = pocket;

    pocket.style?.("next.css");

    /** How far each brief is, from the server. It only adds to a row: without it, the row still says what it must. */
    function useProgress(ids) {
        const [progress, setProgress] = useState([]);

        useEffect(() => {
            if (ids === "" || typeof pocket.api !== "function") {
                return undefined;
            }

            const stop = new AbortController();

            const load = () =>
                pocket
                    .api(`progress?ids=${ids}`, undefined, { signal: stop.signal })
                    .then(setProgress, () => {});

            void load();
            const quiet = pocket.use?.("workbench")?.onBrief?.(load);

            return () => {
                stop.abort();
                quiet?.();
            };
        }, [ids]);

        return progress;
    }

    function Next({ model, actions }) {
        const next = nextOf(model.sessions, model.front);
        const progress = useProgress(next.map(({ id }) => id).join(","));

        if (next.length === 0) {
            return html`<p class="muted small workbench-next-none" style=${{ padding: "6px 8px" }}>
                Nothing waits for you.
            </p>`;
        }

        return next.map((session) => {
            const state = stateOf(session);
            const { done, total } = progress.find(({ id }) => id === session.id) ?? {};

            return html`<div class="workbench-next" key=${session.id} style=${ROW}>
                <button type="button" style=${OPEN} onClick=${() => actions.open(session.id)}>
                    <span style=${TITLE}>${session.title}</span>
                    <small style=${{ flex: "none", color: COLORS[state] }}>
                        ${WORDS[state]}${total > 0 && `, ${done} of ${total}`}
                    </small>
                </button>
                <button
                    type="button"
                    class="muted"
                    aria-label=${`Open ${session.title} beside`}
                    style=${{ padding: "0 8px" }}
                    onClick=${() => actions.beside(session.id)}
                >
                    Beside
                </button>
            </div>`;
        });
    }

    // The app lists modules in the order in which they went on. `after` keeps the brief first when Workbench comes back.
    pocket.contribute("workbench.panel", {
        id: "next",
        title: "Next up",
        after: "ext:workbench:brief",
        component: Next,
    });
}
