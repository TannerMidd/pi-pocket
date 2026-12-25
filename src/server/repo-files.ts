/**
 * What Git keeps in a repository's files, read without running git, and where paths lead. Every function here is a
 * synchronous read of a folder that may not answer: the server calls them through `folders.ts` only, which runs them in
 * a process of its own.
 */
import {
    existsSync,
    lstatSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import type { Head } from "./branches.ts";

/** Find the common `.git` folder of `dir` without running git. */
export function gitCommonDir(dir: string): string | undefined {
    try {
        let current = real(dir);

        for (let depth = 0; depth < 32; depth++) {
            const dotGit = join(current, ".git");

            if (existsSync(dotGit)) {
                const stats = statSync(dotGit);

                if (stats.isDirectory()) {
                    return real(dotGit);
                }

                if (stats.isFile()) {
                    const content = readFileSync(dotGit, "utf8").trim();
                    const match = /^gitdir:\s*(.+)$/.exec(content);

                    if (match === null) {
                        return undefined;
                    }

                    const worktreeGitDir = resolve(current, match[1]!.trim());
                    const commonFile = join(worktreeGitDir, "commondir");

                    if (existsSync(commonFile)) {
                        const common = readFileSync(commonFile, "utf8").trim();

                        if (common !== "") {
                            return real(resolve(worktreeGitDir, common));
                        }
                    }

                    return real(worktreeGitDir);
                }

                return undefined;
            }

            const parent = dirname(current);

            if (parent === current) {
                return undefined;
            }

            current = parent;
        }

        return undefined;
    } catch {
        return undefined;
    }
}

/** Resolve a git HEAD file directly without spawning git (returns undefined if packed/unreadable). */
export function headFile(headPath: string, gitCommonDir: string): string | undefined {
    try {
        const head = readFileSync(headPath, "utf8").trim();

        if (head.startsWith("ref:")) {
            const ref = head.slice(4).trim();

            if (!ref.startsWith("refs/") || ref.includes("..")) {
                return undefined;
            }

            const value = readFileSync(join(gitCommonDir, ...ref.split("/")), "utf8").trim();

            return /^[0-9a-f]{40,64}$/i.test(value) ? value : undefined;
        }

        return /^[0-9a-f]{40,64}$/i.test(head) ? head : undefined;
    } catch {
        return undefined;
    }
}

/** Resolve the worktree's current HEAD commit from its `.git` file without spawning git (returns undefined if packed/unreadable). */
export function worktreeHead(worktreePath: string, gitCommonDir: string): string | undefined {
    try {
        const dotGit = readFileSync(join(worktreePath, ".git"), "utf8").trim();
        const match = /^gitdir:\s*(.+)$/.exec(dotGit);

        if (match === null) {
            return undefined;
        }

        const worktreeGitDir = resolve(worktreePath, match[1]!.trim());

        return headFile(join(worktreeGitDir, "HEAD"), gitCommonDir);
    } catch {
        return undefined;
    }
}

/**
 * Return true when `base` is provably an ancestor of `tip` by walking up to 8 loose commit objects in `gitCommonDir`.
 * Returns false on packed/unreadable objects, merge commits, or deeper histories so callers fall back to `git merge-tree`.
 */
export function isFastForward(gitCommonDir: string, base: string, tip: string): boolean {
    let current = tip;

    for (let depth = 0; depth < 8; depth++) {
        if (current === base) {
            return true;
        }

        if (!/^[0-9a-f]{40,64}$/i.test(current)) {
            return false;
        }

        try {
            const compressed = readFileSync(
                join(gitCommonDir, "objects", current.slice(0, 2), current.slice(2)),
            );
            const raw = inflateSync(compressed);
            const nul = raw.indexOf(0);

            if (nul < 0) {
                return false;
            }

            const header = raw.subarray(0, nul).toString("utf8");

            if (!header.startsWith("commit ")) {
                return false;
            }

            const body = raw.subarray(nul + 1).toString("utf8");
            const parents: string[] = [];

            for (const line of body.split("\n")) {
                if (line === "") {
                    break;
                }

                if (line.startsWith("parent ")) {
                    parents.push(line.slice(7).trim());
                }
            }

            if (parents.includes(base)) {
                return true;
            }

            if (parents.length !== 1) {
                return false;
            }

            current = parents[0]!;
        } catch {
            return false;
        }
    }

    return false;
}

/** Resolve HEAD of a repository checkout (main or linked worktree, or a subdirectory of one) without spawning git. */
export function repoHead(dir: string, gitCommonDir: string): string | undefined {
    try {
        let current = dir;

        for (let depth = 0; depth < 32; depth++) {
            const dotGit = join(current, ".git");

            if (existsSync(dotGit)) {
                const stats = statSync(dotGit);

                if (stats.isDirectory()) {
                    return headFile(join(dotGit, "HEAD"), gitCommonDir);
                }

                if (stats.isFile()) {
                    return worktreeHead(current, gitCommonDir);
                }

                return undefined;
            }

            const parent = dirname(current);

            if (parent === current) {
                return undefined;
            }

            current = parent;
        }

        return undefined;
    } catch {
        return undefined;
    }
}

export function realStrict(path: string): string | undefined {
    try {
        return realpathSync.native(path);
    } catch {
        return undefined;
    }
}

/**
 * A path as the system has it: links resolved, and on Windows the long name of each part with its case on disk, so
 * that `C:\Users\RUNNER~1` and `C:\Users\runneradmin` (or a path git gives with `/`) compare equal. A path that does
 * not exist is resolved from its nearest folder that does.
 */
export function real(path: string): string {
    try {
        return realpathSync.native(path);
    } catch {
        // Gone (a removed worktree): a path through a symbolic link still compares equal to its real path.
        const absolute = resolve(path);
        const parent = dirname(absolute);

        return parent === absolute ? absolute : join(real(parent), basename(absolute));
    }
}

/**
 * Where a write to `path` lands: links resolved, also one that leads to nothing yet. Fails when that cannot be told.
 */
export function realTarget(path: string, links = 40): string {
    try {
        return realpathSync.native(path);
    } catch (error) {
        const absolute = resolve(path);
        const parent = dirname(absolute);

        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || links === 0) {
            throw error;
        }

        if (parent === absolute) {
            return absolute;
        }

        return lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink() === true
            ? realTarget(resolve(parent, readlinkSync(absolute)), links - 1)
            : join(realTarget(parent, links), basename(absolute));
    }
}

