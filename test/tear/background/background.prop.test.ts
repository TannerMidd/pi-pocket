// Tear property of background jobs.
import { tearProperty } from "../shared/harness.ts";
import { coverage, rounds, runPlan } from "./model.ts";

tearProperty(
    "background jobs: one live attempt, guarded controls, stops stop, one notice, heavy turns",
    coverage,
    rounds,
    (plan) => runPlan(plan as never),
);
