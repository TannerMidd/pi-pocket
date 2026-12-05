/**
 * Row storage, lookup indexes, height Fenwick tree, and scroll anchor resolution for `TranscriptView`.
 */
import type { Row } from "./row-helpers.ts";
import { isAnimatedRow, type TranscriptRowCache } from "./transcript-cache.ts";
import { type RowBounds, RowHeightIndex, type ScrollAnchor } from "./transcript-virtual.ts";

const ESTIMATED_ROW_HEIGHT = 2;

/** Maintains committed/live rows, O(1) key & entryId lookup, prefix-summed heights, and scroll anchors. */
export class TranscriptIndex {
    committed: readonly Row[] = [];
    committedOverrides: ReadonlyMap<number, Row> = new Map();
    overrideVersion = 0;
    live: readonly Row[] = [];
    readonly committedKeyToIndex = new Map<string, number>();
    readonly committedEntryIdToIndex = new Map<number, number>();
    committedAnimated: number[] = [];
    readonly heights = new RowHeightIndex();
    liveHeights: number[] = [];
    liveTotalHeight = 0;
    #allRowsCache: readonly Row[] | undefined;

    get rowCount(): number {
        return this.committed.length + this.live.length;
    }

    committedRowAt(index: number): Row | undefined {
        return this.committedOverrides.get(index) ?? this.committed[index];
    }

    get rows(): readonly Row[] {
        if (this.live.length === 0 && this.committedOverrides.size === 0) {
            return this.committed;
        }

        if (this.#allRowsCache === undefined) {
            const combined: Row[] = [];

            for (let i = 0; i < this.committed.length; i++) {
                combined.push(this.committedRowAt(i)!);
            }

            for (let i = 0; i < this.live.length; i++) {
                combined.push(this.live[i]!);
            }

            this.#allRowsCache = combined;
        }

        return this.#allRowsCache;
    }

    rowAt(index: number): Row | undefined {
        if (index < 0) {
            return undefined;
        }

        if (index < this.committed.length) {
            return this.committedRowAt(index);
        }

        return this.live[index - this.committed.length];
    }

    rowByKey(key: string): Row | undefined {
        const idx = this.indexOfKey(key);

        return idx === -1 ? undefined : this.rowAt(idx);
    }

    indexOfKey(key: string): number {
        const committedIdx = this.committedKeyToIndex.get(key);

        if (committedIdx !== undefined) {
            return committedIdx;
        }

        for (let i = 0; i < this.live.length; i++) {
            if (this.live[i]!.key === key) {
                return this.committed.length + i;
            }
        }

        return -1;
    }

    /** Bounds of row `index` in the current layout, rendering committed row on demand if `ensureCommitted` is given. */
    boundsForIndex(index: number, ensureCommitted?: (i: number) => void): RowBounds | undefined {
        const total = this.rowCount;

        if (index < 0 || index >= total) {
            return undefined;
        }

        if (index < this.committed.length) {
            ensureCommitted?.(index);
            const start = this.heights.rowStart(index);

            return { start, end: start + this.heights.heightOf(index) };
        }

        let start = this.heights.total;
        const liveIdx = index - this.committed.length;

        for (let i = 0; i < liveIdx; i++) {
            start += this.liveHeights[i] ?? 1;
        }

        return { start, end: start + (this.liveHeights[liveIdx] ?? 1) };
    }

    /** Locate the row index and intra-row line offset covering `line` across committed and live rows. */
    rowAtLine(line: number): { index: number; offset: number } | undefined {
        const total = this.rowCount;

        if (total === 0) {
            return undefined;
        }

        const clamped = Math.max(0, line);

        if (clamped < this.heights.total) {
            return this.heights.rowAtLine(clamped);
        }

        let rem = clamped - this.heights.total;

        for (let i = 0; i < this.live.length; i++) {
            const h = this.liveHeights[i] ?? 1;

            if (rem < h) {
                return { index: this.committed.length + i, offset: rem };
            }

            rem -= h;
        }

        const lastIdx = total - 1;
        const lastHeight =
            lastIdx < this.committed.length
                ? this.heights.heightOf(lastIdx)
                : (this.liveHeights[lastIdx - this.committed.length] ?? 1);

        return { index: lastIdx, offset: Math.max(0, lastHeight - 1) };
    }