export function wtAdminPointsAtPath(folder: string, expectedPath: string): boolean {
    try {
        const dotGitPath = join(folder, ".git");
        const dotGitStat = lstatSync(dotGitPath, { throwIfNoEntry: false });

        if (dotGitStat === undefined || dotGitStat.isSymbolicLink() || !dotGitStat.isFile()) {
            return false;
        }

        const dotGit = readFileSync(dotGitPath, "utf8").trim();
        const match = /^gitdir:\s*(.+)$/m.exec(dotGit);

        if (match === null) {
            return false;
        }

        const wtAdmin = resolve(folder, match[1]!.trim());
        const wtAdminStat = lstatSync(wtAdmin, { throwIfNoEntry: false });

        if (
            wtAdminStat === undefined ||
            wtAdminStat.isSymbolicLink() ||
            !wtAdminStat.isDirectory()
        ) {
            return false;
        }

        const gitdirFile = join(wtAdmin, "gitdir");
        const gitdirStat = lstatSync(gitdirFile, { throwIfNoEntry: false });

        if (gitdirStat === undefined || gitdirStat.isSymbolicLink() || !gitdirStat.isFile()) {
            return false;
        }

        const recorded = readFileSync(gitdirFile, "utf8").trim();

        return (
            recorded !== "" && real(resolve(wtAdmin, recorded)) === real(join(expectedPath, ".git"))
        );
    } catch {
        return false;
    }
}

/**
 * Where a folder's repository keeps its files: `.git` in it or a folder above, or where a worktree's `.git` file says.
 * Never throws: views ask on every update, and a folder that cannot be read (no permission, a link in a loop, a lost
 * mount) is in no repository as far as they can tell.
 */
export function gitDirOf(cwd: string): string | undefined {
    for (let folder = cwd; ; folder = dirname(folder)) {
        const dotGit = join(folder, ".git");

        try {
            const found = statSync(dotGit, { throwIfNoEntry: false });

            if (found?.isDirectory()) {
                return dotGit;
            }

            if (found?.isFile()) {
                const pointer = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"));

                return pointer ? resolve(folder, pointer[1]!.trim()) : undefined;
            }
        } catch {
            return undefined;
        }

        if (dirname(folder) === folder) {
            return undefined;
        }
    }
}

/** What a repository has checked out, from its HEAD file, without running git. */
export function headOf(gitDir: string): Head | undefined {
    let head: string;

    try {
        head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    } catch {
        return undefined;
    }

    const ref = /^ref: refs\/heads\/(.+)$/.exec(head);

    if (ref) {
        return { branch: ref[1]! };
    }

    return /^[0-9a-f]{40,64}$/.test(head) ? { detached: head.slice(0, 7) } : undefined;
}

