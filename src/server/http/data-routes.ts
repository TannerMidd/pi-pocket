/**
 * `/api/data/*`: the owner's Data tab of each app (beta 5 design §2.1 and §4): size, quota, snapshots, and the
 * set-aside and waiting changes, with Retry and Discard. Track A1 owns the routes. Day 0 stub: each request answers 501
 * `feature_unavailable`, after the owner check.
 */
import type { DataService } from "../data-web.ts";
import { FeatureUnavailable, HttpError } from "../errors.ts";
import type { ApiRequest } from "./io.ts";

/** `parts`: the path after `/api/data/`. */
export async function dataRoutes(
    { user }: ApiRequest,
    _parts: string[],
    _data: DataService | undefined,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    throw new FeatureUnavailable("/api/data");
}
