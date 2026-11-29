// The folder picker's path rules, apart from its UI: which paths are whole, how names join, what a folder is called,
// and the steps above it. A path may be POSIX (`/home/x`) or Windows (`R:\x`, `R:/x`, `\\host\share`, `//host/share`),
// with either separator.

/** Whether `path` uses Windows path syntax (a drive root, UNC share, or `~\`). */
const isWindowsPath = (path) => /^([A-Za-z]:($|[\\/])|\\\\|~\\)/.test(String(path ?? ""));

/** Turn Windows backslashes into `/` without breaking literal `\` characters in POSIX folder names. */
const normalized = (path) => {
    const raw = String(path ?? "");

    return isWindowsPath(raw) ? raw.replace(/\\/g, "/") : raw;
};

/** A folder's path with a name added: `/a` and `b` make `/a/b`, `R:\` and `b` make `R:\b`. */
export function joined(folder, name) {
    const base = String(folder ?? "");
    const win = isWindowsPath(base);
    const sep = win && base.includes("\\") && !base.includes("/") ? "\\" : "/";
    const cleanBase = win ? base.replace(/[\\/]+$/, "") : base.replace(/\/+$/, "");
    const cleanName = win
        ? String(name ?? "").replace(/^[\\/]+/, "")
        : String(name ?? "").replace(/^\/+/, "");

    return `${cleanBase}${sep}${cleanName}`;
}

/**
 * Whether a path is whole rather than a name in the current folder: a root (`/`, `~`), a Windows drive (`R:`, `R:\x`,
 * `R:/x`), or a UNC share (`//host/share`, `\\host\share`). A drive letter followed directly by a name (`c:notes`)
 * stays relative to that drive's current folder.
 */
export const whole = (path) => /^([~/]|\\\\|[A-Za-z]:($|[\\/]))/.test(String(path ?? "").trim());

/** A typed path resolved for `/api/fs`: a bare drive (`D:`) opens its root (`D:\`), and relative names join `folder`. */
export function typedPath(text, folder) {
    const trimmed = String(text ?? "").trim();

    if (!whole(trimmed)) {
        return joined(folder ?? "", trimmed);
    }

    return /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
}

/**
 * Whether a failure says a folder is not there yet, and so could be made: only a whole path, as the server makes no
 * other.
 */
export const notThere = (error, target) =>
    error.status === 404 && /isn't there/.test(error.message) && whole(target);

/** A folder's name: the last part of its path, or ~ for home and / for the root. */
export function nameOf(path, home) {
    const at = normalized(path);
    const from = normalized(home).replace(/\/+$/, "");

    if (from !== "" && at.replace(/\/+$/, "") === from) {
        return "~";
    }

    return at.replace(/\/+$/, "").split("/").pop() || "/";
}

/** The path as steps to click back up to: home, a UNC share, a Windows drive, or `/`, then each folder under it. */
export function crumbsOf(path, home) {
    const at = normalized(path);
    const from = normalized(home).replace(/\/+$/, "");
    const underHome = Boolean(from) && (at === from || at.startsWith(`${from}/`));
    const share = !underHome && at.startsWith("//") ? /^\/\/[^/]+\/[^/]+/.exec(at)?.[0] : null;
    const drive = !underHome && !share && /^[A-Za-z]:($|\/)/.test(at) ? at.slice(0, 2) : null;
    const base = underHome ? from : (share ?? drive ?? "");
    const rootPath = underHome ? from : base ? `${base}/` : "/";
    const crumbs = [{ name: underHome ? "~" : base.split("/").pop() || "/", path: rootPath }];
    let here = base;

    for (const part of at.slice(base.length).split("/").filter(Boolean)) {
        here = `${here}/${part}`;
        crumbs.push({ name: part, path: here });
    }

    return crumbs;
}
