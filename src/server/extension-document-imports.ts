/**
 * Native drop-in imports retain the pre-1.4 document checkpoint default without changing Pi Durable itself, and get
 * TypeBox's `Type` from `@earendil-works/pi-ai` as before Pi 1.5. A package a drop-in does not have of its own comes
 * from Pi Pocket's, with no `node_modules` link. A drop-in's own ES helpers load with its version.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { pathKey, type Traced } from "./checked-sources.ts";
import Module, { createRequire, registerHooks } from "node:module";
import { compileFunction } from "node:vm";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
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
    /** Each load of a module of this folder is checked first (`expectSources`): an import with no check is refused. */
    checked?: boolean;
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
    /** The digest of each file that may load as it is: the module's code files, and the approved trace. */
    readonly digests: ReadonlyMap<string, string>;
    /** The key of the drop-in folder, and the module's name in it. */
    readonly folder: string;
    readonly module: string;
    /** Each path that the module can import, and the key of the real path that it resolved to at the check. */
    readonly paths: ReadonlyMap<string, string>;
    /** The owner's card approved this load: code from outside the module may load, and joins the trace. */
    readonly record: boolean;
    /** Its saves go live with no card: a new file of its own may load, and joins the trace, until it is live. */
    readonly open: boolean;
    readonly state: { live: boolean; late?: () => void };
    /** Each file that this load imported (Opus round 5): the approved record keeps it. */
    readonly trace: Map<string, Traced>;
    /** What `callers` had for each file that this load set there: a load that fails puts it back. */
    readonly callers: Map<string, Expected | undefined>;
};

/** A load imported code from outside its module that no approval covers: the card lists these files. */
export class OutsideCode extends Error {
    readonly paths: readonly string[];

    constructor(paths: readonly string[]) {
        super(
            `it imports code from outside its folder that was not approved: ${paths.join(", ")}. The version before stays: turn it on again to approve it`,
        );
        this.paths = paths;
    }
}

/** The real path of a file, or undefined when it is not there. */
function realOf(path: string): string | undefined {
    try {
        return realpathSync.native(path);
    } catch {
        return undefined;
    }
}

/** Pi Pocket's own install, with its packages: the only code that a drop-in's load imports unchecked. */
let exemptRoots: readonly string[] | undefined;

function exempt(real: string): boolean {
    exemptRoots ??= [
        ...new Set(
            [
                fileURLToPath(new URL("../../", import.meta.url)),
                fileURLToPath(new URL("../../node_modules/", import.meta.url)),
            ].flatMap((path) => {
                const found = realOf(path);

                return found === undefined ? [] : [pathKey(found.replace(/[\\/]$/, ""))];
            }),
        ),
    ];

    const key = pathKey(real);

    return exemptRoots.some((root) => key === root || key.startsWith(root + sep));
}

/**
 * Fail closed (Opus round 5: the checked set is the set of files that a load really imports). Each file that the load
 * imports, in every format, is checked and traced, except Pi Pocket's own install. A file in the checked set loads only
 * with its bytes. A new file of the module (its folder, or a root helper) may load when its saves go live with no card;
 * a new file from outside the module only after a card (`OutsideCode`). Answers the bytes to load, read once.
 */
function checkedBytes(
    expected: Expected,
    path: string,
    source: Uint8Array | undefined,
    pkg = false,
): Uint8Array | undefined {
    const actual = realOf(path) ?? path;

    if (exempt(actual)) {
        return undefined;
    }

    const bytes = source ?? readFileSync(actual);

    checkTraced(expected, actual, createHash("sha256").update(bytes).digest("hex"), false, pkg);

    return bytes;
}

