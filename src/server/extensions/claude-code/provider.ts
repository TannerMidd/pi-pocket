/**
 * Claude models on the person's own Claude plan, through the Claude Code that they installed and signed in to. Pi
 * Pocket starts that program and asks it (`claude auth status`, `claude -p`): it never sees or stores its sign-in, and
 * has no sign-in of its own. Each session has one open process (`process.ts`), which keeps Anthropic's prompt cache: a
 * new process gets the history again, and the first request of it is paid without the cache.
 */
import { execFile, spawn } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import {
    type Api,
    type AssistantMessage,
    type AssistantMessageEventStream,
    calculateCost,
    collapseSystemMessages,
    createAssistantMessageEventStream,
    createProvider,
    getInitialSystemMessage,
    getSystemMessageText,
    type Message,
    type Model,
    type Provider,
    type SimpleStreamOptions,
    type ToolCall,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import { transformMessages } from "@earendil-works/pi-ai/api/transform-messages";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { ProviderUsage, UsageLimit } from "pi-pocket";
import { askedLimits, toldLimits } from "./limits.ts";
import {
    BARE_ARGS,
    claudeEnv,
    ClaudeProcess,
    type Item,
    type Launch,
    removeFolder,
    TOOL_PREFIX,
    ToolServer,
} from "./process.ts";

export const CLAUDE_CODE = "claude-code";

/** Anthropic keeps the prompt cache of a plan for an hour: after that, an open process saves nothing. */
const IDLE_MS = 60 * 60_000;

/** What is left of the plan comes just after an answer: a process that ends with it stays for that. */
const LAST_WORD_MS = 200;

/** How many processes may rest at once, each with about 150 MB, unless the owner chose another number. */
export const RESTING = 4;
/** The first version with `claude auth status`. An older one takes those words for a prompt, and asks a model. */
const OLDEST = "2.1.41";
const STATUS_MS = 15_000;
const ASK_MS = 30_000;

/**
 * Where a model request comes from: its conversation and that one's session, the folder it works in when that is on this
 * computer, and whether its run goes on (its tool can take longer than a process may rest).
 */
export type Place = {
    conversation: number;
    session: number;
    cwd: string | undefined;
    running: () => boolean;
};

type Options = {
    /** A folder for this one alone, for the files each process is started with. */
    dir: string;
    /** The environment for a program that Pi Pocket starts. */
    env: () => NodeJS.ProcessEnv;
    /** The conversation that sends requests under a provider session id. */
    placeOf: (sessionId: string) => Promise<Place | undefined>;
    /** How many processes may rest at once. */
    resting: () => number;
    /** What an answer told of the plan's limits. */
    told: (limits: UsageLimit[]) => void;
};

type Open = { process: ClaudeProcess; place: Place | undefined; idle?: NodeJS.Timeout };

/** A conversation's number, or a symbol for a request of no conversation, whose process ends with its answer. */
type Key = number | symbol;

/** A row of the model list that Claude Code gives (`ModelInfo` in the documents of Anthropic's Agent SDK). */
type ModelInfo = {
    value: string;
    resolvedModel?: string;
    displayName: string;
    supportedEffortLevels?: string[];
};

/** What a short command of Claude Code prints. */
function output(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
    return new Promise((resolve) => {
        execFile(command, args, { env, timeout: STATUS_MS, windowsHide: true }, (_error, stdout) =>
            resolve(stdout),
        );
    });
}

/** Where a `claude` can be: on PATH, or where its installers put it, for a Pi Pocket that a desktop started. */
function places(): string[] {
    const given = process.env.PI_POCKET_CLAUDE;

    if (given !== undefined) {
        return given.split(delimiter);
    }

    const windows = process.platform === "win32";
    const folders = [
        ...(process.env.PATH ?? "").split(delimiter),
        join(homedir(), ".local", "bin"),
        ...(windows ? [] : ["/opt/homebrew/bin", "/usr/local/bin"]),
    ];
    // npm's `claude.cmd` only starts this one, and a shell between would change the arguments.
    const names = windows
        ? ["claude.exe", join("node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")]
        : ["claude"];

    return folders
        .filter((folder) => folder !== "")
        .flatMap((folder) => names.map((name) => join(folder, name)));
}

/**
 * The person's `claude`: the first that is new enough, as a computer can have several. `old` is the version of one that
 * is not, or empty when it does not say. Nothing but `--version` runs before that is known.
 */
async function findClaude(env: NodeJS.ProcessEnv): Promise<{ command?: string; old?: string }> {
    let old: string | undefined;

    for (const command of new Set(places())) {
        const runs = await access(command, constants.X_OK).then(
            () => true,
            () => false,
        );

        if (runs) {
            const said = await output(command, ["--version"], env);
            const version = /^\d+\.\d+\.\d+/.exec(said)?.[0] ?? "";

            if (version.localeCompare(OLDEST, "en", { numeric: true }) >= 0) {
                return { command };
            }

            old ||= version;
        }
    }

    return old === undefined ? {} : { old };
}

/** What Claude Code answers to a question about itself (a control request): no model is asked. */
function ask<T>(
    command: string,
    env: NodeJS.ProcessEnv,
    request: object,
    signal: AbortSignal,
): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, BARE_ARGS, {
            cwd: homedir(),
            env,
            windowsHide: true,
            stdio: ["pipe", "pipe", "ignore"],
            signal: AbortSignal.any([signal, AbortSignal.timeout(ASK_MS)]),
        });

        child.once("error", reject);
        child.once("close", () => resolve(undefined));
        child.stdin.on("error", () => {});
        child.stdin.write(
            `${JSON.stringify({ type: "control_request", request_id: "pi-pocket", request })}\n`,
        );
        createInterface({ input: child.stdout }).on("line", (text) => {
            let line: { type?: string; response?: { response?: T } };

            try {
                line = JSON.parse(text) as typeof line;
            } catch {
                return;
            }

            if (line.type === "control_response") {
                resolve(line.response?.response);
                child.kill();
            }
        });
    });
}

