/**
 * Virtualized transcript viewport primitives: `PagingScrollView`, `RowHeightIndex` (O(1) prefix-summed block height
 * table), and `asReadonlyLineArray` (O(1) `readonly string[]` adapter so streaming never concatenates 20,000+ entries).
 */
import { ScrollView } from "@earendil-works/pi-tui";

export interface RowBounds {
    start: number;
    end: number;
}

/** Stable reading anchor inside a transcript: entry identity + intra-entry line offset. */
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
 * ScrollView subclass that drives earlier-entry paging from real scroll/layout changes, distinguishes
 * explicit user scroll from layout passes, and applies post-layout reading anchors.
 */
export class PagingScrollView extends ScrollView {
    onScrollUp?: (userInitiated: boolean) => void;
    onScrollChange?: () => void;
    onAfterLayout?: () => void;
    #scrollSeq = 0;

    get scrollSeq(): number {
        return this.#scrollSeq;
    }

    /** Programmatically restore an anchor offset without invalidating user-scroll tracking. */
    scrollToAnchor(line: number): void {
        super.scrollTo(line, { disableFollow: true });
        this.onScrollChange?.();
    }

    override scrollBy(lines: number): number {
        this.#scrollSeq++;
        const result = super.scrollBy(lines);

        this.onScrollChange?.();

        if (lines < 0) {
            this.onScrollUp?.(true);
        }

        return result;
    }

    override scrollToStart(): void {
        this.#scrollSeq++;
        super.scrollToStart();
        this.onScrollChange?.();
        this.onScrollUp?.(true);
    }

    override scrollToEnd(): void {
        this.#scrollSeq++;
        super.scrollToEnd();
        this.onScrollChange?.();
    }

    override scrollTo(scrollTop: number, options?: { disableFollow?: boolean }): void {
        this.#scrollSeq++;
        super.scrollTo(scrollTop, options);
        this.onScrollChange?.();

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

const BLOCK_SHIFT = 6;
const BLOCK_SIZE = 1 << BLOCK_SHIFT;

/**
 * Block-prefix-summed height index over committed rows:
 * - O(1) single-row height update
 * - O(1) rowStart(index) (sums <= 63 ints + block prefix)
 * - Fast line -> row lookup
 */
export class RowHeightIndex {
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

/** Narrow line-source contract consumed by `TranscriptView`, `SubagentTranscriptOverlay`, and the pi-tui adapter. */
export interface VirtualLineSource {
    readonly length: number;
    lineAt(index: number): string | undefined;
    slice(start?: number, end?: number): string[];
    materialize(): string[];
}

/**
 * Narrow adapter exposing a `VirtualLineSource` as the minimal `readonly string[]` surface that `@earendil-works/pi-tui`'s
 * `layout.js` and `tui-alt-screen.js` consume (`.length`, `[index]`, `.slice`, and `[Symbol.iterator]`).
 * Heavy full-history reads must go through the explicit `source.materialize()` operation rather than Proxy array traps.
 */
export function asReadonlyLineArray(source: VirtualLineSource): readonly string[] {
    return new Proxy([] as string[], {
        get(_target, prop) {
            if (prop === "length") {
                return source.length;
            }

            if (prop === "slice") {
                return (start?: number, end?: number) => source.slice(start, end);
            }

            if (prop === Symbol.iterator) {
                return function* () {
                    const all = source.materialize();

                    for (let i = 0; i < all.length; i++) {
                        yield all[i]!;
                    }
                };
            }

            if (typeof prop === "string") {
                const index = Number(prop);

                if (Number.isInteger(index) && index >= 0 && String(index) === prop) {
                    return source.lineAt(index);
                }
            }

            return undefined;
        },
        has(_target, prop) {
            if (typeof prop === "string") {
                const index = Number(prop);

                if (Number.isInteger(index) && index >= 0 && String(index) === prop) {
                    return index < source.length;
                }
            }

            return prop === "length" || prop === "slice";
        },
    });
}
