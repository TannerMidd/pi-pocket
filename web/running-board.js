// The Running now board, in the conversation's place: everything Pi is doing, and everything it will do. This gets the
// server's `running/board` while it shows, joins it with the session list, and has what a person can do there: a view
// (`running` in `views.js`) draws it from those facts, and names what to stop or delete. The app asks before it does.
// Pi Pocket's own view is `pocket-running` in `src/server/extensions/`; without one a plain list shows.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { stepText } from "./agent-now.js";
import { folderColor } from "./avatar.js";
import {
    boardActive,
    BoardFrame,
    closeBoard,
    PHONE,
    useMatches,
    stopPart,
    useQuestion,
} from "./board-frame.js";
import { messageGist } from "./message-gist.js";
import { askBoard, keepBoard, lastRunningBoard, lastRunningBoardAt } from "./running-fetch.js";
import { workCounts, workState, workWords } from "./sessions.js";
import { api, attempt, canSteer, navigate, notify, openSheet, store } from "./store.js";
import { openApproval } from "./transcript-approvals.js";
import { html, Icon, repeatText, Spinner } from "./ui.js";
import { renderView } from "./views.js";

/** How often the board asks again while it shows. */
const EVERY_MS = 2000;
/** How long an ask may go unanswered before the board asks again anyway. */
const STALE_MS = 15_000;

/** A schedule's id is unique only in its own session: the board, which lists every session's, names one by both. */
const scheduleKey = (schedule) => `${schedule.session}:${schedule.id}`;
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** Task kinds a person stops from here, and the route that stops each. */
const STOPPABLE = {
    "pocket.shell": "shell",
    "pocket.background": "background",
    "pocket.extension-command": "extension-commands",
};

/** Internal plumbing tasks hidden from the board unless held or errored. */
const INTERNAL_TASKS = new Set([
    "pocket.subagent-stall-watch",
    "pocket.linked-stall-watch",
    "pocket.subagent-reporter",
    "pocket.subagent-courier",
]);

/** Whether a task shows in a session's Now list and counts in the active total. */
function visibleTask(task) {
    if (task.kind === "pocket.schedule") {
        return false;
    }

    if (!INTERNAL_TASKS.has(task.kind)) {
        return true;
    }

    return (
        task.status === "error" ||
        task.status === "failed" ||
        task.label.startsWith("holding subagents' reports:")
    );
}

/** A running task in the graph can be waiting at the guard. Only the oldest request identifies its conversation. */
function boardTask(run, task, listed) {
    if (task.kind === "pocket.background") {
        // The server supplies a command only when it found the task in this conversation.
        const command = /^running in the background: (.+)$/.exec(task.label)?.[1];

        if (command && task.status === "queued") {
            return { ...task, label: `Background: ${command}` };
        }

        return listed && task.conversationId === run.id && task.status === "running" && command
            ? { ...task, log: command }
            : task;
    }

    const answer = task.kind === "pi.generation";

    if (!answer && task.kind !== "pi.tool") {
        return task;
    }

    const approval = task.conversationId === run.approval?.approvalConversationId;
    const card = !approval && task.conversationId === run.card?.conversationId;
    const unknown = run.approvals > (run.approval ? 1 : 0);
    const tool = answer ? undefined : task.label.replace(/^running /, "");

    if (approval || card) {
        const what = card ? `Waiting on “${run.card.title}”` : "Needs approval";

        return { ...task, label: tool && !card ? `${what}: ${tool}` : what, status: "" };
    }

    if (task.status === "running" && !unknown && !task.stalled) {
        return { ...task, label: answer ? capital(task.label) : `Running ${tool}` };
    }

    return {
        ...task,
        label: answer ? "Waiting to answer" : `Running ${tool}`,
        status: task.status === "running" ? "" : task.status,
    };
}

// A model call and the tool call it made are one piece of work: a subagent shows once, timed from the model call.
function oneLineEach(tasks) {
    const of = (kind) =>
        new Map(
            tasks.filter((task) => task.kind === kind).map((task) => [task.conversationId, task]),
        );
    const tools = of("pi.tool");
    const asked = of("pi.generation");

    return tasks.flatMap((task) => {
        if (task.kind === "pi.generation" && tools.has(task.conversationId)) {
            return [];
        }

        const since = asked.get(task.conversationId)?.since;

        return [
            task.kind === "pi.tool" && since !== undefined
                ? { ...task, since: Math.min(since, task.since ?? since) }
                : task,
        ];
    });
}

