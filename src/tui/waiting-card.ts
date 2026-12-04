/**
 * The card for a call that waits for a person: an approval (`y`/`n`), or an `ask` card (fields one at a time, with
 * single/multi-choice and optional free-text answer).
 */
import { type Component, type Focusable, Input, matchesKey } from "@earendil-works/pi-tui";
import { wrapIndented } from "./format.ts";
import type { AskField } from "../server/host.ts";
import type { Approval } from "./state.ts";
import { theme } from "./theme.ts";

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
                theme.bold(theme.warning(`Allow ${approval.tool}?`)) +
                    (approval.ownerOnly === true ? theme.muted(" (owner only)") : ""),
            );
            add(approval.subject);

            if (approval.reason !== "") {
                add(theme.muted(approval.reason));
            }

            add(
                this.focused
                    ? `${theme.success(theme.bold("y"))} ${theme.muted("allow")} · ${theme.danger(theme.bold("n"))} ${theme.muted("decline")} · ${theme.muted("Esc composer")}`
                    : theme.muted("Tab to answer"),
            );

            return ["", ...lines];
        }

        const form = approval.form;
        const field = this.#fields[this.#field];

        add(
            theme.bold(theme.magenta(form.title)) +
                theme.muted(
                    this.#fields.length > 1 ? `  ${this.#field + 1}/${this.#fields.length}` : "",
                ),
        );

        if (form.text !== undefined && this.#field === 0) {
            add(form.text);
        }

        if (field !== undefined) {
            add(
                `${field.header === undefined ? "" : `${theme.cyan(field.header)} · `}${theme.bold(field.label)}`,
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
                const text = `${here ? theme.bold(choice.label) : choice.label}${choice.description === undefined ? "" : theme.muted(` — ${choice.description}`)}`;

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
            this.focused
                ? theme.muted(
                      `${field?.multiple === true ? "Space mark · " : ""}Enter ${this.#field + 1 < this.#fields.length ? "next" : "send"} · Ctrl+D decline · Esc back`,
                  )
                : theme.muted("Tab to answer"),
        );

        return ["", ...lines];
    }
}
