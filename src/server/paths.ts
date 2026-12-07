/** Paths as people write them (`~/project`) and as activity lines show them. */
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";

/** `~` and `~/x` (or `~\x`) to absolute paths; anything else unchanged. */
export function expandHome(path: string): string {
    if (path === "~") {
        return homedir();
    }

    if (path.startsWith("~/") || path.startsWith("~\\")) {
        return join(homedir(), path.slice(2));
    }

    return path;
}

/** `~/x` for paths under home. */
export function homePath(path: string): string {
    const home = homedir();

    return path === home || path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

/** A path as people read it in a session: relative to its folder when inside it, else `~/x` or absolute. */
export function displayPath(path: string, cwd: string): string {
    return path.startsWith(cwd + sep) ? relative(cwd, path) : homePath(path);
}

/**
 * The scheme of a workspace URI (`ssh://host/path`), lower case, or undefined for a local path.
 * It needs 2 characters or more and `://`, so a Windows drive (`C:\work`, `D:`) stays a path.
 */
export function workspaceScheme(cwd: string): string | undefined {
    return /^([a-z][a-z0-9+.-]+):\/\//i.exec(cwd)?.[1]?.toLowerCase();
}

/**
 * The machine or sandbox boundary of a workspace URI: `<lower-case scheme>://<authority>` (the text up to the next
 * `/`), or `undefined` for a local folder (or a URI without an authority). The scheme is lower-cased; the authority is
 * compared verbatim.
 */
export function workspaceBoundary(cwd: string): string | undefined {
    const match = /^([a-z][a-z0-9+.-]+):\/\/([^/]+)/i.exec(cwd);

    if (match === null) {
        return undefined;
    }

    return `${match[1]!.toLowerCase()}://${match[2]!}`;
}

/** Resolved remote working folder and path rules for a workspace URI, or undefined for a local folder. */
export type WorkspaceNamespace = {
    readonly cwd: string;
    readonly style: "posix" | "win32";
};

/** Callback that resolves a workspace URI to its remote namespace, or undefined for a local folder. */
export type WorkspaceNamespaceResolver = (cwd: string) => WorkspaceNamespace | undefined;

/**
 * Resolves a workspace URI (`<scheme>://<authority><path>`) to the remote folder and path rules (`win32` when
 * `describe(cwd)?.platform === "win32"`, otherwise `posix`), or returns `undefined` for a local folder. When
 * `describe` gives no answer, falls back to the path part after `<scheme>://<authority>` with POSIX rules.
 */
export function workspaceNamespace(
    cwd: string,
    describe?: (cwd: string) => { platform?: string; displayPath: string } | undefined,
): WorkspaceNamespace | undefined {
    const match = /^([a-z][a-z0-9+.-]+):\/\/[^/]*(.*)$/i.exec(cwd);

    if (match === null) {
        return undefined;
    }

    const described = describe?.(cwd);

    if (described !== undefined) {
        return {
            cwd: described.displayPath,
            style: described.platform === "win32" ? "win32" : "posix",
        };
    }

    const rawPath = match[2] ?? "";

    return {
        cwd: rawPath === "" ? "/" : rawPath,
        style: "posix",
    };
}
