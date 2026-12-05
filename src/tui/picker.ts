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
import { padToWidth, spread, truncate } from "./format.ts";
import { formatHeader } from "./header.ts";
import { type HomeBrandInfo, renderBrandBlock, shouldShowBrandBlock } from "./home-brand.ts";
import { renderEmptyState } from "./home-empty.ts";
import { computeHomeLayout, renderSessionPreview } from "./home-preview.ts";
import { HomeStartModel, type StartTargetResolution } from "./home-start.ts";
import { formatHomeSummary, summarizeSessions } from "./home-summary.ts";
import { isSessionUnread, type ModelSummary, type SessionSummary } from "./live.ts";
import {
    dayBucket,
    filterSessions,
    groupSessions,
    type PickerGroupMode,
    type PickerRenderRow,
    renderPickerListRows,
    type SessionGroup,
    type SessionVisualState,
    sessionVisualState,
    todayStart,
} from "./picker-model.ts";
import { sanitizeLine } from "./sanitize.ts";
import { theme, type TuiTheme } from "./theme.ts";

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

export type PickerView = "start" | "list";

export class Picker implements Component, Focusable {
    focused = false;
    // Finding 16: capture PgUp/PgDn/Home/End so the session list scrolls instead of the hidden transcript viewport.
    readonly capturesViewportInput = true;
    /** Active home view: calm initial `start` screen or full searchable `list`. */
    view: PickerView = "list";
    filter = "";
    /** Explicit filter input mode (finding 27): `/` enters filter mode; otherwise printable keys run picker actions. */
    filterActive = false;
    cursor = 0;
    groupMode: PickerGroupMode = "recent";
    showArchived = false;
    sessions: SessionSummary[] = [];
    serverHome: string | undefined;
    serverBase: string | undefined;
    me: { id: string; name: string; role: string } | undefined;
    pocketVersion: string | undefined;
    connection: "connecting" | "open" | "closed" = "open";
    signIn = false;
    models: readonly ModelSummary[] = [];
    seenAt: ReadonlyMap<number, number> = new Map();
    sinceServer = Date.now();
    loaded = false;
    activeTheme: TuiTheme = theme;
    /** The rows the picker component owns on screen (everything above the footer). */
    height: () => number = () => 23;
    /** Total terminal rows (used for the tall-pane brand block rule). */
    paneRows: () => number = () => this.height() + 1;
    /** Clock source for recency buckets and relative ages. */
    now: () => number = () => Date.now();
    readonly #start = new HomeStartModel();
    #top = 0;
    #selectedId: number | undefined;
    /** Session ID most recently shown as highlighted to the user (finding 8: cancel action if it vanished before repaint). */
    #renderedSelectedId: number | undefined;
    onPick: (session: SessionSummary) => void = () => {};
    onBack: () => void = () => {};
    onQuit: () => void = () => {};
    onNew: () => void = () => {};
    onRename: (session: SessionSummary) => void = () => {};
    onArchive: (session: SessionSummary) => void = () => {};
    onMenu: () => void = () => {};
    onSelectionVanished: (previousId: number) => void = () => {};
    onChange: () => void = () => {};

    #resetCursor(resetTop = false): void {
        this.cursor = 0;
        this.#selectedId = undefined;
        this.#renderedSelectedId = undefined;

