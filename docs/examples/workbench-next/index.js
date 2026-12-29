// Next up's browser module. It fills Workbench's point `workbench.panel`, and asks Workbench's service to put a session
// beside. The 2 modules can load in any order, and either can go: a contribution waits for its point.
export const pocketApi = 2;

const RANK = { waiting: 0, failed: 1, done: 2 };
const WORDS = { waiting: "Waits for you", failed: "Failed", done: "Done" };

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

    pocket.style("next.css");

    function Next({ model, actions }) {
        const next = nextOf(model.sessions, model.front);
        const ids = next.map(({ id }) => id).join(",");
        const [progress, setProgress] = useState([]);

        useEffect(() => {
            if (ids === "") {
                return undefined;
            }

            const stop = new AbortController();

            // How far a brief is only adds to a row: without it, the row still says what it must.
            const load = () =>
                pocket
                    .api(`progress?ids=${ids}`, undefined, { signal: stop.signal })
                    .then(setProgress, () => {});

            void load();
            const quiet = pocket.use("workbench")?.onBrief?.(load);

            return () => {
                stop.abort();
                quiet?.();
            };
        }, [ids]);

        if (next.length === 0) {
            return html`<p class="muted small workbench-next-none">Nothing waits for you.</p>`;
        }

        return next.map((session) => {
            const { done, total } = progress.find(({ id }) => id === session.id) ?? {};

            return html`<div class="workbench-next" key=${session.id}>
                <button type="button" onClick=${() => actions.open(session.id)}>
                    <span>${session.title}</span>
                    <small data-state=${stateOf(session)}>
                        ${WORDS[stateOf(session)]}${total > 0 && `, ${done} of ${total}`}
                    </small>
                </button>
                <button
                    type="button"
                    aria-label=${`Open ${session.title} beside`}
                    onClick=${() => actions.beside(session.id)}
                >
                    Beside
                </button>
            </div>`;
        });
    }

    pocket.contribute("workbench.panel", { id: "next", title: "Next up", component: Next });
}
