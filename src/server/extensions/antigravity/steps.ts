// Antigravity's run viewer: turns a run's whole `agy --output-format stream-json` log into ordered steps, line by line,
// so the browser's virtual agy TUI can show Neon's text, thinking, tool calls, the plan, tokens, and the agy-report.
// Each change to a step bumps its revision: the route sends only the steps changed since the revision a browser has.

/** One model call's or one run's tokens, as agy counts them. */
export type StepUsage = {
    input: number;
    output: number;
    thinking: number;
    cacheRead: number;
    total: number;
};

export type PlanItem = { status: string; title: string };

export type SubagentInfo = { type?: string; role?: string; prompt?: string };

export type AgyStepKind =
    "text" | "tool" | "plan" | "subagent" | "user" | "checkpoint" | "system" | "notice";

/** A step as the viewer shows it. Fields that do not apply to its kind are absent. */
export type AgyStep = {
    /** `s<index>` for a step of the stream, `n<k>` for a plain line agy printed (a notice). */
    key: string;
    /** Where it first appeared: the viewer orders steps by it. */
    seq: number;
    /** The parser's revision when it last changed. */
    rev: number;
    kind: AgyStepKind;
    index?: number;
    /** `ACTIVE`, `DONE`, or `ERROR`. */
    state: string;
    seconds?: number;
    /** Neon's words (`text`), without the agy-report block, which the report box shows. */
    text?: string;
    /** The step's text held an agy-report block, taken out of `text`. */
    hasReport?: boolean;
    /** Thinking tokens of a model call; agy never sends what it thought. */
    thinking?: number;
    usage?: StepUsage;
    name?: string;
    /** One line that says what a tool acted on: a path relative to the run's folder, a command, a query. */
    detail?: string;
    /** The absolute path an `edit_file`, `write_file`, or `read_file` named. */
    path?: string;
    args?: Record<string, unknown>;
    output?: string;
    /** A command's exit code, from agy's line about it. */
    exit?: number;
    /** Characters of the output not kept: its middle, past `MAX_OUTPUT`. */
    outputCut?: number;
    error?: string;
    plan?: PlanItem[];
    agents?: SubagentInfo[];
};

export type AgyResult = {
    status?: string;
    error?: string;
    finishedReason?: string;
    seconds?: number;
    turns?: number;
    /** The conversation's tokens so far, across its runs: a resumed run counts the earlier ones too. */
    usage?: StepUsage;
};

export type AgyRunMeta = {
    conversationId?: string;
    model?: string;
    agent?: string;
    mode?: string;
    cwd?: string;
    result?: AgyResult;
    /** The agy-report block of the final response, parsed. */
    report?: Record<string, unknown>;
    /** Why the agy-report block could not be read, when there was one. */
    reportError?: string;
    /** The final response's words after the report block. */
    reportNotes?: string;
    /** This run's tokens: the sum of its model calls. */
    usage: StepUsage;
    /** Model calls and tool calls so far. */
    steps: number;
};

/** The most of a tool's output a step keeps, in characters: its start and its end. */
export const MAX_OUTPUT = 8_000;
const OUTPUT_HEAD = 1_500;
/** The most of one argument's text a step keeps, in characters. */
const MAX_ARG = 2_000;
/** The most of a subagent's first prompt a step keeps, in characters. */
const MAX_PROMPT = 1_200;
/** How many plain lines (notices) a parser keeps. */
const MAX_NOTICES = 40;
const ANSI = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPORT_FENCE = /```agy-report[^\n]*\n([\s\S]*?)(?:\n```|$)/;

const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;

const text = (value: unknown): string | undefined =>
    typeof value === "string" && value !== "" ? value : undefined;

const finite = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;

function usageOf(value: unknown): StepUsage | undefined {
    const usage = record(value);

    if (usage === undefined) {
        return undefined;
    }

    const count = (key: string) => finite(usage[key]) ?? 0;

    return {
        input: count("input_tokens"),
        output: count("output_tokens"),
        thinking: count("thinking_tokens"),
        cacheRead: count("cache_read_tokens"),
        total: count("total_tokens"),
    };
}

/** A long text's start and end, with how much of its middle went. */
function clip(value: string, max: number, head: number): { kept: string; cut: number } {
    if (value.length <= max) {
        return { kept: value, cut: 0 };
    }

    const tail = max - head;
    const cut = value.length - max;

    return {
        kept: `${value.slice(0, head)}\n… ${cut.toLocaleString("en-US")} characters not shown …\n${value.slice(-tail)}`,
        cut,
    };
}

