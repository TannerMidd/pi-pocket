/**
 * Pure renderer for `WaitingCard` (tool approvals and multi-field ask forms, including pending index bar).
 */
import type { AskField } from "../server/host.ts";
import { wrapIndented } from "./format.ts";
import {
    type ApprovalContext,
    type ApprovalRights,
    approvalRights,
    type FieldInput,
} from "./masked-input.ts";
import { sanitizeLine, sanitizeMultiline } from "./sanitize.ts";
import type { Approval } from "./state.ts";
import { theme } from "./theme.ts";

export interface FieldAnswer {
    picked: Set<number>;
    other: string;
}

export function renderWaitingCard(options: {
    width: number;
    approval: Approval;
    approvals: readonly Approval[];
    context: ApprovalContext;
    rights: ApprovalRights;
    focused: boolean;
    isPending: boolean;
    fields: readonly AskField[];
    fieldIndex: number;
    cursor: number;
    answers: readonly FieldAnswer[];
    typing: FieldInput | undefined;
    validationError: string | undefined;
}): readonly string[] {
    const {
        width,
        approval,
        approvals,
        context,
        rights,
        focused,
        isPending,
        fields,
        fieldIndex,
        cursor,
        answers,
        typing,
        validationError,
    } = options;
    const isAsk = approval.form !== undefined;
    const barColor = focused ? (isAsk ? theme.magenta : theme.warning) : theme.faint;
    const bar = barColor("┃ ");
    const lines: string[] = [];
    const inner = Math.max(10, width - 4);

    const add = (text: string, firstPrefix = "", contPrefix = "") => {
        for (const line of wrapIndented(text, firstPrefix, contPrefix, inner)) {
            lines.push(`  ${bar}${line}`);
        }
    };

    // Finding 23: show every pending approval in a compact index bar when multiple requests wait.
    if (approvals.length > 1) {
        const currentIdx = Math.max(
            0,
            approvals.findIndex((each) => each.id === approval.id),
        );
        const summary = approvals
            .map((each, idx) => {
                const label = sanitizeLine(each.form?.title ?? each.tool);
                const r = approvalRights(each, context);
                const tag = !r.canAllow && !r.canDecline ? " (view)" : !r.canAllow ? " (deny)" : "";
                const item = `${idx + 1}:${label}${tag}`;

                return idx === currentIdx
                    ? theme.accent(theme.bold(`[${item}]`))
                    : theme.faint(item);
            })
            .join(" ");

        add(
            `${theme.warning(`${currentIdx + 1}/${approvals.length} pending`)} ${theme.faint("(←/→ or [/] switch)")}`,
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

        if (isPending) {
            add(theme.warning("Submitting decision…"));
        } else if (!focused) {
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
    const field = fields[fieldIndex];

    add(
        theme.bold(theme.magenta(sanitizeLine(form.title))) +
            theme.muted(fields.length > 1 ? `  ${fieldIndex + 1}/${fields.length}` : ""),
    );

    if (form.text !== undefined && fieldIndex === 0) {
        for (const para of sanitizeMultiline(form.text).split("\n")) {
            add(para);
        }
    }

    if (!rights.canAllow) {
        if (rights.notice !== undefined) {
            add(theme.muted(rights.notice));
        }

        add(
            isPending
                ? theme.warning("Submitting…")
                : !focused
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
        const answer = answers[fieldIndex]!;

        choices.forEach((choice, at) => {
            const here = focused && typing === undefined && at === cursor;
            const box = answer.picked.has(at) ? "[x]" : "[ ]";
            const mark = field.multiple === true ? `${here ? "›" : " "}${box}` : here ? "›" : " ";
            const prefix = `${here ? theme.accent(mark) : theme.faint(mark)} `;
            const cont = " ".repeat(field.multiple === true ? 5 : 2);
            const cleanLabel = sanitizeLine(choice.label);
            const cleanDesc =
                choice.description === undefined ? undefined : sanitizeLine(choice.description);
            const text = `${here ? theme.bold(cleanLabel) : cleanLabel}${cleanDesc === undefined ? "" : theme.muted(` — ${cleanDesc}`)}`;

            add(text, prefix, cont);
        });

        if (field.other === true) {
            const here = focused && typing === undefined && cursor === choices.length;

            add(
                `${here ? theme.accent("›") : " "} ${here ? theme.bold("Type my own answer") : theme.muted("Type my own answer")}`,
            );
        }

        if (typing !== undefined) {
            for (const line of typing.render(Math.max(10, width - 4))) {
                lines.push(`  ${bar}${line}`);
            }
        }

        if (validationError !== undefined) {
            add(theme.danger(validationError));
        }
    }

    add(
        isPending
            ? theme.warning("Submitting answer…")
            : focused
              ? theme.muted(
                    `${field?.multiple === true ? "Space mark · " : ""}Enter ${fieldIndex + 1 < fields.length ? "next" : "send"} · Ctrl+D decline · Esc back`,
                )
              : theme.muted("Tab to review & answer"),
    );

    return ["", ...lines];
}
