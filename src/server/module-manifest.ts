/**
 * Track B1 seam: the module manifest (`pocket.json`, or `package.json#piPocket`; types in `api/manifest.ts`, design
 * §2.3). Day 0 stub: no manifest is read yet, so each module keeps its beta 4 behavior.
 */
import type { ModuleManifest } from "./api/manifest.ts";
import type { Staged } from "./staged-dropins.ts";

/** A module version that loads: its folder, its file, and the staged files when it is a staged change. */
export interface ManifestSource {
    readonly module: string;
    readonly directory: string;
    readonly file: string;
    /** The staged change: read its manifest from these files, not from the live folder. */
    readonly staged?: Staged;
}

/** The manifest of a module version, or undefined when it has none (the beta 4 path). Day 0: always undefined. */
export function readManifest(_source: ManifestSource): ModuleManifest | undefined {
    return undefined;
}

/**
 * The agent entry's tools that the manifest lists (`agent.tools`), as `<module>__<name>` (design §2.5). The loader
 * adds them to the version's tools before the staged trial and before it publishes the browser part, with no agent
 * entry code run. No manifest: none, as in beta 4.
 */
export function manifestAgentTools(source: ManifestSource): string[] {
    const names = readManifest(source)?.agent?.tools ?? [];

    return names.map((name) => `${source.module}__${name}`);
}