    /** Capture a stable reading anchor (entry ID + row key + intra-row line offset) for `scrollTop`. */
    anchorAtLine(scrollTop: number): ScrollAnchor | undefined {
        const total = this.rowCount;
        const found = this.rowAtLine(scrollTop);

        if (found === undefined) {
            return undefined;
        }

        let index = found.index;
        let intraOffset = found.offset;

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
    lineForAnchor(anchor: ScrollAnchor, ensureCommitted?: (i: number) => void): number | undefined {
        let index = this.indexOfKey(anchor.rowKey);

        if (index === -1 && anchor.entryId !== undefined) {
            const byEntry = this.committedEntryIdToIndex.get(anchor.entryId);

            if (byEntry !== undefined) {
                index = byEntry;
            } else {
                for (let i = 0; i < this.live.length; i++) {
                    const row = this.live[i]!;

                    if ("entryId" in row && row.entryId === anchor.entryId) {
                        index = this.committed.length + i;
                        break;
                    }
                }
            }
        }

        if (index === -1) {
            return undefined;
        }

        const bounds = this.boundsForIndex(index, ensureCommitted);

        if (bounds === undefined) {
            return undefined;
        }

        const span = Math.max(1, bounds.end - bounds.start);

        return bounds.start + Math.min(anchor.intraOffset, span - 1);
    }

    /** Update committed/live rows and prune stale cache entries (O(1) on live-only or sparse open-call deltas). */
    setParts(
        committed: readonly Row[],
        live: readonly Row[],
        cache: TranscriptRowCache,
        layoutWidth: number,
        committedOverrides?: ReadonlyMap<number, Row>,
        overrideVersion = 0,
    ): void {
        const committedChanged = committed !== this.committed;
        const prevLive = this.live;

        this.live = live;
        this.#allRowsCache = undefined;

        if (committedChanged) {
            this.committed = committed;
            this.committedOverrides =
                committedOverrides === undefined ? new Map() : new Map(committedOverrides);
            this.overrideVersion = overrideVersion;
            this.#rebuildCommittedIndex(cache, layoutWidth);
            cache.pruneExcept(this.committedKeyToIndex, new Set(this.live.map((row) => row.key)));
        } else {
            if (committedOverrides !== undefined && overrideVersion !== this.overrideVersion) {
                const animatedSet = new Set(this.committedAnimated);

                for (const idx of this.committedOverrides.keys()) {
                    if (!committedOverrides.has(idx)) {
                        const base = this.committed[idx];

                        if (base !== undefined && isAnimatedRow(base)) {
                            animatedSet.add(idx);
                        } else {
                            animatedSet.delete(idx);
                        }
                    }
                }

                for (const [idx, row] of committedOverrides) {
                    if (isAnimatedRow(row)) {
                        animatedSet.add(idx);
                    } else {
                        animatedSet.delete(idx);
                    }
                }

                this.committedAnimated = [...animatedSet];
                this.committedOverrides = new Map(committedOverrides);
                this.overrideVersion = overrideVersion;
            }

            if (prevLive.length > 0) {
                const liveKeys = new Set(live.map((row) => row.key));

                for (const row of prevLive) {
                    if (!liveKeys.has(row.key) && !this.committedKeyToIndex.has(row.key)) {
                        cache.deleteKey(row.key);
                    }
                }
            }
        }
    }

    #rebuildCommittedIndex(cache: TranscriptRowCache, layoutWidth: number): void {
        this.committedKeyToIndex.clear();
        this.committedEntryIdToIndex.clear();
        this.committedAnimated = [];

        for (let i = 0; i < this.committed.length; i++) {
            const row = this.committedRowAt(i)!;

            this.committedKeyToIndex.set(row.key, i);

            if (row.kind === "activity") {
                for (let j = 0; j < row.entryIds.length; j++) {
                    const id = row.entryIds[j]!;

                    if (!this.committedEntryIdToIndex.has(id)) {
                        this.committedEntryIdToIndex.set(id, i);
                    }
                }
            } else if (
                "entryId" in row &&
                row.entryId !== undefined &&
                !this.committedEntryIdToIndex.has(row.entryId)
            ) {
                this.committedEntryIdToIndex.set(row.entryId, i);
            }

            if (isAnimatedRow(row)) {
                this.committedAnimated.push(i);
            }
        }

        this.resetHeightsForWidth(layoutWidth, cache);
    }

    resetHeightsForWidth(width: number, cache: TranscriptRowCache): void {
        this.heights.reset(this.committed.length, (i) => {
            if (width <= 0) {
                return ESTIMATED_ROW_HEIGHT;
            }

            return cache.cachedHeight(this.committedRowAt(i)!.key, width) ?? ESTIMATED_ROW_HEIGHT;
        });
    }

    reset(): void {
        this.committed = [];
        this.committedOverrides = new Map();
        this.overrideVersion = 0;
        this.live = [];
        this.#allRowsCache = undefined;
        this.committedKeyToIndex.clear();
        this.committedEntryIdToIndex.clear();
        this.committedAnimated = [];
        this.heights.reset(0, () => 1);
        this.liveHeights = [];
        this.liveTotalHeight = 0;
    }
}
