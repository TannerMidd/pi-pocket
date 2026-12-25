import { lstatSync, realpathSync } from "node:fs";
import { lstat, opendir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { liveBackgroundTaskState } from "./background.ts";
import { DeletedDoc, type RemovedSession, type SessionMeta, SessionsDoc } from "./docs.ts";
import { describe } from "./errors.ts";
import { git } from "./git.ts";
import type { ManagedWorktreeRootStatus } from "./managed-storage.ts";
import { openNoFollow } from "./no-follow.ts";
import { workspaceScheme } from "./paths.ts";
import { isEnvFile } from "./secrets.ts";
import { pendingWorktreeStem, WORKTREE_ROOT_MARKER } from "./worktree-storage.ts";
import type { Size } from "./worker-space.ts";
import type { WorktreeReleaseStatus } from "./worktree-auto-cleanup.ts";
import { folders } from "./folders.ts";
import { inWorktree, leadsTo, lookAtPaths, type Worktree } from "./worktrees.ts";

const context = BACKGROUND_CONTEXT;

export const INVENTORY_LIMITS = {
    maxEntries: 200,
    maxRepos: 64,
    maxBranchesPerRepo: 500,
    maxFilesPerEntry: 50_000,
    maxTotalFiles: 250_000,
    maxScanMs: 15_000,
    maxSizesMs: 8_000,
    gitTimeoutMs: 5_000,
    maxErrors: 40,
} as const;

const MAX_DOT_GIT_BYTES = 4096;
const MAX_PENDING_JSON_BYTES = 64 * 1024;
const YIELD_EVERY = 500;

export type WorktreeGitState =
    | "clean"
    | "changes"
    | "untracked"
    | "ignored"
    | "ignored-env"
    | "locked"
    | "detached"
    | "missing"
    | "not-checked"
    | "unknown";

export type WorktreeFolderOwnership =
    | {
          status: "session";
          sessionId: number;
          title: string;
          archived: boolean;
          ownerName?: string;
          isOwner: boolean;
          linkedFrom?: number;
      }
    | {
          status: "incomplete-removal";
          sessionId: number;
          title?: string;
      }
    | {
          status: "pending-creation";
          branch?: string;
          source?: string;
      }
    | {
          status: "unknown";
          hint?: string;
      };

export type WorktreeFolderEntry = {
    name: string;
    path: string;
    /** `scratch`: only the scratch folder of a worker is there, and no worktree. */
    kind:
        "session" | "incomplete-removal" | "pending-creation" | "orphan" | "ambiguous" | "scratch";
    ownership: WorktreeFolderOwnership;
    branch?: string;
    source?: string;
    repoPath?: string;
    lastActivityAt?: number;
    lastActivitySource: "session" | "folder-mtime" | "unknown";
    bytes?: number;
    bytesTruncated?: boolean;
    /** Of a worker: it works, waits for something, or is not finished yet, so its folder is needed. */
    inUse?: true;
    /** What of `bytes` is in the scratch folder of the worker. */
    scratchBytes?: number;
    /** The number of a scratch folder that stays, as a clone in it has work that is only there. */
    unsaved?: number;
    gitState: WorktreeGitState;
    eligibleForRemoval: boolean;
    protectedReason?: string;
    /** For a linked worker: when its worktree goes by itself, why it stays, or who can release it. */
    release?: WorktreeReleaseStatus;
    gitRegistered?: boolean;
    gitLocked?: boolean;
};

export type StaleGitWorktreeEntry = {
    repoPath: string;
    path: string;
    branch?: string;
    status: "prunable" | "unowned" | "locked-unowned";
    detail: string;
    ownership: "unknown" | { sessionId: number; title?: string; archived?: boolean };
};

export type RetainedBranchEntry = {
    repoPath: string;
    branch: string;
    commit: string;
    lastCommitAt?: number;
    checkedOutIn?: string;
    state: "active-worktree" | "retained" | "unknown";
    ownership:
        | { status: "session"; sessionId: number; title: string; archived: boolean }
        | { status: "removed-session"; sessionId: number; title?: string }
        | { status: "unknown" };
    /** It is what stayed of a finished worker. `envLeft`: without its env files. `why`: no look was possible. `saved`: where all of its work is. */
    kept?: { envLeft: boolean; why?: string; saved?: string[] };
};

export type InspectedRepoSummary = {
    path: string;
    commonDir: string;
    status: "ok" | "error";
    error?: string;
};

export type WorktreeInventoryLimits = {
    maxEntries: number;
    maxRepos: number;
    maxBranchesPerRepo: number;
    maxFilesPerEntry: number;
    maxTotalFiles: number;
    maxScanMs: number;
    truncatedEntries: boolean;
    truncatedRepos: boolean;
    truncatedBranches: boolean;
    truncatedSizes: boolean;
    timedOut: boolean;
};

export type WorktreeInventorySummary = {
    folderCount: number;
    eligibleCount: number;
    eligibleBytes: number;
    eligibleBytesTruncated: boolean;
    protectedCount: number;
    orphanCount: number;
    ambiguousCount: number;
    totalDiskBytes: number;
    totalDiskBytesTruncated: boolean;
    staleRegistrationCount: number;
    leftoverBranchCount: number;
    liveBranchCount: number;
};

export type WorktreeInventoryRootSummary = ManagedWorktreeRootStatus & {
    folderCount: number;
};

export type WorktreeInventory = {
    scannedAt: number;
    rootPath: string;
    rootError?: string;
    roots?: WorktreeInventoryRootSummary[];
    folders: WorktreeFolderEntry[];
    staleRegistrations: StaleGitWorktreeEntry[];
    branches: RetainedBranchEntry[];
    repos: InspectedRepoSummary[];
    summary: WorktreeInventorySummary;
    limits: WorktreeInventoryLimits;
    errors: string[];
};

export type PendingWorktreeRecord = {
    fileName: string;
    name: string;
    canonicalPath?: string;
    worktree?: Partial<Worktree>;
};

export type SizeBudget = {
    remainingTotal: number;
    deadline: number;
    signal?: AbortSignal;
};

export type GitStatusInspection = {
    state: "clean" | "changes" | "untracked" | "ignored" | "ignored-env" | "unknown";
    hasIgnored: boolean;
    hasIgnoredEnv: boolean;
    hasUntracked: boolean;
    hasTrackedChanges: boolean;
    detail?: string;
};

export type GitLockInspection = {
    validPointer: boolean;
    wtAdmin?: string;
    commonDir?: string;
    locked: boolean;
    lockReason?: string;
    busyLock?: string;
};

type PorcelainWorktree = {
    path: string;
    canonicalPath: string;
    head?: string;
    branch?: string;
    bare: boolean;
    detached: boolean;
    locked: boolean;
    lockReason?: string;
    prunable: boolean;
    prunableReason?: string;
};

type RepoBranchInfo = {
    branch: string;
    commit: string;
    lastCommitAt?: number;
    worktreePath?: string;
};

type RepoSnapshot = {
    repoPath: string;
    commonDir: string;
    worktrees: PorcelainWorktree[];
    pocketBranches: RepoBranchInfo[];
    branchesTruncated: boolean;
};

const yieldTurn = (): Promise<void> => new Promise((resolveTurn) => setImmediate(resolveTurn));

/** The folders a worktree's record names. */
/** Only to show it: a removal looks again, and stops for a folder that does not answer. */
const placeOf = (path: string) => leadsTo(path, true);

const placesOf = (tree: Partial<Worktree> | undefined) => [
    tree?.path,
    tree?.gitDir,
    ...(tree?.source === undefined ? [] : [tree.source, dirname(resolve(tree.source))]),
];

function isPathInside(root: string, candidate: string): boolean {
    const prefix = root.endsWith(sep) ? root : root + sep;

    return candidate.startsWith(prefix);
}

const real = (path: string) => folders.read(path, "real", path);
const realNative = (path: string) => folders.read(path, "realNative", path);
const at = (path: string) => folders.read(path, "lstat", path);

type PathPresence = "present" | "absent" | "inaccessible";

async function probePathPresence(
    target: string,
): Promise<{ state: PathPresence; error?: unknown }> {
    try {
        return {
            state:
                (await folders.read(target, "lstat", target)) !== undefined ? "present" : "absent",
        };
    } catch (error) {
        return { state: "inaccessible", error };
    }
}

export async function boundedSizeOf(
    target: string,
    budget: SizeBudget,
    maxFilesPerEntry: number = INVENTORY_LIMITS.maxFilesPerEntry,
): Promise<{ bytes: number; truncated: boolean }> {
    let bytes = 0;
    let entryCount = 0;
    let truncated = false;

    const top = await lstat(target).catch(() => undefined);

    if (top === undefined || top.isSymbolicLink()) {
        return { bytes: 0, truncated: false };
    }

    if (!top.isDirectory()) {
        return { bytes: top.size, truncated: false };
    }

    const walk = async (folder: string): Promise<void> => {
        if (truncated || budget.signal?.aborted || Date.now() > budget.deadline) {
            truncated = true;

            return;
        }

        let dir;

        try {
            dir = await opendir(folder);
        } catch {
            return;
        }

        try {
            for await (const entry of dir) {
                if (budget.signal?.aborted || Date.now() > budget.deadline) {
                    truncated = true;

                    return;
                }

                entryCount++;
                budget.remainingTotal--;

                if (entryCount > maxFilesPerEntry || budget.remainingTotal < 0) {
                    truncated = true;

                    return;
                }

                if (entryCount % YIELD_EVERY === 0) {
                    await yieldTurn();
                }

                if (entry.isSymbolicLink()) {
                    continue;
                }

                const full = join(folder, entry.name);

                if (entry.isDirectory()) {
                    await walk(full);
                } else {
                    const stat = await lstat(full).catch(() => undefined);

                    if (stat !== undefined && !stat.isSymbolicLink()) {
                        bytes += stat.size;
                    }
                }
            }
        } catch {
            // Unreadable directory entries do not abort the rest of the inventory.
        }
    };

    await walk(target);

    return { bytes, truncated };
}

async function readDotGitPointerNoFollow(folder: string): Promise<string | undefined> {
    const dotGit = join(folder, ".git");
    let handle;

    try {
        handle = await openNoFollow(dotGit);
        const stat = await handle.stat();

        if (!stat.isFile() || stat.size === 0 || stat.size > MAX_DOT_GIT_BYTES) {
            return undefined;
        }

        const buffer = Buffer.alloc(stat.size);
        const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
        const text = buffer.subarray(0, bytesRead).toString("utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(text);

        if (match === null) {
            return undefined;
        }

        const target = match[1]!.trim();

        return target === "" ? undefined : resolve(folder, target);
    } catch {
        return undefined;
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

async function readSmallTextFileNoFollow(
    filePath: string,
    maxBytes: number,
): Promise<string | undefined> {
    let handle;

    try {
        handle = await openNoFollow(filePath);
        const info = await handle.stat();

        if (!info.isFile() || info.size === 0 || info.size > maxBytes) {
            return undefined;
        }

        const buffer = Buffer.alloc(info.size);
        const { bytesRead } = await handle.read(buffer, 0, info.size, 0);

        return buffer.subarray(0, bytesRead).toString("utf8");
    } catch {
        return undefined;
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

export function inspectGitLocks(
    worktreePath: string,
    knownCommonDir?: string,
): Promise<GitLockInspection> {
    return folders.read(worktreePath, "gitLocks", worktreePath, knownCommonDir);
}

/** `inspectGitLocks`, in the process that may read the repository (`folder-reads.ts`). */
export async function readGitLocks(
    worktreePath: string,
    knownCommonDir?: string,
): Promise<GitLockInspection> {
    const pointer = await readDotGitPointerNoFollow(worktreePath);

    if (pointer === undefined) {
        return { validPointer: false, locked: false };
    }

    // Check lstat on `pointer` BEFORE resolving symlinks so a symlinked admin dir fails closed.
    const pointerStat = lstatSync(pointer, { throwIfNoEntry: false });

    if (pointerStat === undefined || pointerStat.isSymbolicLink() || !pointerStat.isDirectory()) {
        return { validPointer: false, locked: false };
    }

    let wtAdmin: string;

    try {
        wtAdmin = realpathSync.native(pointer);
    } catch {
        return { validPointer: false, locked: false };
    }

    let resolvedCommonDir: string | undefined;

    if (knownCommonDir !== undefined) {
        try {
            resolvedCommonDir = realpathSync.native(knownCommonDir);
        } catch {
            return { validPointer: false, locked: false };
        }
    } else {
        const commonRaw = await readSmallTextFileNoFollow(
            join(wtAdmin, "commondir"),
            MAX_DOT_GIT_BYTES,
        );

        if (commonRaw === undefined || commonRaw.trim() === "") {
            return { validPointer: false, locked: false };
        }

        const candidateCommon = resolve(wtAdmin, commonRaw.trim());
        const commonStat = lstatSync(candidateCommon, { throwIfNoEntry: false });

        if (commonStat === undefined || commonStat.isSymbolicLink() || !commonStat.isDirectory()) {
            return { validPointer: false, locked: false };
        }

        try {
            resolvedCommonDir = realpathSync.native(candidateCommon);
        } catch {
            return { validPointer: false, locked: false };
        }
    }

    if (!isPathInside(resolvedCommonDir, wtAdmin)) {
        return { validPointer: false, locked: false };
    }

    let locked = false;
    let lockReason: string | undefined;
    let busyLock: string | undefined;
    const lockedFile = join(wtAdmin, "locked");

    if (lstatSync(lockedFile, { throwIfNoEntry: false }) !== undefined) {
        locked = true;
        const reason = (await readSmallTextFileNoFollow(lockedFile, 256))?.trim();

        if (reason !== undefined && reason !== "") {
            lockReason = reason.split(/\r?\n/, 1)[0]!.slice(0, 120);
        }
    }

    for (const name of ["index.lock", "HEAD.lock"]) {
        if (lstatSync(join(wtAdmin, name), { throwIfNoEntry: false }) !== undefined) {
            busyLock = name;
            break;
        }
    }

    if (busyLock === undefined) {
        for (const name of ["index.lock", "packed-refs.lock", "config.lock"]) {
            if (lstatSync(join(resolvedCommonDir, name), { throwIfNoEntry: false }) !== undefined) {
                busyLock = name;
                break;
            }
        }
    }

    return {
        validPointer: true,
        wtAdmin,
        commonDir: resolvedCommonDir,
        locked,
        ...(lockReason === undefined ? {} : { lockReason }),
        ...(busyLock === undefined ? {} : { busyLock }),
    };
}

async function folderHasEnvFile(
    folder: string,
    maxCounted: number,
    signal?: AbortSignal,
): Promise<boolean> {
    let counted = 0;

    const walk = async (dirPath: string): Promise<boolean> => {
        if (signal?.aborted) {
            return true;
        }

        let dir;

        try {
            dir = await opendir(dirPath);
        } catch {
            // Unreadable ignored folder: fail closed for env protection.
            return true;
        }

        try {
            for await (const entry of dir) {
                if (++counted > maxCounted || signal?.aborted) {
                    return true;
                }

                if (isEnvFile(entry.name)) {
                    return true;
                }

                if (
                    entry.isDirectory() &&
                    !entry.isSymbolicLink() &&
                    entry.name !== "node_modules" &&
                    (await walk(join(dirPath, entry.name)))
                ) {
                    return true;
                }
            }
        } catch {
            return true;
        }

        return false;
    };

    return walk(folder);
}

/**
 * Inspect a verified Pocket-owned worktree with read-only Git status (including untracked and ignored files).
 * Never call this on abandoned/unowned folders!
 */
export async function inspectWorktreeGitStatus(
    worktreePath: string,
    options: { timeoutMs?: number; signal?: AbortSignal; maxIgnoredFiles?: number } = {},
): Promise<GitStatusInspection> {
    const {
        timeoutMs = INVENTORY_LIMITS.gitTimeoutMs,
        signal,
        maxIgnoredFiles = INVENTORY_LIMITS.maxFilesPerEntry,
    } = options;

    let raw: string;

    try {
        raw = await git(worktreePath, ["status", "--porcelain", "-z", "--ignored=matching"], {
            safeReadOnly: true,
            timeoutMs,
            signal,
        });
    } catch (error) {
        return {
            state: "unknown",
            hasIgnored: false,
            hasIgnoredEnv: false,
            hasUntracked: false,
            hasTrackedChanges: false,
            detail: describe(error),
        };
    }

    let hasTrackedChanges = false;
    let hasUntracked = false;
    let hasIgnored = false;
    let hasIgnoredEnv = false;
    const tokens = raw.split("\0");

    for (let i = 0; i < tokens.length; i++) {
        const entry = tokens[i]!;

        if (entry === "") {
            continue;
        }

        if (entry.startsWith("!! ")) {
            hasIgnored = true;
            const rel = entry.slice(3);

            if (!hasIgnoredEnv) {
                if (rel.endsWith("/")) {
                    if (
                        basename(rel) !== "node_modules" &&
                        (await folderHasEnvFile(join(worktreePath, rel), maxIgnoredFiles, signal))
                    ) {
                        hasIgnoredEnv = true;
                    }
                } else if (isEnvFile(basename(rel))) {
                    hasIgnoredEnv = true;
                }
            }

            continue;
        }

        if (entry.startsWith("?? ")) {
            hasUntracked = true;
            continue;
        }

        hasTrackedChanges = true;

        // Rename/copy porcelain entries include an extra NUL-terminated original path token.
        if (
            entry.length >= 2 &&
            (entry[0] === "R" || entry[0] === "C" || entry[1] === "R" || entry[1] === "C")
        ) {
            i++;
        }
    }

    const state: GitStatusInspection["state"] = hasTrackedChanges
        ? "changes"
        : hasUntracked
          ? "untracked"
          : hasIgnoredEnv
            ? "ignored-env"
            : hasIgnored
              ? "ignored"
              : "clean";

    return { state, hasIgnored, hasIgnoredEnv, hasUntracked, hasTrackedChanges };
}

export function hasPendingWorktreeFile(
    dataDir: string,
    worktreePathOrName: string,
    defaultWorktreesRoot?: string,
): boolean {
    let stem: string;

    if (isAbsolute(worktreePathOrName) && defaultWorktreesRoot !== undefined) {
        const name = basename(worktreePathOrName);

        if (name === "" || name === "." || name === "..") {
            return true;
        }

        stem = pendingWorktreeStem(worktreePathOrName, defaultWorktreesRoot);
    } else {
        if (
            worktreePathOrName === "" ||
            worktreePathOrName === "." ||
            worktreePathOrName === ".." ||
            basename(worktreePathOrName) !== worktreePathOrName
        ) {
            return true;
        }

        stem = worktreePathOrName;
    }

    const folder = join(dataDir, "worktree-pending");

    return (
        lstatSync(join(folder, `${stem}.json`), { throwIfNoEntry: false }) !== undefined ||
        lstatSync(join(folder, `.${stem}.tmp`), { throwIfNoEntry: false }) !== undefined
    );
}

export async function readPendingWorktreeRecords(
    dataDir: string,
    maxRecords: number = INVENTORY_LIMITS.maxEntries,
): Promise<PendingWorktreeRecord[]> {
    const folder = join(dataDir, "worktree-pending");
    const records: PendingWorktreeRecord[] = [];
    let dir;

    try {
        dir = await opendir(folder);
    } catch {
        return records;
    }

    try {
        for await (const entry of dir) {
            if (records.length >= maxRecords) {
                break;
            }

            if (
                !entry.name.endsWith(".json") ||
                entry.name.startsWith(".") ||
                entry.isSymbolicLink()
            ) {
                continue;
            }

            const full = join(folder, entry.name);
            const fallbackName = entry.name.slice(0, -".json".length);
            let handle;

            try {
                handle = await openNoFollow(full);
                const info = await handle.stat();

                if (!info.isFile() || info.size > MAX_PENDING_JSON_BYTES) {
                    records.push({ fileName: entry.name, name: fallbackName });
                    continue;
                }

                const buf = Buffer.alloc(info.size);
                const { bytesRead } = await handle.read(buf, 0, info.size, 0);
                const raw = JSON.parse(buf.subarray(0, bytesRead).toString("utf8")) as unknown;
                const obj =
                    raw !== null && typeof raw === "object" && !Array.isArray(raw)
                        ? (raw as Record<string, unknown>)
                        : undefined;
                const sanitized: Partial<Worktree> = {};

                if (obj !== undefined) {
                    if (typeof obj.path === "string") {
                        sanitized.path = obj.path;
                    }

                    if (typeof obj.branch === "string") {
                        sanitized.branch = obj.branch;
                    }

                    if (typeof obj.source === "string") {
                        sanitized.source = obj.source;
                    }

                    if (typeof obj.base === "string") {
                        sanitized.base = obj.base;
                    }

                    if (typeof obj.gitDir === "string") {
                        sanitized.gitDir = obj.gitDir;
                    }
                }

                const name =
                    sanitized.path !== undefined && basename(sanitized.path) !== ""
                        ? basename(sanitized.path)
                        : fallbackName;
                const canonicalPath =
                    sanitized.path !== undefined && isAbsolute(sanitized.path)
                        ? await real(sanitized.path).catch(() => resolve(sanitized.path!))
                        : undefined;

                records.push({
                    fileName: entry.name,
                    name,
                    ...(canonicalPath === undefined ? {} : { canonicalPath }),
                    worktree: sanitized,
                });
            } catch {
                records.push({ fileName: entry.name, name: fallbackName });
            } finally {
                await handle?.close().catch(() => undefined);
            }
        }
    } catch {
        // Ignore directory iteration errors after partial reads.
    }

    return records;
}

async function parseWorktreeListPorcelain(output: string): Promise<PorcelainWorktree[]> {
    const entries: PorcelainWorktree[] = [];
    let current: PorcelainWorktree | undefined;

    const finish = () => {
        if (current !== undefined) {
            entries.push(current);
            current = undefined;
        }
    };

    for (const rawLine of output.replace(/\r\n/g, "\n").split("\n")) {
        const line = rawLine.trimEnd();

        if (line === "") {
            finish();
            continue;
        }

        if (line.startsWith("worktree ")) {
            finish();
            const path = line.slice("worktree ".length);

            current = {
                path,
                canonicalPath: path,
                bare: false,
                detached: false,
                locked: false,
                prunable: false,
            };
            continue;
        }

        if (current === undefined) {
            continue;
        }

        if (line.startsWith("HEAD ")) {
            current.head = line.slice("HEAD ".length).trim();
        } else if (line.startsWith("branch ")) {
            const ref = line.slice("branch ".length).trim();

            current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
        } else if (line === "bare") {
            current.bare = true;
        } else if (line === "detached") {
            current.detached = true;
        } else if (line === "locked" || line.startsWith("locked ")) {
            current.locked = true;
            const reason = line.slice("locked".length).trim();

            if (reason !== "") {
                current.lockReason = reason;
            }
        } else if (line === "prunable" || line.startsWith("prunable ")) {
            current.prunable = true;
            const reason = line.slice("prunable".length).trim();

            if (reason !== "") {
                current.prunableReason = reason;
            }
        }
    }

    finish();

    if (entries.length > 0) {
        const paths = entries.map((entry) => entry.path);
        const leads = await folders.read(paths[0]!, "reals", paths);

        entries.forEach((entry, index) => (entry.canonicalPath = leads[index]!));
    }

    return entries;
}

async function resolveKnownRepo(
    candidate: string,
    signal?: AbortSignal,
): Promise<{ commonDir: string; repoPath: string } | undefined> {
    if (candidate === "" || workspaceScheme(candidate) !== undefined) {
        return undefined;
    }

    const info = await stat(candidate).catch(() => undefined);

    if (info === undefined || !info.isDirectory()) {
        return undefined;
    }

    try {
        const out = await git(candidate, ["rev-parse", "--git-common-dir", "--show-toplevel"], {
            safeReadOnly: true,
            timeoutMs: INVENTORY_LIMITS.gitTimeoutMs,
            signal,
        });
        const [commonRaw = "", topRaw = ""] = out.replace(/\r\n/g, "\n").split("\n");

        if (commonRaw.trim() === "") {
            return undefined;
        }

        const commonDir = await real(resolve(candidate, commonRaw.trim()));
        const repoPath = topRaw.trim() !== "" ? await real(topRaw.trim()) : dirname(commonDir);

        return { commonDir, repoPath };
    } catch {
        // Candidate might be a bare `.git` directory (`worktree.gitDir`) where `--show-toplevel` fails.
        try {
            const out = await git(candidate, ["rev-parse", "--git-common-dir"], {
                safeReadOnly: true,
                timeoutMs: INVENTORY_LIMITS.gitTimeoutMs,
                signal,
            });

            if (out.trim() === "") {
                return undefined;
            }

            const commonDir = await real(resolve(candidate, out.trim()));

            return { commonDir, repoPath: dirname(commonDir) };
        } catch {
            return undefined;
        }
    }
}

async function inspectKnownRepo(
    repoPath: string,
    commonDir: string,
    signal?: AbortSignal,
): Promise<RepoSnapshot> {
    const at = await folders.read(repoPath, "lstat", repoPath);
    const cwd = at?.kind === "folder" ? repoPath : commonDir;
    const gitPrefix = cwd === commonDir ? ["--git-dir=."] : [];
    const [wtOut, refOut] = await Promise.all([
        git(cwd, [...gitPrefix, "worktree", "list", "--porcelain"], {
            safeReadOnly: true,
            timeoutMs: INVENTORY_LIMITS.gitTimeoutMs,
            signal,
        }),
        git(
            cwd,
            [
                ...gitPrefix,
                "for-each-ref",
                "--sort=-committerdate",
                "--format=%(refname)%00%(objectname:short)%00%(committerdate:unix)%00%(worktreepath)%00",
                "refs/heads/pocket/",
            ],
            {
                safeReadOnly: true,
                timeoutMs: INVENTORY_LIMITS.gitTimeoutMs,
                signal,
            },
        ),
    ]);

    const worktrees = await parseWorktreeListPorcelain(wtOut);
    const pocketBranches: RepoBranchInfo[] = [];
    const values = refOut.split("\0");
    let branchesTruncated = false;

    for (let i = 0; i + 4 <= values.length; i += 4) {
        const ref = (values[i] ?? "").replace(/^\n/, "");

        if (!ref.startsWith("refs/heads/pocket/")) {
            continue;
        }

        if (pocketBranches.length >= INVENTORY_LIMITS.maxBranchesPerRepo) {
            branchesTruncated = true;
            break;
        }

        const commit = values[i + 1] ?? "";
        const unix = Number(values[i + 2] ?? "");
        const wtPath = values[i + 3] ?? "";

        pocketBranches.push({
            branch: ref.slice("refs/heads/".length),
            commit,
            ...(Number.isFinite(unix) && unix > 0 ? { lastCommitAt: unix * 1000 } : {}),
            ...(wtPath === "" ? {} : { worktreePath: await real(wtPath) }),
        });
    }

    const main = worktrees[0];
    const resolvedRepoPath = main !== undefined && !main.bare ? main.canonicalPath : repoPath;

    return {
        repoPath: resolvedRepoPath,
        commonDir,
        worktrees,
        pocketBranches,
        branchesTruncated,
    };
}

export async function scanWorktreeInventory(
    app: PocketApp,
    options: { signal?: AbortSignal; maxScanMs?: number } = {},
): Promise<WorktreeInventory> {
    const scannedAt = Date.now();
    const maxScanMs = options.maxScanMs ?? INVENTORY_LIMITS.maxScanMs;
    const deadline = scannedAt + maxScanMs;
    const signal = options.signal;
    const errors: string[] = [];

    const addError = (message: string) => {
        if (errors.length < INVENTORY_LIMITS.maxErrors) {
            errors.push(message);
        }
    };

    const limits: WorktreeInventoryLimits = {
        maxEntries: INVENTORY_LIMITS.maxEntries,
        maxRepos: INVENTORY_LIMITS.maxRepos,
        maxBranchesPerRepo: INVENTORY_LIMITS.maxBranchesPerRepo,
        maxFilesPerEntry: INVENTORY_LIMITS.maxFilesPerEntry,
        maxTotalFiles: INVENTORY_LIMITS.maxTotalFiles,
        maxScanMs,
        truncatedEntries: false,
        truncatedRepos: false,
        truncatedBranches: false,
        truncatedSizes: false,
        timedOut: false,
    };

    await app.managedStorage.look();
    const managedRoots = app.managedStorage.worktreeRoots();
    const defaultRoot = managedRoots[0]!;
    const rootPath = defaultRoot.path;
    let rootError: string | undefined;

    if (defaultRoot.state !== "verified") {
        rootError = `Managed worktrees folder could not be verified: ${defaultRoot.reason ?? "unavailable"}`;
        addError(rootError);
    }

    const allRootPaths = app.managedStorage.worktreeRootPaths();
    const managedRootFor = (candidate: string) =>
        managedRoots.find((r) => candidate === r.path || isPathInside(r.path, candidate));
    const isUnderAnyManagedRoot = (candidate: string) =>
        allRootPaths.some((root) => candidate === root || isPathInside(root, candidate));

    const isManagedSource = (source: string): boolean => {
        const abs = resolve(source);

        return (
            isUnderAnyManagedRoot(abs) ||
            isUnderAnyManagedRoot(placeOf(dirname(abs))) ||
            isUnderAnyManagedRoot(placeOf(abs))
        );
    };

    const [sessionsDoc, deletedDoc, pendingRecords] = await Promise.all([
        app.harness.snapshot(SessionsDoc, context),
        app.harness.snapshot(DeletedDoc, context),
        readPendingWorktreeRecords(app.dataDir),
    ]);

    const sessions = sessionsDoc?.items ?? {};
    const deleted = deletedDoc?.items ?? {};

    // Where every folder leads that a record names.
    await lookAtPaths(
        [
            app.defaultCwd,
            ...[...Object.values(sessions), ...Object.values(deleted)].flatMap((each) => [
                each.cwd,
                ...placesOf(each.worktree),
                ...placesOf((each as SessionMeta).worktreeReleased),
            ]),
            ...pendingRecords.flatMap(({ worktree }) => placesOf(worktree)),
        ].filter((path): path is string => path !== undefined && path !== ""),
    );

    const sessionsByCanonical = new Map<string, { id: number; meta: SessionMeta }[]>();
    const sessionsByBranch = new Map<string, { id: number; meta: SessionMeta }[]>();
    const releasedByBranch = new Map<string, { id: number; meta: SessionMeta }[]>();
    const deletedByCanonical = new Map<string, { id: number; record: RemovedSession }>();
    const deletedByBranch = new Map<string, { id: number; record: RemovedSession }[]>();
    const pendingByCanonical = new Map<string, PendingWorktreeRecord>();
    const legacyPendingByName = new Map<string, PendingWorktreeRecord>();

    for (const record of pendingRecords) {
        if (record.canonicalPath !== undefined) {
            pendingByCanonical.set(record.canonicalPath, record);
        } else {
            legacyPendingByName.set(record.name, record);
        }
    }

    // Collect known local repository candidate paths strictly from Pocket's own records.
    const repoCandidates = new Set<string>();

    const addCandidate = (candidate: string | undefined) => {
        if (
            candidate === undefined ||
            candidate === "" ||
            workspaceScheme(candidate) !== undefined
        ) {
            return;
        }

        const resolved = placeOf(candidate);

        // Never treat folders inside any managed worktrees root as known source repos to scan.
        if (isUnderAnyManagedRoot(resolved)) {
            return;
        }

        repoCandidates.add(candidate);
    };

    addCandidate(app.defaultCwd);

    for (const [key, meta] of Object.entries(sessions)) {
        if (meta.pip !== undefined) {
            continue;
        }

        const id = Number(key);

        addCandidate(meta.cwd);

        if (meta.worktree !== undefined) {
            addCandidate(meta.worktree.source);
            addCandidate(meta.worktree.gitDir);

            const canonical = placeOf(meta.worktree.path);
            const list = sessionsByCanonical.get(canonical) ?? [];

            list.push({ id, meta });
            sessionsByCanonical.set(canonical, list);

            const byBranch = sessionsByBranch.get(meta.worktree.branch) ?? [];

            byBranch.push({ id, meta });
            sessionsByBranch.set(meta.worktree.branch, byBranch);
        } else if (meta.worktreeReleased !== undefined) {
            const { branch, source, state, gitDir } = meta.worktreeReleased;

            if (state === "released") {
                addCandidate(gitDir);
            }

            if (state === "released" && isAbsolute(source) && !isManagedSource(source)) {
                addCandidate(source);
            }

            if (branch !== "") {
                const byBranch = releasedByBranch.get(branch) ?? [];

                byBranch.push({ id, meta });
                releasedByBranch.set(branch, byBranch);
            }
        }
    }

    for (const [key, record] of Object.entries(deleted)) {
        const id = Number(key);

        addCandidate(record.cwd);

        if (record.worktree !== undefined) {
            addCandidate(record.worktree.source);
            addCandidate(record.worktree.gitDir);

            const canonical = placeOf(record.worktree.path);

            deletedByCanonical.set(canonical, { id, record });
            const byBranch = deletedByBranch.get(record.worktree.branch) ?? [];

            byBranch.push({ id, record });
            deletedByBranch.set(record.worktree.branch, byBranch);
        }
    }

    for (const pending of pendingRecords) {
        addCandidate(pending.worktree?.source);
        addCandidate(pending.worktree?.gitDir);
    }

    const repos: InspectedRepoSummary[] = [];
    const repoSnapshots = new Map<string, RepoSnapshot>();
    const gitWorktreeByCanonical = new Map<
        string,
        { repoPath: string; commonDir: string; entry: PorcelainWorktree }
    >();
    const seenCommonDirs = new Set<string>();
    const resolvedCandidateCommonDir = new Map<string, string>();

    for (const candidate of repoCandidates) {
        if (signal?.aborted || Date.now() > deadline) {
            limits.timedOut = true;
            break;
        }

        const resolved = await resolveKnownRepo(candidate, signal);

        if (
            resolved === undefined ||
            isUnderAnyManagedRoot(resolved.commonDir) ||
            isUnderAnyManagedRoot(resolved.repoPath)
        ) {
            continue;
        }

        resolvedCandidateCommonDir.set(candidate, resolved.commonDir);

        if (seenCommonDirs.has(resolved.commonDir)) {
            continue;
        }

        if (seenCommonDirs.size >= INVENTORY_LIMITS.maxRepos) {
            limits.truncatedRepos = true;
            break;
        }

        seenCommonDirs.add(resolved.commonDir);

        try {
            const snapshot = await inspectKnownRepo(resolved.repoPath, resolved.commonDir, signal);

            repoSnapshots.set(resolved.commonDir, snapshot);
            repos.push({
                path: snapshot.repoPath,
                commonDir: snapshot.commonDir,
                status: "ok",
            });

            if (snapshot.branchesTruncated) {
                limits.truncatedBranches = true;
            }

            for (const wt of snapshot.worktrees) {
                gitWorktreeByCanonical.set(wt.canonicalPath, {
                    repoPath: snapshot.repoPath,
                    commonDir: snapshot.commonDir,
                    entry: wt,
                });
            }
        } catch (error) {
            const message = describe(error);

            repos.push({
                path: resolved.repoPath,
                commonDir: resolved.commonDir,
                status: "error",
                error: message,
            });
            addError(`Could not inspect repository ${resolved.repoPath}: ${message}`);
        }
    }

    const busyCwds = app
        .busyConversations()
        .map((busyId) => app.cwdOf(busyId))
        .filter((cwd) => workspaceScheme(cwd) === undefined);
    const liveSessionCwds: { id: number; cwd: string }[] = [];

    for (const [key, meta] of Object.entries(sessions)) {
        if (meta.pip !== undefined) {
            continue;
        }

        const id = Number(key);
        const liveCwd = app.cwdOf(id as unknown as ConversationId);

        if (workspaceScheme(liveCwd) === undefined) {
            liveSessionCwds.push({ id, cwd: liveCwd });
        }

        if (meta.cwd !== liveCwd && workspaceScheme(meta.cwd) === undefined) {
            liveSessionCwds.push({ id, cwd: meta.cwd });
        }
    }

    // In a process of its own: a large folder, or a drive that does not answer, does not hold the server.
    const sizes = app.workerSpace.sizes(
        managedRoots.filter((root) => root.state === "verified").map((root) => root.path),
        Math.min(INVENTORY_LIMITS.maxSizesMs, maxScanMs),
        signal,
    );

    const sizeOf = async (path: string) => (await sizes).get(path) ?? { bytes: 0, truncated: true };

    const folders: WorktreeFolderEntry[] = [];
    const seenSessionWorktreePaths = new Set<string>();
    const verifiedManagedCommonDir = new Map<string, string>();
    const rootSummaries: WorktreeInventoryRootSummary[] = [];
    let totalScannedEntries = 0;

    for (const managedRoot of managedRoots) {
        const beforeCount = folders.length;

        if (managedRoot.state !== "verified") {
            if (managedRoot.kind !== "data-dir") {
                addError(
                    `Managed worktree root ${managedRoot.path} is ${managedRoot.state}: ${managedRoot.reason ?? "not accessible"}`,
                );
            }

            rootSummaries.push({ ...managedRoot, folderCount: 0 });
            continue;
        }

        let dir;

        try {
            dir = await opendir(managedRoot.path);
        } catch (error) {
            addError(`Could not list ${managedRoot.path}: ${describe(error)}`);
            rootSummaries.push({ ...managedRoot, folderCount: 0 });
            continue;
        }

        try {
            for await (const dirent of dir) {
                if (signal?.aborted || Date.now() > deadline) {
                    limits.timedOut = true;
                    break;
                }

                const name = dirent.name;
                const fullPath = join(managedRoot.path, name);
                const stat = await lstat(fullPath).catch(() => undefined);

                if (stat === undefined) {
                    addError(`Could not stat ${fullPath}.`);
                    continue;
                }

                // Pocket's own marker inside an external root is internal metadata, not an orphan folder.
                if (
                    managedRoot.kind !== "data-dir" &&
                    name === WORKTREE_ROOT_MARKER &&
                    !stat.isSymbolicLink() &&
                    stat.isFile()
                ) {
                    continue;
                }

                if (totalScannedEntries >= INVENTORY_LIMITS.maxEntries) {
                    limits.truncatedEntries = true;
                    break;
                }

                totalScannedEntries++;

                if (stat.isSymbolicLink()) {
                    folders.push({
                        name,
                        path: fullPath,
                        kind: "ambiguous",
                        ownership: { status: "unknown", hint: "Symbolic link" },
                        lastActivitySource: "unknown",
                        gitState: "not-checked",
                        eligibleForRemoval: false,
                        protectedReason: "Symlink in worktrees folder (not traversed).",
                    });
                    continue;
                }

                if (!stat.isDirectory()) {
                    folders.push({
                        name,
                        path: fullPath,
                        kind: "ambiguous",
                        ownership: {
                            status: "unknown",
                            hint: "Unexpected non-directory entry",
                        },
                        lastActivityAt: Math.round(stat.mtimeMs),
                        lastActivitySource: "folder-mtime",
                        bytes: stat.size,
                        gitState: "not-checked",
                        eligibleForRemoval: false,
                        protectedReason: "Not a managed worktree directory.",
                    });
                    continue;
                }

                let realPath: string;

                try {
                    realPath = await realNative(fullPath);
                } catch {
                    folders.push({
                        name,
                        path: fullPath,
                        kind: "ambiguous",
                        ownership: { status: "unknown" },
                        lastActivitySource: "unknown",
                        gitState: "not-checked",
                        eligibleForRemoval: false,
                        protectedReason: "Folder path could not be resolved safely.",
                    });
                    continue;
                }

                if (realPath !== fullPath) {
                    folders.push({
                        name,
                        path: fullPath,
                        kind: "ambiguous",
                        ownership: { status: "unknown" },
                        lastActivitySource: "unknown",
                        gitState: "not-checked",
                        eligibleForRemoval: false,
                        protectedReason: "Folder resolves outside managed worktrees root.",
                    });
                    continue;
                }

                const matchingSessions = sessionsByCanonical.get(realPath) ?? [];
                const gitReg = gitWorktreeByCanonical.get(realPath);

                if (matchingSessions.length > 1) {
                    seenSessionWorktreePaths.add(realPath);
                    const sized = await sizeOf(fullPath);

                    if (sized.truncated) {
                        limits.truncatedSizes = true;
                    }

                    folders.push({
                        name,
                        path: fullPath,
                        kind: "ambiguous",
                        ownership: {
                            status: "unknown",
                            hint: `Claimed by ${matchingSessions.length} sessions`,
                        },
                        lastActivityAt: Math.round(stat.mtimeMs),
                        lastActivitySource: "folder-mtime",
                        bytes: sized.bytes,
                        ...(sized.truncated ? { bytesTruncated: true } : {}),
                        gitState: "not-checked",
                        eligibleForRemoval: false,
                        protectedReason:
                            "Claimed by multiple sessions — inspect manually before removing.",
                        gitRegistered: gitReg !== undefined,
                        ...(gitReg?.entry.locked ? { gitLocked: true } : {}),
                    });
                    continue;
                }

                if (matchingSessions.length === 1) {
                    const { id, meta } = matchingSessions[0]!;
                    const worktree = meta.worktree!;

                    seenSessionWorktreePaths.add(realPath);
                    const entry = await inspectOwnedSessionFolder({
                        app,
                        id,
                        meta,
                        worktree,
                        name,
                        fullPath,
                        defaultRootPath: rootPath,
                        isDefaultRoot: managedRoot.kind === "data-dir",
                        gitReg,
                        busyCwds,
                        liveSessionCwds,
                        sizeOf,
                        deadline,
                        signal,
                        deletedByCanonical,
                        pendingByCanonical,
                        legacyPendingByName,
                        verifiedManagedCommonDir,
                    });

                    if (entry.bytesTruncated) {
                        limits.truncatedSizes = true;
                    }

                    folders.push(entry);
                    continue;
                }

                // Not owned by any live/archived session: NEVER run git inside this folder.
                const deletedMatch = deletedByCanonical.get(realPath);
                const pendingMatch =
                    pendingByCanonical.get(realPath) ??
                    (managedRoot.kind === "data-dir" ? legacyPendingByName.get(name) : undefined);
                const sized = await sizeOf(fullPath);

                if (sized.truncated) {
                    limits.truncatedSizes = true;
                }

                if (deletedMatch !== undefined) {
                    const { id, record } = deletedMatch;

                    folders.push({
                        name,
                        path: fullPath,
                        kind: "incomplete-removal",
                        ownership: {
                            status: "incomplete-removal",
                            sessionId: id,
                            ...(record.title === undefined ? {} : { title: record.title }),
                        },
                        ...(record.worktree?.branch === undefined
                            ? {}
                            : { branch: record.worktree.branch }),
                        ...(record.worktree?.source === undefined
                            ? {}
                            : { source: record.worktree.source }),
                        ...(gitReg === undefined ? {} : { repoPath: gitReg.repoPath }),
                        lastActivityAt: record.at,
                        lastActivitySource: "session",
                        bytes: sized.bytes,
                        ...(sized.truncated ? { bytesTruncated: true } : {}),
                        gitState: "not-checked",
                        eligibleForRemoval: false,
                        protectedReason:
                            record.done === undefined
                                ? "Incomplete session removal — recovers on next start."
                                : "Left behind by a previous removal — inspect manually.",
                        gitRegistered: gitReg !== undefined,
                        ...(gitReg?.entry.locked ? { gitLocked: true } : {}),
                    });
                    continue;
                }

                if (pendingMatch !== undefined) {
                    folders.push({
                        name,
                        path: fullPath,
                        kind: "pending-creation",
                        ownership: {
                            status: "pending-creation",
                            ...(pendingMatch.worktree?.branch === undefined
                                ? {}
                                : { branch: pendingMatch.worktree.branch }),
                            ...(pendingMatch.worktree?.source === undefined
                                ? {}
                                : { source: pendingMatch.worktree.source }),
                        },
                        ...(pendingMatch.worktree?.branch === undefined
                            ? {}
                            : { branch: pendingMatch.worktree.branch }),
                        ...(pendingMatch.worktree?.source === undefined
                            ? {}
                            : { source: pendingMatch.worktree.source }),
                        ...(gitReg === undefined ? {} : { repoPath: gitReg.repoPath }),
                        lastActivityAt: Math.round(stat.mtimeMs),
                        lastActivitySource: "folder-mtime",
                        bytes: sized.bytes,
                        ...(sized.truncated ? { bytesTruncated: true } : {}),
                        gitState: "not-checked",
                        eligibleForRemoval: false,
                        protectedReason:
                            "Worktree creation is in flight or was interrupted — recovers on restart.",
                        gitRegistered: gitReg !== undefined,
                        ...(gitReg?.entry.locked ? { gitLocked: true } : {}),
                    });
                    continue;
                }

                const pointer = await readDotGitPointerNoFollow(fullPath);
                const hint =
                    gitReg !== undefined
                        ? `Registered in ${gitReg.repoPath}, not owned by any Pocket session`
                        : pointer !== undefined
                          ? "Has .git worktree pointer, not linked to any Pocket session"
                          : "No Pocket session record matches this folder";

                folders.push({
                    name,
                    path: fullPath,
                    kind: "orphan",
                    ownership: { status: "unknown", hint },
                    ...(gitReg?.entry.branch === undefined ? {} : { branch: gitReg.entry.branch }),
                    ...(gitReg === undefined ? {} : { repoPath: gitReg.repoPath }),
                    lastActivityAt: Math.round(stat.mtimeMs),
                    lastActivitySource: "folder-mtime",
                    bytes: sized.bytes,
                    ...(sized.truncated ? { bytesTruncated: true } : {}),
                    gitState: "not-checked",
                    eligibleForRemoval: false,
                    protectedReason:
                        "Unowned folder — inspect manually. Pocket never deletes orphans automatically.",
                    gitRegistered: gitReg !== undefined,
                    ...(gitReg?.entry.locked ? { gitLocked: true } : {}),
                });
            }
        } catch (error) {
            addError(`Stopped listing ${managedRoot.path}: ${describe(error)}`);
        }

        rootSummaries.push({ ...managedRoot, folderCount: folders.length - beforeCount });
    }

    // No time to look at these: a row for each all the same.
    if (limits.truncatedEntries || limits.timedOut) {
        const measured = await sizes;

        for (const [canonical, [first]] of sessionsByCanonical) {
            if (first === undefined || seenSessionWorktreePaths.has(canonical)) {
                continue;
            }

            const { id, meta } = first;
            const release = await app.sessionCleanup.autoWorktreeCleanup.releaseStatus(
                id,
                meta,
                signal,
                true,
            );
            const size = measured.get(canonical);

            folders.push({
                name: basename(canonical),
                path: canonical,
                kind: "session",
                ownership: {
                    status: "session",
                    sessionId: id,
                    title: meta.title ?? "New session",
                    archived: meta.archived === true,
                    isOwner: app.config.userById(meta.createdBy ?? "")?.role === "owner",
                    ...(meta.linkedFrom === undefined ? {} : { linkedFrom: meta.linkedFrom.id }),
                },
                branch: meta.worktree!.branch,
                source: meta.worktree!.source,
                lastActivityAt: meta.updatedAt,
                lastActivitySource: "session",
                ...(size === undefined
                    ? {}
                    : {
                          bytes: size.bytes,
                          ...(size.truncated ? { bytesTruncated: true as const } : {}),
                      }),
                ...(isInUse(app, id, meta, release) ? { inUse: true as const } : {}),
                ...(release === undefined ? {} : { release }),
                gitState: "not-checked",
                eligibleForRemoval: false,
                protectedReason:
                    "The look at all of the folders took too long. Open the list again.",
            });
        }
    }

    // Reconcile session worktrees not seen under verified roots (including sessions on unavailable external roots).
    if (!limits.truncatedEntries && !limits.timedOut) {
        for (const [canonical, list] of sessionsByCanonical) {
            if (seenSessionWorktreePaths.has(canonical)) {
                continue;
            }

            let probe: { state: PathPresence; error?: unknown } | undefined;

            for (const { id, meta } of list) {
                const worktree = meta.worktree!;

                await app.managedStorage.look(worktree.path);
                const ownerRoot =
                    managedRootFor(canonical) ??
                    app.managedStorage.worktreeRootState(worktree.path);

                // If the built-in root itself failed verification, preserve legacy behavior (do not fabricate missing rows).
                if (ownerRoot?.kind === "data-dir" && rootError !== undefined) {
                    continue;
                }

                const creator =
                    meta.createdBy === undefined ? undefined : app.config.userById(meta.createdBy);
                const unavailableRoot = ownerRoot?.state === "unavailable";
                const untrustedRoot = ownerRoot?.state === "untrusted";

                if (!unavailableRoot && !untrustedRoot && probe === undefined) {
                    probe = await probePathPresence(canonical);

                    if (probe.state === "inaccessible") {
                        addError(`Could not inspect ${worktree.path}: ${describe(probe.error)}`);
                    }
                }

                const existsOnDisk = probe?.state === "present";
                const inaccessible = probe?.state === "inaccessible";
                const uncertain = unavailableRoot || untrustedRoot || existsOnDisk || inaccessible;

                folders.push({
                    name: basename(worktree.path),
                    path: worktree.path,
                    kind: uncertain ? "ambiguous" : "session",
                    ownership: {
                        status: "session",
                        sessionId: id,
                        title: meta.title ?? "New session",
                        archived: meta.archived === true,
                        ...(creator === undefined ? {} : { ownerName: creator.name }),
                        isOwner: creator?.role === "owner",
                        ...(meta.linkedFrom === undefined
                            ? {}
                            : { linkedFrom: meta.linkedFrom.id }),
                    },
                    branch: worktree.branch,
                    source: worktree.source,
                    lastActivityAt: meta.updatedAt,
                    lastActivitySource: "session",
                    ...(uncertain ? {} : { bytes: 0 }),
                    gitState: uncertain ? "not-checked" : "missing",
                    eligibleForRemoval: false,
                    protectedReason: unavailableRoot
                        ? "Worktree root is currently unavailable (drive or folder offline) — restore access before managing."
                        : untrustedRoot
                          ? "Worktree root failed managed storage verification — inspect manually."
                          : inaccessible
                            ? "Worktree folder could not be inspected — inspect manually."
                            : existsOnDisk
                              ? "Worktree path is outside managed worktrees root."
                              : "Worktree folder is missing on disk — restart recovers the session's folder.",
                    gitRegistered: gitWorktreeByCanonical.has(canonical),
                });
            }
        }
    }

    const staleRegistrations: StaleGitWorktreeEntry[] = [];

    for (const snapshot of repoSnapshots.values()) {
        // Index 0 is the repository's main worktree; only inspect linked worktrees.
        for (const wt of snapshot.worktrees.slice(1)) {
            const underRoot = isUnderAnyManagedRoot(wt.canonicalPath);
            const matchedRoot = managedRootFor(wt.canonicalPath);
            const underUnavailableRoot = matchedRoot?.state === "unavailable";
            const underUntrustedRoot = matchedRoot?.state === "untrusted";
            const sessionMatches = sessionsByCanonical.get(wt.canonicalPath) ?? [];
            const deletedMatch = deletedByCanonical.get(wt.canonicalPath);
            const pocketBranch = wt.branch?.startsWith("pocket/") === true;

            if (
                !underRoot &&
                sessionMatches.length === 0 &&
                deletedMatch === undefined &&
                !pocketBranch
            ) {
                continue;
            }

            const probe =
                underUnavailableRoot || underUntrustedRoot
                    ? undefined
                    : await probePathPresence(wt.canonicalPath);

            if (probe?.state === "inaccessible") {
                addError(
                    `Could not inspect registered worktree ${wt.path}: ${describe(probe.error)}`,
                );
            }

            const absent = probe?.state === "absent";
            const inaccessible = probe?.state === "inaccessible";
            const ownership: StaleGitWorktreeEntry["ownership"] =
                sessionMatches.length === 1
                    ? {
                          sessionId: sessionMatches[0]!.id,
                          title: sessionMatches[0]!.meta.title ?? "New session",
                          archived: sessionMatches[0]!.meta.archived === true,
                      }
                    : deletedMatch !== undefined
                      ? {
                            sessionId: deletedMatch.id,
                            ...(deletedMatch.record.title === undefined
                                ? {}
                                : { title: deletedMatch.record.title }),
                        }
                      : "unknown";

            if (wt.prunable || underUnavailableRoot || absent) {
                staleRegistrations.push({
                    repoPath: snapshot.repoPath,
                    path: wt.path,
                    ...(wt.branch === undefined ? {} : { branch: wt.branch }),
                    status: "prunable",
                    detail: underUnavailableRoot
                        ? "Managed worktree root is currently unavailable (drive or folder offline) — restore access instead of pruning."
                        : underUntrustedRoot
                          ? "Managed worktree root failed managed storage verification — inspect manually instead of pruning."
                          : inaccessible
                            ? "Worktree folder could not be inspected — inspect manually instead of pruning."
                            : wt.prunableReason
                              ? `Missing folder (${wt.prunableReason}) — inspect or prune manually with git.`
                              : "Worktree folder is missing on disk — inspect or prune manually with git.",
                    ownership,
                });
            } else if (sessionMatches.length === 0 && deletedMatch === undefined) {
                staleRegistrations.push({
                    repoPath: snapshot.repoPath,
                    path: wt.path,
                    ...(wt.branch === undefined ? {} : { branch: wt.branch }),
                    status: wt.locked ? "locked-unowned" : "unowned",
                    detail: wt.locked
                        ? `Locked in Git${wt.lockReason ? ` (${wt.lockReason})` : ""} with no Pocket session owner — inspect manually.`
                        : "Registered in Git with no Pocket session owner — inspect manually.",
                    ownership: "unknown",
                });
            }
        }
    }

    const branches: RetainedBranchEntry[] = [];

    const matchesRepo = (worktree: Worktree, snapshot: RepoSnapshot): boolean => {
        if (worktree.gitDir !== undefined) {
            return placeOf(worktree.gitDir) === snapshot.commonDir;
        }

        const source = placeOf(worktree.source);

        return source === snapshot.repoPath || isPathInside(snapshot.repoPath, source);
    };

    const resolvedReleasedSource = new Map<string, string | null>();

    const readReleasedCommonDir = async (source: string): Promise<string | null> => {
        let commonDir: string | null = null;

        if (source !== "" && isAbsolute(source) && workspaceScheme(source) === undefined) {
            if (!isManagedSource(source)) {
                commonDir = resolvedCandidateCommonDir.get(source) ?? null;
            } else {
                const abs = resolve(source);
                const canonical = placeOf(abs);

                if (abs === canonical && verifiedManagedCommonDir.has(canonical)) {
                    commonDir = verifiedManagedCommonDir.get(canonical)!;
                } else {
                    for (const [wtPath, dir] of verifiedManagedCommonDir) {
                        if (!isPathInside(wtPath, abs) || !isPathInside(wtPath, canonical)) {
                            continue;
                        }

                        try {
                            if ((await at(canonical))?.kind === "folder") {
                                let cur = canonical;

                                while (
                                    cur !== wtPath &&
                                    (await at(join(cur, ".git"))) === undefined
                                ) {
                                    cur = dirname(cur);
                                }

                                if (cur === wtPath) {
                                    commonDir = dir;
                                }
                            }
                        } catch {
                            // Fail closed on unreadable subdirectory.
                        }

                        break;
                    }
                }
            }
        }

        return commonDir;
    };

    for (const source of [
        ...pendingRecords.map(({ worktree }) => worktree?.source),
        ...[...releasedByBranch.values()].flat().map(({ meta }) => meta.worktreeReleased?.source),
    ]) {
        if (source !== undefined && !resolvedReleasedSource.has(source)) {
            resolvedReleasedSource.set(source, await readReleasedCommonDir(source));
        }
    }

    const resolveReleasedCommonDir = (source: string) => resolvedReleasedSource.get(source) ?? null;

    const findReleasedMatch = (info: RepoBranchInfo, snapshot: RepoSnapshot) => {
        const candidates =
            info.worktreePath === undefined ? releasedByBranch.get(info.branch) : undefined;

        if (
            candidates === undefined ||
            snapshot.worktrees.some((wt) => wt.branch === info.branch) ||
            pendingRecords.some(
                (p) =>
                    p.worktree?.branch === info.branch &&
                    ((p.worktree.gitDir !== undefined &&
                        placeOf(p.worktree.gitDir) === snapshot.commonDir) ||
                        (p.worktree.source !== undefined &&
                            resolveReleasedCommonDir(p.worktree.source) === snapshot.commonDir)),
            )
        ) {
            return undefined;
        }

        const matches = candidates.filter(
            ({ meta }) =>
                meta.worktreeReleased !== undefined &&
                (meta.worktreeReleased.gitDir ??
                    resolveReleasedCommonDir(meta.worktreeReleased.source)) === snapshot.commonDir,
        );

        return matches.length === 1 && matches[0]?.meta.worktreeReleased?.state === "released"
            ? matches[0]
            : undefined;
    };

    for (const snapshot of repoSnapshots.values()) {
        for (const info of snapshot.pocketBranches) {
            const byBranchRepo = (sessionsByBranch.get(info.branch) ?? []).find(
                ({ meta }) => meta.worktree !== undefined && matchesRepo(meta.worktree, snapshot),
            );
            const byCheckedOut =
                info.worktreePath === undefined
                    ? undefined
                    : sessionsByCanonical.get(info.worktreePath)?.[0];
            const sessionMatch = byBranchRepo ?? byCheckedOut;
            const deletedMatch = (deletedByBranch.get(info.branch) ?? []).find(
                ({ record }) =>
                    record.worktree !== undefined && matchesRepo(record.worktree, snapshot),
            );
            const ownerSession =
                sessionMatch ??
                (deletedMatch === undefined ? findReleasedMatch(info, snapshot) : undefined);

            if (ownerSession !== undefined) {
                let branchState: RetainedBranchEntry["state"] = "retained";

                if (info.worktreePath !== undefined) {
                    const matchedRoot = managedRootFor(info.worktreePath);

                    if (
                        matchedRoot?.state === "unavailable" ||
                        matchedRoot?.state === "untrusted"
                    ) {
                        branchState = "unknown";
                    } else {
                        const probe = await probePathPresence(info.worktreePath);

                        if (probe.state === "present") {
                            branchState = "active-worktree";
                        } else if (probe.state === "inaccessible") {
                            addError(
                                `Could not inspect branch checkout ${info.worktreePath}: ${describe(probe.error)}`,
                            );
                            branchState = "unknown";
                        }
                    }
                }

                branches.push({
                    repoPath: snapshot.repoPath,
                    branch: info.branch,
                    commit: info.commit,
                    ...(info.lastCommitAt === undefined ? {} : { lastCommitAt: info.lastCommitAt }),
                    ...(info.worktreePath === undefined ? {} : { checkedOutIn: info.worktreePath }),
                    state: branchState,
                    ...(ownerSession.meta.worktreeReleased?.branchWork === "kept" &&
                    branchState === "retained"
                        ? {
                              kept: {
                                  envLeft: ownerSession.meta.worktreeReleased.envLeft === true,
                                  ...(ownerSession.meta.worktreeReleased.kept === undefined
                                      ? {}
                                      : { why: ownerSession.meta.worktreeReleased.kept }),
                                  ...(ownerSession.meta.worktreeReleased.saved === undefined
                                      ? {}
                                      : { saved: [...ownerSession.meta.worktreeReleased.saved] }),
                              },
                          }
                        : {}),
                    ownership: {
                        status: "session",
                        sessionId: ownerSession.id,
                        title: ownerSession.meta.title ?? "New session",
                        archived: ownerSession.meta.archived === true,
                    },
                });
            } else if (deletedMatch !== undefined) {
                branches.push({
                    repoPath: snapshot.repoPath,
                    branch: info.branch,
                    commit: info.commit,
                    ...(info.lastCommitAt === undefined ? {} : { lastCommitAt: info.lastCommitAt }),
                    ...(info.worktreePath === undefined ? {} : { checkedOutIn: info.worktreePath }),
                    state: "retained",
                    ownership: {
                        status: "removed-session",
                        sessionId: deletedMatch.id,
                        ...(deletedMatch.record.title === undefined
                            ? {}
                            : { title: deletedMatch.record.title }),
                    },
                });
            } else {
                branches.push({
                    repoPath: snapshot.repoPath,
                    branch: info.branch,
                    commit: info.commit,
                    ...(info.lastCommitAt === undefined ? {} : { lastCommitAt: info.lastCommitAt }),
                    ...(info.worktreePath === undefined ? {} : { checkedOutIn: info.worktreePath }),
                    state: "unknown",
                    ownership: { status: "unknown" },
                });
            }
        }
    }

    const orderOf = (entry: WorktreeFolderEntry): number => {
        if (entry.eligibleForRemoval) {
            return 0;
        }

        if (entry.kind === "orphan" || entry.kind === "ambiguous") {
            return 1;
        }

        if (entry.kind === "incomplete-removal" || entry.kind === "pending-creation") {
            return 2;
        }

        return 3;
    };

    await addScratch(app, await sizes, folders);

    for (const folder of folders) {
        // Nothing of it was measured yet.
        if (folder.bytesTruncated === true && folder.bytes === 0) {
            delete folder.bytes;
            delete folder.bytesTruncated;
        }
    }

    folders.sort(
        (a, b) =>
            orderOf(a) - orderOf(b) ||
            (a.lastActivityAt ?? Number.MAX_SAFE_INTEGER) -
                (b.lastActivityAt ?? Number.MAX_SAFE_INTEGER) ||
            a.name.localeCompare(b.name),
    );

    let eligibleCount = 0;
    let eligibleBytes = 0;
    let eligibleBytesTruncated = false;
    let protectedCount = 0;
    let orphanCount = 0;
    let ambiguousCount = 0;
    let totalDiskBytes = 0;
    let totalDiskBytesTruncated = false;

    for (const folder of folders) {
        if (folder.bytes !== undefined) {
            totalDiskBytes += folder.bytes;
        }

        if (folder.bytesTruncated) {
            totalDiskBytesTruncated = true;
        }

        if (folder.eligibleForRemoval) {
            eligibleCount++;
            eligibleBytes += folder.bytes ?? 0;

            if (folder.bytesTruncated) {
                eligibleBytesTruncated = true;
            }
        } else {
            protectedCount++;
        }

        if (folder.kind === "orphan") {
            orphanCount++;
        } else if (folder.kind === "ambiguous") {
            ambiguousCount++;
        }
    }

    const liveBranchCount = branches.filter((b) => b.state === "active-worktree").length;
    const leftoverBranchCount = branches.filter((b) => b.state === "retained").length;

    return {
        scannedAt,
        rootPath,
        ...(rootError === undefined ? {} : { rootError }),
        roots: rootSummaries,
        folders,
        staleRegistrations,
        branches,
        repos,
        summary: {
            folderCount: folders.length,
            eligibleCount,
            eligibleBytes,
            eligibleBytesTruncated,
            protectedCount,
            orphanCount,
            ambiguousCount,
            totalDiskBytes,
            totalDiskBytesTruncated,
            staleRegistrationCount: staleRegistrations.length,
            leftoverBranchCount,
            liveBranchCount,
        },
        limits,
        errors,
    };
}

async function inspectOwnedSessionFolder(params: {
    app: PocketApp;
    id: number;
    meta: SessionMeta;
    worktree: Worktree;
    name: string;
    fullPath: string;
    defaultRootPath: string;
    isDefaultRoot: boolean;
    gitReg: { repoPath: string; commonDir: string; entry: PorcelainWorktree } | undefined;
    busyCwds: readonly string[];
    liveSessionCwds: readonly { id: number; cwd: string }[];
    sizeOf: (path: string) => Promise<Size>;
    deadline: number;
    signal?: AbortSignal;
    deletedByCanonical: ReadonlyMap<string, { id: number; record: RemovedSession }>;
    pendingByCanonical: ReadonlyMap<string, PendingWorktreeRecord>;
    legacyPendingByName: ReadonlyMap<string, PendingWorktreeRecord>;
    verifiedManagedCommonDir: Map<string, string>;
}): Promise<WorktreeFolderEntry> {
    const {
        app,
        id,
        meta,
        worktree,
        name,
        fullPath,
        defaultRootPath,
        isDefaultRoot,
        gitReg,
        busyCwds,
        liveSessionCwds,
        sizeOf,
        deadline,
        signal,
        deletedByCanonical,
        pendingByCanonical,
        legacyPendingByName,
        verifiedManagedCommonDir,
    } = params;
    const convId = id as unknown as ConversationId;
    const creator = meta.createdBy === undefined ? undefined : app.config.userById(meta.createdBy);
    const ownership: WorktreeFolderOwnership = {
        status: "session",
        sessionId: id,
        title: meta.title ?? "New session",
        archived: meta.archived === true,
        ...(creator === undefined ? {} : { ownerName: creator.name }),
        isOwner: creator?.role === "owner",
        ...(meta.linkedFrom === undefined ? {} : { linkedFrom: meta.linkedFrom.id }),
    };

    // Verify managedStorage pin before trusting folder for git commands.
    let verifiedFolder: string | undefined;

    await app.managedStorage.look(worktree.path);

    try {
        verifiedFolder = app.managedStorage.worktreeFolder(worktree.path);
    } catch {
        verifiedFolder = undefined;
    }

    const sized = await sizeOf(fullPath);

    if (verifiedFolder !== fullPath) {
        return {
            name,
            path: fullPath,
            kind: "ambiguous",
            ownership,
            branch: worktree.branch,
            source: worktree.source,
            ...(gitReg === undefined ? {} : { repoPath: gitReg.repoPath }),
            lastActivityAt: meta.updatedAt,
            lastActivitySource: "session",
            bytes: sized.bytes,
            ...(sized.truncated ? { bytesTruncated: true } : {}),
            gitState: "not-checked",
            eligibleForRemoval: false,
            protectedReason: "Worktree folder identity could not be verified by managed storage.",
            gitRegistered: gitReg !== undefined,
            ...(gitReg?.entry.locked ? { gitLocked: true } : {}),
        };
    }

    const tree = app.conversationsOf(convId);
    const treeIds = new Set(tree.map(Number));
    let unknown = false;

    /** What does not answer may be in this worktree, or not. */
    const answered = <T>(look: () => T): T | undefined => {
        try {
            return look();
        } catch {
            unknown = true;

            return undefined;
        }
    };

    const inside = (cwd: string) => answered(() => inWorktree(worktree, cwd)) === true;
    const busy = tree.some((each) => app.isBusy(each)) || busyCwds.some(inside);
    const backgroundState =
        meta.archived === true && !busy
            ? await liveBackgroundTaskState(app, convId, {
                  interrupted: () => signal?.aborted === true || Date.now() > deadline,
              })
            : "none";
    const sharedWith = liveSessionCwds.find((other) => !treeIds.has(other.id) && inside(other.cwd));
    const inFlight = answered(() => app.commands.isWorktreeInFlight(worktree));
    const locks = await inspectGitLocks(fullPath, gitReg?.commonDir ?? worktree.gitDir);

    if (
        locks.validPointer &&
        gitReg !== undefined &&
        !gitReg.entry.bare &&
        !gitReg.entry.prunable &&
        locks.commonDir === gitReg.commonDir
    ) {
        verifiedManagedCommonDir.set(fullPath, gitReg.commonDir);
    }

    const gitLocked = locks.locked || gitReg?.entry.locked === true;
    const lockReason = locks.lockReason ?? gitReg?.entry.lockReason;
    let detached = gitReg?.entry.detached === true;
    let status: GitStatusInspection;

    if (!locks.validPointer) {
        status = {
            state: "unknown",
            hasIgnored: false,
            hasIgnoredEnv: false,
            hasUntracked: false,
            hasTrackedChanges: false,
            detail: "Worktree .git pointer could not be verified safely.",
        };
    } else {
        if (!detached && gitReg === undefined) {
            const sym = await git(fullPath, ["symbolic-ref", "-q", "HEAD"], {
                safeReadOnly: true,
                allowExit: [1],
                timeoutMs: INVENTORY_LIMITS.gitTimeoutMs,
                signal,
            }).catch(() => undefined);

            if (sym !== undefined && sym.trim() === "") {
                detached = true;
            }
        }

        status = await inspectWorktreeGitStatus(fullPath, { signal });
    }

    const gitState: WorktreeGitState = gitLocked ? "locked" : detached ? "detached" : status.state;

    const release = await app.sessionCleanup.autoWorktreeCleanup.releaseStatus(id, meta, signal);
    const inUse = isInUse(app, id, meta, release);
    let protectedReason: string | undefined;

    if (deletedByCanonical.has(fullPath)) {
        protectedReason = "Held by an incomplete removal record.";
    } else if (
        pendingByCanonical.has(fullPath) ||
        (isDefaultRoot && legacyPendingByName.has(name)) ||
        hasPendingWorktreeFile(app.dataDir, fullPath, defaultRootPath)
    ) {
        protectedReason = "Worktree creation record is still pending.";
    } else if (meta.archived !== true) {
        protectedReason = "Session is active (archive it first).";
    } else if (busy) {
        protectedReason = "Pi is working in this worktree.";
    } else if (backgroundState === "live") {
        protectedReason = "Session has active background tasks.";
    } else if (backgroundState !== "none") {
        protectedReason = "Could not verify background tasks.";
    } else if (inFlight !== undefined) {
        protectedReason =
            inFlight === "removing"
                ? "Worktree is currently being removed."
                : inFlight === "moving"
                  ? "A session is moving into this worktree."
                  : "A session is being created in this worktree.";
    } else if (sharedWith !== undefined) {
        protectedReason = "Another session works in this worktree.";
    } else if (unknown) {
        protectedReason =
            "The folder of another session does not answer, and may be in this worktree.";
    } else if (!locks.validPointer) {
        protectedReason = "Worktree .git metadata could not be verified safely.";
    } else if (gitLocked) {
        protectedReason = lockReason
            ? `Locked in Git (${lockReason}).`
            : "Worktree is locked in Git.";
    } else if (locks.busyLock !== undefined) {
        protectedReason = `Git operation in progress (${locks.busyLock}).`;
    } else if (detached) {
        protectedReason = "HEAD is detached — commits may not be on a branch.";
    } else if (status.state === "changes") {
        protectedReason = "Has uncommitted changes.";
    } else if (status.state === "untracked") {
        protectedReason = "Has untracked files.";
    } else if (status.state === "ignored-env") {
        protectedReason = "Has an ignored .env file.";
    } else if (status.state === "unknown") {
        protectedReason = status.detail
            ? `Could not verify Git status: ${status.detail}`
            : "Could not verify Git status.";
    }

    return {
        name,
        path: fullPath,
        kind: "session",
        ownership,
        branch: worktree.branch,
        source: worktree.source,
        ...(gitReg === undefined ? {} : { repoPath: gitReg.repoPath }),
        lastActivityAt: meta.updatedAt,
        lastActivitySource: "session",
        bytes: sized.bytes,
        ...(sized.truncated ? { bytesTruncated: true } : {}),
        gitState,
        ...(release === undefined ? {} : { release }),
        ...(inUse ? { inUse: true as const } : {}),
        eligibleForRemoval: protectedReason === undefined,
        ...(protectedReason === undefined ? {} : { protectedReason }),
        gitRegistered: gitReg !== undefined,
        ...(gitLocked ? { gitLocked: true } : {}),
    };
}

/** Whether a worker works, waits for something, or is not finished yet. */
function isInUse(
    app: PocketApp,
    id: number,
    meta: SessionMeta,
    release: WorktreeReleaseStatus | undefined,
): boolean {
    return (
        meta.linkedFrom !== undefined &&
        meta.archived !== true &&
        meta.worktreeKept === undefined &&
        app.config.worktreeCleanupOnComplete &&
        (app
            .conversationsOf(id as unknown as ConversationId)
            .some((conversation) => app.isBusy(conversation)) ||
            release === undefined ||
            "notReleased" in release)
    );
}

/** Add what each worker has in its scratch folder: to its worktree, or as a line of its own when it has none. */
async function addScratch(
    app: PocketApp,
    sizes: Map<string, Size>,
    folders: WorktreeFolderEntry[],
): Promise<void> {
    for (const [path, { bytes, truncated }] of sizes) {
        const name = basename(path);
        const id = String(Number(name)) === name ? Number(name) : -1;

        // One that is on its way out is not there any more.
        if (
            dirname(path) !== app.workerSpace.root ||
            (name.startsWith(".gone-") && (await app.workerSpace.isOurs(name)))
        ) {
            continue;
        }

        const own = folders.find(
            ({ kind, ownership }) =>
                kind === "session" && ownership.status === "session" && ownership.sessionId === id,
        );

        if (own !== undefined) {
            own.bytes = (own.bytes ?? 0) + bytes;
            own.scratchBytes = bytes;

            if (truncated) {
                own.bytesTruncated = true;
            }

            continue;
        }

        const meta = app.sessionMeta(id as unknown as ConversationId);
        const release = await app.sessionCleanup.autoWorktreeCleanup.scratchStatus(id);

        folders.push({
            name: `Scratch folder ${name}`,
            path,
            kind: "scratch",
            ownership:
                meta === undefined
                    ? { status: "unknown", hint: "Its session was removed" }
                    : {
                          status: "session",
                          sessionId: id,
                          title: meta.title ?? "New session",
                          archived: meta.archived === true,
                          isOwner: app.config.userById(meta.createdBy ?? "")?.role === "owner",
                          ...(meta.linkedFrom === undefined
                              ? {}
                              : { linkedFrom: meta.linkedFrom.id }),
                      },
            ...(meta === undefined ? {} : { lastActivityAt: meta.updatedAt }),
            lastActivitySource: meta === undefined ? "unknown" : "session",
            bytes,
            ...(truncated ? { bytesTruncated: true } : {}),
            scratchBytes: bytes,
            ...(app.workerSpace.staysBecause(id) === undefined ? {} : { unsaved: id }),
            ...(release === undefined ? { inUse: true as const } : { release }),
            gitState: "not-checked",
            eligibleForRemoval: false,
            protectedReason:
                app.workerSpace.staysBecause(id) ??
                "Its scratch folder goes by itself once the worker is finished and nothing uses it.",
        });
    }
}
