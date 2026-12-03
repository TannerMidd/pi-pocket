/**
 * pocket-tui's live connection: one event stream for the session it shows (or for the session list alone), connected
 * again after a break, and what its events build. The screen reads `state` and redraws on `onChange`.
 */
import { ApiError, type PocketClient, type ServerEvent } from "./client.ts";
import { applyView, type SessionView, type ViewEvent } from "./state.ts";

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
    pip?: boolean;
}

export interface LiveState {
    connection: "connecting" | "open" | "closed";
    /** Who the server says this is. */
    me: { id: string; name: string; role: string } | undefined;
    sessions: SessionSummary[];
    sessionsLoaded: boolean;
    /** The session asked for, and its view once it came. */
    session: number | undefined;
    view: SessionView | undefined;
    /** Why the session cannot be shown, from the server. */
    missing: string | undefined;
    /** The server refused the token. */
    signIn: boolean;
    /** The last connection error, for the header. */
    error: string | undefined;
}

/** The newest first: the session list as the picker shows it. */
export function newestFirst(sessions: readonly SessionSummary[]): SessionSummary[] {
    return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id);
}

export class Live {
    readonly client: PocketClient;
    readonly state: LiveState = {
        connection: "connecting",
        me: undefined,
        sessions: [],
        sessionsLoaded: false,
        session: undefined,
        view: undefined,
        missing: undefined,
        signIn: false,
        error: undefined,
    };
    /** Called after each change of `state`, and with a notice the server sent. */
    onChange: () => void = () => {};
    onNotice: (text: string) => void = () => {};
    #abort: AbortController | undefined;
    #generation = 0;
    #stopped = false;
    #retries = 0;

    constructor(client: PocketClient) {
        this.client = client;
    }

    /** Show `session` (undefined: only the list): a new connection that names it. */
    open(session: number | undefined): void {
        this.state.session = session;
        this.state.missing = undefined;

        if (this.state.view?.id !== session) {
            this.state.view = undefined;
        }

        this.#connect();
    }

    stop(): void {
        this.#stopped = true;
        this.#abort?.abort();
    }

    #connect(): void {
        this.#abort?.abort();
        const abort = new AbortController();
        const generation = ++this.#generation;

        this.#abort = abort;
        this.state.connection = "connecting";
        this.onChange();
        void this.#run(generation, abort);
    }

    async #run(generation: number, abort: AbortController): Promise<void> {
        const current = () => generation === this.#generation && !this.#stopped;

        try {
            await this.client.listen(
                this.state.session,
                (event) => current() && this.#heard(event),
                abort.signal,
            );

            if (!current()) {
                return;
            }

            this.state.error = "The server closed the connection.";
        } catch (error) {
            if (!current()) {
                return;
            }

            this.state.error = (error as Error).message;

            if (error instanceof ApiError && error.status === 401) {
                this.state.signIn = true;
            }
        }

        this.state.connection = "closed";
        this.onChange();
        // A refused sign-in waits longer: someone has to sign in again, or the server has to start.
        const wait = this.state.signIn
            ? 30_000
            : Math.min(10_000, 500 * 2 ** Math.min(this.#retries++, 5));

        setTimeout(() => current() && this.#connect(), wait).unref();
    }

    #heard({ event, data }: ServerEvent): void {
        const state = this.state;

        switch (event) {
            case "ping":
                break;

            case "hello": {
                const hello = data as { user: LiveState["me"] };

                state.me = hello.user;
                state.connection = "open";
                state.signIn = false;
                state.error = undefined;
                this.#retries = 0;
                break;
            }

            case "sessions":
                state.sessions = (data as SessionSummary[]).filter((each) => each.pip !== true);
                state.sessionsLoaded = true;
                break;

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
                break;
            }

            case "missing": {
                const missing = data as { conversationId: number; message?: string };

                if (missing.conversationId === state.session) {
                    state.missing = missing.message ?? "That session is not there.";
                    state.view = undefined;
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
