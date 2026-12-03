/**
 * The message composer and its queued-messages strip. Wraps `@earendil-works/pi-tui`'s `Editor` so later milestones
 * can add steering/follow-up modes, queue controls, slash/file autocomplete, and attachment chips cleanly.
 */
import { Editor, type TUI } from "@earendil-works/pi-tui";
import { Lines } from "./format.ts";
import type { Queued } from "./state.ts";
import { dim, selectTheme } from "./theme.ts";

export class Composer {
    readonly editor: Editor;
    readonly queue = new Lines();

    constructor(tui: TUI, onSubmit: (text: string) => void) {
        this.editor = new Editor(tui, { borderColor: dim, selectList: selectTheme });
        this.editor.onSubmit = onSubmit;
    }

    setQueue(inbox: readonly Queued[]): void {
        this.queue.lines = inbox
            .filter((item) => item.text !== undefined)
            .map((item) => dim(`  queued: ${item.text!.split("\n")[0]}`));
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
}
