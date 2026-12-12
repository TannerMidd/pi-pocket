// What a Find result shows of its message: the match with some words around it, cut between words.

/** How far a snippet reaches before the match and after it, in characters, at most. */
const BEFORE = 50;
const AFTER = 90;
/** How far back a cut looks for a space, so that a long word or a path is cut rather than lost. */
const WORD = 24;

/**
 * The part of `text` (one line) around the match at `at`, `length` long, from `first` on at the earliest:
 * `{ snippet, from }`, where `from` is the match's index in the snippet. A cut falls at a space, and shows as `…`.
 */
export function snippetAround(text, at, length, first = 0) {
    let start = Math.max(first, at - BEFORE);

    if (start > first && text[start - 1] !== " ") {
        const space = text.indexOf(" ", start);

        start = space !== -1 && space < at && space - start <= WORD ? space + 1 : start;
    }

    let end = Math.min(text.length, at + length + AFTER);

    if (end < text.length) {
        const space = text.lastIndexOf(" ", end);

        end = space >= at + length && end - space <= WORD ? space : end;
    }

    const head = start > first ? "…" : "";
    const tail = end < text.length ? "…" : "";

    return {
        snippet: `${head}${text.slice(start, end).trimEnd()}${tail}`,
        from: at - start + head.length,
    };
}