/** Check 1 file that a load imports, by its real path and the digest of what runs, and add it to the trace. */
function checkTraced(
    expected: Expected,
    actual: string,
    digest: string,
    cached = false,
    pkg = false,
): void {
    const key = pathKey(actual);
    // Also a file that this load already imported (its trace), which Node may read again later (Opus round 11).
    const want = expected.digests.get(key) ?? expected.trace.get(key)?.digest;
    const inFolder = key.startsWith(expected.folder + sep);
    const name = inFolder ? relative(expected.folder, key).split(sep).join("/") : actual;

    if (want !== undefined && want !== digest) {
        throw new Error(
            cached
                ? restartMessage(name)
                : /\.json$/i.test(key)
                  ? `${name} changed since it was checked: read data files with fs, do not import them. The version before stays`
                  : `${name} changed since it was checked: the version before stays, and the new files are a new save`,
        );
    }

    if (want === undefined) {
        const top = name.split("/")[0] ?? "";
        const module = pathKey(expected.module);
        const own =
            inFolder &&
            (top === module ||
                top.startsWith(`${module}.`) ||
                (top.startsWith("_") && !name.includes("/")));

        // A package file (under a `node_modules` folder) that a running version first loads late, in a function: accepted,
        // and it joins the record. Package bytes are trusted on their first load (the lead's decision, round 11).
        // A package file: Node found it from a bare specifier in its `node_modules` lookup, inside the package's root, or
        // a package file imports it relatively inside that root (`packageRoots`, Neon round 12). Also in the module's own
        // `node_modules` folder (Opus round 12).
        const lazyPackage = expected.state.live && pkg;

        // New code from outside the module: only the owner approves it. A new file of its own: only while a version
        // whose saves go live with no card loads. Once it is live, a file that the check did not read never loads.
        if (!own && !lazyPackage && (!expected.record || expected.state.live)) {
            throw new OutsideCode([actual]);
        }

        if (own && !lazyPackage && (expected.state.live || !(expected.open || expected.record))) {
            throw new Error(
                `${name} is not one of the files that were checked before this load: the version before stays, and the new files are a new save`,
            );
        }
    }

    const known = expected.trace.has(key);

    expected.trace.set(key, { real: actual, digest });

    // A late import of a checked file: the approval record keeps it too (Opus round 6).
    if (!known && expected.state.live) {
        expected.state.late?.();
    }
}

/** What each file that a drop-in's load imported loaded as (Node keeps it), by URL; and what each file imported. */
const loadedFiles = new Map<string, Traced>();
/** The check of the module that imports each file that its own module does not version, by URL: its load checks it. */
const callers = new Map<string, Expected>();
/** The package root of each file that loaded as a package file, by its plain URL (`packageRoot`). */
const packageRoots = new Map<string, string>();
/** What `callers` had for a file before its newest `resolve`: a load of it that is refused puts it back. */
const callersBefore = new Map<string, Expected | undefined>();
const importsOf = new Map<string, Set<string>>();

/** The newest load's check of each module, by folder and name: what a file shared across loads checks against. */
const latest = new Map<string, Expected>();

/**
 * What a file checks against: its load's, or, for a file that Node keeps across loads (no version in its URL), the
 * newest load's of its module (Neon round 5).
 */
function expectedFor(owner: Owner | undefined, url: string | undefined): Expected | undefined {
    if (
        owner === undefined ||
        (owner.expected !== undefined && url !== undefined && /[?&]v=/.test(url))
    ) {
        return owner?.expected;
    }

    // Also a file that the module reaches by its own path (`createRequire(import.meta.filename)`, Neon round 6).
    return latest.get(`${owner.scope.directory}\0${owner.module}`) ?? owner.expected;
}

