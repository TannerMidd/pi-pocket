/**
 * `/api/knots/*`: knots over HTTP, for the signed-in person. `http/api.ts` sends requests here only while the
 * `universalKnots` depth flag is on. Each route reads the person's live role first (`knot-mesh.ts`); a hidden knot and
 * a missing one both answer 404.
 *
 * - `GET /api/knots` lists (query: type, interface, placeId, includeAncestors, includeArchived, q, orderBy, direction,
 *   limit, after); `POST /api/knots` makes one.
 * - `GET /api/knots/types` lists the knot types the server knows.
 * - `GET /api/knots/store` (the owner only): where knots are kept now (`mode`: `read-only`, `held`, or `indexed`), the
 *   knots that do not fit the new limits while `held`, and its line for Tools → Extensions → Knots.
 *   `POST /api/knots/store/retry`: Try again.
 * - `GET|POST /api/knots/sharing` reads or changes the sharing of the native tree, where a grant can be `participate`.
 * - `POST /api/knots/places/:placeId/grants` (`{ user | group, access: participate | read | edit | manage | null }`).
 * - `GET /api/knots/:id` (query: throughPlaceId, or through), `DELETE /api/knots/:id`.
 * - `POST /api/knots/:id/actions/:action`, `PUT /api/knots/:id/place`, `PUT /api/knots/:id/archived`,
 *   `PUT /api/knots/:id/grants`.
 * - `GET|POST /api/knots/:id/links` (query: direction, rel), `DELETE /api/knots/:id/links/:linkId`.
 * - `GET /api/knots/:id/inspector` (query: through): what the host's inspector shows (`knot-inspector.ts`).
 *   `POST /api/knots/:id/inspector/actions/:action` (`{ input, confirm?, throughPlaceId? }`): an inspector action; one
 *   with `danger` answers 409 `{ error, confirm }` until `confirm` is that text.
 * - `GET /api/knots/:id/stream`: server-sent events of a knot whose type has `liveHub`: `ready`, `presence`, `knot`,
 *   `event` (the type's own), `closed`, `deleted`. `GET|POST|DELETE /api/knots/:id/presence`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { JsonValue } from "@earendil-works/chord/json";
import type { User } from "../config.ts";
import { HttpError } from "../errors.ts";
import { PRESENCE_MAX, ThingHub } from "../thing-hub.ts";
import type { KnotQuery } from "../api/knots.ts";
import type { Knots } from "../knot-mesh.ts";
import { heldLine } from "../knot-migration.ts";
import { inspectKnot, inspectorInvoke } from "../knot-inspector.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

const flag = (value: string | null) =>
    value === null ? undefined : value === "true" || value === "1";

function queryOf(url: URL): KnotQuery {
    const read = (name: string) => url.searchParams.get(name) ?? undefined;
    const whereText = read("whereSummary");
    let whereSummary: KnotQuery["whereSummary"];

    if (whereText !== undefined) {
        try {
            whereSummary = JSON.parse(whereText) as KnotQuery["whereSummary"];
        } catch {
            throw new HttpError(400, "whereSummary is JSON.");
        }
    }

    const limit = read("limit");

    return {
        ...(read("type") === undefined ? {} : { type: read("type") }),
        ...(read("interface") === undefined ? {} : { interface: read("interface") }),
        ...(read("placeId") === undefined ? {} : { placeId: read("placeId") }),
        ...(flag(url.searchParams.get("includeAncestors")) === undefined
            ? {}
            : { includeAncestors: flag(url.searchParams.get("includeAncestors")) }),
        ...(flag(url.searchParams.get("includeArchived")) === undefined
            ? {}
            : { includeArchived: flag(url.searchParams.get("includeArchived")) }),
        ...(whereSummary === undefined ? {} : { whereSummary }),
        ...(read("q") === undefined ? {} : { q: read("q") }),
        ...(read("orderBy") === undefined
            ? {}
            : { orderBy: read("orderBy") as KnotQuery["orderBy"] }),
        ...(read("direction") === undefined
            ? {}
            : { direction: read("direction") as KnotQuery["direction"] }),
        ...(limit === undefined ? {} : { limit: Number(limit) }),
        ...(read("after") === undefined ? {} : { after: read("after") }),
    };
}

const PING_MS = 15_000;

/** What the owner sees of the move (design §2.2 step 2). */
async function knotStoreState(knots: Knots) {
    await knots.store.ready().catch(() => {});

    const { mode, held } = knots.store;

    return {
        mode,
        ...(held === undefined ? {} : { held, line: heldLine(held) }),
        ...(mode === "read-only"
            ? { line: "Knots are read-only until a verified backup: pi-pocket backup --verify." }
            : {}),
    };
}

