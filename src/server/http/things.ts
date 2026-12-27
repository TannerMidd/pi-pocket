/**
 * `/api/things`: Saved Widget Things over HTTP: listing/search, create/update/delete, immutable versions and edits,
 * grants, read-only shares, one-use signed frame addresses, shared state deltas, ephemeral presence, error reports,
 * sends into a conversation, and each Thing's live SSE stream.
 */
import { HttpError } from "../errors.ts";
import { ThingHub } from "../thing-hub.ts";
import { isThingId, MAX_HTML_BYTES, MAX_STATE_BYTES } from "../things.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

const PING_MS = 15_000;
// JSON can encode a single ASCII byte as six bytes. Edits can carry both the old and new HTML.
const HTML_BODY = 6 * MAX_HTML_BYTES + 64 * 1024;
const STATE_BODY = 6 * MAX_STATE_BYTES + 256 * 1024;

function checkedThingId(value: string | undefined): string {
    if (!isThingId(value)) {
        throw new HttpError(404, "No such thing");
    }

    return value;
}

/** Hold events until the initial snapshot, then only while the socket is blocked. */
class StreamWriter {
    readonly #response: ApiRequest["response"];
    readonly #allowed: () => boolean;
    readonly #pending: { text: string; bytes: number; revision?: number }[] = [];
    #bytes = 0;
    #stall?: NodeJS.Timeout;
    #started = false;
    closed = false;

    constructor(response: ApiRequest["response"], allowed: () => boolean) {
        this.#response = response;
        this.#allowed = allowed;
    }

    send(event: string, data: unknown): boolean {
        const response = this.#response;

        if (this.closed || response.writableEnded || response.destroyed) {
            return false;
        }

        const text = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        const bytes = Buffer.byteLength(text);

        if (
            this.#pending.length >= 256 ||
            this.#bytes + bytes + response.writableLength > ThingHub.maxBacklogBytes
        ) {
            this.close(true);

            return false;
        }

        if (event === "ready") {
            const { state } = data as { state: { revision: number } };

            this.#started = true;
            this.#pending.unshift({ text, bytes });

            for (let i = this.#pending.length - 1; i > 0; i--) {
                const frame = this.#pending[i]!;

                if (frame.revision !== undefined && frame.revision <= state.revision) {
                    this.#bytes -= frame.bytes;
                    this.#pending.splice(i, 1);
                }
            }
        } else {
            this.#pending.push({
                text,
                bytes,
                ...(event === "state" ? { revision: (data as { revision: number }).revision } : {}),
            });
        }

        this.#bytes += bytes;
        this.#flush();

        return !this.closed;
    }

    #drain = () => {
        clearTimeout(this.#stall);
        this.#stall = undefined;

        if (!this.#allowed()) {
            this.close(true);

            return;
        }

        this.#flush();
    };

    #flush(): void {
        if (!this.#started || this.#stall || this.closed) {
            return;
        }

        try {
            while (this.#pending.length > 0) {
                const frame = this.#pending.shift()!;

                this.#bytes -= frame.bytes;

                if (!this.#response.write(frame.text)) {
                    this.#response.once("drain", this.#drain);
                    this.#stall = setTimeout(() => this.close(true), 30_000);
                    this.#stall.unref?.();
                    break;
                }
            }
        } catch {
            this.close(true);
        }
    }

    close(destroy = false): void {
        if (this.closed) {
            return;
        }

        this.closed = true;
        clearTimeout(this.#stall);
        this.#response.off("drain", this.#drain);
        this.#pending.length = 0;

        if (destroy || this.#stall || !this.#started) {
            this.#response.destroy();
        } else {
            this.#response.end();
        }
    }
}

