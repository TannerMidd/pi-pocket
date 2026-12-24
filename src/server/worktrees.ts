/**
 * A session can work in a git worktree of its own: a checkout of the same repository, on a branch of its own, in
 * Pi Pocket's data folder. Its changes stay apart from the folder it came from and from other sessions, and a fork in
 * a worktree tries another approach without touching the first. A worktree starts with the folder's files as they
 * are: the last commit, uncommitted changes, and new files. Ignored files, such as node_modules, are not copied.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
    chmod,
    copyFile,
    lstat,
    mkdir,
    readdir,
    readFile,
    rename,
    rm,
    rmdir,
    symlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { describe, HttpError } from "./errors.ts";
import { CHECKOUT_TIMEOUT_MS, git as runGit, GitError } from "./git.ts";
import { folders } from "./folders.ts";
import { workspaceScheme } from "./paths.ts";

const real = (path: string) => folders.read(path, "real", path);
const realStrict = (path: string) => folders.read(path, "realStrict", path);
const exists = (path: string) => folders.read(path, "exists", path);
const pointsAt = (folder: string, expected: string) =>
    folders.read(folder, "worktreePointsAt", folder, expected);

/** The common `.git` folder of `dir`, read without git so that initial reads can join the repo gate. */
async function gitDirOf(dir: string): Promise<string | undefined> {
    return process.env.GIT_DIR !== undefined ||
        process.env.GIT_COMMON_DIR !== undefined ||
        process.env.GIT_WORK_TREE !== undefined
        ? undefined
        : folders.read(dir, "gitCommonDir", dir);
}

let git = runGit;

/** Test-only hook to observe or pause git calls around the per-repo gate. */
export function setWorktreeGitForTest(runner?: typeof runGit): void {
    git = runner ?? runGit;
}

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
    /** What that folder was at the start (`repositoryId`): another repository can take its place. */
    repoId?: string;
};

/** How many bytes of new files a new worktree gets, all together; any file that would go past it is left out. */
export const MAX_COPIED_BYTES = 50 * 1024 * 1024;

/** Maximum size of a repo-root `.worktreeinclude` manifest. */
export const MAX_INCLUDE_BYTES = 64 * 1024;
/** Maximum parallel `git worktree add` commands per repository. */
const MAX_CONCURRENT_WORKTREE_ADDS = 8;

type RepoGate = {
    readers: number;
    writer: boolean;
    waiters: { kind: "read" | "write"; run: () => void }[];
};

/** Per-repository read/write gate: concurrent `worktree add`s run bounded in parallel while `remove`/`branch -D` hold exclusive access. */
const repoGates = new Map<string, RepoGate>();

function gateOf(key: string): RepoGate {
    let gate = repoGates.get(key);

    if (gate === undefined) {
        gate = { readers: 0, writer: false, waiters: [] };
        repoGates.set(key, gate);
    }

    return gate;
}

function drainGate(key: string, gate: RepoGate): void {
    while (gate.waiters.length > 0) {
        const next = gate.waiters[0]!;

        if (next.kind === "write") {
            if (gate.writer || gate.readers > 0) {
                break;
            }

            gate.waiters.shift();
            gate.writer = true;
            next.run();
            break;
        }

        if (gate.writer || gate.readers >= MAX_CONCURRENT_WORKTREE_ADDS) {
            break;
        }

        gate.waiters.shift();
        gate.readers++;
        next.run();
    }

    if (gate.readers === 0 && !gate.writer && gate.waiters.length === 0) {
        repoGates.delete(key);
    }
}

/** Wait for a turn at the gate. A stop leaves the queue, and those behind it go on. */
function waitTurn(
    key: string,
    gate: RepoGate,
    kind: "read" | "write",
    signal?: AbortSignal,
): Promise<void> {
    return new Promise((resolveWait, reject) => {
        const waiter = {
            kind,
            run: () => {
                signal?.removeEventListener("abort", leave);
                resolveWait();
            },
        };

        const leave = () => {
            gate.waiters.splice(gate.waiters.indexOf(waiter), 1);
            reject(signal!.reason as Error);
            drainGate(key, gate);
        };

        gate.waiters.push(waiter);
        signal?.addEventListener("abort", leave, { once: true });
    });
}

async function withRepoRead<T>(
    key: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
): Promise<T> {
    signal?.throwIfAborted();
    const gate = gateOf(key);

    if (!gate.writer && gate.waiters.length === 0 && gate.readers < MAX_CONCURRENT_WORKTREE_ADDS) {
        gate.readers++;
    } else {
        await waitTurn(key, gate, "read", signal);
    }

    try {
        return await fn();
    } finally {
        gate.readers--;
        drainGate(key, gate);
    }
}

const isThere = async (path: string) => (await folders.read(path, "lstat", path)) !== undefined;

async function withRepoLock<T>(
    key: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
): Promise<T> {
    signal?.throwIfAborted();
    const gate = gateOf(key);

    if (!gate.writer && gate.readers === 0 && gate.waiters.length === 0) {
        gate.writer = true;
    } else {
        await waitTurn(key, gate, "write", signal);
    }

    try {
        // What follows checks and changes the repository in one turn, on the server's own thread: not one that hangs.
        await folders.read(key, "lstat", key);

        return await fn();
    } finally {
        gate.writer = false;
        drainGate(key, gate);
    }
}

type SourceSnapshot = {
    root: string;
    within: string;
    gitDir: string;
    head: string;
    changes: string;
    untracked: readonly string[];
};

/** Singleflight map coalescing strictly overlapping source-repo snapshots for the same `cwd` (deleted on settlement). */
const sourceSnapshots = new Map<
    string,
    { promise: Promise<SourceSnapshot>; waiting: number; stop: AbortController }
>();

/** Reads every file of the folder when git's index is stale: as slow as a checkout on a busy disk. */
const SOURCE_READ = { timeoutMs: CHECKOUT_TIMEOUT_MS, purpose: "read the folder's changes" };

async function readTrackedChanges(root: string, signal: AbortSignal): Promise<string> {
    // Only skip `stash create` when no-lock porcelain status positively confirms tracked files and submodules
    // are clean, avoiding a Git 2.56.1 false exit 1 on stale index stat entries with unchanged bytes.
    const tracked = await git(
        root,
        ["status", "--porcelain=v1", "-z", "-uno", "--ignore-submodules=none"],
        { ...SOURCE_READ, signal },
    );

    if (tracked === "") {
        return "";
    }

    return (await git(root, ["stash", "create"], { ...SOURCE_READ, signal })).trim();
}

