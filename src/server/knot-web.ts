/**
 * Track 5 seam: `web.defineKnotType`, `web.defineKnotInterface`, and `web.knots` (`api/knots.ts`). `extension-web.ts`
 * calls `registerKnotsOnWeb` for each module version only while the `universalKnots` depth flag is on. A version's
 * types and interfaces go with it: its knots stay, unavailable, until a version declares the type again.
 */
import type { KnotTypeSpec } from "./api/knots.ts";
import type { DepthWebPart } from "./extension-web.ts";
import type { ExtensionWeb } from "./host.ts";
import type { Knots } from "./knot-mesh.ts";
import type { KnotOwner } from "./knot-types.ts";
import { manifestKnotActions } from "./module-manifest.ts";

/**
 * The knot type as the module's manifest declares its actions: the manifest's `inspector` and `danger` win over the
 * code's. A manifest that does not read is the loader's to refuse (`checkManifestPart`): the code's values stay here.
 */
function withManifest(seam: DepthWebPart, spec: KnotTypeSpec): KnotTypeSpec {
    let declared: ReturnType<typeof manifestKnotActions> = {};

    try {
        // A staged version's files, or the manifest that the check before its import read: never the disk later.
        declared = manifestKnotActions(
            seam.module,
            seam.directory,
            seam.part.staged ?? seam.part.checked,
            spec?.name,
        );
    } catch {
        return spec;
    }

    if (Object.keys(declared).length === 0 || typeof spec?.actions !== "object") {
        return spec;
    }

    const actions = { ...spec.actions };

    for (const [name, given] of Object.entries(declared)) {
        if (Object.hasOwn(actions, name)) {
            actions[name] = {
                ...actions[name]!,
                ...(given.inspector === undefined ? {} : { inspector: given.inspector }),
                ...(given.danger === undefined ? {} : { danger: given.danger }),
            };
        }
    }

    return { ...spec, actions };
}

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

        const entry = knots.types.define(seam.module, withManifest(seam, spec), owner);

        register();

        return knots.handle(entry, web) as never;
    };

    web.defineKnotInterface = (spec) => {
        seam.open("defineKnotInterface");
        knots.types.defineInterface(seam.module, spec, owner);
        register();
    };
}
