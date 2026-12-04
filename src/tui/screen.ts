/**
 * pocket-tui's screen shell and layout, drawn with Pi's own terminal library (`@earendil-works/pi-tui`): wires
 * together the header, transcript, waiting card, status strip, composer, context-aware footer, session picker,
 * overlays, spinner animation, key router, session controller, actions, and Rex outputs.
 */
import {
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
    ProcessTerminal,
    type Terminal,
    TuiAltScreen,
    VStack,
} from "@earendil-works/pi-tui";
import { ScreenActions } from "./actions.ts";
import { type Clock, systemClock, type TimerHandle } from "./clock.ts";
import { PocketAutocompleteProvider } from "./commands.ts";
import { Composer } from "./composer.ts";
import { Header } from "./header.ts";
import { type FocusTarget, routeScreenKey } from "./key-router.ts";
import type { KeyContext, KeyOverrides } from "./keys.ts";
import type { ActionMenuItem } from "./list-view.ts";
import type { Live } from "./live.ts";
import { OverlayLaunchers } from "./overlay-launchers.ts";
import { HelpOverlay, OverlayManager } from "./overlays.ts";
import { Picker } from "./picker.ts";
import type { ResumeCommand } from "./rex.ts";
import {
    type ClipboardPolicy,
    type CopyResult,
    copyToClipboard,
    deriveStatusStripOptions,
    openUrl,
    RexBridge,
    type ScreenMode,
} from "./rex-bridge.ts";
import { sanitizeLine, validateHttpUrl } from "./sanitize.ts";
import { SessionController, userHistoryMessages } from "./session-controller.ts";
import { transcriptParts } from "./state.ts";
import { StatusBar, StatusStrip } from "./status-bar.ts";
import type { ResumeOutput, StatusOutput, TitleOutput } from "./terminal.ts";
import { theme } from "./theme.ts";
import {
    PagingScrollView,
    type RowBounds,
    type ScrollAnchor,
    TranscriptView,
} from "./transcript.ts";
import { WaitingCard } from "./waiting-card.ts";

export { ago } from "./format.ts";
export { filterSessions } from "./picker.ts";

export interface ScreenOptions {
    live: Live;
    status: StatusOutput;
    resume: ResumeOutput;
    /** Optional OSC 2 terminal title writer (sets Rex tab title to the active session title). */
    title?: TitleOutput;
    /** Enable terminal mouse capture for wheel scrolling (default false to keep native Rex text selection). */
    mouse?: boolean;
    /** The resume command for a session, or for the picker. */
    resumeCommand: (session: number | undefined) => ResumeCommand;
    /** Called when the person quits on purpose. */
    quit: () => void;
    /** Optional injected terminal (defaults to ProcessTerminal). */
    terminal?: Terminal;
    /** Optional injected clock (defaults to systemClock). */
    clock?: Clock;
    /** Optional URL opener override (defaults to desktop openUrl). */
    openUrl?: (url: string) => void;
    /** Optional clipboard writer override (defaults to policy-aware OSC 52 + native clipboard). */
    copyToClipboard?: (text: string) => CopyResult | void;
    /** Clipboard policy override (`terminal` | `native` | `both` | `off`, finding 29). */
    clipboardPolicy?: ClipboardPolicy;
    /** Optional keybinding overrides parsed from `POCKET_TUI_KEYS` (findings 27 & 36). */
    keyOverrides?: KeyOverrides;
    /** Local launch directory for resolving relative local file attachments (defaults to process.cwd()). */
    localCwd?: string;
}

