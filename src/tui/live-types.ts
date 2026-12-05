/**
 * Shared types and pure state helpers for `Live` (`ModelSummary`, `SessionSummary`, `LiveState`, `newestFirst`,
 * `isSessionUnread`, and running-shell reconciliation).
 */
import type { Scope, ScopeResult } from "./scope.ts";
import type { SessionView } from "./state.ts";

export interface LiveRequestHandlers<T, A = void> {
    /** Request lifetime scope (defaults to `authScope`; use a child scope for abortable uploads). */
    scope?: Scope;
    /** Durable client-state update run only while the request scope stays alive. */
    apply?: (result: ScopeResult<T>) => A;
    /** Screen feedback (flash, focus, scroll) run only while the session scope active at call time stays alive. */
    feedback?: (result: ScopeResult<T>, applied: A) => void;
    /** Render or cleanup hook run after `apply`/`feedback` while the request scope stays alive. */
    finally?: () => void;
}

export interface HelloPayload {
    user?: LiveState["me"];
    users?: { id: string; name: string; role: string }[];
    models?: ModelSummary[];
    server?: ServerInfo;
    folderFavorites?: string[];
}

/** One model returned in `hello.models`. */
export interface ModelSummary {
    provider: string;
    id: string;
    name: string;
    contextWindow: number;
    reasoning: boolean;
    images: boolean;
    levels: string[];
    scoped?: true;
    signIn?: true;
}

/** One extension slash command returned in `hello.server.extensionCommands`. */
export interface ExtensionCommand {
    id: string;
    name: string;
    args?: string;
    description: string;
    scope?: string;
}

/** One person present in the current session (`presence` SSE event). */
export interface PresencePerson {
    id: string;
    name: string;
    role: string;
    tabs: number;
    typing?: "chat" | "pi";
    away?: boolean;
}

/** Server metadata from `hello`. */
export interface ServerInfo {
    pocketVersion?: string;
    home?: string;
    defaultCwd?: string;
    extensions?: string[];
    extensionCommands?: ExtensionCommand[];
    now?: number;
    approvalRule?: string;
}

/** One `!` or `!!` shell task started by this TUI that has not yet produced its committed shell entry (finding 26). */
export interface RunningShell {
    sessionId: number;
    taskId: number;
    command: string;
    context: boolean;
    startedAt: number;
}

/** Oldest pending approval or ask attached to a session list item (from server `sessions` event). */
export interface SessionListApproval {
    id: string;
    conversationId: number;
    tool: string;
    subject: string;
    reason: string;
    requestedBy?: string;
    form?: true;
    at: number;
    count: number;
}

/** A session as the session list gives it. */
export interface SessionSummary {
    id: number;
    title?: string;
    cwd: string;
    createdAt: number;
    updatedAt: number;
    archived?: boolean;
    busy?: boolean;
    waiting?: boolean;
    failed?: boolean;
    failure?: string;
    limited?: number;
    endedAt?: number;
    model?: string;
    branch?: string;
    worktree?: { path: string; branch: string; source: string };
    approval?: SessionListApproval;
    people?: { id: string; name: string }[];
    queued?: number;
    background?: number;
    subagents?: { busy?: number; waiting?: number; failed?: number; done?: number };
    pip?: boolean;
}

export interface LiveState {
    connection: "connecting" | "open" | "closed";
    /** Who the server says this is. */
    me: { id: string; name: string; role: string } | undefined;
    /** Known users on the server (from `hello.users`, used to label who must answer approvals). */
    users: { id: string; name: string; role: string }[];
    models: ModelSummary[];
    server: ServerInfo | undefined;
    folderFavorites: string[];
    sessions: SessionSummary[];
    sessionsLoaded: boolean;
    /** The session asked for, and its view once it came. */
    session: number | undefined;
    view: SessionView | undefined;
    /** The authenticated person ID (`me.id`) that `view` belongs to. */
    viewPersonId: string | undefined;
    /** Live presence (who is here and typing) for the open session. */
    presence: PresencePerson[];
    /** Running `!`/`!!` shell tasks tracked per session (finding 26). */
    runningShells: RunningShell[];
    /** Per-session timestamps (server clock) of when this TUI last looked at each session. */
    seenAt: Map<number, number>;
    /** Server clock when this TUI first connected: runs ended before this are old news. */
    sinceServer: number;
    /** Why the session cannot be shown, from the server. */
    missing: string | undefined;
    /** The server refused the token. */
    signIn: boolean;
    /** The last connection error, for the header. */
    error: string | undefined;
    /** Consecutive reconnect attempts since the last open connection. */
    reconnectAttempt: number;
}

