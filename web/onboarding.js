// The first-run walkthrough's state: when it shows, the place this device keeps in it, and how it ends. The screens are
// in `onboarding-screen.js`, and the plan of steps in `onboarding-model.js`.
import { waitsForOwner } from "./onboarding-model.js";
import { personStorage } from "./person-storage.js";
import { api, closeSheet, navigate, store } from "./store.js";

/** The step a new profile's owner is at, on this device. */
const PLACE = "setup.step";
/** The step of a walkthrough opened from the menu: this tab's alone, so it never opens by itself another day. */
const TAB_PLACE = "pocket.setup.step";

function tabPlace(step) {
    try {
        if (step === undefined) {
            return sessionStorage.getItem(TAB_PLACE);
        }

        if (step === null) {
            sessionStorage.removeItem(TAB_PLACE);
        } else {
            sessionStorage.setItem(TAB_PLACE, step);
        }
    } catch {
        // Storage refused: a reload starts again, with every choice kept by the server.
    }

    return null;
}

// Opened from the menu, and the page loaded again: it goes on.
store.set({ setup: tabPlace() !== null });

/** The walkthrough takes the whole screen: the app behind it is not drawn, and its shortcuts wait. */
export const walkthroughShown = (state = store.state) =>
    waitsForOwner(state) || (state.setup && state.me?.role === "owner");

/** Opened by hand, from a profile that is set up already. */
export const reopened = (state = store.state) => !waitsForOwner(state);

export function openWalkthrough() {
    tabPlace("welcome");
    closeSheet();
    store.set({ setup: true, launcher: false, drawer: false });
}

export const keptStep = () => (reopened() ? tabPlace() : personStorage.get(PLACE));

export const keepStep = (id) => void (reopened() ? tabPlace(id) : personStorage.set(PLACE, id));

/**
 * Skipped or finished: the server keeps that it is done, and a new profile goes to the home screen. One opened from the
 * menu goes back to where it was opened. Throws when the server cannot be told, and then the walkthrough stays.
 */
export async function endWalkthrough() {
    const first = !reopened();

    if (first) {
        const { onboarding } = await api("onboarding", { status: "done" });

        // The server tells every tab too, this one a moment later.
        store.set((state) => ({ server: { ...state.server, onboarding } }));
    }

    tabPlace(null);
    personStorage.set(PLACE, null);
    store.set({ setup: false });

    if (first && store.state.conversationId !== null) {
        navigate(null);
    }
}
