/**
 * pocket-tui's screen shell and layout, drawn with Pi's own terminal library (`@earendil-works/pi-tui`): wires
 * together the header, transcript, waiting card, status strip, composer, context-aware footer, session picker,
 * overlays, spinner animation, key router, session controller, actions, and Rex outputs.
 */
import {
    ProcessTerminal,
    type Terminal,
    type TuiAltScreen,
    type VStack,
} from "@earendil-works/pi-tui";
import { type Clock, systemClock, type TimerHandle } from "./clock.ts";
import type { Composer } from "./composer.ts";
import { Header } from "./header.ts";
import type { HerdrReporter } from "./herdr.ts";
import type { FocusTarget } from "./key-router.ts";
import { effectiveActionHint } from "./keys.ts";
import type { KeyContext, KeyOverrides } from "./key-bindings.ts";
import type { Live } from "./live.ts";
import { OverlayManager } from "./overlays.ts";
import { Picker, type PickerView } from "./picker.ts";
import type { ResumeCommand } from "./rex.ts";
import {
    type ClipboardPolicy,
    type CopyResult,
    detectClipboardPolicy,
    deriveStatusStripOptions,
    type NativeClipboardLike,
    openUrl,
    RexBridge,
} from "./rex-bridge.ts";
import type { ScreenMode } from "./status-tracker.ts";
import type { Scope } from "./scope.ts";
import { createScreenControllers } from "./screen-controllers.ts";
import {
    applyScreenFocus,
    createScreenAltScreen,
    createScreenCopyHandler,
    createScreenRoots,
    dispatchScreenKey,
    isTranscriptScrolledUp,
    type ScreenRefs,
    setAlternateScrollMode,
    wireTerminalTheme,
    wrapTerminalResize,
} from "./screen-helpers.ts";
import {
    openPickerActionMenuFor,
    openSessionActionMenuFor,
    resetScreenForIdentityChange,
    syncPickerState,
    syncSessionViewState,
    updateScreenFooter,
    wireScreenComponents,
} from "./screen-wiring.ts";
import type { SessionController } from "./session-controller.ts";
import { StatusBar, StatusStrip } from "./status-bar.ts";
import type { ResumeOutput, StatusOutput, TitleOutput } from "./terminal.ts";
import { type TerminalColorScheme, theme, type TuiTheme } from "./theme.ts";
import { PagingScrollView, type ScrollAnchor } from "./transcript-virtual.ts";
import { TranscriptView } from "./transcript.ts";
import { jumpBetweenTurns, resetSessionSurface, syncStickyTurn } from "./turn-jump.ts";
import { TurnSticky } from "./turn-sticky.ts";
import { WaitingCard } from "./waiting-card.ts";

export interface ScreenOptions {
    live: Live;
    status: StatusOutput;
    resume: ResumeOutput;
    /** Optional OSC 2 terminal title writer (sets Rex tab title to the active session title). */
    title?: TitleOutput;
    /** Optional Herdr agent lifecycle reporter (active only inside a Herdr pane). */
    herdr?: HerdrReporter;
    /** Capture the mouse, so the wheel scrolls the transcript and a drag selects (off when not given). */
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
    copyToClipboard?: (text: string) => Promise<CopyResult | void> | CopyResult | void;
    /** Optional injected native clipboard backend (for deterministic testing without touching OS clipboard). */
    nativeClipboard?: NativeClipboardLike;
    /** Clipboard policy override (`terminal` | `native` | `both` | `off`). */
    clipboardPolicy?: ClipboardPolicy;
    /** Optional keybinding overrides parsed from `POCKET_TUI_KEYS`. */
    keyOverrides?: KeyOverrides;
    /** Local launch directory for resolving relative local file attachments (defaults to process.cwd()). */
    localCwd?: string;
    /** Optional explicit terminal color scheme (`dark` or `light`); defaults to live terminal detection. */
    colorScheme?: TerminalColorScheme;
    /** Optional explicit theme override (used by tests to verify dark, light, 256-color, and NO_COLOR modes). */
    activeTheme?: TuiTheme;
}

