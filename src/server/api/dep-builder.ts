/**
 * Machine-built dependencies (locked fetch, offline build, prebuilt N-API addons): types only. Beta 4 Track 4 made
 * them; beta 5 Track C owns them. Nothing here runs while the `depBuilder` depth flag is off (`depth-flags.ts`).
 *
 * Outputs of a build, in the drop-in, all plain JavaScript: `serverEntry` becomes the module's entry `<module>.ts`,
 * `clientEntry` becomes `<module>/index.js`, and `agentEntry` becomes `<module>/agent.ts` (where an agent facet lives).
 * The receipt is the default export of `<module>/build.ts`. Native addons stay in
 * `extensions/.artifacts/<module>/<buildDigest>/native/`: `native/<addon>.node`, or, for an addon with sidecar
 * libraries, `native/<addon>/<addon>.node` with its libraries beside it.
 *
 * The preparation (design §2.4 rule 3, `BuildPreparation`): before card 1, on every platform, Pocket fetches the
 * source, resolves the tree and downloads the tarballs, in the caps of `FETCH_LIMITS`, and verifies every input.
 * Where an OS network sandbox exists, it also unpacks and bundles, offline, before the card: 1 card. In
 * `env-only-fallback`, the unpacking and bundling wait for the tap on the lockfile card: 2 cards.
 */
import type { OwnedStoreDisclosure } from "./owned-store.ts";

export type SupportedPlatformArch =
    "darwin-arm64" | "darwin-x64" | "linux-x64" | "linux-arm64" | "win32-x64";

export type DependencySourceSpec =
    | { readonly kind: "npm"; readonly name: string; readonly version?: string }
    /** `ref` becomes a 40-character commit SHA in the lockfile. */
    | { readonly kind: "git"; readonly url: string; readonly ref: string };

/** What the owner asks for: `npm:<name>[@<version>]` or `git+https://<host>/<path>[#<ref>]`. */
export type BuildAction = "install" | "update";

/** `piPocket.build` in an extension's `package.json`. */
export interface PocketBuildManifest {
    readonly serverEntry: string;
    readonly agentEntry?: string;
    readonly clientEntry?: string;
    readonly nativeAddons?: Readonly<
        Record<
            string,
            {
                /** 8 or higher. */
                readonly minNapiVersion: number;
                readonly platforms: Readonly<
                    Partial<
                        Record<
                            SupportedPlatformArch,
                            {
                                readonly package: string;
                                readonly binaryPath: string;
                                /**
                                 * Sidecar shared libraries that the addon links (DuckDB's `libduckdb.dylib`): file
                                 * names right beside `binaryPath` in the package, up to 8. They stay beside the `.node`
                                 * file (`@loader_path`, `$ORIGIN`, the same folder on Windows), with their own SHA-256.
                                 */
                                readonly libraries?: readonly string[];
                            }
                        >
                    >
                >;
            }
        >
    >;
}

export interface PocketDepsLockfile {
    readonly schema: 1;
    readonly module: string;
    readonly source:
        | {
              readonly kind: "npm";
              readonly name: string;
              readonly version: string;
              readonly integrity: string;
          }
        | {
              readonly kind: "git";
              readonly url: string;
              readonly commitSha: string;
              readonly treeSha256: string;
          };
    readonly platform: SupportedPlatformArch;
    readonly nodeAbi: number;
    readonly packages: Readonly<
        Record<
            string,
            {
                readonly version: string;
                /** `https://registry.npmjs.org/...` only. */
                readonly resolved: string;
                /** `sha512-...`. */
                readonly integrity: string;
                readonly native?: true;
                /** The package declares install scripts. None of them runs. */
                readonly scripts?: true;
            }
        >
    >;
    readonly nativeBinaries: readonly {
        readonly addon: string;
        readonly package: string;
        readonly binaryPath: string;
        readonly platform: SupportedPlatformArch;
        readonly tarballIntegrity: string;
        /** Sidecar libraries, file names beside `binaryPath`. Absent when the addon has none (beta 4 lockfiles). */
        readonly libraries?: readonly string[];
    }[];
    readonly lockfileSha256: string;
}

export type SandboxMode = "macos-seatbelt" | "linux-unshare" | "env-only-fallback";

export interface BuildLockfilePreview {
    readonly phase: "lockfile";
    readonly module: string;
    readonly title: string;
    /** The card's lines, one fact each. They are in the digest. */
    readonly summary: string;
    readonly sourceSummary: string;
    readonly lockfile: PocketDepsLockfile;
    readonly directDeps: readonly string[];
    readonly transitiveCount: number;
    readonly sandboxMode: SandboxMode;
    readonly digest: string;
}

