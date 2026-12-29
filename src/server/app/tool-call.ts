/** A module acts for a tool call only while that call runs: what `host.background` and `host.browserForCall` check first. */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ToolTask, type ToolTaskInput } from "@earendil-works/pi-durable";
import type { ToolCallRef } from "pi-pocket";
import type { PocketApp } from "../app.ts";
import { HttpError } from "../errors.ts";

/** The call, copied from what the module passed, once its task runs in that session; else it throws. */
export async function runningCall(app: PocketApp, call: ToolCallRef): Promise<ToolCallRef> {
    const { conversationId, taskId, callId } = call;
    const task =
        typeof callId === "string" && callId !== "" && Number.isSafeInteger(taskId)
            ? await app.harness.getTask(taskId, BACKGROUND_CONTEXT)
            : undefined;

    if (
        task === undefined ||
        task.conversationId !== conversationId ||
        task.state.status === "completing" ||
        task.state.status === "terminal" ||
        !names(task, callId)
    ) {
        throw new HttpError(403, "This needs a tool call that runs now in this session.");
    }

    return { conversationId, taskId, callId };
}

/** A tool's task runs one call, and the calls that it makes (`<call>/…`). Another task names its own steps. */
function names(task: { kind: string; input: unknown }, callId: string): boolean {
    if (task.kind !== ToolTask.definition.name) {
        return true;
    }

    const input = task.input as ToolTaskInput;
    const own = input.kind === "model" ? input.callId : input.call.id;

    return callId === own || callId.startsWith(`${own}/`);
}
