/** Read an npm release as data. No npm process, config, hooks, install tree, or extraction to disk. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { modulesWith } from "./config.ts";
import { counts } from "./dropin-digest.ts";
import { HttpError } from "./errors.ts";
import { CAPABILITY, OLDEST_POCKET_API, POCKET_API } from "./extension-web.ts";
import { fileProblem, NAME } from "./gallery/entry.ts";
import { download, type Fetcher } from "./gallery/fetch.ts";
import { textOf } from "./gallery/files.ts";
import type { RecordCall } from "./npm-records.ts";
import { shippedPlugins } from "./plugin-metadata.ts";
import { pocketPackage, pocketVersion } from "./versions.ts";
import { digestsOf, type Digests } from "./staged-dropins.ts";

const semver: {
    valid(version: string): string | null;
    validRange(range: string): string | null;
    satisfies(version: string, range: string, options?: { includePrerelease: boolean }): boolean;
    gt(next: string, before: string): boolean;
} = createRequire(import.meta.url)("semver");

export { semver };

/** The download limit never changes. Only a declared large browser package can expand past it. */
export const NPM_LIMITS = {
    archive: 4 * 1024 * 1024,
    file: 512 * 1024,
    files: 50,
    total: 2 * 1024 * 1024,
    large: { expanded: 16 * 1024 * 1024, total: 8 * 1024 * 1024, file: 4 * 1024 * 1024 },
} as const;

const LARGE_HINT = ' For a larger browser bundle, set piPocket.browser to "large".';

const REGISTRY = "https://registry.npmjs.org";
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const bad = (why: string) => new HttpError(400, why);
const validName = (name: unknown): name is string =>
    typeof name === "string" && name.length <= 214 && PACKAGE.test(name);
const release = (value: unknown): value is string =>
    typeof value === "string" && value.length <= 80 && semver.valid(value) === value;

export function packageSpec(input: unknown): { name: string; version?: string } {
    const match =
        typeof input === "string" &&
        input.length <= 300 &&
        /^(?:npm:)?(.+?)(?:@([^@/]+))?$/.exec(input);
    const name = match && match[1];
    const version = match && match[2];

    if (!validName(name) || (version !== undefined && !release(version))) {
        throw bad(
            "Give an npm package name, optionally with an exact version, such as @orchard/table@1.0.0.",
        );
    }

    return { name, version };
}

/** Only npm's regular ustar files. Never interpret links, special records, path overrides or other tar extensions. */
async function archive(bytes: Uint8Array) {
    const invalid = () =>
        bad("Not a supported npm archive. Use regular files under package/ and no links.");
    const tar = await promisify(gunzip)(bytes, {
        maxOutputLength: NPM_LIMITS.large.expanded,
    }).catch((error) => {
        if (error.code === "ERR_BUFFER_TOO_LARGE") {
            throw bad(`The expanded npm archive exceeds ${NPM_LIMITS.large.expanded} bytes.`);
        }

        throw invalid();
    });
    const files = new Map<string, Buffer>();
    const folded = new Set<string>();

    const octal = (field: Buffer) => {
        const text = field
            .toString("latin1")
            .replace(/[\0 ]+$/, "")
            .trim();

        if (!/^[0-7]+$/.test(text)) {
            throw invalid();
        }

        return parseInt(text, 8);
    };

    const path = (field: Buffer) => field.toString("latin1").replace(/\0+$/, "");
    let at = 0;

    while (at + 512 <= tar.length) {
        const header = tar.subarray(at, at + 512);

        if (header.every((byte) => byte === 0)) {
            // A regular file can put package.json last. Only its checked field can raise the
            // standard limit, and all tar padding counts, including the end records.
            if (tar.length > NPM_LIMITS.archive) {
                const metadata = files.get("package.json");

                if (!metadata || object(json(metadata).piPocket).browser !== "large") {
                    throw bad(
                        `The expanded npm archive exceeds ${NPM_LIMITS.archive} bytes.${LARGE_HINT}`,
                    );
                }
            }

            if (tar.length % 512 || tar.length - at < 1024 || tar.subarray(at).some(Boolean)) {
                throw invalid();
            }

            return files;
        }

        const sum = header.reduce((n, byte, i) => n + (i >= 148 && i < 156 ? 32 : byte), 0);
        const size = octal(header.subarray(124, 136));
        const prefix = path(header.subarray(345, 500));
        const full = (prefix ? `${prefix}/` : "") + path(header.subarray(0, 100));
        const name = full.slice("package/".length);

        if (
            sum !== octal(header.subarray(148, 156)) ||
            header.toString("latin1", 257, 263) !== "ustar\0" ||
            (header[156] !== 48 && header[156] !== 0) ||
            !full.startsWith("package/") ||
            name
                .split("/")
                .some(
                    (part) =>
                        !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part) ||
                        part.toLowerCase() === "node_modules",
                ) ||
            folded.has(name.toLowerCase()) ||
            files.size >= NPM_LIMITS.files + 10 ||
            size > tar.length - at - 512
        ) {
            throw invalid();
        }

        // Enforce the hard ceiling before parsing code. Check for a real client below.
        const limit = /\.(?:m?js|wasm)$/i.test(name) ? NPM_LIMITS.large.file : NPM_LIMITS.file;

        if (size > limit) {
            throw bad(`${name} exceeds the npm limit of ${limit} bytes per file.`);
        }

        folded.add(name.toLowerCase());
        at += 512;
        files.set(name, tar.subarray(at, at + size));
        at += Math.ceil(size / 512) * 512;
    }

    throw invalid();
}

