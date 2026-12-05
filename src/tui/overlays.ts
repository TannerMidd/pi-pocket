/**
 * Modal overlay system for pocket-tui: manages a stack of centered overlays on top of `TuiAltScreen`, handles Esc to
 * dismiss, and provides reusable overlay primitives (framed dialog, confirmation, list picker, help).
 */
import {
    type Component,
    type Focusable,
    Input,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
    type OverlayHandle,
    type OverlayOptions,
    type TuiAltScreen,
    visibleWidth,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { fitSegments, tilde, truncate, wrapIndented } from "./format.ts";
import { helpBindings, type KeyBinding, type KeyContext } from "./keys.ts";
import { sanitizeLine } from "./sanitize.ts";
import { resolveLocalAttachPath } from "./session-controller.ts";
import type { Scope } from "./scope.ts";
import { theme } from "./theme.ts";

/** Map standard pager navigation keys (`↑/k`, `↓/j`, `PgUp/u`, `PgDn/d`, `Home/g`, `End/G`) to a scroll update. */
export function stepPagerScroll(
    data: string,
    scroll: number,
    page: number,
    maxEnd: number,
): { scroll: number; followEnd: boolean } | undefined {
    const next =
        matchesKey(data, "up") || data === "k"
            ? { scroll: Math.max(0, scroll - 1), followEnd: false }
            : matchesKey(data, "down") || data === "j"
              ? { scroll: scroll + 1, followEnd: false }
              : matchesKey(data, "pageUp") || data === "u"
                ? { scroll: Math.max(0, scroll - page), followEnd: false }
                : matchesKey(data, "pageDown") || data === "d"
                  ? { scroll: scroll + page, followEnd: false }
                  : matchesKey(data, "home") || data === "g"
                    ? { scroll: 0, followEnd: false }
                    : matchesKey(data, "end") || data === "G"
                      ? { scroll: Math.max(0, maxEnd), followEnd: true }
                      : undefined;

    return next;
}

/** Frame lines inside a clean rounded Tokyo Night border with a title and optional priority-fitted footer hints. */
export function frameBox(
    title: string,
    body: readonly string[],
    width: number,
    footer?: string | readonly string[],
): string[] {
    const boxWidth = Math.max(20, width);
    const inner = boxWidth - 4;
    const shownTitle = truncate(sanitizeLine(title), Math.max(8, boxWidth - 6));
    const titlePart = ` ${shownTitle} `;
    const topFill = Math.max(0, boxWidth - 3 - visibleWidth(titlePart));
    const border = theme.faint;
    const top =
        border("╭─") + theme.accent(theme.bold(titlePart)) + border(`${"─".repeat(topFill)}╮`);
    const lines: string[] = [top];

    for (const raw of body) {
        const shown = truncate(raw, inner);
        const pad = Math.max(0, inner - visibleWidth(shown));

        lines.push(`${border("│")} ${shown}${" ".repeat(pad)} ${border("│")}`);
    }

    const footText =
        footer === undefined
            ? ""
            : typeof footer === "string"
              ? truncate(footer, inner)
              : fitSegments(footer, " · ", inner);

    if (footText !== "") {
        const pad = Math.max(0, inner - visibleWidth(footText));

        lines.push(border(`├${"─".repeat(boxWidth - 2)}┤`));
        lines.push(`${border("│")} ${theme.muted(footText)}${" ".repeat(pad)} ${border("│")}`);
    }

    lines.push(border(`╰${"─".repeat(boxWidth - 2)}╯`));

    return lines;
}

interface OverlayEntry {
    component: Component;
    handle: OverlayHandle;
    onClose?: () => void;
    unsubScope?: () => void;
}

/** Manages modal overlays shown on a `TuiAltScreen`. */
export class OverlayManager {
    readonly #tui: TuiAltScreen;
    readonly #stack: OverlayEntry[] = [];
    onAfterClose?: () => void;

    constructor(tui: TuiAltScreen) {
        this.#tui = tui;
    }

    get open(): boolean {
        return this.#stack.length > 0;
    }

    get topComponent(): Component | undefined {
        return this.#stack.at(-1)?.component;
    }

    /** Push an overlay onto the stack, optionally binding its lifetime to `scope`. */
    show(
        component: Component,
        options: OverlayOptions = {},
        onClose?: () => void,
        scope?: Scope,
    ): OverlayHandle {
        const handle = this.#tui.showOverlay(component, {
            anchor: "center",
            width: "84%",
            minWidth: 34,
            maxHeight: "82%",
            margin: 1,
            ...options,
        });
        const entry: OverlayEntry = {
            component,
            handle,
            ...(onClose === undefined ? {} : { onClose }),
        };

        this.#stack.push(entry);

        if (scope !== undefined) {
            entry.unsubScope = scope.onClose(() => this.#remove(entry));
        }

        this.#tui.requestRender();

        return handle;
    }

    #remove(entry: OverlayEntry): void {
        const idx = this.#stack.indexOf(entry);

        if (idx < 0) {
            return;
        }

        this.#stack.splice(idx, 1);
        entry.unsubScope?.();
        entry.handle.hide();
        entry.onClose?.();
        this.onAfterClose?.();
        this.#tui.requestRender();
    }

    /** Close the topmost overlay. */
    closeTop(): boolean {
        const top = this.#stack.at(-1);

        if (top === undefined) {
            return false;
        }

        this.#remove(top);

        return true;
    }

    /** Close every open overlay. */
    closeAll(): void {
        while (this.#stack.length > 0) {
            const top = this.#stack.pop()!;

            top.unsubScope?.();
            top.handle.hide();
            top.onClose?.();
        }

        this.onAfterClose?.();
        this.#tui.requestRender();
    }
}

