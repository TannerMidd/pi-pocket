/**
 * Pure focus-cycling and screen-level keyboard routing for pocket-tui.
 * Kept independent of `ProcessTerminal` / `TuiAltScreen` so focus rules and key bindings can be unit-tested directly.
 */
import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";
import type { KeyOverrides, ScreenActionId } from "./key-bindings.ts";
import { matchBindingAction } from "./keys.ts";
import type { ScreenMode } from "./status-tracker.ts";

export type FocusTarget = "composer" | "card" | "transcript";

/**
 * Next focus target when pressing `Tab` inside a session:
 * composer -> waiting card (if any) -> transcript (if rows) -> composer.
 */
export function nextFocusTarget(
    current: FocusTarget,
    hasWaitingCard: boolean,
    hasTranscriptRows: boolean,
): { target: FocusTarget; selectLastRow: boolean; clearSelection: boolean } {
    if (current === "composer") {
        if (hasWaitingCard) {
            return { target: "card", selectLastRow: false, clearSelection: false };
        }

        return {
            target: "transcript",
            selectLastRow: hasTranscriptRows,
            clearSelection: false,
        };
    }

    if (current === "card") {
        if (hasTranscriptRows) {
            return { target: "transcript", selectLastRow: true, clearSelection: false };
        }

        return { target: "composer", selectLastRow: false, clearSelection: false };
    }

    return { target: "composer", selectLastRow: false, clearSelection: true };
}

/** Whether pressing bare `?` should open the help overlay instead of typing into an input. */
export function canTriggerQuestionHelp(
    mode: ScreenMode,
    pickerFilter: string,
    focus: FocusTarget,
    composerText: string,
    pickerFilterActive = false,
): boolean {
    if (mode === "picker") {
        return !pickerFilterActive && pickerFilter === "";
    }

    return (focus === "composer" && composerText === "") || focus === "transcript";
}

export interface KeyRouteContext {
    mode: ScreenMode;
    overlayOpen: boolean;
    /** True when the topmost overlay is specifically HelpOverlay (F1 toggles Help, not unrelated dialogs). */
    helpOverlayOpen?: boolean;
    focus: FocusTarget;
    pickerFilter: string;
    pickerFilterActive?: boolean;
    composerText: string;
    composerAttachments: number;
    composerPendingUploads?: number;
    composerAutocompleteOpen: boolean;
    hasWaitingCard: boolean;
    hasTranscriptRows: boolean;
    hasTranscriptSelection: boolean;
    busy: boolean;
    signIn?: boolean;
    disconnected?: boolean;
    keyOverrides?: KeyOverrides | undefined;

    markSeen(): void;
    reconnect?(): void;
    closeTopOverlay(): void;
    clearComposer(): void;
    quit(): void;
    openHelp(): void;
    showPicker(): void;
    openNewSession(): void;
    scheduleLoadEarlier(): void;
    selectPrev(): void;
    selectNext(): void;
    prevTurn?(): void;
    nextTurn?(): void;
    toggleSelectedOrLatest(): void;
    openDetail?(): void;
    openFind?(): void;
    openSubagents(): void;
    openBackground(): void;
    showPeople(): void;
    openModelPicker(): void;
    openQueue(): void;
    cycleSendMode(): void;
    openAttach(): void;
    cancelPendingUploads?(): number;
    removeLastAttachment(): boolean;
    applyFocus(next: {
        target: FocusTarget;
        selectLastRow: boolean;
        clearSelection: boolean;
    }): void;
    clearTranscriptSelection(): void;
    stopRun(): void;
    stopShell?(): void;
    retryFailed?(): void;
}

const ACTION_DISPATCH: Readonly<Record<ScreenActionId, (ctx: KeyRouteContext) => void>> = {
    help: (ctx) => {
        if (ctx.overlayOpen) {
            if (ctx.helpOverlayOpen !== false) {
                ctx.closeTopOverlay();
            }
        } else {
            ctx.openHelp();
        }
    },
    sessions: (ctx) => ctx.showPicker(),
    newSession: (ctx) => ctx.openNewSession(),
    selectPrev: (ctx) => ctx.selectPrev(),
    selectNext: (ctx) => ctx.selectNext(),
    prevTurn: (ctx) => ctx.prevTurn?.(),
    nextTurn: (ctx) => ctx.nextTurn?.(),
    toggleExpand: (ctx) => ctx.toggleSelectedOrLatest(),
    openDetail: (ctx) => ctx.openDetail?.(),
    openFind: (ctx) => ctx.openFind?.(),
    openSubagents: (ctx) => ctx.openSubagents(),
    openBackground: (ctx) => ctx.openBackground(),
    showPeople: (ctx) => ctx.showPeople(),
    openModelPicker: (ctx) => ctx.openModelPicker(),
    openQueue: (ctx) => ctx.openQueue(),
    cycleSendMode: (ctx) => ctx.cycleSendMode(),
    openAttach: (ctx) => ctx.openAttach(),
    stopShell: (ctx) => ctx.stopShell?.(),
    retryFailed: (ctx) => ctx.retryFailed?.(),
};

function runAction(action: ScreenActionId, ctx: KeyRouteContext): void {
    ACTION_DISPATCH[action](ctx);
}

