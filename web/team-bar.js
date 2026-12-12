// The work bar, above the message box: what this session's linked sessions (its workers) and its subagents do now, in
// one bar. Folded, one line: a dot for each that runs or needs a person, the counts with what waits for a person first,
// what waits first (else the newest step, else what the newest at work does), and how long the oldest has gone.
// Unfolded, one list by state: wait for you, work, queued, failed; each row with its time, a worker's step and minutes
// left, what it does now (its peek), what waits there, a Stop that asks once, and a call answered in place. Finished
// work (done, stopped, a failure dealt with) is one line at the end, with Show and Clear. Nothing runs and nothing
// needs a person: no bar.
import { useEffect, useRef, useState } from "preact/hooks";
import { nowDoing, stepText } from "./agent-now.js";
import { useOnScreen, wholeOnTile } from "./peeks.js";
import { fromServer } from "./seen.js";
import { dismissFailures, needOf } from "./sessions.js";
import { dismiss, newest, openSubagent, stateOf, SubagentModel, unresolved } from "./subagents.js";
import { actions, api, attempt, canSteer, navigate, notify, openSheet, store } from "./store.js";
import { openApproval } from "./transcript-approvals.js";
import { clockTime, formatDuration, html, Icon, Spinner, timeAgo } from "./ui.js";

/** When each session's finished work was cleared in this browser, by the server's clock: newer work shows again. */
const CLEARED_KEY = "pocket.workCleared";
/** Finished work counts for this long after it ended, until it is cleared. */
const ENDED_MS = 24 * 60 * 60_000;
/** How many active rows the unfolded bar shows before offering a Show all toggle. */
const ROW_CAP = 10;
/** How many finished rows Show lists, the newest first. */
const FINISHED_SHOWN = 5;

const formatSpend = (amount) => `$${amount.toFixed(2)}`;

const readMarks = (key) => {
    try {
        return JSON.parse(localStorage.getItem(key) ?? "{}");
    } catch {
        return {};
    }
};

/** Keep a mark, and only the newest 50. */
function writeMark(key, id, at) {
    const kept = Object.entries({ ...readMarks(key), [id]: at })
        .sort((a, b) => b[1] - a[1])
        .slice(0, 50);

    localStorage.setItem(key, JSON.stringify(Object.fromEntries(kept)));
}

const plural = (count, one, more = `${one}s`) => `${count} ${count === 1 ? one : more}`;

const since = (ms) => formatDuration(Date.now() - fromServer(ms));

