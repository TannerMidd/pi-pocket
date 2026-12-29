/** Shared with the linked-session and subagent watches. */
export {
    STALL_LOOK,
    LOOP_CHECK,
    type StallVerdict,
    type StallVerdictResult,
    type LoopWatchState,
    STALL_VERDICT_QUESTIONS,
    ACTIVE_LOOP_QUESTIONS,
    advanceLoopWatch,
    progressOf,
    type RecentWork,
    recentWork,
    waitingOn,
    callTimeoutMs,
    hardLimitOf,
    clock,
    span,
} from "./api/stall-facts.ts";
