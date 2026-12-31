/**
 * Track 2 seam: owner-only routes of owned stores, `/api/extension-stores/*`. `http/api.ts` sends requests here only while
 * the `ownedStores` depth flag is on. Day 0 stub: owned by Track 2.
 */
import { notImplemented } from "../depth-flags.ts";
import type { OwnedStores } from "../owned-store-web.ts";
import type { ApiRequest } from "./io.ts";

/** `parts`: the path after `/api/extension-stores/`. */
export async function ownedStoreRoutes(
    _route: ApiRequest,
    _parts: string[],
    _stores: OwnedStores,
): Promise<void> {
    throw notImplemented("/api/extension-stores");
}
