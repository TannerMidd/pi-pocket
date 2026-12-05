// The work bar, above the message box: what this session's linked sessions (its workers) and its subagents do now, in
// one bar. Folded, one line: a dot for each that runs or needs a person, the counts with what waits for a person first,
// what waits first (else the newest step, else what the newest at work does), and how long the oldest has gone.
// Unfolded, one list by state: wait for you, work, queued, failed; each row with its time, a worker's step and minutes
// left, what it does now (its peek), what waits there, a Stop that asks once, and a call answered in place. Finished
// work (done, stopped, a failure dealt with) is one line at the end, with Show and Clear. Nothing runs and nothing
// needs a person: no bar.
import { useEffect, useRef, useState } from "preact/hooks";
import { nowDoing } from "./agent-now.js";
import { useOnScreen, wholeOnTile } from "./peeks.js";
import { fromServer } from "./seen.js";
import { dismissFailures, needOf } from "./sessions.js";
import { dismiss, newest, openSubagent, stateOf, SubagentModel, unresolved } from "./subagents.js";
import { actions, api, attempt, canSteer, navigate, notify, openSheet, store } from "./store.js";
import { clockTime, formatDuration, html, Icon, Spinner, timeAgo } from "./ui.js";

/** When each session's finished work was cleared in this browser, by the server's clock: newer work shows again. */
const CLEARED_KEY = "pocket.workCleared";
/** Finished work counts for this long after it ended, until it is cleared. */
const ENDED_MS = 24 * 60 * 60_000;
/** How often the bar reads the background jobs of the workers that have some: a heavy job's turn is in no document. */
const JOBS_MS = 15_000;
/** How many finished rows Show lists, the newest first. */
const FINISHED_SHOWN = 5;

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

