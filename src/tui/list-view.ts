/**
 * Reusable viewport-windowed list controller (`ScrollableList`) shared across overlays (finding 22) and a
 * phone-friendly printable action menu overlay (`ActionMenuOverlay`, finding 27).
 */
import {
    type Component,
    type Focusable,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
} from "@earendil-works/pi-tui";
import { spread, truncate } from "./format.ts";
import { frameBox } from "./overlays.ts";
import { sanitizeLine } from "./sanitize.ts";
import { theme } from "./theme.ts";

export interface ScrollableListRender<T> {
    lines: string[];
    selected: T | undefined;
    selectedIndex: number;
    scrollInfo: string;
}

export type PresentedResolution<T> =
    { status: "ok"; item: T } | { status: "vanished"; previousId: string } | { status: "empty" };

/**
 * Shared viewport-windowed selection state for list overlays:
 * - tracks selection by stable item ID across live updates/reorders
 * - tracks the last presented item ID so actions never hit a silent replacement before repaint (finding 49)
 * - clamps after list shrinkage
 * - keeps the selected item (including multi-line items) visible inside the measured available height
 */
export class ScrollableList<T> {
    #selectedId: string | undefined;
    #renderedSelectedId: string | undefined;
    #cursor = 0;
    #topItem = 0;

    reset(): void {
        this.#selectedId = undefined;
        this.#renderedSelectedId = undefined;
        this.#cursor = 0;
        this.#topItem = 0;
    }

