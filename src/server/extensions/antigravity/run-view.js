// Antigravity's run viewer (owner only): a run drawn the way agy draws itself, a "virtual agy TUI". It asks the
// `runs/:session/:id/steps` route for the steps changed since the revision it holds, once a second while the run works,
// and draws the agent's text, thinking, tool calls with their arguments and results, the plan, tokens, and the agy-report.

/** How many of a long run's last steps the first look shows; the rest wait behind a line that loads them. */
const TAIL = 300;
/** How often the viewer looks again while the run works, and how much of the raw log it shows. */
const EVERY_MS = 1000;
const RAW_CHARS = 20_000;
/** How near the end the screen counts as following it, in pixels. */
const AT_END = 32;

const TOOL_NAMES = {
    read_file: "ReadFile",
    run_command: "Shell",
    edit_file: "Edit",
    write_file: "WriteFile",
    manage_task: "Task",
    schedule: "Schedule",
    search_web: "WebSearch",
    invoke_subagent: "Subagent",
    update_steps: "Plan",
    send_message: "Message",
    define_subagent: "DefineSubagent",
    manage_subagents: "Subagents",
    run_workflow: "Workflow",
};

const isLive = (run) => run?.status === "running" || run?.status === "starting";

/** Seconds, as agy writes them: `0.4s`, `18s`, `4m12s`. */
function secs(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return "";
    }

    if (value >= 60) {
        const minutes = Math.floor(value / 60);

        return `${minutes}m${String(Math.round(value % 60)).padStart(2, "0")}s`;
    }

    return value < 10 ? `${value.toFixed(1)}s` : `${Math.round(value)}s`;
}

/** A token count, short: `540`, `48.2k`, `1.2M`. */
function tokens(value) {
    const count = Number(value) || 0;

    if (count >= 1_000_000) {
        return `${(count / 1_000_000).toFixed(1)}M`;
    }

    if (count >= 1_000) {
        return `${(count / 1_000).toFixed(1)}k`;
    }

    return String(count);
}

/** How long, in words: `3m 12s`, `1h 04m`. */
function took(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;

    if (hours > 0) {
        return `${hours}h ${String(minutes).padStart(2, "0")}m`;
    }

    return minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}

const thousands = (value) => (Number(value) || 0).toLocaleString("en-US");

function usageTotal(usage) {
    if (!usage) {
        return 0;
    }

    if (typeof usage.total === "number" && usage.total > 0) {
        return usage.total;
    }

    return (
        (Number(usage.input) || 0) +
        (Number(usage.output) || 0) +
        (Number(usage.thinking) || 0) +
        (Number(usage.cacheRead) || 0)
    );
}

/** A model of a run from the route's first answer, or the one before with the steps that changed merged in. */
export function mergeRun(before, data) {
    const steps = data.fresh || before === null ? new Map() : new Map(before.steps);
    const firstSeq = data.fresh
        ? Math.min(...data.steps.map((step) => step.seq), Infinity)
        : before.firstSeq;

    for (const step of data.steps) {
        // A step behind the fold of a long run's start changed (its end): it stays behind the fold.
        if (!data.fresh && before.earlier && step.seq < firstSeq) {
            continue;
        }

        steps.set(step.key, step);
    }

    return {
        steps,
        order: [...steps.values()].sort((a, b) => a.seq - b.seq),
        firstSeq,
        earlier: data.fresh ? data.earlier : before.earlier,
        brief: data.fresh ? data.brief : before.brief,
        gone: data.gone ?? 0,
        meta: data.meta,
        run: data.run,
        steer: data.steer,
        steers: data.steers ?? before?.steers ?? [],
        more: data.more === true,
    };
}

/**
 * A plan item's status as the viewer draws it: agy's `update_steps` says `done`, `in_progress`, `pending`, `skipped`, or
 * `failed`. `completed` and `complete` count as `done`, and `cancelled` as `skipped`.
 */
export function planStatus(status) {
    const said = String(status ?? "").toLowerCase();

    if (said === "done" || said === "completed" || said === "complete") {
        return "done";
    }

    if (said === "cancelled" || said === "canceled") {
        return "skipped";
    }

    if (said === "error") {
        return "failed";
    }

    return said === "" ? "pending" : said;
}

/**
 * The revision the next look asks from. While the server reads a long log in parts (`more`), the folded view asks for
 * its last steps again (0), so the steps after the first part come folded too, not all at once.
 */
export function nextSince(data, full) {
    return data.more && !full ? 0 : data.rev;
}

/** What state the run is in, for the status line: a word and its tone. */
function runState(model) {
    const { run, meta } = model;
    const result = meta?.result;

    if (isLive(run)) {
        const active = model.order.some(
            (step) => step.state === "ACTIVE" && step.kind !== "user" && step.kind !== "system",
        );

        return active ? { word: "running", tone: "warn" } : { word: "thinking", tone: "spark" };
    }

    if (result?.finishedReason || result?.status === "ERROR") {
        return { word: "ended early", tone: "err" };
    }

    if (result?.status === "SUCCESS") {
        return { word: "done", tone: "ok" };
    }

    if (run?.status === "stopped") {
        return { word: "stopped", tone: "warn" };
    }

    return { word: run?.outcome ?? "ended", tone: "err" };
}

