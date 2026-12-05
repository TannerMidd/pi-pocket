/**
 * Controller assembly for `Screen`: constructs `SessionController`, `Composer`, `OverlayLaunchers`, and
 * `ScreenActions` with their host bindings.
 */
import type { TuiAltScreen } from "@earendil-works/pi-tui";
import { ScreenActions } from "./actions.ts";
import type { Clock } from "./clock.ts";
import { PocketAutocompleteProvider } from "./commands.ts";
import { Composer } from "./composer.ts";
import type { KeyContext, KeyOverrides } from "./key-bindings.ts";
import type { Live } from "./live.ts";
import { OverlayLaunchers } from "./overlay-launchers.ts";
import type { OverlayManager } from "./overlays.ts";
import type { CopyResult } from "./rex-bridge.ts";
import type { ScreenMode } from "./status-tracker.ts";
import { sanitizeLine } from "./sanitize.ts";
import type { Scope } from "./scope.ts";
import { SessionController } from "./session-controller.ts";
import type { PagingScrollView, ScrollAnchor } from "./transcript-virtual.ts";
import type { TranscriptView } from "./transcript.ts";
import type { WaitingCard } from "./waiting-card.ts";

export interface ScreenControllerDeps {
    readonly tui: TuiAltScreen;
    readonly overlays: OverlayManager;
    readonly live: Live;
    readonly transcript: TranscriptView;
    readonly scroll: PagingScrollView;
    readonly card: WaitingCard;
    readonly clock: Clock;
    readonly localCwd: string;
    readonly keyOverrides?: KeyOverrides | undefined;
    performCopy(text: string): Promise<CopyResult>;
    beginCopyScope(): Scope;
    getMode(): ScreenMode;
    getHelpContext(): KeyContext;
    getFocusGeneration(): number;
    bumpFocusGeneration(): void;
    draftKey(sessionId: number): string;
    openSession(id: number): void;
    showPicker(): void;
    openSessionActionMenu(): void;
    schedulePostLayoutAnchor(anchor: ScrollAnchor, expectedScrollSeq: number): void;
    onViewMutated(): void;
    onComposerChange?(): void;
    updateFooter(): void;
}

export interface ScreenControllers {
    readonly sessions: SessionController;
    readonly composer: Composer;
    readonly launchers: OverlayLaunchers;
    readonly actions: ScreenActions;
}

/** Construct the four screen controllers wired to the shared `Screen` primitives. */
export function createScreenControllers(deps: ScreenControllerDeps): ScreenControllers {
    const { tui, overlays, live, transcript, scroll, card } = deps;
    const flash = (msg: string) => tui.flash(sanitizeLine(msg));
    const requestRender = () => tui.requestRender();

    const sessions = new SessionController(
        live,
        {
            getMode: () => deps.getMode(),
            getScrollState: () => ({
                scrollTop: scroll.scrollTop,
                followingEnd: scroll.isFollowingEnd,
            }),
            getScrollSeq: () => scroll.scrollSeq,
            captureAnchor: () => transcript.anchorAtLine(scroll.scrollTop),
            lineForAnchor: (anchor) => transcript.lineForAnchor(anchor),
            getSelectedIndex: () => transcript.selectedIndex,
            getTranscriptLineCount: () => transcript.lineCount,
            renderTranscriptLines: () => {
                const width = Math.max(20, tui.terminal.columns);

                return transcript.render(width).length;
            },
            anchorScroll: (scrollTop) => scroll.scrollToAnchor(scrollTop),
            schedulePostLayoutAnchor: (anchor, expectedScrollSeq) =>
                deps.schedulePostLayoutAnchor(anchor, expectedScrollSeq),
            onViewMutated: () => deps.onViewMutated(),
            flash,
            requestRender,
        },
        deps.clock,
    );

    let actions!: ScreenActions;

    const composer = new Composer(tui, (text) => void actions.send(text));

    composer.editor.onBeforeSubmit = (text) => actions.canSubmitActiveDraft(text);

    composer.editor.onChange = (text) => {
        sessions.onComposerChange(text);
        deps.onComposerChange?.();
    };

    composer.onStatusChange = () => deps.onComposerChange?.();
    composer.setAutocompleteProvider(
        new PocketAutocompleteProvider(
            () => sessions.slashCommands(),
            () => sessions.loadSessionFiles(),
        ),
    );

    const launchers = new OverlayLaunchers({
        live,
        overlays,
        composer,
        localCwd: deps.localCwd,
        keyOverrides: deps.keyOverrides,
        getHelpContext: () => deps.getHelpContext(),
        draftKey: (id) => deps.draftKey(id),
        focusComposer: () => {
            if (!overlays.open) {
                tui.setFocus(composer.editor);
            }
        },
        openSession: (id) => deps.openSession(id),
        getTerminalRows: () => tui.terminal.rows,
        getTranscriptRows: () => transcript.rows,
        getRowByKey: (key) => transcript.rowByKey(key),
        jumpToRow: (row) => {
            if (transcript.selectKey(row.key)) {
                // Anchor jump target across layout measurement so neighbor wrap changes never push it off-screen.
                deps.schedulePostLayoutAnchor(
                    {
                        rowKey: row.key,
                        ...("entryId" in row && row.entryId !== undefined
                            ? { entryId: row.entryId }
                            : {}),
                        intraOffset: 0,
                    },
                    scroll.scrollSeq,
                );
                tui.setFocus(transcript);
                deps.updateFooter();
                requestRender();
            }
        },
        fetchFullIfNeeded: (row) => sessions.fetchFullIfNeeded(row),
        copyRow: (row) => void actions.copyRow(row),
        flash,
        requestRender,
    });

    actions = new ScreenActions({
        live,
        composer,
        sessions,
        launchers,
        draftKey: (id) => deps.draftKey(id),
        getFocusGeneration: () => deps.getFocusGeneration(),
        beginApprovalPending: (approvalId) => card.beginPending(approvalId),
        endApprovalPending: (approvalId, token) => card.endPending(approvalId, token),
        resetApprovalForm: (approvalId) => {
            if (card.approval?.id === approvalId) {
                card.resetForm();
            }
        },
        getTranscriptRows: () => transcript.rows,
        getSelectedRow: () => transcript.selectedRow(),
        getActiveApproval: () =>
            card.approval === undefined
                ? undefined
                : { approval: card.approval, canDecline: card.currentRights.canDecline },
        openSessionActionMenu: () => deps.openSessionActionMenu(),
        clearTranscriptSelection: () => transcript.clearSelection(),
        scrollToEnd: () => scroll.scrollToEnd(),
        focusComposerIfStill: (scope) => {
            if (
                deps.getMode() === "session" &&
                !overlays.open &&
                live.state.session === scope.sessionId &&
                deps.getFocusGeneration() === scope.focusGeneration &&
                tui.getFocusedComponent() === card &&
                card.approval?.id === scope.approvalId
            ) {
                card.clearReviewed();
                deps.bumpFocusGeneration();
                tui.setFocus(composer.editor);
            }
        },
        updateFooter: () => deps.updateFooter(),
        showPicker: () => deps.showPicker(),
        flash,
        requestRender,
        beginCopyScope: () => deps.beginCopyScope(),
        copyToClipboard: (text) => deps.performCopy(text),
    });

    return { sessions, composer, launchers, actions };
}
