// The subagents bar, above the message box: this session's subagents at a glance. It shows while one works or has a
// report on its way to Pi, and after they finish until it is put away. Folded, one line: how many work and how many
// are done, and what the newest one does. Unfolded, a row each: what it was asked, what it does this moment (its peek,
// as tiles have), for how long, whether its report is on its way, Stop, a tap to open it, and × to hide a finished one
// for everyone until it does something new or someone opens it.
import { useEffect, useRef, useState } from "preact/hooks";
import { nowDoing } from "./agent-now.js";
import { useOnScreen } from "./peeks.js";
import { fromServer } from "./seen.js";
import { api, attempt, canSteer, navigate, notify, openSheet, store } from "./store.js";
import { html, Icon, shortModelName, Spinner, timeAgo } from "./ui.js";

/**
 * When each session's bar was put away, in this browser, as the newest thing its subagents did then (the server's clock,
 * as theirs is): it shows again once one does something newer.
 */
const AWAY_KEY = "pocket.subagentsAway";

function awayMarks() {
    try {
        return JSON.parse(localStorage.getItem(AWAY_KEY) ?? "{}");
    } catch {
        return {};
    }
}

/** The server's time of the newest thing a subagent did: asked, or answered. */
const newest = (agent) => Math.max(agent.askedAt ?? 0, agent.answeredAt ?? 0);

function putAway(id, agents) {
    const marks = { ...awayMarks(), [id]: Math.max(0, ...agents.map(newest)) };
    // The newest few sessions' marks are enough.
    const kept = Object.entries(marks)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 50);

    localStorage.setItem(AWAY_KEY, JSON.stringify(Object.fromEntries(kept)));
}

/** Unfold the bar, as the top bar's count of working subagents does: for this session only. */
export const openSubagents = () => store.set({ subagentsOpen: store.state.conversationId });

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

/** Hide a finished subagent from its session's bar, for everyone, until it does something newer than what this shows. */
const hide = (agent) =>
    api(`c/${agent.conversationId}/hidden`, { hidden: true, at: newest(agent) });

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

/** The mark a row starts with, for a subagent that is not working. */
const MARKS = { waiting: "!", done: "✓", stopped: "■", failed: "!" };

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** How long since `ms`, a time the server took: "45s", "3m 05s", "1h 12m". */
export function elapsed(ms) {
    const seconds = Math.max(0, Math.round((Date.now() - fromServer(ms)) / 1000));

    if (seconds < 60) {
        return `${seconds}s`;
    }

    if (seconds < 3600) {
        return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
    }

    return `${Math.floor(seconds / 3600)}h ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`;
}

/** The order of the states, in the dots and the rows: waiting, working, trouble, then done. */
const RANK = { waiting: 0, working: 1, failed: 2, stopped: 3, done: 4 };

/** What a waiting or working subagent does right now: its blocked approval, or its live peek. */
function agentNow(agent) {
    if (agent.waiting) {
        return agent.approval
            ? `Needs approval: ${agent.approval.tool} ${agent.approval.subject}`.trim()
            : "Needs approval";
    }

    return nowDoing(agent);
}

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

/** The model a subagent runs on, and its thinking level but "off", in words: "↗ gpt-6.1-sol · max". */
export function modelText(agent, { thinking = true } = {}) {
    const model = agent.runsOn;

    if (!model) {
        return "";
    }

    const level = thinking && model.thinking !== "off" ? model.thinking : undefined;

    return `${model.other ? "↗ " : ""}${shortModelName(model.name)}${level ? ` · ${level}` : ""}`;
}

/**
 * The model a subagent runs on, in a small pill: "↗" before it when it is not its session's model. Nothing before the
 * server knows it.
 */
export function SubagentModel({ agent, thinking = true }) {
    const text = modelText(agent, { thinking });

    return text && html`<span class="agent-model">${text}</span>`;
}

