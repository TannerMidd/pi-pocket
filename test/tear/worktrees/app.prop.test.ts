// Tear property of worktree sessions in the whole app, with real crashes of a child server.
import { cleanUp } from "../../helpers.ts";
import { tearProperty } from "../shared/harness.ts";
import { coverage, rounds, runPlan } from "./app-model.ts";

tearProperty(
    "worktree sessions: records, disk, and git agree; nothing orphaned; no session in a gone folder",
    coverage,
    rounds,
    (plan) => runPlan(plan as never),
    { cleanUp },
);
