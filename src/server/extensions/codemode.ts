/**
 * Codemode lets the agent write JavaScript that calls its other tools, to batch independent calls, chain them, or
 * filter large output before it reaches the model. Scripts run in a QuickJS sandbox without Node, files, network, or
 * timers; their only capability is calling tools. Every call a script makes goes through the same steps as a direct
 * call (argument checks, then every `beforeTool` and `afterTool` hook), so Lancet Guard judges each one and can ask
 * for approval. Only the script's output reaches the model. `store()` values are kept per conversation.
 */
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import { withAbortSignal } from "@earendil-works/chord/context";
import { type ToolCall } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import {
    type CodemodeResult,
    CodemodeSandbox,
    parseCodemodeSource,
} from "@earendil-works/pi-codemode";
import {
    defineDoc,
    defineExtension,
    defineTool,
    type Extension,
    type HookApi,
    type JsonObject,
    type NestedToolExecutionResult,
    section,
    type ToolDiagnostic,
    type ToolExecutionApi,
    type ToolExecutionResult,
    type ToolHooks,
    type ToolPark,
    type ToolRegistration,
    ToolTask,
    wrapTool,
} from "@earendil-works/pi-durable";
import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import type { Host, ToolOptions, Web } from "pi-pocket";
import { describe } from "pi-pocket/api/errors";

export const CODEMODE_TOOL = "codemode";
/** Output budget of a script, in estimated tokens (4 characters each), unless its options line sets another. */
const MAX_OUTPUT_TOKENS = 10_000;
const CHARS_PER_TOKEN = 4;
/** What a script gets of one nested call's text: enough to filter, not enough to exhaust the VM. */
const MAX_NESTED_CHARS = 1_000_000;
const MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
const MAX_NESTED_IMAGES = 4;
/** The most tool calls one script makes: one more is refused, and the script goes on. */
const MAX_SCRIPT_CALLS = 200;
/** The most approvals (cards for a person) one script's calls ask for: after that, a call that asks is blocked. */
const MAX_SCRIPT_APPROVALS = 20;
/** How much of the request the Only listing can take: Pi's default `codemode.inlineBudget`, 3,000 tokens. */
const INLINE_BUDGET = 3_000 * CHARS_PER_TOKEN;
/**
 * Declared in Only mode too: tool search loads waiting tools. The cards of `artifact`, `ask`, and `memory` read their
 * call's details, and a script's nested call keeps its details to itself. `ui`, `antigravity`, and `apply_customization` can wait for a person,
 * so tool search loads them for direct calls.
 */
const DECLARED = new Set([
    CODEMODE_TOOL,
    TOOL_SEARCH_TOOL_NAME,
    "artifact",
    "ask",
    "memory",
    "read_plan",
    "write_plan",
    "ui",
    "antigravity",
    "apply_customization",
]);
const ONLY_GUIDE = `Your other tools are not declared. Call them only from a codemode script: \`await tools.<name>({ ...args })\`. Where this prompt says to use one of them, call it from a script. Use one script to batch independent calls (Promise.allSettled), chain them, or filter large output.`;

const DESCRIPTION = `Run JavaScript that calls your other tools: raw JavaScript (not JSON, no code fence), run as an async function body in a QuickJS sandbox, where top-level \`await\` and \`return\` work. No Node, file system, network, or timers.
- \`await tools.<name>({ ...args })\` takes a tool's usual arguments and resolves to its text output; it rejects with an Error when the call fails or is blocked. Calls still running at the end are cancelled.
- Each call is checked like a direct call: Lancet Guard may block it or ask a person.
- Optional first line: \`// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}\`
Globals: \`text(value)\`, \`image(dataUrlOrImageBlock)\`, \`console.log(...)\`, and \`return\` add output; \`exit()\` ends the script; \`store(key, value)\` and \`load(key)\` keep JSON across codemode calls in this conversation; \`ALL_TOOLS\` lists the tools a script can call.`;

/** Values scripts keep with `store(key, value)`, read back with `load(key)` in later scripts. */
export const CodemodeStoreDoc = defineDoc<{ values: Record<string, JsonValue> }>({
    kind: "pocket.codemode-store",
    version: 1,
    // A new base now and then, so that a cold read does not replay every change.
    checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ values: {} }),
});

/** One call a script made. `path`: the file it worked on, when it names one; Changes looks for writes. */
type CallRecord = {
    name: string;
    status: "running" | "ok" | "error" | "cancelled";
    path?: string;
    durationMs?: number;
    error?: string;
};
type CodemodeDetails = { calls: CallRecord[]; fullOutputPath?: string };

