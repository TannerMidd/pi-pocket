// What modules can know of PiP and do with it (`core:pip`): where it is, and to open and close it. Never the conversation,
// the draft, or a way to send. Its panel's view gets those as its own `model` and `parts`.
import { holdRailPress } from "./assistant-hold.js";
import { assistantEnabled, holdsKey, openAssistant } from "./assistant-state.js";
import { shortcutKeys } from "./assistant-shortcut.js";
import {
    closePip,
    openPip,
    pipAvailable,
    pipBoard,
    pipShown,
    pipUnread,
    sayToPip,
    togglePip,
} from "./pip.js";
import { provideCore } from "./points.js";
import { openSheet, store } from "./store.js";
import { moduleDictationAvailable } from "./voice.js";

const here = () => pipAvailable() && store.state.me?.role === "owner";

const read = () => {
    const available = here();

    return {
        /** This person has a PiP: it is the owner's, while its module runs. What it said before stays readable without. */
        available,
        open: available && pipShown(),
        /** In the session's place, not in the corner. */
        board: available && pipBoard(),
        busy: available && store.state.pip?.busy === true,
        news: available && Boolean(pipUnread()),
        assistant: available && assistantEnabled(),
        shortcut: available && holdsKey() ? shortcutKeys().join(" ") : "",
        dictation: available && moduleDictationAvailable(),
    };
};

let last = null;

/** The same frozen object until a fact changes, so that effects can depend on it. */
function get() {
    const next = read();

    if (last === null || Object.keys(next).some((key) => next[key] !== last[key])) {
        last = Object.freeze(next);
    }

    return last;
}

provideCore(
    "pip",
    Object.freeze({
        get,
        /** Calls `run` when a fact changes. Returns how to stop. */
        subscribe(run) {
            let seen = get();

            return store.subscribe(() => {
                const now = get();

                if (now !== seen) {
                    seen = now;
                    run();
                }
            });
        },
        open: () => here() && openPip(),
        toggle: () => here() && togglePip(),
        assistant: () => here() && assistantEnabled() && openAssistant(),
        hold: (event) => here() && assistantEnabled() && holdRailPress(event),
        setup: () => here() && openSheet({ type: "models", focus: "assistant" }),
        close: closePip,
        say: sayToPip,
    }),
);
