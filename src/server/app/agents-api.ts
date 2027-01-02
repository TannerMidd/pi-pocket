/** Checked supervision. A provider chooses work and wording, never the actor, permission or approval. */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
    AgentDoc,
    AssistantEntry,
    type ConversationId,
    type EntryId,
    GenerationTask,
    type HookApi,
    LiveDoc,
    type TaskId,
    ToolTask,
    type ToolTaskCheckpoint,
    type ToolTaskInput,
    type Tx,
} from "@earendil-works/pi-durable";
import {
    type AgentRuns,
    type AgentTask,
    LinkedWatchDoc,
    type RunOutcomeLabel,
    type RunOutcomes,
    excerpt,
} from "../api/agents.ts";
import type { ApprovalCall } from "../api/approvals.ts";
import { SubagentsDoc } from "../api/subagent-runs.ts";
import type { PocketApp } from "../app.ts";
import { HeldDoc, InterruptsDoc, PlanDoc } from "../docs.ts";
import { HttpError } from "../errors.ts";
import type { ExtensionWeb, LinkedSessionsApi } from "../host.ts";
import { requestFor, requestPerson } from "../requests.ts";
import { afterStops } from "../resend.ts";

const refused = () => new HttpError(403, "This invocation cannot act for that session.");

/** This is the persisted execute intent, not arguments supplied by an extension or a saved call id. */
async function toolIntent(tx: Tx, api: ApprovalCall | HookApi) {
    const task = await tx.task(api.taskId);

    if (
        task?.conversationId !== api.conversationId ||
        task.kind !== ToolTask.definition.name ||
        task.abortRequested ||
        task.state.status !== "running"
    ) {
        throw refused();
    }

    const input = task.input as ToolTaskInput;
    const call = input.kind === "model" ? input.callId : input.call.id;
    const checkpoint = task.state.checkpoint as ToolTaskCheckpoint;

    if (("callId" in api && api.callId !== call) || checkpoint.phase !== "execute") {
        throw refused();
    }

    // Only Durable can identify the parent whose script approval limit applies.
    const parent =
        input.kind === "nested"
            ? {
                  conversationId: task.conversationId,
                  taskId: input.parent,
                  callId: input.parentCallId,
              }
            : undefined;

    return { args: checkpoint.arguments, parent };
}

/** The source and actor must not change during the asynchronous lookup. */
async function currentTool(
    app: PocketApp,
    api: ApprovalCall | HookApi,
    context = BACKGROUND_CONTEXT,
) {
    const { conversationId } = api;
    const by = app.attribution.requesterOf(conversationId);
    const intent = await app.harness.commit((tx) => toolIntent(tx, api), context);

    context.abortSignal?.throwIfAborted();

    if (
        !app.steeringUser(conversationId, by) ||
        app.attribution.requesterOf(conversationId) !== by ||
        app.parentOf(conversationId) !== undefined ||
        app.linkedSessions.role(conversationId) === "isolated"
    ) {
        throw refused();
    }

    return intent;
}

/** No callback, service registration, or role name substitutes for a live generation. */
async function generation(app: PocketApp, api: HookApi, context: Context) {
    return app.harness.commit(async (tx) => {
        const task = await tx.task(api.taskId);

        return (
            task?.conversationId === api.conversationId &&
            task.kind === GenerationTask.definition.name &&
            !task.abortRequested &&
            task.state.status === "running" &&
            (await tx.doc(LiveDoc, api.conversationId)).run?.taskId === api.taskId
        );
    }, context);
}

/** The task must still own the watch (a restarted, superseded or aborted task cannot act). */
async function watchPhase(
    tx: Tx,
    runtime: AgentTask,
    kind: "linked" | "subagent",
    phase: "look" | "act",
) {
    const { taskId, conversationId } = runtime;
    const task = await tx.task(taskId);

    if (
        task?.conversationId !== conversationId ||
        !task.background ||
        task.abortRequested ||
        task.state.status !== "running" ||
        runtime.signal.aborted
    ) {
        throw refused();
    }

    const owner =
        kind === "linked"
            ? (await tx.doc(LinkedWatchDoc, conversationId)).watch
            : (await tx.doc(SubagentsDoc, conversationId)).stallWatch;
    const checkpoint = task.state.checkpoint as Record<string, JsonValue>;

    if (owner !== taskId || checkpoint.phase !== phase) {
        throw refused();
    }

    return checkpoint;
}

/** Accept only the decision saved before the task changed phase. */
function recorded(list: JsonValue | undefined, action: Record<string, unknown>) {
    return (
        Array.isArray(list) &&
        list.some(
            (item) =>
                item !== null &&
                typeof item === "object" &&
                !Array.isArray(item) &&
                Object.keys(action).every((key) => item[key] === action[key]) &&
                Object.keys(item).every((key) => item[key] === action[key]),
        )
    );
}

