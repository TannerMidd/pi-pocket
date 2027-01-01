/**
 * The depth feature flags (`depth-contracts.md`). With all of them off (`DEPTH_OFF`), Pi Pocket behaves as
 * 1.0.0-beta.3. A flag is read once, when the app opens; a change needs a restart.
 *
 * Sources, last one wins: the default of the platform (`depthDefaults`), then `config.json`
 * `experimental.depth.<flag>` (a boolean), then the environment `PI_POCKET_DEPTH_<FLAG>` (`1`/`true` on, `0`/`false`
 * off). Frozen after Day 0: tracks read flags, never add them here. Beta 5 removes the flags behind the release gates
 * of `DEPTH_GATES` (design §2.6).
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

/** All off: the beta 3 behavior, for tests and a rollback. */
export const DEPTH_OFF: DepthFlags = Object.freeze({
    recordsV2: false,
    ownedStores: false,
    agentFacets: false,
    depBuilder: false,
    universalKnots: false,
});

/**
 * The beta 4 defaults (design §5). `recordsV2`, `agentFacets` and `universalKnots` are on. `ownedStores` and
 * `depBuilder` are on where CI runs their tests (macOS and Linux), and off on Windows until its CI runs them. The owner
 * can turn each one off or on in `config.json` or with its `PI_POCKET_DEPTH_*` variable.
 */
export function depthDefaults(platform: NodeJS.Platform = process.platform): DepthFlags {
    const tested = platform === "darwin" || platform === "linux";

    return Object.freeze({
        recordsV2: true,
        ownedStores: tested,
        agentFacets: true,
        depBuilder: tested,
        universalKnots: true,
    });
}

/** A gate of design §2.6: what must pass on CI before a flag stops being a switch. */
export interface DepthGate {
    readonly gate: string;
    /** Set to true only in the change that records that the gate passed on CI, on the release commit. */
    readonly passed: boolean;
}

/**
 * The release gates of beta 5 (design §2.6). A flag whose gate passed is no longer a switch: it is on, on every
 * platform, and `experimental.depth.<flag>` in `config.json` is read and ignored, with 1 line in the server log. Its
 * `PI_POCKET_DEPTH_*` variable stays as an emergency off, for the owner's troubleshooting only, until 1.0. A flag whose
 * gate did not pass keeps its beta 4 behavior.
 */
export const DEPTH_GATES: Readonly<Record<DepthFlag, DepthGate>> = Object.freeze({
    recordsV2: {
        gate: "On everywhere since beta 4; test/depth-records.test.ts runs green on Linux, macOS and Windows CI.",
        passed: false,
    },
    agentFacets: {
        gate: "On everywhere since beta 4; test/depth-agent-facets.test.ts runs green on Linux, macOS and Windows CI.",
        passed: false,
    },
    universalKnots: {
        gate: "On everywhere since beta 4; test/depth-knots.test.ts runs green on Linux, macOS and Windows CI.",
        passed: false,
    },
    ownedStores: {
        gate: "Windows CI runs the store suites green on the release commit, 150 ops take less than 500 ms there (test/data-speed.test.ts), and no severe store bug is open.",
        passed: false,
    },
    depBuilder: {
        gate: "Windows CI runs the build suites green on the release commit (the 2-card path), and no severe build bug is open.",
        passed: false,
    },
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

/**
 * The flags from a parsed `config.json` and an environment. A flag with no value, or with an unknown or malformed one,
 * keeps the default of `platform`.
 */
export function depthFlags(
    config: unknown,
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
    gates: Readonly<Record<DepthFlag, DepthGate>> = DEPTH_GATES,
    log: (line: string) => void = (line) => console.log(line),
): DepthFlags {
    const experimental = (config as { experimental?: { depth?: unknown } } | null | undefined)
        ?.experimental;
    const depth =
        typeof experimental?.depth === "object" && experimental.depth !== null
            ? (experimental.depth as Record<string, unknown>)
            : {};
    const flags = { ...depthDefaults(platform) };

    for (const flag of Object.keys(DEPTH_OFF) as DepthFlag[]) {
        if (gates[flag].passed) {
            // Plain Pocket now: on everywhere, and the config key is ignored. The variable stays an emergency off.
            flags[flag] = true;

            if (typeof depth[flag] === "boolean") {
                log(
                    `config.json: experimental.depth.${flag} is ignored: the feature is always on. ${ENV[flag]}=0 turns it off for troubleshooting.`,
                );
            }
        } else if (typeof depth[flag] === "boolean") {
            flags[flag] = depth[flag];
        }

        flags[flag] = fromEnv(env[ENV[flag]]) ?? flags[flag];
    }

    return Object.freeze(flags);
}

/** The flags of the data folder `dataDir`: its `config.json` (read only), the environment and the platform. */
export function readDepthFlags(
    dataDir: string,
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
): DepthFlags {
    let config: unknown;

    try {
        config = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
    } catch {
        // No file yet, or damaged: `ConfigStore` reports that. The flags keep their defaults.
    }

    return depthFlags(config, env, platform);
}

/** What a Day 0 stub throws: the depth feature is on, but its track has not landed it yet. */
export function notImplemented(what: string): HttpError {
    return new HttpError(501, `${what} is not implemented yet.`);
}

/** True when any depth feature is on. */
export function anyDepth(flags: DepthFlags): boolean {
    return Object.values(flags).some(Boolean);
}
