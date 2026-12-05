/**
 * Initial start screen for pocket-tui: a calm, non-scrolling overview with brand block (or 1-line header on short
 * panes), "Needs you" (at most 4 waiting/failed sessions), "Recent" (filling up to 9 numbered rows total), live
 * calm ordering (re-sorting only when the "Needs you" set changes), presented-frame resolution for digit keys 1–9
 * and Enter, and the shared right-hand preview panel on wide panes (`>= 110` cols).
 */
import { matchesKey } from "@earendil-works/pi-tui";
import { padToWidth, truncate } from "./format.ts";
import { formatHeader } from "./header.ts";
import { type HomeBrandInfo, renderBrandBlock, shouldShowBrandBlock } from "./home-brand.ts";
import { renderEmptyState } from "./home-empty.ts";
import { computeHomeLayout, renderSessionPreview } from "./home-preview.ts";
import { isSessionUnread, type ModelSummary, newestFirst, type SessionSummary } from "./live.ts";
import { type PickerRenderRow, renderPickerListRows } from "./picker-model.ts";
import { theme, type TuiTheme } from "./theme.ts";

/** Maximum rows shown under "Needs you" on the start screen. */
export const MAX_NEEDS_YOU = 4;

/** Maximum numbered rows shown in total on the start screen (keys 1–9). */
export const MAX_START_ROWS = 9;

export type StartTargetResolution =
    | { status: "ok"; session: SessionSummary }
    | { status: "vanished"; previousId: number }
    | { status: "empty" };

export interface StartPlan {
    renderRows: PickerRenderRow[];
    selectable: SessionSummary[];
    totalActive: number;
    archivedCount: number;
}

/** Partition active sessions into "Needs you" (waiting first, then failed; newest first inside each) and "Recent". */
export function partitionStartSessions(sessions: readonly SessionSummary[]): {
    needs: SessionSummary[];
    recent: SessionSummary[];
    totalActive: number;
    archivedCount: number;
    needsSignature: string;
} {
    const waiting: SessionSummary[] = [];
    const failed: SessionSummary[] = [];
    const recent: SessionSummary[] = [];
    let archivedCount = 0;

    for (const session of newestFirst(sessions)) {
        if (session.archived === true) {
            archivedCount++;
            continue;
        }

        if (session.waiting === true) {
            waiting.push(session);
        } else if (session.failed === true) {
            failed.push(session);
        } else {
            recent.push(session);
        }
    }

    const needs = [...waiting, ...failed];
    const needsSignature = needs
        .map((session) => `${session.id}:${session.waiting === true ? "w" : "f"}`)
        .sort()
        .join(",");

    return {
        needs,
        recent,
        totalActive: needs.length + recent.length,
        archivedCount,
        needsSignature,
    };
}

/** Compute how many "Needs you" and "Recent" rows fit inside `bodyHeight` without ever scrolling. */
export function startRowBudgets(
    needsCount: number,
    recentCount: number,
    bodyHeight: number,
): { maxNeeds: number; maxRecent: number } {
    if (bodyHeight < 2) {
        return { maxNeeds: 0, maxRecent: 0 };
    }

    if (needsCount === 0) {
        return {
            maxNeeds: 0,
            maxRecent: Math.min(MAX_START_ROWS, recentCount, Math.max(0, bodyHeight - 1)),
        };
    }

    if (recentCount === 0) {
        return {
            maxNeeds: Math.min(MAX_NEEDS_YOU, needsCount, Math.max(0, bodyHeight - 1)),
            maxRecent: 0,
        };
    }

    const maxNeeds = Math.min(MAX_NEEDS_YOU, needsCount, Math.max(0, bodyHeight - 1));
    const usedByNeeds = 1 + maxNeeds;
    // Recent needs 1 blank separator + 1 heading + at least 1 row.
    const remainingForRecent = bodyHeight - usedByNeeds - 2;
    const maxRecent =
        remainingForRecent >= 1
            ? Math.min(MAX_START_ROWS - maxNeeds, recentCount, remainingForRecent)
            : 0;

    return { maxNeeds, maxRecent };
}

