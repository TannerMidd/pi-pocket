/**
 * Stage A of a machine build, for the npm registry: resolve a package's dependency tree to exact releases, download
 * each tarball from `https://registry.npmjs.org` only, and check its SHA-512. No code runs here, and no npm process: the
 * registry is read as data, and lifecycle scripts are only counted for the card (they never run).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
    PocketBuildManifest,
    PocketDepsLockfile,
    SupportedPlatformArch,
} from "./api/dep-builder.ts";
import { HttpError } from "./errors.ts";
import type { Fetcher } from "./gallery/fetch.ts";
import { ARCHIVE_LIMITS } from "./dep-archive.ts";
import { REGISTRY, sha256, sha512Integrity, tarballUrl } from "./dep-lockfile.ts";
import { semver } from "./npm-package.ts";

const MiB = 1024 * 1024;

/** The caps of one Stage A fetch. */
export const FETCH_LIMITS = {
    /** All tarballs of one lockfile, compressed. */
    total: 256 * MiB,
    /** Packages in one tree. */
    packages: 1024,
    /** One registry document (abbreviated metadata). */
    metadata: 32 * MiB,
    /** How long one request may take. */
    requestMs: 120_000,
} as const;

const bad = (message: string) => new HttpError(400, message);
const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const RANGE = /^[0-9A-Za-z.*+~^|=<> -]{1,80}$/;

const extendedSemver = semver as typeof semver & {
    maxSatisfying(versions: readonly string[], range: string): string | null;
};

/** One release in the registry's abbreviated metadata. */
interface Release {
    readonly name: string;
    readonly version: string;
    readonly dependencies?: Record<string, string>;
    readonly optionalDependencies?: Record<string, string>;
    readonly os?: readonly string[];
    readonly cpu?: readonly string[];
    readonly hasInstallScript?: boolean;
    readonly dist?: { readonly tarball?: string; readonly integrity?: string };
}

interface Packument {
    readonly name: string;
    readonly "dist-tags"?: Record<string, string>;
    readonly versions?: Record<string, Release>;
}

/**
 * GET a registry address, https://registry.npmjs.org only, with no redirect followed, `limit` bytes at most, and a
 * time limit. `fetcher` is `app.gallery.fetch` (tests stand in for it).
 */