function object(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw bad("Use a Pi Pocket extension with a piPocket object in package.json.");
    }

    return value as Record<string, unknown>;
}

function json(bytes?: Uint8Array) {
    try {
        return object(JSON.parse((bytes && textOf(bytes)) || ""));
    } catch {
        throw bad("Cannot read the npm package metadata as JSON.");
    }
}

export type Contract = { name: string; version: string } | { capability: string; version: string };

/** Exactly the lookup a consumer must make with web.use. A module never implies a capability. */
export function serviceKey(contract: Contract): string {
    return "capability" in contract ? `cap:${contract.capability}` : contract.name;
}

/** A string means this exact publisher only. A contract also identifies the service and its API. */
export type Requirement = string | { version: string; contract: Contract };

/** A receipt belongs to the same change as the code. No package can supply that file. */
export interface Receipt {
    name: string;
    version: string;
    integrity: string;
    module: string;
    api: number;
    contract?: Contract;
    requires: Record<string, Requirement>;
    files: Digests;
}

/** Only a declared service contract can allow another publisher to satisfy a requirement. */
export function compatible(name: string, requirement: Requirement, provider: Receipt): boolean {
    if (typeof requirement === "string") {
        return provider.name === name && semver.satisfies(provider.version, requirement);
    }

    return (
        (provider.name !== name || semver.satisfies(provider.version, requirement.version)) &&
        provider.contract !== undefined &&
        serviceKey(provider.contract) === serviceKey(requirement.contract) &&
        semver.satisfies(provider.contract.version, requirement.contract.version)
    );
}

function range(value: unknown): value is string {
    return (
        typeof value === "string" &&
        /^[0-9A-Za-z.*+~^|=<> -]{1,80}$/.test(value) &&
        !!value.trim() &&
        !!semver.validRange(value)
    );
}

function service(value: unknown, versionCheck: typeof range): Contract {
    const spec = object(value);
    const { name, capability, version } = spec;

    if (Object.keys(spec).length === 2 && versionCheck(version)) {
        if (typeof capability === "string" && CAPABILITY.test(capability)) {
            return { capability, version };
        }

        if (name !== undefined) {
            return { name: moduleName(name), version };
        }
    }

    throw bad("Use one service name or capability and a valid version in the extension contract.");
}

export function contract(value: unknown, module: string): Contract {
    const offered = service(value, release);

    if ("name" in offered && offered.name !== module) {
        throw bad("The extension contract name must match its module.");
    }

    return offered;
}

function requirements(
    value: unknown,
    own: string,
    module: string,
    offered?: Contract,
): Record<string, Requirement> {
    const entries = Object.entries(object(value === undefined ? {} : value));
    const invalid = () =>
        bad("Use up to 16 other npm extension names and version ranges in piPocket.requires.");

    if (entries.length > 16) {
        throw invalid();
    }

    return Object.fromEntries(
        entries.map(([name, spec]): [string, Requirement] => {
            if (!validName(name) || name === own) {
                throw invalid();
            }

            if (range(spec)) {
                return [name, spec];
            }

            if (!spec || typeof spec !== "object") {
                throw invalid();
            }

            const need = object(spec);
            const required = service(need.contract, range);

            if (
                Object.keys(need).length !== 2 ||
                !range(need.version) ||
                serviceKey(required) === module ||
                (offered && serviceKey(required) === serviceKey(offered))
            ) {
                throw invalid();
            }

            return [name, { version: need.version, contract: required }];
        }),
    );
}

