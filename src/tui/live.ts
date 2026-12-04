/**
 * pocket-tui's live connection: one event stream for the session it shows (or for the session list alone), connected
 * again after a break, and what its events build. The screen reads `state` and redraws on `onChange`.
 */
import { ApiError, type PocketTransport, type ServerEvent } from "./client.ts";
import { type Clock, systemClock, type TimerHandle } from "./clock.ts";
import {
    type CompletedShellInfo,
    createInitialLiveState,
    type ExtensionCommand,
    isSessionUnread,
    type LiveState,
    type ModelSummary,
    newestFirst,
    type PresencePerson,
    reconcileRunningShells,
    type RunningShell,
    type ServerInfo,
    type SessionSummary,
    SHELL_PENDING_MS,
} from "./live-types.ts";
import { Scope } from "./scope.ts";
import { applyView, type SessionView, type ViewEvent } from "./state.ts";

export {
    type ExtensionCommand,
    isSessionUnread,
    type LiveState,
    type ModelSummary,
    newestFirst,
    type PresencePerson,
    type RunningShell,
    type ServerInfo,
    type SessionSummary,
};

const FIRST_DATA_MS = 15_000;
const SILENT_MISSED_PINGS = 2.5;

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
    #viewGeneration = -1;
    #stopped = false;
    #retries = 0;
    #clockOffset = 0;
    #hasServerClock = false;
    #settled = false;
    #heardAt = 0;
    #pingMs = 0;
    #stalledReason: string | undefined;
    #completedShellsSession: number | undefined;
    #completedShells = new Map<number, CompletedShellInfo>();
    #authScope = this.#createAuthScope();
    #sessionScope: Scope = this.#authScope.child();

    constructor(client: PocketTransport, clock: Clock = systemClock) {
        this.client = client;
        this.#clock = clock;
        this.state = createInitialLiveState(clock.now());
    }

    #createAuthScope(): Scope {
        const scope = new Scope(undefined, (error) => {
            // Finding 77: a current-generation REST 401 retires the local identity like a stream 401.
            if (scope === this.#authScope && error instanceof ApiError && error.status === 401) {
                this.#clearTimers();
                this.#abort?.abort();
                this.#clearAuthenticatedState({ clearModels: true, signIn: true });
                this.state.connection = "closed";
                this.state.error = error.message || "Sign in again.";
                this.onChange();
            }
        });

        return scope;
    }

    /** Scope for the current authenticated person (closed on 401, reload, person switch, or stop). */
    get authScope(): Scope {
        return this.#authScope;
    }

    /** Scope for the current (auth generation, open session); child of `authScope`. */
    get scope(): Scope {
        return this.#sessionScope;
    }

    #resetScopes(auth: boolean): void {
        (auth ? this.#authScope : this.#sessionScope).close();

        if (auth) {
            this.#authScope = this.#createAuthScope();
        }

        this.#sessionScope = this.#authScope.child();
    }

    #clearCompletedShells(): void {
        this.#completedShellsSession = undefined;
        this.#completedShells.clear();
    }

    /** Record a newly started `!` / `!!` shell command so the TUI can display and stop it (findings 26 & 56). */
    trackRunningShell(shell: Omit<RunningShell, "startedAt"> & { startedAt?: number }): void {
        if (
            (this.#completedShellsSession === shell.sessionId &&
                this.#completedShells.has(shell.taskId)) ||
            this.state.runningShells.some(
                (each) => each.sessionId === shell.sessionId && each.taskId === shell.taskId,
            )
        ) {
            return;
        }

        // Finding 56: always stamp startedAt with the same local clock used for TTL checks.
        this.state.runningShells = [
            ...this.state.runningShells,
            { ...shell, startedAt: shell.startedAt ?? this.#clock.now() },
        ];
        this.onChange();
    }

    /** Current local monotonic-ish clock time (ms), used for local TTL checks (finding 56). */
    localNow(): number {
        return this.#clock.now();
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

    #reconcileShells(view: SessionView, event: ViewEvent, announceOutcome: boolean): void {
        const source =
            event.full === true || this.#completedShellsSession !== view.id
                ? ((this.#completedShellsSession = view.id),
                  this.#completedShells.clear(),
                  view.entries.values())
                : event.entries;

        for (const entry of source) {
            if (entry.kind === "shell" && entry.taskId !== undefined) {
                this.#completedShells.set(entry.taskId, {
                    command: entry.command,
                    status: entry.status,
                    ...(entry.code === undefined ? {} : { code: entry.code }),
                });
            }
        }

        if (this.state.runningShells.length === 0) {
            return;
        }

        const { kept, notices } = reconcileRunningShells(
            this.state.runningShells,
            view.id,
            this.#completedShells,
            this.#clock.now(),
            announceOutcome,
        );

        this.state.runningShells = kept;

        for (const notice of notices) {
            this.onNotice(notice);
        }
    }

    /** Current time on the server's clock (ms). */
    serverNow(): number {
        return this.#clock.now() + this.#clockOffset;
    }

    /** Record that the person looked at `session` now. */
    markSeen(session: number): void {
        this.state.seenAt.set(session, this.serverNow());
    }

    /** True only when the current open stream holds an authenticated `view` for `sessionId` (findings 37, 38, 66). */
    isSessionAuthenticated(sessionId: number | undefined): boolean {
        const s = this.state;

        return (
            !s.signIn &&
            s.connection === "open" &&
            this.#viewGeneration === this.#generation &&
            Boolean(s.me?.id) &&
            sessionId !== undefined &&
            s.session === sessionId &&
            s.view?.id === sessionId &&
            s.viewPersonId === s.me!.id
        );
    }

    /** Clear all person-scoped state immediately when identity is lost, reloaded, or changes (findings 18, 37, 67). */
    #clearAuthenticatedState(options: { clearModels?: boolean; signIn?: boolean } = {}): void {
        const { session, models, sinceServer, authGeneration, signIn } = this.state;

        Object.assign(this.state, createInitialLiveState(sinceServer), {
            session,
            models: options.clearModels === true ? [] : models,
            signIn: options.signIn ?? signIn,
            authGeneration: authGeneration + 1,
            connection: this.state.connection,
            error: this.state.error,
            reconnectAttempt: this.state.reconnectAttempt,
        });
        this.#viewGeneration = -1;
        this.#clearCompletedShells();
        this.#resetScopes(true);
    }

    /** Show `session` (undefined: only the list): a new connection that names it. */
    open(session: number | undefined): void {
        this.#resetScopes(false);
        this.#viewGeneration = -1;
        this.state.session = session;
        this.state.missing = undefined;
        this.state.presence = [];

        if (session !== undefined) {
            this.markSeen(session);
        }

        if (this.state.view?.id !== session) {
            this.state.view = undefined;
            this.state.viewPersonId = undefined;
            this.#clearCompletedShells();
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
        this.#authScope.close();
        this.#clearTimers();
        this.#abort?.abort();
    }

    #clearTimers(): void {
        if (this.#reconnectTimer !== undefined) {
            this.#clock.clearTimeout(this.#reconnectTimer);
        }

        if (this.#firstDataTimer !== undefined) {
            this.#clock.clearTimeout(this.#firstDataTimer);
        }

        if (this.#watchdogTimer !== undefined) {
            this.#clock.clearInterval(this.#watchdogTimer);
        }

        this.#reconnectTimer = this.#firstDataTimer = this.#watchdogTimer = undefined;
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
                    typeof hello.user?.id === "string" && hello.user.id !== ""
                        ? hello.user
                        : undefined;
                const nextId = nextUser?.id ?? "";

                // Finding 37: clear all prior identity-scoped views/sessions/drafts on missing identity or person change.
                if (nextId === "" || (prevId !== "" && prevId !== nextId)) {
                    this.#clearAuthenticatedState({ clearModels: nextId === "" });
                }

                state.me = nextUser;

                if (state.view !== undefined && state.viewPersonId !== nextId) {
                    state.view = state.viewPersonId = undefined;
                    this.#viewGeneration = -1;
                }

                state.users = Array.isArray(hello.users) ? hello.users : state.users;
                state.models = Array.isArray(hello.models) ? hello.models : state.models;
                state.folderFavorites = Array.isArray(hello.folderFavorites)
                    ? hello.folderFavorites
                    : state.folderFavorites;

                if (hello.server !== undefined) {
                    state.server = hello.server;

                    if (typeof hello.server.now === "number") {
                        if (!this.#hasServerClock) {
                            this.#hasServerClock = true;
                            state.sinceServer = hello.server.now;
                        }

                        this.#clockOffset = hello.server.now - this.#clock.now();
                    }
                }

                state.signIn = false;

                if (state.session === undefined) {
                    this.#markReady();
                }

                break;
            }

            case "models":
                if (Array.isArray(data)) {
                    state.models = data as ModelSummary[];
                }

                break;

            case "folder-favorites":
                if (Array.isArray(data)) {
                    state.folderFavorites = data as string[];
                }

                break;

            case "sessions":
                state.sessions = (data as SessionSummary[]).filter((each) => each.pip !== true);
                state.sessionsLoaded = true;
                break;

            case "presence": {
                const p = data as { conversationId?: number; people?: PresencePerson[] };

                if (p.conversationId === state.session && Array.isArray(p.people)) {
                    state.presence = p.people;
                }

                break;
            }

            case "view": {
                const view = data as ViewEvent;

                if (view.conversation.id !== state.session || !state.me?.id) {
                    return;
                }

                const next = applyView(state.view, view);

                if (next === null) {
                    this.#connect();

                    return;
                }

                const wasReconnecting = state.reconnectAttempt > 0;

                state.view = next;
                state.viewPersonId = state.me.id;
                this.#viewGeneration = generation;
                this.#reconcileShells(next, view, wasReconnecting || view.full);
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
                    this.#viewGeneration = -1;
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
