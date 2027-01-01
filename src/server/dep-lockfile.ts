/**
 * The lockfile of a machine build (`pocket-deps.lock.json`): its canonical bytes, its SHA-256 seal, and the checks a
 * lockfile read back from disk must pass. Pure data: nothing here fetches or runs code.
 */
import { createHash } from "node:crypto";
import type { PocketDepsLockfile, SupportedPlatformArch } from "./api/dep-builder.ts";
import { HttpError } from "./errors.ts";

export const PLATFORMS: readonly SupportedPlatformArch[] = [
    "darwin-arm64",
    "darwin-x64",
    "linux-x64",
    "linux-arm64",
    "win32-x64",
];

export const REGISTRY = "https://registry.npmjs.org";

const bad = (message: string) => new HttpError(400, message);

export const sha256 = (bytes: Uint8Array | string) =>
    createHash("sha256").update(bytes).digest("hex");

export const sha512Integrity = (bytes: Uint8Array) =>
    `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

/** The host's platform, or undefined where no prebuilt native addon can load. */
export function hostPlatform(
    platform: string = process.platform,
    arch: string = process.arch,
): SupportedPlatformArch | undefined {
    const key = `${platform}-${arch}`;

    return PLATFORMS.find((each) => each === key);
}

/** `process.versions.modules`: the Node ABI that a receipt pins. */
export const nodeAbi = (): number => Number(process.versions.modules);

/** JSON with sorted keys and no spaces: the same value always gives the same bytes. */
export function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) {
        return `[${value.map(canonicalJson).join(",")}]`;
    }

    if (value !== null && typeof value === "object") {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, item]) => item !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

        return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
    }

    return JSON.stringify(value);
}

/** The digest of a value's canonical bytes. */
export const digestOf = (value: unknown) => sha256(canonicalJson(value));

/** Seal a lockfile: `lockfileSha256` is the SHA-256 of all its other fields. */
export function sealLockfile(
    lockfile: Omit<PocketDepsLockfile, "lockfileSha256">,
): PocketDepsLockfile {
    const { lockfileSha256: _drop, ...rest } = lockfile as PocketDepsLockfile;

    return { ...rest, lockfileSha256: digestOf(rest) };
}

const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const SHA = /^[a-f0-9]{40}$/;
const HEX256 = /^[a-f0-9]{64}$/;
const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const PATH =
    /^node_modules\/(?:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/node_modules\/|$))+$/;

/** The registry tarball address of an exact release: the only one a lockfile may name. */
export function tarballUrl(name: string, version: string): string {
    return `${REGISTRY}/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
}

/** The package name at the end of a lockfile path (`node_modules/a/node_modules/@b/c` → `@b/c`). */
export function nameAt(path: string): string {
    const rest = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);

    return rest;
}

/** Sidecar libraries of one native addon, at most. */
export const MAX_LIBRARIES = 16;

const LIBRARY = /^(?:[A-Za-z0-9_][A-Za-z0-9_.+-]*\/){0,5}[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;

/**
 * Where a sidecar library stays beside its addon: its path relative to the folder of `binaryPath` in the package, so a
 * link by `@loader_path`, `$ORIGIN` or the same folder on Windows finds it. Throws when it is not in that folder or
 * below it, or when it takes the addon's own name.
 */
export function besideAddon(addon: string, binaryPath: string, library: unknown): string {
    const folder = binaryPath.includes("/")
        ? binaryPath.slice(0, binaryPath.lastIndexOf("/") + 1)
        : "";
    const refuse = () =>
        bad(
            `The native addon ${addon}: each library must be a file in the folder of ${binaryPath} or below it, not ${JSON.stringify(library)}.`,
        );

    if (
        typeof library !== "string" ||
        library.length > 200 ||
        library.split("/").includes("..") ||
        !library.startsWith(folder)
    ) {
        throw refuse();
    }

    const beside = library.slice(folder.length);

    if (!LIBRARY.test(beside) || beside === `${addon}.node` || library === binaryPath) {
        throw refuse();
    }

    return beside;
}

/** Check a lockfile read back from disk or memory, seal included. Throws in words for the owner. */
export function checkLockfile(value: unknown, module?: string): PocketDepsLockfile {
    const lock = value as PocketDepsLockfile;
    const invalid = (why: string) => bad(`The build lockfile is not valid: ${why}.`);

    if (lock === null || typeof lock !== "object" || lock.schema !== 1) {
        throw invalid("schema");
    }

    if (typeof lock.module !== "string" || (module !== undefined && lock.module !== module)) {
        throw invalid("module");
    }

    if (!PLATFORMS.includes(lock.platform) || !Number.isSafeInteger(lock.nodeAbi)) {
        throw invalid("platform");
    }

    const { source } = lock;

    if (!(
        (source?.kind === "npm" &&
            NAME.test(source.name) &&
            typeof source.version === "string" &&
            INTEGRITY.test(source.integrity)) ||
        (source?.kind === "git" &&
            typeof source.url === "string" &&
            source.url.startsWith("https://") &&
            SHA.test(source.commitSha) &&
            HEX256.test(source.treeSha256))
    )) {
        throw invalid("source");
    }

    for (const [path, item] of Object.entries(lock.packages ?? {})) {
        if (
            !PATH.test(path) ||
            typeof item?.version !== "string" ||
            item.resolved !== tarballUrl(nameAt(path), item.version) ||
            !INTEGRITY.test(item.integrity)
        ) {
            throw invalid(`package ${path}`);
        }
    }

    for (const binary of lock.nativeBinaries ?? []) {
        const owner = Object.entries(lock.packages).find(
            ([path]) => nameAt(path) === binary.package,
        );

        if (
            owner === undefined ||
            owner[1].integrity !== binary.tarballIntegrity ||
            binary.platform !== lock.platform ||
            typeof binary.addon !== "string" ||
            typeof binary.binaryPath !== "string" ||
            (binary.libraries !== undefined &&
                (!Array.isArray(binary.libraries) ||
                    binary.libraries.length === 0 ||
                    binary.libraries.length > MAX_LIBRARIES))
        ) {
            throw invalid(`native binary ${binary.addon}`);
        }

        for (const library of binary.libraries ?? []) {
            try {
                besideAddon(binary.addon, binary.binaryPath, library);
            } catch {
                throw invalid(`library ${String(library)} of native binary ${binary.addon}`);
            }
        }
    }

    if (sealLockfile(lock).lockfileSha256 !== lock.lockfileSha256) {
        throw invalid("its SHA-256 seal does not match");
    }

    return lock;
}
