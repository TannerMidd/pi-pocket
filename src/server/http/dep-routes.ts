/**
 * Owner-only routes of machine builds, `/api/extensions/build/*`. `http/api.ts` sends requests here only while the
 * `depBuilder` depth flag is on. As for `/api/extensions/npm`, only the local launcher may call the routes that change
 * anything (an owner's bearer token from this machine, no browser cookie): a browser page has no review card for them.
 *
 * - `GET status`: the sandbox, the pinned bundler, and modules that need a restart.
 * - `POST prepare` `{ spec, action? }`: the preparation before card 1 (`BuildPreparation`, design §2.4 rule 3): the
 *   bounded, verified fetch on every platform; with an OS network sandbox, the offline build too and 1 combined card;
 *   in `env-only-fallback`, the lockfile card. `spec` is `<name>[@<version>]` or `git+https://<host>/<path>[#<ref>]`;
 *   `action` follows what is installed when left out.
 * - `POST preview-lockfile` `{ spec, action? }`: the first card of `prepare` only (beta 4's route).
 * - `POST run` `{ module?, digest }`: the owner approved the lockfile card (`env-only-fallback`); Stage B; the
 *   artifacts card.
 * - `POST activate` `{ module?, digest }`: the owner approved the artifacts (or combined) card; it goes live.
 */
import type { DepBuilder } from "../dep-npm-bridge.ts";
import { HttpError } from "../errors.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

const LOCAL = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];

/** The owner, from the local launcher. */
function launcherOwner({ user, request }: ApiRequest): void {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    if (
        user.sessions !== undefined ||
        request.headers.cookie !== undefined ||
        !request.headers.authorization?.startsWith("Bearer ") ||
        !LOCAL.includes(request.socket.remoteAddress ?? "")
    ) {
        throw new HttpError(403, "Use the local launcher for machine builds.");
    }
}

/** `parts`: the path after `/api/extensions/build/`. */
export async function depRoutes(
    route: ApiRequest,
    parts: string[],
    builder: DepBuilder,
): Promise<void> {
    const { request, response, user } = route;
    const [action, extra] = parts;

    if (extra !== undefined) {
        throw new HttpError(404, "Not found");
    }

    if (action === "status" && request.method === "GET") {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        return json(response, 200, builder.status());
    }

    if (
        request.method !== "POST" ||
        !["prepare", "preview-lockfile", "run", "activate"].includes(action ?? "")
    ) {
        throw new HttpError(404, "Not found");
    }

    launcherOwner(route);

    const body = await readJson<{
        spec?: unknown;
        action?: unknown;
        module?: unknown;
        digest?: unknown;
    }>(request);
    const stop = new AbortController();

    response.once("close", () => {
        if (!response.writableFinished) {
            stop.abort();
        }
    });

    if (action === "prepare") {
        return json(
            response,
            200,
            await builder.prepare({ spec: body.spec, action: body.action }, stop.signal),
        );
    }

    if (action === "preview-lockfile") {
        return json(
            response,
            200,
            await builder.preview({ spec: body.spec, action: body.action }, stop.signal),
        );
    }

    if (action === "run") {
        return json(response, 200, await builder.run(body.digest, stop.signal, body.module));
    }

    return json(response, 200, {
        result: await builder.activate(user, body.digest, body.module),
    });
}
