/** Durable protocol shared by named helpers, the board, and the core queue/recovery path. */
import {
    defineDoc,
    type ConversationId,
    type EntryId,
    type TaskId,
} from "@earendil-works/pi-durable";

export type SubagentRecord = {
    conversationId: ConversationId;
    /** Answers already reported to the parent: several messages can end in one answer, reported once. */
    reported: EntryId[];
    /** What the parent asked it last, the start of it, and when. */
    asked?: string;
    askedAt?: number;
    /**
     * When it last answered, or failed to (`failed`), what the parent asked, or, once it failed, a person's own message to
     * it; and why it failed, or that it was stopped.
     */
    answeredAt?: number;
    failed?: boolean;
    error?: string;
    /**
     * The failure a person dealt with (seen, or dismissed), by its `answeredAt`: it needs nobody now. A later failure has
     * a later time, so it needs them again.
     */
    dealtAt?: number;
    /**
     * When a person hid it from its parent's subagents bar: the time of the newest thing it had done then (its `askedAt`
     * or `answeredAt`). It shows again once it does something newer, or someone opens it.
     */
    hiddenAt?: number;
    /** The stall watch's marks for its current quiet spell (`extensions/subagents.ts`): since when, and what it did. */
    stall?: { since: number; told?: true; stopped?: true; classified?: true };
    /** How often the stall watch stopped its work since it last answered: 2 at most, then a person decides. */
    stops?: number;
    /** Who stopped its run: a person, its parent (`subagent stop`), or the stall watch. A new message clears it. */
    stoppedBy?: "person" | "parent" | "deadline";
};

/** A subagent's report waiting to go to its parent: all those waiting go together, as one message. */
export type PendingReport = { name: string; text: string; requestedBy?: string };

/** A conversation's named background subagents, and the reporter task of each message sent to them. */
export const SubagentsDoc = defineDoc<{
    agents: Record<string, SubagentRecord>;
    reporters: Record<string, TaskId>;
    /** Reports not yet sent to the parent. */
    outbox?: PendingReport[];
    /** The task sending them, while there is one. */
    courier?: TaskId;
    /** The task that looks for subagents at work that make no progress, while any is at work. */
    stallWatch?: TaskId;
    /**
     * The batch taken from the outbox, kept until it has left the parent's queue, with the request id it goes with: a
     * courier that stops before then leaves it to the next, which sends it again under that id, so it goes once.
     */
    sending?: {
        request: string;
        reports: PendingReport[];
        /** A person took it out of the parent's queue (the queue's ×, or Stop): it is gone, not sent again. */
        discarded?: true;
    };
    /** How many batches went so far, for their request ids. */
    batches?: number;
    /**
     * Why the reports wait, while a spend limit holds them back: the parent would start a turn for them that its
     * session, or whoever pays there, may not pay for. They go when the limit is raised.
     */
    held?: string;
    /** An earlier build's names of the batch in the queue: no longer written, and cleared where found. */
    delivering?: string[];
}>({
    kind: "pocket.subagents",
    version: 1,
    checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
    scope: "conversation",
    history: "latest",
    // A fork starts without subagents: they belong to the conversation that spawned them.
    fork: "initial",
    initial: () => ({ agents: {}, reporters: {} }),
});

/** The text a subagent report starts with; the UI renders these as report cards. */
export const REPORT_PREFIX = "[subagent ";

/** Why a subagent that was stopped did not answer, in its report and its record. */
export const STOPPED = "stopped before it answered";

/** Why a subagent did not answer, for its report and its row: what went wrong, in a line, or that it was stopped. */
export function whyUnanswered(reason: string, detail: unknown): string {
    if (reason === "aborted") {
        return STOPPED;
    }

    if (reason === "no_model") {
        return "its model is not available here";
    }

    const text = typeof detail === "string" && detail.trim() !== "" ? detail : reason;

    // One line, and no "]", which ends a report's head.
    return text.replace(/\s+/g, " ").replace(/]/g, ")").trim().slice(0, 200);
}