/** One knot's event stream. The hub checks the person's role before each frame; a slow tab is cut off. */
async function knotStream(
    knots: Knots,
    user: User,
    id: string,
    request: IncomingMessage,
    response: ServerResponse,
): Promise<void> {
    await knots.live.ready();

    const knot = knots.live.opened(id, user);
    let closed = false;

    const close = () => {
        if (!closed) {
            closed = true;
            response.end();
        }
    };

    const send = (event: string, data: unknown) => {
        if (closed || response.destroyed || response.writableEnded) {
            return false;
        }

        if (response.writableLength > ThingHub.maxBacklogBytes) {
            response.destroy();
            closed = true;

            return false;
        }

        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

        return true;
    };

    response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
    });
    send("ready", { knot, presence: knots.live.hub.people(id) });

    const connection = knots.live.hub.add(id, user, knot.access.role, {
        thingId: id,
        userId: user.id,
        role: knot.access.role,
        send,
        close,
    });
    const timer = setInterval(() => {
        if (!closed && !response.destroyed) {
            response.write(": ping\n\n");
        }
    }, PING_MS);

    timer.unref();

    const cleanup = () => {
        clearInterval(timer);
        closed = true;
        knots.live.hub.remove(connection);
    };

    request.once("close", cleanup);
    response.once("close", cleanup);
    response.once("error", cleanup);
}

