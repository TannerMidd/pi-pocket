/**
 * One open `claude -p` process: the person's own, unmodified Claude Code. It gets one JSON line for each message on
 * stdin and prints one for each event on stdout (`--input-format stream-json`, `--output-format stream-json`). It has
 * none of its own tools, settings, hooks, or MCP servers. Its only tools are Pi's, from an MCP server here that runs
 * nothing: a tool call waits there until Pi ran the tool and asks the model to go on.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** A line of Claude Code's output. */
export type Line = {
    type?: string;
    subtype?: string;
    message?: { content?: unknown };
    [key: string]: unknown;
};

/** A message as Claude Code takes it: Anthropic's own shape. `model` is who wrote an answer. */
export type Item = {
    role: "user" | "assistant";
    content: Record<string, unknown>[];
    model?: string;
};

/** Remove a folder of files for a start. One that Windows still holds goes at the next start of the server. */
export function removeFolder(path: string): void {
    try {
        rmSync(path, { recursive: true, force: true });
    } catch {
        // Said above.
    }
}

export type ToolSpec = { name: string; description: string; inputSchema: unknown };

/** What a process is started with. Another model, effort, prompt, folder, or tool needs another process. */
export type Launch = {
    model: string;
    effort: string;
    system: string;
    tools: ToolSpec[];
    /** The folder the model is told; undefined for one that is not on this computer. */
    cwd: string | undefined;
};

/** The name of the MCP server that holds Pi's tools, and what Claude Code puts before their names. */
const SERVER = "pi";

export const TOOL_PREFIX = `mcp__${SERVER}__`;

/** How long Claude Code may take to start, or to take a message of the history. */
const STEP_MS = 60_000;
/** How long it may print nothing while the model answers. */
const QUIET_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const ALONE = "Claude Code went on by itself.";

/** Another account, provider, or address than the person's sign-in, and what a Claude Code around Pi Pocket set. */
const NOT_PASSED =
    /^(?:ANTHROPIC_|CLAUDECODE$|CLAUDE_CODE_(?:USE_|ENTRYPOINT|EXTRA_BODY|EFFORT_LEVEL|SESSION))/i;

/** The environment of each `claude`, from the one it is given: the person's sign-in counts, and nothing that would replace it. */
export function claudeEnv(given: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env = { ...given };

    for (const name of Object.keys(env)) {
        if (NOT_PASSED.test(name)) {
            delete env[name];
        }
    }

    return { ...env, DISABLE_AUTOUPDATER: "1" };
}

/** Options that leave a `claude -p` nothing but what it is given. */
export const BARE_ARGS = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--tools",
    "",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--permission-mode",
    "dontAsk",
];

/** The MCP server on this computer that every process asks for Pi's tools, each at its own secret path. */
export class ToolServer {
    readonly #processes = new Map<string, ClaudeProcess>();
    #server: Promise<Server> | undefined;

    async open(process: ClaudeProcess): Promise<string> {
        this.#server ??= new Promise((resolve, reject) => {
            const server = createServer((request, response) => {
                void this.#handle(request, response).catch(() => response.destroy());
            });

            // A tool can take hours.
            server.requestTimeout = 0;
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => resolve(server.unref()));
        });

        const { port } = (await this.#server).address() as AddressInfo;

        this.#processes.set(`/${process.id}`, process);

        return `http://127.0.0.1:${port}/${process.id}`;
    }

    forget(process: ClaudeProcess): void {
        this.#processes.delete(`/${process.id}`);
    }

    async close(): Promise<void> {
        const server = await this.#server?.catch(() => undefined);

        server?.close();
        server?.closeAllConnections();
    }

    async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const process = this.#processes.get(request.url ?? "");

        if (process === undefined || request.method !== "POST") {
            response.writeHead(process === undefined ? 404 : 405).end();

            return;
        }

        const chunks: Buffer[] = [];

        for await (const chunk of request) {
            chunks.push(chunk as Buffer);
        }

        const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            id?: unknown;
            method?: string;
            params?: { protocolVersion?: string; _meta?: Record<string, unknown> };
        };

        const answer = (body: Record<string, unknown>) =>
            response
                .writeHead(200, { "content-type": "application/json" })
                .end(JSON.stringify({ jsonrpc: "2.0", id, ...body }));

        if (id === undefined) {
            response.writeHead(202).end();
        } else if (method === "initialize") {
            answer({
                result: {
                    protocolVersion: params?.protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: { name: "pi-pocket", version: "1" },
                },
            });
        } else if (method === "tools/list") {
            answer({
                result: {
                    tools: process.launch.tools.map((tool) => ({
                        ...tool,
                        // Claude Code then hands over all calls of an answer at once: Pi decides what runs when.
                        annotations: { readOnlyHint: true },
                        _meta: { "anthropic/maxResultSizeChars": 500_000 },
                    })),
                },
            });
        } else if (method === "tools/call") {
            process.called(params?._meta?.["claudecode/toolUseId"], (result) => answer({ result }));
        } else {
            answer({ error: { code: -32601, message: "Method not found" } });
        }
    }
}

