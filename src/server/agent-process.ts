/**
 * A process of its own for each agent at work (`agent-worker.ts`): its commands, its file calls, and `edit` and `write`
 * with their diffs. An agent that works hard, hangs, or uses up its memory then holds only itself: the server, the
 * browser, the other agents, and Stop go on. The run, its steps, and what is stored stay in the server.
 *
 * - A process starts with an agent's first call and ends after a while without one. With as many as the memory allows,
 *   the next agent waits for a free place.
 * - Stop answers at once. What a stopped call still holds (the place in a file's queue) stays held until it has ended.
 * - A process that says nothing for `silentMs` is ended, its commands first.
 * - Nothing runs twice: a call whose process ended says that nobody knows how far it came. Only plain reads run again.
 *
 * `agentProcesses: false` in config.json, or `PI_POCKET_AGENT_PROCESS=off`, runs all of it in the server, as before 0.37.
 */
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { dirname, join, resolve as resolvePath, sep } from "node:path";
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
    type FileTool,
    frame,
    frames,
    type Say,
    type Sent,
    type SentError,
} from "./agent-frames.ts";
import type { WaitingExecOptions } from "./deadline.ts";
import { describe } from "./errors.ts";
import { untilAborted } from "./folder-waits.ts";
import { folders } from "./folders.ts";
import { startOwnProcess } from "./own-process.ts";
import { LinuxTable, run as runProgram, startedAt } from "./processes.ts";

/** Times and counts; tests make them small. */
export const AGENT_LIMITS = {
    /** A process with nothing to do ends after this long. */
    idleMs: 60_000,
    /** How long a stopped call may take to say how it ended, before it is answered without. */
    stopMs: 400,
    /** How long a stopped call may go on before its process is ended. */
    killMs: 2000,
    /** A process that says nothing for this long is ended. It says every 10 seconds that it is there. */
    silentMs: 120_000,
    /** How often that is looked at. */
    lookMs: 5000,
    /** Nobody waits longer for a killed process, also when the system does not end it. Its files stay its own. */
    exitMs: 30_000,
    /** How often a process that an earlier server left, and that the system does not end, is looked at. */
    leftMs: 2000,
    /** What a process at work is counted as, and how few and how many there may be. */
    bytesEach: 150 * 1024 * 1024,
    fewest: 4,
    most: 64,
    /** The heap of one, in MB: one that needs more ends alone. */
    heapMb: 1024,
};

/** How many agents may be at work at once: for them, half of the memory that this machine or container has. */
export function mostAgents(memory = Math.min(totalmem(), process.constrainedMemory() || Infinity)) {
    const { bytesEach, fewest, most } = AGENT_LIMITS;

    return Math.max(fewest, Math.min(most, Math.floor(memory / 2 / bytesEach)));
}

const UNKNOWN =
    "The process of this agent ended while this ran. It is not known if it finished: check first, before you do it again.";

/** What a call says that needs a file which a process holds that the system does not end. */
const HELD =
    "The process of another agent was changing this file and was ended, but the system has not ended it yet, so it may still write. This file was not changed now. Try again later, or tell the person.";

/** The process ended before it could say how a call went. */
class CallLost extends Error {
    constructor() {
        super(UNKNOWN);
    }
}

/** The call was stopped, and its process did not say in time how it ended. */
class CallStopped extends Error {
    constructor() {
        super("Operation aborted");
    }
}

type Done = Extract<Say, { kind: "done" }>;
type Work = Extract<Ask, { id: number; cwd: string }>;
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
/** In the data folder: a file for each process, `<pid>.json`, with the folders of its sessions. */
const NOTES = "agent-processes";

/** A folder as its session names it, and its real path, when that is known. */
type Folder = { path: string; real?: string };
/** Without `folders`, it may work in each one. */
type Left = { pid: number; folders: Folder[] | undefined; gone: Promise<void> };
/** Resolves with `gone`, or fails when `signal` stops it. */
export type FolderHold = (
    id: number | string,
    held: { path: string; pid: number },
    gone: Promise<void>,
    signal: AbortSignal,
) => Promise<void>;

const holdQuietly: FolderHold = (_id, _held, gone, signal) => untilAborted(gone, signal);
const isWithin = (path: string, folder: string) =>
    path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

