/** Bind a drop-in's execute to the same source, turn and document checks as a human route. */
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
    AssistantEntry,
    ToolTask,
    type ToolTaskInput,
    type ToolTaskCheckpoint,
    type Tx,
} from "@earendil-works/pi-durable";
import type { ToolCallRef } from "../../../types/pocket.d.ts";
import type { PocketApp } from "../app.ts";
import { HttpError } from "../errors.ts";
import { ExtensionRequest } from "../extension-request.ts";
import type { ManagedAccess } from "../record-stores.ts";

export function recordTool(
    app: PocketApp,
    { conversationId: source, taskId, callId }: ToolCallRef,
    name: string,
    context: Context,
    restoredThrough: number,
) {
    const by = app.attribution.requesterOf(source);
    const scope = new ExtensionRequest(app, by ?? "", "steer", source);
    const denied = () =>
        new HttpError(403, "A current tool call with steering access is required.");

    const current = () => {
        // Never reattribute a call left over from an earlier server process to today's requester.
        if (
            !by ||
            Number(taskId) <= restoredThrough ||
            context.abortSignal?.aborted ||
            app.attribution.requesterOf(source) !== by ||
            app.parentOf(source) !== undefined ||
            app.linkedSessions.role(source) === "isolated"
        ) {
            throw denied();
        }

        return scope.current();
    };

    // Match the persisted intent. A script calling execute directly has no such call of its own.
    async function authorize(tx: Tx) {
        current();
        const task = await tx.task(taskId);

        if (
            task?.kind !== ToolTask.definition.name ||
            task.conversationId !== source ||
            task.abortRequested ||
            task.state.status !== "running"
        ) {
            throw denied();
        }

        const checkpoint = task.state.checkpoint as ToolTaskCheckpoint;
        const input = task.input as ToolTaskInput;

        if (
            checkpoint.phase !== "execute" ||
            checkpoint.wake !== undefined ||
            (input.kind === "nested" ? input.call.id : input.callId) !== callId
        ) {
            throw denied();
        }

        let tool = checkpoint.tool;

        if (!tool && input.kind === "model") {
            const message = (await tx.entry(AssistantEntry, input.assistant))?.model?.[0] as
                AssistantMessage | undefined;
            const call = message?.content.find(
                (part) => part.type === "toolCall" && part.id === callId,
            );

            tool = call?.type === "toolCall" ? call.name : undefined;
        }

        if ((tool ?? (input.kind === "nested" ? input.call.name : undefined)) !== name) {
            throw denied();
        }

        current();
    }

    function access(): ManagedAccess {
        const actor = current();
        const others: string[] = [];

        for (const user of app.config.users) {
            if (user.role !== "owner" && user.id !== actor.id && app.canSee(user, source)) {
                if (user.sessions !== undefined) {
                    throw denied();
                }

                others.push(user.id);
            }
        }

        return {
            source,
            audience: { actor: actor.id, owner: actor.role === "owner", manage: false, others },
            context: scope.context,
            snapshot: scope.snapshot,
            authorize: () => scope.commit(authorize),
            commit: (change) =>
                scope.commit(async (tx) => {
                    await authorize(tx);
                    const result = await change(tx);

                    current();

                    return result;
                }),
        };
    }

    return { access, close: scope.close };
}
