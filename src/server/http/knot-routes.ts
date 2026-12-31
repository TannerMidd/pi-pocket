/**
 * Track 5 seam: the routes of knots, `/api/knots/*`. `http/api.ts` sends requests here only while the `universalKnots`
 * depth flag is on. Day 0 stub: owned by Track 5.
 */
import { notImplemented } from "../depth-flags.ts";
import type { Knots } from "../knot-mesh.ts";
import type { ApiRequest } from "./io.ts";

/** `parts`: the path after `/api/knots/`. */
export async function knotRoutes(
    _route: ApiRequest,
    _parts: string[],
    _knots: Knots,
): Promise<void> {
    throw notImplemented("/api/knots");
}