/** `parts`: the path after `/api/knots/`. */
export async function knotRoutes(
    { request, response, url, user }: ApiRequest,
    parts: string[],
    knots: Knots,
): Promise<void> {
    const { method } = request;
    const { service } = knots;
    const person = knots.person(user);
    const [first, second, third] = parts;

    if (parts.length === 0) {
        if (method === "GET") {
            return json(response, 200, await service.query(person, queryOf(url)));
        }

        if (method === "POST") {
            const body = await readJson<Record<string, unknown>>(request);

            return json(
                response,
                201,
                await service.create(
                    person,
                    body as unknown as Parameters<typeof service.create>[1],
                ),
            );
        }
    }

    if (first === "store" && (parts.length === 1 || (parts.length === 2 && second === "retry"))) {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner sees where knots are kept.");
        }

        if (parts.length === 2 && method === "POST") {
            await knots.store.retry().catch(() => {});
        } else if (parts.length === 2 || method !== "GET") {
            throw new HttpError(405, "Use GET, or POST to retry.");
        }

        return json(response, 200, await knotStoreState(knots));
    }

    if (parts.length === 1 && first === "types" && method === "GET") {
        return json(response, 200, { items: service.typeList() });
    }

    if (parts.length === 1 && first === "sharing") {
        if (method === "GET") {
            return json(response, 200, await knots.sharing.read(user));
        }

        if (method === "POST") {
            const body = await readJson<Record<string, unknown>>(request);

            return json(
                response,
                200,
                await knots.sharing.change(user, body.revision, body.change),
            );
        }
    }

    if (parts.length === 3 && first === "places" && third === "grants" && method === "POST") {
        const body = await readJson<Record<string, unknown>>(request);

        return json(
            response,
            200,
            await knots.sharing.grant(
                user,
                second,
                body,
                body.access === undefined ? undefined : body.access,
            ),
        );
    }

    if (first === undefined) {
        throw new HttpError(404, "Not found");
    }

    if (parts.length === 1) {
        if (method === "GET") {
            return json(
                response,
                200,
                await service.get(
                    person,
                    first,
                    url.searchParams.get("throughPlaceId") ?? url.searchParams.get("through"),
                ),
            );
        }

        if (method === "DELETE") {
            await service.remove(person, first);

            return json(response, 200, { ok: true });
        }
    }

    if (parts.length === 3 && second === "actions" && third !== undefined && method === "POST") {
        const body = await readJson<Record<string, unknown>>(request);
        const output = await service.invoke(person, first, third, body.input, body.throughPlaceId);

        return json(response, 200, { output: output ?? null });
    }

    if (parts.length === 2 && method === "PUT") {
        const body = await readJson<Record<string, unknown>>(request);

        if (second === "place") {
            const placeId = body.placeId === null ? null : (body.placeId as string);

            return json(response, 200, await service.move(person, first, placeId));
        }

        if (second === "archived") {
            return json(
                response,
                200,
                await service.archive(person, first, body.archived as boolean),
            );
        }

        if (second === "grants") {
            const target =
                typeof body.groupId === "string"
                    ? { groupId: body.groupId }
                    : { userId: body.userId as string };

            return json(
                response,
                200,
                await service.setGrant(person, first, target, body.role as never),
            );
        }
    }

    if (second === "inspector") {
        if (parts.length === 2 && method === "GET") {
            return json(
                response,
                200,
                await inspectKnot(
                    service,
                    person,
                    first,
                    { person: (id) => knots.personName(id) },
                    url.searchParams.get("through") ?? undefined,
                ),
            );
        }

        if (parts.length === 4 && third === "actions" && method === "POST") {
            const body = await readJson<Record<string, unknown>>(request);

            try {
                const output = await inspectorInvoke(service, person, first, parts[3]!, body);

                return json(response, 200, { output: output ?? null });
            } catch (error) {
                const { code, danger } = error as { code?: unknown; danger?: unknown };

                if (code === "confirm") {
                    return json(response, 409, { error: danger, confirm: danger });
                }

                throw error;
            }
        }
    }

    if (parts.length === 2 && second === "stream" && method === "GET") {
        return knotStream(knots, user, first, request, response);
    }

    if (parts.length === 2 && second === "presence") {
        await knots.live.ready();
        knots.live.opened(first, user);

        if (method === "GET") {
            return json(response, 200, { people: knots.live.hub.people(first) });
        }

        if (method === "POST" || method === "DELETE") {
            const body = method === "POST" ? await readJson<{ value?: unknown }>(request) : {};
            const value = (body.value ?? null) as JsonValue;

            if (Buffer.byteLength(JSON.stringify(value)) > PRESENCE_MAX) {
                throw new HttpError(400, `Presence is ${PRESENCE_MAX} bytes of JSON at most.`);
            }

            knots.live.hub.setPresence(first, user, value);

            return json(response, 200, { ok: true });
        }
    }

    if (second === "links") {
        if (parts.length === 2 && method === "GET") {
            const direction = url.searchParams.get("direction") ?? undefined;
            const rel = url.searchParams.get("rel") ?? undefined;

            return json(response, 200, {
                items: await service.links(person, first, {
                    ...(direction === undefined ? {} : { direction }),
                    ...(rel === undefined ? {} : { rel }),
                }),
            });
        }

        if (parts.length === 2 && method === "POST") {
            const body = await readJson<Record<string, unknown>>(request);

            return json(
                response,
                201,
                await service.link(person, first, body.to as string, body.rel as string),
            );
        }

        if (parts.length === 3 && third !== undefined && method === "DELETE") {
            await service.unlink(person, third);

            return json(response, 200, { ok: true });
        }
    }

    throw new HttpError(404, "Not found");
}
