// Which context summaries this person has open, in the session that shows. A summary is drawn anew when another module
// takes over the conversation or the workspace around it: as the app starts, by an edit, or by a choice in Layout. What
// they opened stays open then. It goes when they leave the session or sign out, and it is never saved.
import { store } from "./store-state.js";

const open = new Set();
let whose = { person: undefined, session: undefined };

function follow({ me, conversationId }) {
    if (whose.person !== me?.id || whose.session !== conversationId) {
        whose = { person: me?.id, session: conversationId };
        open.clear();
    }
}

store.subscribe(follow);

/** Whether the summary with this entry id is open, for the person and the session that show now. */
export function summaryOpen(id) {
    follow(store.state);

    return open.has(id);
}

export function setSummaryOpen(id, value) {
    follow(store.state);

    if (value) {
        open.add(id);
    } else {
        open.delete(id);
    }
}
