// `core:boards`: what a module's own buttons for Running now and Subagents show and do (`pocket.use("core:boards")`). It
// opens the boards. What a board does to the work (Stop, an approval) stays there, and the server checks each request.
import { subagentsAvailable } from "./delegation.js";
import { provideCore } from "./points.js";
import { prefetchRunning } from "./running-fetch.js";
import { subagentTotals, toggleBoard, workCounts } from "./sessions.js";
import { store } from "./store.js";
import { openSubagents } from "./subagents.js";

/** The open session's subagents, or none while its view is not here yet. */
function agentsHere() {
    const { conversationId, missing, view } = store.state;

    return !missing && conversationId !== null && view.conversation?.id === conversationId
        ? (view.subagents ?? [])
        : [];
}

function get() {
    const { board, sessions } = store.state;
    const { working, waiting, failed, dealt } = subagentTotals(sessions);
    const here = agentsHere();

    return Object.freeze({
        board: board || null,
        running: Object.freeze({
            ...workCounts(sessions),
            sessions: sessions.filter((session) => session.busy || session.background > 0).length,
        }),
        subagents: Object.freeze({
            available: subagentsAvailable(),
            working,
            waiting,
            // Those that nobody dealt with yet.
            failed: Math.max(0, failed - dealt),
        }),
        here: Object.freeze({
            active: here.filter((agent) => agent.busy || agent.waiting).length,
            waiting: here.filter((agent) => agent.waiting).length,
        }),
    });
}

provideCore(
    "boards",
    Object.freeze({
        get,
        /** Open a board in the conversation's place, or close it when it shows. */
        toggle(which) {
            if (
                store.state.me &&
                (which === "running" ||
                    (which === "subagents" &&
                        (store.state.board === which || subagentsAvailable())))
            ) {
                toggleBoard(which);
            }
        },
        /** Load the Running now board ahead: a button for it is about to be pressed. */
        prefetch() {
            if (store.state.me && store.state.board !== "running") {
                prefetchRunning().catch(() => undefined);
            }
        },
        /** Unfold the open session's subagents, over its message box. */
        showHere: () => agentsHere().length > 0 && openSubagents(),
    }),
);
