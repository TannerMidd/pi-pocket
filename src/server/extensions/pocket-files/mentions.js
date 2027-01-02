// The files and folders that @ suggests in the message box (`core:suggest-mentions`): the box gives the words after @, and
// the module says which paths they can mean, what each puts in the box, and the words for a list that is empty or late.
import { mentionText } from "./paths.js";

/** What `core:files` found for the words after @, as the list shows it. */
export function mentionsOf({ items, loading, truncated }, query) {
    return {
        items: items.map(({ path, dir, name, parent, nameHits, parentHits }) => ({
            // A folder opens to its own files, which show next.
            ...(dir ? { icon: "folder", more: true } : { icon: "file", typed: path }),
            label: dir ? `${name}/` : name,
            labelHits: nameHits,
            hint: parent,
            hintHits: parentHits,
            text: mentionText(path),
        })),
        ...(loading && { loading: "Finding files…" }),
        ...(truncated && {
            note: "Large folder — incomplete list, favoring files nearer the project root.",
        }),
        empty: query
            ? `No file matches “${query}”: the @ goes as typed.`
            : "No files here: the @ goes as typed.",
    };
}

/**
 * Answers the message box. Taking the focus gets the folder's list ready, a new @ checks it again in the background, and
 * more words search the list that is here. Who may not list the folder gets no files: the app's route says so.
 */
export const createMentions = (files) =>
    function mentions({ query, fresh, signal, show }) {
        const source = files();

        source.list({ ifMissing: !fresh });

        if (query === null) {
            return;
        }

        const answer = () => show(mentionsOf(source.suggest(query), query));

        signal.addEventListener("abort", source.onList(answer), { once: true });
        answer();
    };
