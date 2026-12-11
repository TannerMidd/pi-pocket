// Tear property of the run queue: no queued message is lost or delivered twice, and no run stays stuck.
import { tearProperty } from "../shared/harness.ts";
import { coverage, rounds, runPlan } from "./model.ts";

tearProperty(
    "no queued message is lost or delivered twice, and no run stays stuck",
    coverage,
    rounds,
    (plan) => runPlan(plan as never),
);