/** Build a fresh empty `LiveState` snapshot at `now`. */
export function createInitialLiveState(now: number): LiveState {
    return {
        connection: "connecting",
        me: undefined,
        users: [],
        models: [],
        server: undefined,
        folderFavorites: [],
        sessions: [],
        sessionsLoaded: false,
        session: undefined,
        view: undefined,
        viewPersonId: undefined,
        presence: [],
        runningShells: [],
        seenAt: new Map(),
        sinceServer: now,
        missing: undefined,
        signIn: false,
        error: undefined,
        reconnectAttempt: 0,
    };
}

/** The newest first: the session list as the picker shows it. */
export function newestFirst(sessions: readonly SessionSummary[]): SessionSummary[] {
    return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id);
}

/** Whether `session` finished a run that this TUI has not seen yet. */
export function isSessionUnread(
    session: SessionSummary,
    seenAt: ReadonlyMap<number, number>,
    sinceServer: number,
): boolean {
    if (session.endedAt === undefined || session.busy === true) {
        return false;
    }

    const seen = seenAt.get(session.id) ?? sinceServer;

    return session.endedAt > seen;
}

/** How long a pending `!` shell row waits before expiring (matches server's 10-minute shell timeout, finding 26). */
export const SHELL_PENDING_MS = 10 * 60_000;

export interface CompletedShellInfo {
    command: string;
    status: string;
    code?: number;
}

/** Apply non-identity metadata from a `hello` payload into `state`, returning any new server clock offset. */
export function applyHelloMetadata(
    state: LiveState,
    hello: HelloPayload,
    localNow: number,
    hasServerClock: boolean,
): { clockOffset?: number; hasServerClock: boolean } {
    state.users = Array.isArray(hello.users) ? hello.users : state.users;
    state.models = Array.isArray(hello.models) ? hello.models : state.models;
    state.folderFavorites = Array.isArray(hello.folderFavorites)
        ? hello.folderFavorites
        : state.folderFavorites;

    if (hello.server !== undefined) {
        state.server = hello.server;

        if (typeof hello.server.now === "number") {
            if (!hasServerClock) {
                state.sinceServer = hello.server.now;
            }

            return { clockOffset: hello.server.now - localNow, hasServerClock: true };
        }
    }

    return { hasServerClock };
}

/** Record completed shell entries from `source` into `completedByTask`. */
export function indexCompletedShells(
    source: Iterable<SessionView["entries"] extends Map<number, infer E> ? E : never>,
    completedByTask: Map<number, CompletedShellInfo>,
): void {
    for (const entry of source) {
        if (entry.kind === "shell" && entry.taskId !== undefined) {
            completedByTask.set(entry.taskId, {
                command: entry.command,
                status: entry.status,
                ...(entry.code === undefined ? {} : { code: entry.code }),
            });
        }
    }
}

/**
 * Reconcile tracked running shell tasks against an incrementally maintained completion index,
 * avoiding full-history entry scans on unrelated live deltas.
 */
export function reconcileRunningShells(
    runningShells: readonly RunningShell[],
    sessionId: number,
    completedByTask: ReadonlyMap<number, CompletedShellInfo>,
    now: number,
    announceOutcome: boolean,
): { kept: RunningShell[]; notices: string[] } {
    if (runningShells.length === 0) {
        return { kept: [], notices: [] };
    }

    const kept: RunningShell[] = [];
    const notices: string[] = [];

    for (const shell of runningShells) {
        if (shell.sessionId !== sessionId) {
            if (now - shell.startedAt < SHELL_PENDING_MS) {
                kept.push(shell);
            }

            continue;
        }

        const done = completedByTask.get(shell.taskId);

        if (done !== undefined) {
            if (announceOutcome || done.status === "stopped" || done.status === "interrupted") {
                const outcome =
                    done.code !== undefined
                        ? done.code === 0
                            ? "done"
                            : `exit ${done.code}`
                        : done.status;

                notices.push(`Shell finished: $ ${done.command} (${outcome})`);
            }

            continue;
        }

        if (now - shell.startedAt < SHELL_PENDING_MS) {
            kept.push(shell);
        }
    }

    return { kept, notices };
}
