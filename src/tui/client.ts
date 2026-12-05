/**
 * pocket-tui's connection to a Pi Pocket server: the `/api` calls the web app makes (`web/api-client.js`), signed in
 * with `Authorization: Bearer`, and the live events of `/api/events` as one tab gets them. The token goes only in that
 * header: never in an address, a log, or an error.
 */
import { randomUUID } from "node:crypto";
import { defined } from "./format.ts";
import { EventParser, type ServerEvent } from "./sse.ts";

export class ApiError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

/** One directory listing returned by `GET /api/fs`. */
export interface FolderListing {
    path: string;
    parent: string | null;
    home: string;
    dirs: { name: string; path: string }[];
    recent: string[];
    drives?: string[];
}

/** One uploaded file attachment returned by `POST /api/c/:id/upload`. */
export interface UploadedAttachment {
    id: string;
    name: string;
    mime: string;
    size: number;
    path: string;
    sha256?: string;
}

/** One background task returned by `GET /api/c/:id/background`. */
export interface BackgroundTask {
    id: string;
    taskId?: number;
    command: string;
    cwd: string;
    status: string;
    outcome?: string;
    code: number | null;
    notify?: boolean;
    startedAt: number;
    endedAt: number | null;
}

/** Structural transport contract implemented by `PocketClient` and fake test clients. */
export type PocketTransport = Omit<PocketClient, "reloadToken"> & {
    reloadToken?: () => boolean;
};

/**
 * Validate that a send/command response carries a valid numeric server receipt key (matching `web/actions.js`).
 * Missing, null, or non-numeric receipts throw `ApiError(0, ...)` (outcome unknown) so retries preserve `requestId`.
 */
function requireReceipt<T>(answer: unknown, key: string): T {
    const value =
        answer !== null && typeof answer === "object"
            ? (answer as Record<string, unknown>)[key]
            : undefined;

    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new ApiError(0, "The answer could not be read. Send it again: it goes once.");
    }

    return answer as T;
}

/** Default client-side timeout for REST requests so dead connections never hold a send lock for minutes. */
export const DEFAULT_REST_TIMEOUT_MS = 30_000;

/** A Pi Pocket server, and the token pocket-tui signs in with. */
export class PocketClient {
    readonly base: string;
    #token: string;
    readonly #loadToken: (() => string | undefined) | undefined;
    readonly #timeoutMs: number;
    /** This client as one tab: the same for each connection it makes, as a browser tab keeps its id. */
    readonly tab: string = randomUUID();

    constructor(
        base: string,
        token: string,
        options: { loadToken?: () => string | undefined; timeoutMs?: number } = {},
    ) {
        this.base = base.replace(/\/+$/, "");
        this.#token = token;
        this.#loadToken = options.loadToken;
        this.#timeoutMs = options.timeoutMs ?? DEFAULT_REST_TIMEOUT_MS;
    }

    /** Reload the bearer token from saved credentials after a 401 and external `pocket-tui login`. */
    reloadToken(): boolean {
        if (this.#loadToken === undefined) {
            return false;
        }

        try {
            const fresh = this.#loadToken();

            if (fresh !== undefined && fresh !== "") {
                this.#token = fresh;

                return true;
            }
        } catch {
            // Credential file unavailable or invalid.
        }

        return false;
    }

