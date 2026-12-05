/**
 * pocket-tui's live connection: one event stream for the session it shows (or for the session list alone), connected
 * again after a break, and what its events build. The screen reads `state` and redraws on `onChange`.
 */
import { ApiError, type PocketTransport, type ServerEvent } from "./client.ts";
import { type Clock, systemClock } from "./clock.ts";
import {
    applyHelloMetadata,
    type CompletedShellInfo,
    createInitialLiveState,
    type HelloPayload,
    indexCompletedShells,
    type LiveRequestHandlers,
    type LiveState,
    type ModelSummary,
    type PresencePerson,
    reconcileRunningShells,
    type RunningShell,
    type SessionSummary,
    SHELL_PENDING_MS,
} from "./live-types.ts";
import { Scope } from "./scope.ts";
import { applyView, type SessionView, type ViewEvent } from "./state.ts";

export {
    type ExtensionCommand,
    isSessionUnread,
    type LiveRequestHandlers,
    type LiveState,
    type ModelSummary,
    newestFirst,
    type PresencePerson,
    type RunningShell,
    type ServerInfo,
    type SessionSummary,
} from "./live-types.ts";

const FIRST_DATA_MS = 15_000;
const SILENT_MISSED_PINGS = 2.5;

export class Live {
    readonly client: PocketTransport;
    readonly #clock: Clock;
    readonly state: LiveState;
    /** Protocol version sent to `/api/events` (6 = paged newest-first, light initial entries, incremental `orderFrom`). */
    protocol = 6;
    /** Called after each change of `state`, on first login, and with a notice the server sent. */
    onChange: () => void = () => {};
    onNotice: (text: string) => void = () => {};
    onFirstAuth: (personId: string) => void = () => {};
    readonly #authScopeListeners = new Set<(scope: Scope) => void>();
    readonly #sessionScopeListeners = new Set<(scope: Scope) => void>();
    #streamScope: Scope | undefined;
    #viewStream: Scope | undefined;
    #clearFirstData: (() => void) | undefined;
    #stopWatchdog: (() => void) | undefined;
    #stopped = false;
    #everAuthenticated = false;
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

    get stopped(): boolean {
        return this.#stopped;
    }

