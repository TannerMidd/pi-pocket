/**
 * Pure focus-cycling and screen-level keyboard routing for pocket-tui.
 * Kept independent of `ProcessTerminal` / `TuiAltScreen` so focus rules and key bindings can be unit-tested directly.
 */
import { matchesKey } from "@earendil-works/pi-tui";
import type { ScreenMode } from "./rex-bridge.ts";

export type FocusTarget = "composer" | "card" | "transcript";

/**
 * Next focus target when pressing `Tab` inside a session:
 * composer -> waiting card (if any) -> composer; or composer -> transcript -> composer.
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
): boolean {
    if (mode === "picker") {
        return pickerFilter === "";
    }

    return (focus === "composer" && composerText === "") || focus === "transcript";
}

export interface KeyRouteContext {
    mode: ScreenMode;
    overlayOpen: boolean;
    focus: FocusTarget;
    pickerFilter: string;
    composerText: string;
    composerAttachments: number;
    composerAutocompleteOpen: boolean;
    hasWaitingCard: boolean;
    hasTranscriptRows: boolean;
    hasTranscriptSelection: boolean;
    busy: boolean;

    markSeen(): void;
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
    openSubagents(): void;
    openBackground(): void;
    showPeople(): void;
    openModelPicker(): void;
    openQueue(): void;
    cycleSendMode(): void;
    openAttach(): void;
    removeLastAttachment(): boolean;
    applyFocus(next: {
        target: FocusTarget;
        selectLastRow: boolean;
        clearSelection: boolean;
    }): void;
    clearTranscriptSelection(): void;
    stopRun(): void;
}

/** Route screen-wide keys before the currently focused component handles input. */
export function routeScreenKey(
    data: string,
    ctx: KeyRouteContext,
): { consume?: boolean } | undefined {
    // The person is here: a run's end that waited to be seen is seen now.
    ctx.markSeen();

    if (matchesKey(data, "ctrl+c")) {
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

    // `?` opens help when not actively typing into an editor or filter.
    if (
        data === "?" &&
        canTriggerQuestionHelp(ctx.mode, ctx.pickerFilter, ctx.focus, ctx.composerText)
    ) {
        ctx.openHelp();

        return { consume: true };
    }

    if (matchesKey(data, "ctrl+o")) {
        ctx.showPicker();

        return { consume: true };
    }

    if (matchesKey(data, "ctrl+n")) {
        ctx.openNewSession();

        return { consume: true };
    }

    if (ctx.mode !== "session") {
        return undefined;
    }

    if (matchesKey(data, "ctrl+d") && ctx.focus === "composer" && ctx.composerText === "") {
        ctx.quit();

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
        ctx.toggleSelectedOrLatest();

        return { consume: true };
    }

    if (matchesKey(data, "alt+s")) {
        ctx.openSubagents();

        return { consume: true };
    }

    if (matchesKey(data, "alt+g")) {
        ctx.openBackground();

        return { consume: true };
    }

    if (matchesKey(data, "alt+p")) {
        ctx.showPeople();

        return { consume: true };
    }

    if (matchesKey(data, "ctrl+l")) {
        ctx.openModelPicker();

        return { consume: true };
    }

    if (matchesKey(data, "ctrl+q")) {
        ctx.openQueue();

        return { consume: true };
    }

    if (matchesKey(data, "ctrl+t") && ctx.busy) {
        ctx.cycleSendMode();

        return { consume: true };
    }

    if (matchesKey(data, "alt+a") || (matchesKey(data, "ctrl+u") && ctx.composerText === "")) {
        ctx.openAttach();

        return { consume: true };
    }

    if (
        matchesKey(data, "ctrl+k") &&
        ctx.composerText === "" &&
        ctx.composerAttachments > 0 &&
        ctx.removeLastAttachment()
    ) {
        return { consume: true };
    }

    // Tab cycles focus: composer -> waiting card (if any) -> transcript -> composer.
    if (matchesKey(data, "tab")) {
        if (ctx.focus === "composer" && ctx.composerAutocompleteOpen) {
            return undefined;
        }

        ctx.applyFocus(nextFocusTarget(ctx.focus, ctx.hasWaitingCard, ctx.hasTranscriptRows));

        return { consume: true };
    }

    if (matchesKey(data, "escape") && ctx.focus === "composer") {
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
