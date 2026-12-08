/**
 * Commands people run themselves from the message box, as in Pi's terminal app: `!git status` runs in the session's
 * folder and Pi sees what it printed; `!!git status` shows only to the people here. Each command is a background task,
 * so it shows in Running now and can be stopped there. A restart while one runs does not run it again: it may have
 * done part of its work, so its entry says it was cut off. The entry goes in as a write submission, which Pi Durable
 * queues while Pi works and places where a message can go.
 */
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
    type ConversationId,
    defineTask,
    type EntryDraft,
    type Task,
    type TaskId,
    type TaskState,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { ShellRequestsDoc } from "./docs.ts";
import { SHELL_ENTRY, type ShellData } from "./entry-format.ts";
import { describe, HttpError } from "./errors.ts";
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

/** A task whose outcome is already decided will not run `phases.run` or `abort` again. */
function isFinishedTask(
    record:
        { readonly state: { readonly status: TaskState<unknown, unknown>["status"] } } | undefined,
): boolean {
    return (
        record === undefined ||
        record.state.status === "terminal" ||
        record.state.status === "completing"
    );
}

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

export class Shell {
    readonly #app: PocketApp;
    readonly task: Task<ShellInput, { phase: "run" }, null, object>;
    /** What each running command printed so far, so a stopped one keeps it. Lost with a restart, as the command is. */
    readonly #tails = new Map<number, { output: string; clipped: boolean }>();
    /** Active `!` shell tasks per conversation (with initiator), so incompatible remote Git mutations wait and revoked work stops. */
    readonly #running = new Map<ConversationId, Map<number, { taskId: TaskId; by: string }>>();
    /** Live tasks whose terminal transition is already watched to clean up `#running` after any finish race. */
    readonly #watching = new Set<number>();

    #markRunning(id: ConversationId, taskId: TaskId, by: string): void {
        let map = this.#running.get(id);

        if (map === undefined) {
            map = new Map();
            this.#running.set(id, map);
        }

        map.set(Number(taskId), { taskId, by });
    }

    #clearRunning(id: ConversationId, taskId: number): void {
        const map = this.#running.get(id);

        if (map === undefined) {
            return;
        }

        map.delete(taskId);

        if (map.size === 0) {
            this.#running.delete(id);
        }
    }

    #watchFinish(id: ConversationId, taskId: TaskId): void {
        const numericId = Number(taskId);

        if (this.#watching.has(numericId) || typeof this.#app.harness?.waitForTask !== "function") {
            return;
        }

        this.#watching.add(numericId);

        const done = () => {
            this.#watching.delete(numericId);
            this.#clearRunning(id, numericId);
        };

        void this.#app.harness.waitForTask(taskId, BACKGROUND_CONTEXT).then(done, done);
    }

    /** Whether any `!` shell command is currently running in `id`. */
    hasRunning(id: ConversationId): boolean {
        return (this.#running.get(id)?.size ?? 0) > 0;
    }

    /** Conversations that currently have at least one running `!` shell command. */
    runningConversations(): ConversationId[] {
        return [...this.#running.keys()];
    }

    /** Abort running `!` shell tasks in `ids` whose initiator can no longer steer there (leaving authorized tasks running). */
    async abortRevoked(ids: Iterable<ConversationId>, personId?: string): Promise<void> {
        const aborts: Promise<void>[] = [];

        for (const id of ids) {
            const active = this.#running.get(id);

            if (active === undefined) {
                continue;
            }

            for (const entry of active.values()) {
                if (
                    (personId === undefined || entry.by === personId) &&
                    this.#app.steeringUser(id, entry.by) === undefined
                ) {
                    aborts.push(
                        this.#app.harness
                            .abortTask(entry.taskId, BACKGROUND_CONTEXT)
                            .then(() => undefined)
                            .catch(() => {}),
                    );
                }
            }
        }

        if (aborts.length > 0) {
            await Promise.all(aborts);
        }
    }

    constructor(app: PocketApp) {
        this.#app = app;
        this.task = defineTask<ShellInput, { phase: "run" }, null>({
            name: TASK,
            version: 1,
            initial: () => ({ phase: "run" }),
            phases: {
                run: async (task, runtime, context) => {
                    const taskId = Number(task.id);

                    this.#markRunning(runtime.conversationId, task.id, task.input.by);

                    try {
                        const permitted = () =>
                            app.steeringUser(runtime.conversationId, task.input.by) !== undefined;

                        if (!permitted()) {
                            return runtime.commit(() => finished, context);
                        }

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
                        this.#clearRunning(runtime.conversationId, taskId);
                    }
                },
            },
            abort: async (task, runtime, context) => {
                // Recorded once: a command that already wrote its entry keeps it. A stopped one keeps what it printed.
                const taskId = Number(task.id);
                const tail = this.#tails.get(taskId);

                this.#tails.delete(taskId);

                try {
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
                } finally {
                    this.#clearRunning(runtime.conversationId, taskId);
                }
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
        app.requireSteer(user);

        const unavailable = app.workspaceUnavailable(app.cwdOf(id));

        if (unavailable !== undefined) {
            throw new HttpError(409, unavailable);
        }

        await app.requireDriver(id, user);

        if (app.workspace.hasRemoteMutationInFlight(id)) {
            throw new HttpError(
                409,
                "A remote Git change is already in progress here: wait for it to finish first.",
            );
        }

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
        const { taskId, track } = await app.harness.commit(async (tx) => {
            const requests = await tx.doc(ShellRequestsDoc, id);
            const known = key === undefined ? undefined : requests.items[key];

            if (known !== undefined) {
                const record = await tx.task(known as unknown as TaskId);

                return { taskId: known, track: !isFinishedTask(record) };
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

                if (isFinishedTask(record)) {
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

            return { taskId: created, track: true };
        }, BACKGROUND_CONTEXT);

        if (track) {
            const typedTaskId = taskId as unknown as TaskId;

            this.#markRunning(id, typedTaskId, user.id);

            try {
                const current = await app.harness.getTask(typedTaskId, BACKGROUND_CONTEXT);

                if (isFinishedTask(current)) {
                    this.#clearRunning(id, taskId);
                } else {
                    this.#watchFinish(id, typedTaskId);
                }
            } catch (error) {
                this.#clearRunning(id, taskId);

                throw error;
            }
        }

        return { taskId };
    }

    /** Stop a command that is still running. Anyone who can steer may: stopping is the safe direction. */
    async stop(id: ConversationId, user: User, taskId: number): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteerIn(id, user);
        const task = Number.isInteger(taskId)
            ? await app.harness.getTask(taskId as unknown as TaskId, BACKGROUND_CONTEXT)
            : undefined;

        if (task === undefined || task.kind !== TASK || task.conversationId !== id) {
            throw new HttpError(404, "No such command here.");
        }

        if (isFinishedTask(task)) {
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
