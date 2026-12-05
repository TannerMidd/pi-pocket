/**
 * A session can work in a git worktree of its own: a checkout of the same repository, on a branch of its own, in
 * Pi Pocket's data folder. Its changes stay apart from the folder it came from and from other sessions, and a fork in
 * a worktree tries another approach without touching the first. A worktree starts with the folder's files as they
 * are: the last commit, uncommitted changes, and new files. Ignored files, such as node_modules, are not copied.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, readFile, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { describe, HttpError } from "./errors.ts";
import { git, GitError } from "./git.ts";
import { workspaceScheme } from "./paths.ts";

export type Worktree = {
    /** The worktree's folder. */
    path: string;
    branch: string;
    /** The folder the session came from, where it goes back to when the worktree is removed. */
    source: string;
    /** The commit HEAD was at when the worktree was created (optional, for fast diff/merge preflight). */
    base?: string;
    /** The repository's common `.git` folder (optional, for zero-subprocess ref checks). */
    gitDir?: string;
};

/** How many bytes of new files a new worktree gets, all together; any file that would go past it is left out. */
const MAX_COPIED_BYTES = 50 * 1024 * 1024;
/** Maximum size of a repo-root `.worktreeinclude` manifest. */
const MAX_INCLUDE_BYTES = 64 * 1024;
/** Per-repository async mutex serializing mutating git worktree/stash/branch commands to avoid `.git/index.lock` races. */
const repoLocks = new Map<string, Promise<unknown>>();

async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prior = repoLocks.get(key) ?? Promise.resolve();
    const run = prior.then(fn, fn);
    const settled = run.then(
        () => undefined,
        () => undefined,
    );

    repoLocks.set(key, settled);

    try {
        return await run;
    } finally {
        if (repoLocks.get(key) === settled) {
            repoLocks.delete(key);
        }
    }
}

/** The common `.git` folder of the repository `cwd` is in, or undefined when it is in none. */
async function gitCommonDirOf(cwd: string): Promise<string | undefined> {
    return git(cwd, ["rev-parse", "--git-common-dir"]).then(
        (dir) => (dir.trim() === "" ? undefined : real(resolve(cwd, dir.trim()))),
        () => undefined,
    );
}

/** Resolve the worktree's current HEAD commit from its `.git` file without spawning git (returns undefined if packed/unreadable). */
function readWorktreeHeadSync(worktreePath: string, gitCommonDir: string): string | undefined {
    try {
        const dotGit = readFileSync(join(worktreePath, ".git"), "utf8").trim();
        const match = /^gitdir:\s*(.+)$/.exec(dotGit);

        if (match === null) {
            return undefined;
        }

        const worktreeGitDir = resolve(worktreePath, match[1]!.trim());
        const head = readFileSync(join(worktreeGitDir, "HEAD"), "utf8").trim();

        if (head.startsWith("ref:")) {
            const ref = head.slice(4).trim();

            if (!ref.startsWith("refs/") || ref.includes("..")) {
                return undefined;
            }

            return readFileSync(join(gitCommonDir, ...ref.split("/")), "utf8").trim();
        }

        return /^[0-9a-f]{40,64}$/i.test(head) ? head : undefined;
    } catch {
        return undefined;
    }
}

/** The top folder of the repository `cwd` is in, or undefined when it is in none. */
async function repositoryOf(cwd: string): Promise<string | undefined> {
    return git(cwd, ["rev-parse", "--show-toplevel"]).then(
        (root) => root.trim(),
        () => undefined,
    );
}

/** Inspect repository root, subdir prefix, common git dir, and HEAD in one git invocation. */
async function inspectRepo(
    cwd: string,
): Promise<{ root: string; within: string; gitDir: string; head: string }> {
    try {
        const out = await git(cwd, [
            "rev-parse",
            "--show-toplevel",
            "--show-prefix",
            "--git-common-dir",
            "--verify",
            "HEAD",
        ]);
        const lines = out.replace(/\r\n/g, "\n").split("\n");

        if (lines.length >= 4 && lines[0]!.trim() !== "" && lines[3]!.trim() !== "") {
            return {
                root: lines[0]!.trim(),
                within: lines[1]!.trim(),
                gitDir: real(resolve(cwd, lines[2]!.trim())),
                head: lines[3]!.trim(),
            };
        }
    } catch {
        // Fall through to distinguish "not a git repository" from "no commits yet".
    }

    const root = await repositoryOf(cwd);

    if (root === undefined) {
        throw new HttpError(
            400,
            `${cwd} is not in a git repository, so it cannot have a worktree.`,
        );
    }

    throw new HttpError(400, "The repository has no commits yet: commit once, then try again.");
}

/**
 * Bootstrap optional repo-root `.worktreeinclude` entries into `into`: directories (such as `node_modules`) are
 * symlinked, regular files are copied up to `MAX_COPIED_BYTES`. Only safe relative paths resolving inside `root`
 * (never `.git`) are allowed.
 */
