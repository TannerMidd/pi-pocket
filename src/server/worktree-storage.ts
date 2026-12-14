/**
 * Drive-aware managed worktree storage foundations: canonical project resolution, safe destination
 * root selection (project volume or explicit launch-time override, never silent system-drive
 * fallback), bounded checkout capacity estimation, concurrent add space accounting, and read-only
 * preflight/preview.
 *
 * Stage 1 foundation module: all preview and selection helpers here are strictly read-only and
 * never create directories or mutate config/registry files.
 */
import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import {
    accessSync,
    type BigIntStats,
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    openSync,
    readSync,
    realpathSync,
    type StatFsOptions,
    statfsSync,
} from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { describe } from "./errors.ts";
import { git } from "./git.ts";
import { openNoFollow } from "./no-follow.ts";
import { workspaceScheme } from "./paths.ts";

/** Prefix for dedicated profile-isolated worktree roots outside `<dataDir>/worktrees`. */
export const WORKTREE_ROOT_PREFIX = ".pi-pocket-worktrees-";
/** Ownership marker placed inside each external managed worktree root. */
export const WORKTREE_ROOT_MARKER = ".pi-pocket-worktrees.json";
/** Profile-owned registry file stored inside `<dataDir>`. */
export const WORKTREE_ROOT_REGISTRY = "worktree-roots.json";

/** Upper bound on registered external worktree roots per profile. */
export const MAX_MANAGED_WORKTREE_ROOTS = 64;
const MAX_REGISTRY_BYTES = 64 * 1024;
const MAX_MARKER_BYTES = 4 * 1024;

/** Matches `MAX_COPIED_BYTES` and `MAX_INCLUDE_BYTES` in `worktrees.ts`. */
export const MAX_WORKTREE_COPIED_BYTES = 50 * 1024 * 1024;
const MAX_INCLUDE_BYTES = 64 * 1024;
const MAX_INCLUDE_LINES = 2_000;

/** Minimum free-space reserve kept on the destination volume after checkout. */
export const MIN_HEADROOM_BYTES = 256 * 1024 * 1024;
/** Proportional headroom margin added to estimated checkout bytes (metadata, temp files, slack). */
export const HEADROOM_RATIO = 0.25;
/** Advisory warning threshold when remaining space after checkout is tight for builds/deps. */
export const LOW_SPACE_WARNING_FLOOR_BYTES = 1024 * 1024 * 1024;

export const MAX_ESTIMATE_TRACKED_FILES = 200_000;
export const MAX_ESTIMATE_UNTRACKED_FILES = 20_000;
export const MAX_ESTIMATE_MODIFIED_FILES = 2_000;
export const DEFAULT_ESTIMATE_TIMEOUT_MS = 5_000;

const MIN_ALLOC_UNIT = 4096;
const MAX_ALLOC_UNIT = 16_384;
const MAX_ANCESTOR_STEPS = 64;

export type WorktreeRootMode = "data-dir" | "project-volume" | "override";

export type ManagedWorktreeRootRecord = {
    path: string;
    rootId: string;
    token: string;
    kind: "project-volume" | "override";
    createdAt: number;
};

export type WorktreeRootRegistry = {
    version: 1;
    profileId: string;
    roots: ManagedWorktreeRootRecord[];
};

export type WorktreeRootMarker = {
    version: 1;
    profileId: string;
    dataPath: string;
    token: string;
    kind: "project-volume" | "override";
    createdAt: number;
};

export type StatFsSnapshot = {
    bsize: bigint;
    bavail: bigint;
    blocks?: bigint;
};

export type VolumeInfo = {
    dev: bigint;
    volumeKey: string;
    availableBytes: number;
    allocUnit: number;
    totalBytes?: number;
};

/** Injectable filesystem primitives for deterministic cross-device, permission, and low-space tests. */
export type WorktreeStorageFsOps = {
    lstatSync?: (target: string) => BigIntStats | undefined;
    realpathSync?: (target: string) => string;
    accessWritableSync?: (target: string) => boolean;
    statfsSync?: (target: string) => StatFsSnapshot | undefined;
    readMarkerSync?: (markerPath: string) => string | undefined;
    platform?: NodeJS.Platform;
    getuid?: () => number;
};

export type ResolvedWorktreeProject = {
    sourceCwd: string;
    sourceTop: string;
    within: string;
    commonDir: string;
    head: string;
    mainCheckout: string;
    isLinkedWorktree: boolean;
};

export type ProjectResolution =
    | { ok: true; project: ResolvedWorktreeProject }
    | {
          ok: false;
          status: "remote" | "not-repo" | "no-commits" | "blocked";
          code: "remote-workspace" | "not-git-repo" | "no-commits" | "missing-folder" | "git-error";
          reason: string;
      };

export type PlacementBlockCode =
    | "remote-workspace"
    | "not-git-repo"
    | "no-commits"
    | "missing-folder"
    | "git-error"
    | "invalid-data-dir"
    | "unverified-volume"
    | "unverified-space"
    | "override-invalid"
    | "override-unavailable"
    | "override-overlap"
    | "no-safe-volume-root"
    | "root-not-writable"
    | "untrusted-existing-root"
    | "root-limit-reached"
    | "estimate-failed"
    | "insufficient-space";

export type ExternalRootVerification =
    | { ok: true; marker: WorktreeRootMarker; stat: BigIntStats }
    | { ok: false; reason: string; code: "missing" | "changed" | "untrusted" };

export type RootSelection =
    | {
          ok: true;
          mode: WorktreeRootMode;
          rootPath: string;
          parentPath: string;
          exists: boolean;
          volume: VolumeInfo;
          sameVolumeAsProject: boolean;
          registered?: ManagedWorktreeRootRecord;
      }
    | {
          ok: false;
          code: PlacementBlockCode;
          reason: string;
          guidance: string[];
      };

export type WorktreeSizeEstimate = {
    estimatedBytes: number;
    breakdown: {
        trackedBytes: number;
        modifiedBytes: number;
        untrackedBytes: number;
        includeBytes: number;
    };
    trackedFiles: number;
    untrackedSkippedCount: number;
    truncated: boolean;
    caveats: string[];
};

export type WorktreePlacementPreview = {
    ok: boolean;
    status: "ready" | "low-space" | "blocked" | "not-repo" | "no-commits" | "remote";
    placement?: {
        mode: WorktreeRootMode;
        rootPath: string;
        exists: boolean;
        volumeKey: string;
        sameVolumeAsProject: boolean;
        projectRoot: string;
    };
    space?: {
        availableBytes: number;
        effectiveAvailableBytes: number;
        inFlightReservedBytes: number;
        estimatedBytes: number;
        headroomBytes: number;
        requiredBytes: number;
        remainingAfterBytes: number;
        lowSpaceWarning: boolean;
        breakdown: WorktreeSizeEstimate["breakdown"];
        trackedFiles: number;
        truncated: boolean;
        caveats: string[];
    };
    code?: PlacementBlockCode;
    reason?: string;
    guidance?: string[];
};

export type SelectWorktreeRootInput = {
    dataDir: string;
    project: Pick<ResolvedWorktreeProject, "mainCheckout" | "sourceTop" | "commonDir">;
    overrideDir?: string;
    registry?: WorktreeRootRegistry | null;
    fsOps?: WorktreeStorageFsOps;
};

export type EstimateWorktreeOptions = {
    allocUnit?: number;
    maxTrackedFiles?: number;
    maxUntrackedFiles?: number;
    maxModifiedFiles?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
};