    #createAuthScope(): Scope {
        const scope = new Scope(undefined, (error) => {
            if (scope === this.#authScope && error instanceof ApiError && error.status === 401) {
                this.#streamScope?.close();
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

    /** Scope for the current (person, open session); child of `authScope`. */
    get scope(): Scope {
        return this.#sessionScope;
    }

    /** Subscribe to the current and every subsequent `authScope` to attach `scope.onClose(...)` resets. */
    onAuthScope(fn: (scope: Scope) => void): () => void {
        this.#authScopeListeners.add(fn);
        fn(this.#authScope);

        return () => this.#authScopeListeners.delete(fn);
    }

    /** Subscribe to the current and every subsequent session `scope` to attach `scope.onClose(...)` resets. */
    onSessionScope(fn: (scope: Scope) => void): () => void {
        this.#sessionScopeListeners.add(fn);
        fn(this.#sessionScope);

        return () => this.#sessionScopeListeners.delete(fn);
    }

    /**
     * Run a mutation under `authScope` (or a child scope), applying durable state while the request scope stays alive
     * and running UI feedback only while the session scope active at call time stays alive.
     */
    async request<T, A = void>(
        work: (signal: AbortSignal) => Promise<T>,
        handlers: LiveRequestHandlers<T, A>,
    ): Promise<void> {
        const requestScope = handlers.scope ?? this.#authScope;
        const uiScope = this.#sessionScope;
        const res = await requestScope.call(work);

        if (res === undefined) {
            return;
        }

        const applied = handlers.apply?.(res) as A;

        if (uiScope.alive) {
            handlers.feedback?.(res, applied);
        }

        handlers.finally?.();
    }

    #resetScopes(auth: boolean): void {
        (auth ? this.#authScope : this.#sessionScope).close();

        if (auth) {
            this.#authScope = this.#createAuthScope();
            this.#authScopeListeners.forEach((fn) => fn(this.#authScope));
        }

        this.#sessionScope = this.#authScope.child();
        this.#sessionScopeListeners.forEach((fn) => fn(this.#sessionScope));
    }

    #clearCompletedShells(): void {
        this.#completedShellsSession = undefined;
        this.#completedShells.clear();
    }

    /** Record a newly started `!` / `!!` shell command so the TUI can display and stop it. */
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

        this.state.runningShells = [
            ...this.state.runningShells,
            { ...shell, startedAt: shell.startedAt ?? this.#clock.now() },
        ];
        this.onChange();
    }

    /** Current local monotonic-ish clock time (ms), used for local TTL checks. */
    localNow(): number {
        return this.#clock.now();
    }

    /** Return running shell tasks for `sessionId` (excluding expired tasks). */
    runningShellsFor(sessionId: number | undefined): RunningShell[] {
        const now = this.#clock.now();

        return sessionId === undefined
            ? []
            : this.state.runningShells.filter(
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

        indexCompletedShells(source, this.#completedShells);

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
        notices.forEach((notice) => this.onNotice(notice));
    }

    /** Current time on the server's clock (ms). */
    serverNow(): number {
        return this.#clock.now() + this.#clockOffset;
    }

    /** Record that the person looked at `session` now. */
    markSeen(session: number): void {
        this.state.seenAt.set(session, this.serverNow());
    }

    /** True only when the current open stream holds an authenticated `view` for `sessionId`. */
    isSessionAuthenticated(sessionId: number | undefined): boolean {
        const s = this.state;

        return (
            !s.signIn &&
            s.connection === "open" &&
            this.#streamScope !== undefined &&
            this.#streamScope.alive &&
            this.#viewStream === this.#streamScope &&
            Boolean(s.me?.id) &&
            sessionId !== undefined &&
            s.session === sessionId &&
            s.view?.id === sessionId &&
            s.viewPersonId === s.me!.id
        );
    }

    /** Clear all person-scoped state immediately when identity is lost, reloaded, or changes. */
    #clearAuthenticatedState(options: { clearModels?: boolean; signIn?: boolean } = {}): void {
        const { session, models, sinceServer, signIn } = this.state;

        Object.assign(this.state, createInitialLiveState(sinceServer), {
            session,
            models: options.clearModels === true ? [] : models,
            signIn: options.signIn ?? signIn,
            connection: this.state.connection,
            error: this.state.error,
            reconnectAttempt: this.state.reconnectAttempt,
        });
        this.#viewStream = undefined;
        this.#clearCompletedShells();
        this.#resetScopes(true);
    }

    /** Show `session` (undefined: only the list): a new connection that names it. */
    open(session: number | undefined): void {
        this.#resetScopes(false);
        this.#viewStream = undefined;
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

    /** Explicitly reconnect on demand (and optionally reload saved credentials after a 401). */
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
        this.#streamScope?.close();
        this.#authScope.close();
    }

    #scopeTimer(scope: Scope, interval: boolean, fn: () => void, ms: number): () => void {
        const timer = interval ? this.#clock.setInterval(fn, ms) : this.#clock.setTimeout(fn, ms);
        const clear = () =>
            interval ? this.#clock.clearInterval(timer) : this.#clock.clearTimeout(timer);

        timer.unref?.();
        const unsub = scope.onClose(clear);

        return () => {
            unsub();
            clear();
        };
    }

    #startWatchdog(fetchScope: Scope): void {
        this.#stopWatchdog?.();
        this.#stopWatchdog = undefined;

        if (this.#pingMs <= 0 || !fetchScope.alive) {
            return;
        }

        const period = this.#pingMs;

        this.#stopWatchdog = this.#scopeTimer(
            fetchScope,
            true,
            () => {
                if (this.#clock.now() - this.#heardAt >= period * SILENT_MISSED_PINGS) {
                    this.#stalledReason = "The connection went quiet; reconnecting…";
                    fetchScope.close();
                }
            },
            Math.max(1000, Math.floor(period / 2)),
        );
    }

    #markReady(): void {
        if (this.#settled) {
            return;
        }

        this.#settled = true;
        this.#clearFirstData?.();
        this.#clearFirstData = undefined;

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
        this.#streamScope?.close();

        if (this.#stopped) {
            return;
        }

        const streamScope = new Scope();
        const fetchScope = streamScope.child();

        this.#streamScope = streamScope;
        this.#settled = false;
        this.#heardAt = this.#clock.now();
        this.#stalledReason = undefined;
        this.state.connection = "connecting";

        // Abort stalled streams that never deliver initial readiness (hello + first session view).
        this.#clearFirstData = this.#scopeTimer(
            fetchScope,
            false,
            () => {
                if (!this.#settled) {
                    this.#stalledReason = "Timed out waiting for the server stream.";
                    fetchScope.close();
                }
            },
            Math.min(60_000, FIRST_DATA_MS * (this.#retries + 1)),
        );

        if (this.#pingMs > 0) {
            this.#startWatchdog(fetchScope);
        }

        this.onChange();
        void this.#run(streamScope, fetchScope);
    }

    async #run(streamScope: Scope, fetchScope: Scope): Promise<void> {
        try {
            await this.client.listen(
                this.state.session,
                (event) => fetchScope.alive && this.#heard(event, streamScope, fetchScope),
                fetchScope.signal,
                this.protocol,
            );

            if (!streamScope.alive) {
                return;
            }

            this.state.error = this.#stalledReason ?? "The server closed the connection.";
        } catch (error) {
            if (!streamScope.alive) {
                return;
            }

            this.state.error = this.#stalledReason ?? (error as Error).message;

            if (error instanceof ApiError && error.status === 401) {
                this.#clearAuthenticatedState({ clearModels: true, signIn: true });
            }
        }

        fetchScope.close();

        if (!streamScope.alive) {
            return;
        }

        this.state.connection = "closed";
        this.state.reconnectAttempt = this.#retries + 1;
        this.onChange();

        if (this.state.signIn) {
            return;
        }

        const wait = Math.min(10_000, 500 * 2 ** Math.min(this.#retries++, 5));

        this.#scopeTimer(streamScope, false, () => streamScope.alive && this.#connect(), wait);
    }

    #heard({ event, data }: ServerEvent, streamScope: Scope, fetchScope: Scope): void {
        const state = this.state;

        this.#heardAt = this.#clock.now();

        switch (event) {
            case "ping": {
                const every = Number((data as { every?: unknown } | null)?.every);

                if (Number.isFinite(every) && every > 0 && every !== this.#pingMs) {
                    this.#pingMs = every;
                    this.#startWatchdog(fetchScope);
                }

                return;
            }

            case "hello": {
                const hello = data as HelloPayload;
                const prevId = state.me?.id ?? "";
                const nextUser =
                    typeof hello.user?.id === "string" && hello.user.id !== ""
                        ? hello.user
                        : undefined;
                const nextId = nextUser?.id ?? "";

                if (
                    nextId === "" ||
                    (prevId !== "" && prevId !== nextId) ||
                    (prevId === "" && this.#everAuthenticated)
                ) {
                    this.#clearAuthenticatedState({ clearModels: nextId === "" });
                } else if (nextId !== "") {
                    this.#everAuthenticated = true;
                    this.onFirstAuth(nextId);
                }

                state.me = nextUser;

                if (state.view !== undefined && state.viewPersonId !== nextId) {
                    state.view = state.viewPersonId = undefined;
                    this.#viewStream = undefined;
                }

                const sync = applyHelloMetadata(
                    state,
                    hello,
                    this.#clock.now(),
                    this.#hasServerClock,
                );

                this.#hasServerClock = sync.hasServerClock;
                this.#clockOffset = sync.clockOffset ?? this.#clockOffset;
                state.signIn = false;

                if (state.session === undefined) {
                    this.#markReady();
                }

                break;
            }

            case "models":
            case "folder-favorites":
                if (Array.isArray(data)) {
                    if (event === "models") {
                        state.models = data as ModelSummary[];
                    } else {
                        state.folderFavorites = data as string[];
                    }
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
                this.#viewStream = streamScope;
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
                    this.#viewStream = undefined;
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
