// Replay one plan N times: PLAN='[[...]]' N=3 V=1 node test/tear/background/repro.ts
import { replayPlan } from "../shared/harness.ts";
import { coverage, runPlan } from "./model.ts";

await replayPlan(coverage, runPlan);
