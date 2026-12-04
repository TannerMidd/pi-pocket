/**
 * pocket-tui's screen shell and layout, drawn with Pi's own terminal library (`@earendil-works/pi-tui`): wires
 * together the header, transcript, waiting card, status strip, composer, context-aware footer, session picker,
 * overlays, spinner animation, key router, session controller, actions, and Rex outputs.
 */
import { ProcessTerminal, type Terminal, TuiAltScreen, type VStack } from "@earendil-works/pi-tui";
import type { ScreenActions } from "./actions.ts";
import { type Clock, systemClock, type TimerHandle } from "./clock.ts";
import type { Composer } from "./composer.ts";
import { Header } from "./header.ts";
import type { FocusTarget } from "./key-router.ts";
import { effectiveActionHint, type KeyContext, type KeyOverrides } from "./keys.ts";
import type { Live } from "./live.ts";
import type { OverlayLaunchers } from "./overlay-launchers.ts";
import { OverlayManager } from "./overlays.ts";
import { Picker } from "./picker.ts";
import type { ResumeCommand } from "./rex.ts";
import {
    type ClipboardPolicy,
    type CopyResult,
    copyToClipboard,
    detectClipboardPolicy,
    deriveStatusStripOptions,
    type NativeClipboardLike,
    openUrl,
    RexBridge,
    type ScreenMode,
} from "./rex-bridge.ts";
import { sanitizeLine, validateHttpUrl } from "./sanitize.ts";
import { createScreenControllers } from "./screen-controllers.ts";
import { createScreenRoots, dispatchScreenKey, wrapTerminalResize } from "./screen-helpers.ts";
import {
    ensureRowBoundsVisible,
    openPickerActionMenuFor,
    openSessionActionMenuFor,
    resetScreenForIdentityChange,
    syncSessionViewState,
    wireScreenComponents,
} from "./screen-wiring.ts";
import type { SessionController } from "./session-controller.ts";
import { StatusBar, StatusStrip } from "./status-bar.ts";
import type { ResumeOutput, StatusOutput, TitleOutput } from "./terminal.ts";
import { theme } from "./theme.ts";
import { PagingScrollView, type ScrollAnchor, TranscriptView } from "./transcript.ts";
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
    copyToClipboard?: (text: string) => Promise<CopyResult | void> | CopyResult | void;
    /** Optional injected native clipboard backend (for deterministic testing without touching OS clipboard). */
    nativeClipboard?: NativeClipboardLike;
    /** Clipboard policy override (`terminal` | `native` | `both` | `off`, findings 29 & 47). */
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
    #replacedWaitNotice: string | undefined;
    #focusGeneration = 0;
    #copyGeneration = 0;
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
            options.terminal === undefined
                ? baseTerminal
                : wrapTerminalResize(baseTerminal, this.#onResize);
        const urlOpener = options.openUrl ?? ((url: string) => openUrl(url));
        const effectiveClipboardPolicy = options.clipboardPolicy ?? detectClipboardPolicy();

        const performCopy = async (text: string): Promise<CopyResult> => {
            if (effectiveClipboardPolicy === "off") {
                return {
                    ok: false,
                    status: "disabled",
                    truncated: false,
                    message: "Clipboard copy is disabled (POCKET_TUI_CLIPBOARD=off).",
                };
            }

            if (options.copyToClipboard !== undefined) {
                const res = await options.copyToClipboard(text);

                return (
                    res ?? {
                        ok: true,
                        status: "copied",
                        truncated: false,
                        message: "Copied to clipboard.",
                    }
                );
            }

            return copyToClipboard(text, {
                write: (data) => terminal.write(data),
                native: this.#usesProcessTerminal || options.nativeClipboard !== undefined,
                ...(options.nativeClipboard === undefined
                    ? {}
                    : { nativeClipboard: options.nativeClipboard }),
                policy: effectiveClipboardPolicy,
            });
        };

        this.tui = new TuiAltScreen(terminal, true, undefined, {
            mouse: options.mouse === true,
            wheelScrollLines: "auto",
            // Finding 47: mouse text selection must obey clipboard opt-out and the UTF-8 size limit.
            copyOnSelect: effectiveClipboardPolicy !== "off",
            copySelection: async (text) => {
                // Finding 51: a newer selection copy supersedes any earlier in-flight full-entry row copy.
                this.#copyGeneration++;
                const res = await performCopy(text);

                return res.status === "copied" && !res.truncated ? true : res.message;
            },
            openUrl: (url) => {
                const valid = validateHttpUrl(url);

                if (valid !== undefined) {
                    urlOpener(valid);
                }
            },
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
        const controllers = createScreenControllers({
            tui: this.tui,
            overlays: this.overlays,
            live: this.#live,
            transcript: this.#transcript,
            scroll: this.#scroll,
            card: this.#card,
            clock: this.#clock,
            localCwd: options.localCwd ?? process.cwd(),
            ...(options.keyOverrides === undefined ? {} : { keyOverrides: options.keyOverrides }),
            performCopy,
            nextCopyGeneration: () => ++this.#copyGeneration,
            isCopyGenerationCurrent: (gen) => this.#copyGeneration === gen,
            getMode: () => this.#mode,
            getHelpContext: () => this.#focusContext(),
            getFocusGeneration: () => this.#focusGeneration,
            bumpFocusGeneration: () => {
                this.#focusGeneration++;
            },
            draftKey: (id) => this.#draftKey(id),
            openSession: (id) => this.openSession(id),
            showPicker: () => this.#showPicker(),
            openSessionActionMenu: () => this.#openSessionActionMenu(),
            schedulePostLayoutAnchor: (anchor, expectedScrollSeq) => {
                this.#pendingAnchor = { anchor, expectedScrollSeq };
            },
            onViewMutated: () => this.#changed(),
            updateFooter: () => this.#updateFooter(),
        });

        this.#sessions = controllers.sessions;
        this.#composer = controllers.composer;
        this.#launchers = controllers.launchers;
        this.#actions = controllers.actions;

        const { sessionRoot, pickerRoot } = createScreenRoots({
            header: this.#header,
            scroll: this.#scroll,
            card: this.#card,
            composer: this.#composer,
            statusStrip: this.#statusStrip,
            footer: this.#footer,
            picker: this.#picker,
        });

        this.#sessionRoot = sessionRoot;
        this.#pickerRoot = pickerRoot;
        wireScreenComponents({
            tui: this.tui,
            live: this.#live,
            transcript: this.#transcript,
            scroll: this.#scroll,
            picker: this.#picker,
            card: this.#card,
            composer: this.#composer,
            sessions: this.#sessions,
            launchers: this.#launchers,
            actions: this.#actions,
            getPreviousSession: () => this.#previousSession,
            openSession: (id) => this.openSession(id),
            takePendingAnchor: () => {
                const pending = this.#pendingAnchor;

                this.#pendingAnchor = undefined;

                return pending;
            },
            bumpFocusGeneration: () => {
                this.#focusGeneration++;
            },
            ensureVisible: (bounds) => ensureRowBoundsVisible(this.#scroll, bounds),
            refreshStatusStrip: () => this.#refreshStatusStrip(),
            updateFooter: () => this.#updateFooter(),
            openPickerActionMenu: () => this.#openPickerActionMenu(),
            openSessionActionMenu: () => this.#openSessionActionMenu(),
            handleKey: (data) => this.#key(data),
            onLiveChange: () => this.#onLiveChange(),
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
            this.#card.clearSecrets();
            this.#card.showAll([]);
            this.#cardFor = undefined;
            this.#replacedWaitNotice = undefined;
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
        this.#card.clearSecrets();
        this.#card.showAll([]);
        this.#cardFor = undefined;
        this.#replacedWaitNotice = undefined;
        this.#picker.resetSelection();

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

        return focused === this.#transcript ? "transcript" : "composer";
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
        const sessionsKey = effectiveActionHint("sessions", this.#options.keyOverrides);

        this.#statusStrip.update(
            this.#live.state,
            deriveStatusStripOptions(this.#live.state, this.#spinnerTick, this.#isScrolledUp(), {
                cardFocused: this.#currentFocus() === "card",
                ...(this.#replacedWaitNotice === undefined
                    ? {}
                    : { replacedWaitNotice: this.#replacedWaitNotice }),
                ...(sessionsKey === undefined ? {} : { sessionsKey }),
            }),
        );
    }

    #openPickerActionMenu(): void {
        openPickerActionMenuFor({
            picker: this.#picker,
            launchers: this.#launchers,
            ...(this.#options.keyOverrides === undefined
                ? {}
                : { keyOverrides: this.#options.keyOverrides }),
            openSession: (id) => this.openSession(id),
            quit: () => this.#options.quit(),
        });
    }

    #openSessionActionMenu(): void {
        openSessionActionMenuFor({
            tui: this.tui,
            live: this.#live,
            composer: this.#composer,
            card: this.#card,
            transcript: this.#transcript,
            launchers: this.#launchers,
            actions: this.#actions,
            ...(this.#options.keyOverrides === undefined
                ? {}
                : { keyOverrides: this.#options.keyOverrides }),
            draftKey: (id) => this.#draftKey(id),
            showPicker: () => this.#showPicker(),
            quit: () => this.#options.quit(),
        });
    }

    #updateFooter(): void {
        const context = this.#focusContext();
        const cardRights =
            context === "waiting" || context === "waiting-ask"
                ? this.#card.currentRights
                : undefined;

        this.#footer.update(context, this.#live.state, this.#live.client.base, {
            ...(this.#options.keyOverrides === undefined
                ? {}
                : { keyOverrides: this.#options.keyOverrides }),
            ...(cardRights === undefined ? {} : { cardRights }),
        });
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
        return dispatchScreenKey(data, {
            mode: this.#mode,
            focus: this.#currentFocus(),
            overlays: this.overlays,
            picker: this.#picker,
            composer: this.#composer,
            card: this.#card,
            transcript: this.#transcript,
            live: this.#live,
            rex: this.#rex,
            sessions: this.#sessions,
            launchers: this.#launchers,
            ...(this.#options.keyOverrides === undefined
                ? {}
                : { keyOverrides: this.#options.keyOverrides }),
            flash: (msg) => this.tui.flash(sanitizeLine(msg)),
            requestRender: () => this.tui.requestRender(),
            quit: () => this.#options.quit(),
            showPicker: () => this.#showPicker(),
            showPeople: () => this.#actions.showPeopleFlash(),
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

                if (next.target === "card") {
                    this.#replacedWaitNotice = undefined;
                }

                this.tui.setFocus(
                    next.target === "card"
                        ? this.#card
                        : next.target === "transcript"
                          ? this.#transcript
                          : this.#composer.editor,
                );
                this.#refreshStatusStrip();
                this.#updateFooter();
                this.tui.requestRender();
            },
            stopRun: () => void this.#actions.stopRun(),
            stopShell: () => void this.#actions.stopShell(),
            retryFailed: () => void this.#actions.retryFailed(),
        });
    }

    /** Coalesce rapid live-only streaming updates in the same tick into one draw (finding 20). */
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

    #resetSensitiveSurfacesForIdentityChange(): void {
        this.#cardFor = undefined;
        this.#replacedWaitNotice = undefined;
        this.#pendingAnchor = undefined;
        this.#focusGeneration++;
        resetScreenForIdentityChange({
            tui: this.tui,
            overlays: this.overlays,
            composer: this.#composer,
            card: this.#card,
            transcript: this.#transcript,
            sessions: this.#sessions,
            picker: this.#picker,
            mode: this.#mode,
        });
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
            this.#syncSessionView();
            this.#refreshStatusStrip();
        }

        this.#syncSpinner();
        this.#rex.report(this.#mode, state);
        this.tui.requestRender();
    }

    #syncSessionView(): void {
        const result = syncSessionViewState({
            tui: this.tui,
            overlays: this.overlays,
            live: this.#live,
            transcript: this.#transcript,
            scroll: this.#scroll,
            composer: this.#composer,
            card: this.#card,
            sessions: this.#sessions,
            spinnerTick: this.#spinnerTick,
            cardFor: this.#cardFor,
            draftKey: (id) => this.#draftKey(id),
            updateFooter: () => this.#updateFooter(),
        });

        this.#cardFor = result.cardFor;

        if (result.replacedWaitNotice !== undefined) {
            this.#replacedWaitNotice = result.replacedWaitNotice;
        } else if (result.cardFor === undefined) {
            this.#replacedWaitNotice = undefined;
        }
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