export type PreviewWorktreeInput = {
    cwd: string;
    dataDir: string;
    overrideDir?: string;
    registry?: WorktreeRootRegistry | null;
    ledger?: WorktreeSpaceLedger;
    fsOps?: WorktreeStorageFsOps;
    estimateOptions?: EstimateWorktreeOptions;
};

function defaultLstat(target: string): BigIntStats | undefined {
    return lstatSync(target, { bigint: true, throwIfNoEntry: false });
}

function defaultRealpath(target: string): string {
    return realpathSync.native(target);
}

function defaultAccessWritable(target: string): boolean {
    try {
        accessSync(target, constants.W_OK | constants.X_OK);

        return true;
    } catch {
        return false;
    }
}

function defaultStatfs(target: string): StatFsSnapshot | undefined {
    try {
        const stats = statfsSync(target, { bigint: true } as StatFsOptions & { bigint: true });

        return {
            bsize: stats.bsize,
            bavail: stats.bavail,
            blocks: stats.blocks,
        };
    } catch {
        return undefined;
    }
}

function readSmallSyncNoFollow(filePath: string, maxBytes: number): string | undefined {
    const stat = lstatSync(filePath, { throwIfNoEntry: false });

    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) {
        return undefined;
    }

    let fd: number | undefined;

    try {
        if (realpathSync.native(filePath) !== filePath) {
            return undefined;
        }

        const flags =
            constants.O_RDONLY |
            (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);

        fd = openSync(filePath, flags);
        const fstat = fstatSync(fd);

        if (!fstat.isFile() || fstat.size > maxBytes) {
            return undefined;
        }

        const buf = Buffer.alloc(fstat.size);
        const bytesRead = readSync(fd, buf, 0, fstat.size, 0);

        return buf.subarray(0, bytesRead).toString("utf8");
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) {
            closeSync(fd);
        }
    }
}

function defaultReadMarkerSync(markerPath: string): string | undefined {
    return readSmallSyncNoFollow(markerPath, MAX_MARKER_BYTES);
}

function resolveFsOps(fsOps?: WorktreeStorageFsOps) {
    return {
        lstatSync: fsOps?.lstatSync ?? defaultLstat,
        realpathSync: fsOps?.realpathSync ?? defaultRealpath,
        accessWritableSync: fsOps?.accessWritableSync ?? defaultAccessWritable,
        statfsSync: fsOps?.statfsSync ?? defaultStatfs,
        readMarkerSync: fsOps?.readMarkerSync ?? defaultReadMarkerSync,
        platform: fsOps?.platform ?? process.platform,
        getuid:
            fsOps?.getuid ??
            (typeof process.getuid === "function" ? () => process.getuid!() : undefined),
    };
}

/** Deterministic 12-hex profile identifier derived from `canonicalDataDir` (read-only safe). */
export function profileTagForDataDir(canonicalDataDir: string): string {
    return createHash("sha256").update(canonicalDataDir, "utf8").digest("hex").slice(0, 12);
}

/** Dedicated profile-isolated external root directory name. */
export function externalWorktreeRootName(canonicalDataDir: string): string {
    return `${WORKTREE_ROOT_PREFIX}${profileTagForDataDir(canonicalDataDir)}`;
}

/** Conservative path comparison for overlap rejection (never used to grant access). */
function comparePath(target: string, platform: NodeJS.Platform): string {
    return platform === "win32" || platform === "darwin"
        ? target.normalize("NFC").toLowerCase()
        : target;
}

export function isSameOrInside(
    root: string,
    candidate: string,
    platform: NodeJS.Platform = process.platform,
): boolean {
    const a = comparePath(root, platform);
    const b = comparePath(candidate, platform);

    if (a === b) {
        return true;
    }

    const slash = platform === "win32" ? "\\" : "/";
    const prefix = a.endsWith(slash) || a.endsWith("/") ? a : a + slash;

    return b.startsWith(prefix);
}

function pathsOverlap(a: string, b: string, platform: NodeJS.Platform): boolean {
    return isSameOrInside(a, b, platform) || isSameOrInside(b, a, platform);
}

function ambiguousWindowsPath(path: string, platform: NodeJS.Platform): boolean {
    return (
        platform === "win32" &&
        (path.startsWith("\\\\") || path.slice(2).includes(":") || /[. ](?:\\|$)/u.test(path))
    );
}

function safeBigIntBytes(blocks: bigint, bsize: bigint): number | undefined {
    if (blocks < 0n || bsize <= 0n) {
        return undefined;
    }

    const total = blocks * bsize;

    if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
        return Number.MAX_SAFE_INTEGER;
    }

    return Number(total);
}

function clampAllocUnit(bsize: bigint): number {
    if (bsize <= 0n) {
        return MIN_ALLOC_UNIT;
    }

    const num = bsize > BigInt(MAX_ALLOC_UNIT) ? MAX_ALLOC_UNIT : Number(bsize);

    return Math.max(MIN_ALLOC_UNIT, num);
}

export function alignToBlock(bytes: number, allocUnit = MIN_ALLOC_UNIT): number {
    if (bytes <= 0) {
        return 0;
    }

    const unit = Math.max(MIN_ALLOC_UNIT, Math.min(MAX_ALLOC_UNIT, Math.floor(allocUnit)));

    return Math.ceil(bytes / unit) * unit;
}

/**
 * Inspect filesystem device identity and available bytes for an existing path.
 * Returns `undefined` if the path cannot be stat'd, has an unverifiable device ID (`0n`),
 * or `statfs` fails.
 */
export function readVolumeInfo(
    targetPath: string,
    fsOps?: WorktreeStorageFsOps,
): VolumeInfo | undefined {
    const ops = resolveFsOps(fsOps);
    const stat = ops.lstatSync(targetPath);

    if (stat === undefined || stat.dev === 0n) {
        return undefined;
    }

    const fsStats = ops.statfsSync(targetPath);

    if (fsStats === undefined) {
        return undefined;
    }

    const availableBytes = safeBigIntBytes(fsStats.bavail, fsStats.bsize);

    if (availableBytes === undefined) {
        return undefined;
    }

    const totalBytes =
        fsStats.blocks === undefined ? undefined : safeBigIntBytes(fsStats.blocks, fsStats.bsize);

    return {
        dev: stat.dev,
        volumeKey: `dev:${stat.dev.toString()}`,
        availableBytes,
        allocUnit: clampAllocUnit(fsStats.bsize),
        ...(totalBytes === undefined ? {} : { totalBytes }),
    };
}

function validToken(value: unknown): value is string {
    return typeof value === "string" && /^[0-9a-f]{32,128}$/i.test(value);
}