export function linkedSessionsFor(app: PocketApp): LinkedSessionsApi {
    const linked = app.linkedSessions;
    const approvals = linked.ownerApprovals;

    return Object.freeze<LinkedSessionsApi>({
        // Explicit arity: a plugin cannot pass a private request actor or a delivery check.
        start: (id, request, key, signal) => linked.start(id, request, key, signal),
        send: (id, request, key) => linked.send(id, request, key),
        stop: (id, request, key) => linked.stop(id, request, key),
        archive: (id, request, key) => linked.archive(id, request, key),
        accept: (id, request, key) => linked.accept(id, request, key),
        reports: (id, request, key) => linked.reports(id, request, key),
        list: (id) => linked.list(id),
        role: (id) => linked.role(id),
        async read(api, request) {
            await currentTool(app, api);

            return linked.read(api.conversationId, request);
        },
        async readHistory(api, request) {
            await currentTool(app, api);

            return linked.readHistory(api.conversationId, request);
        },
        async changed(api, path) {
            await currentTool(app, api);

            return linked.changed(api.conversationId, path);
        },
        async step(api, request) {
            await currentTool(app, api);

            return linked.step(api.conversationId, request);
        },
        async approveSend(web, { to, command, message }, api, context) {
            app.webs.identity(web as ExtensionWeb);
            const { conversationId, taskId, callId } = api;
            const call = { conversationId, taskId, callId };
            const { args, parent } = await currentTool(app, call, context);

            if (
                args.action !== "send" ||
                args.to !== to ||
                args.command !== command ||
                args.message !== message ||
                args.interrupt ||
                args.steer !== undefined ||
                typeof command !== "string" ||
                typeof message !== "string" ||
                typeof to !== "string"
            ) {
                throw refused();
            }

            return linked.approveSend(
                { to, command, message },
                { ...call, parent },
                context,
                web as ExtensionWeb,
            );
        },
        ownerApprovals: Object.freeze<NonNullable<LinkedSessionsApi["ownerApprovals"]>>({
            get guardOff() {
                return approvals.guardOff;
            },
            async available(web, api, context) {
                app.webs.identity(web as ExtensionWeb);

                if (
                    linked.role(api.conversationId) !== "worker" ||
                    !(await generation(app, api, context))
                ) {
                    return undefined;
                }

                return approvals.available(
                    api.conversationId,
                    context,
                    api.taskId,
                    web as ExtensionWeb,
                );
            },
            async run(web, command, api, context) {
                app.webs.identity(web as ExtensionWeb);
                const { args } = await currentTool(app, api, context);

                if (args.action !== "runApproved" || args.command !== command) {
                    throw refused();
                }

                return approvals.run(command, api, context, web as ExtensionWeb);
            },
        }),
        async activity(runtime) {
            const id = runtime.conversationId;
            const by = app.attribution.requesterOf(id);

            await app.harness.commit(
                (tx) => watchPhase(tx, runtime, "linked", "look"),
                BACKGROUND_CONTEXT,
            );
            const result = await linked.activity(id);

            return !runtime.signal.aborted &&
                app.steeringUser(id, by) &&
                app.attribution.requesterOf(id) === by
                ? result
                : [];
        },
        async stopCall(runtime, by, request) {
            const id = runtime.conversationId;
            const action = { ...request };
            const phase = await app.harness.commit(
                (tx) => watchPhase(tx, runtime, "linked", "act"),
                BACKGROUND_CONTEXT,
            );

            if (
                !recorded(phase.stop, action) ||
                phase.requestedBy !== by ||
                !app.steeringUser(id, by) ||
                app.attribution.requesterOf(id) !== by ||
                runtime.signal.aborted
            ) {
                return false;
            }

            return linked.stopCall(id, action, by);
        },
        onLedRun(task, watching) {
            return linked.onLedRun(async (lead, api, context) => {
                if (watching(lead)) {
                    return;
                }

                await api.commit(async (tx) => {
                    const state = await tx.doc(LinkedWatchDoc, lead);
                    const active =
                        state.watch === undefined
                            ? undefined
                            : await tx.task(state.watch as TaskId);

                    if (!active || active.state.status === "terminal") {
                        state.watch = Number(
                            await tx.createTask(task, null, {
                                conversationId: lead,
                                ownership: { kind: "conversation" },
                                background: true,
                            }),
                        );
                    }
                }, context);
            });
        },
    });
}