async function readSourceSnapshot(
    root: string,
    within: string,
    gitDir: string,
    head: string,
    signal: AbortSignal,
): Promise<SourceSnapshot> {
    try {
        // Uncommitted changes to tracked files (as a commit object) and untracked file list, read once per concurrent wave.
        const [changes, untrackedRaw] = await Promise.all([
            readTrackedChanges(root, signal),
            git(root, ["ls-files", "--others", "--exclude-standard", "-z"], {
                ...SOURCE_READ,
                signal,
            }),
        ]);

        return {
            root,
            within,
            gitDir,
            head,
            changes,
            untracked: untrackedRaw.split("\0").filter((path) => path !== ""),
        };
    } catch (error) {
        throw new HttpError(500, `The worktree could not be set up: ${describe(error)}`);
    }
}

async function takeSnapshot(cwd: string, signal: AbortSignal): Promise<SourceSnapshot> {
    const read = ({ root, within, gitDir, head }: Awaited<ReturnType<typeof inspectRepo>>) =>
        readSourceSnapshot(root, within, gitDir, head, signal);
    const preKey = await gitDirOf(cwd);

    if (preKey === undefined) {
        const inspected = await inspectRepo(cwd);

        return withRepoRead(inspected.gitDir, () => read(inspected), signal);
    }

    const result = await withRepoRead(
        preKey,
        async () => {
            const inspected = await inspectRepo(cwd);

            return inspected.gitDir === preKey
                ? { snapshot: await read(inspected) }
                : { inspected };
        },
        signal,
    );

    return result.snapshot !== undefined
        ? result.snapshot
        : withRepoRead(result.inspected.gitDir, () => read(result.inspected), signal);
}

/** Its git stops only when everyone who waits for it stopped. */
async function snapshotSource(cwd: string, signal?: AbortSignal): Promise<SourceSnapshot> {
    signal?.throwIfAborted();
    let shared = sourceSnapshots.get(cwd);

    if (shared === undefined) {
        const stop = new AbortController();
        const made = { promise: takeSnapshot(cwd, stop.signal), waiting: 0, stop };

        shared = made;
        sourceSnapshots.set(cwd, made);

        const gone = () => {
            if (sourceSnapshots.get(cwd) === made) {
                sourceSnapshots.delete(cwd);
            }
        };

        made.promise.then(gone, gone);
    }

    const { promise, stop } = shared;

    shared.waiting++;

    if (signal === undefined) {
        return promise;
    }

    const { promise: stopped, reject } = Promise.withResolvers<never>();

    const leave = () => {
        shared.waiting--;

        if (shared.waiting === 0) {
            sourceSnapshots.delete(cwd);
            stop.abort();
        }

        reject(signal.reason as Error);
    };

    signal.addEventListener("abort", leave, { once: true });

    try {
        return await Promise.race([promise, stopped]);
    } finally {
        signal.removeEventListener("abort", leave);
    }
}

const LOCK_RACE = /\b(?:index|packed-refs|config)\.lock\b|Unable to create .*\.lock/i;