const CONTEXT_LABELS: Record<KeyContext, string> = {
    global: "Global",
    start: "Start screen",
    session: "Session (composer)",
    transcript: "Transcript selection",
    waiting: "Tool approvals",
    "waiting-ask": "Ask question forms",
    picker: "Session picker",
};

/** Help overlay generated directly from the key-binding table (`src/tui/keys.ts`), context-first with `a` for all keys. */
export class HelpOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #onClose: () => void;
    readonly #bindings: readonly KeyBinding[];
    readonly #maxVisibleRows: () => number;
    readonly #initialContext: KeyContext | undefined;
    #showAll: boolean;
    #scroll = 0;

    constructor(
        onClose: () => void,
        bindings: readonly KeyBinding[] = helpBindings(),
        maxVisibleRows: () => number = () => 20,
        initialContext?: KeyContext,
    ) {
        this.#onClose = onClose;
        this.#bindings = bindings;
        this.#maxVisibleRows = maxVisibleRows;
        this.#initialContext = initialContext;
        this.#showAll = initialContext === undefined;
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) {
            return;
        }

        const repeat = isKeyRepeat(data);

        if (matchesKey(data, "escape") || matchesKey(data, "f1") || data === "?" || data === "q") {
            if (!repeat) {
                this.#onClose();
            }
        } else if (
            !repeat &&
            this.#initialContext !== undefined &&
            (data === "a" || data === "A" || matchesKey(data, "tab"))
        ) {
            this.#showAll = !this.#showAll;
            this.#scroll = 0;
        } else if (matchesKey(data, "down") || data === "j") {
            this.#scroll++;
        } else if (matchesKey(data, "up") || data === "k") {
            this.#scroll = Math.max(0, this.#scroll - 1);
        } else if (matchesKey(data, "pageDown")) {
            this.#scroll += 10;
        } else if (matchesKey(data, "pageUp")) {
            this.#scroll = Math.max(0, this.#scroll - 10);
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(16, width - 4);
        const rows: string[] = [];
        const allContexts: KeyContext[] = [
            "session",
            "transcript",
            "waiting",
            "waiting-ask",
            "start",
            "picker",
            "global",
        ];
        const contexts: KeyContext[] =
            !this.#showAll && this.#initialContext !== undefined
                ? this.#initialContext === "global"
                    ? ["global"]
                    : [this.#initialContext, "global"]
                : this.#initialContext !== undefined
                  ? [
                        this.#initialContext,
                        ...allContexts.filter((ctx) => ctx !== this.#initialContext),
                    ]
                  : allContexts;
        const keyWidth = Math.min(20, Math.max(10, Math.floor(inner * 0.4)));

        for (const context of contexts) {
            const group = this.#bindings.filter((binding) => binding.context === context);

            if (group.length === 0) {
                continue;
            }

            if (rows.length > 0) {
                rows.push("");
            }

            rows.push(theme.accent(theme.bold(CONTEXT_LABELS[context])));

            for (const binding of group) {
                if (inner < 40 || visibleWidth(binding.key) > keyWidth) {
                    rows.push(theme.cyan(theme.bold(binding.key)));
                    // Finding 35: keep descriptions in default terminal foreground for high contrast on dark & light.
                    rows.push(...wrapIndented(binding.description, "  ", "  ", inner));
                } else {
                    const keyCol = `${theme.cyan(theme.bold(binding.key.padEnd(keyWidth)))} `;
                    const contPad = " ".repeat(keyWidth + 1);

                    rows.push(...wrapIndented(binding.description, keyCol, contPad, inner));
                }
            }
        }

        const maxVisible = Math.max(4, this.#maxVisibleRows());
        const maxScroll = Math.max(0, rows.length - maxVisible);

        this.#scroll = Math.min(this.#scroll, maxScroll);
        const visible = rows.slice(this.#scroll, this.#scroll + maxVisible);
        const scrollInfo = maxScroll > 0 ? `${this.#scroll + 1}/${maxScroll + 1}` : "";
        const toggleHint =
            this.#initialContext === undefined
                ? undefined
                : this.#showAll
                  ? "a this view"
                  : "a all keys";
        const footerParts = [
            ...(toggleHint === undefined ? [] : [toggleHint]),
            "↑↓ scroll",
            "Esc/? close",
            ...(scrollInfo === "" ? [] : [scrollInfo]),
        ];
        const title =
            !this.#showAll && this.#initialContext !== undefined
                ? `Keyboard shortcuts (${CONTEXT_LABELS[this.#initialContext]})`
                : "Keyboard shortcuts";

        return frameBox(title, visible, width, footerParts);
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
        if (isKeyRelease(data) || isKeyRepeat(data)) {
            return;
        }

        if (data === "y" || data === "Y" || matchesKey(data, "enter")) {
            this.#onResult(true);
        } else if (data === "n" || data === "N" || matchesKey(data, "escape")) {
            this.#onResult(false);
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(16, width - 4);
        const body = wrapTextWithAnsi(sanitizeLine(this.#message), inner);

        return frameBox(this.#title, body, width, "y confirm · n / Esc cancel");
    }
}

function handleModalInput(data: string, input: Input, onCancel: () => void): boolean {
    if (isKeyRelease(data)) {
        return false;
    }

    if (matchesKey(data, "escape")) {
        if (!isKeyRepeat(data)) {
            onCancel();
        }

        return false;
    }

    if (isKeyRepeat(data) && matchesKey(data, "enter")) {
        return false;
    }

    input.handleInput(data);

    return true;
}

/** Single-line text input dialog overlay (e.g. renaming a session). */
export class InputOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #title: string;
    readonly #input: Input;
    readonly #onCancel: () => void;

    constructor(options: {
        title: string;
        initialValue?: string;
        placeholder?: string;
        onSubmit: (value: string) => void;
        onCancel: () => void;
    }) {
        this.#title = options.title;
        this.#onCancel = options.onCancel;
        this.#input = new Input({
            prompt: "> ",
            ...(options.placeholder === undefined
                ? {}
                : { placeholder: sanitizeLine(options.placeholder) }),
        });

        if (options.initialValue !== undefined) {
            // Finding 1: sanitize untrusted initial text (such as a session title) before entering the editable buffer.
            this.#input.setValue(sanitizeLine(options.initialValue));
        }

        this.#input.focused = true;
        this.#input.onSubmit = (value) => options.onSubmit(value);
        this.#input.onEscape = () => options.onCancel();
    }

    handleInput(data: string): void {
        handleModalInput(data, this.#input, this.#onCancel);
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(16, width - 4);

        return frameBox(this.#title, this.#input.render(inner), width, "Enter save · Esc cancel");
    }
}

/**
 * Local file attachment dialog (finding 21): resolves relative paths against the local launch directory (never the
 * server's workspace path), clearly labels local vs server folder, and previews the exact resolved path before upload.
 */
export class AttachOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #localCwd: string;
    readonly #serverCwd: string | undefined;
    readonly #serverHome: string | undefined;
    readonly #input: Input;
    readonly #onSubmit: (resolvedPath: string) => void;
    readonly #onCancel: () => void;
    readonly #onRender: () => void;

    constructor(options: {
        localCwd: string;
        serverCwd?: string;
        serverHome?: string;
        initialValue?: string;
        onSubmit: (resolvedPath: string) => void;
        onCancel: () => void;
        onRender: () => void;
    }) {
        this.#localCwd = options.localCwd;
        this.#serverCwd = options.serverCwd;
        this.#serverHome = options.serverHome;
        this.#onSubmit = options.onSubmit;
        this.#onCancel = options.onCancel;
        this.#onRender = options.onRender;
        this.#input = new Input({
            prompt: "> ",
            placeholder: "local file path (relative to launch folder or absolute)",
        });

        if (options.initialValue !== undefined) {
            this.#input.setValue(sanitizeLine(options.initialValue));
        }

        this.#input.focused = true;

        this.#input.onSubmit = (value) => {
            const raw = value.trim();

            if (raw !== "") {
                this.#onSubmit(resolveLocalAttachPath(raw, this.#localCwd));
            }
        };

        this.#input.onEscape = () => options.onCancel();
    }

    handleInput(data: string): void {
        if (handleModalInput(data, this.#input, this.#onCancel)) {
            this.#onRender();
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(16, width - 4);
        const body: string[] = [
            ...wrapIndented(
                sanitizeLine(tilde(this.#localCwd)),
                `${theme.bold("Local folder:")} `,
                "  ",
                inner,
            ),
        ];

        if (this.#serverCwd !== undefined && this.#serverCwd !== this.#localCwd) {
            body.push(
                ...wrapIndented(
                    sanitizeLine(tilde(this.#serverCwd, this.#serverHome)),
                    `${theme.muted("Server folder:")} `,
                    "  ",
                    inner,
                ),
            );
        }

        body.push("");

        for (const line of this.#input.render(inner)) {
            body.push(line);
        }

        const raw = this.#input.getValue().trim();

        if (raw !== "") {
            const resolved = resolveLocalAttachPath(raw, this.#localCwd);

            body.push("");
            // Finding 21: wrap resolved path instead of truncating so the distinguishing basename stays visible at 44 cols.
            body.push(
                ...wrapIndented(
                    sanitizeLine(resolved),
                    `${theme.accent("Will upload:")} `,
                    "  ",
                    inner,
                ),
            );
        }

        return frameBox("Attach local file", body, width, ["Enter upload", "Esc cancel"]);
    }
}
