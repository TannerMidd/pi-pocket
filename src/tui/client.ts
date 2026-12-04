/**
 * pocket-tui's connection to a Pi Pocket server: the `/api` calls the web app makes (`web/api-client.js`), signed in
 * with `Authorization: Bearer`, and the live events of `/api/events` as one tab gets them. The token goes only in that
 * header: never in an address, a log, or an error.
 */
import { randomUUID } from "node:crypto";
import { EventParser, redeemInvite, tokenOfLoginLink, type ServerEvent } from "./sse.ts";

export { EventParser, redeemInvite, tokenOfLoginLink, type ServerEvent };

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
export type PocketTransport = Pick<
    PocketClient,
    | "base"
    | "tab"
    | "api"
    | "listen"
    | "submit"
    | "stop"
    | "answer"
    | "createSession"
    | "updateSession"
    | "listFolders"
    | "folderFavorites"
    | "configure"
    | "withdrawQueued"
    | "editQueued"
    | "moveQueued"
    | "heldAction"
    | "runShell"
    | "stopShell"
    | "prompts"
    | "extensionCommand"
    | "files"
    | "compact"
    | "reset"
    | "setPlan"
    | "setInstructions"
    | "setGoal"
    | "loadEarlier"
    | "backgroundTasks"
    | "backgroundOutput"
    | "stopBackgroundTask"
    | "setTyping"
    | "uploadFile"
> & {
    reloadToken?: () => boolean;
};

/**
 * Validate that a send/command response carries the expected server receipt key (finding 14, matching `web/actions.js`).
 * Missing receipts throw `ApiError(0, ...)` (outcome unknown) so retries preserve the same `requestId`.
 */
function requireReceipt<T>(answer: unknown, key: string): T {
    if (
        answer === null ||
        typeof answer !== "object" ||
        (answer as Record<string, unknown>)[key] === undefined
    ) {
        throw new ApiError(0, "The answer could not be read. Send it again: it goes once.");
    }

    return answer as T;
}

/** A Pi Pocket server, and the token pocket-tui signs in with. */
export class PocketClient {
    readonly base: string;
    #token: string;
    readonly #loadToken: (() => string | undefined) | undefined;
    /** This client as one tab: the same for each connection it makes, as a browser tab keeps its id. */
    readonly tab: string = randomUUID();

    constructor(
        base: string,
        token: string,
        options: { loadToken?: () => string | undefined } = {},
    ) {
        this.base = base.replace(/\/+$/, "");
        this.#token = token;
        this.#loadToken = options.loadToken;
    }

    /** Reload the bearer token from saved credentials after a 401 and external `pocket-tui login` (finding 18). */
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

    /** Call `/api/<path>`: a GET without `body`, a POST with one. Throws `ApiError` with the server's message. */
    async api<T = unknown>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
        let response: Response;

