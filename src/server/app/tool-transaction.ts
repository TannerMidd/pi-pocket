/** Use Durable's record, never a supplied commit function, to bind a privileged operation to a live tool call. */
import type { Context } from "@earendil-works/chord/context";
import {
    ToolTask,
    type ToolTaskCheckpoint,
    type ToolTaskInput,
    type ToolExecutionApi,
    type Tx,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";

export type ToolCall = Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">;

export function toolTransaction<T>(
    harness: Pick<PocketApp["harness"], "commit">,
    { conversationId, taskId, callId }: ToolCall,
    context: Context,
    change: (tx: Tx, checkpoint: ToolTaskCheckpoint) => Promise<T>,
    cancelling = false,
): Promise<T> {
    return harness.commit(async (tx) => {
        const checkpoint = await activeTool(tx, { conversationId, taskId, callId }, cancelling);

        return change(tx, checkpoint);
    }, context);
}

export async function activeTool(
    tx: Tx,
    { conversationId, taskId, callId }: ToolCall,
    cancelling = false,
) {
    const task = await tx.task(taskId);
    const input = task?.input as ToolTaskInput | undefined;
    const checkpoint = task?.state.checkpoint as ToolTaskCheckpoint | undefined;

    if (
        !task ||
        task.kind !== ToolTask.definition.name ||
        task.conversationId !== conversationId ||
        task.state.status !== "running" ||
        (!cancelling && task.abortRequested) ||
        (input?.kind === "model" ? input.callId : input?.call?.id) !== callId ||
        (checkpoint?.phase !== "execute" && !(cancelling && checkpoint?.phase === "parked"))
    ) {
        throw new Error("This tool call is no longer active in this conversation.");
    }

    return checkpoint;
}
