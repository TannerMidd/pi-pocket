/**
 * Modern terminal Markdown renderer for pocket-tui (Part B):
 * - Headings rendered with per-level weight & color, with no raw `#` markers.
 * - Fenced code blocks rendered without raw ```` ``` ```` fences: compact language label, subtle left rule,
 *   syntax highlighting, and indentation-preserving wrapping for narrow (44-col) panes.
 * - Responsive tables: crisp Unicode box tables when width allows, automatically switching to stacked
 *   `column: value` row blocks when columns would be crushed (e.g. 5-column tables at 44 cols).
 * - Preserves Finding 1 security guarantees: sanitizes untrusted text and validates all OSC 8 HTTP(S) links.
 */
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { marked, type Token, type Tokens } from "marked";
import { linkifyUrls, truncate, wrapIndented } from "./format.ts";
import { filterOsc8Links, safeHyperlink, sanitizeLine, sanitizeMultiline } from "./sanitize.ts";
import { theme, type TuiTheme } from "./theme.ts";

const ANSI_RE = /^\x1b\[[0-9;?]*[ -/]*[@-~]/;

/**
 * Strip `count` visible leading space characters from an ANSI-styled line while preserving any SGR sequences that
 * appear before or within the stripped prefix (so syntax highlight colors stay active on wrapped text).
 */
function stripLeadingVisibleSpaces(styled: string, count: number): string {
    if (count <= 0) {
        return styled;
    }

    let keptAnsi = "";
    let i = 0;
    let stripped = 0;

    while (i < styled.length && stripped < count) {
        if (styled[i] === "\x1b") {
            const match = ANSI_RE.exec(styled.slice(i));

            if (match !== null) {
                keptAnsi += match[0];
                i += match[0].length;
                continue;
            }
        }

        if (styled[i] === " ") {
            stripped++;
            i++;
            continue;
        }

        if (styled[i] === "\t") {
            stripped += 4;
            i++;
            continue;
        }

        break;
    }

    return keptAnsi + styled.slice(i);
}

/**
 * Wrap one highlighted code line to fit inside `codeWidth` while preserving its leading indentation on wrapped
 * continuation lines (Part B).
 */
export function wrapCodeLine(
    rawLine: string,
    highlightedLine: string,
    codeWidth: number,
    t: TuiTheme = theme,
): string[] {
    const safeWidth = Math.max(10, codeWidth);
    const expandedRaw = rawLine.replace(/\t/g, "    ");
    const expandedStyled = highlightedLine.replace(/\t/g, "    ");

    if (visibleWidth(expandedStyled) <= safeWidth) {
        return [expandedStyled];
    }

    const leadingMatch = /^ +/.exec(expandedRaw);
    const rawIndent = leadingMatch === null ? 0 : leadingMatch[0].length;
    const clampedIndent = Math.min(rawIndent, Math.max(0, Math.floor(safeWidth * 0.35)));
    const indentPad = " ".repeat(clampedIndent);
    const contMarker = t.faint("↪ ");
    const body = stripLeadingVisibleSpaces(expandedStyled, rawIndent);
    const firstBudget = Math.max(8, safeWidth - clampedIndent);
    const contBudget = Math.max(8, safeWidth - clampedIndent - 2);

    // Wrap body at continuation budget when it spans multiple lines so every line stays <= safeWidth.
    const tentative = wrapTextWithAnsi(body, firstBudget);

    if (tentative.length <= 1) {
        return [`${indentPad}${tentative[0] ?? ""}`];
    }

    const wrapped = wrapTextWithAnsi(body, contBudget);
    const out: string[] = [];

    for (let i = 0; i < wrapped.length; i++) {
        out.push(
            i === 0 ? `${indentPad}${wrapped[i]!}` : `${indentPad}${contMarker}${wrapped[i]!}`,
        );
    }

    return out;
}

/** Render inline Markdown tokens into styled ANSI text (never emits raw unvalidated OSC links). */
function renderInline(tokens: readonly Token[] | undefined, t: TuiTheme): string {
    if (tokens === undefined || tokens.length === 0) {
        return "";
    }

    let out = "";

    for (const token of tokens) {
        switch (token.type) {
            case "text": {
                const tok = token as Tokens.Text;

                if (tok.tokens !== undefined && tok.tokens.length > 0) {
                    out += renderInline(tok.tokens, t);
                } else {
                    out += linkifyUrls(tok.text);
                }

                break;
            }

            case "escape": {
                const tok = token as Tokens.Escape;

                out += sanitizeLine(tok.text);
                break;
            }

            case "strong": {
                const tok = token as Tokens.Strong;

                out += t.bold(renderInline(tok.tokens, t));
                break;
            }

            case "em": {
                const tok = token as Tokens.Em;

                out += t.italic(renderInline(tok.tokens, t));
                break;
            }

            case "del": {
                const tok = token as Tokens.Del;

                out += t.strikethrough(renderInline(tok.tokens, t));
                break;
            }

            case "codespan": {
                const tok = token as Tokens.Codespan;

                out += t.cyan(sanitizeLine(tok.text));
                break;
            }

            case "link": {
                const tok = token as Tokens.Link;
                const label = renderInline(tok.tokens, t) || sanitizeLine(tok.text || tok.href);
                const linked = safeHyperlink(label, tok.href);

                out += t.underline(t.accent(linked));
                break;
            }

            case "image": {
                const tok = token as Tokens.Image;
                const alt = sanitizeLine(tok.text || "image");
                const linked = safeHyperlink(alt, tok.href);

                out += t.muted(`[image: ${linked}]`);
                break;
            }

            case "br":
                out += "\n";
                break;

            case "html": {
                const tok = token as Tokens.HTML;

                out += sanitizeLine(tok.text);
                break;
            }

            default:
                if ("text" in token && typeof token.text === "string") {
                    out += sanitizeLine(token.text);
                }

                break;
        }
    }

    return out;
}

/** Style a heading by level (1..6) without raw `#` prefixes. */
function styleHeading(depth: number, text: string, t: TuiTheme): string {
    switch (depth) {
        case 1:
            return t.bold(t.underline(t.accent(text)));

        case 2:
            return t.bold(t.cyan(text));

        case 3:
            return t.bold(t.magenta(text));

        default:
            return t.bold(t.muted(text));
    }
}

/** Render a fenced or indented code block without raw ```` ``` ```` lines. */
function renderCodeBlock(
    rawCode: string,
    lang: string | undefined,
    width: number,
    indent: string,
    t: TuiTheme,
): string[] {
    const cleanCode = sanitizeMultiline(rawCode).replace(/\n$/, "");
    const cleanLang = lang === undefined ? "" : sanitizeLine(lang.trim());
    const rail = `${indent}${t.faint("│")} `;
    const railWidth = visibleWidth(rail);
    const codeWidth = Math.max(10, width - railWidth);
    const lines: string[] = [];

    if (cleanLang !== "") {
        lines.push(truncate(`${indent}${t.accent("▎")} ${t.muted(cleanLang)}`, width));
    }

    const rawLines = cleanCode === "" ? [""] : cleanCode.split("\n");
    const highlighted = t.markdown.highlightCode
        ? t.markdown.highlightCode(cleanCode, cleanLang || undefined)
        : rawLines;

    for (let i = 0; i < rawLines.length; i++) {
        const rawLine = rawLines[i]!;
        // `cleanCode` was already sanitized before highlighting, so `highlighted[i]` carries only trusted SGR colors.
        const styledLine = highlighted[i] ?? rawLine;
        const wrapped = wrapCodeLine(rawLine, styledLine, codeWidth, t);

        for (let j = 0; j < wrapped.length; j++) {
            lines.push(`${rail}${wrapped[j]!}`);
        }
    }

    return lines;
}

function alignCell(
    text: string,
    colWidth: number,
    align: "center" | "left" | "right" | null,
): string {
    const shown = truncate(text, colWidth);
    const pad = Math.max(0, colWidth - visibleWidth(shown));

    if (align === "right") {
        return `${" ".repeat(pad)}${shown}`;
    }

    if (align === "center") {
        const left = Math.floor(pad / 2);

        return `${" ".repeat(left)}${shown}${" ".repeat(pad - left)}`;
    }

    return `${shown}${" ".repeat(pad)}`;
}

/**
 * Render a Markdown table: uses a crisp Unicode box table when columns fit cleanly, or switches to a stacked
 * `column: value` card layout when narrow panes (e.g. 44 cols) would otherwise crush the table.
 */
function renderTable(token: Tokens.Table, width: number, indent: string, t: TuiTheme): string[] {
    const inner = Math.max(12, width - visibleWidth(indent));
    const numCols = token.header.length;

    if (numCols === 0) {
        return [];
    }

    const headers = token.header.map((cell) => renderInline(cell.tokens, t));
    const rows = token.rows.map((row) => row.map((cell) => renderInline(cell.tokens, t)));

    const naturalWidths = headers.map((h, c) => {
        let maxW = visibleWidth(h);

        for (let r = 0; r < rows.length; r++) {
            maxW = Math.max(maxW, visibleWidth(rows[r]?.[c] ?? ""));
        }

        return Math.max(1, maxW);
    });
    const minWidths = naturalWidths.map((w) => Math.min(w, Math.max(6, Math.min(w, 10))));
    const chrome = 3 * numCols + 1;
    const naturalTotal = naturalWidths.reduce((sum, w) => sum + w, 0) + chrome;
    const minTotal = minWidths.reduce((sum, w) => sum + w, 0) + chrome;

    // Stacked vertical block layout when a table does not fit comfortably (e.g. 5 columns at 44 cols).
    if (minTotal > inner) {
        const lines: string[] = [];
        const cardRule = `${indent}${t.accent("▎")} `;
        const bodyRule = `${indent}${t.faint("│")} `;
        const contPad = `${indent}${t.faint("│")}   `;

        for (let r = 0; r < rows.length; r++) {
            if (r > 0) {
                lines.push("");
            }

            const row = rows[r]!;
            const lead = row[0] ?? "";

            for (const line of wrapIndented(
                t.bold(lead),
                cardRule,
                `${indent}${t.faint("│")} `,
                width,
            )) {
                lines.push(line);
            }

            for (let c = 1; c < numCols; c++) {
                const colName = headers[c] ?? `Col ${c + 1}`;
                const val = row[c] ?? "";
                const entry = `${t.muted(`${colName}:`)} ${val}`;

                for (const line of wrapIndented(entry, bodyRule, contPad, width)) {
                    lines.push(line);
                }
            }
        }

        return lines;
    }

    // Box table layout: allocate natural widths or shrink proportionally above minWidths.
    const colWidths = [...naturalWidths];

    if (naturalTotal > inner) {
        let excess = naturalTotal - inner;

        while (excess > 0) {
            let widest = -1;
            let bestSlack = 0;

            for (let c = 0; c < numCols; c++) {
                const slack = colWidths[c]! - minWidths[c]!;

                if (slack > bestSlack) {
                    bestSlack = slack;
                    widest = c;
                }
            }

            if (widest === -1) {
                break;
            }

            colWidths[widest] = colWidths[widest]! - 1;
            excess--;
        }
    }

    const border = t.faint;
    const hRule = (left: string, mid: string, right: string) =>
        `${indent}${border(left + colWidths.map((w) => "─".repeat(w + 2)).join(mid) + right)}`;

    const renderDataRow = (cells: readonly string[], isHeader: boolean): string[] => {
        const wrappedCols = colWidths.map((w, c) => {
            const raw = cells[c] ?? "";
            const wrapped = wrapTextWithAnsi(isHeader ? t.bold(raw) : raw, w);

            return wrapped.length === 0 ? [""] : wrapped;
        });
        const rowHeight = wrappedCols.reduce((m, col) => Math.max(m, col.length), 1);
        const rowLines: string[] = [];

        for (let lineIdx = 0; lineIdx < rowHeight; lineIdx++) {
            const parts = colWidths.map((w, c) =>
                alignCell(wrappedCols[c]![lineIdx] ?? "", w, token.align[c] ?? null),
            );

            rowLines.push(
                `${indent}${border("│")} ${parts.join(` ${border("│")} `)} ${border("│")}`,
            );
        }

        return rowLines;
    };

    const out: string[] = [hRule("┌", "┬", "┐")];

    for (const line of renderDataRow(headers, true)) {
        out.push(line);
    }

    out.push(hRule("├", "┼", "┤"));

    for (let r = 0; r < rows.length; r++) {
        for (const line of renderDataRow(rows[r]!, false)) {
            out.push(line);
        }
    }

    out.push(hRule("└", "┴", "┘"));

    return out;
}

/** Render a block token array into width-fitted ANSI lines. */
function renderBlocks(
    tokens: readonly Token[],
    width: number,
    indent: string,
    t: TuiTheme,
    listDepth = 0,
): string[] {
    const out: string[] = [];
    const indentWidth = visibleWidth(indent);
    const inner = Math.max(10, width - indentWidth);

    const pushGap = () => {
        if (out.length > 0 && out[out.length - 1] !== "") {
            out.push("");
        }
    };

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]!;

        switch (token.type) {
            case "space":
                break;

            case "heading": {
                const tok = token as Tokens.Heading;

                pushGap();
                const inline = renderInline(tok.tokens, t);
                const wrapped = wrapTextWithAnsi(inline, inner);

                for (let j = 0; j < wrapped.length; j++) {
                    out.push(`${indent}${styleHeading(tok.depth, wrapped[j]!, t)}`);
                }

                break;
            }

            case "paragraph": {
                const tok = token as Tokens.Paragraph;

                pushGap();
                const inline = renderInline(tok.tokens, t);

                for (const seg of inline.split("\n")) {
                    const wrapped = wrapTextWithAnsi(seg, inner);

                    for (let j = 0; j < wrapped.length; j++) {
                        out.push(`${indent}${wrapped[j]!}`);
                    }
                }

                break;
            }

            case "text": {
                const tok = token as Tokens.Text;
                const inline =
                    tok.tokens !== undefined ? renderInline(tok.tokens, t) : linkifyUrls(tok.text);

                for (const seg of inline.split("\n")) {
                    const wrapped = wrapTextWithAnsi(seg, inner);

                    for (let j = 0; j < wrapped.length; j++) {
                        out.push(`${indent}${wrapped[j]!}`);
                    }
                }

                break;
            }

            case "code": {
                const tok = token as Tokens.Code;

                pushGap();
                const codeLines = renderCodeBlock(tok.text, tok.lang, width, indent, t);

                for (let j = 0; j < codeLines.length; j++) {
                    out.push(codeLines[j]!);
                }

                break;
            }

            case "blockquote": {
                const tok = token as Tokens.Blockquote;

                pushGap();
                const quotePrefix = `${indent}${t.faint("│")} `;
                const quoteWidth = Math.max(10, width - visibleWidth(quotePrefix));
                const innerLines = renderBlocks(tok.tokens, quoteWidth, "", t, listDepth);

                for (let j = 0; j < innerLines.length; j++) {
                    const line = innerLines[j]!;

                    out.push(
                        line === ""
                            ? `${indent}${t.faint("│")}`
                            : `${quotePrefix}${t.italic(t.muted(line))}`,
                    );
                }

                break;
            }

            case "list": {
                const tok = token as Tokens.List;

                if (listDepth === 0) {
                    pushGap();
                }

                const startNum = typeof tok.start === "number" ? tok.start : 1;
                const bulletGlyph = listDepth === 0 ? "•" : listDepth === 1 ? "◦" : "▪";

                for (let idx = 0; idx < tok.items.length; idx++) {
                    const item = tok.items[idx]!;
                    const markerText = tok.ordered ? `${startNum + idx}.` : bulletGlyph;
                    const taskBox =
                        item.task === true ? (item.checked === true ? "[x] " : "[ ] ") : "";
                    const firstPrefix = `${indent}${t.accent(markerText)} ${taskBox}`;
                    const contPrefix = `${indent}${" ".repeat(markerText.length + 1 + taskBox.length)}`;
                    const itemTokens = item.tokens ?? [];

                    // Render inline lead tokens on the bullet line, and nested blocks indented below.
                    let emittedFirst = false;

                    for (let k = 0; k < itemTokens.length; k++) {
                        const child = itemTokens[k]!;

                        if (child.type === "text" || child.type === "paragraph") {
                            const inline =
                                "tokens" in child && Array.isArray(child.tokens)
                                    ? renderInline(child.tokens, t)
                                    : linkifyUrls(child.text);
                            const wrapped = wrapIndented(
                                inline,
                                emittedFirst ? contPrefix : firstPrefix,
                                contPrefix,
                                width,
                            );

                            for (let j = 0; j < wrapped.length; j++) {
                                out.push(wrapped[j]!);
                            }

                            emittedFirst = true;
                        } else if (child.type === "list") {
                            const nested = renderBlocks(
                                [child],
                                width,
                                contPrefix,
                                t,
                                listDepth + 1,
                            );

                            for (let j = 0; j < nested.length; j++) {
                                out.push(nested[j]!);
                            }
                        } else {
                            const nested = renderBlocks(
                                [child],
                                width,
                                contPrefix,
                                t,
                                listDepth + 1,
                            );

                            for (let j = 0; j < nested.length; j++) {
                                out.push(nested[j]!);
                            }

                            emittedFirst = true;
                        }
                    }

                    if (!emittedFirst) {
                        out.push(firstPrefix.trimEnd());
                    }
                }

                break;
            }

            case "table": {
                const tok = token as Tokens.Table;

                pushGap();
                const tableLines = renderTable(tok, width, indent, t);

                for (let j = 0; j < tableLines.length; j++) {
                    out.push(tableLines[j]!);
                }

                break;
            }

            case "hr":
                pushGap();
                out.push(`${indent}${t.faint("─".repeat(Math.min(inner, 48)))}`);
                break;

            case "html": {
                const tok = token as Tokens.HTML;
                const clean = sanitizeMultiline(tok.text).trim();

                if (clean !== "") {
                    pushGap();

                    for (const line of clean.split("\n")) {
                        for (const w of wrapTextWithAnsi(t.muted(line), inner)) {
                            out.push(`${indent}${w}`);
                        }
                    }
                }

                break;
            }

            default:
                break;
        }
    }

    return out;
}

/**
 * Render Markdown text for a terminal of `width` columns with 2-space left margin.
 * Safe for untrusted server content: sanitizes input and filters all OSC 8 hyperlinks.
 */
export function renderMarkdown(
    text: string,
    width: number,
    activeTheme: TuiTheme = theme,
    marginLeft = 2,
): string[] {
    const clean = sanitizeMultiline(text);

    if (clean.trim() === "") {
        return [];
    }

    const tokens = marked.lexer(clean, { gfm: true, breaks: false });
    const indent = " ".repeat(Math.max(0, marginLeft));
    const lines = renderBlocks(tokens, Math.max(12, width), indent, activeTheme, 0);

    return lines.map(filterOsc8Links);
}
