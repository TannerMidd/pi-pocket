import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import {
    accessSync,
    type BigIntStats,
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    mkdirSync,
    opendirSync,
    openSync,
    readSync,
    realpathSync,
    rmdirSync,
    rmSync,
    type Stats,
    type StatFsOptions,
    statfsSync,
    writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { describe } from "./errors.ts";
import { folders } from "./folders.ts";
import { git, GitError } from "./git.ts";
import { openNoFollow, openNoFollowSync } from "./no-follow.ts";
import { workspaceScheme } from "./paths.ts";
import { MAX_COPIED_BYTES, MAX_INCLUDE_BYTES } from "./worktree-copy.ts";

export const WORKTREE_ROOT_PREFIX = ".pi-pocket-worktrees-";
export const WORKTREE_ROOT_MARKER = ".pi-pocket-worktrees.json";
export const WORKTREE_ROOT_REGISTRY = "worktree-roots.json";

export const MAX_MANAGED_WORKTREE_ROOTS = 64;
export const WORKTREES_DISABLED_MESSAGE = "Creating new worktrees is disabled by the owner.";
export const MAX_REGISTRY_BYTES = 64 * 1024;
const MAX_MARKER_BYTES = 4 * 1024;
const MAX_INCLUDE_LINES = 2_000;

export const MIN_HEADROOM_BYTES = 256 * 1024 * 1024;
export const HEADROOM_RATIO = 0.25;
export const LOW_SPACE_WARNING_FLOOR_BYTES = 1024 * 1024 * 1024;

export const MAX_ESTIMATE_UNTRACKED_FILES = 20_000;
export const MAX_ESTIMATE_MODIFIED_FILES = 2_000;
export const DEFAULT_ESTIMATE_TIMEOUT_MS = 5_000;

export class WorktreeEstimateTimeoutError extends Error {
    constructor() {
        super("Timed out while estimating repository checkout size.");
        this.name = "WorktreeEstimateTimeoutError";
    }
}

const MIN_ALLOC_UNIT = 4096;
const MAX_ALLOC_UNIT = 65_536;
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

export type StatFsSnapshot = { bsize: bigint; bavail: bigint; blocks?: bigint };

export type VolumeInfo = {
    dev: bigint;
    volumeKey: string;
    availableBytes: number;
    allocUnit: number;
    totalBytes?: number;
};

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
    | "override-invalid"
    | "override-unavailable"
    | "override-overlap"
    | "no-safe-volume-root"
    | "root-not-writable"
    | "untrusted-existing-root"
    | "owner-required-for-new-root"
    | "root-limit-reached"
    | "worktrees-disabled"
    | "estimate-failed"
    | "insufficient-space";

export type ExternalRootVerification =
    | { ok: true; marker: WorktreeRootMarker; stat: BigIntStats }
    | { ok: false; reason: string; code: "missing" | "changed" | "untrusted" };

/** What is at a path, as a helper tells the server. A link, or a folder reached through one, is `other`. */
export type Seen =
    | { kind: "absent" | "other" }
    | { kind: "folder"; dev: bigint; ino: bigint; born: bigint; changed: bigint }
    | { kind: "error"; code?: string; message: string };

/** What one look at a registered root saw, and at folders in it. */
export type RootSight =
    | Extract<ExternalRootVerification, { ok: false }>
    | { ok: true; root: Seen; children: [name: string, seen: Seen][] };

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
    | { ok: false; code: PlacementBlockCode; reason: string; guidance: string[] };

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
    caveats: string[];
};

export type WorktreePlacementPreview = {
    ok: boolean;
    status: "ready" | "low-space" | "blocked" | "disabled" | "not-repo" | "no-commits" | "remote";
    placement?: {
        mode: WorktreeRootMode;
        rootPath: string;
        exists: boolean;
        volumeKey: string;
        sameVolumeAsProject: boolean;
        projectRoot: string;
    };
    space?: WorktreePreviewSpaceView & {
        breakdown: WorktreeSizeEstimate["breakdown"];
    };
    code?: PlacementBlockCode;
    reason?: string;
    guidance?: string[];
};

export type WorktreePreviewPlacementView = {
    mode: WorktreeRootMode;
    isOverride: boolean;
    sameVolumeAsProject: boolean;
    exists: boolean;
    destinationLabel: string;
    /** Owner-only formatted destination path (never included for non-owners). */
    destinationPath?: string;
};

export type WorktreePreviewSpaceView = {
    availableBytes: number;
    effectiveAvailableBytes: number;
    inFlightReservedBytes: number;
    estimatedBytes: number;
    headroomBytes: number;
    requiredBytes: number;
    remainingAfterBytes: number;
    lowSpaceWarning: boolean;
    trackedFiles: number;
    caveats: string[];
};

export type WorktreePreviewView = {
    ok: boolean;
    status: WorktreePlacementPreview["status"];
    code?: PlacementBlockCode;
    placement?: WorktreePreviewPlacementView;
    space?: WorktreePreviewSpaceView;
    reason?: string;
    guidance?: string[];
};

export type SelectWorktreeRootInput = {
    dataDir: string;
    project: Pick<
        ResolvedWorktreeProject,
        "mainCheckout" | "sourceTop" | "commonDir" | "isLinkedWorktree"
    >;
    overrideDir?: string;
    registry?: WorktreeRootRegistry | null;
    /** False for non-owners so they cannot initialize brand-new external roots in arbitrary locations. */
    allowCreateExternalRoot?: boolean;
    fsOps?: WorktreeStorageFsOps;
};

export type EstimateWorktreeOptions = {
    allocUnit?: number;
    /** Optional hard ceiling on streamed tracked files (exceeding fails closed). Unset streams all entries bounded by `timeoutMs`. */
    maxTrackedFiles?: number;
    maxUntrackedFiles?: number;
    maxModifiedFiles?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    lstat?: (target: string) => Promise<Stats>;
};

export type PreviewWorktreeInput = {
    cwd: string;
    dataDir: string;
    worktreesEnabled?: boolean;
    overrideDir?: string;
    registry?: WorktreeRootRegistry | null;
    allowCreateExternalRoot?: boolean;
    ledger?: WorktreeSpaceLedger;
    fsOps?: WorktreeStorageFsOps;
    estimateOptions?: EstimateWorktreeOptions;
};

/** Looks at a project's folder, which may not answer. */
const realOf = (path: string) => folders.read(path, "realStrict", path);
const at = (path: string) => folders.read(path, "lstat", path);

const realNative = (target: string): string => realpathSync.native(target);

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function defaultLstat(target: string): BigIntStats | undefined {
    return lstatSync(target, { bigint: true, throwIfNoEntry: false });
}

type LstatOutcome = { ok: true; stat: BigIntStats | undefined } | { ok: false; error: unknown };

function safeLstat(
    lstatFn: (target: string) => BigIntStats | undefined,
    target: string,
): LstatOutcome {
    try {
        return { ok: true, stat: lstatFn(target) };
    } catch (error) {
        return { ok: false, error };
    }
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

        return { bsize: stats.bsize, bavail: stats.bavail, blocks: stats.blocks };
    } catch {
        return undefined;
    }
}

