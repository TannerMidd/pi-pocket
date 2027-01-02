/** A module declares recovery. Only the loader can turn that declaration into a durable task registration. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import {
    type AnyTask,
    type CompactionHooks,
    CompactionTask,
    type HookApi,
    type ConversationId,
    type Extension,
    type PromptInput,
    type Registry,
    type RunningTask,
    type TaskRuntime,
    type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import type { ModuleSource } from "../reload.ts";
import { FollowsDoc, RepoWatchesDoc, ScheduleDoc, WatchDoc } from "../docs.ts";

// The original kinds are stored identities, not rights attached to a display name or capability provider.
const originals = new Map([
    ["pocket.schedule", ["schedules.ts", "pocket-schedules"]],
    ["pocket.pr-watch", ["triggers.ts", "pocket-triggers"]],
    ["pocket.repo-watch", ["triggers.ts", "pocket-triggers"]],
    ["pocket.pip-follow", ["pip.ts", "pocket-pip"]],
]);
const reserved = (name: string) => originals.has(name) || name.startsWith("pocket.messages.");
const declarations = new WeakMap<AnyTask, { app: PocketApp; task: AnyTask }>();
const registered = new WeakMap<AnyTask, AnyTask>();
const registries = new WeakMap<PocketApp, Registry>();

/** These contain no executable code. A copy, or an ordinary task with a protected name, never resolves. */
export function recovery(
    app: PocketApp,
    registry: Registry,
    ...tasks: AnyTask[]
): readonly AnyTask[] {
    registries.set(app, registry);

    return Object.freeze(
        tasks.map((task) => {
            const { name, version } = task.definition;
            const token = Object.freeze({
                definition: Object.freeze({
                    name,
                    version,
                    initial: undefined,
                    phases: Object.freeze({}),
                    abort: undefined,
                }),
            });

            declarations.set(token, { app, task });

            return token;
        }),
    );
}

/** Prefer the original, then another enabled provider for new work. Edits keep the previous provider or fail. */
export function messageTask<T extends AnyTask>(
    app: PocketApp,
    base: T,
    previous?: string,
): T | undefined {
    const snapshot = registries.get(app)?.snapshot();
    const named = snapshot?.task(previous ?? base.definition.name);
    const found =
        named ??
        (previous === undefined
            ? snapshot?.tasks().find((task) => registered.get(task) === base)
            : undefined);

    return found !== undefined && registered.get(found) === base ? (found as T) : undefined;
}

// A registered phase may span an extension change. The same provider can resume; another cannot stand in for it.
const running = new WeakMap<object, () => boolean>();

export function providerOff(runtime: object): boolean {
    return running.get(runtime)?.() === false;
}

/** A phase can only run the actual stored task, never a caller's input, checkpoint or conversation. */
type State = { phase: string };
type Run = (
    task: RunningTask<unknown, State, null>,
    runtime: TaskRuntime<unknown, State, null, object>,
    context: Context,
) => Promise<void>;

async function ownsRecord(
    app: PocketApp,
    base: AnyTask,
    stored: RunningTask<unknown, State, null>,
    context: Context,
): Promise<boolean> {
    const { conversationId: id, id: taskId } = stored;
    const input = stored.input as {
        scheduleId: string;
        watchId: string;
        userId: string;
        sessionId: number;
    };

    if (base === app.schedules.task) {
        return (
            (await app.harness.snapshot(ScheduleDoc, id, context))?.items[input.scheduleId]
                ?.taskId === taskId
        );
    }

    if (base === app.watches.task) {
        return (await app.harness.snapshot(WatchDoc, id, context))?.watch?.taskId === taskId;
    }

    if (base === app.repoWatches.task) {
        const row = (await app.harness.snapshot(RepoWatchesDoc, context))?.items[input.watchId];

        return row?.taskId === taskId && row.target === Number(id);
    }

    const follows = await app.harness.snapshot(FollowsDoc, id, context);

    return (
        app.pip.ownerOf(id) === input.userId &&
        Object.values(follows?.items ?? {}).some(
            (follow) =>
                follow.taskId === Number(taskId) &&
                follow.session === input.sessionId &&
                follow.doneAt === undefined,
        )
    );
}

function registration(app: PocketApp, task: AnyTask, name: string): AnyTask {
    const { version, initial, phases, abort } = task.definition;

    const guard =
        (run: Run, phase?: string): Run =>
        async (invocation, runtime, context) => {
            const stored = await app.harness.getTask(runtime.taskId, context);

            if (
                stored === undefined ||
                stored.kind !== name ||
                stored.version !== version ||
                stored.conversationId !== runtime.conversationId ||
                stored.id !== invocation.id ||
                !stored.background ||
                stored.owner !== undefined ||
                stored.state.status !== "running" ||
                stored.abortRequested !== (phase === undefined) ||
                (phase !== undefined && (stored.state.checkpoint as State).phase !== phase) ||
                !isDeepStrictEqual(stored.input, invocation.input) ||
                !isDeepStrictEqual(stored.state.checkpoint, invocation.state.checkpoint)
            ) {
                throw new Error("Not a current message task.");
            }

            const record = stored as RunningTask<unknown, State, null>;

            // A handoff leaves the previous task with no row. It can finish, but cannot act on the new row.
            if (!(await ownsRecord(app, task, record, context))) {
                return runtime.commit(
                    () =>
                        ({
                            status: "terminal",
                            outcome:
                                phase === undefined
                                    ? { status: "aborted" }
                                    : { status: "completed", result: null },
                        }) as const,
                    context,
                );
            }

            // Pi Durable can continue the previous invocation when its registration goes away between phases.
            // Park it, leaving its checkpoint intact, instead of faulting it or executing after unload.
            const active = () => messageTask(app, task, name) !== undefined;

            if (phase !== undefined && !active()) {
                return runtime.sleepUntil(runtime.now() + 1_000, record.state.checkpoint, context);
            }

            running.set(runtime, active);

            try {
                return await run(record, runtime, context);
            } finally {
                running.delete(runtime);
            }
        };

    const bound = Object.freeze({
        definition: Object.freeze({
            name,
            version,
            initial,
            phases: Object.freeze(
                Object.fromEntries(
                    Object.entries(phases).map(([phase, run]) => [phase, guard(run as Run, phase)]),
                ),
            ),
            abort: guard(abort as Run),
        }),
    });

    registered.set(bound, task);

    return bound;
}

