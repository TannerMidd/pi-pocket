/**
 * Entry renderers for the transcript: each row kind (user message, assistant Markdown, thinking, tool call, notice,
 * error, and web link-out) has its own focused renderer.
 */
import { hyperlink, Markdown, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { spread } from "./format.ts";
import type { CallState, Row } from "./state.ts";
import { bold, cyan, dim, green, italic, magenta, markdownTheme, red, yellow } from "./theme.ts";

const CALL_LOOK: Record<CallState, [string, (text: string) => string, string]> = {
    pending: ["·", dim, ""],
    running: ["◐", yellow, "running"],
    approval: ["!", yellow, "waits for approval"],
    question: ["?", magenta, "asks you"],
    done: ["✓", green, ""],
    failed: ["✗", red, "failed"],
    stopped: ["■", dim, "stopped"],
};

/** Render a user message row. */
export function renderUserRow(
    row: Extract<Row, { kind: "user" }>,
    width: number,
    me: string,
): string[] {
    const inner = Math.max(10, width - 4);
    const who = row.from === undefined || row.from === me ? "" : dim(` ${row.from}`);
    const text = row.text.split("\n").flatMap((line) => wrapTextWithAnsi(line, inner));

    return [
        "",
        `${bold(cyan("› "))}${bold(text[0] ?? "")}${who}`,
        ...text.slice(1).map((line) => `  ${bold(line)}`),
        ...(row.extra === undefined ? [] : [dim(`  ${row.extra}`)]),
    ];
}

/** Render an assistant Markdown row, reusing a cached `Markdown` component per row key. */
export function renderAssistantRow(
    row: Extract<Row, { kind: "assistant" }>,
    width: number,
    markdownCache: Map<string, Markdown>,
): string[] {
    let markdown = markdownCache.get(row.key);

    if (markdown === undefined) {
        markdown = new Markdown(row.text, 2, 0, markdownTheme);
        markdownCache.set(row.key, markdown);
    } else {
        markdown.setText(row.text);
    }

    return ["", ...markdown.render(width)];
}

/** Render a thinking indicator row. */
export function renderThinkingRow(): string[] {
    return [dim(italic("  thinking…"))];
}

/** Render a web-app link-out line under a web-only tool call or media item. */
export function renderLinkOut(url: string, width: number): string[] {
    const label = "    ↗ open in the web app:";
    const link = hyperlink(url, url);

    // The address whole, on a line of its own when the pane is narrow.
    if (label.length + 1 + url.length <= width) {
        return [dim(`${label} ${link}`)];
    }

    return [dim(label), dim(`      ${link}`)];
}

/** Render a tool call row, plus a link-out when the terminal cannot display its output. */
export function renderCallRow(row: Extract<Row, { kind: "call" }>, width: number): string[] {
    const [mark, color, word] = CALL_LOOK[row.state] ?? CALL_LOOK.pending;
    const head = `  ${color(mark)} ${bold(row.name)} ${row.summary}`;
    const tail = word === "" ? "" : color(word);
    const lines = [spread(head, tail, width)];

    if (row.link !== undefined) {
        lines.push(...renderLinkOut(row.link, width));
    }

    return lines;
}

/** Render a quiet notice row. */
export function renderNoticeRow(row: Extract<Row, { kind: "note" }>, width: number): string[] {
    return wrapTextWithAnsi(dim(`  · ${row.text}`), width);
}

/** Render an error row. */
export function renderErrorRow(row: Extract<Row, { kind: "error" }>, width: number): string[] {
    return wrapTextWithAnsi(red(`  ✗ ${row.text}`), width);
}

/** Render any transcript row by kind. */
export function renderRow(
    row: Row,
    width: number,
    options: { me: string; markdownCache: Map<string, Markdown> },
): string[] {
    switch (row.kind) {
        case "user":
            return renderUserRow(row, width, options.me);

        case "assistant":
            return renderAssistantRow(row, width, options.markdownCache);

        case "thinking":
            return renderThinkingRow();

        case "call":
            return renderCallRow(row, width);

        case "note":
            return renderNoticeRow(row, width);

        case "error":
            return renderErrorRow(row, width);
    }
}
