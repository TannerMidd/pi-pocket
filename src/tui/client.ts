/**
 * pocket-tui's connection to a Pi Pocket server: the `/api` calls the web app makes (`web/api-client.js`), signed in
 * with `Authorization: Bearer`, and the live events of `/api/events` as one tab gets them. The token goes only in that
 * header: never in an address, a log, or an error.
 */
import { randomUUID } from "node:crypto";

export class ApiError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

/** One server-sent event. */
export interface ServerEvent {
    event: string;
    data: unknown;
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

/**
 * Reads an event stream (`text/event-stream`) as its chunks come: each `push` gives the events its text completed.
 * Comments, `retry`, and `id` lines are skipped; an event's `data` is JSON, and one that is not is skipped.
 */
export class EventParser {
    #rest = "";
    #event = "message";
    #data: string[] = [];

    push(text: string): ServerEvent[] {
        const out: ServerEvent[] = [];
        const lines = (this.#rest + text).split(/\r\n|\r|\n/);

        this.#rest = lines.pop() ?? "";

        for (const line of lines) {
            if (line === "") {
                if (this.#data.length > 0) {
                    try {
                        out.push({ event: this.#event, data: JSON.parse(this.#data.join("\n")) });
                    } catch {
                        // Not JSON: nothing pocket-tui reads.
                    }
                }

                this.#event = "message";
                this.#data = [];
                continue;
            }

            if (line.startsWith(":")) {
                continue;
            }

            const colon = line.indexOf(":");
            const field = colon === -1 ? line : line.slice(0, colon);
            let value = colon === -1 ? "" : line.slice(colon + 1);

            if (value.startsWith(" ")) {
                value = value.slice(1);
            }

            if (field === "event") {
                this.#event = value;
            } else if (field === "data") {
                this.#data.push(value);
            }
        }

        return out;
    }
}

/** A Pi Pocket server, and the token pocket-tui signs in with. */
export class PocketClient {
    readonly base: string;
    readonly #token: string;
    /** This client as one tab: the same for each connection it makes, as a browser tab keeps its id. */
    readonly tab = randomUUID();

    constructor(base: string, token: string) {
        this.base = base.replace(/\/+$/, "");
        this.#token = token;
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

        try {
            data = text === "" ? {} : JSON.parse(text);
        } catch {
            data = { error: `HTTP ${response.status}` };
        }

        if (!response.ok) {
            const message = (data as { error?: unknown }).error;

            throw new ApiError(
                response.status,
                typeof message === "string" ? message : `HTTP ${response.status}`,
            );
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
    submit(
        session: number,
        text: string,
        requestId = randomUUID(),
        options: {
            mode?: "steer" | "followUp" | "interrupt";
            attachments?: UploadedAttachment[];
            inlineFiles?: boolean;
        } = {},
    ): Promise<unknown> {
        return this.api(`c/${session}/submit`, {
            text,
            requestId,
            ...(options.mode === undefined ? {} : { mode: options.mode }),
            ...(options.attachments === undefined || options.attachments.length === 0
                ? {}
                : { attachments: options.attachments }),
            ...(options.inlineFiles === undefined ? {} : { inlineFiles: options.inlineFiles }),
        });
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

    /** Upload a local file as an attachment for `session`. */
    async uploadFile(
        session: number,
        name: string,
        bytes: Uint8Array,
        mime = "application/octet-stream",
    ): Promise<UploadedAttachment> {
        let response: Response;

        try {
            response = await fetch(
                `${this.base}/api/c/${session}/upload?name=${encodeURIComponent(name)}`,
                {
                    method: "POST",
                    headers: this.#headers({ "content-type": mime }),
                    body: Buffer.from(bytes),
                },
            );
        } catch {
            throw new ApiError(0, `Cannot reach ${this.base}.`);
        }

        const text = await response.text();
        let data: unknown = {};

        try {
            data = text === "" ? {} : JSON.parse(text);
        } catch {
            data = { error: `HTTP ${response.status}` };
        }

        if (!response.ok) {
            const message = (data as { error?: unknown }).error;

            throw new ApiError(
                response.status,
                typeof message === "string" ? message : `HTTP ${response.status}`,
            );
        }

        return data as UploadedAttachment;
    }
}

/**
 * Redeem an invite link (`/join/<code>`) for a token, as the invite page's form does: the server answers with the
 * sign-in cookie, whose value is the token. `name` is the name the new person gets (an owner invite keeps the owner's).
 */
export async function redeemInvite(link: URL, name: string): Promise<string> {
    const match = /^\/join\/([A-Za-z0-9]+)\/?$/.exec(link.pathname);

    if (match === null) {
        throw new Error("That is not an invite link: it has no /join/<code>.");
    }

    const response = await fetch(new URL(`/join/${match[1]}`, link.origin), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name }).toString(),
        redirect: "manual",
    });

    if (response.status === 410) {
        throw new Error("The invite expired, or was used already. Ask for a new one.");
    }

    for (const cookie of response.headers.getSetCookie()) {
        const found = /^pocket_auth=([^;]*)/.exec(cookie);

        if (found !== null && found[1] !== "") {
            return decodeURIComponent(found[1]!);
        }
    }

    throw new Error(`The server did not sign this device in (HTTP ${response.status}).`);
}

/** The token in a sign-in link (`/login?token=…`), as the server prints it at start. */
export function tokenOfLoginLink(link: URL): string | undefined {
    return link.pathname === "/login" ? (link.searchParams.get("token") ?? undefined) : undefined;
}
