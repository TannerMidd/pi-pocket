// What the transcript's parts share: when a session's first rows settled, the message clock, the unrolling of what a
// person opened, a kept map's bound, the subagents' key, and `Memo`. It imports no part of the transcript.
import { Component } from "preact";
import { fromServer } from "./seen.js";
import { stateOf } from "./subagents.js";
import { clockTime } from "./ui.js";

/**
 * The conversation whose first rows have rendered: rows that mount after that are new (a message sent, a report
 * arriving) and slide into place. Rows already there when a session opens just appear.
 */
export let settledFor = null;

/** Set `settledFor`, which only this module can write: `Transcript` does as a session's rows settle. */
export function settle(conversationId) {
    settledFor = conversationId;
}

/** When a message was sent, from the server's time: "10:42" today, "Oct 3 10:42" before. */
export const clock = (at) => clockTime(new Date(fromServer(at)));

/**
 * `unrolling` for what a person opened just now (`unrolled`, when they tapped it): it unrolls (style.css). What opens by
 * itself, as a session opens or a group goes live, shows at once. Never tapped is -Infinity, not 0: the page's clock
 * starts at 0 as it loads, so 0 would read as a tap just now.
 */
export const unrolling = (unrolled) =>
    performance.now() - unrolled.current < 600 ? "unrolling" : "";

/** Keep `value` in `map`, one of the transcript's kept maps, the oldest going once there are many. */
export function keep(map, key, value) {
    map.delete(key);
    map.set(key, value);

    if (map.size > 500) {
        map.delete(map.keys().next().value);
    }
}

/** A touch screen, where scrollers glide on after a flick and their scroll bars take no room. */
export const COARSE = matchMedia("(pointer: coarse)");

/** `agentsKey` for each list of subagents the server sent: every report and subagent call asks, on every draw. */
const agentsKeys = new WeakMap();
const NO_AGENTS = [];

/** The subagents as their rows and lines show them: who, where, and how they stand. */
export function agentsKey(view) {
    const agents = view.subagents ?? NO_AGENTS;

    if (!agentsKeys.has(agents)) {
        agentsKeys.set(
            agents,
            agents
                .map(
                    (agent) =>
                        `${agent.name}:${agent.conversationId}:${stateOf(agent)}:${agent.askedAt ?? ""}:${agent.answeredAt ?? ""}`,
                )
                .join(),
        );
    }

    return agentsKeys.get(agents);
}

/** One item of the transcript, rendered again only when its `deps` change. Its cards keep their open state. */
export class Memo extends Component {
    shouldComponentUpdate(next) {
        const before = this.props.deps;
        const after = next.deps;

        return (
            before.length !== after.length ||
            before.some((value, index) => !Object.is(value, after[index]))
        );
    }

    render({ children }) {
        return children;
    }
}
