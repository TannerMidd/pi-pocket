// What the transcript's parts share: when new rows can move, the message clock, the unrolling of what a
// person opened, a kept map's bound, the subagents' key, `Memo`, and the rows that a view draws. It imports no part of
// the transcript.
import { Component } from "preact";
import { fromServer } from "./seen.js";
import { DEFAULTS } from "./shipped-points.js";
import { stateOf } from "./subagents.js";
import { clockTime, html } from "./ui.js";
import { openSheet, store } from "./store.js";
import { renderDefault } from "./views.js";

/** What a module may ask for: done only for the person and the session it was drawn for, while that session shows. */
export function inSession(conversationId, run) {
    const person = store.state.me?.id;

    return (...args) => {
        const { conversationId: open, me, missing, view } = store.state;

        if (
            me?.id === person &&
            open === conversationId &&
            view.conversation?.id === conversationId &&
            !missing
        ) {
            run(...args);
        }
    };
}

/**
 * A point of the installed conversation, for what the app draws itself in a sealed row: its default, never the one a
 * person chose, which has no business with an agent's words.
 */
export function installedPoint(point, original, props) {
    const module = DEFAULTS.message?.split(":")[1];
    const known = store.state.server?.ui?.some(
        (entry) => entry.module === module && entry.shipped === true,
    );

    return known ? renderDefault(`${module}.${point}`, original, () => ({ props })) : original();
}

/** A view can ask to open a built-in sheet for its row, not navigate to an arbitrary entry or act on it. */
export function openTranscriptEntry(conversationId, id) {
    const { view, history, missing } = store.state;

    if (
        !Number.isSafeInteger(id) ||
        missing ||
        store.state.conversationId !== conversationId ||
        view.conversation?.id !== conversationId
    ) {
        return;
    }

    const entry = view.entries.get(id) ?? history?.find((each) => each.id === id);

    if (entry?.kind === "user" || entry?.kind === "assistant") {
        openSheet({ type: "message", entryId: id });
    }
}

/** The conversation drawing a live update, or null for history, a catch-up, or reduced motion. */
export let settledFor = null;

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

const sameDeps = (before, after) =>
    before.length === after.length &&
    before.every((value, index) => Object.is(value, after[index]));

/**
 * The rows of one draw as a view gets them: the page's, or the steps of a group. A row's facts are the same object for
 * as long as what it shows is the same, so a view can skip it, and a long thread stays cheap while Pi streams into its
 * newest message.
 */
export function createRows() {
    let before = new Map();
    let rows = new Map();
    let mounts = {};

    return {
        begin() {
            before = rows;
            rows = new Map();
            mounts = {};
        },
        /** One row: `facts()` when it is new or changed, and `draw(facts)`, what only the app draws of it. */
        row(key, deps, facts, draw) {
            const name = String(key);
            let row = before.get(name);

            if (!row || !sameDeps(row.deps, deps)) {
                const now = Object.freeze({ key: name, ...facts() });

                row = {
                    deps,
                    facts: now,
                    // As lasting as the facts, so that a kept row does not draw its mount again either (`views.js`).
                    mount: () => html`<${Memo} deps=${deps}>${draw(now)}<//>`,
                };
            }

            rows.set(name, row);
            mounts[name] = row.mount;

            return row.facts;
        },
        mounts: () => mounts,
    };
}