        if (resetTop) {
            this.#top = 0;
        }
    }

    /** Reset selection and filter when freshly opening the picker. */
    resetSelection(view?: PickerView): void {
        if (view !== undefined) {
            this.view = view;
        }

        this.filter = "";
        this.filterActive = false;
        this.#resetCursor(true);
        this.#start.reset();
    }

    /** Switch to the calm start screen. */
    openStart(): void {
        this.resetSelection("start");
        this.onChange();
    }

    /** Switch to the full session list, optionally focusing the filter input immediately. */
    openList(withFilter = false): void {
        this.view = "list";
        this.filter = "";
        this.filterActive = withFilter;
        this.#resetCursor(true);
        this.onChange();
    }

    /** Enter filter mode programmatically (e.g. from the action menu). */
    startFilter(): void {
        if (this.view === "start") {
            this.openList(true);

            return;
        }

        this.filterActive = true;
        this.onChange();
    }

    /** Active counts for the start screen footer (`totalActive` and number of shown start slots). */
    startCounts(): { totalActive: number; shownCount: number } {
        const plan = this.#start.plan(this.sessions);

        return { totalActive: plan.totalActive, shownCount: plan.selectable.length };
    }

    /** Toggle Recent / Folders grouping programmatically. */
    toggleGroupMode(): void {
        this.groupMode = this.groupMode === "recent" ? "folder" : "recent";
        this.#resetCursor(true);
        this.onChange();
    }

    /** Toggle archived sessions visibility programmatically. */
    toggleArchived(): void {
        this.showArchived = !this.showArchived;
        this.#resetCursor(true);
        this.onChange();
    }

    /**
     * Single source of truth for both displayed rows and selectable session order (finding 8).
     * In Folders mode, `selectable` matches the grouped visual sequence rather than ungrouped recency.
     */
    #layout(now = this.now()): { renderRows: PickerRenderRow[]; selectable: SessionSummary[] } {
        const filtered = filterSessions(this.sessions, this.filter, this.showArchived);
        const renderRows: PickerRenderRow[] = [];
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
        if (this.view === "start") {
            return this.#start.selectedSession(this.sessions);
        }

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

    #step(delta: number, selectable: readonly SessionSummary[]): void {
        this.#syncSelection(selectable);
        this.#moveTo(this.cursor + delta, selectable);
        this.onChange();
    }

    #actOnSelected(
        selectable: readonly SessionSummary[],
        fn: (session: SessionSummary) => void,
    ): void {
        const target = this.#resolveActionTarget(selectable);

        if (target !== undefined) {
            fn(target);
        }
    }

    #applyStartTarget(res: StartTargetResolution): void {
        if (res.status === "ok") {
            this.onPick(res.session);
        } else if (res.status === "vanished") {
            this.onSelectionVanished(res.previousId);
            this.onChange();
        }
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) {
            return;
        }

        const repeat = isKeyRepeat(data);

        if (this.view === "start") {
            this.#start.handleInput(data, repeat, this.sessions, {
                onTarget: (res) => this.#applyStartTarget(res),
                onOpenList: (withFilter) => this.openList(withFilter),
                onNew: () => this.onNew(),
                onMenu: () => this.onMenu(),
                onQuit: () => this.onQuit(),
                onChange: () => this.onChange(),
            });

            return;
        }

        const { selectable } = this.#layout();

        if (matchesKey(data, "up")) {
            this.#step(-1, selectable);
        } else if (matchesKey(data, "down")) {
            this.#step(1, selectable);
        } else if (matchesKey(data, "pageUp")) {
            this.#step(-10, selectable);
        } else if (matchesKey(data, "pageDown")) {
            this.#step(10, selectable);
        } else if (matchesKey(data, "enter")) {
            if (!repeat) {
                this.#actOnSelected(selectable, (s) => this.onPick(s));
            }
        } else if (matchesKey(data, "tab") || matchesKey(data, "ctrl+g")) {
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
                this.#actOnSelected(selectable, (s) => this.onRename(s));
            }
        } else if (matchesKey(data, "ctrl+x")) {
            if (!repeat) {
                this.#actOnSelected(selectable, (s) => this.onArchive(s));
            }
        } else if (matchesKey(data, "escape")) {
            if (repeat) {
                return;
            }

            if (this.filter !== "" || this.filterActive) {
                this.filter = "";
                this.filterActive = false;
                this.#resetCursor();
                this.onChange();
            } else {
                // Back to the session the person came from (Ctrl+O), else to the start screen.
                this.onBack();
            }
        } else if (this.filterActive) {
            if (matchesKey(data, "backspace")) {
                if (this.filter === "") {
                    this.filterActive = false;
                } else {
                    this.filter = this.filter.slice(0, -1);
                    this.#resetCursor();
                }

                this.onChange();
            } else if (data.length === 1 && data >= " " && data !== "\x7f") {
                this.filter += data;
                this.#resetCursor();
                this.onChange();
            }
        } else if (data === "j" || data === "k") {
            // Finding 27: phone-friendly printable keys in picker browse mode (no Ctrl/Alt required).
            this.#step(data === "j" ? 1 : -1, selectable);
        } else if (!repeat) {
            if (data === "/") {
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
                this.#actOnSelected(selectable, (s) => this.onRename(s));
            } else if (data === "x") {
                this.#actOnSelected(selectable, (s) => this.onArchive(s));
            } else if (data === "q") {
                this.onBack();
            }
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const now = this.now();
        const t = this.activeTheme;
        const pickerHeight = Math.max(4, this.height());
        const brandInfo: HomeBrandInfo = {
            ...(this.serverBase === undefined ? {} : { serverBase: this.serverBase }),
            ...(this.me === undefined ? {} : { me: this.me }),
            ...(this.pocketVersion === undefined ? {} : { pocketVersion: this.pocketVersion }),
            connection: this.connection,
            signIn: this.signIn,
        };

        if (this.view === "start") {
            return this.#start.render({
                width,
                pickerHeight,
                paneRows: this.paneRows(),
                loaded: this.loaded,
                sessions: this.sessions,
                serverHome: this.serverHome,
                brandInfo,
                models: this.models,
                seenAt: this.seenAt,
                sinceServer: this.sinceServer,
                now,
                activeTheme: t,
            });
        }

        const { renderRows, selectable } = this.#layout(now);
        const layout = computeHomeLayout(width);
        const contentWidth = layout.contentWidth;
        const showPreview = layout.previewWidth > 0 && this.loaded && selectable.length > 0;
        const counts = summarizeSessions(this.sessions, this.seenAt, this.sinceServer);
        const summaryLine = this.loaded
            ? formatHomeSummary(counts, contentWidth, {
                  ...(this.filter.trim() === "" ? {} : { matchingCount: selectable.length }),
                  activeTheme: t,
              })
            : "";
        const recentTab =
            this.groupMode === "recent" ? t.accent(t.bold("Recent")) : t.muted("Recent");
        const folderTab =
            this.groupMode === "folder" ? t.accent(t.bold("Folders")) : t.muted("Folders");
        const archivedLabel = contentWidth < 50 ? "+arch" : "archived";
        const archivedTag = this.showArchived ? ` ${t.faint("·")} ${t.warning(archivedLabel)}` : "";
        const tabs = `${recentTab} ${t.faint("/")} ${folderTab}${archivedTag}`;
        const filterLine = this.filterActive
            ? `  ${t.accent("Filter:")} ${sanitizeLine(this.filter)}${this.focused ? t.inverse(" ") : ""}`
            : this.filter !== ""
              ? `  ${t.muted("Filter:")} ${sanitizeLine(this.filter)}`
              : `  ${t.muted("/ filter")}`;
        const controlsLine = spread(filterLine, `${tabs} `, contentWidth);
        const dividerLine =
            contentWidth < 8
                ? ""
                : showPreview
                  ? `  ${t.faint(`${"─".repeat(layout.listWidth - 1)}┬${"─".repeat(layout.previewWidth)}`)}`
                  : `  ${t.faint("─".repeat(contentWidth - 3))}`;
        const tailChrome = [
            ...(summaryLine === "" ? [] : [summaryLine]),
            controlsLine,
            dividerLine,
        ];
        const brandLines = renderBrandBlock(contentWidth, brandInfo, t);
        const showBrand = shouldShowBrandBlock({
            paneRows: this.paneRows(),
            pickerHeight,
            brandChromeRows: brandLines.length + tailChrome.length,
            listRowCount: renderRows.length,
        });
        const topLines = showBrand
            ? brandLines
            : [
                  formatHeader(
                      "picker",
                      {
                          connection: this.connection,
                          signIn: this.signIn,
                          error: undefined,
                          me: this.me,
                          session: undefined,
                          missing: undefined,
                          view: undefined,
                      },
                      width,
                      t,
                  ),
                  ...(summaryLine === "" ? [""] : []),
              ];
        const chromeLines = [...topLines, ...tailChrome];
        const bodyHeight = Math.max(3, pickerHeight - chromeLines.length);

        if (!this.loaded) {
            return [...chromeLines, "", t.muted("  Loading sessions…")].slice(0, pickerHeight);
        }

        if (selectable.length === 0) {
            this.#renderedSelectedId = undefined;

            return [
                ...chromeLines,
                ...renderEmptyState({
                    width: contentWidth,
                    height: bodyHeight,
                    filter: this.filter,
                    archivedCount: counts.archived,
                    activeTheme: t,
                }),
            ].slice(0, pickerHeight);
        }

        const synced = this.#syncSelection(selectable);

        this.#renderedSelectedId = synced?.id;
        const cursorRow = renderRows.findIndex(
            (row) => row.kind === "session" && row.sessionIndex === this.cursor,
        );

        // Keep the highlighted row (and its section heading when at the start of a section) in view.
        if (cursorRow >= 0) {
            const desiredTop =
                cursorRow > 0 && renderRows[cursorRow - 1]?.kind === "heading"
                    ? cursorRow - 1
                    : cursorRow;

            this.#top = Math.min(
                Math.max(this.#top, cursorRow - bodyHeight + 1),
                desiredTop,
                Math.max(0, renderRows.length - bodyHeight),
            );
            this.#top = Math.max(0, this.#top);
        }

        const listWidth = showPreview ? layout.listWidth : contentWidth;
        const visibleSlice = renderRows.slice(this.#top, this.#top + bodyHeight);
        const listLines = renderPickerListRows(visibleSlice, {
            listWidth,
            cursor: this.cursor,
            groupMode: this.groupMode,
            filter: this.filter,
            serverHome: this.serverHome,
            seenAt: this.seenAt,
            sinceServer: this.sinceServer,
            now,
            activeTheme: t,
        });

        if (!showPreview || synced === undefined) {
            return [...chromeLines, ...listLines].slice(0, pickerHeight);
        }

        const previewLines = renderSessionPreview(synced, layout.previewWidth, bodyHeight, {
            now,
            ...(this.serverHome === undefined ? {} : { serverHome: this.serverHome }),
            unread: isSessionUnread(synced, this.seenAt, this.sinceServer),
            models: this.models,
            activeTheme: t,
        });
        const divider = ` ${t.faint("│")} `;
        const bodyLines: string[] = [];

        // Run the vertical panel divider down the full height of the list region to the footer.
        for (let i = 0; i < bodyHeight; i++) {
            const leftCell = padToWidth(listLines[i] ?? "", listWidth);
            const rightCell = truncate(previewLines[i] ?? "", layout.previewWidth);

            bodyLines.push(`${leftCell}${divider}${rightCell}`);
        }

        return [...chromeLines, ...bodyLines].slice(0, pickerHeight);
    }
}
