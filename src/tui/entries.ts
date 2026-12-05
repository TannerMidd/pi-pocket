/**
 * Entry renderers for the transcript: user messages (delegated to `user-band.ts`), full Markdown assistant
 * responses, foldable activity groups and open steps, quiet timestamps, notices, and errors.
 */
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
    pushCappedRailLines,
    renderActivityRow,
    renderCallStepRow,
    renderThinkingStepRow,
    withSelection,
} from "./activity-render.ts";
import { formatTime, linkifyUrls, spread, wrapIndented } from "./format.ts";
import { renderMarkdown } from "./markdown.ts";
import type { Row } from "./row-helpers.ts";
import { sanitizeMultiline } from "./sanitize.ts";
import { theme, type TuiTheme } from "./theme.ts";
import { renderUserRow } from "./user-band.ts";

export { renderActivityRow, renderUserRow };

export interface StreamingMarkdownCache {
    prefixText: string;
    width: number;
    lines: string[];
}

export interface EntryRenderOptions {
    me: string;
    multiplayer: boolean;
    streamingMarkdownCache?: Map<string, StreamingMarkdownCache>;
    selected: boolean;
    expanded: boolean;
    tick: number;
    /** Whether to emit one blank spacer line above this row (computed from the preceding row). */
    leadingBlank?: boolean;
    /** Legacy alias for `leadingBlank: false`. */
    tightTop?: boolean;
    activeTheme?: TuiTheme;
}

/**
 * Single spacing rhythm rule for the transcript:
 * - One blank line above and below every user band and every assistant prose block.
 * - No blank line between an open group header and its steps, or between adjacent steps.
 * - Never emits a trailing blank line, so double blanks and trailing status-line blanks cannot occur.
 */
export function needsLeadingBlank(prev: Row | undefined, curr: Row): boolean {
    if (prev === undefined) {
        return curr.kind === "user" || curr.kind === "assistant";
    }

    if (curr.kind === "user" || curr.kind === "assistant") {
        return true;
    }

    if (prev.kind === "user" || prev.kind === "assistant") {
        return true;
    }

    return false;
}

/**
 * Split streaming Markdown into a stable completed prefix (all blocks before the last blank line outside any open
 * fenced code block) and the growing live tail. Allows live streaming tokens to re-parse only the tail.
 */
export function splitStreamingMarkdown(text: string): { prefix: string; tail: string } {
    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;
    let splitAt = -1;
    let offset = 0;
    const rawLines = text.split("\n");

    for (let i = 0; i < rawLines.length; i++) {
        const line = rawLines[i]!;
        const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);

        if (fence !== null) {
            const marker = fence[1]!;

            if (!inFence) {
                inFence = true;
                fenceChar = marker[0]!;
                fenceLen = marker.length;
            } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
                inFence = false;
            }
        } else if (!inFence && line.trim() === "" && i > 0 && i < rawLines.length - 1) {
            splitAt = offset + line.length + 1;
        }

        offset += line.length + 1;
    }

    if (splitAt <= 0) {
        return { prefix: "", tail: text };
    }

    return {
        prefix: text.slice(0, splitAt - 1),
        tail: text.slice(splitAt),
    };
}

/** Render an assistant Markdown row in normal text color (spacing handled via leading blanks). */
export function renderAssistantRow(
    row: Extract<Row, { kind: "assistant" }>,
    width: number,
    options: Pick<
        EntryRenderOptions,
        "streamingMarkdownCache" | "selected" | "leadingBlank" | "tightTop" | "activeTheme"
    >,
): string[] {
    const t = options.activeTheme ?? theme;
    const safeText = sanitizeMultiline(row.text);
    const contentWidth = Math.max(12, width - 1);
    let rendered: string[];

    if (row.live && options.streamingMarkdownCache !== undefined) {
        const { prefix, tail } = splitStreamingMarkdown(safeText);
        let prefixLines: string[] = [];

        if (prefix !== "") {
            const cached = options.streamingMarkdownCache.get(row.key);

            if (
                cached !== undefined &&
                cached.prefixText === prefix &&
                cached.width === contentWidth
            ) {
                prefixLines = cached.lines;
            } else {
                prefixLines = renderMarkdown(prefix, contentWidth, t, 2);
                options.streamingMarkdownCache.set(row.key, {
                    prefixText: prefix,
                    width: contentWidth,
                    lines: prefixLines,
                });
            }
        } else {
            options.streamingMarkdownCache.delete(row.key);
        }

        const tailLines = tail === "" ? [] : renderMarkdown(tail, contentWidth, t, 2);

        rendered = [];

        for (let i = 0; i < prefixLines.length; i++) {
            rendered.push(prefixLines[i]!);
        }

        if (prefixLines.length > 0 && tailLines.length > 0) {
            rendered.push("");
        }

        for (let i = 0; i < tailLines.length; i++) {
            rendered.push(tailLines[i]!);
        }
    } else {
        options.streamingMarkdownCache?.delete(row.key);
        rendered = renderMarkdown(safeText, contentWidth, t, 2);
    }

    // Strip any stray leading/trailing empty lines from Markdown blocks so spacing stays strictly single-blank.
    while (rendered.length > 0 && rendered[0] === "") {
        rendered.shift();
    }

    while (rendered.length > 0 && rendered.at(-1) === "") {
        rendered.pop();
    }

    if (
        !row.live &&
        row.showTime !== false &&
        row.at !== undefined &&
        contentWidth >= 54 &&
        rendered.length > 0
    ) {
        const stamp = t.faint(formatTime(row.at));
        const first = rendered[0]!;

        if (visibleWidth(first) + visibleWidth(stamp) + 2 <= contentWidth) {
            rendered[0] = spread(first, stamp, contentWidth);
        }
    }

    const hasLeadingBlank = options.leadingBlank ?? options.tightTop !== true;
    const out: string[] = hasLeadingBlank ? [""] : [];

    for (let i = 0; i < rendered.length; i++) {
        out.push(rendered[i]!);
    }

    return withSelection(out, options.selected, t);
}