/** Route screen-wide keys before the currently focused component handles input. */
export function routeScreenKey(
    data: string,
    ctx: KeyRouteContext,
): { consume?: boolean } | undefined {
    // Kitty key-release events must never trigger global shortcuts or mark runs seen.
    if (isKeyRelease(data)) {
        return { consume: true };
    }

    const repeat = isKeyRepeat(data);

    // The person is here: a run's end that waited to be seen is seen now.
    ctx.markSeen();

    if (matchesKey(data, "ctrl+c")) {
        if (repeat) {
            return { consume: true };
        }

        if (ctx.overlayOpen) {
            ctx.closeTopOverlay();

            return { consume: true };
        }

        if (ctx.mode === "session" && ctx.focus === "composer" && ctx.composerText !== "") {
            ctx.clearComposer();

            return { consume: true };
        }

        ctx.quit();

        return { consume: true };
    }

    const overrides = ctx.keyOverrides ?? {};
    const composerEmpty = ctx.composerText === "";

    // F1 help binding comes from the single KEY_BINDINGS table and only closes HelpOverlay (not unrelated dialogs).
    const helpBinding = matchBindingAction(
        data,
        "global",
        { composerEmpty, busy: ctx.busy },
        overrides,
    );

    if (helpBinding?.action === "help") {
        if (repeat) {
            return { consume: true };
        }

        if (ctx.overlayOpen) {
            if (ctx.helpOverlayOpen !== false) {
                ctx.closeTopOverlay();

                return { consume: true };
            }

            return undefined;
        }

        ctx.openHelp();

        return { consume: true };
    }

    if (ctx.overlayOpen) {
        return undefined;
    }

    // After a 401 sign-in failure or lost connection, `r` retries when not typing.
    if (
        (ctx.signIn === true || ctx.disconnected === true) &&
        data === "r" &&
        canTriggerQuestionHelp(
            ctx.mode,
            ctx.pickerFilter,
            ctx.focus,
            ctx.composerText,
            ctx.pickerFilterActive === true,
        )
    ) {
        if (!repeat) {
            ctx.reconnect?.();
        }

        return { consume: true };
    }

    // `?` opens help when not actively typing into an editor or filter.
    if (
        data === "?" &&
        canTriggerQuestionHelp(
            ctx.mode,
            ctx.pickerFilter,
            ctx.focus,
            ctx.composerText,
            ctx.pickerFilterActive === true,
        )
    ) {
        if (!repeat) {
            ctx.openHelp();
        }

        return { consume: true };
    }

    // Global table-driven bindings (`Ctrl+O`, `Ctrl+N`, or user remappings).
    if (helpBinding !== undefined && helpBinding.action !== undefined) {
        if (!repeat || helpBinding.allowRepeat === true) {
            runAction(helpBinding.action, ctx);
        }

        return { consume: true };
    }

    if (
        ctx.mode === "picker" &&
        matchesKey(data, "ctrl+d") &&
        ctx.pickerFilterActive !== true &&
        ctx.pickerFilter === ""
    ) {
        if (!repeat) {
            ctx.quit();
        }

        return { consume: true };
    }

    if (ctx.mode !== "session") {
        return undefined;
    }

    if (matchesKey(data, "ctrl+d") && ctx.focus === "composer" && composerEmpty) {
        if (!repeat) {
            ctx.quit();
        }

        return { consume: true };
    }

    if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+home")) {
        ctx.scheduleLoadEarlier();
    }

    // Dispatch all session shortcuts directly from the single KEY_BINDINGS table.
    const sessionBinding = matchBindingAction(
        data,
        "session",
        { composerEmpty, busy: ctx.busy },
        overrides,
    );

    if (sessionBinding !== undefined && sessionBinding.action !== undefined) {
        if (!repeat || sessionBinding.allowRepeat === true) {
            runAction(sessionBinding.action, ctx);
        }

        return { consume: true };
    }

    if (matchesKey(data, "ctrl+k") && composerEmpty && !repeat) {
        if ((ctx.composerPendingUploads ?? 0) > 0 && (ctx.cancelPendingUploads?.() ?? 0) > 0) {
            return { consume: true };
        }

        if (ctx.composerAttachments > 0 && ctx.removeLastAttachment()) {
            return { consume: true };
        }
    }

    // Tab cycles focus: composer -> waiting card (if any) -> transcript -> composer.
    if (matchesKey(data, "tab")) {
        if (ctx.focus === "composer" && ctx.composerAutocompleteOpen) {
            return undefined;
        }

        if (!repeat) {
            ctx.applyFocus(nextFocusTarget(ctx.focus, ctx.hasWaitingCard, ctx.hasTranscriptRows));
        }

        return { consume: true };
    }

    if (matchesKey(data, "escape") && ctx.focus === "composer") {
        // Popups own Escape dismissal first so Esc never stops a busy run when closing autocomplete.
        if (ctx.composerAutocompleteOpen) {
            return undefined;
        }

        if (repeat) {
            return { consume: true };
        }

        if (ctx.hasTranscriptSelection) {
            ctx.clearTranscriptSelection();

            return { consume: true };
        }

        if (ctx.busy) {
            ctx.stopRun();
        }

        return { consume: true };
    }

    return undefined;
}
