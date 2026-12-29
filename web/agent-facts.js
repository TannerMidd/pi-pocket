// What a view gets of a subagent (`agentFacts`), on the board, on a peek tile and in the work bar, and what a person can
// do with one from there. Each action checks who asks when it is used, and the server checks again.
import { modelText, nowDoing } from "./agent-now.js";
import { fromServer } from "./seen.js";
import { api, attempt, canSteer, notify, store } from "./store.js";
import { dismiss, stateOf, unresolved } from "./subagents.js";

const local = (at) => (at ? fromServer(at) : null);

/** The failures (by subagent and time) that this browser asked to dismiss: a newer one can be dismissed again. */
const dismissed = new Set();
const failureOf = (agent) => `${agent.conversationId}:${agent.answeredAt ?? 0}`;

/** A waiting call in a few words, as a tile's line has them. */
const callWords = (call) => (call ? `${call.tool} ${call.subject}`.trim() : null);

export function agentFacts(agent, peek = store.state.peeks?.[agent.conversationId]) {
    return {
        id: agent.conversationId,
        name: agent.name,
        state: stateOf(agent),
        // Its own peek can say so before the list does.
        call: callWords(agent.waiting ? agent.approval : peek?.approvals?.[0]),
        // Until its peek arrives, nothing is known but that it works.
        now: peek === undefined && agent.limited === undefined ? null : nowDoing(agent, peek),
        needsYou: agent.waiting === true || unresolved(agent),
        dealt: agent.dealt === true,
        dismissing: dismissed.has(failureOf(agent)),
        asked: agent.asked || null,
        error: agent.error || null,
        reporting: Boolean(agent.reporting),
        model: modelText(agent),
        shortModel: modelText(agent, { thinking: false }),
        askedAt: local(agent.askedAt),
        answeredAt: local(agent.answeredAt),
    };
}

/**
 * Dismiss a failure: dealt with, it no longer needs anyone, here and in the session list. Off while it is asked, and
 * once dismissed until the board shows it; refused because it failed again since, it says so.
 */
export async function dismissAgent(agent) {
    if (!agent || !unresolved(agent) || !canSteer() || dismissed.has(failureOf(agent))) {
        return;
    }

    const failure = failureOf(agent);

    dismissed.add(failure);
    store.set({});
    const answer = await attempt(() => dismiss(agent));

    if (answer?.dismissed !== true) {
        dismissed.delete(failure);
        store.set({});
    }

    if (answer?.newer === true) {
        notify("info", `Not dismissed: ${agent.name} failed again since.`);
    }
}

/** Stop a subagent that works or waits. */
export function stopAgent(agent) {
    if (agent && canSteer() && ["working", "waiting"].includes(stateOf(agent))) {
        void attempt(() => api(`c/${agent.conversationId}/abort`, {}));
    }
}
