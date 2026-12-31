/**
 * A process of its own for each agent at work (`agent-worker.ts`): its commands, its file calls, and `edit` and `write`
 * with their diffs. An agent that works hard, hangs, or uses up its memory then holds only itself: the server, the
 * browser, the other agents, and Stop go on. The run, its steps, and what is stored stay in the server.
 *
 * - A process starts with an agent's first call and ends after a while without one. If it cannot start, only that agent
 *   gets the error.
 * - Stop answers at once. What a stopped call still holds (the place in a file's queue) stays held until it has ended.
 * - Nothing runs twice: a call whose process ended says that nobody knows how far it came. Only plain reads run again.
 */
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import {
    type BinaryReader,
    type DirReader,
    type ExecutionEnv,
    ExecutionError,
    type ExecutionErrorCode,
    type FileChange,
    FileError,
    type FileErrorCode,
    type FileWatcher,
    type Result,
    type ShellExecOptions,
    type ShellOutputInfo,
    type TextLineReader,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { agentEnvChanges } from "./agent-env.ts";
import {
    type Ask,
    type FacetAsk,
    type FileTool,
    frame,
    frames,
    type Say,
    type Sent,
    type SentError,
} from "./agent-frames.ts";
import type { WaitingExecOptions } from "./deadline.ts";
import { describe } from "./errors.ts";
import { startOwnProcess } from "./own-process.ts";
import { programs, run as runProgram, startedAt } from "./processes.ts";

/** Times and counts; tests make them small. */
export const AGENT_LIMITS = {
    /** A process with nothing to do ends after this long. */
    idleMs: 60_000,
    /** How long a stopped call may take to say how it ended, before it is answered without. */
    stopMs: 400,
    /** How long a stopped call may go on before its process is ended. */
    killMs: 2000,
    /** Nobody waits longer for a killed process, also when the system does not end it. Its files stay its own. */
    exitMs: 30_000,
};

const UNKNOWN =
    "The process of this agent ended while this ran. It is not known if it finished: check first, before you do it again.";

/** What a call says that needs a file which a process holds that the system does not end. */
const HELD =
    "The process of another agent was changing this file and was ended, but the system has not ended it yet, so it may still write. This file was not changed now. Try again later, or tell the person.";

/** The process ended before it could say how a call went. */
export class CallLost extends Error {
    constructor() {
        super(UNKNOWN);
    }
}

/** The call was stopped, and its process did not say in time how it ended. */
export class CallStopped extends Error {
    constructor() {
        super("Operation aborted");
    }
}

type Done = Extract<Say, { kind: "done" }>;
type Work = Extract<Ask, { id: number; cwd: string }> | Extract<Ask, { kind: "facet" }>;

/** What a process says of its agent facets, for `AgentProcesses.facets`. */
export type FacetSay = Extract<Say, { kind: "rpc" | "rpc-stop" | "facet-log" | "facet-fault" }>;

/** What the agent facets (`agent-facet-host.ts`) add to the processes, while the depth feature `agentFacets` is on. */
export interface FacetHooks {
    /** The whole environment of a new process. */
    env(): NodeJS.ProcessEnv;
    /** What a process says of its facets. */
    said(process: AgentProcess, said: FacetSay): void;
}
type Hooks = {
    began?: () => void;
    output?: (text: string, info: ShellOutputInfo) => void;
    change?: (change: FileChange) => void;
};
type Call = {
    hooks: Hooks;
    /** Whether the caller has its answer: what comes later is dropped. */
    answered: boolean;
    answer: (give: () => void) => void;
    resolve: (done: Done) => void;
    reject: (error: Error) => void;
    /** The file it changes, and what lets go of it. */
    held: { key: string; release: () => void } | undefined;
};

let ids = 0;

/** End a command with all it started. Its pid must still be its own: resolves once it was told. */
async function killCommand(pid: number): Promise<void> {
    if (process.platform === "win32") {
        await runProgram("taskkill", ["/F", "/T", "/PID", String(pid)]).catch(() => {});

        return;
    }

    try {
        process.kill(-pid, "SIGKILL");
    } catch {
        // It ended.
    }
}

/** How much later than the server heard of it a process may seem to have started: the times are in seconds. */
const START_MS = 2000;

/**
 * End a command whose agent's process is gone: nobody holds its pid anymore, so another process can have it by now. That
 * one started after the server heard of the command.
 */
export async function killLeft(pid: number, heardAt: number): Promise<void> {
    const started = await startedAt(pid);

    // Without its first process, the group of a command has its number to itself for as long as anything is in it.
    if (started === undefined ? process.platform !== "win32" : started <= heardAt + START_MS) {
        await killCommand(pid);
    }
}

/** One agent's process. */
export class AgentProcess {
    readonly #child: ChildProcess;
    readonly #all: AgentProcesses;
    readonly #calls = new Map<number, Call>();
    /** What calls opened and nobody closed yet. */
    readonly #handles = new Set<number>();
    /** The commands that run now, and when each was heard of. */
    readonly #commands = new Map<number, number>();
    #idle: NodeJS.Timeout | undefined;
    /** It takes no more calls, and ends once those of others are answered. */
    #doomed = false;
    #ended = false;
    /** Why it did not start. */
    #unborn: Error | undefined;
    /** When it last said something. */
    #heard = 0;
    /** Why it ended, when the server ended it; "itself" when it ended by itself. */
    #why: string | undefined;
    /** Resolves once the process is gone, or after `exitMs`. */
    readonly gone: Promise<void>;
    readonly name: string;

    constructor(all: AgentProcesses, name: string, dataDir: string) {
        this.#all = all;
        this.name = name;
        const facets = all.facets;

        this.#child = startOwnProcess(new URL("./agent-worker.ts", import.meta.url), [dataDir], {
            stdio: ["pipe", "pipe", "inherit"],
            ...(facets === undefined ? {} : { env: facets.env() }),
        });
        // Without a file handle to spare, a child has no pipes, only its error.
        this.#child.stdin?.on("error", () => {});
        this.#child.stdout?.on(
            "data",
            frames<Say>(
                (said) => this.#take(said),
                () => this.end("what it said cannot be read"),
            ),
        );
        this.#child.stdout?.on("error", () => {});

        this.gone = new Promise((resolve) => {
            const over = () => {
                this.#over();
                resolve();
            };

            this.#child.once("error", (error) => {
                if (this.pid === undefined) {
                    this.#unborn = new Error(
                        `The process of this agent could not start, so nothing ran: ${describe(error)}`,
                    );
                }

                over();
            });
            // Closed: with all that it said.
            this.#child.once("close", over);
            this.#child.once("exit", () => setTimeout(over, 1000).unref());
            this.#giveUp = () =>
                setTimeout(() => {
                    this.#stay();
                    resolve();
                }, AGENT_LIMITS.exitMs).unref();
        });
        this.#send({ kind: "begin", shellEnv: agentEnvChanges() });
    }

    #giveUp: () => void = () => {};

    get pid(): number | undefined {
        return this.#child.pid;
    }

    /** Why it ended: undefined while it runs, "itself" when it crashed or exited by itself. */
    get ended(): string | undefined {
        return this.#ended ? (this.#why ?? "itself") : undefined;
    }

    /** The answer to a facet's call of the server (`rpc`). */
    answerRpc(id: number, result: Sent): void {
        this.#send({ kind: "rpc-done", id, result });
    }

    /** Whether it takes calls. */
    get open(): boolean {
        return !this.#ended && !this.#doomed;
    }

    /** Whether someone waits for a call, or holds something open. */
    get busy(): boolean {
        return this.#calls.size > 0 || this.#handles.size > 0;
    }

    /** Whether someone waits for an answer now. */
    get awaited(): boolean {
        return [...this.#calls.values()].some((call) => !call.answered);
    }

    has(handle: number): boolean {
        return !this.#ended && this.#handles.has(handle);
    }

    run(ask: Work, hooks: Hooks, signal: AbortSignal | undefined): Promise<Done> {
        clearTimeout(this.#idle);

        if (this.#ended) {
            return Promise.reject(new CallLost());
        }

        return new Promise((resolve, reject) => {
            const timers: NodeJS.Timeout[] = [];

            const stop = () => {
                const at = performance.now();

                this.#send({ kind: "stop", id: ask.id });
                this.#send({ kind: "ping" });
                timers.push(
                    setTimeout(
                        () => call.answer(() => reject(new CallStopped())),
                        AGENT_LIMITS.stopMs,
                    ),
                );
                // Not cleared by the answer: the call itself has to end.
                setTimeout(() => this.#stillStopping(ask.id, at), AGENT_LIMITS.killMs).unref();
            };

            const call: Call = {
                hooks,
                answered: false,
                answer: (give) => {
                    if (call.answered) {
                        return;
                    }

                    call.answered = true;
                    signal?.removeEventListener("abort", stop);
                    timers.forEach(clearTimeout);
                    give();
                },
                resolve,
                reject,
                held: undefined,
            };

            this.#calls.set(ask.id, call);

            this.#send(ask);

            if (signal?.aborted === true) {
                stop();
            } else {
                signal?.addEventListener("abort", stop, { once: true });
            }
        });
    }

    /** A call that was stopped at `since` goes on: a command that the system holds, or a loop without an end. */
    #stillStopping(id: number, since: number): void {
        if (this.#ended || !this.#calls.has(id)) {
            return;
        }

        if (this.awaited && this.#heard > since) {
            // Its other calls go well: it ends with the last of them.
            this.#doomed = true;
        } else {
            this.end("a stopped call did not end");
        }
    }

    #send(ask: Ask): void {
        if (!this.#ended) {
            this.#child.stdin?.write(frame(ask));
        }
    }

    #take(said: Say): void {
        this.#heard = performance.now();

        switch (said.kind) {
            case "alive":
                return;

            case "rpc":
            case "rpc-stop":
            case "facet-log":
            case "facet-fault":
                this.#all.facets?.said(this, said);

                return;

            case "command":
                if (said.on) {
                    this.#commands.set(said.pid, Date.now());
                } else {
                    this.#commands.delete(said.pid);
                }

                this.#all.onCommand?.(this.name, said.pid, said.on);

                return;

            case "output": {
                const call = this.#calls.get(said.id);

                if (call?.answered === false) {
                    call.hooks.output?.(said.text, {
                        stream: said.stream,
                        ...(said.skipped === undefined ? {} : { skipped: said.skipped }),
                    });
                }

                return;
            }

            case "began":
                this.#calls.get(said.id)?.hooks.began?.();

                return;

            case "change":
                this.#changes.get(said.id)?.(said.change as FileChange);

                return;

            case "lock":
                void this.#lock(said.id, said.key);

                return;

            case "done": {
                const call = this.#calls.get(said.id);

                this.#calls.delete(said.id);
                call?.held?.release();

                if (said.handle !== undefined) {
                    if (call?.answered === false) {
                        this.#handles.add(said.handle);
                    } else {
                        // Nobody took what it opened.
                        this.#send({ kind: "drop", handle: said.handle });
                    }
                }

                call?.answer(() => call.resolve(said));
                this.#rest();
            }
        }
    }

    readonly #changes = new Map<number, (change: FileChange) => void>();

    /** Tell `change` of what a watch with this handle sees. */
    watch(handle: number, change: (change: FileChange) => void): void {
        this.#changes.set(handle, change);
    }

    /** The system does not end it: it may still write what it had begun, so the files it changes stay held. */
    #stay(): void {
        const held = [...this.#calls.values()].flatMap((call) => call.held?.key ?? []);

        if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
            return;
        }

        this.#all.log(
            `the system does not end the process ${String(this.pid)} of agent ${this.name}${held.length === 0 ? "" : `, which holds ${held.join(", ")}`}`,
        );
        held.forEach((key) => this.#all.stuck(key));
    }

    async #lock(id: number, key: string): Promise<void> {
        let release: () => void;

        try {
            release = await this.#all.lock(key);
        } catch (error) {
            this.#send({ kind: "locked", id, refused: describe(error) });

            return;
        }

        const call = this.#calls.get(id);

        if (this.#ended || call === undefined) {
            release();

            return;
        }

        call.held = { key, release };
        this.#send({ kind: "locked", id });
    }

    closed(handle: number): void {
        this.#handles.delete(handle);
        this.#changes.delete(handle);
        this.#rest();
    }

    /** With nothing left to do, it ends soon; at once when it takes no more calls. */
    #rest(): void {
        clearTimeout(this.#idle);

        if (this.#doomed && !this.awaited) {
            this.end("a stopped call did not end");
        } else if (!this.busy) {
            this.#idle = setTimeout(() => this.leave(), AGENT_LIMITS.idleMs);
            this.#idle.unref();
        }
    }

    /** End it when it has nothing to do. */
    leave(): void {
        if (!this.busy) {
            this.end();
        }
    }

    /** End it now, its commands first. Who waits is answered; what it holds stays held until it is gone. */
    end(why?: string): void {
        if (this.#ended) {
            return;
        }

        if (why !== undefined) {
            this.#all.log(`the process of agent ${this.name} was ended: ${why}`);
        }

        this.#why = why ?? "ended";
        this.#ended = true;
        clearTimeout(this.#idle);

        const killed = [...this.#commands.keys()];
        // While it is there and hangs, a command's pid stays its own: also one that ended is still held.
        const holds = this.#child.exitCode === null && this.#child.signalCode === null;

        if (holds) {
            this.#forget();
        }

        // Only Windows has to wait for it.
        const told = holds ? Promise.all(killed.map(killCommand)) : undefined;

        if (process.platform === "win32") {
            void Promise.resolve(told).then(() => this.#child.kill("SIGKILL"));
        } else {
            this.#child.kill("SIGKILL");
        }

        this.#answerAll();
        this.#giveUp();
    }

    /** Its commands ended, as far as it can say. */
    #forget(): void {
        for (const pid of this.#commands.keys()) {
            this.#all.onCommand?.(this.name, pid, false);
        }

        this.#commands.clear();
    }

    #answerAll(): void {
        for (const call of this.#calls.values()) {
            call.answer(() => call.reject(this.#unborn ?? new CallLost()));
        }
    }

    #over(): void {
        if (!this.#ended) {
            this.#ended = true;
            this.#all.log(
                this.#unborn === undefined
                    ? `the process of agent ${this.name} ended by itself (${String(this.#child.signalCode ?? this.#child.exitCode)})`
                    : `agent ${this.name}: ${this.#unborn.message}`,
            );
        }

        clearTimeout(this.#idle);

        // It ended by itself, or started one more as it was ended.
        for (const [pid, heardAt] of this.#commands) {
            killLeft(pid, heardAt).catch((error: unknown) =>
                this.#all.log(
                    `could not end the command ${pid} of agent ${this.name}: ${describe(error)}`,
                ),
            );
        }

        this.#forget();
        this.#answerAll();

        for (const call of this.#calls.values()) {
            call.held?.release();
        }

        for (const change of this.#changes.values()) {
            change({ kind: "failed", error: new FileError("unknown", UNKNOWN) });
        }

        this.#calls.clear();
        this.#handles.clear();
        this.#changes.clear();
    }
}

