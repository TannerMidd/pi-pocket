/**
 * Plan mode lets Pi read and explore but change nothing, so it proposes a plan for people to approve first. While a
 * session is in plan mode, Pi may read files, run read-only shell commands, publish artifacts, look at pages in the
 * browser, run codemode scripts (whose calls get the same checks), and call tools their extension marks read-only;
 * everything else is blocked with a note saying why. This keeps Pi to planning; it is not a security boundary: Lancet
 * Guard is. Programs that people configured to run on their own, such as a git diff driver or file system monitor, run
 * as they would for anyone.
 */
import type { ToolAnnotations } from "@earendil-works/pi-coding-agent";
import {
    defineExtension,
    hook,
    section,
    type ToolExecutionApi,
    ToolTask,
} from "@earendil-works/pi-durable";
import type { Host, Web } from "pi-pocket";
import { PlanDoc } from "pi-pocket/api/plan";
import { planDrafts } from "./plan/drafts.ts";

const STRICT_PLANNING =
    "Plan mode is on. Read files and review existing work with team list and team read. Do not start or message workers until a person approves the plan or turns Plan mode off. Strict delegation still applies after approval. End with a short numbered plan.";

const PLANNING = `Plan mode is on. Read and explore, then propose a plan; change nothing yet. You can use read, artifact, read-only actions of team (list, read), memory (list), schedule (list), background (list, jobs, output, runtime), and design_system (read, validate), the browser to look at pages (not to click, type, or run scripts in them), and bash for simple read-only commands such as ls, cat, grep, find, and git status/log/diff/show, without redirects, globs, variables, or command substitution, and tools marked read-only. Subagents inherit plan mode and can explore under the same restrictions. Writing, editing, and other commands are blocked until a person approves the plan. End your answer with the plan as a short numbered list.`;

/** Tools that change nothing, or whose own calls are checked in plan mode (codemode's, and a subagent's in its own plan mode). */
const ALWAYS_ALLOWED = new Set([
    "read",
    "read_plan",
    "write_plan",
    "artifact",
    "design_preview",
    "tool_search",
    "codemode",
    "subagent",
    "ask",
    "ui",
]);
/** What the browser may do in plan mode: look at pages, not act on them. */
const BROWSER_LOOKS = new Set([
    "navigate",
    "snapshot",
    "screenshot",
    "console",
    "back",
    "forward",
    "reload",
    "scroll",
    "wait",
    "viewport",
    "hover",
]);

type ArgsCheck = (args: readonly string[]) => boolean;
const anyArgs: ArgsCheck = () => true;

/**
 * Refuses arguments that turn on any of these options: single letters (also inside `-abc`) or long names. Long names
 * also count shortened, as getopt and git accept them: `--outp` is `--output`.
 */
function refuses(letters: string, ...long: string[]): ArgsCheck {
    return (args) =>
        !args.some((arg) => {
            if (arg.startsWith("--")) {
                const name = arg.split("=", 1)[0]!;

                return name.length > 2 && long.some((refused) => refused.startsWith(name));
            }

            return /^-./.test(arg) && [...letters].some((letter) => arg.slice(1).includes(letter));
        });
}

const GIT_READS = new Set([
    "status",
    "log",
    "diff",
    "show",
    "blame",
    "ls-files",
    "ls-tree",
    "rev-parse",
    "describe",
    "shortlog",
    "grep",
]);

/** Git commands that only read, without options that write a file or run a program (a pager, an external diff). */
const gitReads: ArgsCheck = (args) => {
    let at = 0;

    while (args[at] === "--no-pager") {
        at++;
    }

    if (!GIT_READS.has(args[at] ?? "")) {
        return false;
    }

    return refuses("O", "--output", "--ext-diff", "--open-files-in-pager")(args.slice(at + 1));
};

/** `find` actions that delete, write, or run something. */
const FIND_ACTIONS = new Set([
    "-exec",
    "-execdir",
    "-ok",
    "-okdir",
    "-delete",
    "-fprint",
    "-fprint0",
    "-fprintf",
    "-fls",
]);

