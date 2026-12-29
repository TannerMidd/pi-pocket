/** Narrow, live-call views of the message services. Storage, replay keys, authority and attribution stay here. */
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
    type AnyTask,
    AssistantEntry,
    CompactionTask,
    type Registry,
    type ToolExecutionApi,
    ToolTask,
    type ToolTaskInput,
} from "@earendil-works/pi-durable";
import type {
    PipActions,
    PipDelivery,
    PrWatchView,
    RepoWatchView,
    ScheduleActions,
    ScheduledMessage,
    WatchActions,
} from "../api/messages.ts";
import type { PocketApp } from "../app.ts";
import type { PrWatch, Schedule } from "../docs.ts";
import { HttpError } from "../errors.ts";
import { SESSION_CLOSE, SESSION_OPEN } from "../pip.ts";
import { SCHEDULED_PREFIX } from "../schedules.ts";
import { messageCall, messagePrompt, messageCompaction, recovery } from "./message-recovery.ts";

function scheduled(item: Schedule): ScheduledMessage {
    const { id, text, next, zone, every, skipped, skippedAt } = item;

    return {
        id,
        text,
        next,
        zone,
        paused: item.paused !== undefined,
        compactBefore: item.compactBefore === true,
        ...(every === undefined ? {} : { every: structuredClone(every) }),
        ...(skipped === undefined ? {} : { skipped }),
        ...(skippedAt === undefined ? {} : { skippedAt }),
    };
}

function watching(item: PrWatch): PrWatchView {
    const { repo, number, title, url, status, sent, max, errors, note, checks, unchecked } = item;

    return {
        repo,
        number,
        title,
        url,
        status,
        sent,
        max,
        errors,
        ...(note === undefined ? {} : { note }),
        ...(checks === undefined ? {} : { checks }),
        ...(unchecked === undefined ? {} : { unchecked }),
    };
}

function repository(watch: RepoWatchView): RepoWatchView {
    const { id, repo, events, instructions, branch, count, errors, label, assigned, anyone, note } =
        watch;

    return {
        id,
        repo,
        events: [...events],
        instructions,
        branch,
        count,
        errors,
        ...(label === undefined ? {} : { label }),
        ...(assigned === undefined ? {} : { assigned }),
        ...(anyone === undefined ? {} : { anyone }),
        ...(note === undefined ? {} : { note }),
    };
}

/** The committed execute checkpoint applies to direct calls and nested calls (including Codemode). */
async function current<T extends AnyTask>(
    app: PocketApp,
    base: T,
    api: ToolExecutionApi,
    context: Context,
) {
    context.abortSignal?.throwIfAborted();
    const provider = messageCall(app, base, api, context);
    const { taskId, conversationId, callId } = api;
    const record = await app.harness.getTask(taskId, context);
    const input = record?.input as ToolTaskInput | undefined;

    if (
        record?.kind !== ToolTask.definition.name ||
        record.conversationId !== conversationId ||
        record.state.status !== "running" ||
        record.abortRequested ||
        (record.state.checkpoint as { phase: string }).phase !== "execute" ||
        input === undefined ||
        (input.kind === "nested" ? input.call.id : input.callId) !== callId
    ) {
        throw new HttpError(403, "A live tool call in this conversation is required.");
    }

    const resolved = (record.state.checkpoint as { tool?: string }).tool;
    const name =
        resolved ??
        (input.kind === "nested"
            ? input.call.name
            : await app.harness.commit(async (tx) => {
                  const message = (await tx.entry(AssistantEntry, input.assistant))?.model?.[0] as
                      AssistantMessage | undefined;
                  const called = message?.content.find(
                      (part) => part.type === "toolCall" && part.id === callId,
                  );

                  return called?.type === "toolCall" ? called.name : undefined;
              }, context));

    if (name === undefined) {
        throw new HttpError(403, "No matching tool call in this conversation.");
    }

    context.abortSignal?.throwIfAborted();
    messageCall(app, base, api, context, name);
    const requestedBy = app.attribution.requesterOf(conversationId);
    const owner = app.pip.ownerOf(conversationId);
    const person = app.steeringUser(conversationId, requestedBy);

    if (
        person === undefined ||
        (owner !== undefined && (owner !== person.id || !app.pip.available(person)))
    ) {
        throw new HttpError(403, "This tool needs someone who can steer here.");
    }

    if (base.definition.name === app.pip.task.definition.name && owner === undefined) {
        throw new HttpError(403, "Only PiP has these tools.");
    }

    return {
        id: conversationId,
        requestedBy: person.id,
        provider,
        key: `${String(taskId)}:${callId}`,
        pipKey: `pip-${String(taskId)}-${callId}`,
    };
}

