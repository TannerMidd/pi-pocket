/**
 * Track 4 contract: machine-built dependencies (locked fetch, offline build, prebuilt N-API addons). Types only. Owned
 * by Track 4 after Day 0. Nothing here runs while the `depBuilder` depth flag is off (`depth-flags.ts`).
 */
import type { OwnedStoreDisclosure } from "./owned-store.ts";

export type SupportedPlatformArch =
    "darwin-arm64" | "darwin-x64" | "linux-x64" | "linux-arm64" | "win32-x64";

export type DependencySourceSpec =
    | { readonly kind: "npm"; readonly name: string; readonly version?: string }
    /** `ref` becomes a 40-character commit SHA in the lockfile. */
    | { readonly kind: "git"; readonly url: string; readonly ref: string };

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
                            { readonly package: string; readonly binaryPath: string }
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
            }
        >
    >;
    readonly nativeBinaries: readonly {
        readonly addon: string;
        readonly package: string;
        readonly binaryPath: string;
        readonly platform: SupportedPlatformArch;
        readonly tarballIntegrity: string;
    }[];
    readonly lockfileSha256: string;
}

export type SandboxMode = "macos-seatbelt" | "linux-unshare" | "env-only-fallback";

export interface BuildLockfilePreview {
    readonly phase: "lockfile";
    readonly module: string;
    readonly sourceSummary: string;
    readonly lockfile: PocketDepsLockfile;
    readonly directDeps: readonly string[];
    readonly transitiveCount: number;
    readonly sandboxMode: SandboxMode;
    readonly digest: string;
}

/** `<module>.build.json`. */
export interface BuildReceipt {
    readonly schema: 1;
    readonly module: string;
    readonly buildDigest: string;
    readonly lockfileSha256: string;
    readonly source: PocketDepsLockfile["source"];
    readonly platform: SupportedPlatformArch;
    readonly nodeAbi: number;
    readonly builderVersion: string;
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
            }
        >
    >;
}

export interface BuildArtifactPreview {
    readonly phase: "artifacts";
    readonly module: string;
    readonly receipt: BuildReceipt;
    readonly browserSummary: readonly string[];
    readonly recordLines: readonly string[];
    readonly storeDisclosure?: OwnedStoreDisclosure;
    readonly restartRequiredOnUpdateOrUndo: boolean;
    readonly digest: string;
}

/** One card, when the built bytes match an approved lockfile deterministically. */
export interface BuildCombinedPreview {
    readonly phase: "combined";
    readonly module: string;
    readonly lockfile: BuildLockfilePreview;
    readonly artifacts: BuildArtifactPreview;
    readonly deterministicMatch: true;
    readonly digest: string;
}

/** Loads an approved native addon after checking its SHA-256 against the module's `BuildReceipt`. */
export interface NativeAddonLoader {
    load<T = unknown>(addonName: string): T;
}
