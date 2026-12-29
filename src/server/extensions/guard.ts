/**
 * Lancet Guard for Pi Pocket's tools. Before a bash, write, or edit call, the guard from the user's Pi install judges
 * it. Before any call, core's rule blocks one that would read a file Pi Pocket keeps secrets in (`secrets.ts`).
 * Blocks become error results for the model. "Ask" verdicts wait for anyone in the conversation to approve or deny the
 * call in the app. The answer is stored in the call's memo, so a restart after the answer never asks twice.
 */
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import type { Host, Web } from "pi-pocket";
import type { ApprovalAnswer } from "pi-pocket/api/approvals";

function oneLine(text: string, max = 200): string {
    const flat = text.trim().replace(/[\r\n]+/g, " ");

    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export default function createGuard(host: Host, web?: Web) {
    // A server that has not restarted since its update has the guard itself here: the version that runs stays.
    if ("installDir" in host.guard) {
        throw new Error("Lancet Guard's module needs a newer running server.");
    }

    // Core then checks the commands of people and goals too, whichever module is the guard.
    web?.provide(Object.freeze({}), { capability: "guard" });

    return defineExtension({
        name: "pocket-guard",
        hooks: [
            hook(ToolTask, {
                beforeTool: async (call, api, context) => {
                    const requester = host.requesterOf?.(api.conversationId);
                    const decision = await host.guard.judge(
                        {
                            name: call.name,
                            arguments: call.arguments as Record<string, unknown>,
                        },
                        { conversationId: api.conversationId },
                    );

                    if (decision === undefined) {
                        return undefined;
                    }

                    const { subject } = decision;
                    const scored =
                        typeof decision.score === "number"
                            ? ` (score ${decision.score.toFixed(2)})`
                            : "";

                    if (decision.action === "allow") {
                        return undefined;
                    }

                    if (decision.action === "block") {
                        return {
                            block: `Lancet Guard blocked this ${call.name} call: ${decision.reason}${scored}. Call: ${oneLine(subject)}`,
                        };
                    }

                    let answer = await api.memo<ApprovalAnswer>("pocket.approval", context);
                    const previous = await api.memo<number>("pocket.approval.created-at", context);
                    const saved = await api.memo<string>("pocket.approval.requester", context);
                    const by =
                        saved ??
                        (answer === undefined && previous === undefined && requester !== undefined
                            ? await api.memo("pocket.approval.requester", requester, context)
                            : undefined);
                    const refused = {
                        block: "This approval needs its original requester to be able to steer here.",
                    };

                    if (!host.canSteer?.(api.conversationId, by)) {
                        return refused;
                    }

                    if (answer === undefined) {
                        // Keep the original time when the pending hook runs again after a restart.
                        const createdAt =
                            previous ??
                            (await api.memo<number>(
                                "pocket.approval.created-at",
                                Date.now(),
                                context,
                            ));

                        if (host.requesterOf(api.conversationId) !== by) {
                            return refused;
                        }

                        const asked = await host.approvals.request(
                            {
                                // The call, not just its task: a codemode script makes several calls in one task, maybe at once.
                                id: `${api.taskId}:${call.id}`,
                                conversationId: api.conversationId,
                                taskId: api.taskId,
                                callId: call.id,
                                tool: call.name,
                                ...(call.name === "bash" &&
                                call.id.endsWith("/linked-owner-command")
                                    ? { ownerOnly: true }
                                    : {}),
                                subject,
                                reason: `${decision.reason}${scored}`,
                                ...(decision.score === undefined ? {} : { score: decision.score }),
                                createdAt,
                            },
                            context,
                        );

                        answer = await api.memo<ApprovalAnswer>("pocket.approval", asked, context);
                    }

                    if (!host.canSteer?.(api.conversationId, by)) {
                        return refused;
                    }

                    return answer.allow
                        ? undefined
                        : {
                              block: `${answer.by} denied this ${call.name} call after Lancet Guard asked (${decision.reason}). Call: ${oneLine(subject)}`,
                          };
                },
            }),
        ],
    });
}
