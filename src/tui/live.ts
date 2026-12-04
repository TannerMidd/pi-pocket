/**
 * pocket-tui's live connection: one event stream for the session it shows (or for the session list alone), connected
 * again after a break, and what its events build. The screen reads `state` and redraws on `onChange`.
 */
import { ApiError, type PocketTransport, type ServerEvent } from "./client.ts";
import { type Clock, systemClock, type TimerHandle } from "./clock.ts";
import { applyView, type SessionView, type ViewEvent } from "./state.ts";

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

const FIRST_DATA_MS = 15_000;
const SILENT_MISSED_PINGS = 2.5;
/** How long a pending `!` shell row waits before expiring (matches `PENDING_MS` in `web/transcript-entries.js`). */
const SHELL_PENDING_MS = 11 * 60_000;

export class Live {
    readonly client: PocketTransport;
    readonly #clock: Clock;
    readonly state: LiveState;
    /** Protocol version sent to `/api/events` (5 = paged newest-first + light initial entries). */
    protocol = 5;
    /** Called after each change of `state`, and with a notice the server sent. */
    onChange: () => void = () => {};
    onNotice: (text: string) => void = () => {};
    #abort: AbortController | undefined;
    #reconnectTimer: TimerHandle | undefined;
    #firstDataTimer: TimerHandle | undefined;
    #watchdogTimer: TimerHandle | undefined;
    #generation = 0;
    #stopped = false;
    #retries = 0;
    #clockOffset = 0;
    #hasServerClock = false;
    #settled = false;
    #heardAt = 0;
    #pingMs = 0;
    #stalledReason: string | undefined;

    constructor(client: PocketTransport, clock: Clock = systemClock) {
        this.client = client;
        this.#clock = clock;
        this.state = {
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
            authGeneration: 0,
            presence: [],
            runningShells: [],
            seenAt: new Map(),
            sinceServer: clock.now(),
            missing: undefined,
            signIn: false,
            error: undefined,
            reconnectAttempt: 0,
        };
    }

    /** Record a newly started `!` / `!!` shell command so the TUI can display and stop it (finding 26). */
    trackRunningShell(shell: RunningShell): void {
        if (
            this.state.runningShells.some(
                (each) => each.sessionId === shell.sessionId && each.taskId === shell.taskId,
            )
        ) {
            return;
        }

        this.state.runningShells = [...this.state.runningShells, shell];
        this.onChange();
    }

    /** Return running shell tasks for `sessionId` (excluding expired tasks). */
    runningShellsFor(sessionId: number | undefined): RunningShell[] {
        if (sessionId === undefined) {
            return [];
        }

        const now = this.#clock.now();

        return this.state.runningShells.filter(
            (each) => each.sessionId === sessionId && now - each.startedAt < SHELL_PENDING_MS,
        );
    }

    /** Reconcile tracked running shell tasks against committed shell entries in `view` (including after reconnect). */
    #reconcileShells(view: SessionView, announceOutcome: boolean): void {
        if (this.state.runningShells.length === 0) {
            return;
        }

        const now = this.#clock.now();
        const completedByTask = new Map<
            number,
            { command: string; status: string; code?: number }
        >();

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

        for (const shell of this.state.runningShells) {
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

                    this.onNotice(`Shell finished: $ ${done.command} (${outcome})`);
                }

