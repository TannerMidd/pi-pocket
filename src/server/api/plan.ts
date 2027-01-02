/**
 * Plan mode as sessions store it: whether it is on, and the session's draft of a plan. People switch the mode and
 * approve the plan in the app. A module reads both with `api.snapshot`.
 *
 * Stored data: never change a kind, a version, or what a field means.
 */
import { type CheckpointInfo, defineDoc } from "@earendil-works/pi-durable";

/** Plan mode: while on, Pi reads and proposes, and anything that would change something is blocked. */
export const PlanDoc = defineDoc<{ on: boolean; by?: string; at?: number }>({
    kind: "pocket.plan",
    version: 1,
    checkpointWhen: (_value: unknown, _ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ on: false }),
});

/** A draft belongs to one session, independently of its Plan mode and of any fork or subagent. */
export const PlanDraftDoc = defineDoc<{ text: string; rev: number; by?: string; at?: number }>({
    kind: "pocket.plan-draft",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ text: "", rev: 0 }),
    // A replacement already contains the full draft. Do not retain earlier large copies as deltas.
    checkpointWhen: () => true,
});
