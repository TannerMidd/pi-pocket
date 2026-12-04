/**
 * The transcript view: caches the stable committed prefix independently of the live streaming tail (finding 20),
 * virtualizes rendered lines via a prefix-summed height index so live tokens and spinner ticks cost O(live + viewport)
 * regardless of history length, avoids JS argument-spread limits (finding 33), and supports entry selection,
 * expand/fold, detail viewing, and keyboard navigation when focused.
 */
import {
    type Component,
    type Focusable,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
} from "@earendil-works/pi-tui";
import type { Row } from "./state.ts";
import { theme } from "./theme.ts";
import {
    type CachedRow,
    isAnimatedRow,
    isExpandable,
    TranscriptRowCache,
} from "./transcript-cache.ts";
import { TranscriptIndex } from "./transcript-index.ts";
import {
    createVirtualLines,
    PagingScrollView,
    type RowBounds,
    type ScrollAnchor,
    type ViewportWindow,
} from "./transcript-virtual.ts";

export { isExpandable, PagingScrollView, type RowBounds, type ScrollAnchor, type ViewportWindow };

const EAGER_ROW_THRESHOLD = 80;

/** The rows of a session, drawn with stable-prefix caching and viewport line virtualization. */
export class TranscriptView implements Component, Focusable {
    focused = false;
    readonly #index = new TranscriptIndex();
    readonly #cache = new TranscriptRowCache();
    #layoutWidth = 0;
    #expanded = new Set<string>();
    #selectedKey: string | undefined;
    #prevSelectedKey: string | undefined;
    #expandedVersion = 0;
    #lastFrame:
        | {
              width: number;
              committed: readonly Row[];
              overrideVersion: number;
              live: readonly Row[];
              selectedKey: string | undefined;
              expandedVersion: number;
              multiplayer: boolean;
              me: string;
              empty: string;
              tick: number;
              hasAnimated: boolean;
              lines: readonly string[];
          }
        | undefined;
    empty = "";
    /** The person's own name: their messages need no name on them. */
    me = "";
    /** True when more than one person is in the session. */
    multiplayer = false;
    /** Spinner tick for live tool calls and live thinking. */
    tick = 0;

    /** Viewport query for virtualized pre-measurement (wired by `Screen` to `PagingScrollView`). */
    getViewport: () => ViewportWindow = () => ({
        scrollTop: 0,
        viewportHeight: 40,
        followingEnd: true,
    });

    /** Callbacks invoked when focused transcript handles keys or lazy measurement changes height. */
    onSelectChange: (bounds: RowBounds | undefined) => void = () => {};
    onToggleExpand: (row: Row, expanded: boolean) => void = () => {};
    onViewDetail: (row: Row) => void = () => {};
    onCopy: (row: Row) => void = () => {};
    onActionMenu: () => void = () => {};
    onScrollLines: (delta: number) => void = () => {};
    onScrollEdge: (edge: "start" | "end") => void = () => {};
    onLeave: () => void = () => {};
    onHeightChange?: () => void;

    get rowCount(): number {
        return this.#index.rowCount;
    }

    get rows(): readonly Row[] {
        return this.#index.rows;
    }

    rowAt(index: number): Row | undefined {
        return this.#index.rowAt(index);
    }

    /** O(1) row lookup by row key (finding 61). */
    rowByKey(key: string): Row | undefined {
        return this.#index.rowByKey(key);
    }

    /** Total line count of the most recent render. */
    get lineCount(): number {
        if (this.#index.rowCount === 0) {
            return this.empty === "" ? 0 : 2;
        }

        return this.#index.heights.total + this.#index.liveTotalHeight;
    }

