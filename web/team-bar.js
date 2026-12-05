// The Team bar, above the message box of a lead: the sessions it started (its workers) at a glance, on the pattern of
// the subagents bar. Folded, one line: a dot for each worker, the counts with what waits for a person first, the step
// (or what it does now) of the newest one at work, and how long the oldest run has gone. Unfolded, a row each: its
// state and time, its step and the minutes left, what it does now (its peek), what waits there, and why it stopped or
// failed. A tap opens a worker; Stop asks once, in the row; a call waiting for approval is answered there.
import { useEffect, useRef, useState } from "preact/hooks";
import { nowDoing } from "./agent-now.js";
import { useOnScreen, wholeOnTile } from "./peeks.js";
import { fromServer } from "./seen.js";
import { dismissFailures, needOf } from "./sessions.js";
import { actions, api, attempt, canSteer, navigate, notify, store } from "./store.js";
import { clockTime, formatDuration, html, Icon, Spinner, timeAgo } from "./ui.js";

/** When each lead's bar was put away in this browser, by the server's clock: it shows again for newer work. */
const AWAY_KEY = "pocket.teamAway";
/** Workers hidden from their lead's bar in this browser, and when: one shows again once it does something newer. */
const HIDDEN_KEY = "pocket.teamHidden";
/** An ended worker shows for this long after its last change, until the bar or the row is put away. */
const ENDED_MS = 24 * 60 * 60_000;
/** How often the bar reads the background jobs of the workers that have some: a heavy job's turn is in no document. */
const JOBS_MS = 15_000;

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

/** How long, in short, for the folded line: "45s", "41m", "1h 12m". */
function brief(ms) {
    const minutes = Math.floor((Date.now() - fromServer(ms)) / 60_000);

    if (minutes < 1) {
        return since(ms);
    }

    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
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

    return step.eta === undefined ? { text: step.text } : { text: step.text, eta: step.eta };
}

/** The minutes left of a step, as the row draws it: read again at each tick, so it counts down. */
function leftOf(step) {
    if (step?.eta === undefined) {
        return undefined;
    }

    const left = Math.round((fromServer(step.eta) - Date.now()) / 60_000);

    return left >= 1 ? `~${left} min left` : "due now";
}

/** Why it stopped, in words: who, and the lead's reason or the limit. */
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

/** What waits for a person there: the call for approval, or the card. */
function waitWords(session) {
    if (session.approval) {
        return `${session.approval.tool} ${session.approval.subject}`.trim();
    }

    return session.card ? `card: ${session.card.title}` : "waits for a person";
}

/** The newest text the worker wrote, from its peek: its answer, once done. */
function lastSaid(session) {
    const last = (store.state.peeks?.[session.id]?.lines ?? []).findLast(
        (line) => line.kind === "text",
    );

    return last?.text;
}

/** What the folded line says of the worker it names: what waits, else its step, else what it does now. */
function leadWords(row) {
    if (row.state === "waiting") {
        return waitWords(row.session);
    }

    return row.step?.text ?? doing(row.session);
}

