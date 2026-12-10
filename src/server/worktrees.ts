/**
 * A session can work in a git worktree of its own: a checkout of the same repository, on a branch of its own, in
 * Pi Pocket's data folder. Its changes stay apart from the folder it came from and from other sessions, and a fork in
 * a worktree tries another approach without touching the first. A worktree starts with the folder's files as they
 * are: the last commit, uncommitted changes, and new files. Ignored files, such as node_modules, are not copied.
 */
import { randomUUID } from "node:crypto";
import {
    chmodSync,
    constants,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    statSync,
} from "node:fs";
import { copyFile, lstat, mkdir, readFile, symlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, HttpError } from "./errors.ts";
import { git as runGit, GitError, type GitOptions } from "./git.ts";
import type { ManagedStorage } from "./managed-storage.ts";
import { workspaceScheme } from "./paths.ts";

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
};

/** How many bytes of new files a new worktree gets, all together; any file that would go past it is left out. */
const MAX_COPIED_BYTES = 50 * 1024 * 1024;
/** Maximum size of a repo-root `.worktreeinclude` manifest. */
const MAX_INCLUDE_BYTES = 64 * 1024;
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

async function withRepoRead<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const gate = gateOf(key);

    if (!gate.writer && gate.waiters.length === 0 && gate.readers < MAX_CONCURRENT_WORKTREE_ADDS) {
        gate.readers++;
    } else {
        await new Promise<void>((resolveWait) => {
            gate.waiters.push({ kind: "read", run: resolveWait });
        });
    }

    try {
        return await fn();
    } finally {
        gate.readers--;
        drainGate(key, gate);
    }
}

