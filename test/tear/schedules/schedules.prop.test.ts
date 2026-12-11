// Tear property of scheduled messages, with real crashes of a child server.
import { cleanUp } from "../../helpers.ts";
import { tearProperty } from "../shared/harness.ts";
import { coverage, plans, runPlan } from "./model.ts";

tearProperty(
    "each schedule goes out at its times, once a slot, in its session, and never after a cancel",
    coverage,
    plans,
    (plan) => runPlan(plan as never),
    { cleanUp },
);