// Keep the actual call object, its original identifiers and invocation context. No plugin-selected caller, user or key.
const compactions = new WeakMap<
    HookApi,
    { context: Context; input: Parameters<CompactionHooks["beforeCompact"]>[0] }
>();

export function messageCompaction(
    input: Parameters<CompactionHooks["beforeCompact"]>[0],
    api: HookApi,
    context: Context,
): boolean {
    const call = compactions.get(api);

    return call?.input === input && call.context === context;
}

const calls = new WeakMap<
    ToolExecutionApi,
    {
        name: string;
        context: Context;
        conversationId: ConversationId;
        taskId: ToolExecutionApi["taskId"];
        callId: string;
        tasks: readonly AnyTask[];
    }
>();
const prompts = new WeakMap<
    PromptInput,
    { conversationId: ConversationId; tasks: readonly AnyTask[] }
>();

export function messageCall<T extends AnyTask>(
    app: PocketApp,
    task: T,
    api: ToolExecutionApi,
    context: Context,
    name?: string,
): T {
    const call = calls.get(api);
    const bound = call?.tasks.find((each) => registered.get(each) === task);

    if (
        call === undefined ||
        (name !== undefined && call.name !== name) ||
        call.context !== context ||
        call.conversationId !== api.conversationId ||
        call.taskId !== api.taskId ||
        call.callId !== api.callId ||
        bound === undefined ||
        messageTask(app, task, bound.definition.name) !== bound
    ) {
        throw new Error("A current message tool call is required.");
    }

    return bound as T;
}

export function messagePrompt(app: PocketApp, task: AnyTask, input: PromptInput): boolean {
    const prompt = prompts.get(input);

    return (
        prompt !== undefined &&
        prompt.conversationId === input.conversationId &&
        prompt.tasks.some(
            (each) =>
                registered.get(each) === task &&
                messageTask(app, task, each.definition.name) === each,
        )
    );
}

/** Called after the loader checked names and before it publishes any part of a replacement. */
export function resolveMessageRecovery(
    extension: Extension,
    module: { file: string; source: ModuleSource },
): Extension {
    const tasks = extension.tasks?.map((token) => {
        const declaration = declarations.get(token);

        if (declaration === undefined) {
            if (reserved(token.definition.name)) {
                throw new Error(
                    "Use the message provider's recovery declaration, not a reserved task kind.",
                );
            }

            return token;
        }

        const { app, task } = declaration;
        const kind = task.definition.name;
        const [file, original] = originals.get(kind)!;
        const source = JSON.stringify([module.source, module.file, extension.name, kind]);
        const name =
            module.source === "built-in" && file === module.file && original === extension.name
                ? kind
                : `pocket.messages.${createHash("sha256").update(source).digest("hex")}`;

        return registration(app, task, name);
    });

    if (!tasks?.some((task) => registered.has(task))) {
        return extension;
    }

    return {
        ...extension,
        tasks,
        ...(extension.tools === undefined
            ? {}
            : {
                  tools: extension.tools.map((tool) => ({
                      ...tool,
                      async execute(args, api, context) {
                          const { taskId, conversationId, callId } = api;

                          calls.set(api, {
                              name: tool.name,
                              context,
                              taskId,
                              conversationId,
                              callId,
                              tasks,
                          });

                          try {
                              return await tool.execute(args, api, context);
                          } finally {
                              calls.delete(api);
                          }
                      },
                  })),
              }),
        ...(extension.hooks === undefined
            ? {}
            : {
                  hooks: extension.hooks.map((hook) => {
                      const before = (hook.handlers as Partial<CompactionHooks>).beforeCompact;

                      if (
                          hook.task !== CompactionTask.definition.name ||
                          before === undefined ||
                          !tasks.some(
                              (task) =>
                                  registered.get(task)?.definition.name === "pocket.pip-follow",
                          )
                      ) {
                          return hook;
                      }

                      const beforeCompact: CompactionHooks["beforeCompact"] = async (
                          input,
                          api,
                          context,
                      ) => {
                          compactions.set(api, { input, context });

                          try {
                              return await before(input, api, context);
                          } finally {
                              compactions.delete(api);
                          }
                      };

                      return { ...hook, handlers: { ...hook.handlers, beforeCompact } };
                  }),
              }),
        ...(extension.sections === undefined
            ? {}
            : {
                  sections: extension.sections.map((section) => ({
                      ...section,
                      async render(input, context) {
                          prompts.set(input, { conversationId: input.conversationId, tasks });

                          try {
                              return await section.render(input, context);
                          } finally {
                              prompts.delete(input);
                          }
                      },
                  })),
              }),
    };
}
