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
    type Markdown,
    matchesKey,
    ScrollView,
} from "@earendil-works/pi-tui";
import { renderRow, type StreamingMarkdownCache } from "./entries.ts";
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

export interface ViewportWindow {
    scrollTop: number;
    viewportHeight: number;
    followingEnd: boolean;
}

/**
 * ScrollView subclass that drives earlier-entry paging from real scroll/layout changes (finding 16) and applies
 * post-layout reading anchors after `ScrollView.updateLayout` updates its content height (finding 17).
 */
export class PagingScrollView extends ScrollView {
    onScrollUp?: (userInitiated: boolean) => void;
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
            this.onScrollUp?.(true);
        }

        return result;
    }

    override scrollToStart(): void {
        this.#scrollSeq++;
        super.scrollToStart();
        this.onScrollUp?.(true);
    }

    override scrollToEnd(): void {
        this.#scrollSeq++;
        super.scrollToEnd();
    }

    override scrollTo(scrollTop: number, options?: { disableFollow?: boolean }): void {
        this.#scrollSeq++;
        super.scrollTo(scrollTop, options);

        if (scrollTop <= 6 && !this.isFollowingEnd) {
            this.onScrollUp?.(true);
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
            this.onScrollUp?.(false);
        }
    }
}

/** Whether a row can be opened/folded inline. */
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

            return a.text === o.text && a.output === o.output && a.truncated === o.truncated;
        }

        case "error": {
            const o = b as Extract<Row, { kind: "error" }>;

            return a.text === o.text;
        }
    }
}