/** The jobs of the workers that have some, read again every `JOBS_MS`: their state and the task that stops each. */
function useJobs(workers) {
    const [jobs, setJobs] = useState({});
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
                        // Not visible any more, or the server went: the next read tries again.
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

/** The confirm in the row: stop the run (and its jobs when ticked), or only the jobs of an idle worker. */
function StopConfirm({ row, onClose }) {
    const { session, jobs } = row;
    const running = liveJobs(jobs);
    // A worker whose subagent waits is not at work itself: only its jobs can stop.
    const idle = !session.busy;
    const [alsoJobs, setAlsoJobs] = useState(false);
    const [busy, setBusy] = useState(false);
    const keep = useRef(null);
    const title = session.title ?? "New session";

    useEffect(() => keep.current?.focus(), []);

    const stop = async () => {
        setBusy(true);
        const done = await attempt(async () => {
            if (!idle) {
                await api(`c/${session.id}/abort`, {});
            }

            if (idle || alsoJobs) {
                await stopJobs(session, running);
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
        : `Stop “${title}”? Pi hears that you stopped it, and does not send the work again.`;

    return html`<div class="team-confirm" role="group" aria-label=${`Stop ${title}`}>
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

/** Allow or deny the call a worker waits on, as from its tile: a command that does not show whole opens instead. */
function Approval({ session }) {
    const approval = session.approval;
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

function WorkerRow({ row, onHide }) {
    const { session, state, jobs, step } = row;
    const left = leftOf(step);
    const [confirming, setConfirming] = useState(false);
    const steer = canSteer();
    const title = session.title ?? "New session";
    const running = liveJobs(jobs);
    const queued = running.filter((job) => job.queued);
    const ended = !LIVE.has(state);
    const failure = state === "failed" && needOf(session) === "failed";

    const ago = (ms) => {
        const said = ms === undefined ? undefined : timeAgo(fromServer(ms));

        return said === undefined ? "" : said === "now" ? " just now" : ` ${said} ago`;
    };

    const waitedSince = session.approval?.at ?? session.card?.at;
    const when =
        state === "working"
            ? session.runAt === undefined
                ? "works"
                : `works ${brief(session.runAt)}`
            : state === "waiting"
              ? waitedSince === undefined
                  ? "waits"
                  : `waits ${brief(waitedSince)}`
              : state === "queued"
                ? "queued"
                : state === "stopped"
                  ? `stopped ${clockTime(new Date(fromServer(session.stopped.at)))}`
                  : `${state}${ago(session.endedAt ?? session.updatedAt)}`;
    const said = state === "done" ? lastSaid(session) : undefined;
    const tags = [
        session.queued > 0 && plural(session.queued, "message waits", "messages wait"),
        running.length - queued.length > 0 &&
            plural(running.length - queued.length, "job runs", "jobs run"),
        queued.length > 0 && plural(queued.length, "heavy job queued", "heavy jobs queued"),
    ].filter(Boolean);
    const stoppable = steer && (session.busy || running.length > 0);
    const stopLabel = session.busy ? `Stop ${title}` : `Stop the jobs of ${title}`;
    // A call that may be allowed from the row shows whole, never cut.
    const whole = session.approval !== undefined && wholeOnTile(session.approval);

    // What it would stop ended meanwhile: the confirm goes.
    useEffect(() => {
        if (!stoppable) {
            setConfirming(false);
        }
    }, [stoppable]);

    return html`<div class=${`agent-row team-row ${look(state)}`} data-peek=${session.id}>
        <div class="team-line">
            <button
                class="agent-open"
                aria-label=${`Open ${title}: ${state}`}
                onClick=${() => navigate(session.id)}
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
                        <span class="agent-name">${title}</span>
                        <span class="agent-when">${when}</span>
                    </span>
                    ${
                        step &&
                        html`<span class="team-step">
                            <span class="team-step-text">${step.text}</span>
                            ${left && html`<span class="team-eta">${left}</span>`}
                        </span>`
                    }
                    ${state === "working" && html`<span class="agent-now">${doing(session)}</span>`}
                    ${
                        state === "waiting" &&
                        html`<span class="team-ask">
                            <code class=${whole ? "whole" : ""}>
                                <${Icon}
                                    name=${session.approval ? "shield" : "artifact"}
                                    size=${11}
                                />${waitWords(session)}
                            </code>
                            ${
                                session.approval?.reason &&
                                html`<span class="team-ask-why">${session.approval.reason}</span>`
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
                            ${session.failure ?? "The run failed."}
                        </span>`
                    }
                    ${
                        state === "stopped" &&
                        html`<span class="team-why">${stopWords(session.stopped)}</span>`
                    }
                    ${said && html`<span class="agent-asked">${said}</span>`}
                    ${
                        (tags.length > 0 || session.worktree) &&
                        html`<span class="team-tags">
                            ${tags.map(
                                (tag) => html`<span class="team-tag" key=${tag}>${tag}</span>`,
                            )}
                            ${
                                session.worktree &&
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
            ${
                ended &&
                running.length === 0 &&
                html`<button
                    class="icon-button agent-hide"
                    aria-label=${`Hide ${title} (this browser)`}
                    title="Hide (this browser)"
                    onClick=${() => onHide(session)}
                >
                    <${Icon} name="close" size=${13} />
                </button>`
            }
        </div>
        ${
            state === "waiting" &&
            steer &&
            session.approval &&
            html`<${Approval} session=${session} />`
        }
        ${
            state === "waiting" &&
            !session.approval &&
            session.card &&
            html`<div class="team-acts">
                <button
                    class="button small primary"
                    onClick=${() => navigate(session.card.conversationId)}
                >
                    Open card
                </button>
            </div>`
        }
        ${
            failure &&
            html`<div class="team-acts">
                <button class="button small" onClick=${() => dismissFailures([session])}>
                    Dismiss
                </button>
            </div>`
        }
        ${
            confirming &&
            stoppable &&
            html`<${StopConfirm} row=${row} onClose=${() => setConfirming(false)} />`
        }
    </div>`;
}

/** The bar, while it shows: it watches its rows for peeks, and ticks the times. */
function Bar({ rows, open, active }) {
    const box = useRef(null);
    const [, rerender] = useState(0);
    const live = rows.filter((row) => LIVE.has(row.state));
    const count = (state) => rows.filter((row) => row.state === state).length;
    const kinds = Object.keys(RANK).filter(
        (state) => count(state) > 0 && (live.length === 0 || !["stopped", "done"].includes(state)),
    );
    const summary = kinds.map((state) => COUNTS[state](count(state))).join(" · ");
    const waiting = count("waiting") > 0;
    const working = live.filter((row) => row.state === "working");
    // What the folded line names: what waits first, else the newest at work.
    const named =
        rows.find((row) => row.state === "waiting") ??
        [...working].sort((a, b) => (b.session.runAt ?? 0) - (a.session.runAt ?? 0))[0];
    const oldest = Math.min(
        ...working.map((row) => row.session.runAt).filter((at) => at !== undefined),
    );
    const time = Number.isFinite(oldest) ? brief(oldest) : undefined;

    useOnScreen(box);
    useEffect(() => {
        if (live.length === 0) {
            return;
        }

        const timer = setInterval(() => rerender((n) => n + 1), 1000);

        return () => clearInterval(timer);
    }, [live.length]);

    const conversationId = store.state.conversationId;
    const namedWords = named && `${named.session.title ?? "New session"}: ${leadWords(named)}`;
    const label = `Team: ${summary}${time ? `, at work ${time}` : ""}${namedWords && !open ? `. ${namedWords}` : ""}`;

    return html`<div
        class=${`agents-bar team-bar ${open ? "open" : ""} ${live.length > 0 ? "busy" : ""} ${waiting ? "waiting" : ""}`}
        data-part="team-bar"
        ref=${box}
    >
        <div class="agents-top">
            <button
                class="agents-summary"
                aria-label=${label}
                aria-expanded=${open}
                onClick=${() => store.set({ teamOpen: open ? null : conversationId })}
            >
                <span class="team-mark"><${Icon} name="fork" size=${13} /></span>
                <span class="agents-dots" aria-hidden="true">
                    ${rows
                        .slice(0, 6)
                        .map((row) => html`<span class=${`agents-dot ${look(row.state)}`}></span>`)}
                    ${rows.length > 6 && html`<span class="agents-more">+${rows.length - 6}</span>`}
                </span>
                <span class=${`agents-count ${waiting ? "waiting" : ""}`}>${summary}</span>
                ${
                    named &&
                    !open &&
                    html`<span
                        class=${`agents-lead ${named.state === "waiting" ? "waiting" : ""}`}
                        data-peek=${named.session.id}
                    >
                        ${namedWords}
                    </span>`
                }
                ${time && html`<span class="team-time">${time}</span>`}
                <span class="agents-chevron"><${Icon} name="chevron" size=${14} /></span>
            </button>
            ${
                !active &&
                html`<button
                    class="icon-button"
                    aria-label="Put away bar (this browser)"
                    title="Put away bar (this browser)"
                    onClick=${() => {
                        writeMark(
                            AWAY_KEY,
                            conversationId,
                            Math.max(0, ...rows.map((row) => changedAt(row.session))),
                        );
                        store.set({ teamOpen: null });
                    }}
                >
                    <${Icon} name="close" size=${13} />
                </button>`
            }
        </div>
        ${
            open &&
            html`<div class="agents-list">
                ${rows.map(
                    (row) =>
                        html`<${WorkerRow}
                            key=${row.session.id}
                            row=${row}
                            onHide=${(session) => {
                                writeMark(HIDDEN_KEY, session.id, changedAt(session));
                                store.set({});
                                notify("info", `Hid “${session.title ?? "New session"}” here.`);
                            }}
                        />`,
                )}
            </div>`
        }
    </div>`;
}

/**
 * The workers of this session, while one works, waits, or has a job, and for a day after each ends, until put away in
 * this browser. Nothing in a session that started none.
 */
export function TeamBar() {
    const { sessions, conversationId, teamOpen } = store.state;
    const workers = (sessions ?? []).filter(
        (session) => session.linkedFrom?.id === conversationId && !session.archived,
    );
    const jobs = useJobs(workers);
    const away = readMarks(AWAY_KEY)[conversationId] ?? 0;
    const hidden = readMarks(HIDDEN_KEY);
    const now = Date.now();
    const rows = workers
        .map((session) => {
            const state = workerState(session, jobs[session.id]);

            return { session, state, jobs: jobs[session.id], step: stepOf(session, state) };
        })
        .filter(({ session, state }) => {
            const hasJobs = (session.background ?? 0) > 0;

            if (LIVE.has(state) || hasJobs) {
                return true;
            }

            const changed = changedAt(session);

            return (
                changed > away &&
                changed > (hidden[session.id] ?? 0) &&
                now - fromServer(changed) < ENDED_MS
            );
        })
        .sort(
            (a, b) =>
                RANK[a.state] - RANK[b.state] ||
                (b.session.runAt ?? b.session.updatedAt ?? 0) -
                    (a.session.runAt ?? a.session.updatedAt ?? 0),
        );

    if (rows.length === 0) {
        return null;
    }

    return html`<${Bar}
        rows=${rows}
        open=${teamOpen === conversationId}
        active=${rows.some((row) => LIVE.has(row.state) || (row.session.background ?? 0) > 0)}
    />`;
}
