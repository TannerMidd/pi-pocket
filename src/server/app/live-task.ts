/** The check that a module's action for a task is for one that runs now, in the session it names. */
import type { Context } from "@earendil-works/chord/context";
import type { TaskRef } from "../../../types/pocket.d.ts";
import type { PocketApp } from "../app.ts";

/**
 * Throw unless `task` runs now in the session it names: a tool call or an answer that ended acts no more, and none acts
 * in another session. Whom Pi works for, and what they may do, is a question for each action.
 */
export async function requireLiveTask(
    app: PocketApp,
    { conversationId, taskId }: TaskRef,
    context: Context,
): Promise<void> {
    const task = await app.harness.getTask(taskId, context);

    if (task?.conversationId !== conversationId || task.state.status === "terminal") {
        throw new Error("This call is over: it can do nothing more.");
    }
}
