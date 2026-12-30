// Every way into Find in the open session: the title's button, the tile in the menu, the launcher, its key, `/find`, and
// the session list's own search. The sheet (`sheets/find.js`) does the rest, and has the rules and views of the person.
import { openSheet, store } from "./store.js";

/** Open Find, with `query` in it when the person typed one. False where there is no open conversation to look in. */
export function openFind(query) {
    const { conversationId, view } = store.state;

    if (conversationId === null || view.conversation?.id !== conversationId) {
        return false;
    }

    openSheet({ type: "find", ...(query !== undefined && { query }) });

    return true;
}