type BeforeTool = ToolHooks["beforeTool"];
type AfterTool = ToolHooks["afterTool"];

/** The `beforeTool` and `afterTool` handlers of the selected extensions, in the order the Harness runs them. */
function toolHooks(extensions: readonly Extension[]): { before: BeforeTool[]; after: AfterTool[] } {
    const before: BeforeTool[] = [];
    const after: AfterTool[] = [];

    for (const extension of extensions) {
        for (const registration of extension.hooks ?? []) {
            if (registration.task !== ToolTask.definition.name) {
                continue;
            }

            const handlers = registration.handlers as Partial<ToolHooks>;

            if (handlers.beforeTool !== undefined) {
                before.push(handlers.beforeTool.bind(handlers));
            }

            if (handlers.afterTool !== undefined) {
                after.push(handlers.afterTool.bind(handlers));
            }
        }
    }

    return { before, after };
}

function parked(returned: ToolExecutionResult | ToolPark): returned is ToolPark {
    return returned.kind !== undefined;
}

/** A result's text as the model would read it: text parts, then its diagnostics. */
function resultText(result: ToolExecutionResult, diagnostics: readonly ToolDiagnostic[]): string {
    const parts = (result.output ?? []).flatMap((part) =>
        part.type === "text" ? [part.text] : [],
    );

    for (const diagnostic of [...diagnostics, ...(result.diagnostics ?? [])]) {
        parts.push(diagnostic.message);
    }

    return parts.join("\n");
}

function bound(text: string, retain: "head" | "tail"): string {
    if (text.length <= MAX_NESTED_CHARS) {
        return text;
    }

    const note = `[${text.length - MAX_NESTED_CHARS} characters not shown]`;

    return retain === "tail"
        ? `${note}\n${text.slice(-MAX_NESTED_CHARS)}`
        : `${text.slice(0, MAX_NESTED_CHARS)}\n${note}`;
}

/** Like the script's `text()`: strings as they are, anything else as JSON. */
function valueText(value: unknown): string {
    return typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
}

function formatError(
    result: Extract<CodemodeResult, { ok: false }>,
    calls: readonly CallRecord[],
): string {
    const { error } = result;
    const head =
        error.kind === "script"
            ? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`)
            : error.kind === "timeout"
              ? `Script timed out: ${error.message}`
              : error.kind === "aborted"
                ? `Script aborted: ${error.message}`
                : `Script sandbox failed: ${error.message}`;
    const summary =
        calls.length === 0
            ? "No tool calls were made."
            : `Tool calls made before the failure (they are not undone): ${calls.map((call) => `${call.name} (${call.status})`).join(", ")}`;

    return `${head}\n\n${summary}`;
}

type OutputItem =
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Durable returns a program's value, or the bounded text/image parts for a tool without an output schema. */
function nestedOutput({
    structured,
    structuredOutput: value,
}: NestedToolExecutionResult): OutputItem[] {
    if (value === undefined) {
        return [];
    }

    if (structured || typeof value === "string") {
        return [{ type: "text", text: valueText(value) }];
    }

    const parts: JsonValue[] = Array.isArray(value) ? value : [value];

    return parts.filter(
        (part): part is OutputItem =>
            part !== null &&
            typeof part === "object" &&
            !Array.isArray(part) &&
            ((part.type === "text" && typeof part.text === "string") ||
                (part.type === "image" &&
                    typeof part.data === "string" &&
                    typeof part.mimeType === "string")),
    );
}

/** Keep the start and end of text over the budget; the whole text goes to a temporary file the agent can read. */
async function budget(
    items: OutputItem[],
    maxTokens: number,
): Promise<{ items: OutputItem[]; fullOutputPath?: string }> {
    const texts = items.flatMap((item) => (item.type === "text" ? [item.text] : []));
    const combined = texts.join("\n");
    const limit = maxTokens * CHARS_PER_TOKEN;

    if (combined.length <= limit) {
        return { items };
    }

    const head = combined.slice(0, Math.floor(limit / 2));
    const tail = combined.slice(-(limit - head.length));
    let text = `Warning: output truncated (about ${Math.ceil(combined.length / CHARS_PER_TOKEN)} tokens, ${combined.split("\n").length} lines)\n\n${head}\n… ${Math.ceil((combined.length - limit) / CHARS_PER_TOKEN)} tokens not shown …\n${tail}`;
    const path = join(tmpdir(), `pi-pocket-codemode-${randomBytes(8).toString("hex")}.txt`);

    try {
        await writeFile(path, combined, { mode: 0o600 });
        text += `\n\n[Full output: ${path} (read it with offset and limit)]`;
    } catch (error) {
        text += `\n\n[Could not save the full output: ${describe(error)}]`;

        return {
            items: [{ type: "text", text }, ...items.filter((item) => item.type === "image")],
        };
    }

    return {
        items: [{ type: "text", text }, ...items.filter((item) => item.type === "image")],
        fullOutputPath: path,
    };
}

/** The Only section: each tool that only scripts can call, smallest first within the budget as Pi does, then names. */
function listing(tools: readonly ToolRegistration[]): string | undefined {
    if (tools.length === 0) {
        return undefined;
    }

    const entries = tools.map(
        (tool) =>
            `## ${tool.name}\n${tool.description}\nParameters (JSON Schema): ${JSON.stringify(tool.parameters)}`,
    );
    const shown = new Set<string>();
    let left = INLINE_BUDGET;

    for (const entry of [...entries].sort((a, b) => a.length - b.length)) {
        if (entry.length > left) {
            break;
        }

        left -= entry.length;
        shown.add(entry);
    }

    const rest = tools.filter((_, at) => !shown.has(entries[at]!)).map((tool) => tool.name);

    return [
        ONLY_GUIDE,
        ...entries.filter((entry) => shown.has(entry)),
        ...(rest.length === 0 ? [] : [`Also callable, not listed: ${rest.join(", ")}`]),
    ].join("\n\n");
}