function services(fields: Record<string, unknown>, name: string, module: string) {
    const offered = fields.contract === undefined ? undefined : contract(fields.contract, module);

    return {
        ...(offered && { contract: offered }),
        requires: requirements(fields.requires, name, module, offered),
    };
}

/** npm libraries are not extension dependencies. Only libraries already supplied by Pocket can be required. */
function libraries(manifest: Record<string, unknown>, name: string) {
    const resolved: string[] = [];

    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
        const dependencies = Object.entries(
            object(manifest[field] === undefined ? {} : manifest[field]),
        );

        for (const [library, constraint] of dependencies) {
            if (
                dependencies.length > 16 ||
                !validName(library) ||
                library === name ||
                !range(constraint)
            ) {
                throw bad(`Check npm package names and ranges in ${field}.`);
            }

            let version: string | undefined;

            if (library === "pi-pocket") {
                version = pocketVersion();
            } else if (Object.hasOwn(pocketPackage.dependencies ?? {}, library)) {
                const path = join(modulesWith(library), library, "package.json");
                const installed = json(readFileSync(path));

                if (release(installed.version)) {
                    version = installed.version;
                }
            }

            if (
                !version ||
                !semver.satisfies(version, constraint, {
                    includePrerelease: library === "pi-pocket",
                })
            ) {
                throw bad(
                    `Pi Pocket does not supply the library ${library} ${constraint}. Ask the author for a self-contained release. Use piPocket.requires for extensions.`,
                );
            }

            resolved.push(`Library: ${library} ${constraint} (provided: ${version}).`);
        }
    }

    return resolved;
}

function moduleName(value: unknown): string {
    if (
        typeof value !== "string" ||
        !NAME.test(value) ||
        value.startsWith("pocket-") ||
        shippedPlugins.names().has(value) ||
        fileProblem(`${value}.ts`, value) ||
        value === "node_modules"
    ) {
        throw bad("Use a non-reserved drop-in name in piPocket.module.");
    }

    return value;
}

export function receipt(bytes: Buffer): Receipt {
    const entry = json(bytes);
    const { name, version, integrity, api } = entry;
    const module = moduleName(entry.module);
    const files = object(entry.files);

    if (
        !validName(name) ||
        !release(version) ||
        typeof integrity !== "string" ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) ||
        typeof api !== "number" ||
        !Number.isSafeInteger(api) ||
        !Object.hasOwn(files, `${module}.ts`) ||
        Object.entries(files).some(
            ([path, hash]) =>
                fileProblem(path, module) ||
                typeof hash !== "string" ||
                !/^[a-f0-9]{64}$/.test(hash),
        )
    ) {
        throw bad("Invalid npm extension receipt.");
    }

    return {
        name,
        version,
        integrity,
        api,
        module,
        ...services(entry, name, module),
        files: files as Digests,
    };
}

