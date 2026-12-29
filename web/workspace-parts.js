// Which parts of the workspace are drawn now. A person's `workspace` view (`views.js`) can leave out the navigation, the
// session list, or the panel beside the conversation: the app then gives another way to each. Imports nothing of the app.
import { useLayoutEffect } from "preact/hooks";

const counts = { navigation: 0, sessions: 0, panel: 0 };
const listeners = new Set();

/** Whether the workspace draws a part now: `navigation`, `sessions`, or `panel`. */
export const drawn = (name) => counts[name] > 0;

/** Hear when a part comes or goes. */
export function onDrawn(listener) {
    listeners.add(listener);

    return () => listeners.delete(listener);
}

function count(name, by) {
    counts[name] += by;

    for (const listener of listeners) {
        listener();
    }
}

/** Beside a part, and draws nothing: the part is there for as long as this is. */
export function Drawn({ name }) {
    useLayoutEffect(() => {
        count(name, 1);

        return () => count(name, -1);
    }, []);

    return null;
}