export default function createCodemode(host: Host, web?: Web) {
    web?.settings([
        {
            name: "mode",
            label: "Mode",
            description:
                "On: Pi calls its tools directly or from scripts. Only: Pi calls them only from scripts.",
            type: "choice",
            default: "on",
            choices: [
                { value: "on", label: "On" },
                { value: "only", label: "Only" },
            ],
        },
    ]);
    const only = () => web?.setting("mode") === "only";

    // Tool search asks it, to send the tools it loads through codemode.
    web?.provide({ only }, { capability: "codemode" });

    // Modules reload into the running server before its host changes: until a restart, Only hides nothing.
    const toolNames = host.toolNames as Host["toolNames"] | undefined;

    /**
     * Only mode: each other tool is for scripts alone, also one that waits for tool search or that a conversation
     * loaded. The names come at each resolve, so later modules count too.
     */
    const hide = () =>
        (toolNames?.() ?? [])
            .filter((name) => !DECLARED.has(name))
            .map((name) =>
                wrapTool({ name } as ToolRegistration, (tool) =>
                    tool.callers === undefined ? { ...tool, callers: ["tools"] } : tool,
                ),
            );

    const codemode = defineTool({
        name: CODEMODE_TOOL,
        description: DESCRIPTION,
        parameters: obj({ code: str({ description: "Raw JavaScript source." }) }, { open: true }),
        // A script's nested calls (bash, writes) are not safe to run twice.
        replay: "unsafe",
        execute: async (args, api: ToolExecutionApi<CodemodeDetails>, context) => {
            const started = performance.now();
            const { code, options } = parseCodemodeSource(args.code);
            const agent = await api.agent(context);
            // Every tool a tool may call, those that wait to be searched for (`tool-search.ts`) too.
            const callable = agent.callable.filter(
                (tool) => tool.name !== CODEMODE_TOOL,
            ) as ToolRegistration[];
            const hooks = toolHooks(agent.extensions);
            const offered = new Set(agent.tools.map((tool) => tool.name));
            // A tool that is not offered reaches the model only here: its images go to the result.
            const images: OutputItem[] = [];
            const calls: CallRecord[] = [];
            const publish = () =>
                void api
                    .details({ calls: calls.map((call) => ({ ...call })) }, context)
                    .catch(() => {});
            let next = 0;
            let stopCounting: (() => void) | undefined;

            /** One call from the script: the steps of a direct call, with its own memos and its own output. */
            const nested = async (
                tool: ToolRegistration,
                input: unknown,
                signal: AbortSignal,
            ): Promise<string> => {
                // Over a cap, a new call is refused: the script gets the error, and calls under way go on.
                if (next >= MAX_SCRIPT_CALLS) {
                    throw new Error(
                        `This script made ${String(MAX_SCRIPT_CALLS)} tool calls, the most one script can make. Split the work into more scripts.`,
                    );
                }

                const n = ++next;
                const call = {
                    type: "toolCall",
                    id: `${api.callId}/${n}`,
                    name: tool.name,
                    arguments: (input ?? {}) as JsonObject,
                } satisfies ToolCall;
                const record: CallRecord = { name: tool.name, status: "running" };

                calls.push(record);
                publish();
                const callStarted = performance.now();
                const scope = withAbortSignal(signal, context);
                // Memos are per task; a script makes many calls in one task, so each call gets its own names.
                const memo = ((name: string, ...rest: unknown[]) =>
                    (api.memo as (...all: unknown[]) => unknown)(
                        `codemode/${n}/${name}`,
                        ...rest,
                    )) as ToolExecutionApi["memo"];
                // A tool's api cannot read the conversation's entries: hooks get them for a model's calls only.
                const noEntries = (): Promise<never> =>
                    Promise.reject(new Error("A hook cannot read entries in a codemode call"));
                // The nested call's own id, as its tool gets: a hook that keys on the call keys on this one.
                const hookApi: HookApi = {
                    ...api,
                    callId: call.id,
                    memo,
                    entry: noEntries,
                    entries: noEntries,
                } as HookApi;
                const check = (value: unknown): JsonObject =>
                    validateToolArguments(tool, {
                        ...call,
                        arguments: value as JsonObject,
                    }) as JsonObject;

                const finish = (
                    result: ToolExecutionResult,
                    diagnostics: readonly ToolDiagnostic[],
                ) => {
                    const text = bound(
                        resultText(result, diagnostics),
                        tool.outputLimits?.retain ?? "head",
                    );

                    if (result.isError === true) {
                        throw new Error(text || `Tool ${tool.name} failed`);
                    }

                    if (!offered.has(tool.name)) {
                        for (const part of result.output ?? []) {
                            if (part.type === "image" && images.length < MAX_NESTED_IMAGES) {
                                images.push(part);
                            }
                        }
                    }

                    record.status = "ok";

                    return text;
                };

                try {
                    if ((tool as ToolRegistration & ToolOptions).codemode === "durable") {
                        // Durable owns the child's task, hooks and cancellation. Never run the manual hooks too.
                        scope.abortSignal?.throwIfAborted();
                        const child = await api.executeTool(tool.name, call.arguments, scope, {
                            key: `script-${n}`,
                            progress: false,
                        });

                        scope.abortSignal?.throwIfAborted();

                        if (typeof child.subject?.path === "string") {
                            record.path = child.subject.path;
                        }

                        return finish(
                            { output: nestedOutput(child), isError: child.isError },
                            child.diagnostics,
                        );
                    }

                    let callArgs = check(
                        tool.prepareArguments === undefined
                            ? call.arguments
                            : tool.prepareArguments(call.arguments),
                    );

                    for (const before of hooks.before) {
                        let decision: Awaited<ReturnType<BeforeTool>>;

                        try {
                            decision = await before(
                                { ...call, arguments: callArgs },
                                hookApi,
                                scope,
                            );
                        } catch (error) {
                            if (scope.abortSignal?.aborted) {
                                throw error;
                            }

                            throw new Error(`Tool call blocked: ${describe(error)}`);
                        }

                        if (decision?.block !== undefined) {
                            throw new Error(`Tool call blocked: ${decision.block}`);
                        }

                        // A direct call parks until the gate's wake; a script cannot wait for it, so the call does not run.
                        if (decision?.sleep !== undefined) {
                            throw new Error(
                                `Tool call blocked: a hook holds this ${tool.name} call back until later, which a codemode script cannot wait for: call it directly`,
                            );
                        }

                        if (decision?.arguments !== undefined) {
                            callArgs = decision.arguments;
                        }
                    }

                    callArgs = check(callArgs);

                    if (typeof callArgs.path === "string") {
                        record.path = callArgs.path;
                    }

                    const decoder = new TextDecoder();
                    const output: string[] = [];
                    const diagnostics: ToolDiagnostic[] = [];
                    const toolApi: ToolExecutionApi = {
                        ...api,
                        callId: call.id,
                        memo,
                        output: (chunk) =>
                            void output.push(
                                typeof chunk === "string"
                                    ? chunk
                                    : decoder.decode(chunk, { stream: true }),
                            ),
                        diagnostic: (diagnostic) => void diagnostics.push(diagnostic),
                        // The script gets text; a nested call's details stay with it.
                        details: async () => {},
                    };

                    // The script may have ended (or timed out) while the hooks ran: a call it no longer waits for
                    // does not start, as it is reported cancelled.
                    scope.abortSignal?.throwIfAborted();
                    const returned = await tool.execute(callArgs, toolApi, scope);

                    if (parked(returned)) {
                        // Clean up what the park started: the script cannot wait for its wake.
                        await tool
                            .cancel?.(
                                callArgs,
                                {
                                    ...toolApi,
                                    checkpoint: returned.checkpoint,
                                },
                                scope,
                            )
                            .catch(() => {});

                        throw new Error(
                            `Tool ${tool.name} waits to be woken, which a codemode script cannot do: call it directly`,
                        );
                    }

                    let result: ToolExecutionResult = returned;

                    if (result.output === undefined) {
                        result = {
                            ...result,
                            output: [{ type: "text", text: output.join("") + decoder.decode() }],
                        };
                    }

                    for (const after of hooks.after) {
                        result =
                            (await after(
                                { ...call, arguments: callArgs },
                                result,
                                hookApi,
                                scope,
                            )) ?? result;
                    }

                    return finish(result, diagnostics);
                } catch (error) {
                    record.status = signal.aborted ? "cancelled" : "error";
                    record.error = describe(error).slice(0, 500);

                    throw error;
                } finally {
                    record.durationMs = Math.round(performance.now() - callStarted);
                    publish();
                }
            };

            const sandbox = new CodemodeSandbox({
                tools: callable.map((tool) => ({
                    name: tool.name,
                    description: tool.description,
                    inputSchema: tool.parameters as Record<string, unknown>,
                    outputSchema: { type: "string" },
                    execute: (input, { signal }) => nested(tool, input, signal),
                })),
                timeoutMs: options.timeoutMs ?? Number.POSITIVE_INFINITY,
                memoryLimitBytes: MEMORY_LIMIT_BYTES,
            });
            const stored =
                (await api.snapshot(CodemodeStoreDoc, api.conversationId, context))?.values ?? {};
            let result: CodemodeResult;

            try {
                // Before each card of this script's calls: past the cap, the request fails and its call is blocked.
                stopCounting = host.approvals?.limit?.(
                    api,
                    MAX_SCRIPT_APPROVALS,
                    `This script's calls asked for ${String(MAX_SCRIPT_APPROVALS)} approvals, the most one script can ask for. Split the work into more scripts.`,
                );
                result = await sandbox.execute(code, {
                    ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
                    store: stored,
                });
            } finally {
                stopCounting?.();
                await sandbox.close();
            }

            for (const call of calls) {
                if (call.status === "running") {
                    call.status = "cancelled";
                }
            }

            const items: OutputItem[] = result.output.map((item) =>
                item.type === "text" ? { type: "text", text: item.text } : item,
            );

            if (result.ok) {
                const { set, delete: removed } = result.storeWrites;

                if (Object.keys(set).length > 0 || removed.length > 0) {
                    await api.commit(async (tx) => {
                        const doc = await tx.doc(CodemodeStoreDoc, api.conversationId);

                        for (const key of removed) {
                            delete doc.values[key];
                        }

                        for (const [key, value] of Object.entries(set)) {
                            doc.values[key] = value as JsonValue;
                        }
                    }, context);
                }

                if (result.value !== undefined) {
                    items.push({ type: "text", text: valueText(result.value) });
                }
            } else {
                items.push({ type: "text", text: `Script error:\n${formatError(result, calls)}` });
            }

            items.push(...images);
            const shown = await budget(items, options.maxOutputTokens ?? MAX_OUTPUT_TOKENS);
            const header = `${result.ok ? "Script completed" : "Script failed"}\nWall time ${((performance.now() - started) / 1000).toFixed(1)} seconds\nOutput:\n`;

            return {
                output: [{ type: "text", text: header }, ...shown.items],
                details: {
                    calls,
                    ...(shown.fullOutputPath === undefined
                        ? {}
                        : { fullOutputPath: shown.fullOutputPath }),
                },
                ...(result.ok ? {} : { isError: true }),
            };
        },
    });

    return defineExtension({
        name: "pocket-codemode",
        tools: [codemode],
        get wraps() {
            return only() ? hide() : [];
        },
        sections: [
            section("codemode", ({ agent }) => {
                if (only() && agent.tools.some((tool) => tool.name === CODEMODE_TOOL)) {
                    const search = agent.tools.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME);

                    return listing(
                        // A tool that waits shows in the tool search section, where there is one.
                        agent.callable.filter(
                            (tool) =>
                                tool.name !== CODEMODE_TOOL &&
                                tool.callers?.includes("model") === false &&
                                (tool.deferred !== true || !search),
                        ),
                    );
                }

                const names = agent.tools
                    .map((tool) => tool.name)
                    .filter((name) => name !== CODEMODE_TOOL);

                if (
                    !agent.tools.some((tool) => tool.name === CODEMODE_TOOL) ||
                    names.length === 0
                ) {
                    return undefined;
                }

                return `Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output${names.includes("subagent") ? ", for example to start several subagents at once" : ""}.`;
            }),
        ],
    });
}
