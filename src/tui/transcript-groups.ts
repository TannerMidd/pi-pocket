/**
 * Open-group flattening, hidden-step lookup, focused transcript key handling, and virtual line-source helpers
 * extracted from `transcript.ts`.
 */
import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";
import type { ActivityStepRow, Row } from "./row-helpers.ts";
import type { TuiTheme } from "./theme.ts";
import { isExpandable } from "./transcript-cache.ts";
import type { ViewportWindow, VirtualLineSource } from "./transcript-virtual.ts";

/** Splice child steps right after any open non-lone-thought `activity` group. */
export function expandRowList(
    rows: readonly Row[],
    openGroups: ReadonlySet<string>,
    overrides?: ReadonlyMap<number, Row>,
): Row[] {
    const out: Row[] = [];

    for (let i = 0; i < rows.length; i++) {
        const row = overrides?.get(i) ?? rows[i]!;

        out.push(row);

        if (row.kind === "activity" && !row.loneThought && openGroups.has(row.key)) {
            for (let j = 0; j < row.steps.length; j++) {
                out.push(row.steps[j]!);
            }
        }
    }

    return out;
}

/** Find the parent `activity` group key containing `stepKey`, searching live rows first then committed rows. */
export function findParentGroupKeyForStep(
    committed: readonly Row[],
    overrides: ReadonlyMap<number, Row>,
    live: readonly Row[],
    stepKey: string,
): string | undefined {
    const scan = (row: Row): string | undefined => {
        if (row.kind !== "activity") {
            return undefined;
        }

        for (let j = 0; j < row.steps.length; j++) {
            if (row.steps[j]!.key === stepKey) {
                return row.key;
            }
        }

        return undefined;
    };

    for (let i = live.length - 1; i >= 0; i--) {
        const found = scan(live[i]!);

        if (found !== undefined) {
            return found;
        }
    }

    for (let i = committed.length - 1; i >= 0; i--) {
        const found = scan(overrides.get(i) ?? committed[i]!);

        if (found !== undefined) {
            return found;
        }
    }

    return undefined;
}

/** Fallback lookup for a step inside a folded `activity` group (used by DetailOverlay and copy). */
export function findStepInGroups(
    committed: readonly Row[],
    overrides: ReadonlyMap<number, Row>,
    live: readonly Row[],
    key: string,
): ActivityStepRow | undefined {
    const scan = (row: Row): ActivityStepRow | undefined => {
        if (row.kind !== "activity") {
            return undefined;
        }

        for (let j = 0; j < row.steps.length; j++) {
            const step = row.steps[j]!;

            if (step.key === key) {
                return step;
            }
        }

        return undefined;
    };

    for (let i = live.length - 1; i >= 0; i--) {
        const found = scan(live[i]!);

        if (found !== undefined) {
            return found;
        }
    }

    for (let i = committed.length - 1; i >= 0; i--) {
        const found = scan(overrides.get(i) ?? committed[i]!);

        if (found !== undefined) {
            return found;
        }
    }

    return undefined;
}

export interface TranscriptInputHost {
    selectPrev(): void;
    selectNext(): void;
    selectedRow(): Row | undefined;
    rowByKey(key: string): Row | undefined;
    isGroupOpen(key: string): boolean;
    isInlineExpanded(key: string): boolean;
    toggleRow(row: Row): void;
    closeGroup(groupKey: string): void;
    onViewDetail(row: Row): void;
    onCopy(row: Row): void;
    onActionMenu(): void;
    onScrollLines(delta: number): void;
    onScrollEdge(edge: "start" | "end"): void;
    onJumpTurn?(direction: "prev" | "next"): void;
    onActivateSticky?(): void;
    onLeave(): void;
}