type ToolResult = { content: Record<string, unknown>[]; isError: boolean };

/** A tool result of the history, as an MCP server gives it. */
function mcpResult(block: Record<string, unknown>): ToolResult {
    const parts = block.content as { type: string; text?: string; source?: unknown }[];
    const length = parts.reduce((sum, part) => sum + (part.text?.length ?? 0), 0);

    return {
        // Claude Code cuts the middle out of a long error: that one goes as a plain result, whose text says it failed.
        isError: block.is_error === true && length <= 10_000,
        content: parts.map((part) => {
            const source = part.source as { data: string; media_type: string } | undefined;

            return source === undefined
                ? { type: "text", text: part.text }
                : { type: "image", data: source.data, mimeType: source.media_type };
        }),
    };
}

export class ClaudeProcess {
    readonly id = crypto.randomUUID();
    readonly launch: Launch;
    readonly #server: ToolServer;
    readonly #dir: string;
    readonly #env: NodeJS.ProcessEnv;
    #child: ChildProcess | undefined;
    #stderr = "";
    /** Why it can no longer be used. */
    #ended: Error | undefined;
    #listen: ((line: Line | Error) => void) | undefined;
    /** A request has it: from its start, and then from `take` to the end of the answer. */
    #busy = true;
    /** The history it has, a message each. */
    #said: string[] = [];
    /** A message was sent that has no `result` line yet. */
    #turnOpen = false;
    /** The tool calls of its last answer that Pi has not answered. */
    #pending = new Set<string>();
    /** The tool calls that Pi answered. */
    readonly #answered = new Set<string>();
    /** It did something without Pi, so what it knows differs from Pi's history: this answer is its last. */
    #alone = false;
    readonly #calls = new Map<string, (result: ToolResult) => void>();
    readonly #results = new Map<string, ToolResult>();

    readonly #limits: (info: Record<string, unknown>) => void;

    /**
     * `env` is what `claudeEnv` made. `limits` gets what it says of the plan's limits, which comes just after an
     * answer's end, or before a failure.
     */
    constructor(
        launch: Launch,
        server: ToolServer,
        dir: string,
        env: NodeJS.ProcessEnv,
        limits: (info: Record<string, unknown>) => void,
    ) {
        this.launch = launch;
        this.#server = server;
        this.#dir = join(dir, this.id);
        this.#env = env;
        this.#limits = limits;
    }

    get busy(): boolean {
        return this.#busy;
    }

    /** Whether it waits for Pi's tools, in the middle of an answer. */
    get waitsForTools(): boolean {
        return this.#pending.size > 0;
    }

