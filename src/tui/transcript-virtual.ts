/**
 * Virtualized transcript viewport primitives: `PagingScrollView`, `RowHeightIndex` (O(1) prefix-summed block height
 * table), and `createVirtualLines` (O(1) `readonly string[]` proxy so streaming never concatenates 20,000+ entries).
 */
import { ScrollView } from "@earendil-works/pi-tui";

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
 * ScrollView subclass that drives earlier-entry paging from real scroll/layout changes (finding 16), distinguishes
 * explicit user scroll from layout passes (finding 43), and applies post-layout reading anchors (finding 17).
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

/**
 * Create a virtualized `readonly string[]` proxy so `pi-tui`'s `layout.js` reads `.length` in O(1) and `[lineIndex]`
 * only for visible viewport rows without allocating or concatenating all lines across 20,000+ entries.
 */
export function createVirtualLines(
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