/** The common `.git` folder of the repository `cwd` is in, or undefined when it is in none. */
async function gitCommonDirOf(cwd: string): Promise<string | undefined> {
    return git(cwd, ["rev-parse", "--git-common-dir"]).then(
        (dir) => (dir.trim() === "" ? undefined : real(resolve(cwd, dir.trim()))),
        () => undefined,
    );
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
                gitDir: await real(resolve(cwd, lines[2]!.trim())),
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
            const realPath = await realStrict(target);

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
    const realRoot = await realStrict(root);
    const realInto = await realStrict(into);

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

        const resolvedFrom = await realStrict(from);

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

    const realInto = await realStrict(into);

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

/**
 * Make a worktree for a session that works in `cwd`, under `folder`, named after `label`. Returns it, the folder
 * inside it that matches `cwd`, and the new files too big to copy. `signal` stops it, waits for the repository's gate
 * and git included, and what it made goes, as after a failure.
 */
export async function createWorktree(
    cwd: string,
    folder: string,
    label: string,
    guard?: {
        root?(): void;
        beforeAdd?(tree: Worktree): void;
        /**
         * Gate inside the per-repo lock before root creation, pending record, or `git worktree add`.
         * Returns the verified destination root and an optional reservation release held through file copies.
         */
        prepareAdd?(context: {
            root: string;
            gitDir: string;
            head: string;
            name: string;
            worktree: Worktree;
            prepared: boolean;
        }):
            | Promise<{ folder: string; release?: () => void }>
            | { folder: string; release?: () => void };
        /**
         * Before each try, when neither its folder nor its branch exists: a record that a crash in between leaves for
         * the next start.
         */
        adding?(tree: Worktree): void;
        /** That try failed, and nothing it made is left to clean up: its record goes. */
        undone?(tree: Worktree): void;
        created(tree: Worktree): void;
        check(tree: Worktree): void;
        /** Before a clean-up: throws when a session has the worktree, or works in it. */
        unused?(tree: Worktree): Promise<void>;
    },
    signal?: AbortSignal,
): Promise<{ worktree: Worktree; cwd: string; skipped: string[] }> {
    if (workspaceScheme(cwd) !== undefined) {
        throw new HttpError(400, "Remote workspaces do not support worktrees.");
    }

    const { root, within, gitDir, head, changes, untracked } = await snapshotSource(cwd, signal);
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
        repoId: await repositoryId(gitDir),
    };

    // `worktree add` runs alone in its repository: git writes `.git/worktrees/<id>/commondir` with no lock or
    // rename, and a parallel `worktree add` that reads it empty dies ("failed to read …/commondir") after it made its
    // branch. `stash apply` and the file copies still run in parallel, under the read gate, so `worktree remove` and
    // `branch -D` (which rewrite `.git/config`) cannot interleave with them. A lock race (another program's git)
    // gets one retry.
    let prepared = false;
    let attempt: AddAttempt | undefined;
    let added = false;
    let releaseReservation: (() => void) | undefined;

    const releaseNow = (): void => {
        const fn = releaseReservation;

        releaseReservation = undefined;
        fn?.();
    };

    const add = async (): Promise<void> => {
        guard?.beforeAdd?.(worktree);

        if (guard?.prepareAdd !== undefined) {
            releaseNow();
            const prep = await guard.prepareAdd({
                root,
                gitDir,
                head,
                name,
                worktree,
                prepared,
            });

            releaseReservation = prep.release;

            if (!prepared) {
                worktree.path = join(prep.folder, name);
            } else if (dirname(worktree.path) !== prep.folder) {
                throw new HttpError(
                    409,
                    "The worktree destination changed while retrying creation. Try again.",
                );
            }
        }

        if (!prepared) {
            if (guard === undefined) {
                await mkdir(folder, { recursive: true });
            } else {
                if (guard.prepareAdd === undefined) {
                    guard.root?.();
                }
            }

            prepared = true;
        }

        // Before the record: what it names did not exist, so what the next start finds of it is this call's.
        if ((await folderId(worktree.path)) !== undefined) {
            throw new HttpError(409, `${worktree.path} is there already. Try again.`);
        }

        if ((await branchTipIn(root, worktree.branch)) !== undefined) {
            throw new HttpError(409, `The branch ${worktree.branch} is there already. Try again.`);
        }

        signal?.throwIfAborted();
        guard?.adding?.(worktree);
        attempt = { branch: false };
        // Git takes an empty folder. Made here, it is this call's for certain: mkdir fails on one that is there.
        await mkdir(worktree.path);
        attempt.folder = await folderId(worktree.path);

        // The branch on its own, as git refuses one that is there: only one it made here is this call's.
        await git(root, ["branch", "--no-track", worktree.branch, head]);
        attempt.branch = true;
        await git(root, ["worktree", "add", worktree.path, worktree.branch], {
            timeoutMs: CHECKOUT_TIMEOUT_MS,
            purpose: "make the worktree",
            signal,
        });
        added = true;
        guard?.created(worktree);
    };

    /** Under the lock. Names what stays, as it may not be this call's. */
    const undo = async (): Promise<string[]> => {
        if (attempt === undefined) {
            return [];
        }

        await guard?.unused?.(worktree);
        const left = await undoAdd(root, worktree, head, attempt);

        attempt = undefined;
        guard?.undone?.(worktree);

        return left;
    };

    try {
        try {
            await withRepoLock(gitDir, add, signal);
        } catch (error) {
            if (added || !(error instanceof GitError) || !LOCK_RACE.test(describe(error))) {
                throw error;
            }

            // Release the first attempt's reservation before waiting on the retry lock so retries
            // never double-reserve and always recheck live policy, destination, and free space.
            releaseNow();
            await withRepoLock(
                gitDir,
                async () => {
                    const left = await undo();

                    if (left.length > 0) {
                        throw stays(error, left);
                    }

                    await add();
                },
                signal,
            );
        }

        if (changes !== "") {
            await withRepoRead(
                gitDir,
                () =>
                    git(worktree.path, ["stash", "apply", changes], {
                        timeoutMs: CHECKOUT_TIMEOUT_MS,
                        purpose: "copy the changes to the worktree",
                        signal,
                    }),
                signal,
            );
        }

        const skipped = await copyNewFiles(root, worktree.path, untracked);

        await applyWorktreeInclude(root, worktree.path);
        signal?.throwIfAborted();

        return { worktree, cwd: resolve(worktree.path, within), skipped };
    } catch (error) {
        if (!added) {
            // With nothing made there is nothing to wait for: a stop while another holds the lock ends at once.
            if (attempt === undefined) {
                throw error;
            }

            const left = await withRepoLock(gitDir, undo).catch((cleanup: unknown): never => {
                throw halfUndone(worktree, error, cleanup);
            });

            if (left.length > 0) {
                throw stays(error, left);
            }

            // Stopped, and all of it undone: the reason of the stop says more than git's end.
            signal?.throwIfAborted();

            throw error;
        }

        await discardWorktree(worktree, async () => {
            await guard?.unused?.(worktree);
            guard?.check(worktree);
        }).catch((cleanup: unknown) => {
            throw halfUndone(worktree, error, cleanup);
        });
        signal?.throwIfAborted();

        throw new HttpError(500, `The worktree could not be set up: ${describe(error)}`);
    } finally {
        releaseNow();
    }
}

/** Where folders lead, as last looked at (`lookAtPaths`). */
const known = new Map<string, { to: string; at: number }>();
/** One looked at so shortly ago is not looked at again: a sweep asks for all of them before each worktree. */
const LOOK_AGAIN_MS = 2000;
/** How many places `lookAtPaths` reads at once. */
const LOOKS = 6;

/**
 * Follow the links in these paths, for `inWorktree`, which must answer at once: a removal checks and claims a folder in
 * one step. What works with worktrees calls this first. Paths beside each other are read together, and one by one when
 * one of them does not answer: that one counts as it was last seen, else as it is written.
 */
export async function lookAtPaths(paths: Iterable<string>): Promise<void> {
    const places = new Map<string, Set<string>>();

    for (const path of paths) {
        if (workspaceScheme(path) === undefined) {
            const at = resolve(path);

            if (Date.now() - (known.get(at)?.at ?? -Infinity) < LOOK_AGAIN_MS) {
                continue;
            }

            places.set(dirname(at), (places.get(dirname(at)) ?? new Set()).add(at));
        }
    }

    const left = [...places.values()].map((each) => [...each]);

    const look = async () => {
        for (let next = left.pop(); next !== undefined; next = left.pop()) {
            const all = next;
            const found = await folders
                .read(all[0]!, "reals", all)
                .catch(() =>
                    Promise.all(
                        all.map((path) => real(path).catch(() => known.get(path)?.to ?? path)),
                    ),
                );

            all.forEach((path, index) => known.set(path, { to: found[index]!, at: Date.now() }));
        }
    };

    await Promise.all(Array.from({ length: LOOKS }, look));
}

/** Where a path led when `lookAtPaths` last followed it. */
export function leadsTo(path: string): string {
    if (workspaceScheme(path) !== undefined) {
        return path;
    }

    const found = known.get(resolve(path));

    if (found === undefined) {
        // The server does not read it here, where it could hold every session. A guess could delete a folder that a
        // session works in, so what asks stops, and finds it next time.
        void lookAtPaths([path]);

        throw new HttpError(409, `Pi Pocket did not look at ${path} yet. Try again.`);
    }

    return found.to;
}

/** Whether a folder is the worktree's or one inside it, also when reached through a symbolic link (`lookAtPaths`). */
export function inWorktree(worktree: Worktree, cwd: string): boolean {
    const inside = (folder: string, base: string) =>
        folder === base || folder.startsWith(base + sep);

    return (
        inside(resolve(cwd), resolve(worktree.path)) || inside(leadsTo(cwd), leadsTo(worktree.path))
    );
}

