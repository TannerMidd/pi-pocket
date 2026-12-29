/** Core checks a request against the live tool task. An extension can ask, never decide or change another card. */
import { ToolTask, type ToolTaskInput } from "@earendil-works/pi-durable";
import type { ToolApprovals } from "./api/approvals.ts";
import type { PocketApp } from "./app.ts";
import { HttpError } from "./errors.ts";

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
                "form" in request ||
                "requestedBy" in request ||
                "customization" in request
            ) {
                throw new Error(
                    "host.approvals.request: give only the current tool call and its review",
                );
            }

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
                },
                context,
                active === true ? undefined : active,
            );

            return {
                allow: answer.allow && app.steeringUser(conversationId, by) !== undefined,
                by: answer.by,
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
