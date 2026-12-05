/**
 * The transcript view: caches the stable committed prefix independently of the live streaming tail,
 * virtualizes rendered lines via a prefix-summed height index so live tokens and spinner ticks cost O(live + viewport)
 * regardless of history length, opens/closes activity groups on demand, avoids JS argument-spread limits,
 * and supports entry selection, inline expand/fold, detail viewing, and keyboard navigation when focused.
 */
import { type Component, type Focusable } from "@earendil-works/pi-tui";
import { needsLeadingBlank } from "./entries.ts";
import type { Row } from "./row-helpers.ts";
import { theme, type TuiTheme } from "./theme.ts";
import {
    type CachedRow,
    isAnimatedRow,
    isExpandable,
    TranscriptRowCache,
} from "./transcript-cache.ts";
import {
    buildVirtualLineSource,
    handleTranscriptInput,
    isSameTranscriptFrame,
    materializeTranscriptLines,
    measureVisibleWindow,
    OpenGroupStore,
    type TranscriptFrameCache,
} from "./transcript-groups.ts";
import { TranscriptIndex } from "./transcript-index.ts";
import {
    asReadonlyLineArray,
    PagingScrollView,
    type RowBounds,
    type ScrollAnchor,
    type ViewportWindow,
    type VirtualLineSource,
} from "./transcript-virtual.ts";

export {
    isExpandable,
    PagingScrollView,
    type RowBounds,
    type ScrollAnchor,
    type ViewportWindow,
    type VirtualLineSource,
};

const EAGER_ROW_THRESHOLD = 80;

/** The rows of a session, drawn with stable-prefix caching and viewport line virtualization. */
export class TranscriptView implements Component, Focusable {
    focused = false;
    readonly #index = new TranscriptIndex();
    readonly #cache = new TranscriptRowCache();
    readonly #groups = new OpenGroupStore();
    #layoutWidth = 0;
    #expanded = new Set<string>();
    #selectedKey: string | undefined;
    #prevSelectedKey: string | undefined;
    #expandedVersion = 0;
    #lastFrame: TranscriptFrameCache | undefined;
    empty = "";
    me = "";
    multiplayer = false;
    tick = 0;
    activeTheme: TuiTheme | undefined;

    getViewport: () => ViewportWindow = () => ({
        scrollTop: 0,
        viewportHeight: 40,
        followingEnd: true,
    });

    onSelectChange: (bounds: RowBounds | undefined) => void = () => {};
    onToggleExpand: (row: Row, expanded: boolean) => void = () => {};
    onViewDetail: (row: Row) => void = () => {};
    onCopy: (row: Row) => void = () => {};
    onActionMenu: () => void = () => {};
    onScrollLines: (delta: number) => void = () => {};
    onScrollEdge: (edge: "start" | "end") => void = () => {};
    onJumpTurn: (direction: "prev" | "next") => void = () => {};
    onActivateSticky: () => void = () => {};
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

    rowAtLine(line: number): { index: number; offset: number } | undefined {
        return this.#index.rowAtLine(line);
    }

    indexOfKey(key: string): number {
        return this.#index.indexOfKey(key);
    }

    /** O(1) row lookup by key, falling back to hidden steps inside folded activity groups. */
    rowByKey(key: string): Row | undefined {
        return this.#index.rowByKey(key) ?? this.#groups.findStep(key);
    }

    get lineCount(): number {
        if (this.#index.rowCount === 0) {
            return this.empty === "" ? 0 : 2;
        }

        return this.#index.heights.total + this.#index.liveTotalHeight;
    }

