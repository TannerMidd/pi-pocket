/**
 * Event wiring, action menu launchers, and session-view synchronization helpers extracted from `screen.ts`.
 */
import {
    buildPickerActionMenuItems,
    buildSessionActionMenuItems,
    buildStartActionMenuItems,
} from "./action-menus.ts";
import type { KeyContext } from "./key-bindings.ts";
import type { LiveState } from "./live-types.ts";
import type { Picker } from "./picker.ts";
import { sanitizeLine } from "./sanitize.ts";
import type { ScreenRefs } from "./screen-helpers.ts";
import { userHistoryMessages } from "./local-attach.ts";
import { transcriptParts } from "./transcript-rows.ts";
import type { PickerFooterState, StartFooterInfo, StatusBar } from "./status-bar.ts";
import type { PagingScrollView, RowBounds, ScrollAnchor } from "./transcript-virtual.ts";
import { activateStickyTurn, syncStickyTurn } from "./turn-jump.ts";

export interface ScreenWiringCallbacks {
    getPreviousSession(): number | undefined;
    takePendingAnchor(): { anchor: ScrollAnchor; expectedScrollSeq: number } | undefined;
    schedulePostLayoutAnchor(anchor: ScrollAnchor, expectedScrollSeq: number): void;
    bumpFocusGeneration(): void;
    refreshStatusStrip(): void;
    openPickerActionMenu(): void;
    openSessionActionMenu(): void;
    handleKey(data: string): { consume?: boolean } | undefined;
    onLiveChange(): void;
}

