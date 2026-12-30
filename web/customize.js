// Change with Pi and Edit with Pi only start a draft. Neither action grants permission or sends a message.
import {
    actions,
    api,
    insertIntoComposer,
    navigate,
    panelsBeside,
    scoped,
    showsPip,
    store,
    viewSynced,
    worktreeReleasedOf,
} from "./store.js";

/** Drop-ins run with the owner's rights, so only the owner makes them. */
export const canCustomize = () => store.state.me?.role === "owner" && !scoped();

// Require a host path (Unix, Windows drive or UNC), never a workspace URI or an unknown folder.
const local = (cwd) => typeof cwd === "string" && /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(cwd);

function canEditHere() {
    const { conversationId: id, view, sessions, me, missing, board, page } = store.state;
    // A new session can have a live view before its row arrives in the debounced list.
    const session = sessions.find((each) => each.id === id);

    return (
        !board &&
        !page &&
        !missing &&
        !session?.linkedFrom &&
        !session?.linkedOrigin &&
        !showsPip() &&
        viewSynced(id) &&
        view.conversation.kind === "session" &&
        local(view.conversation.cwd) &&
        local(view.agent?.cwd) &&
        !view.workspaceUnavailable &&
        !worktreeReleasedOf(id) &&
        !view.plan?.on &&
        (!view.turns?.on || view.turns.driver === me.id)
    );
}

async function start(path) {
    if (!canCustomize()) {
        return;
    }

    // Do not follow someone into a different session, account or sheet while the server checks the target.
    const { conversationId, me, sheet } = store.state;
    const here = () =>
        canCustomize() &&
        store.state.me.id === me.id &&
        store.state.conversationId === conversationId &&
        store.state.sheet === sheet;
    const { cwd, draft } = await api(path);

    if (!here()) {
        return;
    }

    if (canEditHere()) {
        // A dock can stay beside the message box, but not over it on a phone.
        store.set({
            drawer: false,
            ...(!panelsBeside() && { browserOpen: false, filesOpen: false, extPanel: null }),
        });
    } else {
        const { id } = await actions.createSession(cwd);

        if (!here()) {
            return;
        }

        navigate(id);
    }

    // The composer closes the sheet, appends after any draft, keeps files and focuses the caret.
    insertIntoComposer(draft);
}

/** Make something new: for one view slot of the app (`"sessions"`), or for anything (null). */
export const startCustomizing = (slot = null) =>
    start(slot === null ? "customize" : `customize?slot=${encodeURIComponent(slot)}`);

/** Change one of the owner's own drop-ins, by its file (`"atlas.ts"`). */
export const customizeExtension = (file) => start(`customize?file=${encodeURIComponent(file)}`);

/** Review one held built-in edit. This only fills the message box, even if the owner allowed the old edit. */
export const reviewHeldEdit = (file, revision) =>
    start(`customize?file=${encodeURIComponent(file)}&held=${encodeURIComponent(revision)}`);

/** Change one of the owner's own themes, by its folder name. */
export const startThemeEdit = (id) => start(`themes/${encodeURIComponent(id)}/edit`);
