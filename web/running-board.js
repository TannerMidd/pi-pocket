// The Running now board: everything Pi is doing, and everything it will do, in the conversation's place, as the
// subagents board does. A timeline with one lane per session, the requests that need attention, and a row per
// session with its work and schedules. Phones get one column and a bar for the selected schedule.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { folderColor } from "./avatar.js";
import { stepText } from "./agent-now.js";
import { useBack } from "./back.js";
import { Confirm } from "./model-confirm.js";
import { askBoard, keepBoard, lastRunningBoard, lastRunningBoardAt } from "./running-fetch.js";
import { workCounts, workState, workWords } from "./sessions.js";
import { api, attempt, canSteer, navigate, notify, openSheet, store } from "./store.js";
import { motionLevel } from "./theme.js";
import { openApproval } from "./transcript-approvals.js";
import {
    Collapse,
    formatClock,
    formatWhen,
    html,
    Icon,
    plainText,
    repeatText,
    Slide,
    Spinner,
    splitAttachments,
    usePresence,
    useSlide,
} from "./ui.js";
import { linkedAddress, takeOutcome } from "./agent-messages.js";

/** How often the board asks again while it shows. */
const EVERY_MS = 2000;
/** How long an ask may go unanswered before the board asks again anyway. */
const STALE_MS = 15_000;
/** How many times of a repeat the server lists at most (`UPCOMING` in `src/server/running.ts`). */
const LISTED = 24;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NO_IDS = new Set();

/** The timeline's ranges: how much it shows, the step between its ticks, and how wide an hour is at the least. */
const RANGES = {
    day: { label: "24h", span: DAY, step: 3 * HOUR, hourPx: 22 },
    three: { label: "3d", span: 3 * DAY, step: 6 * HOUR, hourPx: 8 },
    week: { label: "7d", span: 7 * DAY, step: DAY, hourPx: 4.2 },
};

/** How far into the past a run's bar takes the pointer: a run that just began has a bar a pin's width wide. */
const REACH = 24;

/** How much of the timeline is the past: where work started, and what just went out. */
const PAST = 0.14;

const PHONE = matchMedia("(max-width: 699px)");

/** A schedule's id is unique only in its own session: the board, which lists every session's, names one by both. */
const scheduleKey = (schedule) => `${schedule.session}:${schedule.id}`;

/** Close the board: back to the conversation, or the home screen, it took the place of. */
export const closeRunning = () => store.set({ board: false, boardAgents: null });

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

const pad = (n) => String(n).padStart(2, "0");

/**
 * A date formatter, made once for each locale and set of options: making one costs far more than using it, and the
 * board's timeline formats a time for each of its marks.
 */
const formatters = new Map();

/** This browser's time zone. */
const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;

function formatter(locale, options) {
    const key = `${locale ?? ""} ${JSON.stringify(options)}`;
    let format = formatters.get(key);

    if (format === undefined) {
        format = new Intl.DateTimeFormat(locale, options);
        formatters.set(key, format);
    }

    return format;
}

