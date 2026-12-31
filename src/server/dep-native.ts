/**
 * Track 4 seam: `host.loadNativeAddon`, a prebuilt N-API addon checked against the module's `BuildReceipt` before it
 * loads. `app/host-factory.ts` adds it to the host only while the `depBuilder` depth flag is on. Day 0 stub: owned by
 * Track 4.
 */
import type { PocketApp } from "./app.ts";
import { notImplemented } from "./depth-flags.ts";
import type { ExtensionWeb } from "./host.ts";

/** `host.loadNativeAddon(web, addonName)`: `web` names the calling module, as `app.webs.identity` reads it. */
export function nativeAddonLoader(
    _app: PocketApp,
): <T = unknown>(web: ExtensionWeb, addonName: string) => T {
    return () => {
        throw notImplemented("host.loadNativeAddon");
    };
}
