// The folder picker's path rules, apart from its parts: which paths are whole, what a folder is called, and the steps
// above it. A path may be the server's own (`/home/x`) or a Windows one (`R:\x`, `//host/share`), with either
// separator, so what is shown and where Up goes are decided on one normalized form.

/** A folder's path with a name added: `/a` and `b` make `/a/b`, `/` and `b` make `/b`. */
export const joined = (folder, name) => `${folder.replace(/\/+$/, "")}/${name.replace(/^\/+/, "")}`;

/** A path as it is compared and split: Windows' `\` as `/`. */
const normalized = (path) => String(path ?? "").replace(/\\/g, "/");

/**
 * Whether a path is whole rather than a name in this folder: a root (`/`, `~`), a drive (`R:`, `R:/x`), or a share. A
 * drive's letter alone is whole only with a `:` at its end (`c:notes` is relative to that drive's current folder).
 */
export const whole = (path) => /^([~/]|[A-Za-z]:($|[\\/]))/.test(String(path ?? "").trim());

/**
 * Whether a failure says a folder is not there yet, and so could be made: only a whole path, as the server makes no
 * other.
 */
export const notThere = (error, target) =>
    error.status === 404 && /isn't there/.test(error.message) && whole(target);

/** A folder's name: the last part of its path, or ~ for home and / for the root. */
export function nameOf(path, home) {
    if (path === home) {
        return "~";
    }

    return normalized(path).replace(/\/+$/, "").split("/").pop() || "/";
}

/** The path as steps to click back up to: home, the computer, a share, or a drive, then each folder under it. */
export function crumbsOf(path, home) {
    const at = normalized(path);
    const from = normalized(home);
    const underHome = Boolean(from) && (at === from || at.startsWith(`${from}/`));
    // Where the steps start: home, a share's `//host/share`, a drive's `R:`, or the server's own root.
    const base = underHome
        ? from
        : at.startsWith("//")
          ? at.split("/").slice(0, 4).join("/")
          : /^[A-Za-z]:($|\/)/.test(at)
            ? at.slice(0, 2)
            : "";
    const crumbs = [
        { name: underHome ? "~" : base.split("/").pop() || "/", path: base ? `${base}/` : "/" },
    ];
    let here = base;

    for (const part of at.slice(base.length).split("/").filter(Boolean)) {
        here = `${here}/${part}`;
        crumbs.push({ name: part, path: here });
    }

    return crumbs;
}