/** Resolve the recorded delegator, not the possibly different person now talking to the parent. */
async function reporter(app: PocketApp, tx: Tx, runtime: AgentTask) {
    const { taskId, conversationId: parent } = runtime;
    const task = await tx.task(taskId);

    if (
        task?.conversationId !== parent ||
        !task.background ||
        task.abortRequested ||
        task.state.status !== "running" ||
        runtime.signal.aborted
    ) {
        throw refused();
    }

    const input = task.input as {
        conversationId?: ConversationId;
        requestedBy?: string;
        name?: string;
    } | null;
    const child = input?.conversationId;
    const by = input?.requestedBy;
    const state = await tx.doc(SubagentsDoc, parent);

    if (
        !child ||
        !input?.name ||
        !by ||
        app.parentOf(child) !== parent ||
        state.agents[input.name]?.conversationId !== child ||
        !app.steeringUser(parent, by) ||
        !app.steeringUser(child, by)
    ) {
        throw refused();
    }

    return { child, by, checkpoint: task.state.checkpoint as Record<string, JsonValue> };
}

export function agentRunsFor(app: PocketApp): AgentRuns {
    return Object.freeze<AgentRuns>({
        async createChild(api, tx, anchor, by, model) {
            const parent = api.conversationId;

            await toolIntent(tx, api);
            const own = (await tx.doc(AgentDoc, parent)).model;
            const chosen = model ?? own;
            const allowed = app.config.subagentModels;

            if (
                !app.steeringUser(parent, by) ||
                app.attribution.requesterOf(parent) !== by ||
                app.parentOf(parent) !== undefined ||
                app.spend.heldBack(parent) !== undefined ||
                (allowed.length
                    ? !chosen || !allowed.includes(`${chosen.provider}/${chosen.modelId}`)
                    : model && (model.provider !== own?.provider || model.modelId !== own.modelId))
            ) {
                throw refused();
            }

            const taskId = await tx.createTask(anchor, null, {
                ownership: { kind: "conversation" },
                background: true,
            });
            const child = await tx.createConversation({ ownership: { kind: "task", taskId } });
            const plan = await tx.doc(PlanDoc, parent);

            if (plan.on) {
                Object.assign(await tx.doc(PlanDoc, child.id), plan);
            }

            return child.id;
        },
        async held(runtime, child, key, context) {
            return app.harness.commit(async (tx) => {
                if ((await reporter(app, tx, runtime)).child !== child) {
                    throw refused();
                }

                const items = (await tx.doc(HeldDoc, child)).items;
                const held = items.some((item) => item.key === key);
                const pending =
                    held || Object.keys((await tx.doc(InterruptsDoc, child)).pending).length > 0;

                return { held, pending };
            }, context);
        },
        waitsForLimit(runtime, child) {
            return (
                !runtime.signal.aborted &&
                app.parentOf(child) === runtime.conversationId &&
                app.limits.waits().some((wait) => wait.conversationId === Number(child))
            );
        },
        async requestId(runtime, tx, by, batch) {
            const { taskId, conversationId } = runtime;

            if (batch === undefined) {
                const source = await reporter(app, tx, runtime);

                if (source.by !== by || source.checkpoint.phase !== "deliver") {
                    throw refused();
                }

                return requestFor(by, `subagent-${taskId}`);
            }

            const task = await tx.task(taskId);
            const state = await tx.doc(SubagentsDoc, conversationId);

            if (
                task?.conversationId !== conversationId ||
                !task.background ||
                task.abortRequested ||
                task.state.status !== "running" ||
                runtime.signal.aborted ||
                state.courier !== taskId ||
                !Number.isSafeInteger(batch) ||
                batch !== state.batches ||
                !app.steeringUser(conversationId, by)
            ) {
                throw refused();
            }

            return requestFor(by, `subagent-reports-${taskId}-${batch}`);
        },
        reporter(runtime, request) {
            const actor = requestPerson(request);

            return !runtime.signal.aborted &&
                actor &&
                !actor.wrote &&
                app.steeringUser(runtime.conversationId, actor.userId)
                ? actor.userId
                : undefined;
        },
        async outcome(runtime, context) {
            const { child, by, answerId, answer } = await app.harness.commit(async (tx) => {
                const { child, by, checkpoint } = await reporter(app, tx, runtime);

                if (checkpoint.phase !== "report" || typeof checkpoint.answerId !== "number") {
                    throw refused();
                }

                const answerId = checkpoint.answerId;
                const entry = await tx.entry(AssistantEntry, answerId as EntryId);
                const message = entry?.model?.[0];

                if (entry?.conversationId !== child || message?.role !== "assistant") {
                    throw refused();
                }

                const answer = message.content
                    .flatMap((part) => (part.type === "text" ? [part.text] : []))
                    .join("");

                return { child, by, answerId, answer };
            }, context);

            if (runtime.signal.aborted || !app.steeringUser(runtime.conversationId, by)) {
                return undefined;
            }

            return app.classifyRunOutcome(child, answerId, answer);
        },
        async stopStalled(runtime, given, context) {
            const action = { ...given };
            const { conversationId: child, requestedBy: by } = action;
            const parent = runtime.conversationId;
            const mayAct = () =>
                !runtime.signal.aborted &&
                app.parentOf(child) === parent &&
                !!app.steeringUser(parent, by) &&
                !!app.steeringUser(child, by) &&
                app.attribution.requesterOf(child) === by;
            const current = await app.harness.commit(async (tx) => {
                const phase = await watchPhase(tx, runtime, "subagent", "act");

                if (!recorded(phase.actions, action) || !mayAct()) {
                    return false;
                }

                const live = await tx.doc(LiveDoc, child);

                return action.kind === "tool"
                    ? live.tools?.some(
                          (call) => call.callId === action.callId && call.status === "running",
                      )
                    : Number(live.run?.taskId) === action.taskId;
            }, context);

            if (!current || !mayAct()) {
                return false;
            }

            if (action.kind === "tool") {
                return app.stopToolCall(child, action.callId);
            }

            const conversation = await app.harness.conversation(child, context);

            if (!conversation || !mayAct()) {
                return false;
            }

            await conversation.abort(context);

            return true;
        },
        async alertStalls(runtime, kind, context) {
            const { alerts, requestedBy } = await app.harness.commit(
                (tx) => watchPhase(tx, runtime, kind, "act"),
                context,
            );
            const id = runtime.conversationId;

            if (
                !Array.isArray(alerts) ||
                runtime.signal.aborted ||
                (kind === "linked" &&
                    (typeof requestedBy !== "string" ||
                        app.attribution.requesterOf(id) !== requestedBy ||
                        !app.steeringUser(id, requestedBy)))
            ) {
                return;
            }

            for (const alert of alerts) {
                if (typeof alert === "string") {
                    app.alerts.ownerAlert(
                        id,
                        kind === "linked" ? "Linked session stalled" : "Subagent stalled",
                        app.hidden.replace(alert, id),
                    );
                }
            }
        },
        afterStops,
        async warnLead(runtime, tx, lead, by, text, at) {
            const phase = await watchPhase(tx, runtime, "linked", "act");
            const id = runtime.conversationId;

            if (lead.id !== id || phase.requestedBy !== by || phase.at !== at) {
                throw refused();
            }

            await app.commands.gate(tx, id);

            if (
                !runtime.signal.aborted &&
                app.attribution.requesterOf(id) === by &&
                app.steeringUser(id, by) &&
                app.spend.heldBack(id) === undefined
            ) {
                await lead.admit(tx, {
                    type: "input",
                    content: text,
                    whenBusy: "steer",
                    requestId: requestFor(by, `linked-stalls-${String(runtime.taskId)}-${at}`),
                });
            }
        },
    });
}

