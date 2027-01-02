// How a person's message reads: its quotes, its code, and the files and widgets it names. Text in, parts out: it draws
// nothing and imports nothing, so Node tests it.
const FENCE_OPEN = /^```[\w+#.-]*[ \t]*$/;
const FENCE_CLOSE = /^```[ \t]*$/;

/** A quote's lines as written ("> …") without their ">". */
const passageOf = (block) =>
    block
        .split("\n")
        .map((line) => line.replace(/^> ?/, ""))
        .join("\n");

/**
 * Each quote in `text`: a run of lines that start with ">", outside code fences, as `{ start, end, text }`. `start` is
 * its first character, `end` the end of its last line (before that line's break), `text` its lines as written. A fence
 * is code only once it is closed: one left open is text.
 */
export function quoteBlocks(text) {
    const blocks = [];
    const lines = text.split("\n");
    let at = 0;
    let closes = -1;
    let open = null;

    for (const [index, line] of lines.entries()) {
        const end = at + line.length;

        if (closes === -1 && FENCE_OPEN.test(line)) {
            closes = lines.findIndex((each, later) => later > index && FENCE_CLOSE.test(each));
        }

        if (closes !== -1) {
            open = null;

            if (index === closes) {
                closes = -1;
            }
        } else if (line.startsWith(">")) {
            if (open) {
                open.end = end;
            } else {
                open = { start: at, end };
                blocks.push(open);
            }
        } else {
            open = null;
        }

        at = end + 1;
    }

    return blocks.map((block) => ({ ...block, text: text.slice(block.start, block.end) }));
}

/**
 * A message as it shows: its quotes (`{ quote }`, the passage without its ">") and the words around them (`{ text }`),
 * in order. Null when it has no quote.
 */
export function quoteParts(text) {
    const blocks = quoteBlocks(text);

    if (blocks.length === 0) {
        return null;
    }

    const parts = [];
    let last = 0;

    const words = (until) => {
        const between = text.slice(last, until).replace(/^\n+|\n+$/g, "");

        if (between.trim() !== "") {
            parts.push({ text: between });
        }
    };

    for (const block of blocks) {
        words(block.start);
        parts.push({ quote: passageOf(block.text) });
        last = block.end;
    }

    words(text.length);

    return parts;
}

/**
 * Code in a person's message, as Markdown writes it: a ``` fence on lines of its own (with an optional language), or a
 * span on one line, closed by as many backticks as opened it (`a`, ``a ` b``). A fence or a span left open stays text.
 */
const CODE =
    /(^|\n)```([\w+#.-]*)[ \t]*\n([\s\S]*?)\n```[ \t]*(?=\n|$)|(?<!`)(`+)(?!`)(.+?)(?<!`)\4(?!`)/g;

/** Words (`{ text }`), code on lines of its own (`{ block, lang }`), and code in a line (`{ code }`), in order. */
export function codeParts(text) {
    const parts = [];
    let last = 0;

    for (const match of text.matchAll(CODE)) {
        const block = match[4] === undefined;
        // As Markdown does, a span drops one space at each end when it has both: `` `a` `` shows `a`.
        const span = block ? "" : match[5].replace(/^ (.*[^ ].*) $/, "$1");

        if (!block && span.trim() === "") {
            continue;
        }

        // A block is a line of its own: the line breaks around its fence would only add a blank line.
        parts.push(
            { text: text.slice(last, match.index) },
            block ? { block: match[3], lang: match[2] } : { code: span },
        );
        last = match.index + match[0].length;

        if (block && text[last] === "\n") {
            last += 1;
        }
    }

    parts.push({ text: text.slice(last) });

    return parts.filter((part) => part.text !== "");
}

/** An @mention of a file or folder, as the message box writes it. */
const MENTION = /(^|[\s([{])@(?:"([^"\n]+)"|([^\s"]+))/g;
/** How a message names a widget: shown as its name, which opens it. */
const WIDGET = /\[([^\]\n]{1,80})\]\(\/\?widget=(thg_[0-9a-f-]{36})\)/g;

function fileParts(text) {
    const parts = [];
    let last = 0;

    for (const match of text.matchAll(MENTION)) {
        const quoted = match[2] !== undefined;
        const file = quoted ? match[2] : match[3].replace(/[.,;:!?)\]}'`]+$/, "");

        if (!quoted && !/[./]/.test(file)) {
            continue;
        }

        const at = match.index + match[1].length;
        const written = quoted ? `@"${file}"` : `@${file}`;

        parts.push({ text: text.slice(last, at) }, { text: written, file });
        last = at + written.length;
    }

    return [...parts, { text: text.slice(last) }];
}

/** Words (`{ text }`), and the files (`{ text, file }`) and widgets (`{ text, widget }`) they name, in order. */
export function namedParts(text) {
    const parts = [];
    let last = 0;

    for (const match of text.matchAll(WIDGET)) {
        parts.push(...fileParts(text.slice(last, match.index)), {
            text: match[1],
            widget: match[2],
        });
        last = match.index + match[0].length;
    }

    return [...parts, ...fileParts(text.slice(last))].filter((part) => part.text !== "");
}
