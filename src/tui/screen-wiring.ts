/**
 * Event wiring, action menu launchers, and session-view synchronization helpers extracted from `screen.ts`.
 */
import type { TuiAltScreen } from "@earendil-works/pi-tui";
import { buildPickerActionMenuItems, buildSessionActionMenuItems } from "./action-menus.ts";
import type { ScreenActions } from "./actions.ts";
import type { Composer } from "./composer.ts";
import type { KeyOverrides } from "./keys.ts";
import type { Live } from "./live.ts";
import type { OverlayLaunchers } from "./overlay-launchers.ts";
import type { OverlayManager } from "./overlays.ts";
import type { Picker } from "./picker.ts";
import { sanitizeLine } from "./sanitize.ts";
import { formatApprovalNotice } from "./screen-helpers.ts";
import { type SessionController, userHistoryMessages } from "./session-controller.ts";
import { transcriptParts } from "./state.ts";
import type { PagingScrollView, RowBounds, ScrollAnchor, TranscriptView } from "./transcript.ts";
import type { WaitingCard } from "./waiting-card.ts";

export interface ScreenWiringDeps {
    readonly tui: TuiAltScreen;
    readonly live: Live;
    readonly transcript: TranscriptView;
    readonly scroll: PagingScrollView;
    readonly picker: Picker;
    readonly card: WaitingCard;
    readonly composer: Composer;
    readonly sessions: SessionController;
    readonly launchers: OverlayLaunchers;
    readonly actions: ScreenActions;
    getPreviousSession(): number | undefined;
    openSession(id: number): void;
    takePendingAnchor(): { anchor: ScrollAnchor; expectedScrollSeq: number } | undefined;
    bumpFocusGeneration(): void;
    ensureVisible(bounds: RowBounds | undefined): void;
    refreshStatusStrip(): void;
    updateFooter(): void;
    openPickerActionMenu(): void;
    openSessionActionMenu(): void;
    handleKey(data: string): { consume?: boolean } | undefined;
    onLiveChange(): void;
}

