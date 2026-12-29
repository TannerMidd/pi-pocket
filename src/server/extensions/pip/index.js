// What PiP and its voice screen look like: the inside of the panel, how its message box is laid out, the mark in the
// corner, and Assistant mode. The app keeps the window, the draft, the microphone, sending, stopping, and approvals, and
// gives them here as parts. A copy of this folder as a drop-in is a panel of your own.
import { createAssistant } from "./assistant.js";
import { createPanel } from "./panel.js";

export const pocketApi = 2;

export default function setup(pocket) {
    const { Box, Mark, Panel } = createPanel(pocket);

    pocket.contribute("pip", { id: "panel", title: "PiP", component: Panel });
    pocket.contribute("core:pip-box", { id: "box", title: "PiP message box", component: Box });
    pocket.contribute("core:pip-mark", { id: "mark", title: "PiP mark", component: Mark });
    pocket.contribute("assistant", {
        id: "voice",
        title: "Assistant mode",
        component: createAssistant(pocket),
    });
}
