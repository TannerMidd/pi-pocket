// What a search matched, marked by the browser (the CSS Custom Highlight API, `::highlight(session-search)`) rather than
// drawn in the rows: a key then draws again only the rows that come and go, not each row it keeps.
const NAME = "session-search";
const canMark = typeof Highlight === "function" && Boolean(globalThis.CSS?.highlights);
const WORDS = "section:not(.kept) :is(.session-title:not(.with-hit), .session-name, .session-hit)";

/** Null in a browser without it: there the rows draw the mark themselves. */
export function createMarks(pocket) {
    if (!canMark) {
        return null;
    }

    const marks = new Highlight();

    CSS.highlights.set(NAME, marks);
    pocket.onDispose(() => {
        // A newer version can have put its own there.
        if (CSS.highlights.get(NAME) === marks) {
            CSS.highlights.delete(NAME);
        }
    });

    /** Mark `needle` in the rows that show in `box`, in place of `ranges`, the marks that this list had. */
    return function mark(box, needle, ranges) {
        for (const range of ranges.splice(0)) {
            marks.delete(range);
        }

        if (!needle || !box) {
            return;
        }

        for (const words of box.querySelectorAll(WORDS)) {
            const first = words.firstChild;
            const text = first?.classList?.contains("session-draft") ? first.nextSibling : first;
            const at =
                text?.nodeType === Node.TEXT_NODE ? text.data.toLowerCase().indexOf(needle) : -1;

            // Static: a live range is kept up to date by every change to the page, hundreds of rows going included.
            if (at !== -1) {
                const range = new StaticRange({
                    startContainer: text,
                    startOffset: at,
                    endContainer: text,
                    endOffset: Math.min(text.length, at + needle.length),
                });

                marks.add(range);
                ranges.push(range);
            }
        }
    };
}