/** Connect component callbacks, input listeners, and live stream notifications for `Screen`. */
export function wireScreenComponents(deps: ScreenWiringDeps): void {
    const { tui, live, transcript, scroll, picker, card, composer, sessions, launchers, actions } =
        deps;

    transcript.getViewport = () => ({
        scrollTop: scroll.scrollTop,
        viewportHeight: Math.max(
            10,
            scroll.viewportHeight > 0 ? scroll.viewportHeight : tui.terminal.rows - 8,
        ),
        followingEnd: scroll.isFollowingEnd,
    });
    transcript.onHeightChange = () => tui.requestRender();

    scroll.onScrollUp = (userInitiated) => {
        deps.refreshStatusStrip();
        setImmediate(() => sessions.maybeLoadEarlier(userInitiated));
    };

    scroll.onAfterLayout = () => {
        deps.refreshStatusStrip();
        const pending = deps.takePendingAnchor();

        if (pending === undefined || scroll.scrollSeq !== pending.expectedScrollSeq) {
            return;
        }

        const line = transcript.lineForAnchor(pending.anchor);

        if (line !== undefined) {
            const moved = line !== scroll.scrollTop;

            scroll.scrollToAnchor(line);

            if (moved) {
                tui.requestRender();
            }
        }
    };

    picker.height = () => tui.terminal.rows - 2;
    picker.onPick = (session) => deps.openSession(session.id);

    picker.onBack = () => {
        const prev = deps.getPreviousSession();

        if (prev !== undefined) {
            deps.openSession(prev);
        }
    };

    picker.onNew = () => launchers.openNewSession();
    picker.onRename = (session) => launchers.openRenameSession(session);
    picker.onArchive = (session) => launchers.openArchiveConfirm(session);
    picker.onMenu = () => deps.openPickerActionMenu();

    picker.onSelectionVanished = () => {
        tui.flash("Session list changed; press again to act on the newly highlighted session.");
        tui.requestRender();
    };

    picker.onChange = () => tui.requestRender();

    transcript.onSelectChange = (bounds) => {
        deps.ensureVisible(bounds);
        sessions.maybeLoadEarlier(true);
        deps.updateFooter();
        tui.requestRender();
    };

    transcript.onToggleExpand = (row, expanded) => {
        if (expanded) {
            void sessions.fetchFullIfNeeded(row);
        }

        tui.requestRender();
    };

    transcript.onViewDetail = (row) => launchers.openDetailOverlay(row);
    transcript.onCopy = (row) => void actions.copyRow(row);
    transcript.onActionMenu = () => deps.openSessionActionMenu();

    transcript.onScrollLines = (delta) => {
        scroll.scrollBy(delta);
        deps.refreshStatusStrip();
        tui.requestRender();
    };

    transcript.onScrollEdge = (edge) => {
        if (edge === "start") {
            scroll.scrollToStart();
        } else {
            scroll.scrollToEnd();
        }

        deps.refreshStatusStrip();
        tui.requestRender();
    };

    transcript.onLeave = () => {
        transcript.clearSelection();
        deps.bumpFocusGeneration();
        tui.setFocus(composer.editor);
        deps.updateFooter();
        tui.requestRender();
    };

    card.onAnswer = (approval, allow, values) => void actions.answer(approval, allow, values);

    card.onSelectChange = () => {
        deps.updateFooter();
        tui.requestRender();
    };

    card.onLeave = () => {
        deps.bumpFocusGeneration();
        tui.setFocus(composer.editor);
        deps.updateFooter();
        tui.requestRender();
    };

    tui.addInputListener((data) => deps.handleKey(data));
    live.onChange = () => deps.onLiveChange();

    // Calmer design: suppress floating top-right waiting notices (status line summarizes waits calmly).
    live.onNotice = (text) => {
        const clean = sanitizeLine(text);

        if (/\b(approval|question)\s+waiting\b/i.test(clean)) {
            return;
        }

        tui.flash(clean);
    };
}

export interface SessionViewSyncDeps {
    readonly tui: TuiAltScreen;
    readonly overlays: OverlayManager;
    readonly live: Live;
    readonly transcript: TranscriptView;
    readonly scroll: PagingScrollView;
    readonly composer: Composer;
    readonly card: WaitingCard;
    readonly sessions: SessionController;
    readonly spinnerTick: number;
    readonly cardFor: string | undefined;
    draftKey(sessionId: number): string;
    updateFooter(): void;
}