/** `<module>/build.ts` exports it; `.artifacts/<module>/<buildDigest>/receipt.json` keeps it. */
export interface BuildReceipt {
    readonly schema: 1;
    readonly module: string;
    readonly buildDigest: string;
    readonly lockfileSha256: string;
    readonly source: PocketDepsLockfile["source"];
    readonly platform: SupportedPlatformArch;
    readonly nodeAbi: number;
    readonly builderVersion: string;
    readonly sandboxMode: SandboxMode;
    readonly artifacts: Readonly<
        Record<string, { readonly sha256: string; readonly bytes: number }>
    >;
    readonly nativeAddons: Readonly<
        Record<
            string,
            {
                readonly relativePath: string;
                readonly sha256: string;
                readonly bytes: number;
                readonly platform: SupportedPlatformArch;
                /** Sidecar libraries by their file name beside the addon. Absent when it has none. */
                readonly libraries?: Readonly<
                    Record<
                        string,
                        {
                            readonly relativePath: string;
                            readonly sha256: string;
                            readonly bytes: number;
                        }
                    >
                >;
            }
        >
    >;
}

export interface BuildArtifactPreview {
    readonly phase: "artifacts";
    readonly module: string;
    readonly title: string;
    /** The card's lines, one fact each. They are in the digest. */
    readonly summary: string;
    readonly receipt: BuildReceipt;
    readonly browserSummary: readonly string[];
    readonly recordLines: readonly string[];
    readonly storeDisclosure?: OwnedStoreDisclosure;
    readonly restartRequiredOnUpdateOrUndo: boolean;
    readonly digest: string;
}

/**
 * One card: the lockfile and the built bytes together. Where an OS network sandbox exists, every build has it: the build
 * ran before the card, offline.
 */
export interface BuildCombinedPreview {
    readonly phase: "combined";
    readonly module: string;
    readonly title: string;
    readonly summary: string;
    readonly lockfile: BuildLockfilePreview;
    readonly artifacts: BuildArtifactPreview;
    /** The owner approved these exact bytes from this lockfile before. */
    readonly deterministicMatch: boolean;
    readonly digest: string;
}

/** What the fetch before card 1 pinned and verified: on every platform, with no package code run. */
export interface BuildFetch {
    readonly source: PocketDepsLockfile["source"];
    readonly lockfileSha256: string;
    /** Packages in the tree, in `FETCH_LIMITS.packages`. */
    readonly packages: number;
    /** Their tarballs, compressed, in `FETCH_LIMITS.total`; each checked against its SHA-512 integrity. */
    readonly bytes: number;
}

/**
 * The preparation API (design §2.4 rule 3): what Pocket did before the first card, and what the owner approves. The
 * change card of an app binds `preview.digest` and, with `cards: 1`, `files`.
 */
export interface BuildPreparation {
    readonly module: string;
    /** The drop-in's entry, `<module>.ts`. */
    readonly file: string;
    readonly action: BuildAction;
    /** The sandbox that chose the path. */
    readonly sandboxMode: SandboxMode;
    /**
     * 1: an OS network sandbox exists; Pocket unpacked and bundled offline before the card, and `preview` shows the
     * lockfile and the built bytes. 2: `env-only-fallback`; nothing was unpacked or bundled, `preview` is the lockfile
     * card, and `run` builds after its tap.
     */
    readonly cards: 1 | 2;
    readonly preview: BuildCombinedPreview | BuildLockfilePreview;
    readonly fetched: BuildFetch;
    /** `cards: 1` only: every file that goes live in the drop-in, with its SHA-256. Native files are in the receipt. */
    readonly files?: Readonly<Record<string, string>>;
}

/** Loads an approved native addon after checking its SHA-256 against the module's `BuildReceipt`. */
export interface NativeAddonLoader {
    load<T = unknown>(addonName: string): T;
}

/** What the owner sees next: one card (`combined`) or the first of two (`lockfile`, then `artifacts`). */
export type BuildPreview = BuildLockfilePreview | BuildArtifactPreview | BuildCombinedPreview;

/** `GET /api/extensions/build/status`. */
export interface BuildStatus {
    readonly sandboxMode: SandboxMode;
    /** The pinned bundler, or undefined when it is not installed (then builds are refused). */
    readonly bundler?: string;
    /** Modules whose server-loaded native addon changed: the old one stays loaded until a restart. */
    readonly restartRequired: readonly string[];
}
