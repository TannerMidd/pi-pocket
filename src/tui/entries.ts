/**
 * Entry renderers for the transcript: user messages (with left bar and author), full Markdown assistant responses
 * (with syntax-highlighted code blocks), foldable thinking rows, compact expandable tool calls with spinner and
 * duration, quiet timestamps, notices, errors, and web link-outs.
 */
import { Markdown, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
    formatDuration,
    formatTime,
    linkifyUrls,
    spinnerFrame,
    spread,
    truncate,
    wrapIndented,
} from "./format.ts";
import { filterOsc8Links, safeHyperlink, sanitizeLine, sanitizeMultiline } from "./sanitize.ts";
import type { CallState, Row } from "./state.ts";
import { theme, type TuiTheme } from "./theme.ts";

export interface StreamingMarkdownCache {
    prefixText: string;
    width: number;
    lines: string[];
}

export interface EntryRenderOptions {
    me: string;
    multiplayer: boolean;
    markdownCache: Map<string, Markdown>;
    streamingMarkdownCache?: Map<string, StreamingMarkdownCache>;
    selected: boolean;
    expanded: boolean;
    tick: number;
    activeTheme?: TuiTheme;
}

const MAX_EXPANDED_LINES = 24;
const MAX_ARG_VALUE_CHARS = 240;

/** Prefix a row's rendered lines with a subtle selection gutter when selected. */
function withSelection(lines: string[], selected: boolean, t: TuiTheme): string[] {
    if (!selected) {
        return lines;
    }

    const mark = t.accent("▎");

    return lines.map((line, index) => {
        if (index === 0 && line === "") {
            return "";
        }

        if (line.startsWith(" ")) {
            return `${mark}${line.slice(1)}`;
        }

        return `${mark}${line}`;
    });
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
    options: Pick<EntryRenderOptions, "me" | "multiplayer" | "selected" | "activeTheme">,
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
    const lines: string[] = [""];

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
 * fenced code block) and the growing live tail. Allows live streaming tokens to re-parse only the tail (finding 20).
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

/** Render an assistant Markdown row, reusing cached stable prefixes while streaming (finding 20). */
export function renderAssistantRow(
    row: Extract<Row, { kind: "assistant" }>,
    width: number,
    options: Pick<
        EntryRenderOptions,
        "markdownCache" | "streamingMarkdownCache" | "selected" | "activeTheme"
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
                const prefixMd = new Markdown(prefix, 2, 0, t.markdown);

                prefixLines = prefixMd.render(contentWidth).map(filterOsc8Links);
                options.streamingMarkdownCache.set(row.key, {
                    prefixText: prefix,
                    width: contentWidth,
                    lines: prefixLines,
                });
            }
        } else {
            options.streamingMarkdownCache.delete(row.key);
        }

        let tailMd = options.markdownCache.get(row.key);

        if (tailMd === undefined) {
            tailMd = new Markdown(tail, 2, 0, t.markdown);
            options.markdownCache.set(row.key, tailMd);
        } else {
            tailMd.setText(tail);
        }

        const tailLines = tail === "" ? [] : tailMd.render(contentWidth).map(filterOsc8Links);

        rendered = [];

        for (const line of prefixLines) {
            rendered.push(line);
        }

        if (prefixLines.length > 0 && tailLines.length > 0) {
            rendered.push("");
        }

        for (const line of tailLines) {
            rendered.push(line);
        }
    } else {
        options.streamingMarkdownCache?.delete(row.key);
        let markdown = options.markdownCache.get(row.key);

        if (markdown === undefined) {
            markdown = new Markdown(safeText, 2, 0, t.markdown);
            options.markdownCache.set(row.key, markdown);
        } else {
            markdown.setText(safeText);
        }

        rendered = markdown.render(contentWidth).map(filterOsc8Links);
    }

    if (!row.live && row.at !== undefined && contentWidth >= 54 && rendered.length > 0) {
        const stamp = t.faint(formatTime(row.at));
        const first = rendered[0]!;

        if (visibleWidth(first) + visibleWidth(stamp) + 2 <= contentWidth) {
            rendered[0] = spread(first, stamp, contentWidth);
        }
    }

    const out = [""];

    for (const line of rendered) {
        out.push(line);
    }

    return withSelection(out, options.selected, t);
}

