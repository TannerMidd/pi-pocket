// The work bar, above the message box: what this session's linked sessions (its workers) and its subagents do now, and
// what of them finished lately. This has the facts and what a person can do; a view (`work` in `views.js`) draws them.
// The app asks before it stops one, and answers a call that waits. Pi Pocket's own view is `pocket-running` in
// `src/server/extensions/`; without one a plain list shows. Nothing runs and nothing needs a person: no bar.
import { useEffect, useRef, useState } from "preact/hooks";
import { agentFacts, dismissAgent } from "./agent-facts.js";
import { nowDoing, stepText } from "./agent-now.js";
import { control, decisionProps } from "./control-view.js";
import { stopPart, useQuestion } from "./board-frame.js";
import { CallAnswer, RowCall } from "./call-parts.js";
import { keeper } from "./facts.js";
import { useOnScreen } from "./on-screen.js";
import { fromServer } from "./seen.js";
import { dismissFailures, needOf } from "./sessions.js";
import { newest, openSubagent, stateOf, unresolved } from "./subagents.js";
import { api, attempt, canSteer, navigate, notify, openSheet, store } from "./store.js";
import { html, Icon } from "./ui.js";
import { renderView } from "./views.js";

/** When each session's finished work was cleared in this browser, by the server's clock: newer work shows again. */
const CLEARED_KEY = "pocket.workCleared";
/** Finished work counts for this long after it ended, until it is cleared. */
const ENDED_MS = 24 * 60 * 60_000;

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

    // Not finished while a job of it, or what it left, runs.
    if (!session.stopped && (session.background > 0 || session.stillRuns)) {
        return "working";
    }

    return session.stopped ? "stopped" : "done";
}

const LIVE = new Set(["waiting", "working", "queued"]);

/** A step the worker said for this run (`team step`), with the minutes left when it knows them. */
function stepOf(session, state) {
    const step = session.step;

    if (!step?.text || !LIVE.has(state) || (state === "working" && !session.busy)) {
        return undefined;
    }

    // A step from an earlier run says nothing of this one.
    if (session.runAt !== undefined && step.at < session.runAt) {
        return undefined;
    }

    return Object.freeze({
        text: stepText(step.text),
        at: fromServer(step.at),
        eta: step.eta === undefined ? null : fromServer(step.eta),
    });
}

