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

            return (
                actions.askPip &&
                html`<button
                    type="button"
                    class="quote-reply-action quote-reply-pip"
                    title="Ask PiP about this passage"
                    onClick=${actions.askPip}
                >
                    <${Icon} name="pip" size=${16} />
                    <span>Ask PiP</span>
                </button>`
            );
        },
    });

    const pip = () => pocket.use("core:pip");

    const assistant = () => pip()?.get().assistant === true;
    const open = () => pip()?.assistant();
    const shortcut = () => pip()?.get().shortcut ?? "";

    const entry = {
        id: "pip",
        title: "PiP",
        icon: "pip",
        available: () => pip()?.get().available === true,
        news: () => pip().get().news,
        run: () => pip()?.open(),
    };
    const press = (event) => pip()?.hold(event);

    pocket.place(entry);
    pocket.rail({
        ...entry,
        getTitle: () => `PiP, your assistant${pocket.keyHint("pip")}`,
        pressed: () => pip().get().open,
        lit: () => pip().get().busy,
        press,
        run: () => pip()?.toggle(),
    });
    pocket.rail({
        id: "assistant",
        group: "navigation",
        title: "Assistant",
        icon: "mic",
        available: assistant,
        shows: ({ location, touchWide }) => location === "bar" || touchWide,
        press,
        run: open,
    });
    pocket.contribute("core:assistant-home", {
        id: "home",
        title: "Assistant home-screen shortcut",
        data: { hold: true },
        run: open,
    });
    pocket.launcher({
        id: "assistant",
        label: "Assistant",
        detail: "voice assistant",
        keywords: ["voice", "assistant", "mode", "speak", "talk", "hush"],
        icon: "mic",
        available: assistant,
        getHint: shortcut,
        run: open,
    });
    pocket.launcher({
        id: "assistant-setup",
        label: "Set up Assistant",
        detail: "dictation and spoken replies, in Pocket Models",
        keywords: ["assistant", "voice", "hush", "pippen", "setup", "dictation"],
        icon: "mic",
        available: () => pip()?.get().available && !pip().get().dictation,
        run: () => pip()?.setup(),
    });
    pocket.menu({
        id: "assistant",
        label: "Assistant",
        icon: "mic",
        available: assistant,
        getHint: () =>
            !shortcut() || matchMedia("(pointer: coarse)").matches
                ? "Tap or hold to talk to PiP"
                : `Hold ${shortcut().replaceAll(" ", "+")}`,
        run: open,
    });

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
