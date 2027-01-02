/** Public, call-scoped actions for scheduled messages, pull requests and the private assistant. */
import type { Context } from "@earendil-works/chord/context";
import type {
    AnyTask,
    CompactionHooks,
    PromptInput,
    ToolExecutionApi,
} from "@earendil-works/pi-durable";
import type { Repeat } from "./when.ts";

/** What an extension can show. No task, replay key, attributed user or stored submission. */
export type ScheduledMessage = {
    id: string;
    text: string;
    next: number;
    zone: string;
    every?: Repeat;
    paused: boolean;
    compactBefore: boolean;
    skipped?: number;
    skippedAt?: number;
};

export const DEFAULT_SCHEDULE_LIMITS = Object.freeze({
    perSession: 50,
    chars: 4000,
    repeatMinutes: 10,
    aheadDays: 366,
});

/** Tools act in their own session only. The host derives the requester and replay key. */
export interface ScheduleActions {
    /** The existing schedule task, for registration only. It cannot start or resume disabled work. */
    readonly recovery: readonly AnyTask[];
    readonly prefix: string;
    relevant(input: PromptInput, context: Context): Promise<boolean>;
    list(api: ToolExecutionApi, context: Context): Promise<ScheduledMessage[]>;
    add(
        api: ToolExecutionApi,
        request: { when: string; text: string; compactBefore?: boolean },
        context: Context,
    ): Promise<ScheduledMessage>;
    cancel(api: ToolExecutionApi, id: string, context: Context): Promise<boolean>;
}

export const WATCH_VIA = "PR watch";
export const MAX_SENT = 10;

export type PrWatchView = {
    repo: string;
    number: number;
    title: string;
    url: string;
    status: "watching" | "merged" | "closed" | "gave-up" | "failed" | "expired";
    sent: number;
    max: number;
    errors: number;
    unchecked?: boolean;
    checks?: "pending" | "passed" | "failed" | "none";
    note?: string;
};

/** How a watch ended, shared by notices and tools. */
export function endedText(watch: PrWatchView): string {
    switch (watch.status) {
        case "merged":
            return "until it was merged";
        case "closed":
            return "until it was closed";
        case "gave-up":
            return watch.max === 1 && watch.note !== undefined
                ? watch.note
                : `until there was more to tell than its ${watch.max} messages`;
        case "expired":
            return "for two weeks with nothing new, then stopped";
        case "failed":
            return `until it had to stop: ${watch.note ?? "something went wrong"}`;
        default:
            return "";
    }
}

/** The session's own watch. A subagent uses the session it belongs to. */
export interface WatchActions {
    /** The existing PR and repository tasks, for registration only. */
    readonly recovery: readonly AnyTask[];
    get(api: ToolExecutionApi, context: Context): Promise<PrWatchView | undefined>;
    start(
        api: ToolExecutionApi,
        request: { pr?: string; once?: boolean },
        context: Context,
    ): Promise<PrWatchView>;
    stop(api: ToolExecutionApi, context: Context): Promise<PrWatchView | undefined>;
}

export const REPO_EVENTS = Object.freeze([
    "issues",
    "pulls",
    "ci",
    "releases",
    "mentions",
] as const);
export type RepoEvent = (typeof REPO_EVENTS)[number];

export type RepoWatchRequest = {
    repo: string;
    events: readonly RepoEvent[];
    instructions?: string;
    label?: string;
    assigned?: boolean;
    branch?: string;
    to?: number;
};

export type RepoWatchView = {
    id: string;
    repo: string;
    events: readonly RepoEvent[];
    branch: string;
    instructions: string;
    label?: string;
    assigned?: boolean;
    anyone?: boolean;
    count: number;
    errors: number;
    note?: string;
};