/** The models that the person's plan has, as Claude Code lists them. */
async function listModels(
    command: string,
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
): Promise<ModelInfo[]> {
    const said = await ask<{ models?: ModelInfo[] }>(
        command,
        env,
        { subtype: "initialize" },
        signal,
    );

    if (!said?.models?.length) {
        throw new Error("Claude Code gave no list of models.");
    }

    return said.models;
}

/** Pi's model for a row: what Pi knows of the Anthropic model that it is now, under Claude Code's own name for it. */
function toModel(info: ModelInfo): Model<Api> {
    const anthropic = (info.resolvedModel ?? info.value).replace(/\[1m\]$/, "");
    const known = getBuiltinModels("anthropic").find((model) => model.id === anthropic);
    const levels = info.supportedEffortLevels ?? [];
    // The older models have the large window only under a name that asks for it.
    const large = `${info.value} ${info.resolvedModel ?? ""}`.includes("[1m]");
    const small = /-4-[0-6](?:-|$)/.test(anthropic) && !large;

    return {
        id: info.value,
        name: known?.name ?? info.displayName,
        api: CLAUDE_CODE,
        provider: CLAUDE_CODE,
        baseUrl: "",
        reasoning: levels.length > 0,
        thinkingLevelMap: {
            // Claude Code has no switch for it.
            off: null,
            minimal: null,
            ...Object.fromEntries(
                ["low", "medium", "high", "xhigh", "max"].map((level) => [
                    level,
                    levels.includes(level) ? level : null,
                ]),
            ),
        },
        input: ["text", "image"],
        cost: known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: small ? 200_000 : (known?.contextWindow ?? 200_000),
        maxTokens: known?.maxTokens ?? 64_000,
        ...(known?.inputLimits === undefined ? {} : { inputLimits: known.inputLimits }),
    };
}

type Part = { type: string; text?: string; data?: string; mimeType?: string };

/** Text and images in Anthropic's shape. It refuses empty text, and images in a failed tool's result. */
function toBlocks(content: string | readonly Part[], images = true): Record<string, unknown>[] {
    const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;

    return parts.flatMap((part): Record<string, unknown>[] => {
        if (part.type === "image") {
            const { data, mimeType: media_type } = part as Part;

            return images
                ? [{ type: "image", source: { type: "base64", media_type, data } }]
                : [{ type: "text", text: "(image left out)" }];
        }

        return part.text?.trim() ? [{ type: "text", text: part.text.toWellFormed() }] : [];
    });
}

