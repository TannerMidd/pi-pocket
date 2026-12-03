/**
 * The message composer: multi-line `Editor` (Enter sends; Shift+Enter, Alt+Enter, Ctrl+J, or `\`+Enter adds a line),
 * send-mode strip while Pi runs (steer / followUp / interrupt), queued/held message strip, attachment chips, `/` + `@`
 * autocomplete, and history recall.
 */
import {
    type AutocompleteProvider,
    Editor,
    KeybindingsManager,
    setKeybindings,
    TUI_KEYBINDINGS,
    type TUI,
} from "@earendil-works/pi-tui";
import type { UploadedAttachment } from "./client.ts";
import { Lines } from "./format.ts";
import type { HeldMessage, Queued } from "./state.ts";
import { theme } from "./theme.ts";

export type SendMode = "steer" | "followUp" | "interrupt";

const SEND_MODES: readonly SendMode[] = ["steer", "followUp", "interrupt"];

let keybindingsConfigured = false;

/** Ensure Shift+Enter, Alt+Enter, and Ctrl+J all insert newlines in pi-tui's Editor (plus `\`+Enter fallback). */
function configureEditorKeybindings(): void {
    if (keybindingsConfigured) {
        return;
    }

    keybindingsConfigured = true;
    setKeybindings(
        new KeybindingsManager(TUI_KEYBINDINGS, {
            "tui.input.newLine": ["shift+enter", "alt+enter", "ctrl+j"],
        }),
    );
}

/** Format attachment chips and active busy send-mode hint for the composer strip (pure, unit-testable). */
export function formatComposerChips(options: {
    attachments: readonly UploadedAttachment[];
    busy: boolean;
    sendMode: SendMode;
}): string[] {
    const lines: string[] = [];

    if (options.attachments.length > 0) {
        const chips = options.attachments
            .map((file) => theme.chip(`📎 ${file.name}`, "cyan"))
            .join(" ");

        lines.push(`  ${chips} ${theme.faint("(Ctrl+K remove)")}`);
    }

    if (options.busy) {
        const label =
            options.sendMode === "steer"
                ? theme.warning("steer")
                : options.sendMode === "followUp"
                  ? theme.accent("queue")
                  : theme.danger("interrupt");
        const hint =
            options.sendMode === "steer"
                ? "guides after current tool"
                : options.sendMode === "followUp"
                  ? "waits until Pi finishes"
                  : "stops run now, then sends";

        lines.push(
            `  ${theme.faint("mode:")} ${label} ${theme.faint(`(${hint} · Ctrl+T switch)`)}`,
        );
    }

    return lines;
}

export class Composer {
    readonly editor: Editor;
    readonly queue = new Lines();
    readonly chips = new Lines();
    #attachments: UploadedAttachment[] = [];
    #sendMode: SendMode = "steer";
    #busy = false;
    #seededSession: number | undefined;

    constructor(tui: TUI, onSubmit: (text: string) => void) {
        configureEditorKeybindings();
        this.editor = new Editor(tui, {
            borderColor: theme.faint,
            selectList: theme.select,
        });
        this.editor.onSubmit = onSubmit;
    }

    setAutocompleteProvider(provider: AutocompleteProvider): void {
        this.editor.setAutocompleteProvider(provider);
    }

    get sendMode(): SendMode {
        return this.#sendMode;
    }

    cycleSendMode(): SendMode {
        const next = SEND_MODES[(SEND_MODES.indexOf(this.#sendMode) + 1) % SEND_MODES.length]!;

        this.#sendMode = next;
        this.#refreshChips();

        return next;
    }

    setBusy(busy: boolean): void {
        if (!busy && this.#sendMode === "interrupt") {
            // Interrupt is only for the active run; return to steer when idle (as in web/composer.js).
            this.#sendMode = "steer";
        }

        this.#busy = busy;
        this.#refreshChips();
    }

    get attachments(): readonly UploadedAttachment[] {
        return this.#attachments;
    }

    addAttachment(attachment: UploadedAttachment): void {
        this.#attachments = [...this.#attachments, attachment];
        this.#refreshChips();
    }

    setAttachments(attachments: readonly UploadedAttachment[]): void {
        this.#attachments = [...attachments];
        this.#refreshChips();
    }

    removeLastAttachment(): UploadedAttachment | undefined {
        if (this.#attachments.length === 0) {
            return undefined;
        }

        const removed = this.#attachments.at(-1);

        this.#attachments = this.#attachments.slice(0, -1);
        this.#refreshChips();

        return removed;
    }

    clearAttachments(): void {
        if (this.#attachments.length === 0) {
            return;
        }

        this.#attachments = [];
        this.#refreshChips();
    }

    #refreshChips(): void {
        this.chips.lines = formatComposerChips({
            attachments: this.#attachments,
            busy: this.#busy,
            sendMode: this.#sendMode,
        });
    }

    setQueue(inbox: readonly Queued[], held: readonly HeldMessage[] = []): void {
        const lines: string[] = [];
        const queued = inbox.filter((item) => item.text !== undefined || item.label !== undefined);

        for (const item of queued) {
            const tag =
                item.mode === "steer"
                    ? theme.warning("steer")
                    : item.mode === "followUp"
                      ? theme.accent("queue")
                      : theme.muted(item.mode ?? "queued");
            const text =
                item.label !== undefined
                    ? `${item.label}${item.summary ? ` · ${item.summary}` : ""}`
                    : (item.text ?? "").split("\n")[0]!;

            lines.push(`  ${theme.faint("↳")} ${tag} ${theme.muted(text)}`);
        }

        for (const item of held) {
            lines.push(
                `  ${theme.faint("↳")} ${theme.magenta("held")} ${theme.muted(item.text.split("\n")[0] ?? "")}`,
            );
        }

        if (lines.length > 0) {
            lines[lines.length - 1] += ` ${theme.faint("(Ctrl+Q edit/withdraw)")}`;
        }

        this.queue.lines = lines;
    }

    /** Seed ↑ history once per session from the person's earlier messages in that session. */
    seedHistory(sessionId: number, messages: readonly string[]): void {
        if (this.#seededSession === sessionId) {
            return;
        }

        this.#seededSession = sessionId;

        for (const text of messages) {
            const trimmed = text.trim();

            if (trimmed !== "" && trimmed.length <= 20_000) {
                this.editor.addToHistory(trimmed);
            }
        }
    }

    resetSession(): void {
        this.#seededSession = undefined;
        this.clearAttachments();
    }

    getText(): string {
        return this.editor.getText();
    }

    setText(text: string): void {
        this.editor.setText(text);
    }

    addToHistory(text: string): void {
        this.editor.addToHistory(text);
    }

    isShowingAutocomplete(): boolean {
        return this.editor.isShowingAutocomplete();
    }
}
