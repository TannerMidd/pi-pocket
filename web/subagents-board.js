// The subagents board, in the conversation's place: every subagent in every session, while it is open. The server sends
// them all to the tab that shows it. A view (`subagents` in `views.js`) draws it from the facts here, and names which
// one to open, stop or dismiss. Pi Pocket's own view is `pocket-running` in `src/server/extensions/`; without one a
// plain list shows, so that saved and running work stays in reach.
import { useEffect, useRef, useState } from "preact/hooks";
import { agentFacts, dismissAgent, stopAgent } from "./agent-facts.js";
import { folderColor } from "./avatar.js";
import { boardActive, BoardFrame, closeBoard, PHONE, useMatches } from "./board-frame.js";
import { keeper } from "./facts.js";
import { useOnScreen } from "./on-screen.js";
import { api, canSteer, navigate, store } from "./store.js";
import { seeFailure, showHidden } from "./subagents.js";
import { html, Icon } from "./ui.js";
import { renderView } from "./views.js";

// While the board shows, this tab gets every subagent with each session list: the server is told which connection
// wants them, again on each new one (a reconnect or a restart; a session switch keeps the connection), and when the
// board closes.
let told = null;
/** Numbers each request, so the server drops one that arrives after a newer one. */
let seq = 0;

/** Tell the server whether this tab's connection wants every subagent, when that changed. */
function sync(state) {
    const wanted = state.board === "subagents" && state.streamId ? state.streamId : null;

    if (wanted === told) {
        return;
    }

    if (told !== null) {
        api("subagents", { connection: told, on: false, seq: ++seq }).catch(() => {});
    }

    told = wanted;

    // A request lost with the network is asked again on the connection that follows; one that failed while the
    // connection stayed, again in a moment.
    if (wanted !== null) {
        api("subagents", { connection: wanted, on: true, seq: ++seq }).catch(() => {
            if (told === wanted) {
                told = null;
                setTimeout(() => sync(store.state), 2000);
            }
        });
    }
}

store.subscribe(sync);

const STATES = ["waiting", "failed", "working", "stopped", "done"];

/**
 * A session's subagents by state. The board leaves out a session's oldest finished ones (the server's
 * `BOARD_FINISHED`), which the session list still counts (`known`): never fewer than the ones here, as the two lists
 * can arrive a moment apart.
 */
function countOf(agents, known) {
    const counts = {};

    for (const state of STATES) {
        const here = agents.filter((agent) => agent.state === state).length;

        counts[state] = Math.max(here, known?.[state] ?? 0);
    }

    return Object.freeze(counts);
}

const kept = keeper();

/** The sessions with subagents, in the order the server gives, each with its own. */
function read({ boardAgents, sessions }) {
    const listed = new Map(sessions.map((session) => [session.id, session]));
    const groups = new Map();

    for (const agent of boardAgents ?? []) {
        const facts = kept.keep(agent.conversationId, {
            ...agentFacts(agent),
            session: agent.id,
        });

        groups.set(agent.id, [...(groups.get(agent.id) ?? []), facts]);
    }

    kept.done();

    return Object.freeze(
        [...groups].map(([id, agents]) => {
            const session = listed.get(id);

            return Object.freeze({
                id,
                title: session ? (session.title ?? "New session") : `Session ${id}`,
                color: folderColor(session?.cwd),
                counts: countOf(agents, session?.subagents),
                agents: Object.freeze(agents),
            });
        }),
    );
}

/** What shows without a view: each session's subagents, and the ways to open and stop one. */
function PlainSubagents({ model, actions }) {
    const { loaded, sessions, steer } = model;

    return html`<header class="board-head">
            <div class="board-title"><h2>Subagents</h2></div>
            <button class="icon-button" aria-label="Close" onClick=${actions.close}>
                <${Icon} name="close" />
            </button>
        </header>
        <div class="board-list">
            ${
                sessions.length === 0 &&
                html`<div class="board-empty">
                    ${loaded ? "No subagents yet." : "Loading subagents…"}
                </div>`
            }
            ${sessions.flatMap(({ title, agents }) =>
                agents.map(
                    ({ id, name, state, call, error, asked, now, needsYou }) => html`<div
                        key=${id}
                        class="plain-row"
                        data-peek=${id}
                    >
                        <button class="plain-open" onClick=${() => actions.open(id)}>
                            <span>${name} · ${title}</span>
                            <span class="muted small">
                                ${state}${" · "}${call ?? now ?? error ?? asked ?? ""}
                            </span>
                        </button>
                        ${
                            steer &&
                            ["working", "waiting"].includes(state) &&
                            html`<button class="button small" onClick=${() => actions.stop(id)}>
                                Stop
                            </button>`
                        }
                        ${
                            steer &&
                            needsYou &&
                            state === "failed" &&
                            html`<button class="button small" onClick=${() => actions.dismiss(id)}>
                                Dismiss
                            </button>`
                        }
                    </div>`,
                ),
            )}
        </div>`;
}

export function SubagentsBoard() {
    const { boardAgents, boardFocus } = store.state;
    const phone = useMatches(PHONE);
    const box = useRef(null);
    // A subagent to begin at: one that a peek tile's "N more" asked for.
    const [focus, setFocus] = useState(boardFocus ?? null);
    const latest = useRef(boardAgents);

    latest.current = boardAgents;
    // What the subagents on the screen do now comes from their own peeks, while they show.
    useOnScreen(box);
    useEffect(() => {
        if (boardFocus !== undefined && boardFocus !== null) {
            setFocus(boardFocus);
            store.set({ boardFocus: null });
        }
    }, [boardFocus]);

    const find = (id) => latest.current?.find((agent) => agent.conversationId === id);

    const actions = {
        close: closeBoard,
        /**
         * Open a subagent's conversation, where an approval it waits for can be answered; a failure it shows is seen
         * there, and one hidden from its session's bar shows there again. Before the board closes, while its subagents
         * are known.
         */
        open(id) {
            const agent = find(id);

            if (agent) {
                seeFailure(agent);
                showHidden(agent);
                closeBoard();
                navigate(agent.conversationId);
            }
        },
        openSession(id) {
            if (latest.current?.some((agent) => agent.id === id)) {
                closeBoard();
                navigate(id);
            }
        },
        stop: (id) => stopAgent(find(id)),
        dismiss: (id) => void dismissAgent(find(id)),
    };
    const model = {
        phone,
        active: boardActive(),
        steer: canSteer(),
        loaded: boardAgents !== null && boardAgents !== undefined,
        focus,
        sessions: read(store.state),
    };

    return html`<${BoardFrame}
        part="subagents-board"
        label="Subagents in every session"
        phone=${phone}
        box=${box}
    >
        ${renderView(
            "subagents",
            () => html`<${PlainSubagents} model=${model} actions=${actions} />`,
            () => ({ model, actions, parts: {} }),
        )}
    <//>`;
}
