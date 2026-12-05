/**
 * Initial start screen for pocket-tui: a calm, non-scrolling overview with brand block (or 1-line header on short
 * panes), "Needs you" (at most 4 waiting/failed sessions), "Recent" (filling up to 9 numbered rows total), live
 * calm ordering (re-sorting only when the "Needs you" set changes), presented-frame resolution for digit keys 1–9
 * and Enter, and the shared right-hand preview panel on wide panes (`>= 110` cols).
 */
import { matchesKey } from "@earendil-works/pi-tui";
import { defined } from "./format.ts";
import {
    compactHomeHeader,
    type HomeBrandInfo,
    renderBrandBlock,
    shouldShowBrandBlock,
} from "./home-brand.ts";
import { renderEmptyState } from "./home-empty.ts";
import { computeHomeLayout, renderSplitPreviewBody } from "./home-preview.ts";
import {
    isSessionUnread,
    type ModelSummary,
    newestFirst,
    type SessionSummary,
} from "./live-types.ts";
import { type ApprovalContext, approvalRights } from "./masked-input.ts";
import { type PickerRenderRow, renderPickerListRows } from "./picker-model.ts";
import type { Approval } from "./state.ts";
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

function needsCurrentPerson(session: SessionSummary, context?: ApprovalContext): boolean {
    if (session.waiting !== true) {
        return false;
    }

    if (context?.me === undefined) {
        return true;
    }

    const ask = session.approval;

    if (ask === undefined) {
        return context.me.role !== "viewer";
    }

    const approval: Approval = {
        id: ask.id,
        tool: ask.tool,
        subject: ask.subject,
        reason: ask.reason,
        ...defined({
            requestedBy: ask.requestedBy,
            form: ask.form === true ? { title: "", fields: [], submit: "" } : undefined,
        }),
    };

    return approvalRights(approval, context).canAllow;
}

/** Partition active sessions into "Needs you" (answerable waits first, then failed; newest first) and "Recent". */
export function partitionStartSessions(
    sessions: readonly SessionSummary[],
    context?: ApprovalContext,
): {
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

        if (needsCurrentPerson(session, context)) {
            waiting.push(session);
        } else if (session.failed === true) {
            failed.push(session);
        } else {
            recent.push(session);
        }
    }

    const needs = [...waiting, ...failed];
    const needsSignature = [...waiting.map((s) => `${s.id}:w`), ...failed.map((s) => `${s.id}:f`)]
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
    approvalContext: ApprovalContext = {};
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
            partitionStartSessions(sessions, this.approvalContext);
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
            const refill = (
                ids: number[],
                source: readonly SessionSummary[],
                limit: number,
                keep: (id: number) => boolean,
            ): number[] => {
                const next = ids.filter(keep);

                for (const session of source) {
                    if (next.length >= limit) {
                        break;
                    }

                    if (!next.includes(session.id)) {
                        next.push(session.id);
                    }
                }

                return next;
            };

            this.#pinnedNeedsIds = refill(this.#pinnedNeedsIds, needs, MAX_NEEDS_YOU, (id) =>
                needsIdSet.has(id),
            );
            this.#pinnedRecentIds = refill(
                this.#pinnedRecentIds,
                recent,
                MAX_START_ROWS,
                (id) => byId.has(id) && !needsIdSet.has(id),
            );
        }

        const { maxNeeds, maxRecent } = startRowBudgets(
            this.#pinnedNeedsIds.length,
            this.#pinnedRecentIds.length,
            bodyHeight,
        );
        const take = (ids: readonly number[], limit: number) =>
            ids
                .slice(0, limit)
                .map((id) => byId.get(id)!)
                .filter(Boolean);
        const needsShown = take(this.#pinnedNeedsIds, maxNeeds);
        const recentShown = take(this.#pinnedRecentIds, maxRecent);
        const renderRows: PickerRenderRow[] = [];
        const selectable: SessionSummary[] = [];

        const pushSection = (label: string, rows: readonly SessionSummary[], gap: boolean) => {
            if (rows.length === 0) {
                return;
            }

            if (gap) {
                renderRows.push({ kind: "blank" });
            }

            renderRows.push({ kind: "heading", label });

            for (const session of rows) {
                renderRows.push({
                    kind: "session",
                    session,
                    sessionIndex: selectable.length,
                    prefix: String(selectable.length + 1),
                });
                selectable.push(session);
            }
        };

        pushSection("Needs you", needsShown, false);
        pushSection("Recent", recentShown, needsShown.length > 0);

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
        this.#renderedSelectedId =
            this.#selectedId !== undefined && this.#presentedIds.includes(this.#selectedId)
                ? this.#selectedId
                : undefined;
    }

    selectedSession(sessions: readonly SessionSummary[]): SessionSummary | undefined {
        const { selectable } = this.plan(sessions);

        return this.syncSelection(selectable);
    }

    #resolvePresentedId(
        presentedId: number | undefined,
        sessions: readonly SessionSummary[],
    ): StartTargetResolution {
        if (presentedId === undefined) {
            return { status: "empty" };
        }

        const found = sessions.find(
            (session) => session.id === presentedId && session.archived !== true,
        );

        if (found !== undefined) {
            return { status: "ok", session: found };
        }

        this.syncSelection(this.plan(sessions).selectable);

        return { status: "vanished", previousId: presentedId };
    }

    /** Resolve digit key `1`–`9` against the exact session ID painted at that slot in the last rendered frame. */
    resolveDigit(digit: number, sessions: readonly SessionSummary[]): StartTargetResolution {
        return this.#resolvePresentedId(this.#presentedIds[digit - 1], sessions);
    }

    /** Resolve `Enter` strictly against the highlighted session ID from the last painted frame. */
    resolveSelected(sessions: readonly SessionSummary[]): StartTargetResolution {
        return this.#resolvePresentedId(this.#renderedSelectedId, sessions);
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
            : [compactHomeHeader(options.brandInfo, width, t), ""];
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

        const bodyLines = renderSplitPreviewBody(listLines, synced, layout, bodyHeight, {
            now: options.now,
            serverHome: options.serverHome,
            unread: isSessionUnread(synced, options.seenAt, options.sinceServer),
            models: options.models,
            activeTheme: t,
        });

        return [...topLines, ...bodyLines].slice(0, pickerHeight);
    }
}