/** Fast filesystem lookup for a folder's shared `.git` directory; returns undefined to fall back to `git rev-parse`. */
export function sharedGitDir(folder: string): string | undefined {
    try {
        let current = folder;

        for (let depth = 0; depth < 32; depth++) {
            const dotGit = join(current, ".git");

            if (existsSync(dotGit)) {
                const stats = statSync(dotGit);

                if (stats.isDirectory()) {
                    return dotGit;
                }

                if (stats.isFile()) {
                    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));

                    if (match === null) {
                        return undefined;
                    }

                    const gitDir = resolve(current, match[1]!.trim());
                    const commondirPath = join(gitDir, "commondir");

                    if (existsSync(commondirPath)) {
                        const rel = readFileSync(commondirPath, "utf8").trim();

                        if (rel !== "") {
                            return resolve(gitDir, rel);
                        }
                    }

                    return gitDir;
                }

                return undefined;
            }

            // A bare repository (or `.git` dir itself) inside another checkout must defer to `git rev-parse`.
            if (
                existsSync(join(current, "HEAD")) &&
                existsSync(join(current, "objects")) &&
                existsSync(join(current, "refs"))
            ) {
                return undefined;
            }

            const parent = dirname(current);

            if (parent === current) {
                return undefined;
            }

            current = parent;
        }

        return undefined;
    } catch {
        return undefined;
    }
}

/** How many folders' repositories `placeOf` keeps. */
const KEEP_PLACES = 2000;

/** Each folder's repository, for the same-file note: its main `.git` folder and its top folder, or none. */
const places = new Map<string, { repo?: string; top: string }>();

/** The main `.git` folder of a repository: `.git` itself, or the one a worktree's `.git` file points into. */
function repoOf(dotGit: string): string {
    try {
        if (statSync(dotGit).isDirectory()) {
            return dotGit;
        }

        const target = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
        const dir = target === undefined ? dotGit : resolve(dirname(dotGit), target);

        return basename(dirname(dir)) === "worktrees" ? dirname(dirname(dir)) : dir;
    } catch {
        return dotGit;
    }
}

/**
 * Where a file is, for the same-file note: its repository and its path from that repository's top, so two worktrees of
 * one repository match; or its own real path when it is in none.
 */
export function placeOf(path: string): string {
    let file = path;

    // The file itself when it is there (a link counts as its target), else its folder: a file not written yet.
    try {
        file = realpathSync.native(path);
    } catch {
        try {
            file = join(realpathSync.native(dirname(path)), basename(path));
        } catch {
            // A folder that is not there yet: the path as given.
        }
    }

    const folder = dirname(file);

    let place = places.get(folder);

    if (place === undefined) {
        let at = folder;

        while (!existsSync(join(at, ".git")) && dirname(at) !== at) {
            at = dirname(at);
        }

        place = existsSync(join(at, ".git"))
            ? { repo: repoOf(join(at, ".git")), top: at }
            : { top: folder };

        if (places.size >= KEEP_PLACES) {
            places.clear();
        }

        places.set(folder, place);
    }

    return place.repo === undefined ? file : `${place.repo}:${relative(place.top, file)}`;
}

/** Where a path leads, or the path itself, whole, when it cannot be read. */
export function realOr(path: string): string {
    return realStrict(path) ?? resolve(path);
}

/** What a folder's repository has checked out, and whether it is in one at all. */
export function headIn(cwd: string): { inRepository: boolean; head?: Head } {
    const gitDir = gitDirOf(cwd);
    const head = gitDir === undefined ? undefined : headOf(gitDir);

    return { inRepository: gitDir !== undefined, ...(head === undefined ? {} : { head }) };
}

/**
 * Write the `.git` file of a worktree again that a removal cut off in the middle took first. Without it, git does not
 * know the folder, and nothing in it can be checked or saved. Only when git still has the worktree at that place.
 */
export function relinkWorktree(folder: string, common: string | undefined): void {
    const pointer = join(folder, ".git");

    if (common === undefined || lstatSync(pointer, { throwIfNoEntry: false }) !== undefined) {
        return;
    }

    const admins = readdirSync(join(common, "worktrees"))
        .map((name) => join(common, "worktrees", name))
        .filter((admin) => {
            try {
                const gitdir = readFileSync(join(admin, "gitdir"), "utf8").trim();

                return real(dirname(resolve(admin, gitdir))) === real(folder);
            } catch {
                return false;
            }
        });

    if (admins.length === 1) {
        writeFileSync(pointer, `gitdir: ${admins[0]!}\n`, { flag: "wx" });
    }
}

/**
 * Whether git did not finish the checkout of a worktree, or deleted its own records of it as it was stopped, which it
 * does before it deletes the folder: the `.git` there names this worktree's place in the repository, which has neither a
 * HEAD nor an index. Anything else, or anything that cannot be read, says nothing.
 */
export function unfinished(path: string, gitDir: string | undefined): boolean {
    const missing = (file: string): boolean => {
        try {
            lstatSync(file);

            return false;
        } catch (error) {
            return (error as NodeJS.ErrnoException).code === "ENOENT";
        }
    };

    try {
        const named = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(
            readFileSync(join(path, ".git"), "utf8"),
        )?.[1];

        if (named === undefined || gitDir === undefined) {
            return false;
        }

        const admin = resolve(path, named);

        return (
            real(admin) === join(real(gitDir), "worktrees", basename(path)) &&
            missing(join(admin, "HEAD")) &&
            missing(join(admin, "index"))
        );
    } catch {
        return false;
    }
}