export class Screen {
    readonly tui: TuiAltScreen;
    readonly overlays: OverlayManager;
    readonly #options: ScreenOptions;
    readonly #clock: Clock;
    readonly #usesProcessTerminal: boolean;
    readonly #mouse: boolean;
    readonly #live: Live;
    readonly #rex: RexBridge;
    readonly #sessions: SessionController;
    readonly #composer: Composer;
    readonly #refs: ScreenRefs;
    readonly #header = new Header();
    readonly #turnSticky = new TurnSticky();
    readonly #transcript = new TranscriptView();
    readonly #scroll: PagingScrollView;
    readonly #card = new WaitingCard();
    readonly #statusStrip = new StatusStrip();
    readonly #footer = new StatusBar();
    readonly #picker = new Picker();
    readonly #sessionRoot: VStack;
    readonly #pickerRoot: VStack;
    readonly #startThemeProbes: () => void;
    #mode: ScreenMode = "picker";
    #previousSession: number | undefined;
    #cardFor: string | undefined;
    #replacedWaitNotice: string | undefined;
    #focusGeneration = 0;
    #copyScope: Scope | undefined;
    #pendingAnchor: { anchor: ScrollAnchor; expectedScrollSeq: number } | undefined;
    #spinnerTick = 0;
    #spinnerTimer: TimerHandle | undefined;
    #lastChangedEntries: unknown;
    #lastChangedOrder: unknown;
    #lastChangedSession: number | undefined;
    #coalesceScheduled = false;
    readonly #onResize = () => {
        this.#header.invalidate();
        this.#turnSticky.invalidate();
        this.#statusStrip.invalidate();
        this.#footer.invalidate();
        this.#transcript.invalidate();
        this.tui.requestRender(true);
    };

    constructor(options: ScreenOptions) {
        this.#options = options;
        this.#clock = options.clock ?? systemClock;
        this.#usesProcessTerminal = options.terminal === undefined;
        this.#mouse = options.mouse === true;
        this.#live = options.live;
        this.#rex = new RexBridge({
            status: options.status,
            resume: options.resume,
            title: options.title,
            herdr: options.herdr,
            resumeCommand: options.resumeCommand,
        });
        const baseTerminal = options.terminal ?? new ProcessTerminal();
        const terminal =
            options.terminal === undefined
                ? baseTerminal
                : wrapTerminalResize(baseTerminal, this.#onResize);
        const urlOpener = options.openUrl ?? ((url: string) => openUrl(url));
        const effectiveClipboardPolicy = options.clipboardPolicy ?? detectClipboardPolicy();
        const performCopy = createScreenCopyHandler({
            policy: effectiveClipboardPolicy,
            terminal,
            usesProcessTerminal: this.#usesProcessTerminal,
            copyOverride: options.copyToClipboard,
            nativeClipboard: options.nativeClipboard,
        });

        this.tui = createScreenAltScreen({
            terminal,
            mouse: this.#mouse,
            clipboardPolicy: effectiveClipboardPolicy,
            beginCopyScope: () => this.#beginCopyScope(),
            performCopy,
            openUrl: urlOpener,
        });
        const themeWiring = wireTerminalTheme({
            tui: this.tui,
            usesProcessTerminal: this.#usesProcessTerminal,
            explicitTheme: options.activeTheme,
            explicitScheme: options.colorScheme,
            onThemeChange: (next) => {
                this.#transcript.activeTheme = next;
                this.#transcript.invalidate();
                syncStickyTurn(this.#refs);
                this.#turnSticky.invalidate();
                this.tui.requestRender(true);
            },
        });

        this.#transcript.activeTheme = themeWiring.initialTheme;
        this.#startThemeProbes = themeWiring.startProbes;
        this.overlays = new OverlayManager(this.tui);
        this.#scroll = new PagingScrollView(this.#transcript, {
            follow: "end",
            primary: true,
            overscroll: "chain",
            scrollbar: "auto",
            scrollbarTrackStyle: theme.faint,
            scrollbarThumbStyle: theme.muted,
        });
        const controllers = createScreenControllers({
            tui: this.tui,
            overlays: this.overlays,
            live: this.#live,
            transcript: this.#transcript,
            scroll: this.#scroll,
            card: this.#card,
            clock: this.#clock,
            localCwd: options.localCwd ?? process.cwd(),
            keyOverrides: options.keyOverrides,
            performCopy,
            beginCopyScope: () => this.#beginCopyScope(),
            getMode: () => this.#mode,
            getHelpContext: () => this.#focusContext(),
            getFocusGeneration: () => this.#focusGeneration,
            bumpFocusGeneration: () => {
                this.#focusGeneration++;
            },
            draftKey: (id) => this.#draftKey(id),
            openSession: (id) => this.openSession(id),
            showPicker: () => this.#showPicker(),
            openSessionActionMenu: () => openSessionActionMenuFor(this.#refs),
            schedulePostLayoutAnchor: (anchor, expectedScrollSeq) => {
                this.#pendingAnchor = { anchor, expectedScrollSeq };
            },
            onViewMutated: () => this.#changed(),
            onComposerChange: () => this.#refreshStatusStrip(),
            updateFooter: () => this.#updateFooter(),
        });

        this.#sessions = controllers.sessions;
        this.#composer = controllers.composer;
        this.#refs = {
            tui: this.tui,
            overlays: this.overlays,
            live: this.#live,
            rex: this.#rex,
            transcript: this.#transcript,
            turnSticky: this.#turnSticky,
            scroll: this.#scroll,
            picker: this.#picker,
            card: this.#card,
            composer: this.#composer,
            sessions: this.#sessions,
            launchers: controllers.launchers,
            actions: controllers.actions,
            keyOverrides: options.keyOverrides,
            draftKey: (id) => this.#draftKey(id),
            openSession: (id) => this.openSession(id),
            showPicker: () => this.#showPicker(),
            updateFooter: () => this.#updateFooter(),
            jumpTurn: (direction) =>
                jumpBetweenTurns(this.#refs, direction, {
                    selectInTranscript: this.#currentFocus() === "transcript",
                    scheduleAnchor: (anchor, seq) => {
                        this.#pendingAnchor = { anchor, expectedScrollSeq: seq };
                    },
                    onAfterJump: () => {
                        syncStickyTurn(this.#refs);
                        this.#refreshStatusStrip();
                        this.#updateFooter();
                    },
                    onAtTop: () => setImmediate(() => this.#sessions.maybeLoadEarlier(true)),
                }),
            quit: () => options.quit(),
        };

        const { sessionRoot, pickerRoot } = createScreenRoots({
            header: this.#header,
            turnSticky: this.#turnSticky,
            scroll: this.#scroll,
            card: this.#card,
            composer: this.#composer,
            statusStrip: this.#statusStrip,
            footer: this.#footer,
            picker: this.#picker,
        });

        this.#sessionRoot = sessionRoot;
        this.#pickerRoot = pickerRoot;
        wireScreenComponents(this.#refs, {
            getPreviousSession: () => this.#previousSession,
            takePendingAnchor: () => {
                const pending = this.#pendingAnchor;

                this.#pendingAnchor = undefined;

                return pending;
            },
            schedulePostLayoutAnchor: (anchor, expectedScrollSeq) => {
                this.#pendingAnchor = { anchor, expectedScrollSeq };
            },
            bumpFocusGeneration: () => {
                this.#focusGeneration++;
            },
            refreshStatusStrip: () => this.#refreshStatusStrip(),
            openPickerActionMenu: () => openPickerActionMenuFor(this.#refs),
            openSessionActionMenu: () => openSessionActionMenuFor(this.#refs),
            handleKey: (data) => this.#key(data),
            onLiveChange: () => this.#onLiveChange(),
        });

        this.#live.onSessionScope((scope) => {
            scope.onClose(() => {
                this.#pendingAnchor = undefined;
                this.#cardFor = undefined;
                this.#replacedWaitNotice = undefined;
                resetSessionSurface(this.#refs);
            });
        });
        this.#live.onAuthScope((scope) => {
            scope.onClose(() => {
                this.#focusGeneration++;
                resetScreenForIdentityChange(this.#refs, this.#mode);
            });
        });

        this.#live.onFirstAuth = (personId) => {
            this.#composer.rekeyPrefix(
                `${this.#live.client.base}\0\0`,
                `${this.#live.client.base}\0${personId}\0`,
            );
        };
    }

    #beginCopyScope(): Scope {
        this.#copyScope?.close();
        const next = this.#live.scope.child();

        this.#copyScope = next;

        return next;
    }

    start(session: number | undefined): void {
        this.tui.start();
        this.#startThemeProbes();
        setAlternateScrollMode(this.tui.terminal, this.#mouse, false);

        if (this.#usesProcessTerminal) {
            process.stdout.on("resize", this.#onResize);
        }

        if (session === undefined) {
            this.#showPicker("start");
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

    #showPicker(view: PickerView = "list"): void {
        this.#sessions.saveScrollPosition();
        this.#sessions.clearTyping();

        if (this.#live.state.session !== undefined) {
            this.#previousSession = this.#live.state.session;
        }

        this.#mode = "picker";
        this.#focusGeneration++;
        this.#picker.resetSelection(view);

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

        return focused === this.#transcript || focused === this.#turnSticky
            ? "transcript"
            : "composer";
    }

    #focusContext(): Exclude<KeyContext, "global"> {
        if (this.#mode === "picker") {
            return this.#picker.view === "start" ? "start" : "picker";
        }

        const focus = this.#currentFocus();

        if (focus === "card") {
            return this.#card.isAskCard ? "waiting-ask" : "waiting";
        }

        return focus === "transcript" ? "transcript" : "session";
    }

    #refreshStatusStrip(): void {
        const sessionsKey = effectiveActionHint("sessions", this.#options.keyOverrides);
        const modeInfo = this.#composer.statusModeInfo();

        this.#statusStrip.update(
            this.#live.state,
            deriveStatusStripOptions(
                this.#live.state,
                this.#spinnerTick,
                isTranscriptScrolledUp(this.#mode, this.#scroll, this.#transcript),
                {
                    cardFocused: this.#currentFocus() === "card",
                    sendMode: modeInfo.sendMode,
                    hasDraft: modeInfo.hasDraft,
                    sendModeExplicit: modeInfo.explicit,
                    replacedWaitNotice: this.#replacedWaitNotice,
                    sessionsKey,
                },
            ),
        );
    }

    #updateFooter(): void {
        updateScreenFooter(this.#footer, this.#refs, this.#focusContext());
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
                this.#refreshStatusStrip();
                this.tui.requestRender();
            }, 100);
            this.#spinnerTimer.unref?.();
        } else if (!needsSpinner && this.#spinnerTimer !== undefined) {
            this.#clock.clearInterval(this.#spinnerTimer);
            this.#spinnerTimer = undefined;
        }
    }

    #key(data: string): { consume?: boolean } | undefined {
        return dispatchScreenKey(data, this.#refs, {
            mode: this.#mode,
            focus: this.#currentFocus(),
            applyFocus: (next) =>
                applyScreenFocus(this.#refs, next, {
                    bumpFocusGeneration: () => {
                        this.#focusGeneration++;
                    },
                    clearReplacedWaitNotice: () => {
                        this.#replacedWaitNotice = undefined;
                    },
                    refreshStatusStrip: () => this.#refreshStatusStrip(),
                }),
        });
    }

    /** Coalesce rapid live-only streaming updates in the same tick into one draw. */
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

    /** Draw what `Live` has now, and tell the terminal. */
    #changed(): void {
        const state = this.#live.state;
        const view = state.view;

        this.#lastChangedSession = view?.id;
        this.#lastChangedEntries = view?.entries;
        this.#lastChangedOrder = view?.order;

        if (state.session !== undefined) {
            this.#composer.selectSession(this.#draftKey(state.session));
        }

        this.#composer.setSubmitAllowed(this.#live.isSessionAuthenticated(state.session));
        this.#header.update(this.#mode, state);
        this.#refreshStatusStrip();

        if (this.#mode === "picker") {
            syncPickerState(this.#picker, state, this.#live.client.base);
            this.#updateFooter();
        } else {
            this.#updateFooter();
            const result = syncSessionViewState(this.#refs, this.#spinnerTick, this.#cardFor);

            this.#cardFor = result.cardFor;

            if (result.replacedWaitNotice !== undefined) {
                this.#replacedWaitNotice = result.replacedWaitNotice;
            } else if (result.cardFor === undefined) {
                this.#replacedWaitNotice = undefined;
            }

            this.#refreshStatusStrip();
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
        this.#rex.stop();
        setAlternateScrollMode(this.tui.terminal, this.#mouse, true);
        // PreserveScreen avoids reprinting composer, queue, and pending cards into primary scrollback.
        this.tui.stop({ preserveScreen: true });
    }

    /** The terminal came back after a stop: report again what another program may have replaced. */
    resumed(): void {
        this.#rex.resumed();
        this.tui.requestRender(true);
    }
}