async function thingStream(api: ApiRequest, thingId: string): Promise<void> {
    const { app, request, response, url, user } = api;
    const access = () => app.things.liveAccess(thingId, user.id);
    const opened = access();

    if (!opened) {
        throw new HttpError(404, "No such thing");
    }

    const client = url.searchParams.get("client") ?? "";

    if (client !== "" && !/^[A-Za-z0-9_-]{1,64}$/.test(client)) {
        throw new HttpError(400, "client is 1 to 64 letters, digits, _ or -");
    }

    const writer = new StreamWriter(response, () => !!access());
    const connection = app.things.addStream(thingId, opened.user, opened.access.role, {
        thingId,
        userId: user.id,
        role: opened.access.role,
        send: (event, data) => writer.send(event, data),
        close: () => writer.close(),
    });
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
        clearInterval(timer);
        writer.close(true);
        app.things.hub.remove(connection);
    };

    request.once("close", cleanup);
    response.once("close", cleanup);
    response.once("error", cleanup);

    try {
        const state = await app.things.getState(opened.user, thingId);
        const live = access();

        if (!live || writer.closed) {
            cleanup();

            return;
        }

        response.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no",
        });
        response.flushHeaders?.();

        if (
            !writer.send("ready", {
                thingId,
                role: live.access.role,
                state,
                version: live.record.newestVersion,
                presence: app.things.hub.people(thingId),
            })
        ) {
            cleanup();

            return;
        }
    } catch (error) {
        cleanup();

        if (response.destroyed) {
            return;
        }

        throw error;
    }

    timer = setInterval(() => {
        if (!access()) {
            app.things.hub.closeConnection(connection, "closed", { reason: "forbidden" });
        } else if (!writer.send("ping", { every: PING_MS })) {
            cleanup();
        }
    }, PING_MS);
    timer.unref?.();
}