/** Render a thinking row: folded to one quiet muted line by default, expandable to show the thought. */
export function renderThinkingRow(
    row: Extract<Row, { kind: "thinking" }>,
    width: number,
    options: Pick<EntryRenderOptions, "selected" | "expanded" | "tick" | "activeTheme">,
): string[] {
    return renderThinkingStepRow(row, width, options);
}

/** Render a compact tool call row, expandable to inspect its arguments and result output. */
export function renderCallRow(
    row: Extract<Row, { kind: "call" }>,
    width: number,
    options: Pick<EntryRenderOptions, "selected" | "expanded" | "tick" | "activeTheme">,
): string[] {
    return renderCallStepRow(row, width, options);
}

/** Render a quiet notice row (and optional expandable output for `!` / `/` entries). */
export function renderNoticeRow(
    row: Extract<Row, { kind: "note" }>,
    width: number,
    options: Pick<EntryRenderOptions, "selected" | "expanded" | "leadingBlank" | "activeTheme">,
): string[] {
    const t = options.activeTheme ?? theme;
    const contentWidth = Math.max(12, width - 1);
    const expandable = row.output !== undefined && row.output !== "";
    const prefix = expandable ? (options.expanded ? "  ▾ " : "  ▸ ") : "  · ";
    const wrapped = wrapIndented(
        t.muted(linkifyUrls(row.text)),
        t.muted(prefix),
        "    ",
        contentWidth,
    );
    const lines: string[] = options.leadingBlank === true ? ["", ...wrapped] : wrapped;

    if (expandable && options.expanded) {
        pushCappedRailLines(
            lines,
            sanitizeMultiline(row.output!),
            Math.max(10, contentWidth - 7),
            `    ${t.faint("│")} `,
            t.muted,
            t,
        );
    }

    return withSelection(lines, options.selected, t);
}

/** Render a clearly marked error row. */
export function renderErrorRow(
    row: Extract<Row, { kind: "error" }>,
    width: number,
    options: Pick<EntryRenderOptions, "selected" | "leadingBlank" | "activeTheme">,
): string[] {
    const t = options.activeTheme ?? theme;
    const contentWidth = Math.max(12, width - 1);
    const inner = Math.max(10, contentWidth - 6);
    const wrapped = sanitizeMultiline(row.text)
        .split("\n")
        .flatMap((line) => wrapTextWithAnsi(linkifyUrls(line), inner));
    const body = wrapped.map((line, index) =>
        index === 0
            ? `  ${t.danger("┃ ✗")} ${t.danger(line)}`
            : `  ${t.danger("┃")}   ${t.danger(line)}`,
    );
    const lines: string[] = options.leadingBlank === true ? ["", ...body] : body;

    return withSelection(lines, options.selected, t);
}

/** Render any transcript row by kind. */
export function renderRow(row: Row, width: number, options: EntryRenderOptions): string[] {
    switch (row.kind) {
        case "user":
            return renderUserRow(row, width, options);

        case "assistant":
            return renderAssistantRow(row, width, options);

        case "activity":
            return renderActivityRow(row, width, options);

        case "thinking":
            return renderThinkingRow(row, width, options);

        case "call":
            return renderCallRow(row, width, options);

        case "note":
            return renderNoticeRow(row, width, options);

        case "error":
            return renderErrorRow(row, width, options);
    }
}
