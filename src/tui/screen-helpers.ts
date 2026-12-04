/**
 * Helpers extracted from `screen.ts`: terminal resize proxy, layout root construction, approval arrival/change
 * notices, and keyboard routing context assembly.
 */
import {
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
    type Terminal,
    VStack,
} from "@earendil-works/pi-tui";
import type { Composer } from "./composer.ts";
import type { Header } from "./header.ts";
import { type FocusTarget, type KeyRouteContext, routeScreenKey } from "./key-router.ts";
import type { KeyOverrides } from "./keys.ts";
import type { Live } from "./live.ts";
import type { OverlayLaunchers } from "./overlay-launchers.ts";
import { HelpOverlay, type OverlayManager } from "./overlays.ts";
import type { Picker } from "./picker.ts";
import type { RexBridge, ScreenMode } from "./rex-bridge.ts";
import { sanitizeLine } from "./sanitize.ts";
import type { SessionController } from "./session-controller.ts";
import type { Approval } from "./state.ts";
import type { StatusBar, StatusStrip } from "./status-bar.ts";
import type { PagingScrollView, TranscriptView } from "./transcript.ts";
import type { WaitingCard } from "./waiting-card.ts";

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
    scroll: PagingScrollView;
    card: WaitingCard;
    composer: Composer;
    statusStrip: StatusStrip;
    footer: StatusBar;
    picker: Picker;
}): { sessionRoot: VStack; pickerRoot: VStack } {
    const sessionRoot = new VStack([
        { component: parts.header, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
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
        { component: parts.header, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
        { component: parts.picker, basis: 0, grow: 1, shrink: 1, minSize: 1 },
        { component: parts.footer, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
    ]);

    return { sessionRoot, pickerRoot };
}

/** Format the flash notice when an approval arrives or replaces an earlier focused approval (finding 4). */
export function formatApprovalNotice(
    waiting: Approval,
    totalCount: number,
    replaced: boolean,
): string {
    const countSuffix = totalCount > 1 ? ` (${totalCount} pending)` : "";

    if (replaced) {
        return waiting.form === undefined
            ? `Approval changed to ${sanitizeLine(waiting.tool)}${countSuffix} (Tab to review)`
            : `Question changed to ${sanitizeLine(waiting.form.title)}${countSuffix} (Tab to answer)`;
    }

    return waiting.form === undefined
        ? `Approval waiting: ${sanitizeLine(waiting.tool)}${countSuffix} (Tab to review)`
        : `Question waiting: ${sanitizeLine(waiting.form.title)}${countSuffix} (Tab to answer)`;
}

export interface ScreenKeyContextDeps {
    mode: ScreenMode;
    focus: FocusTarget;
    overlays: OverlayManager;
    picker: Picker;
    composer: Composer;
    card: WaitingCard;
    transcript: TranscriptView;
    live: Live;
    rex: RexBridge;
    sessions: SessionController;
    launchers: OverlayLaunchers;
    keyOverrides?: KeyOverrides;
    flash: (message: string) => void;
    requestRender: () => void;
    quit: () => void;
    showPicker: () => void;
    showPeople: () => void;
    applyFocus: KeyRouteContext["applyFocus"];
    stopRun: () => void;
    stopShell: () => void;
    retryFailed: () => void;
}

/** Assemble the `KeyRouteContext` for `routeScreenKey` from `Screen`'s live components. */
export function buildScreenKeyContext(deps: ScreenKeyContextDeps): KeyRouteContext {
    return {
        mode: deps.mode,
        overlayOpen: deps.overlays.open,
        helpOverlayOpen: deps.overlays.topComponent instanceof HelpOverlay,
        focus: deps.focus,
        pickerFilter: deps.picker.filter,
        pickerFilterActive: deps.picker.filterActive,
        composerText: deps.composer.getText(),
        composerAttachments: deps.composer.attachments.length,
        composerPendingUploads: deps.composer.hasPendingUploads() ? 1 : 0,
        composerAutocompleteOpen: deps.composer.isShowingAutocomplete(),
        hasWaitingCard: deps.card.approval !== undefined,
        hasTranscriptRows: deps.transcript.rowCount > 0,
        hasTranscriptSelection: deps.transcript.selectedIndex !== -1,
        busy: deps.live.state.view?.live.busy === true,
        signIn: deps.live.state.signIn,
        disconnected: deps.live.state.connection === "closed",
        ...(deps.keyOverrides === undefined ? {} : { keyOverrides: deps.keyOverrides }),
        markSeen: () => deps.rex.markSeen(deps.mode, deps.live.state),
        reconnect: () => {
            if (deps.live.state.signIn) {
                deps.flash("Retrying sign-in…");
                deps.live.reconnect({ reloadCredentials: true });
            } else {
                deps.flash("Reconnecting…");
                deps.live.reconnect();
            }
        },
        closeTopOverlay: () => deps.overlays.closeTop(),
        clearComposer: () => {
            deps.composer.setText("");
            deps.requestRender();
        },
        quit: deps.quit,
        openHelp: () => deps.launchers.openHelp(),
        showPicker: deps.showPicker,
        openNewSession: () => deps.launchers.openNewSession(),
        scheduleLoadEarlier: () => setImmediate(() => deps.sessions.maybeLoadEarlier(true)),
        selectPrev: () => deps.transcript.selectPrev(),
        selectNext: () => deps.transcript.selectNext(),
        toggleSelectedOrLatest: () => deps.transcript.toggleSelectedOrLatest(),
        openDetail: () => {
            const target =
                deps.transcript.selectedRow() ??
                deps.transcript.rowAt(deps.transcript.rowCount - 1);

            if (target !== undefined) {
                deps.launchers.openDetailOverlay(target);
            }
        },
        openFind: () => deps.launchers.openFindOverlay(),
        openSubagents: () => deps.launchers.openSubagentsOverlay(),
        openBackground: () => deps.launchers.openBackgroundOverlay(),
        showPeople: deps.showPeople,
        openModelPicker: () => deps.launchers.openModelPicker(),
        openQueue: () => deps.launchers.openQueueOverlay(),
        cycleSendMode: () => {
            const mode = deps.composer.cycleSendMode();

            deps.flash(`Send mode: ${mode === "followUp" ? "queue" : mode}`);
            deps.requestRender();
        },
        openAttach: () => deps.launchers.openAttachPrompt(),
        cancelPendingUploads: () => {
            const cancelled = deps.composer.cancelPendingUploads();

            if (cancelled > 0) {
                deps.flash(`Cancelled ${cancelled} pending upload${cancelled === 1 ? "" : "s"}.`);
                deps.requestRender();
            }

            return cancelled;
        },
        removeLastAttachment: () => {
            const removed = deps.composer.removeLastAttachment();

            if (removed !== undefined) {
                deps.flash(`Removed ${removed.name}.`);
                deps.requestRender();

                return true;
            }

            return false;
        },
        applyFocus: deps.applyFocus,
        clearTranscriptSelection: () => {
            deps.transcript.clearSelection();
            deps.requestRender();
        },
        stopRun: deps.stopRun,
        stopShell: deps.stopShell,
        retryFailed: deps.retryFailed,
    };
}

/**
 * Guard unauthenticated Enter submissions (findings 37 & 38) and route screen key events via `routeScreenKey`.
 */
export function dispatchScreenKey(
    data: string,
    deps: ScreenKeyContextDeps,
): { consume?: boolean } | undefined {
    if (
        !isKeyRelease(data) &&
        !isKeyRepeat(data) &&
        deps.mode === "session" &&
        !deps.overlays.open &&
        deps.focus === "composer" &&
        !deps.composer.isShowingAutocomplete() &&
        matchesKey(data, "enter") &&
        !deps.composer.isSending() &&
        !deps.live.isSessionAuthenticated(deps.live.state.session)
    ) {
        deps.flash(
            deps.live.state.signIn
                ? "Sign in again before sending (press r after logging in)."
                : "Waiting for authenticated session view…",
        );
        deps.requestRender();

        return { consume: true };
    }

    return routeScreenKey(data, buildScreenKeyContext(deps));
}
