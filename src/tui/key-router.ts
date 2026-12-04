/**
 * Pure focus-cycling and screen-level keyboard routing for pocket-tui.
 * Kept independent of `ProcessTerminal` / `TuiAltScreen` so focus rules and key bindings can be unit-tested directly.
 */
import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";
import type { ScreenMode } from "./rex-bridge.ts";

export type FocusTarget = "composer" | "card" | "transcript";

/**
 * Next focus target when pressing `Tab` inside a session (finding 24):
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
    toggleSelectedOrLatest(): void;
    openDetail?(): void;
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
}

/** Route screen-wide keys before the currently focused component handles input. */
export function routeScreenKey(
    data: string,
    ctx: KeyRouteContext,
): { consume?: boolean } | undefined {
    // Finding 13: Kitty key-release events must never trigger global shortcuts or mark runs seen.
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

    if (matchesKey(data, "f1")) {
        if (repeat) {
            return { consume: true };
        }

        if (ctx.overlayOpen) {
            ctx.closeTopOverlay();
        } else {
            ctx.openHelp();
        }

        return { consume: true };
    }

    if (ctx.overlayOpen) {
        return undefined;
    }

    // Finding 18: after a 401 sign-in failure, `r` reloads credentials and retries when not typing.
    if (
        ctx.signIn === true &&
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

    if (matchesKey(data, "ctrl+o")) {
        if (!repeat) {
            ctx.showPicker();
        }

        return { consume: true };
    }

    if (matchesKey(data, "ctrl+n")) {
        if (!repeat) {
            ctx.openNewSession();
        }

        return { consume: true };
    }

    if (ctx.mode !== "session") {
        return undefined;
    }

    if (matchesKey(data, "ctrl+d") && ctx.focus === "composer" && ctx.composerText === "") {
        if (!repeat) {
            ctx.quit();
        }

        return { consume: true };
    }

    if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+home")) {
        ctx.scheduleLoadEarlier();
    }

    // Move transcript selection from anywhere with Ctrl+Up/Down or Alt+Up/Down.
    if (matchesKey(data, "ctrl+up") || matchesKey(data, "alt+up")) {
        ctx.selectPrev();

        return { consume: true };
    }

    if (matchesKey(data, "ctrl+down") || matchesKey(data, "alt+down")) {
        ctx.selectNext();

        return { consume: true };
    }

    if (matchesKey(data, "alt+e") || (matchesKey(data, "ctrl+e") && ctx.composerText === "")) {
        if (!repeat) {
            ctx.toggleSelectedOrLatest();
        }

        return { consume: true };
    }

    if (matchesKey(data, "alt+v")) {
        if (!repeat) {
            ctx.openDetail?.();
        }

        return { consume: true };
    }

    if (matchesKey(data, "alt+x")) {
        if (!repeat) {
            ctx.stopShell?.();
        }

        return { consume: true };
    }

    if (matchesKey(data, "alt+s")) {
        if (!repeat) {
            ctx.openSubagents();
        }

        return { consume: true };
    }

    if (matchesKey(data, "alt+g")) {
        if (!repeat) {
            ctx.openBackground();
        }

        return { consume: true };
    }

    if (matchesKey(data, "alt+p")) {
        if (!repeat) {
            ctx.showPeople();
        }

        return { consume: true };
    }

    if (matchesKey(data, "ctrl+l")) {
        if (!repeat) {
            ctx.openModelPicker();
        }

        return { consume: true };
    }

    if (matchesKey(data, "ctrl+q")) {
        if (!repeat) {
            ctx.openQueue();
        }

        return { consume: true };
    }

    if (matchesKey(data, "ctrl+t") && ctx.busy) {
        if (!repeat) {
            ctx.cycleSendMode();
        }

        return { consume: true };
    }

    if (matchesKey(data, "alt+a") || (matchesKey(data, "ctrl+u") && ctx.composerText === "")) {
        if (!repeat) {
            ctx.openAttach();
        }

        return { consume: true };
    }

    if (matchesKey(data, "ctrl+k") && ctx.composerText === "" && !repeat) {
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
        // Finding 24: popups own Escape dismissal first so Esc never stops a busy run when closing autocomplete.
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
