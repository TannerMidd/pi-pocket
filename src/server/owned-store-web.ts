/**
 * Track 2 seam: `web.store(...)`, an extension's own SQLite store (`api/owned-store.ts`). `extension-web.ts` calls
 * `registerOwnedStoreOnWeb` for each module version only while the `ownedStores` depth flag is on, and `app.ts` calls
 * `createOwnedStores` once at start under the same flag. Day 0 stub: owned by Track 2.
 */
import type { PocketApp } from "./app.ts";
import { notImplemented } from "./depth-flags.ts";
import type { DepthWebPart } from "./extension-web.ts";
import type { ExtensionWeb } from "./host.ts";

/** The app's owned stores (`app.depth.ownedStores`). Track 2 adds members. */
export interface OwnedStores {
    /** The server stops: close every store. */
    close(): Promise<void>;
}

/** Once, when the app opens, with `ownedStores` on. Register loader and npm hooks here (`loader-hooks.ts`, `npm-hooks.ts`). */
export function createOwnedStores(_app: PocketApp): OwnedStores {
    return { close: async () => {} };
}

/** Adds `web.store` to one module version while it loads. */
export function registerOwnedStoreOnWeb(
    web: ExtensionWeb,
    seam: DepthWebPart,
    _stores: OwnedStores,
): void {
    web.store = () => {
        seam.open("store");

        throw notImplemented("web.store");
    };
}