/** Who set a schedule up, as its sheet says: you, a person, or Pi (for someone). */
function setBy(schedule) {
    const { users, me } = store.state;
    const name = (id) =>
        id === me?.id ? "you" : (users.find((user) => user.id === id)?.name ?? "someone");

    if (schedule.by !== undefined) {
        return name(schedule.by);
    }

    return schedule.requestedBy === undefined ? "Pi" : `Pi, for ${name(schedule.requestedBy)}`;
}

function heldWhy(schedule) {
    const { held } = schedule;

    if (held?.startsWith("they ") && schedule.by !== undefined) {
        const who = store.state.users.find((user) => user.id === schedule.by)?.name;

        return `${who ?? "The person who set it up"} ${held.slice("they ".length)}`;
    }

    return held;
}

function useBoard() {
    const [board, setBoard] = useState(lastRunningBoard);
    const [at, setAt] = useState(lastRunningBoardAt);
    const [error, setError] = useState(null);
    const asked = useRef(0);
    // When the answer on its way was asked for: one that never comes stops holding the next after `STALE_MS`.
    const busy = useRef(0);
    const waiting = () => Date.now() - busy.current < STALE_MS;

    const load = (first = false) => {
        const n = ++asked.current;
        const { ask, answer } = askBoard(first);

        busy.current = Date.now();

        return answer
            .finally(() => {
                busy.current = 0;
            })
            .then(
                (data) => {
                    if (ask !== undefined) {
                        keepBoard(ask, data);
                    }

                    // A late answer to an ask that a newer one of this board passed is not shown.
                    if (n === asked.current) {
                        setBoard(data);
                        setAt(Date.now());
                        setError(null);
                    }
                },
                (failure) => n === asked.current && setError(failure.message),
            );
    };

    useEffect(() => {
        load(true);
        // Not while the tab is hidden, and not over an answer still on its way.
        const timer = setInterval(() => {
            if (!document.hidden && !waiting()) {
                load();
            }
        }, EVERY_MS);
        const shown = () => !document.hidden && !waiting() && load();

        document.addEventListener("visibilitychange", shown);

        return () => {
            clearInterval(timer);
            document.removeEventListener("visibilitychange", shown);
        };
    }, []);

    return { board, at, error, reload: load };
}

// ─── Facts ───────────────────────────────────────────────────────────────────

const shortPath = (path) => path?.replace(/^\/home\/[^/]+/, "~").replace(/^\/root/, "~");

const taskFacts = (task) =>
    Object.freeze({
        id: String(task.id),
        conversationId: task.conversationId,
        label: task.label,
        status: task.status,
        since: task.since ?? null,
        agent: task.subagent ?? null,
        log: task.log ?? null,
        heavy: task.heavy === true,
        stalled: task.stalled || null,
        waitsFor: task.waitsFor?.title ?? null,
        // A person stops a job, or a subagent; what else a run does ends with the run.
        stoppable:
            STOPPABLE[task.kind] !== undefined ||
            (task.subagent !== undefined &&
                (task.kind === "pi.generation" || task.kind === "pi.tool")),
    });

function sentFacts(prompt) {
    if (!prompt) {
        return null;
    }

    const { source, text } = messageGist(prompt.text);

    return Object.freeze({ text, by: prompt.from ?? source ?? null, at: prompt.at ?? null });
}

const scheduleFacts = (schedule, color) =>
    Object.freeze({
        key: scheduleKey(schedule),
        id: schedule.id,
        session: schedule.session,
        sessionTitle: schedule.sessionTitle,
        color,
        text: schedule.text,
        next: schedule.next,
        upcoming: Object.freeze([...schedule.upcoming]),
        zone: schedule.zone,
        repeat: repeatText(schedule) || null,
        by: setBy(schedule),
        createdAt: schedule.createdAt,
        runs: schedule.runs,
        skipped: schedule.skipped ?? 0,
        held: heldWhy(schedule) || null,
        paused: schedule.paused ?? null,
    });