function timingSafeHexEqual(a: string, b: string): boolean {
    if (a.length !== b.length) {
        return false;
    }

    return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function parseRegistryJson(
    raw: string,
    expectedProfileId: string,
): WorktreeRootRegistry | undefined {
    let parsed: unknown;

    try {
        parsed = JSON.parse(raw);
    } catch {
        return undefined;
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return undefined;
    }

    const obj = parsed as Record<string, unknown>;

    if (obj.version !== 1 || obj.profileId !== expectedProfileId || !Array.isArray(obj.roots)) {
        return undefined;
    }

    const roots: ManagedWorktreeRootRecord[] = [];
    const seen = new Set<string>();

    for (const entry of obj.roots) {
        if (roots.length >= MAX_MANAGED_WORKTREE_ROOTS) {
            break;
        }

        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
            continue;
        }

        const rec = entry as Record<string, unknown>;

        if (
            typeof rec.path !== "string" ||
            !isAbsolute(rec.path) ||
            typeof rec.rootId !== "string" ||
            !/^[1-9]\d*:[1-9]\d*:\d+$/.test(rec.rootId) ||
            !validToken(rec.token) ||
            (rec.kind !== "project-volume" && rec.kind !== "override") ||
            typeof rec.createdAt !== "number" ||
            !Number.isFinite(rec.createdAt)
        ) {
            continue;
        }

        if (seen.has(rec.path)) {
            continue;
        }

        seen.add(rec.path);
        roots.push({
            path: rec.path,
            rootId: rec.rootId,
            token: rec.token,
            kind: rec.kind,
            createdAt: rec.createdAt,
        });
    }

    return { version: 1, profileId: expectedProfileId, roots };
}

/** Read-only load of `<canonicalDataDir>/worktree-roots.json`, bounded and fail-closed. */
export function readWorktreeRootRegistry(
    canonicalDataDir: string,
): WorktreeRootRegistry | undefined {
    const file = join(canonicalDataDir, WORKTREE_ROOT_REGISTRY);
    const raw = readSmallSyncNoFollow(file, MAX_REGISTRY_BYTES);

    if (raw === undefined) {
        return undefined;
    }

    return parseRegistryJson(raw, profileTagForDataDir(canonicalDataDir));
}

function parseMarkerJson(raw: string): WorktreeRootMarker | undefined {
    let parsed: unknown;

    try {
        parsed = JSON.parse(raw);
    } catch {
        return undefined;
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return undefined;
    }

    const obj = parsed as Record<string, unknown>;

    if (
        obj.version !== 1 ||
        typeof obj.profileId !== "string" ||
        typeof obj.dataPath !== "string" ||
        !isAbsolute(obj.dataPath) ||
        !validToken(obj.token) ||
        (obj.kind !== "project-volume" && obj.kind !== "override") ||
        typeof obj.createdAt !== "number" ||
        !Number.isFinite(obj.createdAt)
    ) {
        return undefined;
    }

    return {
        version: 1,
        profileId: obj.profileId,
        dataPath: obj.dataPath,
        token: obj.token,
        kind: obj.kind,
        createdAt: obj.createdAt,
    };
}

function isPersistentId(id: string): boolean {
    return /^[1-9]\d*:[1-9]\d*:[1-9]\d*$/.test(id);
}

/**
 * Verify an existing external worktree root against its registry record, ownership marker,
 * realpath confinement, owner UID (Unix), and persistent device/inode/birth identity.
 */
export function verifyExternalWorktreeRoot(
    rootPath: string,
    canonicalDataDir: string,
    record: ManagedWorktreeRootRecord,
    fsOps?: WorktreeStorageFsOps,
): ExternalRootVerification {
    const ops = resolveFsOps(fsOps);

    if (record.path !== rootPath) {
        return {
            ok: false,
            code: "untrusted",
            reason: "Registry path does not match target root.",
        };
    }

    const stat = ops.lstatSync(rootPath);

    if (stat === undefined) {
        return { ok: false, code: "missing", reason: "Registered worktree root is not present." };
    }

    if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return {
            ok: false,
            code: "changed",
            reason: "Managed worktree root is not a real directory.",
        };
    }

    let realRoot: string;

    try {
        realRoot = ops.realpathSync(rootPath);
    } catch {
        return {
            ok: false,
            code: "changed",
            reason: "Managed worktree root path could not be resolved safely.",
        };
    }

    if (realRoot !== rootPath) {
        return {
            ok: false,
            code: "changed",
            reason: "Managed worktree root resolves through a symlink or alias.",
        };
    }

    if (ops.platform !== "win32" && ops.getuid !== undefined) {
        const myUid = BigInt(ops.getuid());

        if (stat.uid !== myUid) {
            return {
                ok: false,
                code: "untrusted",
                reason: "Managed worktree root is not owned by the current user.",
            };
        }

        if ((stat.mode & 0o022n) !== 0n) {
            return {
                ok: false,
                code: "untrusted",
                reason: "Managed worktree root is writable by group or others.",
            };
        }
    }

    const [recDev, recIno, recBirth] = record.rootId.split(":");

    if (stat.dev.toString() !== recDev || stat.ino.toString() !== recIno) {
        return {
            ok: false,
            code: "changed",
            reason: "Managed worktree root directory identity changed.",
        };
    }

    if (isPersistentId(record.rootId) && stat.birthtimeNs.toString() !== recBirth) {
        return {
            ok: false,
            code: "changed",
            reason: "Managed worktree root was replaced by a different directory.",
        };
    }

    const markerRaw = ops.readMarkerSync(join(rootPath, WORKTREE_ROOT_MARKER));

    if (markerRaw === undefined) {
        return {
            ok: false,
            code: "untrusted",
            reason: "Managed worktree root is missing its Pocket ownership marker.",
        };
    }

    const marker = parseMarkerJson(markerRaw);
    const expectedProfile = profileTagForDataDir(canonicalDataDir);

    if (
        marker === undefined ||
        marker.profileId !== expectedProfile ||
        marker.dataPath !== canonicalDataDir ||
        !timingSafeHexEqual(marker.token, record.token)
    ) {
        return {
            ok: false,
            code: "untrusted",
            reason: "Managed worktree root belongs to another profile or has an invalid marker.",
        };
    }

    return { ok: true, marker, stat };
}

function realStrict(target: string, realpathFn: (p: string) => string): string | undefined {
    try {
        return realpathFn(target);
    } catch {
        return undefined;
    }
}

function parseFirstMainWorktree(porcelain: string): { path: string; bare: boolean } | undefined {
    let path: string | undefined;
    let bare = false;

    for (const rawLine of porcelain.replace(/\r\n/g, "\n").split("\n")) {
        const line = rawLine.trimEnd();

        if (line === "") {
            if (path !== undefined) {
                return { path, bare };
            }

            continue;
        }

        if (line.startsWith("worktree ")) {
            if (path !== undefined) {
                return { path, bare };
            }

            path = line.slice("worktree ".length);
        } else if (line === "bare") {
            bare = true;
        }
    }

    return path === undefined ? undefined : { path, bare };
}

/**
 * Resolve `cwd` (including subfolders, symlinks, linked worktrees, and repeated forks) to its
 * canonical git repository context and main checkout, strictly read-only.
 */
