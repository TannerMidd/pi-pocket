/**
 * One subagent at work, as a sub-tile: the state square in its session's folder color, its name and state, and what it
 * does this moment, from its own peek (or, until that arrives, what it was asked).
 */
export function createAgentTile({ html }) {
    return function AgentTile({ agent, color, onOpen }) {
        const waiting = agent.state === "waiting" || agent.call !== null;
        const state = waiting ? "waiting" : "working";
        // A call it waits on is the call alone: the tile says that it needs approval.
        const doing =
            agent.call ?? agent.now ?? (agent.asked ? `Working on: ${agent.asked}` : "Working…");

        return html`<button
            class=${`agent-tile ${state} `}
            data-peek=${agent.id}
            data-peek-kind="agent"
            title=${`${agent.name}: ${doing}`}
            aria-label=${`${agent.name}, ${waiting ? "needs approval" : "working"}: ${doing}`}
            onClick=${onOpen}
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
