/**
 * Per-row rendered-line cache and row-classification helpers for `TranscriptView`.
 */
import { renderRow, type StreamingMarkdownCache } from "./entries.ts";
import type { Row } from "./row-helpers.ts";
import type { TuiTheme } from "./theme.ts";

/** Whether a row can be opened/folded inline. */
export function isExpandable(row: Row): boolean {
    if (row.kind === "activity" || row.kind === "call" || row.kind === "thinking") {
        return true;
    }

    return row.kind === "note" && row.output !== undefined && row.output !== "";
}

/** Whether a row animates on spinner ticks (live activity group, running tool call, or live thinking). */
export function isAnimatedRow(row: Row): boolean {
    return (
        (row.kind === "activity" && row.live) ||
        (row.kind === "call" && row.state === "running") ||
        (row.kind === "thinking" && row.live)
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

            return (
                a.text === o.text &&
                a.from === o.from &&
                a.extra === o.extra &&
                a.status === o.status &&
                a.at === o.at
            );
        }

        case "assistant": {
            const o = b as Extract<Row, { kind: "assistant" }>;

            return (
                a.text === o.text && a.live === o.live && a.at === o.at && a.showTime === o.showTime
            );
        }

        case "thinking": {
            const o = b as Extract<Row, { kind: "thinking" }>;

            return (
                a.text === o.text &&
                a.live === o.live &&
                a.redacted === o.redacted &&
                a.partial === o.partial &&
                a.groupKey === o.groupKey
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
                a.groupKey === o.groupKey &&
                a.args === o.args
            );
        }

        case "activity": {
            const o = b as Extract<Row, { kind: "activity" }>;

            if (
                a.summary !== o.summary ||
                a.failedCount !== o.failedCount ||
                a.durationMs !== o.durationMs ||
                a.live !== o.live ||
                a.loneThought !== o.loneThought ||
                a.steps.length !== o.steps.length
            ) {
                return false;
            }

            if ((a.currentStep === undefined) !== (o.currentStep === undefined)) {
                return false;
            }

            if (
                a.currentStep !== undefined &&
                o.currentStep !== undefined &&
                !sameRowContent(a.currentStep, o.currentStep)
            ) {
                return false;
            }

            if (a.loneThought && a.steps[0] !== undefined && o.steps[0] !== undefined) {
                return sameRowContent(a.steps[0], o.steps[0]);
            }

            return true;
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
    leadingBlank: boolean;
    activeTheme: TuiTheme | undefined;
    lines: string[];
}

/** Owns the per-row line cache, Markdown caches, and pruning for `TranscriptView`. */
export class TranscriptRowCache {
    readonly #drawn = new Map<string, CachedRow>();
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
            leadingBlank: boolean;
            activeTheme?: TuiTheme;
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
            drawn.leadingBlank === options.leadingBlank &&
            drawn.activeTheme === options.activeTheme &&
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
            leadingBlank: options.leadingBlank,
            activeTheme: options.activeTheme,
            lines: renderRow(row, width, {
                me: options.me,
                multiplayer: options.multiplayer,
                streamingMarkdownCache: this.#streamingMarkdown,
                selected: options.selected,
                expanded: options.expanded,
                tick,
                leadingBlank: options.leadingBlank,
                ...(options.activeTheme === undefined ? {} : { activeTheme: options.activeTheme }),
            }),
        };

        this.#drawn.set(row.key, next);

        return next;
    }

    deleteKey(key: string): void {
        this.#drawn.delete(key);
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
        this.#streamingMarkdown.clear();
    }
}