/** How long, in short: "45s", "41m", "1h 12m". */
function brief(ms) {
    const minutes = Math.floor((Date.now() - fromServer(ms)) / 60_000);

    if (minutes < 1) {
        return since(ms);
    }

    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** "6m ago", "just now". */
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
export function workerState(session, jobs) {
    if (session.waiting) {
        return "waiting";
    }

    if (session.busy) {
        return "working";
    }

    if (liveJobs(jobs).some((job) => job.queued)) {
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
    waiting: (n) => (n === 1 ? "1 waits for you" : `${n} wait for you`),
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

    return step.eta === undefined
        ? { text: step.text, at: step.at }
        : { text: step.text, at: step.at, eta: step.eta };
}

/** The minutes left of a step, as the row draws it: read again at each tick, so it counts down. */
function leftOf(step) {
    if (step?.eta === undefined) {
        return undefined;
    }

    const left = Math.round((fromServer(step.eta) - Date.now()) / 60_000);

    return left >= 1 ? `~${left} min left` : "due now";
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

/** What a worker does this moment, from its peek, as a subagent's row says it. */
const doing = (session) => nowDoing(session, store.state.peeks?.[session.id]);

/** What waits for a person in a worker: the call for approval, or the card. */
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

/** One entry of the bar, a worker or a subagent, with what every part reads. */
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

/** The jobs of the workers that have some, read again every `JOBS_MS`: their state and the task that stops each. */
function useJobs(workers) {
    const [jobs, setJobs] = useState({});
    const last = useRef({});

    last.current = jobs;
    const wanted = workers.filter((session) => (session.background ?? 0) > 0);
    const key = wanted.map((session) => `${session.id}:${session.background}`).join(",");

    useEffect(() => {
        if (wanted.length === 0) {
            setJobs({});

            return;
        }

        let gone = false;

        const load = async () => {
            const found = {};

            await Promise.all(
                wanted.map(async (session) => {
                    try {
                        found[session.id] = liveJobs(
                            (await api(`c/${session.id}/background`)).tasks,
                        );
                    } catch {
                        // Not visible any more, or the server went: what was read last stands, and the next read
                        // tries again.
                        if (last.current[session.id] !== undefined) {
                            found[session.id] = last.current[session.id];
                        }
                    }
                }),
            );

            if (!gone) {
                setJobs(found);
            }
        };

        void load();
        const timer = setInterval(load, JOBS_MS);

        return () => {
            gone = true;
            clearInterval(timer);
        };
    }, [key]);

    return jobs;
}

/** Stop a worker's jobs, as Running now's Stop does: a person's stop. */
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
 * subagent has no jobs of its own.
 */
function StopConfirm({ item, onClose }) {
    const running = item.kind === "session" ? liveJobs(item.jobs) : [];
    const idle = !busyOf(item);
    const [alsoJobs, setAlsoJobs] = useState(false);
    const [busy, setBusy] = useState(false);
    const keep = useRef(null);

    useEffect(() => keep.current?.focus(), []);

    const stop = async () => {
        setBusy(true);
        const done = await attempt(async () => {
            if (!idle) {
                await api(`c/${item.id}/abort`, {});
            }

            if (idle || alsoJobs) {
                await stopJobs(item.session, running);
            }

            return true;
        });

        setBusy(false);

        if (done) {
            onClose();
        }
    };

    const jobWords =
        running.length === 1
            ? `its job ${running[0].command}`
            : `its ${plural(running.length, "job")}`;
    const question = idle
        ? `Stop ${jobWords}? The worker hears that you stopped it.`
        : item.kind === "session"
          ? `Stop “${item.title}”? Pi hears that you stopped it, and does not send the work again.`
          : `Stop ${item.title}? Pi hears that you stopped it.`;

    return html`<div class="team-confirm" role="group" aria-label=${`Stop ${item.title}`}>
        <p>${question}</p>
        ${
            !idle &&
            running.length > 0 &&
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
        onClick=${() => navigate(approval.conversationId)}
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

    return html`<div class="team-acts">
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

/** What a row's head says of its time and state. */
function whenOf(item) {
    const { state, session, agent } = item;

    if (state === "working") {
        return item.started === undefined ? "works" : `works ${brief(item.started)}`;
    }

    if (state === "waiting") {
        const at = session?.approval?.at ?? session?.card?.at;

        return at === undefined ? "waits" : `waits ${brief(at)}`;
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
    const left = leftOf(step);
    const [confirming, setConfirming] = useState(false);
    const steer = canSteer();
    const running = kind === "session" ? liveJobs(item.jobs) : [];
    const queued = running.filter((job) => job.queued);
    const stoppable = steer && (busyOf(item) || running.length > 0);
    const stopLabel = busyOf(item) ? `Stop ${item.title}` : `Stop the jobs of ${item.title}`;
    const call = kind === "session" ? session.approval : subagentCall(agent);
    // A call that may be allowed from the row shows whole, never cut.
    const whole = call !== undefined && wholeOnTile(call);
    const tags =
        kind === "session"
            ? [
                  session.queued > 0 && plural(session.queued, "message waits", "messages wait"),
                  running.length - queued.length > 0 &&
                      plural(running.length - queued.length, "job runs", "jobs run"),
                  queued.length > 0 &&
                      plural(queued.length, "heavy job queued", "heavy jobs queued"),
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
                        <span class="agent-when">${whenOf(item)}</span>
                    </span>
                    ${
                        step &&
                        html`<span class="team-step">
                            <span class="team-step-text">${step.text}</span>
                            ${left && html`<span class="team-eta">${left}</span>`}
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
                            ${queued[0]?.command} waits for its turn among the heavy jobs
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
                    class="icon-button agent-stop"
                    aria-label=${stopLabel}
                    aria-expanded=${confirming}
                    title="Stop"
                    onClick=${() => setConfirming(!confirming)}
                >
                    <${Icon} name="stop" size=${13} />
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
        <span class="team-fin-when">${whenOf(item)}</span>
    </button>`;
}

/** The subagents board, in the conversation's place: the rest of the finished subagents. */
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

/** The bar, while it shows: it watches its rows for peeks, and ticks the times. */
function Bar({ rows, finished, open, held, onClear }) {
    const box = useRef(null);
    const [, rerender] = useState(0);
    const live = rows.filter((row) => LIVE.has(row.state));
    // A worker that ended while its jobs run counts as running a job: its row keeps its own state.
    const kindOf = (row) =>
        !LIVE.has(row.state) && row.state !== "failed" && row.running ? "jobs" : row.state;
    const count = (kind) => rows.filter((row) => kindOf(row) === kind).length;
    const summary = ["waiting", "working", "queued", "jobs", "failed"]
        .filter((kind) => count(kind) > 0)
        .map((kind) => COUNTS[kind](count(kind)))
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
    const time = Number.isFinite(oldest) ? brief(oldest) : undefined;
    const conversationId = store.state.conversationId;

    useOnScreen(box);
    useEffect(() => {
        if (live.length === 0) {
            return;
        }

        const timer = setInterval(() => rerender((n) => n + 1), 1000);

        return () => clearInterval(timer);
    }, [live.length]);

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
    const label = `Work: ${summary || "reports wait"}${time ? `, at work ${time}` : ""}${namedWords && !open ? `. ${namedWords}` : ""}`;

    return html`<div
        class=${`agents-bar team-bar ${open ? "open" : ""} ${live.length > 0 ? "busy" : ""} ${waiting ? "waiting" : ""}`}
        data-part="subagents-bar"
        ref=${box}
    >
        <div class="agents-top">
            <button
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
                ${time && html`<span class="team-time">${time}</span>`}
                <span class="agents-chevron"><${Icon} name="chevron" size=${14} /></span>
            </button>
        </div>
        ${held && html`<${Held} why=${held} />`}
        ${
            open &&
            (rows.length > 0 || finished.length > 0) &&
            html`<div class="agents-list">
                ${rows.map((row) => html`<${ItemRow} key=${row.key} item=${row} />`)}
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
    const jobs = useJobs(workers);
    const cleared = readMarks(CLEARED_KEY)[conversationId] ?? 0;
    const now = Date.now();
    const items = [
        ...workers.map((session) => workerItem(session, jobs[session.id])),
        ...(view.subagents ?? []).map(subagentItem),
    ];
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
    const held = view.subagentsHeld;

    if (rows.length === 0 && !held) {
        return null;
    }

    return html`<${Bar}
        rows=${rows}
        finished=${finished}
        held=${held}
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
