// Where the work stands, in four of the app's places: the bar of plan mode, the sheet that reviews a plan, the bar of
// Done when, and the summary that stands for earlier messages. It only draws. The app keeps what each one says, and the
// controls that decide: Approve, and the summary's own words, come as parts.
import { createGoal } from "./goal.js";
import { createDraft, createPlan } from "./plan.js";
import { createSummary } from "./summary.js";

export const pocketApi = 2;

export default function setup(pocket) {
    pocket.contribute("core:plan-bar", {
        id: "plan",
        title: "Plan mode bar",
        component: createPlan(pocket),
    });
    pocket.contribute("core:plan-draft", {
        id: "draft",
        title: "Plan review",
        component: createDraft(pocket),
    });
    pocket.contribute("core:goal-bar", {
        id: "goal",
        title: "Done when bar",
        component: createGoal(pocket),
    });
    pocket.contribute("core:context-summary", {
        id: "summary",
        title: "Context summary",
        component: createSummary(pocket),
    });
}
