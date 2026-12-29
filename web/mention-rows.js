// The rows that a module suggests as @ is typed in the message box (`core:suggest-mentions`). Pi Pocket ships one, Files.
// It gets the words after @, never the draft, and with no such module the list has only widgets and extensions' sources.
import { useEffect, useReducer, useRef } from "preact/hooks";
import { suggestMentions } from "./mention-search.js";
import { runPoint } from "./points.js";
import { store } from "./store.js";

const run = (input) => runPoint("core:suggest-mentions", input);

/** The box took the focus: a module can get its rows ready before the first @. */
export function readyMentions() {
    suggestMentions(run, { query: null, fresh: false }, () => {});
}

/**
 * What the module suggests for `mention` (`mentionAt`, or null for none), or null: asked as the box draws, so that the
 * rows of the words typed show with them.
 */
export function useMentionRows(mention) {
    const [, again] = useReducer((count) => count + 1, 0);
    const last = useRef(null);
    const { conversationId, extensionsRev } = store.state;
    const place = mention && `${conversationId}:${mention.start}`;
    // A module that came, changed, or went is asked again too.
    const key = mention && JSON.stringify([place, mention.query, extensionsRev]);

    if (key !== (last.current?.key ?? null)) {
        const before = last.current;

        before?.asked.stop();
        last.current = mention && {
            key,
            place,
            asked: suggestMentions(
                run,
                { query: mention.query, fresh: place !== before?.place },
                again,
            ),
        };
    }

    useEffect(() => () => last.current?.asked.stop(), []);

    return last.current?.asked.found ?? null;
}