export async function resolveWorktreeProject(
    cwd: string,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ProjectResolution> {
    if (workspaceScheme(cwd) !== undefined) {
        return {
            ok: false,
            status: "remote",
            code: "remote-workspace",
            reason: "Remote workspaces do not support worktrees.",
        };
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_ESTIMATE_TIMEOUT_MS;
    const signal = options.signal;
    const sourceCwd = realStrict(cwd, defaultRealpath);

    if (sourceCwd === undefined) {
        return {
            ok: false,
            status: "blocked",
            code: "missing-folder",
            reason: "The selected folder does not exist or cannot be accessed.",
        };
    }

    const stat = lstatSync(sourceCwd, { throwIfNoEntry: false });

    if (stat === undefined || !stat.isDirectory()) {
        return {
            ok: false,
            status: "blocked",
            code: "missing-folder",
            reason: "The selected path is not a folder.",
        };
    }

    let sourceTop: string | undefined;
    let within = "";
    let commonDir: string | undefined;
    let head: string | undefined;

    try {
        const out = await git(
            sourceCwd,
            [
                "rev-parse",
                "--show-toplevel",
                "--show-prefix",
                "--git-common-dir",
                "--verify",
                "HEAD",
            ],
            { safeReadOnly: true, timeoutMs, signal },
        );
        const lines = out.replace(/\r\n/g, "\n").split("\n");

        if (lines.length >= 4 && lines[0]!.trim() !== "" && lines[3]!.trim() !== "") {
            sourceTop = realStrict(lines[0]!.trim(), defaultRealpath);
            within = lines[1]!.trim();
            commonDir = realStrict(resolve(sourceCwd, lines[2]!.trim()), defaultRealpath);
            head = lines[3]!.trim();
        }
    } catch {
        // Distinguish "not a git repository" from "no commits yet".
    }

    if (sourceTop === undefined || commonDir === undefined || head === undefined) {
        try {
            const top = await git(sourceCwd, ["rev-parse", "--show-toplevel"], {
                safeReadOnly: true,
                timeoutMs,
                signal,
            });

            if (top.trim() !== "") {
                return {
                    ok: false,
                    status: "no-commits",
                    code: "no-commits",
                    reason: "The repository has no commits yet: commit once, then try again.",
                };
            }
        } catch {
            return {
                ok: false,
                status: "not-repo",
                code: "not-git-repo",
                reason: "This folder is not in a git repository, so it cannot have a worktree.",
            };
        }

        return {
            ok: false,
            status: "blocked",
            code: "git-error",
            reason: "Could not inspect this git repository.",
        };
    }

    let mainCheckout = sourceTop;

    try {
        const list = await git(sourceTop, ["worktree", "list", "--porcelain"], {
            safeReadOnly: true,
            timeoutMs,
            signal,
        });
        const first = parseFirstMainWorktree(list);

        if (first !== undefined && !first.bare) {
            const canonicalMain = realStrict(first.path, defaultRealpath);

            if (canonicalMain !== undefined) {
                const mainStat = lstatSync(canonicalMain, { throwIfNoEntry: false });

                if (mainStat !== undefined && mainStat.isDirectory()) {
                    mainCheckout = canonicalMain;
                }
            }
        }
    } catch {
        // Fall back to `sourceTop` if `worktree list` fails on an unusual git setup.
    }

    return {
        ok: true,
        project: {
            sourceCwd,
            sourceTop,
            within,
            commonDir,
            head,
            mainCheckout,
            isLinkedWorktree: mainCheckout !== sourceTop,
        },
    };
}

function isUnsafeForeignParent(
    stat: BigIntStats,
    platform: NodeJS.Platform,
    getuid?: () => number,
): boolean {
    if (platform === "win32" || getuid === undefined) {
        return false;
    }

    const myUid = BigInt(getuid());

    if (stat.uid === myUid) {
        return false;
    }

    // Reject a foreign world-writable directory without the sticky bit (unlike `/tmp`).
    const worldWritable = (stat.mode & 0o002n) !== 0n;
    const sticky = (stat.mode & 0o1000n) !== 0n;

    return worldWritable && !sticky;
}

function isInsideGitRepo(
    dirPath: string,
    lstatFn: (target: string) => BigIntStats | undefined,
): boolean {
    let current = dirPath;

    for (let depth = 0; depth < MAX_ANCESTOR_STEPS; depth++) {
        if (lstatFn(join(current, ".git")) !== undefined) {
            return true;
        }

        const parent = dirname(current);

        if (parent === current) {
            return false;
        }

        current = parent;
    }

    return false;
}

function defaultGuidance(extra?: string): string[] {
    const items = [
        ...(extra === undefined ? [] : [extra]),
        "Start the session without a worktree to work directly in the project folder.",
        "Or restart Pi Pocket with --worktrees <dir> (or PI_POCKET_WORKTREES_DIR) pointing to a dedicated writable folder on a drive with free space.",
    ];

    return items;
}

function checkCandidateRoot(params: {
    candidateRoot: string;
    parentPath: string;
    mode: "project-volume" | "override";
    canonicalDataDir: string;
    project: Pick<ResolvedWorktreeProject, "mainCheckout" | "sourceTop" | "commonDir">;
    expectedDev: bigint;
    projectDev: bigint;
    registry: WorktreeRootRegistry | undefined;
    ops: ReturnType<typeof resolveFsOps>;
}): RootSelection {
    const {
        candidateRoot,
        parentPath,
        mode,
        canonicalDataDir,
        project,
        expectedDev,
        projectDev,
        registry,
        ops,
    } = params;

    if (
        pathsOverlap(candidateRoot, project.mainCheckout, ops.platform) ||
        pathsOverlap(candidateRoot, project.sourceTop, ops.platform) ||
        pathsOverlap(candidateRoot, project.commonDir, ops.platform) ||
        pathsOverlap(candidateRoot, canonicalDataDir, ops.platform)
    ) {
        return {
            ok: false,
            code: mode === "override" ? "override-overlap" : "no-safe-volume-root",
            reason: "The selected worktree destination overlaps the repository or Pocket data folder.",
            guidance: defaultGuidance(),
        };
    }

    const existing = ops.lstatSync(candidateRoot);

    if (existing !== undefined) {
        const record = registry?.roots.find((item) => item.path === candidateRoot);

        if (record === undefined) {
            return {
                ok: false,
                code: "untrusted-existing-root",
                reason: `An unmanaged entry already exists at ${candidateRoot}. Pocket will not adopt unknown folders.`,
                guidance: defaultGuidance(
                    `Inspect or move ${candidateRoot} if it is unused, rather than letting Pocket adopt it.`,
                ),
            };
        }

        const verified = verifyExternalWorktreeRoot(candidateRoot, canonicalDataDir, record, ops);

        if (!verified.ok) {
            return {
                ok: false,
                code: "untrusted-existing-root",
                reason: `${candidateRoot} failed managed root verification: ${verified.reason}`,
                guidance: defaultGuidance(
                    `Inspect ${candidateRoot}; Pocket will not write to a replaced or mismatched root.`,
                ),
            };
        }

        const volume = readVolumeInfo(candidateRoot, ops);

        if (volume === undefined || volume.dev !== expectedDev) {
            return {
                ok: false,
                code: "unverified-volume",
                reason: `Could not verify the filesystem volume for ${candidateRoot}.`,
                guidance: defaultGuidance(),
            };
        }

        if (!ops.accessWritableSync(candidateRoot)) {
            return {
                ok: false,
                code: "root-not-writable",
                reason: `Managed worktree root ${candidateRoot} is not writable.`,
                guidance: defaultGuidance(),
            };
        }

        return {
            ok: true,
            mode,
            rootPath: candidateRoot,
            parentPath,
            exists: true,
            volume,
            sameVolumeAsProject: volume.dev === projectDev,
            registered: record,
        };
    }

    // Absent root: verify registry capacity and parent volume/writability without mutating disk.
    if ((registry?.roots.length ?? 0) >= MAX_MANAGED_WORKTREE_ROOTS) {
        return {
            ok: false,
            code: "root-limit-reached",
            reason: `This profile already has ${MAX_MANAGED_WORKTREE_ROOTS} managed worktree roots.`,
            guidance: defaultGuidance(),
        };
    }

    const parentVolume = readVolumeInfo(parentPath, ops);

    if (parentVolume === undefined || parentVolume.dev !== expectedDev) {
        return {
            ok: false,
            code: "unverified-volume",
            reason: `Could not verify the filesystem volume for ${parentPath}.`,
            guidance: defaultGuidance(),
        };
    }

    if (!ops.accessWritableSync(parentPath)) {
        return {
            ok: false,
            code: "root-not-writable",
            reason: `Cannot create managed worktree root in ${parentPath}: directory is not writable.`,
            guidance: defaultGuidance(),
        };
    }

    return {
        ok: true,
        mode,
        rootPath: candidateRoot,
        parentPath,
        exists: false,
        volume: parentVolume,
        sameVolumeAsProject: parentVolume.dev === projectDev,
    };
}

/**
 * Select the safe managed worktree root for `project` without mutating the filesystem or config.
 *
 * Rules:
 * 1. If `overrideDir` is configured, validate and isolate inside `<overrideDir>/.pi-pocket-worktrees-<tag>`
 *    (or directly use `<dataDir>/worktrees` if the owner explicitly pointed the override there).
 * 2. Otherwise, if `<canonicalDataDir>/worktrees` is outside the project and on the same device
 *    as `project.mainCheckout`, reuse it (`mode: "data-dir"`).
 * 3. Otherwise, walk ancestors from `dirname(project.mainCheckout)` strictly on the same device,
 *    skipping any directory inside a git repository or `<canonicalDataDir>`, to find a safe writable
 *    parent for `<parent>/.pi-pocket-worktrees-<tag>`. Never fall back to another volume.
 */
export function selectWorktreeRoot(input: SelectWorktreeRootInput): RootSelection {
    const ops = resolveFsOps(input.fsOps);
    const { project } = input;
    const canonicalDataDir = realStrict(input.dataDir, ops.realpathSync);

    if (canonicalDataDir === undefined) {
        return {
            ok: false,
            code: "invalid-data-dir",
            reason: "Pi Pocket's data folder could not be verified.",
            guidance: defaultGuidance(),
        };
    }

    const projectVolume = readVolumeInfo(project.mainCheckout, ops);

    if (projectVolume === undefined) {
        return {
            ok: false,
            code: "unverified-volume",
            reason: "Could not verify the project's filesystem volume or free space.",
            guidance: defaultGuidance(),
        };
    }

    const defaultRoot = join(canonicalDataDir, "worktrees");
    const registry =
        input.registry === undefined
            ? readWorktreeRootRegistry(canonicalDataDir)
            : (input.registry ?? undefined);

    // 1. Explicit launch-time override.
    if (input.overrideDir !== undefined && input.overrideDir.trim() !== "") {
        const rawOverride = input.overrideDir.trim();

        if (
            rawOverride.includes("\0") ||
            workspaceScheme(rawOverride) !== undefined ||
            !isAbsolute(rawOverride) ||
            ambiguousWindowsPath(rawOverride, ops.platform)
        ) {
            return {
                ok: false,
                code: "override-invalid",
                reason: "The configured worktrees override path is not a valid local absolute path.",
                guidance: defaultGuidance(),
            };
        }

        const normalizedOverride = resolve(rawOverride);
        const overrideStat = ops.lstatSync(normalizedOverride);

        if (overrideStat === undefined) {
            return {
                ok: false,
                code: "override-unavailable",
                reason: `Configured worktrees override folder ${normalizedOverride} does not exist.`,
                guidance: defaultGuidance(
                    `Create ${normalizedOverride} or update --worktrees / PI_POCKET_WORKTREES_DIR.`,
                ),
            };
        }

        if (overrideStat.isSymbolicLink() || !overrideStat.isDirectory()) {
            return {
                ok: false,
                code: "override-invalid",
                reason: `Configured worktrees override ${normalizedOverride} must be a real directory, not a symlink or file.`,
                guidance: defaultGuidance(),
            };
        }

        const canonicalOverride = realStrict(normalizedOverride, ops.realpathSync);

        if (canonicalOverride === undefined || canonicalOverride !== normalizedOverride) {
            return {
                ok: false,
                code: "override-invalid",
                reason: `Configured worktrees override ${normalizedOverride} must not pass through symlinks.`,
                guidance: defaultGuidance(),
            };
        }

        if (isUnsafeForeignParent(overrideStat, ops.platform, ops.getuid)) {
            return {
                ok: false,
                code: "override-invalid",
                reason: `Configured worktrees override ${canonicalOverride} is writable by other users without a sticky bit.`,
                guidance: defaultGuidance(),
            };
        }

        // Allow explicitly overriding back to `<dataDir>/worktrees` without nesting inside it.
        if (canonicalOverride === defaultRoot) {
            if (
                pathsOverlap(defaultRoot, project.mainCheckout, ops.platform) ||
                pathsOverlap(defaultRoot, project.sourceTop, ops.platform) ||
                pathsOverlap(defaultRoot, project.commonDir, ops.platform)
            ) {
                return {
                    ok: false,
                    code: "override-overlap",
                    reason: "The configured worktrees folder overlaps the repository.",
                    guidance: defaultGuidance(),
                };
            }

            const volume = readVolumeInfo(defaultRoot, ops);

            if (volume === undefined) {
                return {
                    ok: false,
                    code: "unverified-volume",
                    reason: `Could not verify the filesystem volume for ${defaultRoot}.`,
                    guidance: defaultGuidance(),
                };
            }

            if (!ops.accessWritableSync(defaultRoot)) {
                return {
                    ok: false,
                    code: "root-not-writable",
                    reason: `Worktrees folder ${defaultRoot} is not writable.`,
                    guidance: defaultGuidance(),
                };
            }

            return {
                ok: true,
                mode: "override",
                rootPath: defaultRoot,
                parentPath: canonicalDataDir,
                exists: true,
                volume,
                sameVolumeAsProject: volume.dev === projectVolume.dev,
            };
        }

        if (
            isSameOrInside(project.mainCheckout, canonicalOverride, ops.platform) ||
            isSameOrInside(project.sourceTop, canonicalOverride, ops.platform) ||
            isSameOrInside(project.commonDir, canonicalOverride, ops.platform) ||
            isSameOrInside(canonicalDataDir, canonicalOverride, ops.platform) ||
            isInsideGitRepo(canonicalOverride, ops.lstatSync)
        ) {
            return {
                ok: false,
                code: "override-overlap",
                reason: `Configured worktrees override ${canonicalOverride} cannot be inside a git repository or inside Pocket's data folder.`,
                guidance: defaultGuidance(),
            };
        }

        const overrideVolume = readVolumeInfo(canonicalOverride, ops);

        if (overrideVolume === undefined) {
            return {
                ok: false,
                code: "unverified-volume",
                reason: `Could not verify the filesystem volume or free space for ${canonicalOverride}.`,
                guidance: defaultGuidance(),
            };
        }

        const candidateRoot = join(canonicalOverride, externalWorktreeRootName(canonicalDataDir));

        return checkCandidateRoot({
            candidateRoot,
            parentPath: canonicalOverride,
            mode: "override",
            canonicalDataDir,
            project,
            expectedDev: overrideVolume.dev,
            projectDev: projectVolume.dev,
            registry,
            ops,
        });
    }

    // 2. Same-volume reuse of `<canonicalDataDir>/worktrees`.
    const defaultOverlapsProject =
        pathsOverlap(defaultRoot, project.mainCheckout, ops.platform) ||
        pathsOverlap(defaultRoot, project.sourceTop, ops.platform) ||
        pathsOverlap(defaultRoot, project.commonDir, ops.platform);

    if (!defaultOverlapsProject) {
        const defaultStat = ops.lstatSync(defaultRoot);
        const defaultProbePath = defaultStat === undefined ? canonicalDataDir : defaultRoot;
        const defaultIsValid =
            defaultStat === undefined
                ? true
                : !defaultStat.isSymbolicLink() &&
                  defaultStat.isDirectory() &&
                  realStrict(defaultRoot, ops.realpathSync) === defaultRoot;

        if (defaultIsValid) {
            const defaultVolume = readVolumeInfo(defaultProbePath, ops);

            if (defaultVolume !== undefined && defaultVolume.dev === projectVolume.dev) {
                if (!ops.accessWritableSync(defaultProbePath)) {
                    return {
                        ok: false,
                        code: "root-not-writable",
                        reason: `Managed worktrees folder ${defaultRoot} is not writable.`,
                        guidance: defaultGuidance(),
                    };
                }

                return {
                    ok: true,
                    mode: "data-dir",
                    rootPath: defaultRoot,
                    parentPath: canonicalDataDir,
                    exists: defaultStat !== undefined,
                    volume: defaultVolume,
                    sameVolumeAsProject: true,
                };
            }
        }
    }

    // 3. Project-volume sibling selection: walk up from `dirname(mainCheckout)` strictly on `projectVolume.dev`.
    const rootFolderName = externalWorktreeRootName(canonicalDataDir);
    let current = dirname(project.mainCheckout);
    let lastRejection: RootSelection | undefined;

    for (let depth = 0; depth < MAX_ANCESTOR_STEPS; depth++) {
        if (current === project.mainCheckout) {
            break;
        }

        const parentStat = ops.lstatSync(current);

        if (parentStat === undefined || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
            break;
        }

        const canonicalParent = realStrict(current, ops.realpathSync);

        if (canonicalParent === undefined || canonicalParent !== current) {
            break;
        }

        // Stop immediately at filesystem / mount-point boundaries: never cross onto another drive.
        if (parentStat.dev !== projectVolume.dev) {
            break;
        }

        const skipParent =
            isSameOrInside(canonicalDataDir, canonicalParent, ops.platform) ||
            isInsideGitRepo(canonicalParent, ops.lstatSync) ||
            isUnsafeForeignParent(parentStat, ops.platform, ops.getuid);

        if (!skipParent) {
            const candidateRoot = join(canonicalParent, rootFolderName);
            const checked = checkCandidateRoot({
                candidateRoot,
                parentPath: canonicalParent,
                mode: "project-volume",
                canonicalDataDir,
                project,
                expectedDev: projectVolume.dev,
                projectDev: projectVolume.dev,
                registry,
                ops,
            });

            if (checked.ok) {
                return checked;
            }

            // Never silently skip past a foreign/untrusted folder at the exact sibling location.
            if (
                checked.code === "untrusted-existing-root" ||
                checked.code === "root-limit-reached"
            ) {
                return checked;
            }

            lastRejection = checked;
        }

        const next = dirname(current);

        if (next === current) {
            break;
        }

        current = next;
    }

    if (lastRejection !== undefined) {
        return lastRejection;
    }

    return {
        ok: false,
        code: "no-safe-volume-root",
        reason: "No safe writable directory exists outside the repository on the project's volume (the repository may sit directly on a mount point or under a read-only parent). Pocket will not silently fall back to the system drive.",
        guidance: defaultGuidance(),
    };
}

/** Required headroom bytes for an estimated checkout size. */
export function requiredHeadroomBytes(estimatedBytes: number): number {
    const safe = Math.max(0, Math.ceil(estimatedBytes));

    return Math.max(MIN_HEADROOM_BYTES, Math.ceil(safe * HEADROOM_RATIO));
}

/** Reservation bytes held per active in-flight worktree add on a volume. */
export function inFlightReservationBytes(estimatedBytes: number): number {
    const safe = Math.max(0, Math.ceil(estimatedBytes));

    return safe + Math.ceil(safe * HEADROOM_RATIO);
}

/**
 * In-memory per-volume accounting for concurrent `git worktree add` operations so parallel
 * session/team creations cannot oversubscribe a drive's remaining space.
 */
export class WorktreeSpaceLedger {
    readonly #active = new Map<string, Map<symbol, number>>();

    reservedBytes(volumeKey: string): number {
        const entries = this.#active.get(volumeKey);

        if (entries === undefined) {
            return 0;
        }

        let total = 0;

        for (const bytes of entries.values()) {
            total += bytes;
        }

        return total;
    }

    tryReserve(input: {
        volumeKey: string;
        availableBytes: number;
        estimatedBytes: number;
        headroomBytes?: number;
        reservationBytes?: number;
    }):
        | {
              ok: true;
              reservedBytes: number;
              effectiveAvailableBytes: number;
              requiredBytes: number;
              release: () => void;
          }
        | {
              ok: false;
              reservedBytes: number;
              effectiveAvailableBytes: number;
              requiredBytes: number;
          } {
        const alreadyReserved = this.reservedBytes(input.volumeKey);
        const headroomBytes = input.headroomBytes ?? requiredHeadroomBytes(input.estimatedBytes);
        const requiredBytes = Math.max(0, Math.ceil(input.estimatedBytes)) + headroomBytes;
        const effectiveAvailableBytes =
            Number.isFinite(input.availableBytes) && input.availableBytes >= 0
                ? Math.max(0, input.availableBytes - alreadyReserved)
                : 0;

        if (
            !Number.isFinite(input.availableBytes) ||
            input.availableBytes < 0 ||
            effectiveAvailableBytes < requiredBytes
        ) {
            return {
                ok: false,
                reservedBytes: alreadyReserved,
                effectiveAvailableBytes,
                requiredBytes,
            };
        }

        const reserveBytes =
            input.reservationBytes ?? inFlightReservationBytes(input.estimatedBytes);
        const token = Symbol("worktree-space-reservation");
        let entries = this.#active.get(input.volumeKey);

        if (entries === undefined) {
            entries = new Map();
            this.#active.set(input.volumeKey, entries);
        }

        entries.set(token, reserveBytes);
        let released = false;

        const release = () => {
            if (released) {
                return;
            }

            released = true;
            const current = this.#active.get(input.volumeKey);

            if (current !== undefined) {
                current.delete(token);

                if (current.size === 0) {
                    this.#active.delete(input.volumeKey);
                }
            }
        };

        return {
            ok: true,
            reservedBytes: alreadyReserved + reserveBytes,
            effectiveAvailableBytes,
            requiredBytes,
            release,
        };
    }
}

async function streamTrackedCheckoutBytes(params: {
    sourceTop: string;
    allocUnit: number;
    maxTrackedFiles: number;
    modifiedPaths: ReadonlySet<string>;
    timeoutMs: number;
    signal?: AbortSignal;
}): Promise<{
    trackedBytes: number;
    trackedFiles: number;
    truncated: boolean;
    headSizesForModified: Map<string, number>;
}> {
    const { sourceTop, allocUnit, maxTrackedFiles, modifiedPaths, timeoutMs, signal } = params;

    return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(
            "git",
            [
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "protocol.file.allow=never",
                "ls-tree",
                "-r",
                "-l",
                "-z",
                "HEAD",
            ],
            {
                cwd: sourceTop,
                stdio: ["ignore", "pipe", "pipe"],
                env: {
                    ...process.env,
                    GIT_LITERAL_PATHSPECS: "1",
                    GIT_OPTIONAL_LOCKS: "0",
                    LC_ALL: "C",
                },
            },
        );

        let settled = false;
        let trackedBytes = 0;
        let trackedFiles = 0;
        let truncated = false;
        let stoppedEarly = false;
        let stderr = "";
        let remainder: Buffer = Buffer.alloc(0);
        const headSizesForModified = new Map<string, number>();

        const cleanup = () => {
            if (timer !== undefined) {
                clearTimeout(timer);
            }

            signal?.removeEventListener("abort", onAbort);
        };

        const finishOk = () => {
            if (settled) {
                return;
            }

            settled = true;
            cleanup();
            resolvePromise({ trackedBytes, trackedFiles, truncated, headSizesForModified });
        };

        const finishErr = (error: Error) => {
            if (settled) {
                return;
            }

            settled = true;
            cleanup();
            rejectPromise(error);
        };

        const onAbort = () => {
            child.kill("SIGTERM");
            finishErr(new Error("Worktree capacity estimate was aborted."));
        };

        if (signal?.aborted) {
            child.kill("SIGTERM");
            finishErr(new Error("Worktree capacity estimate was aborted."));

            return;
        }

        signal?.addEventListener("abort", onAbort, { once: true });

        const timer = setTimeout(() => {
            child.kill("SIGTERM");
            finishErr(new Error("Timed out while estimating repository checkout size."));
        }, timeoutMs);

        timer.unref();

        const processRecord = (record: Buffer) => {
            if (record.length === 0 || stoppedEarly) {
                return;
            }

            if (trackedFiles >= maxTrackedFiles) {
                truncated = true;
                stoppedEarly = true;
                child.kill("SIGTERM");

                return;
            }

            const tab = record.indexOf(9);

            if (tab < 0) {
                return;
            }

            const header = record.subarray(0, tab).toString("utf8");
            const path = record.subarray(tab + 1).toString("utf8");
            const parts = header.trim().split(/\s+/);
            const mode = parts[0] ?? "";
            const type = parts[1] ?? "";
            const sizeToken = parts[3] ?? "-";

            trackedFiles++;

            let diskSize = 0;

            if (type === "blob" && /^\d+$/.test(sizeToken)) {
                const rawSize = Number(sizeToken);

                // Symlinks (`120000`) store only a short target path; regular files consume filesystem blocks.
                diskSize = mode === "120000" ? rawSize : alignToBlock(rawSize, allocUnit);
            } else if (type === "commit") {
                // Submodule entry creates an empty directory stub during plain `git worktree add`.
                diskSize = allocUnit;
            }

            trackedBytes += diskSize;

            if (modifiedPaths.has(path)) {
                headSizesForModified.set(path, diskSize);
            }
        };

        child.stdout.on("data", (chunk: Buffer) => {
            if (stoppedEarly || settled) {
                return;
            }

            const combined = remainder.length === 0 ? chunk : Buffer.concat([remainder, chunk]);
            let start = 0;

            for (let i = 0; i < combined.length; i++) {
                if (combined[i] === 0) {
                    processRecord(combined.subarray(start, i));
                    start = i + 1;

                    if (stoppedEarly) {
                        break;
                    }
                }
            }

            remainder =
                start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
        });

        child.stderr.on("data", (chunk: Buffer) => {
            if (stderr.length < 2048) {
                stderr += chunk.toString("utf8");
            }
        });

        child.once("error", (error) => {
            finishErr(error);
        });

        child.once("close", (code) => {
            if (settled) {
                return;
            }

            if (stoppedEarly) {
                finishOk();

                return;
            }

            if (remainder.length > 0) {
                processRecord(remainder);
            }

            if (code === 0) {
                finishOk();
            } else {
                finishErr(
                    new Error(stderr.trim() || `git ls-tree exited with code ${String(code)}`),
                );
            }
        });
    });
}

