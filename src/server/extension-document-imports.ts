/**
 * Native drop-in imports retain the pre-1.4 document checkpoint default without changing Pi Durable itself, and get
 * TypeBox's `Type` from `@earendil-works/pi-ai` as before Pi 1.5. A package a drop-in does not have of its own comes
 * from Pi Pocket's, with no `node_modules` link. A drop-in's own TypeScript helpers load with its version.
 */
import { realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const compatUrl = new URL("./extension-document-compat.ts", import.meta.url).href;
const piAiUrl = new URL("./extension-pi-ai-compat.ts", import.meta.url).href;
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
    helper: (file: string, version: string, path: string) => void;
};
type Owner = { scope: Scope; module: string; root: string; version?: string };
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

/** Follow `_helper.ts`, `<module>/…`, or a cycle back to this entry. Never another module or a package. */
function localSource(
    owner: Owner | undefined,
    parent: string | undefined,
    specifier: string,
    resolved?: string,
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
    const name = path.slice(fileURLToPath(owner.scope.directory).length);
    const parts = name.split(sep);
    const file = `${owner.module}.ts`;

    if (
        !name.endsWith(".ts") ||
        name.endsWith(".test.ts") ||
        name.endsWith(".d.ts") ||
        parts.some((part) => part.startsWith(".") || part.toLowerCase() === "node_modules") ||
        (parts.length === 1 ? !name.startsWith("_") && name !== file : parts[0] !== owner.module)
    ) {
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

    if (name !== file) {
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
) {
    const folder = pathToFileURL(directory.endsWith(sep) ? directory : directory + sep).href;
    const scope: Scope = { directory: folder, report, warned: new Set(), helper };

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
                    const target = new URL(compatUrl);

                    target.searchParams.set("folder", parent.scope.directory);
                    target.searchParams.set("module", parent.module);

                    return { url: target.href, shortCircuit: true };
                }

                if (specifier === "@earendil-works/pi-ai" && parent !== undefined) {
                    return { url: piAiUrl, shortCircuit: true };
                }

                let resolved: ReturnType<typeof nextResolve>;

                try {
                    resolved = nextResolve(specifier, context);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") {
                        localSource(parent, context.parentURL, specifier);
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

                const local = localSource(parent, context.parentURL, specifier, resolved.url);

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

                if (
                    owner !== undefined &&
                    resolved.url.startsWith("file:") &&
                    !owners.has(resolved.url)
                ) {
                    owners.set(resolved.url, {
                        scope: owner.scope,
                        module: owner.module,
                        root: resolved.url.startsWith(owner.root)
                            ? owner.root
                            : new URL("./", resolved.url).href,
                    });
                }

                return resolved;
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
