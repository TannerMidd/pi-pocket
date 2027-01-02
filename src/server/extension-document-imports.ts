/**
 * Native drop-in imports retain the pre-1.4 document checkpoint default without changing Pi Durable itself, and get
 * TypeBox's `Type` from `@earendil-works/pi-ai` as before Pi 1.5. A package a drop-in does not have of its own comes
 * from Pi Pocket's, with no `node_modules` link. A drop-in's own ES helpers load with its version.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { LOADABLE, pathKey } from "./checked-sources.ts";
import { createRequire, registerHooks } from "node:module";
import { compileFunction } from "node:vm";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkNames } from "./dropin-digest.ts";
import { MAX_FILES } from "./extension-web.ts";
import { MAX_TOTAL_BYTES } from "./module-edits.ts";
import { serverBundle } from "./npm-server-bundle.ts";

const compatUrl = new URL("./extension-document-compat.ts", import.meta.url).href;
const piAiUrl = new URL("./extension-pi-ai-compat.ts", import.meta.url).href;
/** What an edit of a built-in module gets: the real package, with a check of each document it defines. */
const editUrl = new URL("./module-edit-documents.ts", import.meta.url).href;
/** Pi Pocket's own package root: a package resolved from here is the very one the server runs. */
const appUrl = new URL("../../package.json", import.meta.url).href;
const appRequire = createRequire(appUrl);

