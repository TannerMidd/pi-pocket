// Paths and names as the Files panel and its viewer show them. No imports, so Node tests it.

/** A path's last part: a folder's too, with or without its closing slash. */
export const nameOf = (path) =>
    path
        .replace(/[/\\]$/, "")
        .split(/[/\\]/)
        .pop() || path;

/** A path's last extension, in lower case: "" for none, and for a dot file (`.env`). */
export function extensionOf(path) {
    const name = String(path).split(/[/\\]/).pop();
    const dot = name.lastIndexOf(".");

    return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export const isMarkdown = (path) => /\.(md|markdown|mdx)$/i.test(path);
export const isPage = (path) => /\.(html?|xhtml)$/i.test(path);

export function formatBytes(bytes) {
    if (bytes < 1024) {
        return `${bytes} B`;
    }

    return bytes < 1024 * 1024
        ? `${(bytes / 1024).toFixed(1)} KB`
        : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** How a path goes into a message: quoted when it has spaces. */
export const mentionText = (path) => (/[\s"]/.test(path) ? `@"${path}"` : `@${path}`);

/** A path as a message has it, from the session's folder `root`. */
export const inFolder = (path, root) =>
    path.startsWith("/") || path.startsWith("~/") ? path : `${root}/${path.replace(/^\.\//, "")}`;

/** The folders from `root` down to `path`, and with `self` the path too; none for a path outside it. */
export function foldersTo(path, root, self = false) {
    if (!path.startsWith(`${root}/`)) {
        return [];
    }

    const parts = path
        .slice(root.length + 1)
        .split("/")
        .filter(Boolean);

    return parts
        .slice(0, self ? parts.length : -1)
        .map((_, index) => `${root}/${parts.slice(0, index + 1).join("/")}`);
}

/** The kind of change of each changed file by its full path, and the folders that hold one. */
export function changedPaths(changes) {
    const changed = new Map();
    const folders = new Set();

    if (changes?.repo) {
        for (const file of changes.files) {
            const full = `${changes.repo.root}/${file.path}`;

            changed.set(full, file.kind);

            for (let at = full.lastIndexOf("/"); at > 0; at = full.lastIndexOf("/", at - 1)) {
                folders.add(full.slice(0, at));
            }
        }
    }

    return { changed, folders };
}

/** Where a long name may break: at a folder or a word's start. */
export const nameParts = (name) => name.split(/(?<=\/)|(?<=[a-z])(?=[A-Z])/);