/** "41s", "2m 14s", "1h 05m", "3d 4h". */
function elapsed(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));

    if (s < 60) {
        return `${s}s`;
    }

    const m = Math.floor(s / 60);

    if (m < 60) {
        return `${m}m ${pad(s % 60)}s`;
    }

    const h = Math.floor(m / 60);

    return h < 24 ? `${h}h ${pad(m % 60)}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "45m", "1h 25m", "2d 16h". */
function span(ms) {
    const m = Math.round(Math.abs(ms) / MINUTE);

    if (m < 60) {
        return `${m}m`;
    }

    const h = Math.floor(m / 60);

    if (h < 24) {
        return `${h}h${m % 60 ? ` ${m % 60}m` : ""}`;
    }

    return `${Math.floor(h / 24)}d${h % 24 ? ` ${h % 24}h` : ""}`;
}

const relative = (at, now) => (at >= now ? `in ${span(at - now)}` : `${span(now - at)} ago`);

/** Remaining time for a linked worker's reported step, on the board's clock. */
function stepEta(eta, now) {
    if (eta === undefined) {
        return null;
    }

    const left = Math.round((eta - now) / MINUTE);

    if (left >= 1) {
        return { text: `~${left}m left`, over: false };
    }

    return left <= -2
        ? { text: `+${Math.abs(left)}m over`, over: true }
        : { text: "due now", over: false };
}

function clock(at, zone, now, { day = "auto" } = {}) {
    const time = formatClock(
        formatter("en-GB", {
            timeZone: zone,
            hourCycle: "h23",
            hour: "2-digit",
            minute: "2-digit",
        }).format(at),
    );
    const sameDay =
        formatter("en-CA", { timeZone: zone, dateStyle: "short" }).format(at) ===
        formatter("en-CA", { timeZone: zone, dateStyle: "short" }).format(now);

    if (day === "never" || (day === "auto" && sameDay)) {
        return time;
    }

    const date = formatter(undefined, {
        timeZone: zone,
        ...(at - now < 6 * DAY ? { weekday: "short" } : { day: "numeric", month: "short" }),
    }).format(at);

    return `${date} ${time}`;
}

/** The time zone's short name, when it is not this browser's: "UTC", "CET". */
function zoneName(zone, at) {
    if (zone === HERE) {
        return "";
    }

    return (
        formatter("en-US", { timeZone: zone, timeZoneName: "short" })
            .formatToParts(at)
            .find((part) => part.type === "timeZoneName")?.value ?? zone
    );
}

const dollars = (amount) => (amount >= 100 ? `$${amount.toFixed(0)}` : `$${amount.toFixed(2)}`);

const shortPath = (path) => path?.replace(/^\/home\/[^/]+/, "~").replace(/^\/root/, "~");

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

function useMatches(query) {
    const [matches, setMatches] = useState(query.matches);

    useEffect(() => {
        const change = () => setMatches(query.matches);

        query.addEventListener("change", change);

        return () => query.removeEventListener("change", change);
    }, []);

    return matches;
}

const FENCE_TAGS = /<\/?(?:subagent-report|linked-session-message|background-output)>\n?/g;
const VIA_HEAD = /^\[via ([^\]\n]{1,300})\] /;
const REPORT_HEAD = /(?:^|\n\n)\[subagent (\S+) (answered|failed|stopped|stalled)[^\]\n]*\]\s?/g;
const LINKED_OPEN = "<linked-session-message>\n";

// The board cuts the message at 2000 characters, so a closing tag may be gone.
export function messageGist(message) {
    let rest = splitAttachments(message).at(0).trim();
    let source;

    if (rest.startsWith("[scheduled] ")) {
        source = "Scheduled";
        rest = rest.slice("[scheduled] ".length);
    }

    const via = VIA_HEAD.exec(rest);

    if (via) {
        const linked = linkedAddress(via[1]) !== undefined;
        const open = rest.indexOf(LINKED_OPEN);

        source = linked ? "From a linked session" : `Via ${via[1]}`;
        rest =
            linked && open !== -1
                ? rest.slice(open + LINKED_OPEN.length)
                : rest.slice(via[0].length);
    }

    const heads = [...rest.matchAll(REPORT_HEAD)];

    if (heads.length > 0 && heads[0].index === 0) {
        const reports = heads.map((head, i) => {
            const body = rest.slice(
                head.index + head[0].length,
                heads[i + 1]?.index ?? rest.length,
            );
            const words = plainText(takeOutcome(body.replace(FENCE_TAGS, "")).text).trim();

            return { name: head[1], verb: head[2], words };
        });

        if (reports.length === 1) {
            const [{ name, verb, words }] = reports;

            return {
                source: `${verb === "answered" ? "Report" : capital(verb)} from subagent ${name}`,
                text: words || "No words",
            };
        }

        return {
            source: `Reports from ${reports.length} subagents`,
            text: reports
                .map(({ name, verb, words }) => `${name} (${verb}): ${words.split("\n")[0]}`)
                .join("\n"),
        };
    }

    return { source, text: plainText(rest.replace(FENCE_TAGS, "")).trim() || "No words" };
}

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** The timeline's width when it last showed: 0 until it has been measured once. */
let lastWidth = 0;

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

const waiting = (row) => row.run?.approvals > 0 || Boolean(row.run?.card);

/** The filters count sessions. A session can be active and waiting, or have several schedules. */
const FILTERS = [
    { key: "all", label: "All", keep: () => true },
    { key: "running", label: "Running", keep: (row) => row.work === "working" },
    { key: "scheduled", label: "Scheduled", keep: (row) => row.schedules.length > 0 },
    { key: "approval", label: "Needs approval", keep: waiting },
    { key: "held", label: "Held", keep: (row) => row.schedules.some((each) => each.held) },
    {
        key: "paused",
        label: "Paused",
        keep: (row) => row.schedules.some((each) => each.paused !== undefined),
    },
];

/** Both Activity boards take the keys from their opener and return them on close, not on navigation. */
export function useBoardFocus(box) {
    useLayoutEffect(() => {
        const board = box.current;
        const opener = document.activeElement;
        const from = store.state.conversationId;

        if (store.state.sheet || store.state.launcher) {
            return;
        }

        board.focus({ preventScroll: true });

        return () => {
            if (
                store.state.conversationId === from &&
                board.contains(document.activeElement) &&
                opener instanceof HTMLButtonElement &&
                opener.isConnected
            ) {
                opener.focus({ preventScroll: true });
            }
        };
    }, []);
}

export function RunningBoard() {
    const { board, at: boardAt, error, reload } = useBoard();
    const phone = useMatches(PHONE);
    const [filter, setFilter] = useState("all");
    const [query, setQuery] = useState("");
    const [range, setRange] = useState("day");
    const [selected, setSelected] = useState(null);
    const [row, setRow] = useState(null);
    const [, tick] = useState(0);
    const box = useRef(null);
    const steer = canSteer();
    const { sessions: listed } = store.state;

    useBack(true, closeRunning);
    useBoardFocus(box);

    // A job that ends while its log is open leaves no button for the sheet to return focus to.
    useEffect(() => {
        if (
            !store.state.sheet &&
            !store.state.launcher &&
            document.activeElement === document.body
        ) {
            box.current?.focus({ preventScroll: true });
        }
    }, [store.state.sheet?.job]);

    // Elapsed times and countdowns tick between the board's own updates.
    useEffect(() => {
        const timer = setInterval(() => tick((n) => n + 1), 1000);

        return () => clearInterval(timer);
    }, []);

    // Esc closes the board, unless something over it, or the search, takes it first.
    useEffect(() => {
        const keys = (event) => {
            if (event.defaultPrevented || store.state.sheet || store.state.launcher) {
                return;
            }

            if (event.key === "Escape") {
                event.preventDefault();

                if (selected !== null) {
                    setSelected(null);
                } else {
                    closeRunning();
                }
            }
        };

        addEventListener("keydown", keys);

        return () => removeEventListener("keydown", keys);
    }, [selected]);

    // The server's clock, moved on by how long ago it answered: what the timeline and countdowns count from.
    const offset = useRef(0);
    const measured = useRef(null);

    if (board && measured.current !== board) {
        measured.current = board;
        offset.current = board.now - Date.now();
    }

    const stale = board !== null && (error !== null || Date.now() - boardAt > STALE_MS);
    const now = (stale ? boardAt : Date.now()) + offset.current;
    const staleWords =
        board === null
            ? error && `Running now did not load: ${error.replace(/\.$/, "")}.`
            : stale &&
              `Not updated since ${clock(boardAt, HERE, boardAt, { day: "never" })}` +
                  `${error ? `: ${error.replace(/\.$/, "")}` : ""}. Its times stop there.`;
    const sessions = useMemo(() => new Map(listed.map((each) => [each.id, each])), [listed]);

    const rows = useMemo(() => {
        if (!board) {
            return [];
        }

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

        for (const each of byId.values()) {
            const session = sessions.get(each.id);
            const step = session?.step;
            const call = each.run?.approval;
            const ask = session?.approval;

            each.cwd = session?.cwd;
            each.work = session
                ? workState(session)
                : each.run && (waiting(each) ? "waiting" : "working");

            // The board has only the form title. Use the question if the streamed request still matches.
            each.request = call && call.tool !== "ask" ? "Needs approval" : "Waiting";

            if (
                call?.tool === "ask" &&
                ask?.form &&
                ask.at === call.since &&
                ask.conversationId === call.approvalConversationId
            ) {
                each.request = "Question";
                each.question = ask.reason;

                // The poll has no request ID. Only hand off a single, unambiguous match.
                if (
                    each.run.approvals === 1 &&
                    ask.count === 1 &&
                    ask.tool === call.tool &&
                    ask.subject === call.subject
                ) {
                    each.ask = ask;
                }
            }

            // The list streams; the board polls. Never attach a previous or later run's step.
            if (
                step &&
                session.busy &&
                session.runAt === each.run?.runAt &&
                step.at >= session.runAt
            ) {
                each.step = stepText(step.text);
                each.stepEta = step.eta;
            }
        }

        return [...byId.values()].sort(
            (a, b) =>
                (b.run?.approvals ?? 0) - (a.run?.approvals ?? 0) ||
                Number(Boolean(b.run?.card)) - Number(Boolean(a.run?.card)) ||
                Number(b.run?.busy ?? false) - Number(a.run?.busy ?? false) ||
                Number((b.run?.tasks.length ?? 0) > 0) - Number((a.run?.tasks.length ?? 0) > 0) ||
                (a.schedules.find((each) => each.paused === undefined)?.next ?? Infinity) -
                    (b.schedules.find((each) => each.paused === undefined)?.next ?? Infinity) ||
                a.id - b.id,
        );
    }, [board, sessions]);

    const needle = query.trim().toLowerCase();
    const matches = (each) =>
        needle === "" ||
        [
            each.title,
            each.step,
            each.question,
            each.run?.approval?.subject,
            each.run?.card?.title,
            ...each.schedules.map((s) => s.text),
            ...(each.run?.tasks ?? []).map((t) => `${t.label} ${t.subagent ?? ""}`),
        ]
            .join(" ")
            .toLowerCase()
            .includes(needle);
    const shown = team(
        rows.filter(FILTERS.find((each) => each.key === filter).keep).filter(matches),
    );
    const schedules = board?.schedules ?? [];
    const chosen = schedules.find((each) => scheduleKey(each) === selected) ?? null;
    const [barChosen, barLeaving] = usePresence(phone ? chosen : null, 180);
    // Track every row id seen since the first loaded board. Only ids arriving live on a new
    // unfiltered, visible snapshot animate once; filter/search/visibility changes clear active
    // arrivals immediately so returning rows never replay.
    const seenRows = useRef(null);
    const arrival = useRef(null);

    if (board !== null) {
        if (seenRows.current === null) {
            seenRows.current = new Set(rows.map((each) => each.id));
            arrival.current = { rows, filter, needle, ids: NO_IDS };
        } else if (arrival.current.filter !== filter || arrival.current.needle !== needle) {
            for (const each of rows) {
                seenRows.current.add(each.id);
            }

            arrival.current = { rows, filter, needle, ids: NO_IDS };
        } else if (arrival.current.rows !== rows) {
            let ids = NO_IDS;
            const announce = filter === "all" && needle === "" && !document.hidden;

            for (const each of rows) {
                if (!seenRows.current.has(each.id)) {
                    seenRows.current.add(each.id);

                    if (announce) {
                        if (ids === NO_IDS) {
                            ids = new Set();
                        }

                        ids.add(each.id);
                    }
                }
            }

            arrival.current = { rows, filter, needle, ids };
        }
    }

    useEffect(() => {
        const onVisibility = () => {
            if (document.hidden && arrival.current && arrival.current.ids.size > 0) {
                arrival.current = { ...arrival.current, ids: NO_IDS };
            }
        };

        document.addEventListener("visibilitychange", onVisibility);

        return () => document.removeEventListener("visibilitychange", onVisibility);
    }, []);

    useBack(chosen !== null, () => setSelected(null));
    const colorOf = (id) =>
        folderColor(
            board?.sessions.find((s) => s.id === id)?.cwd ??
                schedules.find((s) => s.session === id && s.sessionCwd)?.sessionCwd ??
                sessions.get(id)?.cwd,
        );

    const open = (id) => {
        closeRunning();
        navigate(id);
    };

    const pick = (schedule) => {
        const next = selected === scheduleKey(schedule) ? null : scheduleKey(schedule);

        setSelected(next);
        setRow(next === null ? null : schedule.session);

        if (next !== null && !phone) {
            // A narrow board stacks the details over the rows, even beside a wide sidebar.
            requestAnimationFrame(() =>
                box.current
                    ?.querySelector(
                        box.current.clientWidth < 1024
                            ? '[data-part="running-schedule"]'
                            : `[data-row="${schedule.session}"]`,
                    )
                    ?.scrollIntoView({
                        block: "nearest",
                        behavior: motionLevel() === "reduced" ? "instant" : "smooth",
                    }),
            );
        }
    };

    const cancel = (schedule) =>
        attempt(async () => {
            await api(
                `c/${schedule.session}/schedules/${encodeURIComponent(schedule.id)}/cancel`,
                {},
            );
            setSelected(null);
            notify("info", "Schedule deleted.");
            await reload();
        });

    const pause = (schedule) =>
        attempt(async () => {
            const paused = schedule.paused === undefined;

            await api(`c/${schedule.session}/schedules/${encodeURIComponent(schedule.id)}/pause`, {
                paused,
            });
            notify("info", paused ? "Schedule paused." : "Schedule resumed.");
            await reload();
        });

    const stopTask = (task) =>
        attempt(async () => {
            if (STOPPABLE[task.kind]) {
                await api(`c/${task.conversationId}/${STOPPABLE[task.kind]}/${task.id}/stop`, {});
            } else {
                await api(`c/${task.conversationId}/abort`, {});
            }

            notify("info", `Stopped ${task.subagent ?? `“${task.label}”`}.`);
            await reload();

            return true;
        });

    const stopRun = (id, title) =>
        attempt(async () => {
            await api(`c/${id}/abort`, {});
            notify("info", `Stopped the run in “${title}”.`);
            await reload();

            return true;
        });

    const work = workWords(workCounts(listed));
    const tasks = rows.reduce((sum, row) => sum + (row.run?.tasks.length ?? 0), 0);
    const visible = new Map(shown.map((each) => [each.id, each]));
    const upcoming = schedules.filter((each) => visible.has(each.session));
    const next = upcoming.find((each) => !each.held && each.paused === undefined);
    const needs = [
        ...(board?.sessions ?? [])
            .filter((each) => visible.has(each.id) && each.approvals > 0)
            .map((each) => {
                const call = each.approval;
                const { request, question, ask } = visible.get(each.id);

                return {
                    key: ask ? `q${each.id}:${ask.at}:${ask.id}` : `a${each.id}`,
                    ask,
                    session: each.id,
                    approvalConversationId: call?.approvalConversationId,
                    title: call?.subagent ? `${call.subagent} · ${each.title}` : each.title,
                    status: request,
                    what: !call
                        ? `${each.approvals} waiting`
                        : call.tool === "ask"
                          ? question || call.subject
                          : `${call.tool}: ${call.subject}`,
                    more: each.approvals - 1,
                };
            }),
        // A card Pi waits on needs a person too: it opens where the card is.
        ...(board?.sessions ?? [])
            .filter((each) => visible.has(each.id) && each.card !== undefined)
            .map((each) => ({
                key: `c${each.id}`,
                session: each.id,
                approvalConversationId: each.card.conversationId,
                title: each.title,
                status: "Waiting",
                what: each.card.title,
            })),
        ...upcoming
            .filter((each) => each.held)
            .map((each) => ({
                key: `h${scheduleKey(each)}`,
                schedule: each,
                session: each.session,
                title: each.sessionTitle,
                status: "Held",
                what: heldWhy(each),
            })),
    ];

    return html`<section
        class=${`board running-board ${phone ? "phone" : ""}`}
        data-part="running-board"
        ref=${box}
        tabindex="-1"
        aria-label="Running now in every session"
    >
        <header class="board-head">
            <div class="board-title">
                <h2>Running now</h2>
                <div class="board-sub">
                    ${
                        board
                            ? html`
                                  ${work || "Nothing at work"}
                                  ${
                                      tasks > 0 &&
                                      html`${" · "}<b>${tasks}</b>${tasks === 1 ? " task" : " tasks"}`
                                  }
                                  ${
                                      schedules.length > 0 &&
                                      html`${" · "}<b>${schedules.length}</b>
                                          ${schedules.length === 1 ? " schedule" : " schedules"}`
                                  }
                              `
                            : error
                              ? "Not loaded"
                              : "Looking"
                    }
                </div>
            </div>
            ${!phone && html`<${Search} query=${query} setQuery=${setQuery} />`}
            <button
                class="icon-button"
                title="Back to the conversation (Esc)"
                aria-label="Close"
                onClick=${closeRunning}
            >
                <${Icon} name="close" />
            </button>
        </header>
        ${
            staleWords &&
            html`<div class="rb-stale" role="status">
                <${Icon} name="clock" size=${15} />
                <span>${staleWords}</span>
                <button class="button" onClick=${() => reload()}>Retry</button>
            </div>`
        }
        ${
            phone &&
            html`<div class="board-search-row">
                <${Search} query=${query} setQuery=${setQuery} />
            </div>`
        }
        <div class=${`rb-scroll ${barChosen && phone ? "with-bar" : ""}`}>
            ${
                board === null
                    ? !error && html`<div class="board-empty"><${Spinner} /> Looking…</div>`
                    : html`
                      ${
                          rows.length > 0 &&
                          html`<div
                              class="board-legend rb-filters"
                              role="group"
                              aria-label="Filter sessions"
                          >
                              ${FILTERS.map((each) => {
                                  const count = rows.filter(each.keep).length;
                                  const active = filter === each.key;

                                  return html`<button
                                      class=${`board-filter ${active ? "on" : ""}`}
                                      data-zero=${count === 0 && !active ? "true" : undefined}
                                      aria-pressed=${active}
                                      onClick=${() => setFilter(active ? "all" : each.key)}
                                  >
                                      ${each.label}
                                      <span class="board-filter-count">${count}</span>
                                  </button>`;
                              })}
                          </div>`
                      }
                      <${Timeline}
                          rows=${shown}
                          range=${range}
                          setRange=${setRange}
                          now=${now}
                          selected=${selected}
                          row=${row}
                          phone=${phone}
                          next=${next}
                          colorOf=${colorOf}
                          onPick=${pick}
                          onRow=${(id) => {
                              setRow(row === id ? null : id);
                              setSelected(null);
                          }}
                      />
                      ${
                          rows.length === 0
                              ? html`<div class="board-empty rb-none board-empty-hero">
                                    <span class="board-empty-mark" aria-hidden="true">
                                        <${Icon} name="pulse" size=${20} />
                                    </span>
                                    <strong>All quiet</strong>
                                    <span>Nothing runs, and nothing is scheduled.</span>
                                </div>`
                              : html`<div class="rb-body">
                                    <aside class="rb-side">
                                        <${Collapse}
                                            open=${!phone && Boolean(chosen)}
                                            ms=${160}
                                            className="rb-detail-collapse"
                                        >
                                            ${() =>
                                                chosen &&
                                                html`<div
                                                    class="rb-panel"
                                                    data-part="running-schedule"
                                                >
                                                    <${Detail}
                                                        schedule=${chosen}
                                                        now=${now}
                                                        steer=${steer}
                                                        color=${colorOf(chosen.session)}
                                                        onClose=${() => setSelected(null)}
                                                        onOpen=${open}
                                                        onCancel=${cancel}
                                                        onPause=${pause}
                                                    />
                                                </div>`}
                                        <//>
                                        <${Needs}
                                            needs=${needs}
                                            colorOf=${colorOf}
                                            onOpen=${open}
                                            onPick=${pick}
                                        />
                                        ${
                                            !phone &&
                                            html`<${NextUp}
                                                schedules=${upcoming}
                                                now=${now}
                                                colorOf=${colorOf}
                                                onPick=${pick}
                                            />`
                                        }
                                    </aside>
                                    <div class="rb-matrix" role="table" aria-label="Sessions">
                                        <div class="rb-thead" role="row">
                                            <div role="columnheader">Session</div>
                                            <div role="columnheader">Status</div>
                                            <div role="columnheader">Now & schedule</div>
                                        </div>
                                        ${
                                            shown.length === 0
                                                ? html`<div class="board-empty rb-none">
                                                      Nothing matches.
                                                  </div>`
                                                : shown.map(
                                                      (each) => html`<${Row}
                                                          key=${each.id}
                                                          row=${each}
                                                          depth=${each.depth}
                                                          team=${each.team}
                                                          fresh=${Boolean(arrival.current?.ids.has(each.id))}
                                                          now=${now}
                                                          steer=${steer}
                                                          phone=${phone}
                                                          color=${colorOf(each.id)}
                                                          lit=${row === each.id}
                                                          selected=${selected}
                                                          onOpen=${open}
                                                          onPick=${pick}
                                                          onStopTask=${stopTask}
                                                          onStopRun=${stopRun}
                                                      />`,
                                                  )
                                        }
                                    </div>
                                </div>`
                      }
                  `
            }
        </div>
        ${
            phone &&
            barChosen &&
            html`<div
                class=${`board-bar rb-bar ${barLeaving ? "leaving" : ""}`}
                data-part="running-schedule"
                data-state=${barLeaving ? "closing" : "open"}
                inert=${barLeaving || undefined}
                aria-hidden=${barLeaving ? "true" : undefined}
            >
                <${Detail}
                    schedule=${barChosen}
                    now=${now}
                    steer=${steer}
                    color=${colorOf(barChosen.session)}
                    onClose=${() => setSelected(null)}
                    onOpen=${open}
                    onCancel=${cancel}
                    onPause=${pause}
                />
            </div>`
        }
    </section>`;
}

function Search({ query, setQuery }) {
    return html`<label class=${`board-search ${query ? "filled" : ""}`}>
        <${Icon} name="search" size=${14} />
        <input
            placeholder="Find a session, task, or schedule"
            value=${query}
            onInput=${(event) => setQuery(event.currentTarget.value)}
            onKeyDown=${(event) => {
                if (event.key === "Escape" && query !== "") {
                    event.preventDefault();
                    setQuery("");
                }
            }}
        />
    </label>`;
}

/**
 * One lane per session: its scheduled messages as pins at their times (a diamond for a repeat, a ring for one that
 * goes out once, amber while held), how long it has been at work as a bar up to now, and a line at now.
 */
function Timeline({
    rows,
    range,
    setRange,
    now,
    selected,
    row,
    phone,
    next,
    colorOf,
    onPick,
    onRow,
}) {
    const scroller = useRef(null);
    const rangeRef = useRef(null);
    // The width it had when last shown: the first draw uses it rather than measuring, which would make the browser lay
    // the whole board out at once, then draw it again. The observer says when it differs, after the browser's layout.
    const [width, setWidth] = useState(lastWidth);
    const [tip, setTip] = useState(null);
    const [expanded, setExpanded] = useState(() => rows.length <= 4 && !!next);
    const [gridMounted, gridLeaving] = usePresence(expanded ? true : null, 200);
    const rangeSlide = useSlide(rangeRef, "button.on", "x", `${range}:${expanded}`);
    const r = RANGES[range];

    useEffect(() => {
        const box = scroller.current;

        if (!box) {
            return;
        }

        const watch = new ResizeObserver(([entry]) => {
            const nextWidth = Math.round(entry.contentRect.width);

            if (nextWidth > 0) {
                lastWidth = nextWidth;
                setWidth(lastWidth);
            }
        });

        watch.observe(box);

        return () => watch.disconnect();
    }, [Boolean(gridMounted)]);

    const full = Math.max(width, Math.round((r.span / HOUR) * r.hourPx * (phone ? 1.6 : 1)));
    const t0 = now - r.span * PAST;
    const t1 = t0 + r.span;
    const x = (t) => ((t - t0) / r.span) * full;

    // Scrolled so that now shows, a little in from the left, when the range changes or the board opens.
    useLayoutEffect(() => {
        const box = scroller.current;

        if (box && width > 0 && expanded) {
            box.scrollLeft = Math.max(0, x(now) - width * PAST);
        }
    }, [range, width > 0, expanded]);

    const ticks = [];

    for (let t = Math.ceil(t0 / r.step) * r.step; t < t1; t += r.step) {
        const local = new Date(t);
        const midnight = local.getHours() === 0 && local.getMinutes() === 0;

        if (!midnight && Math.abs(x(t) - x(now)) < 46) {
            continue;
        }

        ticks.push({
            at: t,
            day: midnight,
            label:
                midnight || range === "week"
                    ? formatter(undefined, {
                          weekday: "short",
                          ...(range === "week" ? { day: "numeric" } : {}),
                      }).format(local)
                    : clock(t, HERE, t, { day: "never" }),
        });
    }

    const lanes = (gridMounted ? rows : []).map((each) => {
        const marks = [];
        const run = each.run;

        if (run && run.tasks.length > 0) {
            const prompt = run.prompt;
            // A busy session's run began with its last message: that time outlasts a server restart, which the tasks'
            // own first-seen times do not.
            const start = Math.min(
                ...run.tasks.map((task) => task.since ?? now),
                run.busy && prompt?.at ? prompt.at : now,
            );
            const from = Math.max(0, x(start));

            const show = (event) => {
                const box = event.currentTarget.getBoundingClientRect();
                const gist = prompt ? messageGist(prompt.text) : undefined;
                const by = prompt?.from ?? gist?.source;
                const who = by ? `${by} · ` : "";
                const sent = prompt?.at ? `sent ${relative(prompt.at, now)} · ` : "";

                setTip({
                    text: gist?.text ?? "No message found",
                    when: `${who}${sent}at work for ${elapsed(now - start)}`,
                    x: Math.min(
                        box.right - 20,
                        Math.max(box.left, (event.clientX ?? box.left) - 20),
                    ),
                    y: box.bottom,
                    long: true,
                });
            };

            // The bar is thin; a lane-tall area over it takes the pointer, and a tap on a phone, where nothing hovers.
            marks.push(html`<button
                key="run"
                class="rb-runhit"
                style=${`left:${Math.max(0, from - REACH)}px;width:${x(now) - Math.max(0, from - REACH)}px;--bar-from:${from - Math.max(0, from - REACH)}px`}
                aria-label=${`At work for ${elapsed(now - start)}${prompt ? `. Last message: ${messageGist(prompt.text).text}` : ""}`}
                onPointerEnter=${(event) => event.pointerType === "mouse" && show(event)}
                onPointerLeave=${(event) => event.pointerType === "mouse" && setTip(null)}
                onClick=${(event) => (tip?.long ? setTip(null) : show(event))}
            >
                <span
                    class=${`rb-runbar ${run.tasks.some((task) => task.status === "running") ? "busy" : ""} ${run.approvals > 0 || run.card ? "waiting" : ""}`}
                ></span>
            </button>`);
        }

        // A label for a lane's first pin, where there is room for it before the next.
        const all = each.schedules
            .flatMap((schedule) => schedule.upcoming.filter((t) => t <= t1).map(x))
            .sort((a, b) => a - b);

        // A label starts 12px after its pin, at about 6.5px a character, padded.
        const room = (at, text) => {
            const end = 12 + text.length * 6.5 + 6 + 10;

            return all.every((other) => other <= at || other - at > end);
        };

        let labelled = phone;

        for (const schedule of each.schedules) {
            // The server lists a repeat's next `LISTED` times at most: past the last one, a dashed line says it goes on.
            const last = schedule.upcoming[schedule.upcoming.length - 1];

            if (schedule.every && schedule.upcoming.length >= LISTED && last < t1) {
                marks.push(html`<span
                    key=${`${schedule.id}-tail`}
                    class=${`rb-pin-tail ${schedule.held ? "held" : ""}`}
                    style=${`left:${x(last)}px;width:${Math.max(0, full - x(last))}px`}
                    title=${`Goes on ${repeatText(schedule) ?? ""}`}
                ></span>`);
            }

            schedule.upcoming
                .filter((t) => t <= t1)
                .forEach((t, i) => {
                    const left = x(t);
                    const label = `${clock(t, schedule.zone, now)}${zoneName(schedule.zone, t) ? ` ${zoneName(schedule.zone, t)}` : ""}`;

                    marks.push(html`<button
                        key=${`${schedule.id}-${t}`}
                        class=${`rb-pin ${schedule.every ? "repeat" : ""} ${i > 0 ? "later" : ""} ${schedule.held ? "held" : ""} ${selected === scheduleKey(schedule) ? "on" : ""}`}
                        style=${`left:${left}px`}
                        aria-label=${`${schedule.text}, ${label}`}
                        tabIndex=${i > 0 ? -1 : 0}
                        onClick=${() => onPick(schedule)}
                        onPointerEnter=${(event) => {
                            const box = event.currentTarget.getBoundingClientRect();

                            setTip({
                                text: schedule.text,
                                when: `${label} · ${relative(t, now)}${schedule.held ? " · held" : ""}`,
                                x: box.left,
                                y: box.bottom,
                            });
                        }}
                        onPointerLeave=${() => setTip(null)}
                    ></button>`);

                    const text = clock(t, HERE, now);

                    if (
                        !labelled &&
                        left < full - 60 &&
                        Math.abs(left - x(now)) > 24 &&
                        room(left, text)
                    ) {
                        marks.push(html`<span
                            key=${`${schedule.id}-label`}
                            class="rb-pin-label"
                            style=${`left:${left}px`}
                        >
                            ${text}
                        </span>`);
                        labelled = true;
                    }
                });
        }

        return { id: each.id, title: each.title, marks };
    });

    const legend = html`<span class="rb-legend" aria-hidden="true">
        <span><i class="rb-pin once"></i>once</span>
        <span><i class="rb-pin repeat"></i>repeats</span>
        <span><i class="rb-pin held"></i>held</span>
        <span><i class="rb-runbar busy"></i>at work</span>
        <span><i class="rb-runbar waiting"></i>waits for you</span>
    </span>`;

    return html`<section
        class=${`rb-timeline ${expanded ? "" : "folded"}`}
        hidden=${rows.length === 0}
        data-part="running-timeline"
        aria-label="Schedule timeline"
    >
        <div class="rb-tl-head">
            <button
                class="rb-disclosure"
                aria-expanded=${expanded}
                onClick=${() => {
                    setExpanded(!expanded);
                    setTip(null);
                }}
            >
                <${Icon} name="chevron" size=${14} />
                <span>${next ? "Coming up" : "Timeline"}</span>
                <span class="rb-tl-next" title=${next?.text}>
                    ${next ? `${relative(next.next, now)} · ${next.text}` : "No upcoming runs"}
                </span>
            </button>
            ${!phone && expanded && legend}
            ${
                expanded &&
                html`<div
                    class="segmented rb-range has-slide"
                    role="group"
                    aria-label="Range"
                    ref=${rangeRef}
                >
                    <${Slide} box=${rangeSlide} axis="x" />
                    ${Object.entries(RANGES).map(
                        ([key, each]) => html`<button
                            class=${range === key ? "on" : ""}
                            aria-pressed=${range === key}
                            onClick=${() => setRange(key)}
                        >
                            ${each.label}
                        </button>`,
                    )}
                </div>`
            }
        </div>
        ${
            gridMounted &&
            html`<div
                class=${`inline-collapse ${gridLeaving ? "leaving" : ""}`}
                inert=${gridLeaving || undefined}
                aria-hidden=${gridLeaving ? "true" : undefined}
            >
                <div class="inline-collapse-clip">
                    <div class="rb-tl-grid">
                        <div class="rb-tl-labels">
                            <div class="rb-axis"></div>
                            ${lanes.map(
                                (lane) => html`<button
                                    key=${lane.id}
                                    class=${`rb-lane-label ${row === lane.id ? "on" : ""}`}
                                    title=${lane.title}
                                    onClick=${() => onRow(lane.id)}
                                >
                                    <span class="folder-mark" style=${`--folder:${colorOf(lane.id)}`}></span>
                                    <span class="rb-ellipsis">${lane.title}</span>
                                </button>`,
                            )}
                        </div>
                        <div class="rb-tl-scroll" ref=${scroller} onScroll=${() => setTip(null)}>
                            <div class="rb-tl-track" style=${`width:${full}px`}>
                                <div class="rb-axis">
                                    ${ticks.map(
                                        (each) => html`<span
                                            key=${each.at}
                                            class=${`rb-tick ${each.day ? "day" : ""}`}
                                            style=${`left:${x(each.at)}px`}
                                        >
                                            ${each.label}
                                        </span>`,
                                    )}
                                </div>
                                ${ticks.map(
                                    (each) => html`<span
                                        key=${`g${each.at}`}
                                        class=${`rb-gridline ${each.day ? "day" : ""}`}
                                        style=${`left:${x(each.at)}px`}
                                    ></span>`,
                                )}
                                <div class="rb-past" style=${`width:${x(now)}px`}></div>
                                ${lanes.map(
                                    (lane) => html`<div
                                        key=${lane.id}
                                        class=${`rb-lane ${row === lane.id ? "on" : ""}`}
                                    >
                                        ${phone && html`<span class="rb-lane-name">${lane.title}</span>`}
                                        ${lane.marks}
                                    </div>`,
                                )}
                                <div class="rb-now" style=${`left:${x(now)}px`}>
                                    <span>
                                        ${clock(now, HERE, now, { day: "never" })}
                                    </span>
                                </div>
                                ${
                                    lanes.length === 0 &&
                                    html`<div class="rb-tl-empty">Nothing to show here.</div>`
                                }
                            </div>
                        </div>
                    </div>
                    ${phone && legend}
                </div>
            </div>`
        }
        ${
            tip &&
            html`<div
                class=${`rb-tip ${tip.long ? "long" : ""}`}
                role="tooltip"
                style=${`left:${Math.min(innerWidth - (tip.long ? 370 : 270), Math.max(8, tip.x - 20))}px;top:${tip.y + 8}px`}
            >
                <b>${tip.text}</b>${tip.when}
            </div>`
        }
    </section>`;
}

/** How many of a session's tasks a phone's card shows before "more". */
const FOLDED = 5;

/**
 * A lead's workers under it, in the order the board gave, when the lead is on the board too: each a level deeper, and the
 * lead counting those it shows. A team stands where its first member would, so an idle lead comes up with its workers.
 */
function team(rows) {
    const byId = new Map(rows.map((each) => [each.id, each]));
    const shown = new Set(byId.keys());
    const kids = new Map();

    for (const each of rows) {
        const lead = each.run?.lead;

        if (lead !== undefined && lead !== each.id && shown.has(lead)) {
            kids.set(lead, [...(kids.get(lead) ?? []), each]);
        }
    }

    const placed = new Set();
    const out = [];

    const place = (each, depth) => {
        if (placed.has(each.id)) {
            return;
        }

        placed.add(each.id);
        out.push({ ...each, depth, team: kids.get(each.id)?.length ?? 0 });

        for (const kid of kids.get(each.id) ?? []) {
            place(kid, depth + 1);
        }
    };

    // The lead at the top of each row's team: it is placed with all of its own.
    const top = (each) => {
        const seen = new Set();
        let at = each;

        while (at.run?.lead !== undefined && shown.has(at.run.lead) && !seen.has(at.id)) {
            seen.add(at.id);
            at = byId.get(at.run.lead);
        }

        return at;
    };

    for (const each of rows) {
        place(top(each), 0);
    }

    // A loop of leads, which the list should never hold, still shows every row.
    for (const each of rows) {
        place(each, 0);
    }

    return out;
}

function Row({
    row,
    depth = 0,
    team = 0,
    fresh = false,
    now,
    steer,
    phone,
    color,
    lit,
    selected,
    onOpen,
    onPick,
    onStopTask,
    onStopRun,
}) {
    const run = row.run;
    const [unfolded, setUnfolded] = useState(false);
    const [confirm, setConfirm] = useState(null);
    const tasks = run?.tasks ?? [];
    const shownTasks =
        phone && !unfolded && tasks.length > FOLDED + 1 ? tasks.slice(0, FOLDED) : tasks;
    const held = row.schedules.some((each) => each.held);
    // Its folder from its run, or, idle, from its schedules or the session list.
    const cwd = run?.cwd ?? row.schedules.find((each) => each.sessionCwd)?.sessionCwd ?? row.cwd;
    const requests = (run?.approvals ?? 0) + (run?.card ? 1 : 0);
    const stalled = tasks.some((task) => task.stalled);
    const working = tasks.some((task) => task.status === "running");
    const scheduled = row.schedules.some((each) => each.paused === undefined);
    const eta = row.step ? stepEta(row.stepEta, now) : null;
    const confirmActive =
        confirm !== null &&
        (confirm.key === "run"
            ? Boolean(run?.busy)
            : tasks.some((task) => task.id === confirm.key));
    const keptConfirm = useRef(confirm);

    if (confirmActive) {
        keptConfirm.current = confirm;
    }

    const shownConfirm = confirmActive ? confirm : keptConfirm.current;

    return html`<div
        class=${`rb-row ${lit ? "on" : ""} ${depth > 0 ? "rb-kid" : ""} ${fresh ? "rb-row-enter" : ""}`}
        role="row"
        data-row=${row.id}
        style=${depth > 0 ? `--rb-depth:${Math.min(depth, 3)}` : undefined}
    >
        <div class="rb-who" role="cell">
            <button class="rb-who-title" onClick=${() => onOpen(row.id)} title=${row.title}>
                <span class="folder-mark" style=${`--folder:${color}`}></span>
                <span class="rb-ellipsis">${row.title}</span>
                ${cwd && html`<span class="rb-who-path" title=${cwd}>${shortPath(cwd)}</span>`}
            </button>
            ${
                team > 0 &&
                html`<span class="rb-lead" title="Linked sessions started by this session">
                    <${Icon} name="fork" size=${11} />
                    <span>leads ${team}</span>
                </span>`
            }
        </div>
        <div class="rb-who-meta" role="cell">
            ${
                requests > 0 &&
                html`<span class="rb-wait">
                    ${requests > 1 ? `${requests} waiting` : row.request}
                </span>`
            }
            ${held && html`<span class="rb-wait">Held</span>`}
            ${stalled && html`<span class="rb-wait">Stalled</span>`}
            ${
                run &&
                requests === 0 &&
                !stalled &&
                html`<span>${working ? "Working" : "Pending"}</span>`
            }
            ${
                run?.busy &&
                run.runAt !== undefined &&
                html`<span class="rb-duration">Run ${elapsed(now - run.runAt)}</span>`
            }
            ${
                !run &&
                !held &&
                html`<span>
                    ${
                        row.work === "working" && team > 0
                            ? "Workers working"
                            : row.work === "waiting"
                              ? "Waiting"
                              : scheduled
                                ? "Scheduled"
                                : row.schedules.length
                                  ? "Paused"
                                  : "Idle"
                    }
                </span>`
            }
            ${
                steer &&
                run?.busy &&
                html`<button
                    class="rb-stop"
                    title="Stop the run"
                    aria-label=${`Stop the run in ${row.title}`}
                    aria-expanded=${confirm?.key === "run"}
                    onClick=${() =>
                        setConfirm(
                            confirm?.key === "run"
                                ? null
                                : {
                                      key: "run",
                                      title: `Stop “${row.title}”?`,
                                      text: "Pi will be notified and won’t retry it.",
                                      stop: () => onStopRun(row.id, row.title),
                                  },
                        )}
                >
                    <${Icon} name="stop" size=${14} />
                    <span>Stop</span>
                </button>`
            }
        </div>
        <div class="rb-cell" role="cell">
            ${
                row.step &&
                html`<div class="rb-step" title=${row.step}>
                    <span class="rb-step-badge" aria-hidden="true">Step</span>
                    <span class="rb-step-text">${row.step}</span>
                    ${
                        eta &&
                        html`<span class=${`rb-step-eta ${eta.over ? "over" : ""}`}>
                            ${eta.text}
                        </span>`
                    }
                </div>`
            }
            ${
                run && run.tasks.length > 0
                    ? html`${shownTasks.map((task) => {
                          const label = task.label;
                          const stoppable =
                              steer &&
                              (STOPPABLE[task.kind] !== undefined ||
                                  (task.subagent !== undefined &&
                                      (task.kind === "pi.generation" || task.kind === "pi.tool")));

                          return html`<div class="rb-task" key=${task.id} title=${label}>
                              ${
                                  task.status === "running"
                                      ? html`<${Spinner} hidden=${true} />`
                                      : html`<span class="rb-dot" aria-hidden="true">·</span>`
                              }
                              ${
                                  task.log
                                      ? html`<button
                                            class="rb-task-label rb-log"
                                            onClick=${() =>
                                                openSheet({ type: "background", job: task })}
                                        >
                                            View log: ${task.log}
                                        </button>`
                                      : html`<span class="rb-task-label">
                                            ${
                                                task.subagent &&
                                                html`<button
                                                    class="rb-agent"
                                                    title=${`Open ${task.subagent}`}
                                                    onClick=${() => onOpen(task.conversationId)}
                                                >
                                                    ${task.subagent}
                                                </button>${" "}`
                                            }${label}
                                        </span>`
                              }
                              ${task.heavy && html`<span class="rb-heavy">heavy</span>`}
                              <span
                                  class=${`rb-status ${task.stalled ? "warn" : ""} ${task.status === "queued" ? "in-queue" : task.status}`}
                                  title=${
                                      task.stalled
                                          ? `No progress since ${formatWhen(task.stalled)}`
                                          : undefined
                                  }
                              >
                                  ${task.stalled ? "stalled" : task.status}
                              </span>
                              <span class="rb-elapsed">
                                  ${task.since ? elapsed(now - task.since) : ""}
                              </span>
                              ${
                                  stoppable
                                      ? html`<button
                                            class="rb-x"
                                            title="Stop"
                                            aria-label=${`Stop ${task.subagent ?? task.label}`}
                                            aria-expanded=${confirm?.key === task.id}
                                            onClick=${() =>
                                                setConfirm(
                                                    confirm?.key === task.id
                                                        ? null
                                                        : {
                                                              key: task.id,
                                                              title: task.subagent
                                                                  ? `Stop ${task.subagent}?`
                                                                  : `Stop “${task.label}”?`,
                                                              text: "Pi hears that you stopped it.",
                                                              stop: () => onStopTask(task),
                                                          },
                                                )}
                                        >
                                            <${Icon} name="stop" size=${16} />
                                        </button>`
                                      : html`<span class="rb-x-space"></span>`
                              }
                          </div>
                          ${
                              task.status === "queued" &&
                              html`<div class="rb-task-note" key=${`${task.id}-note`}>
                                  ${
                                      task.waitsFor?.title
                                          ? `Waiting on “${task.waitsFor.title}”.`
                                          : "Waiting on another heavy job."
                                  }
                              </div>`
                          }`;
                      })}
                      ${
                          shownTasks.length < tasks.length &&
                          html`<button class="rb-more" onClick=${() => setUnfolded(true)}>
                              +${tasks.length - shownTasks.length} more
                          </button>`
                      }
                      ${
                          (run.model || run.spent > 0) &&
                          html`<div class="rb-foot">
                              ${run.model && html`<span>${run.model}</span>`}
                              ${run.spent > 0 && html`<span>${dollars(run.spent)} spent</span>`}
                          </div>`
                      }`
                    : null
            }
            ${
                row.schedules.length > 0
                    ? row.schedules.map(
                          (schedule) => html`<button
                              key=${schedule.id}
                              class=${`rb-sched ${schedule.held ? "held" : ""} ${schedule.paused !== undefined ? "paused" : ""} ${selected === scheduleKey(schedule) ? "on" : ""}`}
                              onClick=${() => onPick(schedule)}
                          >
                              <span class="rb-sched-text">${schedule.text}</span>
                              <span class="rb-sched-time" title=${schedule.zone}>
                                  ${
                                      schedule.paused !== undefined
                                          ? "Paused"
                                          : schedule.held
                                            ? "Held"
                                            : `${clock(schedule.next, schedule.zone, now)}${zoneName(schedule.zone, schedule.next) ? ` ${zoneName(schedule.zone, schedule.next)}` : ""}`
                                  }
                              </span>
                              <span class="rb-sched-rule rb-ellipsis">
                                  ${schedule.repeat ? `↻ ${repeatText(schedule)}` : "once"}
                              </span>
                              <span class="rb-sched-rel">
                                  ${
                                      schedule.paused === undefined
                                          ? `${relative(schedule.next, now)}${schedule.every ? ` · ${schedule.runs}×` : ""}${schedule.skipped > 0 ? ` · skipped ${schedule.skipped}×` : ""}`
                                          : ""
                                  }
                              </span>
                          </button>`,
                      )
                    : null
            }
        </div>
        ${
            shownConfirm &&
            html`<div class="rb-confirm" key=${shownConfirm.key}>
                <${Confirm}
                    open=${confirmActive}
                    title=${shownConfirm.title}
                    text=${shownConfirm.text}
                    yes="Stop"
                    onYes=${async () => (await shownConfirm.stop()) && setConfirm(null)}
                    onNo=${() => setConfirm(null)}
                />
            </div>`
        }
    </div>`;
}

function Detail({ schedule, now, steer, color, onClose, onOpen, onCancel, onPause }) {
    const [confirming, setConfirming] = useState(false);
    const zone = zoneName(schedule.zone, schedule.next);
    const key = scheduleKey(schedule);

    useEffect(() => setConfirming(false), [schedule.session, schedule.id]);

    return html`<div class="rb-detail" key=${key}>
        <div class="rb-detail-head">
            <span class="folder-mark" style=${`--folder:${color}`}></span>
            <button class="rb-detail-title rb-ellipsis" onClick=${() => onOpen(schedule.session)}>
                ${schedule.sessionTitle}
            </button>
            <button class="icon-button" aria-label="Close details" onClick=${onClose}>
                <${Icon} name="close" size=${16} />
            </button>
        </div>
        ${
            schedule.paused !== undefined &&
            html`<div class="rb-held rb-paused">
                ${`Paused at ${clock(schedule.paused, schedule.zone, now, { day: "always" })}.`}
            </div>`
        }
        ${
            schedule.held &&
            html`<div class="rb-held">
                Held: ${heldWhy(schedule)}. Cancels at run time unless resolved.
            </div>`
        }
        <div class="rb-detail-body">
            <pre class="rb-message">${schedule.text}</pre>
            <dl class="rb-facts">
                <dt>${schedule.repeat ? "Repeats" : "Goes out"}</dt>
                <dd>${schedule.repeat ? repeatText(schedule) : "once"}</dd>
                <dt>Next</dt>
                <dd>
                    ${
                        schedule.paused !== undefined
                            ? "paused"
                            : html`${clock(schedule.next, schedule.zone, now, { day: "always" })}
                                  ${zone && ` ${zone}`}
                                  ${" · "}
                                  ${relative(schedule.next, now)}`
                    }
                </dd>
                <dt>Zone</dt>
                <dd>${schedule.zone}</dd>
                <dt>Set by</dt>
                <dd>${setBy(schedule)}</dd>
                <dt>Set up</dt>
                <dd>${relative(schedule.createdAt, now)}</dd>
                ${
                    schedule.every &&
                    html`<dt>Went out</dt>
                        <dd>${schedule.runs} ${schedule.runs === 1 ? "time" : "times"}</dd>`
                }
                <dt>Id</dt>
                <dd class="mono">${schedule.id}</dd>
            </dl>
            ${
                schedule.upcoming.length > 1 &&
                html`<div class="rb-sub">Coming up</div>
                    <div class="rb-upcoming">
                        ${schedule.upcoming.slice(0, 5).map(
                            (t) =>
                                html`<span key=${t}>
                                        ${clock(t, schedule.zone, now, { day: "always" })}
                                        ${zone && ` ${zone}`}
                                    </span>`,
                        )}
                    </div>`
            }
        </div>
        <div class="rb-actions">
            ${
                !(steer && confirming) &&
                html`<button class="button" onClick=${() => onOpen(schedule.session)}>
                    Open session
                </button>
                ${
                    steer &&
                    html`<button class="button" onClick=${() => onPause(schedule)}>
                            ${schedule.paused === undefined ? "Pause" : "Resume"}
                        </button>
                        <button class="button danger" onClick=${() => setConfirming(true)}>
                            Delete
                        </button>`
                }`
            }
            <${Confirm}
                open=${steer && confirming}
                title="Delete this schedule?"
                text="It will not go out again."
                yes="Delete"
                onYes=${() => {
                    setConfirming(false);
                    onCancel(schedule);
                }}
                onNo=${() => setConfirming(false)}
            />
        </div>
    </div>`;
}

const NEEDS_SHOWN = 6;

function Needs({ needs, colorOf, onOpen, onPick }) {
    const [all, setAll] = useState(false);

    if (needs.length === 0) {
        return null;
    }

    // One more row costs the room of the button.
    const shown = all || needs.length <= NEEDS_SHOWN + 1 ? needs : needs.slice(0, NEEDS_SHOWN);

    const count = needs.reduce((sum, each) => sum + 1 + (each.more ?? 0), 0);

    const open = (each, event) => {
        if (each.schedule) {
            onPick(each.schedule);

            return;
        }

        const { me, sessions } = store.state;
        const { ask } = each;

        if (
            ask &&
            me &&
            canSteer() &&
            ask.requestedBy === me.id &&
            sessions.find((session) => session.id === each.session)?.approval === ask
        ) {
            closeRunning();
            openApproval(ask, event);
        } else {
            onOpen(each.approvalConversationId ?? each.session);
        }
    };

    return html`<div class="rb-panel board-needs" data-part="running-needs">
        <div class="label">
            Needs attention <span class="board-needs-count">${count}</span>
        </div>
        ${shown.map(
            (each) => html`<button
                key=${each.key}
                class="board-need waiting"
                onClick=${(event) => open(each, event)}
            >
                <span class="folder-mark" style=${`--folder:${colorOf(each.session)}`}></span>
                <span class="board-need-main">
                    <span class="board-need-head">
                        <b>${each.title}</b>
                        <span class="board-need-what">
                            ${each.status}${each.more > 0 ? ` +${each.more} more` : ""}
                        </span>
                    </span>
                    <span class="board-need-session">${each.what}</span>
                </span>
            </button>`,
        )}
        ${
            needs.length > NEEDS_SHOWN + 1 &&
            html`<button class="board-live-more rb-needs-more" onClick=${() => setAll(!all)}>
                ${all ? "Show fewer" : `Show ${needs.length - shown.length} more`}
            </button>`
        }
    </div>`;
}

/** The next runs of all schedules, by moment: their times are this browser's, so the list reads in order. */
function NextUp({ schedules, now, colorOf, onPick }) {
    const times = schedules
        .filter((each) => !each.held)
        .flatMap((each) => each.upcoming.slice(0, 4).map((at) => ({ at, schedule: each })))
        .sort((a, b) => a.at - b.at)
        .slice(0, 6)
        .map((each) => ({ ...each, label: clock(each.at, HERE, now) }));

    if (times.length === 0) {
        return null;
    }

    const longest = Math.max(...times.map(({ label }) => label.length));

    return html`<div
        class="rb-panel"
        data-part="running-next"
        style=${`--next-time: ${longest}ch`}
    >
        <div class="label">Next up</div>
        ${times.map(
            ({ at, schedule, label }) => html`<button
                key=${`${scheduleKey(schedule)}-${at}`}
                class="rb-next"
                onClick=${() => onPick(schedule)}
            >
                <span class="rb-next-time">${label}</span>
                <span class="folder-mark" style=${`--folder:${colorOf(schedule.session)}`}></span>
                <span class="rb-ellipsis grow">${schedule.text}</span>
                <span class="rb-next-rel">${relative(at, now)}</span>
            </button>`,
        )}
    </div>`;
}