/** What Pi waits on in a session, and the request itself when it can be handed to its card without a doubt. */
function requestOf(run, session) {
    const call = run?.approval;
    const ask = session?.approval;

    // The board has only the form title. Use the question if the streamed request still matches.
    if (
        call?.tool !== "ask" ||
        !ask?.form ||
        ask.at !== call.since ||
        ask.conversationId !== call.approvalConversationId
    ) {
        return { request: call && call.tool !== "ask" ? "Needs approval" : "Waiting" };
    }

    // The poll has no request ID. Only hand off a single, unambiguous match.
    const sure =
        run.approvals === 1 &&
        ask.count === 1 &&
        ask.tool === call.tool &&
        ask.subject === call.subject;

    return { request: "Question", question: ask.reason, ask: sure ? ask : undefined };
}

/** The step a worker said for this run. The list streams; the board polls: never one of a run before or after. */
function stepOf(run, session) {
    const step = session?.step;

    return step && session.busy && session.runAt === run?.runAt && step.at >= session.runAt
        ? Object.freeze({ text: stepText(step.text), eta: step.eta ?? null })
        : null;
}

function rowFacts({ id, title, run, schedules }, session, request) {
    const waits = run !== undefined && (run.approvals > 0 || run.card !== undefined);
    // Its folder from its run, or, idle, from its schedules or the session list.
    const planned = schedules.find((each) => each.sessionCwd)?.sessionCwd;
    const cwd = run?.cwd ?? planned ?? session?.cwd;
    const call = run?.approval;
    const color = folderColor(cwd);

    return Object.freeze({
        id,
        title,
        path: shortPath(cwd) ?? null,
        fullPath: cwd ?? null,
        color,
        lead: run?.lead ?? null,
        work: session ? workState(session) : run ? (waits ? "waiting" : "working") : null,
        request: request.request,
        question: request.question || null,
        step: stepOf(run, session),
        run: run
            ? Object.freeze({
                  busy: run.busy,
                  runAt: run.runAt ?? null,
                  approvals: run.approvals,
                  call: call
                      ? Object.freeze({
                            tool: call.tool,
                            subject: call.subject,
                            agent: call.subagent ?? null,
                            since: call.since,
                        })
                      : null,
                  card: run.card?.title ?? null,
                  sent: sentFacts(run.prompt),
                  model: run.model || null,
                  spent: run.spent ?? 0,
                  tasks: Object.freeze(run.tasks.map(taskFacts)),
              })
            : null,
        schedules: Object.freeze(schedules.map((each) => scheduleFacts(each, color))),
    });
}

/** The board's sessions, those with schedules, and an idle lead of either: their facts, and what stays the app's. */
function read(board, sessions) {
    const byId = new Map();

    const entry = (id, title) => {
        let each = byId.get(id);

        if (each === undefined) {
            each = { id, title, run: undefined, schedules: [] };
            byId.set(id, each);
        }

        return each;
    };

    for (const run of board.sessions) {
        // The board draws schedules separately. Healthy internal watchers stay out of the way.
        const listed = sessions.has(run.id);
        const tasks = oneLineEach(
            run.tasks.filter(visibleTask).map((task) => boardTask(run, task, listed)),
        );

        if (tasks.length > 0 || run.busy || run.approvals > 0 || run.card !== undefined) {
            entry(run.id, run.title).run = { ...run, tasks };
        }
    }

    for (const schedule of board.schedules) {
        entry(schedule.session, schedule.sessionTitle).schedules.push(schedule);
    }

    // An idle lead has nothing on the board, but its workers show under it: a row for it, from the session list.
    for (const each of [...byId.values()]) {
        const lead = each.run?.lead;
        const known = lead === undefined || byId.has(lead) ? undefined : sessions.get(lead);

        if (known !== undefined) {
            entry(known.id, known.title ?? "New session");
        }
    }

    const rows = [];

    for (const each of byId.values()) {
        const session = sessions.get(each.id);
        const request = requestOf(each.run, session);

        each.ask = request.ask;
        rows.push(rowFacts(each, session, request));
    }

    const planned = new Map(rows.flatMap((row) => row.schedules).map((each) => [each.key, each]));

    return {
        byId,
        rows: Object.freeze(rows),
        // In the server's order, the soonest first.
        schedules: Object.freeze(board.schedules.map((each) => planned.get(scheduleKey(each)))),
    };
}

