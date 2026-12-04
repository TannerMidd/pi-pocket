/**
 * The card for calls waiting on a person: lists all pending approvals/asks (finding 23), distinguishes allow/answer
 * vs decline rights, marks who must act, masks secret fields (findings 3, 40, 41), revokes stale consent on ID
 * replacement (finding 4), scopes pending submission tokens (finding 42), and enforces non-empty ask answers.
 */
import {
    type Component,
    type Focusable,
    Input,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
} from "@earendil-works/pi-tui";
import type { AskField } from "../server/host.ts";
import {
    type ApprovalContext,
    type ApprovalRights,
    approvalRights,
    type ApprovalUser,
    type FieldInput,
    MaskedInput,
} from "./masked-input.ts";
import { sanitizeLine } from "./sanitize.ts";
import type { Approval } from "./state.ts";
import { type FieldAnswer, renderWaitingCard } from "./waiting-card-render.ts";

export { type ApprovalContext, type ApprovalRights, approvalRights, type ApprovalUser };

/**
 * Displays all pending calls waiting for a person, switching between them with `←`/`→` or `[`/`]`, honoring
 * per-user allow/decline rights, and guiding ask forms one field at a time with required-value validation.
 */
export class WaitingCard implements Component, Focusable {
    #focused = false;
    /**
     * Finding 4: when an external view update replaces the active approval ID while this card is already focused,
     * refuse consent until the person explicitly re-focuses or switches cards to review the new ID.
     */
    #requiresFreshReview = false;
    approval: Approval | undefined;
    onAnswer: (approval: Approval, allow: boolean, values?: Record<string, string>) => void =
        () => {};
    onLeave: () => void = () => {};
    onSelectChange?: () => void;
    #approvals: readonly Approval[] = [];
    #context: ApprovalContext = {};
    #selectedId: string | undefined;
    #field = 0;
    #cursor = 0;
    #answers: FieldAnswer[] = [];
    #typing: FieldInput | undefined;
    #pendingTokens = new Map<string, Set<symbol>>();
    #legacyPendingTokens = new Map<string, symbol>();
    #validationError: string | undefined;

    get focused(): boolean {
        return this.#focused;
    }

    set focused(value: boolean) {
        if (value && !this.#focused) {
            this.#requiresFreshReview = false;
        }

        this.#focused = value;
    }

    /** Scoped pending token for an in-flight answer submission (finding 42: older finishes cannot clear newer ones). */
    beginPending(approvalId: string): symbol {
        const token = Symbol(approvalId);
        let set = this.#pendingTokens.get(approvalId);

        if (set === undefined) {
            set = new Set();
            this.#pendingTokens.set(approvalId, set);
        }

        set.add(token);

        return token;
    }

    /** Release a specific pending token allocated by `beginPending`. */
    endPending(approvalId: string, token: symbol): void {
        const set = this.#pendingTokens.get(approvalId);

        if (set === undefined) {
            return;
        }

        set.delete(token);

        if (set.size === 0) {
            this.#pendingTokens.delete(approvalId);
        }
    }

    /** Mark whether an answer submission is currently in flight for `approvalId` (prevents double submit). */
    setPending(approvalId: string | undefined, active = true): void {
        if (approvalId === undefined) {
            this.#pendingTokens.clear();
            this.#legacyPendingTokens.clear();

            return;
        }

        if (active) {
            if (!this.#legacyPendingTokens.has(approvalId)) {
                this.#legacyPendingTokens.set(approvalId, this.beginPending(approvalId));
            }
        } else {
            const token = this.#legacyPendingTokens.get(approvalId);

            if (token !== undefined) {
                this.#legacyPendingTokens.delete(approvalId);
                this.endPending(approvalId, token);
            }
        }
    }