        try {
            response = await fetch(`${this.base}/api/${path}`, {
                method: body === undefined ? "GET" : "POST",
                headers: this.#headers(
                    body === undefined ? {} : { "content-type": "application/json" },
                ),
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                ...(signal === undefined ? {} : { signal }),
            });
        } catch (error) {
            if ((error as Error).name === "AbortError") {
                throw error;
            }

            throw new ApiError(0, `Cannot reach ${this.base}.`);
        }

        const text = await response.text();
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

        // Finding 14: an unreadable HTTP 200 (e.g. proxy sign-in HTML or truncated JSON) is NEVER a valid success.
        if (parseFailed) {
            throw new ApiError(0, "The server's response could not be read.");
        }

        return data as T;
    }

    /**
     * Hear `/api/events` for `session` (none: the session list only), calling `onEvent` for each event, until the stream
     * ends or `signal` aborts. Resolves when it ends; throws `ApiError` when the server refuses it (401: sign in again).
     */
    async listen(
        session: number | undefined,
        onEvent: (event: ServerEvent) => void,
        signal: AbortSignal,
        protocol = 3,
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
    ): Promise<{ submissionId: number }> {
        const answer = await this.api(`c/${session}/submit`, {
            text,
            requestId,
            ...(options.mode === undefined ? {} : { mode: options.mode }),
            ...(options.attachments === undefined || options.attachments.length === 0
                ? {}
                : { attachments: options.attachments }),
            ...(options.inlineFiles === undefined ? {} : { inlineFiles: options.inlineFiles }),
        });

        return requireReceipt<{ submissionId: number }>(answer, "submissionId");
    }

    /** Stop the run in `session`. */
    stop(session: number): Promise<unknown> {
        return this.api(`c/${session}/abort`, {});
    }

    /** Allow or decline a call that waits, or answer an ask's card with `values`. */
    answer(id: string, allow: boolean, values?: Record<string, string>): Promise<unknown> {
        const path = id.split("/").map(encodeURIComponent).join("/");

        return this.api(`approvals/${path}`, {
            allow,
            source: "app",
            ...(values === undefined ? {} : { values }),
        });
    }

    /** Start a new session in `cwd` (same route as the web app's New session sheet). */
    createSession(options: {
        cwd?: string;
        title?: string;
        worktree?: boolean;
    }): Promise<{ id: number; title?: string; cwd: string }> {
        return this.api("sessions", options);
    }

    /** Rename or archive/unarchive a session. */
    updateSession(
        session: number,
        patch: { title?: string; archived?: boolean },
    ): Promise<{ ok: boolean; repeating?: number }> {
        return this.api(`sessions/${session}`, patch);
    }

    /** Browse folders and fetch recent folders from the server. */
    listFolders(path?: string, hidden = false): Promise<FolderListing> {
        const params = new URLSearchParams();

        if (path !== undefined && path !== "") {
            params.set("path", path);
        }

        if (hidden) {
            params.set("hidden", "1");
        }

        const qs = params.toString();

        return this.api(`fs${qs === "" ? "" : `?${qs}`}`);
    }

    /** Fetch this person's favorite folders. */
    folderFavorites(): Promise<string[]> {
        return this.api("folder-favorites");
    }

    /** Change model, thinking level, or folder for `session`. */
    configure(
        session: number,
        patch: {
            model?: { provider: string; modelId: string };
            thinkingLevel?: string;
            cwd?: string;
        },
    ): Promise<unknown> {
        return this.api(`c/${session}/configure`, patch);
    }

    /** Withdraw a queued message from `session`. */
    withdrawQueued(session: number, submissionId: number): Promise<unknown> {
        return this.api(`c/${session}/withdraw`, { submissionId });
    }

    /** Pull a queued message back into the composer for editing. */
    editQueued(
        session: number,
        submissionId: number,
    ): Promise<{ text: string; attachments?: UploadedAttachment[] }> {
        return this.api(`c/${session}/edit-queued`, { submissionId });
    }

    /** Change a queued message's delivery mode (`steer` or `followUp`). */
    moveQueued(
        session: number,
        submissionId: number,
        mode: "steer" | "followUp",
    ): Promise<unknown> {
        return this.api(`c/${session}/move`, { submissionId, mode });
    }

    /** Act on messages held by a Stop (`send`, `drop`, or `edit`). */
    heldAction(
        session: number,
        action: "send" | "drop" | "edit",
        key?: string,
    ): Promise<{ text?: string; attachments?: UploadedAttachment[]; sent?: number; ok?: boolean }> {
        return this.api(`c/${session}/held`, {
            action,
            ...(key === undefined ? {} : { key }),
        });
    }

    /** Run a `!` (context: true) or `!!` (context: false) shell command in `session`. */
    async runShell(
        session: number,
        command: string,
        context: boolean,
        requestId: string = randomUUID(),
    ): Promise<{ taskId: number }> {
        const answer = await this.api(`c/${session}/shell`, { command, context, requestId });

        return requireReceipt<{ taskId: number }>(answer, "taskId");
    }

    /** Stop a running `!` / `!!` shell task in `session` (finding 26: distinct from stopping Pi). */
    stopShell(session: number, taskId: number): Promise<{ ok: boolean }> {
        return this.api(`c/${session}/shell/${taskId}/stop`, {});
    }

    /** Fetch prompt templates and skills for `session`. */
    prompts(
        session: number,
    ): Promise<{ name: string; description: string; argumentHint?: string; skill?: boolean }[]> {
        return this.api(`c/${session}/prompts`);
    }

    /** Run an extension slash command in `session` (finding 15: sends `commandId` and checks `taskId` receipt). */
    async extensionCommand(
        session: number,
        commandId: string,
        args: string,
        requestId: string = randomUUID(),
    ): Promise<{ taskId: number; type?: string; level?: string; message?: string }> {
        const answer = await this.api(`c/${session}/extension-commands`, {
            commandId,
            args,
            requestId,
        });

        return requireReceipt<{ taskId: number; type?: string; level?: string; message?: string }>(
            answer,
            "taskId",
        );
    }

    /** Fetch files in `session`'s folder for `@` mention completion. */
    files(
        session: number,
        since?: string,
    ): Promise<{ files?: string[]; truncated?: boolean; version: string; same?: boolean }> {
        const qs = since === undefined ? "" : `?since=${encodeURIComponent(since)}`;

        return this.api(`c/${session}/files${qs}`);
    }

    /** Compact the session context. */
    compact(session: number, instructions?: string): Promise<unknown> {
        return this.api(`c/${session}/compact`, instructions === undefined ? {} : { instructions });
    }

    /** Start a fresh context in `session`. */
    reset(session: number, note?: string): Promise<unknown> {
        return this.api(`c/${session}/reset`, note === undefined ? {} : { note });
    }

    /** Toggle plan mode in `session`. */
    setPlan(session: number, on: boolean): Promise<unknown> {
        return this.api(`c/${session}/plan`, { on });
    }

    /** Set session instructions for Pi. */
    setInstructions(session: number, text: string): Promise<unknown> {
        return this.api(`c/${session}/instructions`, { text });
    }

    /** Set a `/until` goal check command. */
    setGoal(session: number, command: string): Promise<unknown> {
        return this.api(`c/${session}/goal`, { command });
    }

    /** Load earlier entries of the active context before `before` (protocol 4/5 paging). */
    loadEarlier(session: number, before: number, rows = 80): Promise<unknown[]> {
        return this.api(`c/${session}/context?before=${before}&rows=${rows}`);
    }

    /** List background tasks in `session`. */
    backgroundTasks(session: number): Promise<{ tasks: BackgroundTask[] }> {
        return this.api(`c/${session}/background`);
    }

    /** Read output of a background task in `session`. */
    backgroundOutput(
        session: number,
        taskId: string,
        chars = 3000,
    ): Promise<{ text: string; from: number; to: number; skipped?: boolean }> {
        return this.api(
            `c/${session}/background/${encodeURIComponent(taskId)}/output?chars=${chars}`,
        );
    }

    /** Stop a running background task in `session`. */
    stopBackgroundTask(session: number, taskId: string | number): Promise<{ ok: boolean }> {
        return this.api(`c/${session}/background/${encodeURIComponent(String(taskId))}/stop`, {});
    }

    /** Report typing indicator (`"pi"` or `null`) for `session`. */
    setTyping(session: number, where: "pi" | null): Promise<{ ok: boolean }> {
        return this.api(`c/${session}/typing`, { where });
    }

    /** Upload a local file as an attachment for `session`. */
    async uploadFile(
        session: number,
        name: string,
        bytes: Uint8Array,
        mime = "application/octet-stream",
        signal?: AbortSignal,
    ): Promise<UploadedAttachment> {
        let response: Response;

        try {
            response = await fetch(
                `${this.base}/api/c/${session}/upload?name=${encodeURIComponent(name)}`,
                {
                    method: "POST",
                    headers: this.#headers({ "content-type": mime }),
                    body: Buffer.from(bytes),
                    ...(signal === undefined ? {} : { signal }),
                },
            );
        } catch (error) {
            if ((error as Error).name === "AbortError") {
                throw error;
            }

            throw new ApiError(0, `Cannot reach ${this.base}.`);
        }

        const text = await response.text();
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

        if (parseFailed) {
            throw new ApiError(0, "The server's upload response could not be read.");
        }

        return data as UploadedAttachment;
    }
}
