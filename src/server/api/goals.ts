/**
 * "Done when" as sessions store it: a check command, and how its checks went. People set and clear it in the app; a
 * module that provides `goals` reads it with `api.snapshot`, and runs and counts the checks through `host.goals`.
 *
 * Stored data: never change the kind, the version, or what a field means.
 */
import { type CheckpointInfo, defineDoc } from "@earendil-works/pi-durable";

/** How the message telling Pi that a check failed starts. The app shows these as check cards. */
export const GOAL_PREFIX = "[goal] ";

/** The last check of a goal: whether it passed, its exit code, and the end of its output. */
export type GoalCheck = { passed: boolean; code: number; at: number; tail: string };

/**
 * Pi keeps working until a check command passes, up to `max` checks. `counted` holds the generation tasks whose answer
 * was checked already, so an answer replayed after a restart is not counted twice.
 */
export type Goal = {
    command: string;
    by: string;
    max: number;
    tries: number;
    status: "working" | "met" | "gave-up";
    last?: GoalCheck;
    counted: string[];
};

export const GoalDoc = defineDoc<{ goal?: Goal }>({
    kind: "pocket.goal",
    version: 1,
    checkpointWhen: (_value: unknown, _ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});
