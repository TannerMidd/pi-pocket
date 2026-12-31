/**
 * Track 5 seam: `web.defineKnotType`, `web.defineKnotInterface`, and `web.knots` (`api/knots.ts`). `extension-web.ts`
 * calls `registerKnotsOnWeb` for each module version only while the `universalKnots` depth flag is on. Day 0 stub: owned
 * by Track 5.
 */
import { notImplemented } from "./depth-flags.ts";
import type { DepthWebPart } from "./extension-web.ts";
import type { ExtensionWeb } from "./host.ts";
import type { Knots } from "./knot-mesh.ts";

/** Adds the knot members to one module version while it loads. */
export function registerKnotsOnWeb(web: ExtensionWeb, seam: DepthWebPart, knots: Knots): void {
    web.knots = knots.api;

    web.defineKnotType = () => {
        seam.open("defineKnotType");

        throw notImplemented("web.defineKnotType");
    };

    web.defineKnotInterface = () => {
        seam.open("defineKnotInterface");

        throw notImplemented("web.defineKnotInterface");
    };
}
