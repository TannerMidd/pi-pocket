/**
 * `/api/knots/*`: knots over HTTP, for the signed-in person. `http/api.ts` sends requests here only while the
 * `universalKnots` depth flag is on. Each route reads the person's live role first (`knot-mesh.ts`); a hidden knot and
 * a missing one both answer 404.
 *
 * - `GET /api/knots` lists (query: type, interface, placeId, includeAncestors, includeArchived, q, orderBy, direction,
 *   limit, after); `POST /api/knots` makes one.
 * - `GET /api/knots/types` lists the knot types the server knows.
 * - `GET|POST /api/knots/sharing` reads or changes the sharing of the native tree, where a grant can be `participate`.
 * - `GET /api/knots/:id` (query: through), `DELETE /api/knots/:id`.
 * - `POST /api/knots/:id/actions/:action`, `PUT /api/knots/:id/place`, `PUT /api/knots/:id/archived`,
 *   `PUT /api/knots/:id/grants`.
 */
import { HttpError } from "../errors.ts";
import type { KnotQuery } from "../api/knots.ts";
import type { Knots } from "../knot-mesh.ts";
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

    if (first === undefined) {
        throw new HttpError(404, "Not found");
    }

    if (parts.length === 1) {
        if (method === "GET") {
            return json(
                response,
                200,
                await service.get(person, first, url.searchParams.get("through")),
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

    if (parts.length === 2 && second === "stream") {
        // Live presence and state for any knot type with liveHub: not in this release. Widgets keep their own stream.
        throw new HttpError(
            501,
            "Knot streams are not implemented yet; widgets use /api/things/:id/stream.",
        );
    }

    throw new HttpError(404, "Not found");
}
