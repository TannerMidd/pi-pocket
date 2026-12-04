/**
 * Plain-text terminal sanitization and URL validation boundary for pocket-tui (finding 1).
 * Every untrusted string from the server, tool outputs, filenames, or error messages must pass through these helpers
 * BEFORE styling, Markdown parsing, wrapping, highlighting, flashing, or terminal output.
 */
import { hyperlink } from "@earendil-works/pi-tui";

// Escape sequences (7-bit ESC and 8-bit C1), including unterminated sequences at end of string:
// 1. OSC: ESC ] ... (BEL | ST | EOF) or 0x9D ... (BEL | 0x9C | ST | EOF)
// 2. DCS / SOS / PM / APC: ESC [P X ^ _] ... (ST | EOF) or 0x90/0x98/0x9E/0x9F ... (0x9C | ST | EOF)
// 3. CSI: (ESC [ | 0x9B) params intermediates optional-final (handles unterminated CSI too)
// 4. Other 2+ byte ESC sequences (ESC intermediates final) or lone trailing ESC
const ESC_SEQUENCES =
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x9d[^\x07\x9c\x1b]*(?:\x07|\x9c|\x1b\\|$)|\x1b[PX^_][\s\S]*?(?:\x1b\\|$)|[\x90\x98\x9e\x9f][\s\S]*?(?:\x9c|\x1b\\|$)|(?:\x1b\[|\x9b)[0-9:;<=>?]*[ -/]*[@-~]?|\x1b[ -/]*[@-~]?/g;

// Remaining C0 (excluding \n when multiline), DEL, and C1 control bytes, plus BiDi overrides.
const MULTILINE_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const SINGLELINE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const ANY_CONTROL_OR_SPACE = /[\u0000-\u0020\u007f-\u009f]/;

/**
 * Strip all terminal escape sequences (CSI, OSC, DCS, APC, C1, and unterminated sequences) and control characters
 * from untrusted text. When `multiline` is true, `\r\n` and lone `\r` normalize to `\n` and `\t` expands to spaces.
 */
export function sanitizeTerminalText(text: string, options: { multiline?: boolean } = {}): string {
    if (text === "") {
        return "";
    }

    const stripped = text.toWellFormed().replace(ESC_SEQUENCES, "");

    if (options.multiline === true) {
        return stripped
            .replace(/\r\n?/g, "\n")
            .replace(/\t/g, "    ")
            .replace(MULTILINE_CONTROL, "");
    }

    return stripped.replace(/[\r\n\t]+/g, " ").replace(SINGLELINE_CONTROL, "");
}

/** Sanitize an untrusted string intended for single-line display (titles, names, headers, flashes, errors). */
export function sanitizeLine(text: string): string {
    return sanitizeTerminalText(text, { multiline: false });
}

/** Sanitize an untrusted string intended for multi-line display (messages, Markdown, tool output, thinking). */
export function sanitizeMultiline(text: string): string {
    return sanitizeTerminalText(text, { multiline: true });
}

/**
 * Validate that `raw` is an absolute `http:` or `https:` URL with no control characters or whitespace.
 * Returns the normalized href when valid, or `undefined` when unsafe/invalid.
 */
export function validateHttpUrl(raw: string): string | undefined {
    const trimmed = raw.trim();

    if (trimmed === "" || ANY_CONTROL_OR_SPACE.test(trimmed)) {
        return undefined;
    }

    let parsed: URL;

    try {
        parsed = new URL(trimmed);
    } catch {
        return undefined;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return undefined;
    }

    if (parsed.hostname === "" || ANY_CONTROL_OR_SPACE.test(parsed.href)) {
        return undefined;
    }

    return parsed.href;
}

/** Emit an OSC 8 hyperlink ONLY when `url` is a validated absolute `http:`/`https:` URL; otherwise return plain text. */
export function safeHyperlink(label: string, url: string): string {
    const valid = validateHttpUrl(url);

    return valid === undefined ? label : hyperlink(label, valid);
}

const OSC8_PAIR =
    /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)([\s\S]*?)\x1b\]8;;(?:\x07|\x1b\\)/g;

/**
 * Scrub any OSC 8 hyperlink in rendered output (such as Markdown links) whose destination is not an absolute
 * `http:` or `https:` URL, keeping only the visible label text.
 */
export function filterOsc8Links(line: string): string {
    if (!line.includes("\x1b]8;")) {
        return line;
    }

    return line.replace(OSC8_PAIR, (match, target: string, label: string) => {
        const valid = validateHttpUrl(target);

        return valid === undefined ? label : match;
    });
}