export class Screen {
    readonly tui: TuiAltScreen;
    readonly overlays: OverlayManager;
    readonly #options: ScreenOptions;
    readonly #clock: Clock;
    readonly #usesProcessTerminal: boolean;
    readonly #live: Live;
    readonly #rex: RexBridge;
    readonly #sessions: SessionController;
    readonly #launchers: OverlayLaunchers;
    readonly #actions: ScreenActions;
    readonly #header = new Header();
    readonly #transcript = new TranscriptView();
    readonly #scroll: PagingScrollView;
    readonly #card = new WaitingCard();
    readonly #statusStrip = new StatusStrip();
    readonly #composer: Composer;
    readonly #footer = new StatusBar();
    readonly #picker = new Picker();
    readonly #sessionRoot: VStack;
    readonly #pickerRoot: VStack;
    #mode: ScreenMode = "picker";
    #previousSession: number | undefined;
    #cardFor: string | undefined;
    #focusGeneration = 0;
    #lastPersonId = "";
    #lastAuthGeneration = 0;
    #hadAuthenticatedPerson = false;
    #pendingAnchor: { anchor: ScrollAnchor; expectedScrollSeq: number } | undefined;
    #spinnerTick = 0;
    #spinnerTimer: TimerHandle | undefined;
    #lastChangedEntries: unknown;
    #lastChangedOrder: unknown;
    #lastChangedSession: number | undefined;
    #coalesceScheduled = false;
    readonly #onResize = () => {
        this.#header.invalidate();
        this.#statusStrip.invalidate();
        this.#footer.invalidate();
        this.#transcript.invalidate();
        this.tui.requestRender(true);
    };

    constructor(options: ScreenOptions) {
        this.#options = options;
        this.#clock = options.clock ?? systemClock;
        this.#usesProcessTerminal = options.terminal === undefined;
        this.#live = options.live;
        this.#rex = new RexBridge({
            status: options.status,
            resume: options.resume,
            ...(options.title === undefined ? {} : { title: options.title }),
            resumeCommand: options.resumeCommand,
        });
        const baseTerminal = options.terminal ?? new ProcessTerminal();
        const terminal =
            options.terminal === undefined ? baseTerminal : this.#wrapTerminalResize(baseTerminal);
        const urlOpener = options.openUrl ?? ((url: string) => openUrl(url));

        this.tui = new TuiAltScreen(terminal, true, undefined, {
            mouse: options.mouse === true,
            wheelScrollLines: "auto",
            openUrl: (url) => {
                const valid = validateHttpUrl(url);

                if (valid !== undefined) {
                    urlOpener(valid);
                }
            },
            // Part B: omit floating overlay indicator so it never covers the last transcript line;
            // the status strip shows `↓ Latest · Ctrl+End` cleanly when scrolled up instead.
            scrollToEndIndicator: () => "",
        });
        this.overlays = new OverlayManager(this.tui);
        this.#scroll = new PagingScrollView(this.#transcript, {
            follow: "end",
            primary: true,
            overscroll: "chain",
            scrollbar: "auto",
            scrollbarTrackStyle: theme.faint,
            scrollbarThumbStyle: theme.muted,
        });
        this.#sessions = new SessionController(
            this.#live,
            {
                getMode: () => this.#mode,
                getScrollState: () => ({
                    scrollTop: this.#scroll.scrollTop,
                    followingEnd: this.#scroll.isFollowingEnd,
                }),
                getScrollSeq: () => this.#scroll.scrollSeq,
                captureAnchor: () => this.#transcript.anchorAtLine(this.#scroll.scrollTop),
                lineForAnchor: (anchor) => this.#transcript.lineForAnchor(anchor),
                getSelectedIndex: () => this.#transcript.selectedIndex,
                getTranscriptLineCount: () => this.#transcript.lineCount,
                renderTranscriptLines: () => {
                    const width = Math.max(20, this.tui.terminal.columns);

                    return this.#transcript.render(width).length;
                },
                anchorScroll: (scrollTop) => this.#scroll.scrollToAnchor(scrollTop),
                schedulePostLayoutAnchor: (anchor, expectedScrollSeq) => {
                    this.#pendingAnchor = { anchor, expectedScrollSeq };
                },
                onViewMutated: () => this.#changed(),
                flash: (msg) => this.tui.flash(sanitizeLine(msg)),
                requestRender: () => this.tui.requestRender(),
            },
            this.#clock,
        );
        this.#transcript.getViewport = () => ({
            scrollTop: this.#scroll.scrollTop,
            viewportHeight: Math.max(
                10,
                this.#scroll.viewportHeight > 0
                    ? this.#scroll.viewportHeight
                    : this.tui.terminal.rows - 8,
            ),
            followingEnd: this.#scroll.isFollowingEnd,
        });

        this.#transcript.onHeightChange = () => this.tui.requestRender();

        this.#scroll.onScrollUp = (userInitiated) => {
            this.#refreshStatusStrip();
            setImmediate(() => this.#sessions.maybeLoadEarlier(userInitiated));
        };

        this.#scroll.onAfterLayout = () => {
            this.#refreshStatusStrip();
            const pending = this.#pendingAnchor;

            if (pending === undefined) {
                return;
            }

            this.#pendingAnchor = undefined;

            if (this.#scroll.scrollSeq !== pending.expectedScrollSeq) {
                return;
            }

            const line = this.#transcript.lineForAnchor(pending.anchor);

            if (line !== undefined) {
                this.#scroll.scrollToAnchor(line);
            }
        };

        this.#composer = new Composer(this.tui, (text) => void this.#actions.send(text));
        this.#composer.editor.onChange = (text) => this.#sessions.onComposerChange(text);
        this.#composer.setAutocompleteProvider(
            new PocketAutocompleteProvider(
                () => this.#sessions.slashCommands(),
                () => this.#sessions.loadSessionFiles(),
            ),
        );
        this.#launchers = new OverlayLaunchers({
            live: this.#live,
            overlays: this.overlays,
            composer: this.#composer,
            localCwd: options.localCwd ?? process.cwd(),
            draftKey: (id) => this.#draftKey(id),
            focusComposer: () => {
                if (!this.overlays.open) {
                    this.tui.setFocus(this.#composer.editor);
                }
            },
            openSession: (id) => this.openSession(id),
            getTerminalRows: () => this.tui.terminal.rows,
            getTranscriptRows: () => this.#transcript.rows,
            getRowByKey: (key) => this.#transcript.rows.find((row) => row.key === key),
            jumpToRow: (row) => {
                if (this.#transcript.selectKey(row.key)) {
                    this.tui.setFocus(this.#transcript);
                    this.#updateFooter();
                    this.tui.requestRender();
                }
            },
            fetchFullIfNeeded: (row) => this.#sessions.fetchFullIfNeeded(row),
            copyRow: (row) => void this.#actions.copyRow(row),
            flash: (msg) => this.tui.flash(sanitizeLine(msg)),
            requestRender: () => this.tui.requestRender(),
        });
        this.#actions = new ScreenActions({
            live: this.#live,
            composer: this.#composer,
            sessions: this.#sessions,
            launchers: this.#launchers,
            draftKey: (id) => this.#draftKey(id),
            getFocusGeneration: () => this.#focusGeneration,
            beginApprovalPending: (approvalId) => this.#card.beginPending(approvalId),
            endApprovalPending: (approvalId, token) => this.#card.endPending(approvalId, token),
            resetApprovalForm: (approvalId) => {
                if (this.#card.approval?.id === approvalId) {
                    this.#card.resetForm();
                }
            },
            getTranscriptRows: () => this.#transcript.rows,
            getSelectedRow: () => this.#transcript.selectedRow(),
            openSessionActionMenu: () => this.#openSessionActionMenu(),
            clearTranscriptSelection: () => this.#transcript.clearSelection(),
            scrollToEnd: () => this.#scroll.scrollToEnd(),
            focusComposerIfStill: (scope) => {
                // Finding 42: never steal focus from the picker, an overlay, another session, or newer focus.
                if (
                    this.#mode === "session" &&
                    !this.overlays.open &&
                    this.#live.state.session === scope.sessionId &&
                    this.#focusGeneration === scope.focusGeneration &&
                    this.tui.getFocusedComponent() === this.#card
                ) {
                    this.#focusGeneration++;
                    this.tui.setFocus(this.#composer.editor);
                }
            },
            updateFooter: () => this.#updateFooter(),
            showPicker: () => this.#showPicker(),
            flash: (msg) => this.tui.flash(sanitizeLine(msg)),
            requestRender: () => this.tui.requestRender(),
            copyToClipboard: (text) => {
                if (this.#options.copyToClipboard !== undefined) {
                    return this.#options.copyToClipboard(text);
                }

                return copyToClipboard(text, {
                    write: (data) => this.tui.terminal.write(data),
                    native: this.#usesProcessTerminal,
                    ...(this.#options.clipboardPolicy === undefined
                        ? {}
                        : { policy: this.#options.clipboardPolicy }),
                });
            },
        });

        this.#sessionRoot = new VStack([
            { component: this.#header, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
            { component: this.#scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
            {
                component: new VStack([
                    { component: this.#card, shrink: 1, minSize: 0 },
                    { component: this.#composer.queue, shrink: 1, minSize: 0 },
                    { component: this.#composer.chips, shrink: 1, minSize: 0 },
                    { component: this.#statusStrip, shrink: 0, minSize: 1 },
                    { component: this.#composer.editor, shrink: 1, minSize: 3 },
                    { component: this.#footer, shrink: 0, minSize: 1 },
                ]),
                basis: "auto",
                grow: 0,
                shrink: 1,
                minSize: 1,
            },
        ]);
        this.#pickerRoot = new VStack([
            { component: this.#header, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
            { component: this.#picker, basis: 0, grow: 1, shrink: 1, minSize: 1 },
            { component: this.#footer, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
        ]);

        // The screen less the header and the footer.
        this.#picker.height = () => this.tui.terminal.rows - 2;
        this.#picker.onPick = (session) => this.openSession(session.id);

        this.#picker.onBack = () => {
            if (this.#previousSession !== undefined) {
                this.openSession(this.#previousSession);
            }
        };

        this.#picker.onNew = () => this.#launchers.openNewSession();
        this.#picker.onRename = (session) => this.#launchers.openRenameSession(session);
        this.#picker.onArchive = (session) => this.#launchers.openArchiveConfirm(session);
        this.#picker.onMenu = () => this.#openPickerActionMenu();

        this.#picker.onSelectionVanished = () => {
            this.tui.flash(
                "Session list changed; press again to act on the newly highlighted session.",
            );
            this.tui.requestRender();
        };

        this.#picker.onChange = () => this.tui.requestRender();

        this.#transcript.onSelectChange = (bounds) => {
            this.#ensureVisible(bounds);
            this.#sessions.maybeLoadEarlier(true);
            this.#updateFooter();
            this.tui.requestRender();
        };

        this.#transcript.onToggleExpand = (row, expanded) => {
            if (expanded) {
                void this.#sessions.fetchFullIfNeeded(row);
            }

            this.tui.requestRender();
        };

        this.#transcript.onViewDetail = (row) => this.#launchers.openDetailOverlay(row);
        this.#transcript.onCopy = (row) => void this.#actions.copyRow(row);
        this.#transcript.onActionMenu = () => this.#openSessionActionMenu();

        this.#transcript.onScrollLines = (delta) => {
            this.#scroll.scrollBy(delta);
            this.#refreshStatusStrip();
            this.tui.requestRender();
        };

        this.#transcript.onScrollEdge = (edge) => {
            if (edge === "start") {
                this.#scroll.scrollToStart();
            } else {
                this.#scroll.scrollToEnd();
            }

            this.#refreshStatusStrip();
            this.tui.requestRender();
        };

        this.#transcript.onLeave = () => {
            this.#transcript.clearSelection();
            this.#focusGeneration++;
            this.tui.setFocus(this.#composer.editor);
            this.#updateFooter();
            this.tui.requestRender();
        };

        this.#card.onAnswer = (approval, allow, values) =>
            void this.#actions.answer(approval, allow, values);

        this.#card.onSelectChange = () => {
            this.#updateFooter();
            this.tui.requestRender();
        };

        this.#card.onLeave = () => {
            this.#focusGeneration++;
            this.tui.setFocus(this.#composer.editor);
            this.#updateFooter();
            this.tui.requestRender();
        };

        this.tui.addInputListener((data) => this.#key(data));
        this.#live.onChange = () => this.#onLiveChange();
        this.#live.onNotice = (text) => this.tui.flash(sanitizeLine(text));
    }

    #wrapTerminalResize(base: Terminal): Terminal {
        const onResizeHook = this.#onResize;

        return new Proxy(base, {
            get(target, prop) {
                if (prop === "start") {
                    return (onInput: (data: string) => void, onResize: () => void) => {
                        target.start(onInput, () => {
                            onResize();
                            onResizeHook();
                        });
                    };
                }

                const value = Reflect.get(target, prop, target);

                return typeof value === "function" ? value.bind(target) : value;
            },
        });
    }

    start(session: number | undefined): void {
        this.tui.start();

        if (this.#usesProcessTerminal) {
            process.stdout.on("resize", this.#onResize);
        }

        if (session === undefined) {
            this.#showPicker();
        } else {
            this.openSession(session);
        }
    }

    #draftKey(sessionId: number, personId = this.#live.state.me?.id ?? ""): string {
        return `${this.#live.client.base}\0${personId}\0${sessionId}`;
    }

    openSession(id: number): void {
        const { sameSession, hasSavedScroll } = this.#sessions.prepareOpen(id);

        this.#previousSession = id;
        this.#pendingAnchor = undefined;
        this.#composer.selectSession(this.#draftKey(id));

        if (!sameSession) {
            // Finding 3: drop any buffered approval/secret answers when switching sessions.
            this.#card.clearSecrets();
            this.#card.showAll([]);
            this.#cardFor = undefined;
            this.#transcript.resetSessionState();
            this.#rex.reportResume(id);
        }

        this.#showSession();

        if (!hasSavedScroll && !sameSession) {
            this.#scroll.scrollToEnd();
        }
    }

    #showSession(): void {
        this.#mode = "session";
        this.#focusGeneration++;
        this.tui.setLayoutRoot(this.#sessionRoot);
        this.tui.setFocus(this.#composer.editor);
        this.#changed();
    }

    #showPicker(): void {
        this.#sessions.saveScrollPosition();
        this.#sessions.clearTyping();

        if (this.#live.state.session !== undefined) {
            this.#previousSession = this.#live.state.session;
        }

        this.#mode = "picker";
        this.#focusGeneration++;
        this.#pendingAnchor = undefined;
        // Finding 3: leaving for the picker drops any buffered secret ask state on the waiting card.
        this.#card.clearSecrets();
        this.#card.showAll([]);
        this.#cardFor = undefined;
        this.#picker.resetSelection();

        // Finding 19: always unsubscribe from the previous session's view stream, suspend seen updates,
        // and report the picker resume command & idle status to Rex.
        this.#live.open(undefined);
        this.#rex.reportResume(undefined);

        this.tui.setLayoutRoot(this.#pickerRoot);
        this.tui.setFocus(this.#picker);
        this.#changed();
    }

    #currentFocus(): FocusTarget {
        const focused = this.tui.getFocusedComponent();

        if (focused === this.#card) {
            return "card";
        }

        if (focused === this.#transcript) {
            return "transcript";
        }

        return "composer";
    }

    #focusContext(): Exclude<KeyContext, "global"> {
        if (this.#mode === "picker") {
            return "picker";
        }

        const focus = this.#currentFocus();

        if (focus === "card") {
            return this.#card.isAskCard ? "waiting-ask" : "waiting";
        }

        return focus === "transcript" ? "transcript" : "session";
    }

    #isScrolledUp(): boolean {
        if (this.#mode !== "session" || this.#scroll.isFollowingEnd) {
            return false;
        }

        const vpHeight = Math.max(1, this.#scroll.viewportHeight);
        const maxTop = Math.max(0, this.#transcript.lineCount - vpHeight);

        return maxTop > 0 && this.#scroll.scrollTop < maxTop;
    }

    #refreshStatusStrip(): void {
        this.#statusStrip.update(
            this.#live.state,
            deriveStatusStripOptions(this.#live.state, this.#spinnerTick, this.#isScrolledUp()),
        );
    }

    #openPickerActionMenu(): void {
        const current = this.#picker.selectedSession();
        const items: ActionMenuItem[] = [
            {
                id: "new",
                key: "n",
                label: "New session",
                hint: "Ctrl+N",
                onRun: () => this.#launchers.openNewSession(),
            },
            ...(current === undefined
                ? []
                : [
                      {
                          id: "open",
                          key: "o",
                          label: `Open #${current.id}`,
                          hint: "Enter",
                          onRun: () => this.openSession(current.id),
                      },
                      {
                          id: "rename",
                          key: "r",
                          label: `Rename #${current.id}`,
                          hint: "Ctrl+R",
                          onRun: () => this.#launchers.openRenameSession(current),
                      },
                      {
                          id: "archive",
                          key: "x",
                          label: current.archived
                              ? `Restore #${current.id}`
                              : `Archive #${current.id}`,
                          hint: "Ctrl+X",
                          onRun: () => this.#launchers.openArchiveConfirm(current),
                      },
                  ]),
            {
                id: "filter",
                key: "/",
                label: "Filter sessions",
                hint: "search",
                onRun: () => this.#picker.startFilter(),
            },
            {
                id: "group",
                key: "g",
                label: this.#picker.groupMode === "recent" ? "Group by folder" : "Group by recent",
                hint: "Tab",
                onRun: () => this.#picker.toggleGroupMode(),
            },
            {
                id: "archived",
                key: "a",
                label: this.#picker.showArchived
                    ? "Hide archived sessions"
                    : "Show archived sessions",
                hint: "Ctrl+A",
                onRun: () => this.#picker.toggleArchived(),
            },
            {
                id: "help",
                key: "?",
                label: "Keyboard shortcuts",
                hint: "F1",
                onRun: () => this.#launchers.openHelp(),
            },
            {
                id: "quit",
                key: "q",
                label: "Quit pocket-tui",
                hint: "Ctrl+C",
                onRun: () => this.#options.quit(),
            },
        ];

        this.#launchers.openActionMenu("Session actions", items);
    }

    #openSessionActionMenu(): void {
        const view = this.#live.state.view;
        const busy = view?.live.busy === true;
        const shells = this.#live.runningShellsFor(this.#live.state.session);
        const selected = this.#transcript.selectedRow();
        const items: ActionMenuItem[] = [
            {
                id: "sessions",
                key: "s",
                label: "Switch session",
                hint: "Ctrl+O",
                onRun: () => this.#showPicker(),
            },
            {
                id: "new",
                key: "n",
                label: "New session",
                hint: "Ctrl+N",
                onRun: () => this.#launchers.openNewSession(),
            },
            {
                id: "model",
                key: "l",
                label: "Model & thinking",
                hint: "Ctrl+L",
                onRun: () => this.#launchers.openModelPicker(),
            },
            {
                id: "attach",
                key: "a",
                label: "Attach local file",
                hint: "Alt+A",
                onRun: () => this.#launchers.openAttachPrompt(),
            },
            ...(busy
                ? [
                      {
                          id: "mode",
                          key: "t",
                          label: `Cycle send mode (${this.#composer.sendMode === "followUp" ? "queue" : this.#composer.sendMode})`,
                          hint: "Ctrl+T",
                          onRun: () => {
                              const mode = this.#composer.cycleSendMode();

                              this.tui.flash(`Send mode: ${mode === "followUp" ? "queue" : mode}`);
                              this.tui.requestRender();
                          },
                      },
                      {
                          id: "stop-pi",
                          key: "p",
                          label: "Stop Pi",
                          hint: "Esc",
                          onRun: () => void this.#actions.stopRun(),
                      },
                  ]
                : []),
            ...(shells.length > 0
                ? [
                      {
                          id: "stop-shell",
                          key: "x",
                          label: `Stop shell ($ ${shells[shells.length - 1]!.command})`,
                          hint: "Alt+X",
                          onRun: () => void this.#actions.stopShell(),
                      },
                  ]
                : []),
            ...(this.#composer.pendingRetries().length > 0
                ? [
                      {
                          id: "retry-failed",
                          key: "r",
                          label: `Retry failed send (${this.#composer.pendingRetries().length})`,
                          hint: "Alt+R",
                          onRun: () => void this.#actions.retryFailed(false),
                      },
                  ]
                : []),
            {
                id: "queue",
                key: "u",
                label: "Queued & held messages",
                hint: "Ctrl+Q",
                onRun: () => this.#launchers.openQueueOverlay(),
            },
            {
                id: "subagents",
                key: "g",
                label: "Subagents",
                hint: "Alt+S",
                onRun: () => this.#launchers.openSubagentsOverlay(),
            },
            {
                id: "bg",
                key: "b",
                label: "Background tasks",
                hint: "Alt+G",
                onRun: () => this.#launchers.openBackgroundOverlay(),
            },
            ...(selected !== undefined
                ? [
                      {
                          id: "view",
                          key: "v",
                          label: "View full detail",
                          hint: "Alt+V",
                          onRun: () => this.#launchers.openDetailOverlay(selected),
                      },
                      {
                          id: "copy",
                          key: "c",
                          label: "Copy selected entry",
                          hint: "c",
                          onRun: () => void this.#actions.copyRow(selected),
                      },
                  ]
                : []),
            {
                id: "find",
                key: "/",
                label: "Find in transcript",
                hint: "Alt+F",
                onRun: () => this.#launchers.openFindOverlay(),
            },
            {
                id: "people",
                key: "w",
                label: "Who is here",
                hint: "Alt+P",
                onRun: () => this.#actions.showPeopleFlash(),
            },
            {
                id: "help",
                key: "?",
                label: "Keyboard shortcuts",
                hint: "F1",
                onRun: () => this.#launchers.openHelp(),
            },
            {
                id: "quit",
                key: "q",
                label: "Quit pocket-tui",
                hint: "Ctrl+C",
                onRun: () => this.#options.quit(),
            },
        ];

        this.#launchers.openActionMenu("Session actions", items);
    }

    #updateFooter(): void {
        this.#footer.update(this.#focusContext(), this.#live.state, this.#live.client.base);
    }

    #ensureVisible(bounds: RowBounds | undefined): void {
        if (bounds === undefined) {
            return;
        }

        const top = this.#scroll.scrollTop;
        const height = Math.max(1, this.#scroll.viewportHeight);

        if (bounds.start < top) {
            this.#scroll.scrollTo(bounds.start, { disableFollow: true });
        } else if (bounds.end > top + height) {
            this.#scroll.scrollTo(Math.max(0, bounds.end - height), { disableFollow: true });
        }
    }

    #syncSpinner(): void {
        const state = this.#live.state;
        const needsSpinner =
            this.#mode === "session" &&
            (state.connection === "connecting" || state.view?.live.busy === true);

        if (needsSpinner && this.#spinnerTimer === undefined) {
            this.#spinnerTimer = this.#clock.setInterval(() => {
                this.#spinnerTick = (this.#spinnerTick + 1) % 10;
                this.#transcript.tick = this.#spinnerTick;
                this.#statusStrip.update(
                    this.#live.state,
                    deriveStatusStripOptions(
                        this.#live.state,
                        this.#spinnerTick,
                        this.#isScrolledUp(),
                    ),
                );
                this.tui.requestRender();
            }, 100);
            this.#spinnerTimer.unref?.();
        } else if (!needsSpinner && this.#spinnerTimer !== undefined) {
            this.#clock.clearInterval(this.#spinnerTimer);
            this.#spinnerTimer = undefined;
        }
    }

    #key(data: string): { consume?: boolean } | undefined {
        // Findings 37 & 38: refuse plain Enter before an authenticated view matches both person and session,
        // without clearing the editor or locking it.
        if (
            !isKeyRelease(data) &&
            !isKeyRepeat(data) &&
            this.#mode === "session" &&
            !this.overlays.open &&
            this.#currentFocus() === "composer" &&
            !this.#composer.isShowingAutocomplete() &&
            matchesKey(data, "enter") &&
            !this.#composer.isSending() &&
            !this.#live.isSessionAuthenticated(this.#live.state.session)
        ) {
            this.tui.flash(
                this.#live.state.signIn
                    ? "Sign in again before sending (press r after logging in)."
                    : "Waiting for authenticated session view…",
            );
            this.tui.requestRender();

            return { consume: true };
        }

        return routeScreenKey(data, {
            mode: this.#mode,
            overlayOpen: this.overlays.open,
            helpOverlayOpen: this.overlays.topComponent instanceof HelpOverlay,
            focus: this.#currentFocus(),
            pickerFilter: this.#picker.filter,
            pickerFilterActive: this.#picker.filterActive,
            composerText: this.#composer.getText(),
            composerAttachments: this.#composer.attachments.length,
            composerPendingUploads: this.#composer.hasPendingUploads() ? 1 : 0,
            composerAutocompleteOpen: this.#composer.isShowingAutocomplete(),
            hasWaitingCard: this.#card.approval !== undefined,
            hasTranscriptRows: this.#transcript.rowCount > 0,
            hasTranscriptSelection: this.#transcript.selectedIndex !== -1,
            busy: this.#live.state.view?.live.busy === true,
            signIn: this.#live.state.signIn,
            ...(this.#options.keyOverrides === undefined
                ? {}
                : { keyOverrides: this.#options.keyOverrides }),
            markSeen: () => this.#rex.markSeen(this.#mode, this.#live.state),
            reconnect: () => {
                this.tui.flash("Retrying sign-in…");
                this.#live.reconnect({ reloadCredentials: true });
            },
            closeTopOverlay: () => this.overlays.closeTop(),
            clearComposer: () => {
                this.#composer.setText("");
                this.tui.requestRender();
            },
            quit: () => this.#options.quit(),
            openHelp: () => this.#launchers.openHelp(),
            showPicker: () => this.#showPicker(),
            openNewSession: () => this.#launchers.openNewSession(),
            scheduleLoadEarlier: () => setImmediate(() => this.#sessions.maybeLoadEarlier(true)),
            selectPrev: () => this.#transcript.selectPrev(),
            selectNext: () => this.#transcript.selectNext(),
            toggleSelectedOrLatest: () => this.#transcript.toggleSelectedOrLatest(),
            openDetail: () => {
                const target =
                    this.#transcript.selectedRow() ??
                    this.#transcript.rowAt(this.#transcript.rowCount - 1);

                if (target !== undefined) {
                    this.#launchers.openDetailOverlay(target);
                }
            },
            openFind: () => this.#launchers.openFindOverlay(),
            openSubagents: () => this.#launchers.openSubagentsOverlay(),
            openBackground: () => this.#launchers.openBackgroundOverlay(),
            showPeople: () => this.#actions.showPeopleFlash(),
            openModelPicker: () => this.#launchers.openModelPicker(),
            openQueue: () => this.#launchers.openQueueOverlay(),
            cycleSendMode: () => {
                const mode = this.#composer.cycleSendMode();

                this.tui.flash(`Send mode: ${mode === "followUp" ? "queue" : mode}`);
                this.tui.requestRender();
            },
            openAttach: () => this.#launchers.openAttachPrompt(),
            cancelPendingUploads: () => {
                const cancelled = this.#composer.cancelPendingUploads();

                if (cancelled > 0) {
                    this.tui.flash(
                        `Cancelled ${cancelled} pending upload${cancelled === 1 ? "" : "s"}.`,
                    );
                    this.tui.requestRender();
                }

                return cancelled;
            },
            removeLastAttachment: () => {
                const removed = this.#composer.removeLastAttachment();

                if (removed !== undefined) {
                    this.tui.flash(`Removed ${removed.name}.`);
                    this.tui.requestRender();

                    return true;
                }

                return false;
            },
            applyFocus: (next) => {
                if (next.clearSelection) {
                    this.#transcript.clearSelection();
                }

                if (
                    next.selectLastRow &&
                    this.#transcript.selectedIndex === -1 &&
                    this.#transcript.rowCount > 0
                ) {
                    this.#transcript.selectIndex(this.#transcript.rowCount - 1);
                }

                this.#focusGeneration++;
                this.tui.setFocus(
                    next.target === "card"
                        ? this.#card
                        : next.target === "transcript"
                          ? this.#transcript
                          : this.#composer.editor,
                );
                this.#updateFooter();
                this.tui.requestRender();
            },
            clearTranscriptSelection: () => {
                this.#transcript.clearSelection();
                this.tui.requestRender();
            },
            stopRun: () => void this.#actions.stopRun(),
            stopShell: () => void this.#actions.stopShell(),
            retryFailed: () => void this.#actions.retryFailed(),
        });
    }

    /**
     * Coalesce rapid live-only streaming updates arriving in the same tick/chunk into one draw (finding 20),
     * while applying session switches, committed entry changes, and approval transitions immediately.
     */
    #onLiveChange(): void {
        const state = this.#live.state;
        const view = state.view;
        const isLiveOnly =
            this.#mode === "session" &&
            view !== undefined &&
            view.id === this.#lastChangedSession &&
            view.entries === this.#lastChangedEntries &&
            view.order === this.#lastChangedOrder &&
            view.approvals.length === 0 &&
            this.#card.approval === undefined;

        if (!isLiveOnly) {
            this.#coalesceScheduled = false;
            this.#changed();

            return;
        }

        if (!this.#coalesceScheduled) {
            this.#coalesceScheduled = true;
            queueMicrotask(() => {
                if (this.#coalesceScheduled) {
                    this.#coalesceScheduled = false;
                    this.#changed();
                }
            });
        }
    }

    /**
     * Immediately clear all person-scoped drafts, overlays, approvals, transcript rows, and caches whenever
     * authentication is lost, credentials reload, or `hello` identifies a different person (findings 18 & 37).
     */
    #resetSensitiveSurfacesForIdentityChange(): void {
        this.overlays.closeAll();
        this.#composer.clearAllSlots();
        this.#composer.setSubmitAllowed(false);
        this.#card.clearSecrets();
        this.#card.showAll([]);
        this.#cardFor = undefined;
        this.#transcript.resetSessionState();
        this.#transcript.setParts([], []);
        this.#sessions.resetIdentityState();
        this.#pendingAnchor = undefined;
        this.#focusGeneration++;

        if (this.#mode === "picker") {
            this.#picker.sessions = [];
            this.#picker.loaded = false;
            this.tui.setFocus(this.#picker);
        } else {
            this.tui.setFocus(this.#composer.editor);
        }
    }

    /** Draw what `Live` has now, and tell the terminal. */
    #changed(): void {
        const state = this.#live.state;
        const view = state.view;

        this.#lastChangedSession = view?.id;
        this.#lastChangedEntries = view?.entries;
        this.#lastChangedOrder = view?.order;

        const personId = state.me?.id ?? "";
        const authChanged = state.authGeneration !== this.#lastAuthGeneration;
        const identityChanged =
            authChanged || (this.#lastPersonId !== "" && personId !== this.#lastPersonId);

        if (identityChanged) {
            this.#lastAuthGeneration = state.authGeneration;
            this.#lastPersonId = personId;

            if (personId !== "") {
                this.#hadAuthenticatedPerson = true;
            }

            this.#resetSensitiveSurfacesForIdentityChange();
        } else if (personId !== "" && this.#lastPersonId === "") {
            // Only rekey pre-hello typing on the very first startup identity; never carry unauthenticated typing
            // across a post-401/reauth identity transition (findings 37 & 38).
            if (!this.#hadAuthenticatedPerson && state.session !== undefined) {
                this.#composer.rekeySession(
                    this.#draftKey(state.session, ""),
                    this.#draftKey(state.session, personId),
                );
            } else {
                this.#composer.clearAllSlots();
            }

            this.#lastPersonId = personId;
            this.#hadAuthenticatedPerson = true;
        }

        if (state.session !== undefined) {
            this.#composer.selectSession(this.#draftKey(state.session, personId));
        }

        this.#composer.setSubmitAllowed(this.#live.isSessionAuthenticated(state.session));

        this.#header.update(this.#mode, state);
        this.#refreshStatusStrip();
        this.#updateFooter();

        if (this.#mode === "picker") {
            this.#picker.sessions = state.sessions;
            this.#picker.serverHome = state.server?.home;
            this.#picker.seenAt = state.seenAt;
            this.#picker.sinceServer = state.sinceServer;
            this.#picker.loaded = state.sessionsLoaded;
        } else {
            this.#transcript.empty =
                state.missing !== undefined
                    ? sanitizeLine(state.missing)
                    : view === undefined
                      ? "Loading the session…"
                      : "No messages yet. Say something below.";
            this.#transcript.me = state.me?.name ?? "";
            this.#transcript.multiplayer = (view?.viewers.length ?? 0) > 1;
            this.#transcript.tick = this.#spinnerTick;

            if (view === undefined) {
                this.#transcript.setParts([], []);
            } else {
                const { committed, live } = transcriptParts(view, this.#live.client.base);

                this.#transcript.setParts(committed, live);
            }

            const restore =
                view === undefined ? undefined : this.#sessions.takeScrollRestore(view.id);

            if (restore !== undefined && view !== undefined) {
                if (restore.followingEnd) {
                    this.#scroll.scrollToEnd();
                } else if (restore.anchor !== undefined) {
                    const expectedSeq = this.#scroll.scrollSeq;

                    void this.#sessions.restoreAnchorWithPaging(
                        view.id,
                        restore.anchor,
                        expectedSeq,
                    );
                } else {
                    this.#scroll.scrollToAnchor(restore.scrollTop);
                }
            }

            this.#composer.setBusy(view?.live.busy === true);
            this.#composer.setRunningShells(this.#live.runningShellsFor(view?.id));
            this.#composer.setQueue(view?.inbox ?? [], view?.held ?? []);

            if (view !== undefined) {
                const draftKey = this.#draftKey(view.id);

                this.#composer.selectSession(draftKey);

                // Finding 20: never rescan 20,000 entries for history once this session's editor is already seeded.
                if (!this.#composer.hasSeededHistory(draftKey)) {
                    this.#composer.seedHistory(draftKey, userHistoryMessages(view, state.me?.name));
                }
            }

            const approvals = view?.approvals ?? [];
            const prevCardId = this.#card.approval?.id;
            const cardWasFocused =
                !this.overlays.open && this.tui.getFocusedComponent() === this.#card;

            this.#card.showAll(approvals, {
                me: state.me,
                users: state.users,
                approvalRule: state.server?.approvalRule,
            });
            const waiting = this.#card.approval;

            // Finding 4: if the approval focused by the user disappeared or was replaced by a different ID in one
            // view update (no intervening empty list), revoke card focus and require fresh review of the new ID.
            if (cardWasFocused && prevCardId !== undefined && waiting?.id !== prevCardId) {
                this.tui.setFocus(this.#composer.editor);
                this.#cardFor = waiting?.id;

                if (waiting !== undefined) {
                    const countSuffix =
                        approvals.length > 1 ? ` (${approvals.length} pending)` : "";
                    const notice =
                        waiting.form === undefined
                            ? `Approval changed to ${sanitizeLine(waiting.tool)}${countSuffix} (Tab to review)`
                            : `Question changed to ${sanitizeLine(waiting.form.title)}${countSuffix} (Tab to answer)`;

                    this.tui.flash(notice);
                }

                this.#updateFooter();
            } else if (waiting !== undefined && waiting.id !== this.#cardFor) {
                // Finding 4: announce an arriving approval without stealing focus from composer, transcript, or overlays.
                this.#cardFor = waiting.id;
                const countSuffix = approvals.length > 1 ? ` (${approvals.length} pending)` : "";
                const notice =
                    waiting.form === undefined
                        ? `Approval waiting: ${sanitizeLine(waiting.tool)}${countSuffix} (Tab to review)`
                        : `Question waiting: ${sanitizeLine(waiting.form.title)}${countSuffix} (Tab to answer)`;

                this.tui.flash(notice);
            } else if (waiting === undefined) {
                this.#cardFor = undefined;

                if (!this.overlays.open && this.tui.getFocusedComponent() === this.#card) {
                    this.tui.setFocus(this.#composer.editor);
                    this.#updateFooter();
                }
            }

            this.#updateFooter();
        }

        this.#syncSpinner();
        this.#rex.report(this.#mode, state);
        this.tui.requestRender();
    }

    /** Stop drawing: the terminal is the shell's again. */
    stop(): void {
        if (this.#usesProcessTerminal) {
            process.stdout.off("resize", this.#onResize);
        }

        if (this.#spinnerTimer !== undefined) {
            this.#clock.clearInterval(this.#spinnerTimer);
            this.#spinnerTimer = undefined;
        }

        this.overlays.closeAll();
        this.#live.stop();
        // Finding 10: preserveScreen avoids reprinting composer, queue, and pending cards into primary scrollback.
        this.tui.stop({ preserveScreen: true });
    }

    /** The terminal came back after a stop: report again what another program may have replaced. */
    resumed(): void {
        this.#rex.resumed();
        this.tui.requestRender(true);
    }
}
