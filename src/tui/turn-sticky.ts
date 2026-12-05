/**
 * Sticky turn header pinned directly under the session header whenever the active turn's user message
 * has scrolled above the viewport. Takes 1 row only while shown, never flickers during streaming, and
 * jumps back to that user message on click or Enter.
 */
import {
    type Component,
    type Focusable,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
    truncateToWidth,
    type TuiMouseEvent,
    type TuiMouseEventResult,
    visibleWidth,
} from "@earendil-works/pi-tui";
import { formatTime } from "./format.ts";
import type { Row } from "./row-helpers.ts";
import { sanitizeLine } from "./sanitize.ts";
import { theme, type TuiTheme } from "./theme.ts";
import type { RowBounds } from "./transcript-virtual.ts";

export interface StickyTurnTarget {
    readonly rowKey: string;
    readonly entryId: number;
    readonly text: string;
    readonly from?: string;
    readonly at?: number;
    readonly isOther: boolean;
}

export interface StickyTurnLookup {
    readonly rowCount: number;
    readonly me: string;
    rowAt(index: number): Row | undefined;
    rowAtLine(line: number): { index: number; offset: number } | undefined;
    boundsForIndex(index: number): RowBounds | undefined;
}

/** Collapse newlines/whitespace and cut at a word boundary with `…` when wider than `maxWidth`. */
export function truncateAtWord(text: string, maxWidth: number): string {
    const flat = sanitizeLine(text.replace(/\s+/g, " ").trim());

    if (maxWidth <= 0) {
        return "";
    }

    if (visibleWidth(flat) <= maxWidth) {
        return flat;
    }

    if (maxWidth === 1) {
        return "…";
    }

    const budget = maxWidth - 1;
    const clipped = truncateToWidth(flat, budget, "");

    // If the next character in the source is already a space, the cut landed right on a word boundary.
    if (flat[clipped.length] === " ") {
        const trimmed = clipped.trimEnd();

        return trimmed === "" ? `${clipped}…` : `${trimmed}…`;
    }

    const lastSpace = clipped.lastIndexOf(" ");

    if (lastSpace > 0) {
        const wordCut = clipped.slice(0, lastSpace).trimEnd();

        if (wordCut !== "" && visibleWidth(wordCut) >= Math.floor(budget * 0.4)) {
            return `${wordCut}…`;
        }
    }

    return `${clipped.trimEnd() || clipped}…`;
}

/**
 * Determine whether a sticky turn line should show for `scrollTop`:
 * - Returns `undefined` when at the top, at a turn start, or while the turn's user message is visible.
 * - Returns the owning turn's user message once that message has completely scrolled above `scrollTop`.
 */
export function findStickyTurnTarget(
    lookup: StickyTurnLookup,
    scrollTop: number,
): StickyTurnTarget | undefined {
    if (scrollTop <= 0 || lookup.rowCount === 0) {
        return undefined;
    }

    const top = lookup.rowAtLine(scrollTop);

    if (top === undefined) {
        return undefined;
    }

    let userIndex = -1;

    for (let i = top.index; i >= 0; i--) {
        const row = lookup.rowAt(i);

        if (row?.kind === "user") {
            userIndex = i;
            break;
        }
    }

    if (userIndex === -1) {
        return undefined;
    }

    const bounds = lookup.boundsForIndex(userIndex);

    if (bounds === undefined || scrollTop < bounds.end) {
        return undefined;
    }

    const row = lookup.rowAt(userIndex) as Extract<Row, { kind: "user" }>;
    const isOther = row.from !== undefined && row.from !== "" && row.from !== lookup.me;

    return {
        rowKey: row.key,
        entryId: row.entryId,
        text: row.text,
        ...(row.from === undefined ? {} : { from: row.from }),
        ...(row.at === undefined ? {} : { at: row.at }),
        isOther,
    };
}