/** A capability is not consent. Read the persisted choice, not a service property or a settings default. */
export async function classifyRunOutcome(
    app: PocketApp,
    id: ConversationId,
    answerId: number,
    answer: string,
): Promise<RunOutcomeLabel | undefined> {
    const role = "cap:run-outcomes";
    const provider = app.webs.provider(role);

    if (!provider) {
        return undefined;
    }

    const service = app.webs.serviceOf(role) as RunOutcomes | undefined;

    const allowed = () => {
        if (
            !service ||
            app.webs.provider(role) !== provider ||
            app.webs.serviceOf(role) !== service
        ) {
            return false;
        }

        if (
            !app.webs
                .settingsOf(provider)
                ?.some((field) => field.name === "classifyAnswers" && field.type === "boolean")
        ) {
            return false;
        }

        const opted = app.config.extensionSettings(provider).classifyAnswers;

        // Owners already opted into this exact module by enabling it for this purpose, before this separate setting.
        return (
            opted === true ||
            (opted === undefined &&
                provider === "run-outcomes" &&
                app.config.extensionChoice("run-outcomes.ts") === true)
        );
    };

    if (!service || !allowed()) {
        return undefined;
    }

    try {
        const label = await service.label(
            `${String(id)}:${answerId}`,
            excerpt(app.hidden.replace(answer, id)),
        );

        if (
            allowed() &&
            (label === "Completed" ||
                label === "Needs input" ||
                label === "Blocked" ||
                label === "Outcome unclear")
        ) {
            return label;
        }
    } catch {
        // The original report takes precedence over any optional classifier.
    }

    return undefined;
}