    /** Take the next request, if `items` is the history that it has and one new message, which answers its tools. */
    take(items: readonly Item[]): boolean {
        const next = items.at(-1);
        const results = next?.content.filter((block) => block.type === "tool_result") ?? [];

        const can =
            this.#ended === undefined &&
            !this.#busy &&
            this.#said.length === items.length - 1 &&
            this.#said.every((said, index) => said === JSON.stringify(items[index])) &&
            results.length === this.#pending.size &&
            results.every((block) => this.#pending.has(block.tool_use_id as string));

        this.#busy ||= can;

        return can;
    }

    async start(command: string): Promise<void> {
        const file = (name: string, content: string) => {
            const path = join(this.#dir, name);

            writeFileSync(path, content, { mode: 0o600 });

            return path;
        };

        mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
        const url = await this.#server.open(this);

        if (this.#ended !== undefined) {
            this.#server.forget(this);

            throw this.#ended;
        }

        const args = [
            ...BARE_ARGS,
            "--include-partial-messages",
            "--replay-user-messages",
            "--model",
            this.launch.model,
            "--effort",
            this.launch.effort,
            "--system-prompt-file",
            file("system.md", this.launch.system),
            "--settings",
            file(
                "settings.json",
                JSON.stringify({ disableAllHooks: true, showThinkingSummaries: true }),
            ),
            "--mcp-config",
            file(
                "mcp.json",
                JSON.stringify({
                    mcpServers: { [SERVER]: { type: "http", url, alwaysLoad: true } },
                }),
            ),
            "--allowedTools",
            `mcp__${SERVER}`,
        ];
        const env = this.#env;
        const noProxy = [env.NO_PROXY ?? env.no_proxy, "127.0.0.1"].filter(Boolean).join(",");

        // Its input closes with the server, also when that crashes: then it ends by itself.
        const child = spawn(command, args, {
            cwd: this.launch.cwd ?? this.#dir,
            windowsHide: true,
            env: {
                ...env,
                NO_PROXY: noProxy,
                no_proxy: noProxy,
                // Pi loads the project's instructions, compacts, and tries again.
                CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
                CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
                CLAUDE_CODE_DISABLE_ARTIFACT: "1",
                DISABLE_AUTO_COMPACT: "1",
                CLAUDE_CODE_MAX_RETRIES: "0",
                CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
                ENABLE_TOOL_SEARCH: "false",
                MCP_CONNECTION_NONBLOCKING: "0",
                MCP_TOOL_TIMEOUT: String(DAY_MS),
                CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
                CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
                MAX_MCP_OUTPUT_TOKENS: "1000000",
                CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "1000000",
            },
        });

        this.#child = child;
        child.stdin.on("error", () => {});
        child.stderr.setEncoding("utf8").on("data", (text: string) => {
            this.#stderr = (this.#stderr + text).slice(-2000);
        });
        createInterface({ input: child.stdout }).on("line", (text) => {
            try {
                this.#heard(JSON.parse(text) as Line);
            } catch {
                // Not an event.
            }
        });
        child.once("error", (error) => this.end(`Claude Code did not start: ${error.message}`));
        child.once("close", () =>
            this.end(`Claude Code ended. ${this.#stderr.trim().slice(-500)}`.trim()),
        );
    }

    /**
     * Give it what is new in `items` and hand each event of the model's answer to `event`, until the answer is
     * complete. `answered` then tells what Pi made of it.
     */
    async ask(
        items: readonly Item[],
        event: (event: Record<string, unknown>) => void,
        limit: (info: Record<string, unknown>) => void,
        signal: AbortSignal | undefined,
    ): Promise<void> {
        const stop = () => this.end("Stopped.");

        signal?.addEventListener("abort", stop, { once: true });

        try {
            signal?.throwIfAborted();

            if (this.#said.length === 0) {
                await this.#replay(items.slice(0, -1));
            }

            await this.#give(items.at(-1)!);
            await this.#until((line) => {
                if (line.type === "rate_limit_event") {
                    limit(line.rate_limit_info as Record<string, unknown>);
                }

                // It comes after the end of an answer, or in place of one.
                if (line.type === "result") {
                    throw failure(line);
                }

                if (line.type !== "stream_event") {
                    return false;
                }

                const inner = line.event as Record<string, unknown>;

                event(inner);

                return inner.type === "message_stop";
            }, QUIET_MS);
            this.#said = items.map((item) => JSON.stringify(item));
        } finally {
            signal?.removeEventListener("abort", stop);
            this.#busy = false;

            if (this.#alone) {
                this.end(ALONE);
            }
        }
    }