function isAnimatedRow(row: Row): boolean {
    return (
        (row.kind === "call" && row.state === "running") || (row.kind === "thinking" && row.live)
    );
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

const BLOCK_SHIFT = 6;
const BLOCK_SIZE = 1 << BLOCK_SHIFT;
const ESTIMATED_ROW_HEIGHT = 2;
const EAGER_ROW_THRESHOLD = 80;

/**
 * Block-prefix-summed height index over committed rows:
 * - O(1) single-row height update
 * - O(1) rowStart(index) (sums <= 63 ints + block prefix)
 * - O(N/64 + 64) or O(log N) line -> row lookup
 */
class RowHeightIndex {
    #heights = new Int32Array(0);
    #blockSums = new Int32Array(0);
    #total = 0;

    get count(): number {
        return this.#heights.length;
    }

    get total(): number {
        return this.#total;
    }

    reset(count: number, initialHeight: (index: number) => number): void {
        const heights = new Int32Array(count);
        const blocks = (count + BLOCK_SIZE - 1) >> BLOCK_SHIFT;
        const blockSums = new Int32Array(blocks);
        let total = 0;

        for (let i = 0; i < count; i++) {
            const h = Math.max(1, initialHeight(i));

            heights[i] = h;
            blockSums[i >> BLOCK_SHIFT] = (blockSums[i >> BLOCK_SHIFT] ?? 0) + h;
            total += h;
        }

        this.#heights = heights;
        this.#blockSums = blockSums;
        this.#total = total;
    }

    heightOf(index: number): number {
        return this.#heights[index] ?? 0;
    }

    setHeight(index: number, nextHeight: number): number {
        const clamped = Math.max(1, nextHeight);
        const prev = this.#heights[index] ?? 0;
        const delta = clamped - prev;

        if (delta === 0) {
            return 0;
        }

        this.#heights[index] = clamped;
        this.#blockSums[index >> BLOCK_SHIFT] =
            (this.#blockSums[index >> BLOCK_SHIFT] ?? 0) + delta;
        this.#total += delta;

        return delta;
    }

    rowStart(index: number): number {
        const clamped = Math.max(0, Math.min(index, this.#heights.length));
        const block = clamped >> BLOCK_SHIFT;
        let sum = 0;

        for (let b = 0; b < block; b++) {
            sum += this.#blockSums[b]!;
        }

        const startInBlock = block << BLOCK_SHIFT;

        for (let i = startInBlock; i < clamped; i++) {
            sum += this.#heights[i]!;
        }

        return sum;
    }

    rowAtLine(line: number): { index: number; offset: number } | undefined {
        if (this.#heights.length === 0 || line < 0 || line >= this.#total) {
            return undefined;
        }

        let remaining = line;
        let block = 0;
        const numBlocks = this.#blockSums.length;

        while (block < numBlocks && remaining >= this.#blockSums[block]!) {
            remaining -= this.#blockSums[block]!;
            block++;
        }

        if (block >= numBlocks) {
            const last = this.#heights.length - 1;

            return { index: last, offset: Math.max(0, this.#heights[last]! - 1) };
        }

        const start = block << BLOCK_SHIFT;
        const end = Math.min(this.#heights.length, start + BLOCK_SIZE);

        for (let i = start; i < end; i++) {
            const h = this.#heights[i]!;

            if (remaining < h) {
                return { index: i, offset: remaining };
            }

            remaining -= h;
        }

        const last = end - 1;

        return { index: last, offset: Math.max(0, this.#heights[last]! - 1) };
    }
}

/**
 * Create a virtualized `readonly string[]` proxy so `pi-tui`'s `layout.js` reads `.length` in O(1) and `[lineIndex]`
 * only for visible viewport rows without allocating or concatenating all lines across 20,000+ entries.
 */
function createVirtualLines(
    getLength: () => number,
    getLine: (index: number) => string | undefined,
    materializeAll: () => string[],
): readonly string[] {
    const backing: string[] = [];

    return new Proxy(backing, {
        get(_target, prop, receiver) {
            if (prop === "length") {
                return getLength();
            }

            if (typeof prop === "string") {
                const index = Number(prop);

                if (Number.isInteger(index) && index >= 0 && String(index) === prop) {
                    return getLine(index);
                }

                switch (prop) {
                    case "at":
                        return (at: number) => {
                            const len = getLength();
                            const resolved = at < 0 ? len + at : at;

                            return resolved >= 0 && resolved < len ? getLine(resolved) : undefined;
                        };

                    case "slice":
                        return (start?: number, end?: number) => {
                            const len = getLength();
                            const s =
                                start === undefined
                                    ? 0
                                    : start < 0
                                      ? Math.max(0, len + start)
                                      : Math.min(len, start);
                            const e =
                                end === undefined
                                    ? len
                                    : end < 0
                                      ? Math.max(0, len + end)
                                      : Math.min(len, end);
                            const out: string[] = [];

                            for (let i = s; i < e; i++) {
                                out.push(getLine(i) ?? "");
                            }

                            return out;
                        };

                    case "join":
                        return (sep?: string) => materializeAll().join(sep);

                    case "map":
                        return <U>(fn: (value: string, idx: number, arr: string[]) => U) =>
                            materializeAll().map(fn);

                    case "filter":
                        return (fn: (value: string, idx: number, arr: string[]) => unknown) =>
                            materializeAll().filter(fn);

                    case "some":
                        return (fn: (value: string, idx: number, arr: string[]) => unknown) => {
                            const len = getLength();

                            for (let i = 0; i < len; i++) {
                                if (fn(getLine(i) ?? "", i, backing)) {
                                    return true;
                                }
                            }

                            return false;
                        };

                    case "every":
                        return (fn: (value: string, idx: number, arr: string[]) => unknown) => {
                            const len = getLength();

                            for (let i = 0; i < len; i++) {
                                if (!fn(getLine(i) ?? "", i, backing)) {
                                    return false;
                                }
                            }

                            return true;
                        };

                    case "includes":
                        return (search: string, fromIndex = 0) => {
                            const len = getLength();
                            const start = fromIndex < 0 ? Math.max(0, len + fromIndex) : fromIndex;

                            for (let i = start; i < len; i++) {
                                if (getLine(i) === search) {
                                    return true;
                                }
                            }

                            return false;
                        };

                    case "findIndex":
                        return (fn: (value: string, idx: number, arr: string[]) => unknown) => {
                            const len = getLength();

                            for (let i = 0; i < len; i++) {
                                if (fn(getLine(i) ?? "", i, backing)) {
                                    return i;
                                }
                            }

                            return -1;
                        };

                    case "find":
                        return (fn: (value: string, idx: number, arr: string[]) => unknown) => {
                            const len = getLength();

                            for (let i = 0; i < len; i++) {
                                const val = getLine(i) ?? "";

                                if (fn(val, i, backing)) {
                                    return val;
                                }
                            }

                            return undefined;
                        };

                    case "forEach":
                        return (fn: (value: string, idx: number, arr: string[]) => void) => {
                            const len = getLength();

                            for (let i = 0; i < len; i++) {
                                fn(getLine(i) ?? "", i, backing);
                            }
                        };

                    case "reduce":
                        return (...args: unknown[]) =>
                            (materializeAll().reduce as (...a: unknown[]) => unknown)(...args);

                    default:
                        break;
                }
            }

            if (prop === Symbol.iterator) {
                return function* () {
                    const all = materializeAll();

                    for (let i = 0; i < all.length; i++) {
                        yield all[i]!;
                    }
                };
            }

            return Reflect.get(backing, prop, receiver);
        },
        has(_target, prop) {
            if (typeof prop === "string") {
                const index = Number(prop);

                if (Number.isInteger(index) && index >= 0 && String(index) === prop) {
                    return index < getLength();
                }
            }

            return prop in backing;
        },
    });
}

/** The rows of a session, drawn with stable-prefix caching and viewport line virtualization. */
export class TranscriptView implements Component, Focusable {
    focused = false;
    #committed: readonly Row[] = [];
    #live: readonly Row[] = [];
    #allRowsCache: readonly Row[] | undefined;
    #committedKeyToIndex = new Map<string, number>();
    #committedEntryIdToIndex = new Map<number, number>();
    #committedAnimated: number[] = [];
    #heights = new RowHeightIndex();
    #liveHeights: number[] = [];
    #liveTotalHeight = 0;
    #layoutWidth = 0;
    #drawn = new Map<string, CachedRow>();
    #markdown = new Map<string, Markdown>();
    #streamingMarkdown = new Map<string, StreamingMarkdownCache>();
    #expanded = new Set<string>();
    #selectedKey: string | undefined;
    #prevSelectedKey: string | undefined;
    #expandedVersion = 0;
    #lastFrame:
        | {
              width: number;
              committed: readonly Row[];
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
        return this.#committed.length + this.#live.length;
    }

    get rows(): readonly Row[] {
        if (this.#live.length === 0) {
            return this.#committed;
        }

        if (this.#allRowsCache === undefined) {
            const combined: Row[] = [];

            for (let i = 0; i < this.#committed.length; i++) {
                combined.push(this.#committed[i]!);
            }

            for (let i = 0; i < this.#live.length; i++) {
                combined.push(this.#live[i]!);
            }

            this.#allRowsCache = combined;
        }

        return this.#allRowsCache;
    }

    rowAt(index: number): Row | undefined {
        if (index < 0) {
            return undefined;
        }

        if (index < this.#committed.length) {
            return this.#committed[index];
        }

        return this.#live[index - this.#committed.length];
    }

    /** Total line count of the most recent render. */
    get lineCount(): number {
        if (this.#committed.length === 0 && this.#live.length === 0) {
            return this.empty === "" ? 0 : 2;
        }

        return this.#heights.total + this.#liveTotalHeight;
    }

    /** Bounds of row `index` in the current layout. */
    boundsForIndex(index: number): RowBounds | undefined {
        const total = this.rowCount;

        if (index < 0 || index >= total) {
            return undefined;
        }

        if (index < this.#committed.length) {
            if (this.#layoutWidth > 0) {
                this.#ensureCommittedRendered(index, this.#layoutWidth);
            }

            const start = this.#heights.rowStart(index);

            return { start, end: start + this.#heights.heightOf(index) };
        }

        let start = this.#heights.total;
        const liveIdx = index - this.#committed.length;

        for (let i = 0; i < liveIdx; i++) {
            start += this.#liveHeights[i] ?? 1;
        }

        return { start, end: start + (this.#liveHeights[liveIdx] ?? 1) };
    }

    /** Capture a stable reading anchor (entry ID + row key + intra-row line offset) for `scrollTop`. */
    anchorAtLine(scrollTop: number): ScrollAnchor | undefined {
        const total = this.rowCount;

        if (total === 0) {
            return undefined;
        }

        const clampedTop = Math.max(0, scrollTop);
        let index: number;
        let intraOffset: number;

        if (clampedTop < this.#heights.total) {
            const found = this.#heights.rowAtLine(clampedTop);

            if (found === undefined) {
                return undefined;
            }

            index = found.index;
            intraOffset = found.offset;
        } else {
            let rem = clampedTop - this.#heights.total;

            index = total - 1;
            intraOffset = 0;

            for (let i = 0; i < this.#live.length; i++) {
                const h = this.#liveHeights[i] ?? 1;

                if (rem < h) {
                    index = this.#committed.length + i;
                    intraOffset = rem;
                    break;
                }

                rem -= h;
            }
        }

        // Skip synthetic earlier-entries banner when anchoring so prepending earlier pages stays on the first real row.
        if (this.rowAt(index)?.key === "earlier:banner" && index + 1 < total) {
            index++;
            intraOffset = 0;
        }

        const row = this.rowAt(index)!;
        const entryId = "entryId" in row ? row.entryId : undefined;

        return {
            rowKey: row.key,
            ...(entryId === undefined ? {} : { entryId }),
            intraOffset: Math.max(0, intraOffset),
        };
    }

    /** Resolve `anchor` back to a line offset in the current rendered layout, or `undefined` if not loaded. */
    lineForAnchor(anchor: ScrollAnchor): number | undefined {
        let index = this.#indexOfKey(anchor.rowKey);

        if (index === -1 && anchor.entryId !== undefined) {
            const byEntry = this.#committedEntryIdToIndex.get(anchor.entryId);

            if (byEntry !== undefined) {
                index = byEntry;
            } else {
                for (let i = 0; i < this.#live.length; i++) {
                    const row = this.#live[i]!;

                    if ("entryId" in row && row.entryId === anchor.entryId) {
                        index = this.#committed.length + i;
                        break;
                    }
                }
            }
        }

        if (index === -1) {
            return undefined;
        }

        const bounds = this.boundsForIndex(index);

        if (bounds === undefined) {
            return undefined;
        }

        const span = Math.max(1, bounds.end - bounds.start);

        return bounds.start + Math.min(anchor.intraOffset, span - 1);
    }

    #indexOfKey(key: string): number {
        const committedIdx = this.#committedKeyToIndex.get(key);

        if (committedIdx !== undefined) {
            return committedIdx;
        }

        for (let i = 0; i < this.#live.length; i++) {
            if (this.#live[i]!.key === key) {
                return this.#committed.length + i;
            }
        }

        return -1;
    }

    /**
     * Update the transcript from a stable `committed` prefix and a small `live` tail (finding 20).
     * When `committed` keeps its reference identity, no committed rows or height indices are rebuilt.
     */
    setParts(committed: readonly Row[], live: readonly Row[]): void {
        const committedChanged = committed !== this.#committed;
        const prevLive = this.#live;

        this.#live = live;
        this.#allRowsCache = undefined;
        this.#lastFrame = undefined;

        if (committedChanged) {
            this.#committed = committed;
            this.#rebuildCommittedIndex();
            this.#pruneStaleCache();
        } else if (prevLive.length > 0) {
            // Live-only fast path: prune only keys from the previous live tail that disappeared.
            const liveKeys = new Set(live.map((row) => row.key));

            for (const row of prevLive) {
                if (!liveKeys.has(row.key) && !this.#committedKeyToIndex.has(row.key)) {
                    this.#drawn.delete(row.key);
                    this.#markdown.delete(row.key);
                    this.#streamingMarkdown.delete(row.key);
                }
            }
        }

        if (this.#selectedKey !== undefined && this.#indexOfKey(this.#selectedKey) === -1) {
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

    #rebuildCommittedIndex(): void {
        this.#committedKeyToIndex.clear();
        this.#committedEntryIdToIndex.clear();
        this.#committedAnimated = [];

        for (let i = 0; i < this.#committed.length; i++) {
            const row = this.#committed[i]!;

            this.#committedKeyToIndex.set(row.key, i);

            if (
                "entryId" in row &&
                row.entryId !== undefined &&
                !this.#committedEntryIdToIndex.has(row.entryId)
            ) {
                this.#committedEntryIdToIndex.set(row.entryId, i);
            }

            if (isAnimatedRow(row)) {
                this.#committedAnimated.push(i);
            }
        }

        this.#resetHeightsForWidth(this.#layoutWidth);
    }

    #resetHeightsForWidth(width: number): void {
        this.#heights.reset(this.#committed.length, (i) => {
            if (width <= 0) {
                return ESTIMATED_ROW_HEIGHT;
            }

            const row = this.#committed[i]!;
            const cached = this.#drawn.get(row.key);

            if (cached !== undefined && cached.width === width) {
                return cached.lines.length;
            }

            return ESTIMATED_ROW_HEIGHT;
        });
    }

    #pruneStaleCache(): void {
        const liveKeys = new Set(this.#live.map((row) => row.key));

        for (const key of this.#drawn.keys()) {
            if (!this.#committedKeyToIndex.has(key) && !liveKeys.has(key)) {
                this.#drawn.delete(key);
                this.#markdown.delete(key);
                this.#streamingMarkdown.delete(key);
            }
        }
    }

    /** Reset selection and expanded state when switching sessions. */
    resetSessionState(): void {
        this.#selectedKey = undefined;
        this.#prevSelectedKey = undefined;
        this.#expanded.clear();
        this.#expandedVersion++;
        this.#committed = [];
        this.#live = [];
        this.#allRowsCache = undefined;
        this.#committedKeyToIndex.clear();
        this.#committedEntryIdToIndex.clear();
        this.#committedAnimated = [];
        this.#heights.reset(0, () => 1);
        this.#liveHeights = [];
        this.#liveTotalHeight = 0;
        this.#drawn.clear();
        this.#markdown.clear();
        this.#streamingMarkdown.clear();
        this.#lastFrame = undefined;
    }

    get selectedIndex(): number {
        if (this.#selectedKey === undefined) {
            return -1;
        }

        return this.#indexOfKey(this.#selectedKey);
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
        const idx = this.#indexOfKey(key);

        if (idx === -1) {
            return false;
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

        if (current === -1) {
            this.selectIndex(total - 1);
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
                const nowExpanded = !this.#expanded.has(row.key);

                if (nowExpanded) {
                    this.#expanded.add(row.key);
                } else {
                    this.#expanded.delete(row.key);
                }

                this.#expandedVersion++;
                this.#lastFrame = undefined;
                this.onToggleExpand(row, nowExpanded);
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
        this.#drawn.clear();
        this.#markdown.clear();
        this.#streamingMarkdown.clear();
        this.#layoutWidth = 0;
        this.#lastFrame = undefined;
    }

    #renderRowCached(row: Row, width: number): CachedRow {
        const selected = row.key === this.#selectedKey;
        const expanded = this.#expanded.has(row.key);
        const tick = isAnimatedRow(row) ? this.tick : 0;
        const drawn = this.#drawn.get(row.key);

        if (
            drawn !== undefined &&
            drawn.width === width &&
            drawn.selected === selected &&
            drawn.expanded === expanded &&
            drawn.multiplayer === this.multiplayer &&
            drawn.me === this.me &&
            drawn.tick === tick &&
            sameRowContent(drawn.row, row)
        ) {
            return drawn;
        }

        const next: CachedRow = {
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
                streamingMarkdownCache: this.#streamingMarkdown,
                selected,
                expanded,
                tick,
            }),
        };

        this.#drawn.set(row.key, next);

        return next;
    }

    #ensureCommittedRendered(index: number, width: number, notifyHeightChange = false): CachedRow {
        const row = this.#committed[index]!;
        const drawn = this.#renderRowCached(row, width);
        const delta = this.#heights.setHeight(index, drawn.lines.length);

        if (delta !== 0 && notifyHeightChange) {
            this.onHeightChange?.();
        }

        return drawn;
    }

    #lineAt(lineIndex: number, width: number): string | undefined {
        const committedTotal = this.#heights.total;

        if (lineIndex < 0) {
            return undefined;
        }

        if (lineIndex < committedTotal) {
            const found = this.#heights.rowAtLine(lineIndex);

            if (found === undefined) {
                return undefined;
            }

            const drawn = this.#ensureCommittedRendered(found.index, width, true);

            return drawn.lines[found.offset] ?? "";
        }

        let rem = lineIndex - committedTotal;

        for (let i = 0; i < this.#live.length; i++) {
            const h = this.#liveHeights[i] ?? 0;

            if (rem < h) {
                const drawn = this.#renderRowCached(this.#live[i]!, width);

                return drawn.lines[rem] ?? "";
            }

            rem -= h;
        }

        return undefined;
    }

    #materializeAll(width: number): string[] {
        const out: string[] = [];

        for (let i = 0; i < this.#committed.length; i++) {
            const drawn = this.#ensureCommittedRendered(i, width, false);

            for (let j = 0; j < drawn.lines.length; j++) {
                out.push(drawn.lines[j]!);
            }
        }

        for (let i = 0; i < this.#live.length; i++) {
            const drawn = this.#renderRowCached(this.#live[i]!, width);

            for (let j = 0; j < drawn.lines.length; j++) {
                out.push(drawn.lines[j]!);
            }
        }

        return out;
    }

    render(width: number): readonly string[] {
        const last = this.#lastFrame;

        if (
            last !== undefined &&
            last.width === width &&
            last.committed === this.#committed &&
            last.live === this.#live &&
            last.selectedKey === this.#selectedKey &&
            last.expandedVersion === this.#expandedVersion &&
            last.multiplayer === this.multiplayer &&
            last.me === this.me &&
            last.empty === this.empty &&
            (!last.hasAnimated || last.tick === this.tick)
        ) {
            return last.lines;
        }

        if (this.#committed.length === 0 && this.#live.length === 0 && this.empty !== "") {
            const lines = ["", theme.muted(`  ${this.empty}`)];

            this.#lastFrame = {
                width,
                committed: this.#committed,
                live: this.#live,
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
            this.#resetHeightsForWidth(width);
        }

        let hasAnimated = this.#committedAnimated.length > 0;

        // 1. Render the live tail (always small: 0–5 rows).
        const liveHeights: number[] = [];
        let liveTotal = 0;

        for (let i = 0; i < this.#live.length; i++) {
            const row = this.#live[i]!;

            if (isAnimatedRow(row)) {
                hasAnimated = true;
            }

            const drawn = this.#renderRowCached(row, width);

            liveHeights.push(drawn.lines.length);
            liveTotal += drawn.lines.length;
        }

        this.#liveHeights = liveHeights;
        this.#liveTotalHeight = liveTotal;

        // 2. Re-render any animated committed rows (open running calls).
        for (let i = 0; i < this.#committedAnimated.length; i++) {
            this.#ensureCommittedRendered(this.#committedAnimated[i]!, width, false);
        }

        // 3. Re-render newly selected / previously selected / expanded committed rows so heights stay exact.
        for (const key of [this.#prevSelectedKey, this.#selectedKey]) {
            if (key !== undefined) {
                const idx = this.#committedKeyToIndex.get(key);

                if (idx !== undefined) {
                    this.#ensureCommittedRendered(idx, width, false);
                }
            }
        }

        this.#prevSelectedKey = this.#selectedKey;

        for (const key of this.#expanded) {
            const idx = this.#committedKeyToIndex.get(key);

            if (idx !== undefined) {
                this.#ensureCommittedRendered(idx, width, false);
            }
        }

        // 4. Measure committed rows: eagerly for small transcripts (<= 80 rows), or ONLY the visible viewport window
        // for large transcripts (500–20,000+ rows) so streaming never pays for off-screen history.
        if (this.#committed.length <= EAGER_ROW_THRESHOLD) {
            for (let i = 0; i < this.#committed.length; i++) {
                this.#ensureCommittedRendered(i, width, false);
            }
        } else {
            const vp = this.getViewport();
            const budget = Math.max(vp.viewportHeight + 10, 32);

            if (vp.followingEnd) {
                let covered = liveTotal;

                for (let i = this.#committed.length - 1; i >= 0 && covered < budget; i--) {
                    const drawn = this.#ensureCommittedRendered(i, width, false);

                    covered += drawn.lines.length;
                }
            } else {
                const startLine = Math.max(0, vp.scrollTop - 4);
                const startFound = this.#heights.rowAtLine(startLine);
                let i = startFound?.index ?? 0;
                let covered = 0;

                while (i < this.#committed.length && covered < budget) {
                    const drawn = this.#ensureCommittedRendered(i, width, false);

                    covered += drawn.lines.length;
                    i++;
                }
            }
        }

        const lines = createVirtualLines(
            () => this.#heights.total + this.#liveTotalHeight,
            (index) => this.#lineAt(index, width),
            () => this.#materializeAll(width),
        );

        this.#lastFrame = {
            width,
            committed: this.#committed,
            live: this.#live,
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