function answerItem(message: AssistantMessage): Item {
    return {
        role: "assistant",
        model: message.responseModel ?? message.model,
        content: message.content.flatMap((block): Record<string, unknown>[] => {
            if (block.type === "text") {
                return toBlocks([block]);
            }

            if (block.type === "toolCall") {
                return [
                    {
                        type: "tool_use",
                        id: block.id,
                        name: TOOL_PREFIX + block.name,
                        input: block.arguments,
                    },
                ];
            }

            // Anthropic refuses thinking that it did not sign.
            if (!block.thinkingSignature) {
                return [];
            }

            return [
                block.redacted === true
                    ? { type: "redacted_thinking", data: block.thinkingSignature }
                    : {
                          type: "thinking",
                          thinking: block.thinking,
                          signature: block.thinkingSignature,
                      },
            ];
        }),
    };
}

/** Pi's history as Claude Code takes it: people's messages and tool results between two answers are one message. */
function toItems(messages: readonly Message[], model: Model<Api>): Item[] {
    const items: Item[] = [];

    const add = (item: Item) => {
        const last = items.at(-1);

        if (item.content.length === 0) {
            return;
        }

        if (last?.role === "user" && item.role === "user") {
            last.content.push(...item.content);
        } else {
            items.push(item);
        }
    };

    for (const message of transformMessages([...messages], model, (id) =>
        id.replace(/[^\w-]/g, "_").slice(0, 64),
    )) {
        if (message.role === "assistant") {
            add(answerItem(message));
        } else if (message.role === "toolResult") {
            const content = toBlocks(message.content, !message.isError);

            add({
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: message.toolCallId,
                        content:
                            content.length > 0 ? content : [{ type: "text", text: "(no output)" }],
                        is_error: message.isError,
                    },
                ],
            });
        } else if (message.role === "user") {
            add({ role: "user", content: toBlocks(message.content) });
        }
    }

    return items;
}

type NativeUsage = {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_creation?: { ephemeral_1h_input_tokens?: number };
};

/** An event of Anthropic's message stream, which Claude Code passes on as it is. */
type StreamEvent = {
    type?: string;
    index?: number;
    message?: { id?: string; model?: string; usage?: NativeUsage };
    content_block?: { type: string; id?: string; name?: string; data?: string };
    delta?: {
        text?: string;
        thinking?: string;
        signature?: string;
        partial_json?: string;
        stop_reason?: string;
    };
    usage?: NativeUsage;
};

/** Puts Anthropic's events into Pi's answer, and tells `stream` about each. */
function reader(model: Model<Api>, answer: AssistantMessage, stream: AssistantMessageEventStream) {
    /** Where each of Anthropic's blocks is in Pi's answer. */
    const places = new Map<number, number>();
    const json = new Map<number, string>();

    const count = (usage: NativeUsage | undefined) => {
        const own = answer.usage;

        own.input = usage?.input_tokens ?? own.input;
        own.output = usage?.output_tokens ?? own.output;
        own.cacheRead = usage?.cache_read_input_tokens ?? own.cacheRead;
        own.cacheWrite = usage?.cache_creation_input_tokens ?? own.cacheWrite;
        own.cacheWrite1h =
            usage?.cache_creation?.ephemeral_1h_input_tokens ?? own.cacheWrite1h ?? 0;
        own.totalTokens = own.input + own.output + own.cacheRead + own.cacheWrite;
        calculateCost(model, own);
    };

    return (event: StreamEvent) => {
        const { type, delta, content_block: opened } = event;

        if (type === "message_start") {
            answer.responseId = event.message?.id;
            answer.responseModel = event.message?.model;
            count(event.message?.usage);

            return;
        }

        if (type === "message_delta") {
            answer.rawStopReason = delta?.stop_reason ?? answer.rawStopReason;
            count(event.usage);

            return;
        }

        if (event.index === undefined) {
            return;
        }

        if (type === "content_block_start" && opened !== undefined) {
            const contentIndex = answer.content.length;

            if (opened.type === "text") {
                answer.content.push({ type: "text", text: "" });
                stream.push({ type: "text_start", contentIndex, partial: answer });
            } else if (opened.type === "thinking") {
                answer.content.push({ type: "thinking", thinking: "", thinkingSignature: "" });
                stream.push({ type: "thinking_start", contentIndex, partial: answer });
            } else if (opened.type === "redacted_thinking") {
                answer.content.push({
                    type: "thinking",
                    thinking: "",
                    thinkingSignature: opened.data ?? "",
                    redacted: true,
                });
                stream.push({ type: "thinking_start", contentIndex, partial: answer });
            } else if (opened.type === "tool_use") {
                const name = opened.name ?? "";

                answer.content.push({
                    type: "toolCall",
                    id: opened.id ?? "",
                    name: name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name,
                    arguments: {},
                });
                json.set(event.index, "");
                stream.push({ type: "toolcall_start", contentIndex, partial: answer });
            } else {
                return;
            }

            places.set(event.index, contentIndex);

            return;
        }

        const contentIndex = places.get(event.index);
        const block = contentIndex === undefined ? undefined : answer.content[contentIndex];

        if (contentIndex === undefined || block === undefined) {
            return;
        }

        const at = { contentIndex, partial: answer };

        if (type === "content_block_delta") {
            if (block.type === "text" && delta?.text !== undefined) {
                block.text += delta.text;
                stream.push({ type: "text_delta", delta: delta.text, ...at });
            } else if (block.type === "thinking") {
                block.thinking += delta?.thinking ?? "";
                block.thinkingSignature =
                    (block.thinkingSignature ?? "") + (delta?.signature ?? "");

                if (delta?.thinking !== undefined) {
                    stream.push({ type: "thinking_delta", delta: delta.thinking, ...at });
                }
            } else if (delta?.partial_json !== undefined) {
                json.set(event.index, json.get(event.index) + delta.partial_json);
                stream.push({ type: "toolcall_delta", delta: delta.partial_json, ...at });
            }
        } else if (type === "content_block_stop") {
            if (block.type === "text") {
                stream.push({ type: "text_end", content: block.text, ...at });
            } else if (block.type === "thinking") {
                stream.push({ type: "thinking_end", content: block.thinking, ...at });
            } else {
                block.arguments = JSON.parse(
                    json.get(event.index) || "{}",
                ) as ToolCall["arguments"];
                stream.push({ type: "toolcall_end", toolCall: block, ...at });
            }
        }
    };
}

