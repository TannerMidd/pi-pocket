/**
 * Entry renderers for the transcript: user messages (with left bar and author), full Markdown assistant responses
 * (with blank lines above and below so Pi's words stand out), foldable activity groups and open steps, quiet
 * timestamps, notices, and errors.
 */
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
    pushCappedRailLines,
    renderActivityRow,
    renderCallStepRow,
    renderLinkOut,
    renderThinkingStepRow,
    withSelection,
} from "./activity-render.ts";
import { formatTime, linkifyUrls, spread, truncate, wrapIndented } from "./format.ts";
import { renderMarkdown } from "./markdown.ts";
import { sanitizeLine, sanitizeMultiline } from "./sanitize.ts";
import type { Row } from "./row-helpers.ts";
import { theme, type TuiTheme } from "./theme.ts";

export { renderActivityRow, renderLinkOut };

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
    /** True when the immediately preceding row already ended with a blank spacer line (avoids double blanks). */
    tightTop?: boolean;
    activeTheme?: TuiTheme;
}

/** Format a quiet right-aligned timestamp when `at` is known and width allows. */
function timeStamp(at: number | undefined, width: number, t: TuiTheme): string {
    if (at === undefined || width < 48) {
        return "";
    }

    return t.faint(formatTime(at));
}

/** Render a user message row with a colored left bar, author name (when needed), and quiet timestamp. */
export function renderUserRow(
    row: Extract<Row, { kind: "user" }>,
    width: number,
    options: Pick<
        EntryRenderOptions,
        "me" | "multiplayer" | "selected" | "tightTop" | "activeTheme"
    >,
): string[] {
    const t = options.activeTheme ?? theme;
    const isOther = row.from !== undefined && row.from !== "" && row.from !== options.me;
    // Reserve 1 right column so ScrollView's auto scrollbar never overwrites timestamps or status text.
    const contentWidth = Math.max(12, width - 1);
    const bar = isOther ? t.magenta("┃") : t.accent("┃");
    const inner = Math.max(10, contentWidth - 5);
    const wrapped = sanitizeMultiline(row.text)
        .split("\n")
        .flatMap((line) => wrapTextWithAnsi(linkifyUrls(line), inner));
    const safeFrom = row.from === undefined ? undefined : sanitizeLine(row.from);
    const whoLabel = isOther
        ? t.magenta(t.bold(safeFrom!))
        : options.multiplayer && safeFrom !== undefined && safeFrom !== ""
          ? t.accent(t.bold(safeFrom))
          : "";
    const stamp = timeStamp(row.at, contentWidth, t);
    const lines: string[] = options.tightTop === true ? [] : [""];

    if (whoLabel !== "") {
        lines.push(spread(`  ${bar} ${whoLabel}`, stamp, contentWidth));

        for (const line of wrapped) {
            lines.push(`  ${bar} ${line}`);
        }
    } else {
        const first = `  ${bar} ${t.bold(wrapped[0] ?? "")}`;

        lines.push(
            stamp === "" ? truncate(first, contentWidth) : spread(first, stamp, contentWidth),
        );

        for (const line of wrapped.slice(1)) {
            lines.push(`  ${bar} ${t.bold(line)}`);
        }
    }

    if (row.extra !== undefined) {
        for (const line of wrapTextWithAnsi(t.muted(linkifyUrls(row.extra)), inner)) {
            lines.push(`  ${bar} ${line}`);
        }
    }

    return withSelection(lines, options.selected, t);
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

/** Render an assistant Markdown row with one blank line above and below so Pi's words stand out. */
export function renderAssistantRow(
    row: Extract<Row, { kind: "assistant" }>,
    width: number,
    options: Pick<
        EntryRenderOptions,
        "streamingMarkdownCache" | "selected" | "tightTop" | "activeTheme"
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

    if (!row.live && row.at !== undefined && contentWidth >= 54 && rendered.length > 0) {
        const stamp = t.faint(formatTime(row.at));
        const first = rendered[0]!;

        if (visibleWidth(first) + visibleWidth(stamp) + 2 <= contentWidth) {
            rendered[0] = spread(first, stamp, contentWidth);
        }
    }

    const out: string[] = options.tightTop === true ? [] : [""];

    for (let i = 0; i < rendered.length; i++) {
        out.push(rendered[i]!);
    }

    if (rendered.length > 0 && rendered.at(-1) !== "") {
        out.push("");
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
    options: Pick<EntryRenderOptions, "selected" | "expanded" | "activeTheme">,
): string[] {
    const t = options.activeTheme ?? theme;
    const contentWidth = Math.max(12, width - 1);
    const expandable = row.output !== undefined && row.output !== "";
    const prefix = expandable ? (options.expanded ? "  ▾ " : "  ▸ ") : "  · ";
    const lines = wrapIndented(
        t.muted(linkifyUrls(row.text)),
        t.muted(prefix),
        "    ",
        contentWidth,
    );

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
    options: Pick<EntryRenderOptions, "selected" | "activeTheme">,
): string[] {
    const t = options.activeTheme ?? theme;
    const contentWidth = Math.max(12, width - 1);
    const inner = Math.max(10, contentWidth - 6);
    const wrapped = sanitizeMultiline(row.text)
        .split("\n")
        .flatMap((line) => wrapTextWithAnsi(linkifyUrls(line), inner));
    const lines = wrapped.map((line, index) =>
        index === 0
            ? `  ${t.danger("┃ ✗")} ${t.danger(line)}`
            : `  ${t.danger("┃")}   ${t.danger(line)}`,
    );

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