    get isPending(): boolean {
        return (
            this.approval !== undefined &&
            (this.#pendingTokens.get(this.approval.id)?.size ?? 0) > 0
        );
    }

    get approvals(): readonly Approval[] {
        return this.#approvals;
    }

    get isAskCard(): boolean {
        return this.approval?.form !== undefined;
    }

    get currentRights(): ApprovalRights {
        if (this.approval === undefined) {
            return { canAllow: false, canDecline: false };
        }

        return approvalRights(this.approval, this.#context);
    }

    /**
     * Drop all buffered form answers (including secret values) and rebuild an empty field 0 when an ask card
     * remains active so a subsequent attempt stays editable (findings 3 & 40).
     */
    resetForm(): void {
        this.#typing?.clear();
        this.#typing = undefined;
        this.#validationError = undefined;
        this.#field = 0;
        this.#cursor = 0;

        for (const answer of this.#answers) {
            answer.other = "";
            answer.picked.clear();
        }

        this.#answers = (this.approval?.form?.fields ?? []).map(() => ({
            picked: new Set(),
            other: "",
        }));

        if (this.approval !== undefined) {
            this.#startField();
        }
    }

    /** Drop any buffered form answers (including secret values) immediately. */
    clearSecrets(): void {
        this.resetForm();
    }

    /** Show a single approval (compatibility wrapper around `showAll`). */
    show(approval: Approval | undefined, context?: ApprovalContext): void {
        this.showAll(approval === undefined ? [] : [approval], context ?? this.#context);
    }

    /** Show all pending approvals in `approvals`, defaulting to the first actionable one (finding 23). */
    showAll(approvals: readonly Approval[], context: ApprovalContext = {}): void {
        const prevId = this.approval?.id;

        this.#approvals = approvals;
        this.#context = context;

        if (approvals.length === 0) {
            this.#selectedId = undefined;
            this.#requiresFreshReview = false;
            this.#activate(undefined);

            return;
        }

        let target =
            this.#selectedId === undefined
                ? undefined
                : approvals.find((each) => each.id === this.#selectedId);

        if (target === undefined) {
            target =
                approvals.find((each) => approvalRights(each, context).canAllow) ??
                approvals.find((each) => approvalRights(each, context).canDecline) ??
                approvals[0];
        }

        this.#selectedId = target?.id;
        this.#activate(target);

        // Finding 4: an external replacement of the focused approval must never inherit consent for the prior ID.
        if (this.#focused && prevId !== undefined && this.approval?.id !== prevId) {
            this.#requiresFreshReview = true;
        }
    }

    #activate(approval: Approval | undefined): void {
        if (approval?.id === this.approval?.id) {
            this.approval = approval;

            if (approval?.form !== undefined && this.#typing === undefined) {
                const field = this.#fields[this.#field];

                if (
                    field !== undefined &&
                    (field.choices ?? []).length === 0 &&
                    this.currentRights.canAllow
                ) {
                    this.#startField();
                }
            }

            return;
        }

        this.#typing?.clear();
        this.#typing = undefined;

        for (const answer of this.#answers) {
            answer.other = "";
            answer.picked.clear();
        }

        this.approval = approval;
        this.#field = 0;
        this.#cursor = 0;
        this.#answers = (approval?.form?.fields ?? []).map(() => ({
            picked: new Set(),
            other: "",
        }));
        this.#startField();
    }

    #cycleApproval(delta: number): void {
        if (this.#approvals.length <= 1) {
            return;
        }

        const currentIdx = this.#approvals.findIndex((each) => each.id === this.#selectedId);
        const start = currentIdx < 0 ? 0 : currentIdx;
        const next =
            this.#approvals[(start + delta + this.#approvals.length) % this.#approvals.length]!;

        this.#requiresFreshReview = false;
        this.#selectedId = next.id;
        this.#activate(next);
        this.onSelectChange?.();
    }

    get #fields(): AskField[] {
        return this.approval?.form?.fields ?? [];
    }

    /** A field with no answers to pick is typed (when the user is allowed to answer). */
    #startField(): void {
        const field = this.#fields[this.#field];

        this.#cursor = 0;
        this.#typing = undefined;
        this.#validationError = undefined;

        if (
            field !== undefined &&
            (field.choices ?? []).length === 0 &&
            this.currentRights.canAllow
        ) {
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
                    this.resetForm();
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
                this.resetForm();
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
        const field = this.#fields[this.#field];
        const answer = this.#answers[this.#field];

        if (answer === undefined || field === undefined) {
            return;
        }

        const isEmpty = field.secret === true ? value === "" : value.trim() === "";

        if (isEmpty) {
            this.#validationError = "Please enter an answer (cannot be empty).";

            return;
        }

        this.#validationError = undefined;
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

        if (approval === undefined || !this.currentRights.canAllow) {
            return;
        }

        const values: Record<string, string> = {};

        for (let at = 0; at < this.#fields.length; at++) {
            const field = this.#fields[at]!;
            const answer = this.#answers[at]!;
            const choices = field.choices ?? [];
            const val =
                answer.other !== ""
                    ? answer.other
                    : [...answer.picked]
                          .sort((a, b) => a - b)
                          .map((index) => choices[index]?.label ?? "")
                          .join("\n");

            if (val === "") {
                this.#field = at;
                this.#validationError = "Please enter an answer (cannot be empty).";

                return;
            }

            values[field.name] = val;
        }

        this.resetForm();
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

        if (this.#typing === undefined && this.#approvals.length > 1) {
            if (matchesKey(data, "left") || data === "[") {
                this.#cycleApproval(-1);

                return;
            }

            if (matchesKey(data, "right") || data === "]") {
                this.#cycleApproval(1);

                return;
            }
        }

        if (this.isPending) {
            if (!repeat && matchesKey(data, "escape")) {
                this.onLeave();
            }

            return;
        }

        // Finding 4: do not accept decisions on a replacement approval until the user explicitly reviews it.
        if (this.#requiresFreshReview) {
            if (!repeat && matchesKey(data, "escape")) {
                this.onLeave();
            }

            return;
        }

        const rights = this.currentRights;

        if (approval.form === undefined) {
            if (repeat) {
                return;
            }

            if ((data === "y" || data === "Y") && rights.canAllow) {
                this.onAnswer(approval, true);
            } else if ((data === "n" || data === "N") && rights.canDecline) {
                this.onAnswer(approval, false);
            } else if (matchesKey(data, "escape")) {
                this.onLeave();
            }

            return;
        }

        if (!repeat && matchesKey(data, "ctrl+d") && rights.canDecline) {
            this.resetForm();
            this.onAnswer(approval, false);

            return;
        }

        if (!rights.canAllow) {
            if (!repeat && (data === "n" || data === "N") && rights.canDecline) {
                this.onAnswer(approval, false);
            } else if (matchesKey(data, "escape")) {
                this.onLeave();
            }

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
        const count = choices.length + (field.other === true ? 1 : 0);
        const answer = this.#answers[this.#field]!;

        if (matchesKey(data, "escape")) {
            if (!repeat) {
                this.resetForm();
                this.onLeave();
            }
        } else if (!repeat && (data === "d" || data === "x") && rights.canDecline) {
            // Finding 27: printable decline on choice ask fields so phone users do not need Ctrl+D.
            this.resetForm();
            this.onAnswer(approval, false);
        } else if (matchesKey(data, "up") || data === "k") {
            this.#cursor = (this.#cursor + count - 1) % count;
        } else if (matchesKey(data, "down") || data === "j") {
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
        if (this.approval === undefined) {
            return [];
        }

        return renderWaitingCard({
            width,
            approval: this.approval,
            approvals: this.#approvals,
            context: this.#context,
            rights: this.currentRights,
            focused: this.focused,
            isPending: this.isPending,
            fields: this.#fields,
            fieldIndex: this.#field,
            cursor: this.#cursor,
            answers: this.#answers,
            typing: this.#typing,
            validationError: this.#validationError,
        });
    }
}
