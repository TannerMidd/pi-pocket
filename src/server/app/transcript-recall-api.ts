/**
 * `host.transcriptRecall`: earlier turns for a module's tool, from the call's own session only. Core says which turn a
 * call counts for, so the limits of a turn hold for every module.
 */
import type { Context } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import type { ToolCallRef, TranscriptRecall } from "../../../types/pocket.d.ts";
import type { PocketApp } from "../app.ts";
import { requireLiveTask } from "./live-task.ts";

export function transcriptRecallApi(app: PocketApp): TranscriptRecall {
    const turn = async (call: ToolCallRef, context: Context) => {
        await requireLiveTask(app, call, context);

        const live = await app.harness.snapshot(LiveDoc, call.conversationId, context);

        return {
            turnKey: String(live?.run?.taskId ?? call.taskId),
            ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
        };
    };

    return Object.freeze({
        search: async (call, request, context) =>
            app.transcriptRecall.search(call.conversationId, request, await turn(call, context)),
        read: async (call, request, context) =>
            app.transcriptRecall.read(call.conversationId, request, await turn(call, context)),
    } satisfies TranscriptRecall);
}