/**
 * Where each folder of a worktree is in the folder it was made from: the same place in the repository, and the
 * session's folder as it was given. A folder that is only in the worktree maps to the session's folder.
 */
/**
 * The folder a worktree was made from, while it is still in the repository. A worktree made from another worktree that
 * was removed since falls back to the repository's main checkout, found from the worktree itself, when both share the
 * recorded git directory.
 */
async function liveSource(worktree: Worktree): Promise<string | undefined> {
    if ((await repositoryOf(worktree.source)) !== undefined) {
        return worktree.source;
    }

    if (worktree.gitDir === undefined) {
        return undefined;
    }

    // The worktree itself, or (once it is gone: a restart before its session moved back) the recorded git directory.
    const from = (await exists(worktree.path)) ? worktree.path : worktree.gitDir;

    if (!(await exists(from))) {
        return undefined;
    }

    const out = await git(from, ["rev-parse", "--git-common-dir"]).catch(() => undefined);

    if (
        out === undefined ||
        (await real(resolve(from, out.trim()))) !== (await real(worktree.gitDir))
    ) {
        return undefined;
    }

    const list = await git(from, ["worktree", "list", "--porcelain"]).catch(() => "");
    const main = /^worktree (.+)$/m.exec(list)?.[1];

    return main !== undefined && (await exists(main)) && (await repositoryOf(main)) !== undefined
        ? main
        : undefined;
}

export async function sourceFolders(worktree: Worktree): Promise<(cwd: string) => Promise<string>> {
    const source = (await liveSource(worktree)) ?? worktree.source;
    const root = await repositoryOf(source);
    const original = (await exists(source)) ? await real(source) : undefined;

    return async (cwd) => {
        if (root === undefined) {
            return source;
        }

        const mapped = resolve(root, relative(await real(worktree.path), await real(cwd)));

        return !(await exists(mapped)) || (await real(mapped)) === original ? source : mapped;
    };
}

async function removeWorktreeLocked(
    root: string,
    worktree: Worktree,
    force: boolean,
): Promise<void> {
    try {
        // No signal: stopped halfway, it would leave a session a folder with some of its files.
        await git(root, ["worktree", "remove", ...(force ? ["--force"] : []), worktree.path], {
            timeoutMs: CHECKOUT_TIMEOUT_MS,
            purpose: "remove the worktree",
        });
    } catch (error) {
        const message = describe(error);

        // Git runs in English here (see git.ts), so its words can be matched.
        if (!force && error instanceof GitError && /modified or untracked files/.test(message)) {
            throw new HttpError(409, "The worktree has uncommitted changes.");
        }

        throw new HttpError(500, `The worktree could not be removed: ${message}`);
    }
}

/**
 * Remove a worktree's folder; its branch stays, with whatever was committed on it. One with uncommitted changes is
 * kept, unless `force`.
 */
export async function removeWorktree(
    worktree: Worktree,
    force: boolean,
    check?: () => void | Promise<void>,
    beforeRemove?: () => Promise<void>,
): Promise<void> {
    await check?.();

    if (!(await isThere(worktree.path))) {
        return;
    }

    const knownKey =
        worktree.gitDir !== undefined
            ? await real(worktree.gitDir)
            : await gitDirOf(worktree.source);

    if (knownKey !== undefined) {
        await withRepoLock(knownKey, async () => {
            await check?.();

            if (!(await isThere(worktree.path))) {
                return;
            }

            const source = await liveSource(worktree);
            const root = source === undefined ? undefined : await repositoryOf(source);

            if (root === undefined) {
                throw new HttpError(409, `${worktree.source} is not in a git repository anymore.`);
            }

            if (beforeRemove !== undefined) {
                await beforeRemove();
            }

            await check?.();
            await removeWorktreeLocked(root, worktree, force);
        });

        return;
    }

    const root = await repositoryOf(worktree.source);

    if (root === undefined) {
        throw new HttpError(409, `${worktree.source} is not in a git repository anymore.`);
    }

    await check?.();

    const lockKey = (await gitCommonDirOf(root)) ?? (await real(root));

    await withRepoLock(lockKey, async () => {
        await check?.();

        if (!(await isThere(worktree.path))) {
            return;
        }

        if (beforeRemove !== undefined) {
            await beforeRemove();
            await check?.();
        }

        await removeWorktreeLocked(root, worktree, force);
    });
}

async function withWorktreeLock(
    worktree: Worktree,
    fallbackPath: string | undefined,
    runLocked: (rootOverride?: string) => Promise<void>,
): Promise<void> {
    const knownKey =
        worktree.gitDir !== undefined
            ? await real(worktree.gitDir)
            : ((await gitDirOf(worktree.source)) ??
              (fallbackPath === undefined ? undefined : await gitDirOf(fallbackPath)));

    if (knownKey !== undefined) {
        await withRepoLock(knownKey, () => runLocked());

        return;
    }

    const source = await liveSource(
        fallbackPath === undefined ? worktree : { ...worktree, path: fallbackPath },
    );
    const root = source === undefined ? undefined : await repositoryOf(source);

    if (root === undefined) {
        throw new HttpError(409, `${worktree.source} is not in a git repository anymore.`);
    }

    const lockKey = (await gitCommonDirOf(root)) ?? (await real(root));

    await withRepoLock(lockKey, () => runLocked(root));
}

/** Move a worktree's folder. Git moves none that has submodules: that one is renamed, then git learns the new place. */
async function moveWorktreeLocked(root: string, from: string, to: string): Promise<void> {
    try {
        await git(root, ["worktree", "move", from, to]);
    } catch (error) {
        if (
            !(error instanceof GitError && /submodules/.test(error.message)) ||
            (await isThere(to))
        ) {
            throw error;
        }

        await rename(from, to);
        await git(root, ["worktree", "repair", to]);
    }
}

/** Delete `folder`, also where a folder in it allows no writes. A link goes; what it points to stays. */
async function removeLeftFolder(folder: string): Promise<void> {
    const open = async (dir: string): Promise<void> => {
        await chmod(dir, 0o700);

        for (const entry of await readdir(dir, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                await open(join(dir, entry.name));
            }
        }
    };

    if ((await folders.read(folder, "lstat", folder))?.kind === "folder") {
        await open(folder);
        await rm(folder, { recursive: true, force: true });
    }
}

