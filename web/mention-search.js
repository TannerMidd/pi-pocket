// The rows that extensions' @ sources add under files and widgets (docs/extensions/mentions.md). `composer.js` asks with
// the words after @ only; `extension-ui.js` checks and cuts each answer. No imports, so Node tests it.

/** How long the words stay the same before a source is asked, and how long one search may take. */
const WAIT_MS = 150;
const LIMIT_MS = 5000;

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