                continue;
            }

            if (now - shell.startedAt < SHELL_PENDING_MS) {
                kept.push(shell);
            }
        }

        this.state.runningShells = kept;
    }

    /** Current time on the server's clock (ms). */
    serverNow(): number {
        return this.#clock.now() + this.#clockOffset;
    }

    /** Record that the person looked at `session` now. */
    markSeen(session: number): void {
        this.state.seenAt.set(session, this.serverNow());
    }

    /**
     * True only when this stream is authenticated for a known person and holds a loaded `view` matching both
     * that person and `sessionId` (findings 37 & 38).
     */
    isSessionAuthenticated(sessionId: number | undefined): boolean {
        const state = this.state;

        return (
            !state.signIn &&
            state.me !== undefined &&
            state.me.id !== "" &&
            sessionId !== undefined &&
            state.session === sessionId &&
            state.view !== undefined &&
            state.view.id === sessionId &&
            state.viewPersonId === state.me.id
        );
    }

    /** Clear all person-scoped state immediately when identity is lost, reloaded, or changes (findings 18 & 37). */
    #clearAuthenticatedState(options: { clearModels?: boolean; signIn?: boolean } = {}): void {
        this.state.me = undefined;
        this.state.users = [];
        this.state.folderFavorites = [];
        this.state.sessions = [];
        this.state.sessionsLoaded = false;
        this.state.view = undefined;
        this.state.viewPersonId = undefined;
        this.state.presence = [];
        this.state.runningShells = [];
        this.state.seenAt.clear();
        this.state.missing = undefined;

        if (options.clearModels === true) {
            this.state.models = [];
        }

        if (options.signIn !== undefined) {
            this.state.signIn = options.signIn;
        }

        this.state.authGeneration++;
    }

    /** Show `session` (undefined: only the list): a new connection that names it. */
    open(session: number | undefined): void {
        this.state.session = session;
        this.state.missing = undefined;
        this.state.presence = [];

        if (session !== undefined) {
            this.markSeen(session);
        }

        if (this.state.view?.id !== session) {
            this.state.view = undefined;
            this.state.viewPersonId = undefined;
        }

        this.#connect();
    }

    /** Explicitly reconnect on demand (and optionally reload saved credentials after a 401; findings 18 & 37). */
    reconnect(options: { reloadCredentials?: boolean } = {}): void {
        if (this.#stopped) {
            return;
        }

        if (options.reloadCredentials === true) {
            this.client.reloadToken?.();
            // Finding 37: reloading credentials may switch to a different person; drop all prior identity state now.
            this.#clearAuthenticatedState({ clearModels: true, signIn: false });
        } else {
            this.state.signIn = false;
        }

        this.state.error = undefined;
        this.#retries = 0;
        this.#connect();
    }

    stop(): void {
        this.#stopped = true;
        this.#clearTimers();
        this.#abort?.abort();
    }

    #clearTimers(): void {
        if (this.#reconnectTimer !== undefined) {
            this.#clock.clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = undefined;
        }

        if (this.#firstDataTimer !== undefined) {
            this.#clock.clearTimeout(this.#firstDataTimer);
            this.#firstDataTimer = undefined;
        }

        if (this.#watchdogTimer !== undefined) {
            this.#clock.clearInterval(this.#watchdogTimer);
            this.#watchdogTimer = undefined;
        }
    }

    #startWatchdog(generation: number, abort: AbortController): void {
        if (this.#watchdogTimer !== undefined) {
            this.#clock.clearInterval(this.#watchdogTimer);
            this.#watchdogTimer = undefined;
        }

        if (this.#pingMs <= 0) {
            return;
        }

        const period = this.#pingMs;
        const checkInterval = Math.max(1000, Math.floor(period / 2));

        this.#watchdogTimer = this.#clock.setInterval(() => {
            if (generation !== this.#generation || this.#stopped) {
                return;
            }

            if (this.#clock.now() - this.#heardAt >= period * SILENT_MISSED_PINGS) {
                this.#stalledReason = "The connection went quiet; reconnecting…";
                abort.abort();
            }
        }, checkInterval);
        this.#watchdogTimer.unref?.();
    }

    #markReady(): void {
        if (this.#settled) {
            return;
        }

        this.#settled = true;

        if (this.#firstDataTimer !== undefined) {
            this.#clock.clearTimeout(this.#firstDataTimer);
            this.#firstDataTimer = undefined;
        }

        const reconnected = this.state.reconnectAttempt > 0;

        this.state.connection = "open";
        this.state.signIn = false;
        this.state.error = undefined;
        this.state.reconnectAttempt = 0;
        this.#retries = 0;

        if (reconnected) {
            this.onNotice("Reconnected.");
        }
    }

    #connect(): void {
        this.#clearTimers();
        this.#abort?.abort();
        const abort = new AbortController();
        const generation = ++this.#generation;

        this.#abort = abort;
        this.#settled = false;
        this.#heardAt = this.#clock.now();
        this.#stalledReason = undefined;
        this.state.connection = "connecting";

        // Finding 18: abort stalled streams that never deliver initial readiness (hello + first session view).
        const firstDataTimeout = Math.min(60_000, FIRST_DATA_MS * (this.#retries + 1));

        this.#firstDataTimer = this.#clock.setTimeout(() => {
            if (generation !== this.#generation || this.#stopped || this.#settled) {
                return;
            }

            this.#stalledReason = "Timed out waiting for the server stream.";
            abort.abort();
        }, firstDataTimeout);
        this.#firstDataTimer.unref?.();

        if (this.#pingMs > 0) {
            this.#startWatchdog(generation, abort);
        }

        this.onChange();
        void this.#run(generation, abort);
    }

    async #run(generation: number, abort: AbortController): Promise<void> {
        const current = () => generation === this.#generation && !this.#stopped;

        try {
            await this.client.listen(
                this.state.session,
                (event) => current() && this.#heard(event, generation, abort),
                abort.signal,
                this.protocol,
            );

            if (!current()) {
                return;
            }

            this.state.error = this.#stalledReason ?? "The server closed the connection.";
        } catch (error) {
            if (!current()) {
                return;
            }

            this.state.error = this.#stalledReason ?? (error as Error).message;

            if (error instanceof ApiError && error.status === 401) {
                // Findings 18 & 37: clear identity and all sensitive stale views/approvals on auth failure
                // and stop automatic retries.
                this.#clearAuthenticatedState({ clearModels: true, signIn: true });
            }
        }

        if (!current()) {
            return;
        }

        this.#clearTimers();
        this.state.connection = "closed";
        this.state.reconnectAttempt = this.#retries + 1;
        this.onChange();

        // Finding 18: do not retry the same rejected bearer indefinitely on 401; wait for explicit reconnect/reload.
        if (this.state.signIn) {
            return;
        }

        const wait = Math.min(10_000, 500 * 2 ** Math.min(this.#retries++, 5));

        this.#reconnectTimer = this.#clock.setTimeout(() => {
            this.#reconnectTimer = undefined;

            if (current()) {
                this.#connect();
            }
        }, wait);
        this.#reconnectTimer.unref?.();
    }

    #heard({ event, data }: ServerEvent, generation: number, abort: AbortController): void {
        const state = this.state;

        this.#heardAt = this.#clock.now();

        switch (event) {
            case "ping": {
                const every = Number((data as { every?: unknown } | null)?.every);

                if (Number.isFinite(every) && every > 0 && every !== this.#pingMs) {
                    this.#pingMs = every;
                    this.#startWatchdog(generation, abort);
                }

                // A bare ping proves liveness without triggering a full redraw.
                return;
            }

            case "hello": {
                const hello = data as {
                    user?: LiveState["me"];
                    users?: { id: string; name: string; role: string }[];
                    models?: ModelSummary[];
                    server?: ServerInfo;
                    folderFavorites?: string[];
                };
                const prevId = state.me?.id ?? "";
                const nextUser =
                    hello.user !== undefined &&
                    typeof hello.user.id === "string" &&
                    hello.user.id !== ""
                        ? hello.user
                        : undefined;
                const nextId = nextUser?.id ?? "";

                // Finding 37: clear all prior identity-scoped views/sessions/drafts on missing identity or person change.
                if (nextId === "" || (prevId !== "" && prevId !== nextId)) {
                    this.#clearAuthenticatedState({ clearModels: nextId === "" });
                }

                state.me = nextUser;

                if (state.view !== undefined && state.viewPersonId !== nextId) {
                    state.view = undefined;
                    state.viewPersonId = undefined;
                }

                if (Array.isArray(hello.users)) {
                    state.users = hello.users;
                }

                if (Array.isArray(hello.models)) {
                    state.models = hello.models;
                }

                if (hello.server !== undefined) {
                    state.server = hello.server;

                    if (typeof hello.server.now === "number") {
                        const firstConnect = !this.#hasServerClock;

                        this.#hasServerClock = true;
                        this.#clockOffset = hello.server.now - this.#clock.now();

                        if (firstConnect) {
                            state.sinceServer = hello.server.now;
                        }
                    }
                }

                if (Array.isArray(hello.folderFavorites)) {
                    state.folderFavorites = hello.folderFavorites;
                }

                state.signIn = false;

                // Finding 18: when viewing a session, wait for its first `view` or `missing` event before marking open.
                if (state.session === undefined) {
                    this.#markReady();
                }

                break;
            }

            case "models": {
                if (Array.isArray(data)) {
                    state.models = data as ModelSummary[];
                }

                break;
            }

            case "folder-favorites": {
                if (Array.isArray(data)) {
                    state.folderFavorites = data as string[];
                }

                break;
            }

            case "sessions":
                state.sessions = (data as SessionSummary[]).filter((each) => each.pip !== true);
                state.sessionsLoaded = true;
                break;

            case "presence": {
                const presence = data as { conversationId?: number; people?: PresencePerson[] };

                if (presence.conversationId === state.session && Array.isArray(presence.people)) {
                    state.presence = presence.people;
                }

                break;
            }

            case "view": {
                const view = data as ViewEvent;

                if (
                    view.conversation.id !== state.session ||
                    state.me === undefined ||
                    state.me.id === ""
                ) {
                    return;
                }

                const next = applyView(state.view, view);

                // A live message that does not fit what this client has: a new connection brings it whole.
                if (next === null) {
                    this.#connect();

                    return;
                }

                const wasReconnecting = state.reconnectAttempt > 0;

                state.view = next;
                state.viewPersonId = state.me.id;
                this.#reconcileShells(next, wasReconnecting || view.full);
                this.#markReady();
                this.markSeen(next.id);
                break;
            }

            case "missing": {
                const missing = data as { conversationId: number; message?: string };

                if (missing.conversationId === state.session) {
                    state.missing = missing.message ?? "That session is not there.";
                    state.view = undefined;
                    state.viewPersonId = undefined;
                    this.#markReady();
                }

                break;
            }

            case "notice": {
                const notice = data as { message?: unknown };

                if (typeof notice.message === "string") {
                    this.onNotice(notice.message);
                }

                return;
            }

            default:
                return;
        }

        this.onChange();
    }
}
