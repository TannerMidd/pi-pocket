/** Paths as people write them (`~/project`) and as activity lines show them. */
import { homedir } from "node:os";
import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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

/** Read one regular file below a previously authorized local folder. Never follows a final link. */
export async function openNoFollow(root: string, path: string): Promise<FileHandle> {
    if (!isAbsolute(root) || workspaceScheme(path) !== undefined) {
        throw new Error("A local folder and file are required.");
    }

    const folder = await realpath(root);
    const requested = resolve(root, path);
    const file = join(await realpath(dirname(requested)), basename(requested));
    const fromRoot = relative(folder, file);

    if (!fromRoot || isAbsolute(fromRoot) || fromRoot.split(sep)[0] === "..") {
        throw new Error("The file must be in the authorized folder.");
    }

    const before = await lstat(file, { bigint: true });

    if (!before.isFile()) {
        throw new Error("The path must name a regular file, not a link.");
    }

    // Check identity as well: Windows has no O_NOFOLLOW. O_NONBLOCK prevents a swapped pipe from hanging a read.
    const handle = await open(
        file,
        constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
    );

    try {
        const after = await handle.stat({ bigint: true });

        if (
            !after.isFile() ||
            before.dev !== after.dev ||
            before.ino !== after.ino ||
            (await realpath(file)) !== file
        ) {
            throw new Error("The file changed while opening it.");
        }

        return handle;
    } catch (error) {
        await handle.close();

        throw error;
    }
}
