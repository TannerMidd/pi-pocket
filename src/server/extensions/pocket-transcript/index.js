// The conversation, from its rows down to the words, thoughts, tool cards and their extra links.
// The app keeps the scroller, recovery, decisions and the checks on access.
import { createActivity } from "./activity.js";
import { createAnswer } from "./answer.js";
import { createMessage, createText } from "./message.js";
import { createPage } from "./page.js";
import { addExtras } from "./extras.js";
import { addSteps } from "./steps.js";

export const pocketApi = 2;

export default function setup(pocket) {
    addSteps(pocket);
    addExtras(pocket);
    pocket.definePoint("text", {
        mode: "slot",
        title: "Words of a message",
        default: createText(pocket),
    });

    pocket.view({
        slot: "conversation",
        id: "page",
        title: "Conversation",
        component: createPage(pocket),
    });
    pocket.view({
        slot: "message",
        id: "message",
        title: "Message",
        component: createMessage(pocket),
    });
    pocket.view({ slot: "turn", id: "answer", title: "Answer", component: createAnswer(pocket) });
    pocket.view({
        slot: "activity",
        id: "activity",
        title: "Activity",
        component: createActivity(pocket),
    });
}