export async function npmPackage(
    fetcher: Fetcher,
    spec: ReturnType<typeof packageSpec>,
    signal?: AbortSignal,
) {
    const { name } = spec;
    const get = (url: string, limit: number) =>
        download(fetcher, url, limit, name, { signal, sameHost: true });
    const meta = json(
        await get(
            `${REGISTRY}/${name.replace("/", "%2f")}/${spec.version ?? "latest"}`,
            NPM_LIMITS.file,
        ),
    );
    const version = meta.version;

    if (meta.name !== name || !release(version) || (spec.version && spec.version !== version)) {
        throw bad("The registry did not return the requested npm package and version.");
    }

    const { integrity, tarball } = object(meta.dist);
    const url = `${REGISTRY}/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;

    if (tarball !== url || typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
        throw bad("Use a public npm release with the registry tarball and SHA-512 integrity.");
    }

    const packed = await get(url, NPM_LIMITS.archive);

    const { entry, files, provided, browser, records } = await checkNpmArchive(packed, {
        name,
        version,
        integrity,
    });

    files.set(`${entry.module}.npm.json`, Buffer.from(JSON.stringify(entry, null, 2) + "\n"));

    return { entry, files, provided, browser, records };
}

/** Both a local author pack and the verified registry bytes take this path. Only the installer adds a receipt. */
export async function checkNpmArchive(
    packed: Uint8Array,
    expected?: Pick<Receipt, "name" | "version" | "integrity">,
) {
    if (packed.length > NPM_LIMITS.archive) {
        throw bad(`The npm archive exceeds ${NPM_LIMITS.archive} bytes.`);
    }

    const integrity = `sha512-${createHash("sha512").update(packed).digest("base64")}`;

    if (expected && expected.integrity !== integrity) {
        throw bad("The npm package failed its integrity check.");
    }

    const entries = await archive(packed);
    const manifest = json(entries.get("package.json"));
    const { name, version } = manifest;
    const pocket = object(manifest.piPocket);
    const module = moduleName(pocket.module);
    const api = pocket.api;

    if (
        !validName(name) ||
        !release(version) ||
        (expected && (expected.name !== name || expected.version !== version)) ||
        Object.keys(pocket).some(
            (key) => !["module", "api", "requires", "contract", "browser"].includes(key),
        )
    ) {
        throw bad("Check the package name, version and piPocket fields in package.json.");
    }

    const large = pocket.browser === "large";

    if (pocket.browser !== undefined && !large) {
        throw bad('Omit piPocket.browser or set it to "large".');
    }

    if (
        typeof api !== "number" ||
        !Number.isInteger(api) ||
        api < OLDEST_POCKET_API ||
        api > POCKET_API
    ) {
        throw bad(
            `This Pi Pocket supports extension API ${OLDEST_POCKET_API} to ${POCKET_API}. Check piPocket.api.`,
        );
    }

    // A declared contract is a type export, not a second runtime entry point.
    const types = entries.get("contract.d.ts");
    const exported = (manifest.exports as Record<string, { types?: unknown }> | undefined)?.[
        "./contract"
    ];

    if (
        pocket.contract !== undefined &&
        (!types ||
            !textOf(types)?.trim() ||
            exported?.types !== "./contract.d.ts" ||
            Object.keys(exported).length !== 1)
    ) {
        throw bad("Publish contract.d.ts as the ./contract types export for piPocket.contract.");
    }

    const peers = services(pocket, name, module);
    const provided = libraries(manifest, name);
    const files = new Map<string, Buffer>();
    let total = 0;
    let scripts = 0;

    for (const [path, bytes] of entries) {
        if (
            path === "package.json" ||
            /^(?:readme|licen[sc]e|changelog|notice)(?:\.(?:md|txt))?$/i.test(path)
        ) {
            continue;
        }

        const text = textOf(bytes);

        if (
            /\.(?:[cm]?[jt]s|json|css)$/i.test(path) &&
            (text === undefined || /[\u202a-\u202e\u2066-\u2069]/.test(text))
        ) {
            throw bad(`${path} must be plain UTF-8 without direction controls.`);
        }

        if (path === "contract.d.ts") {
            continue;
        }

        const problem = fileProblem(path, module);

        if (problem || !counts(path)) {
            throw bad(
                `Cannot install ${path}: ${problem || "not a drop-in file"}. Check package.json files.`,
            );
        }

        files.set(path, bytes);
        total += bytes.length;

        if (/\.m?js$/i.test(path)) {
            scripts += bytes.length;
        }
    }

    if (files.size > NPM_LIMITS.files) {
        throw bad(`An npm extension can install at most ${NPM_LIMITS.files} files.`);
    }

    const limit = large ? NPM_LIMITS.large.total : NPM_LIMITS.total;

    if (total > limit) {
        const remaining = Math.max(0, limit - (total - scripts));
        const detail = scripts
            ? ` JavaScript (.js and .mjs) uses ${scripts} bytes; ${remaining} bytes remain after the other files.`
            : "";

        throw bad(
            `The installed files use ${total} bytes. The npm limit is ${limit} bytes.${detail}` +
                (!large &&
                total <= NPM_LIMITS.large.total &&
                (scripts || [...files.keys()].some((path) => /\.wasm$/i.test(path)))
                    ? LARGE_HINT
                    : ""),
        );
    }

    if (!files.has(`${module}.ts`)) {
        throw bad(`There is no file ${module}.ts`);
    }

    const { checkNpmCode } = await import("./npm-code.ts");
    const records: RecordCall[] = [];
    const browser = checkNpmCode(
        module,
        api,
        files,
        new Set(Object.keys(pocketPackage.dependencies ?? {})),
        records,
    );

    if (large && (!browser.bundle || total - browser.bundle > NPM_LIMITS.total)) {
        throw bad(
            `Only JavaScript and WebAssembly in a declared web.client bundle can use the extra browser budget. All other files together must fit in ${NPM_LIMITS.total} bytes.`,
        );
    }

    const entry: Receipt = {
        name,
        version,
        integrity,
        api,
        module,
        ...peers,
        files: digestsOf(files),
    };

    return { entry, files, provided, manifest, types, browser: { ...browser, large }, records };
}
