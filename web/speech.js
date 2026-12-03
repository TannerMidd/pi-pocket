// Spoken replies through an extension's browser module (`pocket.speech`), and plain text for speech from Markdown, read
// with `marked`'s lexer (the parser that draws the answer). Imports only `marked`, so `extension-ui.js`,
// `assistant-state.js`, and Node unit tests share it without import cycles.
import { Lexer } from "marked";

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

/** Entities the lexer leaves as they are, and common ones a model writes. */
const NAMED = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    hellip: "…",
    mdash: "—",
    ndash: "–",
    lsquo: "‘",
    rsquo: "’",
    ldquo: "“",
    rdquo: "”",
    copy: "©",
    reg: "®",
    trade: "™",
    times: "×",
    middot: "·",
    bull: "•",
    rarr: "→",
    larr: "←",
};

function decodeEntities(text) {
    return text.replace(
        /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]{2,8}));/g,
        (entity, dec, hex, name) => {
            if (name !== undefined) {
                return NAMED[name] ?? entity;
            }

            const code = dec === undefined ? parseInt(hex, 16) : Number(dec);

            return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
        },
    );
}

/** The opening `<script` or `<style` tag at `at` of `lower`, by its name and not a longer one (`<scripture>`). */
function scriptAt(lower, at) {
    for (const name of ["script", "style"]) {
        const next = lower[at + 1 + name.length];

        if (lower.startsWith(name, at + 1) && (next === undefined || /[\s/>]/.test(next))) {
            return name;
        }
    }

    return undefined;
}

/**
 * HTML without its `<script>` and `<style>` elements and what is in them, in one pass: each `<` is looked at once. An
 * element with no end goes to the end of this HTML.
 */
function withoutScripts(html) {
    const lower = html.toLowerCase();
    let out = "";
    let at = 0;
    let from = 0;

    for (;;) {
        const open = lower.indexOf("<", from);

        if (open === -1) {
            return out + html.slice(at);
        }

        const name = scriptAt(lower, open);

        if (name === undefined) {
            from = open + 1;
            continue;
        }

        const close = lower.indexOf(`</${name}`, open);

        out += html.slice(at, open);

        if (close === -1) {
            return out;
        }

        const end = lower.indexOf(">", close);

        at = end === -1 ? html.length : end + 1;
        from = at;
    }
}

/** Tags that end a line when read aloud; other tags go without a pause. */
const BREAKS =
    /^\/?(?:br|p|div|li|tr|h[1-6]|blockquote|pre|table|ul|ol|section|article|details|summary)\b/i;

/** HTML as its text, in one pass: tags go (a line break for block tags), and a `<` without a `>` stays as text. */
function htmlText(html) {
    let out = "";
    let at = 0;

    for (;;) {
        const open = html.indexOf("<", at);

        if (open === -1) {
            return out + html.slice(at);
        }

        const close = html.indexOf(">", open + 1);

        // No `>` after this `<`: none after a later one either, so the rest is text.
        if (close === -1) {
            return out + html.slice(at);
        }

        const tag = html.slice(open + 1, close);

        out += html.slice(at, open);

        if (/^[A-Za-z/!]/.test(tag)) {
            out += BREAKS.test(tag) ? "\n" : "";
        } else {
            out += html.slice(open, close + 1);
        }

        at = close + 1;
    }
}

/** Inline tokens as words. */
function inline(tokens) {
    let out = "";
    // Inside an inline `<script>` or `<style>` element: its tags are tokens of their own, and what is between is not said.
    let skipping;

    for (const token of tokens ?? []) {
        if (skipping !== undefined) {
            if (token.type === "html" && token.text.toLowerCase().startsWith(`</${skipping}`)) {
                skipping = undefined;
            }

            continue;
        }

        const lower = token.type === "html" ? (token.text ?? "").toLowerCase() : "";
        const opens = lower.startsWith("<") ? scriptAt(lower, 0) : undefined;

        if (opens !== undefined && !lower.includes(`</${opens}`)) {
            skipping = opens;
            continue;
        }

        switch (token.type) {
            case "checkbox":
                break;
            case "br":
                out += "\n";
                break;
            case "html":
                out += htmlText(withoutScripts(token.text ?? ""));
                break;
            case "image":
                out += token.text ?? "";
                break;
            case "codespan":
            case "escape":
                out += (token.text ?? "").replace(/\n/g, " ");
                break;
            default:
                // A line break inside a paragraph is a space; `<br>` above is the one that ends a line.
                out += Array.isArray(token.tokens)
                    ? inline(token.tokens)
                    : (token.text ?? "").replace(/\n/g, " ");
        }
    }

    return out;
}

/** Block tokens as paragraphs of words; a list item or a table row is a line of its own. */
function blocks(tokens) {
    const out = [];

    for (const token of tokens ?? []) {
        switch (token.type) {
            case "space":
            case "def":
            case "hr":
            case "checkbox":
                break;
            case "code":
                out.push("(code)");
                break;
            case "html":
                out.push(htmlText(withoutScripts(token.text ?? "")));
                break;
            case "blockquote":
                out.push(...blocks(token.tokens));
                break;
            case "list":
                out.push(
                    (token.items ?? []).map((item) => blocks(item.tokens).join(" ")).join("\n"),
                );
                break;

            case "table": {
                const row = (cells) =>
                    cells
                        .map((cell) => inline(cell.tokens).trim())
                        .filter((cell) => cell !== "")
                        .join(", ");

                out.push([row(token.header ?? []), ...(token.rows ?? []).map(row)].join("\n"));
                break;
            }

            default:
                out.push(Array.isArray(token.tokens) ? inline(token.tokens) : (token.text ?? ""));
        }
    }

    return out;
}

/**
 * PiP's Markdown as plain text to speak: code blocks become "(code)", links and images their words, formatting and HTML
 * go, entities are decoded, and the result is capped at `maxChars` (about 2,000 characters).
 */
export function speechText(markdown, maxChars = 2000) {
    const source = String(markdown ?? "")
        .replace(/\r\n?/g, "\n")
        .replace(/<\/?session-output>/g, "\n");

    if (source.trim() === "") {
        return "";
    }

    const paragraphs = blocks(new Lexer({ gfm: true }).lex(source))
        .map((paragraph) =>
            decodeEntities(paragraph)
                .split("\n")
                .map((line) => line.replace(/\s+/g, " ").trim())
                .filter((line) => line !== "")
                .join("\n"),
        )
        .filter((paragraph) => paragraph !== "");
    let plain = paragraphs.join("\n\n");

    if (plain.length > maxChars) {
        const limit = Math.max(1, maxChars - 1);
        const slice = plain.slice(0, limit);
        const cut = slice.lastIndexOf(" ");

        plain = `${(cut > limit * 0.7 ? slice.slice(0, cut) : slice).trimEnd()}…`;
    }

    return plain;
}