    #headers(extra: Record<string, string> = {}): Record<string, string> {
        return { authorization: `Bearer ${this.#token}`, "x-pocket": "1", ...extra };
    }

    async #requestJson<T>(url: string, init: RequestInit, parseErrorMessage: string): Promise<T> {
        const callerSignal = init.signal ?? undefined;
        const timeout = new AbortController();
        let timedOut = false;
        const timer =
            this.#timeoutMs > 0
                ? setTimeout(() => {
                      timedOut = true;
                      timeout.abort();
                  }, this.#timeoutMs)
                : undefined;

        timer?.unref?.();

        const signal =
            callerSignal === undefined
                ? timeout.signal
                : AbortSignal.any([callerSignal, timeout.signal]);

        let response: Response;
        let text: string;

        try {
            response = await fetch(url, { ...init, signal });
            text = await response.text();
        } catch (error) {
            if (timedOut) {
                throw new ApiError(0, `Request to ${this.base} timed out.`);
            }

            if (callerSignal?.aborted || (error as Error).name === "AbortError") {
                throw error;
            }

            throw new ApiError(0, `Cannot reach ${this.base}.`);
        } finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }

        let data: unknown = {};
        let parseFailed = false;

        try {
            data = text === "" ? {} : JSON.parse(text);
        } catch {
            parseFailed = true;
            data = { error: `HTTP ${response.status}` };
        }

        if (!response.ok) {
            const message = (data as { error?: unknown }).error;

            throw new ApiError(
                response.status,
                typeof message === "string" ? message : `HTTP ${response.status}`,
            );
        }

        // An unreadable HTTP 200 (e.g. proxy sign-in HTML or truncated JSON) is NEVER a valid success.
        if (parseFailed) {
            throw new ApiError(0, parseErrorMessage);
        }

        return data as T;
    }

    /** Call `/api/<path>`: a GET without `body`, a POST with one. Throws `ApiError` with the server's message. */
    async api<T = unknown>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
        return this.#requestJson<T>(
            `${this.base}/api/${path}`,
            {
                method: body === undefined ? "GET" : "POST",
                headers: this.#headers(
                    body === undefined ? {} : { "content-type": "application/json" },
                ),
                ...defined({
                    body: body === undefined ? undefined : JSON.stringify(body),
                    signal,
                }),
            },
            "The server's response could not be read.",
        );
    }

    /**
     * Hear `/api/events` for `session` (none: the session list only), calling `onEvent` for each event, until the stream
     * ends or `signal` aborts. Resolves when it ends; throws `ApiError` when the server refuses it (401: sign in again).
     */
    async listen(
        session: number | undefined,
        onEvent: (event: ServerEvent) => void,
        signal: AbortSignal,
        protocol = 6,
    ): Promise<void> {
        const query = `tab=${encodeURIComponent(this.tab)}&p=${protocol}${session === undefined ? "" : `&c=${session}`}`;
        let response: Response;

        try {
            response = await fetch(`${this.base}/api/events?${query}`, {
                headers: this.#headers({
                    accept: "text/event-stream",
                    // Each event must come at once; a compressed stream adds nothing a terminal needs.
                    "accept-encoding": "identity",
                }),
                signal,
            });
        } catch (error) {
            if ((error as Error).name === "AbortError") {
                return;
            }

            throw new ApiError(0, `Cannot reach ${this.base}.`);
        }

        if (!response.ok || response.body === null) {
            const text = await response.text().catch(() => "");
            let message = `HTTP ${response.status}`;

            try {
                message = String((JSON.parse(text) as { error?: unknown }).error ?? message);
            } catch {
                // Not JSON.
            }

            throw new ApiError(response.status, message);
        }

        const parser = new EventParser();
        const decoder = new TextDecoder();

        try {
            for await (const chunk of response.body) {
                for (const event of parser.push(decoder.decode(chunk, { stream: true }))) {
                    onEvent(event);
                }
            }
        } catch (error) {
            if ((error as Error).name !== "AbortError" && !signal.aborted) {
                throw new ApiError(0, `The connection to ${this.base} broke.`);
            }
        }
    }

    /** Send a message to Pi in `session`. Each call has its own request id, so a retry of the same call is sent once. */
    async submit(
        session: number,
        text: string,
        requestId: string = randomUUID(),
        options: {
            mode?: "steer" | "followUp" | "interrupt";
            attachments?: UploadedAttachment[];
            inlineFiles?: boolean;
        } = {},
        signal?: AbortSignal,
    ): Promise<{ submissionId: number }> {
        const answer = await this.api(
            `c/${session}/submit`,
            {
                text,
                requestId,
                ...defined({ mode: options.mode, inlineFiles: options.inlineFiles }),
                ...(options.attachments === undefined || options.attachments.length === 0
                    ? {}
                    : { attachments: options.attachments }),
            },
            signal,
        );

        return requireReceipt<{ submissionId: number }>(answer, "submissionId");
    }

    /** Stop the run in `session`. */
    stop(session: number, signal?: AbortSignal): Promise<unknown> {
        return this.api(`c/${session}/abort`, {}, signal);
    }

    /** Allow or decline a call that waits, or answer an ask's card with `values`. */
    answer(
        id: string,
        allow: boolean,
        values?: Record<string, string>,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const path = id.split("/").map(encodeURIComponent).join("/");

        return this.api(
            `approvals/${path}`,
            { allow, source: "app", ...defined({ values }) },
            signal,
        );
    }

    /** Start a new session in `cwd` (same route as the web app's New session sheet). */
    createSession(
        options: {
            cwd?: string;
            title?: string;
            worktree?: boolean;
        },
        signal?: AbortSignal,
    ): Promise<{ id: number; title?: string; cwd: string }> {
        return this.api("sessions", options, signal);
    }

    /** Rename or archive/unarchive a session. */
    updateSession(
        session: number,
        patch: { title?: string; archived?: boolean },
        signal?: AbortSignal,
    ): Promise<{ ok: boolean; repeating?: number }> {
        return this.api(`sessions/${session}`, patch, signal);
    }

    /** Browse folders and fetch recent folders from the server. */
    listFolders(path?: string, hidden = false, signal?: AbortSignal): Promise<FolderListing> {
        const params = new URLSearchParams();

        if (path !== undefined && path !== "") {
            params.set("path", path);
        }

        if (hidden) {
            params.set("hidden", "1");
        }

        const qs = params.toString();

        return this.api(`fs${qs === "" ? "" : `?${qs}`}`, undefined, signal);
    }

    /** Change model, thinking level, or folder for `session`. */
    configure(
        session: number,
        patch: {
            model?: { provider: string; modelId: string };
            thinkingLevel?: string;
            cwd?: string;
        },
        signal?: AbortSignal,
    ): Promise<unknown> {
        return this.api(`c/${session}/configure`, patch, signal);
    }

    /** Withdraw a queued message from `session`. */
    withdrawQueued(session: number, submissionId: number, signal?: AbortSignal): Promise<unknown> {
        return this.api(`c/${session}/withdraw`, { submissionId }, signal);
    }

    /** Pull a queued message back into the composer for editing. */
    editQueued(
        session: number,
        submissionId: number,
        signal?: AbortSignal,
    ): Promise<{ text: string; attachments?: UploadedAttachment[] }> {
        return this.api(`c/${session}/edit-queued`, { submissionId }, signal);
    }

    /** Change a queued message's delivery mode (`steer` or `followUp`). */
    moveQueued(
        session: number,
        submissionId: number,
        mode: "steer" | "followUp",
        signal?: AbortSignal,
    ): Promise<unknown> {
        return this.api(`c/${session}/move`, { submissionId, mode }, signal);
    }

    /** Act on messages held by a Stop (`send`, `drop`, or `edit`). */
    heldAction(
        session: number,
        action: "send" | "drop" | "edit",
        key?: string,
        signal?: AbortSignal,
    ): Promise<{ text?: string; attachments?: UploadedAttachment[]; sent?: number; ok?: boolean }> {
        return this.api(`c/${session}/held`, { action, ...defined({ key }) }, signal);
    }

    /** Run a `!` (context: true) or `!!` (context: false) shell command in `session`. */
    async runShell(
        session: number,
        command: string,
        context: boolean,
        requestId: string = randomUUID(),
        signal?: AbortSignal,
    ): Promise<{ taskId: number }> {
        const answer = await this.api(
            `c/${session}/shell`,
            { command, context, requestId },
            signal,
        );

        return requireReceipt<{ taskId: number }>(answer, "taskId");
    }

    /** Stop a running `!` / `!!` shell task in `session` (distinct from stopping Pi). */
    stopShell(session: number, taskId: number, signal?: AbortSignal): Promise<{ ok: boolean }> {
        return this.api(`c/${session}/shell/${taskId}/stop`, {}, signal);
    }

    /** Fetch prompt templates and skills for `session`. */
    prompts(
        session: number,
        signal?: AbortSignal,
    ): Promise<{ name: string; description: string; argumentHint?: string; skill?: boolean }[]> {
        return this.api(`c/${session}/prompts`, undefined, signal);
    }

    /** Run an extension slash command in `session` (sends `commandId` and checks `taskId` receipt). */
    async extensionCommand(
        session: number,
        commandId: string,
        args: string,
        requestId: string = randomUUID(),
        signal?: AbortSignal,
    ): Promise<{ taskId: number; type?: string; level?: string; message?: string }> {
        const answer = await this.api(
            `c/${session}/extension-commands`,
            {
                commandId,
                args,
                requestId,
            },
            signal,
        );

        return requireReceipt<{ taskId: number; type?: string; level?: string; message?: string }>(
            answer,
            "taskId",
        );
    }

    /** Fetch files in `session`'s folder for `@` mention completion. */
    files(
        session: number,
        since?: string,
        signal?: AbortSignal,
    ): Promise<{ files?: string[]; truncated?: boolean; version: string; same?: boolean }> {
        const qs = since === undefined ? "" : `?since=${encodeURIComponent(since)}`;

        return this.api(`c/${session}/files${qs}`, undefined, signal);
    }

    /** Compact the session context. */
    compact(session: number, instructions?: string, signal?: AbortSignal): Promise<unknown> {
        return this.api(
            `c/${session}/compact`,
            instructions === undefined ? {} : { instructions },
            signal,
        );
    }

    /** Start a fresh context in `session`. */
    reset(session: number, note?: string, signal?: AbortSignal): Promise<unknown> {
        return this.api(`c/${session}/reset`, note === undefined ? {} : { note }, signal);
    }

    /** Toggle plan mode in `session`. */
    setPlan(session: number, on: boolean, signal?: AbortSignal): Promise<unknown> {
        return this.api(`c/${session}/plan`, { on }, signal);
    }

    /** Set session instructions for Pi. */
    setInstructions(session: number, text: string, signal?: AbortSignal): Promise<unknown> {
        return this.api(`c/${session}/instructions`, { text }, signal);
    }

    /** Set a `/until` goal check command. */
    setGoal(session: number, command: string, signal?: AbortSignal): Promise<unknown> {
        return this.api(`c/${session}/goal`, { command }, signal);
    }

    /** Load earlier entries of the active context before `before` (protocol 4+ paging). */
    loadEarlier(
        session: number,
        before: number,
        rows = 80,
        signal?: AbortSignal,
    ): Promise<unknown[]> {
        return this.api(`c/${session}/context?before=${before}&rows=${rows}`, undefined, signal);
    }

    /** List background tasks in `session`. */
    backgroundTasks(session: number, signal?: AbortSignal): Promise<{ tasks: BackgroundTask[] }> {
        return this.api(`c/${session}/background`, undefined, signal);
    }

    /** Read output of a background task in `session`. */
    backgroundOutput(
        session: number,
        taskId: string,
        chars = 3000,
        signal?: AbortSignal,
    ): Promise<{ text: string; from: number; to: number; skipped?: boolean }> {
        return this.api(
            `c/${session}/background/${encodeURIComponent(taskId)}/output?chars=${chars}`,
            undefined,
            signal,
        );
    }

    /** Stop a running background task in `session`. */
    stopBackgroundTask(
        session: number,
        taskId: string | number,
        signal?: AbortSignal,
    ): Promise<{ ok: boolean }> {
        return this.api(
            `c/${session}/background/${encodeURIComponent(String(taskId))}/stop`,
            {},
            signal,
        );
    }

    /** Report typing indicator (`"pi"` or `null`) for `session`. */
    setTyping(session: number, where: "pi" | null, signal?: AbortSignal): Promise<{ ok: boolean }> {
        return this.api(`c/${session}/typing`, { where }, signal);
    }

    /** Upload a local file as an attachment for `session`. */
    async uploadFile(
        session: number,
        name: string,
        bytes: Uint8Array,
        mime = "application/octet-stream",
        signal?: AbortSignal,
    ): Promise<UploadedAttachment> {
        return this.#requestJson<UploadedAttachment>(
            `${this.base}/api/c/${session}/upload?name=${encodeURIComponent(name)}`,
            {
                method: "POST",
                headers: this.#headers({ "content-type": mime }),
                body: Buffer.from(bytes),
                ...defined({ signal }),
            },
            "The server's upload response could not be read.",
        );
    }
}
