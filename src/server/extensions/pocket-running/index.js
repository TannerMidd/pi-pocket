// What runs now: the Running now board, the subagents board, the work bar over the message box, and a session's lead and
// linked sessions over its transcript. Each is a view that another module can take the place of alone. The parts below
// are points of their own: a session on the Running board (`pocket-running.row`), and a worker or subagent in the bar
// (`pocket-running.work-row`). The buttons that open the boards are in `buttons.js`.
import { createSubagents } from "./agents.js";
import { createRunning } from "./board.js";
import { addButtons } from "./buttons.js";
import { createLinks } from "./links.js";
import { createWork } from "./work.js";

export const pocketApi = 2;

export default function setup(pocket) {
    addButtons(pocket);
    pocket.contribute("running", {
        id: "board",
        title: "Running now",
        component: createRunning(pocket),
    });
    pocket.contribute("subagents", {
        id: "subagents",
        title: "Subagents board",
        component: createSubagents(pocket),
    });
    pocket.contribute("work", { id: "work", title: "Work bar", component: createWork(pocket) });
    pocket.contribute("links", {
        id: "links",
        title: "Linked sessions",
        component: createLinks(pocket),
    });
}
