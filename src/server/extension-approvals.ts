/** Core checks a request against the live tool task. An extension can ask, never decide or change another card. */
import { ToolTask, type ToolTaskInput } from "@earendil-works/pi-durable";
import type { ApprovalChoice, ToolApprovals } from "./api/approvals.ts";
import type { PocketApp } from "./app.ts";
import { HttpError } from "./errors.ts";

// Copy only bounded, single-line labels and values. A module cannot add fields or edit a pending decision.
function reviewChoice({ label, variantLabel, options }: ApprovalChoice) {
    const invalid = () =>
        new Error("Give a short list of distinct options for the owner to review.");

    const line = (value: string, empty = false) => {
        if (
            typeof value !== "string" ||
            value.length > 200 ||
            (!empty && !value.trim()) ||
            /[\p{Cc}\p{Cf}]/u.test(value)
        ) {
            throw invalid();
        }

        return value;
    };

    if (!Array.isArray(options) || options.length < 1 || options.length > 256) {
        throw invalid();
    }

    const seen = new Set<string>();
    const checked = Array.from(
        options,
        ({ value, label, variants }: ApprovalChoice["options"][number]) => {
            if (seen.has(value) || !Array.isArray(variants) || variants.length > 16) {
                throw invalid();
            }

            seen.add(value);

            return {
                value: line(value, true),
                label: line(label),
                variants: Array.from(variants, (entry) => line(entry)),
            };
        },
    );

    return {
        id: crypto.randomUUID(),
        label: line(label),
        variantLabel: line(variantLabel),
        options: checked,
    };
}

/** Only this presentation of this card can approve one of its options. A plain Allow is not enough. */
export function approvedChoice(choice: ApprovalChoice & { id: string }, values: unknown) {
    if (
        typeof values !== "object" ||
        values === null ||
        !("choiceId" in values) ||
        values.choiceId !== choice.id
    ) {
        throw new HttpError(
            409,
            "Open the current approval card in Pi Pocket to choose an option.",
        );
    }

    const { value, variant } = values as { value?: unknown; variant?: unknown };
    const option = choice.options.find((each) => each.value === value);

    if (
        !option ||
        typeof variant !== "string" ||
        (option.variants.length === 0 ? variant !== "" : !option.variants.includes(variant))
    ) {
        throw new HttpError(400, "Choose an option shown on the approval card.");
    }

    return { value: option.value, variant };
}

export function toolApprovalsFor(app: PocketApp): ToolApprovals {
    return Object.freeze<ToolApprovals>({
        async request(request, context) {
            const {
                id,
                conversationId,
                taskId,
                callId,
                tool,
                subject,
                reason,
                createdAt,
                score,
                ownerOnly,
                choice,
            } = request;

            if (
                typeof callId !== "string" ||
                !callId ||
                id !== `${taskId}:${callId}` ||
                !Number.isSafeInteger(conversationId) ||
                !Number.isSafeInteger(taskId) ||
                typeof tool !== "string" ||
                !tool ||
                typeof reason !== "string" ||
                typeof subject !== "string" ||
                !Number.isFinite(createdAt) ||
                (score !== undefined && !Number.isFinite(score)) ||
                (ownerOnly !== undefined && typeof ownerOnly !== "boolean") ||
                (choice !== undefined && ownerOnly !== true) ||
                "form" in request ||
                "requestedBy" in request ||
                "customization" in request
            ) {
                throw new Error(
                    "host.approvals.request: give only the current tool call and its review",
                );
            }

            const checked = choice === undefined ? undefined : reviewChoice(choice);
            const by = app.attribution.requesterOf(conversationId);
            const active = await app.harness.commit(async (tx) => {
                const task = await tx.task(taskId);

                if (
                    task?.conversationId !== conversationId ||
                    task.kind !== ToolTask.definition.name ||
                    task.state.status === "terminal"
                ) {
                    return false;
                }

                const input = task.input as ToolTaskInput;
                const root = input.kind === "model" ? input.callId : input.call.id;

                // Manual calls share the enclosing task. A Durable child has its own task and a persisted parent.
                // Only core supplies this parent to the card limits, never the caller or a field on its request.
                if (callId !== root && !callId.startsWith(`${root}/`)) {
                    return false;
                }

                return input.kind === "nested"
                    ? { conversationId, taskId: input.parent, callId: input.parentCallId }
                    : true;
            }, context);

            context.abortSignal?.throwIfAborted();

            if (
                !active ||
                by === undefined ||
                by !== app.attribution.requesterOf(conversationId) ||
                !app.steeringUser(conversationId, by) ||
                app.approvals.all().some((each) => each.id === id)
            ) {
                throw new HttpError(403, "This call cannot request a decision.");
            }

            // Make a fresh card from checked primitives. The core pins the requester, verifies the answer and enforces limits.
            const answer = await app.approvals.request(
                {
                    id,
                    taskId,
                    callId,
                    conversationId,
                    tool,
                    subject,
                    reason,
                    createdAt,
                    ...(ownerOnly || callId.endsWith("/linked-owner-command")
                        ? { ownerOnly: true }
                        : {}),
                    ...(score === undefined ? {} : { score }),
                    ...(checked === undefined ? {} : { choice: checked }),
                },
                context,
                active === true ? undefined : active,
            );

            const allow = answer.allow && app.steeringUser(conversationId, by) !== undefined;

            return {
                allow,
                by: answer.by,
                ...(allow && checked && answer.choice ? { choice: answer.choice } : {}),
            };
        },
        limit: (api, max, reason) => app.approvals.limit(api, max, reason),
        waits(parent, child) {
            if (
                !Number.isSafeInteger(parent) ||
                !Number.isSafeInteger(child) ||
                app.parentOf(child) !== parent
            ) {
                return [];
            }

            return app.approvals
                .forConversation(child)
                .map(({ taskId, callId, tool, ownerOnly }) => ({
                    taskId,
                    ...(callId === undefined ? {} : { callId }),
                    ...(ownerOnly ? { ownerOnly: true, tool: "tool" } : { tool }),
                }));
        },
    });
}
