/**
 * Helpers extracted from `screen.ts`: shared component-bag interface, terminal resize proxy, layout root
 * construction, and keyboard routing context assembly.
 */
import {
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
    type Terminal,
    TuiAltScreen,
    VStack,
} from "@earendil-works/pi-tui";
import type { ScreenActions } from "./actions.ts";
import type { Composer } from "./composer.ts";
import type { Header } from "./header.ts";
import { type FocusTarget, type KeyRouteContext, routeScreenKey } from "./key-router.ts";
import type { KeyOverrides } from "./key-bindings.ts";
import type { Live } from "./live.ts";
import type { OverlayLaunchers } from "./overlay-launchers.ts";
import { HelpOverlay, type OverlayManager } from "./overlays.ts";
import type { Picker } from "./picker.ts";
import {
    type ClipboardPolicy,
    type CopyResult,
    copyToClipboard,
    type NativeClipboardLike,
    type RexBridge,
} from "./rex-bridge.ts";
import type { ScreenMode } from "./status-tracker.ts";
import { sanitizeLine, validateHttpUrl } from "./sanitize.ts";
import type { Scope } from "./scope.ts";
import type { SessionController } from "./session-controller.ts";
import type { StatusBar, StatusStrip } from "./status-bar.ts";
import {
    createTheme,
    detectColorMode,
    detectInitialColorScheme,
    schemeFromRgb,
    type TerminalColorScheme,
    type TuiTheme,
} from "./theme.ts";
import type { PagingScrollView } from "./transcript-virtual.ts";
import type { TranscriptView } from "./transcript.ts";
import type { TurnSticky } from "./turn-sticky.ts";
import { cleanSelectedTranscriptText } from "./user-band.ts";
import type { WaitingCard } from "./waiting-card.ts";

/** Shared references to `Screen`'s live components and controllers, passed once across screen helpers. */
export interface ScreenRefs {
    readonly tui: TuiAltScreen;
    readonly overlays: OverlayManager;
    readonly live: Live;
    readonly rex: RexBridge;
    readonly transcript: TranscriptView;
    readonly turnSticky: TurnSticky;
    readonly scroll: PagingScrollView;
    readonly picker: Picker;
    readonly card: WaitingCard;
    readonly composer: Composer;
    readonly sessions: SessionController;
    readonly launchers: OverlayLaunchers;
    readonly actions: ScreenActions;
    readonly keyOverrides?: KeyOverrides | undefined;
    draftKey(sessionId: number): string;
    openSession(id: number): void;
    showPicker(): void;
    updateFooter(): void;
    jumpTurn(direction: "prev" | "next"): void;
    quit(): void;
}

/** Build the policy-aware clipboard copy handler shared by row copy and mouse selection. */
export function createScreenCopyHandler(options: {
    policy: ClipboardPolicy;
    terminal: Terminal;
    usesProcessTerminal: boolean;
    copyOverride?: ((text: string) => Promise<CopyResult | void> | CopyResult | void) | undefined;
    nativeClipboard?: NativeClipboardLike | undefined;
}): (text: string) => Promise<CopyResult> {
    return async (text: string): Promise<CopyResult> => {
        if (options.policy === "off") {
            return {
                ok: false,
                status: "disabled",
                truncated: false,
                message: "Clipboard copy is disabled (POCKET_TUI_CLIPBOARD=off).",
            };
        }

        if (options.copyOverride !== undefined) {
            return (
                (await options.copyOverride(text)) ?? {
                    ok: true,
                    status: "copied",
                    truncated: false,
                    message: "Copied to clipboard.",
                }
            );
        }

        return copyToClipboard(text, {
            write: (data) => options.terminal.write(data),
            native: options.usesProcessTerminal || options.nativeClipboard !== undefined,
            ...(options.nativeClipboard === undefined
                ? {}
                : { nativeClipboard: options.nativeClipboard }),
            policy: options.policy,
        });
    };
}

