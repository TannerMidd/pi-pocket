/**
 * `piPocket.build` of an extension's `package.json`, checked: entry points, declared native prebuilds, and the sidecar
 * libraries of each prebuild (`libraries`, design §4 bug 3). The beta 5 manifest says the same as
 * `build.native.<addon>.platforms.<platform>.{package, binary, libraries}` (`buildOfPackage` in `module-manifest.ts`).
 */
import type { PocketBuildManifest, SupportedPlatformArch } from "./api/dep-builder.ts";
import { HttpError } from "./errors.ts";
import { PLATFORMS } from "./dep-lockfile.ts";

const bad = (message: string) => new HttpError(400, message);
const ENTRY =
    /^(?:\.\/)?[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*\.(?:[cm]?[jt]s|[jt]sx)$/;
const ADDON = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const BINARY = /^(?:\.\/)?[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*\.node$/;

/** A sidecar library: a file name right beside the `.node` (`@loader_path`, `$ORIGIN`, the same folder on Windows). */
export const LIBRARY = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}\.(?:dylib|dll|so(?:\.\d+)*)$/;
export const MAX_LIBRARIES = 8;

/** A native prebuild, with the sidecar libraries kept next to its `.node`. */
export interface NativePrebuild {
    readonly package: string;
    readonly binaryPath: string;
    readonly libraries?: readonly string[];
}

/** The sidecar libraries of a prebuild: file names only, up to 8. Throws in words for the author. */
export function nativeLibraries(value: unknown, field: string): string[] | undefined {
    if (value === undefined) {
        return undefined;
    }

    if (
        !Array.isArray(value) ||
        value.length > MAX_LIBRARIES ||
        value.some((name) => typeof name !== "string" || !LIBRARY.test(name)) ||
        new Set(value).size !== value.length
    ) {
        throw bad(
            `${field}: give up to ${MAX_LIBRARIES} library file names right beside the .node (.dylib, .so or .dll), each once.`,
        );
    }

    return value as string[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

/** Whether a `package.json` asks for a machine build. */
export function wantsBuild(manifest: Readonly<Record<string, unknown>>): boolean {
    const pocket = manifest.piPocket;

    return isObject(pocket) && pocket.build !== undefined;
}

const entry = (value: unknown, field: string) => {
    if (
        typeof value !== "string" ||
        value.length > 200 ||
        !ENTRY.test(value) ||
        value.includes("..")
    ) {
        throw bad(`piPocket.build.${field} must be a relative .ts or .js path in the package.`);
    }

    return value.replace(/^\.\//, "");
};

/** Check `piPocket.build`. Throws in words for the author. */
export function buildManifest(value: unknown): PocketBuildManifest {
    if (!isObject(value)) {
        throw bad("piPocket.build must be an object with serverEntry.");
    }

    const known = ["serverEntry", "agentEntry", "clientEntry", "nativeAddons"];

    if (Object.keys(value).some((key) => !known.includes(key))) {
        throw bad(`piPocket.build takes ${known.join(", ")} only.`);
    }

    const addons: Record<string, NonNullable<PocketBuildManifest["nativeAddons"]>[string]> = {};

    if (value.nativeAddons !== undefined) {
        if (!isObject(value.nativeAddons) || Object.keys(value.nativeAddons).length > 8) {
            throw bad("piPocket.build.nativeAddons names up to 8 addons.");
        }

        for (const [addon, spec] of Object.entries(value.nativeAddons)) {
            if (
                !ADDON.test(addon) ||
                !isObject(spec) ||
                !Number.isInteger(spec.minNapiVersion) ||
                (spec.minNapiVersion as number) < 8 ||
                !isObject(spec.platforms) ||
                Object.keys(spec).some((key) => key !== "minNapiVersion" && key !== "platforms")
            ) {
                throw bad(
                    `piPocket.build.nativeAddons.${addon}: give minNapiVersion (8 or higher) and platforms.`,
                );
            }

            const platforms: Partial<Record<SupportedPlatformArch, NativePrebuild>> = {};

            for (const [platform, prebuild] of Object.entries(spec.platforms)) {
                if (
                    !PLATFORMS.includes(platform as SupportedPlatformArch) ||
                    !isObject(prebuild) ||
                    typeof prebuild.package !== "string" ||
                    !PACKAGE.test(prebuild.package) ||
                    typeof prebuild.binaryPath !== "string" ||
                    prebuild.binaryPath.length > 200 ||
                    !BINARY.test(prebuild.binaryPath) ||
                    prebuild.binaryPath.includes("..")
                ) {
                    throw bad(
                        `piPocket.build.nativeAddons.${addon}.platforms.${platform}: give a package, the relative binaryPath of its .node file, and its libraries if any. Platforms: ${PLATFORMS.join(", ")}.`,
                    );
                }

                const libraries = nativeLibraries(
                    prebuild.libraries,
                    `piPocket.build.nativeAddons.${addon}.platforms.${platform}.libraries`,
                );

                platforms[platform as SupportedPlatformArch] = {
                    package: prebuild.package,
                    binaryPath: prebuild.binaryPath.replace(/^\.\//, ""),
                    ...(libraries !== undefined && { libraries }),
                };
            }

            addons[addon] = { minNapiVersion: spec.minNapiVersion as number, platforms };
        }
    }

    return {
        serverEntry: entry(value.serverEntry, "serverEntry"),
        ...(value.agentEntry !== undefined && {
            agentEntry: entry(value.agentEntry, "agentEntry"),
        }),
        ...(value.clientEntry !== undefined && {
            clientEntry: entry(value.clientEntry, "clientEntry"),
        }),
        ...(Object.keys(addons).length > 0 && { nativeAddons: addons }),
    };
}