/** Commands that only read, each with a check of the arguments that would make it write or run something else. */
const READERS: Readonly<Record<string, ArgsCheck>> = {
    cat: anyArgs,
    cd: anyArgs,
    cmp: anyArgs,
    column: anyArgs,
    cut: anyArgs,
    df: anyArgs,
    diff: anyArgs,
    dirname: anyArgs,
    basename: anyArgs,
    du: anyArgs,
    echo: anyArgs,
    false: anyArgs,
    fd: refuses("xX", "--exec", "--exec-batch"),
    // Compiling a magic file writes one.
    file: refuses("C", "--compile"),
    find: (args) => !args.some((arg) => FIND_ACTIONS.has(arg)),
    git: gitReads,
    grep: anyArgs,
    head: anyArgs,
    id: anyArgs,
    jq: anyArgs,
    ls: anyArgs,
    md5sum: anyArgs,
    nl: anyArgs,
    printenv: anyArgs,
    // `printf -v name` and `test -v name` evaluate a subscript in the name, which can run a command: `a[$(…)]`.
    printf: (args) => !(args[0] ?? "").startsWith("-v"),
    pwd: anyArgs,
    readlink: anyArgs,
    realpath: anyArgs,
    // A hostname program runs to fill in hyperlinks.
    rg: refuses("", "--pre", "--hostname-bin"),
    sha1sum: anyArgs,
    sha256sum: anyArgs,
    // A compress program runs when sort spills to temporary files.
    sort: refuses("o", "--output", "--compress-program"),
    stat: anyArgs,
    tail: anyArgs,
    test: (args) => !args.includes("-v"),
    tr: anyArgs,
    // With -H, -R writes an HTML file into each folder.
    tree: refuses("oR"),
    true: anyArgs,
    uname: anyArgs,
    // A second file name is where uniq writes; `-` names standard input.
    uniq: (args) => args.filter((arg) => arg === "-" || !arg.startsWith("-")).length <= 1,
    wc: anyArgs,
    which: anyArgs,
    whoami: anyArgs,
};

/**
 * The simple commands of a command line, as words: split at `|`, `||`, `&&`, `;`, and new lines, with quotes and
 * backslashes resolved the way bash does. Undefined for anything that is more than plain words: redirects,
 * substitutions, variables, globs, subshells, background jobs, line continuations, or an unfinished quote.
 */
export function commandWords(command: string): string[][] | undefined {
    const commands: string[][] = [[]];
    let word: string | undefined;
    let quote: "'" | '"' | undefined;

    const add = (text: string) => {
        word = (word ?? "") + text;
    };

    const endWord = () => {
        if (word !== undefined) {
            commands.at(-1)!.push(word);
        }

        word = undefined;
    };

    const endCommand = () => {
        endWord();
        commands.push([]);
    };

    for (let at = 0; at < command.length; at++) {
        const char = command[at]!;
        const next = command[at + 1];

        if (quote === "'") {
            if (char === "'") {
                quote = undefined;
            } else {
                add(char);
            }
        } else if (quote === '"') {
            if (char === '"') {
                quote = undefined;
            } else if (char === "$" || char === "`") {
                return undefined;
            } else if (char !== "\\") {
                add(char);
            }
            // Inside double quotes a backslash escapes only a quote or another backslash; before anything else it stays.
            else if (next === '"' || next === "\\") {
                add(command[++at]!);
            } else if (next === "\n") {
                return undefined;
            } else {
                add(char);
            }
        } else if (char === "'" || char === '"') {
            quote = char;
            add("");
        } else if (char === "\\") {
            if (next === undefined || next === "\n") {
                return undefined;
            }

            add(command[++at]!);
        } else if (char === "\n" || char === ";") {
            endCommand();
        } else if (char === "|" || char === "&") {
            // A single `&` sends a job to the background.
            if (char === "&" && next !== "&") {
                return undefined;
            }

            if (next === char) {
                at++;
            }

            endCommand();
        } else if (/\s/.test(char)) {
            endWord();
        } else if ("<>()`${}*?[]!#".includes(char)) {
            return undefined;
        } else {
            add(char);
        }
    }

    if (quote !== undefined) {
        return undefined;
    }

    endWord();

    return commands.filter((words) => words.length > 0);
}

/** Whether a shell command only reads: every command in it is a known reader, with arguments that keep it one. */
export function readOnlyCommand(command: string): boolean {
    const commands = commandWords(command);

    if (commands === undefined || commands.length === 0) {
        return false;
    }

    return commands.every(
        ([name = "", ...args]) => Object.hasOwn(READERS, name) && READERS[name]!(args),
    );
}