/** A tool's arguments, each text cut to `MAX_ARG`, and nothing nested deeper than JSON can show in a line or two. */
function argsOf(value: unknown): Record<string, unknown> | undefined {
    const params = record(value);

    if (params === undefined) {
        return undefined;
    }

    const kept: Record<string, unknown> = {};

    for (const [key, item] of Object.entries(params)) {
        if (typeof item === "string") {
            kept[key] = item.length > MAX_ARG ? `${item.slice(0, MAX_ARG)}…` : item;
        } else if (typeof item === "number" || typeof item === "boolean" || item === null) {
            kept[key] = item;
        } else {
            const json = JSON.stringify(item) ?? "";

            kept[key] = json.length > MAX_ARG ? `${json.slice(0, MAX_ARG)}…` : item;
        }
    }

    return kept;
}

/** `path` relative to `cwd` when it is inside it, else as it is. */
export function relativeTo(cwd: string | undefined, path: string): string {
    if (cwd === undefined || cwd === "" || cwd === ".") {
        return path;
    }

    const base = cwd.endsWith("/") ? cwd : `${cwd}/`;

    return path.startsWith(base) ? path.slice(base.length) : path;
}

function detailOf(name: string, args: Record<string, unknown>, cwd: string | undefined) {
    const first = (...keys: string[]) => {
        for (const key of keys) {
            const value = args[key];

            if (typeof value === "string" && value.trim() !== "") {
                return value;
            }
        }

        return undefined;
    };

    const path = first("Path", "path", "TargetFile", "AbsolutePath", "File");

    if (path !== undefined) {
        return { detail: relativeTo(cwd, path), path };
    }

    if (name === "schedule") {
        const prompt = first("Prompt", "prompt");
        const seconds = finite(args.DurationSeconds);

        return {
            detail: [seconds === undefined ? undefined : `${seconds}s`, prompt]
                .filter((part) => part !== undefined)
                .join(" · "),
        };
    }

    if (name === "manage_task") {
        const task = first("TaskId", "taskId")?.split("/").pop();

        return {
            detail: [first("Action", "action"), task]
                .filter((part) => part !== undefined)
                .join(" "),
        };
    }

    const said = first("CommandLine", "command", "query", "Query", "url", "Url", "Message");

    return { detail: said?.replace(/\s+/g, " ").trim() ?? "" };
}

function planOf(value: unknown): PlanItem[] | undefined {
    const steps = record(value)?.steps;

    if (!Array.isArray(steps)) {
        return undefined;
    }

    return steps.slice(0, 50).flatMap((step) => {
        const item = record(step);
        const title = text(item?.title) ?? text(item?.description) ?? text(item?.name);

        return title === undefined
            ? []
            : [{ status: text(item?.status) ?? "pending", title: title.slice(0, 400) }];
    });
}

/**
 * A tool's output without agy's time lines (`Created At:`, `Completed At:`), and a command's exit code from its
 * `Command exited with code N.` line, which goes too, with the `Command output:` line after it.
 */
export function toolOutput(output: string): { said: string; exit?: number } {
    let said = output.replace(/\r\n/g, "\n");
    const head = /^(?:Created At: [^\n]*\n)?(?:Completed At: [^\n]*\n)?/.exec(said)![0];

    said = said.slice(head.length);

    const exited = /^Command exited with code (-?\d+)\.\n\n?(?:Command output:\n)?/.exec(said);

    if (exited === null) {
        return { said };
    }

    return { said: said.slice(exited[0].length), exit: Number(exited[1]) };
}

