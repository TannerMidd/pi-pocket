// @ in the message box: where one is typed, the rows of the module that suggests what it can mean
// (`core:suggest-mentions`), and the rows that extensions' sources add under those and widgets
// (docs/extensions/mentions.md). Each gets the words after @ only. `extension-ui.js` checks and cuts what a source
// answers. No imports, so Node tests it.

/** How long the words stay the same before a source is asked, and how long one search may take. */
const WAIT_MS = 150;
const LIMIT_MS = 5000;

/** The @ being typed at the caret: where it starts and ends (past the caret, to the end of the word), and the query. */
export function mentionAt(text, caret) {
    const match = /(?:^|[\s([{])@(?:"([^"\n]*)|([^\s"]*))$/.exec(text.slice(0, caret));

    if (!match) {
        return null;
    }

    const quoted = match[1] !== undefined;
    const query = quoted ? match[1] : match[2];
    const rest = (quoted ? /^[^"\n]*"?/ : /^\S*/).exec(text.slice(caret))[0];

    return { start: caret - query.length - (quoted ? 2 : 1), end: caret + rest.length, query };
}

const isText = (value) => typeof value === "string" && value !== "";
const textOr = (value, other) => (isText(value) ? value : other);
const hitsOf = (value) => (Array.isArray(value) ? value.filter(Number.isInteger) : []);

/** What the module answered, as the list draws it: an item without its words is left out. */
function suggestionsOf(answer) {
    const items = Array.isArray(answer?.items) ? answer.items : [];

    return {
        rows: items
            .filter((item) => isText(item?.label) && isText(item.text))
            .map((item) => ({
                path: item.text,
                text: item.text,
                name: item.label,
                nameHits: hitsOf(item.labelHits),
                parent: textOr(item.hint, ""),
                parentHits: hitsOf(item.hintHits),
                icon: textOr(item.icon, "file"),
                typed: textOr(item.typed, null),
                more: item.more === true,
            })),
        loading: textOr(answer?.loading, null),
        note: textOr(answer?.note, null),
        empty: textOr(answer?.empty, null),
    };
}

/**
 * Asks the module that suggests what an @ can mean, with `run` (`runPoint` for `core:suggest-mentions`). It gets
 * `{ query, fresh, signal, show }`: the words after @, or null when the box takes the focus, to get ready; whether the @
 * is a new one, and not the last with other words; and `show`, to call at once when it knows the rows, and again each
 * time they change, until `signal` aborts. `show` takes `{ items, loading, note, empty }`: words while the items are on
 * their way, words under them, and words for when there are none. An item is `{ label, hint, text, icon, typed, more,
 * labelHits, hintHits }`: `text` goes in the box in place of @ and its words, `typed` is the words after @ that mean the
 * item already, so that Enter sends, and with `more` no space goes after it, and its own items show next.
 *
 * Returns `{ found, stop }`: `found` is null while nothing is shown, and `changed` hears of each answer after the first
 * look.
 */
export function suggestMentions(run, { query, fresh }, changed) {
    const abort = new AbortController();
    const asked = { found: null, stop: () => abort.abort() };
    let asking = true;

    run(
        Object.freeze({
            query,
            fresh,
            signal: abort.signal,
            show(answer) {
                if (abort.signal.aborted) {
                    return;
                }

                asked.found = suggestionsOf(answer);

                if (!asking) {
                    changed();
                }
            },
        }),
    );
    asking = false;

    return asked;
}

/**
 * Asks each source for `query`, and calls `show` with all the rows so far after each answer: a later answer goes below,
 * so no row moves. Returns the stop: it aborts each search, and after it nothing is asked or shown.
 */
export function searchMentions(sources, query, show) {
    const searches = [];
    let rows = [];

    const wait = setTimeout(() => {
        for (const source of sources) {
            const abort = new AbortController();
            const limit = setTimeout(() => abort.abort(), LIMIT_MS);

            const answered = (items) => {
                clearTimeout(limit);

                if (abort.signal.aborted || items.length === 0) {
                    return;
                }

                // Shaped as the file rows are.
                rows = [
                    ...rows,
                    ...items.map((item, index) => ({
                        source: source.id,
                        path: `${source.id} ${index}`,
                        name: item.label,
                        parent: item.hint,
                        nameHits: [],
                        parentHits: [],
                        text: item.text,
                        title: source.title,
                        iconPath: source.iconPath,
                    })),
                ];
                show(rows);
            };

            searches.push({ abort, limit });

            source.search(query, abort.signal).then(answered, () => clearTimeout(limit));
        }
    }, WAIT_MS);

    return () => {
        clearTimeout(wait);

        for (const { abort, limit } of searches) {
            clearTimeout(limit);
            abort.abort();
        }
    };
}

/**
 * The chosen row's place in the list: `held`, a source's row chosen before, stays chosen when files or widgets arrive
 * above it; else the row at `pick`.
 */
export function chosenIndex(rows, held, pick) {
    const at = rows.indexOf(held);

    return at === -1 ? Math.min(pick, rows.length - 1) : at;
}