/**
 * Why a call may not run in plan mode, or undefined when it may. `readOnly`: the tool's extension marks it read-only
 * (`annotations: { readOnlyHint: true }`, as in Pi's tool definitions).
 */
export function blockedInPlanMode(
    tool: string,
    args: Record<string, unknown>,
    readOnly = false,
): string | undefined {
    if (ALWAYS_ALLOWED.has(tool) || readOnly) {
        return undefined;
    }

    // Nor does reading what a background task printed, or stopping it; starting one runs a command.
    if (tool === "background" && args.action !== "start") {
        return undefined;
    }

    // Read-only inspection actions on built-in tools (keeping write/start/send/mutate actions blocked).
    if (tool === "team" && (args.action === "list" || args.action === "read")) {
        return undefined;
    }

    if (tool === "memory" && args.action === "list") {
        return undefined;
    }

    if (tool === "schedule" && args.action === "list") {
        return undefined;
    }

    if (tool === "design_system" && (args.action === "read" || args.action === "validate")) {
        return undefined;
    }

    // A data: page is a page Pi writes, scripts and all: looking at pages means pages that exist.
    const scripted =
        tool === "browser" &&
        args.action === "navigate" &&
        /^\s*data:/i.test(String(args.url ?? ""));

    if (tool === "browser" && BROWSER_LOOKS.has(String(args.action)) && !scripted) {
        return undefined;
    }

    if (tool === "bash" && typeof args.command === "string" && readOnlyCommand(args.command)) {
        return undefined;
    }

    const what =
        tool === "bash"
            ? "This command is not a simple read-only one"
            : tool === "browser"
              ? `The browser's ${String(args.action)} can change things on the page`
              : `The ${tool} tool can change things`;

    return `Plan mode is on: ${what}, so it is blocked. Keep exploring with read-only commands, then propose your plan; a person approves it before anything changes.`;
}

/** What Agent Teams offers of its own that this module asks (`web.provide` there). */
type Teams = { strictDelegation?(conversationId: number): boolean };

export default function createPlan(host: Host, web: Web) {
    // The app turns the mode on only while a module provides this: the hook below is what holds Pi to it.
    web.provide({}, { capability: "plan" });
    web.client("plan", { access: "steer" });

    const guard = defineExtension({
        name: "pocket-plan",
        sections: [
            section("plan_mode", async ({ read, conversationId }, context) => {
                if (!(await read.snapshot(PlanDoc, conversationId, context))?.on) {
                    return undefined;
                }

                const teams = web.use("cap:agent-teams") as Teams | undefined;
                const guide = teams?.strictDelegation?.(Number(conversationId))
                    ? STRICT_PLANNING
                    : PLANNING;

                return host.canDraftPlan(conversationId)
                    ? guide + " Use write_plan to save or revise the session draft."
                    : guide;
            }),
        ],
        hooks: [
            hook(ToolTask, {
                beforeTool: async (call, api, context) => {
                    if ((await api.snapshot(PlanDoc, api.conversationId, context))?.on !== true) {
                        return undefined;
                    }

                    // HookApi omits agent, but ToolTask supplies its phase runtime and codemode preserves it.
                    // Use that same resolved snapshot, not the live registry: wrappers and reloads can differ.
                    const runtime = api as typeof api & Partial<Pick<ToolExecutionApi, "agent">>;
                    const agent = await runtime.agent?.(context);
                    // Codemode's Only mode leaves a tool callable but not offered: its hint counts too.
                    const tool = [...(agent?.tools ?? []), ...(agent?.callable ?? [])].find(
                        (tool) => tool.name === call.name,
                    ) as { annotations?: ToolAnnotations } | undefined;
                    // A built-in tool's hint can only come from a wrap, which the owner never sees as read-only.
                    const reason = blockedInPlanMode(
                        call.name,
                        call.arguments as Record<string, unknown>,
                        !host.isBuiltInTool(call.name) && tool?.annotations?.readOnlyHint === true,
                    );

                    return reason === undefined ? undefined : { block: reason };
                },
            }),
        ],
    });

    return [guard, planDrafts(host)];
}