/** Check and trace a file that runs from Node's cache, and the files that it imported, with what loaded then. */
function traceCached(expected: Expected, url: string, seen = new Set<string>()): void {
    const was = loadedFiles.get(url);

    if (was === undefined || seen.has(url)) {
        return;
    }

    seen.add(url);

    // Node runs what it loaded: for a version that loads, the file on disk must still be that (the lead's rule, round
    // 12). A running version keeps what it loaded and approved: an edit on disk is for its next load.
    if (!expected.state.live && sha(readFileOr(was.real)) !== was.digest) {
        throw new Error(restartMessage(was.real));
    }

    checkTraced(expected, was.real, was.digest, true, packageRoots.has(url));

    // Its files check against this module from now on: no entry of an older approval stays (Neon round 12).
    if (seen.size > 1) {
        setCaller(expected, url);
    }

    for (const child of importsOf.get(url) ?? []) {
        traceCached(expected, child, seen);
    }
}

/** A file that Node keeps from an earlier load changed on disk. */
function restartMessage(name: string): string {
    return `${name} changed, and Node keeps the version that it loaded first: restart Pi Pocket to load the changed ${name}. The version before stays`;
}

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function readFileOr(path: string): Uint8Array {
    try {
        return readFileSync(path);
    } catch {
        return new Uint8Array();
    }
}

/** `callers` of `url` is `expected` now; a load that fails puts back what was there. */
function setCaller(expected: Expected, url: string): void {
    if (!expected.callers.has(url)) {
        expected.callers.set(url, callers.get(url));
    }

    callersBefore.set(url, callers.get(url));
    callers.set(url, expected);
}

/**
 * The package root of a file that `specifier` resolved to from `parent` (Neon round 12): a bare specifier that Node's
 * `node_modules` lookup finds from the importing file, with the real path inside that package's folder; or a relative
 * import by a package file inside its own root. Else undefined: the file is no package file.
 */
