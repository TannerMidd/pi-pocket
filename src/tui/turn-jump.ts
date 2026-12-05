/**
 * Turn-jumping navigation (`[` / `]` in transcript focus, `Alt+PgUp` / `Alt+PgDn` from composer,
 * and sticky-line activation): places the target person's message at the top of the viewport with
 * pre-measurement and post-layout anchor preservation for long virtualized transcripts.
 */
import type { TuiAltScreen } from "@earendil-works/pi-tui";
import type { Row } from "./row-helpers.ts";
import type { PagingScrollView, RowBounds, ScrollAnchor } from "./transcript-virtual.ts";
import type { TranscriptView } from "./transcript.ts";
import { findStickyTurnTarget, type TurnSticky } from "./turn-sticky.ts";

export interface TurnJumpLookup {
    readonly rowCount: number;
    rowAt(index: number): Row | undefined;
    boundsForIndex(index: number): RowBounds | undefined;
    premeasureAround?(index: number): void;
}

export interface TurnJumpTarget {
    readonly index: number;
    readonly row: Extract<Row, { kind: "user" }>;
    readonly scrollTop: number;
}

/**
 * Resolve the previous or next person's message relative to `scrollTop`:
 * - `"prev"`: if scrolled past the current turn's user message, jump to that turn's user message;
 *   if already at or above it, jump to the previous turn's user message.
 * - `"next"`: jump to the first user message starting after the current turn at `scrollTop`.
 */
export function findTurnJumpTarget(
    lookup: TurnJumpLookup,
    scrollTop: number,
    direction: "prev" | "next",
): TurnJumpTarget | undefined {
    const userIndices: number[] = [];

    for (let i = 0; i < lookup.rowCount; i++) {
        if (lookup.rowAt(i)?.kind === "user") {
            userIndices.push(i);
        }
    }

    if (userIndices.length === 0) {
        return undefined;
    }

    // Find the last user row whose start is at or before `scrollTop`.
    let currentPos = -1;

    for (let p = 0; p < userIndices.length; p++) {
        const bounds = lookup.boundsForIndex(userIndices[p]!);

        if (bounds === undefined) {
            continue;
        }

        if (bounds.start <= scrollTop) {
            currentPos = p;
        } else {
            break;
        }
    }

    let targetPos = -1;

    if (direction === "prev") {
        if (currentPos === -1) {
            return undefined;
        }

        const currentBounds = lookup.boundsForIndex(userIndices[currentPos]!);

        if (currentBounds !== undefined && scrollTop >= currentBounds.end) {
            targetPos = currentPos;
        } else if (currentPos > 0) {
            targetPos = currentPos - 1;
        } else if (currentBounds !== undefined && scrollTop > currentBounds.start) {
            targetPos = 0;
        } else {
            return undefined;
        }
    } else {
        targetPos = currentPos + 1;

        if (targetPos >= userIndices.length) {
            return undefined;
        }
    }

    const index = userIndices[targetPos]!;

    lookup.premeasureAround?.(index);
    const bounds = lookup.boundsForIndex(index);

    if (bounds === undefined) {
        return undefined;
    }

    return {
        index,
        row: lookup.rowAt(index) as Extract<Row, { kind: "user" }>,
        scrollTop: bounds.start,
    };
}

/** Place the user message at `index` at the top of the transcript viewport, preserving post-layout anchor. */
export function jumpToUserRow(
    refs: { transcript: TranscriptView; scroll: PagingScrollView; tui: TuiAltScreen },
    index: number,
    options: {
        selectInTranscript: boolean;
        scheduleAnchor?: (anchor: ScrollAnchor, expectedScrollSeq: number) => void;
        onAfterJump?: () => void;
    },
): boolean {
    const row = refs.transcript.rowAt(index);

    if (row === undefined) {
        return false;
    }

    refs.transcript.premeasureAround(index);
    const bounds = refs.transcript.boundsForIndex(index);

    if (bounds === undefined) {
        return false;
    }

    refs.scroll.scrollTo(bounds.start, { disableFollow: true });

    const entryId = "entryId" in row ? row.entryId : undefined;

    options.scheduleAnchor?.(
        {
            rowKey: row.key,
            ...(entryId === undefined ? {} : { entryId }),
            intraOffset: 0,
        },
        refs.scroll.scrollSeq,
    );

    if (options.selectInTranscript) {
        refs.transcript.selectIndex(index, false);
    }

    options.onAfterJump?.();
    refs.tui.requestRender();

    return true;
}

