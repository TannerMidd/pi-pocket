/**
 * Track 4 seam: owner-only routes of machine builds, `/api/extensions/build/*`. `http/api.ts` sends requests here only
 * while the `depBuilder` depth flag is on. Day 0 stub: owned by Track 4.
 */
import type { DepBuilder } from "../dep-npm-bridge.ts";
import { notImplemented } from "../depth-flags.ts";
import type { ApiRequest } from "./io.ts";

/** `parts`: the path after `/api/extensions/build/`. */
export async function depRoutes(
    _route: ApiRequest,
    _parts: string[],
    _builder: DepBuilder,
): Promise<void> {
    throw notImplemented("/api/extensions/build");
}
