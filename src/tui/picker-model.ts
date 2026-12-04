/**
 * Pure session-picker data helpers: filtering, Recent/Folders grouping, day buckets, and visual state badges.
 */
import { fuzzyMatch } from "@earendil-works/pi-tui";
import { tilde } from "./format.ts";
import { newestFirst, type SessionSummary } from "./live.ts";
import type { TuiTheme } from "./theme.ts";

export type PickerGroupMode = "recent" | "folder";

const DAY_MS = 86_400_000;

/** When today began in the local time zone. */
export function todayStart(now = Date.now()): number {
    const date = new Date(now);

    date.setHours(0, 0, 0, 0);

    return date.getTime();
}

/** Which day bucket `ms` falls in (matching `web/sessions.js`). */
export function dayBucket(ms: number, startOfToday: number): string {
    if (ms >= startOfToday) {
        return "Today";
    }

    if (ms >= startOfToday - DAY_MS) {
        return "Yesterday";
    }

    if (ms >= startOfToday - 6 * DAY_MS) {
        return "This week";
    }

    if (ms >= startOfToday - 29 * DAY_MS) {
        return "This month";
    }

    return "Earlier";
}

/**
 * Filter sessions by `filter` (fuzzy matching across `#id`, title, and folder).
 * When `filter` is empty, returns newest first and hides archived sessions unless `showArchived` is true.
 * When `filter` is non-empty, archived sessions are included so search can find them.
 */
export function filterSessions(
    sessions: readonly SessionSummary[],
    filter: string,
    showArchived = false,
): SessionSummary[] {
    const trimmed = filter.trim();
    const sorted = newestFirst(sessions);

    if (trimmed === "") {
        return showArchived ? sorted : sorted.filter((session) => session.archived !== true);
    }

    const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
    const scored: { session: SessionSummary; tier: number; score: number }[] = [];

    for (const session of sorted) {
        const haystack = `#${session.id} ${session.title ?? ""} ${session.cwd}`;
        const lower = haystack.toLowerCase();

        if (words.every((word) => lower.includes(word))) {
            scored.push({ session, tier: 0, score: 0 });
            continue;
        }

        let total = 0;
        let matched = true;

        for (const word of words) {
            const result = fuzzyMatch(word, haystack);

            if (!result.matches) {
                matched = false;
                break;
            }

            total += result.score;
        }

        if (matched) {
            scored.push({ session, tier: 1, score: total });
        }
    }

    scored.sort(
        (a, b) =>
            a.tier - b.tier ||
            a.score - b.score ||
            b.session.updatedAt - a.session.updatedAt ||
            b.session.id - a.session.id,
    );

    return scored.map((entry) => entry.session);
}

export interface SessionGroup {
    label: string;
    sessions: SessionSummary[];
}

/** Group `sessions` by recency (Today, Yesterday, …) or by folder (`~`), matching the web app's tabs. */
export function groupSessions(
    sessions: readonly SessionSummary[],
    mode: PickerGroupMode,
    now = Date.now(),
    home?: string,
): SessionGroup[] {
    const groups = new Map<string, SessionSummary[]>();

    if (mode === "recent") {
        const start = todayStart(now);

        for (const session of sessions) {
            const label = dayBucket(session.updatedAt, start);
            const list = groups.get(label);

            if (list === undefined) {
                groups.set(label, [session]);
            } else {
                list.push(session);
            }
        }
    } else {
        for (const session of sessions) {
            const label = tilde(session.cwd, home);
            const list = groups.get(label);

            if (list === undefined) {
                groups.set(label, [session]);
            } else {
                list.push(session);
            }
        }
    }

    return [...groups.entries()].map(([label, list]) => ({ label, sessions: list }));
}

export type SessionVisualState =
    "waiting" | "working" | "limited" | "failed" | "done" | "archived" | "idle";

/** Determine a session's display state badge. */
export function sessionVisualState(
    session: SessionSummary,
    unread: boolean,
): { state: SessionVisualState; icon: string; label: string } {
    if (session.waiting === true) {
        return { state: "waiting", icon: "!", label: "waits" };
    }

    if (session.limited !== undefined) {
        return { state: "limited", icon: "◐", label: "limited" };
    }

    if (session.busy === true) {
        return { state: "working", icon: "●", label: "working" };
    }

    if (session.failed === true) {
        return { state: "failed", icon: "✗", label: "failed" };
    }

    if (unread) {
        return { state: "done", icon: "◆", label: "done" };
    }

    if (session.archived === true) {
        return { state: "archived", icon: "◌", label: "archived" };
    }

    return { state: "idle", icon: "·", label: "" };
}

export function styledSessionIcon(state: SessionVisualState, icon: string, t: TuiTheme): string {
    switch (state) {
        case "waiting":
            return t.magenta(t.bold(icon));

        case "working":
            return t.accent(icon);

        case "limited":
            return t.warning(icon);

        case "failed":
            return t.danger(icon);

        case "done":
            return t.success(icon);

        case "archived":
        case "idle":
            return t.faint(icon);
    }
}