async function estimateIncludeBytes(
    sourceTop: string,
    allocUnit: number,
    signal?: AbortSignal,
): Promise<{ bytes: number; truncated: boolean }> {
    const manifest = join(sourceTop, ".worktreeinclude");
    let handle;

    try {
        handle = await openNoFollow(manifest);
        const info = await handle.stat();

        if (!info.isFile() || info.size === 0 || info.size > MAX_INCLUDE_BYTES) {
            return { bytes: 0, truncated: false };
        }
    } catch {
        return { bytes: 0, truncated: false };
    } finally {
        await handle?.close().catch(() => undefined);
    }

    const raw = await readFile(manifest, "utf8").catch(() => "");
    const realRoot = realStrict(sourceTop, defaultRealpath);

    if (realRoot === undefined) {
        return { bytes: 0, truncated: false };
    }

    let rawCopied = 0;
    let diskBytes = 0;
    let lineCount = 0;
    let truncated = false;

    for (const rawLine of raw.split(/\r?\n/)) {
        if (signal?.aborted) {
            break;
        }

        if (++lineCount > MAX_INCLUDE_LINES) {
            truncated = true;
            break;
        }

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

        if (!isSameOrInside(realRoot, from, process.platform) || from === realRoot) {
            continue;
        }

        const entry = await lstat(from).catch(() => undefined);

        if (entry === undefined || !entry.isFile()) {
            // Directories in `.worktreeinclude` are symlinked, not copied.
            continue;
        }

        const resolvedFrom = realStrict(from, defaultRealpath);

        if (
            resolvedFrom === undefined ||
            (resolvedFrom !== realRoot && !isSameOrInside(realRoot, resolvedFrom, process.platform))
        ) {
            continue;
        }

        if (rawCopied + entry.size <= MAX_WORKTREE_COPIED_BYTES) {
            rawCopied += entry.size;
            diskBytes += alignToBlock(entry.size, allocUnit);
        }
    }

    return { bytes: diskBytes, truncated };
}