export function readSmallSyncNoFollow(filePath: string, maxBytes: number): string | undefined {
    let fd: number | undefined;

    try {
        if (realpathSync.native(filePath) !== filePath) {
            return undefined;
        }

        fd = openNoFollowSync(filePath);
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

function resolveFsOps(fsOps?: WorktreeStorageFsOps) {
    return {
        lstatSync: fsOps?.lstatSync ?? defaultLstat,
        realpathSync: fsOps?.realpathSync ?? realNative,
        accessWritableSync: fsOps?.accessWritableSync ?? defaultAccessWritable,
        statfsSync: fsOps?.statfsSync ?? defaultStatfs,
        readMarkerSync:
            fsOps?.readMarkerSync ??
            ((markerPath: string) => readSmallSyncNoFollow(markerPath, MAX_MARKER_BYTES)),
        platform: fsOps?.platform ?? process.platform,
        getuid:
            fsOps?.getuid ??
            (typeof process.getuid === "function" ? () => process.getuid!() : undefined),
    };
}

export function profileTagForDataDir(canonicalDataDir: string): string {
    return createHash("sha256").update(canonicalDataDir, "utf8").digest("hex").slice(0, 12);
}

export function externalWorktreeRootName(canonicalDataDir: string): string {
    return `${WORKTREE_ROOT_PREFIX}${profileTagForDataDir(canonicalDataDir)}`;
}

/**
 * Collision-safe stem for `worktree-pending/<stem>.json`.
 * Built-in `<dataDir>/worktrees` preserves legacy `<name>` for backward compatibility; external
 * roots namespace with a 16-hex hash of the canonical root path (namespace only, never authority).
 */
export function pendingWorktreeStem(
    worktreePath: string,
    defaultWorktreesRoot: string,
    platform: NodeJS.Platform = process.platform,
): string {
    const name = basename(worktreePath);
    const parent = dirname(worktreePath);

    if (comparePath(parent, platform) === comparePath(defaultWorktreesRoot, platform)) {
        return name;
    }

    const ns = createHash("sha256").update(parent, "utf8").digest("hex").slice(0, 16);

    return `${ns}-${name}`;
}

function comparePath(target: string, platform: NodeJS.Platform): string {
    const normalized =
        platform === "win32" || platform === "darwin"
            ? target.normalize("NFC").toLowerCase()
            : target;

    if (platform === "win32") {
        const slashed = normalized.replace(/\//g, "\\");

        return /^[a-z]:\\$/.test(slashed) ? slashed : slashed.replace(/\\+$/, "");
    }

    return normalized === "/" ? "/" : normalized.replace(/\/+$/, "");
}

function win32DrivePrefix(target: string): string | undefined {
    const match = /^([a-zA-Z]:)[\\/]/.exec(target);

    return match === null ? undefined : match[1]!.toLowerCase();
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
    const prefix = a.endsWith(slash) ? a : a + slash;

    return b.startsWith(prefix);
}

function pathsOverlap(a: string, b: string, platform: NodeJS.Platform): boolean {
    return isSameOrInside(a, b, platform) || isSameOrInside(b, a, platform);
}

/**
 * Check whether `candidateRoot` overlaps `project`, while allowing a verified direct sibling
 * linked worktree inside `candidateRoot` (so forking from `<root>/<wt>` places the new worktree
 * beside it in `<root>/<new-wt>`, never nested inside `<wt>` or overlapping `mainCheckout`/`commonDir`).
 */
function rootOverlapsProject(
    candidateRoot: string,
    project: Pick<
        ResolvedWorktreeProject,
        "mainCheckout" | "sourceTop" | "commonDir" | "isLinkedWorktree"
    >,
    platform: NodeJS.Platform,
): boolean {
    if (
        pathsOverlap(candidateRoot, project.mainCheckout, platform) ||
        pathsOverlap(candidateRoot, project.commonDir, platform) ||
        isSameOrInside(project.sourceTop, candidateRoot, platform)
    ) {
        return true;
    }

    if (isSameOrInside(candidateRoot, project.sourceTop, platform)) {
        return !(
            project.isLinkedWorktree &&
            comparePath(dirname(project.sourceTop), platform) ===
                comparePath(candidateRoot, platform)
        );
    }

    return false;
}

function ambiguousWindowsPath(path: string, platform: NodeJS.Platform): boolean {
    if (platform !== "win32") {
        return false;
    }

    const normalized = path.replace(/\//g, "\\");

    return (
        normalized.startsWith("\\\\") ||
        normalized.slice(2).includes(":") ||
        /[. ](?:\\|$)/u.test(normalized)
    );
}

function safeBigIntBytes(blocks: bigint, bsize: bigint): number | undefined {
    if (blocks < 0n || bsize <= 0n) {
        return undefined;
    }

    const total = blocks * bsize;

    return total > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(total);
}

export function alignToBlock(bytes: number, allocUnit = MIN_ALLOC_UNIT): number {
    if (bytes <= 0) {
        return 0;
    }

    const unit = Math.max(MIN_ALLOC_UNIT, Math.min(MAX_ALLOC_UNIT, Math.floor(allocUnit)));

    return Math.ceil(bytes / unit) * unit;
}

/** Inspect filesystem device identity and available bytes; fails closed when `dev === 0n` or `statfs` fails. */
export function readVolumeInfo(
    targetPath: string,
    fsOps?: WorktreeStorageFsOps,
): VolumeInfo | undefined {
    const ops = resolveFsOps(fsOps);
    const lstatRes = safeLstat(ops.lstatSync, targetPath);

    if (!lstatRes.ok || lstatRes.stat === undefined || lstatRes.stat.dev === 0n) {
        return undefined;
    }

    const stat = lstatRes.stat;
    let fsStats: StatFsSnapshot | undefined;

    try {
        fsStats = ops.statfsSync(targetPath);
    } catch {
        return undefined;
    }

    if (
        fsStats === undefined ||
        (fsStats.blocks !== undefined && fsStats.blocks > 0n && fsStats.bavail > fsStats.blocks)
    ) {
        return undefined;
    }

    const availableBytes = safeBigIntBytes(fsStats.bavail, fsStats.bsize);

    if (availableBytes === undefined) {
        return undefined;
    }

    const totalBytes =
        fsStats.blocks === undefined ? undefined : safeBigIntBytes(fsStats.blocks, fsStats.bsize);
    const allocUnit =
        fsStats.bsize <= 0n
            ? MIN_ALLOC_UNIT
            : Math.max(
                  MIN_ALLOC_UNIT,
                  fsStats.bsize > BigInt(MAX_ALLOC_UNIT) ? MAX_ALLOC_UNIT : Number(fsStats.bsize),
              );
    const drive = ops.platform === "win32" ? win32DrivePrefix(targetPath) : undefined;

    if (ops.platform === "win32" && drive === undefined) {
        return undefined;
    }

    return {
        dev: stat.dev,
        volumeKey:
            drive === undefined
                ? `dev:${stat.dev.toString()}`
                : `win:${drive}:dev:${stat.dev.toString()}`,
        availableBytes,
        allocUnit,
        ...(totalBytes === undefined ? {} : { totalBytes }),
    };
}

function validToken(value: unknown): value is string {
    return typeof value === "string" && /^[0-9a-f]{32,128}$/i.test(value);
}

function timingSafeHexEqual(a: string, b: string): boolean {
    return a.length === b.length && timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export type WorktreeRootRegistryState =
    | { status: "absent" }
    | { status: "ok"; registry: WorktreeRootRegistry; fingerprint: string }
    | { status: "invalid"; reason: string; ioError?: boolean };

/**
 * Strict, bounded live inspection of `<canonicalDataDir>/worktree-roots.json`.
 * Distinguishes never-present (`absent`) from unreadable, symlinked, over-cap, malformed, or duplicate (`invalid`).
 */
export function inspectWorktreeRootRegistry(canonicalDataDir: string): WorktreeRootRegistryState {
    const registryPath = join(canonicalDataDir, WORKTREE_ROOT_REGISTRY);
    let stat: BigIntStats | undefined;

    try {
        stat = lstatSync(registryPath, { bigint: true, throwIfNoEntry: false });
    } catch (error) {
        return {
            status: "invalid",
            reason: `Managed worktree root registry could not be inspected: ${describe(error)}`,
            ioError: true,
        };
    }

    if (stat === undefined) {
        return { status: "absent" };
    }

    if (stat.isSymbolicLink() || !stat.isFile()) {
        return {
            status: "invalid",
            reason: "Managed worktree root registry is not a regular file.",
        };
    }

    if (stat.size > BigInt(MAX_REGISTRY_BYTES)) {
        return {
            status: "invalid",
            reason: "Managed worktree root registry exceeds the maximum supported size.",
        };
    }

    let fd: number | undefined;
    let raw: string;
    let fstat: BigIntStats;

    try {
        if (realpathSync.native(registryPath) !== registryPath) {
            return {
                status: "invalid",
                reason: "Managed worktree root registry resolves through a symlink.",
            };
        }

        fd = openNoFollowSync(registryPath);
        fstat = fstatSync(fd, { bigint: true });

        if (!fstat.isFile() || fstat.dev !== stat.dev || fstat.ino !== stat.ino) {
            return {
                status: "invalid",
                reason: "Managed worktree root registry changed while being read.",
            };
        }

        const byteLength = Number(fstat.size);

        if (!Number.isSafeInteger(byteLength) || byteLength > MAX_REGISTRY_BYTES) {
            return {
                status: "invalid",
                reason: "Managed worktree root registry exceeds the maximum supported size.",
            };
        }

        const buf = Buffer.alloc(byteLength);
        const bytesRead = readSync(fd, buf, 0, byteLength, 0);

        raw = buf.subarray(0, bytesRead).toString("utf8");
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;

        if (code === "ENOENT") {
            return { status: "absent" };
        }

        if (code === "ELOOP") {
            return {
                status: "invalid",
                reason: "Managed worktree root registry is a symlink.",
            };
        }

        return {
            status: "invalid",
            reason: `Managed worktree root registry could not be read: ${describe(error)}`,
            ioError: true,
        };
    } finally {
        if (fd !== undefined) {
            closeSync(fd);
        }
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(raw);
    } catch {
        return { status: "invalid", reason: "Managed worktree root registry is not valid JSON." };
    }

    const expectedProfileId = profileTagForDataDir(canonicalDataDir);

    if (!isRecord(parsed)) {
        return { status: "invalid", reason: "Managed worktree root registry has invalid format." };
    }

    const obj = parsed;

    if (obj.version !== 1 || obj.profileId !== expectedProfileId || !Array.isArray(obj.roots)) {
        return {
            status: "invalid",
            reason: "Managed worktree root registry header does not match this profile.",
        };
    }

    if (obj.roots.length > MAX_MANAGED_WORKTREE_ROOTS) {
        return {
            status: "invalid",
            reason: `Managed worktree root registry exceeds ${MAX_MANAGED_WORKTREE_ROOTS} roots.`,
        };
    }

    const roots: ManagedWorktreeRootRecord[] = [];
    const seen = new Set<string>();

    for (const entry of obj.roots) {
        if (!isRecord(entry)) {
            return {
                status: "invalid",
                reason: "Managed worktree root registry contains a malformed entry.",
            };
        }

        const rec = entry;

        if (
            typeof rec.path !== "string" ||
            !isAbsolute(rec.path) ||
            typeof rec.rootId !== "string" ||
            !/^[1-9]\d*:[1-9]\d*:\d+$/.test(rec.rootId) ||
            !validToken(rec.token) ||
            (rec.kind !== "project-volume" && rec.kind !== "override") ||
            typeof rec.createdAt !== "number" ||
            !Number.isFinite(rec.createdAt) ||
            seen.has(rec.path)
        ) {
            return {
                status: "invalid",
                reason: "Managed worktree root registry contains an invalid or duplicate entry.",
            };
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

    const digest = createHash("sha256").update(raw, "utf8").digest("hex");
    const fingerprint = `${fstat.dev}:${fstat.ino}:${fstat.size}:${fstat.mtimeNs}:${digest}`;

    return {
        status: "ok",
        registry: { version: 1, profileId: expectedProfileId, roots },
        fingerprint,
    };
}

function parseMarkerJson(raw: string): WorktreeRootMarker | undefined {
    let parsed: unknown;

    try {
        parsed = JSON.parse(raw);
    } catch {
        return undefined;
    }

    if (!isRecord(parsed)) {
        return undefined;
    }

    const obj = parsed;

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

export function seeFolder(path: string): Seen {
    try {
        const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });

        if (stat === undefined) {
            return { kind: "absent" };
        }

        return stat.isDirectory() && realpathSync.native(path) === path
            ? {
                  kind: "folder",
                  dev: stat.dev,
                  ino: stat.ino,
                  born: stat.birthtimeNs,
                  changed: stat.ctimeNs,
              }
            : { kind: "other" };
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException;

        return {
            kind: "error",
            ...(code === undefined ? {} : { code }),
            message: describe(error),
        };
    }
}

/**
 * Verify a registered root, see what is at `names` in it (or at its first folders, up to a number), and verify it once
 * more: a disk that goes away in between never makes a folder look absent.
 */
export function seeManagedRoot(
    canonicalDataDir: string,
    record: ManagedWorktreeRootRecord,
    names: string[] | number,
): RootSight {
    const verify = () => {
        const found = verifyExternalWorktreeRoot(record.path, canonicalDataDir, record);

        return found.ok ? undefined : found;
    };

    const wrong = verify();

    if (wrong !== undefined) {
        return wrong;
    }

    const listed: string[] = typeof names === "number" ? [] : names;

    if (typeof names === "number") {
        const dir = opendirSync(record.path);

        try {
            for (let i = 0; i < names; i++) {
                const entry = dir.readSync();

                if (entry === null) {
                    break;
                }

                if (entry.isDirectory()) {
                    listed.push(entry.name);
                }
            }
        } finally {
            dir.closeSync();
        }
    }

    const root = seeFolder(record.path);
    const children = listed.map((name): [string, Seen] => [
        name,
        seeFolder(join(record.path, name)),
    ]);

    return verify() ?? { ok: true, root, children };
}

/** Make a new root with its marker, in a folder that is there. Undoes its own work when it fails. */
export function makeManagedRoot(
    rootPath: string,
    marker: WorktreeRootMarker,
    expectedDev: bigint | undefined,
): Seen {
    const onDisk = (seen: Seen) =>
        seen.kind === "folder" && (expectedDev === undefined || seen.dev === expectedDev);

    if (!onDisk(seeFolder(dirname(rootPath)))) {
        throw new Error("Not the expected managed storage folder.");
    }

    if (seeFolder(rootPath).kind !== "absent") {
        throw new Error(`An unmanaged entry already exists at ${rootPath}; refusing to adopt it.`);
    }

    mkdirSync(rootPath, { mode: 0o700 });
    let marked = false;

    try {
        const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY;
        const fd = openSync(
            join(rootPath, WORKTREE_ROOT_MARKER),
            flags | (constants.O_NOFOLLOW ?? 0),
            0o600,
        );

        marked = true;

        try {
            writeFileSync(fd, `${JSON.stringify(marker, null, "\t")}\n`);
        } finally {
            closeSync(fd);
        }

        const seen = seeFolder(rootPath);

        if (!onDisk(seen)) {
            throw new Error("Not the expected managed storage folder.");
        }

        return seen;
    } catch (error) {
        dropManagedRoot(rootPath, marked);

        throw error;
    }
}

/** Undo `makeManagedRoot`, as far as nothing else is in the folder. */
export function dropManagedRoot(rootPath: string, marked = true): void {
    if (marked) {
        rmSync(join(rootPath, WORKTREE_ROOT_MARKER), { force: true });
    }

    try {
        rmdirSync(rootPath);
    } catch {
        // Something is in it by now.
    }
}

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

    const lstatRes = safeLstat(ops.lstatSync, rootPath);

    if (!lstatRes.ok) {
        return {
            ok: false,
            code: "changed",
            reason: `Could not inspect managed worktree root: ${describe(lstatRes.error)}`,
        };
    }

    const stat = lstatRes.stat;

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

    const realRoot = realStrict(rootPath, ops.realpathSync);

    if (realRoot !== rootPath) {
        return {
            ok: false,
            code: "changed",
            reason: "Managed worktree root resolves through a symlink or alias.",
        };
    }

    if (ops.platform !== "win32" && ops.getuid !== undefined) {
        if (stat.uid !== BigInt(ops.getuid())) {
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

    if (
        /^[1-9]\d*:[1-9]\d*:[1-9]\d*$/.test(record.rootId) &&
        stat.birthtimeNs.toString() !== recBirth
    ) {
        return {
            ok: false,
            code: "changed",
            reason: "Managed worktree root was replaced by a different directory.",
        };
    }

    const markerRaw = ops.readMarkerSync(join(rootPath, WORKTREE_ROOT_MARKER));
    const marker = markerRaw === undefined ? undefined : parseMarkerJson(markerRaw);

    if (
        marker === undefined ||
        marker.profileId !== profileTagForDataDir(canonicalDataDir) ||
        marker.dataPath !== canonicalDataDir ||
        marker.kind !== record.kind ||
        !timingSafeHexEqual(marker.token, record.token)
    ) {
        return {
            ok: false,
            code: "untrusted",
            reason:
                markerRaw === undefined
                    ? "Managed worktree root is missing its Pocket ownership marker."
                    : "Managed worktree root belongs to another profile or has an invalid marker.",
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
    const cancelled = (): ProjectResolution => ({
        ok: false,
        status: "blocked",
        code: "git-error",
        reason: "Worktree inspection was cancelled.",
    });

    if (signal?.aborted) {
        return cancelled();
    }

    const sourceCwd = await realOf(cwd);

    if (sourceCwd === undefined || (await at(sourceCwd))?.kind !== "folder") {
        return {
            ok: false,
            status: "blocked",
            code: "missing-folder",
            reason: "The selected folder does not exist or cannot be accessed.",
        };
    }

    let sourceTop: string | undefined;
    let within = "";
    let gitDir: string | undefined;
    let commonDir: string | undefined;
    let head: string | undefined;

    try {
        const out = await git(
            sourceCwd,
            [
                "rev-parse",
                "--show-toplevel",
                "--show-prefix",
                "--git-dir",
                "--git-common-dir",
                "--verify",
                "HEAD",
            ],
            { safeReadOnly: true, timeoutMs, signal },
        );
        const lines = out.replace(/\r\n/g, "\n").split("\n");

        if (lines.length >= 5 && lines[0]!.trim() !== "" && lines[4]!.trim() !== "") {
            sourceTop = await realOf(lines[0]!.trim());
            within = lines[1]!.trim();
            gitDir = await realOf(resolve(sourceCwd, lines[2]!.trim()));
            commonDir = await realOf(resolve(sourceCwd, lines[3]!.trim()));
            head = lines[4]!.trim();
        }
    } catch {
        // Fall through to distinguish "not a git repository" from "no commits yet".
    }

    if (
        sourceTop === undefined ||
        gitDir === undefined ||
        commonDir === undefined ||
        head === undefined
    ) {
        if (signal?.aborted) {
            return cancelled();
        }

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
        } catch (error) {
            // Git that did not get to answer (a busy disk) says nothing of the folder.
            if (error instanceof GitError && error.exitCode === undefined) {
                return {
                    ok: false,
                    status: "blocked",
                    code: "git-error",
                    reason: error.message,
                };
            }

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

    // In the main checkout (including `--separate-git-dir`), `--git-dir` equals `--git-common-dir`.
    // In a linked worktree, `--git-dir` is `<commonDir>/worktrees/<id>`, distinct from `commonDir`.
    const isLinkedWorktree = gitDir !== commonDir;
    let mainCheckout = sourceTop;

    if (isLinkedWorktree) {
        const validateMainCandidate = async (rawPath: string): Promise<string | undefined> => {
            const candidate = await realOf(rawPath);

            if (
                candidate === undefined ||
                candidate === commonDir ||
                isSameOrInside(commonDir, candidate, process.platform) ||
                (await at(candidate))?.kind !== "folder" ||
                (await at(join(candidate, ".git"))) === undefined
            ) {
                return undefined;
            }

            try {
                const candidateCommon = (
                    await git(candidate, ["rev-parse", "--git-common-dir"], {
                        safeReadOnly: true,
                        timeoutMs,
                        signal,
                    })
                ).trim();

                return candidateCommon !== "" &&
                    (await realOf(resolve(candidate, candidateCommon))) === commonDir
                    ? candidate
                    : undefined;
            } catch {
                return undefined;
            }
        };

        let resolvedMain: string | undefined;

        try {
            const first = parseFirstMainWorktree(
                await git(sourceTop, ["worktree", "list", "--porcelain"], {
                    safeReadOnly: true,
                    timeoutMs,
                    signal,
                }),
            );

            if (first !== undefined && !first.bare) {
                resolvedMain = await validateMainCandidate(first.path);
            }
        } catch {
            // Fall through to check `core.worktree` (for `--separate-git-dir`) or fail closed.
        }

        if (resolvedMain === undefined) {
            try {
                const configured = (
                    await git(commonDir, ["--git-dir=.", "config", "--get", "core.worktree"], {
                        safeReadOnly: true,
                        timeoutMs,
                        signal,
                    })
                ).trim();

                if (configured !== "") {
                    resolvedMain = await validateMainCandidate(resolve(commonDir, configured));
                }
            } catch {}
        }

        if (resolvedMain === undefined) {
            return {
                ok: false,
                status: "blocked",
                code: "git-error",
                reason: "Could not verify the repository's main checkout from this linked worktree; refusing to guess the destination drive.",
            };
        }

        mainCheckout = resolvedMain;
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
            isLinkedWorktree,
        },
    };
}

function isUnsafeForeignParent(
    stat: BigIntStats,
    platform: NodeJS.Platform,
    getuid?: () => number,
): boolean {
    if (platform === "win32" || getuid === undefined || stat.uid === BigInt(getuid())) {
        return false;
    }

    return (stat.mode & 0o002n) !== 0n && (stat.mode & 0o1000n) === 0n;
}

function isInsideGitRepo(
    dirPath: string,
    lstatFn: (target: string) => BigIntStats | undefined,
): boolean {
    let current = dirPath;

    for (let depth = 0; depth < 512; depth++) {
        const dotGit = safeLstat(lstatFn, join(current, ".git"));

        // Fail closed on stat errors (`EIO`/`EACCES`) or present `.git`.
        if (!dotGit.ok || dotGit.stat !== undefined) {
            return true;
        }

        const parent = dirname(current);

        if (parent === current) {
            return false;
        }

        current = parent;
    }

    // Fail closed if nesting exceeded safety bound before reaching filesystem root.
    return true;
}

const GUIDANCE_NO_WORKTREE =
    "Start the session without a worktree to work directly in the project folder.";
const GUIDANCE_OVERRIDE_FLAG =
    "Or restart Pi Pocket with --worktrees <dir> (or PI_POCKET_WORKTREES_DIR) pointing to a dedicated writable folder on a drive with free space.";

function defaultGuidance(extra?: string): string[] {
    return [...(extra === undefined ? [] : [extra]), GUIDANCE_NO_WORKTREE, GUIDANCE_OVERRIDE_FLAG];
}

function blockRoot(code: PlacementBlockCode, reason: string, extra?: string): RootSelection {
    return { ok: false, code, reason, guidance: defaultGuidance(extra) };
}

function checkCandidateRoot(params: {
    candidateRoot: string;
    parentPath: string;
    mode: "project-volume" | "override";
    canonicalDataDir: string;
    project: Pick<
        ResolvedWorktreeProject,
        "mainCheckout" | "sourceTop" | "commonDir" | "isLinkedWorktree"
    >;
    expectedVolumeKey: string;
    projectVolumeKey: string;
    registry: WorktreeRootRegistry | undefined;
    registryError?: string;
    allowCreate: boolean;
    ops: ReturnType<typeof resolveFsOps>;
}): RootSelection {
    const {
        candidateRoot,
        parentPath,
        mode,
        canonicalDataDir,
        project,
        expectedVolumeKey,
        projectVolumeKey,
        registry,
        registryError,
        allowCreate,
        ops,
    } = params;

    if (registryError !== undefined) {
        return blockRoot(
            "untrusted-existing-root",
            registryError,
            "Inspect worktree-roots.json in Pocket's data folder; Pocket will not adopt or overwrite an unreadable or changed registry.",
        );
    }

    if (
        rootOverlapsProject(candidateRoot, project, ops.platform) ||
        pathsOverlap(candidateRoot, canonicalDataDir, ops.platform)
    ) {
        return blockRoot(
            mode === "override" ? "override-overlap" : "no-safe-volume-root",
            "The selected worktree destination overlaps the repository or Pocket data folder.",
        );
    }

    const existingRes = safeLstat(ops.lstatSync, candidateRoot);

    if (!existingRes.ok) {
        return blockRoot(
            "untrusted-existing-root",
            `Could not inspect worktree root ${candidateRoot}: ${describe(existingRes.error)}`,
        );
    }

    const existing = existingRes.stat;
    const record = registry?.roots.find((item) => item.path === candidateRoot);

    const selected = (
        exists: boolean,
        volume: VolumeInfo,
        registered?: ManagedWorktreeRootRecord,
    ): RootSelection => ({
        ok: true,
        mode,
        rootPath: candidateRoot,
        parentPath,
        exists,
        volume,
        sameVolumeAsProject: volume.volumeKey === projectVolumeKey,
        ...(registered === undefined ? {} : { registered }),
    });

    if (existing !== undefined) {
        if (record === undefined) {
            return blockRoot(
                "untrusted-existing-root",
                `An unmanaged entry already exists at ${candidateRoot}. Pocket will not adopt unknown folders.`,
                `Inspect or move ${candidateRoot} if it is unused, rather than letting Pocket adopt it.`,
            );
        }

        const verified = verifyExternalWorktreeRoot(candidateRoot, canonicalDataDir, record, ops);

        if (!verified.ok) {
            return blockRoot(
                "untrusted-existing-root",
                `${candidateRoot} failed managed root verification: ${verified.reason}`,
                `Inspect ${candidateRoot}; Pocket will not write to a replaced or mismatched root.`,
            );
        }

        const volume = readVolumeInfo(candidateRoot, ops);

        if (volume === undefined || volume.volumeKey !== expectedVolumeKey) {
            return blockRoot(
                "unverified-volume",
                `Could not verify the filesystem volume for ${candidateRoot}.`,
            );
        }

        if (!ops.accessWritableSync(candidateRoot)) {
            return blockRoot(
                "root-not-writable",
                `Managed worktree root ${candidateRoot} is not writable.`,
            );
        }

        return selected(true, volume, record);
    }

    // Never recreate a missing registered root while claiming its old identities.
    if (record !== undefined) {
        return blockRoot(
            "untrusted-existing-root",
            `Registered worktree root ${candidateRoot} is currently missing or offline. Restore access instead of recreating it.`,
        );
    }

    const parentVolume = readVolumeInfo(parentPath, ops);

    if (parentVolume === undefined || parentVolume.volumeKey !== expectedVolumeKey) {
        return blockRoot(
            "unverified-volume",
            `Could not verify the filesystem volume for ${parentPath}.`,
        );
    }

    if (!ops.accessWritableSync(parentPath)) {
        return blockRoot(
            "root-not-writable",
            `Cannot create managed worktree root in ${parentPath}: directory is not writable.`,
        );
    }

    if (!allowCreate) {
        return blockRoot(
            "owner-required-for-new-root",
            "Only the owner can initialize a new managed worktree folder on this drive.",
            "Ask the owner to create the first worktree on this drive or configure --worktrees.",
        );
    }

    if ((registry?.roots.length ?? 0) >= MAX_MANAGED_WORKTREE_ROOTS) {
        return blockRoot(
            "root-limit-reached",
            `This profile already has ${MAX_MANAGED_WORKTREE_ROOTS} managed worktree roots.`,
        );
    }

    return selected(false, parentVolume);
}

/** `selectWorktreeRoot`, with the project's drive read where it may hang. */
export function findWorktreeRoot({
    fsOps,
    project,
    ...input
}: SelectWorktreeRootInput): Promise<RootSelection> {
    // Only what crosses to another process.
    const { mainCheckout, sourceTop, commonDir, isLinkedWorktree } = project;
    const plain = {
        ...input,
        project: { mainCheckout, sourceTop, commonDir, isLinkedWorktree },
    };

    return fsOps === undefined
        ? folders.read(mainCheckout, "worktreeRoot", plain)
        : Promise.resolve(selectWorktreeRoot({ ...plain, fsOps }));
}

/** `readVolumeInfo` of a drive that may not answer. */
export function findVolumeInfo(
    path: string,
    fsOps?: WorktreeStorageFsOps,
): Promise<VolumeInfo | undefined> {
    return fsOps === undefined
        ? folders.read(path, "volume", path)
        : Promise.resolve(readVolumeInfo(path, fsOps));
}

/** Where a new worktree of this project goes. It reads the drives: the server calls `findWorktreeRoot`. */
export function selectWorktreeRoot(input: SelectWorktreeRootInput): RootSelection {
    const ops = resolveFsOps(input.fsOps);
    const { project } = input;
    const canonicalDataDir = realStrict(input.dataDir, ops.realpathSync);

    if (canonicalDataDir === undefined) {
        return blockRoot("invalid-data-dir", "Pi Pocket's data folder could not be verified.");
    }

    const projectVolume = readVolumeInfo(project.mainCheckout, ops);

    if (projectVolume === undefined) {
        return blockRoot(
            "unverified-volume",
            "Could not verify the project's filesystem volume or free space.",
        );
    }

    const defaultRoot = join(canonicalDataDir, "worktrees");
    let registry: WorktreeRootRegistry | undefined;
    let registryError: string | undefined;

    if (input.registry === null) {
        registryError = "Managed worktree root registry is unavailable or changed.";
    } else if (input.registry !== undefined) {
        registry = input.registry;
    } else {
        const inspected = inspectWorktreeRootRegistry(canonicalDataDir);

        if (inspected.status === "ok") {
            registry = inspected.registry;
        } else if (inspected.status === "invalid") {
            registryError = inspected.reason;
        }
    }

    const allowCreate = input.allowCreateExternalRoot ?? true;

    if (input.overrideDir !== undefined && input.overrideDir.trim() !== "") {
        const rawOverride = input.overrideDir.trim();

        if (
            rawOverride.includes("\0") ||
            workspaceScheme(rawOverride) !== undefined ||
            !isAbsolute(rawOverride) ||
            ambiguousWindowsPath(rawOverride, ops.platform)
        ) {
            return blockRoot(
                "override-invalid",
                "The configured worktrees override path is not a valid local absolute path.",
            );
        }

        const normalizedOverride = resolve(rawOverride);
        const overrideStatRes = safeLstat(ops.lstatSync, normalizedOverride);

        if (!overrideStatRes.ok) {
            return blockRoot(
                "override-unavailable",
                `Could not inspect configured worktrees override ${normalizedOverride}: ${describe(overrideStatRes.error)}`,
            );
        }

        const overrideStat = overrideStatRes.stat;

        if (overrideStat === undefined) {
            return blockRoot(
                "override-unavailable",
                `Configured worktrees override folder ${normalizedOverride} does not exist.`,
                `Create ${normalizedOverride} or update --worktrees / PI_POCKET_WORKTREES_DIR.`,
            );
        }

        if (overrideStat.isSymbolicLink() || !overrideStat.isDirectory()) {
            return blockRoot(
                "override-invalid",
                `Configured worktrees override ${normalizedOverride} must be a real directory, not a symlink or file.`,
            );
        }

        const canonicalOverride = realStrict(normalizedOverride, ops.realpathSync);

        if (canonicalOverride !== normalizedOverride) {
            return blockRoot(
                "override-invalid",
                `Configured worktrees override ${normalizedOverride} must not pass through symlinks.`,
            );
        }

        if (isUnsafeForeignParent(overrideStat, ops.platform, ops.getuid)) {
            return blockRoot(
                "override-invalid",
                `Configured worktrees override ${canonicalOverride} is writable by other users without a sticky bit.`,
            );
        }

        if (
            comparePath(canonicalOverride, ops.platform) === comparePath(defaultRoot, ops.platform)
        ) {
            if (
                rootOverlapsProject(defaultRoot, project, ops.platform) ||
                isInsideGitRepo(defaultRoot, ops.lstatSync)
            ) {
                return blockRoot(
                    "override-overlap",
                    "The configured worktrees folder overlaps a git repository.",
                );
            }

            const volume = readVolumeInfo(defaultRoot, ops);

            if (volume === undefined) {
                return blockRoot(
                    "unverified-volume",
                    `Could not verify the filesystem volume for ${defaultRoot}.`,
                );
            }

            if (!ops.accessWritableSync(defaultRoot)) {
                return blockRoot(
                    "root-not-writable",
                    `Worktrees folder ${defaultRoot} is not writable.`,
                );
            }

            return {
                ok: true,
                mode: "override",
                rootPath: defaultRoot,
                parentPath: canonicalDataDir,
                exists: true,
                volume,
                sameVolumeAsProject: volume.volumeKey === projectVolume.volumeKey,
            };
        }

        if (
            isSameOrInside(project.mainCheckout, canonicalOverride, ops.platform) ||
            isSameOrInside(project.sourceTop, canonicalOverride, ops.platform) ||
            isSameOrInside(project.commonDir, canonicalOverride, ops.platform) ||
            isSameOrInside(canonicalDataDir, canonicalOverride, ops.platform) ||
            isInsideGitRepo(canonicalOverride, ops.lstatSync)
        ) {
            return blockRoot(
                "override-overlap",
                `Configured worktrees override ${canonicalOverride} cannot be inside a git repository or inside Pocket's data folder.`,
            );
        }

        const overrideVolume = readVolumeInfo(canonicalOverride, ops);

        if (overrideVolume === undefined) {
            return blockRoot(
                "unverified-volume",
                `Could not verify the filesystem volume or free space for ${canonicalOverride}.`,
            );
        }

        return checkCandidateRoot({
            candidateRoot: join(canonicalOverride, externalWorktreeRootName(canonicalDataDir)),
            parentPath: canonicalOverride,
            mode: "override",
            canonicalDataDir,
            project,
            expectedVolumeKey: overrideVolume.volumeKey,
            projectVolumeKey: projectVolume.volumeKey,
            registry,
            ...(registryError === undefined ? {} : { registryError }),
            allowCreate: true,
            ops,
        });
    }

    if (
        !rootOverlapsProject(defaultRoot, project, ops.platform) &&
        !isInsideGitRepo(defaultRoot, ops.lstatSync)
    ) {
        const defaultStatRes = safeLstat(ops.lstatSync, defaultRoot);

        if (defaultStatRes.ok) {
            const defaultStat = defaultStatRes.stat;
            const defaultProbePath = defaultStat === undefined ? canonicalDataDir : defaultRoot;
            const defaultIsValid =
                defaultStat === undefined ||
                (!defaultStat.isSymbolicLink() &&
                    defaultStat.isDirectory() &&
                    realStrict(defaultRoot, ops.realpathSync) === defaultRoot);

            if (defaultIsValid) {
                const defaultVolume = readVolumeInfo(defaultProbePath, ops);

                if (
                    defaultVolume !== undefined &&
                    defaultVolume.volumeKey === projectVolume.volumeKey
                ) {
                    if (!ops.accessWritableSync(defaultProbePath)) {
                        return blockRoot(
                            "root-not-writable",
                            `Managed worktrees folder ${defaultRoot} is not writable.`,
                        );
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
    }

    const rootFolderName = externalWorktreeRootName(canonicalDataDir);
    let current = dirname(project.mainCheckout);
    let lastRejection: RootSelection | undefined;

    for (let depth = 0; depth < MAX_ANCESTOR_STEPS; depth++) {
        if (current === project.mainCheckout) {
            break;
        }

        const parentStatRes = safeLstat(ops.lstatSync, current);

        if (!parentStatRes.ok) {
            break;
        }

        const parentStat = parentStatRes.stat;

        if (
            parentStat === undefined ||
            parentStat.isSymbolicLink() ||
            !parentStat.isDirectory() ||
            realStrict(current, ops.realpathSync) !== current ||
            parentStat.dev !== projectVolume.dev
        ) {
            break;
        }

        const skipParent =
            isSameOrInside(canonicalDataDir, current, ops.platform) ||
            isInsideGitRepo(current, ops.lstatSync) ||
            isUnsafeForeignParent(parentStat, ops.platform, ops.getuid);

        if (!skipParent) {
            const checked = checkCandidateRoot({
                candidateRoot: join(current, rootFolderName),
                parentPath: current,
                mode: "project-volume",
                canonicalDataDir,
                project,
                expectedVolumeKey: projectVolume.volumeKey,
                projectVolumeKey: projectVolume.volumeKey,
                registry,
                ...(registryError === undefined ? {} : { registryError }),
                allowCreate,
                ops,
            });

            if (
                checked.ok ||
                checked.code === "untrusted-existing-root" ||
                checked.code === "root-limit-reached" ||
                checked.code === "owner-required-for-new-root"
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

    return (
        lastRejection ??
        blockRoot(
            "no-safe-volume-root",
            "No safe writable directory exists outside the repository on the project's volume (the repository may sit directly on a mount point or under a read-only parent). Pocket will not silently fall back to the system drive.",
        )
    );
}

export function requiredHeadroomBytes(estimatedBytes: number): number {
    const safe = Math.max(0, Math.ceil(estimatedBytes));

    return Math.max(MIN_HEADROOM_BYTES, Math.ceil(safe * HEADROOM_RATIO));
}

export function inFlightReservationBytes(estimatedBytes: number): number {
    const safe = Math.max(0, Math.ceil(estimatedBytes));

    return safe + Math.ceil(safe * HEADROOM_RATIO);
}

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
    maxTrackedFiles?: number;
    modifiedPaths: ReadonlySet<string>;
    timeoutMs: number;
    signal?: AbortSignal;
}): Promise<{
    trackedBytes: number;
    trackedFiles: number;
    headSizesForModified: Map<string, number>;
}> {
    const { sourceTop, allocUnit, maxTrackedFiles, modifiedPaths, timeoutMs, signal } = params;

    if (signal?.aborted) {
        throw new Error("Worktree capacity estimate was aborted.");
    }

    return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(
            "git",
            [
                "-C",
                sourceTop,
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
                stdio: ["ignore", "pipe", "pipe"],
                env: {
                    ...process.env,
                    GIT_LITERAL_PATHSPECS: "1",
                    GIT_OPTIONAL_LOCKS: "0",
                    GIT_NO_LAZY_FETCH: "1",
                    LC_ALL: "C",
                },
            },
        );

        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        let trackedBytes = 0;
        let trackedFiles = 0;
        let stderr = "";
        let remainder: Buffer = Buffer.alloc(0);
        const headSizesForModified = new Map<string, number>();

        const cleanup = () => {
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }

            signal?.removeEventListener("abort", onAbort);
        };

        const finishErr = (error: Error) => {
            if (settled) {
                return;
            }

            settled = true;
            cleanup();
            child.kill("SIGTERM");
            rejectPromise(error);
        };

        const onAbort = () => finishErr(new Error("Worktree capacity estimate was aborted."));

        signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => finishErr(new WorktreeEstimateTimeoutError()), timeoutMs);
        timer.unref();

        const processRecord = (record: Buffer) => {
            if (record.length === 0 || settled) {
                return;
            }

            if (maxTrackedFiles !== undefined && trackedFiles >= maxTrackedFiles) {
                finishErr(
                    new Error(
                        `Repository exceeds the ${maxTrackedFiles.toLocaleString("en-US")}-file estimate ceiling.`,
                    ),
                );

                return;
            }

            const tab = record.indexOf(9);

            if (tab < 0) {
                finishErr(new Error("Unexpected git ls-tree output framing."));

                return;
            }

            const parts = record.subarray(0, tab).toString("utf8").trim().split(/\s+/);
            const mode = parts[0] ?? "";
            const type = parts[1] ?? "";
            const sizeToken = parts[3] ?? "";
            const path = record.subarray(tab + 1).toString("utf8");

            trackedFiles++;

            let diskSize = 0;

            if (type === "blob") {
                if (!/^\d+$/.test(sizeToken)) {
                    finishErr(
                        new Error(
                            `Unreadable or missing git object size (${sizeToken || "empty"}) for ${path}.`,
                        ),
                    );

                    return;
                }

                const rawSize = Number(sizeToken);

                diskSize = mode === "120000" ? rawSize : alignToBlock(rawSize, allocUnit);
            } else if (type === "commit") {
                diskSize = allocUnit;
            } else {
                finishErr(new Error(`Unexpected git ls-tree entry type (${type || "empty"}).`));

                return;
            }

            trackedBytes += diskSize;

            if (modifiedPaths.has(path)) {
                headSizesForModified.set(path, diskSize);
            }
        };

        child.stdout.on("data", (chunk: Buffer) => {
            if (settled) {
                return;
            }

            const combined = remainder.length === 0 ? chunk : Buffer.concat([remainder, chunk]);
            let start = 0;

            for (let i = 0; i < combined.length; i++) {
                if (combined[i] === 0) {
                    processRecord(combined.subarray(start, i));
                    start = i + 1;

                    if (settled) {
                        return;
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

        child.once("error", (error) => finishErr(error));

        child.once("close", (code) => {
            if (settled) {
                return;
            }

            if (remainder.length > 0) {
                processRecord(remainder);

                if (settled) {
                    return;
                }
            }

            if (code === 0) {
                settled = true;
                cleanup();
                resolvePromise({ trackedBytes, trackedFiles, headSizesForModified });
            } else {
                finishErr(
                    new Error(stderr.trim() || `git ls-tree exited with code ${String(code)}`),
                );
            }
        });
    });
}

function isMissingEntryError(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;

    return code === "ENOENT" || code === "ENOTDIR";
}

async function lstatIfPresent(
    target: string,
    lstatFn: (path: string) => Promise<Stats>,
): Promise<Stats | undefined> {
    try {
        return await lstatFn(target);
    } catch (error) {
        if (isMissingEntryError(error)) {
            return undefined;
        }

        throw error;
    }
}

async function estimateIncludeBytes(
    sourceTop: string,
    allocUnit: number,
    lstatFn: (path: string) => Promise<Stats>,
    signal?: AbortSignal,
): Promise<number> {
    const manifest = join(sourceTop, ".worktreeinclude");
    let handle;
    let raw = "";

    try {
        handle = await openNoFollow(manifest);
        const info = await handle.stat();

        if (!info.isFile() || info.size === 0 || info.size > MAX_INCLUDE_BYTES) {
            return 0;
        }

        const buf = Buffer.alloc(info.size);
        const { bytesRead } = await handle.read(buf, 0, info.size, 0);

        raw = buf.subarray(0, bytesRead).toString("utf8");
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;

        if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "EISDIR") {
            return 0;
        }

        throw error;
    } finally {
        await handle?.close().catch(() => undefined);
    }

    let realRoot: string;

    try {
        realRoot = await folders.read(sourceTop, "realNative", sourceTop);
    } catch (error) {
        if (isMissingEntryError(error)) {
            return 0;
        }

        throw error;
    }

    let rawCopied = 0;
    let diskBytes = 0;
    let lineCount = 0;

    for (const rawLine of raw.split(/\r?\n/)) {
        if (signal?.aborted) {
            throw new Error("Worktree capacity estimate was aborted.");
        }

        if (++lineCount > MAX_INCLUDE_LINES) {
            throw new Error(".worktreeinclude exceeds the maximum supported entry count.");
        }

        const line = rawLine.trim().replace(/\\/g, "/").replace(/\/+$/, "");

        if (line === "" || line.startsWith("#") || isAbsolute(line) || /^[A-Za-z]:/.test(line)) {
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

        const entry = await lstatIfPresent(from, lstatFn);

        if (entry === undefined || !entry.isFile()) {
            continue;
        }

        let resolvedFrom: string;

        try {
            resolvedFrom = await folders.read(sourceTop, "realNative", from);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;

            if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
                continue;
            }

            throw error;
        }

        if (
            resolvedFrom !== realRoot &&
            !isSameOrInside(realRoot, resolvedFrom, process.platform)
        ) {
            continue;
        }

        if (rawCopied + entry.size <= MAX_COPIED_BYTES) {
            rawCopied += entry.size;
            diskBytes += alignToBlock(entry.size, allocUnit);
        }
    }

    return diskBytes;
}

/**
 * Bounded, fail-closed estimate of bytes written on the destination volume for a new worktree.
 * Never returns a partial lower bound on failed, cancelled, or truncated listings.
 */
export async function estimateWorktreeBytes(
    project: Pick<ResolvedWorktreeProject, "sourceTop">,
    options: EstimateWorktreeOptions = {},
): Promise<WorktreeSizeEstimate> {
    const allocUnit = options.allocUnit ?? MIN_ALLOC_UNIT;
    const maxUntrackedFiles = options.maxUntrackedFiles ?? MAX_ESTIMATE_UNTRACKED_FILES;
    const maxModifiedFiles = options.maxModifiedFiles ?? MAX_ESTIMATE_MODIFIED_FILES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_ESTIMATE_TIMEOUT_MS;
    const signal = options.signal;
    const lstatFn = options.lstat ?? ((target: string) => lstat(target));

    if (signal?.aborted) {
        throw new Error("Worktree capacity estimate was aborted.");
    }

    const timerSignal = AbortSignal.timeout(timeoutMs);
    const gitSignal = signal === undefined ? timerSignal : AbortSignal.any([signal, timerSignal]);
    const runEstimateGit = (args: string[]): Promise<string> =>
        git(project.sourceTop, args, {
            safeReadOnly: true,
            timeoutMs: 0,
            signal: gitSignal,
        }).catch((error: unknown) => {
            if (timerSignal.aborted && !signal?.aborted) {
                throw new WorktreeEstimateTimeoutError();
            }

            throw error;
        });

    const [modifiedRaw, untrackedRaw, includeBytes] = await Promise.all([
        runEstimateGit(["diff", "--name-only", "-z", "HEAD"]),
        runEstimateGit(["ls-files", "--others", "--exclude-standard", "-z"]),
        estimateIncludeBytes(project.sourceTop, allocUnit, lstatFn, signal),
    ]);

    const modifiedList = modifiedRaw.split("\0").filter((entry) => entry !== "");

    if (modifiedList.length > maxModifiedFiles) {
        throw new Error(
            `Too many modified tracked files (${modifiedList.length}) to estimate checkout size safely.`,
        );
    }

    const untrackedList = untrackedRaw.split("\0").filter((entry) => entry !== "");

    if (untrackedList.length > maxUntrackedFiles) {
        throw new Error(
            `Too many untracked files (${untrackedList.length}) to estimate checkout size safely.`,
        );
    }

    const tracked = await streamTrackedCheckoutBytes({
        sourceTop: project.sourceTop,
        allocUnit,
        maxTrackedFiles: options.maxTrackedFiles,
        modifiedPaths: new Set(modifiedList),
        timeoutMs,
        signal,
    });

    let modifiedBytes = 0;

    for (const relPath of modifiedList) {
        if (signal?.aborted) {
            throw new Error("Worktree capacity estimate was aborted.");
        }

        const stats = await lstatIfPresent(join(project.sourceTop, relPath), lstatFn);

        if (stats === undefined || !stats.isFile()) {
            continue;
        }

        const currentDisk = alignToBlock(stats.size, allocUnit);
        const headDisk = tracked.headSizesForModified.get(relPath) ?? 0;

        if (currentDisk > headDisk) {
            modifiedBytes += currentDisk - headDisk;
        }
    }

    let untrackedRawCopied = 0;
    let untrackedBytes = 0;
    let untrackedSkippedCount = 0;

    for (const relPath of untrackedList) {
        if (signal?.aborted) {
            throw new Error("Worktree capacity estimate was aborted.");
        }

        const stats = await lstatIfPresent(join(project.sourceTop, relPath), lstatFn);

        if (stats === undefined || !stats.isFile()) {
            continue;
        }

        if (untrackedRawCopied + stats.size > MAX_COPIED_BYTES) {
            untrackedSkippedCount++;
            continue;
        }

        untrackedRawCopied += stats.size;
        untrackedBytes += alignToBlock(stats.size, allocUnit);
    }

    if (signal?.aborted) {
        throw new Error("Worktree capacity estimate was aborted.");
    }

    const estimatedBytes = tracked.trackedBytes + modifiedBytes + untrackedBytes + includeBytes;

    return {
        estimatedBytes,
        breakdown: {
            trackedBytes: tracked.trackedBytes,
            modifiedBytes,
            untrackedBytes,
            includeBytes,
        },
        trackedFiles: tracked.trackedFiles,
        untrackedSkippedCount,
        caveats: ["Builds, dependencies, and Git LFS need extra space."],
    };
}

export async function previewWorktreePlacement(
    input: PreviewWorktreeInput,
): Promise<WorktreePlacementPreview> {
    if (input.worktreesEnabled === false) {
        return {
            ok: false,
            status: "disabled",
            code: "worktrees-disabled",
            reason: WORKTREES_DISABLED_MESSAGE,
            guidance: [
                "Ask the profile owner to turn on Allow new worktrees in Settings, or start the session in the repository folder without a worktree.",
            ],
        };
    }

    const resolved = await resolveWorktreeProject(input.cwd, {
        signal: input.estimateOptions?.signal,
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

    const selection = await findWorktreeRoot({
        dataDir: input.dataDir,
        project: resolved.project,
        overrideDir: input.overrideDir,
        registry: input.registry,
        allowCreateExternalRoot: input.allowCreateExternalRoot,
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

    const placement = {
        mode: selection.mode,
        rootPath: selection.rootPath,
        exists: selection.exists,
        volumeKey: selection.volume.volumeKey,
        sameVolumeAsProject: selection.sameVolumeAsProject,
        projectRoot: resolved.project.mainCheckout,
    };

    let estimate: WorktreeSizeEstimate;

    try {
        estimate = await estimateWorktreeBytes(resolved.project, {
            ...input.estimateOptions,
            allocUnit: selection.volume.allocUnit,
        });
    } catch (error) {
        if (error instanceof WorktreeEstimateTimeoutError) {
            const reserved = input.ledger?.reservedBytes(selection.volume.volumeKey) ?? 0;
            const effective = Math.max(0, selection.volume.availableBytes - reserved);

            if (effective < requiredHeadroomBytes(0)) {
                return {
                    ok: false,
                    status: "low-space",
                    placement,
                    code: "insufficient-space",
                    reason:
                        reserved > 0
                            ? "Not enough free space remains on the destination volume after accounting for other worktree creations in progress and safety headroom."
                            : "Not enough free space on the destination volume for this worktree and safety headroom.",
                    guidance: defaultGuidance(
                        "Free disk space on the destination volume (or remove old archived worktrees) and try again.",
                    ),
                };
            }

            return { ok: true, status: "ready", placement };
        }

        return {
            ok: false,
            status: "blocked",
            placement,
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
    const space = {
        availableBytes,
        effectiveAvailableBytes,
        inFlightReservedBytes,
        estimatedBytes: estimate.estimatedBytes,
        headroomBytes,
        requiredBytes,
        remainingAfterBytes,
        lowSpaceWarning:
            adequate &&
            remainingAfterBytes < Math.max(LOW_SPACE_WARNING_FLOOR_BYTES, estimate.estimatedBytes),
        breakdown: estimate.breakdown,
        trackedFiles: estimate.trackedFiles,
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

    return { ok: true, status: "ready", placement, space };
}

function finiteNumber(value: number): number {
    return Number.isFinite(value) ? value : 0;
}

export function worktreeDestinationLabel(mode: WorktreeRootMode): string {
    if (mode === "override") {
        return "Configured worktree override";
    }

    if (mode === "project-volume") {
        return "Project drive";
    }

    return "Pi Pocket data folder (same drive)";
}

export function worktreeErrorStatus(code: PlacementBlockCode): number {
    if (code === "worktrees-disabled" || code === "owner-required-for-new-root") {
        return 403;
    }

    if (code === "remote-workspace" || code === "not-git-repo" || code === "no-commits") {
        return 400;
    }

    return 409;
}

/**
 * Role-safe explanation for a worktree block code. Never leaks host paths, raw Git stderr,
 * ownership markers, registry paths/contents, tokens, or device IDs.
 */
export function safeWorktreeReason(
    code: PlacementBlockCode,
    options: { isOwner: boolean; inFlightReservedBytes?: number },
): string {
    const { isOwner, inFlightReservedBytes = 0 } = options;

    switch (code) {
        case "worktrees-disabled":
            return WORKTREES_DISABLED_MESSAGE;
        case "remote-workspace":
            return "Remote workspaces do not support worktrees.";
        case "not-git-repo":
            return "This folder is not in a git repository, so it cannot have a worktree.";
        case "no-commits":
            return "The repository has no commits yet: commit once, then try again.";
        case "missing-folder":
            return "The selected folder does not exist or cannot be accessed.";
        case "git-error":
            return "Could not verify the git repository for worktree placement. Git may be slow on a busy disk: try again.";
        case "invalid-data-dir":
            return isOwner
                ? "Pi Pocket's data folder could not be verified."
                : "Worktree storage is currently unavailable.";
        case "unverified-volume":
            return isOwner
                ? "Could not verify the destination filesystem volume or free space."
                : "Could not verify available space on the destination drive.";
        case "override-invalid":
            return isOwner
                ? "The configured worktrees override (--worktrees / PI_POCKET_WORKTREES_DIR) is not a valid local directory."
                : "Worktree storage configuration is currently unavailable.";
        case "override-unavailable":
            return isOwner
                ? "The configured worktrees override folder is missing or inaccessible."
                : "Worktree storage configuration is currently unavailable.";
        case "override-overlap":
            return isOwner
                ? "The configured worktrees override overlaps the repository or Pi Pocket's data folder."
                : "Worktree storage cannot be placed for this repository.";
        case "no-safe-volume-root":
            return isOwner
                ? "No safe writable directory exists outside the repository on the project's drive. Pocket will not silently fall back to the system drive."
                : "No safe writable worktree location is available on the project's drive.";
        case "root-not-writable":
            return isOwner
                ? "The managed worktree destination folder is not writable."
                : "The worktree destination is not writable.";
        case "untrusted-existing-root":
            return isOwner
                ? "Managed worktree storage verification failed; refusing to adopt, overwrite, or write to an untrusted or unavailable root."
                : "Worktree storage is currently unavailable.";
        case "owner-required-for-new-root":
            return "Only the owner can initialize a new managed worktree folder on this drive.";
        case "root-limit-reached":
            return isOwner
                ? `This profile already has ${MAX_MANAGED_WORKTREE_ROOTS} managed worktree roots.`
                : "The managed worktree storage limit has been reached.";
        case "estimate-failed":
            return "Could not safely estimate the disk space required for this worktree.";
        case "insufficient-space":
            return inFlightReservedBytes > 0
                ? "Not enough free space remains on the destination drive after accounting for other worktree creations in progress and safety headroom."
                : "Not enough free space on the destination drive for this worktree and safety headroom.";
    }
}

export function safeWorktreeGuidance(
    code: PlacementBlockCode,
    options: { isOwner: boolean },
): string[] | undefined {
    const { isOwner } = options;

    if (code === "remote-workspace" || code === "not-git-repo" || code === "no-commits") {
        return undefined;
    }

    if (code === "worktrees-disabled") {
        return [
            isOwner
                ? "Turn on Allow new worktrees in Settings, or start the session without a worktree."
                : "Ask the profile owner to turn on Allow new worktrees in Settings, or start the session without a worktree.",
        ];
    }

    if (code === "owner-required-for-new-root") {
        return [
            isOwner
                ? GUIDANCE_NO_WORKTREE
                : "Ask the profile owner to create the first worktree on this drive, or start the session without a worktree.",
        ];
    }

    if (code === "insufficient-space") {
        return isOwner
            ? [
                  "Free disk space on the destination drive (or remove old archived worktrees) and try again.",
                  GUIDANCE_NO_WORKTREE,
                  GUIDANCE_OVERRIDE_FLAG,
              ]
            : [
                  GUIDANCE_NO_WORKTREE,
                  "Or ask the profile owner to free space on the destination drive.",
              ];
    }

    return isOwner
        ? [GUIDANCE_NO_WORKTREE, GUIDANCE_OVERRIDE_FLAG]
        : [
              GUIDANCE_NO_WORKTREE,
              "Or ask the profile owner to check worktree storage availability.",
          ];
}

export function formatWorktreePreviewForClient(
    preview: WorktreePlacementPreview,
    options: { isOwner: boolean; formatOwnerPath?: (path: string) => string },
): WorktreePreviewView {
    const { isOwner, formatOwnerPath = (path: string) => path } = options;
    const placement: WorktreePreviewPlacementView | undefined =
        preview.placement === undefined
            ? undefined
            : {
                  mode: preview.placement.mode,
                  isOverride: preview.placement.mode === "override",
                  sameVolumeAsProject: preview.placement.sameVolumeAsProject,
                  exists: preview.placement.exists,
                  destinationLabel: worktreeDestinationLabel(preview.placement.mode),
                  ...(isOwner
                      ? { destinationPath: formatOwnerPath(preview.placement.rootPath) }
                      : {}),
              };
    const space: WorktreePreviewSpaceView | undefined =
        preview.space === undefined
            ? undefined
            : {
                  availableBytes: finiteNumber(preview.space.availableBytes),
                  effectiveAvailableBytes: finiteNumber(preview.space.effectiveAvailableBytes),
                  inFlightReservedBytes: finiteNumber(preview.space.inFlightReservedBytes),
                  estimatedBytes: finiteNumber(preview.space.estimatedBytes),
                  headroomBytes: finiteNumber(preview.space.headroomBytes),
                  requiredBytes: finiteNumber(preview.space.requiredBytes),
                  remainingAfterBytes: finiteNumber(preview.space.remainingAfterBytes),
                  lowSpaceWarning: preview.space.lowSpaceWarning === true,
                  trackedFiles: finiteNumber(preview.space.trackedFiles),
                  caveats: [...preview.space.caveats],
              };
    const reason =
        preview.code === undefined
            ? undefined
            : safeWorktreeReason(preview.code, {
                  isOwner,
                  inFlightReservedBytes: space?.inFlightReservedBytes,
              });
    const guidance =
        preview.code === undefined ? undefined : safeWorktreeGuidance(preview.code, { isOwner });

    return {
        ok: preview.ok === true,
        status: preview.status,
        ...(preview.code === undefined ? {} : { code: preview.code }),
        ...(placement === undefined ? {} : { placement }),
        ...(space === undefined ? {} : { space }),
        ...(reason === undefined ? {} : { reason }),
        ...(guidance === undefined ? {} : { guidance }),
    };
}
