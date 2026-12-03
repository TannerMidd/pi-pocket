/**
 * Modal overlay system for pocket-tui: manages a stack of centered overlays on top of `TuiAltScreen`, handles Esc to
 * dismiss, and provides reusable overlay primitives (framed dialog, confirmation, list picker, help).
 */
import {
    type Component,
    type Focusable,
    matchesKey,
    type OverlayHandle,
    type OverlayOptions,
    type TuiAltScreen,
    truncateToWidth,
    visibleWidth,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { helpBindings, type KeyBinding, type KeyContext } from "./keys.ts";
import { bold, cyan, dim } from "./theme.ts";

/** Frame lines inside a clean rounded border with a title and optional footer hint. */
export function frameBox(
    title: string,
    body: readonly string[],
    width: number,
    footer?: string,
): string[] {
    const boxWidth = Math.max(20, width);
    const inner = boxWidth - 4;
    const titlePart = ` ${title} `;
    const topFill = Math.max(0, boxWidth - 3 - visibleWidth(titlePart));
    const top = dim("╭─") + bold(titlePart) + dim(`${"─".repeat(topFill)}╮`);
    const lines: string[] = [top];

    for (const raw of body) {
        const shown = truncateToWidth(raw, inner);
        const pad = Math.max(0, inner - visibleWidth(shown));

        lines.push(`${dim("│")} ${shown}${" ".repeat(pad)} ${dim("│")}`);
    }

    if (footer !== undefined && footer !== "") {
        const foot = truncateToWidth(footer, inner);
        const pad = Math.max(0, inner - visibleWidth(foot));

        lines.push(dim(`├${"─".repeat(boxWidth - 2)}┤`));
        lines.push(`${dim("│")} ${dim(foot)}${" ".repeat(pad)} ${dim("│")}`);
    }

    lines.push(dim(`╰${"─".repeat(boxWidth - 2)}╯`));

    return lines;
}

/** Manages modal overlays shown on a `TuiAltScreen`. */
export class OverlayManager {
    readonly #tui: TuiAltScreen;
    readonly #stack: { handle: OverlayHandle; onClose?: () => void }[] = [];

    constructor(tui: TuiAltScreen) {
        this.#tui = tui;
    }

    get open(): boolean {
        return this.#stack.length > 0;
    }

    /** Push an overlay onto the stack. */
    show(component: Component, options: OverlayOptions = {}, onClose?: () => void): OverlayHandle {
        const handle = this.#tui.showOverlay(component, {
            anchor: "center",
            width: "80%",
            minWidth: 32,
            maxHeight: "80%",
            margin: 1,
            ...options,
        });

        this.#stack.push({ handle, ...(onClose === undefined ? {} : { onClose }) });
        this.#tui.requestRender();

        return handle;
    }

    /** Close the topmost overlay. */
    closeTop(): boolean {
        const top = this.#stack.pop();

        if (top === undefined) {
            return false;
        }

        top.handle.hide();
        top.onClose?.();
        this.#tui.requestRender();

        return true;
    }

    /** Close every open overlay. */
    closeAll(): void {
        while (this.#stack.length > 0) {
            const top = this.#stack.pop()!;

            top.handle.hide();
            top.onClose?.();
        }

        this.#tui.requestRender();
    }
}

const CONTEXT_LABELS: Record<KeyContext, string> = {
    global: "General",
    session: "Session",
    waiting: "Approvals & questions",
    picker: "Session picker",
};

/** Help overlay generated directly from the key-binding table (`src/tui/keys.ts`). */
export class HelpOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #onClose: () => void;
    readonly #bindings: readonly KeyBinding[];
    #scroll = 0;

    constructor(onClose: () => void, bindings: readonly KeyBinding[] = helpBindings()) {
        this.#onClose = onClose;
        this.#bindings = bindings;
    }

    handleInput(data: string): void {
        if (matchesKey(data, "escape") || matchesKey(data, "f1") || data === "?" || data === "q") {
            this.#onClose();
        } else if (matchesKey(data, "down") || data === "j") {
            this.#scroll++;
        } else if (matchesKey(data, "up") || data === "k") {
            this.#scroll = Math.max(0, this.#scroll - 1);
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(16, width - 4);
        const rows: string[] = [];
        const contexts: KeyContext[] = ["session", "waiting", "picker", "global"];

        for (const context of contexts) {
            const group = this.#bindings.filter((binding) => binding.context === context);

            if (group.length === 0) {
                continue;
            }

            if (rows.length > 0) {
                rows.push("");
            }

            rows.push(bold(cyan(CONTEXT_LABELS[context])));

            for (const binding of group) {
                const key = bold(binding.key.padEnd(Math.min(20, Math.floor(inner / 2))));
                const line = `${key} ${binding.description}`;

                rows.push(...wrapTextWithAnsi(line, inner));
            }
        }

        const maxVisible = 22;
        const maxScroll = Math.max(0, rows.length - maxVisible);

        this.#scroll = Math.min(this.#scroll, maxScroll);
        const visible = rows.slice(this.#scroll, this.#scroll + maxVisible);

        return frameBox("Keys", visible, width, "↑↓ scroll · Esc close");
    }
}

/** Simple yes/no confirmation dialog overlay. */
export class ConfirmOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #title: string;
    readonly #message: string;
    readonly #onResult: (confirmed: boolean) => void;

    constructor(title: string, message: string, onResult: (confirmed: boolean) => void) {
        this.#title = title;
        this.#message = message;
        this.#onResult = onResult;
    }

    handleInput(data: string): void {
        if (data === "y" || data === "Y" || matchesKey(data, "enter")) {
            this.#onResult(true);
        } else if (data === "n" || data === "N" || matchesKey(data, "escape")) {
            this.#onResult(false);
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(16, width - 4);
        const body = wrapTextWithAnsi(this.#message, inner);

        return frameBox(this.#title, body, width, "y confirm · n / Esc cancel");
    }
}