/**
 * Stateful model for the start screen: preserves calm row order across live updates (re-sorting only when the
 * "Needs you" set changes), tracks highlighted session by ID, and resolves digit keys `1–9` and `Enter` against
 * the exact frame last painted on screen.
 */
export class HomeStartModel {
    cursor = 0;
    #selectedId: number | undefined;
    #renderedSelectedId: number | undefined;
    #presentedIds: number[] = [];
    #needsSignature: string | undefined;
    #pinnedNeedsIds: number[] = [];
    #pinnedRecentIds: number[] = [];
    #lastBodyHeight = 20;

    reset(): void {
        this.cursor = 0;
        this.#selectedId = undefined;
        this.#renderedSelectedId = undefined;
        this.#presentedIds = [];
        this.#needsSignature = undefined;
        this.#pinnedNeedsIds = [];
        this.#pinnedRecentIds = [];
    }

    /** Number of numbered rows shown in the most recent frame (for footer hint range). */
    get presentedCount(): number {
        return this.#presentedIds.length;
    }

    /** Compute the calm, height-fitted sections and numbered rows for `sessions`. */
    plan(sessions: readonly SessionSummary[], bodyHeight = this.#lastBodyHeight): StartPlan {
        const { needs, recent, totalActive, archivedCount, needsSignature } =
            partitionStartSessions(sessions);
        const byId = new Map<number, SessionSummary>();

        for (const session of needs) {
            byId.set(session.id, session);
        }

        for (const session of recent) {
            byId.set(session.id, session);
        }

        const needsIdSet = new Set(needs.map((session) => session.id));

        if (this.#needsSignature === undefined || this.#needsSignature !== needsSignature) {
            this.#needsSignature = needsSignature;
            this.#pinnedNeedsIds = needs.slice(0, MAX_NEEDS_YOU).map((session) => session.id);
            this.#pinnedRecentIds = recent.slice(0, MAX_START_ROWS).map((session) => session.id);
        } else {
            // Keep existing row order calm; refresh objects in place and backfill only if slots opened up.
            this.#pinnedNeedsIds = this.#pinnedNeedsIds.filter((id) => needsIdSet.has(id));

            for (const session of needs) {
                if (this.#pinnedNeedsIds.length >= MAX_NEEDS_YOU) {
                    break;
                }

                if (!this.#pinnedNeedsIds.includes(session.id)) {
                    this.#pinnedNeedsIds.push(session.id);
                }
            }

            this.#pinnedRecentIds = this.#pinnedRecentIds.filter(
                (id) => byId.has(id) && !needsIdSet.has(id),
            );

            for (const session of recent) {
                if (this.#pinnedRecentIds.length >= MAX_START_ROWS) {
                    break;
                }

                if (!this.#pinnedRecentIds.includes(session.id)) {
                    this.#pinnedRecentIds.push(session.id);
                }
            }
        }

        const { maxNeeds, maxRecent } = startRowBudgets(
            this.#pinnedNeedsIds.length,
            this.#pinnedRecentIds.length,
            bodyHeight,
        );
        const needsShown = this.#pinnedNeedsIds
            .slice(0, maxNeeds)
            .map((id) => byId.get(id)!)
            .filter(Boolean);
        const recentShown = this.#pinnedRecentIds
            .slice(0, maxRecent)
            .map((id) => byId.get(id)!)
            .filter(Boolean);
        const renderRows: PickerRenderRow[] = [];
        const selectable: SessionSummary[] = [];
        let num = 1;

        if (needsShown.length > 0) {
            renderRows.push({ kind: "heading", label: "Needs you" });

            for (const session of needsShown) {
                renderRows.push({
                    kind: "session",
                    session,
                    sessionIndex: selectable.length,
                    prefix: String(num++),
                });
                selectable.push(session);
            }
        }

        if (recentShown.length > 0) {
            if (needsShown.length > 0) {
                renderRows.push({ kind: "blank" });
            }

            renderRows.push({ kind: "heading", label: "Recent" });

            for (const session of recentShown) {
                renderRows.push({
                    kind: "session",
                    session,
                    sessionIndex: selectable.length,
                    prefix: String(num++),
                });
                selectable.push(session);
            }
        }

