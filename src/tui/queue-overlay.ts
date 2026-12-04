/**
 * Queue manager overlay (`Ctrl+Q` or `/queue`): lists queued (`inbox`) and held (`held`) messages inside the shared
 * viewport-windowed `ScrollableList` (finding 22), letting the person edit, withdraw/drop, toggle steer↔follow-up,
 * or send held messages where the server permits.
 */
import {
    type Component,
    type Focusable,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
} from "@earendil-works/pi-tui";
import { stripSenderPrefix } from "./composer.ts";
import { truncate } from "./format.ts";
import { ScrollableList } from "./list-view.ts";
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
    onSelectionVanished?: () => void;
    maxHeight?: () => number;
}

function queueEntryId(entry: QueueEntry): string {
    return entry.kind === "queued" ? `q:${entry.item.id}` : `h:${entry.item.key}`;
}

export class QueueOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #getEntries: () => QueueEntry[];
    readonly #actions: QueueActions;
    readonly #maxHeight: () => number;
    readonly #list = new ScrollableList<QueueEntry>();

    constructor(getEntries: () => QueueEntry[], actions: QueueActions) {
        this.#getEntries = getEntries;
        this.#actions = actions;
        this.#maxHeight = actions.maxHeight ?? (() => 14);
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) {
            return;
        }

        const repeat = isKeyRepeat(data);
        const entries = this.#getEntries();

        if (matchesKey(data, "escape") || data === "q") {
            if (!repeat) {
                this.#actions.onClose();
            }

            return;
        }

        if (this.#list.handleNavigation(data, entries, queueEntryId)) {
            this.#actions.onRender();

            return;
        }

        if (repeat) {
            return;
        }

        if (
            matchesKey(data, "enter") ||
            data === "e" ||
            data === "d" ||
            data === "x" ||
            matchesKey(data, "backspace") ||
            data === "m"
        ) {
            const resolved = this.#list.resolvePresented(entries, queueEntryId);

            if (resolved.status === "vanished") {
                this.#actions.onSelectionVanished?.();
                this.#actions.onRender();

                return;
            }

            if (resolved.status === "empty") {
                return;
            }

            const current = resolved.item;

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
            }
        } else if (data === "s" && entries.some((entry) => entry.kind === "held")) {
            this.#actions.onSendAllHeld();
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(20, width - 4);
        const entries = this.#getEntries();

        if (entries.length === 0) {
            return frameBox(
                "Queue",
                [theme.muted("No queued or held messages.")],
                width,
                "Esc close",
            );
        }

        const view = this.#list.render(entries, {
            getId: queueEntryId,
            maxLines: Math.max(3, this.#maxHeight()),
            renderItem: (entry, here) => {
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

                    return [truncate(`${prefix} ${tag} ${here ? theme.bold(text) : text}`, inner)];
                }

                const text = sanitizeLine(stripSenderPrefix(entry.item.text.replace(/\s+/g, " ")));

                return [
                    truncate(
                        `${prefix} ${theme.magenta("[held]")} ${here ? theme.bold(text) : text}`,
                        inner,
                    ),
                ];
            },
        });

        const hasHeld = entries.some((entry) => entry.kind === "held");
        const footer = [
            "e edit",
            "d withdraw",
            "m mode",
            ...(hasHeld ? ["s send held"] : []),
            "Esc close",
            ...(view.scrollInfo === "" ? [] : [view.scrollInfo]),
        ];

        return frameBox(`Queue (${entries.length})`, view.lines, width, footer);
    }
}
