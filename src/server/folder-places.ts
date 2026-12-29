/** Places inside a session's folder that a module works in (`host.folderPlaces`): `folder-reads.ts` looks at them in a helper. */
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const refused = (status: number, message: string) => Object.assign(new Error(message), { status });

/** `folder`, relative to the session's folder, as a real path inside it; an error when it leaves it. */
export async function folderInside(cwd: string, folder: string | undefined): Promise<string> {
    const root = await realpath(cwd);

    if (folder === undefined || folder.trim() === "") {
        return root;
    }

    let real: string;

    try {
        real = await realpath(resolve(root, folder.trim()));
    } catch {
        throw new Error(`There is no folder ${folder} in the session's folder.`);
    }

    const inside = relative(root, real);

    if (inside.startsWith(`..${sep}`) || inside === ".." || isAbsolute(inside)) {
        throw new Error("The folder must be inside the session's folder.");
    }

    if (!(await stat(real)).isDirectory()) {
        throw new Error(`${folder} is not a folder.`);
    }

    return real;
}

/**
 * Where a file is: `asked`, absolute or relative to `root`. Refused outside `root`, and for what is not a plain file.
 * Without a `parent` its folder is not there.
 */
export async function filePlace(
    root: string,
    asked: string,
): Promise<{ shown: string; file: string; parent?: string; exists: boolean }> {
    const top = await realpath(root).catch(() => undefined);

    if (top === undefined) {
        throw refused(404, "The session's folder is not on this machine.");
    }

    const wanted = resolve(top, asked);
    const parent = await realpath(dirname(wanted)).catch(() => undefined);
    const file = parent === undefined ? wanted : join(parent, basename(wanted));
    const inside = relative(top, file);

    if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
        throw refused(403, "That file is not inside the session's folder.");
    }

    const shown = inside.split(sep).join("/");

    if (parent === undefined) {
        return { shown, file, exists: false };
    }

    const kind = await lstat(file).catch(() => undefined);

    // A folder is more than one file, a pipe would wait, and a link can point anywhere.
    if (kind !== undefined && !kind.isFile()) {
        throw refused(400, "That is not a plain file: the viewer shows only a file's diff.");
    }

    return { shown, file, parent, exists: kind !== undefined };
}
