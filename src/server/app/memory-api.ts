/**
 * `host.memory`: lessons for a module's tool and prompt section. Core says who writes (Pi, for the person it works for in
 * the call's session), so each change waits for the owner as `Memory` has it. The owner's approval is not here.
 */
import type { Context } from "@earendil-works/chord/context";
import type { Lesson, Lessons, ToolCallRef } from "../../../types/pocket.d.ts";
import type { PocketApp } from "../app.ts";
import type { Lesson as Stored } from "../docs.ts";
import { flat, MAX_LESSON, scopeOf } from "../memory.ts";
import { requireLiveTask } from "./live-task.ts";

/** What a module gets of a lesson: not who saved it, or the session it came from. */
// Cleaned again on the way out (`flat`), for lessons and names stored before invisible characters were stripped.
function shown(lesson: Stored): Lesson {
    const scope = scopeOf(lesson);
    const project = scope === "project" ? flat(lesson.projectName ?? "") : "";
    const { proposal } = lesson;

    return {
        id: lesson.id,
        text: flat(lesson.text),
        scope,
        ...(project === "" ? {} : { project }),
        ...(lesson.pending === true ? { pending: true as const } : {}),
        ...(proposal?.forget === true
            ? { proposed: "forget" as const }
            : proposal?.text !== undefined
              ? { proposed: "text" as const }
              : {}),
    };
}

export function memoryApi(app: PocketApp): Lessons {
    const writer = async (call: ToolCallRef, context: Context) => {
        await requireLiveTask(app, call, context);
        // Each change commits outside the call's own work: a stopped call changes nothing.
        context.abortSignal?.throwIfAborted();

        const id = call.conversationId;

        return {
            id,
            cwd: app.cwdOf(id),
            by: { userId: app.attribution.requesterOf(id), byPi: true, name: "Pi" },
        };
    };

    return Object.freeze({
        maxText: MAX_LESSON,
        inForce: async (conversationId, cwd, signal) => {
            const { project, lessons } = await app.memory.inForce(conversationId, cwd, signal);

            return {
                ...(project === undefined ? {} : { project: flat(project.name) }),
                lessons: lessons.map(shown),
            };
        },
        list: async (call, context) => {
            const { id, cwd, by } = await writer(call, context);
            const project = await app.memory.project(id, cwd);

            // Waiting ones are not in force: Pi sees only those saved for whom it works now, not words nobody approved.
            return (await app.memory.applying(project, id))
                .filter(
                    (lesson) =>
                        lesson.pending !== true ||
                        (by.userId !== undefined && lesson.by === by.userId),
                )
                .map(shown);
        },
        add: async (call, { text, scope }, context) => {
            const { id, cwd, by } = await writer(call, context);

            return shown(
                await app.memory.add(id, cwd, by, {
                    text,
                    scope: scope === "session" || scope === "everywhere" ? scope : "project",
                    key: `${String(call.taskId)}:${call.callId}`,
                    context,
                }),
            );
        },
        update: async (call, lesson, text, context) => {
            const { id, cwd, by } = await writer(call, context);
            const changed = await app.memory.change(
                id,
                cwd,
                by,
                lesson,
                { text },
                undefined,
                false,
                context,
            );

            // Someone else's proposal may still wait: "proposed" only when it is this text.
            return { lesson: shown(changed), proposed: changed.proposal?.text === flat(text) };
        },
        remove: async (call, lesson, context) => {
            const { id, cwd, by } = await writer(call, context);
            const gone = await app.memory.change(
                id,
                cwd,
                by,
                lesson,
                "remove",
                undefined,
                false,
                context,
            );

            return { lesson: shown(gone), proposed: gone.proposal?.forget === true };
        },
    } satisfies Lessons);
}
