/**
 * The transcript view: caches each row's rendered lines by key and width without expensive JSON serialization, reuses
 * the concatenated frame array when nothing changed (O(1) frames with thousands of entries), supports entry selection,
 * expand/fold of tool calls and thinking blocks, and keyboard navigation when focused.
 */
import {
    type Component,
    type Focusable,
    type Markdown,
    matchesKey,
    ScrollView,
} from "@earendil-works/pi-tui";
import { renderRow } from "./entries.ts";
import type { Row } from "./state.ts";
import { theme } from "./theme.ts";

export interface RowBounds {
    start: number;
    end: number;
}

/** Stable reading anchor inside a transcript (finding 17): entry identity + intra-entry line offset. */
export interface ScrollAnchor {
    rowKey: string;
    entryId?: number;
    intraOffset: number;
}

/**
 * ScrollView subclass that drives earlier-entry paging from real scroll/layout changes (finding 16) and applies
 * post-layout reading anchors after `ScrollView.updateLayout` updates its content height (finding 17).
 */
export class PagingScrollView extends ScrollView {
    onScrollUp?: () => void;
    onAfterLayout?: () => void;
    #scrollSeq = 0;

    get scrollSeq(): number {
        return this.#scrollSeq;
    }

    /** Programmatically restore an anchor offset without invalidating user-scroll tracking. */
    scrollToAnchor(line: number): void {
        super.scrollTo(line, { disableFollow: true });
    }

    override scrollBy(lines: number): number {
        this.#scrollSeq++;
        const result = super.scrollBy(lines);

        if (lines < 0) {
            this.onScrollUp?.();
        }

        return result;
    }

    override scrollToStart(): void {
        this.#scrollSeq++;
        super.scrollToStart();
        this.onScrollUp?.();
    }

    override scrollToEnd(): void {
        this.#scrollSeq++;
        super.scrollToEnd();
    }

    override scrollTo(scrollTop: number, options?: { disableFollow?: boolean }): void {
        this.#scrollSeq++;
        super.scrollTo(scrollTop, options);

        if (scrollTop <= 6 && !this.isFollowingEnd) {
            this.onScrollUp?.();
        }
    }

    override updateLayout(
        contentHeight: number,
        viewportHeight: number,
        requestRender: () => void,
    ): void {
        super.updateLayout(contentHeight, viewportHeight, requestRender);
        this.onAfterLayout?.();

        if (!this.isFollowingEnd && this.scrollTop <= 6) {
            this.onScrollUp?.();
        }
    }
}

/** Whether a row can be opened/folded. */
export function isExpandable(row: Row): boolean {
    if (row.kind === "call" || row.kind === "thinking") {
        return true;
    }

    return row.kind === "note" && row.output !== undefined && row.output !== "";
}

/** Cheap structural equality between two rows with the same key (avoids `JSON.stringify` on large tool results). */
function sameRowContent(a: Row, b: Row): boolean {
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

            return a.text === o.text && a.output === o.output;
        }

        case "error": {
            const o = b as Extract<Row, { kind: "error" }>;

            return a.text === o.text;
        }
    }
}

interface CachedRow {
    row: Row;
    width: number;
    selected: boolean;
    expanded: boolean;
    multiplayer: boolean;
    me: string;
    tick: number;
    lines: string[];
}

/** The rows of a session, drawn: each row's lines kept until it changes, its selection/expand state changes, or width does. */
export class TranscriptView implements Component, Focusable {
    focused = false;
    #rows: Row[] = [];
    #drawn = new Map<string, CachedRow>();
    #markdown = new Map<string, Markdown>();
    #expanded = new Set<string>();
    #bounds: RowBounds[] = [];
    #selectedKey: string | undefined;
    #lastFrame:
        | {
              width: number;
              rows: Row[];
              selectedKey: string | undefined;
              expandedVersion: number;
              multiplayer: boolean;
              me: string;
              empty: string;
              tick: number;
              hasAnimated: boolean;
              lines: string[];
          }
        | undefined;
    #expandedVersion = 0;
    empty = "";
    /** The person's own name: their messages need no name on them. */
    me = "";
    /** True when more than one person is in the session. */
    multiplayer = false;
    /** Spinner tick for live tool calls and live thinking. */
    tick = 0;

    /** Callbacks invoked when focused transcript handles keys. */
    onSelectChange: (bounds: RowBounds | undefined) => void = () => {};
    onToggleExpand: (row: Row, expanded: boolean) => void = () => {};
    onCopy: (row: Row) => void = () => {};
    onLeave: () => void = () => {};