function packageRoot(
    specifier: string,
    parent: string | undefined,
    real: string,
): string | undefined {
    const inside = (root: string) => pathKey(real).startsWith(root + sep);

    if (parent === undefined || !parent.startsWith("file:")) {
        return undefined;
    }

    if (specifier.startsWith(".")) {
        const root = packageRoots.get(parent.split(/[?#]/)[0]!);

        return root !== undefined && inside(root) ? root : undefined;
    }

    if (!isBare(specifier) || specifier.startsWith("node:")) {
        return undefined;
    }

    const parts = specifier.split("/");
    const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;

    for (let dir = dirname(fileURLToPath(parent)); ; dir = dirname(dir)) {
        const found = realOf(join(dir, "node_modules", name));

        if (found !== undefined) {
            const root = pathKey(found);

            return inside(root) ? root : undefined;
        }

        if (dirname(dir) === dir) {
            return undefined;
        }
    }
}

const scopes = new Map<string, Scope>();
/**
 * The owner of each file that a load addresses with a version, also by its plain address (path key): a `require` from
 * it names it with no version (Opus round 13).
 */
const plainOwners = new Map<string, Owner>();

/** Remember the owner of a versioned address, and by its plain address. */
function own(url: string, owner: Owner): void {
    owners.set(url, owner);
    plainOwners.set(pathKey(url.split(/[?#]/)[0]!), owner);
}

const owners = new Map<string, Owner>();
let registered = false;

function ownerOf(url: string): Owner | undefined {
    const known = owners.get(url) ?? plainOwners.get(pathKey(url));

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
        own(url, { scope, module: file.slice(0, -3), root, version });
    }

    return url;
}

/**
 * Bind a load from the folder to the bytes that its check read: each own file and shared helper that it imports must
 * have this digest, by name in the folder. Else its import fails.
 */
export function expectSources(
    url: string,
    capture: {
        readonly sources: ReadonlyMap<string, string>;
        readonly late: ReadonlyMap<string, string>;
        readonly sourcePaths: ReadonlyMap<string, string>;
        readonly trace: Map<string, Traced>;
        readonly record: boolean;
        readonly open: boolean;
        readonly state: { live: boolean; late?: () => void };
    },
    directory: string,
    module: string,
): () => void {
    const owner = owners.get(url);

    // Node keeps what it loaded by `require` (and an ESM file with no version) for the whole process: Pi Pocket never
    // makes it forget. A file of this check that Node keeps with other bytes needs a restart (the lead's rule, round 12).
    for (const was of loadedFiles.values()) {
        const now = capture.sources.get(pathKey(was.real));

        if (now !== undefined && now !== was.digest) {
            throw new Error(restartMessage(relative(directory, was.real)));
        }
    }

    if (owner === undefined) {
        return () => {};
    }

    const name = `${owner.scope.directory}\0${owner.module}`;
    const before = latest.get(name);
    const expected: Expected = {
        // New files that its check did not digest (its JSON) only for a version that may add files.
        digests: new Map([...capture.late, ...capture.sources]),
        folder: pathKey(realOf(directory) ?? directory),
        module,
        paths: capture.sourcePaths,
        record: capture.record,
        open: capture.open,
        state: capture.state,
        trace: capture.trace,
        callers: new Map(),
    };

    owner.expected = expected;
    latest.set(name, expected);

    // A load that fails: the check of the version before is the newest again, and nothing loads with this one.
    return () => {
        if (capture.state.live) {
            return;
        }

        capture.state.live = true;

        for (const [url, before] of owner.expected?.callers ?? []) {
            if (callers.get(url) === owner.expected) {
                if (before === undefined) {
                    callers.delete(url);
                } else {
                    callers.set(url, before);
                }
            }
        }

        if (latest.get(name) === owner.expected) {
            if (before === undefined) {
                latest.delete(name);
            } else {
                latest.set(name, before);
            }
        }
    };
}

/**
 * The check of 1 file that a drop-in's file imports or requires (`specifier` from `parentURL`, resolved to
 * `resolvedUrl`): the path binding, the caller's record, the package rule, and the bytes of a file that Node keeps.
 * The resolve hook runs it, and so does the `Module._load` wrapper when Node answers a `require` from its cache.
 */
function checkResolved(
    specifier: string,
    parentURL: string | undefined,
    parent: Owner | undefined,
    resolvedUrl: string,
): void {
    // Node resolves symlinks before the next parentURL. Follow only imports inside extension source
    // trees, not arbitrary shared dependencies: a shared helper can also run on behalf of core.
    const requestedUrl = specifier.startsWith("file:")
        ? specifier
        : parent !== undefined && specifier.startsWith(".")
          ? new URL(specifier, parentURL).href
          : parent !== undefined && isAbsolute(specifier)
            ? pathToFileURL(specifier).href
            : undefined;
    const requested =
        requestedUrl === undefined
            ? undefined
            : parent !== undefined && requestedUrl.startsWith(parent.root)
              ? parent
              : ownerOf(requestedUrl);
    const owner =
        parent !== undefined && resolvedUrl.startsWith(parent.root)
            ? parent
            : (requested ?? ownerOf(resolvedUrl));
    const expected =
        (parentURL === undefined ? undefined : callers.get(parentURL)) ??
        expectedFor(parent, parentURL);

    // Fail closed (Neon round 6): a module of a checked folder imports a file, and no check of it is
    // known (not a staged version, whose files the stage serves).
    if (
        expected === undefined &&
        parent?.scope.checked === true &&
        parent.stage === undefined &&
        resolvedUrl.startsWith("file:")
    ) {
        const real = realOf(fileURLToPath(resolvedUrl));

        if (real !== undefined && !exempt(real)) {
            throw new Error(
                `${specifier} was not checked before this load: the version before stays`,
            );
        }
    }

    if (expected !== undefined && resolvedUrl.startsWith("file:")) {
        const resolvedReal = realOf(fileURLToPath(resolvedUrl));

        // The path binds to the target that it had at the check: a link that points elsewhere now is
        // refused, also to another checked file (Astra round 5).
        if (requestedUrl?.startsWith("file:") === true) {
            const requestedPath = pathKey(fileURLToPath(requestedUrl).split(/[?#]/)[0]!);
            const requestedActual = realOf(fileURLToPath(requestedUrl));
            const bound = expected.paths.get(requestedPath);

            if (
                bound !== undefined &&
                (requestedActual === undefined || bound !== pathKey(requestedActual))
            ) {
                throw new Error(
                    `${specifier} leads to another file than the one that was checked before this load: the version before stays`,
                );
            }

            if (
                requestedActual !== undefined &&
                resolvedReal !== undefined &&
                pathKey(requestedActual) !== pathKey(resolvedReal)
            ) {
                throw new Error(
                    `${specifier} changed since it was checked: the version before stays`,
                );
            }
        }

        // A file that Node loaded before runs from its cache: no load follows, so it is checked and
        // traced here, with what loaded then, and so are the files that it imported (Opus round 5).
        if (resolvedReal !== undefined && !exempt(resolvedReal)) {
            const root = packageRoot(specifier, parentURL, resolvedReal);

            if (root === undefined) {
                packageRoots.delete(resolvedUrl);
            } else {
                packageRoots.set(resolvedUrl, root);
            }

            traceCached(expected, resolvedUrl);

            // Its load checks it against the module that imports it now, not the first one (Neon round 8).
            // A load that fails puts back what was there (Opus round 9).
            // A load of it that is refused puts this back (Neon round 11).
            setCaller(expected, resolvedUrl);

            // Each file that this load imports, outside the folder too: checked when it loads.
            const known = owners.get(resolvedUrl);

            if (known === undefined) {
                const from = owner ?? parent!;

                owners.set(resolvedUrl, {
                    scope: from.scope,
                    module: from.module,
                    root:
                        owner !== undefined && resolvedUrl.startsWith(owner.root)
                            ? owner.root
                            : new URL("./", resolvedUrl).href,
                    expected,
                });
            } else if (!loadedFiles.has(resolvedUrl)) {
                known.expected = expected;
            }

            if (parentURL !== undefined) {
                const children = importsOf.get(parentURL) ?? new Set<string>();

                children.add(resolvedUrl);
                importsOf.set(parentURL, children);
            }
        }

        return;
    }

    if (owner !== undefined && resolvedUrl.startsWith("file:")) {
        const known = owners.get(resolvedUrl);

        if (known === undefined) {
            owners.set(resolvedUrl, {
                scope: owner.scope,
                module: owner.module,
                root: resolvedUrl.startsWith(owner.root)
                    ? owner.root
                    : new URL("./", resolvedUrl).href,
                ...(owner.expected !== undefined && { expected: owner.expected }),
            });
        } else if (owner.expected !== undefined && known.expected === undefined) {
            known.expected = owner.expected;
        }
    }
}

/**
 * The 1 choke point of CommonJS (the lead's decision, round 12): Node answers a `require` that the same folder asked
 * before from its cache, with no hook. So for a parent that is a drop-in's file (own, helper or traced), a `require`
 * of a file that Node keeps is checked here as the resolve hook checks it. It never deletes a cache entry.
 */
function wrapRequire(): void {
    const node = Module as unknown as {
        _load(request: string, parent: NodeJS.Module | undefined, isMain: boolean): unknown;
        _resolveFilename(
            request: string,
            parent: NodeJS.Module | undefined,
            isMain: boolean,
        ): string;
        _cache: Record<string, NodeJS.Module | undefined>;
    };
    const load = node._load;

    node._load = function (request, parent, isMain, ...rest: unknown[]) {
        const parentURL = parent?.filename ? pathToFileURL(parent.filename).href : undefined;
        const owner = parentURL === undefined ? undefined : ownerOf(parentURL);

        if (owner !== undefined && parent !== undefined && !request.startsWith("node:")) {
            let filename: string | undefined;

            try {
                filename = node._resolveFilename(request, parent, isMain);
            } catch {
                // Not found: the load says so.
            }

            if (filename !== undefined && node._cache[filename] !== undefined) {
                checkResolved(request, parentURL, owner, pathToFileURL(filename).href);
            }
        }

        return (load as (...args: unknown[]) => unknown).call(
            this,
            request,
            parent,
            isMain,
            ...rest,
        );
    };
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
    format?: string | null,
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
    // The module's own JSON gets an address per load too, so an edit of it goes live with the next load (Opus round 6).
    // Node does not watch it. CommonJS is kept by `require` for the process: it needs a restart.
    const data =
        esImport &&
        resolved !== undefined &&
        name.split("/")[0] === owner.module &&
        /\.json$/i.test(name);

    if (data) {
        url.search += `${url.search ? "&" : "?"}v=${owner.version}`;
        own(url.href, owner);

        return url.href;
    }

    if (!sourceOf(owner, name) || (!(esImport && format !== "commonjs") && !name.endsWith(".ts"))) {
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
        own(url.href, owner);

        return url.href;
    }
}

/** Add one loader's drop-in folder. The native hook also follows explicitly symlinked extension source files. */
export function documentImports(
    directory: string,
    report: Scope["report"],
    helper: Scope["helper"],
    document?: Scope["document"],
    checked = false,
) {
    const folder = pathToFileURL(directory.endsWith(sep) ? directory : directory + sep).href;
    const scope: Scope = {
        directory: folder,
        report,
        warned: new Set(),
        helper,
        document,
        checked,
    };

    scopes.set(folder, scope);

    if (!registered) {
        wrapRequire();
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
                    esImport,
                    resolved.format,
                );

                if (local !== undefined) {
                    return { ...resolved, url: local };
                }

                checkResolved(specifier, context.parentURL, parent, resolved.url);

                return resolved;
            },
            load(url, context, nextLoad) {
                const loaded = nextLoad(url, context);
                const owner = owners.get(url);

                const expected = callers.get(url) ?? expectedFor(owner, url);

                // The checked bytes only, for every format (ESM, CommonJS, JSON): fail closed (`checkedBytes`).
                if (expected !== undefined && url.startsWith("file:")) {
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
                    let bytes: Uint8Array | undefined;

                    try {
                        bytes = checkedBytes(
                            expected,
                            path,
                            given,
                            packageRoots.has(url.split(/[?#]/)[0]!),
                        );
                    } catch (error) {
                        // A refused load by 1 module never changes what another module may load (Neon round 11).
                        if (callers.get(url) === expected) {
                            const before = callersBefore.get(url);

                            if (before === undefined) {
                                callers.delete(url);
                            } else {
                                callers.set(url, before);
                            }
                        }

                        throw error;
                    }

                    if (bytes !== undefined) {
                        const traced = expected.trace.get(pathKey(realOf(path) ?? path))!;

                        // What Node keeps, by address: a file with no version in its address stays for the process.
                        if (!/[?&]v=/.test(url)) {
                            loadedFiles.set(url, traced);
                        }
                    }

                    // Node reads a CommonJS source itself: give it the checked bytes instead.
                    if (bytes !== undefined && given === undefined) {
                        return { ...loaded, source: bytes };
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

/** How a staged file loads: TypeScript, JavaScript, or the module's own JSON. */
function stagedFormat(name: string): string {
    return /\.json$/i.test(name) ? "json" : name.endsWith("ts") ? "module-typescript" : "module";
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
                // Its own JSON loads from the stage too (Opus round 7).
                const json = /\.json$/i.test(name) && name.split("/")[0] === owner.module;

                if (!(sourceOf(owner, name) || json) || !stage.files.has(name)) {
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

                    own(url.href, owner);
                }
            }

            return { url: url.href, format: stagedFormat(name), shortCircuit: true };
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

            if (stagedFormat(name) !== "json" && !isModule(owner.stage, name, source)) {
                throw new Error("A staged helper needs ES module syntax, not CommonJS.");
            }

            owner.stage.used.add(name);

            return { format: stagedFormat(name), source, shortCircuit: true };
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