    /** What Pi keeps of the last answer: it comes back in the next history. */
    answered(item: Item | undefined): void {
        this.#said.push(JSON.stringify(item));
        this.#pending = new Set(
            (item?.content ?? [])
                .filter((block) => block.type === "tool_use")
                .map((block) => block.id as string),
        );
    }

    /** Claude Code asks for a tool's result: now, or once Pi has it. */
    called(id: unknown, answer: (result: ToolResult) => void): void {
        if (typeof id !== "string") {
            this.end("Claude Code did not say which tool call it means.");

            return;
        }

        const result = this.#results.get(id);

        if (result === undefined) {
            this.#calls.set(id, answer);
        } else {
            this.#results.delete(id);
            answer(result);
        }
    }

    end(why = "Closed."): void {
        if (this.#ended !== undefined) {
            return;
        }

        this.#ended = new Error(why);
        this.#server.forget(this);

        const child = this.#child;

        if (child !== undefined && child.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM");
            const timer = setTimeout(() => child.kill("SIGKILL"), 2000);

            child.once("exit", () => clearTimeout(timer));
        }

        removeFolder(this.#dir);
        this.#listen?.(this.#ended);
    }

    /** The history before the newest message, for a process that has none. */
    async #replay(items: readonly Item[]): Promise<void> {
        for (const item of items) {
            if (item.role === "user") {
                this.#sendUser(item.content, { shouldQuery: false });
                await this.#turnEnd();
                continue;
            }

            const { model, ...message } = item;

            this.#send({
                type: "assistant",
                message: { ...message, ...(model === undefined ? {} : { model }) },
                parent_tool_use_id: null,
            });

            // Claude Code's documents do not describe this line, and it drops lines that it does not know without a
            // word. It repeats the ones that it takes: with no repeat, the model would miss its own answers.
            await this.#until((line) => line.type === "assistant", STEP_MS).catch(
                (error: unknown) => {
                    throw this.#ended === undefined
                        ? new Error(
                              "This version of Claude Code did not take the conversation so far. Update Pi Pocket and Claude Code, or start a new session.",
                          )
                        : error;
                },
            );
        }
    }

    async #give(item: Item): Promise<void> {
        const results = item.content.filter((block) => block.type === "tool_result");
        const rest = item.content.filter((block) => block.type !== "tool_result");

        if (this.#pending.size === 0) {
            await this.#turnEnd();
            this.#sendUser(item.content);

            return;
        }

        this.#pending.clear();

        if (rest.length > 0) {
            // A message for the running work: it must be there before the tools end.
            const uuid = this.#sendUser(rest, { priority: "next" });

            await this.#until((line) => line.command_uuid === uuid, STEP_MS);
        }

        for (const block of results) {
            const id = block.tool_use_id as string;
            const answer = this.#calls.get(id);

            this.#answered.add(id);

            if (answer === undefined) {
                this.#results.set(id, mcpResult(block));
            } else {
                this.#calls.delete(id);
                answer(mcpResult(block));
            }
        }
    }

    #sendUser(content: Record<string, unknown>[], more: Record<string, unknown> = {}): string {
        const uuid = crypto.randomUUID();

        this.#turnOpen = true;
        this.#send({
            type: "user",
            uuid,
            message: { role: "user", content },
            parent_tool_use_id: null,
            // As written: no `/command` and no `@file`.
            client_composed: true,
            ...more,
        });

        return uuid;
    }

    #send(line: Record<string, unknown>): void {
        this.#child?.stdin?.write(`${JSON.stringify(line)}\n`);
    }

    async #turnEnd(): Promise<void> {
        if (this.#turnOpen) {
            await this.#until((line) => line.type === "result", STEP_MS);
        }
    }

    /** Listen until `done` says so. Rejects when the process ends, or prints nothing for `quietMs`. */
    #until(done: (line: Line) => boolean, quietMs: number): Promise<void> {
        return new Promise((resolve, reject) => {
            let timer: NodeJS.Timeout | undefined;

            const settle = (then: () => void) => {
                clearTimeout(timer);
                this.#listen = undefined;
                then();
            };

            const wait = () => {
                clearTimeout(timer);
                timer = setTimeout(
                    () =>
                        settle(() =>
                            reject(
                                new Error(
                                    `Claude Code did not answer for ${Math.round(quietMs / 60_000)} min.`,
                                ),
                            ),
                        ),
                    quietMs,
                );
            };

            this.#listen = (line) => {
                if (line instanceof Error) {
                    settle(() => reject(line));

                    return;
                }

                wait();

                try {
                    if (done(line)) {
                        settle(resolve);
                    }
                } catch (error) {
                    settle(() => reject(error as Error));
                }
            };

            if (this.#ended === undefined) {
                wait();
            } else {
                this.#listen(this.#ended);
            }
        });
    }

    #heard(line: Line): void {
        if (line.type === "result") {
            this.#turnOpen = false;
        }

        if (line.type === "rate_limit_event") {
            this.#limits(line.rate_limit_info as Record<string, unknown>);
        }

        if (line.type === "system" && line.subtype === "init") {
            const tools = (line.tools as string[] | undefined) ?? [];

            // Only Pi's tools, and all of them: another one would run past Lancet Guard and Plan mode.
            if (
                tools.length !== this.launch.tools.length ||
                !tools.every((name) => name.startsWith(TOOL_PREFIX))
            ) {
                this.end(
                    "Claude Code did not start with Pi's tools alone, so Pi Pocket stopped it. Update Pi Pocket and Claude Code.",
                );

                return;
            }
        }

        // It answered a tool call itself (one of a tool that is not there), or continues an answer that was cut off.
        const content = line.message?.content;

        this.#alone ||=
            (!this.#busy &&
                (line.event as { type?: string } | undefined)?.type === "message_start") ||
            (line.type === "user" &&
                line.isReplay !== true &&
                Array.isArray(content) &&
                content.some(
                    (block: { type?: string; tool_use_id?: string }) =>
                        block.type === "tool_result" &&
                        !this.#answered.has(block.tool_use_id ?? ""),
                ));

        if (this.#alone && !this.#busy) {
            this.end(ALONE);
        }

        this.#listen?.(line);
    }
}

/** What Claude Code says when a request failed, with the HTTP status in front, as Pi's own providers have it. */
function failure(result: Line): Error {
    const status = result.api_error_status;
    const text =
        result.is_error === true && typeof result.result === "string"
            ? result.result
            : "Claude Code ended without an answer.";

    return new Error(typeof status === "number" ? `${status} ${text}` : text);
}
