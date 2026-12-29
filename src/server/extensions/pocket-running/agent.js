// One subagent, in words and as a sub-tile, for the board. The app has what it does now (`now`, or the `call` it waits
// on) from its own peek, while an element with its `data-peek` is on the screen.

/** The states, most urgent first: the order of the bar, the legend, the squares, and the sessions' summaries. */
export const STATES = ["waiting", "failed", "working", "stopped", "done"];

export const LABELS = {
    waiting: "Approval",
    failed: "Failed",
    working: "Working",
    stopped: "Stopped",
    done: "Done",
};

export const isLive = ({ state }) => state === "working" || state === "waiting";

/** What a subagent does now: the call waiting for an approval, or what its peek shows. */
export const doingNow = ({ call, now }) =>
    call === null ? (now ?? "Working…") : `Waiting for approval: ${call}`;

/** Two clicks (or taps) this close together open the subagent. */
const DOUBLE_MS = 350;

/**
 * A subagent's sub-tile: the state square in its session's folder color, its name and state, and what it does this
 * moment. A click picks it (`onPick`), a double one opens it.
 */
export function createAgentTile({ html, useRef }) {
    return function AgentTile({ agent, color, selected, onPick, onOpen }) {
        const waiting = agent.state === "waiting" || agent.call !== null;
        const state = waiting ? "waiting" : "working";
        // Before its peek arrives, what it was asked says more than "Working…". The tile says that a call waits.
        const doing =
            agent.call ?? agent.now ?? (agent.asked ? `Working on: ${agent.asked}` : "Working…");
        const last = useRef(0);

        // No native dblclick, which a double tap does not always make.
        const activate = () => {
            const now = Date.now();
            const twice = now - last.current < DOUBLE_MS;

            last.current = twice ? 0 : now;
            (twice ? onOpen : onPick)();
        };

        return html`<button
            class=${`agent-tile ${state} ${selected ? "on" : ""}`}
            data-peek=${agent.id}
            data-peek-kind="agent"
            title=${`${agent.name}: ${doing}`}
            aria-label=${`${agent.name}, ${waiting ? "needs approval" : "working"}: ${doing}`}
            onClick=${activate}
        >
            <span class="agent-tile-head">
                <span
                    class=${`state-mark ${state}`}
                    style=${`--folder:${waiting ? "var(--warn)" : color}`}
                    aria-hidden="true"
                ></span>
                <span class="agent-tile-name">${agent.name}</span>
                <span class="agent-tile-state">
                    ${waiting ? "needs approval" : agent.shortModel || "working"}
                </span>
            </span>
            <span class="agent-tile-now">${doing}</span>
        </button>`;
    };
}
