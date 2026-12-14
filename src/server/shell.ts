/**
 * Commands people run themselves from the message box, as in Pi's terminal app: `!git status` runs in the session's
 * folder and Pi sees what it printed; `!!git status` shows only to the people here. Each command is a background task,
 * so it shows in Running now and can be stopped there. A restart while one runs does not run it again: it may have
 * done part of its work, so its entry says it was cut off. The entry goes in as a write submission, which Pi Durable
 * queues while Pi works and places where a message can go.
 */
import { realpathSync } from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
    type CommitPublication,
    type ConversationId,
    type Cursor,
    defineTask,
    type EntryDraft,
    type Storage,
    type Task,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { ShellRequestsDoc } from "./docs.ts";
import { SHELL_ENTRY, type ShellData } from "./entry-format.ts";
import { describe, HttpError } from "./errors.ts";
import { workspaceScheme } from "./paths.ts";
import { ownRequest } from "./requests.ts";

const TASK = "pocket.shell";
/** How long a command may run. */
const TIMEOUT_SECONDS = 600;
/** How much of what a command printed is kept: its end, where results and errors usually are. */
const TAIL_CHARS = 30_000;
const MAX_COMMAND = 4000;
/** Terminal escape codes (colors, cursor moves): some tools print them even when nobody reads a terminal. */
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

export type ShellInput = { command: string; by: string; name: string; context: boolean };

const finished = { status: "terminal", outcome: { status: "completed", result: null } } as const;

/** What Pi gets for a command, as Pi's terminal app words it. */
function shellMessage(data: ShellData, speaker: (text: string) => string): string {
    const notes: string[] = [];

    if (data.clipped) {
        notes.push("Only the end of the output is shown.");
    }

    if (data.status === "timeout") {
        notes.push(
            `The command did not finish within ${TIMEOUT_SECONDS / 60} minutes and was stopped.`,
        );
    } else if (data.status === "interrupted") {
        notes.push(
            "The command was cut off by a server restart; it may have done part of its work.",
        );
    } else if (data.status === "stopped") {
        notes.push("The command was stopped before it finished.");
    } else if (data.status === "failed") {
        notes.push("The command could not run.");
    } else if (data.code !== undefined && data.code !== 0) {
        notes.push(`Command exited with code ${data.code}`);
    }

    const output = data.output.trim() === "" ? "(no output)" : data.output.replace(/\s+$/, "");

    return speaker(
        `Ran \`${data.command}\`\n\`\`\`\n${output}\n\`\`\`${notes.length === 0 ? "" : `\n\n${notes.join("\n")}`}`,
    );
}

/** How many request ids of finished commands a conversation keeps, to run a retried `!` request once. A running command's is always kept. */
const KEEP_REQUESTS = 100;
const LIVE_SHELL_STATUSES = ["pending", "running", "waiting", "sleeping", "completing"] as const;

export type LiveShellTaskState = "none" | "live" | "uncertain" | "interrupted";

/** Capture a local folder's real path alongside the given path so symlink switches cannot hide an active checkout. */
function trackedCwds(cwd: string): string[] {
    if (cwd === "") {
        return [];
    }

    if (workspaceScheme(cwd) !== undefined) {
        return [cwd];
    }

    try {
        const real = realpathSync.native(cwd);

        return real === cwd ? [cwd] : [cwd, real];
    } catch {
        return [cwd];
    }
}

export class Shell {
    readonly #app: PocketApp;
    readonly task: Task<ShellInput, { phase: "run" }, null, object>;
    /** What each running command printed so far, so a stopped one keeps it. Lost with a restart, as the command is. */
    readonly #tails = new Map<number, { output: string; clipped: boolean }>();
    /** In-flight `start()` admissions between authorization and durable commit. */
    readonly #starting = new Map<ConversationId, number>();
    /** Starting working directories for in-flight `start()` admissions. */
    readonly #startingCwds = new Map<symbol, string[]>();
    /** Non-terminal durable `pocket.shell` task ids per conversation, seeded on recovery and kept in sync by commits. */
    readonly #live = new Map<ConversationId, Set<number>>();
    /** Currently executing `pocket.shell` `run` phase task ids per conversation. */
    readonly #executing = new Map<ConversationId, Set<number>>();
    /** Actual execution working directories per running `pocket.shell` task id, kept until `finally`. */
    readonly #executingCwds = new Map<number, string[]>();

