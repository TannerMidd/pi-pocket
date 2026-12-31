// The work bar, above the message box: what this session's linked sessions (its workers) and its subagents do now, in
// one bar. Folded, one line: a dot for each that runs or needs a person, the counts with what waits for a person first,
// what waits first (else the newest step, else what the newest at work does), and how long the oldest has gone.
// Unfolded, one list by state: wait for you, work, queued, failed; each row with its time, a worker's step and minutes
// left, what it does now, what waits there, and a Stop. Finished work is one line at the end, with Show and Clear.
// The app has the facts, asks before a stop, and draws a call that waits and its answer.
import { ago, clockTime } from "./words.js";

/** How many active rows the unfolded bar shows before offering a Show all toggle. */
const ROW_CAP = 10;
/** How many finished rows Show lists, the newest first. */
const FINISHED_SHOWN = 5;

const formatSpend = (amount) => `$${amount.toFixed(2)}`;

const plural = (count, one, more = `${one}s`) => `${count} ${count === 1 ? one : more}`;

/** "4m", "2h 5m". */
function brief(minutes) {
    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const LIVE = new Set(["waiting", "working", "queued"]);
/** A state's class: `queued` is taken by queued messages (`style.css`). */
const look = (state) => (state === "queued" ? "in-queue" : state);
/** The order of the states, in the dots, the counts, and the rows: what needs a person first. */
const RANK = { waiting: 0, working: 1, queued: 2, failed: 3, stopped: 4, done: 5 };
const MARKS = { waiting: "!", failed: "×", stopped: "■", done: "✓" };
const COUNTS = {
    waiting: (n, steer = true) =>
        steer ? (n === 1 ? "1 waits for you" : `${n} wait for you`) : `${n} waiting`,
    working: (n) => (n === 1 ? "1 works" : `${n} work`),
    queued: (n) => `${n} queued`,
    jobs: (n) => (n === 1 ? "1 runs a job" : `${n} run jobs`),
    failed: (n) => `${n} failed`,
    stopped: (n) => `${n} stopped`,
    done: (n) => `${n} done`,
};

/** The minutes left of a step, as the row draws it: overdue steps show "+Xm over" once past 2 minutes. */
function leftOf(step) {
    if (step.eta === null) {
        return undefined;
    }

    const left = Math.round((step.eta - Date.now()) / 60_000);

    if (left >= 1) {
        return `~${left} min left`;
    }

    return left <= -2 ? `+${Math.abs(left)}m over` : "due now";
}

export function createWork(pocket) {
    const { formatDuration, html, Icon, Spinner, useEffect, useRef, useState } = pocket;

    /** How long since then, short. */
    function spent(at) {
        const minutes = Math.floor((Date.now() - at) / 60_000);

        return minutes < 1 ? formatDuration(Date.now() - at) : brief(minutes);
    }

    /** Leaf ticking elapsed time: ticks every 1s under a minute, every 15s once past a minute, without re-rendering parents. */
    function Elapsed({ since: at, prefix = "" }) {
        const [, tick] = useState(0);

        useEffect(() => {
            if (at === null) {
                return;
            }

            let timer;

            const schedule = () => {
                const elapsed = Date.now() - at;
                const delay = elapsed < 60_000 ? 1000 : 15_000;

                timer = setTimeout(() => {
                    tick((n) => n + 1);
                    schedule();
                }, delay);
            };

            schedule();

            return () => clearTimeout(timer);
        }, [at]);

        return `${prefix}${spent(at)}`;
    }

    /** Leaf ticking step ETA: refreshes every 15s without re-rendering the bar or sibling rows. */
    function StepEta({ step }) {
        const [, tick] = useState(0);

        useEffect(() => {
            if (step.eta === null) {
                return;
            }

            const timer = setInterval(() => tick((n) => n + 1), 15_000);

            return () => clearInterval(timer);
        }, [step.eta]);

        const label = leftOf(step);

        return label ? html`<span class="team-eta">${label}</span>` : null;
    }

    /** Why a worker stopped, in words: who, and the lead's reason or the limit. */
    function stopWords({ stoppedBy, stoppedWho, stoppedNote }) {
        const note = stoppedNote ? `: ${stoppedNote}` : "";

        switch (stoppedBy) {
            case "person":
                return `Stopped by ${stoppedWho ?? "a person"}${note}.`;
            case "lead":
                return `Stopped by its lead${note}.`;
            case "spend":
                return `Stopped: spend limit${note}.`;
            case "interrupt":
                return `Interrupted by ${stoppedWho ?? "a person"}${note}.`;
            case "access":
                return `Stopped: ${stoppedWho ?? "the person it worked for"} lost access.`;
            case "deadline":
                return `Stopped: no progress${note}.`;
            default:
                return "Stopped.";
        }
    }

    /** What a row's head says of its time and state (leaf ticking for live states). */
    function WhenOf({ item }) {
        const { state, started, waitsSince } = item;

        if (state === "working") {
            return started === null
                ? "works"
                : html`<${Elapsed} since=${started} prefix="works " />`;
        }

        if (state === "waiting") {
            return waitsSince === null
                ? "waits"
                : html`<${Elapsed} since=${waitsSince} prefix="waits " />`;
        }

        if (state === "queued") {
            return "queued";
        }

        if (state === "stopped" && item.stoppedAt !== null) {
            return `stopped ${clockTime(item.stoppedAt)}`;
        }

        return `${state} ${item.endedAt === null ? "" : ago(item.endedAt)}`.trim();
    }

    function ItemRow({ item, model, actions, parts }) {
        const { key, kind, state, step } = item;
        const { steer } = model;
        const stoppable = steer && item.stoppable;
        const asking = model.asking?.key === key ? model.asking : null;
        const tags = [
            item.messages > 0 && plural(item.messages, "message waits", "messages wait"),
            item.jobs > 0 && plural(item.jobs, "job runs", "jobs run"),
            item.heavyJobs > 0 &&
                state !== "queued" &&
                plural(item.heavyJobs, "heavy job queued", "heavy jobs queued"),
            item.spend >= 0.01 && formatSpend(item.spend),
        ].filter(Boolean);
        const [Call, Answer] = [parts[`call:${key}`], parts[`answer:${key}`]];

        return html`<div class=${`agent-row team-row ${look(state)}`} data-peek=${item.id}>
            <div class="team-line">
                <button
                    class="agent-open"
                    aria-label=${`Open ${item.title}: ${state}`}
                    onClick=${() => actions.open(key)}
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
                            ${item.model && html`<span class="agent-model">${item.model}</span>`}
                            <span class="agent-when"><${WhenOf} item=${item} /></span>
                        </span>
                        ${
                            step &&
                            html`<span class="team-step">
                                <span class="team-step-text">${step.text}</span>
                                <${StepEta} step=${step} />
                            </span>`
                        }
                        ${state === "working" && html`<span class="agent-now"> ${item.now} </span>`}
                        ${
                            state === "waiting" &&
                            (item.call
                                ? html`<${Call} />`
                                : html`<span class="team-ask">
                                      <code>
                                          <${Icon}
                                              name=${item.card ? "artifact" : "shield"}
                                              size=${11}
                                          />${item.waits ?? "needs approval"}
                                      </code>
                                  </span>`)
                        }
                        ${
                            state === "queued" &&
                            html`<span class="agent-now">
                                ${plural(item.heavyJobs || 1, "heavy job")} queued
                            </span>`
                        }
                        ${
                            state === "failed" &&
                            html`<span class="agent-error"> ${item.error ?? "It failed."} </span>`
                        }
                        ${
                            state === "stopped" &&
                            item.stoppedBy !== null &&
                            html`<span class="team-why">${stopWords(item)}</span>`
                        }
                        ${item.asked && html`<span class="agent-asked">${item.asked}</span>`}
                        ${
                            (tags.length > 0 || item.branch) &&
                            html`<span class="team-tags">
                                ${tags.map(
                                    (tag) => html`<span class="team-tag" key=${tag}>${tag}</span>`,
                                )}
                                ${
                                    item.branch &&
                                    html`<span class="team-tag mono" title="Its git worktree">
                                        <${Icon} name="fork" size=${10} />${item.branch}
                                    </span>`
                                }
                            </span>`
                        }
                    </span>
                </button>
                ${
                    stoppable &&
                    (parts[`stop:${key}`]
                        ? html`<${parts[`stop:${key}`]} />`
                        : html`<button
                              class="agent-stop"
                              aria-label=${`Stop ${item.busy ? "" : "the jobs of "}${item.title}`}
                              aria-expanded=${asking !== null && !asking.closing}
                              onClick=${() => actions.stop(key)}
                          >
                              <${Icon} name="stop" size=${13} />
                              <span>Stop</span>
                          </button>`)
                }
            </div>
            ${state === "waiting" && steer && item.call && html`<${Answer} />`}
            ${
                state === "waiting" &&
                !item.call &&
                html`<div class="team-acts">
                    ${
                        item.card
                            ? html`<button
                                  class="button small primary"
                                  onClick=${() => actions.card(key)}
                              >
                                  Open card
                              </button>`
                            : html`<button
                                  class="button small primary"
                                  onClick=${() => actions.open(key)}
                              >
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
                        disabled=${item.dismissing}
                        onClick=${() => actions.dismiss(key)}
                    >
                        Dismiss
                    </button>
                </div>`
            }
            ${asking && html`<${parts.Question} />`}
        </div>`;
    }

    const STOPPED_BY = {
        lead: " · stopped by its lead",
        deadline: " · no progress",
        spend: " · spend limit",
        access: " · lost access",
    };

    /** A finished one, in a line: its mark, its name, and when it ended. */
    function FinishedRow({ item, actions }) {
        const who =
            item.stoppedBy === "person" && item.stoppedWho
                ? ` · stopped by ${item.stoppedWho}`
                : (STOPPED_BY[item.stoppedBy] ?? "");

        return html`<button
            class=${`team-fin-row ${item.state}`}
            data-peek=${item.id}
            onClick=${() => actions.open(item.key)}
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

    /** The line for finished work: how much, Show for the newest, and Clear for this browser. */
    function Finished({ items, actions }) {
        const [shown, setShown] = useState(false);
        const list = useRef(null);
        const count = (state) => items.filter((item) => item.state === state).length;
        const words = ["done", "stopped", "failed"]
            .filter((state) => count(state) > 0)
            .map((state) => COUNTS[state](count(state)))
            .join(" · ");
        const newestFirst = [...items].sort((a, b) => b.changed - a.changed);
        const rest = items.length - FINISHED_SHOWN;

        useEffect(() => {
            if (shown) {
                list.current?.scrollIntoView({ block: "nearest" });
            }
        }, [shown]);

        return html`<div class="team-finished" data-part="work-finished">
            <div class="team-finished-line">
                <span class="team-finished-words"><b>Finished:</b> ${words}</span>
                <button class="team-link" aria-expanded=${shown} onClick=${() => setShown(!shown)}>
                    ${shown ? "Hide" : "Show"}
                </button>
                <button
                    class="team-link"
                    title="Put finished work away (this browser)"
                    onClick=${actions.clear}
                >
                    Clear
                </button>
            </div>
            ${
                shown &&
                html`<div class="team-fin-list" ref=${list}>
                    ${newestFirst
                        .slice(0, FINISHED_SHOWN)
                        .map(
                            (item) =>
                                html`<${FinishedRow}
                                    key=${item.key}
                                    item=${item}
                                    actions=${actions}
                                />`,
                        )}
                    ${
                        rest > 0 &&
                        html`<div class="team-fin-more">
                            <span>${rest} more</span>
                            ${
                                items.some((item) => item.kind === "subagent") &&
                                html`<button class="team-link" onClick=${actions.board}>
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
    function Held({ why, owner, onRaise }) {
        return html`<div class="agents-held" role="status">
            <span>Reports wait: ${why}.</span>
            ${
                owner
                    ? html`<button class="link" onClick=${onRaise}>Raise it</button>`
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
        spend,
        open,
        onToggle,
    }) {
        const [, tick] = useState(0);

        useEffect(() => {
            if (!hasOldest) {
                return;
            }

            const timer = setInterval(() => tick((n) => n + 1), 15_000);

            return () => clearInterval(timer);
        }, [hasOldest, oldest]);

        const time = hasOldest ? spent(oldest) : undefined;
        const label = `Work: ${summary || "reports wait"}${time ? `, at work ${time}` : ""}${namedWords && !open ? `. ${namedWords}` : ""}`;

        return html`<button
            class="agents-summary"
            aria-label=${label}
            aria-expanded=${open}
            onClick=${onToggle}
        >
            <span class="agents-dots" aria-hidden="true">
                ${rows
                    .slice(0, 6)
                    .map(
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
            ${spend >= 0.01 && html`<span class="team-spend">${formatSpend(spend)}</span>`}
            ${hasOldest && html`<span class="team-time"><${Elapsed} since=${oldest} /></span>`}
            <span class="agents-chevron"><${Icon} name="chevron" size=${14} /></span>
        </button>`;
    }

    /** The bar's inside. What runs, waits for a person or failed is a row; the rest is finished. */
    function Work({ model, actions, parts }) {
        const { open, steer, held, spend } = model;
        const [showAll, setShowAll] = useState(false);
        // Newest first in each state: at work by when it started, the rest by when they changed (an idle worker has no run).
        const when = (item) =>
            LIVE.has(item.state) ? (item.started ?? item.changed) : item.changed;
        const rows = model.items
            .filter((item) => item.listed)
            .sort((a, b) => RANK[a.state] - RANK[b.state] || when(b) - when(a));
        const finished = model.items.filter((item) => !item.listed);
        // A worker that ended while its jobs run counts as running a job: its row keeps its own state.
        const kindOf = (row) =>
            !LIVE.has(row.state) && row.state !== "failed" && row.runsJobs ? "jobs" : row.state;
        const count = (kind) => rows.filter((row) => kindOf(row) === kind).length;
        const summary = ["waiting", "working", "queued", "jobs", "failed"]
            .filter((kind) => count(kind) > 0)
            .map((kind) => COUNTS[kind](count(kind), steer))
            .join(" · ");
        const waiting = count("waiting") > 0;
        const working = rows.filter((row) => row.state === "working");
        const newestFirst = [...working].sort((a, b) => (b.started ?? 0) - (a.started ?? 0));
        // What the folded line names: what waits first, else the newest step, else the newest at work.
        const stepped = working
            .filter((row) => row.step !== null)
            .sort((a, b) => b.step.at - a.step.at);
        const named = rows.find((row) => row.state === "waiting") ?? stepped[0] ?? newestFirst[0];
        const oldest = Math.min(...working.map((row) => row.started).filter((at) => at !== null));
        const hasOldest = Number.isFinite(oldest);
        const WorkRow = pocket.usePoint(point);
        const visibleRows = showAll || rows.length <= ROW_CAP ? rows : rows.slice(0, ROW_CAP);

        const namedWords =
            named &&
            `${named.title}: ${
                named.state === "waiting"
                    ? named.kind === "session"
                        ? named.waits
                        : `needs approval${named.waits ? ` · ${named.waits.split(" ")[0]}` : ""}`
                    : (named.step?.text ?? named.now)
            }`;

        return html`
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
                    spend=${spend}
                    open=${open}
                    onToggle=${actions.toggle}
                />
            </div>
            ${held && html`<${Held} why=${held} owner=${model.owner} onRaise=${actions.raise} />`}
            ${
                open &&
                (rows.length > 0 || finished.length > 0) &&
                html`<div class="agents-list">
                    ${visibleRows.map((row) => html`<${WorkRow} key=${row.key} item=${row} model=${model} actions=${actions} parts=${parts} />`)}
                    ${
                        rows.length > ROW_CAP &&
                        html`<div class="team-fin-more">
                            <button class="team-link" onClick=${() => setShowAll(!showAll)}>
                                ${showAll ? `Show fewer` : `Show all ${rows.length} rows`}
                            </button>
                        </div>`
                    }
                    ${finished.length > 0 && html`<${Finished} items=${finished} actions=${actions} />`}
                </div>`
            }
        `;
    }

    const point = pocket.definePoint("work-row", {
        mode: "slot",
        title: "Work bar: a worker or subagent",
        default: ItemRow,
    }).id;

    return Work;
}
