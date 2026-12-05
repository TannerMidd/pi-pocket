/**
 * Short, human-readable one-line descriptions for tool steps inside open activity groups and live current-step rows.
 * Reuses `web/calls.js` (`describeCall`) and `web/turns.js` (`shortError`) alongside focused shell/path shortening.
 */
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { shortenPathTail, truncate } from "./format.ts";
import { sanitizeLine, sanitizeMultiline } from "./sanitize.ts";
import { describeCall, shortError } from "./turns.ts";

export const DEFAULT_STEP_MAX_COLS = 60;

/** Truncate sanitized single-line text to `maxCols` visible columns, cutting at a word boundary when possible. */
export function cutAtWord(text: string, maxCols = DEFAULT_STEP_MAX_COLS): string {
    const clean = sanitizeLine(text).replace(/\s+/g, " ").trim();

    if (clean === "" || visibleWidth(clean) <= maxCols) {
        return clean;
    }

    if (maxCols <= 3) {
        return stripTerminalSequences(truncate(clean, maxCols));
    }

    // Walk space-separated words so we break cleanly between words when one fits reasonably well.
    const words = clean.split(" ");
    let out = "";

    for (const word of words) {
        const candidate = out === "" ? word : `${out} ${word}`;

        if (visibleWidth(candidate) + 1 <= maxCols) {
            out = candidate;
        } else {
            break;
        }
    }

    if (out !== "" && visibleWidth(out) >= Math.min(12, Math.floor(maxCols * 0.4))) {
        return `${out}…`;
    }

    return stripTerminalSequences(truncate(clean, maxCols));
}

/**
 * Strip here-documents (`<<'EOF' ...`, `<<-EOF ...`) from a shell command, including single-line/clipped fragments.
 */
function stripHereDocs(raw: string): string {
    const lines = raw.replace(/\r\n?/g, "\n").split("\n");
    const kept: string[] = [];
    let endMarker: string | undefined;

    for (const line of lines) {
        if (endMarker !== undefined) {
            if (line.trim() === endMarker) {
                endMarker = undefined;
            }

            continue;
        }

        const match = /<<-?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][\w.-]*))/.exec(line);

        if (match !== null) {
            const before = line.slice(0, match.index).trimEnd();

            if (before !== "") {
                kept.push(before);
            }

            endMarker = match[1] ?? match[2] ?? match[3];
            continue;
        }

        kept.push(line);
    }

    return kept.join("\n");
}

/** Split a shell string on `;`, `&&`, `||`, or newlines outside quotes and escapes. */
function splitShellStatements(src: string): string[] {
    const parts: string[] = [];
    let cur = "";
    let quote: "'" | '"' | null = null;
    let escaped = false;

    const push = () => {
        const trimmed = cur.trim();

        if (trimmed !== "") {
            parts.push(trimmed);
        }

        cur = "";
    };

    for (let i = 0; i < src.length; i++) {
        const ch = src[i]!;

        if (escaped) {
            cur += ch;
            escaped = false;
            continue;
        }

        if (ch === "\\" && quote !== "'") {
            cur += ch;
            escaped = true;
            continue;
        }

        if (quote !== null) {
            cur += ch;

            if (ch === quote) {
                quote = null;
            }

            continue;
        }

        if (ch === "'" || ch === '"') {
            quote = ch;
            cur += ch;
            continue;
        }

        if (ch === "\n" || ch === ";") {
            push();
            continue;
        }

        if ((ch === "&" && src[i + 1] === "&") || (ch === "|" && src[i + 1] === "|")) {
            push();
            i++;
            continue;
        }

        cur += ch;
    }

    push();

    return parts;
}

/** Keep only the part of a single shell statement before any unquoted pipe `|`. */
function beforePipe(stmt: string): string {
    let quote: "'" | '"' | null = null;
    let escaped = false;

    for (let i = 0; i < stmt.length; i++) {
        const ch = stmt[i]!;

        if (escaped) {
            escaped = false;
            continue;
        }

        if (ch === "\\" && quote !== "'") {
            escaped = true;
            continue;
        }

        if (quote !== null) {
            if (ch === quote) {
                quote = null;
            }

            continue;
        }

        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }

        if (ch === "|" && stmt[i - 1] !== ">" && stmt[i + 1] !== "|") {
            return stmt.slice(0, i).trim();
        }
    }

    return stmt.trim();
}