/** Route focused transcript keystrokes (selection, group open/close via Enter/→/←, step detail/expand, scroll). */
export function handleTranscriptInput(data: string, host: TranscriptInputHost): void {
    if (isKeyRelease(data)) {
        return;
    }

    const repeat = isKeyRepeat(data);

    if (matchesKey(data, "up") || data === "k") {
        host.selectPrev();

        return;
    }

    if (matchesKey(data, "down") || data === "j") {
        host.selectNext();

        return;
    }

    if (data === "u" || data === "d") {
        host.onScrollLines(data === "u" ? -10 : 10);

        return;
    }

    if (data === "[" || data === "]") {
        host.onJumpTurn?.(data === "[" ? "prev" : "next");

        return;
    }

    if (repeat) {
        return;
    }

    if (data === "g" || data === "G") {
        host.onScrollEdge(data === "g" ? "start" : "end");

        return;
    }

    if (data === "m" || data === ".") {
        host.onActionMenu();

        return;
    }

    if (matchesKey(data, "escape") || data === "i" || data === "q") {
        host.onLeave();

        return;
    }

    const row = host.selectedRow();

    if (row === undefined) {
        if (matchesKey(data, "enter")) {
            host.onActivateSticky?.();
        }

        return;
    }

    if (data === "v") {
        host.onViewDetail(row);
    } else if (data === "c" || data === "y") {
        host.onCopy(row);
    } else if (matchesKey(data, "right")) {
        if (row.kind === "activity") {
            if (!host.isGroupOpen(row.key)) {
                host.toggleRow(row);
            }
        } else if (isExpandable(row) && !host.isInlineExpanded(row.key)) {
            host.toggleRow(row);
        }
    } else if (matchesKey(data, "left")) {
        if (row.kind === "activity") {
            if (host.isGroupOpen(row.key)) {
                host.toggleRow(row);
            }
        } else if ((row.kind === "call" || row.kind === "thinking") && row.groupKey !== undefined) {
            if (host.isInlineExpanded(row.key)) {
                host.toggleRow(row);
            } else {
                host.closeGroup(row.groupKey);
            }
        } else if (isExpandable(row) && host.isInlineExpanded(row.key)) {
            host.toggleRow(row);
        }
    } else if (matchesKey(data, "enter")) {
        if (row.kind === "activity") {
            host.toggleRow(row);
        } else if ((row.kind === "call" || row.kind === "thinking") && row.groupKey !== undefined) {
            host.onViewDetail(row);
        } else if (isExpandable(row)) {
            host.toggleRow(row);
        } else {
            host.onViewDetail(row);
        }
    } else if (data === " " || data === "e") {
        if (isExpandable(row)) {
            host.toggleRow(row);
        }
    }
}

/** Owns raw committed/live parts, open activity group state, and cached open-group flattening. */
export class OpenGroupStore {
    #rawCommitted: readonly Row[] = [];
    #rawOverrides: ReadonlyMap<number, Row> = new Map();
    #rawOverrideVersion = 0;
    #rawLive: readonly Row[] = [];
    readonly openGroups = new Set<string>();
    #openVersion = 0;
    #cachedCommitted:
        | { raw: readonly Row[]; overrideVersion: number; openVersion: number; rows: Row[] }
        | undefined;

    setRaw(
        committed: readonly Row[],
        live: readonly Row[],
        overrides: ReadonlyMap<number, Row> = new Map(),
        overrideVersion = 0,
    ): void {
        this.#rawCommitted = committed;
        this.#rawOverrides = overrides;
        this.#rawOverrideVersion = overrideVersion;
        this.#rawLive = live;
    }

    reset(): void {
        this.#rawCommitted = [];
        this.#rawOverrides = new Map();
        this.#rawOverrideVersion = 0;
        this.#rawLive = [];
        this.openGroups.clear();
        this.#openVersion++;
        this.#cachedCommitted = undefined;
    }

    setOpen(groupKey: string, open: boolean): boolean {
        if (this.openGroups.has(groupKey) === open) {
            return false;
        }

        if (open) {
            this.openGroups.add(groupKey);
        } else {
            this.openGroups.delete(groupKey);
        }

        this.#openVersion++;

        return true;
    }

