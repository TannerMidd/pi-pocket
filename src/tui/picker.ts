/**
 * The session picker: lists sessions with live state indicators (working, waits on you, done/unread, failed, limited),
 * Recent/Folders grouping, fuzzy filtering, and rename/archive/new-session actions.
 */
import {
    type Component,
    type Focusable,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
} from "@earendil-works/pi-tui";
import { ago, shortFolder, spread, truncate } from "./format.ts";
import { isSessionUnread, type SessionSummary } from "./live.ts";
import {
    dayBucket,
    filterSessions,
    groupSessions,
    type PickerGroupMode,
    type SessionGroup,
    type SessionVisualState,
    sessionVisualState,
    styledSessionIcon,
    todayStart,
} from "./picker-model.ts";
import { sanitizeLine } from "./sanitize.ts";
import { theme } from "./theme.ts";

export {
    dayBucket,
    filterSessions,
    groupSessions,
    type PickerGroupMode,
    type SessionGroup,
    type SessionVisualState,
    sessionVisualState,
    todayStart,
};

type RenderRow =
    | { kind: "heading"; label: string; count: number }
    | { kind: "session"; session: SessionSummary; sessionIndex: number };

export class Picker implements Component, Focusable {
    focused = false;
    // Finding 16: capture PgUp/PgDn/Home/End so the session list scrolls instead of the hidden transcript viewport.
    readonly capturesViewportInput = true;
    filter = "";
    /** Explicit filter input mode (finding 27): `/` enters filter mode; otherwise printable keys run picker actions. */
    filterActive = false;
    cursor = 0;
    groupMode: PickerGroupMode = "recent";
    showArchived = false;
    sessions: SessionSummary[] = [];
    serverHome: string | undefined;
    seenAt: ReadonlyMap<number, number> = new Map();
    sinceServer = Date.now();
    loaded = false;
    /** The rows the list has on screen. */
    height: () => number = () => 20;
    #top = 0;
    #selectedId: number | undefined;
    /** Session ID most recently shown as highlighted to the user (finding 8: cancel action if it vanished before repaint). */
    #renderedSelectedId: number | undefined;
    onPick: (session: SessionSummary) => void = () => {};
    onBack: () => void = () => {};
    onNew: () => void = () => {};
    onRename: (session: SessionSummary) => void = () => {};
    onArchive: (session: SessionSummary) => void = () => {};
    onMenu: () => void = () => {};
    onSelectionVanished: (previousId: number) => void = () => {};
    onChange: () => void = () => {};

    /** Reset selection and filter when freshly opening the picker. */
    resetSelection(): void {
        this.filter = "";
        this.filterActive = false;
        this.cursor = 0;
        this.#selectedId = undefined;
        this.#renderedSelectedId = undefined;
        this.#top = 0;
    }

    /** Enter filter mode programmatically (e.g. from the picker action menu). */
    startFilter(): void {
        this.filterActive = true;
        this.onChange();
    }

    /** Toggle Recent / Folders grouping programmatically. */
    toggleGroupMode(): void {
        this.groupMode = this.groupMode === "recent" ? "folder" : "recent";
        this.cursor = 0;
        this.#selectedId = undefined;
        this.#renderedSelectedId = undefined;
        this.#top = 0;
        this.onChange();
    }

    /** Toggle archived sessions visibility programmatically. */
    toggleArchived(): void {
        this.showArchived = !this.showArchived;
        this.cursor = 0;
        this.#selectedId = undefined;
        this.#renderedSelectedId = undefined;
        this.#top = 0;
        this.onChange();
    }

    /**
     * Single source of truth for both displayed rows and selectable session order (finding 8).
     * In Folders mode, `selectable` matches the grouped visual sequence rather than ungrouped recency.
     */
    #layout(now = Date.now()): { renderRows: RenderRow[]; selectable: SessionSummary[] } {
        const filtered = filterSessions(this.sessions, this.filter, this.showArchived);
        const renderRows: RenderRow[] = [];
        const selectable: SessionSummary[] = [];

        if (this.filter.trim() !== "") {
            filtered.forEach((session, sessionIndex) => {
                renderRows.push({ kind: "session", session, sessionIndex });
                selectable.push(session);
            });

            return { renderRows, selectable };
        }

        const groups = groupSessions(filtered, this.groupMode, now, this.serverHome);
        let sessionIndex = 0;

        for (const group of groups) {
            renderRows.push({
                kind: "heading",
                label: group.label,
                count: group.sessions.length,
            });

            for (const session of group.sessions) {
                renderRows.push({ kind: "session", session, sessionIndex: sessionIndex++ });
                selectable.push(session);
            }
        }

