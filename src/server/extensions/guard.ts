/**
 * Lancet Guard for Pi Pocket's tools. Before a bash, write, or edit call, the guard from the user's Pi install judges
 * it. Before any call, core's rule blocks one that would read a file Pi Pocket keeps secrets in (`secrets.ts`).
 * Blocks become error results for the model. "Ask" verdicts wait for anyone in the conversation to approve or deny the
 * call in the app. The answer is stored in the call's memo, so a restart after the answer never asks twice.
 */
import { AgentDoc, defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import type { ApprovalAnswer, PeerGuardContext, PocketHost } from "../host.ts";
import { workspaceScheme } from "../paths.ts";

function oneLine(text: string, max = 200): string {
    const flat = text.trim().replace(/[\r\n]+/g, " ");

    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export default function createGuard(host: PocketHost) {
    return defineExtension({
        name: "pocket-guard",
        hooks: [
            hook(ToolTask, {
                beforeTool: async (call, api, context) => {
                    const requester = host.requesterOf?.(api.conversationId);
                    const agent = await api.snapshot(AgentDoc, api.conversationId, context);
                    const cwd = agent?.cwd ?? process.cwd();
                    const judged = await host.guard.judge(
                        call.name,
                        call.arguments as Record<string, unknown>,
                        cwd,
                    );

                    if (judged === undefined) {
                        return undefined;
                    }

                    const { decision, subject } = judged;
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
                    const canSteer = host.canSteer?.(api.conversationId, by) === true;
                    let peerGuard = canSteer
                        ? undefined
                        : await api.memo<PeerGuardContext>("pocket.approval.peer-guard", context);

                    if (
                        !canSteer &&
                        peerGuard === undefined &&
                        answer === undefined &&
                        previous === undefined &&
                        by !== undefined
                    ) {
                        const captured = host.peerGuard?.capture(api.conversationId);

                        if (captured !== undefined && captured.principalId === by) {
                            peerGuard = await api.memo(
                                "pocket.approval.peer-guard",
                                captured,
                                context,
                            );
                        }
                    }

                    const isAuthorized = (): boolean =>
                        host.canSteer?.(api.conversationId, by) === true ||
                        (peerGuard !== undefined &&
                            peerGuard.principalId === by &&
                            host.peerGuard?.isAuthorized(api.conversationId, peerGuard) === true);

                    if (!isAuthorized()) {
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

                        if (host.requesterOf(api.conversationId) !== by || !isAuthorized()) {
                            return refused;
                        }

                        const ownerOnlySshGuard =
                            workspaceScheme(cwd) === "ssh" ||
                            host.isOwnerOnlyGuardConversation?.(api.conversationId) === true;
                        const request = {
                            // The call, not just its task: a codemode script makes several calls in one task, maybe at once.
                            id: `${api.taskId}:${call.id}`,
                            conversationId: api.conversationId,
                            taskId: api.taskId,
                            callId: call.id,
                            tool: call.name,
                            subject,
                            reason: `${decision.reason}${scored}`,
                            ...(decision.score === undefined ? {} : { score: decision.score }),
                            ...(ownerOnlySshGuard
                                ? { ownerOnly: true as const, ownerOnlyDecision: true as const }
                                : {}),
                            createdAt,
                        };
                        const asked =
                            peerGuard !== undefined
                                ? await host.peerGuard!.request(request, peerGuard, context)
                                : await host.approvals.request(request, context);

                        answer = await api.memo<ApprovalAnswer>("pocket.approval", asked, context);
                    }

                    if (!isAuthorized()) {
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
