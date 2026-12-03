// Spoken replies through an extension's browser module (`pocket.speech`), and plain-text conversion from Markdown.
// Pure module with no imports, so `extension-ui.js`, `assistant-mode.js`, sheets, and Node unit tests can share it
// without import cycles.

/** What modules added (`pocket.speech`), first in the server's order first: set by `extension-ui.js`, once. */
let provided = () => [];

export function setSpeeches(list) {
    provided = list;
}

/** The active speech provider, `{ label, speak, prepare?, unlock? }`, or undefined when none is registered. */
export const speechProvider = () => provided()[0];

/** Whether a browser module currently provides speech output. */
export const speechAvailable = () => speechProvider() !== undefined;

/** Unlock Web Audio playback inside a user gesture when the active speech provider supports it. */
export function unlockSpeech() {
    try {
        speechProvider()?.unlock?.();
    } catch (error) {
        console.error("Speech unlock failed", error);
    }
}

const ENTITIES = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#39;": "'",
    "&nbsp;": " ",
};

/**
 * Convert PiP's Markdown reply to plain text for speech output: fenced code blocks become `(code)`, links become their
 * visible text, Markdown formatting is stripped, and the result is capped at `maxChars` (about 2,000 characters).
 */
export function markdownToSpeechText(markdown, maxChars = 2000) {
    let text = String(markdown ?? "");

    if (text.trim() === "") {
        return "";
    }

    // Strip internal fencing tags that PiP's replies can contain.
    text = text.replace(/<\/?session-output>/g, "\n");
    // Normalize line endings.
    text = text.replace(/\r\n?/g, "\n");

    // Replace fenced code blocks (``` or ~~~, including an unclosed fence at the end) with "(code)".
    text = text.replace(
        /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g,
        "$1(code)\n",
    );

    // Remove link reference definitions (`[ref]: https://...`).
    text = text.replace(/^[ \t]*\[[^\]]+\]:[ \t]+\S+(?:[ \t]+["'(][^"')\n]*["')])?[ \t]*$/gm, "");

    // Replace images `![alt](url)` with their alt text (or empty).
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    text = text.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1");

    // Replace Markdown links `[text](url)` and `[text][ref]` with their link text. Each URL character is matched by one
    // choice only (a plain character, or one balanced `(…)` without spaces), so an unfinished link fails in linear time.
    text = text.replace(/\[([^\]\n]+)\]\((?:[^()\s]|\([^()\s]*\))*(?:[ \t]+"[^"\n]*")?\)/g, "$1");
    text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");

    // Replace inline code backticks while keeping the code text inside.
    text = text.replace(/`+([^`\n]+?)`+/g, "$1");

    // Strip HTML tags and decode basic entities.
    text = text.replace(/<[^>]+>/g, " ");
    text = text.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity] ?? entity);

    // Strip block-level Markdown markers line by line.
    const lines = text.split("\n").map((line) => {
        // Horizontal rules and Markdown table separator rows.
        if (/^[ \t]*(?:[-*_][ \t]*){3,}$/.test(line) || /^[ \t]*\|?[\s:|-]+\|?[ \t]*$/.test(line)) {
            return "";
        }

        let clean = line;

        // Blockquotes (possibly nested).
        clean = clean.replace(/^[ \t]*(?:>[ \t]?)+/, "");
        // Headings.
        clean = clean.replace(/^[ \t]*#{1,6}[ \t]+/, "");
        // Task list checkboxes.
        clean = clean.replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/, "");
        // Bullet and ordered list markers.
        clean = clean.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/, "");

        // Table cell pipes into clean pauses.
        if (clean.includes("|")) {
            clean = clean
                .replace(/^\s*\|/, "")
                .replace(/\|\s*$/, "")
                .replace(/\s*\|\s*/g, ", ");
        }

        // Emphasis, bold, and strikethrough (preserve underscores inside words like foo_bar).
        clean = clean.replace(/\*\*([^*]+)\*\*/g, "$1");
        clean = clean.replace(/__([^_]+)__/g, "$1");
        clean = clean.replace(/~~([^~]+)~~/g, "$1");
        clean = clean.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, "$1$2");
        clean = clean.replace(/(^|[^\w_])_([^_\n]+)_(?=$|[^\w_])/g, "$1$2");
        // Unescape common backslash-escaped punctuation.
        clean = clean.replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, "$1");

        return clean.trim();
    });

    // Collapse empty runs and excessive spaces while preserving paragraph breaks as clean pauses.
    const paragraphs = [];
    let current = [];

    for (const line of lines) {
        if (line === "") {
            if (current.length > 0) {
                paragraphs.push(current.join(" "));
                current = [];
            }
        } else {
            current.push(line);
        }
    }

    if (current.length > 0) {
        paragraphs.push(current.join(" "));
    }

    let plain = paragraphs
        .join("\n\n")
        .replace(/[ \t]{2,}/g, " ")
        .trim();

    if (plain.length > maxChars) {
        const limit = Math.max(1, maxChars - 1);
        const slice = plain.slice(0, limit);
        const cut = slice.lastIndexOf(" ");

        plain = `${(cut > limit * 0.7 ? slice.slice(0, cut) : slice).trimEnd()}…`;
    }

    return plain;
}