function AgentRow({ agent }) {
    const [dismissing, setDismissing] = useState(null);
    const stop = () => attempt(() => api(`c/${agent.conversationId}/abort`, {}));
    const status = stateOf(agent);
    const live = status === "waiting" || status === "working";
    const failureAt = agent.answeredAt ?? 0;
    // A failure someone dealt with says so, as the board does.
    const dealt = status === "failed" && agent.dealt ? " · dismissed" : "";
    const when = live
        ? agent.askedAt && elapsed(agent.askedAt)
        : agent.answeredAt && `${status} ${timeAgo(fromServer(agent.answeredAt))}${dealt}`;

    const runDismiss = async () => {
        setDismissing(failureAt);
        const answer = await attempt(() => dismiss(agent));

        if (answer?.dismissed !== true) {
            setDismissing(null);
        }

        if (answer?.newer === true) {
            notify("info", `Not dismissed: ${agent.name} failed again since.`);
        }
    };

    return html`<div class=${`agent-row ${status}`} data-peek=${agent.conversationId}>
        <button class="agent-open" onClick=${() => openSubagent(agent.conversationId)}>
            <span class="agent-mark" aria-hidden="true">
                ${status === "working" ? html`<${Spinner} />` : MARKS[status]}
            </span>
            <span class="agent-main">
                <span class="agent-head">
                    <span class="agent-name">${agent.name}</span>
                    ${when && html`<span class="agent-when">${when}</span>`}
                    <${SubagentModel} agent=${agent} />
                    ${
                        status === "waiting" &&
                        html`<span class="agent-chip waiting">needs approval</span>`
                    }
                    ${agent.reporting && html`<span class="agent-chip">report on its way to Pi</span>`}
                </span>
                ${
                    live &&
                    html`<span class=${`agent-now ${status === "waiting" ? "waiting" : ""}`}>
                        ${agentNow(agent)}
                    </span>`
                }
                ${status === "failed" && agent.error && html`<span class="agent-error">${agent.error}</span>`}
                ${agent.asked && html`<span class="agent-asked">${agent.asked}</span>`}
            </span>
        </button>
        ${
            unresolved(agent) &&
            canSteer() &&
            html`<button
                class="button small agent-dismiss"
                aria-label=${`Dismiss failure for ${agent.name}`}
                title="Mark failure as dealt with for everyone"
                disabled=${dismissing === failureAt}
                onClick=${runDismiss}
            >
                Dismiss
            </button>`
        }
        ${
            live &&
            canSteer() &&
            html`<button
                class="icon-button agent-stop"
                aria-label=${`Stop ${agent.name}`}
                title="Stop"
                onClick=${stop}
            >
                <${Icon} name="stop" size=${13} />
            </button>`
        }
        ${
            !live &&
            !agent.reporting &&
            canSteer() &&
            html`<button
                class="icon-button agent-hide"
                aria-label=${`Hide ${agent.name}`}
                title="Hide for everyone"
                onClick=${() => attempt(() => hide(agent))}
            >
                <${Icon} name="close" size=${13} />
            </button>`
        }
    </div>`;
}

/**
 * Reports a spend limit holds back: why they wait, and for the owner the way to raise it. They go once it is raised.
 */
function Held({ why }) {
    const owner = store.state.me?.role === "owner";

    return html`<div class="agents-held" role="status">
        <span>Reports wait: ${why}.</span>
        ${
            owner
                ? html`<button class="link" onClick=${() => openSheet({ type: "spend" })}>
                      Raise it
                  </button>`
                : html`<span>They go once the owner raises it.</span>`
        }
    </div>`;
}