    boundsForIndex(index: number): RowBounds | undefined {
        return this.#index.boundsForIndex(index, (i) => {
            if (this.#layoutWidth > 0) {
                this.#ensureCommittedRendered(i, this.#layoutWidth);
            }
        });
    }

    anchorAtLine(scrollTop: number): ScrollAnchor | undefined {
        return this.#index.anchorAtLine(scrollTop);
    }

    lineForAnchor(anchor: ScrollAnchor): number | undefined {
        return this.#index.lineForAnchor(anchor, (i) => {
            if (this.#layoutWidth > 0) {
                this.#ensureCommittedRendered(i, this.#layoutWidth);
            }
        });
    }

    #syncIndex(): void {
        const view = this.#groups.project();

        this.#index.setParts(
            view.committed,
            view.live,
            this.#cache,
            this.#layoutWidth,
            view.overrides,
            view.overrideVersion,
        );
    }

    /** Update the transcript from a stable `committed` prefix, sparse overrides, and `live` tail. */
    setParts(
        committed: readonly Row[],
        live: readonly Row[],
        committedOverrides?: ReadonlyMap<number, Row>,
        overrideVersion = 0,
    ): void {
        this.#lastFrame = undefined;
        this.#groups.setRaw(committed, live, committedOverrides, overrideVersion);
        this.#syncIndex();

        if (this.#selectedKey !== undefined && this.#index.indexOfKey(this.#selectedKey) === -1) {
            this.#selectedKey = undefined;
        }
    }

    resetSessionState(): void {
        this.#selectedKey = undefined;
        this.#prevSelectedKey = undefined;
        this.#groups.reset();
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

    selectIndex(index: number, notify = true): void {
        const total = this.rowCount;

        if (total === 0) {
            this.#selectedKey = undefined;
            this.#lastFrame = undefined;

            if (notify) {
                this.onSelectChange(undefined);
            }

            return;
        }

        const clamped = Math.max(0, Math.min(total - 1, index));

        this.#selectedKey = this.rowAt(clamped)!.key;
        this.#lastFrame = undefined;

        if (notify) {
            this.onSelectChange(this.boundsForIndex(clamped));
        }
    }

    /** Pre-measure a small neighborhood around a virtualized target before scrolling to it. */
    premeasureAround(index: number): void {
        if (this.#layoutWidth > 0 && index >= 0 && index < this.#index.committed.length) {
            const lo = Math.max(0, index - 6);
            const hi = Math.min(this.#index.committed.length - 1, index + 4);

            for (let i = lo; i <= hi; i++) {
                this.#ensureCommittedRendered(i, this.#layoutWidth, false);
            }
        }
    }

    /** Select `key`, automatically opening its parent activity group if `key` is a step inside a folded group. */
    selectKey(key: string): boolean {
        let idx = this.#index.indexOfKey(key);

        if (idx === -1) {
            const parentKey = this.#groups.findParentGroupKey(key);

            if (parentKey === undefined) {
                return false;
            }

            this.#setGroupOpen(parentKey, true);
            idx = this.#index.indexOfKey(key);

            if (idx === -1) {
                return false;
            }
        }

        this.premeasureAround(idx);
        this.selectIndex(idx);

        return true;
    }

    #selectStep(delta: -1 | 1): void {
        const total = this.rowCount;

        if (total === 0) {
            return;
        }

        const current = this.selectedIndex;

        this.selectIndex(current === -1 ? total - 1 : current + delta);
    }

    selectPrev(): void {
        this.#selectStep(-1);
    }

    selectNext(): void {
        this.#selectStep(1);
    }

    clearSelection(): void {
        if (this.#selectedKey !== undefined) {
            this.#selectedKey = undefined;
            this.#lastFrame = undefined;
        }
    }

    isGroupOpen(key: string): boolean {
        return this.#groups.openGroups.has(key);
    }

    isExpanded(key: string): boolean {
        return this.#groups.openGroups.has(key) || this.#expanded.has(key);
    }

    #setGroupOpen(groupKey: string, open: boolean): boolean {
        if (!this.#groups.setOpen(groupKey, open)) {
            return false;
        }

        this.#expandedVersion++;
        this.#lastFrame = undefined;
        this.#syncIndex();

        if (
            !open &&
            this.#selectedKey !== undefined &&
            this.#index.indexOfKey(this.#selectedKey) === -1
        ) {
            const groupIdx = this.#index.indexOfKey(groupKey);

            this.#selectedKey = groupIdx === -1 ? undefined : groupKey;
            this.onSelectChange(groupIdx === -1 ? undefined : this.boundsForIndex(groupIdx));
        }

        return true;
    }

    #toggleRowExpanded(row: Row): void {
        if (row.kind === "activity") {
            const nextOpen = !this.#groups.openGroups.has(row.key);

            this.#setGroupOpen(row.key, nextOpen);
            this.onToggleExpand(row, nextOpen);

            return;
        }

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

    /** Toggle open/expand on the currently selected row, or the newest expandable row if none selected. */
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
        handleTranscriptInput(data, {
            selectPrev: () => this.selectPrev(),
            selectNext: () => this.selectNext(),
            selectedRow: () => this.selectedRow(),
            rowByKey: (key) => this.rowByKey(key),
            isGroupOpen: (key) => this.#groups.openGroups.has(key),
            isInlineExpanded: (key) => this.#expanded.has(key),
            toggleRow: (row) => this.#toggleRowExpanded(row),
            closeGroup: (groupKey) => {
                const parent = this.rowByKey(groupKey);

                if (parent !== undefined && this.#setGroupOpen(groupKey, false)) {
                    this.onToggleExpand(parent, false);
                }
            },
            onViewDetail: (row) => this.onViewDetail(row),
            onCopy: (row) => this.onCopy(row),
            onActionMenu: () => this.onActionMenu(),
            onScrollLines: (delta) => this.onScrollLines(delta),
            onScrollEdge: (edge) => this.onScrollEdge(edge),
            onJumpTurn: (direction) => this.onJumpTurn(direction),
            onActivateSticky: () => this.onActivateSticky(),
            onLeave: () => this.onLeave(),
        });
    }

    invalidate(): void {
        this.#cache.clear();
        this.#layoutWidth = 0;
        this.#lastFrame = undefined;
    }

    #renderRow(row: Row, width: number, globalIndex: number): CachedRow {
        const expanded =
            row.kind === "activity"
                ? this.#groups.openGroups.has(row.key)
                : this.#expanded.has(row.key);
        const prev = globalIndex > 0 ? this.#index.rowAt(globalIndex - 1) : undefined;

        return this.#cache.render(row, width, {
            selected: row.key === this.#selectedKey,
            expanded,
            multiplayer: this.multiplayer,
            me: this.me,
            tick: this.tick,
            leadingBlank: needsLeadingBlank(prev, row),
            ...(this.activeTheme === undefined ? {} : { activeTheme: this.activeTheme }),
        });
    }

    #ensureCommittedRendered(index: number, width: number, notifyHeightChange = false): CachedRow {
        const drawn = this.#renderRow(this.#index.committedRowAt(index)!, width, index);
        const delta = this.#index.heights.setHeight(index, drawn.lines.length);

        if (delta !== 0 && notifyHeightChange) {
            this.onHeightChange?.();
        }

        return drawn;
    }

    #ensureCommittedByKey(key: string | undefined, width: number): void {
        if (key === undefined) {
            return;
        }

        const idx = this.#index.committedKeyToIndex.get(key);

        if (idx !== undefined) {
            this.#ensureCommittedRendered(idx, width, false);
        }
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
                const drawn = this.#renderRow(
                    this.#index.live[i]!,
                    width,
                    this.#index.committed.length + i,
                );

                return drawn.lines[rem] ?? "";
            }

            rem -= h;
        }

        return undefined;
    }

    #materializeAll(width: number): string[] {
        return materializeTranscriptLines(
            this.#index.committed.length,
            this.#index.live.length,
            (i) => this.#ensureCommittedRendered(i, width, false).lines,
            (i) =>
                this.#renderRow(this.#index.live[i]!, width, this.#index.committed.length + i)
                    .lines,
        );
    }

    materializeLines(width: number): string[] {
        this.render(width);

        return this.#materializeAll(width);
    }

    #createLineSource(width: number): VirtualLineSource {
        return buildVirtualLineSource(
            () => this.#index.heights.total + this.#index.liveTotalHeight,
            (index) => this.#lineAt(index, width),
            () => this.#materializeAll(width),
        );
    }

    #frameKey(width: number): Omit<TranscriptFrameCache, "hasAnimated" | "lines"> {
        return {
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
            activeTheme: this.activeTheme,
        };
    }

    #storeFrame(
        key: Omit<TranscriptFrameCache, "hasAnimated" | "lines">,
        hasAnimated: boolean,
        lines: readonly string[],
    ): readonly string[] {
        this.#lastFrame = { ...key, hasAnimated, lines };

        return lines;
    }

    #measureVisibleCommitted(width: number, liveTotal: number): void {
        measureVisibleWindow({
            committedLength: this.#index.committed.length,
            eagerThreshold: EAGER_ROW_THRESHOLD,
            liveTotal,
            viewport: this.getViewport(),
            rowAtLine: (line) => this.#index.heights.rowAtLine(line),
            measureRow: (i) => this.#ensureCommittedRendered(i, width, false).lines.length,
        });
    }

    render(width: number): readonly string[] {
        const last = this.#lastFrame;
        const key = this.#frameKey(width);

        if (isSameTranscriptFrame(last, key)) {
            return last.lines;
        }

        if (this.#index.rowCount === 0 && this.empty !== "") {
            const t = this.activeTheme ?? theme;

            return this.#storeFrame(key, false, ["", t.muted(`  ${this.empty}`)]);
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

            const drawn = this.#renderRow(row, width, this.#index.committed.length + i);

            liveHeights.push(drawn.lines.length);
            liveTotal += drawn.lines.length;
        }

        this.#index.liveHeights = liveHeights;
        this.#index.liveTotalHeight = liveTotal;

        for (let i = 0; i < this.#index.committedAnimated.length; i++) {
            this.#ensureCommittedRendered(this.#index.committedAnimated[i]!, width, false);
        }

        for (const idx of this.#index.committedOverrides.keys()) {
            this.#ensureCommittedRendered(idx, width, false);
        }

        this.#ensureCommittedByKey(this.#prevSelectedKey, width);
        this.#ensureCommittedByKey(this.#selectedKey, width);
        this.#prevSelectedKey = this.#selectedKey;

        for (const key of this.#groups.openGroups) {
            this.#ensureCommittedByKey(key, width);
        }

        for (const key of this.#expanded) {
            this.#ensureCommittedByKey(key, width);
        }

        this.#measureVisibleCommitted(width, liveTotal);

        return this.#storeFrame(
            key,
            hasAnimated,
            asReadonlyLineArray(this.#createLineSource(width)),
        );
    }
}