/** Render a thinking row: folded to one quiet dim line by default, expandable to show the thought. */
export function renderThinkingRow(
    row: Extract<Row, { kind: "thinking" }>,
    width: number,
    options: Pick<EntryRenderOptions, "selected" | "expanded" | "tick" | "activeTheme">,
): string[] {
    const t = options.activeTheme ?? theme;
    const chevron = options.expanded ? "▾" : "▸";
    const lineCount = row.text === "" ? 0 : row.text.trim().split("\n").length;

    let label: string;

    if (row.live) {
        label = `${spinnerFrame(options.tick)} thinking…`;
    } else if (row.redacted === true) {
        label = "thought (redacted)";
    } else if (row.partial === true && row.text === "") {
        label = "thought (press Enter to load)";
    } else {
        label = lineCount <= 1 ? "thought" : `thought (${lineCount} lines)`;
    }

    const contentWidth = Math.max(12, width - 1);
    const header = truncate(`  ${t.faint(chevron)} ${t.muted(t.italic(label))}`, contentWidth);

    if (!options.expanded) {
        return withSelection([header], options.selected, t);
    }

    const lines = [header];
    const bodyText = sanitizeMultiline(row.text).trim();

    if (bodyText === "") {
        lines.push(t.muted(t.italic(row.redacted ? "    (redacted)" : "    (loading…)")));

        return withSelection(lines, options.selected, t);
    }

    const inner = Math.max(10, width - 6);
    const wrapped = bodyText.split("\n").flatMap((line) => wrapTextWithAnsi(line, inner));
    const shown = wrapped.slice(0, MAX_EXPANDED_LINES);

    for (const line of shown) {
        lines.push(`    ${t.faint("│")} ${t.muted(t.italic(line))}`);
    }

    if (wrapped.length > MAX_EXPANDED_LINES) {
        const more = wrapped.length - MAX_EXPANDED_LINES;

        lines.push(`    ${t.faint("│")} ${t.faint(`… ${more} more line${more === 1 ? "" : "s"}`)}`);
    }

    return withSelection(lines, options.selected, t);
}

/** Render a web-app link-out line under a web-only tool call or media item. */
export function renderLinkOut(url: string, width: number, activeTheme: TuiTheme = theme): string[] {
    const cleanUrl = sanitizeLine(url);
    const label = "    ↗ web:";
    const link = safeHyperlink(cleanUrl, cleanUrl);

    if (label.length + 1 + cleanUrl.length <= width) {
        return [activeTheme.muted(`${label} ${activeTheme.accent(link)}`)];
    }

    return [activeTheme.muted(label), activeTheme.accent(`      ${link}`)];
}

function callIcon(
    state: CallState,
    tick: number,
    t: TuiTheme,
): [string, (text: string) => string, string] {
    switch (state) {
        case "pending":
            return ["·", t.muted, ""];

        case "running":
            return [spinnerFrame(tick), t.warning, "running"];

        case "approval":
            return ["!", t.warning, "approval"];

        case "question":
            return ["?", t.magenta, "asks"];

        case "done":
            return ["✓", t.success, ""];

        case "failed":
            return ["✗", t.danger, "failed"];

        case "stopped":
            return ["■", t.muted, "stopped"];
    }
}

