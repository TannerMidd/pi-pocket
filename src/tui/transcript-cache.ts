/**
 * Per-row rendered-line cache and row-classification helpers for `TranscriptView` (finding 20).
 */
import type { Markdown } from "@earendil-works/pi-tui";
import { renderRow, type StreamingMarkdownCache } from "./entries.ts";
import type { Row } from "./state.ts";

/** Whether a row can be opened/folded inline. */
export function isExpandable(row: Row): boolean {
    if (row.kind === "call" || row.kind === "thinking") {
        return true;
    }

    return row.kind === "note" && row.output !== undefined && row.output !== "";
}

/** Whether a row animates on spinner ticks (running tool call or live thinking). */
export function isAnimatedRow(row: Row): boolean {
    return (
        (row.kind === "call" && row.state === "running") || (row.kind === "thinking" && row.live)
    );
}

/** Cheap structural equality between two rows with the same key (avoids `JSON.stringify` on large tool results). */
export function sameRowContent(a: Row, b: Row): boolean {
    if (a === b) {
        return true;
    }

    if (a.kind !== b.kind) {
        return false;
    }

    switch (a.kind) {
        case "user": {
            const o = b as Extract<Row, { kind: "user" }>;

            return a.text === o.text && a.from === o.from && a.extra === o.extra && a.at === o.at;
        }

        case "assistant": {
            const o = b as Extract<Row, { kind: "assistant" }>;

            return a.text === o.text && a.live === o.live && a.at === o.at;
        }

        case "thinking": {
            const o = b as Extract<Row, { kind: "thinking" }>;

            return (
                a.text === o.text &&
                a.live === o.live &&
                a.redacted === o.redacted &&
                a.partial === o.partial
            );
        }

        case "call": {
            const o = b as Extract<Row, { kind: "call" }>;

            return (
                a.name === o.name &&
                a.summary === o.summary &&
                a.state === o.state &&
                a.result === o.result &&
                a.resultClipped === o.resultClipped &&
                a.partial === o.partial &&
                a.durationMs === o.durationMs &&
                a.link === o.link &&
                a.args === o.args
            );
        }

        case "note": {
            const o = b as Extract<Row, { kind: "note" }>;

            return a.text === o.text && a.output === o.output && a.truncated === o.truncated;
        }

        case "error": {
            const o = b as Extract<Row, { kind: "error" }>;

            return a.text === o.text;
        }
    }
}

export interface CachedRow {
    row: Row;
    width: number;
    selected: boolean;
    expanded: boolean;
    multiplayer: boolean;
    me: string;
    tick: number;
    lines: string[];
}

/** Owns the per-row line cache, Markdown caches, and pruning for `TranscriptView`. */
export class TranscriptRowCache {
    readonly #drawn = new Map<string, CachedRow>();
    readonly #markdown = new Map<string, Markdown>();
    readonly #streamingMarkdown = new Map<string, StreamingMarkdownCache>();

    cachedHeight(key: string, width: number): number | undefined {
        const cached = this.#drawn.get(key);

        return cached !== undefined && cached.width === width ? cached.lines.length : undefined;
    }

    render(
        row: Row,
        width: number,
        options: {
            selected: boolean;
            expanded: boolean;
            multiplayer: boolean;
            me: string;
            tick: number;
        },
    ): CachedRow {
        const tick = isAnimatedRow(row) ? options.tick : 0;
        const drawn = this.#drawn.get(row.key);

        if (
            drawn !== undefined &&
            drawn.width === width &&
            drawn.selected === options.selected &&
            drawn.expanded === options.expanded &&
            drawn.multiplayer === options.multiplayer &&
            drawn.me === options.me &&
            drawn.tick === tick &&
            sameRowContent(drawn.row, row)
        ) {
            return drawn;
        }

        const next: CachedRow = {
            row,
            width,
            selected: options.selected,
            expanded: options.expanded,
            multiplayer: options.multiplayer,
            me: options.me,
            tick,
            lines: renderRow(row, width, {
                me: options.me,
                multiplayer: options.multiplayer,
                markdownCache: this.#markdown,
                streamingMarkdownCache: this.#streamingMarkdown,
                selected: options.selected,
                expanded: options.expanded,
                tick,
            }),
        };

        this.#drawn.set(row.key, next);

        return next;
    }

    deleteKey(key: string): void {
        this.#drawn.delete(key);
        this.#markdown.delete(key);
        this.#streamingMarkdown.delete(key);
    }

    pruneExcept(committedKeys: ReadonlyMap<string, number>, liveKeys: ReadonlySet<string>): void {
        for (const key of this.#drawn.keys()) {
            if (!committedKeys.has(key) && !liveKeys.has(key)) {
                this.deleteKey(key);
            }
        }
    }

    clear(): void {
        this.#drawn.clear();
        this.#markdown.clear();
        this.#streamingMarkdown.clear();
    }
}