/** Sync transcript, scroll restore, composer strips/history, and approval focus for the active session view. */
export function syncSessionViewState(deps: SessionViewSyncDeps): {
    cardFor: string | undefined;
    replacedWaitNotice: string | undefined;
} {
    const { tui, overlays, live, transcript, scroll, composer, card, sessions } = deps;
    const state = live.state;
    const view = state.view;
    let cardFor = deps.cardFor;
    let replacedWaitNotice: string | undefined;

    transcript.empty =
        state.missing !== undefined
            ? sanitizeLine(state.missing)
            : view === undefined
              ? "Loading the session…"
              : "No messages yet. Say something below.";
    transcript.me = state.me?.name ?? "";
    transcript.multiplayer = (view?.viewers.length ?? 0) > 1;
    transcript.tick = deps.spinnerTick;

    if (view === undefined) {
        transcript.setParts([], []);
    } else {
        const {
            committed,
            committedOverrides,
            overrideVersion,
            live: liveRows,
        } = transcriptParts(view, live.client.base);

        transcript.setParts(committed, liveRows, committedOverrides, overrideVersion);
    }

    const restore = view === undefined ? undefined : sessions.takeScrollRestore(view.id);

    if (restore !== undefined && view !== undefined) {
        if (restore.followingEnd) {
            scroll.scrollToEnd();
        } else if (restore.anchor !== undefined) {
            void sessions.restoreAnchorWithPaging(view.id, restore.anchor, scroll.scrollSeq);
        } else {
            scroll.scrollToAnchor(restore.scrollTop);
        }
    }

    const approvals = view?.approvals ?? [];

    composer.setBusy(view?.live.busy === true);
    composer.setWaiting(approvals.length > 0);
    composer.setRunningShells(live.runningShellsFor(view?.id));
    composer.setQueue(view?.inbox ?? [], view?.held ?? []);

    if (view !== undefined) {
        const draftKey = deps.draftKey(view.id);

        composer.selectSession(draftKey);

        if (!composer.hasSeededHistory(draftKey)) {
            composer.seedHistory(draftKey, userHistoryMessages(view, state.me?.name));
        }
    }

    const prevCardId = card.approval?.id;
    const cardWasFocused = !overlays.open && tui.getFocusedComponent() === card;

    card.showAll(approvals, {
        me: state.me,
        users: state.users,
        approvalRule: state.server?.approvalRule,
    });
    const waiting = card.approval;

    if (cardWasFocused && prevCardId !== undefined && waiting?.id !== prevCardId) {
        tui.setFocus(composer.editor);
        cardFor = waiting?.id;

        if (waiting !== undefined) {
            // Surface replacement notice quietly in the status line rather than a top-right flash over the header.
            replacedWaitNotice = formatApprovalNotice(waiting, approvals.length, true).replace(
                /\s*\(Tab to (?:review|answer)\)$/,
                "",
            );
        }

        deps.updateFooter();
    } else if (waiting !== undefined && waiting.id !== cardFor) {
        cardFor = waiting.id;
    } else if (waiting === undefined) {
        cardFor = undefined;

        if (!overlays.open && tui.getFocusedComponent() === card) {
            tui.setFocus(composer.editor);
            deps.updateFooter();
        }
    }

    deps.updateFooter();

    return { cardFor, replacedWaitNotice };
}

/** Clear all person-scoped drafts, overlays, approvals, transcript rows, and caches on identity change. */
export function resetScreenForIdentityChange(deps: {
    tui: TuiAltScreen;
    overlays: OverlayManager;
    composer: Composer;
    card: WaitingCard;
    transcript: TranscriptView;
    sessions: SessionController;
    picker: Picker;
    mode: "picker" | "session";
}): void {
    deps.overlays.closeAll();
    deps.composer.clearAllSlots();
    deps.composer.setSubmitAllowed(false);
    deps.card.clearSecrets();
    deps.card.showAll([]);
    deps.transcript.resetSessionState();
    deps.transcript.setParts([], []);
    deps.sessions.resetIdentityState();

    if (deps.mode === "picker") {
        deps.picker.sessions = [];
        deps.picker.loaded = false;
        deps.tui.setFocus(deps.picker);
    } else {
        deps.tui.setFocus(deps.composer.editor);
    }
}

/** Scroll `scroll` minimally so `bounds` are inside the visible viewport. */
export function ensureRowBoundsVisible(
    scroll: PagingScrollView,
    bounds: RowBounds | undefined,
): void {
    if (bounds === undefined) {
        return;
    }

    const top = scroll.scrollTop;
    const height = Math.max(1, scroll.viewportHeight);

    if (bounds.start < top) {
        scroll.scrollTo(bounds.start, { disableFollow: true });
    } else if (bounds.end > top + height) {
        scroll.scrollTo(Math.max(0, bounds.end - height), { disableFollow: true });
    }
}

