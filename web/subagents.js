// A session's subagents: their states and times, a failure dealt with, a hidden one shown again, and their model in a
// pill. The work bar above the message box (`team-bar.js`) and the subagents board (`subagents-board.js`) draw them.
import { modelText } from "./agent-now.js";
import { fromServer } from "./seen.js";
import { api, canSteer, navigate, store } from "./store.js";
import { formatDuration, html } from "./ui.js";

// The work bar and the board name a subagent's model the way a peek tile does (`agent-now.js`).
export { modelText };

/** The server's time of the newest thing a subagent did: asked, or answered. */
export const newest = (agent) => Math.max(agent.askedAt ?? 0, agent.answeredAt ?? 0);

/** Unfold the work bar, as the top bar's count of working subagents does: for this session only. */
export const openSubagents = () => store.set({ teamOpen: store.state.conversationId });

/** Where a subagent is: waiting for approval, working, done, stopped, or failed. */
export const stateOf = (agent) =>
    agent.waiting
        ? "waiting"
        : agent.busy
          ? "working"
          : agent.stopped
            ? "stopped"
            : agent.failed
              ? "failed"
              : "done";

/** A failed subagent nobody has dealt with yet: it needs someone, on the board, the rail, and the session list. */
export const unresolved = (agent) => stateOf(agent) === "failed" && agent.dealt !== true;

/** Say a subagent's failure was dealt with: the one this browser shows (by its time), so a newer one still shows. */
export const dismiss = (agent) =>
    api(`c/${agent.conversationId}/dismiss`, { at: agent.answeredAt ?? 0 });

/** A failure shown to someone who can deal with it, who opens the subagent: seen, it needs nobody now. */
export function seeFailure(agent) {
    if (agent && unresolved(agent) && canSteer()) {
        dismiss(agent).catch(() => {});
    }
}

/** A hidden subagent someone who can steer opens shows in its session's bar again. */
export function showHidden(agent) {
    if (agent?.hidden && canSteer()) {
        api(`c/${agent.conversationId}/hidden`, { hidden: false }).catch(() => {});
    }
}

/** Open a subagent's conversation, from this session's subagents or the board; a failure it had is seen there. */
export function openSubagent(id) {
    const { boardAgents, view } = store.state;
    const agent = [...(view.subagents ?? []), ...(boardAgents ?? [])].find(
        (each) => each.conversationId === id,
    );

    seeFailure(agent);
    showHidden(agent);
    navigate(id);
}

/** How long since `ms`, a time the server took: "45s", "3m 05s", "1h 12m". */
export function elapsed(ms) {
    return formatDuration(Date.now() - fromServer(ms));
}

/** The order of the states, in the dots and the rows: waiting, working, trouble, then done. */
const RANK = { waiting: 0, working: 1, failed: 2, stopped: 3, done: 4 };

/** By state; waiting and working ones newest asked first, the rest newest answer first. */
export function ordered(agents) {
    return [...agents].sort(
        (a, b) =>
            RANK[stateOf(a)] - RANK[stateOf(b)] ||
            (a.waiting || a.busy
                ? (b.askedAt ?? 0) - (a.askedAt ?? 0)
                : (b.answeredAt ?? 0) - (a.answeredAt ?? 0)),
    );
}

/**
 * The model a subagent runs on, in a small pill: "↗" before it when it is not its session's model. Nothing before the
 * server knows it.
 */
export function SubagentModel({ agent, thinking = true }) {
    const text = modelText(agent, { thinking });

    return text && html`<span class="agent-model">${text}</span>`;
}
