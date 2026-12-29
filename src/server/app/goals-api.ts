/**
 * `host.goals`: the check of a session's goal, for the module that provides `goals`. The module says when to check and
 * what to tell Pi. Core runs only the command that a person set (and Lancet Guard allowed then), while they may steer.
 */
import type { GoalChecks } from "../../../types/pocket.d.ts";
import type { PocketApp } from "../app.ts";
import { requireLiveTask } from "./live-task.ts";

export function goalsApi(app: PocketApp): GoalChecks {
    return Object.freeze({
        run: async (answer, command, context) => {
            await requireLiveTask(app, answer, context);

            const id = answer.conversationId;
            const goal = await app.goals.get(id);

            return goal?.status === "working" &&
                goal.command === command &&
                app.steeringUser(id, goal.by) !== undefined
                ? app.goals.run(id, goal.command, context)
                : undefined;
        },
        record: async (answer, command, { passed, code, tail }, context) => {
            await requireLiveTask(app, answer, context);

            const goal = await app.goals.record(answer.conversationId, answer.taskId, command, {
                passed,
                code,
                tail,
            });

            return goal && { status: goal.status, tries: goal.tries, max: goal.max };
        },
    } satisfies GoalChecks);
}