/** Construct `TuiAltScreen` with policy-aware selection copy (stripping user-band chrome) and safe URL opening. */
export function createScreenAltScreen(options: {
    terminal: Terminal;
    mouse: boolean;
    clipboardPolicy: ClipboardPolicy;
    beginCopyScope: () => Scope;
    performCopy: (text: string) => Promise<CopyResult>;
    openUrl: (url: string) => void;
}): TuiAltScreen {
    return new TuiAltScreen(options.terminal, true, undefined, {
        mouse: options.mouse,
        wheelScrollLines: "auto",
        copyOnSelect: options.clipboardPolicy !== "off",
        copySelection: async (text) => {
            const copyScope = options.beginCopyScope();
            const cleaned = cleanSelectedTranscriptText(text);
            const res = await copyScope.call(() => options.performCopy(cleaned));

            if (res === undefined || !res.ok) {
                return true;
            }

            return res.value.status === "copied" && !res.value.truncated ? true : res.value.message;
        },
        openUrl: (url) => {
            const valid = validateHttpUrl(url);

            if (valid !== undefined) {
                options.openUrl(valid);
            }
        },
        scrollToEndIndicator: () => "",
    });
}

/** Wrap an injected test `Terminal` so `Screen`'s resize invalidation hook fires alongside `TuiAltScreen`'s. */
export function wrapTerminalResize(base: Terminal, onResizeHook: () => void): Terminal {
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

/** Build the session and picker `VStack` layout roots for `Screen`. */
export function createScreenRoots(parts: {
    header: Header;
    turnSticky: TurnSticky;
    scroll: PagingScrollView;
    card: WaitingCard;
    composer: Composer;
    statusStrip: StatusStrip;
    footer: StatusBar;
    picker: Picker;
}): { sessionRoot: VStack; pickerRoot: VStack } {
    const sessionRoot = new VStack([
        { component: parts.header, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
        { component: parts.turnSticky, basis: "auto", grow: 0, shrink: 0, minSize: 0 },
        { component: parts.scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
        {
            component: new VStack([
                { component: parts.card, shrink: 1, minSize: 0 },
                { component: parts.composer.queue, shrink: 1, minSize: 0 },
                { component: parts.composer.chips, shrink: 1, minSize: 0 },
                { component: parts.statusStrip, shrink: 0, minSize: 1 },
                { component: parts.composer.editor, shrink: 1, minSize: 3 },
                { component: parts.footer, shrink: 0, minSize: 1 },
            ]),
            basis: "auto",
            grow: 0,
            shrink: 1,
            minSize: 1,
        },
    ]);
    const pickerRoot = new VStack([
        { component: parts.picker, basis: 0, grow: 1, shrink: 1, minSize: 1 },
        { component: parts.footer, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
    ]);

    return { sessionRoot, pickerRoot };
}

/**
 * Resolve the active theme and wire terminal color-scheme notifications (`CSI ? 997 n`) and OSC 11
 * background probes so dark and light terminals get an appropriate user-band tint without guessing.
 */
export function wireTerminalTheme(options: {
    tui: TuiAltScreen;
    usesProcessTerminal: boolean;
    explicitTheme?: TuiTheme | undefined;
    explicitScheme?: TerminalColorScheme | undefined;
    onThemeChange: (next: TuiTheme) => void;
}): { initialTheme: TuiTheme; startProbes: () => void } {
    if (options.explicitTheme !== undefined) {
        return { initialTheme: options.explicitTheme, startProbes: () => {} };
    }

    const mode = detectColorMode();
    const envExplicit = (process.env.POCKET_TUI_THEME ?? "").trim().toLowerCase();
    const lockedByEnv = envExplicit === "dark" || envExplicit === "light";
    const initialScheme = options.explicitScheme ?? detectInitialColorScheme();
    const initialTheme = createTheme(mode, { scheme: initialScheme });
    let currentScheme: TerminalColorScheme | undefined = initialScheme;
    let currentBgKey: string | undefined;

    const applyScheme = (
        scheme: TerminalColorScheme,
        terminalBg?: { r: number; g: number; b: number },
    ) => {
        const bgKey =
            terminalBg === undefined
                ? undefined
                : `${terminalBg.r},${terminalBg.g},${terminalBg.b}`;

        if (scheme === currentScheme && bgKey === currentBgKey) {
            return;
        }

        currentScheme = scheme;
        currentBgKey = bgKey;
        options.onThemeChange(createTheme(mode, { scheme, terminalBg }));
    };

    const queryBg = () => {
        if (!options.usesProcessTerminal || lockedByEnv || options.explicitScheme !== undefined) {
            return;
        }

        const handleColors = (colors: { background?: { r: number; g: number; b: number } }) => {
            if (colors.background !== undefined) {
                applyScheme(schemeFromRgb(colors.background), colors.background);
            }
        };

        void options.tui
            .queryTerminalColors({ timeoutMs: 200, onLateReply: handleColors })
            .then(handleColors);
    };

    options.tui.onTerminalColorSchemeChange((scheme) => {
        if (lockedByEnv) {
            return;
        }

        applyScheme(scheme);
        queryBg();
    });

    if (options.usesProcessTerminal && !lockedByEnv) {
        options.tui.setTerminalColorSchemeNotifications(true);
    }

    return {
        initialTheme,
        startProbes: () => {
            if (
                !options.usesProcessTerminal ||
                lockedByEnv ||
                options.explicitScheme !== undefined
            ) {
                return;
            }

            // Ask terminals supporting DEC mode 2031 for their current dark/light scheme right away.
            options.tui.terminal.write("\x1b[?996n");
            queryBg();
        },
    };
}

export interface ScreenKeyDispatchState {
    mode: ScreenMode;
    focus: FocusTarget;
    applyFocus: KeyRouteContext["applyFocus"];
}

/** Assemble the `KeyRouteContext` for `routeScreenKey` from `Screen`'s live components. */
export function buildScreenKeyContext(
    refs: ScreenRefs,
    state: ScreenKeyDispatchState,
): KeyRouteContext {
    const flash = (msg: string) => refs.tui.flash(sanitizeLine(msg));
    const requestRender = () => refs.tui.requestRender();

    return {
        mode: state.mode,
        overlayOpen: refs.overlays.open,
        helpOverlayOpen: refs.overlays.topComponent instanceof HelpOverlay,
        focus: state.focus,
        pickerFilter: refs.picker.filter,
        pickerFilterActive: refs.picker.filterActive,
        composerText: refs.composer.getText(),
        composerAttachments: refs.composer.attachments.length,
        composerPendingUploads: refs.composer.hasPendingUploads() ? 1 : 0,
        composerAutocompleteOpen: refs.composer.isShowingAutocomplete(),
        hasWaitingCard: refs.card.approval !== undefined,
        hasTranscriptRows: refs.transcript.rowCount > 0,
        hasTranscriptSelection: refs.transcript.selectedIndex !== -1,
        busy: refs.live.state.view?.live.busy === true,
        signIn: refs.live.state.signIn,
        disconnected: refs.live.state.connection === "closed",
        keyOverrides: refs.keyOverrides,
        markSeen: () => refs.rex.markSeen(state.mode, refs.live.state),
        reconnect: () => {
            if (refs.live.state.signIn) {
                flash("Retrying sign-in…");
                refs.live.reconnect({ reloadCredentials: true });
            } else {
                flash("Reconnecting…");
                refs.live.reconnect();
            }
        },
        closeTopOverlay: () => refs.overlays.closeTop(),
        clearComposer: () => {
            refs.composer.setText("");
            requestRender();
        },
        quit: refs.quit,
        openHelp: () => refs.launchers.openHelp(),
        showPicker: refs.showPicker,
        openNewSession: () => refs.launchers.openNewSession(),
        scheduleLoadEarlier: () => setImmediate(() => refs.sessions.maybeLoadEarlier(true)),
        selectPrev: () => refs.transcript.selectPrev(),
        selectNext: () => refs.transcript.selectNext(),
        prevTurn: () => refs.jumpTurn("prev"),
        nextTurn: () => refs.jumpTurn("next"),
        toggleSelectedOrLatest: () => refs.transcript.toggleSelectedOrLatest(),
        openDetail: () => {
            const target =
                refs.transcript.selectedRow() ??
                refs.transcript.rowAt(refs.transcript.rowCount - 1);

            if (target !== undefined) {
                refs.launchers.openDetailOverlay(target);
            }
        },
        openFind: () => refs.launchers.openFindOverlay(),
        openSubagents: () => refs.launchers.openSubagentsOverlay(),
        openBackground: () => refs.launchers.openBackgroundOverlay(),
        showPeople: () => refs.actions.showPeopleFlash(),
        openModelPicker: () => refs.launchers.openModelPicker(),
        openQueue: () => refs.launchers.openQueueOverlay(),
        cycleSendMode: () => {
            const mode = refs.composer.cycleSendMode();

            flash(`Send mode: ${mode === "followUp" ? "queue" : mode}`);
            requestRender();
        },
        openAttach: () => refs.launchers.openAttachPrompt(),
        cancelPendingUploads: () => {
            const cancelled = refs.composer.cancelPendingUploads();

            if (cancelled > 0) {
                flash(`Cancelled ${cancelled} pending upload${cancelled === 1 ? "" : "s"}.`);
                requestRender();
            }

            return cancelled;
        },
        removeLastAttachment: () => {
            const removed = refs.composer.removeLastAttachment();

            if (removed !== undefined) {
                flash(`Removed ${removed.name}.`);
                requestRender();

                return true;
            }

            return false;
        },
        applyFocus: state.applyFocus,
        clearTranscriptSelection: () => {
            refs.transcript.clearSelection();
            requestRender();
        },
        stopRun: () => void refs.actions.stopRun(),
        stopShell: () => void refs.actions.stopShell(),
        retryFailed: () => void refs.actions.retryFailed(),
    };
}

/**
 * Guard unauthenticated Enter submissions and route screen key events via `routeScreenKey`.
 */
export function dispatchScreenKey(
    data: string,
    refs: ScreenRefs,
    state: ScreenKeyDispatchState,
): { consume?: boolean } | undefined {
    if (
        !isKeyRelease(data) &&
        !isKeyRepeat(data) &&
        state.mode === "session" &&
        !refs.overlays.open &&
        state.focus === "composer" &&
        !refs.composer.isShowingAutocomplete() &&
        matchesKey(data, "enter") &&
        !refs.composer.isSending() &&
        !refs.live.isSessionAuthenticated(refs.live.state.session)
    ) {
        refs.tui.flash(
            sanitizeLine(
                refs.live.state.signIn
                    ? "Sign in again before sending (press r after logging in)."
                    : "Waiting for authenticated session view…",
            ),
        );
        refs.tui.requestRender();

        return { consume: true };
    }

    if (
        !isKeyRelease(data) &&
        !isKeyRepeat(data) &&
        state.mode === "session" &&
        !refs.overlays.open &&
        state.focus === "transcript" &&
        refs.turnSticky.visible &&
        matchesKey(data, "shift+tab")
    ) {
        refs.tui.setFocus(refs.turnSticky);
        refs.tui.requestRender();

        return { consume: true };
    }

    return routeScreenKey(data, buildScreenKeyContext(refs, state));
}

/** Apply a `Tab` focus transition between composer, waiting card, and transcript. */
export function applyScreenFocus(
    refs: ScreenRefs,
    next: Parameters<KeyRouteContext["applyFocus"]>[0],
    cb: {
        bumpFocusGeneration(): void;
        clearReplacedWaitNotice(): void;
        refreshStatusStrip(): void;
    },
): void {
    if (next.clearSelection) {
        refs.transcript.clearSelection();
    }

    if (
        next.selectLastRow &&
        refs.transcript.selectedIndex === -1 &&
        refs.transcript.rowCount > 0
    ) {
        refs.transcript.selectIndex(refs.transcript.rowCount - 1);
    }

    cb.bumpFocusGeneration();

    if (next.target === "card") {
        refs.card.markReviewed();
        cb.clearReplacedWaitNotice();
    } else {
        refs.card.clearReviewed();
    }

    refs.tui.setFocus(
        next.target === "card"
            ? refs.card
            : next.target === "transcript"
              ? refs.transcript
              : refs.composer.editor,
    );
    cb.refreshStatusStrip();
    refs.updateFooter();
    refs.tui.requestRender();
}

/** Whether the transcript scroll view is currently scrolled above its bottom edge. */
export function isTranscriptScrolledUp(
    mode: ScreenMode,
    scroll: PagingScrollView,
    transcript: TranscriptView,
): boolean {
    if (mode !== "session" || scroll.isFollowingEnd) {
        return false;
    }

    const maxTop = Math.max(0, transcript.lineCount - Math.max(1, scroll.viewportHeight));

    return maxTop > 0 && scroll.scrollTop < maxTop;
}

/** Toggle terminal alternate-scroll mode when mouse capture is off so the wheel does not recall history. */
export function setAlternateScrollMode(terminal: Terminal, mouse: boolean, on: boolean): void {
    if (!mouse) {
        terminal.write(on ? "\x1b[?1007h" : "\x1b[?1007l");
    }
}