    /** Bounds of row `index` in the current layout. */
    boundsForIndex(index: number): RowBounds | undefined {
        return this.#index.boundsForIndex(index, (i) => {
            if (this.#layoutWidth > 0) {
                this.#ensureCommittedRendered(i, this.#layoutWidth);
            }
        });
    }

    /** Capture a stable reading anchor (entry ID + row key + intra-row line offset) for `scrollTop`. */
    anchorAtLine(scrollTop: number): ScrollAnchor | undefined {
        return this.#index.anchorAtLine(scrollTop);
    }

    /** Resolve `anchor` back to a line offset in the current rendered layout, or `undefined` if not loaded. */
    lineForAnchor(anchor: ScrollAnchor): number | undefined {
        return this.#index.lineForAnchor(anchor, (i) => {
            if (this.#layoutWidth > 0) {
                this.#ensureCommittedRendered(i, this.#layoutWidth);
            }
        });
    }

    /** Update the transcript from a stable `committed` prefix, sparse overrides, and `live` tail (findings 20 & 52). */
    setParts(
        committed: readonly Row[],
        live: readonly Row[],
        committedOverrides?: ReadonlyMap<number, Row>,
        overrideVersion = 0,
    ): void {
        this.#lastFrame = undefined;
        this.#index.setParts(
            committed,
            live,
            this.#cache,
            this.#layoutWidth,
            committedOverrides,
            overrideVersion,
        );

        if (this.#selectedKey !== undefined && this.#index.indexOfKey(this.#selectedKey) === -1) {
            this.#selectedKey = undefined;
        }
    }

    /** Compatibility entry point for callers passing a single flat `Row[]`. */
    setRows(rows: readonly Row[]): void {
        let splitAt = rows.length;

        while (splitAt > 0 && rows[splitAt - 1]!.key.startsWith("live")) {
            splitAt--;
        }

        if (splitAt === rows.length) {
            this.setParts(rows, []);
        } else {
            this.setParts(rows.slice(0, splitAt), rows.slice(splitAt));
        }
    }

    /** Reset selection and expanded state when switching sessions. */
    resetSessionState(): void {
        this.#selectedKey = undefined;
        this.#prevSelectedKey = undefined;
        this.#expanded.clear();
        this.#expandedVersion++;
        this.#index.reset();
        this.#cache.clear();
        this.#lastFrame = undefined;
    }

    get selectedIndex(): number {
        return this.#selectedKey === undefined ? -1 : this.#index.indexOfKey(this.#selectedKey);
    }

    selectedRow(): Row | undefined {
        const index = this.selectedIndex;

        return index === -1 ? undefined : this.rowAt(index);
    }

    selectIndex(index: number): void {
        const total = this.rowCount;

        if (total === 0) {
            this.#selectedKey = undefined;
            this.#lastFrame = undefined;
            this.onSelectChange(undefined);

            return;
        }

        const clamped = Math.max(0, Math.min(total - 1, index));

        this.#selectedKey = this.rowAt(clamped)!.key;
        this.#lastFrame = undefined;
        this.onSelectChange(this.boundsForIndex(clamped));
    }

    selectKey(key: string): boolean {
        const idx = this.#index.indexOfKey(key);

        if (idx === -1) {
            return false;
        }

        // Finding 53: pre-measure a small neighborhood around a cold virtualized target before scrolling so
        // neighbor heights above `idx` do not shift the target row out of the viewport during layout.
        if (this.#layoutWidth > 0 && idx < this.#index.committed.length) {
            const lo = Math.max(0, idx - 6);
            const hi = Math.min(this.#index.committed.length - 1, idx + 4);

            for (let i = lo; i <= hi; i++) {
                this.#ensureCommittedRendered(i, this.#layoutWidth, false);
            }
        }

        this.selectIndex(idx);

        return true;
    }

    selectPrev(): void {
        const total = this.rowCount;

        if (total === 0) {
            return;
        }

        const current = this.selectedIndex;

        this.selectIndex(current === -1 ? total - 1 : current - 1);
    }

    selectNext(): void {
        const total = this.rowCount;

        if (total === 0) {
            return;
        }

        const current = this.selectedIndex;

        this.selectIndex(current === -1 ? total - 1 : current + 1);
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

    #toggleRowExpanded(row: Row): void {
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

    /** Toggle expand on the currently selected row, or the newest expandable row if none selected. */
    toggleSelectedOrLatest(): boolean {
        let target = this.selectedRow();

        if (target === undefined || !isExpandable(target)) {
            for (let i = this.rowCount - 1; i >= 0; i--) {
                const candidate = this.rowAt(i)!;

                if (isExpandable(candidate)) {
                    target = candidate;
                    this.#selectedKey = target.key;
                    break;
                }
            }
        }

        if (target === undefined || !isExpandable(target)) {
            return false;
        }

        this.#toggleRowExpanded(target);

        return true;
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) {
            return;
        }

        const repeat = isKeyRepeat(data);

        if (matchesKey(data, "up") || data === "k") {
            this.selectPrev();
        } else if (matchesKey(data, "down") || data === "j") {
            this.selectNext();
        } else if (data === "u") {
            this.onScrollLines(-10);
        } else if (data === "d") {
            this.onScrollLines(10);
        } else if (data === "g") {
            if (!repeat) {
                this.onScrollEdge("start");
            }
        } else if (data === "G") {
            if (!repeat) {
                this.onScrollEdge("end");
            }
        } else if (repeat) {
            return;
        } else if (data === "v") {
            const row = this.selectedRow();

            if (row !== undefined) {
                this.onViewDetail(row);
            }
        } else if (data === "m" || data === ".") {
            this.onActionMenu();
        } else if (matchesKey(data, "enter") || data === " " || data === "e") {
            const row = this.selectedRow();

            if (row !== undefined && isExpandable(row)) {
                this.#toggleRowExpanded(row);
            } else if (row !== undefined && matchesKey(data, "enter")) {
                this.onViewDetail(row);
            }
        } else if (data === "c" || data === "y") {
            const row = this.selectedRow();

            if (row !== undefined) {
                this.onCopy(row);
            }
        } else if (matchesKey(data, "escape") || data === "i" || data === "q") {
            this.onLeave();
        }
    }

    invalidate(): void {
        this.#cache.clear();
        this.#layoutWidth = 0;
        this.#lastFrame = undefined;
    }

    #renderRow(row: Row, width: number): CachedRow {
        return this.#cache.render(row, width, {
            selected: row.key === this.#selectedKey,
            expanded: this.#expanded.has(row.key),
            multiplayer: this.multiplayer,
            me: this.me,
            tick: this.tick,
        });
    }

    #ensureCommittedRendered(index: number, width: number, notifyHeightChange = false): CachedRow {
        const drawn = this.#renderRow(this.#index.committedRowAt(index)!, width);
        const delta = this.#index.heights.setHeight(index, drawn.lines.length);

        if (delta !== 0 && notifyHeightChange) {
            this.onHeightChange?.();
        }

        return drawn;
    }

    #lineAt(lineIndex: number, width: number): string | undefined {
        const committedTotal = this.#index.heights.total;

        if (lineIndex < 0) {
            return undefined;
        }

        if (lineIndex < committedTotal) {
            const found = this.#index.heights.rowAtLine(lineIndex);

            if (found === undefined) {
                return undefined;
            }

            const drawn = this.#ensureCommittedRendered(found.index, width, true);

            return drawn.lines[found.offset] ?? "";
        }

        let rem = lineIndex - committedTotal;

        for (let i = 0; i < this.#index.live.length; i++) {
            const h = this.#index.liveHeights[i] ?? 0;

            if (rem < h) {
                const drawn = this.#renderRow(this.#index.live[i]!, width);

                return drawn.lines[rem] ?? "";
            }

            rem -= h;
        }

        return undefined;
    }

    #materializeAll(width: number): string[] {
        const out: string[] = [];

        for (let i = 0; i < this.#index.committed.length; i++) {
            const drawn = this.#ensureCommittedRendered(i, width, false);

            for (let j = 0; j < drawn.lines.length; j++) {
                out.push(drawn.lines[j]!);
            }
        }

        for (let i = 0; i < this.#index.live.length; i++) {
            const drawn = this.#renderRow(this.#index.live[i]!, width);

            for (let j = 0; j < drawn.lines.length; j++) {
                out.push(drawn.lines[j]!);
            }
        }

        return out;
    }

    #measureVisibleCommitted(width: number, liveTotal: number): void {
        if (this.#index.committed.length <= EAGER_ROW_THRESHOLD) {
            for (let i = 0; i < this.#index.committed.length; i++) {
                this.#ensureCommittedRendered(i, width, false);
            }

            return;
        }

        const vp = this.getViewport();
        const budget = Math.max(vp.viewportHeight + 10, 32);

        if (vp.followingEnd) {
            let covered = liveTotal;

            for (let i = this.#index.committed.length - 1; i >= 0 && covered < budget; i--) {
                covered += this.#ensureCommittedRendered(i, width, false).lines.length;
            }

            return;
        }

        const startFound = this.#index.heights.rowAtLine(Math.max(0, vp.scrollTop - 4));
        let i = startFound?.index ?? 0;
        let covered = 0;

        while (i < this.#index.committed.length && covered < budget) {
            covered += this.#ensureCommittedRendered(i, width, false).lines.length;
            i++;
        }
    }

    render(width: number): readonly string[] {
        const last = this.#lastFrame;

        if (
            last !== undefined &&
            last.width === width &&
            last.committed === this.#index.committed &&
            last.overrideVersion === this.#index.overrideVersion &&
            last.live === this.#index.live &&
            last.selectedKey === this.#selectedKey &&
            last.expandedVersion === this.#expandedVersion &&
            last.multiplayer === this.multiplayer &&
            last.me === this.me &&
            last.empty === this.empty &&
            (!last.hasAnimated || last.tick === this.tick)
        ) {
            return last.lines;
        }

        if (this.#index.rowCount === 0 && this.empty !== "") {
            const lines = ["", theme.muted(`  ${this.empty}`)];

            this.#lastFrame = {
                width,
                committed: this.#index.committed,
                overrideVersion: this.#index.overrideVersion,
                live: this.#index.live,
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

        if (this.#layoutWidth !== width) {
            this.#layoutWidth = width;
            this.#index.resetHeightsForWidth(width, this.#cache);
        }

        let hasAnimated = this.#index.committedAnimated.length > 0;
        const liveHeights: number[] = [];
        let liveTotal = 0;

        for (let i = 0; i < this.#index.live.length; i++) {
            const row = this.#index.live[i]!;

            if (isAnimatedRow(row)) {
                hasAnimated = true;
            }

            const drawn = this.#renderRow(row, width);

            liveHeights.push(drawn.lines.length);
            liveTotal += drawn.lines.length;
        }

        this.#index.liveHeights = liveHeights;
        this.#index.liveTotalHeight = liveTotal;

        for (let i = 0; i < this.#index.committedAnimated.length; i++) {
            this.#ensureCommittedRendered(this.#index.committedAnimated[i]!, width, false);
        }

        // Finding 52: re-measure only sparsely overridden open committed tool calls in O(1) + O(log N).
        for (const idx of this.#index.committedOverrides.keys()) {
            this.#ensureCommittedRendered(idx, width, false);
        }

        for (const key of [this.#prevSelectedKey, this.#selectedKey]) {
            if (key !== undefined) {
                const idx = this.#index.committedKeyToIndex.get(key);

                if (idx !== undefined) {
                    this.#ensureCommittedRendered(idx, width, false);
                }
            }
        }

        this.#prevSelectedKey = this.#selectedKey;

        for (const key of this.#expanded) {
            const idx = this.#index.committedKeyToIndex.get(key);

            if (idx !== undefined) {
                this.#ensureCommittedRendered(idx, width, false);
            }
        }

        this.#measureVisibleCommitted(width, liveTotal);

        const lines = createVirtualLines(
            () => this.#index.heights.total + this.#index.liveTotalHeight,
            (index) => this.#lineAt(index, width),
            () => this.#materializeAll(width),
        );

        this.#lastFrame = {
            width,
            committed: this.#index.committed,
            overrideVersion: this.#index.overrideVersion,
            live: this.#index.live,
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