/**
 * Remove an isolated worktree with all that is in it: the folder first. Git forgets a worktree even when it could not
 * delete each file, and then nothing could check what is left.
 */
async function removeIsolatedLocked(root: string, isolatedPath: string): Promise<void> {
    await removeLeftFolder(isolatedPath);
    await git(root, ["worktree", "remove", "--force", isolatedPath]);
}

/** Go on with a removal that failed or was cut off in the middle, after the same checks and a new save. */
export async function continueIsolatedRemoval(
    worktree: Worktree,
    isolatedPath: string,
    options: { verifyIsolated: () => Promise<void>; checkBeforeRemove: () => void | Promise<void> },
): Promise<void> {
    await withWorktreeLock(worktree, isolatedPath, async (rootOverride) => {
        const source = rootOverride ?? (await liveSource(worktree));
        const root = source === undefined ? undefined : await repositoryOf(source);

        if (root === undefined) {
            throw new HttpError(409, `${worktree.source} is not in a git repository anymore.`);
        }

        await folders.read(
            isolatedPath,
            "relinkWorktree",
            isolatedPath,
            worktree.gitDir ?? (await gitDirOf(worktree.source)),
        );
        await options.verifyIsolated();
        await options.checkBeforeRemove();
        await removeIsolatedLocked(root, isolatedPath);
    });
}

/**
 * Isolate a verified worktree to a private unused sibling inside the same managed root, run the final checks and the
 * save on the isolated folder, and remove it with all that is left in it. On any check failure, cancellation, or error
 * before removal, reversibly moves the exact directory and Git registration back to `originalPath` (never overwriting
 * a reoccupied original path). Once the removal began, files may be gone: the folder then stays where it is, for
 * `continueIsolatedRemoval`.
 */
export async function isolateAndRemoveWorktree(
    worktree: Worktree,
    options: {
        prepare: () => Promise<{ originalPath: string; isolatedPath: string }>;
        checkBeforeMove: (originalPath: string, isolatedPath: string) => void | Promise<void>;
        verifyIsolated: (isolatedPath: string) => Promise<void>;
        checkBeforeRemove: (isolatedPath: string) => void | Promise<void>;
        canRestore: (originalPath: string, isolatedPath: string) => Promise<boolean>;
        onRestored?: (originalPath: string) => void;
    },
): Promise<void> {
    await withWorktreeLock(worktree, undefined, async (rootOverride) => {
        const root =
            rootOverride ??
            (await (async () => {
                const source = await liveSource(worktree);

                return source === undefined ? undefined : await repositoryOf(source);
            })());

        if (root === undefined) {
            throw new HttpError(409, `${worktree.source} is not in a git repository anymore.`);
        }

        const { originalPath, isolatedPath } = await options.prepare();

        await options.checkBeforeMove(originalPath, isolatedPath);

        let began = false;

        const restore = async (): Promise<void> => {
            if (began || !(await options.canRestore(originalPath, isolatedPath))) {
                return;
            }

            try {
                await moveWorktreeLocked(root, isolatedPath, originalPath);
                options.onRestored?.(originalPath);
            } catch {
                // If `git worktree move` was cut off right after `rename` before updating `gitdir`,
                // restore only when `gitdir` still points at `originalPath/.git` and `canRestore` still holds.
                const stillThere = await pointsAt(isolatedPath, originalPath);

                if (stillThere && (await options.canRestore(originalPath, isolatedPath))) {
                    await rename(isolatedPath, originalPath);
                    options.onRestored?.(originalPath);
                }
            }
        };

        try {
            await moveWorktreeLocked(root, originalPath, isolatedPath);
            await options.verifyIsolated(isolatedPath);
            await options.checkBeforeRemove(isolatedPath);
            began = true;
            await removeIsolatedLocked(root, isolatedPath);
        } catch (error) {
            await restore().catch(() => {});

            throw error;
        }
    });
}

/**
 * Crash-recovery helper: move a verified isolated worktree folder back to `originalPath` via `git worktree move`
 * (or exact same-volume rename only if `git worktree move` crashed after rename before updating `<wtAdmin>/gitdir`).
 * Never forces, prunes, repairs, or overwrites an existing `originalPath`.
 */
export async function restoreIsolatedWorktree(
    worktree: Worktree,
    isolatedPath: string,
    originalPath: string,
    check: () => void | Promise<void>,
): Promise<void> {
    await check();

    await withWorktreeLock(worktree, isolatedPath, async (rootOverride) => {
        await check();

        if (await pointsAt(isolatedPath, originalPath)) {
            await check();
            await rename(isolatedPath, originalPath);

            return;
        }

        const root =
            rootOverride ??
            (await (async () => {
                const source = await liveSource({ ...worktree, path: isolatedPath });

                return source === undefined ? undefined : await repositoryOf(source);
            })());

        if (root === undefined) {
            throw new HttpError(409, `${worktree.source} is not in a git repository anymore.`);
        }

        await check();
        await moveWorktreeLocked(root, isolatedPath, originalPath);
    });
}

/**
 * Undo a worktree that a session never got: its folder and its branch. What it starts with (uncommitted changes, new
 * files) goes too, but no commit made there since: both stay when there is one, or when git cannot tell, and it throws
 * why. `check` throws when they must stay for another reason, such as a session that works there.
 */
export async function discardWorktree(
    worktree: Worktree,
    check?: () => void | Promise<void>,
): Promise<void> {
    await check?.();

    const key =
        worktree.gitDir !== undefined
            ? await real(worktree.gitDir)
            : ((await gitDirOf(worktree.source)) ??
              (await gitCommonDirOf(worktree.source)) ??
              (await real(worktree.source)));

    await withRepoLock(key, async () => {
        const root = await repositoryOf(worktree.source);

        if (root === undefined) {
            throw new HttpError(409, `${worktree.source} is not in a git repository anymore.`);
        }

        const { tip, work } = await newWork(root, worktree);

        if (work !== undefined) {
            throw new HttpError(409, `They stay, as ${work}.`);
        }

        await check?.();

        if (await isThere(worktree.path)) {
            await removeWorktreeLocked(root, worktree, true);
        }

        if (tip !== undefined) {
            await deleteBranchAt(root, worktree.branch, tip);
        }
    });
}

/**
 * The tip of a worktree's branch, and what shows that someone committed there since it was made, if anything does. Its
 * own HEAD counts too: a commit made on a detached HEAD is on no branch, and would be lost with the folder.
 */