    constructor(app: PocketApp) {
        this.#app = app;
        this.task = defineTask<ShellInput, { phase: "run" }, null>({
            name: TASK,
            version: 1,
            initial: () => ({ phase: "run" }),
            phases: {
                run: async (task, runtime, context) => {
                    const taskId = Number(task.id);

                    this.#track(this.#executing, runtime.conversationId, taskId);

                    try {
                        const permitted = () =>
                            app.steeringUser(runtime.conversationId, task.input.by) !== undefined &&
                            app.releasedWorktreeMessage(runtime.conversationId) === undefined;

                        if (!permitted()) {
                            return runtime.commit(() => finished, context);
                        }

                        this.#executingCwds.set(
                            taskId,
                            trackedCwds(app.cwdOf(runtime.conversationId)),
                        );

                        // Set before the command starts: finding it set means a restart cut the command off.
                        const started = await runtime.memo<number>("started", context);
                        let data: ShellData;

                        if (started !== undefined) {
                            data = { ...task.input, output: "", status: "interrupted", taskId };
                        } else {
                            await runtime.memo("started", Date.now(), context);
                            // A workspace URI whose provider is off has no environment: the command fails, as Pi's do.
                            const env = await runtime.env(context).then(
                                (found) => ({ found }),
                                (error: unknown) => ({ error: describe(error) }),
                            );

                            if ("found" in env && env.found !== undefined) {
                                this.#executingCwds.set(taskId, trackedCwds(env.found.cwd));
                            }

                            if (!permitted()) {
                                return runtime.commit(() => finished, context);
                            }

                            data =
                                "error" in env
                                    ? { ...task.input, output: env.error, status: "failed", taskId }
                                    : await this.#run(task.input, taskId, env.found, context);
                        }

                        await this.#record(runtime.conversationId, data, context);
                        this.#tails.delete(taskId);
                        await runtime.commit(() => finished, context);
                    } finally {
                        this.#executingCwds.delete(taskId);
                        this.#untrack(this.#executing, runtime.conversationId, taskId);
                    }
                },
            },
            abort: async (task, runtime, context) => {
                // Recorded once: a command that already wrote its entry keeps it. A stopped one keeps what it printed.
                const taskId = Number(task.id);
                const tail = this.#tails.get(taskId);

                this.#tails.delete(taskId);
                await this.#record(
                    runtime.conversationId,
                    {
                        ...task.input,
                        output: tail?.output ?? "",
                        ...(tail?.clipped ? { clipped: true } : {}),
                        status: "stopped",
                        taskId,
                    },
                    context,
                );
                await runtime.commit(
                    () => ({ status: "terminal", outcome: { status: "aborted" } }),
                    context,
                );
            },
        });
    }

    async #run(
        input: ShellInput,
        taskId: number,
        env: ExecutionEnv | undefined,
        context: Context,
    ): Promise<ShellData> {
        const base = { ...input, taskId };

        if (env === undefined) {
            return {
                ...base,
                output: "This session has no folder to run commands in.",
                status: "failed",
            };
        }

        let output = "";
        let clipped = false;
        const result = await env.exec(
            input.command,
            {
                timeout: TIMEOUT_SECONDS,
                onOutput: (text) => {
                    output += text;

                    if (output.length > TAIL_CHARS * 2) {
                        output = output.slice(-TAIL_CHARS);
                        clipped = true;
                    }

                    this.#tails.set(taskId, {
                        output: output.slice(-TAIL_CHARS),
                        clipped: clipped || output.length > TAIL_CHARS,
                    });
                },
            },
            context,
        );

        if (output.length > TAIL_CHARS) {
            output = output.slice(-TAIL_CHARS);
            clipped = true;
        }

        const tail = clipped ? { clipped: true } : {};

        if (!result.ok) {
            const timeout = result.error.code === "timeout";

            return {
                ...base,
                ...tail,
                output: timeout ? output : `${output}\n${result.error.message}`.trim(),
                status: timeout ? "timeout" : "failed",
            };
        }

        return { ...base, ...tail, output, code: result.value.exitCode, status: "done" };
    }

    /** Write a command's entry, once per command whatever runs it again. */
    async #record(id: ConversationId, raw: ShellData, context: Context): Promise<void> {
        const app = this.#app;
        const data = { ...raw, output: raw.output.replace(ANSI, "") };
        const entry: EntryDraft = {
            kind: SHELL_ENTRY,
            data,
            ...(data.context
                ? {
                      model: [
                          {
                              role: "user",
                              content: [
                                  {
                                      type: "text",
                                      text: shellMessage(data, (text) =>
                                          app.commands.messageText({ name: data.name }, text),
                                      ),
                                  },
                              ],
                              timestamp: Date.now(),
                          } as Message,
                      ],
                  }
                : {}),
        };
        // A command Pi sees is the person's, like a message: Pi works for them from there, so they cannot allow the
        // calls it leads to where approvals need someone else. One Pi does not see is nobody's.
        const requestId = data.context
            ? ownRequest(data.by, `shell-${data.taskId}`)
            : `shell:${data.taskId}`;
        const conversation = await app.conversation(id);

        if (app.steeringUser(id, data.by) !== undefined) {
            await conversation.submit({ type: "write", entry, requestId }, context);
        }
    }

    /**
     * Run a command someone typed. With Lancet Guard on, a command from anyone but the owner must be one the guard
     * allows outright: nobody is asked about it, as nobody would be asked about Pi's own call without the guard.
     */
    async start(
        id: ConversationId,
        user: User,
        request: { command?: unknown; context?: unknown; requestId?: unknown },
    ): Promise<{ taskId: number }> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        app.requireWorktreeNotReleased(id);
        app.sessionCleanup.autoWorktreeCleanup.cancelCompletionRelease(id);
        await app.conversation(id);
        const command = typeof request.command === "string" ? request.command.trim() : "";

        if (command === "") {
            throw new HttpError(400, "Say which command to run, such as !git status.");
        }

        if (command.length > MAX_COMMAND) {
            throw new HttpError(413, `Commands are limited to ${MAX_COMMAND} characters.`);
        }

        // A command is stored and shown as typed, and runs from what is stored: one that holds a value an extension hides
        // (`host.hide`) would keep it in the transcript. The extension's variable carries the value instead.
        if (app.hidden.replace(command, id) !== command) {
            throw new HttpError(
                400,
                "This command holds a hidden value, which would be stored and shown. Use the variable that carries it instead, such as $NAME.",
            );
        }

        const startToken = Symbol("shell-start");

        this.#starting.set(id, (this.#starting.get(id) ?? 0) + 1);
        this.#startingCwds.set(startToken, trackedCwds(app.cwdOf(id)));

        try {
            if (user.role !== "owner" && app.guardOn()) {
                const judged = await app.guard.judge("bash", { command }, app.cwdOf(id));

                if (judged !== undefined && judged.decision.action !== "allow") {
                    throw new HttpError(
                        403,
                        `Lancet Guard does not allow this command to run unasked: ${judged.decision.reason}. Ask Pi to run it instead.`,
                    );
                }
            }

            const input: ShellInput = {
                command,
                by: user.id,
                name: user.name,
                context: request.context !== false,
            };
            // The command and its request id go in one commit: a request sent again finds its command, after a restart too.
            const key =
                typeof request.requestId === "string" && request.requestId !== ""
                    ? `${user.id}:${request.requestId.slice(0, 64)}`
                    : undefined;
            const taskId = await app.harness.commit(async (tx) => {
                await app.requireWorktreeNotReleasedInTx(tx, id);
                const requests = await tx.doc(ShellRequestsDoc, id);
                const known = key === undefined ? undefined : requests.items[key];

                if (known !== undefined) {
                    return known;
                }

                // Past the most kept, the oldest finished ones make room; a command still running keeps its request id,
                // however many follow. Tasks are read before the new one is made: a commit reads tables before it writes.
                const finished: string[] = [];
                const extra =
                    key === undefined ? 0 : Object.keys(requests.items).length + 1 - KEEP_REQUESTS;

                for (const [old, oldTask] of Object.entries(requests.items)) {
                    if (finished.length >= extra) {
                        break;
                    }

                    const record = await tx.task(oldTask as unknown as TaskId);

                    if (record === undefined || record.state.status === "terminal") {
                        finished.push(old);
                    }
                }

                const created = Number(
                    await tx.createTask(this.task, input, {
                        ownership: { kind: "conversation" },
                        background: true,
                        conversationId: id,
                    }),
                );

                if (key !== undefined) {
                    for (const old of finished) {
                        delete requests.items[old];
                    }

                    requests.items[key] = created;
                }

                return created;
            }, BACKGROUND_CONTEXT);

            return { taskId };
        } finally {
            this.#startingCwds.delete(startToken);
            const remaining = (this.#starting.get(id) ?? 1) - 1;

            if (remaining <= 0) {
                this.#starting.delete(id);
            } else {
                this.#starting.set(id, remaining);
            }
        }
    }

    #track(map: Map<ConversationId, Set<number>>, id: ConversationId, taskId: number): void {
        let tasks = map.get(id);

        if (tasks === undefined) {
            tasks = new Set();
            map.set(id, tasks);
        }

        tasks.add(taskId);
    }

    #untrack(map: Map<ConversationId, Set<number>>, id: ConversationId, taskId: number): void {
        const tasks = map.get(id);

        if (tasks === undefined) {
            return;
        }

        tasks.delete(taskId);

        if (tasks.size === 0) {
            map.delete(id);
        }
    }

    /** Seed live durable `pocket.shell` tasks at startup so synchronous barriers see recovered shells immediately. */
    async recover(storage: Storage): Promise<void> {
        this.#live.clear();

        for (const status of LIVE_SHELL_STATUSES) {
            let cursor: Cursor | undefined;

            do {
                const page = await storage.scanTasks(
                    { kind: TASK, status },
                    256,
                    cursor,
                    BACKGROUND_CONTEXT,
                );

                for (const record of page.items) {
                    this.#track(this.#live, record.conversationId, Number(record.id));
                }

                cursor = page.next;
            } while (cursor !== undefined);
        }
    }

    /** Track durable `pocket.shell` task lifecycle transitions from Session commit publications. */
    observeCommit(publication: CommitPublication): void {
        for (const change of publication.changes) {
            if (change.type !== "task" || change.value.kind !== TASK) {
                continue;
            }

            if (change.value.state.status === "terminal") {
                this.#untrack(this.#live, change.value.conversationId, Number(change.value.id));
            } else {
                this.#track(this.#live, change.value.conversationId, Number(change.value.id));
            }
        }
    }

    /** Synchronous check for starting, pending, or running Pocket shell commands in `id` or its subagents. */
    hasActive(id: ConversationId): boolean {
        for (const each of this.#app.conversationsOf(id)) {
            if (
                (this.#starting.get(each) ?? 0) > 0 ||
                (this.#live.get(each)?.size ?? 0) > 0 ||
                (this.#executing.get(each)?.size ?? 0) > 0
            ) {
                return true;
            }
        }

        return false;
    }

    /** Conversations with a known starting, pending, or running Pocket shell command. */
    activeConversations(): ConversationId[] {
        return [
            ...new Set([...this.#starting.keys(), ...this.#live.keys(), ...this.#executing.keys()]),
        ];
    }

    /** Working directories of starting, pending, or running Pocket shell commands (including original and resolved local execution folders after session moves or symlink switches). */
    activeCwds(): string[] {
        const cwds = new Set<string>();

        for (const list of this.#startingCwds.values()) {
            for (const cwd of list) {
                cwds.add(cwd);
            }
        }

        for (const list of this.#executingCwds.values()) {
            for (const cwd of list) {
                cwds.add(cwd);
            }
        }

        for (const each of this.activeConversations()) {
            cwds.add(this.#app.cwdOf(each));
        }

        return [...cwds];
    }

    /** Transaction-scoped check for any live durable `pocket.shell` task in `id` or its subagents. */
    async hasLiveTaskInTx(tx: Tx, id: ConversationId): Promise<boolean> {
        if (this.hasActive(id)) {
            return true;
        }

        for (const each of this.#app.conversationsOf(id)) {
            for (const status of LIVE_SHELL_STATUSES) {
                const page = await tx.scanTasks({ conversationId: each, kind: TASK, status }, 1);

                if (page.items.length > 0) {
                    return true;
                }
            }
        }

        return false;
    }

    /** Durable fail-closed check for active Pocket shell commands in `id` or its subagents. */
    async liveState(
        id: ConversationId,
        options: { interrupted?: () => boolean } = {},
    ): Promise<LiveShellTaskState> {
        if (options.interrupted?.() === true) {
            return "interrupted";
        }

        if (this.hasActive(id)) {
            return "live";
        }

        let graph;

        try {
            graph = await this.#app.harness.watchTaskGraph(BACKGROUND_CONTEXT);
        } catch {
            return options.interrupted?.() === true ? "interrupted" : "uncertain";
        }

        try {
            if (options.interrupted?.() === true) {
                return "interrupted";
            }

            const treeIds = new Set(this.#app.conversationsOf(id).map(Number));

            for (const node of Object.values(graph.value.tasks)) {
                if (node.kind === TASK && treeIds.has(Number(node.conversationId))) {
                    return "live";
                }
            }

            return "none";
        } finally {
            await graph.stop().catch(() => {});
        }
    }

    /** Stop a command that is still running. Anyone who can steer may: stopping is the safe direction. */
    async stop(id: ConversationId, user: User, taskId: number): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        const task = Number.isInteger(taskId)
            ? await app.harness.getTask(taskId as unknown as TaskId, BACKGROUND_CONTEXT)
            : undefined;

        if (task === undefined || task.kind !== TASK || task.conversationId !== id) {
            throw new HttpError(404, "No such command here.");
        }

        if (task.state.status === "terminal") {
            return;
        }

        await app.harness.abortTask(task.id, BACKGROUND_CONTEXT);
    }

    /** What a running command has printed so far (its end), or undefined when it printed nothing or is not running. */
    printed(taskId: number): string | undefined {
        return this.#tails.get(taskId)?.output.replace(ANSI, "");
    }

    /** The command a running task runs, for Running now. */
    async describe(taskId: TaskId): Promise<string | undefined> {
        const task = await this.#app.harness.getTask(taskId, BACKGROUND_CONTEXT);

        return task?.kind === TASK ? (task.input as ShellInput).command : undefined;
    }
}