type AgentId = number | string;

export class AgentProcesses {
    readonly #dataDir: string;
    readonly log: (line: string) => void;
    /** Hears of each command of an agent that starts or ends. */
    onCommand: ((agent: string, pid: number, on: boolean) => void) | undefined;
    /** Set by the agent facets (`agent-facet-host.ts`) while their depth feature is on: none in 1.0.0-beta.3. */
    facets: FacetHooks | undefined;
    /** The process of each agent that has one that takes calls. */
    readonly #open = new Map<AgentId, AgentProcess>();
    /** All that are not gone yet. */
    readonly #all = new Set<AgentProcess>();
    /** The last change of each file, by its real path. */
    readonly #locks = new Map<string, Promise<void>>();
    /** The files that a process holds which the system does not end. */
    readonly #stuck = new Set<string>();
    readonly #refused = new EventEmitter().setMaxListeners(0);
    #closed = false;

    constructor(dataDir: string, log: (line: string) => void) {
        this.#dataDir = dataDir;
        this.log = log;
    }

    /** The execution environment of an agent in `cwd`, whose calls run in its process. */
    env(id: AgentId, cwd: string): ExecutionEnv {
        return new AgentEnv(this, id, cwd);
    }

    /** Nobody gets this file until the process that holds it is gone: also not who waits now. */
    stuck(key: string): void {
        this.#stuck.add(key);
        this.#refused.emit(key);
    }

