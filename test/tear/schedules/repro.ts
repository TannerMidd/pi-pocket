// Replay one plan N times: PLAN='{"start":...,"rounds":[...]}' N=3 V=1 node test/tear/schedules/repro.ts
import { cleanUp } from "../../helpers.ts";
import { replayPlan } from "../shared/harness.ts";
import { coverage, runPlan } from "./model.ts";

await replayPlan(coverage, runPlan, cleanUp);