async function applyWorktreeInclude(root: string, into: string): Promise<void> {
    const manifest = join(root, ".worktreeinclude");
    const stats = await lstat(manifest).catch(() => undefined);

    if (stats === undefined || !stats.isFile() || stats.size > MAX_INCLUDE_BYTES) {
        return;
    }

    const raw = await readFile(manifest, "utf8").catch(() => "");
    const realRoot = real(root);
    const realInto = real(into);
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

        const from = resolve(realRoot, line);
        const dest = resolve(realInto, line);

        if (
            !from.startsWith(realRoot + sep) ||
            !dest.startsWith(realInto + sep) ||
            existsSync(dest)
        ) {
            continue;
        }

        const entry = await lstat(from).catch(() => undefined);

        if (entry === undefined) {
            continue;
        }

        const resolvedFrom = real(from);

        // Reject symlinks escaping the repository root.
        if (resolvedFrom !== realRoot && !resolvedFrom.startsWith(realRoot + sep)) {
            continue;
        }

        if (entry.isDirectory()) {
            await mkdir(dirname(dest), { recursive: true });
            await symlink(resolvedFrom, dest, "junction").catch(() => undefined);
        } else if (entry.isFile() && copied + entry.size <= MAX_COPIED_BYTES) {
            await mkdir(dirname(dest), { recursive: true });
            await copyFile(resolvedFrom, dest).catch(() => undefined);
            copied += entry.size;
        }
    }
}

/** Copy the repository's new (untracked, not ignored) files into the worktree. Returns the ones left out for size. */
async function copyNewFiles(root: string, into: string): Promise<string[]> {
    const skipped: string[] = [];
    let copied = 0;

    for (const path of (
        await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])
    ).split("\0")) {
        if (path === "") {
            continue;
        }

        const from = join(root, path);
        const stats = await lstat(from).catch(() => undefined);

        if (stats === undefined || !stats.isFile()) {
            continue;
        }

        if (copied + stats.size > MAX_COPIED_BYTES) {
            skipped.push(path);
            continue;
        }

        await mkdir(dirname(join(into, path)), { recursive: true });
        await copyFile(from, join(into, path));
        copied += stats.size;
    }

    return skipped;
}

/**
 * Make a worktree for a session that works in `cwd`, under `folder`, named after `label`. Returns it, the folder
 * inside it that matches `cwd`, and the new files too big to copy.
 */
export async function createWorktree(
    cwd: string,
    folder: string,
    label: string,
    guard?: { root(): void; created(tree: Worktree): void; check(tree: Worktree): void },
): Promise<{ worktree: Worktree; cwd: string; skipped: string[] }> {
    if (workspaceScheme(cwd) !== undefined) {
        throw new HttpError(400, "Remote workspaces do not support worktrees.");
    }

    const { root, within, gitDir, head } = await inspectRepo(cwd);
    const slug =
        label
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 40) || "session";
    const name = `${slug}-${randomUUID().slice(0, 6)}`;
    const worktree: Worktree = {
        path: join(folder, name),
        branch: `pocket/${name}`,
        source: cwd,
        base: head,
        gitDir,
    };

    if (guard === undefined) {
        mkdirSync(folder, { recursive: true });
    } else {
        guard.root();
    }

    // Serialize mutating repository operations per repo so concurrent worktree fan-outs never race on `.git/index.lock`.
    const changes = await withRepoLock(gitDir, async () => {
        await git(root, ["worktree", "add", "-b", worktree.branch, worktree.path, head]);
        guard?.created(worktree);

        try {
            // Uncommitted changes to tracked files, as a commit object that changes nothing here; empty when there are none.
            return (await git(root, ["stash", "create"])).trim();
        } catch (error) {
            await discardWorktreeUnlocked(worktree, root, () => guard?.check(worktree)).catch(
                () => undefined,
            );

            throw new HttpError(500, `The worktree could not be set up: ${describe(error)}`);
        }
    });

    try {
        if (changes !== "") {
            await git(worktree.path, ["stash", "apply", changes]);
        }

        const skipped = await copyNewFiles(root, worktree.path);

        await applyWorktreeInclude(root, worktree.path);

        return { worktree, cwd: resolve(worktree.path, within), skipped };
    } catch (error) {
        await discardWorktree(worktree, () => guard?.check(worktree)).catch(() => undefined);

        throw new HttpError(500, `The worktree could not be set up: ${describe(error)}`);
    }
}

/**
 * A path as the system has it: links resolved, and on Windows the long name of each part with its case on disk, so
 * that `C:\Users\RUNNER~1` and `C:\Users\runneradmin` (or a path git gives with `/`) compare equal. The path itself
 * when it does not exist.
 */
function real(path: string): string {
    try {
        return realpathSync.native(path);
    } catch {
        return resolve(path);
    }
}

/** Whether a folder is the worktree's or one inside it, also when reached through a symbolic link. */
export function inWorktree(worktree: Worktree, cwd: string): boolean {
    const base = real(worktree.path);
    const folder = real(cwd);

    return folder === base || folder.startsWith(base + sep);
}