        return { renderRows, selectable };
    }

    /** Reconcile `cursor` with `#selectedId` so SSE reorders never shift the highlight to another session. */
    #syncSelection(selectable: readonly SessionSummary[]): SessionSummary | undefined {
        if (selectable.length === 0) {
            this.cursor = 0;
            this.#selectedId = undefined;

            return undefined;
        }

        if (this.#selectedId !== undefined) {
            const byId = selectable.findIndex((session) => session.id === this.#selectedId);

            if (byId >= 0) {
                this.cursor = byId;

                return selectable[byId];
            }
        }

        this.cursor = Math.max(0, Math.min(this.cursor, selectable.length - 1));
        const chosen = selectable[this.cursor];

        this.#selectedId = chosen?.id;

        return chosen;
    }

    #moveTo(index: number, selectable: readonly SessionSummary[]): void {
        if (selectable.length === 0) {
            this.cursor = 0;
            this.#selectedId = undefined;
            this.#renderedSelectedId = undefined;

            return;
        }

        this.cursor = Math.max(0, Math.min(selectable.length - 1, index));
        this.#selectedId = selectable[this.cursor]?.id;
        this.#renderedSelectedId = this.#selectedId;
    }

    shown(): SessionSummary[] {
        return this.#layout().selectable;
    }

    selectedSession(): SessionSummary | undefined {
        const { selectable } = this.#layout();

        return this.#syncSelection(selectable);
    }

    /**
     * Resolve a session-targeted action (`Enter`, rename, archive) safely (finding 8):
     * if the session ID highlighted in the last rendered frame vanished before repaint, cancel the action,
     * establish the new selection on screen first, and notify the user.
     */
    #resolveActionTarget(selectable: readonly SessionSummary[]): SessionSummary | undefined {
        const displayedId = this.#renderedSelectedId;

        if (
            displayedId !== undefined &&
            !selectable.some((session) => session.id === displayedId)
        ) {
            this.#syncSelection(selectable);
            this.onSelectionVanished(displayedId);
            this.onChange();

            return undefined;
        }

        return this.#syncSelection(selectable);
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) {
            return;
        }

        const repeat = isKeyRepeat(data);
        const { selectable } = this.#layout();

        if (matchesKey(data, "up")) {
            this.#syncSelection(selectable);
            this.#moveTo(this.cursor - 1, selectable);
            this.onChange();
        } else if (matchesKey(data, "down")) {
            this.#syncSelection(selectable);
            this.#moveTo(this.cursor + 1, selectable);
            this.onChange();
        } else if (matchesKey(data, "pageUp")) {
            this.#syncSelection(selectable);
            this.#moveTo(this.cursor - 10, selectable);
            this.onChange();
        } else if (matchesKey(data, "pageDown")) {
            this.#syncSelection(selectable);
            this.#moveTo(this.cursor + 10, selectable);
            this.onChange();
        } else if (matchesKey(data, "enter")) {
            if (!repeat) {
                const target = this.#resolveActionTarget(selectable);

                if (target !== undefined) {
                    this.onPick(target);
                }
            }
        } else if (matchesKey(data, "tab") || matchesKey(data, "ctrl+g")) {
            // Finding 13: suppress key repeats on non-idempotent grouping toggles.
            if (!repeat) {
                this.toggleGroupMode();
            }
        } else if (matchesKey(data, "ctrl+a")) {
            if (!repeat) {
                this.toggleArchived();
            }
        } else if (matchesKey(data, "ctrl+n")) {
            if (!repeat) {
                this.onNew();
            }
        } else if (matchesKey(data, "ctrl+r") || matchesKey(data, "f2")) {
            if (!repeat) {
                const target = this.#resolveActionTarget(selectable);

                if (target !== undefined) {
                    this.onRename(target);
                }
            }
        } else if (matchesKey(data, "ctrl+x")) {
            if (!repeat) {
                const target = this.#resolveActionTarget(selectable);

                if (target !== undefined) {
                    this.onArchive(target);
                }
            }
        } else if (matchesKey(data, "escape")) {
            if (repeat) {
                return;
            }

            if (this.filter !== "" || this.filterActive) {
                this.filter = "";
                this.filterActive = false;
                this.cursor = 0;
                this.#selectedId = undefined;
                this.#renderedSelectedId = undefined;
                this.onChange();
            } else {
                this.onBack();
            }
        } else if (this.filterActive) {
            if (matchesKey(data, "backspace")) {
                if (this.filter === "") {
                    this.filterActive = false;
                } else {
                    this.filter = this.filter.slice(0, -1);
                    this.cursor = 0;
                    this.#selectedId = undefined;
                    this.#renderedSelectedId = undefined;
                }

                this.onChange();
            } else if (data.length === 1 && data >= " " && data !== "\x7f") {
                this.filter += data;
                this.cursor = 0;
                this.#selectedId = undefined;
                this.#renderedSelectedId = undefined;
                this.onChange();
            }
        } else {
            // Finding 27: phone-friendly printable keys in picker browse mode (no Ctrl/Alt required).
            if (data === "j") {
                this.#syncSelection(selectable);
                this.#moveTo(this.cursor + 1, selectable);
                this.onChange();
            } else if (data === "k") {
                this.#syncSelection(selectable);
                this.#moveTo(this.cursor - 1, selectable);
                this.onChange();
            } else if (repeat) {
                return;
            } else if (data === "/") {
                this.startFilter();
            } else if (data === "m" || data === ".") {
                this.onMenu();
            } else if (data === "n") {
                this.onNew();
            } else if (data === "g") {
                this.toggleGroupMode();
            } else if (data === "a") {
                this.toggleArchived();
            } else if (data === "r") {
                const target = this.#resolveActionTarget(selectable);

                if (target !== undefined) {
                    this.onRename(target);
                }
            } else if (data === "x") {
                const target = this.#resolveActionTarget(selectable);

                if (target !== undefined) {
                    this.onArchive(target);
                }
            } else if (data === "q") {
                this.onBack();
            }
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const now = Date.now();
        const { renderRows, selectable } = this.#layout(now);
        const recentTab =
            this.groupMode === "recent"
                ? theme.accent(theme.bold("Recent"))
                : theme.muted("Recent");
        const folderTab =
            this.groupMode === "folder"
                ? theme.accent(theme.bold("Folders"))
                : theme.muted("Folders");
        const archivedTag = this.showArchived
            ? ` ${theme.faint("·")} ${theme.warning("archived")}`
            : "";
        const tabs = `${recentTab} ${theme.faint("/")} ${folderTab}${archivedTag}`;
        const filterLine = this.filterActive
            ? `  ${theme.accent("Filter:")} ${sanitizeLine(this.filter)}${this.focused ? theme.inverse(" ") : ""}`
            : this.filter !== ""
              ? `  ${theme.muted("Filter:")} ${sanitizeLine(this.filter)}`
              : `  ${theme.muted("Filter:")} ${theme.faint("/ search · m menu")}`;
        const lines = ["", spread(filterLine, `${tabs} `, width), ""];

        if (!this.loaded) {
            return [...lines, theme.muted("  Loading sessions…")];
        }

        if (selectable.length === 0) {
            this.#renderedSelectedId = undefined;

            return [
                ...lines,
                theme.muted(
                    this.filter === ""
                        ? "  No sessions yet. Press n (or m menu) to start one."
                        : "  No session matches.",
                ),
            ];
        }

        const synced = this.#syncSelection(selectable);

        this.#renderedSelectedId = synced?.id;
        const cursorRow = renderRows.findIndex(
            (row) => row.kind === "session" && row.sessionIndex === this.cursor,
        );
        const visibleRows = Math.max(3, this.height() - lines.length);

        // Keep the highlighted row (and its section heading when at the start of a section) in view.
        if (cursorRow >= 0) {
            const desiredTop =
                cursorRow > 0 && renderRows[cursorRow - 1]?.kind === "heading"
                    ? cursorRow - 1
                    : cursorRow;

            this.#top = Math.min(
                Math.max(this.#top, cursorRow - visibleRows + 1),
                desiredTop,
                Math.max(0, renderRows.length - visibleRows),
            );
            this.#top = Math.max(0, this.#top);
        }

        for (const row of renderRows.slice(this.#top, this.#top + visibleRows)) {
            if (row.kind === "heading") {
                const countPart = `(${row.count})`;
                const labelText = sanitizeLine(
                    this.groupMode === "folder"
                        ? shortFolder(
                              row.label,
                              Math.max(12, width - countPart.length - 4),
                              this.serverHome,
                          )
                        : row.label,
                );
                const heading = `  ${theme.accent(theme.bold(labelText))} ${theme.faint(countPart)}`;

                lines.push(truncate(heading, width));
                continue;
            }

            const { session, sessionIndex } = row;
            const here = sessionIndex === this.cursor;
            const unread = isSessionUnread(session, this.seenAt, this.sinceServer);
            const visual = sessionVisualState(session, unread);
            const mark = styledSessionIcon(visual.state, visual.icon, theme);
            const title = sanitizeLine(session.title ?? "New session");
            // Finding 35: keep compact `#id` even on narrow phone panes so duplicate titles stay distinguishable.
            const idPart =
                width >= 54
                    ? `${theme.faint(`#${session.id}`.padEnd(5))} `
                    : `${theme.faint(`#${session.id}`)} `;
            const left = `${here ? theme.accent("›") : " "} ${mark} ${idPart}${here ? theme.bold(title) : title}`;
            const timePart = ago(session.updatedAt, now).padStart(3);
            const statePart =
                visual.label !== "" && width >= 66
                    ? `${styledSessionIcon(visual.state, visual.label, theme)}  `
                    : "";
            const folderPart =
                this.groupMode === "folder" && this.filter.trim() === ""
                    ? ""
                    : width >= 52
                      ? `${theme.muted(shortFolder(sanitizeLine(session.cwd), width >= 90 ? 28 : 16, this.serverHome))}  `
                      : "";
            const right = `${statePart}${folderPart}${theme.faint(timePart)} `;

            lines.push(spread(left, right, width));
        }

        return lines;
    }
}