    sync(items: readonly T[], getId: (item: T) => string): T | undefined {
        if (items.length === 0) {
            this.#cursor = 0;
            this.#selectedId = undefined;
            this.#topItem = 0;

            return undefined;
        }

        if (this.#selectedId !== undefined) {
            const idx = items.findIndex((item) => getId(item) === this.#selectedId);

            if (idx >= 0) {
                this.#cursor = idx;

                return items[idx];
            }
        }

        this.#cursor = Math.max(0, Math.min(this.#cursor, items.length - 1));
        const chosen = items[this.#cursor]!;

        this.#selectedId = getId(chosen);

        return chosen;
    }

    selected(items: readonly T[], getId: (item: T) => string): T | undefined {
        return this.sync(items, getId);
    }

    /**
     * Resolve an action target against the item ID last presented on screen (finding 49).
     * If the displayed item disappeared before a repaint, syncs selection to the replacement for the next frame
     * and returns `{ status: "vanished" }` without updating `#renderedSelectedId` until the next `render()`.
     */
    resolvePresented(items: readonly T[], getId: (item: T) => string): PresentedResolution<T> {
        const displayedId = this.#renderedSelectedId;

        if (displayedId !== undefined) {
            const matchIndex = items.findIndex((item) => getId(item) === displayedId);

            if (matchIndex >= 0) {
                this.#cursor = matchIndex;
                this.#selectedId = displayedId;

                return { status: "ok", item: items[matchIndex]! };
            }

            this.sync(items, getId);

            return { status: "vanished", previousId: displayedId };
        }

        const item = this.sync(items, getId);

        return item === undefined ? { status: "empty" } : { status: "ok", item };
    }

    selectIndex(index: number, items: readonly T[], getId: (item: T) => string): T | undefined {
        if (items.length === 0) {
            this.#cursor = 0;
            this.#selectedId = undefined;
            this.#renderedSelectedId = undefined;

            return undefined;
        }

        this.#cursor = Math.max(0, Math.min(items.length - 1, index));
        const chosen = items[this.#cursor]!;

        this.#selectedId = getId(chosen);
        this.#renderedSelectedId = this.#selectedId;

        return chosen;
    }

    move(delta: number, items: readonly T[], getId: (item: T) => string): T | undefined {
        this.sync(items, getId);

        return this.selectIndex(this.#cursor + delta, items, getId);
    }

    /** Handle standard vertical list navigation (`↑↓`/`jk`, `PgUp`/`PgDn`, `Home`/`End`). Returns true if handled. */
    handleNavigation(
        data: string,
        items: readonly T[],
        getId: (item: T) => string,
        pageSize = 8,
    ): boolean {
        if (matchesKey(data, "up") || data === "k") {
            this.move(-1, items, getId);

            return true;
        }

        if (matchesKey(data, "down") || data === "j") {
            this.move(1, items, getId);

            return true;
        }

        if (matchesKey(data, "pageUp") || data === "u") {
            this.move(-pageSize, items, getId);

            return true;
        }

        if (matchesKey(data, "pageDown") || data === "d") {
            this.move(pageSize, items, getId);

            return true;
        }

        if (matchesKey(data, "home") || data === "g") {
            this.selectIndex(0, items, getId);

            return true;
        }

        if (matchesKey(data, "end") || data === "G") {
            this.selectIndex(items.length - 1, items, getId);

            return true;
        }

        return false;
    }

    /**
     * Render visible lines windowing to `maxLines` in O(viewport) without formatting off-screen items,
     * while guaranteeing the selected item (including multi-line items) stays on screen.
     */
    render(
        items: readonly T[],
        options: {
            getId: (item: T) => string;
            renderItem: (item: T, selected: boolean, index: number) => readonly string[];
            maxLines: number;
        },
    ): ScrollableListRender<T> {
        const selected = this.sync(items, options.getId);

        this.#renderedSelectedId = selected === undefined ? undefined : options.getId(selected);

        if (items.length === 0) {
            return { lines: [], selected: undefined, selectedIndex: -1, scrollInfo: "" };
        }

        const viewport = Math.max(2, options.maxLines);

        this.#topItem = Math.max(0, Math.min(this.#topItem, items.length - 1));

        if (this.#cursor < this.#topItem) {
            this.#topItem = this.#cursor;
        }

        // Render forward from #topItem up to `viewport` lines; if cursor lies below the window, anchor upward from cursor.
        const renderWindow = (startIdx: number): { lines: string[]; lastIdx: number } => {
            const lines: string[] = [];
            let lastIdx = startIdx - 1;

            for (let idx = startIdx; idx < items.length && lines.length < viewport; idx++) {
                const rendered = options.renderItem(items[idx]!, idx === this.#cursor, idx);

                for (let j = 0; j < rendered.length && lines.length < viewport; j++) {
                    lines.push(rendered[j]!);
                }

                lastIdx = idx;
            }

            return { lines, lastIdx };
        };

        let win = renderWindow(this.#topItem);

        if (this.#cursor > win.lastIdx) {
            let budget = viewport;
            let start = this.#cursor;

            while (start >= 0) {
                const len = Math.max(
                    1,
                    options.renderItem(items[start]!, start === this.#cursor, start).length,
                );

                if (start < this.#cursor && len > budget) {
                    start++;
                    break;
                }

                budget -= len;

                if (budget <= 0 || start === 0) {
                    break;
                }

                start--;
            }

            this.#topItem = Math.max(0, start);
            win = renderWindow(this.#topItem);
        }

        const overflows = this.#topItem > 0 || win.lastIdx < items.length - 1;
        const scrollInfo = overflows ? `${this.#cursor + 1}/${items.length}` : "";

        return {
            lines: win.lines,
            selected,
            selectedIndex: this.#cursor,
            scrollInfo,
        };
    }
}

export interface ActionMenuItem {
    id: string;
    /** Optional single printable shortcut key (e.g. `n`, `r`, `x`, `/`). */
    key?: string;
    label: string;
    hint?: string;
    onRun: () => void;
}

/**
 * Phone-friendly printable action menu overlay (finding 27): lists state-appropriate actions reachable via
 * single printable keys or `↑↓`/`jk` + `Enter`, windowed with `ScrollableList`.
 */
export class ActionMenuOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #title: string;
    readonly #items: readonly ActionMenuItem[];
    readonly #onClose: () => void;
    readonly #onRender: () => void;
    readonly #maxHeight: () => number;
    readonly #list = new ScrollableList<ActionMenuItem>();

    constructor(options: {
        title: string;
        items: readonly ActionMenuItem[];
        onClose: () => void;
        onRender: () => void;
        maxHeight?: () => number;
    }) {
        this.#title = options.title;
        this.#items = options.items;
        this.#onClose = options.onClose;
        this.#onRender = options.onRender;
        this.#maxHeight = options.maxHeight ?? (() => 16);
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) {
            return;
        }

        const repeat = isKeyRepeat(data);

        if (matchesKey(data, "escape")) {
            if (!repeat) {
                this.#onClose();
            }

            return;
        }

        // Check direct printable shortcut keys first (except j/k when not explicitly bound).
        if (!repeat && data.length === 1 && data >= " " && data !== "\x7f") {
            const direct = this.#items.find((item) => item.key === data);

            if (direct !== undefined) {
                this.#onClose();
                direct.onRun();

                return;
            }
        }

        if (this.#list.handleNavigation(data, this.#items, (item) => item.id)) {
            this.#onRender();

            return;
        }

        if (!repeat && (matchesKey(data, "enter") || data === " ")) {
            const picked = this.#list.selected(this.#items, (item) => item.id);

            if (picked !== undefined) {
                this.#onClose();
                picked.onRun();
            }
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(20, width - 4);
        const view = this.#list.render(this.#items, {
            getId: (item) => item.id,
            maxLines: Math.max(3, this.#maxHeight()),
            renderItem: (item, selected) => {
                const cursor = selected ? theme.accent("›") : " ";
                const keyBadge =
                    item.key !== undefined ? `${theme.cyan(theme.bold(item.key))} ` : "  ";
                const label = sanitizeLine(item.label);
                const left = `${cursor} ${keyBadge}${selected ? theme.bold(label) : label}`;
                const right =
                    item.hint !== undefined && inner >= 36
                        ? theme.faint(sanitizeLine(item.hint))
                        : "";

                return [right === "" ? truncate(left, inner) : spread(left, right, inner)];
            },
        });
        const footer = [
            "Enter run",
            "key shortcut",
            "Esc close",
            ...(view.scrollInfo === "" ? [] : [view.scrollInfo]),
        ];

        return frameBox(this.#title, view.lines, width, footer);
    }
}
