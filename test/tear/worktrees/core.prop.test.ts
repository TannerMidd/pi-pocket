// Tear property of worktrees.ts on a real git repository.
import { gen } from "@anomaly/tear/pbt";
import { tearProperty } from "../shared/harness.ts";
import { coverage, rounds, runPlan, setup } from "./core-model.ts";

tearProperty(
    "worktrees: create is all or nothing, discard and remove keep work, git and records agree, main untouched",
    coverage,
    gen.record({ cfg: setup, plan: rounds }),
    ({ cfg, plan }) => runPlan(cfg as never, plan as never),
);
