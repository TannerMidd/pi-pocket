// What modules can know of PiP and do with it (`core:pip`): where it is, and to open and close it. Never the conversation,
// the draft, or a way to send. Its panel's view gets those as its own `model` and `parts`.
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
import { store } from "./store.js";

const read = () => {
    const available = pipAvailable();

    return {
        /** This person has a PiP: it is the owner's, while its module runs. What it said before stays readable without. */
        available,
        open: available && pipShown(),
        /** In the session's place, not in the corner. */
        board: available && pipBoard(),
        busy: available && store.state.pip?.busy === true,
        news: available && Boolean(pipUnread()),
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
        open: () => pipAvailable() && openPip(),
        toggle: () => pipAvailable() && togglePip(),
        close: closePip,
        say: sayToPip,
    }),
);