async function newWork(
    root: string,
    { path, branch, base }: Worktree,
): Promise<{ tip?: string; work?: string }> {
    const tip = await branchTipIn(root, branch);

    if (tip !== undefined && tip !== base) {
        return { tip, work: `the branch ${branch} has commits` };
    }

    if (await isThere(path)) {
        const [ref, head] = await Promise.all([
            git(path, ["symbolic-ref", "-q", "HEAD"], { allowExit: [1] }).catch(() => undefined),
            git(path, ["rev-parse", "--verify", "HEAD"]).catch(() => undefined),
        ]);

        if (ref?.trim() !== `refs/heads/${branch}` || head?.trim() !== base) {
            return { tip, work: "the folder is not on its branch at the commit it was made from" };
        }
    }

    return { tip };
}

/** Delete a branch only while it is at `tip`, which git checks as it deletes it, and in no worktree. */
async function deleteBranchAt(root: string, branch: string, tip: string): Promise<void> {
    const ref = `refs/heads/${branch}`;
    const used = (await git(root, ["for-each-ref", "--format=%(worktreepath)", ref])).trim();

    if (used !== "") {
        throw new HttpError(409, `The branch ${branch} is checked out in ${used}.`);
    }

    await git(root, ["update-ref", "-d", ref, tip]);
}

/** Delete git's settings for a branch that is gone. */
async function forgetBranch(root: string, branch: string): Promise<void> {
    await git(root, ["config", "--local", "--remove-section", `branch.${branch}`]).catch(() => {});
}

type ReleasedBranch = Pick<Worktree, "branch" | "source" | "gitDir" | "repoId">;

const OTHER_REPOSITORY =
    "The folder that it was made from is in another Git repository now, so Pi Pocket deletes nothing.";

/** Tells a repository's git folder from another one at the same place, also after a restart. */
export const repositoryId = (gitDir: string) => folders.read(gitDir, "repositoryId", gitDir);

function sameRepository(a: string, b: string): boolean {
    const [inoA, bornA] = a.split(":");
    const [inoB, bornB] = b.split(":");

    return inoA === inoB && (bornA === bornB || bornA === "0" || bornB === "0");
}

/**
 * The repository that a worktree was made from, while its record and its source folder still lead to that one; throws when
 * not. `found`: where the worktree itself is registered, for a record that does not say.
 */
export async function requireRepository(
    { source, gitDir, repoId }: Pick<Worktree, "source" | "gitDir" | "repoId">,
    found = gitDir,
): Promise<{ gitDir: string; repoId: string }> {
    const at = await gitCommonDirOf(source);

    if (
        found === undefined ||
        !(await exists(found)) ||
        (await real(found)) !== (gitDir ?? found) ||
        (at !== undefined && at !== found)
    ) {
        throw new HttpError(409, OTHER_REPOSITORY);
    }

    const id = await repositoryId(found);

    if (repoId !== undefined && !sameRepository(repoId, id)) {
        throw new HttpError(409, OTHER_REPOSITORY);
    }

    return { gitDir: found, repoId: repoId ?? id };
}

/**
 * The repository of a branch that a version before 0.37.0 kept, whose record names only `source`. Undefined when that is
 * not certain: a link can lead somewhere else by now, and only the branch's own log tells that it was made there.
 */
export async function provenRepository({
    branch,
    source,
    at,
}: {
    branch: string;
    source: string;
    at: number;
}): Promise<{ gitDir: string; repoId: string } | undefined> {
    const gitDir =
        (await real(source)) === resolve(source) ? await gitCommonDirOf(source) : undefined;

    if (gitDir === undefined || !branch.startsWith("pocket/")) {
        return undefined;
    }

    const log = await git(source, [
        "log",
        "--walk-reflogs",
        "--date=unix",
        "--format=%gd %gs",
        `refs/heads/${branch}`,
        "--",
    ]).catch(() => "");
    const [, made] = /@\{(\d+)\} branch: Created from [^\n]*$/.exec(log.trimEnd()) ?? [];

    return made !== undefined && Number(made) * 1000 <= at
        ? { gitDir, repoId: await repositoryId(gitDir) }
        : undefined;
}

/** The main checkout of a released worktree's repository. */
async function releasedRoot(released: ReleasedBranch): Promise<string> {
    const { branch, source, gitDir } = released;

    if (!branch.startsWith("pocket/") || workspaceScheme(source) !== undefined) {
        throw new HttpError(409, `Pi Pocket did not make the branch ${branch}.`);
    }

    if (gitDir === undefined || released.repoId === undefined) {
        throw new HttpError(
            409,
            `Pi Pocket cannot be sure that it made this branch in this repository, so it does not delete it. To delete it yourself: git branch -D ${branch}`,
        );
    }

    await requireRepository(released);
    const live = await liveSource({ path: "", branch, source, gitDir });
    const root = live === undefined ? undefined : await repositoryOf(live);

    if (root === undefined) {
        throw new HttpError(409, `${source} is not in a git repository anymore.`);
    }

    return root;
}

/** The refs of what was saved for a branch (`saveWorktree`), each with its commit. */
async function savedRefs(
    root: string,
    branch: string,
    recorded: readonly string[] = [],
): Promise<[ref: string, commit: string][]> {
    const name = branch.replace(/^pocket\//, "");
    const list = await git(root, [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        `refs/pocket/saved/${name}-??????????`,
        ...recorded.filter((ref) => ref.startsWith("refs/pocket/saved/")),
    ]);

    return list
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.split(" ") as [string, string]);
}

const isAncestor = async (root: string, commit: string, of: string) =>
    (await git(root, ["merge-base", commit, of], { allowExit: [1] })).trim() === commit;

/** All of the changes, each only while its ref has the value that was read, or none. */
const updateRefs = (root: string, changes: string[]) =>
    git(root, ["update-ref", "--no-deref", "--stdin"], { input: `${changes.join("\n")}\n` });

/**
 * Take away Git's own record of a worktree whose removal stopped after its folder went: it would hold the branch for good.
 * Only that of this branch, at the private place that a removal gives it.
 */