    get rows(): readonly Row[] {
        return this.#rows;
    }

    /** Total line count of the most recent render. */
    get lineCount(): number {
        return this.#lastFrame?.lines.length ?? 0;
    }

    /** Capture a stable reading anchor (entry ID + row key + intra-row line offset) for `scrollTop`. */
    anchorAtLine(scrollTop: number): ScrollAnchor | undefined {
        if (this.#rows.length === 0 || this.#bounds.length !== this.#rows.length) {
            return undefined;
        }

        let index = this.#bounds.findIndex((b) => scrollTop < b.end);

        if (index === -1) {
            index = this.#rows.length - 1;
        }

        // Skip synthetic earlier-entries banner when anchoring so prepending earlier pages stays on the first real row.
        if (this.#rows[index]?.key === "earlier:banner" && index + 1 < this.#rows.length) {
            index++;
        }

        const row = this.#rows[index]!;
        const bounds = this.#bounds[index]!;
        const entryId = "entryId" in row ? row.entryId : undefined;
        const intraOffset = Math.max(0, scrollTop - bounds.start);

        return {
            rowKey: row.key,
            ...(entryId === undefined ? {} : { entryId }),
            intraOffset,
        };
    }

    /** Resolve `anchor` back to a line offset in the current rendered layout, or `undefined` if not loaded. */
    lineForAnchor(anchor: ScrollAnchor): number | undefined {
        if (this.#bounds.length !== this.#rows.length) {
            return undefined;
        }

        let index = this.#rows.findIndex((row) => row.key === anchor.rowKey);

        if (index === -1 && anchor.entryId !== undefined) {
            index = this.#rows.findIndex(
                (row) => "entryId" in row && row.entryId === anchor.entryId,
            );
        }

        if (index === -1) {
            return undefined;
        }

        const bounds = this.#bounds[index]!;
        const span = Math.max(1, bounds.end - bounds.start);

