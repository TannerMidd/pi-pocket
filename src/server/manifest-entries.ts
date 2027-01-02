/**
 * The browser and agent entries of a declared manifest (beta 5 design §2.3, §2.5): the host starts them at the end of
 * the module's load, as `web.client` and `web.agentFacet` do, with the manifest's options. Once: a module that calls
 * `web.client` or `web.agentFacet` itself has started that entry already (the manifest check then says whether it is the
 * same one). A module with no manifest keeps the beta 4 behavior: only its own calls start its entries.
 */
import { FACET_KEY } from "./agent-facet-host.ts";
import type { ModuleManifest } from "./api/manifest.ts";
import type { WebPart } from "./extension-web.ts";
import type { ExtensionWeb } from "./host.ts";

/** Starts the manifest's `browser.entry` and `agent.entry` that the module's code did not start itself. */
export function startManifestEntries(
    manifest: ModuleManifest,
    web: ExtensionWeb,
    part: WebPart,
): void {
    const browser = manifest.browser;

    if (browser?.entry !== undefined && part.client === undefined) {
        // The browser module is the file or folder beside the module that the entry starts with (`checkManifestPart`).
        const screens = browser.screens;

        web.client(browser.entry.split("/")[0]!, {
            access: browser.access ?? "owner",
            ...(browser.transcript === true && { transcript: true }),
            ...(browser.editor === true && { editor: true }),
            ...((screens === true || (Array.isArray(screens) && screens.length > 0)) && {
                screens: true,
            }),
        });
    }

    const agent = manifest.agent;
    const facet = (part.depth.get(FACET_KEY) as { facet?: unknown } | undefined)?.facet;

    // With agent facets off (an emergency off), `web.agentFacet` is not there: the entry does not start, as in beta 4.
    if (agent?.entry !== undefined && facet === undefined && web.agentFacet !== undefined) {
        web.agentFacet(`./${agent.entry}`, {
            ...(agent.subagents !== undefined && { subagents: agent.subagents }),
            ...(agent.timeoutMs !== undefined && { timeoutMs: agent.timeoutMs }),
        });
    }
}