/**
 * Bounded, credible estimate of bytes written on the destination volume for a new worktree:
 * - Tracked files at HEAD via single streaming `git ls-tree -r -l -z HEAD` (never reading blob bodies)
 * - Positive size growth of uncommitted modified tracked files (`git diff --name-only -z HEAD`)
 * - Untracked non-ignored files copied up to `MAX_WORKTREE_COPIED_BYTES` (50 MiB)
 * - Regular files in `.worktreeinclude` copied up to `MAX_WORKTREE_COPIED_BYTES` (50 MiB; dirs are symlinked)
 */
export async function estimateWorktreeBytes(
    project: Pick<ResolvedWorktreeProject, "sourceTop">,
    options: EstimateWorktreeOptions = {},
): Promise<WorktreeSizeEstimate> {
    const allocUnit = options.allocUnit ?? MIN_ALLOC_UNIT;
    const maxTrackedFiles = options.maxTrackedFiles ?? MAX_ESTIMATE_TRACKED_FILES;
    const maxUntrackedFiles = options.maxUntrackedFiles ?? MAX_ESTIMATE_UNTRACKED_FILES;
    const maxModifiedFiles = options.maxModifiedFiles ?? MAX_ESTIMATE_MODIFIED_FILES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_ESTIMATE_TIMEOUT_MS;
    const signal = options.signal;

    const [modifiedRaw, untrackedRaw, includeEst] = await Promise.all([
        git(project.sourceTop, ["diff", "--name-only", "-z", "HEAD"], {
            safeReadOnly: true,
            timeoutMs,
            signal,
        }).catch(() => ""),
        git(project.sourceTop, ["ls-files", "--others", "--exclude-standard", "-z"], {
            safeReadOnly: true,
            timeoutMs,
            signal,
        }).catch(() => ""),
        estimateIncludeBytes(project.sourceTop, allocUnit, signal),
    ]);

    const allModified = modifiedRaw.split("\0").filter((entry) => entry !== "");
    const modifiedTruncated = allModified.length > maxModifiedFiles;
    const modifiedList = allModified.slice(0, maxModifiedFiles);
    const modifiedSet = new Set(modifiedList);

    const tracked = await streamTrackedCheckoutBytes({
        sourceTop: project.sourceTop,
        allocUnit,
        maxTrackedFiles,
        modifiedPaths: modifiedSet,
        timeoutMs,
        signal,
    });

    let modifiedBytes = 0;

    for (const relPath of modifiedList) {
        if (signal?.aborted) {
            break;
        }

        const stats = await lstat(join(project.sourceTop, relPath)).catch(() => undefined);

        if (stats === undefined || !stats.isFile()) {
            continue;
        }

        const currentDisk = alignToBlock(stats.size, allocUnit);
        const headDisk = tracked.headSizesForModified.get(relPath) ?? 0;

        if (currentDisk > headDisk) {
            modifiedBytes += currentDisk - headDisk;
        }
    }

    const allUntracked = untrackedRaw.split("\0").filter((entry) => entry !== "");
    const untrackedTruncated = allUntracked.length > maxUntrackedFiles;
    let untrackedRawCopied = 0;
    let untrackedBytes = 0;
    let untrackedSkippedCount = 0;

    for (const relPath of allUntracked.slice(0, maxUntrackedFiles)) {
        if (signal?.aborted) {
            break;
        }

        const stats = await lstat(join(project.sourceTop, relPath)).catch(() => undefined);

        if (stats === undefined || !stats.isFile()) {
            continue;
        }

        if (untrackedRawCopied + stats.size > MAX_WORKTREE_COPIED_BYTES) {
            untrackedSkippedCount++;
            continue;
        }

        untrackedRawCopied += stats.size;
        untrackedBytes += alignToBlock(stats.size, allocUnit);
    }

    if (untrackedTruncated && untrackedRawCopied < MAX_WORKTREE_COPIED_BYTES) {
        // Conservatively account for the remaining copy cap when untracked listing was truncated.
        untrackedBytes += MAX_WORKTREE_COPIED_BYTES - untrackedRawCopied;
    }

    const truncated =
        tracked.truncated || modifiedTruncated || untrackedTruncated || includeEst.truncated;
    const estimatedBytes = tracked.trackedBytes + modifiedBytes + untrackedBytes + includeEst.bytes;
    const caveats: string[] = [
        "Estimate covers checked-out files and copied changes; later builds, dependencies (such as node_modules), Git LFS filters, and other processes need additional space.",
    ];

    if (tracked.truncated) {
        caveats.push(
            `Repository exceeds ${maxTrackedFiles.toLocaleString("en-US")} tracked files; checkout size is a lower-bound estimate.`,
        );
    }

    return {
        estimatedBytes,
        breakdown: {
            trackedBytes: tracked.trackedBytes,
            modifiedBytes,
            untrackedBytes,
            includeBytes: includeEst.bytes,
        },
        trackedFiles: tracked.trackedFiles,
        untrackedSkippedCount,
        truncated,
        caveats,
    };
}

