/**
 * Approval rights calculation (`approvalRights`) and masked non-history secret input (`MaskedInput`) with
 * bracketed-paste support for `WaitingCard` (findings 3, 23, 41).
 */
import { type Component, decodeKittyPrintable, matchesKey } from "@earendil-works/pi-tui";
import { truncate } from "./format.ts";
import { sanitizeLine } from "./sanitize.ts";
import type { Approval } from "./state.ts";
import { theme } from "./theme.ts";

export interface ApprovalUser {
    id: string;
    name: string;
    role: string;
}

export interface ApprovalContext {
    me?: ApprovalUser | undefined;
    users?: readonly ApprovalUser[] | undefined;
    approvalRule?: string | undefined;
}

export interface ApprovalRights {
    canAllow: boolean;
    canDecline: boolean;
    /** Human-readable explanation when the current user cannot allow/answer (or cannot steer at all). */
    notice?: string;
}

/**
 * Determine whether `me` may allow/answer or decline `approval` (findings 23 & 54).
 * Mirrors `PocketApp.cannotAllow` (`src/server/app.ts:3657-3688`): never invents an owner fallback for an
 * unattributed ask or allows before identity/requester steering rights are known.
 */
export function approvalRights(approval: Approval, context: ApprovalContext = {}): ApprovalRights {
    const me = context.me;

    if (me === undefined || me.id === "") {
        return {
            canAllow: false,
            canDecline: false,
            notice: "Waiting for session identity before acting on approvals.",
        };
    }

    if (me.role === "viewer") {
        return {
            canAllow: false,
            canDecline: false,
            notice: "Viewer: waiting for someone who can steer to answer.",
        };
    }

    if (approval.requestedBy === undefined) {
        return {
            canAllow: false,
            canDecline: true,
            notice: "Nobody is known to have asked for this call (can only decline with n).",
        };
    }

    if (context.users !== undefined && context.users.length > 0) {
        const requester = context.users.find((each) => each.id === approval.requestedBy);

        if (requester === undefined || requester.role === "viewer") {
            return {
                canAllow: false,
                canDecline: true,
                notice: "The person who requested this call can no longer steer here (can only decline with n).",
            };
        }
    }

    const whoName = (id: string): string => {
        const found = context.users?.find((each) => each.id === id);

        return found !== undefined ? sanitizeLine(found.name) : "the person who asked";
    };

    if (approval.form !== undefined) {
        if (approval.requestedBy !== me.id) {
            return {
                canAllow: false,
                canDecline: true,
                notice: `Waiting for ${whoName(approval.requestedBy)} to answer (you can decline with n).`,
            };
        }

        return { canAllow: true, canDecline: true };
    }

    if (approval.ownerOnly === true && me.role !== "owner") {
        return {
            canAllow: false,
            canDecline: true,
            notice: "Only the owner can allow this call (you can decline with n).",
        };
    }

    if (
        context.approvalRule === "others" &&
        me.role !== "owner" &&
        approval.requestedBy === me.id
    ) {
        return {
            canAllow: false,
            canDecline: true,
            notice: "Someone else must allow your call (you can decline with n).",
        };
    }

    return { canAllow: true, canDecline: true };
}

export interface FieldInput extends Component {
    focused: boolean;
    handleInput(data: string): void;
    clear(): void;
}

/**
 * Masked, non-history single-line input for `AskField.secret` fields (findings 3 & 41): never renders, logs, or
 * exposes the raw secret string to any renderer, kill-ring, or history, handles bracketed paste across chunks,
 * and clears immediately on submit or cancel.
 */
export class MaskedInput implements FieldInput {
    focused = false;
    onSubmit?: (value: string) => void;
    onEscape?: () => void;
    readonly #placeholder: string;
    #value = "";
    #cursor = 0;
    #inPaste = false;
    #pasteBuf = "";

    constructor(placeholder?: string) {
        this.#placeholder = placeholder === undefined ? "" : sanitizeLine(placeholder);
    }

    clear(): void {
        this.#value = "";
        this.#cursor = 0;
        this.#inPaste = false;
        this.#pasteBuf = "";
    }

    handleInput(data: string): void {
        // Finding 41: parse bracketed paste (\x1b[200~ ... \x1b[201~) across single or split chunks as one
        // single-line masked input operation instead of discarding ESC-prefixed chunks.
        if (this.#inPaste || data.includes("\x1b[200~")) {
            let rest = data;

            if (!this.#inPaste) {
                const start = rest.indexOf("\x1b[200~");

                rest = rest.slice(start + "\x1b[200~".length);
                this.#inPaste = true;
                this.#pasteBuf = "";
            }

            const end = rest.indexOf("\x1b[201~");

            if (end >= 0) {
                this.#pasteBuf += rest.slice(0, end);
                const pasted = sanitizeLine(this.#pasteBuf.replace(/[\r\n]+/g, ""));

                this.#inPaste = false;
                this.#pasteBuf = "";

                if (pasted !== "") {
                    this.#value =
                        this.#value.slice(0, this.#cursor) +
                        pasted +
                        this.#value.slice(this.#cursor);
                    this.#cursor += pasted.length;
                }
            } else {
                this.#pasteBuf += rest;
            }

            return;
        }

        if (matchesKey(data, "enter")) {
            const secret = this.#value;

            if (secret === "") {
                this.onSubmit?.("");

                return;
            }

            this.clear();
            this.onSubmit?.(secret);

            return;
        }

        if (matchesKey(data, "escape")) {
            this.clear();
            this.onEscape?.();

            return;
        }

        if (matchesKey(data, "backspace")) {
            if (this.#cursor > 0) {
                this.#value =
                    this.#value.slice(0, this.#cursor - 1) + this.#value.slice(this.#cursor);
                this.#cursor--;
            }

            return;
        }

        if (matchesKey(data, "delete")) {
            if (this.#cursor < this.#value.length) {
                this.#value =
                    this.#value.slice(0, this.#cursor) + this.#value.slice(this.#cursor + 1);
            }

            return;
        }

        if (matchesKey(data, "left")) {
            this.#cursor = Math.max(0, this.#cursor - 1);

            return;
        }

        if (matchesKey(data, "right")) {
            this.#cursor = Math.min(this.#value.length, this.#cursor + 1);

            return;
        }

        if (matchesKey(data, "home") || matchesKey(data, "ctrl+a")) {
            this.#cursor = 0;

            return;
        }

        if (matchesKey(data, "end") || matchesKey(data, "ctrl+e")) {
            this.#cursor = this.#value.length;

            return;
        }

        if (matchesKey(data, "ctrl+u")) {
            this.clear();

            return;
        }

        const kittyChar = decodeKittyPrintable(data);
        const inserted =
            kittyChar !== undefined ? kittyChar : data.startsWith("\x1b") ? "" : sanitizeLine(data);

        if (inserted !== "") {
            this.#value =
                this.#value.slice(0, this.#cursor) + inserted + this.#value.slice(this.#cursor);
            this.#cursor += inserted.length;
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(8, width - 2);

        if (this.#value.length === 0) {
            const hint = this.#placeholder === "" ? "(secret)" : this.#placeholder;
            const cursor = this.focused ? theme.inverse(" ") : "";

            return [truncate(`> ${cursor}${theme.faint(hint)}`, width)];
        }

        const masked = "•".repeat(this.#value.length);
        const shown =
            masked.length > inner - 1 ? masked.slice(masked.length - (inner - 1)) : masked;
        const cursor = this.focused ? theme.inverse(" ") : "";

        return [truncate(`> ${shown}${cursor}`, width)];
    }
}
