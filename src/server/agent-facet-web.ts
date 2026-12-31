/**
 * Track 3 seam: `web.agentFacet(...)` and `web.agentRpc(...)`, per-session agent facets (`api/agent-facet.ts`).
 * `extension-web.ts` calls `registerAgentFacetOnWeb` for each module version only while the `agentFacets` depth flag is
 * on, and `app.ts` calls `createAgentFacets` once at start under the same flag. Day 0 stub: owned by Track 3.
 */
import type { PocketApp } from "./app.ts";
import { notImplemented } from "./depth-flags.ts";
import type { DepthWebPart } from "./extension-web.ts";
import type { ExtensionWeb } from "./host.ts";

/** The app's agent facets (`app.depth.agentFacets`). Track 3 adds members. */
export interface AgentFacets {
    /** The server stops: dispose every facet. */
    close(): Promise<void>;
}

/** Once, when the app opens, with `agentFacets` on. Register loader and npm hooks here (`loader-hooks.ts`, `npm-hooks.ts`). */
export function createAgentFacets(_app: PocketApp): AgentFacets {
    return { close: async () => {} };
}

/** Adds `web.agentFacet` and `web.agentRpc` to one module version while it loads. */
export function registerAgentFacetOnWeb(
    web: ExtensionWeb,
    seam: DepthWebPart,
    _facets: AgentFacets,
): void {
    web.agentFacet = () => {
        seam.open("agentFacet");

        throw notImplemented("web.agentFacet");
    };

    web.agentRpc = () => {
        seam.open("agentRpc");

        throw notImplemented("web.agentRpc");
    };
}
