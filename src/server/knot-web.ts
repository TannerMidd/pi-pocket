/**
 * Track 5 seam: `web.defineKnotType`, `web.defineKnotInterface`, and `web.knots` (`api/knots.ts`). `extension-web.ts`
 * calls `registerKnotsOnWeb` for each module version only while the `universalKnots` depth flag is on. A version's
 * types and interfaces go with it: its knots stay, unavailable, until a version declares the type again.
 */
import type { DepthWebPart } from "./extension-web.ts";
import type { ExtensionWeb } from "./host.ts";
import type { Knots } from "./knot-mesh.ts";
import type { KnotOwner } from "./knot-types.ts";

/** Adds the knot members to one module version while it loads. */
export function registerKnotsOnWeb(web: ExtensionWeb, seam: DepthWebPart, knots: Knots): void {
    const { part } = seam;
    // Live while this version runs: a staged version that never goes live, or one replaced, is not.
    const owner: KnotOwner = { module: seam.module, live: () => part.sealed && !part.disposed };
    let registered = false;

    const register = () => {
        if (!registered) {
            registered = true;
            part.depth.set("knots", owner);
            part.disposers.push(() => knots.types.release(owner));
        }
    };

    web.knots = knots.apiFor(web);

    web.defineKnotType = (spec) => {
        seam.open("defineKnotType");

        const entry = knots.types.define(seam.module, spec, owner);

        register();

        return knots.handle(entry, web) as never;
    };

    web.defineKnotInterface = (spec) => {
        seam.open("defineKnotInterface");
        knots.types.defineInterface(seam.module, spec, owner);
        register();
    };
}
