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
import { renderMarkdownTable } from "./markdown-tables.ts";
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

/**
 * Render inline Markdown tokens into styled ANSI text (never emits raw unvalidated OSC links or nested OSC 8
 * anchors — findings 1 & 59).
 */
function renderInline(tokens: readonly Token[] | undefined, t: TuiTheme, inLink = false): string {
    if (tokens === undefined || tokens.length === 0) {
        return "";
    }

    let out = "";

    for (const token of tokens) {
        switch (token.type) {
            case "text": {
                const tok = token as Tokens.Text;

                if (tok.tokens !== undefined && tok.tokens.length > 0) {
                    out += renderInline(tok.tokens, t, inLink);
                } else {
                    out += inLink ? sanitizeLine(tok.text) : linkifyUrls(tok.text);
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

                out += t.bold(renderInline(tok.tokens, t, inLink));
                break;
            }

            case "em": {
                const tok = token as Tokens.Em;

                out += t.italic(renderInline(tok.tokens, t, inLink));
                break;
            }

            case "del": {
                const tok = token as Tokens.Del;

                out += t.strikethrough(renderInline(tok.tokens, t, inLink));
                break;
            }

            case "codespan": {
                const tok = token as Tokens.Codespan;

                out += t.cyan(sanitizeLine(tok.text));
                break;
            }

            case "link": {
                const tok = token as Tokens.Link;
                const label =
                    renderInline(tok.tokens, t, true) || sanitizeLine(tok.text || tok.href);

                if (inLink) {
                    out += label;
                } else {
                    const linked = safeHyperlink(label, tok.href);

                    out += t.underline(t.accent(linked));
                }

                break;
            }

            case "image": {
                const tok = token as Tokens.Image;
                const alt = sanitizeLine(tok.text || "image");
                const linked = inLink ? alt : safeHyperlink(alt, tok.href);

                out += t.muted(`[image: ${linked}]`);
                break;
            }

            case "checkbox":
                // Handled at list-item level so loose-list paragraph tokens never echo raw checkbox tokens.
                break;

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
    const codeWidth = Math.max(4, width - railWidth);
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
    const inner = Math.max(4, width - indentWidth);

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
                const remainingAfterRail = width - visibleWidth(quotePrefix);

                // Finding 60: stop adding nested quote rails once inner cell budget drops below 10 columns
                // so deeply nested blockquotes around CJK/emoji prose never exceed the terminal width.
                if (remainingAfterRail < 10) {
                    const flatLines = renderBlocks(tok.tokens, width, indent, t, listDepth);

                    for (let j = 0; j < flatLines.length; j++) {
                        out.push(flatLines[j]!);
                    }

                    break;
                }

                const innerLines = renderBlocks(tok.tokens, remainingAfterRail, "", t, listDepth);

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
                    const taskBoxRaw =
                        item.task === true ? (item.checked === true ? "[x] " : "[ ] ") : "";
                    const taskBoxStyled =
                        item.task === true
                            ? item.checked === true
                                ? `${t.success("[x]")} `
                                : `${t.muted("[ ]")} `
                            : "";
                    const effectiveIndent = width - indentWidth < 14 ? "" : indent;
                    const firstPrefix = `${effectiveIndent}${t.accent(markerText)} ${taskBoxStyled}`;
                    const contPadWidth = markerText.length + 1 + taskBoxRaw.length;
                    const contPrefix =
                        width - visibleWidth(effectiveIndent) - contPadWidth < 10
                            ? `${effectiveIndent}  `
                            : `${effectiveIndent}${" ".repeat(contPadWidth)}`;
                    const itemTokens = item.tokens ?? [];

                    // Render inline lead tokens on the bullet line, and nested blocks indented below.
                    let emittedFirst = false;

                    for (let k = 0; k < itemTokens.length; k++) {
                        const child = itemTokens[k]!;

                        // Finding 58: consume marked's leading checkbox token explicitly without marking the first line emitted.
                        if (child.type === "checkbox") {
                            continue;
                        }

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

                            if (nested.length > 0) {
                                emittedFirst = true;
                            }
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
                const tableLines = renderMarkdownTable(tok, width, indent, t, renderInline);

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