/** Render a compact tool call row, expandable to inspect its arguments and result output. */
export function renderCallRow(
    row: Extract<Row, { kind: "call" }>,
    width: number,
    options: Pick<EntryRenderOptions, "selected" | "expanded" | "tick" | "activeTheme">,
): string[] {
    const t = options.activeTheme ?? theme;
    const [mark, color, stateWord] = callIcon(row.state, options.tick, t);
    const chevron = options.expanded ? "▾" : "▸";
    const safeName = sanitizeLine(row.name);
    const safeSummary = sanitizeLine(row.summary);
    const summary = safeSummary === "" ? "" : ` ${t.muted(safeSummary)}`;
    const head = `  ${t.faint(chevron)} ${color(mark)} ${t.bold(safeName)}${summary}`;
    const duration =
        row.durationMs !== undefined && row.durationMs > 0
            ? t.faint(formatDuration(row.durationMs))
            : "";
    const contentWidth = Math.max(12, width - 1);
    const rightParts = [
        stateWord === "" ? "" : color(stateWord),
        contentWidth >= 48 ? duration : "",
    ].filter(Boolean);
    const tail = rightParts.join(t.faint(" · "));
    const lines = [spread(head, tail, contentWidth)];

    if (options.expanded) {
        const inner = Math.max(10, contentWidth - 7);
        const rail = `    ${t.faint("│")} `;

        // Arguments section
        const entries = Object.entries(row.args);

        if (entries.length > 0) {
            lines.push(`${rail}${t.muted(t.bold("args"))}`);

            for (const [key, value] of entries) {
                const safeKey = sanitizeLine(key);
                const raw = sanitizeMultiline(
                    typeof value === "string" ? value : JSON.stringify(value),
                );
                const clippedLen = row.argsClipped?.[key];
                const shown =
                    raw.length > MAX_ARG_VALUE_CHARS
                        ? `${raw.slice(0, MAX_ARG_VALUE_CHARS)}… (+${raw.length - MAX_ARG_VALUE_CHARS} chars)`
                        : raw;
                const clippedNote =
                    clippedLen !== undefined && clippedLen > raw.length
                        ? ` (${clippedLen - raw.length} more chars on server)`
                        : "";
                const full = `${t.cyan(safeKey)}${t.faint("=")}${shown.replace(/\n/g, "↵")}${t.faint(clippedNote)}`;

                for (const line of wrapTextWithAnsi(full, inner)) {
                    lines.push(`${rail}${line}`);
                }
            }
        }

        // Result / live output section
        if (row.result !== undefined && row.result !== "") {
            lines.push(`${rail}${t.muted(t.bold(row.state === "running" ? "output" : "result"))}`);

            const rawLines = sanitizeMultiline(row.result).split("\n");
            const wrapped = rawLines
                .slice(0, MAX_EXPANDED_LINES * 2)
                .flatMap((line) => wrapTextWithAnsi(line, inner));
            const shown = wrapped.slice(0, MAX_EXPANDED_LINES);
            const resultColor = row.state === "failed" ? t.danger : t.muted;

            for (const line of shown) {
                lines.push(`${rail}${resultColor(line)}`);
            }

            const hiddenLines =
                Math.max(0, wrapped.length - MAX_EXPANDED_LINES) +
                Math.max(0, rawLines.length - MAX_EXPANDED_LINES * 2);

            if (hiddenLines > 0) {
                lines.push(
                    `${rail}${t.faint(`… ${hiddenLines} more line${hiddenLines === 1 ? "" : "s"}`)}`,
                );
            }

            if (row.resultClipped !== undefined && row.resultClipped > row.result.length) {
                lines.push(
                    `${rail}${t.faint(`(${row.resultClipped - row.result.length} more chars clipped)`)}`,
                );
            }
        } else if (row.partial === true) {
            lines.push(`${rail}${t.faint("loading full call…")}`);
        }
    }

    if (row.link !== undefined) {
        lines.push(...renderLinkOut(row.link, width, t));
    }

    return withSelection(lines, options.selected, t);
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
        const inner = Math.max(10, contentWidth - 7);
        const rail = `    ${t.faint("│")} `;
        const wrapped = sanitizeMultiline(row.output!)
            .split("\n")
            .flatMap((line) => wrapTextWithAnsi(line, inner));

        for (const line of wrapped.slice(0, MAX_EXPANDED_LINES)) {
            lines.push(`${rail}${t.muted(line)}`);
        }

        if (wrapped.length > MAX_EXPANDED_LINES) {
            lines.push(`${rail}${t.faint(`… ${wrapped.length - MAX_EXPANDED_LINES} more lines`)}`);
        }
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