async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const gate = gateOf(key);

    if (!gate.writer && gate.readers === 0 && gate.waiters.length === 0) {
        gate.writer = true;
    } else {
        await new Promise<void>((resolveWait) => {
            gate.waiters.push({ kind: "write", run: resolveWait });
        });
    }

    try {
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
const sourceSnapshots = new Map<string, Promise<SourceSnapshot>>();

async function readSourceSnapshot(
    root: string,
    within: string,
    gitDir: string,
    head: string,
): Promise<SourceSnapshot> {
    try {
        // Uncommitted changes to tracked files (as a commit object) and untracked file list, read once per concurrent wave.
        const [changesRaw, untrackedRaw] = await Promise.all([
            git(root, ["stash", "create"]),
            git(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
        ]);

        return {
            root,
            within,
            gitDir,
            head,
            changes: changesRaw.trim(),
            untracked: untrackedRaw.split("\0").filter((path) => path !== ""),
        };
    } catch (error) {
        throw new HttpError(500, `The worktree could not be set up: ${describe(error)}`);
    }
}

function snapshotSource(cwd: string): Promise<SourceSnapshot> {
    const existing = sourceSnapshots.get(cwd);

    if (existing !== undefined) {
        return existing;
    }

    const promise = (async () => {
        const preKey = findGitCommonDirSync(cwd);

        if (preKey !== undefined) {
            const result = await withRepoRead(preKey, async () => {
                const inspected = await inspectRepo(cwd);

                if (inspected.gitDir === preKey) {
                    return {
                        done: true as const,
                        snapshot: await readSourceSnapshot(
                            inspected.root,
                            inspected.within,
                            inspected.gitDir,
                            inspected.head,
                        ),
                    };
                }

                return { done: false as const, inspected };
            });

            if (result.done) {
                return result.snapshot;
            }

            const { root, within, gitDir, head } = result.inspected;

            return await withRepoRead(gitDir, () => readSourceSnapshot(root, within, gitDir, head));
        }

        const { root, within, gitDir, head } = await inspectRepo(cwd);

        return await withRepoRead(gitDir, () => readSourceSnapshot(root, within, gitDir, head));
    })().finally(() => {
        if (sourceSnapshots.get(cwd) === promise) {
            sourceSnapshots.delete(cwd);
        }
    });

    sourceSnapshots.set(cwd, promise);

    return promise;
}

const LOCK_RACE = /\b(?:index|packed-refs|config)\.lock\b|Unable to create .*\.lock/i;

/**
 * Concurrent `git worktree add` sibling-registration race: sibling B has created
 * `.git/worktrees/<B>/commondir` (`O_CREAT|O_TRUNC`) before writing `../..\n` when sibling A's
 * `add_worktree()` -> `get_worktrees()` reads 0 bytes with `errno == 0` in
 * `setup.c:get_common_dir_noenv()`.
 * Matches ONLY `errno == 0` (`LC_ALL=C` messages) — never real filesystem errors like EACCES/ENOENT.
 */
const WORKTREE_COMMONDIR_EMPTY_READ_RACE =
    /^fatal: failed to read (.+?)[/\\]worktrees[/\\]([^/\\\r\n:'"]+)[/\\]commondir: (?:Undefined error: 0|Success|No error|No error information)\r?$/m;

function parseSiblingCommondirRace(
    error: unknown,
    root: string,
    gitDir: string,
    ownName: string,
): string | undefined {
    if (!(error instanceof GitError) || error.exitCode !== 128) {
        return undefined;
    }

    const match = WORKTREE_COMMONDIR_EMPTY_READ_RACE.exec(describe(error));

    if (match === null) {
        return undefined;
    }

    const matchedGitDir = match[1]!;
    const sibling = match[2]!;

    if (sibling === "." || sibling === ".." || sibling.toLowerCase() === ownName.toLowerCase()) {
        return undefined;
    }

    if (realStrict(resolve(root, matchedGitDir)) !== gitDir) {
        return undefined;
    }

    return sibling;
}

type LooseBranchRefState =
    | { readonly kind: "missing" }
    | { readonly kind: "loose"; readonly oid: string }
    | { readonly kind: "invalid" };

type WorktreeAddRetryMode = "create-branch" | "existing-branch";

function inspectLooseBranchRefSync(gitDir: string, branch: string): LooseBranchRefState {
    const parts = branch.split("/");

    if (
        parts.length === 0 ||
        parts.some(
            (part) =>
                part === "" ||
                part === "." ||
                part === ".." ||
                part.includes("\\") ||
                /[\x00-\x1f\x7f]/.test(part),
        )
    ) {
        return { kind: "invalid" };
    }

    try {
        const looseRef = join(gitDir, "refs", "heads", ...parts);
        const stat = lstatSync(looseRef, { throwIfNoEntry: false });

        if (stat === undefined) {
            return { kind: "missing" };
        }

        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 256) {
            return { kind: "invalid" };
        }

        const realRef = realStrict(looseRef);

        if (realRef === undefined || !withinDir(gitDir, realRef)) {
            return { kind: "invalid" };
        }

        const oid = readFileSync(looseRef, "utf8").trim();

        return SHA_RE.test(oid) ? { kind: "loose", oid } : { kind: "invalid" };
    } catch {
        return { kind: "invalid" };
    }
}

function branchExistsInPackedRefsSync(gitDir: string, branch: string): boolean {
    try {
        const packedPath = join(gitDir, "packed-refs");
        const packedStat = lstatSync(packedPath, { throwIfNoEntry: false });

        if (packedStat === undefined) {
            return false;
        }

        if (
            packedStat.isSymbolicLink() ||
            !packedStat.isFile() ||
            packedStat.size > MAX_PACKED_REFS_BYTES
        ) {
            return true;
        }

        const targetRef = `refs/heads/${branch}`;
        const packed = readFileSync(packedPath, "utf8");

        for (const rawLine of packed.split(/\r?\n/)) {
            const line = rawLine.trim();

            if (line === "" || line.startsWith("#") || line.startsWith("^")) {
                continue;
            }

            const space = line.indexOf(" ");

            if (space <= 0) {
                continue;
            }

            if (line.slice(space + 1).trim() === targetRef) {
                return true;
            }
        }

        return false;
    } catch {
        return true;
    }
}

/**
 * Verify that a failed `git worktree add -b` left neither `worktree.path` nor
 * `.git/worktrees/<ownName>`. Because Git spawns `git branch <branch> <baseCommit>` before
 * `add_worktree()` calls `get_worktrees()`, a sibling `commondir` empty-read race leaves
 * `refs/heads/<branch>` pointing at `baseCommit`. Allows reusing that branch ONLY when
 * `allowCreatedBranch` is true, the branch did not exist before this attempt, and it resolves as
 * a confined loose ref pointing to `baseCommit`; fails closed on any partial worktree or
 * unexpected ref state.
 */
function classifyWorktreeAddRetryState(
    gitDir: string,
    worktree: Worktree,
    ownName: string,
    baseCommit: string,
    branchExistedBeforeAdd: boolean,
    allowCreatedBranch: boolean,
): WorktreeAddRetryMode | undefined {
    try {
        if (
            lstatSync(worktree.path, { throwIfNoEntry: false }) !== undefined ||
            lstatSync(join(gitDir, "worktrees", ownName), { throwIfNoEntry: false }) !== undefined
        ) {
            return undefined;
        }

        const branchState = inspectLooseBranchRefSync(gitDir, worktree.branch);

        if (branchState.kind === "missing") {
            return "create-branch";
        }

        if (
            allowCreatedBranch &&
            !branchExistedBeforeAdd &&
            branchState.kind === "loose" &&
            branchState.oid.toLowerCase() === baseCommit.toLowerCase()
        ) {
            return "existing-branch";
        }

        return undefined;
    } catch {
        return undefined;
    }
}

function isSiblingCommondirRaceSettled(gitDir: string, sibling: string): boolean {
    try {
        const worktreesDir = join(gitDir, "worktrees");
        const worktreesStat = lstatSync(worktreesDir, { throwIfNoEntry: false });

        if (worktreesStat === undefined) {
            return true;
        }

        if (worktreesStat.isSymbolicLink() || !worktreesStat.isDirectory()) {
            return false;
        }

        const realWorktrees = realStrict(worktreesDir);

        if (realWorktrees === undefined || !withinDir(gitDir, realWorktrees)) {
            return false;
        }

        const siblingDir = join(worktreesDir, sibling);
        const siblingStat = lstatSync(siblingDir, { throwIfNoEntry: false });

        if (siblingStat === undefined) {
            return true;
        }

        if (siblingStat.isSymbolicLink() || !siblingStat.isDirectory()) {
            return false;
        }

        const commondirPath = join(siblingDir, "commondir");
        const commondirStat = lstatSync(commondirPath, { throwIfNoEntry: false });

        if (
            commondirStat === undefined ||
            commondirStat.isSymbolicLink() ||
            !commondirStat.isFile() ||
            commondirStat.size === 0 ||
            commondirStat.size > MAX_GIT_HEAD_BYTES
        ) {
            return false;
        }

        return readFileSync(commondirPath, "utf8").trim() !== "";
    } catch {
        return false;
    }
}

/** Find the common `.git` folder of `dir` without spawning git, so initial reads can join the repo gate. */
function findGitCommonDirSync(dir: string): string | undefined {
    if (
        process.env.GIT_DIR !== undefined ||
        process.env.GIT_COMMON_DIR !== undefined ||
        process.env.GIT_WORK_TREE !== undefined
    ) {
        return undefined;
    }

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

/** The common `.git` folder of the repository `cwd` is in, or undefined when it is in none. */
async function gitCommonDirOf(cwd: string): Promise<string | undefined> {
    return git(cwd, ["rev-parse", "--git-common-dir"]).then(
        (dir) => (dir.trim() === "" ? undefined : real(resolve(cwd, dir.trim()))),
        () => undefined,
    );
}

/** Resolve a git HEAD file directly without spawning git (returns undefined if packed/unreadable). */
function resolveHeadFileSync(headPath: string, gitCommonDir: string): string | undefined {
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
function readWorktreeHeadSync(worktreePath: string, gitCommonDir: string): string | undefined {
    try {
        const dotGit = readFileSync(join(worktreePath, ".git"), "utf8").trim();
        const match = /^gitdir:\s*(.+)$/.exec(dotGit);

        if (match === null) {
            return undefined;
        }

        const worktreeGitDir = resolve(worktreePath, match[1]!.trim());

        return resolveHeadFileSync(join(worktreeGitDir, "HEAD"), gitCommonDir);
    } catch {
        return undefined;
    }
}

/**
 * Return true when `base` is provably an ancestor of `tip` by walking up to 8 loose commit objects in `gitCommonDir`.
 * Returns false on packed/unreadable objects, merge commits, or deeper histories so callers fall back to `git merge-tree`.
 */
function isFastForwardSync(gitCommonDir: string, base: string, tip: string): boolean {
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
function readRepoHeadSync(dir: string, gitCommonDir: string): string | undefined {
    try {
        let current = dir;

        for (let depth = 0; depth < 32; depth++) {
            const dotGit = join(current, ".git");

            if (existsSync(dotGit)) {
                const stats = statSync(dotGit);

                if (stats.isDirectory()) {
                    return resolveHeadFileSync(join(dotGit, "HEAD"), gitCommonDir);
                }

                if (stats.isFile()) {
                    return readWorktreeHeadSync(current, gitCommonDir);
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
    gitOpts: GitOptions = {},
): Promise<{ root: string; within: string; gitDir: string; head: string }> {
    try {
        const out = await git(
            cwd,
            [
                "rev-parse",
                "--show-toplevel",
                "--show-prefix",
                "--git-common-dir",
                "--verify",
                "HEAD",
            ],
            gitOpts,
        );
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

    const root = await git(cwd, ["rev-parse", "--show-toplevel"], gitOpts).then(
        (found) => found.trim(),
        () => undefined,
    );

    if (root === undefined) {
        throw new HttpError(
            400,
            `${cwd} is not in a git repository, so it cannot have a worktree.`,
        );
    }

    throw new HttpError(400, "The repository has no commits yet: commit once, then try again.");
}

const MAX_GIT_HEAD_BYTES = 4 * 1024;
const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_PACKED_REFS_BYTES = 8 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40,64}$/i;
const SAFE_WORKTREE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const SAFE_WORKTREE_BRANCH_RE = /^pocket\/[a-z0-9][a-z0-9-]{0,79}$/;

export type EligibleGitRepoRootResult =
    | {
          readonly eligible: true;
          readonly root: string;
          readonly gitDir: string;
          readonly hasHeadCommit: boolean;
      }
    | {
          readonly eligible: false;
          readonly reason: string;
      };

function resolveHeadCommitPureFsSync(dotGit: string): boolean {
    try {
        const headPath = join(dotGit, "HEAD");
        const headStat = lstatSync(headPath);

        if (headStat.isSymbolicLink() || !headStat.isFile() || headStat.size > MAX_GIT_HEAD_BYTES) {
            return false;
        }

        const head = readFileSync(headPath, "utf8").trim();

        if (SHA_RE.test(head)) {
            return true;
        }

        if (!head.startsWith("ref:")) {
            return false;
        }

        const ref = head.slice(4).trim();

        if (
            !ref.startsWith("refs/") ||
            ref.includes("..") ||
            ref.includes("\\") ||
            /[\x00-\x1f\x7f]/.test(ref)
        ) {
            return false;
        }

        const parts = ref.split("/");

        if (parts.some((part) => part === "" || part === "." || part === "..")) {
            return false;
        }

        const looseRef = join(dotGit, ...parts);

        try {
            const looseStat = lstatSync(looseRef);

            if (!looseStat.isSymbolicLink() && looseStat.isFile() && looseStat.size <= 256) {
                const realRef = realStrict(looseRef);

                if (realRef !== undefined && withinDir(dotGit, realRef)) {
                    const value = readFileSync(looseRef, "utf8").trim();

                    if (SHA_RE.test(value)) {
                        return true;
                    }
                }
            }
        } catch {
            // Fall through to packed-refs lookup.
        }

        const packedPath = join(dotGit, "packed-refs");
        const packedStat = lstatSync(packedPath, { throwIfNoEntry: false });

        if (
            packedStat === undefined ||
            packedStat.isSymbolicLink() ||
            !packedStat.isFile() ||
            packedStat.size > MAX_PACKED_REFS_BYTES
        ) {
            return false;
        }

        const packed = readFileSync(packedPath, "utf8");

        for (const rawLine of packed.split(/\r?\n/)) {
            const line = rawLine.trim();

            if (line === "" || line.startsWith("#") || line.startsWith("^")) {
                continue;
            }

            const space = line.indexOf(" ");

            if (space <= 0) {
                continue;
            }

            const oid = line.slice(0, space);
            const name = line.slice(space + 1).trim();

            if (name === ref && SHA_RE.test(oid)) {
                return true;
            }
        }

        return false;
    } catch {
        return false;
    }
}

/**
 * Pure-filesystem check verifying `canonicalDir` is an exact, non-bare, standalone local Git
 * repository root (`.git` is a real directory directly inside `canonicalDir`, never a subfolder,
 * symlink, linked worktree, or submodule). Spawns ZERO `git` subprocesses so pairing and folder
 * discovery never execute repository hooks, filters, or config commands.
 */
export function inspectEligibleLocalGitRepoRootSync(
    canonicalDir: string,
): EligibleGitRepoRootResult {
    try {
        if (workspaceScheme(canonicalDir) !== undefined || !isAbsolute(canonicalDir)) {
            return { eligible: false, reason: "Folder must be a local absolute directory." };
        }

        const dirStat = lstatSync(canonicalDir);

        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            return { eligible: false, reason: "Folder must be a real local directory." };
        }

        const realDir = realStrict(canonicalDir);

        if (realDir === undefined || realDir !== canonicalDir) {
            return { eligible: false, reason: "Folder path is not canonical." };
        }

        const dotGit = join(canonicalDir, ".git");
        const dotGitStat = lstatSync(dotGit, { throwIfNoEntry: false });

        if (dotGitStat === undefined) {
            return {
                eligible: false,
                reason: "Folder is not a git repository root (subfolders of a parent repository are not eligible).",
            };
        }

        if (dotGitStat.isSymbolicLink() || !dotGitStat.isDirectory()) {
            return {
                eligible: false,
                reason: "Repository .git must be a real directory directly inside the granted root.",
            };
        }

        const realDotGit = realStrict(dotGit);

        if (realDotGit === undefined || realDotGit !== dotGit) {
            return { eligible: false, reason: "Repository .git path is not canonical." };
        }

        const headStat = lstatSync(join(dotGit, "HEAD"), { throwIfNoEntry: false });

        if (
            headStat === undefined ||
            headStat.isSymbolicLink() ||
            !headStat.isFile() ||
            headStat.size > MAX_GIT_HEAD_BYTES
        ) {
            return { eligible: false, reason: "Repository .git/HEAD is missing or invalid." };
        }

        for (const sub of ["objects", "refs"] as const) {
            const subPath = join(dotGit, sub);
            const subStat = lstatSync(subPath, { throwIfNoEntry: false });

            if (subStat === undefined || subStat.isSymbolicLink() || !subStat.isDirectory()) {
                return { eligible: false, reason: `Repository .git/${sub} is missing or invalid.` };
            }

            const realSub = realStrict(subPath);

            if (realSub === undefined || !withinDir(dotGit, realSub)) {
                return { eligible: false, reason: `Repository .git/${sub} escapes .git.` };
            }
        }

        const configPath = join(dotGit, "config");
        const configStat = lstatSync(configPath, { throwIfNoEntry: false });

        if (configStat !== undefined) {
            if (
                configStat.isSymbolicLink() ||
                !configStat.isFile() ||
                configStat.size > MAX_GIT_CONFIG_BYTES
            ) {
                return { eligible: false, reason: "Repository .git/config is invalid." };
            }

            const configText = readFileSync(configPath, "utf8");
            let inCoreSection = false;

            for (const rawLine of configText.split(/\r?\n/)) {
                const trimmed = rawLine.trim();

                if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) {
                    continue;
                }

                if (trimmed.startsWith("[")) {
                    inCoreSection = /^\[\s*core\s*\]$/i.test(trimmed);
                    continue;
                }

                if (!inCoreSection) {
                    continue;
                }

                const clean = trimmed.replace(/\s*[#;].*$/, "").trim();
                const bareMatch = /^bare\s*=\s*(.+)$/i.exec(clean);

                if (bareMatch !== null) {
                    const value = bareMatch[1]!.trim().toLowerCase();

                    if (value === "true" || value === "yes" || value === "1" || value === "on") {
                        return {
                            eligible: false,
                            reason: "Bare git repositories are not eligible for worktree starts.",
                        };
                    }
                }

                if (/^worktree\s*=/i.test(clean)) {
                    return {
                        eligible: false,
                        reason: "Repositories with custom core.worktree are not eligible for worktree starts.",
                    };
                }
            }
        }

        return {
            eligible: true,
            root: canonicalDir,
            gitDir: dotGit,
            hasHeadCommit: resolveHeadCommitPureFsSync(dotGit),
        };
    } catch {
        return { eligible: false, reason: "Folder could not be verified as a local git root." };
    }
}

export type WorktreeDestinationSafety =
    | { readonly safe: true; readonly root: string }
    | { readonly safe: false; readonly reason: string };

export interface WorktreeDestinationSafetyEnv {
    readonly platform?: NodeJS.Platform;
    readonly getuid?: (() => number) | undefined;
}

let worktreeSafetyEnvForTest: WorktreeDestinationSafetyEnv | undefined;

/** Test-only hook to simulate platform or missing POSIX uid checks in destination safety. */
export function setWorktreeSafetyEnvForTest(env?: WorktreeDestinationSafetyEnv): void {
    worktreeSafetyEnvForTest = env;
}

/**
 * Verify that B's managed `worktrees/` destination is pinned, real, non-symlinked, owned by the
 * current user, and privately confined (`0700` on POSIX, non-group/world-writable dataDir).
 * Fails closed on Windows (where NTFS owner/ACL privacy is not verified) and on any host without
 * a verifiable POSIX user ID; `peer.worktree.v1` stays off while ordinary non-worktree peer
 * sessions remain available.
 */
export function checkWorktreeDestinationSafety(
    managedStorage: ManagedStorage,
    env?: WorktreeDestinationSafetyEnv,
): WorktreeDestinationSafety {
    const effectiveEnv = env ?? worktreeSafetyEnvForTest;
    const platform = effectiveEnv?.platform ?? process.platform;
    const getuid =
        effectiveEnv !== undefined && "getuid" in effectiveEnv
            ? effectiveEnv.getuid
            : typeof process.getuid === "function"
              ? () => process.getuid!()
              : undefined;

    if (platform === "win32") {
        return Object.freeze({
            safe: false,
            reason: "Isolated peer Git worktrees are unavailable on Windows because Pi Pocket cannot verify NTFS owner/ACL privacy for managed worktree storage. Ordinary (non-worktree) peer sessions remain available.",
        });
    }

    if (typeof getuid !== "function") {
        return Object.freeze({
            safe: false,
            reason: "Managed worktrees directory ownership cannot be verified on this platform (no POSIX user ID check available). Ordinary (non-worktree) peer sessions remain available.",
        });
    }

    let uid: number;

    try {
        uid = getuid();
    } catch {
        return Object.freeze({
            safe: false,
            reason: "Managed worktrees directory ownership could not be verified for the current user.",
        });
    }

    if (!Number.isInteger(uid) || uid < 0) {
        return Object.freeze({
            safe: false,
            reason: "Managed worktrees directory ownership could not be verified for the current user.",
        });
    }

    let root: string;

    try {
        root = managedStorage.root("worktrees");
    } catch {
        return Object.freeze({
            safe: false,
            reason: "Managed worktrees directory failed identity or confinement verification.",
        });
    }

    const expectedRoot = join(managedStorage.canonicalDataDir, "worktrees");

    if (root !== expectedRoot || workspaceScheme(root) !== undefined) {
        return Object.freeze({
            safe: false,
            reason: "Managed worktrees directory is outside the canonical data folder.",
        });
    }

    const realRoot = realStrict(root);

    if (realRoot === undefined || realRoot !== root) {
        return Object.freeze({
            safe: false,
            reason: "Managed worktrees directory is not a canonical real directory.",
        });
    }

    try {
        const dataStat = lstatSync(managedStorage.canonicalDataDir);

        if (dataStat.isSymbolicLink() || !dataStat.isDirectory()) {
            return Object.freeze({
                safe: false,
                reason: "Data directory is not a real directory.",
            });
        }

        if (dataStat.uid !== uid) {
            return Object.freeze({
                safe: false,
                reason: "Data directory is not owned by the current user.",
            });
        }

        if ((dataStat.mode & 0o022) !== 0) {
            return Object.freeze({
                safe: false,
                reason: "Data directory must not be group- or world-writable.",
            });
        }

        const rootStat = lstatSync(root);

        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
            return Object.freeze({
                safe: false,
                reason: "Managed worktrees directory must be a real directory, not a symlink.",
            });
        }

        if (rootStat.uid !== uid) {
            return Object.freeze({
                safe: false,
                reason: "Managed worktrees directory is not owned by the current user.",
            });
        }

        if ((rootStat.mode & 0o077) !== 0) {
            return Object.freeze({
                safe: false,
                reason: "Managed worktrees directory must have private (0700) permissions.",
            });
        }
    } catch {
        return Object.freeze({
            safe: false,
            reason: "Managed worktrees directory permissions could not be inspected.",
        });
    }

    return Object.freeze({ safe: true, root });
}

/** Max byte length of NUL-separated effective filter/diff driver config key names. */
const MAX_DRIVER_CONFIG_BYTES = 64 * 1024;
/** Max number of matching filter/diff driver config keys tolerated before failing closed. */
const MAX_DRIVER_CONFIG_KEYS = 512;
/** Max number of distinct filter/diff drivers neutralized via `-c` before failing closed. */
const MAX_DRIVER_COUNT = 128;
/** Max length of a single filter/diff driver subsection name. */
const MAX_DRIVER_NAME_LENGTH = 256;

/** Bounded timeout for inspecting effective Git driver configuration. */
export const DRIVER_CONFIG_TIMEOUT_MS = 10_000;
/** POSIX ERE matching only effective filter and diff driver configuration key names. */
const DRIVER_CONFIG_KEY_REGEX =
    "^(filter\\..*\\.(clean|smudge|process|required)|diff\\..*\\.(textconv|command))$";

function isSafeGitDriverName(name: string): boolean {
    return (
        name.length > 0 &&
        name.length <= MAX_DRIVER_NAME_LENGTH &&
        !name.includes("=") &&
        !/[\x00-\x1f\x7f]/.test(name)
    );
}

/**
 * Parse bounded, NUL-terminated machine-formatted key names returned by
 * `git config --includes --name-only --null --get-regexp`. Fails closed on
 * empty, truncated, oversize, or unparseable output, or driver names that cannot
 * be unambiguously overridden via `-c`. Never includes raw config text in errors.
 */
export function parseDriverConfigKeys(out: string): {
    readonly filters: readonly string[];
    readonly diffs: readonly string[];
} {
    if (
        out === "" ||
        !out.endsWith("\0") ||
        Buffer.byteLength(out, "utf8") > MAX_DRIVER_CONFIG_BYTES
    ) {
        throw new HttpError(
            500,
            "Worktree creation refused: effective Git driver configuration could not be verified.",
        );
    }

    const keys = out.slice(0, -1).split("\0");

    if (keys.length === 0 || keys.length > MAX_DRIVER_CONFIG_KEYS) {
        throw new HttpError(
            500,
            "Worktree creation refused: effective Git driver configuration exceeds safety limits.",
        );
    }

    const filters = new Set<string>();
    const diffs = new Set<string>();

    for (const key of keys) {
        if (key === "") {
            throw new HttpError(
                500,
                "Worktree creation refused: effective Git driver configuration could not be parsed.",
            );
        }

        const filterMatch = /^filter\.(.+)\.(clean|smudge|process|required)$/.exec(key);

        if (filterMatch !== null) {
            const name = filterMatch[1]!;

            if (!isSafeGitDriverName(name)) {
                throw new HttpError(
                    500,
                    "Worktree creation refused: unsupported Git filter driver configuration.",
                );
            }

            filters.add(name);
            continue;
        }

        const diffMatch = /^diff\.(.+)\.(textconv|command)$/.exec(key);

        if (diffMatch !== null) {
            const name = diffMatch[1]!;

            if (!isSafeGitDriverName(name)) {
                throw new HttpError(
                    500,
                    "Worktree creation refused: unsupported Git diff driver configuration.",
                );
            }

            diffs.add(name);
            continue;
        }

        throw new HttpError(
            500,
            "Worktree creation refused: effective Git driver configuration could not be parsed.",
        );
    }

    if (filters.size + diffs.size > MAX_DRIVER_COUNT) {
        throw new HttpError(
            500,
            "Worktree creation refused: effective Git driver configuration exceeds safety limits.",
        );
    }

    return {
        filters: [...filters],
        diffs: [...diffs],
    };
}

export interface ReadGitDriverDisableFlagsOptions {
    readonly wrapGit?: <T>(promise: Promise<T>) => Promise<T>;
    readonly onInspectError: (error: unknown) => never;
    readonly onParseError?: (error: unknown) => never;
}

/**
 * Discover every effective `filter.<name>.*` and `diff.<name>.*` driver key name in Git config
 * (names only, NUL-delimited, never reading config values) and return `-c` overrides that
 * neutralize them so hardened Git commands cannot invoke external drivers.
 * Distinguishes a genuine empty config (exit 1 with empty stdout and stderr) from any error,
 * warning, timeout, oversize, or unparseable result and fails closed.
 */
export async function readGitDriverDisableFlags(
    repoPath: string,
    options: ReadGitDriverDisableFlagsOptions,
): Promise<string[]> {
    let out: string;

    try {
        const run = git(
            repoPath,
            [
                "config",
                "--includes",
                "--name-only",
                "--null",
                "--get-regexp",
                DRIVER_CONFIG_KEY_REGEX,
            ],
            {
                hardened: true,
                maxBuffer: MAX_DRIVER_CONFIG_BYTES,
                timeoutMs: DRIVER_CONFIG_TIMEOUT_MS,
                rejectStderr: true,
            },
        );

        out = await (options.wrapGit ? options.wrapGit(run) : run);
    } catch (error) {
        // Git exits 1 with completely empty stdout and stderr when effective config parsed
        // cleanly and matched zero driver keys. Every other failure fails closed.
        if (error instanceof GitError && error.exitCode === 1 && error.quiet) {
            return [];
        }

        options.onInspectError(error);
    }

    let parsed: { readonly filters: readonly string[]; readonly diffs: readonly string[] };

    try {
        parsed = parseDriverConfigKeys(out);
    } catch (error) {
        if (options.onParseError) {
            options.onParseError(error);
        }

        throw error;
    }

    const flags: string[] = [];

    for (const name of parsed.filters) {
        flags.push(
            "-c",
            `filter.${name}.clean=`,
            "-c",
            `filter.${name}.smudge=`,
            "-c",
            `filter.${name}.process=`,
            "-c",
            `filter.${name}.required=false`,
        );
    }

    for (const name of parsed.diffs) {
        flags.push("-c", `diff.${name}.textconv=`, "-c", `diff.${name}.command=`);
    }

    return flags;
}

async function disableFilterFlags(repoPath: string): Promise<string[]> {
    return readGitDriverDisableFlags(repoPath, {
        onInspectError: () => {
            throw new HttpError(
                500,
                "Worktree creation refused: effective Git driver configuration could not be verified.",
            );
        },
    });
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

function realStrict(path: string): string | undefined {
    try {
        return realpathSync.native(path);
    } catch {
        return undefined;
    }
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

    const realRoot = realStrict(root);
    const realInto = realStrict(into);

    if (realRoot === undefined || realInto === undefined) {
        return [];
    }

    const skipped: string[] = [];
    let copied = 0;

    for (const path of untracked) {
        if (path === "") {
            continue;
        }

        const parts = path.split("/");

        if (
            parts.some((part) => part === "" || part === "." || part === "..") ||
            parts[0] === ".git"
        ) {
            continue;
        }

        let parentEscaped = false;
        let current = realRoot;

        for (let i = 0; i < parts.length - 1; i++) {
            current = join(current, parts[i]!);
            const parentStat = await lstat(current).catch(() => undefined);

            if (
                parentStat === undefined ||
                parentStat.isSymbolicLink() ||
                !parentStat.isDirectory()
            ) {
                parentEscaped = true;
                break;
            }
        }

        if (parentEscaped) {
            continue;
        }

        const from = resolve(realRoot, ...parts);

        if (!withinDir(realRoot, from)) {
            continue;
        }

        const stats = await lstat(from).catch(() => undefined);

        if (stats === undefined || stats.isSymbolicLink() || !stats.isFile()) {
            continue;
        }

        const resolvedFrom = realStrict(from);

        if (resolvedFrom === undefined || !withinDir(realRoot, resolvedFrom)) {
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

        await copyFile(resolvedFrom, dest, constants.COPYFILE_EXCL);
        copied += stats.size;
    }

    return skipped;
}

export interface CreateWorktreeOptions {
    /** Require `cwd` to be an exact standalone git repository root (never climb to a parent repo). */
    readonly requireRepoRoot?: boolean;
    /** Run git commands with repository hooks, filters, submodules, and protocols disabled. */
    readonly hardened?: boolean;
    /** Start cleanly from committed HEAD only (skip dirty stash, untracked files, and `.worktreeinclude`). */
    readonly cleanFromHead?: boolean;
    /** Set private `0700` permissions on the newly created worktree directory on POSIX. */
    readonly privateMode?: boolean;
    /** Explicit pre-allocated single-segment worktree folder name. */
    readonly name?: string;
    /** Explicit pre-allocated `pocket/...` branch name. */
    readonly branch?: string;
    /** Explicit locally present 40-hex commit SHA to check out instead of current HEAD (requires `cleanFromHead`). */
    readonly startPoint?: string;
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
    options: CreateWorktreeOptions = {},
): Promise<{ worktree: Worktree; cwd: string; skipped: string[] }> {
    if (workspaceScheme(cwd) !== undefined) {
        throw new HttpError(400, "Remote workspaces do not support worktrees.");
    }

    const hardened = options.hardened === true;
    const requireRepoRoot = options.requireRepoRoot === true;
    const cleanFromHead = options.cleanFromHead === true;
    const gitOpts: GitOptions = hardened ? { hardened: true } : {};

    if (requireRepoRoot) {
        const canonicalCwd = realStrict(cwd);

        if (canonicalCwd === undefined) {
            throw new HttpError(400, "Folder is not an accessible local git repository root.");
        }

        const precheck = inspectEligibleLocalGitRepoRootSync(canonicalCwd);

        if (!precheck.eligible) {
            throw new HttpError(400, precheck.reason);
        }

        if (!precheck.hasHeadCommit) {
            throw new HttpError(
                400,
                "The repository has no commits yet: commit once, then try again.",
            );
        }
    }

    let root: string;
    let within: string;
    let gitDir: string;
    let head: string;
    let changes = "";
    let untracked: readonly string[] = [];

    if (cleanFromHead || hardened || requireRepoRoot) {
        const inspected = await inspectRepo(cwd, gitOpts);

        root = inspected.root;
        within = inspected.within;
        gitDir = inspected.gitDir;
        head = inspected.head;

        if (requireRepoRoot) {
            const canonicalCwd = real(cwd);

            if (
                within !== "" ||
                real(root) !== canonicalCwd ||
                real(gitDir) !== join(canonicalCwd, ".git")
            ) {
                throw new HttpError(
                    400,
                    "Worktree starts are only allowed at the exact pinned git repository root.",
                );
            }
        }

        if (!cleanFromHead) {
            const snap = await withRepoRead(gitDir, () =>
                readSourceSnapshot(root, within, gitDir, head),
            );

            changes = snap.changes;
            untracked = snap.untracked;
        }
    } else {
        ({ root, within, gitDir, head, changes, untracked } = await snapshotSource(cwd));
    }

    const slug =
        label
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 40) || "session";
    const name = options.name ?? `${slug}-${randomUUID().slice(0, 6)}`;
    const branch = options.branch ?? `pocket/${name}`;

    if (
        options.name !== undefined &&
        (!SAFE_WORKTREE_NAME_RE.test(name) || basename(name) !== name)
    ) {
        throw new HttpError(400, "Invalid worktree directory name.");
    }

    if (options.branch !== undefined && !SAFE_WORKTREE_BRANCH_RE.test(branch)) {
        throw new HttpError(400, "Invalid worktree branch name.");
    }

    let baseCommit = head;

    if (options.startPoint !== undefined) {
        if (!cleanFromHead || !/^[0-9a-f]{40}$/.test(options.startPoint)) {
            throw new HttpError(400, "Invalid worktree startPoint commit SHA.");
        }

        baseCommit = options.startPoint;
    }

    const worktree: Worktree = {
        path: join(folder, name),
        branch,
        source: cwd,
        base: baseCommit,
        gitDir,
    };

    if (guard === undefined) {
        mkdirSync(folder, { recursive: true });
    } else {
        guard.root();
    }

    if (lstatSync(worktree.path, { throwIfNoEntry: false }) !== undefined) {
        throw new HttpError(409, "Worktree destination already exists.");
    }

    if (
        options.privateMode === true &&
        (worktreeSafetyEnvForTest?.platform ?? process.platform) === "win32"
    ) {
        throw new HttpError(503, "Private worktree permissions cannot be enforced on Windows.");
    }

    // Run `worktree add` (and any dirty `stash apply`) inside the per-repo read gate so concurrent
    // exclusive mutations (`worktree remove`, `branch -D` rewriting `.git/config`) cannot interleave.
    // Retry exclusively only if `worktree add` itself hits a transient lock race before creating.
    const filterFlags = hardened ? await disableFilterFlags(root) : [];
    const addArgs = [
        ...filterFlags,
        "worktree",
        "add",
        "-b",
        worktree.branch,
        worktree.path,
        baseCommit,
    ];
    const existingBranchAddArgs = [
        ...filterFlags,
        "worktree",
        "add",
        "--",
        worktree.path,
        worktree.branch,
    ];
    let added = false;
    let created = false;
    let branchExistedBeforeAdd = true;

    const addAndApply = async (mode: WorktreeAddRetryMode = "create-branch"): Promise<void> => {
        await git(root, mode === "create-branch" ? addArgs : existingBranchAddArgs, gitOpts);
        added = true;

        if (options.privateMode === true && process.platform !== "win32") {
            chmodSync(worktree.path, 0o700);
        }

        guard?.created(worktree);
        created = true;

        if (!cleanFromHead && changes !== "") {
            await git(worktree.path, [...filterFlags, "stash", "apply", changes], gitOpts);
        }
    };

    try {
        try {
            await withRepoRead(gitDir, async () => {
                branchExistedBeforeAdd =
                    inspectLooseBranchRefSync(gitDir, worktree.branch).kind !== "missing" ||
                    branchExistsInPackedRefsSync(gitDir, worktree.branch);
                await addAndApply("create-branch");
            });
        } catch (error) {
            const isLockRace =
                !added && error instanceof GitError && LOCK_RACE.test(describe(error));
            const racedSibling =
                !added && !isLockRace
                    ? parseSiblingCommondirRace(error, root, gitDir, name)
                    : undefined;
            const allowCreatedBranch = racedSibling !== undefined;

            if (
                (!isLockRace && racedSibling === undefined) ||
                classifyWorktreeAddRetryState(
                    gitDir,
                    worktree,
                    name,
                    baseCommit,
                    branchExistedBeforeAdd,
                    allowCreatedBranch,
                ) === undefined
            ) {
                throw error;
            }

            await withRepoLock(gitDir, async () => {
                const retryMode = classifyWorktreeAddRetryState(
                    gitDir,
                    worktree,
                    name,
                    baseCommit,
                    branchExistedBeforeAdd,
                    allowCreatedBranch,
                );

                if (
                    retryMode === undefined ||
                    (racedSibling !== undefined &&
                        !isSiblingCommondirRaceSettled(gitDir, racedSibling))
                ) {
                    throw error;
                }

                await addAndApply(retryMode);
            });
        }

        const skipped = cleanFromHead ? [] : await copyNewFiles(root, worktree.path, untracked);

        if (!cleanFromHead) {
            await applyWorktreeInclude(root, worktree.path);
        }

        return { worktree, cwd: resolve(worktree.path, within), skipped };
    } catch (error) {
        if (!created) {
            throw error;
        }

        await discardWorktree(worktree, () => guard?.check(worktree), { hardened }).catch(
            () => undefined,
        );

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

async function removeWorktreeLocked(
    root: string,
    worktree: Worktree,
    force: boolean,
    gitOpts: GitOptions = {},
): Promise<void> {
    try {
        await git(
            root,
            ["worktree", "remove", ...(force ? ["--force"] : []), worktree.path],
            gitOpts,
        );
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
    check?: () => void,
    options: { readonly hardened?: boolean } = {},
): Promise<void> {
    const gitOpts: GitOptions = options.hardened === true ? { hardened: true } : {};

    check?.();

    if (!existsSync(worktree.path)) {
        return;
    }

    const knownKey =
        worktree.gitDir !== undefined
            ? real(worktree.gitDir)
            : findGitCommonDirSync(worktree.source);

    if (knownKey !== undefined) {
        await withRepoLock(knownKey, async () => {
            check?.();

            if (!existsSync(worktree.path)) {
                return;
            }

            const root = await git(worktree.source, ["rev-parse", "--show-toplevel"], gitOpts).then(
                (found) => found.trim(),
                () => undefined,
            );

            if (root === undefined) {
                throw new HttpError(409, `${worktree.source} is not in a git repository anymore.`);
            }

            check?.();
            await removeWorktreeLocked(root, worktree, force, gitOpts);
        });

        return;
    }

    const root = await git(worktree.source, ["rev-parse", "--show-toplevel"], gitOpts).then(
        (found) => found.trim(),
        () => undefined,
    );

    if (root === undefined) {
        throw new HttpError(409, `${worktree.source} is not in a git repository anymore.`);
    }

    check?.();

    const lockKey = (await gitCommonDirOf(root)) ?? real(root);

    await withRepoLock(lockKey, async () => {
        check?.();

        if (!existsSync(worktree.path)) {
            return;
        }

        await removeWorktreeLocked(root, worktree, force, gitOpts);
    });
}

/** Undo a worktree that a session never got: its folder and its branch. */
export async function discardWorktree(
    worktree: Worktree,
    check?: () => void,
    options: { readonly hardened?: boolean } = {},
): Promise<void> {
    const gitOpts: GitOptions = options.hardened === true ? { hardened: true } : {};

    check?.();

    const knownKey =
        worktree.gitDir !== undefined
            ? real(worktree.gitDir)
            : findGitCommonDirSync(worktree.source);

    if (knownKey !== undefined) {
        await withRepoLock(knownKey, async () => {
            check?.();

            const root = await git(worktree.source, ["rev-parse", "--show-toplevel"], gitOpts).then(
                (found) => found.trim(),
                () => undefined,
            );

            if (existsSync(worktree.path)) {
                if (root === undefined) {
                    throw new HttpError(
                        409,
                        `${worktree.source} is not in a git repository anymore.`,
                    );
                }

                check?.();
                await removeWorktreeLocked(root, worktree, true, gitOpts);
            }

            if (root !== undefined) {
                await git(root, ["branch", "-D", worktree.branch], gitOpts);
            }
        });

        return;
    }

    await removeWorktree(worktree, true, check, options);
    const root = await git(worktree.source, ["rev-parse", "--show-toplevel"], gitOpts).then(
        (found) => found.trim(),
        () => undefined,
    );

    if (root !== undefined) {
        const lockKey = (await gitCommonDirOf(root)) ?? real(root);

        await withRepoLock(lockKey, () => git(root, ["branch", "-D", worktree.branch], gitOpts));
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

    const sourceHead =
        readRepoHeadSync(worktree.source, worktree.gitDir) ??
        (await git(worktree.source, ["rev-parse", "HEAD"], { timeoutMs: 5_000 })
            .then((out) => out.trim())
            .catch(() => ""));

    // When source HEAD has not moved from `worktree.base` and `tip` is a direct loose descendant, a 3-way merge is
    // provably a clean fast-forward with zero conflicts, avoiding a `git merge-tree` subprocess.
    const fastForwardClean =
        sourceHead !== "" &&
        sourceHead === worktree.base &&
        isFastForwardSync(worktree.gitDir, worktree.base, tip);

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