const NOT_FOUND = new Set(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"]);

/** Not a path or a URL: `preact`, `@earendil-works/pi-mcp/oauth`. */
function isBare(specifier: string): boolean {
    return !/^(\.{0,2}\/|[a-zA-Z][a-zA-Z\d+.-]*:|#|\\)/.test(specifier);
}

type Scope = {
    directory: string;
    report: (message: string) => void;
    warned: Set<string>;
    helper: (file: string, version: string, path: string, source?: string | Uint8Array) => void;
    /** The folder is a version of a built-in module: it imports what the installed one does. Throws to refuse one. */
    document?: (kind: string, version: number) => void;
};
type Owner = {
    scope: Scope;
    module: string;
    root: string;
    version?: string;
    stage?: StagedSources | null;
    serverBundle?: boolean;
    /**
     * What the check before this load read (`expectSources`): the digest of each own file and root helper, by real path,
     * and the real path of the drop-in folder. An import of any other file of the folder, or of other bytes, fails.
     */
    expected?: Expected;
};

type Expected = {
    readonly digests: ReadonlyMap<string, string>;
    readonly folder: string;
    /** Each path that the module can import, and the real path that it resolved to at the check. */
    readonly paths: ReadonlyMap<string, string>;
};

/** The real path of a file, or undefined when it is not there. */
function realOf(path: string): string | undefined {
    try {
        return realpathSync.native(path);
    } catch {
        return undefined;
    }
}

/**
 * Fail closed (Astra and Opus round 4): a file that is code or JSON, in the drop-in folder or in the checked set, loads
 * only with the checked bytes. Throws for any other. Answers the bytes to load, read once.
 */
function checkedBytes(
    expected: Expected,
    path: string,
    source: Uint8Array | undefined,
): Uint8Array | undefined {
    const actual = realOf(path) ?? path;
    const real = pathKey(actual);
    const inFolder =
        (real === expected.folder || real.startsWith(expected.folder + sep)) &&
        !real.split(sep).includes("node_modules");

    // A package is not the drop-in's code: it is not checked here.
    if (!inFolder && !expected.digests.has(real)) {
        return undefined;
    }

    const bytes = source ?? readFileSync(actual);
    const want = expected.digests.get(real);

    if (want === undefined || want !== createHash("sha256").update(bytes).digest("hex")) {
        const name = inFolder ? relative(expected.folder, real).split(sep).join("/") : real;

        throw new Error(
            want === undefined
                ? `${name} is not one of the files that were checked before this load: the version before stays, and the new files are a new save`
                : `${name} changed since it was checked: the version before stays, and the new files are a new save`,
        );
    }

    return bytes;
}

const scopes = new Map<string, Scope>();
const owners = new Map<string, Owner>();
let registered = false;

function ownerOf(url: string): Owner | undefined {
    const known = owners.get(url);

    if (known !== undefined) {
        return known;
    }

    for (const scope of scopes.values()) {
        if (url.startsWith(scope.directory)) {
            const module = decodeURIComponent(url.slice(scope.directory.length).split(/[/?#]/)[0]!);

            return { scope, module: module.replace(/\.ts$/, ""), root: scope.directory };
        }
    }

    return undefined;
}

/** Only the loader starts a version. An arbitrary file address or query cannot start one. */
export function dropInEntry(directory: string, file: string, version: string): string {
    const url = `${pathToFileURL(join(directory, file)).href}?v=${version}`;
    const root = new URL("./", url).href;
    const scope = scopes.get(root);

    if (scope !== undefined) {
        owners.set(url, { scope, module: file.slice(0, -3), root, version });
    }

    return url;
}

/**
 * Bind a load from the folder to the bytes that its check read: each own file and shared helper that it imports must
 * have this digest, by name in the folder. Else its import fails.
 */
export function expectSources(
    url: string,
    digests: ReadonlyMap<string, string>,
    directory: string,
    paths: ReadonlyMap<string, string> = new Map(),
): void {
    const owner = owners.get(url);

    if (owner !== undefined) {
        owner.expected = { digests, folder: pathKey(realOf(directory) ?? directory), paths };
    }
}

/** Only a root helper, never a declaration, test or extension entry. */
export function sharedHelper(name: string): boolean {
    return /^_[^/\\]*\.[jt]s$/.test(name) && !/\.(?:d|test)\.ts$/.test(name);
}

/** Files that can have one address per load. Edits of shipped modules keep their existing TS-only graph. */
function sourceOf(owner: Owner, name: string): boolean {
    const parts = name.split("/");

    if (
        !/\.m?[jt]s$/.test(name) ||
        /\.(?:test|d)\.m?ts$/.test(name) ||
        (owner.scope.document !== undefined && !name.endsWith(".ts")) ||
        parts.some((part) => !part || part.startsWith(".") || part.toLowerCase() === "node_modules")
    ) {
        return false;
    }

    if (name === `${owner.module}.mjs`) {
        return (owner.serverBundle ??= serverBundle(
            fileURLToPath(owner.root),
            owner.module,
            owner.stage?.files,
        ));
    }

    return parts.length > 1
        ? parts[0] === owner.module
        : sharedHelper(name) || name === `${owner.module}.ts` || name === `${owner.module}.js`;
}

/** Follow `_helper.ts`, `<module>/…`, or a cycle back to this entry. Never another module or a package. */
function localSource(
    owner: Owner | undefined,
    parent: string | undefined,
    specifier: string,
    resolved?: string,
    esImport = true,
): string | undefined {
    if (owner?.version === undefined || !/^\.\.?\//.test(specifier)) {
        return;
    }

    const url = new URL(specifier, parent);

    // A link resolves to another address. Leave that graph and its cache to Node.
    if (
        !url.href.startsWith(owner.scope.directory) ||
        (resolved !== undefined && resolved !== url.href)
    ) {
        return;
    }

    const path = fileURLToPath(url);
    const name = path.slice(fileURLToPath(owner.scope.directory).length).split(sep).join("/");
    const file = `${owner.module}.ts`;

    if (!sourceOf(owner, name) || (!esImport && !name.endsWith(".ts"))) {
        return;
    }

    // Keep watching a missing helper only if its folder still exists and is not a link.
    if (resolved === undefined) {
        try {
            if (realpathSync.native(dirname(path)) !== dirname(path)) {
                return;
            }
        } catch {
            return;
        }
    }

    // For ambiguous .js, Node knows the format only after reading the source. Do not watch a CommonJS helper.
    if (name !== file && (resolved === undefined || !name.endsWith(".js"))) {
        owner.scope.helper(file, owner.version, path);
    }

    if (resolved !== undefined) {
        // Keep the author's query and fragment intact.
        url.search += `${url.search ? "&" : "?"}v=${owner.version}`;
        owners.set(url.href, owner);

        return url.href;
    }
}

/** Add one loader's drop-in folder. The native hook also follows explicitly symlinked extension source files. */
export function documentImports(
    directory: string,
    report: Scope["report"],
    helper: Scope["helper"],
    document?: Scope["document"],
) {
    const folder = pathToFileURL(directory.endsWith(sep) ? directory : directory + sep).href;
    const scope: Scope = { directory: folder, report, warned: new Set(), helper, document };

    scopes.set(folder, scope);

    if (!registered) {
        registerHooks({
            resolve(specifier, context, nextResolve) {
                const parent =
                    context.parentURL === undefined ? undefined : ownerOf(context.parentURL);

                // Resolve the public API against the running package, never a second copy near the drop-in.
                if (parent !== undefined && specifier.startsWith("pi-pocket/api/")) {
                    return nextResolve(specifier, { ...context, parentURL: appUrl });
                }

                if (specifier === "@earendil-works/pi-durable" && parent !== undefined) {
                    const target = new URL(parent.scope.document ? editUrl : compatUrl);

                    target.searchParams.set("folder", parent.scope.directory);
                    target.searchParams.set("module", parent.module);

                    return { url: target.href, shortCircuit: true };
                }

                if (
                    specifier === "@earendil-works/pi-ai" &&
                    parent !== undefined &&
                    parent.scope.document === undefined
                ) {
                    return { url: piAiUrl, shortCircuit: true };
                }

                let resolved: ReturnType<typeof nextResolve>;
                const esImport =
                    parent?.version !== undefined &&
                    Array.from(context.conditions).includes("import");

                try {
                    resolved = nextResolve(specifier, context);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") {
                        localSource(parent, context.parentURL, specifier, undefined, esImport);
                    }

                    // Where links are blocked, the drop-in folder has no `node_modules` link to Pi Pocket's packages:
                    // resolve as Pi Pocket itself does. A package the drop-in has of its own resolved above.
                    if (
                        parent === undefined ||
                        !isBare(specifier) ||
                        !NOT_FOUND.has((error as NodeJS.ErrnoException).code ?? "")
                    ) {
                        throw error;
                    }

                    try {
                        // `require` ignores another `parentURL`: Pi Pocket's own `require` finds it instead.
                        return (error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND"
                            ? { url: pathToFileURL(appRequire.resolve(specifier)).href }
                            : nextResolve(specifier, { ...context, parentURL: appUrl });
                    } catch {
                        throw error;
                    }
                }

                const local = localSource(
                    parent,
                    context.parentURL,
                    specifier,
                    resolved.url,
                    esImport && resolved.format !== "commonjs",
                );

                if (local !== undefined) {
                    return { ...resolved, url: local };
                }

                // Node resolves symlinks before the next parentURL. Follow only imports inside extension source
                // trees, not arbitrary shared dependencies: a shared helper can also run on behalf of core.
                const requestedUrl = specifier.startsWith("file:")
                    ? specifier
                    : parent !== undefined && specifier.startsWith(".")
                      ? new URL(specifier, context.parentURL).href
                      : undefined;
                const requested =
                    requestedUrl === undefined
                        ? undefined
                        : parent !== undefined && requestedUrl.startsWith(parent.root)
                          ? parent
                          : ownerOf(requestedUrl);
                const owner =
                    parent !== undefined && resolved.url.startsWith(parent.root)
                        ? parent
                        : (requested ?? ownerOf(resolved.url));

                // A link in the folder resolves to its target: its real path must be one that was checked (fail closed).
                if (
                    parent?.expected !== undefined &&
                    requestedUrl?.startsWith("file:") === true &&
                    resolved.url.startsWith("file:")
                ) {
                    const resolvedReal = realOf(fileURLToPath(resolved.url));
                    const real = resolvedReal === undefined ? undefined : pathKey(resolvedReal);
                    const requestedPath = pathKey(fileURLToPath(requestedUrl));
                    const requestedActual = realOf(fileURLToPath(requestedUrl));
                    const requestedReal =
                        requestedActual === undefined ? undefined : pathKey(requestedActual);
                    const { folder, digests, paths } = parent.expected;
                    const inFolder = (path: string) =>
                        (path === folder || path.startsWith(folder + sep)) &&
                        !path.split(sep).includes("node_modules");

                    // The path binds to the target that it had at the check: a link that points elsewhere now is refused,
                    // also to another checked file (Astra round 5).
                    const bound = paths.get(requestedPath);

                    if (
                        inFolder(requestedPath) &&
                        LOADABLE.test(requestedPath) &&
                        paths.size > 0 &&
                        (bound === undefined || bound !== requestedReal)
                    ) {
                        throw new Error(
                            `${specifier} is not one of the files that were checked before this load, or it leads elsewhere now: the version before stays`,
                        );
                    }

                    if (
                        requestedReal !== undefined &&
                        (inFolder(requestedPath) || inFolder(requestedReal)) &&
                        LOADABLE.test(requestedReal) &&
                        !digests.has(requestedReal)
                    ) {
                        throw new Error(
                            `${specifier} is not one of the files that were checked before this load: the version before stays`,
                        );
                    }

                    if (
                        requestedReal !== undefined &&
                        real !== undefined &&
                        real !== requestedReal
                    ) {
                        throw new Error(
                            `${specifier} changed since it was checked: the version before stays`,
                        );
                    }
                }

                if (owner !== undefined && resolved.url.startsWith("file:")) {
                    const known = owners.get(resolved.url);

                    if (known === undefined) {
                        owners.set(resolved.url, {
                            scope: owner.scope,
                            module: owner.module,
                            root: resolved.url.startsWith(owner.root)
                                ? owner.root
                                : new URL("./", resolved.url).href,
                            ...(owner.expected !== undefined && { expected: owner.expected }),
                        });
                    } else if (owner.expected !== undefined && known.expected === undefined) {
                        known.expected = owner.expected;
                    }
                }

                return resolved;
            },
            load(url, context, nextLoad) {
                const loaded = nextLoad(url, context);
                const owner = owners.get(url);

                // The checked bytes only, for every format (ESM, CommonJS, JSON): fail closed (`checkedBytes`).
                if (owner?.expected !== undefined && url.startsWith("file:")) {
                    const source = loaded.source;
                    const given =
                        source == null
                            ? undefined
                            : typeof source === "string"
                              ? Buffer.from(source)
                              : source instanceof ArrayBuffer
                                ? new Uint8Array(source)
                                : new Uint8Array(
                                      source.buffer,
                                      source.byteOffset,
                                      source.byteLength,
                                  );
                    const path = fileURLToPath(url);

                    if (LOADABLE.test(path)) {
                        const bytes = checkedBytes(owner.expected, path, given);

                        // Node reads a CommonJS source itself: give it the checked bytes instead.
                        if (bytes !== undefined && given === undefined) {
                            return { ...loaded, source: bytes };
                        }
                    }
                }

                if (
                    owner?.version !== undefined &&
                    loaded.format === "module" &&
                    fileURLToPath(url).endsWith(".js")
                ) {
                    const source = loaded.source;
                    const bytes =
                        source == null || typeof source === "string"
                            ? (source ?? undefined)
                            : source instanceof ArrayBuffer
                              ? new Uint8Array(source)
                              : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);

                    owner.scope.helper(
                        `${owner.module}.ts`,
                        owner.version,
                        fileURLToPath(url),
                        bytes,
                    );
                }

                return loaded;
            },
        });
        registered = true;
    }

    return () => {
        if (scopes.get(folder) === scope) {
            scopes.delete(folder);
        }

        for (const [url, owner] of owners) {
            if (owner.scope === scope) {
                owners.delete(url);
            }
        }
    };
}

/** The source snapshot belongs to one attempted load, never to the current files on disk. */
interface StagedSources {
    files: ReadonlyMap<string, Uint8Array>;
    covered: ReadonlySet<string>;
    used: Set<string>;
    addresses: number;
    bytes: number;
}

let stagesHooked = false;

/**
 * Resolve at the real module-relative addresses, but load only the captured sources. After setup, release all the
 * bytes. The version can still use the addresses that Node cached, never a fresh read of another version from disk.
 */
export function stagedEntry(
    directory: string,
    file: string,
    version: string,
    files: ReadonlyMap<string, Uint8Array>,
    shared: ReadonlyMap<string, Uint8Array>,
): { url: string; used: ReadonlySet<string>; stop: () => void } {
    const url = dropInEntry(directory, file, version);
    const owner = owners.get(url);

    if (owner === undefined) {
        throw new Error("The drop-in folder is no longer loaded.");
    }

    const used = new Set<string>();
    const sources = new Map([...files, ...shared]);

    owner.stage = {
        files: sources,
        covered: new Set(sources.keys()),
        used,
        addresses: 1,
        bytes: 0,
    };
    hookStages();

    return {
        url,
        used,
        stop: () => {
            // Keep a closed marker, not a source manifest, on the version's cached addresses.
            owner.stage = null;
        },
    };
}

/** Respect an explicit package type in the snapshot. For ambiguous .js, check for ES syntax without running it. */
function isModule(stage: StagedSources, name: string, source: Uint8Array): boolean {
    if (/\.m[jt]s$/.test(name)) {
        return true;
    }

    for (let folder = posix.dirname(name); folder !== "."; folder = posix.dirname(folder)) {
        const manifest = stage.files.get(`${folder}/package.json`);

        if (manifest) {
            const { type } = JSON.parse(Buffer.from(manifest).toString("utf8"));

            if (type === "module" || type === "commonjs") {
                return type === "module";
            }

            break;
        }
    }

    if (name.endsWith(".ts")) {
        return true;
    }

    try {
        compileFunction(Buffer.from(source).toString("utf8"), [
            "exports",
            "require",
            "module",
            "__filename",
            "__dirname",
        ]);

        return false;
    } catch (error) {
        if (!(error instanceof SyntaxError)) {
            throw error;
        }

        // The ES loader still checks that the module parses.
        return true;
    }
}

/** The hooks run before the ones above, and only from the first staged version on. */
function hookStages(): void {
    if (stagesHooked) {
        return;
    }

    stagesHooked = true;

    const nameIn = (owner: Owner, url: string) =>
        relative(fileURLToPath(owner.root), fileURLToPath(url)).split(sep).join("/");
    const late = () =>
        new Error(
            "Import local helpers during setup: a staged version cannot first load one later.",
        );

    registerHooks({
        resolve(specifier, context, nextResolve) {
            const parent =
                context.parentURL === undefined ? undefined : owners.get(context.parentURL);
            // The loader enters by absolute URL. From inside that graph even a known URL must not switch versions.
            const entry = parent?.stage === undefined ? owners.get(specifier) : undefined;
            const owner = entry ?? parent;

            if (owner?.stage === undefined) {
                return nextResolve(specifier, context);
            }

            if (isBare(specifier) || specifier.startsWith("node:")) {
                const resolved = nextResolve(specifier, context);

                // A package self-reference cannot smuggle an unversioned local source into this load.
                if (
                    resolved.url.startsWith(owner.root) &&
                    !nameIn(owner, resolved.url).split("/").includes("node_modules")
                ) {
                    throw new Error(
                        "Use a relative import for a staged helper, not a package alias.",
                    );
                }

                return resolved;
            }

            if (entry === undefined && !/^\.\.?\//.test(specifier)) {
                throw new Error("A staged local import must use ./ or ../ within the drop-in.");
            }

            const url = new URL(specifier, context.parentURL);
            const name = nameIn(owner, url.href);
            const stage = owner.stage;

            if (entry === undefined) {
                url.search += `${url.search ? "&" : "?"}v=${owner.version}`;
            }

            if (stage === null) {
                if (owners.get(url.href) !== owner) {
                    throw late();
                }
            } else {
                if (!sourceOf(owner, name) || !stage.files.has(name)) {
                    throw new Error(
                        "The server imports a file outside the staged ES helpers. Use relative .ts or .js imports.",
                    );
                }

                const known = owners.get(url.href);

                if (known !== undefined && known !== owner) {
                    throw new Error("A helper address already belongs to a different load.");
                }

                if (known === undefined) {
                    if (++stage.addresses > MAX_FILES) {
                        throw new Error(
                            "Too many distinct helper addresses in this staged version.",
                        );
                    }

                    owners.set(url.href, owner);
                }
            }

            return {
                url: url.href,
                format: name.endsWith("ts") ? "module-typescript" : "module",
                shortCircuit: true,
            };
        },
        load(url, context, nextLoad) {
            const owner = owners.get(url);

            if (owner?.stage === undefined) {
                return nextLoad(url, context);
            }

            const name = nameIn(owner, url);
            const source = owner.stage?.files.get(name);

            if (owner.stage === null || source === undefined) {
                throw late();
            }

            // Query and fragment variants can make Node load a single source many times. Count those bytes too.
            owner.stage.bytes += source.byteLength;

            if (owner.stage.bytes > MAX_TOTAL_BYTES) {
                throw new Error("Too much helper source in this staged version.");
            }

            if (sharedHelper(name)) {
                checkNames(name, Buffer.from(source), owner.stage.covered, owner.module);
            }

            if (!isModule(owner.stage, name, source)) {
                throw new Error("A staged helper needs ES module syntax, not CommonJS.");
            }

            owner.stage.used.add(name);

            return {
                format: name.endsWith("ts") ? "module-typescript" : "module",
                source,
                shortCircuit: true,
            };
        },
    });
}

/** Report each missing policy once per module and document kind in this loader. */
export function reportCheckpointDefault(compatModule: string, kind: string): void {
    const url = new URL(compatModule);
    const scope = scopes.get(url.searchParams.get("folder") ?? "");
    const module = url.searchParams.get("module") ?? "extension";
    const key = `${module}:${kind}`;

    if (scope === undefined || scope.warned.has(key)) {
        return;
    }

    scope.warned.add(key);
    scope.report(`${module}: document ${kind} has no checkpointWhen; Pi Pocket uses deltas only`);
}

/** Throw when an edit of a built-in module may not define this document. */
export function checkEditDocument(module: string, kind: string, version: number): void {
    scopes.get(new URL(module).searchParams.get("folder") ?? "")?.document?.(kind, version);
}
