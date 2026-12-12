/** Compaction of a session's context that an extension asks for: a person's compaction, one at a time, once for a key. */
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type CompactionInput,
    type CompactionResult,
    CompactionTask,
    type ConversationId,
    LiveDoc,
    type TaskId,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { LinkedSessionCallsDoc } from "./docs.ts";
import { HttpError } from "./errors.ts";
import type { CompactionApi } from "./host.ts";
import { recordOf } from "./linked-sessions.ts";

const context = BACKGROUND_CONTEXT;

type Started = { status: "started" | "running"; taskId: TaskId<CompactionResult> };

/**
 * This call's record in `LinkedSessionCallsDoc`, apart from those of sessions and linked sessions: `compact:` here,
 * `session:` there, and no prefix for a linked session.
 */
const callToken = (source: ConversationId, key: string): string =>
    createHash("sha256").update(`compact:${source}:${key}`).digest("hex");

/**
 * What a call with this record's key returned, if it is a compaction's: a copy, as the record can be a commit's draft,
 * which cannot be read once the commit settles.
 */
function recorded(result: unknown): Started | undefined {
    if (typeof result !== "object" || result === null || !("compaction" in result)) {
        return undefined;
    }

    const { status, taskId } = (result as { compaction: Started }).compaction;

    return { status, taskId };
}

export class ExtensionCompaction implements CompactionApi {
    readonly #app: PocketApp;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /**
     * Start compacting the context of `source` as the person Pi works for there, with the checks of their own
     * compaction. A compaction that runs already is not started again: its task is the answer.
     *
     * @experimental @since 0.33.0
     */
    async start(
        source: ConversationId,
        request: Parameters<CompactionApi["start"]>[1],
        key: string,
    ): Promise<Started> {
        const app = this.#app;
        const asked: unknown = request.instructions;
        const reason: unknown = request.reason === undefined ? "manual" : request.reason;

        if (typeof key !== "string" || key.trim() === "") {
            throw new HttpError(400, "A compaction needs a key.");
        }

        if (asked !== undefined && typeof asked !== "string") {
            throw new HttpError(400, "instructions must be text");
        }

        if (reason !== "manual" && reason !== "threshold") {
            throw new HttpError(400, 'reason must be "manual" or "threshold"');
        }

        const token = callToken(source, key);
        const previous = recorded(
            (await app.harness.snapshot(LinkedSessionCallsDoc, source, context))?.items[token]
                ?.result,
        );

        // A repeat gives what the first call gave, and starts nothing.
        if (previous !== undefined) {
            return previous;
        }

        const user = app.steeringUser(source, app.attribution.requesterOf(source));

        if (user === undefined) {
            throw new HttpError(403, "A compaction starts only where Pi works for someone.");
        }

        const instructions = asked?.trim() || undefined;
        const input: CompactionInput = {
            reason,
            ...(instructions === undefined ? {} : { instructions }),
        };
        const conversation = await app.conversation(source);
        const { answer, fresh } = await conversation.commit(async (tx) => {
            const receipt = recordOf(
                await tx.doc(LinkedSessionCallsDoc, source),
                token,
                Date.now(),
            );
            const first = recorded(receipt.result);

            if (first !== undefined) {
                return { answer: first, fresh: false };
            }

            // The checks in the commit that admits the task: access, the turn, or PiP that changed meanwhile count.
            if (app.steeringUser(source, user.id) === undefined) {
                throw new HttpError(403, "The person Pi works for can no longer steer here.");
            }

            await app.commands.mayCompact(source, user, tx);

            // One at a time, in the commit that admits the task: a compaction that runs is the answer.
            const live = await tx.doc(LiveDoc, source);
            const running = live.compactions?.[0]?.taskId;
            let started: Started;

            if (running === undefined) {
                // As `Conversation.compact` makes it, with its status for the tabs.
                const taskId = await tx.createTask(CompactionTask, input, {
                    ownership: { kind: "conversation" },
                    conversationId: source,
                    background: false,
                });

                live.compactions ??= [];
                live.compactions.push({ taskId, trigger: reason, blocking: false, attempt: 1 });
                started = { status: "started", taskId };
            } else {
                started = { status: "running", taskId: running };
            }

            Object.assign(receipt, {
                by: user.id,
                result: { compaction: { status: started.status, taskId: Number(started.taskId) } },
            });

            return { answer: started, fresh: started.status === "started" };
        }, context);

        if (fresh) {
            await app.commands.compacting(
                source,
                user,
                answer.taskId,
                "started compacting the context for an extension",
            );
        }

        return answer;
    }
}