    /**
     * The place in a file's queue: resolves with what lets go of it. Fails when the one in front has it for good, as it
     * seems (`stuck`).
     */
    async lock(key: string): Promise<() => void> {
        const before = this.#locks.get(key);

        let release = () => {};

        const mine = new Promise<void>((resolve) => (release = resolve));
        const tail = (before ?? Promise.resolve()).then(() => mine);

        this.#locks.set(key, tail);
        void tail.then(() => {
            if (this.#locks.get(key) === tail) {
                this.#locks.delete(key);
                this.#stuck.delete(key);
            }
        });

        let refuse = () => {};

        try {
            await new Promise<void>((resolve, reject) => {
                refuse = () => reject(new Error(HELD));

                if (this.#stuck.has(key)) {
                    refuse();
                }

                this.#refused.once(key, refuse);
                void (before ?? Promise.resolve()).then(resolve);
            });
        } catch (error) {
            // The place goes to who comes next, once it is free.
            release();

            throw error;
        } finally {
            this.#refused.off(key, refuse);
        }

        return release;
    }

    async call(
        id: AgentId,
        ask: Work,
        hooks: Hooks,
        signal: AbortSignal | undefined,
        process?: AgentProcess,
    ): Promise<{ done: Done; process: AgentProcess }> {
        const at = process ?? this.#processOf(id, signal);

        return { done: await at.run(ask, hooks, signal), process: at };
    }

