/**
 * The card for a call that waits for a person: an approval (`y`/`n`), or an `ask` card (fields one at a time, with
 * single/multi-choice and optional free-text answer).
 */
import {
    type Component,
    type Focusable,
    Input,
    matchesKey,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { AskField } from "../server/host.ts";
import type { Approval } from "./state.ts";
import { bold, cyan, dim, magenta, yellow } from "./theme.ts";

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
    #typing: Input | undefined;

    /** Show `approval`; a new one starts its card afresh. */
    show(approval: Approval | undefined): void {
        if (approval?.id === this.approval?.id) {
            this.approval = approval;

            return;
        }

        this.approval = approval;
        this.#field = 0;
        this.#cursor = 0;
        this.#answers = (approval?.form?.fields ?? []).map(() => ({
            picked: new Set(),
            other: "",
        }));
        this.#typing = undefined;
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

    #newInput(field: AskField): Input {
        const input = new Input({
            prompt: "> ",
            ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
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

        return input;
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

        this.onAnswer(approval, true, values);
    }

    handleInput(data: string): void {
        const approval = this.approval;

        if (approval === undefined) {
            this.onLeave();

            return;
        }

        if (approval.form === undefined) {
            if (data === "y" || data === "Y") {
                this.onAnswer(approval, true);
            } else if (data === "n" || data === "N") {
                this.onAnswer(approval, false);
            } else if (matchesKey(data, "escape")) {
                this.onLeave();
            }

            return;
        }

        if (matchesKey(data, "ctrl+d")) {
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

        const bar = this.focused ? yellow("┃ ") : dim("┃ ");
        const lines: string[] = [];

        const add = (text: string) => {
            for (const line of wrapTextWithAnsi(text, Math.max(10, width - 2))) {
                lines.push(`${bar}${line}`);
            }
        };

        if (approval.form === undefined) {
            add(
                bold(yellow(`Pi asks to run ${approval.tool}`)) +
                    (approval.ownerOnly === true ? dim(" (the owner must allow it)") : ""),
            );
            add(approval.subject);

            if (approval.reason !== "") {
                add(dim(`Why it asks: ${approval.reason}`));
            }

            add(
                this.focused
                    ? `${bold("y")} allow · ${bold("n")} decline · ${bold("Esc")} back to the message box`
                    : dim("Tab: answer it"),
            );

            return ["", ...lines];
        }

        const form = approval.form;
        const field = this.#fields[this.#field];

        add(
            bold(magenta(form.title)) +
                dim(
                    this.#fields.length > 1 ? `  ${this.#field + 1} of ${this.#fields.length}` : "",
                ),
        );

        if (form.text !== undefined && this.#field === 0) {
            add(form.text);
        }

        if (field !== undefined) {
            add(
                `${field.header === undefined ? "" : `${cyan(field.header)} · `}${bold(field.label)}`,
            );
            const choices = field.choices ?? [];
            const answer = this.#answers[this.#field]!;

            choices.forEach((choice, at) => {
                const here = this.focused && this.#typing === undefined && at === this.#cursor;
                const box = answer.picked.has(at) ? "[x]" : "[ ]";
                const mark =
                    field.multiple === true ? `${here ? "›" : " "}${box}` : here ? "›" : " ";
                const line = `${here ? cyan(mark) : dim(mark)} ${here ? bold(choice.label) : choice.label}${choice.description === undefined ? "" : dim(` — ${choice.description}`)}`;

                add(line);
            });

            if (field.other === true) {
                const here =
                    this.focused && this.#typing === undefined && this.#cursor === choices.length;

                add(
                    `${here ? cyan("›") : " "} ${here ? bold("Type my own answer") : dim("Type my own answer")}`,
                );
            }

            if (this.#typing !== undefined) {
                for (const line of this.#typing.render(Math.max(10, width - 2))) {
                    lines.push(`${bar}${line}`);
                }
            }
        }

        add(
            this.focused
                ? dim(
                      `${field?.multiple === true ? "Space marks · " : ""}Enter ${this.#field + 1 < this.#fields.length ? "next" : "send"} · Ctrl+D decline · Esc back to the message box`,
                  )
                : dim("Tab: answer it"),
        );

        return ["", ...lines];
    }
}