async function forgetRemovedFolder(root: string, branch: string): Promise<void> {
    const path = (
        await git(root, ["for-each-ref", "--format=%(worktreepath)", `refs/heads/${branch}`])
    ).trim();
    const name = branch.replace(/^pocket\//, "");
    const isOurs = /^\.releasing-(.+)-[0-9a-f]{12}$/.exec(basename(path))?.[1] === name;

    if (isOurs && !(await isThere(path)) && (await isThere(dirname(path)))) {
        await git(root, ["worktree", "remove", "--force", path]);
    }
}

/**
 * After the folder of a released worktree went: delete its branch, but only when a local branch that Pi Pocket did not
 * make has all of its commits, and nothing was saved for it. Else it stays, for a person to delete. Work in one saved ref
 * goes on top of it; no saved ref goes. Gives where the work is when that is not only the branch.
 */
export async function settleReleasedBranch(
    released: ReleasedBranch,
    saved: readonly string[],
    check?: () => void | Promise<void>,
): Promise<{ work: "gone" | "kept"; beside: string[] }> {
    const { branch } = released;
    const root = await releasedRoot(released);
    const { gitDir } = await requireRepository(released);

    return withRepoLock(gitDir, async () => {
        const own = `refs/heads/${branch}`;

        const change = async (changes: string[]) => {
            await requireRepository(released);
            await check?.();
            await updateRefs(root, changes);
        };

        await check?.();
        await forgetRemovedFolder(root, branch);

        const tip = await branchTipIn(root, branch);
        const refs = await savedRefs(root, branch, saved);

        if (tip === undefined) {
            // The worker renamed or deleted it: the saved work gets it again, for the list and its Delete.
            if (refs.length === 1) {
                await change([`create ${own} ${refs[0]![1]}`]);

                return { work: "kept", beside: [] };
            }

            const beside = refs.map(([ref]) => ref);

            return { work: beside.length === 0 ? "gone" : "kept", beside };
        }

        if ((await git(root, ["for-each-ref", "--format=%(worktreepath)", own])).trim() !== "") {
            throw new HttpError(409, `The branch ${branch} is checked out.`);
        }

        if (refs.length > 0 || saved.length > 0) {
            const beside: [ref: string, commit: string][] = [];

            for (const each of refs) {
                if (!(await isAncestor(root, each[1], tip))) {
                    beside.push(each);
                }
            }

            const [first] = beside;

            if (beside.length === 1 && (await isAncestor(root, tip, first![1]))) {
                await change([`update ${own} ${first![1]} ${tip}`]);
                beside.pop();
            }

            return { work: "kept", beside: beside.map(([ref]) => ref) };
        }

        // A symbolic ref is only another name of a branch, maybe of one that Pi Pocket made.
        const holder = (
            await git(root, [
                "for-each-ref",
                "--format=%(refname) %(objectname) %(symref)",
                `--contains=${tip}`,
                "refs/heads",
            ])
        )
            .split("\n")
            .map((line) => line.split(" "))
            .find(
                ([ref = "", , symref = ""]) =>
                    ref !== "" && symref === "" && !ref.startsWith("refs/heads/pocket/"),
            );

        if (holder === undefined) {
            return { work: "kept", beside: [] };
        }

        await change([`verify ${holder[0]!} ${holder[1]!}`, `delete ${own} ${tip}`]);
        await forgetBranch(root, branch);

        return { work: "gone", beside: [] };
    });
}

/** Delete the branch of a released worktree, and what was saved for it, for a person who saw the branch at `commit`. */
export async function deleteReleasedBranch(
    released: ReleasedBranch & { saved?: readonly string[] },
    commit: string,
): Promise<void> {
    const { branch } = released;
    const root = await releasedRoot(released);
    const { gitDir } = await requireRepository(released);

    await withRepoLock(gitDir, async () => {
        await forgetRemovedFolder(root, branch);

        const own = `refs/heads/${branch}`;
        const tip = await branchTipIn(root, branch);

        if (tip !== undefined && !tip.startsWith(commit)) {
            throw new HttpError(409, `The branch ${branch} changed. Look at it again.`);
        }

        if ((await git(root, ["for-each-ref", "--format=%(worktreepath)", own])).trim() !== "") {
            throw new HttpError(409, `The branch ${branch} is checked out.`);
        }

        const changes = [
            ...(tip === undefined ? [] : [`delete ${own} ${tip}`]),
            ...(await savedRefs(root, branch, released.saved)).map(
                ([ref, at]) => `delete ${ref} ${at}`,
            ),
        ];

        if (changes.length > 0) {
            await requireRepository(released);
            await updateRefs(root, changes);
            await forgetBranch(root, branch);
        }
    });
}

/** What one try of `worktree add` made: the folder, by its identity on disk, and whether git made the branch. */
type AddAttempt = { folder?: string; branch: boolean };

/** Tells a folder from another put at the same path. */
const folderId = (path: string) => folders.read(path, "folderId", path);

/**
 * A worktree start that failed for `cause` and left something in place: `left` says what, where, and why. That names
 * the owner's folders, so only the owner reads it (`forOthers`).
 */
export class LeftoverError extends HttpError {
    constructor(cause: unknown, left: string) {
        super(500, `${describe(cause)} ${left}`);
        this.cause = cause;
    }

    forOthers(): HttpError {
        const error = new HttpError(
            500,
            "The start failed, and its clean-up is not complete. The owner can see the details.",
        );

        error.cause = this.cause;

        return error;
    }
}

/** The clean-up after `error` did not remove the worktree, or not all of it. */
export const halfUndone = (worktree: Worktree, error: unknown, cleanup: unknown) =>
    new LeftoverError(
        error,
        process.platform === "win32" &&
            /^(?:EBUSY|EPERM|ENOTEMPTY)$/.test(String((cleanup as NodeJS.ErrnoException).code))
            ? `The new worktree ${worktree.path} and its branch ${worktree.branch} are still there, as another program uses the folder. No commit is lost. Pi Pocket looks at them again at its next start. (${describe(cleanup)})`
            : `The worktree ${worktree.path} and its branch ${worktree.branch} were not cleaned up: ${describe(cleanup)}`,
    );

const stays = (error: unknown, left: string[]) =>
    new LeftoverError(error, `Left in place, as it may be someone else's: ${left.join(", ")}.`);

/**
 * Undo a `worktree add` that failed, under the repository's lock: git cleans up after itself, but not always. Stopped
 * at its limit, it leaves a child that writes files for a moment more, and its own removal of the folder can miss one.
 * Only what `made` says this try made goes; the rest is returned.
 */
async function undoAdd(
    root: string,
    worktree: Worktree,
    head: string,
    made: AddAttempt,
): Promise<string[]> {
    const { path, branch } = worktree;
    const left: string[] = [];

    const ours = async () => {
        const now = await folderId(path);

        return now === undefined || now === made.folder;
    };

    // Someone can have committed in a folder that git had finished, or nearly. The ceiling keeps git from a repository
    // around the folder.
    const tip = await branchTipIn(root, branch);
    const at = await git(path, ["rev-parse", "--verify", "--quiet", "HEAD"], {
        env: { GIT_CEILING_DIRECTORIES: dirname(path) },
    }).then(
        (out) => out.trim(),
        async (error: unknown) => {
            // A checkout that did not complete took no commit. Any other failure of a folder with a `.git` says nothing
            // of what is in it.
            if (
                (await folderId(join(path, ".git"))) !== undefined &&
                !(await folders.read(path, "unfinished", path, worktree.gitDir))
            ) {
                throw new HttpError(
                    409,
                    `They stay, as git cannot tell if there are commits: ${describe(error)}`,
                );
            }

            return "";
        },
    );

    if (
        made.branch &&
        ((tip !== undefined && tip !== head) || !/^0*$|^$/.test(at.replace(head, "")))
    ) {
        return [...((await folderId(path)) === undefined ? [] : [path]), `branch ${branch}`];
    }

    if (made.branch && (await ours())) {
        // Also without the folder: its entry in `.git/worktrees` alone would hold the branch.
        await git(root, ["worktree", "remove", "--force", "--force", path]).catch(() => {});
    }

    if (!(await ours())) {
        left.push(path);
    } else if (made.branch) {
        await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } else if (!(await removeEmpty(path))) {
        // Git wrote nothing there: someone else did.
        left.push(path);
    }

    if (made.branch && tip !== undefined) {
        await deleteBranchAt(root, branch, tip);
    } else if (tip !== undefined) {
        left.push(`branch ${branch}`);
    }

    return left;
}

/** Remove a folder only when nothing is in it. True when it is gone. */
async function removeEmpty(path: string): Promise<boolean> {
    try {
        await rmdir(path);
    } catch {
        // Not empty, or not there.
    }

    return (await folderId(path)) === undefined;
}

async function branchTipIn(root: string, branch: string): Promise<string | undefined> {
    const out = await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
        allowExit: [1],
    });

    return out.trim() === "" ? undefined : out.trim();
}

