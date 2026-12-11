// Tear property of agent teams and linked sessions.
import { tearProperty } from "../shared/harness.ts";
import { coverage, rounds, runPlan } from "./teams-model.ts";

tearProperty(
    "each worker's run end reaches its lead once, in order, and a stop stops",
    coverage,
    rounds,
    (plan) => runPlan(plan as never),
);