/** The bar, while it shows: its hooks watch its rows for peeks, and tick the elapsed times. */
function Bar({ agents, active, open, held }) {
    const box = useRef(null);
    const [, rerender] = useState(0);
    const count = (status) => agents.filter((agent) => stateOf(agent) === status).length;
    const liveAgents = agents.filter((agent) => agent.waiting || agent.busy);
    const waitingCount = count("waiting");
    const lead = ordered(liveAgents)[0];
    // Trouble first: on a phone the end of the line may not fit.
    const kinds = ["waiting", "working", "failed", "stopped", "done"].filter(
        (status) => count(status) > 0,
    );
    const kindText = (status, n) =>
        status === "waiting" ? (n === 1 ? "needs approval" : "need approval") : status;
    // "3 subagents working" when one kind says it all; "1 needs approval · 2 working" when mixed or waiting.
    const summary =
        kinds.length === 1
            ? kinds[0] === "waiting"
                ? `${agents.length} ${kindText("waiting", agents.length)}`
                : `${plural(agents.length, "subagent")} ${kinds[0]}`
            : kinds
                  .map((status) => `${count(status)} ${kindText(status, count(status))}`)
                  .join(" · ");
    const shown = ordered(agents);

    // The rows' and the folded line's peeks: what each working subagent does now.
    useOnScreen(box);
    // Elapsed times tick while one works or waits.
    useEffect(() => {
        if (liveAgents.length === 0) {
            return;
        }

        const timer = setInterval(() => rerender((count) => count + 1), 1000);

        return () => clearInterval(timer);
    }, [liveAgents.length]);

    // What the button says, the newest one's work too: the label stands for everything in it.
    const label = `Subagents: ${summary}${lead && !open ? `. ${lead.name}: ${agentNow(lead)}` : ""}`;

    return html`<div
        class=${`agents-bar ${open ? "open" : ""} ${liveAgents.length > 0 ? "busy" : ""} ${waitingCount > 0 ? "waiting" : ""}`}
        data-part="subagents-bar"
        ref=${box}
    >
        <div class="agents-top">
            <button
                class="agents-summary"
                aria-label=${label}
                aria-expanded=${open}
                onClick=${() =>
                    store.set({ subagentsOpen: open ? null : store.state.conversationId })}
            >
                <span class="agents-dots" aria-hidden="true">
                    ${shown
                        .slice(0, 6)
                        .map(
                            (agent) => html`<span class=${`agents-dot ${stateOf(agent)}`}></span>`,
                        )}
                    ${shown.length > 6 && html`<span class="agents-more">+${shown.length - 6}</span>`}
                </span>
                <span class=${`agents-count ${waitingCount > 0 ? "waiting" : ""}`}>${summary}</span>
                ${
                    lead &&
                    !open &&
                    html`<span
                        class=${`agents-lead ${lead.waiting ? "waiting" : ""}`}
                        data-peek=${lead.conversationId}
                    >
                        ${lead.name}: ${agentNow(lead)}
                    </span>`
                }
                <span class="agents-chevron"><${Icon} name="chevron" size=${14} /></span>
            </button>
            ${
                !active &&
                html`<button
                    class="icon-button"
                    aria-label="Put away bar (this browser)"
                    title="Put away bar (this browser)"
                    onClick=${() => {
                        putAway(store.state.conversationId, agents);
                        store.set({ subagentsOpen: null });
                    }}
                >
                    <${Icon} name="close" size=${13} />
                </button>`
            }
        </div>
        ${held && html`<${Held} why=${held} />`}
        ${
            open &&
            html`<div class="agents-list">
                ${shown.map((agent) => html`<${AgentRow} key=${agent.name} agent=${agent} />`)}
            </div>`
        }
    </div>`;
}

/**
 * This session's subagents, while one works, waits for approval, or has a report on its way, and after until put away.
 * Once put away, it counts and lists only those that did something since. Those someone hid are left out until they do
 * something new.
 */
export function SubagentsBar() {
    const { view, conversationId, subagentsOpen } = store.state;
    const away = awayMarks()[conversationId] ?? 0;
    const agents = (view.subagents ?? []).filter(
        (agent) =>
            agent.waiting ||
            agent.busy ||
            agent.reporting ||
            (!agent.hidden && newest(agent) > away),
    );

    if (agents.length === 0) {
        return null;
    }

    return html`<${Bar}
        agents=${agents}
        held=${view.subagentsHeld}
        active=${agents.some((agent) => agent.waiting || agent.busy || agent.reporting)}
        open=${subagentsOpen === conversationId}
    />`;
}
