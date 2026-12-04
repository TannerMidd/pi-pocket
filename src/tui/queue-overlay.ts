/**
 * Queue manager overlay (`Ctrl+Q` or `/queue`): lists queued (`inbox`) and held (`held`) messages, letting the person
 * edit, withdraw/drop, toggle steer↔follow-up, or send held messages where the server permits.
 */
import { type Component, type Focusable, matchesKey } from "@earendil-works/pi-tui";
import { stripSenderPrefix } from "./composer.ts";
import { truncate } from "./format.ts";
import { frameBox } from "./overlays.ts";
import { sanitizeLine } from "./sanitize.ts";
import type { HeldMessage, Queued } from "./state.ts";
import { theme } from "./theme.ts";

export type QueueEntry = { kind: "queued"; item: Queued } | { kind: "held"; item: HeldMessage };

export interface QueueActions {
    onEditQueued: (item: Queued) => void;
    onWithdrawQueued: (item: Queued) => void;
    onMoveQueued: (item: Queued, nextMode: "steer" | "followUp") => void;
    onEditHeld: (item: HeldMessage) => void;
    onDropHeld: (item: HeldMessage) => void;
    onSendAllHeld: () => void;
    onClose: () => void;
    onRender: () => void;
}

export class QueueOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #getEntries: () => QueueEntry[];
    readonly #actions: QueueActions;
    #cursor = 0;

    constructor(getEntries: () => QueueEntry[], actions: QueueActions) {
        this.#getEntries = getEntries;
        this.#actions = actions;
    }

    handleInput(data: string): void {
        const entries = this.#getEntries();

        if (matchesKey(data, "escape") || data === "q") {
            this.#actions.onClose();

            return;
        }

        if (matchesKey(data, "up") || data === "k") {
            this.#cursor = Math.max(0, this.#cursor - 1);
            this.#actions.onRender();

            return;
        }

        if (matchesKey(data, "down") || data === "j") {
            this.#cursor = Math.min(Math.max(0, entries.length - 1), this.#cursor + 1);
            this.#actions.onRender();

            return;
        }

        const current = entries[Math.min(this.#cursor, Math.max(0, entries.length - 1))];

        if (current === undefined) {
            return;
        }

        if (matchesKey(data, "enter") || data === "e") {
            if (current.kind === "queued") {
                this.#actions.onEditQueued(current.item);
            } else {
                this.#actions.onEditHeld(current.item);
            }
        } else if (data === "d" || data === "x" || matchesKey(data, "backspace")) {
            if (current.kind === "queued") {
                this.#actions.onWithdrawQueued(current.item);
            } else {
                this.#actions.onDropHeld(current.item);
            }
        } else if (data === "m" && current.kind === "queued") {
            const nextMode = current.item.mode === "steer" ? "followUp" : "steer";

            this.#actions.onMoveQueued(current.item, nextMode);
        } else if (data === "s" && entries.some((entry) => entry.kind === "held")) {
            this.#actions.onSendAllHeld();
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(20, width - 4);
        const entries = this.#getEntries();

        this.#cursor = Math.min(this.#cursor, Math.max(0, entries.length - 1));

        if (entries.length === 0) {
            return frameBox(
                "Queue",
                [theme.muted("No queued or held messages.")],
                width,
                "Esc close",
            );
        }

        const body: string[] = [];

        entries.forEach((entry, idx) => {
            const here = idx === this.#cursor;
            const prefix = here ? theme.accent("›") : " ";

            if (entry.kind === "queued") {
                const mode = sanitizeLine(entry.item.mode ?? "queued");
                const tag =
                    mode === "steer"
                        ? theme.warning("[steer]")
                        : mode === "followUp"
                          ? theme.accent("[queue]")
                          : theme.muted(`[${mode}]`);
                const text = sanitizeLine(
                    stripSenderPrefix(
                        (entry.item.label ?? entry.item.text ?? "").replace(/\s+/g, " "),
                    ),
                );

                body.push(truncate(`${prefix} ${tag} ${here ? theme.bold(text) : text}`, inner));
            } else {
                const text = sanitizeLine(stripSenderPrefix(entry.item.text.replace(/\s+/g, " ")));

                body.push(
                    truncate(
                        `${prefix} ${theme.magenta("[held]")} ${here ? theme.bold(text) : text}`,
                        inner,
                    ),
                );
            }
        });

        const hasHeld = entries.some((entry) => entry.kind === "held");
        const footer = [
            "e edit",
            "d withdraw",
            "m mode",
            ...(hasHeld ? ["s send held"] : []),
            "Esc close",
        ];

        return frameBox(`Queue (${entries.length})`, body, width, footer);
    }
}
