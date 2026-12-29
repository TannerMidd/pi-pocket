import { defineDoc } from "@earendil-works/pi-durable";
import type { Web } from "pi-pocket";
import type { Context } from "@earendil-works/chord/context";
import type {
    ConversationHandle,
    ConversationId,
    HookApi,
    ModelRef,
    NestedToolExecutionResult,
    Task,
    TaskId,
    ToolExecutionApi,
    Tx,
} from "@earendil-works/pi-durable";

/** Shared protocol for supervision. The plugins own their settings, prompts and decisions. */
export type AgentTeams = {
    extension?: string;
    strictDelegation(id: number): boolean;
    leadOnlyCards(): boolean;
};

export type RunOutcomeLabel = "Completed" | "Needs input" | "Blocked" | "Outcome unclear";
export type RunOutcomes = {
    label(key: string, answer: string): Promise<RunOutcomeLabel | undefined>;
};

/** How much of the final answer goes to the classifier: its start, and its end, where a question or a blocker sits. */
const HEAD_CHARS = 1_000;
const TAIL_CHARS = 3_000;

/** The answer as the classifier reads it: all of it when short, else its head and its tail with a mark between. */
export function excerpt(answer: string): string {
    const text = answer.trim();

    return text.length <= HEAD_CHARS + TAIL_CHARS
        ? text
        : `${text.slice(0, HEAD_CHARS)}\n[… ${text.length - HEAD_CHARS - TAIL_CHARS} characters left out …]\n${text.slice(-TAIL_CHARS)}`;
}

/** Names are display and registration identifiers only. Copies never register the original tasks or tools. */
export function agentRegistration(module: string | undefined, role: "agent-teams" | "subagents") {
    if (module === undefined || module === role) {
        return {
            extension: `pocket-${role}`,
            tool: role === "agent-teams" ? "team" : "subagent",
            tasks: "pocket",
        };
    }

    const extension = `x-${module}`;

    return { extension, tool: extension.replace(/[^a-zA-Z0-9_]/g, "_"), tasks: extension };
}

/** The marks of the stall watch: per address, its quiet spell, and its stops since the lead last sent it work. */
export const LinkedWatchDoc = defineDoc<{
    watch?: number;
    spells: Record<
        string,
        {
            since: number;
            told?: true;
            stopped?: true;
            /**
             * One verdict was asked for this spell: no second classify while it lasts. The line goes at once with a
             * `looping` or `stuck` verdict, or without one (`told`); after `progressing` it goes at twice the soft limit.
             */
            classified?: true;
        }
    >;
    stops: Record<string, number>;
    /** When the lead last sent each one work: a message starts the wait over. */
    sent?: Record<string, number>;
}>({
    kind: "x.agent-teams.stalls",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
    initial: () => ({ spells: {}, stops: {} }),
});

/** When a finished worker's worktree goes, after a verb: "goes at once", "goes after 1 day". */
export const afterLabel = (hours: number) =>
    hours === 0
        ? "at once"
        : `after ${hours === 168 ? "1 week" : hours === 24 ? "1 day" : hours === 1 ? "1 hour" : `${String(hours)} hours`}`;

/** One visible human/automated/assistant text entry from a released worker's history (`LinkedSessions.readHistory`). */
export interface LinkedHistoryItem {
    entryId: number;
    role: "human" | "automated" | "assistant";
    author?: string;
    at?: number;
    text: string;
    from: number;
    end: number;
    total: number;
    clipped?: true;
    edited?: true;
    storageClipped?: true;
}

/** Bounded newest-first page from a released direct worker's accepted history (`LinkedSessions.readHistory`). */
export interface LinkedHistoryResult {
    status: "ok" | "incomplete" | "limit_exceeded" | "unavailable";
    branch: string;
    ceilingEntryId: number;
    items: LinkedHistoryItem[];
    more: boolean;
    nextBefore?: number;
    nextFrom?: number;
    scanTruncated?: true;
    providerWithheld?: true;
    retryable?: boolean;
    reason?: string;
}

/** A linked session at work, as a stall watch sees it (`LinkedSessions.activity`). */
export interface LinkedActivity {
    address: string;
    /** Changes while it makes any progress: a new message, a call, output, its answer as it streams. */
    progress: string;
    /** Its last tool calls and the tail of its output, trimmed, for a stall verdict to read. */
    recent?: { calls: { tool: string; arguments: string }[]; output?: string };
    /** When its newest message came. */
    at?: number;
    /** What it waits on, in words: "its bash call", "its model". */
    waiting: string;
    /** The call it waits on, when one runs. */
    callId?: string;
    /** Else its run's task now: a stop of the run (`stopCall` with no `callId`) names it. Since 0.33.0. */
    run?: number;
    /** The `timeout` that call gave itself, in ms: it runs until then. */
    timeoutMs?: number;
    /** It waits for a person to allow a call, or for a provider's limit: no stall, and its quiet time starts after. */
    paused?: true;
}

/** A Durable task in its current invocation. Pass the runtime itself, never IDs from a model or a route. */
export type AgentTask = {
    readonly taskId: TaskId;
    readonly conversationId: ConversationId;
    readonly signal: AbortSignal;
};

