/** Request a decision on one active tool call. No questions, credentials or extension activation. */
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, TaskId, ToolHooks } from "@earendil-works/pi-durable";
import type { Host } from "pi-pocket";

export interface ApprovalCall {
    readonly conversationId: ConversationId;
    readonly taskId: TaskId;
    readonly callId: string;
}

/** One owner-only decision from a fixed list. The first option and its first variant are the proposal. */
export interface ApprovalChoice {
    readonly label: string;
    readonly variantLabel: string;
    readonly options: readonly {
        readonly value: string;
        readonly label: string;
        /** No variants means the option stands alone: its answer has an empty variant. */
        readonly variants: readonly string[];
    }[];
}

export interface ApprovalRequest extends ApprovalCall {
    readonly id: string;
    readonly tool: string;
    readonly subject: string;
    readonly reason: string;
    readonly createdAt: number;
    readonly score?: number;
    readonly choice?: ApprovalChoice;
    readonly ownerOnly?: boolean;
}

export type ApprovalAnswer = {
    readonly allow: boolean;
    readonly by: string;
    readonly choice?: { readonly value: string; readonly variant: string };
};

export interface ApprovalWait {
    readonly taskId: TaskId;
    readonly callId?: string;
    readonly tool: string;
    readonly ownerOnly?: boolean;
}

export interface ToolApprovals {
    request(request: ApprovalRequest, context: Context): Promise<ApprovalAnswer>;
    /** Stop asking after `max` cards from nested calls of this call. Returns how to remove the limit. */
    limit(api: ApprovalCall, max: number, reason: string): () => void;
    /** Only direct subagents. Owner-only requests never identify a tool by name. */
    waits(parent: ConversationId, child: ConversationId): readonly ApprovalWait[];
}

function oneLine(text: string, max = 200): string {
    const flat = text.trim().replace(/[\r\n]+/g, " ");

    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The same per-call judgment and durable review for a guard module and for core's restricted sessions. */
export function guardTool(
    host: Pick<Host, "guard" | "requesterOf" | "canSteer" | "approvals">,
): ToolHooks["beforeTool"] {
    return async (call, api, context) => {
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
            typeof decision.score === "number" ? ` (score ${decision.score.toFixed(2)})` : "";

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
                (await api.memo<number>("pocket.approval.created-at", Date.now(), context));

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
                    ...(call.name === "bash" && call.id.endsWith("/linked-owner-command")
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
    };
}
