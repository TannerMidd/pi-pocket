/**
 * Shared types and pure state helpers for `Live` (`ModelSummary`, `SessionSummary`, `LiveState`, `newestFirst`,
 * `isSessionUnread`, and running-shell reconciliation).
 */
import type { SessionView } from "./state.ts";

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
    /** The authenticated person ID (`me.id`) that `view` belongs to (finding 37). */
    viewPersonId: string | undefined;
    /** Incremented on every identity loss, credential reload, or switch to another person (finding 37). */
    authGeneration: number;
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

/** How long a pending `!` shell row waits before expiring (matches `PENDING_MS` in `web/transcript-entries.js`). */
export const SHELL_PENDING_MS = 11 * 60_000;

/** Reconcile tracked running shell tasks against committed shell entries in `view`, returning remaining tasks & notices. */
export function reconcileRunningShells(
    runningShells: readonly RunningShell[],
    view: SessionView,
    now: number,
    announceOutcome: boolean,
): { kept: RunningShell[]; notices: string[] } {
    if (runningShells.length === 0) {
        return { kept: [], notices: [] };
    }

    const completedByTask = new Map<number, { command: string; status: string; code?: number }>();

    for (const entry of view.entries.values()) {
        if (entry.kind === "shell" && entry.taskId !== undefined) {
            completedByTask.set(entry.taskId, {
                command: entry.command,
                status: entry.status,
                ...(entry.code === undefined ? {} : { code: entry.code }),
            });
        }
    }

    const kept: RunningShell[] = [];
    const notices: string[] = [];

    for (const shell of runningShells) {
        if (shell.sessionId !== view.id) {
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