/** Supervision in the source session. No grant, approval answer, arbitrary transaction or session handle is returned. */
export interface LinkedSupervision {
    /** Propose exactly this tool call to the current owner. The checked single attempt expires after 5 minutes. */
    approveSend?(
        web: Web,
        request: { to: string; command: string; message: string },
        api: ToolExecutionApi,
        context: Context,
    ): Promise<boolean>;
    readonly ownerApprovals?: {
        readonly guardOff: boolean;
        /** Only for the worker generation handling this proposal as its sole input. Never persist the return value. */
        available(
            web: Web,
            api: HookApi,
            context: Context,
        ): Promise<{ command: string; purpose: string; unasked?: true } | undefined>;
        /** Claim this delivery's only attempt. Reviewed output stays private. */
        run(
            web: Web,
            command: string | undefined,
            api: ToolExecutionApi,
            context: Context,
        ): Promise<Pick<NestedToolExecutionResult, "isError" | "structuredOutput" | "diagnostics">>;
    };
    /**
     * Note that `source` changed the file at `path` with `edit` or `write`, and get the other team member that changed
     * the same file in the last hour, once for each file and pair, by `source`'s address for it. Since 0.33.0.
     */
    changed?(
        api: HookApi,
        path: string,
    ): Promise<{ address: string; title?: string; at: number } | undefined>;
    /**
     * Store the step `source` says it is at: one line (cut to 80 characters), and `eta`, the minutes left when it knows
     * them (0 to 1440). The session list carries it as `step` (`at`, and `eta` as a time). No message goes. Since 0.33.0.
     */
    step?(api: ToolExecutionApi, request: { text: string; eta?: number }): Promise<void>;
    /**
     * What `source` is in a team, for its prompt: `worker` when another session started it, `isolated` in a sandbox
     * (where `team` is refused), else `lead`. @experimental @since 0.33.0
     */
    role?(source: ConversationId): "lead" | "worker" | "isolated";
    /**
     * Read a bounded slice of a linked peer's finished assistant answer, without waking it.
     * Passing `report` (`r-<entryId>`) pins the read to that exact answer entry and flags `superseded`
     * if a newer finished answer exists. Requires the requester and every viewer of `source` to see the target.
     * `stopReason` is `"length"` when the selected answer hit the output limit, and omitted otherwise.
     */
    read?(
        api: ToolExecutionApi,
        request: { to: string; report?: string; from?: number; limit?: number },
    ): Promise<{
        report?: string;
        stopReason?: "length";
        text: string;
        total: number;
        from: number;
        end: number;
        more: boolean;
        superseded?: boolean;
    }>;
    /**
     * Page bounded visible text history (human, linked/automated input, and assistant text only, newest first)
     * of a genuinely released, previously lead-accepted direct worktree worker through its durable accepted ceiling,
     * without waking it. Enforces direct parent, whole-audience visibility, current reset/omit/replace/provider controls,
     * and both sessions' hidden values, failing closed when controls are unavailable or capped.
     */
    readHistory?(
        api: ToolExecutionApi,
        request: { to: string; before?: number; from?: number; limit?: number },
    ): Promise<LinkedHistoryResult>;
    /** The sessions `source` started and takes the answers of, while they are at work: for a stall watch. */
    activity?(runtime: AgentTask): Promise<LinkedActivity[]>;
    /**
     * Stop one stuck call of a session `source` leads; its run goes on. False when no such call runs. Since 0.33.0, with
     * no `callId` it stops the run itself while it is still the task `run`, and its lead hears that it made no
     * progress for `quiet`.
     */
    stopCall?(
        runtime: AgentTask,
        requestedBy: string,
        request: { to: string; callId?: string; run?: number; quiet?: string },
    ): Promise<boolean>;

    /** Ensure one background watch in each lead that receives a worker's answers. No write access to the lead. */
    onLedRun?<S extends { phase: string }>(
        task: Task<null, S, null, object>,
        watching: (lead: ConversationId) => boolean,
    ): () => void;
}

/** Run supervision and attribution. The server rechecks the source and the current requester. */
export interface AgentRuns {
    /** Make a task-owned child in the caller's commit, with the parent's plan and the allowed model policy. */
    createChild<S extends { phase: string }>(
        api: ToolExecutionApi,
        tx: Tx,
        anchor: Task<null, S, null, object>,
        by: string,
        model: ModelRef | undefined,
    ): Promise<ConversationId>;
    /** Observe only this parent's child and this submission. No held text or interrupt details. */
    held(
        runtime: AgentTask,
        child: ConversationId,
        key: string,
        context: Context,
    ): Promise<{ held: boolean; pending: boolean }>;
    waitsForLimit(runtime: AgentTask, child: ConversationId): boolean;
    /** A delegated input or a batch of reports, attributed to the requester checked in the task's commit. */
    requestId(runtime: AgentTask, tx: Tx, by: string, batch?: number): Promise<string>;
    /** Only the person still able to steer the parent. Never a token. */
    reporter(runtime: AgentTask, request: string): string | undefined;
    /** Ask the enabled, owner-authorized classifier for a label for this reporter’s own answer. */
    outcome(runtime: AgentTask, context: Context): Promise<RunOutcomeLabel | undefined>;
    /** Stop only the watched direct child's identified stuck call or run. */
    stopStalled(
        runtime: AgentTask,
        action: { conversationId: ConversationId; requestedBy?: string } & (
            { kind: "tool"; callId: string } | { kind: "run"; taskId: number }
        ),
        context: Context,
    ): Promise<boolean>;
    /** Alert only the owner, about a decision already recorded in this watch's active checkpoint. */
    alertStalls(runtime: AgentTask, kind: "linked" | "subagent", context: Context): Promise<void>;
    /** Retry only when the core Stop gate delayed admission. */
    afterStops<T>(admit: () => Promise<T>, context: Context): Promise<T>;
    /** Admit the lead's warning and the watch's marks atomically, behind Stop and the spend and access checks. */
    warnLead(
        runtime: AgentTask,
        tx: Tx,
        lead: ConversationHandle,
        by: string,
        text: string,
        at: number,
    ): Promise<void>;
}