/** Connect component callbacks, input listeners, and live stream notifications for `Screen`. */
export function wireScreenComponents(refs: ScreenRefs, cb: ScreenWiringCallbacks): void {
    const {
        tui,
        live,
        transcript,
        turnSticky,
        scroll,
        picker,
        card,
        composer,
        sessions,
        launchers,
        actions,
    } = refs;

    turnSticky.onActivate = (rowKey) => activateStickyTurn(refs, rowKey, cb);

    turnSticky.onLeave = (target) => {
        cb.bumpFocusGeneration();
        tui.setFocus(target === "transcript" ? transcript : composer.editor);
        refs.updateFooter();
        tui.requestRender();
    };

    transcript.getViewport = () => ({
        scrollTop: scroll.scrollTop,
        viewportHeight: Math.max(
            10,
            scroll.viewportHeight > 0 ? scroll.viewportHeight : tui.terminal.rows - 8,
        ),
        followingEnd: scroll.isFollowingEnd,
    });
    transcript.onHeightChange = () => tui.requestRender();

    scroll.onScrollChange = () => {
        if (syncStickyTurn(refs)) {
            tui.requestRender();
        }
    };

    scroll.onScrollUp = (userInitiated) => {
        cb.refreshStatusStrip();
        setImmediate(() => sessions.maybeLoadEarlier(userInitiated));
    };

    scroll.onAfterLayout = () => {
        cb.refreshStatusStrip();
        const stickyChanged = syncStickyTurn(refs);
        const pending = cb.takePendingAnchor();

        if (pending === undefined || scroll.scrollSeq !== pending.expectedScrollSeq) {
            if (stickyChanged) {
                tui.requestRender();
            }

            return;
        }

        const line = transcript.lineForAnchor(pending.anchor);

        if (line !== undefined) {
            const moved = line !== scroll.scrollTop;

            scroll.scrollToAnchor(line);
            const stickyAfterAnchor = syncStickyTurn(refs);

            if (moved || stickyChanged || stickyAfterAnchor) {
                tui.requestRender();
            }
        } else if (stickyChanged) {
            tui.requestRender();
        }
    };

    picker.height = () => Math.max(1, tui.terminal.rows - 1);
    picker.paneRows = () => tui.terminal.rows;
    picker.now = () => live.localNow();
    picker.onPick = (session) => refs.openSession(session.id);

    picker.onBack = () => {
        const prev = cb.getPreviousSession();

        if (prev !== undefined) {
            refs.openSession(prev);
        } else {
            picker.openStart();
        }
    };

    picker.onQuit = () => refs.quit();

    picker.onNew = () => launchers.openNewSession();
    picker.onRename = (session) => launchers.openRenameSession(session);
    picker.onArchive = (session) => launchers.openArchiveConfirm(session);
    picker.onMenu = () => cb.openPickerActionMenu();

    picker.onSelectionVanished = () => {
        tui.flash("Session list changed; press again to act on the newly highlighted session.");
        tui.requestRender();
    };

    picker.onChange = () => {
        refs.updateFooter();
        tui.requestRender();
    };

    transcript.onSelectChange = (bounds) => {
        ensureRowBoundsVisible(scroll, bounds);
        sessions.maybeLoadEarlier(true);
        refs.updateFooter();
        tui.requestRender();
    };

    transcript.onToggleExpand = (row, expanded) => {
        if (expanded) {
            void sessions.fetchFullIfNeeded(row);

            if (row.kind === "activity" && !row.loneThought) {
                const idx = transcript.selectedIndex;
                const bounds = idx === -1 ? undefined : transcript.boundsForIndex(idx);

                if (
                    bounds !== undefined &&
                    transcript.lineCount > Math.max(1, scroll.viewportHeight)
                ) {
                    scroll.scrollTo(Math.max(0, bounds.start - 1), { disableFollow: true });
                }
            }
        }

        tui.requestRender();
    };

    transcript.onViewDetail = (row) => launchers.openDetailOverlay(row);
    transcript.onCopy = (row) => void actions.copyRow(row);
    transcript.onActionMenu = () => cb.openSessionActionMenu();

    transcript.onScrollLines = (delta) => {
        scroll.scrollBy(delta);
        syncStickyTurn(refs);
        cb.refreshStatusStrip();
        tui.requestRender();
    };

    transcript.onScrollEdge = (edge) => {
        if (edge === "start") {
            scroll.scrollToStart();
        } else {
            scroll.scrollToEnd();
        }

        syncStickyTurn(refs);
        cb.refreshStatusStrip();
        tui.requestRender();
    };

    transcript.onJumpTurn = (direction) => refs.jumpTurn(direction);

    transcript.onActivateSticky = () => {
        if (turnSticky.target !== undefined) {
            activateStickyTurn(refs, turnSticky.target.rowKey, cb);
        }
    };

    transcript.onLeave = () => {
        transcript.clearSelection();
        cb.bumpFocusGeneration();
        tui.setFocus(composer.editor);
        refs.updateFooter();
        tui.requestRender();
    };

    card.onAnswer = (approval, allow, values) => void actions.answer(approval, allow, values);

    card.onSelectChange = () => {
        cb.bumpFocusGeneration();
        refs.updateFooter();
        tui.requestRender();
    };

    card.onLeave = () => {
        card.clearReviewed();
        cb.bumpFocusGeneration();
        tui.setFocus(composer.editor);
        refs.updateFooter();
        tui.requestRender();
    };

    // When a modal closes and the previously reviewed approval ID was replaced or gone,
    // return focus to the composer so no decision is possible until a fresh explicit review action.
    refs.overlays.onAfterClose = () => {
        if (!refs.overlays.open && tui.getFocusedComponent() === card && !card.isReviewed) {
            cb.bumpFocusGeneration();
            tui.setFocus(composer.editor);
            cb.refreshStatusStrip();
            refs.updateFooter();
            tui.requestRender();
        }
    };

    tui.addInputListener((data) => cb.handleKey(data));
    live.onChange = () => cb.onLiveChange();

    // Calmer design: suppress floating top-right waiting notices (status line summarizes waits calmly).
    live.onNotice = (text) => {
        const clean = sanitizeLine(text);

        if (!/\b(approval|question)\s+waiting\b/i.test(clean)) {
            tui.flash(clean);
        }
    };
}

