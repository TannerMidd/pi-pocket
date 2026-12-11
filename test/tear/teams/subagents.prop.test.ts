// Tear property of subagents.
import { tearProperty } from "../shared/harness.ts";
import { coverage, rounds, runPlan } from "./subagents-model.ts";

tearProperty(
    "each subagent answer reaches its parent at most once, and no session is stuck",
    coverage,
    rounds,
    (plan) => runPlan(plan as never),
);
