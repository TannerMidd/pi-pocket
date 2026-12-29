// Changing the app with Pi: a session in the drop-in folder, with a message begun that says where Pi's guide is, as
// Appearance's Edit with Pi does for a theme. The person ends the sentence and sends it; what Pi makes stays off until
// the owner turns it on. A leaf for the launcher, Extensions, and Appearance.
import { actions, api, closeSheet, drafts, navigate, store } from "./store.js";

/** Drop-ins run with the owner's rights, so only the owner makes them. */
export const canCustomize = () => store.state.me?.role === "owner";

async function start(query) {
    const { cwd, draft } = await api(`customize${query}`);
    const { id } = await actions.createSession(cwd);

    drafts.set(id, draft);
    closeSheet();
    navigate(id);
}

/** Make something new: for one view slot of the app (`"sessions"`), or for anything (null). */
export const startCustomizing = (slot = null) =>
    start(slot === null ? "" : `?slot=${encodeURIComponent(slot)}`);

/** Change one of the owner's own drop-ins, by its file (`"atlas.ts"`). */
export const customizeExtension = (file) => start(`?file=${encodeURIComponent(file)}`);