    /**
     * One step of an agent facet in the process of agent `id`, or in `process`: its value, or its error. Throws a stop
     * when `signal` ends it, and that nobody knows how far it came when the process ends.
     */
    async facet(
        id: AgentId,
        ask: FacetAsk,
        signal: AbortSignal | undefined,
        options: {
            process?: AgentProcess;
            /** The step's number, before it goes: the facet's calls of the server name it. */
            begun?: (step: number) => void;
        } = {},
    ): Promise<unknown> {
        const step = ++ids;

        options.begun?.(step);

        const { done } = await this.call(
            id,
            { kind: "facet", id: step, ask },
            {},
            signal,
            options.process,
        );

        if (!done.result.ok) {
            throw errorOf(done.result.error);
        }

        return done.result.value;
    }

    /** The process of agent `id` that takes calls: a new one when it has none. */
    processOf(id: AgentId): AgentProcess {
        return this.#processOf(id, undefined);
    }

    #processOf(id: AgentId, signal: AbortSignal | undefined): AgentProcess {
        if (signal?.aborted === true) {
            throw new CallStopped();
        }

        if (this.#closed) {
            throw new CallLost();
        }

        const open = this.#open.get(id);

        return open?.open === true ? open : this.#start(id);
    }

    #start(id: AgentId): AgentProcess {
        const started = new AgentProcess(this, String(id), this.#dataDir);

        this.#open.set(id, started);
        this.#all.add(started);
        void started.gone.then(() => {
            this.#all.delete(started);

            if (this.#open.get(id) === started) {
                this.#open.delete(id);
            }
        });

        return started;
    }

    /** End an agent's process, with its commands. */
    async end(id: AgentId): Promise<void> {
        const open = this.#open.get(id);

        open?.end();
        await open?.gone;
    }

    /** The processes, for tests and the final log. */
    get pids(): number[] {
        return [...this.#all].flatMap((each) => each.pid ?? []);
    }

    /** End all of them, as the server stops. */
    async close(): Promise<void> {
        this.#closed = true;

        const all = [...this.#all];

        for (const each of all) {
            each.end();
        }

        await Promise.race([
            Promise.all(all.map((each) => each.gone)),
            new Promise<void>((resolve) => setTimeout(resolve, 2000).unref()),
        ]);
    }

    /**
     * End what a server that was killed left: a process that hung then did not see its server go. By the command line,
     * which names this data folder.
     */
    async sweep(): Promise<void> {
        try {
            const at = Date.now();
            const rows = await programs();
            const mine = new Set(this.pids);
            const left = rows.filter(
                ({ pid, command }) =>
                    // Windows writes a path with a space in quotes.
                    command.replaceAll('"', "").endsWith(`agent-worker.ts ${this.#dataDir}`) &&
                    !mine.has(pid),
            );

            await Promise.all(
                left.map(async ({ pid }) => {
                    try {
                        await Promise.all(
                            rows
                                .filter((each) => each.parent === pid)
                                .map((each) => killLeft(each.pid, at)),
                        );
                        this.log(
                            (await killProcess(pid, at))
                                ? `ended the process ${pid} of an agent, which an earlier server left`
                                : `the system does not end the process ${pid} of an agent, which an earlier server left`,
                        );
                    } catch (error) {
                        this.log(
                            `could not end the process ${pid} that an earlier server left: ${describe(error)}`,
                        );
                    }
                }),
            );
        } catch (error) {
            this.log(
                `could not look for processes that an earlier server left: ${describe(error)}`,
            );
        }
    }
}

/** End one process that was there at `seenAt`, and wait until it is gone, for a moment: whether it is. */
async function killProcess(pid: number, seenAt: number): Promise<boolean> {
    const started = await startedAt(pid);

    if (started === undefined || started > seenAt + START_MS) {
        return true;
    }

    if (process.platform === "win32") {
        await killCommand(pid);
    }

    for (let tries = 0; tries < 40; tries++) {
        try {
            process.kill(pid, tries === 0 ? "SIGKILL" : 0);
        } catch {
            return true;
        }

        await delay(50);
    }

    return false;
}

/** On the environment of an agent with a process: runs one of its file tools there, whole. */
const RUN_TOOL = Symbol("run a file tool in the agent's process");

type ToolResult = ReturnType<ToolRegistration["execute"]>;
type RunTool = (tool: FileTool, args: unknown, context: Context) => ToolResult;

/** Runs a file tool in the process of the agent whose environment this is; undefined when it has none. */
export const toolRunner = (env: ExecutionEnv | undefined): RunTool | undefined =>
    (env as { [RUN_TOOL]?: RunTool } | undefined)?.[RUN_TOOL]?.bind(env);

/** The coding tools, whose file tools run whole in the process of an agent that has one. */
export function inAgentProcess(tools: Extension): Extension {
    return {
        ...tools,
        tools: tools.tools?.map((tool) =>
            tool.name === "edit" || tool.name === "write"
                ? {
                      ...tool,
                      execute: (args, api, context) => {
                          const run = toolRunner(api.env);

                          return run === undefined
                              ? tool.execute(args, api, context)
                              : run(tool.name as FileTool, args, context);
                      },
                  }
                : tool,
        ),
    };
}

/** The reads that change nothing and keep nothing open: they may run again in a new process. */
const PLAIN = new Set([
    "readTextFile",
    "readTextLines",
    "readBinaryFile",
    "fileInfo",
    "listDir",
    "canonicalPath",
    "exists",
]);

function errorOf(error: SentError): Error {
    if (error.type === "file") {
        return new FileError(error.code as FileErrorCode, error.message, error.path);
    }

    if (error.type === "execution") {
        const made = new ExecutionError(error.code as ExecutionErrorCode, error.message);

        if (error.spillPath !== undefined) {
            made.spillPath = error.spillPath;
        }

        return made;
    }

    return new Error(error.message);
}

/** What a call gave, as the environment's methods give it. */
function resultOf<T>(sent: Sent, path?: string): Result<T, FileError> {
    if (sent.ok) {
        return { ok: true, value: sent.value as T };
    }

    const error = errorOf(sent.error);

    return {
        ok: false,
        error: error instanceof FileError ? error : new FileError("unknown", error.message, path),
    };
}

const fileFault = (error: unknown, path?: string): { ok: false; error: FileError } => ({
    ok: false,
    error:
        error instanceof CallStopped
            ? new FileError("aborted", "aborted", path)
            : new FileError("unknown", describe(error), path),
});

/** Every file call and command of one agent, sent to its process. */
class AgentEnv implements ExecutionEnv {
    /** Each local environment sees the same files. */
    readonly id = "node:local";
    cwd: string;
    readonly #agent: AgentId;
    readonly #processes: AgentProcesses;
    /** For what only looks at the text of a path. */
    readonly #here: NodeExecutionEnv;

    constructor(processes: AgentProcesses, agent: AgentId, cwd: string) {
        this.#processes = processes;
        this.#agent = agent;
        this.cwd = cwd;
        this.#here = new NodeExecutionEnv({ cwd });
    }

    async #file<T>(
        method: string,
        args: unknown[],
        context: Context,
        hooks: Hooks = {},
    ): Promise<Result<T, FileError>> {
        const path = typeof args[0] === "string" ? args[0] : undefined;

        for (let again = false; ; again = true) {
            try {
                const { done } = await this.#processes.call(
                    this.#agent,
                    { kind: "call", id: ++ids, cwd: this.cwd, method, args },
                    hooks,
                    context.abortSignal,
                );

                return resultOf<T>(done.result, path);
            } catch (error) {
                if (again || !PLAIN.has(method) || !(error instanceof CallLost)) {
                    return fileFault(error, path);
                }
            }
        }
    }

    /** Open something in the process, and give `use` what calls it there. */
    async #open<T>(
        method: string,
        args: unknown[],
        context: Context,
        use: (
            ask: <R>(
                method: string,
                args: unknown[],
                context: Context,
            ) => Promise<Result<R, FileError>>,
            close: (method: string, context: Context) => Promise<void>,
            opened: { value: unknown; handle: number; process: AgentProcess },
        ) => T,
    ): Promise<Result<T, FileError>> {
        const path = typeof args[0] === "string" ? args[0] : undefined;

        try {
            const { done, process } = await this.#processes.call(
                this.#agent,
                { kind: "call", id: ++ids, cwd: this.cwd, method, args },
                {},
                context.abortSignal,
            );
            const { handle } = done;

            if (!done.result.ok || handle === undefined) {
                return resultOf<T>(done.result, path);
            }

            const ask = async <R>(
                name: string,
                given: unknown[],
                context: Context,
            ): Promise<Result<R, FileError>> => {
                if (!process.has(handle)) {
                    return fileFault(new CallLost(), path);
                }

                try {
                    const { done } = await this.#processes.call(
                        this.#agent,
                        {
                            kind: "call",
                            id: ++ids,
                            cwd: this.cwd,
                            method: name,
                            args: given,
                            handle,
                        },
                        {},
                        context.abortSignal,
                        process,
                    );

                    return resultOf<R>(done.result, path);
                } catch (error) {
                    return fileFault(error, path);
                }
            };

            const close = async (name: string, context: Context) => {
                await ask(name, [], context);
                process.closed(handle);
            };

            return {
                ok: true,
                value: use(ask, close, { value: done.result.value, handle, process }),
            };
        } catch (error) {
            return fileFault(error, path);
        }
    }

    absolutePath(path: string, context: Context) {
        return this.#here.absolutePath(path, context);
    }

    joinPath(parts: string[], context: Context) {
        return this.#here.joinPath(parts, context);
    }

    readTextFile(path: string, context: Context) {
        return this.#file<string>("readTextFile", [path], context);
    }

    readTextLines(path: string, options: { maxLines?: number } | undefined, context: Context) {
        return this.#file<string[]>("readTextLines", [path, options], context);
    }

    readBinaryFile(path: string, context: Context) {
        return this.#file<Uint8Array>("readBinaryFile", [path], context);
    }

    writeFile(path: string, content: string | Uint8Array, context: Context) {
        return this.#file<void>("writeFile", [path, content], context);
    }

    appendFile(path: string, content: string | Uint8Array, context: Context) {
        return this.#file<void>("appendFile", [path, content], context);
    }

    truncateFile(path: string, size: number, context: Context) {
        return this.#file<void>("truncateFile", [path, size], context);
    }

    flushFile(path: string, context: Context) {
        return this.#file<void>("flushFile", [path], context);
    }

    flushDir(path: string, context: Context) {
        return this.#file<void>("flushDir", [path], context);
    }

    renameFile(source: string, destination: string, context: Context) {
        return this.#file<void>("renameFile", [source, destination], context);
    }

    fileInfo(path: string, context: Context): ReturnType<ExecutionEnv["fileInfo"]> {
        return this.#file("fileInfo", [path], context);
    }

    listDir(path: string, context: Context): ReturnType<ExecutionEnv["listDir"]> {
        return this.#file("listDir", [path], context);
    }

    canonicalPath(path: string, context: Context) {
        return this.#file<string>("canonicalPath", [path], context);
    }

    exists(path: string, context: Context) {
        return this.#file<boolean>("exists", [path], context);
    }

    createDir(path: string, options: { recursive?: boolean } | undefined, context: Context) {
        return this.#file<void>("createDir", [path, options], context);
    }

    remove(
        path: string,
        options: { recursive?: boolean; force?: boolean } | undefined,
        context: Context,
    ) {
        return this.#file<void>("remove", [path, options], context);
    }

    createTempDir(prefix: string | undefined, context: Context) {
        return this.#file<string>("createTempDir", [prefix], context);
    }

    createTempFile(options: { prefix?: string; suffix?: string } | undefined, context: Context) {
        return this.#file<string>("createTempFile", [options], context);
    }

    openTextLineReader(path: string, context: Context) {
        return this.#open<TextLineReader>("openTextLineReader", [path], context, (ask, close) => ({
            readLine: (context) => ask("readLine", [], context),
            close: (context) => close("close", context),
        }));
    }

    openBinaryReader(path: string, options: { noFollow?: boolean } | undefined, context: Context) {
        return this.#open<BinaryReader>(
            "openBinaryReader",
            [path, options],
            context,
            (ask, close) => ({
                info: (context) => ask("info", [], context),
                read: (offset, length, context) => ask("read", [offset, length], context),
                scanLines: (options, context) => ask("scanLines", [options], context),
                close: (context) => close("close", context),
            }),
        );
    }

    openDirReader(path: string, context: Context) {
        return this.#open<DirReader>("openDirReader", [path], context, (ask, close) => ({
            next: (maxEntries, context) => ask("next", [maxEntries], context),
            close: (context) => close("close", context),
        }));
    }

    watch(
        targets: Parameters<ExecutionEnv["watch"]>[0],
        onChange: (change: FileChange) => void,
        context: Context,
    ) {
        return this.#open<FileWatcher>("watch", [targets], context, (_, close, opened) => {
            opened.process.watch(opened.handle, onChange);

            return {
                mode: opened.value as FileWatcher["mode"],
                stop: (context) => close("stop", context),
            };
        });
    }

    async exec(
        command: string | readonly string[],
        options: ShellExecOptions | undefined,
        context: Context,
    ): ReturnType<ExecutionEnv["exec"]> {
        const { onOutput, onWait, ...rest }: WaitingExecOptions = options ?? {};
        let failed: Error | undefined;

        // For the process, or for what it does now.
        onWait?.(true);

        const { signal, abort } = linked(context.abortSignal);

        try {
            const { done } = await this.#processes.call(
                this.#agent,
                {
                    kind: "exec",
                    id: ++ids,
                    cwd: this.cwd,
                    command,
                    options: rest,
                    output: onOutput !== undefined,
                },
                {
                    began: () => onWait?.(false),
                    output: (text, info) => {
                        if (failed !== undefined) {
                            return;
                        }

                        try {
                            onOutput?.(text, context, info);
                        } catch (error) {
                            failed = error instanceof Error ? error : new Error(String(error));
                            abort();
                        }
                    },
                },
                signal,
            );

            if (failed === undefined) {
                if (done.result.ok) {
                    return { ok: true, value: done.result.value as { exitCode: number } };
                }

                const error = errorOf(done.result.error);

                return {
                    ok: false,
                    error:
                        error instanceof ExecutionError
                            ? error
                            : new ExecutionError("unknown", error.message),
                };
            }
        } catch (error) {
            if (failed === undefined) {
                return {
                    ok: false,
                    error:
                        error instanceof CallStopped
                            ? new ExecutionError("aborted", "aborted")
                            : new ExecutionError("unknown", describe(error)),
                };
            }
        }

        return { ok: false, error: new ExecutionError("callback_error", failed.message, failed) };
    }

    async cleanup(): Promise<void> {
        await this.#processes.end(this.#agent);
    }

    async [RUN_TOOL](
        tool: FileTool,
        args: unknown,
        context: Context,
    ): Promise<Awaited<ToolResult>> {
        const { done } = await this.#processes.call(
            this.#agent,
            { kind: "tool", id: ++ids, cwd: this.cwd, tool, args },
            {},
            context.abortSignal,
        );

        if (!done.result.ok) {
            throw errorOf(done.result.error);
        }

        return done.result.value as Awaited<ToolResult>;
    }
}

/** A signal that follows `outer`, and can be stopped on its own. */
function linked(outer: AbortSignal | undefined): { signal: AbortSignal; abort: () => void } {
    const own = new AbortController();

    return {
        signal: outer === undefined ? own.signal : AbortSignal.any([outer, own.signal]),
        abort: () => own.abort(),
    };
}
