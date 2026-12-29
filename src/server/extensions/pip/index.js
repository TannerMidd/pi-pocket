// What PiP and its voice screen look like: the inside of the panel, how its message box is laid out, the mark in the
// corner, and Assistant mode. The app keeps the window, the draft, the microphone, sending, stopping, and approvals, and
// gives them here as parts. A copy of this folder as a drop-in is a panel of your own.
import { createAssistant } from "./assistant.js";
import { createPanel } from "./panel.js";
import { addSettings } from "./settings.js";
import { setupCard } from "./setup.js";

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

    addSettings(pocket);
    pocket.contribute("core:assistant-setup", {
        id: "setup",
        title: "Assistant setup",
        component: setupCard,
    });

    pocket.contribute("core:passage", {
        id: "ask",
        title: "Ask PiP about a passage",
        component({ actions }) {
            const { html, Icon } = pocket;

            return actions.askPip && html`<button
                type="button"
                class="quote-reply-action quote-reply-pip"
                title="Ask PiP about this passage"
                onClick=${actions.askPip}
            >
                <${Icon} name="pip" size=${16} />
                <span>Ask PiP</span>
            </button>`;
        },
    });

    const pip = () => pocket.use("core:pip");

    // The app never runs an extension's key under a sheet, where PiP would open unseen.
    pocket.launcher({
        id: "pip",
        label: "Ask PiP",
        detail: "your assistant",
        icon: "pip",
        available: () => pip()?.get().available === true,
        keys: "Alt+A",
        keyLabel: "Toggle PiP",
        overPage: true,
        run: () => pip()?.open(),
        runKey: () => pip()?.toggle(),
        slash: {
            name: "pip",
            args: "[message]",
            description: "Open PiP, your assistant over every session, or ask it something",
            run: (words) => (words === "" ? pip()?.open() : pip()?.say(words)),
        },
    });
}
