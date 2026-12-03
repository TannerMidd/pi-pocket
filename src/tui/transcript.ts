/**
 * The transcript view: caches each row's rendered lines by key and width, supports entry selection, expand/fold of
 * tool calls and thinking blocks, and keyboard navigation when focused.
 */
import { type Component, type Focusable, type Markdown, matchesKey } from "@earendil-works/pi-tui";
import { renderRow } from "./entries.ts";
import type { Row } from "./state.ts";
import { theme } from "./theme.ts";

export interface RowBounds {
    start: number;
    end: number;
}

/** Whether a row can be opened/folded. */
export function isExpandable(row: Row): boolean {
    if (row.kind === "call" || row.kind === "thinking") {
        return true;
    }

    return row.kind === "note" && row.output !== undefined && row.output !== "";
}

/** The rows of a session, drawn: each row's lines kept until it changes, its selection/expand state changes, or width does. */
export class TranscriptView implements Component, Focusable {
    focused = false;
    #rows: Row[] = [];
    #drawn = new Map<string, { look: string; width: number; lines: string[] }>();
    #markdown = new Map<string, Markdown>();
    #expanded = new Set<string>();
    #bounds: RowBounds[] = [];
    #selectedKey: string | undefined;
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

    setRows(rows: Row[]): void {
        this.#rows = rows;

        if (this.#selectedKey !== undefined && !rows.some((row) => row.key === this.#selectedKey)) {
            this.#selectedKey = undefined;
        }
    }

    /** Reset selection and expanded state when switching sessions. */
    resetSessionState(): void {
        this.#selectedKey = undefined;
        this.#expanded.clear();
        this.#bounds = [];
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
            this.onSelectChange(undefined);

            return;
        }

        const clamped = Math.max(0, Math.min(this.#rows.length - 1, index));

        this.#selectedKey = this.#rows[clamped]!.key;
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
        this.#selectedKey = undefined;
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
    }

    render(width: number): readonly string[] {
        const lines: string[] = [];
        const keys = new Set<string>();

        this.#bounds = [];

        if (this.#rows.length === 0 && this.empty !== "") {
            return ["", theme.muted(`  ${this.empty}`)];
        }

        for (const row of this.#rows) {
            keys.add(row.key);
            const selected = row.key === this.#selectedKey;
            const expanded = this.#expanded.has(row.key);
            const animated =
                (row.kind === "call" && row.state === "running") ||
                (row.kind === "thinking" && row.live);
            const tick = animated ? this.tick : 0;
            const look = `${selected ? 1 : 0}:${expanded ? 1 : 0}:${this.multiplayer ? 1 : 0}:${tick}:${JSON.stringify(row)}`;
            let drawn = this.#drawn.get(row.key);

            if (drawn === undefined || drawn.look !== look || drawn.width !== width) {
                drawn = {
                    look,
                    width,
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

        return lines;
    }
}
