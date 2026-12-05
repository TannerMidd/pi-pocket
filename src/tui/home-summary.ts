/**
 * Home screen attention summary line: counts active sessions that need attention (waiting, failed, limited, working,
 * done) using the existing status palette, or shows a calm "All quiet" line when nothing needs attention.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import { fitSegments, spread, truncate } from "./format.ts";
import { isSessionUnread, type SessionSummary } from "./live-types.ts";
import { sessionVisualState } from "./picker-model.ts";
import { theme, type TuiTheme } from "./theme.ts";

export interface HomeSummaryCounts {
    waiting: number;
    failed: number;
    limited: number;
    working: number;
    done: number;
    active: number;
    archived: number;
}

/** Tally active session states from the list already held in memory (archived sessions are excluded from alerts). */
export function summarizeSessions(
    sessions: readonly SessionSummary[],
    seenAt: ReadonlyMap<number, number>,
    sinceServer: number,
): HomeSummaryCounts {
    const counts: HomeSummaryCounts = {
        waiting: 0,
        failed: 0,
        limited: 0,
        working: 0,
        done: 0,
        active: 0,
        archived: 0,
    };

    for (const session of sessions) {
        if (session.archived === true) {
            counts.archived++;
            continue;
        }

        counts.active++;
        const unread = isSessionUnread(session, seenAt, sinceServer);
        const { state } = sessionVisualState(session, unread);

        if (state === "waiting") {
            counts.waiting++;
        } else if (state === "failed") {
            counts.failed++;
        } else if (state === "limited") {
            counts.limited++;
        } else if (state === "working") {
            counts.working++;
        } else if (state === "done") {
            counts.done++;
        }
    }

    return counts;
}

/**
 * Format the one-line home summary for `width` columns.
 * Returns `""` when there are no sessions at all so the empty state speaks alone.
 * Never overflows or truncates mid-word down to 40 columns.
 */
export function formatHomeSummary(
    counts: HomeSummaryCounts,
    width: number,
    options: {
        matchingCount?: number;
        activeTheme?: TuiTheme;
    } = {},
): string {
    if (counts.active === 0 && counts.archived === 0) {
        return "";
    }

    const t = options.activeTheme ?? theme;
    const sep = t.faint(" · ");
    const segments: string[] = [];

    if (counts.waiting > 0) {
        segments.push(t.magenta(`${counts.waiting} waiting`));
    }

    if (counts.failed > 0) {
        segments.push(t.danger(`${counts.failed} failed`));
    }

    if (counts.limited > 0) {
        segments.push(t.warning(`${counts.limited} limited`));
    }

    if (counts.working > 0) {
        segments.push(t.accent(`${counts.working} working`));
    }

    if (counts.done > 0) {
        segments.push(t.success(`${counts.done} done`));
    }

    const rightLabel =
        options.matchingCount !== undefined
            ? t.faint(`${options.matchingCount} match${options.matchingCount === 1 ? "" : "es"}`)
            : counts.active > 0
              ? t.faint(`${counts.active} session${counts.active === 1 ? "" : "s"}`)
              : t.faint(`${counts.archived} archived`);

    const leftBudget = Math.max(8, width - 3);
    const leftText =
        segments.length === 0 ? t.muted("All quiet") : fitSegments(segments, sep, leftBudget);
    const left = `  ${leftText}`;
    const fullSegmentsWidth =
        segments.length === 0 ? visibleWidth(left) : 2 + visibleWidth(segments.join(sep));
    const right = `${rightLabel} `;

    // Include the quiet session total on the right only when every non-zero attention segment fits alongside it.
    if (fullSegmentsWidth + 2 + visibleWidth(right) <= width) {
        return spread(left, right, width);
    }

    return truncate(left, width);
}