/** Routes under `/api/things` (`parts` is the path after `things`). */
export async function thingsRoutes(api: ApiRequest, parts: string[]): Promise<void> {
    const { app, request, response, url, user } = api;
    const method = request.method ?? "GET";
    const [rawId, sub, detail, fourth] = parts;

    if (rawId === undefined) {
        if (method === "GET") {
            const limit =
                url.searchParams.get("limit") === null ? 50 : Number(url.searchParams.get("limit"));
            const listed = await app.things.list(user, {
                q: url.searchParams.get("q"),
                kind: url.searchParams.get("kind"),
                scope: url.searchParams.get("scope"),
                owner: url.searchParams.get("owner"),
                cursor: url.searchParams.get("cursor"),
                limit: Number.isFinite(limit) ? limit : 50,
            });

            return json(response, 200, listed);
        }

        if (method === "POST") {
            const body = await readJson<Record<string, unknown>>(request, HTML_BODY);
            const created = await app.things.create(user, body);

            return json(response, 201, created);
        }

        throw new HttpError(405, "That route takes GET or POST");
    }

    const thingId = checkedThingId(rawId);

    if (sub === undefined) {
        if (method === "GET") {
            const withHtml = url.searchParams.get("html") === "1";

            return json(response, 200, await app.things.get(user, thingId, { html: withHtml }));
        }

        if (method === "PATCH") {
            const body = await readJson<Record<string, unknown>>(request);

            return json(response, 200, { thing: await app.things.update(user, thingId, body) });
        }

        if (method === "DELETE") {
            const removed = await app.things.remove(user, thingId);

            return json(response, 200, { ok: true, ...removed });
        }

        throw new HttpError(405, "That route takes GET, PATCH, or DELETE");
    }

    if (sub === "versions") {
        if (detail === undefined) {
            if (method === "GET") {
                return json(response, 200, {
                    items: await app.things.listVersions(user, thingId),
                });
            }

            if (method === "POST") {
                const body = await readJson<Record<string, unknown>>(request, 2 * HTML_BODY);
                const version = await app.things.writeVersion(user, thingId, body);

                return json(response, 201, { version });
            }

            throw new HttpError(405, "That route takes GET or POST");
        }

        if (fourth === undefined && method === "GET") {
            const read = await app.things.readVersion(user, thingId, detail);
            const { html, ...version } = read;

            return json(response, 200, { version, html });
        }

        throw new HttpError(404, "Not found");
    }

    if (sub === "grants") {
        if (detail === undefined && method === "GET") {
            return json(response, 200, { items: await app.things.listGrants(user, thingId) });
        }

        if (detail !== undefined && fourth === undefined && method === "PUT") {
            const body = await readJson<{ role?: unknown }>(request);
            const set = await app.things.setGrant(user, thingId, detail, body.role);

            return json(response, 200, set);
        }

        if (detail !== undefined && fourth === undefined && method === "DELETE") {
            await app.things.removeGrant(user, thingId, detail);

            return json(response, 200, { ok: true });
        }

        throw new HttpError(405, "That route takes GET, PUT, or DELETE");
    }

    if (sub === "shares") {
        if (detail === undefined && method === "GET") {
            return json(response, 200, { items: await app.things.listShares(user, thingId) });
        }

        if (detail === undefined && method === "POST") {
            const body = await readJson<{ version?: unknown; hours?: unknown }>(request);
            const share = await app.things.createShare(user, thingId, body);

            return json(response, 201, { share });
        }

        if (detail !== undefined && fourth === undefined && method === "DELETE") {
            await app.things.revokeShare(user, thingId, detail);

            return json(response, 200, { ok: true });
        }

        throw new HttpError(405, "That route takes GET, POST, or DELETE");
    }

    if (sub === "frame" && detail === undefined && method === "POST") {
        const body = await readJson<{ version?: unknown }>(request);

        return json(response, 200, await app.things.frameTicket(user, thingId, body.version));
    }

    if (sub === "state" && detail === undefined) {
        if (method === "GET") {
            return json(response, 200, await app.things.getState(user, thingId));
        }

        if (method === "POST") {
            const body = await readJson<{
                ops?: unknown;
                expectedRevision?: unknown;
                requestId?: unknown;
            }>(request, STATE_BODY);

            return json(response, 200, await app.things.changeState(user, thingId, body));
        }

        throw new HttpError(405, "That route takes GET or POST");
    }

    // Only a person in the app allows a widget to read live data: no tool, page, or public link comes here.
    if (sub === "live" && detail === undefined) {
        if (method === "PUT") {
            await app.widgetLive.allow(user, thingId, await readJson(request));
        } else if (method === "DELETE") {
            await app.widgetLive.refuse(user, thingId);
        } else {
            throw new HttpError(405, "That route takes PUT or DELETE");
        }

        return json(response, 200, { ok: true });
    }

    if (sub === "stream" && detail === undefined && method === "GET") {
        return thingStream(api, thingId);
    }

    if (sub === "presence" && detail === undefined) {
        if (method === "GET") {
            return json(response, 200, { people: await app.things.people(user, thingId) });
        }

        if (method === "POST") {
            const body = await readJson<{ value?: unknown; client?: unknown }>(request);

            await app.things.setPresence(
                user,
                thingId,
                body.value === undefined ? null : body.value,
            );

            return json(response, 200, { ok: true });
        }

        if (method === "DELETE") {
            await app.things.setPresence(user, thingId, null);

            return json(response, 200, { ok: true });
        }

        throw new HttpError(405, "That route takes GET, POST, or DELETE");
    }

    if (sub === "errors" && detail === undefined && method === "POST") {
        const body = await readJson<{ version?: unknown; errors?: unknown }>(request);
        const reported = await app.things.reportErrors(user, thingId, body);

        return json(response, 200, { kept: reported.kept });
    }

    if (sub === "send" && detail === undefined && method === "POST") {
        const body = await readJson<{
            conversationId?: unknown;
            version?: unknown;
            requestId?: unknown;
            json?: unknown;
            value?: unknown;
        }>(request);

        return json(response, 200, await app.things.send(user, thingId, body));
    }

    throw new HttpError(404, "Not found");
}