/** Whether anything of a worktree is left: its folder, or its branch. When unsure, it says yes. */
export async function worktreeLeftovers(worktree: Worktree): Promise<boolean> {
    if (await isThere(worktree.path)) {
        return true;
    }

    const root = await repositoryOf(worktree.source);

    if (root === undefined) {
        return true;
    }

    return (await branchTipIn(root, worktree.branch).catch(() => "unknown")) !== undefined;
}

/**
 * Undo a worktree that a stop left half made, only when nothing of it can be anyone's work: its branch is gone or
 * still at `worktree.base`, and its folder is gone or clean. Returns why it stays, or undefined when nothing is left.
 */
export async function discardHalfMade(
    worktree: Worktree,
    check: () => void,
): Promise<string | undefined> {
    check();
    const root = await repositoryOf(worktree.source);

    if (root === undefined || worktree.base === undefined) {
        return `${worktree.source} is not in a git repository anymore`;
    }

    const key = (await gitCommonDirOf(root)) ?? (await real(root));

    return withRepoLock(key, async () => {
        check();
        // A stop between the folder and git leaves it empty.
        const onBranch = (await isThere(worktree.path)) && !(await removeEmpty(worktree.path));
        const { tip, work } = await newWork(root, worktree);

        if (work !== undefined) {
            return work;
        }

        if (onBranch) {
            const status = await git(worktree.path, ["status", "--porcelain"]).catch(
                () => undefined,
            );

            if (status === undefined || status.trim() !== "") {
                return "its folder has changes";
            }

            check();
            await removeWorktreeLocked(root, worktree, false);
        }

        if (tip !== undefined && !onBranch) {
            // Only a worktree on it shows that this creation made the branch.
            return `its branch ${worktree.branch} has no worktree, and may be someone else's`;
        }

        if (tip !== undefined) {
            await deleteBranchAt(root, worktree.branch, tip);
        }

        return undefined;
    });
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
        !(await isThere(worktree.path))
    ) {
        return undefined;
    }

    const tip =
        (await folders.read(worktree.path, "worktreeHead", worktree.path, worktree.gitDir)) ??
        (await git(worktree.path, ["rev-parse", "HEAD"], { timeoutMs: 5_000 })
            .then((out) => out.trim())
            .catch(() => undefined));

    if (tip === undefined || tip === "" || tip === worktree.base) {
        return undefined;
    }

    const sourceHead =
        (await folders.read(worktree.source, "repoHead", worktree.source, worktree.gitDir)) ??
        (await git(worktree.source, ["rev-parse", "HEAD"], { timeoutMs: 5_000 })
            .then((out) => out.trim())
            .catch(() => ""));

    // When source HEAD has not moved from `worktree.base` and `tip` is a direct loose descendant, a 3-way merge is
    // provably a clean fast-forward with zero conflicts, avoiding a `git merge-tree` subprocess.
    const fastForwardClean =
        sourceHead !== "" &&
        sourceHead === worktree.base &&
        (await folders.read(worktree.gitDir, "isFastForward", worktree.gitDir, worktree.base, tip));

    const [diff, mergeNote] = await Promise.all([
        git(worktree.path, ["diff", "--name-only", "-z", `${worktree.base}..${tip}`], {
            timeoutMs: 10_000,
        }).catch(() => ""),
        fastForwardClean
            ? Promise.resolve("Clean merge.")
            : sourceHead !== "" && sourceHead !== tip
              ? git(
                    worktree.path,
                    ["merge-tree", "--write-tree", "--name-only", "--no-messages", sourceHead, tip],
                    { allowExit: [1], timeoutMs: 10_000 },
                )
                    .then((out) => {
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

                        return conflicts.length === 0
                            ? "Clean merge."
                            : `Merge conflict on: ${conflicts.slice(0, 10).join(", ")}${conflicts.length > 10 ? ` (+${conflicts.length - 10} more)` : ""}.`;
                    })
                    .catch(() => undefined)
              : Promise.resolve(undefined),
    ]);
    const files = diff.split("\0").filter((file) => file !== "");

    return { files, ...(mergeNote === undefined ? {} : { mergeNote }) };
}
