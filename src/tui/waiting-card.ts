/**
 * The card for a call that waits for a person: an approval (`y`/`n`), or an `ask` card (fields one at a time, with
 * single/multi-choice and optional free-text answer).
 */
import {
    type Component,
    decodeKittyPrintable,
    type Focusable,
    Input,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
} from "@earendil-works/pi-tui";
import type { AskField } from "../server/host.ts";
import { truncate, wrapIndented } from "./format.ts";
import { sanitizeLine, sanitizeMultiline } from "./sanitize.ts";
import type { Approval } from "./state.ts";
import { theme } from "./theme.ts";

interface FieldInput extends Component {
    focused: boolean;
    handleInput(data: string): void;
    clear(): void;
}

/**
 * Masked, non-history single-line input for `AskField.secret` fields (finding 3): never renders, logs, or exposes
 * the raw secret string to any renderer, kill-ring, or history, and clears it immediately on submit or cancel.
 */
class MaskedInput implements FieldInput {
    focused = false;
    onSubmit?: (value: string) => void;
    onEscape?: () => void;
    readonly #placeholder: string;
    #value = "";
    #cursor = 0;

    constructor(placeholder?: string) {
        this.#placeholder = placeholder === undefined ? "" : sanitizeLine(placeholder);
    }

    clear(): void {
        this.#value = "";
        this.#cursor = 0;
    }

    handleInput(data: string): void {
        if (matchesKey(data, "enter")) {
            const secret = this.#value;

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

/** What the person picked or typed for an ask's field. */
type FieldAnswer = { picked: Set<number>; other: string };

/**
 * The first call that waits for a person: an approval (y allows, n declines), or an ask's card, a field at a time
 * (arrows pick, Space marks one more where several can be, Enter goes on, Ctrl+D declines).
 */
export class WaitingCard implements Component, Focusable {
    focused = false;
    approval: Approval | undefined;
    onAnswer: (approval: Approval, allow: boolean, values?: Record<string, string>) => void =
        () => {};
    onLeave: () => void = () => {};
    #field = 0;
    #cursor = 0;
    #answers: FieldAnswer[] = [];
    #typing: FieldInput | undefined;
    #pendingId: string | undefined;

    /** Mark whether an answer submission is currently in flight for `approvalId` (prevents double submit). */
    setPending(approvalId: string | undefined): void {
        this.#pendingId = approvalId;
    }

    get isPending(): boolean {
        return this.approval !== undefined && this.#pendingId === this.approval.id;
    }

    /** Drop any buffered form answers (including secret values) immediately. */
    clearSecrets(): void {
        this.#typing?.clear();
        this.#typing = undefined;

        for (const answer of this.#answers) {
            answer.other = "";
            answer.picked.clear();
        }
    }

    /** Show `approval`; a new one starts its card afresh. */
    show(approval: Approval | undefined): void {
        if (approval?.id === this.approval?.id) {
            this.approval = approval;

            return;
        }

        this.clearSecrets();
        this.approval = approval;
        this.#field = 0;
        this.#cursor = 0;
        this.#answers = (approval?.form?.fields ?? []).map(() => ({
            picked: new Set(),
            other: "",
        }));
        this.#startField();
    }