export async function registryGet(
    fetcher: Fetcher,
    url: string,
    limit: number,
    what: string,
    signal?: AbortSignal,
    accept?: string,
): Promise<Buffer> {
    if (!url.startsWith(`${REGISTRY}/`)) {
        throw new HttpError(502, `${what}: Pi Pocket reads packages from ${REGISTRY} only.`);
    }

    const stop = AbortSignal.any([
        AbortSignal.timeout(FETCH_LIMITS.requestMs),
        ...(signal === undefined ? [] : [signal]),
    ]);
    let response: Response;

    try {
        response = await fetcher(url, {
            redirect: "manual",
            signal: stop,
            headers: { "user-agent": "pi-pocket", ...(accept && { accept }) },
        });
    } catch {
        throw new HttpError(502, `${what}: could not reach the npm registry.`);
    }

    if (!response.ok) {
        await response.body?.cancel().catch(() => {});

        throw new HttpError(502, `${what}: the npm registry answered ${response.status}.`);
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body?.getReader();

    for (;;) {
        const chunk = await reader?.read().catch(() => {
            throw new HttpError(502, `${what}: the download broke off.`);
        });

        if (chunk === undefined || chunk.done) {
            break;
        }

        total += chunk.value.byteLength;

        if (total > limit) {
            await reader?.cancel().catch(() => {});

            throw bad(`${what} is larger than ${limit} bytes.`);
        }

        chunks.push(chunk.value);
    }

    return Buffer.concat(chunks);
}

/** Whether a release's `os`/`cpu` lists allow this platform (npm's rules: a `!` entry excludes). */
function fits(list: readonly string[] | undefined, value: string): boolean {
    if (!Array.isArray(list) || list.length === 0) {
        return true;
    }

    if (list.includes(`!${value}`)) {
        return false;
    }

    const allowed = list.filter((each) => !each.startsWith("!"));

    return allowed.length === 0 || allowed.includes(value);
}

/** One package of the resolved tree, by its install path (`node_modules/a/node_modules/b`). */
export interface Resolved {
    readonly name: string;
    readonly version: string;
    readonly integrity: string;
    readonly scripts: boolean;
}

/** Reads registry metadata once per name for one resolution. */
class Registry {
    readonly #documents = new Map<string, Promise<Packument>>();
    readonly #fetcher: Fetcher;
    readonly #signal: AbortSignal | undefined;

    constructor(fetcher: Fetcher, signal?: AbortSignal) {
        this.#fetcher = fetcher;
        this.#signal = signal;
    }

    packument(name: string): Promise<Packument> {
        let document = this.#documents.get(name);

        if (document === undefined) {
            document = registryGet(
                this.#fetcher,
                `${REGISTRY}/${name.replace("/", "%2f")}`,
                FETCH_LIMITS.metadata,
                `The npm metadata of ${name}`,
                this.#signal,
                "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8",
            ).then((bytes) => {
                let parsed: Packument;

                try {
                    parsed = JSON.parse(bytes.toString("utf8"));
                } catch {
                    throw new HttpError(502, `The npm metadata of ${name} is not JSON.`);
                }

                if (parsed?.name !== name || typeof parsed.versions !== "object") {
                    throw new HttpError(502, `The npm registry did not return ${name}.`);
                }

                return parsed;
            });
            this.#documents.set(name, document);
        }

        return document;
    }

    /** The release `range` picks: the `latest` tag when it fits, else the highest that fits. */
    async pick(name: string, range: string): Promise<Release> {
        if (!NAME.test(name) || name.length > 214) {
            throw bad(`${name} is not an npm package name.`);
        }

        // An exact version or a tag: its own document, as npm reads one release (no whole packument).
        if (semver.valid(range) === range || /^[a-z][a-z0-9-]*$/.test(range)) {
            return this.#one(name, range);
        }

        if (!RANGE.test(range) || semver.validRange(range) === null) {
            throw bad(
                `${name}@${range}: a machine build takes registry version ranges only, not git, file, alias, or URL dependencies.`,
            );
        }

        const document = await this.packument(name);
        const versions = Object.keys(document.versions ?? {});
        const latest = document["dist-tags"]?.latest;
        const version =
            latest !== undefined && semver.satisfies(latest, range)
                ? latest
                : extendedSemver.maxSatisfying(versions, range);
        const release = version === null ? undefined : document.versions?.[version];

        if (release === undefined || release.version !== version) {
            throw bad(`No release of ${name} fits ${range}.`);
        }

        return checked(name, release);
    }

    /** One release's own document: `<registry>/<name>/<version or tag>`. */
    async #one(name: string, versionOrTag: string): Promise<Release> {
        const bytes = await registryGet(
            this.#fetcher,
            `${REGISTRY}/${name.replace("/", "%2f")}/${versionOrTag}`,
            FETCH_LIMITS.metadata,
            `The npm metadata of ${name}@${versionOrTag}`,
            this.#signal,
        );
        let release: Release;

        try {
            release = JSON.parse(bytes.toString("utf8"));
        } catch {
            throw new HttpError(502, `The npm metadata of ${name} is not JSON.`);
        }

        if (
            release?.name !== name ||
            typeof release.version !== "string" ||
            semver.valid(release.version) !== release.version ||
            (semver.valid(versionOrTag) === versionOrTag && release.version !== versionOrTag)
        ) {
            throw new HttpError(502, `The npm registry did not return ${name}@${versionOrTag}.`);
        }

        return checked(name, release);
    }
}

/** A release with its registry tarball and SHA-512 integrity, or a refusal. */
function checked(name: string, release: Release): Release {
    const { version } = release;
    const integrity = release.dist?.integrity;

    if (
        release.dist?.tarball !== tarballUrl(name, version) ||
        typeof integrity !== "string" ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)
    ) {
        throw bad(`${name}@${version} has no registry tarball with a SHA-512 integrity.`);
    }

    return release;
}