export function openPickerActionMenuFor(deps: {
    picker: Picker;
    launchers: OverlayLaunchers;
    keyOverrides?: KeyOverrides;
    openSession(id: number): void;
    quit(): void;
}): void {
    deps.launchers.openActionMenu(
        "Session actions",
        buildPickerActionMenuItems({
            current: deps.picker.selectedSession(),
            groupMode: deps.picker.groupMode,
            showArchived: deps.picker.showArchived,
            ...(deps.keyOverrides === undefined ? {} : { keyOverrides: deps.keyOverrides }),
            onNew: () => deps.launchers.openNewSession(),
            onOpen: (id) => deps.openSession(id),
            onRename: (session) => deps.launchers.openRenameSession(session),
            onArchive: (session) => deps.launchers.openArchiveConfirm(session),
            onStartFilter: () => deps.picker.startFilter(),
            onToggleGroupMode: () => deps.picker.toggleGroupMode(),
            onToggleArchived: () => deps.picker.toggleArchived(),
            onHelp: () => deps.launchers.openHelp(),
            onQuit: () => deps.quit(),
        }),
    );
}

export function openSessionActionMenuFor(deps: {
    tui: TuiAltScreen;
    live: Live;
    composer: Composer;
    card: WaitingCard;
    transcript: TranscriptView;
    launchers: OverlayLaunchers;
    actions: ScreenActions;
    keyOverrides?: KeyOverrides;
    draftKey(sessionId: number): string;
    showPicker(): void;
    quit(): void;
}): void {
    const view = deps.live.state.view;
    const session = deps.live.state.session;
    const pendingUploadCount =
        session !== undefined && deps.composer.hasPendingUploads(deps.draftKey(session)) ? 1 : 0;
    const declinableApproval =
        deps.card.approval !== undefined && deps.card.currentRights.canDecline
            ? deps.card.approval
            : undefined;

    deps.launchers.openActionMenu(
        "Session actions",
        buildSessionActionMenuItems({
            busy: view?.live.busy === true,
            sessionId: session,
            sendMode: deps.composer.sendMode,
            shells: deps.live.runningShellsFor(session),
            pendingUploadCount,
            declinableApproval,
            pendingRetryCount: deps.composer.pendingRetries().length,
            selected: deps.transcript.selectedRow(),
            ...(deps.keyOverrides === undefined ? {} : { keyOverrides: deps.keyOverrides }),
            onSessions: () => deps.showPicker(),
            onNew: () => deps.launchers.openNewSession(),
            onModel: () => deps.launchers.openModelPicker(),
            onAttach: () => deps.launchers.openAttachPrompt(),
            onCancelUpload: () => {
                if (session === undefined) {
                    return;
                }

                const cancelled = deps.composer.cancelPendingUploads(deps.draftKey(session));

                deps.tui.flash(
                    cancelled > 0
                        ? `Cancelled ${cancelled} pending upload${cancelled === 1 ? "" : "s"}.`
                        : "No pending upload to cancel.",
                );
                deps.tui.requestRender();
            },
            onDeclineApproval: (approval) => {
                deps.card.resetForm();
                void deps.actions.answer(approval, false);
            },
            onCycleSendMode: () => {
                const mode = deps.composer.cycleSendMode();

                deps.tui.flash(`Send mode: ${mode === "followUp" ? "queue" : mode}`);
                deps.tui.requestRender();
            },
            onStopRun: (sessionId) => void deps.actions.stopRun(sessionId),
            onStopShell: (shell) => void deps.actions.stopShell(shell.taskId, shell.sessionId),
            onRetryFailed: () => void deps.actions.retryFailed(false),
            onQueue: () => deps.launchers.openQueueOverlay(),
            onSubagents: () => deps.launchers.openSubagentsOverlay(),
            onBackground: () => deps.launchers.openBackgroundOverlay(),
            onViewDetail: (row) => deps.launchers.openDetailOverlay(row),
            onCopyRow: (row) => void deps.actions.copyRow(row),
            onFind: () => deps.launchers.openFindOverlay(),
            onPeople: () => deps.actions.showPeopleFlash(),
            onHelp: () => deps.launchers.openHelp(),
            onQuit: () => deps.quit(),
        }),
    );
}