/** Sync transcript, scroll restore, composer strips/history, and approval focus for the active session view. */
export function syncSessionViewState(
    refs: ScreenRefs,
    spinnerTick: number,
    prevCardFor: string | undefined,
): { cardFor: string | undefined; replacedWaitNotice: string | undefined } {
    const { tui, overlays, live, transcript, scroll, composer, card, sessions } = refs;
    const state = live.state;
    const view = state.view;
    let cardFor = prevCardFor;
    let replacedWaitNotice: string | undefined;

    transcript.empty =
        state.missing !== undefined
            ? sanitizeLine(state.missing)
            : view === undefined
              ? "Loading the session…"
              : "No messages yet. Say something below.";
    transcript.me = state.me?.name ?? "";
    transcript.multiplayer = (view?.viewers.length ?? 0) > 1;
    transcript.tick = spinnerTick;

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
        const draftKey = refs.draftKey(view.id);

        composer.selectSession(draftKey);

        if (!composer.hasSeededHistory(draftKey)) {
            composer.seedHistory(draftKey, userHistoryMessages(view, state.me?.name));
        }
    }

    const prevCardId = card.approval?.id;
    const prevReviewedId = card.reviewedApprovalId;
    const cardWasFocused = !overlays.open && tui.getFocusedComponent() === card;

    card.showAll(approvals, {
        me: state.me,
        users: state.users,
        approvalRule: state.server?.approvalRule,
    });
    const waiting = card.approval;
    const replacedReviewed = prevReviewedId !== undefined && waiting?.id !== prevReviewedId;

    if (
        replacedReviewed ||
        (cardWasFocused && prevCardId !== undefined && waiting?.id !== prevCardId)
    ) {
        if (cardWasFocused) {
            tui.setFocus(composer.editor);
        }

        cardFor = waiting?.id;

        if (waiting !== undefined) {
            const countSuffix = approvals.length > 1 ? ` (${approvals.length} pending)` : "";

            replacedWaitNotice =
                waiting.form === undefined
                    ? `Approval changed to ${sanitizeLine(waiting.tool)}${countSuffix}`
                    : `Question changed to ${sanitizeLine(waiting.form.title)}${countSuffix}`;
        }

        refs.updateFooter();
    } else if (waiting !== undefined && waiting.id !== cardFor) {
        cardFor = waiting.id;
    } else if (waiting === undefined) {
        cardFor = undefined;

        if (!overlays.open && tui.getFocusedComponent() === card) {
            tui.setFocus(composer.editor);
            refs.updateFooter();
        }
    }

    syncStickyTurn(refs, { premeasureFollowingEnd: true });
    refs.updateFooter();

    return { cardFor, replacedWaitNotice };
}

/** Refresh the bottom footer bar for the current focus context and active home view. */
export function updateScreenFooter(
    footer: StatusBar,
    refs: ScreenRefs,
    context: Exclude<KeyContext, "global">,
): void {
    const cardRights =
        context === "waiting" || context === "waiting-ask" ? refs.card.currentRights : undefined;
    const homeFooter =
        context === "picker" || context === "start" ? pickerFooterOptions(refs.picker) : undefined;

    footer.update(context, refs.live.state, refs.live.client.base, {
        keyOverrides: refs.keyOverrides,
        cardRights,
        ...homeFooter,
    });
}

/** Determine footer state & start-screen counts for the active home view. */
export function pickerFooterOptions(picker: Picker): {
    pickerState?: PickerFooterState;
    startInfo?: StartFooterInfo;
} {
    if (picker.view === "start") {
        return {
            startInfo: picker.loaded ? picker.startCounts() : { totalActive: 0, shownCount: 0 },
        };
    }

    if (!picker.loaded || picker.shown().length > 0) {
        return { pickerState: "populated" };
    }

    return { pickerState: picker.filter.trim() !== "" ? "no-match" : "empty" };
}

/** Push current live-state metadata into the home screen picker (no network requests). */
export function syncPickerState(picker: Picker, state: LiveState, serverBase: string): void {
    picker.sessions = state.sessions;
    picker.serverHome = state.server?.home;
    picker.serverBase = serverBase;
    picker.me = state.me;
    picker.users = state.users;
    picker.approvalRule = state.server?.approvalRule;
    picker.pocketVersion = state.server?.pocketVersion;
    picker.connection = state.connection;
    picker.signIn = state.signIn;
    picker.models = state.models;
    picker.seenAt = state.seenAt;
    picker.sinceServer = state.sinceServer;
    picker.loaded = state.sessionsLoaded;
}