    /** Project raw committed/live rows with open groups expanded (zero-copy when all groups are folded). */
    project(): {
        committed: readonly Row[];
        live: readonly Row[];
        overrides?: ReadonlyMap<number, Row>;
        overrideVersion: number;
    } {
        if (this.openGroups.size === 0) {
            this.#cachedCommitted = undefined;

            return {
                committed: this.#rawCommitted,
                live: this.#rawLive,
                overrides: this.#rawOverrides,
                overrideVersion: this.#rawOverrideVersion,
            };
        }

        let committed: readonly Row[];
        const cached = this.#cachedCommitted;

        if (
            cached !== undefined &&
            cached.raw === this.#rawCommitted &&
            cached.overrideVersion === this.#rawOverrideVersion &&
            cached.openVersion === this.#openVersion
        ) {
            committed = cached.rows;
        } else {
            const rows = expandRowList(this.#rawCommitted, this.openGroups, this.#rawOverrides);

            this.#cachedCommitted = {
                raw: this.#rawCommitted,
                overrideVersion: this.#rawOverrideVersion,
                openVersion: this.#openVersion,
                rows,
            };
            committed = rows;
        }

        return {
            committed,
            live: expandRowList(this.#rawLive, this.openGroups),
            overrideVersion: 0,
        };
    }

    findParentGroupKey(stepKey: string): string | undefined {
        return findParentGroupKeyForStep(
            this.#rawCommitted,
            this.#rawOverrides,
            this.#rawLive,
            stepKey,
        );
    }

    findStep(key: string): ActivityStepRow | undefined {
        return findStepInGroups(this.#rawCommitted, this.#rawOverrides, this.#rawLive, key);
    }
}

/** Measure the visible committed row window around the viewport in O(viewportHeight). */
export function measureVisibleWindow(options: {
    committedLength: number;
    eagerThreshold: number;
    liveTotal: number;
    viewport: ViewportWindow;
    rowAtLine: (line: number) => { index: number } | undefined;
    measureRow: (index: number) => number;
}): void {
    if (options.committedLength <= options.eagerThreshold) {
        for (let i = 0; i < options.committedLength; i++) {
            options.measureRow(i);
        }

        return;
    }

    const budget = Math.max(options.viewport.viewportHeight + 10, 32);

    if (options.viewport.followingEnd) {
        let covered = options.liveTotal;

        for (let i = options.committedLength - 1; i >= 0 && covered < budget; i--) {
            covered += options.measureRow(i);
        }

        return;
    }

    const startFound = options.rowAtLine(Math.max(0, options.viewport.scrollTop - 4));
    let i = startFound?.index ?? 0;
    let covered = 0;

    while (i < options.committedLength && covered < budget) {
        covered += options.measureRow(i);
        i++;
    }
}

/** Cached render-frame signature used by `TranscriptView.render()` for O(1) no-op redraws. */
export interface TranscriptFrameCache {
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
    activeTheme: TuiTheme | undefined;
    lines: readonly string[];
}

/** Check whether `last` matches the current render inputs for O(1) no-op redraws. */
export function isSameTranscriptFrame(
    last: TranscriptFrameCache | undefined,
    next: Omit<TranscriptFrameCache, "hasAnimated" | "lines">,
): last is TranscriptFrameCache {
    return (
        last !== undefined &&
        last.width === next.width &&
        last.committed === next.committed &&
        last.overrideVersion === next.overrideVersion &&
        last.live === next.live &&
        last.selectedKey === next.selectedKey &&
        last.expandedVersion === next.expandedVersion &&
        last.multiplayer === next.multiplayer &&
        last.me === next.me &&
        last.empty === next.empty &&
        last.activeTheme === next.activeTheme &&
        (!last.hasAnimated || last.tick === next.tick)
    );
}

/** Materialize all committed and live rows sequentially without spread limits. */
export function materializeTranscriptLines(
    committedLength: number,
    liveLength: number,
    committedLines: (i: number) => readonly string[],
    liveLines: (i: number) => readonly string[],
): string[] {
    const out: string[] = [];

    const append = (lines: readonly string[]) => {
        for (let j = 0; j < lines.length; j++) {
            out.push(lines[j]!);
        }
    };

    for (let i = 0; i < committedLength; i++) {
        append(committedLines(i));
    }

    for (let i = 0; i < liveLength; i++) {
        append(liveLines(i));
    }

    return out;
}

/** Build a `VirtualLineSource` adapter over `total`, `lineAt`, and `materialize`. */
export function buildVirtualLineSource(
    total: () => number,
    lineAt: (index: number) => string | undefined,
    materialize: () => string[],
): VirtualLineSource {
    const clamp = (value: number | undefined, len: number, fallback: number): number =>
        value === undefined
            ? fallback
            : value < 0
              ? Math.max(0, len + value)
              : Math.min(len, value);

    return {
        get length() {
            return total();
        },
        lineAt,
        slice: (start, end) => {
            const len = total();
            const s = clamp(start, len, 0);
            const e = clamp(end, len, len);
            const out: string[] = [];

            for (let i = s; i < e; i++) {
                out.push(lineAt(i) ?? "");
            }

            return out;
        },
        materialize,
    };
}