/** The folder a requirement of the package at `from` finds `name` in, nearest first (Node's lookup). */
function lookupChain(from: string, name: string): string[] {
    const segments = from === "" ? [] : from.slice("node_modules/".length).split("/node_modules/");
    const chain: string[] = [];

    for (let depth = segments.length; depth >= 0; depth--) {
        const base = segments.slice(0, depth);

        chain.push(
            ["node_modules", ...base.flatMap((each) => [each, "node_modules"]), name].join("/"),
        );
    }

    return chain;
}

/**
 * Resolve `dependencies` (and `optionalDependencies` that fit `platform`) to a tree of exact releases, placed as npm
 * places them: at the top when nothing there conflicts, else under the package that needs it.
 */
export async function resolveTree(
    fetcher: Fetcher,
    roots: { dependencies?: unknown; optionalDependencies?: unknown },
    platform: SupportedPlatformArch,
    signal?: AbortSignal,
    otherPlatforms: ReadonlySet<string> = new Set(),
): Promise<Map<string, Resolved>> {
    const [os, cpu] = platform.split("-") as [string, string];
    const registry = new Registry(fetcher, signal);
    const tree = new Map<string, Resolved>();
    const queue: { from: string; name: string; range: string; optional: boolean }[] = [];

    const entries = (value: unknown, field: string): [string, string][] => {
        if (value === undefined) {
            return [];
        }

        if (value === null || typeof value !== "object" || Array.isArray(value)) {
            throw bad(`Check ${field} in package.json.`);
        }

        return Object.entries(value as Record<string, unknown>).map(([name, range]) => {
            if (typeof range !== "string") {
                throw bad(`Check ${field}.${name} in package.json.`);
            }

            return [name, range];
        });
    };

    for (const [name, range] of entries(roots.dependencies, "dependencies")) {
        queue.push({ from: "", name, range, optional: false });
    }

    for (const [name, range] of entries(roots.optionalDependencies, "optionalDependencies")) {
        queue.push({ from: "", name, range, optional: true });
    }

    while (queue.length > 0) {
        const { from, name, range, optional } = queue.shift()!;
        const chain = lookupChain(from, name);
        const found = chain.find((path) => tree.has(path));

        if (found !== undefined && semver.satisfies(tree.get(found)!.version, range)) {
            continue;
        }

        // Another platform's prebuild (`piPocket.build.nativeAddons`): not even its metadata is read.
        if (optional && otherPlatforms.has(name)) {
            continue;
        }

        let release: Release;

        try {
            release = await registry.pick(name, range);
        } catch (error) {
            if (optional) {
                continue;
            }

            throw error;
        }

        if (!fits(release.os, os) || !fits(release.cpu, cpu)) {
            if (optional) {
                continue;
            }

            throw bad(`${name}@${release.version} does not run on ${platform}.`);
        }

        const path = found === undefined ? chain.at(-1)! : chain[0]!;

        if (tree.has(path)) {
            throw bad(
                `${name} is needed in two versions at ${path}. Ask the author to align them.`,
            );
        }

        if (tree.size >= FETCH_LIMITS.packages) {
            throw bad(`The dependency tree has more than ${FETCH_LIMITS.packages} packages.`);
        }

        tree.set(path, {
            name,
            version: release.version,
            integrity: release.dist!.integrity!,
            scripts: release.hasInstallScript === true,
        });

        for (const [child, childRange] of entries(release.dependencies, `${name} dependencies`)) {
            queue.push({ from: path, name: child, range: childRange, optional: false });
        }

        for (const [child, childRange] of entries(
            release.optionalDependencies,
            `${name} optionalDependencies`,
        )) {
            queue.push({ from: path, name: child, range: childRange, optional: true });
        }
    }

    return new Map([...tree].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The release of the extension itself: the exact version asked for, or the `latest` tag. */
export async function sourceRelease(
    fetcher: Fetcher,
    name: string,
    version: string | undefined,
    signal?: AbortSignal,
): Promise<{ version: string; integrity: string }> {
    const release = await new Registry(fetcher, signal).pick(name, version ?? "latest");

    return { version: release.version, integrity: release.dist!.integrity! };
}

/** Where verified tarballs wait between Stage A and Stage B (host-only). */
export class TarballCache {
    readonly #folder: string;

    constructor(folder: string) {
        this.#folder = folder;
    }

    #path(integrity: string) {
        return join(this.#folder, `${sha256(integrity)}.tgz`);
    }

    /**
     * The verified bytes of `integrity` from the cache, with no network: the unpacking and the bundling read only what
     * the fetch before the card verified. Undefined when they are not there (or no longer verify).
     */
    read(integrity: string): Buffer | undefined {
        const path = this.#path(integrity);

        if (!existsSync(path)) {
            return undefined;
        }

        const bytes = readFileSync(path);

        return sha512Integrity(bytes) === integrity ? bytes : undefined;
    }

    /** The verified bytes of `integrity`: from the cache, else downloaded from `url` (Stage A). */
    async get(
        fetcher: Fetcher,
        url: string,
        integrity: string,
        what: string,
        signal?: AbortSignal,
    ): Promise<Buffer> {
        const path = this.#path(integrity);

        if (existsSync(path)) {
            const bytes = readFileSync(path);

            if (sha512Integrity(bytes) === integrity) {
                return bytes;
            }
        }

        const bytes = await registryGet(fetcher, url, ARCHIVE_LIMITS.compressed, what, signal);

        if (sha512Integrity(bytes) !== integrity) {
            throw bad(`${what} failed its SHA-512 integrity check.`);
        }

        mkdirSync(this.#folder, { recursive: true, mode: 0o700 });

        const part = `${path}.${process.pid}.part`;

        writeFileSync(part, bytes, { mode: 0o600 });
        renameSync(part, path);

        return bytes;
    }
}

/** The native prebuilds of `manifest` for `platform`, found in `tree`. Throws when one is missing. */
export function nativeBinaries(
    build: PocketBuildManifest,
    tree: ReadonlyMap<string, Resolved>,
    platform: SupportedPlatformArch,
): PocketDepsLockfile["nativeBinaries"] {
    const napi = Number(process.versions.napi);

    return Object.entries(build.nativeAddons ?? {}).map(([addon, spec]) => {
        const prebuild = spec.platforms[platform];

        if (prebuild === undefined) {
            throw bad(`The native addon ${addon} has no prebuild for ${platform}.`);
        }

        if (spec.minNapiVersion > napi) {
            throw bad(
                `The native addon ${addon} needs N-API ${spec.minNapiVersion}; this Node has ${napi}.`,
            );
        }

        const owner = [...tree].find(([, item]) => item.name === prebuild.package);

        if (owner === undefined) {
            throw bad(
                `The native addon ${addon} names ${prebuild.package}, which is not in the dependency tree. Add it to dependencies or optionalDependencies.`,
            );
        }

        return {
            addon,
            package: prebuild.package,
            binaryPath: prebuild.binaryPath,
            platform,
            tarballIntegrity: owner[1].integrity,
            ...(prebuild.libraries !== undefined &&
                prebuild.libraries.length > 0 && { libraries: [...prebuild.libraries] }),
        };
    });
}

/** The prebuild packages that `build` names for other platforms only: Stage A never reads them. */
export function otherPlatformPackages(
    build: PocketBuildManifest,
    platform: SupportedPlatformArch,
): Set<string> {
    const other = new Set<string>();
    const own = new Set<string>();

    for (const spec of Object.values(build.nativeAddons ?? {})) {
        for (const [each, prebuild] of Object.entries(spec.platforms)) {
            (each === platform ? own : other).add(prebuild!.package);
        }
    }

    return new Set([...other].filter((name) => !own.has(name)));
}
