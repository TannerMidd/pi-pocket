/**
 * Scrollable full-entry detail pager overlay: fetches full untruncated entry data from the server on
 * open, shows fetch progress and failures, displays full tool call arguments/results or long shell/note/message
 * output without inline truncation caps, and supports full-content copy (`c`).
 */
import {
    type Component,
    type Focusable,
    matchesKey,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { formatDuration } from "./format.ts";
import { frameBox, stepPagerScroll } from "./overlays.ts";
import { safeHyperlink, sanitizeLine, sanitizeMultiline } from "./sanitize.ts";
import { Scope } from "./scope.ts";
import { fullEntryIdsToFetch } from "./local-attach.ts";
import type { Row } from "./row-helpers.ts";
import { theme } from "./theme.ts";

/** Build untruncated plain/styled detail lines for any transcript row (never uses spread on large arrays). */
export function formatRowDetailLines(row: Row, inner: number): string[] {
    const out: string[] = [];
    const safeWidth = Math.max(12, inner);

    const pushWrapped = (text: string, style: (s: string) => string = (s) => s) => {
        const clean = sanitizeMultiline(text);
        const rawLines = clean.split("\n");

        for (let i = 0; i < rawLines.length; i++) {
            const wrapped = wrapTextWithAnsi(rawLines[i]!, safeWidth);

            if (wrapped.length === 0) {
                out.push("");
            } else {
                for (let j = 0; j < wrapped.length; j++) {
                    out.push(style(wrapped[j]!));
                }
            }
        }
    };

    switch (row.kind) {
        case "call": {
            const dur =
                row.durationMs !== undefined && row.durationMs > 0
                    ? ` · ${formatDuration(row.durationMs)}`
                    : "";

            out.push(theme.bold(`${sanitizeLine(row.name)} (${row.state}${dur})`));

            if (row.summary !== "") {
                pushWrapped(row.summary, theme.muted);
            }

            const entries = Object.entries(row.args);

            if (entries.length > 0) {
                out.push("");
                out.push(theme.accent(theme.bold("Arguments")));

                for (const [key, value] of entries) {
                    const safeKey = sanitizeLine(key);
                    const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
                    const clipped = row.argsClipped?.[key];

                    out.push(
                        theme.cyan(safeKey) +
                            (clipped !== undefined && clipped > raw.length
                                ? theme.warning(` (clipped: ${clipped - raw.length} more chars)`)
                                : ""),
                    );
                    pushWrapped(raw);
                }
            }

            if (row.result !== undefined && row.result !== "") {
                out.push("");
                out.push(
                    theme.accent(theme.bold(row.state === "running" ? "Live output" : "Result")) +
                        (row.resultClipped !== undefined && row.resultClipped > row.result.length
                            ? theme.warning(
                                  ` (clipped: ${row.resultClipped - row.result.length} more chars)`,
                              )
                            : ""),
                );
                pushWrapped(row.result, row.state === "failed" ? theme.danger : (s) => s);
            }

            if (row.link !== undefined) {
                const cleanUrl = sanitizeLine(row.link);

                out.push("");
                out.push(theme.muted(`web: ${theme.accent(safeHyperlink(cleanUrl, cleanUrl))}`));
            }

            break;
        }

        case "activity": {
            if (row.loneThought && row.steps[0]?.kind === "thinking") {
                return formatRowDetailLines(row.steps[0], inner);
            }

            const meta = [
                row.failedCount > 0 ? `${row.failedCount} failed` : "",
                row.durationMs !== undefined && row.durationMs > 0
                    ? formatDuration(row.durationMs)
                    : "",
            ]
                .filter(Boolean)
                .join(" · ");

            out.push(theme.bold(`${sanitizeLine(row.summary)}${meta === "" ? "" : ` (${meta})`}`));

            for (const step of row.steps) {
                out.push("");

                if (step.kind === "thinking") {
                    const count = step.text.trim() === "" ? 0 : step.text.trim().split("\n").length;

                    out.push(theme.muted(count > 1 ? `· thought (${count} lines)` : "· thought"));
                } else {
                    const stepDur =
                        step.durationMs !== undefined && step.durationMs > 0
                            ? ` · ${formatDuration(step.durationMs)}`
                            : "";
                    const mark = step.state === "failed" ? "✗" : step.state === "done" ? "✓" : "·";

                    pushWrapped(
                        `${mark} ${sanitizeLine(step.name)} ${sanitizeLine(step.summary)}${stepDur}`.trim(),
                        step.state === "failed" ? theme.danger : (s) => s,
                    );
                }
            }

            break;
        }

        case "thinking":
            out.push(theme.accent(theme.bold("Thinking")));

            if (row.redacted) {
                out.push(theme.muted("(redacted)"));
            } else {
                pushWrapped(row.text || "(empty)", theme.muted);
            }

            break;

        case "note":
            pushWrapped(row.text, theme.bold);

            if (row.truncated !== undefined && row.truncated > 0) {
                out.push(theme.warning(`(${row.truncated} chars truncated on preview)`));
            }

            if (row.output !== undefined && row.output !== "") {
                out.push("");
                pushWrapped(row.output);
            }

            break;

        case "error":
            out.push(theme.danger(theme.bold("Error")));
            pushWrapped(row.text, theme.danger);
            break;

        case "user":
            if (row.from !== undefined && row.from !== "") {
                out.push(theme.accent(theme.bold(sanitizeLine(row.from))));
            }

            pushWrapped(row.text);

            if (row.extra !== undefined && row.extra !== "") {
                out.push("");
                pushWrapped(row.extra, theme.muted);
            }

            break;

        case "assistant":
            pushWrapped(row.text);
            break;
    }

    return out;
}

export class DetailOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #getRow: () => Row | undefined;
    readonly #fetchFull: (row: Row) => Promise<{ fetched: boolean; error?: string }>;
    readonly #scope: Scope;
    readonly #onCopy: (row: Row) => void;
    readonly #onClose: () => void;
    readonly #onRender: () => void;
    readonly #maxHeight: () => number;
    #fallbackRow: Row;
    #scroll = 0;
    #loading = false;
    #fetchError: string | undefined;
    #lastTotalLines = 0;
    /** Cached wrapped detail body keyed by row object identity + inner width. */
    #cachedBody: { row: Row; inner: number; lines: readonly string[] } | undefined;

    constructor(options: {
        row: Row;
        getRow: () => Row | undefined;
        fetchFull: (row: Row) => Promise<{ fetched: boolean; error?: string }>;
        scope?: Scope;
        onCopy: (row: Row) => void;
        onClose: () => void;
        onRender: () => void;
        maxHeight?: () => number;
    }) {
        this.#fallbackRow = options.row;
        this.#getRow = options.getRow;
        this.#fetchFull = options.fetchFull;
        this.#scope = options.scope ?? new Scope();
        this.#onCopy = options.onCopy;
        this.#onClose = options.onClose;
        this.#onRender = options.onRender;
        this.#maxHeight = options.maxHeight ?? (() => 20);

        if (fullEntryIdsToFetch(options.row).length > 0) {
            void this.#loadFull(options.row);
        }
    }

    #currentRow(): Row {
        const fresh = this.#getRow();

        if (fresh !== undefined) {
            this.#fallbackRow = fresh;
        }

        return this.#fallbackRow;
    }

    async #loadFull(row: Row): Promise<void> {
        this.#loading = true;
        this.#fetchError = undefined;
        this.#onRender();

        const res = await this.#scope.call(() => this.#fetchFull(row));

        if (res === undefined) {
            return;
        }

        this.#loading = false;
        this.#fetchError = res.ok ? res.value.error : (res.error as Error).message;
        this.#onRender();
    }

    handleInput(data: string): void {
        if (matchesKey(data, "escape") || data === "q") {
            this.#onClose();
        } else if (data === "c" || data === "y") {
            this.#onCopy(this.#currentRow());
        } else if (data === "r") {
            const row = this.#currentRow();

            if (fullEntryIdsToFetch(row).length > 0 && !this.#loading) {
                void this.#loadFull(row);
            }
        } else {
            const moved = stepPagerScroll(
                data,
                this.#scroll,
                Math.max(5, Math.floor(this.#maxHeight() * 0.75)),
                this.#lastTotalLines,
            );

            if (moved !== undefined) {
                this.#scroll = moved.scroll;
                this.#onRender();
            }
        }
    }

    invalidate(): void {
        this.#cachedBody = undefined;
    }

    #detailLinesFor(row: Row, inner: number): readonly string[] {
        const cached = this.#cachedBody;

        if (cached !== undefined && cached.row === row && cached.inner === inner) {
            return cached.lines;
        }

        const lines = formatRowDetailLines(row, inner);

        this.#cachedBody = { row, inner, lines };

        return lines;
    }

    render(width: number): readonly string[] {
        const inner = Math.max(20, width - 4);
        const row = this.#currentRow();
        const banner: string[] = [];

        if (this.#loading) {
            banner.push(theme.warning("Loading full entry from server…"));
            banner.push("");
        } else if (this.#fetchError !== undefined) {
            banner.push(
                theme.danger(
                    `Could not load full entry: ${sanitizeLine(this.#fetchError)} (r retry · showing preview)`,
                ),
            );
            banner.push("");
        }

        // Reuse cached wrapped lines and slice the visible viewport directly in O(viewportHeight).
        const detailLines = this.#detailLinesFor(row, inner);
        const totalLines = banner.length + detailLines.length;

        this.#lastTotalLines = totalLines;
        const maxVisible = Math.max(4, this.#maxHeight());
        const maxScroll = Math.max(0, totalLines - maxVisible);

        this.#scroll = Math.max(0, Math.min(this.#scroll, maxScroll));
        const visible: string[] = [];
        const end = Math.min(totalLines, this.#scroll + maxVisible);

        for (let idx = this.#scroll; idx < end; idx++) {
            if (idx < banner.length) {
                visible.push(banner[idx]!);
            } else {
                visible.push(detailLines[idx - banner.length]!);
            }
        }

        const pos = maxScroll > 0 ? `${this.#scroll + 1}/${maxScroll + 1}` : "";
        const title =
            row.kind === "call"
                ? `Detail: ${sanitizeLine(row.name)}`
                : row.kind === "activity"
                  ? row.loneThought
                      ? "Detail: thought"
                      : "Detail: activity"
                  : row.kind === "thinking"
                    ? "Detail: thought"
                    : row.kind === "note"
                      ? "Detail: entry"
                      : `Detail: ${row.kind}`;
        const footer = [
            "↑↓/PgUp/PgDn scroll",
            "c copy",
            ...(this.#fetchError !== undefined ? ["r retry"] : []),
            "Esc close",
            ...(pos === "" ? [] : [pos]),
        ];

        return frameBox(title, visible, width, footer);
    }
}
