// Replay one plan N times: PLAN='[[...]]' N=3 V=1 node test/tear/worktrees/app-repro.ts
import { cleanUp } from "../../helpers.ts";
import { replayPlan } from "../shared/harness.ts";
import { coverage, runPlan } from "./app-model.ts";

await replayPlan(coverage, runPlan, cleanUp);