    get #fields(): AskField[] {
        return this.approval?.form?.fields ?? [];
    }

    /** A field with no answers to pick is typed. */
    #startField(): void {
        const field = this.#fields[this.#field];

        this.#cursor = 0;
        this.#typing = undefined;

        if (field !== undefined && (field.choices ?? []).length === 0) {
            this.#typing = this.#newInput(field);
        }
    }

    #newInput(field: AskField): FieldInput {
        const placeholder =
            field.placeholder === undefined ? undefined : sanitizeLine(field.placeholder);

        if (field.secret === true) {
            const masked = new MaskedInput(placeholder);

            masked.focused = true;
            masked.onSubmit = (value) => this.#typed(value);

            masked.onEscape = () => {
                const choices = field.choices ?? [];

                if (choices.length > 0) {
                    this.#typing = undefined;
                } else {
                    this.clearSecrets();
                    this.onLeave();
                }
            };

            return masked;
        }

        const input = new Input({
            prompt: "> ",
            ...(placeholder === undefined ? {} : { placeholder }),
        });

        input.focused = true;
        input.onSubmit = (value) => this.#typed(value);

        input.onEscape = () => {
            const choices = field.choices ?? [];

            if (choices.length > 0) {
                this.#typing = undefined;
            } else {
                this.onLeave();
            }
        };

        return {
            get focused() {
                return input.focused;
            },
            set focused(v: boolean) {
                input.focused = v;
            },
            handleInput: (data: string) => input.handleInput(data),
            render: (w: number) => input.render(w),
            invalidate: () => input.invalidate(),
            clear: () => input.setValue(""),
        };
    }

    #typed(value: string): void {
        const answer = this.#answers[this.#field];

        if (answer === undefined) {
            return;
        }

        answer.other = value;
        answer.picked.clear();
        this.#next();
    }

    #next(): void {
        if (this.#field + 1 < this.#fields.length) {
            this.#field++;
            this.#startField();

            return;
        }

        const approval = this.approval;

        if (approval === undefined) {
            return;
        }

        const values: Record<string, string> = {};

        this.#fields.forEach((field, at) => {
            const answer = this.#answers[at]!;
            const choices = field.choices ?? [];

            values[field.name] =
                answer.other !== ""
                    ? answer.other
                    : [...answer.picked]
                          .sort((a, b) => a - b)
                          .map((index) => choices[index]?.label ?? "")
                          .join("\n");
        });

        this.#pendingId = approval.id;
        this.clearSecrets();
        this.onAnswer(approval, true, values);
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) {
            return;
        }

        const repeat = isKeyRepeat(data);
        const approval = this.approval;

        if (approval === undefined) {
            this.onLeave();

            return;
        }

        if (this.isPending) {
            if (!repeat && matchesKey(data, "escape")) {
                this.onLeave();
            }

            return;
        }

        if (approval.form === undefined) {
            if (repeat) {
                return;
            }

            if (data === "y" || data === "Y") {
                this.#pendingId = approval.id;
                this.onAnswer(approval, true);
            } else if (data === "n" || data === "N") {
                this.#pendingId = approval.id;
                this.onAnswer(approval, false);
            } else if (matchesKey(data, "escape")) {
                this.onLeave();
            }

            return;
        }

        if (!repeat && matchesKey(data, "ctrl+d")) {
            this.#pendingId = approval.id;
            this.clearSecrets();
            this.onAnswer(approval, false);

            return;
        }

        if (this.#typing !== undefined) {
            this.#typing.handleInput(data);

            return;
        }

        const field = this.#fields[this.#field];

        if (field === undefined) {
            this.#next();

            return;
        }

        const choices = field.choices ?? [];
        // The answers, then "Type my own" where the field takes one.
        const count = choices.length + (field.other === true ? 1 : 0);
        const answer = this.#answers[this.#field]!;

        if (matchesKey(data, "escape")) {
            this.onLeave();
        } else if (matchesKey(data, "up")) {
            this.#cursor = (this.#cursor + count - 1) % count;
        } else if (matchesKey(data, "down")) {
            this.#cursor = (this.#cursor + 1) % count;
        } else if (data === " " && field.multiple === true && this.#cursor < choices.length) {
            if (answer.picked.has(this.#cursor)) {
                answer.picked.delete(this.#cursor);
            } else {
                answer.picked.add(this.#cursor);
            }
        } else if (matchesKey(data, "enter")) {
            if (this.#cursor >= choices.length) {
                this.#typing = this.#newInput(field);

                return;
            }

            if (field.multiple !== true || answer.picked.size === 0) {
                answer.picked.add(this.#cursor);
            }

            answer.other = "";
            this.#next();
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const approval = this.approval;

        if (approval === undefined) {
            return [];
        }

        const isAsk = approval.form !== undefined;
        const barColor = this.focused ? (isAsk ? theme.magenta : theme.warning) : theme.faint;
        const bar = barColor("┃ ");
        const lines: string[] = [];

        const inner = Math.max(10, width - 4);

        const add = (text: string, firstPrefix = "", contPrefix = "") => {
            for (const line of wrapIndented(text, firstPrefix, contPrefix, inner)) {
                lines.push(`  ${bar}${line}`);
            }
        };

        if (approval.form === undefined) {
            add(
                theme.bold(theme.warning(`Allow ${sanitizeLine(approval.tool)}?`)) +
                    (approval.ownerOnly === true ? theme.muted(" (owner only)") : ""),
            );
            add(sanitizeLine(approval.subject));

            if (approval.reason !== "") {
                add(theme.muted(sanitizeLine(approval.reason)));
            }

            add(
                this.isPending
                    ? theme.warning("Submitting decision…")
                    : this.focused
                      ? `${theme.success(theme.bold("y"))} ${theme.muted("allow")} · ${theme.danger(theme.bold("n"))} ${theme.muted("decline")} · ${theme.muted("Esc composer")}`
                      : theme.muted("Tab to review & answer"),
            );

            return ["", ...lines];
        }

        const form = approval.form;
        const field = this.#fields[this.#field];

        add(
            theme.bold(theme.magenta(sanitizeLine(form.title))) +
                theme.muted(
                    this.#fields.length > 1 ? `  ${this.#field + 1}/${this.#fields.length}` : "",
                ),
        );

        if (form.text !== undefined && this.#field === 0) {
            for (const para of sanitizeMultiline(form.text).split("\n")) {
                add(para);
            }
        }

        if (field !== undefined) {
            const secretBadge = field.secret === true ? theme.muted(" (hidden)") : "";

            add(
                `${field.header === undefined ? "" : `${theme.cyan(sanitizeLine(field.header))} · `}${theme.bold(sanitizeLine(field.label))}${secretBadge}`,
            );
            const choices = field.choices ?? [];
            const answer = this.#answers[this.#field]!;

            choices.forEach((choice, at) => {
                const here = this.focused && this.#typing === undefined && at === this.#cursor;
                const box = answer.picked.has(at) ? "[x]" : "[ ]";
                const mark =
                    field.multiple === true ? `${here ? "›" : " "}${box}` : here ? "›" : " ";
                const prefix = `${here ? theme.accent(mark) : theme.faint(mark)} `;
                const cont = " ".repeat(field.multiple === true ? 5 : 2);
                const cleanLabel = sanitizeLine(choice.label);
                const cleanDesc =
                    choice.description === undefined ? undefined : sanitizeLine(choice.description);
                const text = `${here ? theme.bold(cleanLabel) : cleanLabel}${cleanDesc === undefined ? "" : theme.muted(` — ${cleanDesc}`)}`;

                add(text, prefix, cont);
            });

            if (field.other === true) {
                const here =
                    this.focused && this.#typing === undefined && this.#cursor === choices.length;

                add(
                    `${here ? theme.accent("›") : " "} ${here ? theme.bold("Type my own answer") : theme.muted("Type my own answer")}`,
                );
            }

            if (this.#typing !== undefined) {
                for (const line of this.#typing.render(Math.max(10, width - 4))) {
                    lines.push(`  ${bar}${line}`);
                }
            }
        }

        add(
            this.isPending
                ? theme.warning("Submitting answer…")
                : this.focused
                  ? theme.muted(
                        `${field?.multiple === true ? "Space mark · " : ""}Enter ${this.#field + 1 < this.#fields.length ? "next" : "send"} · Ctrl+D decline · Esc back`,
                    )
                  : theme.muted("Tab to review & answer"),
        );

        return ["", ...lines];
    }
}