export function createRunView(pocket) {
    const { html, useEffect, useMemo, useRef, useState } = pocket;

    const Mark = ({ state }) =>
        state === "ACTIVE"
            ? html`<span class="agt-mk agt-y agt-spin" role="img" aria-label="running"></span>`
            : state === "ERROR"
              ? html`<span class="agt-mk agt-r" role="img" aria-label="error">✗</span>`
              : state === "STOPPED"
                ? html`<span class="agt-mk agt-y" role="img" aria-label="stopped">■</span>`
                : html`<span class="agt-mk agt-g" role="img" aria-label="done">✓</span>`;

    /** A whole-line button that opens and closes a block, and the block's indented body. */
    function Block({ step, open, onToggle, name, detail, right, children, after }) {
        return html`<div
            class=${`agt-blk ${open ? "open" : ""}`}
            data-step=${step.key}
            data-kind=${step.kind}
            data-state=${step.state}
        >
            <button
                class="agt-hdr"
                type="button"
                aria-expanded=${open ? "true" : "false"}
                onClick=${() => onToggle(step.key, !open)}
            >
                <span class="agt-tw" aria-hidden="true">${open ? "▾" : "▸"}</span>
                <${Mark} state=${step.state} />
                <span class="agt-nm">${name}</span>
                <span class="agt-ar">${detail}</span>
                <span class="agt-rt">${right}</span>
            </button>
            ${after} ${open && html`<div class="agt-body">${children}</div>`}
        </div>`;
    }

    function Args({ args }) {
        const entries = Object.entries(args ?? {});

        if (entries.length === 0) {
            return null;
        }

        return html`<div class="agt-args">
            ${entries.map(
                ([key, value]) =>
                    html`<p class="agt-ln agt-pre agt-dim">
                        ${[
                            html`<span class="agt-akey">${key}:</span>`,
                            " ",
                            typeof value === "string" ? value : JSON.stringify(value),
                        ]}
                    </p>`,
            )}
        </div>`;
    }

    function Diff({ diff, onLoad }) {
        if (diff === undefined) {
            return html`<button class="agt-more" type="button" onClick=${onLoad}>
                ± show the git diff of this file
            </button>`;
        }

        if (diff.loading) {
            return html`<p class="agt-ln agt-dim">Reading the git diff…</p>`;
        }

        if (diff.error) {
            return html`<p class="agt-ln agt-r">${diff.error}</p>`;
        }

        const words = {
            clean: "No changes against HEAD.",
            missing: "The file is not there now.",
            "no-git": "Not a git repository.",
        };
        // git's own header lines (diff, index, ---, +++) say what the block's line says already.
        const all = diff.data.diff.split("\n");
        const first = all.findIndex((line) => line.startsWith("@@"));
        const lines = (first < 0 ? all : all.slice(first)).filter(
            (line, at, list) => line !== "" || at < list.length - 1,
        );
        const shown = lines.slice(0, 400);

        return html`<div class="agt-diff" data-diff=${diff.data.state}>
            ${
                words[diff.data.state]
                    ? html`<p class="agt-ln agt-dim">${words[diff.data.state]}</p>`
                    : html`<div class="agt-diff-lines">
                          ${shown.map((line) => {
                              const tone =
                                  line.startsWith("+") && !line.startsWith("+++")
                                      ? "a"
                                      : line.startsWith("-") && !line.startsWith("---")
                                        ? "d"
                                        : line.startsWith("@@")
                                          ? "h"
                                          : "";

                              return html`<div class=${`agt-dl ${tone}`}>${line || " "}</div>`;
                          })}
                      </div>`
            }
            ${
                (lines.length > shown.length || diff.data.clipped) &&
                html`<p class="agt-ln agt-dim">
                    ${"… diff truncated; open the file for the rest."}
                </p>`
            }
            <p class="agt-ln agt-dim agt-note">
                ${[
                    `Current git ${diff.data.state === "untracked" ? "untracked file" : "working tree vs HEAD"} (may include other edits). `,
                    html`<button class="agt-link" type="button" onClick=${onLoad}>
                        Read it again
                    </button>`,
                ]}
            </p>
        </div>`;
    }

    function ToolStep({ step, open, onToggle, live, firstSeen, now, diff, onDiff }) {
        const name = TOOL_NAMES[step.name] ?? step.name ?? "tool";
        const active = step.state === "ACTIVE";
        const running = active
            ? Math.max(0, (now - (firstSeen ?? now)) / 1000)
            : (step.seconds ?? undefined);
        const edit = step.name === "edit_file" || step.name === "write_file";
        const counts =
            edit && diff?.data && (diff.data.added || diff.data.removed)
                ? html`<span class="agt-g">+${diff.data.added}</span>${" "}<span class="agt-r"
                          >-${diff.data.removed}</span
                      >${" "}`
                : null;
        const right = active
            ? html`<span class="agt-y">${secs(running)}</span>`
            : html`${counts}${secs(running)}`;
        const command = typeof step.args?.CommandLine === "string" ? step.args.CommandLine : null;
        // The path is the block's line already: the other arguments (a read's lines) show.
        const args = Object.fromEntries(
            Object.entries(step.args ?? {}).filter(([, value]) => value !== step.path),
        );
        const after =
            step.error && !open
                ? html`<p class="agt-ln agt-r agt-under">⎿ ${step.error}</p>`
                : null;

        return html`<${Block}
            step=${step}
            open=${open}
            onToggle=${onToggle}
            name=${name}
            detail=${step.detail ?? ""}
            right=${right}
            after=${after}
        >
            ${
                command
                    ? html`<p class="agt-ln"><span class="agt-g">$</span>${" "}${command}</p>`
                    : html`<${Args} args=${args} />`
            }
            ${
                active &&
                live &&
                html`<p class="agt-ln agt-y">
                    ${[
                        html`<span class="agt-spin"></span>`,
                        ` Running… ${secs(running)} `,
                        html`<span class="agt-dim">(output arrives when it ends)</span>`,
                    ]}
                </p>`
            }
            ${step.output && html`<pre class="agt-out">${step.output}</pre>`}
            ${
                step.exit !== undefined &&
                html`<p class=${`agt-ln ${step.exit === 0 ? "agt-g" : "agt-r"}`}>
                    ${`exit ${step.exit}`}
                </p>`
            }
            ${step.error && html`<p class="agt-ln agt-pre agt-r">${`✗ ${step.error}`}</p>`}
            ${edit && step.path && html`<${Diff} diff=${diff} onLoad=${() => onDiff(step.path)} />`}
        <//>`;
    }

    function PlanStep({ step, open, onToggle }) {
        const plan = step.plan ?? [];
        const done = plan.filter((item) => planStatus(item.status) === "done").length;
        const glyph = {
            done: html`<span class="agt-g">✓</span>`,
            in_progress: html`<span class="agt-y">◼</span>`,
            skipped: html`<span class="agt-dim">⊘</span>`,
            failed: html`<span class="agt-r">✗</span>`,
        };
        const tone = {
            done: "agt-dim",
            in_progress: "agt-br",
            skipped: "agt-dim agt-strike",
            failed: "agt-r",
        };

        return html`<${Block}
            step=${step}
            open=${open}
            onToggle=${onToggle}
            name="Plan"
            detail=${`${done}/${plan.length} done`}
            right="plan"
        >
            ${plan.map((item) => {
                const status = planStatus(item.status);

                return html`<p class="agt-ln agt-plan" data-status=${status}>
                    ${[
                        glyph[status] ?? html`<span class="agt-dim">◻</span>`,
                        " ",
                        html`<span class=${tone[status] ?? ""}>${item.title}</span>`,
                    ]}
                </p>`;
            })}
        <//>`;
    }

    function SubagentStep({ step, open, onToggle }) {
        return html`<${Block}
            step=${step}
            open=${open}
            onToggle=${onToggle}
            name="Subagent"
            detail=${step.detail ?? ""}
            right=${secs(step.seconds)}
        >
            ${(step.agents ?? []).map(
                (agent) =>
                    html`<div class="agt-sub">
                        <p class="agt-ln agt-br">
                            ${[agent.type, agent.role].filter(Boolean).join(" · ")}
                        </p>
                        ${agent.prompt && html`<pre class="agt-out">${agent.prompt}</pre>`}
                    </div>`,
            )}
        <//>`;
    }

    function TextStep({ step }) {
        const thought =
            step.state !== "ACTIVE" && (step.thinking ?? 0) > 0
                ? html`<p class="agt-ln agt-thought">
                      ${[
                          `✻ Thought for ${secs(step.seconds)} `,
                          html`<span class="agt-dim">· ${thousands(step.thinking)} tok</span>`,
                      ]}
                  </p>`
                : null;

        return html`<div class="agt-say-wrap" data-step=${step.key} data-kind="text">
            ${thought}
            ${
                step.text &&
                html`<div class="agt-say">
                    <span class="agt-dia" aria-hidden="true">✦</span>
                    <span class="agt-txt">
                        ${step.text}${step.state === "ACTIVE" && html`<span class="agt-cursor"></span>`}
                    </span>
                </div>`
            }
            ${
                step.hasReport &&
                html`<p class="agt-ln agt-dim agt-under">${"⎿ agy-report below"}</p>`
            }
        </div>`;
    }

    function Brief({ text }) {
        const [open, setOpen] = useState(false);
        const lines = text.split("\n").length;
        const long = lines > 2 || text.length > 180;

        return html`<div class="agt-user" data-part="agy-brief">
            <span class="agt-pr">></span>
            <div>
                <div class=${`agt-txt ${long && !open ? "agt-clip" : ""}`}>${text}</div>
                ${
                    long &&
                    html`<button
                        class="agt-more"
                        type="button"
                        aria-expanded=${open ? "true" : "false"}
                        onClick=${() => setOpen(!open)}
                    >
                        ${open ? "[- collapse]" : "[+ expand task]"}
                    </button>`
                }
            </div>
        </div>`;
    }

    function Report({ meta, run }) {
        const report = meta.report;
        const result = meta.result ?? {};
        const usage = result.usage ?? meta.usage;
        const turns = result.turns;
        const list = (value) => (Array.isArray(value) ? value : []);
        const say = (value) =>
            typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
        const status = say(report?.status) || result.status || run.outcome;
        const bad = ["failed", "blocked"].includes(status) || result.status === "ERROR";
        const files = list(report?.files_changed);
        const checks = list(report?.verification);
        const decisions = list(report?.decisions_needed);
        const launches = list(report?.launch_requests);
        const assumptions = list(report?.assumptions_challenged);
        const minutes = report?.cost?.wall_minutes ?? (result.seconds ? result.seconds / 60 : null);

        return html`<div class=${`agt-box ${bad ? "err" : ""}`} data-part="agy-report">
            <div class="agt-legend">agy-report · ${status}</div>
            ${report?.summary && html`<p class="agt-ln agt-br">${say(report.summary)}</p>`}
            ${
                files.length > 0 &&
                html`<h4>files_changed</h4>
                    ${files.map(
                        (file) =>
                            html`<div class="agt-kv">
                                <span class="agt-c">•</span>
                                <span>
                                    <span class="agt-c">${say(file?.path ?? file)}</span>
                                    ${file?.change && html`<br /><span class="agt-dim">${say(file.change)}</span>`}
                                </span>
                            </div>`,
                    )}`
            }
            ${
                checks.length > 0 &&
                html`<h4>verification</h4>
                    ${checks.map((check) => {
                        const ok = check?.exit_code === 0 || check?.exit_code == null;

                        return html`<div class="agt-kv">
                            <span class=${ok ? "agt-g" : "agt-r"}>${ok ? "✓" : "✗"}</span>
                            <span>
                                ${[
                                    html`<span class="agt-br">${say(check?.claim)}</span>`,
                                    " ",
                                    html`<span class="agt-m">${say(check?.level)}</span>`,
                                ]}
                                ${
                                    check?.command && [
                                        html`<br />`,
                                        html`<span class="agt-dim">$ ${say(check.command)}</span>`,
                                        " ",
                                        html`<span class=${ok ? "agt-g" : "agt-r"}>
                                            ${`exit ${say(check.exit_code)}`}
                                        </span>`,
                                    ]
                                }
                                ${check?.observed && html`<br /><span class="agt-dim">${say(check.observed)}</span>`}
                            </span>
                        </div>`;
                    })}`
            }
            ${
                decisions.length > 0 &&
                html`<h4>decisions_needed</h4>
                    ${decisions.map(
                        (item) =>
                            html`<div class="agt-kv">
                                <span class="agt-y">?</span>
                                <span class="agt-br">${say(item?.question ?? item)}</span>
                            </div>`,
                    )}`
            }
            ${
                launches.length > 0 &&
                html`<h4>launch_requests</h4>
                    ${launches.map(
                        (item) =>
                            html`<div class="agt-kv">
                                <span class="agt-b">▶</span>
                                <span>
                                    <span class="agt-br">${say(item?.name)}</span>
                                    <br /><span class="agt-dim">$ ${say(item?.command)}</span>
                                </span>
                            </div>`,
                    )}`
            }
            ${
                assumptions.length > 0 &&
                html`<h4>assumptions_challenged</h4>
                    ${assumptions.map(
                        (item) =>
                            html`<div class="agt-kv">
                                <span class="agt-o">!</span>
                                <span>${say(item)}</span>
                            </div>`,
                    )}`
            }
            ${
                report?.next_check?.what &&
                html`<h4>next_check</h4>
                    <p class="agt-ln">
                        ${`${say(report.next_check.what)}${report.next_check.when ? ` · ${say(report.next_check.when)}` : ""}`}
                    </p>`
            }
            ${meta.reportError && html`<p class="agt-ln agt-pre agt-r">${meta.reportError}</p>`}
            ${
                !report &&
                !meta.reportError &&
                html`<p class="agt-ln agt-dim">${"No agy-report from this agent."}</p>`
            }
            <h4>run usage (tokens)</h4>
            <p class="agt-ln" data-part="agy-usage">
                ${[
                    html`<span class="agt-br">${thousands(usage.input)}</span>`,
                    " in · ",
                    html`<span class="agt-br">${thousands(usage.output)}</span>`,
                    " out · ",
                    html`<span class="agt-m">${thousands(usage.thinking)}</span>`,
                    " thinking · ",
                    html`<span class="agt-dim">${tokens(usage.cacheRead)} cache</span>`,
                    turns ? ` · ${turns} ${turns === 1 ? "turn" : "turns"}` : "",
                    minutes ? ` · ${Number(minutes).toFixed(1)} min` : "",
                ]}
            </p>
            ${
                turns > 1 &&
                usageTotal(meta.usage) > 0 &&
                usageTotal(meta.usage) !== usageTotal(usage) &&
                html`<p class="agt-ln agt-dim">
                    ${`Counted over the conversation's ${turns} turns. This run: ${tokens(usageTotal(meta.usage))} tok.`}
                </p>`
            }
        </div>`;
    }

    /** How a run that has no report ended: early, stopped, or with agy's own exit. */
    function Ended({ meta, run, onRaw }) {
        const result = meta.result;
        const stopped = run.status === "stopped" && !result;
        const legend = stopped
            ? "■ stopped"
            : result?.finishedReason
              ? `✗ ended early · ${result.finishedReason}`
              : result?.status === "ERROR"
                ? "✗ ended with an error"
                : `✗ ${run.outcome}`;

        return html`<div
            class=${`agt-box ${stopped ? "warn" : "err"}`}
            role="alert"
            data-part="agy-ended"
        >
            <div class="agt-legend">${legend}</div>
            ${result?.error && html`<p class="agt-ln agt-pre agt-br">${result.error}</p>`}
            ${
                stopped &&
                html`<p class="agt-ln agt-br">
                    ${`The run was stopped after ${took((run.endedAt ?? Date.now()) - run.startedAt)}.`}
                </p>`
            }
            <p class="agt-ln agt-dim">
                ${"Turn did not finish; work may be incomplete. Ask Pi to resume."}
            </p>
            <div class="agt-keys agt-inbox">
                <button class="agt-key" type="button" onClick=${onRaw}>Raw log</button>
            </div>
        </div>`;
    }

    /** A steering message of the run, from the owner here or from Pi: queued, or delivered to it. */
    function SteerLine({ steer }) {
        const who = steer.from === "owner" ? "you" : "Pi";
        const where = steer.delivered ? "delivered" : "queued for the next model call";

        return html`<div
            class="agt-user"
            data-part="agy-steer"
            data-delivered=${steer.delivered ? "true" : "false"}
        >
            <span class="agt-pr">></span>
            <div class="agt-txt">
                ${[
                    html`<span class="agt-b">${`[steer · ${who} · ${where}]`}</span>`,
                    " ",
                    steer.message,
                ]}
            </div>
        </div>`;
    }

    /** The default for whether a block shows its body: a running tool, and the newest plan. */
    function defaultOpen(step, newest) {
        if (step.state === "ACTIVE" && step.kind === "tool") {
            return true;
        }

        return step.key === newest.plan;
    }

    function RunView({ session, id, focus, sessionRunCount = 0, onShowAll }) {
        const [model, setModel] = useState(null);
        const [error, setError] = useState("");
        const [opened, setOpened] = useState({});
        const [expandAll, setExpandAll] = useState(false);
        const [raw, setRaw] = useState(false);
        const [rawText, setRawText] = useState(null);
        const [now, setNow] = useState(Date.now());
        const [full, setFull] = useState(false);
        const [follow, setFollow] = useState(true);
        const [unseen, setUnseen] = useState(0);
        const [diffs, setDiffs] = useState({});
        const [steerText, setSteerText] = useState("");
        const [sending, setSending] = useState(false);
        // Steering messages sent from here that the next look has not brought back yet.
        const [pending, setPending] = useState([]);
        const [arming, setArming] = useState(false);
        const armTimer = useRef(null);
        const screen = useRef(null);
        const input = useRef(null);
        const firstSeen = useRef(new Map());
        const placed = useRef(false);
        const focused = useRef(false);
        const base = `runs/${encodeURIComponent(String(session))}/${encodeURIComponent(id)}`;

        useEffect(
            () => () => {
                if (armTimer.current !== null) {
                    clearTimeout(armTimer.current);
                    armTimer.current = null;
                }
            },
            [],
        );

        // The run's steps: what changed since the last look, once a second while it works, and once more as it ends.
        useEffect(() => {
            let alive = true;
            let timer;
            let gen = "";
            let rev = 0;

            const look = async () => {
                if (!alive) {
                    return;
                }

                if (document.hidden) {
                    timer = setTimeout(look, EVERY_MS);

                    return;
                }

                try {
                    const data = await pocket.api(
                        `${base}/steps?since=${rev}&gen=${gen}&tail=${full ? 0 : TAIL}`,
                    );

                    if (!alive) {
                        return;
                    }

                    gen = data.gen;
                    rev = nextSince(data, full);

                    const seenAt = data.run.lastOutputAt ?? Date.now();

                    for (const step of data.steps) {
                        if (step.state === "ACTIVE" && !firstSeen.current.has(step.key)) {
                            firstSeen.current.set(step.key, data.fresh ? seenAt : Date.now());
                        }
                    }

                    setError("");
                    setModel((before) => {
                        const next = mergeRun(before, data);
                        const added = before === null ? 0 : next.order.length - before.order.length;

                        if (added > 0) {
                            setUnseen((count) => count + added);
                        }

                        return next;
                    });

                    if (data.more) {
                        timer = setTimeout(look, 0);
                    } else if (isLive(data.run)) {
                        timer = setTimeout(look, EVERY_MS);
                    }
                } catch (failure) {
                    if (alive) {
                        setError(failure?.message ?? String(failure));

                        // A run that is not there, or not for this person, does not come back by looking again.
                        if (![401, 403, 404].includes(failure?.status)) {
                            timer = setTimeout(look, EVERY_MS * 3);
                        }
                    }
                }
            };

            void look();

            return () => {
                alive = false;
                clearTimeout(timer);
            };
        }, [base, full]);

        const live = isLive(model?.run);

        // The clock of the status line and of what runs.
        useEffect(() => {
            if (!live) {
                return undefined;
            }

            const timer = setInterval(() => setNow(Date.now()), 1000);

            return () => clearInterval(timer);
        }, [live]);

        // The raw log, as the Background sheet shows it: its end, again while the run works.
        useEffect(() => {
            if (!raw) {
                return undefined;
            }

            let alive = true;
            let timer;

            const read = async () => {
                try {
                    const response = await fetch(
                        `/api/c/${encodeURIComponent(String(session))}/background/${encodeURIComponent(id)}/output?chars=${RAW_CHARS}`,
                        { headers: { "X-Pocket": "1" } },
                    );
                    const data = await response.json();

                    if (alive) {
                        setRawText(response.ok ? data : { text: "", error: data.error });
                    }

                    if (alive && response.ok && isLive(data.item)) {
                        timer = setTimeout(read, EVERY_MS * 2);
                    }
                } catch (failure) {
                    if (alive) {
                        setRawText({ text: "", error: failure?.message ?? String(failure) });
                    }
                }
            };

            void read();

            return () => {
                alive = false;
                clearTimeout(timer);
            };
        }, [raw, session, id]);

        // The end stays in view while the screen follows it; the report comes into view when it was asked for.
        useEffect(() => {
            const node = screen.current;

            if (node === null || model === null) {
                return;
            }

            if (!placed.current) {
                const box = node.querySelector('[data-part="agy-report"], [data-part="agy-ended"]');

                // A long log read in parts has its report only in its last part: the place waits for it.
                if (focus === "report" && box === null && model.more) {
                    return;
                }

                placed.current = true;

                if (focus === "report" && box !== null) {
                    node.scrollTop = box.offsetTop - node.offsetTop - 12;
                    setFollow(false);

                    return;
                }
            }

            if (follow) {
                node.scrollTop = node.scrollHeight;
                setUnseen(0);
            }
        }, [model, follow, raw, rawText]);

        // Keyboard shortcuts (`e`, `g`/`Home`, `G`/`End`) work immediately while the viewer is mounted without
        // forcing a visible focus ring onto `.agt-screen` on pointer/touch open.
        const onKeyRef = useRef(null);

        useEffect(() => {
            const handleKey = (event) => onKeyRef.current?.(event);

            addEventListener("keydown", handleKey);

            return () => removeEventListener("keydown", handleKey);
        }, []);

        const newest = useMemo(() => {
            const steps = model?.order ?? [];

            return { plan: steps.findLast((step) => step.kind === "plan")?.key };
        }, [model]);

        if (model === null) {
            return html`<div class="agt agt-loading" data-part="agy-tui">
                ${
                    error
                        ? html`<p class="agt-ln agt-r" role="alert">${error}</p>`
                        : html`<${pocket.Loader} label="Reading the run" />`
                }
            </div>`;
        }

        const { meta, run, steer } = model;
        const state = runState(model);
        const isOpen = (step) => opened[step.key] ?? (expandAll || defaultOpen(step, newest));
        const toggle = (key, open) => setOpened((was) => ({ ...was, [key]: open }));
        const rawCwd =
            meta.cwd && meta.cwd !== "." && meta.cwd !== "./"
                ? meta.cwd
                : (run.cwd ?? meta.cwd ?? "");
        const folder = rawCwd.split("/").filter(Boolean).pop() ?? "";
        const elapsed = took((run.endedAt ?? now) - run.startedAt);
        const waiting =
            live && !model.order.some((step) => step.state === "ACTIVE" && step.kind !== "user");
        const quiet = Math.max(0, (now - (run.lastOutputAt ?? now)) / 1000);
        const ended = !live;

        const loadDiff = (path) => {
            setDiffs((was) => ({ ...was, [path]: { loading: true } }));
            pocket.api(`${base}/diff?path=${encodeURIComponent(path)}`).then(
                (data) => setDiffs((was) => ({ ...was, [path]: { data } })),
                (failure) =>
                    setDiffs((was) => ({
                        ...was,
                        [path]: { error: failure?.message ?? String(failure) },
                    })),
            );
        };

        const onScroll = (event) => {
            const node = event.currentTarget;
            const at = node.scrollHeight - node.scrollTop - node.clientHeight < AT_END;

            if (at !== follow) {
                setFollow(at);
            }

            if (at) {
                setUnseen(0);
            }
        };

        const toEnd = () => {
            setFollow(true);
            setUnseen(0);

            if (screen.current) {
                screen.current.scrollTop = screen.current.scrollHeight;
            }
        };

        const toTop = () => {
            setFollow(false);

            if (screen.current) {
                screen.current.scrollTop = 0;
            }
        };

        const toggleAll = () => {
            setOpened({});
            setExpandAll(!expandAll);
        };

        const stop = async () => {
            if (!arming) {
                setArming(true);

                if (armTimer.current !== null) {
                    clearTimeout(armTimer.current);
                }

                armTimer.current = setTimeout(() => {
                    armTimer.current = null;
                    setArming(false);
                }, 4000);

                return;
            }

            if (armTimer.current !== null) {
                clearTimeout(armTimer.current);
                armTimer.current = null;
            }

            setArming(false);

            try {
                await pocket.api(`${base}/stop`, {}, { method: "POST" });
                pocket.notify("info", `Stopped Antigravity run ${id}.`);
            } catch (failure) {
                pocket.notify("error", failure?.message ?? String(failure));
            }
        };

        const sendSteer = async () => {
            const message = steerText.trim();

            if (message === "" || !steer?.can) {
                input.current?.focus();

                return;
            }

            setSending(true);

            try {
                await pocket.api(`${base}/steer`, { message });
                setSteerText("");
                setPending((was) => [
                    ...was,
                    { key: `here-${Date.now()}`, from: "owner", message, delivered: false },
                ]);
                pocket.notify("info", "Queued: the run gets it before its next model call.");
            } catch (failure) {
                pocket.notify("error", failure?.message ?? String(failure));
            } finally {
                setSending(false);
            }
        };

        const onKey = (event) => {
            const target = event.target;

            if (
                event.ctrlKey ||
                event.metaKey ||
                event.altKey ||
                event.isComposing ||
                target?.closest?.(
                    'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
                )
            ) {
                return;
            }

            if (event.key === "G" || event.key === "End") {
                event.preventDefault();
                toEnd();
            } else if (event.key === "g" || event.key === "Home") {
                event.preventDefault();
                toTop();
            } else if (event.key === "e") {
                event.preventDefault();
                toggleAll();
            }
        };

        onKeyRef.current = onKey;

        const drawStep = (step) => {
            const open = isOpen(step);

            switch (step.kind) {
                case "text":
                    return html`<${TextStep} key=${step.key} step=${step} />`;
                case "plan":
                    return html`<${PlanStep}
                        key=${step.key}
                        step=${step}
                        open=${open}
                        onToggle=${toggle}
                    />`;
                case "subagent":
                    return html`<${SubagentStep}
                        key=${step.key}
                        step=${step}
                        open=${open}
                        onToggle=${toggle}
                    />`;
                case "tool":
                    return html`<${ToolStep}
                        key=${step.key}
                        step=${step}
                        open=${open}
                        onToggle=${toggle}
                        live=${live}
                        firstSeen=${firstSeen.current.get(step.key)}
                        now=${now}
                        diff=${step.path ? diffs[step.path] : undefined}
                        onDiff=${loadDiff}
                    />`;
                case "user":
                    return step.opening
                        ? null
                        : html`<p class="agt-ln agt-b" key=${step.key} data-step=${step.key}>
                              › input delivered
                          </p>`;
                case "checkpoint":
                    return html`<p class="agt-ln agt-dim" key=${step.key} data-step=${step.key}>
                        ⟲ context compacted${step.seconds ? ` · ${secs(step.seconds)}` : ""}
                    </p>`;
                case "notice":
                    return html`<p class="agt-ln agt-o" key=${step.key} data-step=${step.key}>
                        ! ${step.text}
                    </p>`;
                default:
                    return null;
            }
        };

        const hasResult = meta.result !== undefined;
        const success = meta.result?.status === "SUCCESS" && !meta.result?.finishedReason;
        const steers = model.steers ?? [];
        const delivered = steers.filter((steer) => steer.delivered);
        const queued = [
            ...steers.filter((steer) => !steer.delivered),
            ...pending.filter(
                (mine) =>
                    !steers.some(
                        (steer) => steer.from === "owner" && steer.message === mine.message,
                    ),
            ),
        ];

        const modelLine =
            [meta.model, meta.agent, meta.mode].filter(Boolean).join(" · ") || "Antigravity CLI";

        return html`<div class="agt" data-part="agy-tui" data-state=${state.word}>
            <div
                class=${`agt-banner ${sessionRunCount > 1 && onShowAll ? "has-all" : ""}`}
                data-part="agy-banner"
            >
                <span class="agt-logo" aria-hidden="true">◆</span>
                <span class="agt-br agt-meta">agy · ${id}${folder ? ` · ${folder}/` : ""}</span>
                ${
                    sessionRunCount > 1 &&
                    typeof onShowAll === "function" &&
                    html`<button
                        type="button"
                        class="agt-banner-all"
                        data-part="agy-all-runs"
                        aria-label=${`Show all ${sessionRunCount} Antigravity runs in this chat`}
                        onClick=${onShowAll}
                    >
                        All runs (${sessionRunCount})
                    </button>`
                }
                <span class="agt-dim agt-meta agt-model" title=${modelLine}>${modelLine}</span>
            </div>
            <div
                class="agt-screen"
                ref=${screen}
                onScroll=${onScroll}
                tabindex="0"
                aria-label=${`Antigravity run ${id}`}
            >
                ${
                    raw
                        ? html`<div class="agt-raw" data-part="agy-raw">
                              ${
                                  rawText === null
                                      ? html`<p class="agt-ln agt-dim">Reading the raw log…</p>`
                                      : rawText.error
                                        ? html`<p class="agt-ln agt-r">${rawText.error}</p>`
                                        : html`<pre class="agt-out">
${rawText.text || "It printed nothing yet."}</pre>`
                              }
                              ${
                                  rawText?.skipped > 0 &&
                                  html`<p class="agt-ln agt-dim">
                                      ${`Only its last ${thousands(RAW_CHARS)} characters show here.`}
                                  </p>`
                              }
                          </div>`
                        : html`
                              ${model.brief && html`<${Brief} text=${model.brief} />`}
                              ${delivered.map(
                                  (steer) => html`<${SteerLine} key=${steer.key} steer=${steer} />`,
                              )}
                              ${
                                  model.gone > 0 &&
                                  html`<p class="agt-gone" data-part="agy-gone">
                                      ${`··· oldest ${tokens(model.gone)}B of log trimmed`}
                                  </p>`
                              }
                              ${
                                  model.earlier &&
                                  html`<button
                                      class="agt-fold"
                                      type="button"
                                      data-part="agy-fold"
                                      onClick=${() => {
                                          setFull(true);
                                          placed.current = false;
                                      }}
                                  >
                                      ${`··· ${model.earlier.count} earlier steps `}<span
                                          class="agt-dim"
                                          >(${model.earlier.summary})</span
                                      >${" · load"}
                                  </button>`
                              }
                              ${model.order.map(drawStep)}
                              ${queued.map(
                                  (steer) => html`<${SteerLine} key=${steer.key} steer=${steer} />`,
                              )}
                              ${
                                  waiting &&
                                  html`<p class="agt-ln agt-m" data-part="agy-thinking">
                                      <span class="agt-spin"></span>${` Thinking… ${secs(quiet)}`}
                                  </p>`
                              }
                              ${
                                  ended &&
                                  hasResult &&
                                  success &&
                                  html`<${Report} meta=${meta} run=${run} />`
                              }
                              ${
                                  ended &&
                                  !success &&
                                  html`<${Ended}
                                      meta=${meta}
                                      run=${run}
                                      onRaw=${() => setRaw(true)}
                                  />`
                              }
                          `
                }
            </div>
            <div class="agt-foot">
                ${
                    !follow &&
                    unseen > 0 &&
                    html`<button class="agt-jump" type="button" onClick=${toEnd}>
                        ↧ ${unseen} new · end
                    </button>`
                }
                ${
                    live && steer?.can
                        ? html`<label class="agt-prompt">
                              <span class="agt-pr">></span>
                              <input
                                  ref=${input}
                                  type="text"
                                  aria-label="Steer this run"
                                  placeholder="Send a steering update"
                                  value=${steerText}
                                  disabled=${sending}
                                  maxlength="4000"
                                  onInput=${(event) => setSteerText(event.currentTarget.value)}
                                  onKeyDown=${(event) => {
                                      if (event.key === "Enter" && !event.isComposing) {
                                          event.preventDefault();
                                          void sendSteer();
                                      }
                                  }}
                              />
                          </label>`
                        : html`<div class="agt-prompt off" data-part="agy-steer-off">
                              <span class="agt-pr">></span>
                              <span class="agt-dim">
                                  ${live ? (steer?.reason ?? "Steer is not open for this run.") : "Ask Pi to resume this run."}
                              </span>
                          </div>`
                }
                <div class="agt-sline" data-part="agy-status">
                    <span class="agt-sl">
                        <span class=${`agt-state ${state.tone}`} role="status">
                            <span aria-hidden="true">●</span>${" "}${state.word}
                        </span>
                        <span>${elapsed}</span>
                        <span>step ${meta.steps}</span>
                        <span>
                            ${`${tokens(usageTotal(meta.usage) || usageTotal(meta.result?.usage))} tok`}
                        </span>
                    </span>
                </div>
                <div class="agt-keys" role="toolbar" aria-label="Run keys">
                    ${
                        live &&
                        html`<button
                            class=${`agt-key stop ${arming ? "armed" : ""}`}
                            type="button"
                            onClick=${stop}
                        >
                            ${arming ? "Confirm stop" : "Stop"}
                        </button>`
                    }
                    ${
                        live &&
                        html`<button
                            class="agt-key agt-key-steer"
                            type="button"
                            disabled=${!steer?.can || sending}
                            title=${steer?.can ? "Send the update" : (steer?.reason ?? "")}
                            onClick=${sendSteer}
                        >
                            ${sending ? "Sending…" : "Steer"}
                        </button>`
                    }
                    <button
                        class="agt-key"
                        type="button"
                        aria-pressed=${expandAll ? "true" : "false"}
                        onClick=${toggleAll}
                    >
                        ${expandAll ? "Collapse" : "Expand"}<kbd>e</kbd>
                    </button>
                    ${
                        live || !hasResult
                            ? html`<button class="agt-key" type="button" onClick=${toEnd}>
                                  End<kbd>G</kbd>
                              </button>`
                            : html`<button class="agt-key" type="button" onClick=${toTop}>
                                  Top<kbd>g</kbd>
                              </button>`
                    }
                    <button
                        class="agt-key"
                        type="button"
                        aria-pressed=${raw ? "true" : "false"}
                        onClick=${() => {
                            setRaw(!raw);
                            setFollow(true);
                        }}
                    >
                        ${raw ? "Steps" : "Raw"}
                    </button>
                </div>
                ${error && html`<p class="agt-ln agt-r" role="alert">${error}</p>`}
            </div>
        </div>`;
    }

    return RunView;
}