export function messageActions(app: PocketApp, registry: Registry) {
    const schedules: ScheduleActions = {
        recovery: recovery(app, registry, app.schedules.task),
        prefix: SCHEDULED_PREFIX,
        async relevant(input, context) {
            context.abortSignal?.throwIfAborted();

            return (
                messagePrompt(app, app.schedules.task, input) &&
                app.schedules.relevant(input.conversationId)
            );
        },
        async list(api, context) {
            const { id } = await current(app, app.schedules.task, api, context);

            return (await app.schedules.list(id)).map(scheduled);
        },
        async add(api, request, context) {
            const { id, requestedBy, key, provider } = await current(
                app,
                app.schedules.task,
                api,
                context,
            );
            const { when, text } = request;
            const added = await app.pip.countSchedule(id, key, () =>
                app.schedules.add(
                    id,
                    {
                        when,
                        text,
                        key,
                        requestedBy,
                        ...(request.compactBefore === true ? { compactBefore: true } : {}),
                    },
                    context,
                    provider,
                ),
            );

            return scheduled(added);
        },
        async cancel(api, scheduleId, context) {
            const { id, provider } = await current(app, app.schedules.task, api, context);

            return (
                (await app.schedules.cancel(id, scheduleId, provider.definition.name, context)) !==
                undefined
            );
        },
    };
    const watches: WatchActions = {
        recovery: recovery(app, registry, app.watches.task, app.repoWatches.task),
        async get(api, context) {
            const { id } = await current(app, app.watches.task, api, context);
            const existing = await app.watches.get(id);

            return existing === undefined ? undefined : watching(existing);
        },
        async start(api, request, context) {
            const { id, requestedBy, key, provider } = await current(
                app,
                app.watches.task,
                api,
                context,
            );

            return watching(
                await app.watches.start(
                    id,
                    requestedBy,
                    {
                        byPi: true,
                        key,
                        ...(request.pr === undefined ? {} : { pr: request.pr }),
                        ...(request.once === true ? { once: true } : {}),
                    },
                    context,
                    provider,
                ),
            );
        },
        async stop(api, context) {
            const { id, provider } = await current(app, app.watches.task, api, context);
            const stopped = await app.watches.stop(id, provider.definition.name, context);

            return stopped === undefined ? undefined : watching(stopped);
        },
    };

    const assistant = (api: ToolExecutionApi, context: Context) =>
        current(app, app.pip.task, api, context);
    const delivery = (
        api: ToolExecutionApi,
        context: Context,
        session: number,
        requestId: string,
    ): PipDelivery => ({
        async follow() {
            const { id, pipKey, provider } = await assistant(api, context);

            await app.pip.follow(id, session, requestId, pipKey, provider);
        },
    });
    const pip: PipActions = {
        recovery: recovery(app, registry, app.pip.task),
        fence: Object.freeze({ open: SESSION_OPEN, close: SESSION_CLOSE }),
        ownerName(input) {
            return messagePrompt(app, app.pip.task, input)
                ? app.pip.ownerName(input.conversationId)
                : undefined;
        },
        async summarize(compaction, api, context) {
            const owner = app.pip.ownerOf(api.conversationId);

            if (owner === undefined) {
                return undefined;
            }

            // Never fall through to a summary made from unfenced external material on failure.
            try {
                if (!messageCompaction(compaction, api, context)) {
                    return { kind: "decline" };
                }

                const record = await app.harness.getTask(api.taskId, context);
                const user = app.steeringUser(api.conversationId, owner);

                if (
                    user === undefined ||
                    !app.pip.available(user) ||
                    record?.kind !== CompactionTask.definition.name ||
                    record.conversationId !== api.conversationId ||
                    record.abortRequested ||
                    record.state.status !== "running" ||
                    (record.state.checkpoint as { phase: string }).phase !== "select"
                ) {
                    return { kind: "decline" };
                }

                return await app.pipCompaction.summarize(compaction, api, context);
            } catch {
                context.abortSignal?.throwIfAborted();

                return { kind: "decline" };
            }
        },
        async sessions(api, filter, context) {
            return app.pip.sessions((await assistant(api, context)).id, filter);
        },
        async status(api, session, context) {
            return app.pip.status((await assistant(api, context)).id, session);
        },
        async read(api, session, entries, from, context) {
            return app.pip.read((await assistant(api, context)).id, session, entries, from);
        },
        async start(api, request, context) {
            const { id, pipKey } = await assistant(api, context);
            const checked = structuredClone(request);
            let session = await api.memo<number>("pip.session", context);

            if (session === undefined) {
                const made = await app.pip.start(id, checked);

                session = await api.memo("pip.session", Number(made), context);
            }

            // A memo is not authority. Check the target again on replay too.
            await app.pip.status(id, session);
            const startedOn = await app.pip.startedOn(session);

            if (!checked.message?.trim()) {
                return { id: session, startedOn };
            }

            const message = checked.message;

            const sendFirst = async () => {
                await assistant(api, context);
                const sent = await app.pip.send(id, session, message, false, pipKey);

                return delivery(api, context, session, sent.requestId);
            };

            return { id: session, startedOn, sendFirst };
        },
        async send(api, session, message, steer, context) {
            const { id, pipKey } = await assistant(api, context);
            const sent = await app.pip.send(id, session, message, steer, pipKey);

            return delivery(api, context, session, sent.requestId);
        },
        async follow(api, session, context) {
            const { id, pipKey, provider } = await assistant(api, context);

            return app.pip.follow(id, session, undefined, pipKey, provider);
        },
        async stop(api, session, context) {
            return app.pip.stop((await assistant(api, context)).id, session);
        },
        async archive(api, session, archived, context) {
            const { repeating } = await app.pip.archive(
                (await assistant(api, context)).id,
                session,
                archived,
            );

            return { repeating };
        },
        async schedules(api, session, context) {
            return (await app.pip.schedules((await assistant(api, context)).id, session)).map(
                scheduled,
            );
        },
        async schedule(api, session, when, text, context) {
            const { id, pipKey } = await assistant(api, context);

            return scheduled(await app.pip.schedule(id, session, when, text, pipKey, context));
        },
        async cancelSchedule(api, session, scheduleId, context) {
            return (
                (await app.pip.cancelSchedule(
                    (await assistant(api, context)).id,
                    session,
                    scheduleId,
                )) !== undefined
            );
        },
        async approvals(api, context) {
            return app.pip.approvals((await assistant(api, context)).id);
        },
        async deny(api, approvalId, context) {
            return app.pip.deny((await assistant(api, context)).id, approvalId);
        },
        async addRepoWatch(api, request, context) {
            const { id, pipKey } = await assistant(api, context);

            return repository(
                await app.pip.addRepoWatch(id, structuredClone(request), pipKey, context),
            );
        },
        async repoWatches(api, context) {
            const items = await app.pip.repoWatches((await assistant(api, context)).id);

            return items.map((watch) => ({ ...repository(watch), to: watch.to }));
        },
        async removeRepoWatch(api, watchId, context) {
            const { id, repo } = await app.pip.removeRepoWatch(
                (await assistant(api, context)).id,
                watchId,
            );

            return { id, repo };
        },
        async watchPr(api, session, pr, context) {
            const { id, pipKey } = await assistant(api, context);

            return watching(await app.pip.watchPr(id, session, pr, pipKey, context));
        },
        async prWatch(api, session, stop, context) {
            const existing = await app.pip.prWatch(
                (await assistant(api, context)).id,
                session,
                stop,
            );

            return existing === undefined ? undefined : watching(existing);
        },
    };

    return {
        schedules: Object.freeze(schedules),
        watches: Object.freeze(watches),
        pip: Object.freeze(pip),
    };
}