/** The agy-report block of a response, parsed, and the words after it. */
export function reportOf(response: string): {
    report?: Record<string, unknown>;
    error?: string;
    notes?: string;
} {
    const found = REPORT_FENCE.exec(response);

    if (found === null) {
        return {};
    }

    const notes = response.slice(found.index + found[0].length).trim();

    try {
        const report = record(JSON.parse(found[1]!));

        return report === undefined
            ? { error: "The agy-report block is not a JSON object.", ...(notes ? { notes } : {}) }
            : { report, ...(notes ? { notes } : {}) };
    } catch (error) {
        return {
            error: `The agy-report block is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
            ...(notes ? { notes } : {}),
        };
    }
}

/** Neon's words without an agy-report block, whole or still streaming. */
function withoutReport(said: string): { text: string; hasReport: boolean } {
    const at = said.indexOf("```agy-report");

    if (at < 0) {
        return { text: said, hasReport: false };
    }

    const after = said.indexOf("\n```", at + 13);
    const rest = after < 0 ? "" : said.slice(after + 4);

    return {
        text: [said.slice(0, at).trim(), rest.trim()].filter((part) => part !== "").join("\n\n"),
        hasReport: true,
    };
}

export type StepParser = {
    /** Read one more line of the log. */
    line(raw: string): void;
    /** Steps changed after revision `since`, in their order, and the run as it is now. */
    since(since: number): { rev: number; steps: AgyStep[]; meta: AgyRunMeta };
    /** Every step, in order. */
    all(): AgyStep[];
    readonly rev: number;
};

/** A parser for one run's log: give it every line in order, from the start or from where the log still is. */
export function createStepParser(): StepParser {
    const steps: AgyStep[] = [];
    const byKey = new Map<string, AgyStep>();
    const texts = new Map<string, string>();
    const meta: AgyRunMeta = {
        usage: { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 },
        steps: 0,
    };
    let rev = 0;
    let notices = 0;

    const touch = (step: AgyStep) => {
        step.rev = ++rev;
    };

    const stepFor = (key: string, kind: AgyStepKind, index?: number): AgyStep => {
        let step = byKey.get(key);

        if (step === undefined) {
            step = { key, seq: steps.length, rev: 0, kind, state: "ACTIVE" };

            if (index !== undefined) {
                step.index = index;
            }

            steps.push(step);
            byKey.set(key, step);

            if (kind === "text" || kind === "tool" || kind === "plan" || kind === "subagent") {
                meta.steps++;
            }
        }

        step.kind = kind;

        return step;
    };

    const sumUsage = () => {
        const sum = { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 };

        for (const step of steps) {
            if (step.usage !== undefined) {
                sum.input += step.usage.input;
                sum.output += step.usage.output;
                sum.thinking += step.usage.thinking;
                sum.cacheRead += step.usage.cacheRead;
                sum.total += step.usage.total;
            }
        }

        meta.usage = sum;
    };

    const onStep = (update: Record<string, unknown>) => {
        const index = finite(update.step_index);

        if (index === undefined) {
            return;
        }

        const stepType = text(update.step_type) ?? "";
        const state = text(update.state) ?? "DONE";
        const seconds = finite(update.duration_seconds);
        const usage = usageOf(update.usage);
        const key = `s${index}`;
        const info = record(update.tool_info);
        const toolName = text(info?.name) ?? text(update.tool_name);

        let kind: AgyStepKind;

        if (stepType === "agent_response") {
            kind = "text";
        } else if (stepType === "tool" && toolName === "update_steps") {
            kind = "plan";
        } else if (stepType === "tool") {
            kind = "tool";
        } else if (stepType === "subagent" || record(update.subagent_info) !== undefined) {
            kind = "subagent";
        } else if (stepType === "user_input") {
            kind = "user";
        } else if (stepType === "checkpoint") {
            kind = "checkpoint";
        } else {
            kind = "system";
        }

        const step = stepFor(key, kind, index);

        step.state = state;

        if (seconds !== undefined) {
            step.seconds = seconds;
        }

        if (kind === "text") {
            const delta = typeof update.text_delta === "string" ? update.text_delta : "";

            if (delta !== "") {
                const said = (texts.get(key) ?? "") + delta;
                const shown = withoutReport(said);

                texts.set(key, said);
                step.text = shown.text;

                if (shown.hasReport) {
                    step.hasReport = true;
                }
            }
        }

        if (usage !== undefined) {
            step.usage = usage;
            step.thinking = usage.thinking;
        }

        if (kind === "tool" || kind === "plan" || kind === "subagent") {
            step.name = toolName ?? (kind === "subagent" ? "invoke_subagent" : "tool");
        }

        if ((kind === "tool" || kind === "plan") && info !== undefined) {
            const args = argsOf(info.parameters);

            if (args !== undefined) {
                const { detail, path } = detailOf(step.name!, args, meta.cwd);

                step.args = args;
                step.detail = detail;

                if (path !== undefined) {
                    step.path = path;
                }
            }

            if (kind === "plan") {
                const plan = planOf(info.parameters);

                if (plan !== undefined) {
                    step.plan = plan;
                }
            }

            const output = text(info.output);

            if (output !== undefined && kind === "tool") {
                const { said, exit } = toolOutput(output);
                const { kept, cut } = clip(said, MAX_OUTPUT, OUTPUT_HEAD);

                if (exit !== undefined) {
                    step.exit = exit;
                }

                step.output = kept;

                if (cut > 0) {
                    step.outputCut = cut;
                }
            }

            const error = record(info.error);
            const message = text(error?.message) ?? text(info.error);

            if (message !== undefined) {
                step.error = message;
            }
        }

        if (kind === "subagent") {
            const subagents = record(update.subagent_info)?.subagents;

            if (Array.isArray(subagents)) {
                step.agents = subagents.slice(0, 8).map((each) => {
                    const agent = record(each);
                    const prompt = text(agent?.initial_prompt);

                    return {
                        ...(text(agent?.type_name) ? { type: text(agent?.type_name) } : {}),
                        ...(text(agent?.role) ? { role: text(agent?.role) } : {}),
                        ...(prompt
                            ? {
                                  prompt:
                                      prompt.length > MAX_PROMPT
                                          ? `${prompt.slice(0, MAX_PROMPT)}…`
                                          : prompt,
                              }
                            : {}),
                    };
                });
                step.detail = step.agents
                    .map((agent) => [agent.type, agent.role].filter(Boolean).join(" · "))
                    .join(", ");
            }
        }

        touch(step);

        if (usage !== undefined) {
            sumUsage();
        }
    };

    const onResult = (result: Record<string, unknown>) => {
        const said: AgyResult = {};
        const status = text(result.status);
        const error = text(result.error);
        const reason = text(result.finished_reason);
        const seconds = finite(result.duration_seconds);
        const turns = finite(result.num_turns);
        const usage = usageOf(result.usage);

        if (status !== undefined) {
            said.status = status;
        }

        if (error !== undefined) {
            said.error = error;
        }

        if (reason !== undefined) {
            said.finishedReason = reason;
        }

        if (seconds !== undefined) {
            said.seconds = seconds;
        }

        if (turns !== undefined) {
            said.turns = turns;
        }

        if (usage !== undefined) {
            said.usage = usage;
        }

        meta.result = said;

        const response = typeof result.response === "string" ? result.response : "";
        const { report, error: reportError, notes } = reportOf(response);

        delete meta.report;
        delete meta.reportError;
        delete meta.reportNotes;

        if (report !== undefined) {
            meta.report = report;
        }

        if (reportError !== undefined) {
            meta.reportError = reportError;
        }

        if (notes !== undefined) {
            meta.reportNotes = notes;
        }

        // A step agy left active when the run ended is not running any more.
        for (const step of steps) {
            if (step.state === "ACTIVE") {
                step.state = status === "SUCCESS" ? "DONE" : "STOPPED";
                touch(step);
            }
        }

        rev++;
    };

    const line = (raw: string) => {
        const clean = raw.replace(ANSI, "");
        const cut = clean.includes("\r") ? clean.slice(clean.lastIndexOf("\r") + 1) : clean;
        const trimmed = cut.trim();

        if (trimmed === "") {
            return;
        }

        if (!trimmed.startsWith("{")) {
            if (notices < MAX_NOTICES) {
                const step = stepFor(`n${notices++}`, "notice");

                step.state = "DONE";
                step.text = trimmed.slice(0, 2_000);
                touch(step);
            }

            return;
        }

        let event: Record<string, unknown>;

        try {
            event = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
            return;
        }

        const id = text(event.conversation_id);

        if (id !== undefined && CONVERSATION_ID.test(id) && meta.conversationId === undefined) {
            meta.conversationId = id.toLowerCase();
        }

        if (event.event === "init") {
            const init = record(event.init);

            meta.model = text(init?.model) ?? meta.model;
            meta.agent = text(init?.agent) ?? meta.agent;
            meta.mode = text(init?.permission_mode) ?? meta.mode;
            meta.cwd = text(init?.cwd) ?? meta.cwd;
            rev++;

            return;
        }

        const update = record(event.step_update);

        if (event.event === "step_update" && update !== undefined) {
            const inner = text(update.conversation_id);

            if (inner !== undefined && CONVERSATION_ID.test(inner) && !meta.conversationId) {
                meta.conversationId = inner.toLowerCase();
            }

            onStep(update);

            return;
        }

        const result = record(event.result);

        if (event.event === "result" && result !== undefined) {
            onResult(result);
        }
    };

    return {
        line,
        since(since) {
            return {
                rev,
                steps: steps.filter((step) => step.rev > since),
                meta,
            };
        },
        all: () => steps,
        get rev() {
            return rev;
        },
    };
}

/** What a run of steps did, in a few words: `52 commands, 38 reads, 21 edits`. */
export function foldSummary(steps: readonly AgyStep[]): string {
    const counts = new Map<string, number>();
    const add = (word: string) => counts.set(word, (counts.get(word) ?? 0) + 1);

    for (const step of steps) {
        if (step.kind === "tool") {
            const name = step.name ?? "";

            add(
                name === "run_command"
                    ? "commands"
                    : name === "read_file"
                      ? "reads"
                      : name === "edit_file" || name === "write_file"
                        ? "edits"
                        : name === "schedule" || name === "manage_task"
                          ? "waits"
                          : "other tools",
            );
        } else if (step.kind === "subagent") {
            add("subagents");
        } else if (step.kind === "text") {
            add("model calls");
        }
    }

    return [...counts]
        .sort((a, b) => b[1] - a[1])
        .map(([word, count]) => `${count} ${word}`)
        .join(", ");
}

/** Parse a whole log at once: every step, and the run. */
export function parseAgySteps(output: string): { steps: AgyStep[]; meta: AgyRunMeta } {
    const parser = createStepParser();

    for (const raw of output.split("\n")) {
        parser.line(raw);
    }

    const { steps, meta } = parser.since(0);

    return { steps, meta };
}