/** Render the single sticky turn line at exact pane `width` (no overflow from 40 to 200+ cols). */
export function formatStickyTurnLine(
    target: StickyTurnTarget,
    width: number,
    options: { focused?: boolean; multiplayer?: boolean; activeTheme?: TuiTheme } = {},
): string {
    const t = options.activeTheme ?? theme;
    const safeWidth = Math.max(12, width);
    const gutter = options.focused === true ? t.accent("▎") : " ";
    const bar = target.isOther ? t.magenta("┃") : t.accent("┃");
    const prefix = `${gutter}${bar} `;
    const safeFrom = target.from === undefined ? "" : sanitizeLine(target.from);
    const showAuthor = (target.isOther || options.multiplayer === true) && safeFrom !== "";
    const timePart =
        target.at !== undefined && safeWidth >= 48 ? t.muted(formatTime(target.at)) : "";
    const metaParts = [showAuthor && safeWidth >= 64 ? t.muted(safeFrom) : "", timePart].filter(
        (part) => part !== "",
    );
    const meta = metaParts.join(t.faint(" · "));
    const metaW = visibleWidth(meta);
    // Reserve 3 cols for prefix (`gutter + bar + space`), 1 col right padding, and 2-col gap before meta.
    const textBudget = Math.max(4, safeWidth - 4 - (metaW > 0 ? metaW + 2 : 0));
    const snippet = truncateAtWord(target.text, textBudget);
    const left = `${prefix}${t.bold(snippet)}`;

    let line: string;

    if (metaW > 0) {
        const gap = Math.max(1, safeWidth - 1 - visibleWidth(left) - metaW);

        line = `${left}${" ".repeat(gap)}${meta} `;
    } else {
        line = `${left} `;
    }

    if (visibleWidth(line) > safeWidth) {
        line = truncateToWidth(line, safeWidth, "");
    }

    if (t.userBandBg !== undefined) {
        const pad = Math.max(0, safeWidth - visibleWidth(line));

        return t.band(`${line}${" ".repeat(pad)}`);
    }

    return line.trimEnd();
}

function sameStickyTarget(
    a: StickyTurnTarget | undefined,
    b: StickyTurnTarget | undefined,
): boolean {
    if (a === b) {
        return true;
    }

    if (a === undefined || b === undefined) {
        return false;
    }

    return (
        a.rowKey === b.rowKey &&
        a.text === b.text &&
        a.from === b.from &&
        a.at === b.at &&
        a.isOther === b.isOther
    );
}

/** One-row sticky turn bar shown directly under `Header` only when the current turn's prompt scrolled out. */
export class TurnSticky implements Component, Focusable {
    focused = false;
    #target: StickyTurnTarget | undefined;
    #multiplayer = false;
    #activeTheme: TuiTheme | undefined;
    #cached:
        | {
              width: number;
              focused: boolean;
              multiplayer: boolean;
              activeTheme: TuiTheme | undefined;
              target: StickyTurnTarget;
              lines: readonly string[];
          }
        | undefined;

    onActivate: (rowKey: string) => void = () => {};
    onLeave: (target: "transcript" | "composer") => void = () => {};

    get visible(): boolean {
        return this.#target !== undefined;
    }

    get target(): StickyTurnTarget | undefined {
        return this.#target;
    }

    /**
     * Update the sticky target. Returns `true` only when visibility or rendered inputs actually changed
     * so streaming updates on the same turn never trigger redundant repaints or flicker.
     */
    update(
        target: StickyTurnTarget | undefined,
        multiplayer: boolean,
        activeTheme?: TuiTheme,
    ): boolean {
        if (
            sameStickyTarget(this.#target, target) &&
            this.#multiplayer === multiplayer &&
            this.#activeTheme === activeTheme
        ) {
            return false;
        }

        this.#target = target;
        this.#multiplayer = multiplayer;
        this.#activeTheme = activeTheme;
        this.#cached = undefined;

        return true;
    }

    render(width: number): readonly string[] {
        const target = this.#target;

        if (target === undefined) {
            return [];
        }

        const c = this.#cached;

        if (
            c !== undefined &&
            c.width === width &&
            c.focused === this.focused &&
            c.multiplayer === this.#multiplayer &&
            c.activeTheme === this.#activeTheme &&
            c.target === target
        ) {
            return c.lines;
        }

        const lines = [
            formatStickyTurnLine(target, width, {
                focused: this.focused,
                multiplayer: this.#multiplayer,
                ...(this.#activeTheme === undefined ? {} : { activeTheme: this.#activeTheme }),
            }),
        ];

        this.#cached = {
            width,
            focused: this.focused,
            multiplayer: this.#multiplayer,
            activeTheme: this.#activeTheme,
            target,
            lines,
        };

        return lines;
    }

    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        if (this.#target === undefined || event.button !== "left") {
            return undefined;
        }

        if (event.type === "press") {
            return { handled: true };
        }

        if (event.type === "click") {
            this.onActivate(this.#target.rowKey);

            return { handled: true };
        }

        return undefined;
    }

    handleInput(data: string): void {
        if (isKeyRelease(data) || isKeyRepeat(data)) {
            return;
        }

        if (matchesKey(data, "enter") && this.#target !== undefined) {
            this.onActivate(this.#target.rowKey);

            return;
        }

        if (matchesKey(data, "down") || data === "j") {
            this.onLeave("transcript");

            return;
        }

        if (matchesKey(data, "escape") || matchesKey(data, "tab") || data === "i" || data === "q") {
            this.onLeave("composer");
        }
    }

    invalidate(): void {
        this.#cached = undefined;
    }
}