const NOTHING = { byId: new Map(), rows: Object.freeze([]), schedules: Object.freeze([]) };

// ─── The board ───────────────────────────────────────────────────────────────

/** What shows without a view: each session, what it waits for, and the ways to open and stop it. */
function PlainRunning({ model, actions, parts }) {
    const { asking, loaded, problem, rows, steer, summary } = model;

    return html`<header class="board-head">
            <div class="board-title">
                <h2>Running now</h2>
                <div class="board-sub">${summary}</div>
            </div>
            <button class="icon-button" aria-label="Close" onClick=${actions.close}>
                <${Icon} name="close" />
            </button>
        </header>
        <div class="rb-scroll">
            ${
                problem &&
                html`<div class="rb-stale" role="status">
                    <span>${problem}</span>
                    <button class="button" onClick=${actions.refresh}>Retry</button>
                </div>`
            }
            ${!loaded && !problem && html`<div class="board-empty"><${Spinner} /> Looking…</div>`}
            ${
                loaded &&
                rows.length === 0 &&
                html`<div class="board-empty">Nothing runs, and nothing is scheduled.</div>`
            }
            ${rows.map(
                ({ id, title, run, schedules, request }) => html`<div key=${id} class="plain-row">
                    <button class="plain-open" onClick=${() => actions.open(id)}>
                        <span>${title}</span>
                        <span class="muted small">
                            ${
                                [
                                    (run?.approvals > 0 || run?.card) && request,
                                    run?.busy && "Working",
                                    ...(run?.tasks.map((task) => task.label) ?? []),
                                    ...schedules.map(
                                        ({ text, held, paused }) =>
                                            `${paused ? "Paused" : held ? "Held" : "Scheduled"}: ${text}`,
                                    ),
                                ]
                                    .filter(Boolean)
                                    .join(" · ") || "Idle"
                            }
                        </span>
                    </button>
                    ${
                        steer &&
                        run?.busy &&
                        (parts[`stop:${id}`]?.() ??
                            html`<button class="button small" onClick=${() => actions.stop(id)}>
                            Stop
                        </button>`)
                    }
                    ${asking?.session === id && parts.Question()}
                </div>`,
            )}
        </div>`;
}

