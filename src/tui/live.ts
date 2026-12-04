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
    models: ModelSummary[];
    server: ServerInfo | undefined;
    folderFavorites: string[];
    sessions: SessionSummary[];
    sessionsLoaded: boolean;
    /** The session asked for, and its view once it came. */
    session: number | undefined;
    view: SessionView | undefined;
    /** Live presence (who is here and typing) for the open session. */
    presence: PresencePerson[];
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
            models: [],
            server: undefined,
            folderFavorites: [],
            sessions: [],
            sessionsLoaded: false,
            session: undefined,
            view: undefined,
            presence: [],
            seenAt: new Map(),
            sinceServer: clock.now(),
            missing: undefined,
            signIn: false,
            error: undefined,
            reconnectAttempt: 0,
        };
    }

    /** Current time on the server's clock (ms). */
    serverNow(): number {
        return this.#clock.now() + this.#clockOffset;
    }

    /** Record that the person looked at `session` now. */
    markSeen(session: number): void {
        this.state.seenAt.set(session, this.serverNow());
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
        }

        this.#connect();
    }

    /** Explicitly reconnect on demand (and optionally reload saved credentials after a 401; finding 18). */
    reconnect(options: { reloadCredentials?: boolean } = {}): void {
        if (this.#stopped) {
            return;
        }

        if (options.reloadCredentials === true) {
            this.client.reloadToken?.();
        }

        this.state.signIn = false;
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
                // Finding 18: clear sensitive stale views/approvals on auth failure and stop automatic retries.
                this.state.signIn = true;
                this.state.view = undefined;
                this.state.presence = [];
                this.state.sessions = [];
                this.state.sessionsLoaded = false;
                this.state.missing = undefined;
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
                    user: LiveState["me"];
                    models?: ModelSummary[];
                    server?: ServerInfo;
                    folderFavorites?: string[];
                };

                state.me = hello.user;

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

                if (view.conversation.id !== state.session) {
                    return;
                }

                const next = applyView(state.view, view);

                // A live message that does not fit what this client has: a new connection brings it whole.
                if (next === null) {
                    this.#connect();

                    return;
                }

                state.view = next;
                this.#markReady();
                this.markSeen(next.id);
                break;
            }

            case "missing": {
                const missing = data as { conversationId: number; message?: string };

                if (missing.conversationId === state.session) {
                    state.missing = missing.message ?? "That session is not there.";
                    state.view = undefined;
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
