/**
 * The message composer and its queued-messages strip. Wraps `@earendil-works/pi-tui`'s `Editor` with Tokyo Night
 * styling.
 */
import { Editor, type TUI } from "@earendil-works/pi-tui";
import { Lines } from "./format.ts";
import type { Queued } from "./state.ts";
import { theme } from "./theme.ts";

export class Composer {
    readonly editor: Editor;
    readonly queue = new Lines();

    constructor(tui: TUI, onSubmit: (text: string) => void) {
        this.editor = new Editor(tui, {
            borderColor: theme.faint,
            selectList: theme.select,
        });
        this.editor.onSubmit = onSubmit;
    }

    setQueue(inbox: readonly Queued[]): void {
        this.queue.lines = inbox
            .filter((item) => item.text !== undefined || item.label !== undefined)
            .map((item) => {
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

                return `  ${theme.faint("↳")} ${tag} ${theme.muted(text)}`;
            });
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