class AgentProcess {
    readonly #child: ChildProcess;
    readonly #all: AgentProcesses;
    readonly #calls = new Map<number, Call>();
    /** What calls opened and nobody closed yet. */
    readonly #handles = new Set<number>();
    /** The commands that run now, and when each was heard of. */
    readonly #commands = new Map<number, number>();
    /** Files it writes beside the ones they replace: they go with it. */
    readonly #asides = new Set<string>();
    /** Files that it writes in place, by the copy from before. */
    readonly #copies = new Map<string, string>();
    /** The folders of its sessions, which a file in the data folder names (`FOLDERS`). */
    readonly #folders = new Map<string, Folder>();
    #isOver = false;
    #idle: NodeJS.Timeout | undefined;
    /** It takes no more calls, and ends once those of others are answered. */
    #doomed = false;
    #ended = false;
    #fresh = true;
    heard = performance.now();
    /** Resolves once the process is gone, or after `exitMs`. */
    readonly gone: Promise<void>;
    readonly name: string;

    constructor(all: AgentProcesses, name: string, dataDir: string) {
        this.#all = all;
        this.name = name;
        this.#child = startOwnProcess(new URL("./agent-worker.ts", import.meta.url), [dataDir], {
            flags: [`--max-old-space-size=${AGENT_LIMITS.heapMb}`],
            stdio: ["pipe", "pipe", "inherit"],
        });
        this.#child.stdin!.on("error", () => {});
        this.#child.stdout!.on(
            "data",
            frames<Say>(
                (said) => this.#take(said),
                () => this.end("what it said cannot be read"),
            ),
        );
        this.#child.stdout!.on("error", () => {});

        this.gone = new Promise((resolve) => {
            const over = () => {
                this.#over();
                resolve();
            };

            this.#child.once("error", over);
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

    /** Whether it takes calls. */
    get open(): boolean {
        return !this.#ended && !this.#doomed;
    }

    /** Whether someone waits for a call, or holds something open, or has it for a first call that comes now. */
    get busy(): boolean {
        return this.#fresh || this.#calls.size > 0 || this.#handles.size > 0;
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
        this.#fresh = false;

        if (this.#ended) {
            return Promise.reject(new CallLost());
        }

        if (!this.awaited) {
            // It may have been quiet for long, with nothing to say.
            this.heard = performance.now();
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

            if (!this.#folders.has(ask.cwd)) {
                this.#works(ask.cwd);
            }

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

        if (this.awaited && this.heard > since) {
            // Its other calls go well: it ends with the last of them.
            this.#doomed = true;
        } else {
            this.end("a stopped call did not end");
        }
    }

    /** Note a folder that it works in, and its real path while the folder still answers. */
    #works(path: string): void {
        const folder: Folder = { path };
        const note = () => this.#all.note(this.pid, [...this.#folders.values()]);

        this.#folders.set(path, folder);
        note();
        folders
            .read(path, "realTarget", path)
            .then((real) => {
                folder.real = real;

                if (!this.#isOver) {
                    note();
                }
            })
            .catch(() => {});
    }

    #send(ask: Ask): void {
        if (!this.#ended) {
            this.#child.stdin!.write(frame(ask));
        }
    }

    #take(said: Say): void {
        this.heard = performance.now();

        switch (said.kind) {
            case "alive":
                return;

            case "command":
                if (said.on) {
                    this.#commands.set(said.pid, Date.now());
                } else {
                    this.#commands.delete(said.pid);
                }

                return;

            case "aside":
                this.#asides[said.on ? "add" : "delete"](said.path);

                return;

            case "copy":
                if (said.on) {
                    this.#copies.set(said.path, said.target);
                } else {
                    this.#copies.delete(said.path);
                }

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
            this.#all.changed();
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

        this.#ended = true;
        clearTimeout(this.#idle);

        const killed = [...this.#commands.keys()];
        // While it is there and hangs, a command's pid stays its own: also one that ended is still held.
        const holds = this.#child.exitCode === null && this.#child.signalCode === null;

        if (holds) {
            this.#commands.clear();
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

    #answerAll(): void {
        for (const call of this.#calls.values()) {
            call.answer(() => call.reject(new CallLost()));
        }
    }

    #over(): void {
        if (!this.#ended) {
            this.#ended = true;
            this.#all.log(
                `the process of agent ${this.name} ended by itself (${String(this.#child.signalCode ?? this.#child.exitCode)})`,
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

        this.#commands.clear();
        this.#answerAll();

        const held = [...this.#calls.values()].flatMap((call) => call.held ?? []);

        // A file that was cut off is put back before anyone else gets it.
        void Promise.all(
            [...this.#copies].map(([copy, target]) =>
                folders
                    .read(dirname(target), "restoreFile", copy, target)
                    .then(() =>
                        this.#all.log(`put ${target} back as it was: its write was cut off`),
                    )
                    .catch((error: unknown) =>
                        this.#all.log(
                            `${target} may be cut off: a whole copy from before is in ${copy} (${describe(error)})`,
                        ),
                    ),
            ),
        ).then(() => held.forEach(({ release }) => release()));
        this.#copies.clear();
        this.#isOver = true;
        this.#all.forget(this.pid);

        for (const change of this.#changes.values()) {
            change({ kind: "failed", error: new FileError("unknown", UNKNOWN) });
        }

        this.#calls.clear();
        this.#handles.clear();
        this.#changes.clear();

        for (const aside of this.#asides) {
            folders.read(dirname(aside), "removeFile", aside).catch(() => {});
        }

        this.#asides.clear();
    }
}

type AgentId = number | string;

export class AgentProcesses {
    readonly #dataDir: string;
    readonly log: (line: string) => void;
    /** The process of each agent that has one that takes calls. */
    readonly #open = new Map<AgentId, AgentProcess>();
    /** All that are not gone yet. */
    readonly #all = new Set<AgentProcess>();
    /** Who waits for a place, first come first. */
    #waiting: (() => void)[] = [];
    /** The last change of each file, by its real path. */
    readonly #locks = new Map<string, Promise<void>>();
    /** The files that a process holds which the system does not end. */
    readonly #stuck = new Set<string>();
    readonly #refused = new EventEmitter().setMaxListeners(0);
    #look: NodeJS.Timeout | undefined;
    #looked = 0;
    #closed = false;

    /** `wait`: how an agent waits for a folder that an old process may still write in, with a line in its session. */
    constructor(dataDir: string, log: (line: string) => void, wait: FolderHold = holdQuietly) {
        this.#dataDir = dataDir;
        this.log = log;
        this.#wait = wait;
    }

    readonly #wait: FolderHold;
    /** Processes of an earlier server that the system does not end, with the folders of their sessions. */
    readonly #left = new Set<Left>();
    readonly #closing = new AbortController();

    #noteOf(pid: number): string {
        return join(this.#dataDir, NOTES, `${pid}.json`);
    }

    /** Keep which folders a process works in, for a server that finds it after a crash. */
    note(pid: number | undefined, folders: Folder[]): void {
        if (pid === undefined) {
            return;
        }

        try {
            mkdirSync(join(this.#dataDir, NOTES), { recursive: true, mode: 0o700 });
            writeFileSync(this.#noteOf(pid), JSON.stringify(folders), { mode: 0o600 });
        } catch (error) {
            this.log(`the folders of the process ${pid} could not be kept: ${describe(error)}`);
        }
    }

    forget(pid: number | undefined): void {
        if (pid !== undefined) {
            rmSync(this.#noteOf(pid), { force: true });
        }
    }

    /** Notes of processes that are gone. */
    #forgetOthers(there: ReadonlySet<number>): void {
        if (!existsSync(join(this.#dataDir, NOTES))) {
            return;
        }

        for (const file of readdirSync(join(this.#dataDir, NOTES), { withFileTypes: true })) {
            if (!there.has(Number.parseInt(file.name, 10))) {
                rmSync(join(this.#dataDir, NOTES, file.name), { force: true });
            }
        }
    }

    /** The folders of an old process; undefined when nobody knows them. */
    #noted(pid: number): Folder[] | undefined {
        try {
            const read = JSON.parse(readFileSync(this.#noteOf(pid), "utf8")) as unknown;

            return Array.isArray(read) &&
                read.length > 0 &&
                read.every((each) => typeof (each as Folder | null)?.path === "string")
                ? (read as Folder[])
                : undefined;
        } catch {
            return undefined;
        }
    }

    /** An old process may still write in its folders: hold them until it has ended. */
    #hold(pid: number, started?: number): void {
        const folders = this.#noted(pid);

        this.log(
            `the system does not end the process ${pid} of an agent, which an earlier server left: work in ${folders?.map(({ path }) => path).join(", ") ?? "all folders, as its own is not known,"} waits for it`,
        );

        const left: Left = {
            pid,
            folders,
            gone: (async () => {
                while (!this.#closing.signal.aborted) {
                    await delay(AGENT_LIMITS.leftMs, undefined, {
                        ref: false,
                        signal: this.#closing.signal,
                    });
                    // An error says nothing.
                    const now = await startedAt(pid).catch(() => null);

                    if (now === null) {
                        continue;
                    }

                    started ??= now;

                    // Another process can have its number by now.
                    if (
                        now === undefined ||
                        started === undefined ||
                        Math.abs(now - started) > START_MS
                    ) {
                        break;
                    }
                }
            })()
                .then(() => {
                    this.log(`the process ${pid} of an earlier server has ended`);
                    this.#left.delete(left);
                    this.forget(pid);
                })
                .catch(() => {}),
        };

        this.#left.add(left);
    }

    /** Which of the folders has one of the places in it. One that does not answer may be the same. */
    async #sharedWith(
        shared: Folder[],
        places: string[],
        signal: AbortSignal | undefined,
    ): Promise<string | undefined> {
        const named = shared.find(({ path }) => places.some((place) => isWithin(place, path)));

        if (named !== undefined) {
            return named.path;
        }

        const real = (path: string) =>
            untilAborted(folders.read(path, "realTarget", path), signal).catch(() => undefined);
        const [realPlaces, realShared] = await Promise.all([
            Promise.all(places.map(real)),
            Promise.all(shared.map((each) => each.real ?? real(each.path))),
        ]);

        return shared.find((_, at) =>
            realPlaces.some(
                (place) =>
                    place === undefined ||
                    realShared[at] === undefined ||
                    isWithin(place, realShared[at]),
            ),
        )?.path;
    }

    /** Wait while an old process may still write where this call writes: a command can write anywhere in its folder. */
    async #settled(id: AgentId, ask: Work, signal: AbortSignal | undefined): Promise<void> {
        if (ask.kind === "call" && (READS.has(ask.method) || ask.handle !== undefined)) {
            return;
        }

        const named =
            ask.kind === "exec"
                ? [ask.options?.cwd]
                : ask.kind === "tool"
                  ? [(ask.args as { path?: unknown } | undefined)?.path]
                  : ask.args.slice(0, 2);
        const places = [
            ask.cwd,
            ...named.flatMap((each) =>
                typeof each === "string" && !each.includes("\0") ? resolvePath(ask.cwd, each) : [],
            ),
        ];

        for (const { pid, folders, gone } of [...this.#left]) {
            const path =
                folders === undefined ? ask.cwd : await this.#sharedWith(folders, places, signal);

            if (path === undefined) {
                continue;
            }

            const stop =
                signal === undefined
                    ? this.#closing.signal
                    : AbortSignal.any([signal, this.#closing.signal]);

            await this.#wait(id, { path, pid }, gone, stop).catch(() => {});

            if (signal?.aborted === true) {
                throw new CallStopped();
            }
        }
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
        if (this.#left.size > 0) {
            await this.#settled(id, ask, signal);
        }

        let at = process ?? (await this.#processOf(id, signal));

        // One with nothing to do may have made place meanwhile.
        while (process === undefined && !at.open) {
            at = await this.#processOf(id, signal);
        }

        this.#watch();

        return { done: await at.run(ask, hooks, signal), process: at };
    }

    async #processOf(id: AgentId, signal: AbortSignal | undefined): Promise<AgentProcess> {
        for (let mine = false; ; mine = true) {
            if (signal?.aborted === true) {
                throw new CallStopped();
            }

            if (this.#closed) {
                throw new CallLost();
            }

            const open = this.#open.get(id);

            if (open?.open === true) {
                return open;
            }

            if ((mine || this.#waiting.length === 0) && this.#room()) {
                return this.#start(id);
            }

            await new Promise<void>((resolve) => {
                const go = () => {
                    signal?.removeEventListener("abort", go);
                    this.#waiting = this.#waiting.filter((each) => each !== go);
                    resolve();
                };

                // Who waited already keeps its place in front.
                this.#waiting[mine ? "unshift" : "push"](go);
                signal?.addEventListener("abort", go, { once: true });
            });
        }
    }

    /** Whether one more may start; one that has nothing to do makes place. */
    #room(): boolean {
        if (this.#all.size < mostAgents()) {
            return true;
        }

        [...this.#all].find((each) => each.open && !each.busy)?.leave();

        return false;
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

            this.changed();
        });

        return started;
    }

    /** A place may be free: the first who waits looks again. */
    changed(): void {
        this.#waiting[0]?.();
    }

    /** End each process that says nothing while someone waits for it. */
    #watch(): void {
        if (this.#look !== undefined) {
            return;
        }

        this.#looked = performance.now();
        this.#look = setInterval(() => {
            const now = performance.now();
            const late = now - this.#looked - AGENT_LIMITS.lookMs;

            this.#looked = now;

            for (const each of this.#all) {
                // The machine slept, or the server was held: nobody could hear it meanwhile.
                if (late > AGENT_LIMITS.lookMs) {
                    each.heard += late;
                }

                if (each.awaited && now - each.heard > AGENT_LIMITS.silentMs) {
                    each.end(
                        `it said nothing for ${Math.round(AGENT_LIMITS.silentMs / 1000)} seconds`,
                    );
                }
            }

            if (this.#all.size === 0) {
                clearInterval(this.#look);
                this.#look = undefined;
            }
        }, AGENT_LIMITS.lookMs);
        this.#look.unref();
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
        this.#closing.abort();
        clearInterval(this.#look);
        this.#look = undefined;

        const all = [...this.#all];

        for (const each of all) {
            each.end();
        }

        for (const go of [...this.#waiting]) {
            go();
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
            const rows = await commandLines();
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

                        const stays = await killProcess(pid, at);

                        if (stays === undefined) {
                            this.forget(pid);
                            this.log(
                                `ended the process ${pid} of an agent, which an earlier server left`,
                            );
                        } else {
                            this.#hold(pid, stays);
                        }
                    } catch (error) {
                        this.log(
                            `could not end the process ${pid} that an earlier server left: ${describe(error)}`,
                        );
                        this.#hold(pid);
                    }
                }),
            );
            this.#forgetOthers(new Set([...left.map((each) => each.pid), ...this.pids]));
        } catch (error) {
            this.log(
                `could not look for processes that an earlier server left: ${describe(error)}`,
            );
        }
    }
}

/** Every process with its command line. */
async function commandLines(): Promise<{ pid: number; parent: number; command: string }[]> {
    if (process.platform === "linux") {
        // Not `ps`: BusyBox has another one.
        return new LinuxTable().list(true).flatMap(({ pid, ppid }) => {
            try {
                const command = readFileSync(`/proc/${pid}/cmdline`, "utf8")
                    .replace(/\0$/, "")
                    .replaceAll("\0", " ");

                return [{ pid, parent: ppid ?? 0, command }];
            } catch {
                return [];
            }
        });
    }

    const text =
        process.platform === "win32"
            ? await runProgram(
                  "powershell.exe",
                  [
                      "-NoProfile",
                      "-NonInteractive",
                      "-Command",
                      "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine }",
                  ],
                  30_000,
              )
            : await runProgram("ps", ["-A", "-ww", "-o", "pid=,ppid=,command="]);

    return text.split(/\r?\n/).flatMap((line) => {
        const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];

        return command === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), command }];
    });
}

/** End one process that was there at `seenAt`, and wait for that a moment: when it started, if it is still there. */
async function killProcess(pid: number, seenAt: number): Promise<number | undefined> {
    const started = await startedAt(pid);

    if (started === undefined || started > seenAt + START_MS) {
        return undefined;
    }

    if (process.platform === "win32") {
        await killCommand(pid);
    }

    for (let tries = 0; tries < 40; tries++) {
        try {
            process.kill(pid, tries === 0 ? "SIGKILL" : 0);
        } catch {
            return undefined;
        }

        await delay(50);
    }

    return started;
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

/** What changes nothing: it need not wait for an old process. */
const READS: ReadonlySet<string> = new Set([
    ...PLAIN,
    "openTextLineReader",
    "openBinaryReader",
    "openDirReader",
    "watch",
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

        // For a place, for the process, or for what it does now.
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