/** Strip shell redirections (`2>&1`, `>/dev/null`, `> file`, `< file`) outside quotes. */
function stripRedirections(stmt: string): string {
    // Tokenize respecting single/double quotes so redirections inside quoted strings stay untouched.
    const tokens: string[] = [];
    let cur = "";
    let quote: "'" | '"' | null = null;
    let escaped = false;

    const flush = () => {
        if (cur !== "") {
            tokens.push(cur);
            cur = "";
        }
    };

    for (let i = 0; i < stmt.length; i++) {
        const ch = stmt[i]!;

        if (escaped) {
            cur += ch;
            escaped = false;
            continue;
        }

        if (ch === "\\" && quote !== "'") {
            cur += ch;
            escaped = true;
            continue;
        }

        if (quote !== null) {
            cur += ch;

            if (ch === quote) {
                quote = null;
            }

            continue;
        }

        if (ch === "'" || ch === '"') {
            quote = ch;
            cur += ch;
            continue;
        }

        if (/\s/.test(ch)) {
            flush();
            continue;
        }

        cur += ch;
    }

    flush();

    const kept: string[] = [];
    let droppedTarget: string | undefined;

    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i]!;

        // fd-to-fd or attached redirections: 2>&1, 1>&2, >&2, 2>/dev/null, >/dev/null, &>/dev/null, </dev/null
        if (/^(?:\d*|&)>[>&]?(?:\S+)?$/.test(tok) || /^(?:\d*)<(?:\S+)?$/.test(tok)) {
            const bareOp = /^(?:\d*|&)>[>&]?$|^(?:\d*)<$/.test(tok);

            if (bareOp && i + 1 < tokens.length) {
                const target = tokens[++i]!;

                if (
                    droppedTarget === undefined &&
                    !tok.startsWith("2") &&
                    target !== "/dev/null" &&
                    !target.startsWith("&")
                ) {
                    droppedTarget = target;
                }
            }

            continue;
        }

        kept.push(tok);
    }

    // For commands like `cat > scene.sh <<'EOF'`, keep the file name as the main argument so it doesn't shrink to bare `cat`.
    if (
        kept.length === 1 &&
        (kept[0] === "cat" || kept[0] === "tee") &&
        droppedTarget !== undefined
    ) {
        kept.push(droppedTarget);
    }

    return kept.join(" ");
}

/** True for boilerplate setup statements (`cd ...`, `export ...`, `set -...`, comments) skipped before the main command. */
function isBoilerplateStatement(stmt: string): boolean {
    return (
        stmt.startsWith("#") ||
        /^cd(?:\s|$)/.test(stmt) ||
        /^export(?:\s|$)/.test(stmt) ||
        /^set\s+-[a-zA-Z]/.test(stmt) ||
        /^[A-Za-z_]\w*=\S*(?:\s+[A-Za-z_]\w*=\S*)*$/.test(stmt)
    );
}

/** Strip leading inline `FOO=bar` env assignments when followed by an actual command. */
function stripLeadingEnv(stmt: string): string {
    const rest = stmt.replace(/^(?:[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/, "").trim();

    return rest === "" ? stmt : rest;
}

/**
 * Shorten a raw `bash` command to its first real command and main argument:
 * drops `cd /tmp;` / `export ...;` prefixes, pipes, redirections (`2>&1`, `| head -30`), and here-documents;
 * cuts at a word boundary to at most `maxCols` columns.
 */
export function shortenBashCommand(raw: string, maxCols = DEFAULT_STEP_MAX_COLS): string {
    const clean = sanitizeMultiline(raw).trim();

    if (clean === "") {
        return "";
    }

    const noHeredoc = stripHereDocs(clean);
    const statements = splitShellStatements(noHeredoc);

    if (statements.length === 0) {
        return cutAtWord(clean, maxCols);
    }

    const chosen = statements.find((stmt) => !isBoilerplateStatement(stmt)) ?? statements.at(-1)!;
    const primary = stripLeadingEnv(stripRedirections(beforePipe(chosen)));

    return cutAtWord(primary === "" ? chosen : primary, maxCols);
}

/**
 * Short, calm one-line description for a tool call step (at most `maxCols` visible columns, cut at a word).
 * Reuses `web/calls.js` (`describeCall`) where applicable.
 */
export function describeToolStep(
    name: string,
    args: Record<string, unknown>,
    maxCols = DEFAULT_STEP_MAX_COLS,
): string {
    switch (name) {
        case "bash": {
            const cmd =
                typeof args.command === "string"
                    ? args.command
                    : typeof args.cmd === "string"
                      ? args.cmd
                      : "";

            return shortenBashCommand(cmd, maxCols);
        }

        case "read":
        case "edit":
        case "write":

        case "ls": {
            const rawPath =
                typeof args.path === "string"
                    ? args.path
                    : typeof args.file === "string"
                      ? args.file
                      : "";

            if (rawPath.trim() === "") {
                return "";
            }

            return shortenPathTail(sanitizeLine(rawPath.trim()), maxCols);
        }

        case "grep":

        case "find": {
            const pattern = typeof args.pattern === "string" ? sanitizeLine(args.pattern) : "";
            const rawPath = typeof args.path === "string" ? sanitizeLine(args.path) : "";
            const pathPart =
                rawPath === ""
                    ? ""
                    : shortenPathTail(rawPath, Math.max(16, Math.floor(maxCols / 2)));

            return cutAtWord([pattern, pathPart].filter(Boolean).join("  "), maxCols);
        }

        case "browser": {
            const described = describeCall({ name, args });
            const action = typeof args.action === "string" ? sanitizeLine(args.action) : "";
            const subject = sanitizeLine(described.subject);
            const combined = [action, subject].filter(Boolean).join(" ");

            return cutAtWord(combined, maxCols);
        }

        default: {
            const described = describeCall({ name, args });
            const subject = sanitizeLine(described.subject);

            if (subject !== "") {
                return cutAtWord(subject, maxCols);
            }

            if (name === "ui") {
                return "a card";
            }

            return "";
        }
    }
}

/** Short failure reason for a failed tool call, reusing `web/turns.js` (`shortError`). */
export function shortCallFailure(resultText: string | undefined): string {
    if (resultText === undefined || resultText.trim() === "") {
        return "failed";
    }

    return sanitizeLine(shortError(resultText));
}