/**
 * Where each folder of a worktree is in the folder it was made from: the same place in the repository, and the
 * session's folder as it was given. A folder that is only in the worktree maps to the session's folder.
 */
export async function sourceFolders(worktree: Worktree): Promise<(cwd: string) => string> {
    const root = await repositoryOf(worktree.source);
    const original = existsSync(worktree.source) ? real(worktree.source) : undefined;

    return (cwd) => {
        if (root === undefined) {
            return worktree.source;
        }

        const mapped = resolve(root, relative(real(worktree.path), real(cwd)));

        return !existsSync(mapped) || real(mapped) === original ? worktree.source : mapped;
    };
}

/**
 * Remove a worktree's folder; its branch stays, with whatever was committed on it. One with uncommitted changes is
 * kept, unless `force`.
 */
export async function removeWorktree(
    worktree: Worktree,
    force: boolean,
    check?: () => void,
): Promise<void> {
    check?.();

    if (!existsSync(worktree.path)) {
        return;
    }

    const root = await repositoryOf(worktree.source);

    if (root === undefined) {
        throw new HttpError(409, `${worktree.source} is not in a git repository anymore.`);
    }

    check?.();

    const lockKey = worktree.gitDir ?? (await gitCommonDirOf(root)) ?? real(root);

    await withRepoLock(lockKey, async () => {
        try {
            await git(root, ["worktree", "remove", ...(force ? ["--force"] : []), worktree.path]);
        } catch (error) {
            const message = describe(error);

            // Git runs in English here (see git.ts), so its words can be matched.
            if (
                !force &&
                error instanceof GitError &&
                /modified or untracked files/.test(message)
            ) {
                throw new HttpError(409, "The worktree has uncommitted changes.");
            }

            throw new HttpError(500, `The worktree could not be removed: ${message}`);
        }
    });
}

async function discardWorktreeUnlocked(
    worktree: Worktree,
    root: string,
    check?: () => void,
): Promise<void> {
    check?.();

    if (existsSync(worktree.path)) {
        await git(root, ["worktree", "remove", "--force", worktree.path]);
    }

    await git(root, ["branch", "-D", worktree.branch]);
}

/** Undo a worktree that a session never got: its folder and its branch. */
export async function discardWorktree(worktree: Worktree, check?: () => void): Promise<void> {
    await removeWorktree(worktree, true, check);
    const root = await repositoryOf(worktree.source);

    if (root !== undefined) {
        const lockKey = worktree.gitDir ?? (await gitCommonDirOf(root)) ?? real(root);

        await withRepoLock(lockKey, () => git(root, ["branch", "-D", worktree.branch]));
    }
}

/**
 * Inspect committed changes on a worktree branch for its lead's report: returns committed file paths (so even `bash`
 * edits feed same-file detection) and a read-only merge-tree preflight line against the source repo's HEAD.
 * Fast path: resolves the worktree's current HEAD directly from its `.git/HEAD` ref file; if it still matches
 * `worktree.base`, returns `undefined` with zero subprocesses.
 */
export async function worktreeReportFacts(
    worktree: Worktree,
): Promise<{ files: string[]; mergeNote?: string } | undefined> {
    if (
        worktree.base === undefined ||
        worktree.gitDir === undefined ||
        !existsSync(worktree.path)
    ) {
        return undefined;
    }

    const tip =
        readWorktreeHeadSync(worktree.path, worktree.gitDir) ??
        (await git(worktree.path, ["rev-parse", "HEAD"], { timeoutMs: 5_000 })
            .then((out) => out.trim())
            .catch(() => undefined));

    if (tip === undefined || tip === "" || tip === worktree.base) {
        return undefined;
    }

    const diff = await git(
        worktree.path,
        ["diff", "--name-only", "-z", `${worktree.base}..${tip}`],
        {
            timeoutMs: 10_000,
        },
    ).catch(() => "");
    const files = diff.split("\0").filter((file) => file !== "");

    let mergeNote: string | undefined;

    try {
        const sourceHead = (
            await git(worktree.source, ["rev-parse", "HEAD"], { timeoutMs: 5_000 })
        ).trim();

        if (sourceHead !== "" && sourceHead !== tip) {
            const out = await git(
                worktree.path,
                ["merge-tree", "--write-tree", "--name-only", "--no-messages", sourceHead, tip],
                { allowExit: [1], timeoutMs: 10_000 },
            );
            const conflicts = [
                ...new Set(
                    out
                        .replace(/\r\n/g, "\n")
                        .split("\n")
                        .slice(1)
                        .map((line) => line.trim())
                        .filter((line) => line !== ""),
                ),
            ];

            mergeNote =
                conflicts.length === 0
                    ? "Clean merge."
                    : `Merge conflict on: ${conflicts.slice(0, 10).join(", ")}${conflicts.length > 10 ? ` (+${conflicts.length - 10} more)` : ""}.`;
        }
    } catch {
        // Older git or detached/missing source: omit merge note.
    }

    return { files, ...(mergeNote === undefined ? {} : { mergeNote }) };
}