function brief(ms) {
    const minutes = Math.floor((Date.now() - fromServer(ms)) / 60_000);

    if (minutes < 1) {
        return since(ms);
    }

    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function ago(ms) {
    const said = ms === undefined ? undefined : timeAgo(fromServer(ms));

    return said === undefined ? "" : said === "now" ? "just now" : `${said} ago`;
}

/** When a worker last changed: its last message, its run's end, or its stop (a long run's end is later than its start). */
const changedAt = (session) =>
    Math.max(session.updatedAt ?? 0, session.endedAt ?? 0, session.stopped?.at ?? 0);

/** The jobs of a worker that run now, a queued heavy one included. */
const liveJobs = (jobs) =>
    (jobs ?? []).filter((job) => job.status === "running" || job.status === "starting");

/** Where a worker is: waiting for a person, working, its heavy job queued, failed, stopped, or done. */
function workerState(session, jobs) {
    if (session.waiting) {
        return "waiting";
    }

    if (session.busy) {
        return "working";
    }

    if ((session.backgroundQueued ?? 0) > 0 || liveJobs(jobs).some((job) => job.queued)) {
        return "queued";
    }

    if (session.failed) {
        return "failed";
    }

    return session.stopped ? "stopped" : "done";
}

const LIVE = new Set(["waiting", "working", "queued"]);
/** A state's class: `queued` is taken by queued messages (`style.css`). */
const look = (state) => (state === "queued" ? "in-queue" : state);
/** The order of the states, in the dots, the counts, and the rows: what needs a person first. */
const RANK = { waiting: 0, working: 1, queued: 2, failed: 3, stopped: 4, done: 5 };
const MARKS = { waiting: "!", failed: "×", stopped: "■", done: "✓" };
const COUNTS = {
    // Only someone who can answer is waited for: a viewer reads that they wait.
    waiting: (n, steer = true) =>
        steer ? (n === 1 ? "1 waits for you" : `${n} wait for you`) : `${n} waiting`,
    working: (n) => (n === 1 ? "1 works" : `${n} work`),
    queued: (n) => `${n} queued`,
    jobs: (n) => (n === 1 ? "1 runs a job" : `${n} run jobs`),
    failed: (n) => `${n} failed`,
    stopped: (n) => `${n} stopped`,
    done: (n) => `${n} done`,
};

/** A step the worker said for this run (`team step`), with the minutes left when it knows them. */
function stepOf(session, state) {
    const step = session.step;

    if (!step?.text || !LIVE.has(state)) {
        return undefined;
    }

    // A step from an earlier run says nothing of this one.
    if (session.runAt !== undefined && step.at < session.runAt) {
        return undefined;
    }

    const text = stepText(step.text);

    return step.eta === undefined ? { text, at: step.at } : { text, at: step.at, eta: step.eta };
}

/** The minutes left of a step, as the row draws it: overdue steps show "+Xm over" once past 2 minutes. */
function leftOf(step) {
    if (step?.eta === undefined) {
        return undefined;
    }

    const left = Math.round((fromServer(step.eta) - Date.now()) / 60_000);

    if (left >= 1) {
        return `~${left} min left`;
    }

    return left <= -2 ? `+${Math.abs(left)}m over` : "due now";
}

/** Leaf ticking elapsed time: ticks every 1s under a minute, every 15s once past a minute, without re-rendering parents. */
function Elapsed({ since: at, prefix = "" }) {
    const [, tick] = useState(0);

    useEffect(() => {
        if (at === undefined) {
            return;
        }

        let timer;

        const schedule = () => {
            const elapsed = Date.now() - fromServer(at);
            const delay = elapsed < 60_000 ? 1000 : 15_000;

            timer = setTimeout(() => {
                tick((n) => n + 1);
                schedule();
            }, delay);
        };

        schedule();

        return () => clearTimeout(timer);
    }, [at]);

    return `${prefix}${brief(at)}`;
}

/** Leaf ticking step ETA: refreshes every 15s without re-rendering the bar or sibling rows. */
function StepEta({ step }) {
    const [, tick] = useState(0);

    useEffect(() => {
        if (step?.eta === undefined) {
            return;
        }

        const timer = setInterval(() => tick((n) => n + 1), 15_000);

        return () => clearInterval(timer);
    }, [step?.eta]);

    const label = leftOf(step);

    return label ? html`<span class="team-eta">${label}</span>` : null;
}

/** Why a worker stopped, in words: who, and the lead's reason or the limit. */
function stopWords(stop) {
    const note = stop.note ? `: ${stop.note}` : "";

    switch (stop.by) {
        case "person":
            return `Stopped by ${stop.who ?? "a person"}${note}.`;
        case "lead":
            return `Stopped by its lead${note}.`;
        case "spend":
            return `Stopped: spend limit${note}.`;
        case "interrupt":
            return `Interrupted by ${stop.who ?? "a person"}${note}.`;
        case "access":
            return `Stopped: ${stop.who ?? "the person it worked for"} lost access.`;
        case "deadline":
            return `Stopped: no progress${note}.`;
        default:
            return "Stopped.";
    }
}

const doing = (session) => nowDoing(session, store.state.peeks?.[session.id]);

function waitWords(session) {
    if (session.approval) {
        return `${session.approval.tool} ${session.approval.subject}`.trim();
    }

    return session.card ? `card: ${session.card.title}` : "waits for a person";
}

/**
 * The call a subagent waits on, with what answers it: the session list carries the oldest call of each session, its
 * subagents' included. Only that one can be answered from here; another opens the subagent.
 */
function subagentCall(agent) {
    const ask = store.state.sessions.find(
        (session) => session.id === store.state.conversationId,
    )?.approval;

    return ask?.conversationId === agent.conversationId ? ask : undefined;
}

function workerItem(session, jobs) {
    const state = workerState(session, jobs);

    return {
        kind: "session",
        key: `s${session.id}`,
        id: session.id,
        title: session.title ?? "New session",
        state,
        session,
        jobs,
        step: stepOf(session, state),
        started: session.runAt,
        changed: changedAt(session),
        // A failure stands until it is seen: then it is finished work.
        trouble: state === "failed" && needOf(session) === "failed",
        // A worker that ended but whose jobs still run stays in the list, for its Stop: by the list's count until its
        // jobs are read.
        running: jobs === undefined ? (session.background ?? 0) > 0 : liveJobs(jobs).length > 0,
    };
}

function subagentItem(agent) {
    const state = stateOf(agent);

    return {
        kind: "subagent",
        key: `a${agent.conversationId}`,
        id: agent.conversationId,
        title: agent.name,
        state,
        agent,
        started: agent.askedAt,
        changed: newest(agent),
        trouble: unresolved(agent),
        running: false,
    };
}

/** In the list: what runs, waits, or failed with nobody dealing with it yet, and a worker whose jobs still run. */
const listed = (item) => LIVE.has(item.state) || item.trouble || item.running;

const stopJobs = (session, jobs) =>
    Promise.all(
        liveJobs(jobs).map((job) => api(`c/${session.id}/background/${job.taskId}/stop`, {})),
    );

/** Whether a Stop has something to stop: the run, or a worker's jobs. */
const busyOf = (item) =>
    item.kind === "session"
        ? item.session.busy === true
        : item.state === "working" || item.state === "waiting";

/**
 * The confirm in the row: stop the run (and a worker's jobs when ticked), or only the jobs of an idle worker. A
 * subagent has no jobs of its own. Fetches `c/:id/background` lazily once when opened (zero background polling).
 */
function StopConfirm({ item, onClose }) {
    const idle = !busyOf(item);
    const hasJobs = item.kind === "session" && (item.session.background ?? 0) > 0;
    const [running, setRunning] = useState([]);
    const [loadingJobs, setLoadingJobs] = useState(hasJobs);
    const [alsoJobs, setAlsoJobs] = useState(false);
    const [busy, setBusy] = useState(false);
    const keep = useRef(null);

    useEffect(() => keep.current?.focus(), []);

    useEffect(() => {
        if (!hasJobs) {
            setRunning([]);
            setLoadingJobs(false);

            return;
        }

        let gone = false;

        setLoadingJobs(true);
        void api(`c/${item.id}/background`)
            .then((data) => {
                if (!gone) {
                    setRunning(liveJobs(data.tasks));
                    setLoadingJobs(false);
                }
            })
            .catch(() => {
                if (!gone) {
                    setLoadingJobs(false);
                }
            });

        return () => {
            gone = true;
        };
    }, [item.id, hasJobs, item.session?.background]);

    const stop = async () => {
        setBusy(true);
        const done = await attempt(async () => {
            if (!idle) {
                await api(`c/${item.id}/abort`, {});
            }

            if (idle || alsoJobs) {
                const jobsToStop =
                    running.length > 0
                        ? running
                        : hasJobs
                          ? liveJobs((await api(`c/${item.id}/background`)).tasks)
                          : [];

                await stopJobs(item.session, jobsToStop);
            }

            return true;
        });

        setBusy(false);

        if (done) {
            onClose();
        }
    };

    const jobCount = running.length > 0 ? running.length : (item.session?.background ?? 0);
    const jobWords =
        running.length === 1 ? `its job ${running[0].command}` : `its ${plural(jobCount, "job")}`;
    const question = idle
        ? `Stop ${jobWords}? The worker hears that you stopped it.`
        : item.kind === "session"
          ? `Stop “${item.title}”? Pi will be notified and won’t retry it.`
          : `Stop ${item.title}? Pi hears that you stopped it.`;

    return html`<div class="team-confirm" role="group" aria-label=${`Stop ${item.title}`}>
        <p>${question}</p>
        ${
            !idle &&
            (running.length > 0 || (hasJobs && !loadingJobs)) &&
            jobCount > 0 &&
            html`<label class="team-check">
                <input
                    type="checkbox"
                    checked=${alsoJobs}
                    onChange=${(event) => setAlsoJobs(event.currentTarget.checked)}
                />
                <span>Also stop ${jobWords}</span>
            </label>`
        }
        <div class="team-confirm-actions">
            <button class="button small" ref=${keep} disabled=${busy} onClick=${onClose}>
                Keep
            </button>
            <button class="button small danger" disabled=${busy} onClick=${stop}>
                <${Icon} name="stop" size=${12} /> ${idle ? "Stop jobs" : "Stop"}
            </button>
        </div>
    </div>`;
}

/** Allow or deny a call from its row, as from its tile: a command that does not show whole opens instead. */
function Approval({ approval }) {
    const [busy, setBusy] = useState(false);
    const { me, server } = store.state;
    const own =
        server?.approvalRule === "others" &&
        me?.role !== "owner" &&
        approval.requestedBy === me?.id;

    const answer = (allow) => {
        setBusy(true);
        attempt(() => actions.approve(approval.id, allow)).finally(() => setBusy(false));
    };

    const open = html`<button
        class="button small primary"
        title="See it where it waits"
        onClick=${(event) => openApproval(approval, event)}
    >
        Open
    </button>`;

    if (approval.form) {
        return html`<div class="team-acts">
            <button class="button small" disabled=${busy} onClick=${() => answer(false)}>
                Decline
            </button>
            ${open}
        </div>`;
    }

    const what = `${approval.tool ?? ""} ${approval.subject ?? ""}`.trim();

    // `team-acts-what` shows only on a short screen, where the list shows this line alone (`Bar`).
    return html`<div class="team-acts">
        ${what && html`<span class="team-acts-what" title=${what}>${what}</span>`}
        <button class="button small" disabled=${busy} onClick=${() => answer(false)}>Deny</button>
        ${
            wholeOnTile(approval)
                ? !own &&
                  html`<button
                      class="button small primary"
                      disabled=${busy}
                      onClick=${() => answer(true)}
                  >
                      Allow
                  </button>`
                : open
        }
    </div>`;
}

/** Open what a row names: a worker's session, or a subagent (which marks a failure seen there). */
const openItem = (item) => (item.kind === "session" ? navigate(item.id) : openSubagent(item.id));

/** What a row's head says of its time and state (leaf ticking for live states). */
function WhenOf({ item }) {
    const { state, session, agent } = item;

    if (state === "working") {
        return item.started === undefined
            ? "works"
            : html`<${Elapsed} since=${item.started} prefix="works " />`;
    }

    if (state === "waiting") {
        const at = session?.approval?.at ?? session?.card?.at;

        return at === undefined ? "waits" : html`<${Elapsed} since=${at} prefix="waits " />`;
    }

    if (state === "queued") {
        return "queued";
    }

    if (state === "stopped" && session?.stopped) {
        return `stopped ${clockTime(new Date(fromServer(session.stopped.at)))}`;
    }

    const ended = session ? (session.endedAt ?? session.updatedAt) : agent.answeredAt;

    return `${state} ${ago(ended)}`.trim();
}

function ItemRow({ item }) {
    const { kind, state, session, agent, step } = item;
    const [confirming, setConfirming] = useState(false);
    const steer = canSteer();
    const runningCount = kind === "session" ? (session.background ?? 0) : 0;
    const queuedCount = kind === "session" ? (session.backgroundQueued ?? 0) : 0;
    const activeJobs = Math.max(0, runningCount - queuedCount);
    const stoppable = steer && (busyOf(item) || runningCount > 0);
    const stopLabel = busyOf(item) ? `Stop ${item.title}` : `Stop the jobs of ${item.title}`;
    const call = kind === "session" ? session.approval : subagentCall(agent);
    // A call that may be allowed from the row shows whole, never cut.
    const whole = call !== undefined && wholeOnTile(call);
    const tags =
        kind === "session"
            ? [
                  session.queued > 0 && plural(session.queued, "message waits", "messages wait"),
                  activeJobs > 0 && plural(activeJobs, "job runs", "jobs run"),
                  queuedCount > 0 && plural(queuedCount, "heavy job queued", "heavy jobs queued"),
                  session.spend >= 0.01 && formatSpend(session.spend),
              ].filter(Boolean)
            : [];
    // A worker that waits on a card, not on a call.
    const card = kind === "session" && !session.approval && session.card !== undefined;
    // What a row shows is what Allow and Deny answer: a subagent's call from the session list when it has it.
    const what =
        kind === "session"
            ? waitWords(session)
            : call
              ? `${call.tool} ${call.subject}`.trim()
              : agent.approval
                ? `${agent.approval.tool} ${agent.approval.subject}`.trim()
                : "needs approval";

    const [dismissing, setDismissing] = useState(false);

    // A subagent's failure dealt with: the one this row shows; a newer one stays, and the notice says so.
    const dismissAgent = async () => {
        setDismissing(true);
        const answer = await attempt(() => dismiss(agent));

        setDismissing(false);

        if (answer?.newer === true) {
            notify("info", `Not dismissed: ${agent.name} failed again since.`);
        }
    };

    // What it would stop ended meanwhile: the confirm goes.
    useEffect(() => {
        if (!stoppable) {
            setConfirming(false);
        }
    }, [stoppable]);

    return html`<div class=${`agent-row team-row ${look(state)}`} data-peek=${item.id}>
        <div class="team-line">
            <button
                class="agent-open"
                aria-label=${`Open ${item.title}: ${state}`}
                onClick=${() => openItem(item)}
            >
                <span class="agent-mark" aria-hidden="true">
                    ${
                        state === "working"
                            ? html`<${Spinner} hidden=${true} />`
                            : state === "queued"
                              ? html`<${Icon} name="clock" size=${12} />`
                              : MARKS[state]
                    }
                </span>
                <span class="agent-main">
                    <span class="agent-head">
                        ${
                            kind === "session" &&
                            html`<span class="team-kind" title="Linked session">
                                <${Icon} name="fork" size=${11} />
                            </span>`
                        }
                        <span class=${`agent-name ${kind === "subagent" ? "mono" : ""}`}>
                            ${item.title}
                        </span>
                        ${kind === "subagent" && html`<${SubagentModel} agent=${agent} />`}
                        <span class="agent-when"><${WhenOf} item=${item} /></span>
                    </span>
                    ${
                        step &&
                        html`<span class="team-step">
                            <span class="team-step-text">${step.text}</span>
                            <${StepEta} step=${step} />
                        </span>`
                    }
                    ${
                        state === "working" &&
                        html`<span class="agent-now">
                            ${kind === "session" ? doing(session) : nowDoing(agent)}
                        </span>`
                    }
                    ${
                        state === "waiting" &&
                        html`<span class="team-ask">
                            <code class=${whole ? "whole" : ""}>
                                <${Icon}
                                    name=${card ? "artifact" : "shield"}
                                    size=${11}
                                />${what}
                            </code>
                            ${
                                call?.reason &&
                                html`<span class="team-ask-why">${call.reason}</span>`
                            }
                        </span>`
                    }
                    ${
                        state === "queued" &&
                        html`<span class="agent-now">
                            ${plural(queuedCount || 1, "heavy job")} queued
                        </span>`
                    }
                    ${
                        state === "failed" &&
                        html`<span class="agent-error">
                            ${(kind === "session" ? session.failure : agent.error) ?? "It failed."}
                        </span>`
                    }
                    ${
                        state === "stopped" &&
                        kind === "session" &&
                        session.stopped &&
                        html`<span class="team-why">${stopWords(session.stopped)}</span>`
                    }
                    ${
                        kind === "subagent" &&
                        agent.asked &&
                        html`<span class="agent-asked">${agent.asked}</span>`
                    }
                    ${
                        (tags.length > 0 || session?.worktree) &&
                        html`<span class="team-tags">
                            ${tags.map(
                                (tag) => html`<span class="team-tag" key=${tag}>${tag}</span>`,
                            )}
                            ${
                                session?.worktree &&
                                html`<span class="team-tag mono" title="Its git worktree">
                                    <${Icon} name="fork" size=${10} />${session.worktree.branch}
                                </span>`
                            }
                        </span>`
                    }
                </span>
            </button>
            ${
                stoppable &&
                html`<button
                    class="agent-stop"
                    aria-label=${stopLabel}
                    aria-expanded=${confirming}
                    onClick=${() => setConfirming(!confirming)}
                >
                    <${Icon} name="stop" size=${13} />
                    <span>Stop</span>
                </button>`
            }
        </div>
        ${state === "waiting" && steer && call && html`<${Approval} approval=${call} />`}
        ${
            state === "waiting" &&
            !call &&
            html`<div class="team-acts">
                ${
                    kind === "session" && session.card
                        ? html`<button
                              class="button small primary"
                              onClick=${() => navigate(session.card.conversationId)}
                          >
                              Open card
                          </button>`
                        : html`<button class="button small primary" onClick=${() => openItem(item)}>
                              Open
                          </button>`
                }
            </div>`
        }
        ${
            item.trouble &&
            (kind === "session" || steer) &&
            html`<div class="team-acts">
                <button
                    class="button small"
                    disabled=${dismissing}
                    onClick=${() =>
                        kind === "session" ? dismissFailures([session]) : dismissAgent()}
                >
                    Dismiss
                </button>
            </div>`
        }
        ${
            confirming &&
            stoppable &&
            html`<${StopConfirm} item=${item} onClose=${() => setConfirming(false)} />`
        }
    </div>`;
}

/** A finished one, in a line: its mark, its name, and when it ended. */
function FinishedRow({ item }) {
    const stop = item.session?.stopped;
    const who =
        stop?.by === "person" && stop.who
            ? ` · stopped by ${stop.who}`
            : stop?.by === "lead"
              ? " · stopped by its lead"
              : "";

    return html`<button
        class=${`team-fin-row ${item.state}`}
        data-peek=${item.id}
        onClick=${() => openItem(item)}
    >
        <span class="agent-mark" aria-hidden="true">${MARKS[item.state]}</span>
        ${
            item.kind === "session" &&
            html`<span class="team-kind" title="Linked session">
                <${Icon} name="fork" size=${11} />
            </span>`
        }
        <span class=${`team-fin-name ${item.kind === "subagent" ? "mono" : ""}`}>
            ${item.title}${who}
        </span>
        <span class="team-fin-when"><${WhenOf} item=${item} /></span>
    </button>`;
}

const openBoard = () => store.set({ board: "subagents", boardAgents: null });

/** The line for finished work: how much, Show for the newest, and Clear for this browser. */
function Finished({ items, onClear }) {
    const [shown, setShown] = useState(false);
    const count = (state) => items.filter((item) => item.state === state).length;
    const words = ["done", "stopped", "failed"]
        .filter((state) => count(state) > 0)
        .map((state) => COUNTS[state](count(state)))
        .join(" · ");
    const newestFirst = [...items].sort((a, b) => b.changed - a.changed);
    const rest = items.length - FINISHED_SHOWN;

    return html`<div class="team-finished" data-part="work-finished">
        <div class="team-finished-line">
            <span class="team-finished-words"><b>Finished:</b> ${words}</span>
            <button
                class="team-link"
                aria-expanded=${shown}
                onClick=${() => setShown(!shown)}
            >
                ${shown ? "Hide" : "Show"}
            </button>
            <button
                class="team-link"
                title="Put finished work away (this browser)"
                onClick=${onClear}
            >
                Clear
            </button>
        </div>
        ${
            shown &&
            html`<div class="team-fin-list">
                ${newestFirst
                    .slice(0, FINISHED_SHOWN)
                    .map((item) => html`<${FinishedRow} key=${item.key} item=${item} />`)}
                ${
                    rest > 0 &&
                    html`<div class="team-fin-more">
                        <span>${rest} more</span>
                        ${
                            items.some((item) => item.kind === "subagent") &&
                            html`<button
                                class="team-link"
                                onClick=${openBoard}
                            >
                                Subagents board →
                            </button>`
                        }
                    </div>`
                }
            </div>`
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

/** Leaf summary button: refreshes its accessible elapsed label every 15s without re-rendering any rows. */
function BarSummary({
    rows,
    kindOf,
    summary,
    waiting,
    named,
    namedWords,
    oldest,
    hasOldest,
    teamSpend,
    open,
    conversationId,
}) {
    const [, tick] = useState(0);

    useEffect(() => {
        if (!hasOldest) {
            return;
        }

        const timer = setInterval(() => tick((n) => n + 1), 15_000);

        return () => clearInterval(timer);
    }, [hasOldest, oldest]);

    const time = hasOldest ? brief(oldest) : undefined;
    const label = `Work: ${summary || "reports wait"}${time ? `, at work ${time}` : ""}${namedWords && !open ? `. ${namedWords}` : ""}`;

    return html`<button
        class="agents-summary"
        aria-label=${label}
        aria-expanded=${open}
        onClick=${() => store.set({ teamOpen: open ? null : conversationId })}
    >
        <span class="agents-dots" aria-hidden="true">
            ${rows.slice(0, 6).map(
                (row) =>
                    html`<span
                            class=${`agents-dot ${kindOf(row) === "jobs" ? "working" : look(row.state)}`}
                        ></span>`,
            )}
            ${rows.length > 6 && html`<span class="agents-more">+${rows.length - 6}</span>`}
        </span>
        <span class=${`agents-count ${waiting ? "waiting" : ""}`}>
            ${summary || "Reports wait"}
        </span>
        ${
            named &&
            !open &&
            html`<span
                class=${`agents-lead ${named.state === "waiting" ? "waiting" : ""}`}
                data-peek=${named.id}
            >
                ${namedWords}
            </span>`
        }
        ${teamSpend >= 0.01 && html`<span class="team-spend">${formatSpend(teamSpend)}</span>`}
        ${hasOldest && html`<span class="team-time"><${Elapsed} since=${oldest} /></span>`}
        <span class="agents-chevron"><${Icon} name="chevron" size=${14} /></span>
    </button>`;
}

/** The bar, while it shows: watches its rows for peeks; leaf components tick their own elapsed clocks. */
function Bar({ rows, finished, open, held, teamSpend, onClear }) {
    const box = useRef(null);
    const [showAll, setShowAll] = useState(false);
    const live = rows.filter((row) => LIVE.has(row.state));
    // A worker that ended while its jobs run counts as running a job: its row keeps its own state.
    const kindOf = (row) =>
        !LIVE.has(row.state) && row.state !== "failed" && row.running ? "jobs" : row.state;
    const count = (kind) => rows.filter((row) => kindOf(row) === kind).length;
    const summary = ["waiting", "working", "queued", "jobs", "failed"]
        .filter((kind) => count(kind) > 0)
        .map((kind) => COUNTS[kind](count(kind), canSteer()))
        .join(" · ");
    const waiting = count("waiting") > 0;
    const working = rows.filter((row) => row.state === "working");
    const newestFirst = [...working].sort((a, b) => (b.started ?? 0) - (a.started ?? 0));
    // What the folded line names: what waits first, else the newest step, else the newest at work.
    const stepped = working
        .filter((row) => row.step !== undefined)
        .sort((a, b) => (b.step.at ?? 0) - (a.step.at ?? 0));
    const named = rows.find((row) => row.state === "waiting") ?? stepped[0] ?? newestFirst[0];
    const oldest = Math.min(...working.map((row) => row.started).filter((at) => at !== undefined));
    const hasOldest = Number.isFinite(oldest);
    const conversationId = store.state.conversationId;
    const visibleRows = showAll || rows.length <= ROW_CAP ? rows : rows.slice(0, ROW_CAP);

    useOnScreen(box);

    // On a short screen (a phone on its side) the dock gives the list a row's height or so: opened, it shows the first
    // answer it waits for (Deny, Allow), not the top of a long command. After the dock's layout (`dock.js`).
    useEffect(() => {
        if (!open || !waiting) {
            return;
        }

        let frame = requestAnimationFrame(() => {
            frame = requestAnimationFrame(() => {
                const list = box.current?.querySelector(".agents-list");
                const acts = list?.querySelector(".team-row.waiting .team-acts");

                if (list && acts && list.scrollHeight > list.clientHeight + 1) {
                    const below =
                        acts.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom;

                    if (below > 0) {
                        list.scrollTop += below + 4;
                    }
                }
            });
        });

        return () => cancelAnimationFrame(frame);
    }, [open, waiting]);

    const tool = named?.agent?.approval?.tool;
    const namedWords =
        named &&
        `${named.title}: ${
            named.state === "waiting"
                ? named.kind === "session"
                    ? waitWords(named.session)
                    : `needs approval${tool ? ` · ${tool}` : ""}`
                : (named.step?.text ??
                  (named.kind === "session" ? doing(named.session) : nowDoing(named.agent)))
        }`;

    return html`<div
        class=${`agents-bar team-bar ${open ? "open" : ""} ${live.length > 0 ? "busy" : ""} ${waiting ? "waiting" : ""}`}
        data-part="subagents-bar"
        ref=${box}
    >
        <div class="agents-top">
            <${BarSummary}
                rows=${rows}
                kindOf=${kindOf}
                summary=${summary}
                waiting=${waiting}
                named=${named}
                namedWords=${namedWords}
                oldest=${oldest}
                hasOldest=${hasOldest}
                teamSpend=${teamSpend}
                open=${open}
                conversationId=${conversationId}
            />
        </div>
        ${held && html`<${Held} why=${held} />`}
        ${
            open &&
            (rows.length > 0 || finished.length > 0) &&
            html`<div class="agents-list">
                ${visibleRows.map((row) => html`<${ItemRow} key=${row.key} item=${row} />`)}
                ${
                    rows.length > ROW_CAP &&
                    html`<div class="team-fin-more">
                        <button
                            class="team-link"
                            onClick=${() => setShowAll(!showAll)}
                        >
                            ${showAll ? `Show fewer` : `Show all ${rows.length} rows`}
                        </button>
                    </div>`
                }
                ${finished.length > 0 && html`<${Finished} items=${finished} onClear=${onClear} />`}
            </div>`
        }
    </div>`;
}

/**
 * This session's workers and subagents, while one runs, waits for a person, failed with nobody dealing with it, or a
 * worker's jobs run, and while a spend limit holds reports back. Finished work rides along as one line until cleared.
 */
export function TeamBar() {
    const { sessions, conversationId, teamOpen, view } = store.state;
    const workers = (sessions ?? []).filter(
        (session) => session.linkedFrom?.id === conversationId && !session.archived,
    );
    const cleared = readMarks(CLEARED_KEY)[conversationId] ?? 0;
    const now = Date.now();
    const items = [
        ...workers.map((session) => workerItem(session, undefined)),
        ...(view.subagents ?? []).map(subagentItem),
    ];
    const teamSpend = workers.reduce((sum, session) => sum + (session.spend ?? 0), 0);
    // Newest first in each state: at work by when it started, the rest by when they changed (an idle worker has no run).
    const when = (item) => (LIVE.has(item.state) ? (item.started ?? item.changed) : item.changed);
    const rows = items
        .filter(listed)
        .sort((a, b) => RANK[a.state] - RANK[b.state] || when(b) - when(a));
    const finished = items.filter(
        (item) =>
            !listed(item) &&
            item.agent?.hidden !== true &&
            item.changed > cleared &&
            now - fromServer(item.changed) < ENDED_MS,
    );
    const held = view.subagentsHeld ?? view.linkedReportsHeld;

    if (rows.length === 0 && !held) {
        return null;
    }

    return html`<${Bar}
        rows=${rows}
        finished=${finished}
        held=${held}
        teamSpend=${teamSpend}
        open=${teamOpen === conversationId}
        onClear=${() => {
            writeMark(
                CLEARED_KEY,
                conversationId,
                Math.max(0, ...finished.map((item) => item.changed)),
            );
            store.set({});
            notify("info", "Finished work put away here.");
        }}
    />`;
}
