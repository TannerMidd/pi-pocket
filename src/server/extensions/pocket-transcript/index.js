// The conversation, as 4 views and a point: the page with its rows (`conversation`), a person's message (`message`),
// Pi's words (`turn`), what Pi did between them (`activity`), and a message's plain words with the files and widgets
// they name (`pocket-transcript.text`). Each draws the others by their place, so a person can replace any one of them.
// The app keeps the scroller, and gives what only it may draw (a step's input, output and controls, approvals,
// recovery) as a mount for each.
import { createActivity } from "./activity.js";
import { createAnswer } from "./answer.js";
import { createMessage, createText } from "./message.js";
import { createPage } from "./page.js";

export const pocketApi = 2;

export default function setup(pocket) {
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
