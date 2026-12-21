/**
 * `/api/things`: Saved Widget Things over HTTP: listing/search, create/update/delete, immutable versions and edits,
 * grants, read-only shares, one-use signed frame addresses, shared state deltas, ephemeral presence, error reports,
 * sends into a conversation, and each Thing's live SSE stream.
 */
import { HttpError } from "../errors.ts";
import { ThingHub } from "../thing-hub.ts";
import { isThingId } from "../things.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

const PING_MS = 15_000;

function checkedThingId(value: string | undefined): string {
    if (!isThingId(value)) {
        throw new HttpError(404, "No such thing");
    }

    return value;
}

/** One SSE stream for a person on a Thing: initial snapshot, live events, presence, pings, and access checks. */
async function thingStream(api: ApiRequest, thingId: string): Promise<void> {
    const { app, request, response, url, user } = api;
    const fresh = app.config.userById(user.id);

    if (fresh === undefined) {
        throw new HttpError(401, "Sign in first");
    }

    const opened = await app.things.get(fresh, thingId);
    const client = (url.searchParams.get("client") ?? "").slice(0, 64);

    if (client !== "" && !/^[A-Za-z0-9_-]{1,64}$/.test(client)) {
        throw new HttpError(400, "client is 1 to 64 letters, digits, _ or -");
    }

    let alive = true;
    let started = false;
    const queued: { event: string; data: unknown }[] = [];

    const writeFrame = (event: string, data: unknown): boolean => {
        if (!alive || response.writableEnded || response.destroyed) {
            return false;
        }

        if (response.writableLength > ThingHub.maxBacklogBytes) {
            return false;
        }

        try {
            response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

            return true;
        } catch {
            return false;
        }
    };

    const connection = app.things.addStream(thingId, fresh, opened.access.role, {
        thingId,
        userId: fresh.id,
        role: opened.access.role,
        send: (event, data) => {
            if (!alive) {
                return false;
            }

            if (!started) {
                queued.push({ event, data });

                return true;
            }

            return writeFrame(event, data);
        },
        close: () => {
            alive = false;

            try {
                response.end();
            } catch {
                // Already gone.
            }
        },
    });

    let timer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
        alive = false;

        if (timer !== undefined) {
            clearInterval(timer);
            timer = undefined;
        }

        app.things.hub.remove(connection);
    };

    try {
        const state = await app.things.getState(fresh, thingId);

        if (alive) {
            response.writeHead(200, {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache, no-transform",
                connection: "keep-alive",
                "x-accel-buffering": "no",
            });
            response.flushHeaders?.();

            if (
                !writeFrame("ready", {
                    thingId,
                    role: opened.access.role,
                    state,
                    version: opened.newest.version,
                    presence: app.things.hub.people(thingId),
                })
            ) {
                app.things.hub.closeConnection(connection, "closed", { reason: "slow_consumer" });

                return;
            }

            started = true;

            for (const frame of queued.splice(0)) {
                if (
                    frame.event === "state" &&
                    typeof (frame.data as { revision?: unknown }).revision === "number" &&
                    (frame.data as { revision: number }).revision <= state.revision
                ) {
                    continue;
                }

                if (!writeFrame(frame.event, frame.data)) {
                    app.things.hub.closeConnection(connection, "closed", {
                        reason: "slow_consumer",
                    });

                    return;
                }
            }
        }
    } catch (error) {
        app.things.hub.remove(connection);

        throw error;
    }

    timer = setInterval(() => {
        if (!alive) {
            cleanup();

            return;
        }

        void app.things
            .liveAccess(thingId, fresh.id)
            .then((live) => {
                if (!alive) {
                    return;
                }

                if (live === undefined) {
                    app.things.hub.closeConnection(connection, "closed", {
                        reason: "forbidden",
                    });

                    return;
                }

                if (!writeFrame("ping", { every: PING_MS })) {
                    app.things.hub.closeConnection(connection, "closed", {
                        reason: "slow_consumer",
                    });
                }
            })
            .catch(() => {
                if (alive) {
                    app.things.hub.closeConnection(connection, "closed", { reason: "closed" });
                }
            });
    }, PING_MS);
    timer.unref?.();

    request.on("close", cleanup);
    response.on("close", cleanup);
    response.on("error", cleanup);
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
            const body = await readJson<Record<string, unknown>>(request);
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
                const body = await readJson<Record<string, unknown>>(request);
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
            }>(request);

            return json(response, 200, await app.things.changeState(user, thingId, body));
        }

        throw new HttpError(405, "That route takes GET or POST");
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
