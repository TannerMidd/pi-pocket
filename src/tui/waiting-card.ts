/**
 * The card for calls waiting on a person: lists all pending approvals/asks (finding 23), distinguishes allow/answer
 * vs decline rights (matching `src/server/app.ts:3657-3688` and `web/transcript-approvals.js`), marks who must act,
 * masks secret fields (finding 3), and enforces non-empty ask answers.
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
 * Determine whether `me` may allow/answer or decline `approval` (finding 23).
 * Mirrors `PocketApp.cannotAllow` (`src/server/app.ts:3657-3688`) and `web/transcript-approvals.js`.
 */
export function approvalRights(approval: Approval, context: ApprovalContext = {}): ApprovalRights {
    const me = context.me;

    if (me === undefined) {
        // Before `hello` arrives, preserve default controls so unit tests without context continue working.
        return { canAllow: true, canDecline: true };
    }

    if (me.role === "viewer") {
        return {
            canAllow: false,
            canDecline: false,
            notice: "Viewer: waiting for someone who can steer to answer.",
        };
    }

    const whoName = (id: string | undefined): string => {
        if (id === undefined) {
            return "the owner";
        }

        const found = context.users?.find((each) => each.id === id);

        return found !== undefined ? sanitizeLine(found.name) : "the person who asked";
    };

    if (approval.form !== undefined) {
        const ownerId = context.users?.find((each) => each.role === "owner")?.id;
        const targetId = approval.requestedBy ?? ownerId;
        const mine = targetId !== undefined ? targetId === me.id : me.role === "owner";

        if (!mine) {
            return {
                canAllow: false,
                canDecline: true,
                notice: `Waiting for ${whoName(approval.requestedBy)} to answer (you can decline).`,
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

/** What the person picked or typed for an ask's field. */
type FieldAnswer = { picked: Set<number>; other: string };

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
            // Prefer the first approval the current person can allow/answer, then any they can decline.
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
                    // Findings 3 & 40: cancel drops all secrets/answers and rebuilds an empty field 0 for reentry.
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
                // Finding 3: Esc cancels the form and clears any earlier secret fields before leaving.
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

        // Finding 23: match web/transcript-approvals.js (`typed[field.name] !== ""`) — reject empty answers.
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

        // Switch between multiple pending approvals when not typing into a text field.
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

        // If user cannot answer this ask card (e.g. another person's ask), allow decline with `n` or Esc to leave.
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
        // The answers, then "Type my own" where the field takes one.
        const count = choices.length + (field.other === true ? 1 : 0);
        const answer = this.#answers[this.#field]!;

        if (matchesKey(data, "escape")) {
            if (!repeat) {
                // Finding 3: Esc cancels the ask form and drops any secret entered in an earlier field.
                this.resetForm();
                this.onLeave();
            }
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
        const approval = this.approval;

        if (approval === undefined) {
            return [];
        }

        const rights = this.currentRights;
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

        // Finding 23: show every pending approval in a compact index bar when multiple requests wait.
        if (this.#approvals.length > 1) {
            const currentIdx = Math.max(
                0,
                this.#approvals.findIndex((each) => each.id === approval.id),
            );
            const summary = this.#approvals
                .map((each, idx) => {
                    const label = sanitizeLine(each.form?.title ?? each.tool);
                    const r = approvalRights(each, this.#context);
                    const tag =
                        !r.canAllow && !r.canDecline ? " (view)" : !r.canAllow ? " (deny)" : "";
                    const item = `${idx + 1}:${label}${tag}`;

                    return idx === currentIdx
                        ? theme.accent(theme.bold(`[${item}]`))
                        : theme.faint(item);
                })
                .join(" ");

            add(
                `${theme.warning(`${currentIdx + 1}/${this.#approvals.length} pending`)} ${theme.faint("(←/→ or [/] switch)")}`,
            );
            add(summary);
        }

        if (approval.form === undefined) {
            add(
                theme.bold(theme.warning(`Allow ${sanitizeLine(approval.tool)}?`)) +
                    (approval.ownerOnly === true ? theme.muted(" (owner only)") : ""),
            );
            add(sanitizeLine(approval.subject));

            if (approval.reason !== "") {
                add(theme.muted(sanitizeLine(approval.reason)));
            }

            if (rights.notice !== undefined) {
                add(theme.muted(rights.notice));
            }

            if (this.isPending) {
                add(theme.warning("Submitting decision…"));
            } else if (!this.focused) {
                add(theme.muted("Tab to review"));
            } else if (rights.canAllow && rights.canDecline) {
                add(
                    `${theme.success(theme.bold("y"))} ${theme.muted("allow")} · ${theme.danger(theme.bold("n"))} ${theme.muted("decline")} · ${theme.muted("Esc composer")}`,
                );
            } else if (rights.canDecline) {
                add(
                    `${theme.danger(theme.bold("n"))} ${theme.muted("decline")} · ${theme.muted("Esc composer")}`,
                );
            } else {
                add(theme.muted("Read-only · Esc composer"));
            }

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

        if (!rights.canAllow) {
            if (rights.notice !== undefined) {
                add(theme.muted(rights.notice));
            }

            add(
                this.isPending
                    ? theme.warning("Submitting…")
                    : !this.focused
                      ? theme.muted("Tab to review")
                      : rights.canDecline
                        ? `${theme.danger(theme.bold("n"))} ${theme.muted("decline")} · ${theme.muted("Esc composer")}`
                        : theme.muted("Read-only · Esc composer"),
            );

            return ["", ...lines];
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

            if (this.#validationError !== undefined) {
                add(theme.danger(this.#validationError));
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