export class ClaudeCode {
    readonly provider: Provider;
    /** What is left of the plan, as Claude Code's own `/usage` has it. */
    readonly usage: ProviderUsage = {
        available: () => this.#onPlan,
        ask: async (signal) => {
            if (this.#command === undefined) {
                return [];
            }

            const said = await ask<{ rate_limits?: Record<string, unknown> | null }>(
                this.#command,
                this.#env(),
                // `skip_behaviors`: no reading of the week's transcripts for it.
                { subtype: "get_usage", skip_behaviors: true },
                signal,
            );

            return askedLimits(said?.rate_limits);
        },
    };
    readonly #options: Options;
    readonly #server = new ToolServer();
    /** Every open process. */
    readonly #open = new Map<Key, Open>();
    /** The `claude` that is used. */
    #command: string | undefined;
    #plan: string | undefined;
    /** Signed in with an API key of Anthropic's Console, not with a plan. */
    #byKey = false;
    #signedIn = false;
    /** Signed in to a plan, which has limits. Undefined: Claude Code did not say. */
    #onPlan: boolean | undefined;
    /** What keeps its models from use, and what to do, in one line. */
    #problem: string | undefined;
    /** The requests that have no answer yet. */
    #requests = 0;
    #retired = false;

    constructor(options: Options) {
        this.#options = options;
        // What a server that crashed left.
        removeFolder(options.dir);

        const answer = (
            model: Model<Api>,
            context: TranscriptContext,
            given?: SimpleStreamOptions,
        ) => this.#stream(model, context, given);

        this.provider = createProvider<Api>({
            id: CLAUDE_CODE,
            name: "Claude Code",
            auth: {
                apiKey: {
                    name: "Claude Code",
                    // As `check` found it: Pi asks often, and each question to Claude Code starts a process.
                    check: () =>
                        Promise.resolve(
                            this.#signedIn
                                ? { type: "oauth" as const, source: this.#plan ?? "Claude Code" }
                                : undefined,
                        ),
                    resolve: () => Promise.resolve({ auth: {}, source: "Claude Code" }),
                },
            },
            models: [],
            fetchModels: async ({ signal }) => {
                const command = this.#command;

                if (!this.#signedIn || command === undefined) {
                    return [];
                }

                try {
                    const rows = await listModels(command, this.#env(), signal);

                    // The default is most often a second name for another row.
                    return rows
                        .filter(
                            (row) =>
                                row.value !== "default" ||
                                !rows.some(
                                    (each) =>
                                        each !== row && each.resolvedModel === row.resolvedModel,
                                ),
                        )
                        .map(toModel);
                } catch (error) {
                    this.#problem =
                        "Signed in, but Claude Code gave no list of models. Update it: claude update";

                    throw error;
                }
            },
            api: { [CLAUDE_CODE]: { stream: answer, streamSimple: answer } },
        });
    }

    /** Why its models cannot be used, and what to do. */
    get problem(): string | undefined {
        return this.#problem;
    }

    /** The line of its row, when the usual one would leave something out. */
    get about(): string | undefined {
        return (
            this.#problem ??
            (this.#byKey
                ? "Signed in with an API key: use is billed to it. For your plan, run: claude auth login"
                : undefined)
        );
    }

    #env(): NodeJS.ProcessEnv {
        return claudeEnv(this.#options.env());
    }

    /**
     * Ask Claude Code whether the person is signed in, and how. Returns whether its models must be listed again: that
     * changed since the last time, or there are none yet.
     */
    async check(): Promise<boolean> {
        const kind = () => `${this.#signedIn} ${this.#byKey} ${this.#plan}`;
        const was = kind();
        const env = this.#env();
        const { command, old } = await findClaude(env);
        const said = command === undefined ? "" : await output(command, ["auth", "status"], env);

        let status:
            { loggedIn?: boolean; authMethod?: string; subscriptionType?: string } | undefined;

        try {
            status = JSON.parse(said) as typeof status;
        } catch {
            // Said below.
        }

        const { subscriptionType: plan } = status ?? {};

        this.#command = command;
        this.#signedIn = status?.loggedIn === true;
        this.#byKey = this.#signedIn && /^api_key/.test(status?.authMethod ?? "");
        this.#onPlan = status?.loggedIn === undefined ? undefined : this.#signedIn && !this.#byKey;
        this.#plan =
            plan && !this.#byKey ? `Claude ${plan[0]!.toUpperCase()}${plan.slice(1)}` : undefined;
        this.#problem = this.#signedIn
            ? undefined
            : old !== undefined
              ? `Claude Code ${old || "here"} is too old or does not start. Install it again: code.claude.com/docs/en/setup`
              : command === undefined
                ? "Install Claude Code (claude.com/claude-code) on this computer, then run: claude auth login"
                : status?.loggedIn === false
                  ? "Not signed in. Run on this computer: claude auth login"
                  : "Claude Code does not say whether you are signed in. Update it: claude update";

        return was !== kind() || (this.#signedIn && this.provider.getModels().length === 0);
    }

    /** End the processes of these conversations: stopped, archived, or gone. */
    end(which: (place: Place) => boolean): void {
        for (const [key, { place }] of [...this.#open]) {
            if (typeof key === "number" && place !== undefined && which(place)) {
                this.#end(key);
            }
        }
    }

    /** Another version has the requests from now on: what rests ends, and an answer on its way comes to its end first. */
    async retire(): Promise<void> {
        this.#retired = true;

        for (const [key, { process }] of [...this.#open]) {
            if (!process.busy) {
                this.#end(key);
            }
        }

        if (this.#requests === 0) {
            await this.close();
        }
    }

    async close(): Promise<void> {
        for (const key of [...this.#open.keys()]) {
            this.#end(key);
        }

        await this.#server.close();
        removeFolder(this.#options.dir);
    }

    #end(key: Key, process = this.#open.get(key)?.process): void {
        const open = this.#open.get(key);

        process?.end();

        // Another request of the conversation can have a new one by now.
        if (open?.process === process) {
            clearTimeout(open?.idle);
            this.#open.delete(key);
        }
    }

    /** The process for a request: the open one when it has this history, else a new one. */
    async #take(
        place: Place | undefined,
        launch: Launch,
        items: readonly Item[],
        signal: AbortSignal | undefined,
    ): Promise<[Key, ClaudeProcess]> {
        const conversation = place?.conversation;
        const open = conversation === undefined ? undefined : this.#open.get(conversation);

        if (
            JSON.stringify(open?.process.launch) === JSON.stringify(launch) &&
            open?.process.take(items) === true
        ) {
            clearTimeout(open.idle);

            return [conversation!, open.process];
        }

        // Before the first `check`, a run can go on after a restart.
        const env = this.#env();
        const command = (this.#command ??= (await findClaude(env)).command);

        if (command === undefined) {
            throw new Error("Claude Code is not installed on this computer.");
        }

        signal?.throwIfAborted();

        // A second request of a conversation at the same time gets a process for itself.
        const key =
            conversation === undefined || open?.process.busy === true ? Symbol() : conversation;
        const process = new ClaudeProcess(launch, this.#server, this.#options.dir, env, (info) =>
            this.#options.told(toldLimits(info)),
        );

        this.#end(key);
        this.#open.set(key, { process, place });

        try {
            await process.start(command);
        } catch (error) {
            this.#end(key, process);

            throw error;
        }

        return [key, process];
    }

    /** After an answer: the process of a conversation stays for as long as that saves anything. */
    #rest(key: Key): void {
        const open = this.#open.get(key);

        if (open === undefined || this.#retired) {
            this.#end(key);

            return;
        }

        if (typeof key === "symbol") {
            open.idle = setTimeout(() => this.#end(key), LAST_WORD_MS).unref();

            return;
        }

        this.#idle(key, open);
        // To the end: the first one rests longest.
        this.#open.delete(key);
        this.#open.set(key, open);

        const resting = [...this.#open].filter(
            ([each, { process }]) =>
                typeof each === "number" && !process.busy && !process.waitsForTools,
        );

        for (const [each] of resting.slice(0, -this.#options.resting())) {
            this.#end(each);
        }
    }

    #idle(key: number, open: Open): void {
        open.idle = setTimeout(() => {
            if (open.process.waitsForTools && open.place?.running() === true) {
                this.#idle(key, open);
            } else {
                this.#end(key);
            }
        }, IDLE_MS).unref();
    }

    #stream(
        model: Model<Api>,
        given: TranscriptContext,
        options: SimpleStreamOptions = {},
    ): AssistantMessageEventStream {
        const stream = createAssistantMessageEventStream();
        const answer: AssistantMessage = {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "pending",
            timestamp: Date.now(),
        };

        this.#requests++;
        void this.#answer(model, given, options, answer, stream)
            .then((reason) => {
                answer.stopReason = reason;
                stream.push({ type: "done", reason, message: answer });
            })
            .catch((error: unknown) => {
                const reason = options.signal?.aborted === true ? "aborted" : "error";

                answer.stopReason = reason;
                answer.errorMessage = error instanceof Error ? error.message : String(error);
                stream.push({ type: "error", reason, error: answer });
            })
            .finally(() => {
                stream.end();
                this.#requests--;

                if (this.#retired && this.#requests === 0) {
                    void this.close();
                }
            });

        return stream;
    }

    async #answer(
        model: Model<Api>,
        given: TranscriptContext,
        options: SimpleStreamOptions,
        answer: AssistantMessage,
        stream: AssistantMessageEventStream,
    ): Promise<"stop" | "length" | "toolUse"> {
        const { messages } = collapseSystemMessages(given);
        const first = getInitialSystemMessage(messages);
        const items = toItems(messages, model);
        const place =
            options.sessionId === undefined || options.cacheRetention === "none"
                ? undefined
                : await this.#options.placeOf(options.sessionId);
        const level = options.reasoning;
        const launch: Launch = {
            model: model.id,
            // Without thinking: the least that every model of Claude Code takes.
            effort: level === undefined ? "low" : (model.thinkingLevelMap?.[level] ?? level),
            system: first === undefined ? "" : getSystemMessageText(first),
            tools: (first?.toolsAdded ?? []).map((tool) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: { type: "object", ...(tool.parameters as object) },
            })),
            cwd: place?.cwd !== undefined && existsSync(place.cwd) ? place.cwd : undefined,
        };
        const [key, process] = await this.#take(place, launch, items, options.signal);
        let resets = "";

        stream.push({ type: "start", partial: answer });

        try {
            await process.ask(
                items,
                reader(model, answer, stream),
                (info) => {
                    // When a limit ends, in the words that `limits.ts` reads.
                    if (info.status === "rejected" && typeof info.resetsAt === "number") {
                        resets = ` (resets at ${new Date(info.resetsAt * 1000).toISOString()})`;
                    }
                },
                options.signal,
            );
        } catch (error) {
            this.#end(key, process);

            throw resets === "" ? error : new Error(`${(error as Error).message}${resets}`);
        }

        // As the next request will have it.
        process.answered(toItems([answer], model)[0]);
        this.#rest(key);

        switch (answer.rawStopReason) {
            case "tool_use":
                return "toolUse";
            case "max_tokens":
            case "model_context_window_exceeded":
                return "length";
            case "end_turn":
            case "stop_sequence":
            case "pause_turn":
                return "stop";
            default:
                throw new Error(
                    answer.rawStopReason === "refusal"
                        ? "The model refused to answer."
                        : `Claude Code stopped with ${answer.rawStopReason ?? "no reason"}.`,
                );
        }
    }
}