        return bounds.start + Math.min(anchor.intraOffset, span - 1);
    }

    setRows(rows: Row[]): void {
        this.#rows = rows;
        this.#lastFrame = undefined;

        if (this.#selectedKey !== undefined && !rows.some((row) => row.key === this.#selectedKey)) {
            this.#selectedKey = undefined;
        }
    }

    /** Reset selection and expanded state when switching sessions. */
    resetSessionState(): void {
        this.#selectedKey = undefined;
        this.#expanded.clear();
        this.#expandedVersion++;
        this.#bounds = [];
        this.#lastFrame = undefined;
    }

    get selectedIndex(): number {
        if (this.#selectedKey === undefined) {
            return -1;
        }

        return this.#rows.findIndex((row) => row.key === this.#selectedKey);
    }

    selectedRow(): Row | undefined {
        const index = this.selectedIndex;

        return index === -1 ? undefined : this.#rows[index];
    }

    selectIndex(index: number): void {
        if (this.#rows.length === 0) {
            this.#selectedKey = undefined;
            this.#lastFrame = undefined;
            this.onSelectChange(undefined);

            return;
        }

        const clamped = Math.max(0, Math.min(this.#rows.length - 1, index));

        this.#selectedKey = this.#rows[clamped]!.key;
        this.#lastFrame = undefined;
        this.onSelectChange(this.#bounds[clamped]);
    }

    selectPrev(): void {
        if (this.#rows.length === 0) {
            return;
        }

        const current = this.selectedIndex;

        this.selectIndex(current === -1 ? this.#rows.length - 1 : current - 1);
    }

    selectNext(): void {
        if (this.#rows.length === 0) {
            return;
        }

        const current = this.selectedIndex;

        if (current === -1) {
            this.selectIndex(this.#rows.length - 1);
        } else {
            this.selectIndex(current + 1);
        }
    }

    clearSelection(): void {
        if (this.#selectedKey !== undefined) {
            this.#selectedKey = undefined;
            this.#lastFrame = undefined;
        }
    }

    isExpanded(key: string): boolean {
        return this.#expanded.has(key);
    }

    /** Toggle expand on the currently selected row, or the newest expandable row if none selected. */
    toggleSelectedOrLatest(): boolean {
        let target = this.selectedRow();

        if (target === undefined || !isExpandable(target)) {
            for (let i = this.#rows.length - 1; i >= 0; i--) {
                if (isExpandable(this.#rows[i]!)) {
                    target = this.#rows[i]!;
                    this.#selectedKey = target.key;
                    break;
                }
            }
        }

        if (target === undefined || !isExpandable(target)) {
            return false;
        }

        const nowExpanded = !this.#expanded.has(target.key);

        if (nowExpanded) {
            this.#expanded.add(target.key);
        } else {
            this.#expanded.delete(target.key);
        }

        this.#expandedVersion++;
        this.#lastFrame = undefined;
        this.onToggleExpand(target, nowExpanded);

        return true;
    }

    handleInput(data: string): void {
        if (matchesKey(data, "up") || data === "k") {
            this.selectPrev();
        } else if (matchesKey(data, "down") || data === "j") {
            this.selectNext();
        } else if (matchesKey(data, "enter") || data === " " || data === "e") {
            const row = this.selectedRow();

            if (row !== undefined && isExpandable(row)) {
                const nowExpanded = !this.#expanded.has(row.key);

                if (nowExpanded) {
                    this.#expanded.add(row.key);
                } else {
                    this.#expanded.delete(row.key);
                }

                this.#expandedVersion++;
                this.#lastFrame = undefined;
                this.onToggleExpand(row, nowExpanded);
            }
        } else if (data === "c" || data === "y") {
            const row = this.selectedRow();

            if (row !== undefined) {
                this.onCopy(row);
            }
        } else if (matchesKey(data, "escape") || data === "i") {
            this.onLeave();
        }
    }

    invalidate(): void {
        this.#drawn.clear();
        this.#markdown.clear();
        this.#lastFrame = undefined;
    }

    render(width: number): readonly string[] {
        const last = this.#lastFrame;

        if (
            last !== undefined &&
            last.width === width &&
            last.rows === this.#rows &&
            last.selectedKey === this.#selectedKey &&
            last.expandedVersion === this.#expandedVersion &&
            last.multiplayer === this.multiplayer &&
            last.me === this.me &&
            last.empty === this.empty &&
            (!last.hasAnimated || last.tick === this.tick)
        ) {
            return last.lines;
        }

        if (this.#rows.length === 0 && this.empty !== "") {
            const lines = ["", theme.muted(`  ${this.empty}`)];

            this.#bounds = [];
            this.#lastFrame = {
                width,
                rows: this.#rows,
                selectedKey: this.#selectedKey,
                expandedVersion: this.#expandedVersion,
                multiplayer: this.multiplayer,
                me: this.me,
                empty: this.empty,
                tick: this.tick,
                hasAnimated: false,
                lines,
            };

            return lines;
        }

        const lines: string[] = [];
        const keys = new Set<string>();
        let hasAnimated = false;

        this.#bounds = [];

        for (const row of this.#rows) {
            keys.add(row.key);
            const selected = row.key === this.#selectedKey;
            const expanded = this.#expanded.has(row.key);
            const animated =
                (row.kind === "call" && row.state === "running") ||
                (row.kind === "thinking" && row.live);

            if (animated) {
                hasAnimated = true;
            }

            const tick = animated ? this.tick : 0;
            let drawn = this.#drawn.get(row.key);

            if (
                drawn === undefined ||
                drawn.width !== width ||
                drawn.selected !== selected ||
                drawn.expanded !== expanded ||
                drawn.multiplayer !== this.multiplayer ||
                drawn.me !== this.me ||
                drawn.tick !== tick ||
                !sameRowContent(drawn.row, row)
            ) {
                drawn = {
                    row,
                    width,
                    selected,
                    expanded,
                    multiplayer: this.multiplayer,
                    me: this.me,
                    tick,
                    lines: renderRow(row, width, {
                        me: this.me,
                        multiplayer: this.multiplayer,
                        markdownCache: this.#markdown,
                        selected,
                        expanded,
                        tick,
                    }),
                };
                this.#drawn.set(row.key, drawn);
            }

            const start = lines.length;

            lines.push(...drawn.lines);
            this.#bounds.push({ start, end: lines.length });
        }

        for (const key of this.#drawn.keys()) {
            if (!keys.has(key)) {
                this.#drawn.delete(key);
                this.#markdown.delete(key);
            }
        }

        this.#lastFrame = {
            width,
            rows: this.#rows,
            selectedKey: this.#selectedKey,
            expandedVersion: this.#expandedVersion,
            multiplayer: this.multiplayer,
            me: this.me,
            empty: this.empty,
            tick: this.tick,
            hasAnimated,
            lines,
        };

        return lines;
    }
}
