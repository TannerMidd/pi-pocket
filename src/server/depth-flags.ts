/**
 * The depth feature flags (`depth-contracts.md`). Every flag is off by default: with all of them off, Pi Pocket behaves as
 * 1.0.0-beta.3. A flag is read once, when the app opens; a change needs a restart.
 *
 * Sources, last one wins: `config.json` `experimental.depth.<flag>` (a boolean), then the environment
 * `PI_POCKET_DEPTH_<FLAG>` (`1`/`true` on, `0`/`false` off). Frozen after Day 0: tracks read flags, never add them here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "./errors.ts";

export interface DepthFlags {
    /** Track 1: multi-join queries, live query deltas, shared base-table indexes. */
    readonly recordsV2: boolean;
    /** Track 2: `web.store(...)`, an extension's own SQLite store, and `/api/extension-stores/*`. */
    readonly ownedStores: boolean;
    /** Track 3: `web.agentFacet(...)`, per-session agent facets in the agent worker. */
    readonly agentFacets: boolean;
    /** Track 4: locked machine builds, prebuilt native addons, and `/api/extensions/build/*`. */
    readonly depBuilder: boolean;
    /** Track 5: knot types, `web.knots`, `host.knots`, and `/api/knots/*`. */
    readonly universalKnots: boolean;
}

export type DepthFlag = keyof DepthFlags;

/** All off: the beta 3 behavior. */
export const DEPTH_OFF: DepthFlags = Object.freeze({
    recordsV2: false,
    ownedStores: false,
    agentFacets: false,
    depBuilder: false,
    universalKnots: false,
});

const ENV: Readonly<Record<DepthFlag, string>> = {
    recordsV2: "PI_POCKET_DEPTH_RECORDS_V2",
    ownedStores: "PI_POCKET_DEPTH_OWNED_STORES",
    agentFacets: "PI_POCKET_DEPTH_AGENT_FACETS",
    depBuilder: "PI_POCKET_DEPTH_DEP_BUILDER",
    universalKnots: "PI_POCKET_DEPTH_UNIVERSAL_KNOTS",
};

function fromEnv(value: string | undefined): boolean | undefined {
    const text = value?.trim().toLowerCase();

    return text === "1" || text === "true"
        ? true
        : text === "0" || text === "false"
          ? false
          : undefined;
}

/** The flags from a parsed `config.json` and an environment. Unknown or malformed values stay off. */
export function depthFlags(config: unknown, env: NodeJS.ProcessEnv = process.env): DepthFlags {
    const experimental = (config as { experimental?: { depth?: unknown } } | null | undefined)
        ?.experimental;
    const depth =
        typeof experimental?.depth === "object" && experimental.depth !== null
            ? (experimental.depth as Record<string, unknown>)
            : {};
    const flags = { ...DEPTH_OFF };

    for (const flag of Object.keys(DEPTH_OFF) as DepthFlag[]) {
        if (typeof depth[flag] === "boolean") {
            flags[flag] = depth[flag];
        }

        flags[flag] = fromEnv(env[ENV[flag]]) ?? flags[flag];
    }

    return Object.freeze(flags);
}

/** The flags of the data folder `dataDir`: its `config.json` (read only) and the environment. */
export function readDepthFlags(dataDir: string, env: NodeJS.ProcessEnv = process.env): DepthFlags {
    let config: unknown;

    try {
        config = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
    } catch {
        // No file yet, or damaged: `ConfigStore` reports that. The flags stay off.
    }

    return depthFlags(config, env);
}

/** What a Day 0 stub throws: the depth feature is on, but its track has not landed it yet. */
export function notImplemented(what: string): HttpError {
    return new HttpError(501, `${what} is not implemented yet.`);
}

/** True when any depth feature is on. */
export function anyDepth(flags: DepthFlags): boolean {
    return Object.values(flags).some(Boolean);
}