/** Clear person-scoped drafts, overlays, picker filter, and focus on auth-scope close. */
export function resetScreenForIdentityChange(refs: ScreenRefs, mode: "picker" | "session"): void {
    refs.overlays.closeAll();
    refs.composer.clearAllSlots();
    refs.composer.setSubmitAllowed(false);
    // Reset picker filter, cursor, and selection on auth change so recovery `r` is never intercepted.
    refs.picker.resetSelection();

    if (mode === "picker") {
        refs.picker.sessions = [];
        refs.picker.me = undefined;
        refs.picker.users = [];
        refs.picker.approvalRule = undefined;
        refs.picker.pocketVersion = undefined;
        refs.picker.models = [];
        refs.picker.loaded = false;

        if (!refs.live.stopped) {
            refs.tui.setFocus(refs.picker);
        }
    } else if (!refs.live.stopped) {
        refs.tui.setFocus(refs.composer.editor);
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

export function openPickerActionMenuFor(refs: ScreenRefs): void {
    if (refs.picker.view === "start") {
        refs.launchers.openActionMenu(
            "Start actions",
            buildStartActionMenuItems({
                current: refs.picker.selectedSession(),
                totalActive: refs.picker.startCounts().totalActive,
                keyOverrides: refs.keyOverrides,
                onNew: () => refs.launchers.openNewSession(),
                onOpen: (id) => refs.openSession(id),
                onAllSessions: () => refs.picker.openList(false),
                onStartFilter: () => refs.picker.openList(true),
                onHelp: () => refs.launchers.openHelp(),
                onQuit: () => refs.quit(),
            }),
        );

        return;
    }

    refs.launchers.openActionMenu(
        "Session actions",
        buildPickerActionMenuItems({
            current: refs.picker.selectedSession(),
            groupMode: refs.picker.groupMode,
            showArchived: refs.picker.showArchived,
            keyOverrides: refs.keyOverrides,
            onNew: () => refs.launchers.openNewSession(),
            onOpen: (id) => refs.openSession(id),
            onRename: (session) => refs.launchers.openRenameSession(session),
            onArchive: (session) => refs.launchers.openArchiveConfirm(session),
            onStartFilter: () => refs.picker.startFilter(),
            onToggleGroupMode: () => refs.picker.toggleGroupMode(),
            onToggleArchived: () => refs.picker.toggleArchived(),
            onHelp: () => refs.launchers.openHelp(),
            onQuit: () => refs.quit(),
        }),
    );
}

export function openSessionActionMenuFor(refs: ScreenRefs): void {
    const view = refs.live.state.view;
    const session = refs.live.state.session;
    const pendingUploadCount =
        session !== undefined && refs.composer.hasPendingUploads(refs.draftKey(session)) ? 1 : 0;
    const declinableApproval =
        refs.card.approval !== undefined && refs.card.currentRights.canDecline
            ? refs.card.approval
            : undefined;

    refs.launchers.openActionMenu(
        "Session actions",
        buildSessionActionMenuItems({
            busy: view?.live.busy === true,
            sessionId: session,
            sendMode: refs.composer.sendMode,
            shells: refs.live.runningShellsFor(session),
            pendingUploadCount,
            declinableApproval,
            pendingRetryCount: refs.composer.pendingRetries().length,
            selected: refs.transcript.selectedRow(),
            keyOverrides: refs.keyOverrides,
            onSessions: () => refs.showPicker(),
            onNew: () => refs.launchers.openNewSession(),
            onModel: () => refs.launchers.openModelPicker(),
            onAttach: () => refs.launchers.openAttachPrompt(),
            onCancelUpload: () => {
                if (session === undefined) {
                    return;
                }

                const cancelled = refs.composer.cancelPendingUploads(refs.draftKey(session));

                refs.tui.flash(
                    cancelled > 0
                        ? `Cancelled ${cancelled} pending upload${cancelled === 1 ? "" : "s"}.`
                        : "No pending upload to cancel.",
                );
                refs.tui.requestRender();
            },
            onDeclineApproval: (approval) => {
                refs.card.resetForm();
                void refs.actions.answer(approval, false);
            },
            onCycleSendMode: () => {
                const mode = refs.composer.cycleSendMode();

                refs.tui.flash(`Send mode: ${mode === "followUp" ? "queue" : mode}`);
                refs.tui.requestRender();
            },
            onStopRun: (sessionId) => void refs.actions.stopRun(sessionId),
            onStopShell: (shell) => void refs.actions.stopShell(shell.taskId, shell.sessionId),
            onRetryFailed: () => void refs.actions.retryFailed(false),
            onQueue: () => refs.launchers.openQueueOverlay(),
            onSubagents: () => refs.launchers.openSubagentsOverlay(),
            onBackground: () => refs.launchers.openBackgroundOverlay(),
            onViewDetail: (row) => refs.launchers.openDetailOverlay(row),
            onCopyRow: (row) => void refs.actions.copyRow(row),
            onFind: () => refs.launchers.openFindOverlay(),
            onPeople: () => refs.actions.showPeopleFlash(),
            onHelp: () => refs.launchers.openHelp(),
            onQuit: () => refs.quit(),
        }),
    );
}