/**
 * Unified, strictly read-only worktree placement and capacity preview.
 * Safe for UI preflight and server-side creation checks; mutates neither disk nor config.
 */
export async function previewWorktreePlacement(
    input: PreviewWorktreeInput,
): Promise<WorktreePlacementPreview> {
    const resolved = await resolveWorktreeProject(input.cwd, {
        signal: input.estimateOptions?.signal,
        timeoutMs: input.estimateOptions?.timeoutMs,
    });

    if (!resolved.ok) {
        return {
            ok: false,
            status: resolved.status,
            code: resolved.code,
            reason: resolved.reason,
            ...(resolved.status === "blocked" ? { guidance: defaultGuidance() } : {}),
        };
    }

    const selection = selectWorktreeRoot({
        dataDir: input.dataDir,
        project: resolved.project,
        overrideDir: input.overrideDir,
        registry: input.registry,
        fsOps: input.fsOps,
    });

    if (!selection.ok) {
        return {
            ok: false,
            status: "blocked",
            code: selection.code,
            reason: selection.reason,
            guidance: selection.guidance,
        };
    }

    let estimate: WorktreeSizeEstimate;

    try {
        estimate = await estimateWorktreeBytes(resolved.project, {
            ...input.estimateOptions,
            allocUnit: selection.volume.allocUnit,
        });
    } catch (error) {
        return {
            ok: false,
            status: "blocked",
            placement: {
                mode: selection.mode,
                rootPath: selection.rootPath,
                exists: selection.exists,
                volumeKey: selection.volume.volumeKey,
                sameVolumeAsProject: selection.sameVolumeAsProject,
                projectRoot: resolved.project.mainCheckout,
            },
            code: "estimate-failed",
            reason: `Could not estimate worktree size safely: ${describe(error)}`,
            guidance: defaultGuidance(),
        };
    }

    const inFlightReservedBytes = input.ledger?.reservedBytes(selection.volume.volumeKey) ?? 0;
    const availableBytes = selection.volume.availableBytes;
    const effectiveAvailableBytes = Math.max(0, availableBytes - inFlightReservedBytes);
    const headroomBytes = requiredHeadroomBytes(estimate.estimatedBytes);
    const requiredBytes = estimate.estimatedBytes + headroomBytes;
    const remainingAfterBytes = effectiveAvailableBytes - estimate.estimatedBytes;
    const adequate = effectiveAvailableBytes >= requiredBytes;
    const lowSpaceWarning =
        adequate &&
        remainingAfterBytes < Math.max(LOW_SPACE_WARNING_FLOOR_BYTES, estimate.estimatedBytes);

    const placement = {
        mode: selection.mode,
        rootPath: selection.rootPath,
        exists: selection.exists,
        volumeKey: selection.volume.volumeKey,
        sameVolumeAsProject: selection.sameVolumeAsProject,
        projectRoot: resolved.project.mainCheckout,
    };
    const space = {
        availableBytes,
        effectiveAvailableBytes,
        inFlightReservedBytes,
        estimatedBytes: estimate.estimatedBytes,
        headroomBytes,
        requiredBytes,
        remainingAfterBytes,
        lowSpaceWarning,
        breakdown: estimate.breakdown,
        trackedFiles: estimate.trackedFiles,
        truncated: estimate.truncated,
        caveats: estimate.caveats,
    };

    if (!adequate) {
        return {
            ok: false,
            status: "low-space",
            placement,
            space,
            code: "insufficient-space",
            reason:
                inFlightReservedBytes > 0
                    ? "Not enough free space remains on the destination volume after accounting for other worktree creations in progress and safety headroom."
                    : "Not enough free space on the destination volume for this worktree and safety headroom.",
            guidance: defaultGuidance(
                "Free disk space on the destination volume (or remove old archived worktrees) and try again.",
            ),
        };
    }

    return {
        ok: true,
        status: "ready",
        placement,
        space,
    };
}