/** Jump to the previous or next person's message from either transcript or composer focus. */
export function jumpBetweenTurns(
    refs: { transcript: TranscriptView; scroll: PagingScrollView; tui: TuiAltScreen },
    direction: "prev" | "next",
    options: {
        selectInTranscript: boolean;
        scheduleAnchor?: (anchor: ScrollAnchor, expectedScrollSeq: number) => void;
        onAfterJump?: () => void;
        onAtTop?: () => void;
    },
): boolean {
    const target = findTurnJumpTarget(refs.transcript, refs.scroll.scrollTop, direction);

    if (target === undefined) {
        if (direction === "prev") {
            options.onAtTop?.();
        }

        return false;
    }

    return jumpToUserRow(refs, target.index, options);
}

/** Sync `TurnSticky` to the current scroll top; returns true only when visibility or content changed. */
export function syncStickyTurn(
    refs: {
        transcript: TranscriptView;
        turnSticky: TurnSticky;
        scroll: PagingScrollView;
        tui: TuiAltScreen;
        updateFooter(): void;
    },
    options: { premeasureFollowingEnd?: boolean } = {},
): boolean {
    let top = refs.scroll.scrollTop;

    if (
        options.premeasureFollowingEnd === true &&
        refs.scroll.isFollowingEnd &&
        refs.transcript.rowCount > 0
    ) {
        const width = Math.max(12, refs.tui.terminal.columns);

        refs.transcript.render(width);
        const vp =
            refs.scroll.viewportHeight > 0
                ? refs.scroll.viewportHeight
                : Math.max(1, refs.tui.terminal.rows - 6);

        top = Math.max(0, refs.transcript.lineCount - vp);
    }

    const target = findStickyTurnTarget(refs.transcript, top);
    const changed = refs.turnSticky.update(
        target,
        refs.transcript.multiplayer,
        refs.transcript.activeTheme,
    );

    if (!refs.turnSticky.visible && refs.tui.getFocusedComponent() === refs.turnSticky) {
        refs.tui.setFocus(refs.transcript);
        refs.updateFooter();
    }

    return changed;
}

/** Reset transcript, waiting card, and sticky turn line when a session scope closes. */
export function resetSessionSurface(refs: {
    card: { clearSecrets(): void; showAll(list: []): void };
    transcript: TranscriptView;
    turnSticky: TurnSticky;
}): void {
    refs.card.clearSecrets();
    refs.card.showAll([]);
    refs.transcript.resetSessionState();
    refs.transcript.setParts([], []);
    refs.turnSticky.update(undefined, false, refs.transcript.activeTheme);
}

/** Activate the sticky turn line (click or Enter): jump to its user message and update focus/chrome. */
export function activateStickyTurn(
    refs: {
        transcript: TranscriptView;
        turnSticky: TurnSticky;
        scroll: PagingScrollView;
        tui: TuiAltScreen;
        updateFooter(): void;
    },
    rowKey: string,
    cb: {
        bumpFocusGeneration(): void;
        schedulePostLayoutAnchor(anchor: ScrollAnchor, expectedScrollSeq: number): void;
        refreshStatusStrip(): void;
    },
): void {
    const index = refs.transcript.indexOfKey(rowKey);

    if (index === -1) {
        return;
    }

    const focused = refs.tui.getFocusedComponent();
    const selectInTranscript = focused === refs.transcript || focused === refs.turnSticky;

    if (focused === refs.turnSticky) {
        cb.bumpFocusGeneration();
        refs.tui.setFocus(refs.transcript);
    }

    jumpToUserRow(refs, index, {
        selectInTranscript,
        scheduleAnchor: cb.schedulePostLayoutAnchor,
        onAfterJump: () => {
            syncStickyTurn(refs);
            cb.refreshStatusStrip();
            refs.updateFooter();
        },
    });
}
