/** Request a decision on one active tool call. No questions, credentials or extension activation. */
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";

export interface ApprovalCall {
    readonly conversationId: ConversationId;
    readonly taskId: TaskId;
    readonly callId: string;
}

export interface ApprovalRequest extends ApprovalCall {
    readonly id: string;
    readonly tool: string;
    readonly subject: string;
    readonly reason: string;
    readonly createdAt: number;
    readonly score?: number;
    readonly ownerOnly?: boolean;
}

export interface ApprovalAnswer {
    readonly allow: boolean;
    readonly by: string;
}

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