const doing = (session) =>
    session.busy ? nowDoing(session, store.state.peeks?.[session.id]) : "still running";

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
 * The question in the row: stop the run (and a worker's jobs when ticked), or only the jobs of an idle worker. A
 * subagent has no jobs of its own. Fetches `c/:id/background` lazily once when opened (zero background polling).
 */
function StopQuestion({ item, onClose }) {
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

    const fields = {
        Title: html`<p>${question}</p>`,
        Jobs:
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
            </label>`,
        Cancel: html`<button class="button small" ref=${keep} disabled=${busy} onClick=${onClose}>
            Keep
        </button>`,
        Confirm: html`<button class="button small danger" disabled=${busy} onClick=${stop}>
            <${Icon} name="stop" size=${12} /> ${idle ? "Stop jobs" : "Stop"}
        </button>`,
    };
    const custom = control("team-confirm", fields, {
        busy,
        optional: { Icon: html`<${Icon} name="stop" size=${14} />` },
    });

    return html`<div class="team-confirm" role="group" aria-label=${`Stop ${item.title}`} ...${decisionProps(custom, "team-confirm", "team")}>
        ${
            custom?.body ??
            html`${fields.Title}${fields.Jobs}
            <div class="team-confirm-actions">${fields.Cancel}${fields.Confirm}</div>`
        }
    </div>`;
}

/** Whether Stop has something to stop there: the run, or a worker's jobs. */
const stoppable = (item) =>
    item !== undefined &&
    (busyOf(item) || (item.kind === "session" && (item.session.background ?? 0) > 0));

const kept = keeper();
const local = (at) => (at === undefined ? null : fromServer(at));

/** What a view gets of a worker or a subagent. Times are on this device's clock. */
function factsOf(item) {
    const { kind, key, id, title, state, session, agent } = item;
    const own = kind === "session" ? null : agentFacts(agent);
    const call = kind === "session" ? session.approval : subagentCall(agent);
    const stop = session?.stopped;
    const step = session && stepOf(session, state);

    return kept.keep(key, {
        key,
        id,
        kind,
        title,
        state,
        listed: listed(item),
        trouble: item.trouble,
        runsJobs: item.running,
        stoppable: stoppable(item),
        // Else Stop is about its jobs alone.
        busy: busyOf(item),
        step: step ? kept.keep(`${key}.step`, step) : null,
        started: local(item.started),
        changed: fromServer(item.changed),
        waitsSince: local(session?.approval?.at ?? session?.card?.at),
        endedAt: local(session ? (session.endedAt ?? session.updatedAt) : agent.answeredAt),
        now: state !== "working" ? null : session ? doing(session) : nowDoing(agent),
        // The words of a call that can be answered from here are the app's: `parts["call:<key>"]`.
        waits:
            state !== "waiting"
                ? null
                : session
                  ? waitWords(session)
                  : (own.call ?? (call ? `${call.tool} ${call.subject}` : null)),
        call: state === "waiting" && Boolean(call),
        card: Boolean(session?.card) && !session.approval,
        error: state === "failed" ? ((session ? session.failure : agent.error) ?? null) : null,
        stoppedBy: stop?.by ?? null,
        stoppedWho: stop?.who ?? null,
        stoppedNote: stop?.note || null,
        stoppedAt: local(stop?.at),
        asked: own?.asked ?? null,
        model: own?.model ?? "",
        dismissing: own?.dismissing ?? false,
        messages: session?.queued ?? 0,
        jobs: Math.max(0, (session?.background ?? 0) - (session?.backgroundQueued ?? 0)),
        heavyJobs: session?.backgroundQueued ?? 0,
        spend: session?.spend ?? 0,
        branch: session?.worktree?.branch ?? null,
    });
}

/**
 * What shows without a view: what runs or needs a person, with the ways to open, answer and stop it. It calls the
 * parts, which are new functions at each draw: as components they would mount again each time.
 */
function PlainWork({ model, actions, parts }) {
    return html`<div class="agents-list">
        ${model.held && html`<div role="status">Reports wait: ${model.held}.</div>`}
        ${model.items
            .filter((item) => item.listed)
            .map(
                ({ key, id, title, state, call, stoppable: stops }) => html`<div
                    key=${key}
                    class="plain-row"
                    data-peek=${id}
                >
                    <button class="plain-open" onClick=${() => actions.open(key)}>
                        <span>${title}</span>
                        <span class="muted small">${state}</span>
                        ${call && parts[`call:${key}`]()}
                    </button>
                    ${call && model.steer && parts[`answer:${key}`]()}
                    ${
                        stops &&
                        model.steer &&
                        (parts[`stop:${key}`]?.() ??
                            html`<button class="button small" onClick=${() => actions.stop(key)}>
                            Stop
                        </button>`)
                    }
                    ${model.asking?.key === key && parts.Question()}
                </div>`,
            )}
    </div>`;
}

/** The bar while it shows: its frame, which keeps its rows' peeks live, whatever draws them. */
function Bar({ items, finished, held, spend }) {
    const box = useRef(null);
    const question = useQuestion(
        ({ item }, open, close) =>
            open && item() && html`<${StopQuestion} item=${item()} onClose=${close} />`,
    );
    const { conversationId, me, teamOpen } = store.state;
    const all = [...items.filter(listed), ...finished];
    const latest = useRef(new Map());
    const open = teamOpen === conversationId;

    latest.current = new Map(all.map((item) => [item.key, item]));
    useOnScreen(box);

    const find = (key) => latest.current.get(key);

    const actions = {
        toggle: () => store.set({ teamOpen: open ? null : conversationId }),
        /** Open what a row names: a worker's session, or a subagent (which marks a failure seen there). */
        open(key) {
            const item = find(key);

            if (item) {
                (item.kind === "session" ? navigate : openSubagent)(item.id);
            }
        },
        card(key) {
            const card = find(key)?.session?.card;

            if (card) {
                navigate(card.conversationId);
            }
        },
        stop(key) {
            if (canSteer() && stoppable(find(key))) {
                question.ask(
                    { key },
                    { key, item: () => find(key), stands: () => stoppable(find(key)) },
                );
            }
        },
        dismiss(key) {
            const item = find(key);

            if (item?.trouble) {
                void (item.kind === "session"
                    ? dismissFailures([item.session])
                    : dismissAgent(item.agent));
            }
        },
        board: () => store.set({ board: "subagents", boardAgents: null }),
        /** Raise the spend limit that holds reports back. */
        raise: () => me?.role === "owner" && openSheet({ type: "spend" }),
        /** Put finished work away, in this browser. */
        clear() {
            writeMark(
                CLEARED_KEY,
                conversationId,
                Math.max(0, ...finished.map((item) => item.changed)),
            );
            store.set({});
            notify("info", "Finished work put away here.");
        },
    };
    const parts = { Question: question.Place };

    for (const { key, kind, state, session, agent } of all) {
        const approval = kind === "session" ? session.approval : subagentCall(agent);

        if (state === "waiting" && approval) {
            parts[`call:${key}`] = () =>
                html`<${RowCall} key=${approval.id} approval=${approval} />`;
            parts[`answer:${key}`] = () =>
                canSteer() &&
                html`<${CallAnswer} key=${approval.id} approval=${approval} name="team-acts" tag="div" />`;
        }
    }

    for (const item of all) {
        if (canSteer() && stoppable(item)) {
            stopPart(
                parts,
                "team",
                item.key,
                `Stop ${busyOf(item) ? "" : "the jobs of "}${item.title}`,
                question.asking?.key === item.key && !question.asking.closing,
                actions.stop,
            );
        }
    }

    const facts = Object.freeze(all.map(factsOf));

    kept.done();

    const model = {
        open,
        steer: canSteer(),
        owner: me?.role === "owner",
        held: held || null,
        spend,
        items: facts,
        asking: question.asking,
    };
    const has = (state) => all.some((item) => item.state === state);
    const live = all.some((item) => LIVE.has(item.state));

    return html`<div
        class=${`agents-bar team-bar ${open ? "open" : ""} ${live ? "busy" : ""} ${has("waiting") ? "waiting" : ""}`}
        data-part="subagents-bar"
        ref=${box}
    >
        ${renderView(
            "work",
            () => html`<${PlainWork} model=${model} actions=${actions} parts=${parts} />`,
            () => ({ model, actions, parts }),
        )}
        ${question.rescue}
    </div>`;
}

/**
 * This session's workers and subagents, while one runs, waits for a person, failed with nobody dealing with it, or a
 * worker's jobs run, and while a spend limit holds reports back. Finished work rides along until cleared.
 */
export function TeamBar() {
    const { sessions, conversationId, view } = store.state;
    const workers = (sessions ?? []).filter(
        (session) => session.linkedFrom?.id === conversationId && !session.archived,
    );
    const cleared = readMarks(CLEARED_KEY)[conversationId] ?? 0;
    const now = Date.now();
    const items = [
        ...workers.map((session) => workerItem(session, undefined)),
        ...(view.subagents ?? []).map(subagentItem),
    ];
    const finished = items.filter(
        (item) =>
            !listed(item) &&
            item.agent?.hidden !== true &&
            item.changed > cleared &&
            now - fromServer(item.changed) < ENDED_MS,
    );
    const held = view.subagentsHeld ?? view.linkedReportsHeld;

    if (!items.some(listed) && !held) {
        return null;
    }

    return html`<${Bar}
        key=${conversationId}
        items=${items}
        finished=${finished}
        held=${held}
        spend=${workers.reduce((sum, session) => sum + (session.spend ?? 0), 0)}
    />`;
}