export function RunningBoard() {
    const { board, at, error, reload } = useBoard();
    const phone = useMatches(PHONE);
    const box = useRef(null);
    const question = useQuestion();
    const { sessions: listed, users, me, sheet } = store.state;
    const sessions = useMemo(() => new Map(listed.map((each) => [each.id, each])), [listed]);
    const { byId, rows, schedules } = useMemo(
        () => (board ? read(board, sessions) : NOTHING),
        [board, sessions, users, me],
    );
    // What a question was asked about can end while it is open: always look at the last answer.
    const latest = useRef(byId);

    latest.current = byId;

    // A job that ends while its log is open leaves no button for the sheet to return focus to.
    useEffect(() => {
        if (boardActive() && document.activeElement === document.body) {
            box.current?.focus({ preventScroll: true });
        }
    }, [sheet?.job]);

    const runOf = (id) => latest.current.get(id)?.run;
    const taskOf = (id, taskId) => runOf(id)?.tasks.find((each) => String(each.id) === taskId);
    const scheduleOf = (key) =>
        [...latest.current.values()]
            .flatMap((each) => each.schedules)
            .find((each) => scheduleKey(each) === key);

    const open = (id) => {
        if (Number.isSafeInteger(id) && id > 0) {
            closeBoard();
            navigate(id);
        }
    };

    const post = (path, body, words) =>
        attempt(async () => {
            await api(path, body);
            notify("info", words);
            await reload();

            return true;
        });

    const schedulePath = (schedule) =>
        `c/${schedule.session}/schedules/${encodeURIComponent(schedule.id)}`;

    const actions = {
        close: closeBoard,
        refresh: () => void reload(),
        open,
        /** The call or question that a session waits on, on its card, or the card itself. */
        review(id, event) {
            const { run, ask } = latest.current.get(id) ?? {};

            // A question is handed over only to the person it asks, while the list still has that very one.
            if (
                ask &&
                me &&
                canSteer() &&
                ask.requestedBy === me.id &&
                store.state.sessions.find((session) => session.id === id)?.approval === ask
            ) {
                closeBoard();
                openApproval(ask, event ?? {});
            } else if (run) {
                open(run.approval?.approvalConversationId ?? id);
            }
        },
        card: (id) => open(runOf(id)?.card?.conversationId),
        log(id, taskId) {
            const task = taskOf(id, taskId);

            if (task?.log) {
                openSheet({ type: "background", job: task });
            }
        },
        stop(id) {
            const each = latest.current.get(id);

            if (canSteer() && each?.run?.busy) {
                question.ask(
                    { kind: "run", session: id, task: null, schedule: null },
                    {
                        key: `run:${id}`,
                        title: `Stop “${each.title}”?`,
                        text: "Pi will be notified and won’t retry it.",
                        yes: "Stop",
                        stands: () => runOf(id)?.busy === true,
                        run: () => post(`c/${id}/abort`, {}, `Stopped the run in “${each.title}”.`),
                    },
                );
            }
        },
        stopTask(id, taskId) {
            const task = taskOf(id, taskId);

            if (canSteer() && task && taskFacts(task).stoppable) {
                const route = STOPPABLE[task.kind];

                question.ask(
                    { kind: "task", session: id, task: taskId, schedule: null },
                    {
                        key: `task:${id}:${taskId}`,
                        title: `Stop ${task.subagent ?? `“${task.label}”`}?`,
                        text: "Pi hears that you stopped it.",
                        yes: "Stop",
                        stands: () => taskOf(id, taskId) !== undefined,
                        run: () =>
                            post(
                                `c/${task.conversationId}/${route ? `${route}/${task.id}/stop` : "abort"}`,
                                {},
                                `Stopped ${task.subagent ?? `“${task.label}”`}.`,
                            ),
                    },
                );
            }
        },
        pause(key) {
            const schedule = scheduleOf(key);

            if (canSteer() && schedule) {
                const paused = schedule.paused === undefined;

                void post(
                    `${schedulePath(schedule)}/pause`,
                    { paused },
                    paused ? "Schedule paused." : "Schedule resumed.",
                );
            }
        },
        remove(key) {
            const schedule = scheduleOf(key);

            if (canSteer() && schedule) {
                question.ask(
                    { kind: "schedule", session: schedule.session, task: null, schedule: key },
                    {
                        key: `schedule:${key}`,
                        title: "Delete this schedule?",
                        text: "It will not go out again.",
                        yes: "Delete",
                        stands: () => scheduleOf(key) !== undefined,
                        run() {
                            void post(`${schedulePath(schedule)}/cancel`, {}, "Schedule deleted.");

                            return true;
                        },
                    },
                );
            }
        },
    };
    const tasks = rows.reduce((sum, row) => sum + (row.run?.tasks.length ?? 0), 0);
    const words = error?.replace(/\.$/, "");
    const model = {
        phone,
        active: boardActive(),
        steer: canSteer(),
        loaded: board !== null,
        problem:
            board === null
                ? error && `Running now did not load: ${words}.`
                : words
                  ? `Not updated: ${words}.`
                  : null,
        error: words ?? null,
        answeredAt: board === null ? null : at,
        offset: board === null ? 0 : board.now - at,
        summary: workWords(workCounts(listed)),
        tasks,
        rows,
        schedules,
        asking: question.asking,
    };
    const parts = { Question: question.Place };

    for (const { id, title, run } of rows) {
        if (model.steer && run?.busy) {
            stopPart(
                parts,
                "running",
                id,
                `Stop the run in ${title}`,
                question.asking?.session === id && question.asking.kind === "run",
                actions.stop,
            );
        }
    }

    return html`<${BoardFrame}
        part="running-board"
        look="running-board"
        label="Running now in every session"
        phone=${phone}
        box=${box}
    >
        ${renderView(
            "running",
            () => html`<${PlainRunning} model=${model} actions=${actions} parts=${parts} />`,
            () => ({ model, actions, parts }),
        )}
        ${question.rescue && html`<div class="board-question">${question.rescue}</div>`}
    <//>`;
}