        return { renderRows, selectable, totalActive, archivedCount };
    }

    syncSelection(selectable: readonly SessionSummary[]): SessionSummary | undefined {
        if (selectable.length === 0) {
            this.cursor = 0;
            this.#selectedId = undefined;

            return undefined;
        }

        if (this.#selectedId !== undefined) {
            const idx = selectable.findIndex((session) => session.id === this.#selectedId);

            if (idx >= 0) {
                this.cursor = idx;

                return selectable[idx];
            }
        }

        this.cursor = Math.max(0, Math.min(this.cursor, selectable.length - 1));
        const chosen = selectable[this.cursor];

        this.#selectedId = chosen?.id;

        return chosen;
    }

    step(delta: number, sessions: readonly SessionSummary[]): void {
        const { selectable } = this.plan(sessions);

        this.syncSelection(selectable);

        if (selectable.length === 0) {
            this.cursor = 0;
            this.#selectedId = undefined;
            this.#renderedSelectedId = undefined;

            return;
        }

        this.cursor = Math.max(0, Math.min(selectable.length - 1, this.cursor + delta));
        this.#selectedId = selectable[this.cursor]?.id;
        this.#renderedSelectedId = this.#selectedId;
    }

    selectedSession(sessions: readonly SessionSummary[]): SessionSummary | undefined {
        const { selectable } = this.plan(sessions);

        return this.syncSelection(selectable);
    }

    /**
     * Resolve digit key `1`–`9` against the exact session ID painted at that slot in the last rendered frame.
     * If that session still exists in `sessions`, open it even if a live reorder moved it before repaint; if it
     * vanished (archived/removed), cancel safely and report `vanished`.
     */
    resolveDigit(digit: number, sessions: readonly SessionSummary[]): StartTargetResolution {
        const idx = digit - 1;

        if (idx < 0 || idx >= this.#presentedIds.length) {
            return { status: "empty" };
        }

        const presentedId = this.#presentedIds[idx]!;
        const found = sessions.find(
            (session) => session.id === presentedId && session.archived !== true,
        );

        if (found !== undefined) {
            return { status: "ok", session: found };
        }

        const { selectable } = this.plan(sessions);

        this.syncSelection(selectable);

        return { status: "vanished", previousId: presentedId };
    }

    /** Resolve `Enter` against the highlighted session ID from the last painted frame. */
    resolveSelected(sessions: readonly SessionSummary[]): StartTargetResolution {
        const displayedId = this.#renderedSelectedId;

        if (displayedId !== undefined) {
            const found = sessions.find(
                (session) => session.id === displayedId && session.archived !== true,
            );

            if (found !== undefined) {
                return { status: "ok", session: found };
            }

            const { selectable } = this.plan(sessions);

            this.syncSelection(selectable);

            return { status: "vanished", previousId: displayedId };
        }

        const { selectable } = this.plan(sessions);
        const chosen = this.syncSelection(selectable);

        return chosen === undefined ? { status: "empty" } : { status: "ok", session: chosen };
    }

    /** Route keyboard input while the start screen is active (digits 1–9, navigation, s/Tab/g, /, n, m, q). */
    handleInput(
        data: string,
        repeat: boolean,
        sessions: readonly SessionSummary[],
        cb: {
            onTarget: (res: StartTargetResolution) => void;
            onOpenList: (withFilter: boolean) => void;
            onNew: () => void;
            onMenu: () => void;
            onQuit: () => void;
            onChange: () => void;
        },
    ): void {
        if (matchesKey(data, "up") || data === "k") {
            this.step(-1, sessions);
            cb.onChange();
        } else if (matchesKey(data, "down") || data === "j") {
            this.step(1, sessions);
            cb.onChange();
        } else if (matchesKey(data, "enter")) {
            if (!repeat) {
                cb.onTarget(this.resolveSelected(sessions));
            }
        } else if (matchesKey(data, "tab") || matchesKey(data, "ctrl+g")) {
            if (!repeat) {
                cb.onOpenList(false);
            }
        } else if (matchesKey(data, "ctrl+n")) {
            if (!repeat) {
                cb.onNew();
            }
        } else if (!repeat) {
            if (data.length === 1 && data >= "1" && data <= "9") {
                cb.onTarget(this.resolveDigit(Number(data), sessions));
            } else if (data === "s" || data === "g") {
                cb.onOpenList(false);
            } else if (data === "/") {
                cb.onOpenList(true);
            } else if (data === "n") {
                cb.onNew();
            } else if (data === "m" || data === ".") {
                cb.onMenu();
            } else if (data === "q") {
                cb.onQuit();
            }
        }
    }

    /** Render the full start screen within `width × pickerHeight`, reusing `renderPickerListRows`. */
    render(options: {
        width: number;
        pickerHeight: number;
        paneRows: number;
        loaded: boolean;
        sessions: readonly SessionSummary[];
        serverHome: string | undefined;
        brandInfo: HomeBrandInfo;
        models: readonly ModelSummary[];
        seenAt: ReadonlyMap<number, number>;
        sinceServer: number;
        now: number;
        activeTheme?: TuiTheme;
    }): string[] {
        const t = options.activeTheme ?? theme;
        const { width, pickerHeight, paneRows, loaded, sessions } = options;
        const layout = computeHomeLayout(width);
        const contentWidth = layout.contentWidth;
        const brandLines = renderBrandBlock(contentWidth, options.brandInfo, t);
        const probePlan = this.plan(sessions, Math.max(3, pickerHeight - brandLines.length));
        const showBrand = shouldShowBrandBlock({
            paneRows,
            pickerHeight,
            brandChromeRows: brandLines.length,
            listRowCount: probePlan.renderRows.length,
        });
        const topLines = showBrand
            ? brandLines
            : [
                  formatHeader(
                      "picker",
                      {
                          connection: options.brandInfo.connection,
                          signIn: options.brandInfo.signIn,
                          error: undefined,
                          me: options.brandInfo.me,
                          session: undefined,
                          missing: undefined,
                          view: undefined,
                      },
                      width,
                      t,
                  ),
                  "",
              ];
        const bodyHeight = Math.max(3, pickerHeight - topLines.length);

        this.#lastBodyHeight = bodyHeight;

        if (!loaded) {
            this.#presentedIds = [];
            this.#renderedSelectedId = undefined;

            return [...topLines, t.muted("  Loading sessions…")].slice(0, pickerHeight);
        }

        const plan = this.plan(sessions, bodyHeight);

        if (plan.selectable.length === 0) {
            this.#presentedIds = [];
            this.#renderedSelectedId = undefined;

            return [
                ...topLines,
                ...renderEmptyState({
                    width: contentWidth,
                    height: bodyHeight,
                    filter: "",
                    archivedCount: plan.archivedCount,
                    activeTheme: t,
                }),
            ].slice(0, pickerHeight);
        }

        const synced = this.syncSelection(plan.selectable);

        this.#presentedIds = plan.selectable.map((session) => session.id);
        this.#renderedSelectedId = synced?.id;

        const showPreview = layout.previewWidth > 0 && synced !== undefined;
        const listWidth = showPreview ? layout.listWidth : contentWidth;
        const listLines = renderPickerListRows(plan.renderRows, {
            listWidth,
            cursor: this.cursor,
            groupMode: "recent",
            filter: "",
            serverHome: options.serverHome,
            seenAt: options.seenAt,
            sinceServer: options.sinceServer,
            now: options.now,
            activeTheme: t,
            showFolder: width >= 80,
            stateMinWidth: 40,
        });

        if (!showPreview || synced === undefined) {
            return [...topLines, ...listLines].slice(0, pickerHeight);
        }

        const previewLines = renderSessionPreview(synced, layout.previewWidth, bodyHeight, {
            now: options.now,
            ...(options.serverHome === undefined ? {} : { serverHome: options.serverHome }),
            unread: isSessionUnread(synced, options.seenAt, options.sinceServer),
            models: options.models,
            activeTheme: t,
        });
        const divider = ` ${t.faint("│")} `;
        const bodyLines: string[] = [];

        for (let i = 0; i < bodyHeight; i++) {
            const leftCell = padToWidth(listLines[i] ?? "", listWidth);
            const rightCell = truncate(previewLines[i] ?? "", layout.previewWidth);

            bodyLines.push(`${leftCell}${divider}${rightCell}`);
        }

        return [...topLines, ...bodyLines].slice(0, pickerHeight);
    }
}