/** How long ago, in a word or two. */
export function ago(moment: number, now: number): string {
    const minutes = Math.round((now - moment) / 60_000);

    if (minutes < 1) {
        return "just now";
    }

    if (minutes < 60) {
        return `${minutes}m ago`;
    }

    const hours = Math.round(minutes / 60);

    return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

export const PIP_NAME = "PiP";
export const REPORT_HEAD = "[report] ";

export type PipSession = {
    id: number;
    title: string;
    state: "working" | "needs approval" | "idle";
    folder: string;
    archived: boolean;
    model?: string;
    branch?: string;
    updatedAt: number;
    subagents?: string;
};

export type PipStatus = {
    state: PipSession["state"] | "about to start";
    waiting: number;
    archived: boolean;
    updatedAt: number;
};

export type PipStart = {
    folder?: string;
    repo?: string;
    title?: string;
    worktree?: boolean;
    model?: string;
    thinking?: string;
    message?: string;
};

/** Follow only this call's own message, during the same call. No arbitrary submission ID. */
export type PipDelivery = { follow(): Promise<void> };

/** Only the owner's current private PiP can use these actions. A tool cannot choose who it acts for. */
export interface PipActions {
    /** The existing follow task, for registration only. */
    readonly recovery: readonly AnyTask[];
    readonly fence: { readonly open: string; readonly close: string };
    ownerName(input: PromptInput): string | undefined;
    summarize: CompactionHooks["beforeCompact"];
    sessions(
        api: ToolExecutionApi,
        filter: { query?: string; state?: string; archived?: boolean; limit?: number },
        context: Context,
    ): Promise<{ sessions: PipSession[]; more: number; folders: string[] }>;
    status(api: ToolExecutionApi, session: number, context: Context): Promise<PipStatus>;
    read(
        api: ToolExecutionApi,
        session: number,
        entries: number | undefined,
        answerFrom: number | undefined,
        context: Context,
    ): Promise<string>;
    start(
        api: ToolExecutionApi,
        request: PipStart,
        context: Context,
    ): Promise<{ id: number; startedOn: string; sendFirst?: () => Promise<PipDelivery> }>;
    send(
        api: ToolExecutionApi,
        session: number,
        message: string,
        steer: boolean,
        context: Context,
    ): Promise<PipDelivery>;
    follow(api: ToolExecutionApi, session: number, context: Context): Promise<{ now?: string }>;
    stop(api: ToolExecutionApi, session: number, context: Context): Promise<boolean>;
    archive(
        api: ToolExecutionApi,
        session: number,
        archived: boolean,
        context: Context,
    ): Promise<{ repeating: number }>;
    schedules(
        api: ToolExecutionApi,
        session: number,
        context: Context,
    ): Promise<ScheduledMessage[]>;
    schedule(
        api: ToolExecutionApi,
        session: number,
        when: string,
        message: string,
        context: Context,
    ): Promise<ScheduledMessage>;
    cancelSchedule(
        api: ToolExecutionApi,
        session: number,
        id: string,
        context: Context,
    ): Promise<boolean>;
    approvals(
        api: ToolExecutionApi,
        context: Context,
    ): Promise<
        {
            id: string;
            session: number;
            title: string;
            subagent: boolean;
            tool: string;
            subject: string;
            reason: string;
        }[]
    >;
    deny(api: ToolExecutionApi, id: string, context: Context): Promise<boolean>;
    addRepoWatch(
        api: ToolExecutionApi,
        request: RepoWatchRequest,
        context: Context,
    ): Promise<RepoWatchView>;
    repoWatches(
        api: ToolExecutionApi,
        context: Context,
    ): Promise<(RepoWatchView & { to: string })[]>;
    removeRepoWatch(
        api: ToolExecutionApi,
        id: string,
        context: Context,
    ): Promise<{ id: string; repo: string }>;
    watchPr(
        api: ToolExecutionApi,
        session: number,
        pr: string | undefined,
        context: Context,
    ): Promise<PrWatchView>;
    prWatch(
        api: ToolExecutionApi,
        session: number,
        stop: boolean,
        context: Context,
    ): Promise<PrWatchView | undefined>;
}
