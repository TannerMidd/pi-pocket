/**
 * What a new worktree gets besides the commit: the repository's new files, and what `.worktreeinclude` names. Runs in a
 * helper (`folder-reads.ts`): a disk that does not answer ends it at its time limit.
 */
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, symlink } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { realStrict } from "./repo-files.ts";

/** How many bytes of new files a new worktree gets, all together; any file that would go past it is left out. */
export const MAX_COPIED_BYTES = 50 * 1024 * 1024;

/** Maximum size of a repo-root `.worktreeinclude` manifest. */
export const MAX_INCLUDE_BYTES = 64 * 1024;
export type WorktreeDestProbe =
    | { kind: "missing" }
    | { kind: "dir"; realPath: string }
    | { kind: "symlink" }
    | { kind: "other" }
    | { kind: "error" };

function withinDir(root: string, candidate: string): boolean {
    const prefix = root.endsWith(sep) ? root : root + sep;

    return candidate.startsWith(prefix);
}

async function probeWorktreePath(target: string): Promise<WorktreeDestProbe> {
    try {
        const stats = await lstat(target);

        if (stats.isSymbolicLink()) {
            return { kind: "symlink" };
        }

        if (stats.isDirectory()) {
            const realPath = realStrict(target);

            return realPath === undefined ? { kind: "error" } : { kind: "dir", realPath };
        }

        return { kind: "other" };
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT"
            ? { kind: "missing" }
            : { kind: "error" };
    }
}

/**
 * Verify that `parts` targets a non-existent leaf under real, confined parent directories inside `realInto`.
 * Fails closed on symlinks (valid or dangling), non-directory parents, existing leaves, or ambiguous OS errors.
 */
export async function checkWorktreeDestination(
    realInto: string,
    parts: readonly string[],
    probe: (target: string) => Promise<WorktreeDestProbe> = probeWorktreePath,
): Promise<{ dest: string; missingFrom: number } | undefined> {
    if (
        parts.length === 0 ||
        parts[0] === ".git" ||
        parts.some(
            (part) =>
                part === "" ||
                part === "." ||
                part === ".." ||
                part.includes("/") ||
                (sep === "\\" && part.includes("\\")),
        )
    ) {
        return undefined;
    }

    const dest = resolve(realInto, ...parts);

    if (!withinDir(realInto, dest)) {
        return undefined;
    }

    let current = realInto;
    let missingFrom = -1;

    for (let i = 0; i < parts.length - 1; i++) {
        current = join(current, parts[i]!);
        const state = await probe(current);

        if (state.kind === "missing") {
            missingFrom = i;

            break;
        }

        if (state.kind !== "dir" || !withinDir(realInto, state.realPath)) {
            return undefined;
        }
    }

    if (missingFrom === -1) {
        const leaf = await probe(dest);

        if (leaf.kind !== "missing") {
            return undefined;
        }
    }

    return { dest, missingFrom };
}

async function prepareWorktreeDestination(
    realInto: string,
    parts: readonly string[],
): Promise<string | undefined> {
    const checked = await checkWorktreeDestination(realInto, parts);

    if (checked === undefined) {
        return undefined;
    }

    if (checked.missingFrom >= 0) {
        let current = resolve(realInto, ...parts.slice(0, checked.missingFrom));

        for (let i = checked.missingFrom; i < parts.length - 1; i++) {
            current = join(current, parts[i]!);

            try {
                await mkdir(current);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                    return undefined;
                }
            }

            const state = await probeWorktreePath(current);

            if (state.kind !== "dir" || !withinDir(realInto, state.realPath)) {
                return undefined;
            }
        }
    }

    const leaf = await probeWorktreePath(checked.dest);

    return leaf.kind === "missing" ? checked.dest : undefined;
}

/**
 * Bootstrap optional repo-root `.worktreeinclude` entries into `into`: directories (such as `node_modules`) are
 * symlinked, regular files are copied up to `MAX_COPIED_BYTES`. Only safe relative paths resolving inside `root`
 * (never `.git`) and targeting confined, non-existent destinations inside `into` are allowed.
 */
async function applyWorktreeInclude(root: string, into: string): Promise<void> {
    const manifest = join(root, ".worktreeinclude");
    const stats = await lstat(manifest).catch(() => undefined);

    if (stats === undefined || !stats.isFile() || stats.size > MAX_INCLUDE_BYTES) {
        return;
    }

    const raw = await readFile(manifest, "utf8").catch(() => "");
    const realRoot = realStrict(root);
    const realInto = realStrict(into);

    if (realRoot === undefined || realInto === undefined) {
        return;
    }

    let copied = 0;

    for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.trim().replace(/\\/g, "/").replace(/\/+$/, "");

        if (line === "" || line.startsWith("#")) {
            continue;
        }

        if (isAbsolute(line) || /^[A-Za-z]:/.test(line)) {
            continue;
        }

        const parts = line.split("/");

        if (
            parts.some((part) => part === "" || part === "." || part === "..") ||
            parts[0] === ".git"
        ) {
            continue;
        }

        const from = resolve(realRoot, ...parts);

        if (!withinDir(realRoot, from)) {
            continue;
        }

        const entry = await lstat(from).catch(() => undefined);

        if (entry === undefined) {
            continue;
        }

        const resolvedFrom = realStrict(from);

        // Reject symlinks escaping the repository root or paths that fail to resolve.
        if (
            resolvedFrom === undefined ||
            (resolvedFrom !== realRoot && !withinDir(realRoot, resolvedFrom))
        ) {
            continue;
        }

        if (entry.isDirectory()) {
            const dest = await prepareWorktreeDestination(realInto, parts);

            if (dest !== undefined) {
                await symlink(resolvedFrom, dest, "junction").catch(() => undefined);
            }
        } else if (entry.isFile() && copied + entry.size <= MAX_COPIED_BYTES) {
            const dest = await prepareWorktreeDestination(realInto, parts);

            if (dest !== undefined) {
                const ok = await copyFile(resolvedFrom, dest, constants.COPYFILE_EXCL)
                    .then(() => true)
                    .catch(() => false);

                if (ok) {
                    copied += entry.size;
                }
            }
        }
    }
}

/** Copy the repository's new (untracked, not ignored) files into the worktree. Returns the ones left out for size. */
async function copyNewFiles(
    root: string,
    into: string,
    untracked: readonly string[],
): Promise<string[]> {
    if (untracked.length === 0) {
        return [];
    }

    const realInto = realStrict(into);

    if (realInto === undefined) {
        return [];
    }

    const skipped: string[] = [];
    let copied = 0;

    for (const path of untracked) {
        if (path === "") {
            continue;
        }

        const parts = path.split("/");
        const from = join(root, path);
        const stats = await lstat(from).catch(() => undefined);

        if (stats === undefined || !stats.isFile()) {
            continue;
        }

        if (copied + stats.size > MAX_COPIED_BYTES) {
            skipped.push(path);
            continue;
        }

        const dest = await prepareWorktreeDestination(realInto, parts);

        if (dest === undefined) {
            continue;
        }

        await copyFile(from, dest, constants.COPYFILE_EXCL);
        copied += stats.size;
    }

    return skipped;
}

/** Both copies. Returns the new files that were left out for their size. */
export async function copyToWorktree(
    root: string,
    into: string,
    untracked: readonly string[],
): Promise<string[]> {
    const skipped = await copyNewFiles(root, into, untracked);

    await applyWorktreeInclude(root, into);

    return skipped;
}
