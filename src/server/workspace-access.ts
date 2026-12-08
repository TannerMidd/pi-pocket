/**
 * Bounded, read-only workspace access over `ExecutionEnv` (Files, Changes, current branch, and `@`
 * suggestions).
 *
 * Confinement model and security invariants:
 * - Best-effort filtering, NOT a security sandbox: `EnvWorkspaceAccess` checks canonical-root
 *   containment before pathname-based directory walking, file views, and Git/diff commands, and
 *   opens regular files at their verified canonical path with `noFollow: true` (final-component
 *   `O_NOFOLLOW` on POSIX). Because `ExecutionEnv` does not expose descriptor-anchored
 *   (`openat2` / `RESOLVE_BENEATH`) subtree operations, ancestor directories can still change
 *   between checks on a mutable filesystem. Core therefore restricts remote `WorkspaceAccess`
 *   fail-closed to the live account owner (who already holds SSH shell authority on the machine)
 *   before provider acquisition or network I/O, leaving non-owner callers disabled until a provider
 *   exposes descriptor-anchored confinement throughout every operation.
 * - POSIX-only in this slice: Windows (`win32`/`windows`) and non-POSIX platforms or Windows-shaped
 *   paths are explicitly denied with `WorkspaceAccessError("unsupported_platform")` without
 *   invoking `ExecutionEnv` or applying POSIX rules to Windows paths.
 * - Canonical confinement: every target path is resolved inside the canonical remote workspace root
 *   (and never expanded through `~` or `file://`), and symlinks resolving outside the root are
 *   refused. Regular file reads open the verified canonical path with `noFollow: true`.
 * - Portable secret exclusion: `.env` files (non-templates) and `/.pi/agent/auth.json` are omitted
 *   from listings and change summaries and refused on direct read/view/diff (both lexically and
 *   after symlink resolution).
 * - Fixed Git actions only (no arbitrary command execution, no `git fetch`, no shell string
 *   interpolation — argv arrays only). Every remote Git invocation carries rule 33 `-c` overrides
 *   and safe env vars before the subcommand; `--no-ext-diff` and `--no-textconv` are passed only on
 *   `diff` subcommands where syntactically supported; `status`, `diff`, and mutating Git actions
 *   inspect effective `filter.*` / `diff.*` driver config key names fail-closed first and neutralize
 *   them.
 * - Remote write limits: remote revert only restores single tracked regular files committed in
 *   `HEAD` (deleting untracked or never-committed newly added files is not supported remotely).
 *   Confirmations pin canonical repository root and real `.git` physical filesystem identity
 *   (`st_dev`/`st_ino`) via a fixed bounded `stat` argv call separately from Git commit/branch/file
 *   state, failing closed when physical identity cannot be verified. All pin checks are
 *   pre-dispatch checks, not atomic locks against unrelated OS processes or external sessions
 *   modifying the remote host concurrently.
 * - Redacted errors: caller-visible `WorkspaceAccessError` messages are static, non-secret-bearing
 *   categories by code and never propagate raw provider diagnostics, Git stderr, config text,
 *   argv, or remote paths.
 * - Real bounds: `openDirReader` page/scan/time limits, `openBinaryReader` byte limits, and live
 *   `onOutput` byte/time enforcement that aborts and kills the remote subprocess immediately rather
 *   than tail-truncating after buffering unbounded output.
 */
import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import {
    awaitWithContext,
    BACKGROUND_CONTEXT,
    type Context,
    withAbortSignal,
} from "@earendil-works/chord/context";
import type { ExecutionEnv, FileError, FileInfo } from "@earendil-works/pi-durable/env";
import {
    type Branches,
    type Head,
    type LocalBranch,
    localName,
    type RemoteBranch,
} from "./branches.ts";
import { type ChangeKind, parseNumstat, parseStatus } from "./changes.ts";
import type { FileView } from "./files.ts";
import { isEnvFile } from "./secrets.ts";

/** Supported POSIX platform names for `EnvWorkspaceAccess`. */
const SUPPORTED_POSIX_PLATFORMS = new Set(["linux", "darwin", "android"]);
/** ASCII control characters and Unicode line/paragraph separators disallowed in root paths. */
const ROOT_CONTROL_CHARS = /[\p{Cc}\u2028\u2029]/u;
/** Windows drive prefix (`C:/`, `C:\`, or bare `C:`). */
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:(?:[\\/]|$)/;
/** Maximum length of a remote canonical root path. */
const MAX_ROOT_PATH_LENGTH = 4096;
/** Image extensions matching `src/server/files.ts`. */
const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
/** Suffix appended when a Git diff is cut at the byte bound (matches `src/server/changes.ts`). */
const DIFF_TRUNCATION_SUFFIX = "\n… the rest of the diff is left out …\n";

/** Dependency and build folders skipped by bounded walks (matches `src/server/files.ts`). */
const WALK_SKIP = new Set([
    "node_modules",
    "__pycache__",
    "bower_components",
    "venv",
    "site-packages",
    "target",
    "dist-newstyle",
]);
/** Virtual Linux root directories never walked. */
const LINUX_ROOT_SKIP = new Set(["/proc", "/sys", "/dev", "/run"]);

/** Hard upper bounds for `EnvWorkspaceAccess` operations. */
const HARD_MAX_TIMEOUT_MS = 30_000;
const HARD_MAX_READ_BYTES = 2 * 1024 * 1024;
const HARD_MAX_DIR_ENTRIES = 5_000;
const HARD_MAX_DIR_PAGES = 200;
const HARD_MAX_DIR_SCANNED = 50_000;
const HARD_MAX_LIST_FILES = 100_000;
const HARD_MAX_LIST_BYTES = 8 * 1024 * 1024;
const HARD_MAX_WALK_DIRS = 5_000;
const HARD_MAX_WALK_PAGES = 500;
const HARD_MAX_WALK_SCANNED = 100_000;
const HARD_MAX_DIFF_BYTES = 1024 * 1024;
const HARD_MAX_GIT_STDOUT_BYTES = 8 * 1024 * 1024;
const HARD_MAX_GIT_STDERR_BYTES = 64 * 1024;

/** Default operational bounds. */
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const DEFAULT_READ_BYTES = 512 * 1024;
const DEFAULT_DIR_ENTRIES = 1_000;
const DEFAULT_DIR_PAGE_SIZE = 256;
const DEFAULT_DIR_SCANNED = 20_000;
const DEFAULT_LIST_FILES = 50_000;
const DEFAULT_LIST_BYTES = 4 * 1024 * 1024;
const DEFAULT_DIFF_BYTES = 300_000;
const DEFAULT_GIT_STATUS_BYTES = 4 * 1024 * 1024;
const DEFAULT_GIT_SMALL_BYTES = 64 * 1024;
const DEFAULT_GIT_REFS_BYTES = 4 * 1024 * 1024;
const MAX_CHANGED_FILES = 500;
const MAX_UNTRACKED_COUNTS = 100;
const MAX_COUNTED_BYTES = 2_000_000;
/** Maximum stdout/stderr bytes accepted from bounded physical directory `stat` probes. */
const MAX_STAT_STDOUT_BYTES = 512;
const MAX_STAT_STDERR_BYTES = 4096;
const POSIX_S_IFMT = 0o170000;
const POSIX_S_IFDIR = 0o040000;
const POSIX_S_IFREG = 0o100000;
const POSIX_PERM_MASK = 0o7777;

/** Fixed base directory name beneath canonical remote cwd for explicit owner-only session uploads. */
export const REMOTE_UPLOAD_BASE_DIR = ".pi-pocket-uploads";
/** Hard upper bound on a single explicit remote session file upload (10 MiB). */
export const REMOTE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
/** Hard upper bound on streamed chunks per explicit remote session file upload. */
export const REMOTE_UPLOAD_MAX_CHUNKS = 4_096;
/** Hard upper bound on total wall-clock time for one explicit remote session file upload. */
export const REMOTE_UPLOAD_TIMEOUT_MS = 60_000;
const UPLOAD_HASH_CHUNK_BYTES = 256 * 1024;
const UPLOAD_CLEANUP_TIMEOUT_MS = 5_000;
const MAX_ID_STDOUT_BYTES = 64;
const MAX_UPLOAD_STAT_STDOUT_BYTES = 1_024;
const MAX_UPLOAD_HELPER_OUTPUT_BYTES = 4_096;
const UPLOAD_LABEL_UNSAFE_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const SAFE_SERVER_UPLOAD_FILENAME = /^[a-z0-9][A-Za-z0-9._-]{0,119}$/;
/** Maximum size of a tracked file hashed for exact remote revert identity (2 MiB). */
const MAX_REVERT_HASH_BYTES = 2 * 1024 * 1024;
/** Chunk size when hashing a file through `openBinaryReader` (256 KiB). */
const REVERT_HASH_CHUNK_BYTES = 256 * 1024;
/** Maximum length of a branch name accepted by remote branch switch. */
const MAX_BRANCH_NAME_LENGTH = 255;
/** Git repository markers indicating an in-progress merge, rebase, cherry-pick, revert, or bisect. */
const ACTIVE_GIT_OP_MARKERS = [
    "MERGE_HEAD",
    "REBASE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "rebase-merge",
    "rebase-apply",
] as const;
const MAX_BRANCHES = 1_000;
const GIT_CONCURRENCY = 4;

/** Driver config inspection bounds (matches `src/server/worktrees.ts`). */
const MAX_DRIVER_CONFIG_BYTES = 64 * 1024;
const MAX_DRIVER_CONFIG_KEYS = 512;
const MAX_DRIVER_COUNT = 128;
const MAX_DRIVER_NAME_LENGTH = 256;
const DRIVER_CONFIG_TIMEOUT_MS = 10_000;
const DRIVER_CONFIG_KEY_REGEX =
    "^(filter\\..*\\.(clean|smudge|process|required)|diff\\..*\\.(textconv|command))$";

/**
 * Per-command Git `-c` flags placed before every remote Git subcommand (security rule 33 plus
 * hooks, attributes, submodules, protocols, ssh, and prompt neutralization).
 */
export const SAFE_REMOTE_GIT_FLAGS = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.attributesFile=/dev/null",
    "-c",
    "core.autocrlf=false",
    "-c",
    "diff.external=",
    "-c",
    "core.pager=cat",
    "-c",
    "core.sshCommand=false",
    "-c",
    "core.askPass=",
    "-c",
    "credential.helper=",
    "-c",
    "safe.bareRepository=explicit",
    "-c",
    "submodule.recurse=false",
    "-c",
    "fetch.recurseSubmodules=false",
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.file.allow=never",
] as const;

/**
 * Diff-level flags placed after `git diff` (the only subcommand where `--no-ext-diff` and
 * `--no-textconv` are syntactically valid).
 */
export const SAFE_REMOTE_GIT_DIFF_FLAGS = [
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
] as const;

/**
 * Environment variables set on every remote Git invocation to prevent lazy promisor fetches,
 * interactive prompts, external diff overrides, optional locks, pathspec globs, and locale drift.
 */
export const SAFE_REMOTE_GIT_ENV: Readonly<Record<string, string>> = {
    GIT_LITERAL_PATHSPECS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_PAGER: "cat",
    GIT_EXTERNAL_DIFF: "",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    GIT_SSH_COMMAND: "false",
    LC_ALL: "C",
};

/** Typed failure codes returned by `WorkspaceAccessError`. */
export type WorkspaceAccessErrorCode =
    | "unsupported_platform"
    | "unsupported_operation"
    | "invalid_path"
    | "forbidden"
    | "not_found"
    | "not_directory"
    | "is_directory"
    | "not_repository"
    | "stale"
    | "conflict"
    | "limit_exceeded"
    | "timeout"
    | "aborted"
    | "git_unsafe"
    | "unknown_outcome"
    | "unavailable";

/** Structured error thrown by `WorkspaceAccess` implementations. */
export class WorkspaceAccessError extends Error {
    readonly code: WorkspaceAccessErrorCode;

    constructor(code: WorkspaceAccessErrorCode, message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "WorkspaceAccessError";
        this.code = code;
    }
}

export interface WorkspaceAccessLimits {
    readonly timeoutMs: number;
    readonly gitTimeoutMs: number;
    readonly maxReadBytes: number;
    readonly maxDirEntries: number;
    readonly dirPageSize: number;
    readonly maxDirPages: number;
    readonly maxDirScanned: number;
    readonly maxListFiles: number;
    readonly maxListBytes: number;
    readonly maxWalkDirs: number;
    readonly maxWalkPages: number;
    readonly maxWalkScanned: number;
    readonly maxDiffBytes: number;
    readonly maxGitStatusBytes: number;
    readonly maxGitRefsBytes: number;
    readonly maxGitStderrBytes: number;
}

export interface WorkspaceListDirOptions {
    readonly maxEntries?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

export interface WorkspaceDirEntry {
    readonly name: string;
    readonly dir: boolean;
}

export interface WorkspaceDirListing {
    readonly path: string;
    readonly display: string;
    readonly entries: WorkspaceDirEntry[];
    readonly truncated: boolean;
}

export interface WorkspaceListFilesOptions {
    readonly maxFiles?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

export interface WorkspaceFileListing {
    readonly files: string[];
    readonly truncated: boolean;
}

export interface WorkspaceViewOptions {
    readonly maxBytes?: number;
    readonly maxEntries?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

export type WorkspaceFileView = { readonly path: string; readonly display: string } & FileView;

export interface WorkspaceReadOptions {
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

export interface WorkspaceReadResult {
    readonly path: string;
    readonly display: string;
    readonly bytes: Uint8Array;
    readonly size: number;
    readonly truncated: boolean;
}

export interface WorkspaceGitOptions {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

export type WorkspaceGitHead = Head;

export interface WorkspaceGitChangedFile {
    readonly path: string;
    readonly kind: ChangeKind;
    readonly added?: number;
    readonly removed?: number;
    readonly version?: string;
}

export interface WorkspaceGitChanges {
    /** Canonical remote workspace root path in the remote namespace (used to join session edits). */
    readonly root?: string;
    readonly repo?: { readonly root: string; readonly branch?: string; readonly head?: string };
    readonly files: WorkspaceGitChangedFile[];
    readonly more: number;
}

export type WorkspaceGitBranches = Branches;

/** Optional per-operation write capabilities advertised by an opted-in `WorkspaceProvider` / `WorkspaceAccess`. */
export interface WorkspaceWriteCapabilities {
    readonly revertChange?: boolean;
    readonly switchLocalBranch?: boolean;
    readonly uploadFile?: boolean;
}

/** Pinned remote repository + tracked file identity carried from preflight to revert dispatch. */
export interface WorkspaceGitRevertPin {
    /** Opaque physical checkout identity binding canonical root + `.git` `(st_dev, st_ino)`. */
    readonly repoId: string;
    readonly headRef: string | null;
    readonly headSha: string;
    readonly path: string;
    readonly statusCode: string;
    readonly kind: "modified" | "deleted";
    readonly headBlob: string;
    readonly indexBlob: string | null;
    readonly worktreeVersion: string | null;
    readonly worktreeSha256: string | null;
}

/** Result of bounded remote revert preflight. */
export interface WorkspaceGitRevertPreflight {
    readonly supported: boolean;
    readonly reason?: string;
    readonly path: string;
    readonly kind?: ChangeKind;
    readonly head?: WorkspaceGitHead;
    readonly pin?: WorkspaceGitRevertPin;
}

/** Pinned request passed to `WorkspaceAccess.gitRevertChange`. */
export interface WorkspaceGitRevertRequest {
    readonly pin: WorkspaceGitRevertPin;
    /** Optional synchronous callback run immediately before the mutating command to recheck live authority/idle state. */
    readonly beforeDispatch?: () => void;
}

/** Result of a completed remote tracked-file revert. */
export interface WorkspaceGitRevertResult {
    readonly path: string;
    readonly kind: "modified" | "deleted";
    readonly deleted: false;
}

/** Pinned remote repository + target local branch commit carried from preflight to branch switch dispatch. */
export interface WorkspaceGitSwitchBranchPin {
    /** Opaque physical checkout identity binding canonical root + `.git` `(st_dev, st_ino)`. */
    readonly repoId: string;
    readonly headRef: string | null;
    readonly headSha: string | null;
    readonly branch: string;
    readonly targetCommit: string;
}

/** Result of bounded remote local-branch switch preflight. */
export interface WorkspaceGitSwitchBranchPreflight {
    readonly supported: boolean;
    readonly reason?: string;
    readonly name: string;
    readonly currentHead?: WorkspaceGitHead;
    readonly targetCommit?: string;
    readonly targetSubject?: string;
    readonly changedCount?: number;
    readonly pin?: WorkspaceGitSwitchBranchPin;
}

/** Pinned request passed to `WorkspaceAccess.gitSwitchLocalBranch`. */
export interface WorkspaceGitSwitchBranchRequest {
    readonly pin: WorkspaceGitSwitchBranchPin;
    /** Optional synchronous callback run immediately before the mutating command to recheck live authority/idle state. */
    readonly beforeDispatch?: () => void;
}

/** Result of a completed remote local-branch switch. */
export interface WorkspaceGitSwitchBranchResult {
    readonly branch: string;
    readonly previousBranch?: string;
    readonly head: WorkspaceGitHead;
}

/** Request passed to `WorkspaceAccess.uploadSessionFile` for explicit owner-only remote uploads. */
export interface WorkspaceRemoteUploadRequest {
    /** Positive integer session id scoping the fixed private subfolder beneath canonical remote cwd. */
    readonly sessionId: number;
    /** Untrusted client filename; sanitized to display text / optional safe extension only. */
    readonly originalName: string;
    /** Bounded raw upload bytes (Uint8Array or async chunk iterable). */
    readonly bytes: AsyncIterable<Uint8Array> | Uint8Array;
    /** Optional max byte bound (clamped to `REMOTE_UPLOAD_MAX_BYTES`). */
    readonly maxBytes?: number;
    /** Optional max chunk count bound (clamped to `REMOTE_UPLOAD_MAX_CHUNKS`). */
    readonly maxChunks?: number;
    /** Synchronous authority/generation/idle recheck run early, after body read, and right before publication. */
    readonly beforePublish?: () => void;
}

/** Optional timing and cancellation controls for `WorkspaceAccess.uploadSessionFile`. */
export interface WorkspaceRemoteUploadOptions {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}

/** Non-secret metadata returned after verified no-clobber publication of a remote session upload. */
export interface WorkspaceRemoteUploadResult {
    /** Session-relative POSIX path beneath canonical remote cwd. */
    readonly relativePath: string;
    /** Session-relative private upload folder (`.pi-pocket-uploads/session-<id>`). */
    readonly folder: string;
    /** Server-generated unique filename inside the private session folder. */
    readonly fileName: string;
    /** Sanitized single-line display label derived from the untrusted client filename. */
    readonly originalLabel: string;
    /** Exact byte length received and verified on the published remote file. */
    readonly size: number;
    /** Lowercase hex SHA-256 digest computed from received bytes and verified on the remote file. */
    readonly sha256: string;
}

/** Audit event emitted only when a mutating remote operation is dispatched. */
export interface WorkspaceWriteAuditEvent {
    readonly operation: "git-revert" | "git-switch-branch" | "upload-file";
    readonly subject: string;
    readonly ok: boolean;
    readonly detail?: string;
}

/**
 * Bounded workspace access for Files, Changes, current branch, `@` suggestions, and optional
 * operation-scoped owner-only Git writes (`revertChange`, `switchLocalBranch`).
 * Providers expose this optionally via `WorkspaceProvider.workspaceAccess(cwd)`.
 *
 * Confinement is fail-closed owner-only by default: pathname-based checks are best-effort
 * filtering rather than a descriptor-anchored security sandbox, so core restricts remote
 * `WorkspaceAccess` to the live account owner before provider acquisition or network I/O.
 */
export interface WorkspaceAccess {
    readonly writeCapabilities?: WorkspaceWriteCapabilities;
    listDir(path?: string, options?: WorkspaceListDirOptions): Promise<WorkspaceDirListing>;
    listFiles(options?: WorkspaceListFilesOptions): Promise<WorkspaceFileListing>;
    viewFile(path: string, options?: WorkspaceViewOptions): Promise<WorkspaceFileView>;
    readFile(path: string, options?: WorkspaceReadOptions): Promise<WorkspaceReadResult>;
    gitHead(options?: WorkspaceGitOptions): Promise<WorkspaceGitHead | undefined>;
    gitChanges(options?: WorkspaceGitOptions): Promise<WorkspaceGitChanges>;
    gitDiff(path: string, options?: WorkspaceGitOptions): Promise<string>;
    gitBranches(options?: WorkspaceGitOptions): Promise<WorkspaceGitBranches>;
    gitRevertPreflight?(
        path: string,
        options?: WorkspaceGitOptions,
    ): Promise<WorkspaceGitRevertPreflight>;
    gitRevertChange?(
        request: WorkspaceGitRevertRequest,
        options?: WorkspaceGitOptions,
    ): Promise<WorkspaceGitRevertResult>;
    gitSwitchBranchPreflight?(
        name: string,
        options?: WorkspaceGitOptions,
    ): Promise<WorkspaceGitSwitchBranchPreflight>;
    gitSwitchLocalBranch?(
        request: WorkspaceGitSwitchBranchRequest,
        options?: WorkspaceGitOptions,
    ): Promise<WorkspaceGitSwitchBranchResult>;
    uploadSessionFile?(
        request: WorkspaceRemoteUploadRequest,
        options?: WorkspaceRemoteUploadOptions,
    ): Promise<WorkspaceRemoteUploadResult>;
}

export interface EnvWorkspaceAccessOptions {
    readonly env: ExecutionEnv;
    /** Workspace root in the remote path namespace (must be an absolute POSIX path). */
    readonly rootPath: string;
    /** Known remote platform (e.g. `"linux"`, `"darwin"`, `"android"`, `"win32"`). */
    readonly platform?: string;
    /** Optional synchronous availability recheck called before and after every operation. */
    readonly checkAvailable?: () => string | undefined;
    /** Optional synchronous state/trust generation counter checked across async awaits within one operation. */
    readonly generation?: () => number;
    /** Optional limit overrides (clamped to hard ceilings). */
    readonly limits?: Partial<WorkspaceAccessLimits>;
    /** Explicit opt-in per-operation write capabilities; disabled by default. */
    readonly allowWrites?: WorkspaceWriteCapabilities;
    /** Optional audit hook called only when an actual remote write primitive is dispatched. */
    readonly onWriteAudit?: (event: WorkspaceWriteAuditEvent) => void;
    /**
     * Optional synchronous per-write reservation gate called on entry to mutating operations
     * (`gitRevertChange`, `gitSwitchLocalBranch`, `uploadSessionFile`). Returns a release callback
     * invoked in `finally` after all remote write/cleanup I/O completes, or throws when writes
     * must be refused (for example, while an SSH terminal is active on the same machine).
     */
    readonly acquireWriteGate?: (
        operation: "git-revert" | "git-switch-branch" | "upload-file",
    ) => () => void;
    /** Internal-only deterministic server filename generator override for collision tests. */
    readonly uploadNameGenerator?: (originalName: string) => string;
}

/** Runtime shape guard for untrusted provider `workspaceAccess(cwd)` return values. */
export function isWorkspaceAccess(value: unknown): value is WorkspaceAccess {
    if (typeof value !== "object" || value === null) {
        return false;
    }

    const candidate = value as Record<string, unknown>;

    return (
        typeof candidate.listDir === "function" &&
        typeof candidate.listFiles === "function" &&
        typeof candidate.viewFile === "function" &&
        typeof candidate.readFile === "function" &&
        typeof candidate.gitHead === "function" &&
        typeof candidate.gitChanges === "function" &&
        typeof candidate.gitDiff === "function" &&
        typeof candidate.gitBranches === "function"
    );
}

/** True when `candidate` is `root` or strictly beneath `root` in the POSIX path namespace. */
export function isInsidePosixRoot(root: string, candidate: string): boolean {
    if (!root.startsWith("/") || !candidate.startsWith("/")) {
        return false;
    }

    const normalizedRoot = posix.normalize(root);
    const normalizedCandidate = posix.normalize(candidate);

    if (normalizedRoot === "/") {
        return normalizedCandidate.startsWith("/");
    }

    const cleanRoot = normalizedRoot.replace(/\/+$/, "");

    return normalizedCandidate === cleanRoot || normalizedCandidate.startsWith(`${cleanRoot}/`);
}

/**
 * True when a POSIX path names a portable secret file (`.env` files other than templates, or
 * `/.pi/agent/auth.json`). Checked case-insensitively and NFC-normalized to cover case-insensitive
 * filesystems such as macOS APFS.
 */
export function isPortableSecretPath(posixPath: string): boolean {
    const normalized = posixPath.normalize("NFC");
    const lower = normalized.toLowerCase();

    if (
        lower === "/.pi/agent/auth.json" ||
        lower.endsWith("/.pi/agent/auth.json") ||
        lower.includes("/.pi/agent/auth.json/")
    ) {
        return true;
    }

    const segments = normalized.split("/");

    for (const segment of segments) {
        if (segment !== "" && isEnvFile(segment)) {
            return true;
        }
    }

    return false;
}

function clampBound(value: number | undefined, fallback: number, hardMax: number): number {
    if (value === undefined || !Number.isFinite(value) || value <= 0) {
        return fallback;
    }

    return Math.min(Math.floor(value), hardMax);
}

function resolveLimits(overrides?: Partial<WorkspaceAccessLimits>): WorkspaceAccessLimits {
    return {
        timeoutMs: clampBound(overrides?.timeoutMs, DEFAULT_TIMEOUT_MS, HARD_MAX_TIMEOUT_MS),
        gitTimeoutMs: clampBound(
            overrides?.gitTimeoutMs,
            DEFAULT_GIT_TIMEOUT_MS,
            HARD_MAX_TIMEOUT_MS,
        ),
        maxReadBytes: clampBound(overrides?.maxReadBytes, DEFAULT_READ_BYTES, HARD_MAX_READ_BYTES),
        maxDirEntries: clampBound(
            overrides?.maxDirEntries,
            DEFAULT_DIR_ENTRIES,
            HARD_MAX_DIR_ENTRIES,
        ),
        dirPageSize: clampBound(
            overrides?.dirPageSize,
            DEFAULT_DIR_PAGE_SIZE,
            HARD_MAX_DIR_ENTRIES,
        ),
        maxDirPages: clampBound(overrides?.maxDirPages, HARD_MAX_DIR_PAGES, HARD_MAX_DIR_PAGES),
        maxDirScanned: clampBound(
            overrides?.maxDirScanned,
            DEFAULT_DIR_SCANNED,
            HARD_MAX_DIR_SCANNED,
        ),
        maxListFiles: clampBound(overrides?.maxListFiles, DEFAULT_LIST_FILES, HARD_MAX_LIST_FILES),
        maxListBytes: clampBound(overrides?.maxListBytes, DEFAULT_LIST_BYTES, HARD_MAX_LIST_BYTES),
        maxWalkDirs: clampBound(overrides?.maxWalkDirs, HARD_MAX_WALK_DIRS, HARD_MAX_WALK_DIRS),
        maxWalkPages: clampBound(overrides?.maxWalkPages, HARD_MAX_WALK_PAGES, HARD_MAX_WALK_PAGES),
        maxWalkScanned: clampBound(
            overrides?.maxWalkScanned,
            HARD_MAX_WALK_SCANNED,
            HARD_MAX_WALK_SCANNED,
        ),
        maxDiffBytes: clampBound(overrides?.maxDiffBytes, DEFAULT_DIFF_BYTES, HARD_MAX_DIFF_BYTES),
        maxGitStatusBytes: clampBound(
            overrides?.maxGitStatusBytes,
            DEFAULT_GIT_STATUS_BYTES,
            HARD_MAX_GIT_STDOUT_BYTES,
        ),
        maxGitRefsBytes: clampBound(
            overrides?.maxGitRefsBytes,
            DEFAULT_GIT_REFS_BYTES,
            HARD_MAX_GIT_STDOUT_BYTES,
        ),
        maxGitStderrBytes: clampBound(
            overrides?.maxGitStderrBytes,
            HARD_MAX_GIT_STDERR_BYTES,
            HARD_MAX_GIT_STDERR_BYTES,
        ),
    };
}

function looksLikeWindowsPath(path: string): boolean {
    return WINDOWS_DRIVE_PREFIX.test(path) || path.startsWith("\\\\");
}

function assertSupportedPlatform(platform: string | undefined): void {
    if (platform === undefined) {
        return;
    }

    const normalized = platform.trim().toLowerCase();

    if (!SUPPORTED_POSIX_PLATFORMS.has(normalized)) {
        throw new WorkspaceAccessError(
            "unsupported_platform",
            "Read-only workspace access is not supported for this remote platform.",
        );
    }
}

function validatePosixRootPath(rootPath: string, label: string): string {
    if (typeof rootPath !== "string" || rootPath.length === 0) {
        throw new WorkspaceAccessError("invalid_path", `${label} must be a non-empty POSIX path.`);
    }

    if (looksLikeWindowsPath(rootPath) || rootPath.includes("\\")) {
        throw new WorkspaceAccessError(
            "unsupported_platform",
            "Read-only workspace access does not support Windows paths.",
        );
    }

    if (
        rootPath.length > MAX_ROOT_PATH_LENGTH ||
        rootPath.includes("\0") ||
        ROOT_CONTROL_CHARS.test(rootPath)
    ) {
        throw new WorkspaceAccessError("invalid_path", `${label} is not a valid POSIX path.`);
    }

    if (!rootPath.startsWith("/")) {
        throw new WorkspaceAccessError("invalid_path", `${label} must be an absolute POSIX path.`);
    }

    if (rootPath.split("/").includes("..")) {
        throw new WorkspaceAccessError("invalid_path", `${label} must not contain ".." segments.`);
    }

    const normalized = posix.normalize(rootPath);

    return normalized === "/" ? "/" : normalized.replace(/\/+$/, "");
}

function isValidRelativeEntryPath(relPath: string): boolean {
    if (
        relPath === "" ||
        relPath.startsWith("/") ||
        relPath.includes("\0") ||
        looksLikeWindowsPath(relPath)
    ) {
        return false;
    }

    const segments = relPath.split("/");

    for (const segment of segments) {
        if (segment === "" || segment === "." || segment === ".." || segment === ".git") {
            return false;
        }
    }

    return true;
}

function isValidDirEntryName(name: string): boolean {
    return (
        name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\0")
    );
}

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
 * `git config --includes --name-only --null --get-regexp`. Fails closed on empty, truncated,
 * oversize, or unparseable output, or driver names that cannot be unambiguously overridden via
 * `-c`. Never echoes raw config text in errors.
 */
export function parseRemoteDriverConfigKeys(out: string): {
    readonly filters: readonly string[];
    readonly diffs: readonly string[];
} {
    if (
        out === "" ||
        !out.endsWith("\0") ||
        Buffer.byteLength(out, "utf8") > MAX_DRIVER_CONFIG_BYTES
    ) {
        throw new WorkspaceAccessError(
            "git_unsafe",
            "Remote Git operation refused: effective Git driver configuration could not be verified.",
        );
    }

    const keys = out.slice(0, -1).split("\0");

    if (keys.length === 0 || keys.length > MAX_DRIVER_CONFIG_KEYS) {
        throw new WorkspaceAccessError(
            "git_unsafe",
            "Remote Git operation refused: effective Git driver configuration exceeds safety limits.",
        );
    }

    const filters = new Set<string>();
    const diffs = new Set<string>();

    for (const key of keys) {
        if (key === "") {
            throw new WorkspaceAccessError(
                "git_unsafe",
                "Remote Git operation refused: effective Git driver configuration could not be parsed.",
            );
        }

        const filterMatch = /^filter\.(.+)\.(clean|smudge|process|required)$/.exec(key);

        if (filterMatch !== null) {
            const name = filterMatch[1]!;

            if (!isSafeGitDriverName(name)) {
                throw new WorkspaceAccessError(
                    "git_unsafe",
                    "Remote Git operation refused: unsupported Git filter driver configuration.",
                );
            }

            filters.add(name);
            continue;
        }

        const diffMatch = /^diff\.(.+)\.(textconv|command)$/.exec(key);

        if (diffMatch !== null) {
            const name = diffMatch[1]!;

            if (!isSafeGitDriverName(name)) {
                throw new WorkspaceAccessError(
                    "git_unsafe",
                    "Remote Git operation refused: unsupported Git diff driver configuration.",
                );
            }

            diffs.add(name);
            continue;
        }

        throw new WorkspaceAccessError(
            "git_unsafe",
            "Remote Git operation refused: effective Git driver configuration could not be parsed.",
        );
    }

    if (filters.size + diffs.size > MAX_DRIVER_COUNT) {
        throw new WorkspaceAccessError(
            "git_unsafe",
            "Remote Git operation refused: effective Git driver configuration exceeds safety limits.",
        );
    }

    return {
        filters: [...filters],
        diffs: [...diffs],
    };
}

function driverNeutralizationFlags(parsed: {
    readonly filters: readonly string[];
    readonly diffs: readonly string[];
}): string[] {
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

function mapFileError(error: FileError, timedOut: boolean): WorkspaceAccessError {
    if (timedOut) {
        return new WorkspaceAccessError("timeout", "Remote workspace operation timed out.");
    }

    switch (error.code) {
        case "aborted":
            return new WorkspaceAccessError("aborted", "Remote workspace operation was aborted.");
        case "not_found":
            return new WorkspaceAccessError("not_found", "Path not found.");
        case "permission_denied":
            return new WorkspaceAccessError("forbidden", "Permission denied.");
        case "not_directory":
            return new WorkspaceAccessError("not_directory", "Path is not a directory.");
        case "is_directory":
            return new WorkspaceAccessError("is_directory", "Path is a directory.");
        case "invalid":
            return new WorkspaceAccessError("invalid_path", "Invalid path.");
        default:
            return new WorkspaceAccessError("unavailable", "Remote workspace operation failed.");
    }
}

interface DeadlineScope {
    readonly ctx: Context;
    readonly signal: AbortSignal;
    readonly deadlineMs: number;
    isTimedOut(): boolean;
    remainingMs(): number;
    dispose(): void;
}

function createDeadlineScope(timeoutMs: number, parentSignal?: AbortSignal): DeadlineScope {
    const controller = new AbortController();
    let timedOut = false;
    const deadlineMs = Date.now() + timeoutMs;

    const onParentAbort = () => {
        controller.abort();
    };

    if (parentSignal?.aborted) {
        controller.abort();
    } else {
        parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    }

    const timer = setTimeout(() => {
        if (controller.signal.aborted) {
            return;
        }

        timedOut = true;
        controller.abort();
    }, timeoutMs);

    timer.unref();

    return {
        ctx: withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
        signal: controller.signal,
        deadlineMs,
        isTimedOut: () => timedOut,
        remainingMs: () => Math.max(0, deadlineMs - Date.now()),
        dispose: () => {
            clearTimeout(timer);
            parentSignal?.removeEventListener("abort", onParentAbort);
        },
    };
}

function throwIfStopped(scope: DeadlineScope): void {
    if (scope.isTimedOut()) {
        throw new WorkspaceAccessError("timeout", "Remote workspace operation timed out.");
    }

    if (scope.signal.aborted) {
        throw new WorkspaceAccessError("aborted", "Remote workspace operation was aborted.");
    }
}

async function runInScope<T>(promise: Promise<T>, scope: DeadlineScope): Promise<T> {
    try {
        const value = await awaitWithContext(promise, scope.ctx);

        throwIfStopped(scope);

        return value;
    } catch (error) {
        if (error instanceof WorkspaceAccessError) {
            throw error;
        }

        throwIfStopped(scope);

        throw new WorkspaceAccessError("unavailable", "Remote workspace operation failed.");
    }
}

async function readBoundedUploadBytes(
    bytes: AsyncIterable<Uint8Array> | Uint8Array,
    maxBytes: number,
    maxChunks: number,
    scope: DeadlineScope,
): Promise<{
    readonly payload: Buffer;
    readonly totalBytes: number;
    readonly sha256: string;
}> {
    throwIfStopped(scope);

    const hash = createHash("sha256");

    if (bytes instanceof Uint8Array) {
        if (bytes.byteLength > maxBytes) {
            throw new WorkspaceAccessError(
                "limit_exceeded",
                "File exceeds the 10 MB remote upload limit.",
            );
        }

        const part = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

        hash.update(part);

        return {
            payload: part,
            totalBytes: part.byteLength,
            sha256: hash.digest("hex"),
        };
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let chunkCount = 0;
    let finishedNormally = false;
    let onAbort: (() => void) | undefined;
    const stopPromise = new Promise<never>((_resolve, reject) => {
        const fail = () => {
            reject(
                scope.isTimedOut()
                    ? new WorkspaceAccessError("timeout", "Remote workspace operation timed out.")
                    : new WorkspaceAccessError(
                          "aborted",
                          "Remote workspace operation was aborted.",
                      ),
            );
        };

        if (scope.signal.aborted) {
            fail();

            return;
        }

        onAbort = fail;
        scope.signal.addEventListener("abort", fail, { once: true });
    });

    // Avoid unhandledRejection if the deadline/abort fires after the loop already settled.
    stopPromise.catch(() => {});

    const iterator = bytes[Symbol.asyncIterator]();

    try {
        while (true) {
            throwIfStopped(scope);

            const nextPromise = Promise.resolve().then(() => iterator.next());

            // Avoid unhandledRejection if timeout/abort wins the race before `next()` rejects later.
            nextPromise.catch(() => {});

            const step = await Promise.race([nextPromise, stopPromise]);

            throwIfStopped(scope);

            if (step.done) {
                finishedNormally = true;
                break;
            }

            chunkCount += 1;

            if (chunkCount > maxChunks) {
                throw new WorkspaceAccessError(
                    "limit_exceeded",
                    "Upload exceeded the maximum chunk count.",
                );
            }

            const rawChunk = step.value;
            const part = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);

            totalBytes += part.byteLength;

            if (totalBytes > maxBytes) {
                throw new WorkspaceAccessError(
                    "limit_exceeded",
                    "File exceeds the 10 MB remote upload limit.",
                );
            }

            if (part.byteLength > 0) {
                hash.update(part);
                chunks.push(part);
            }
        }
    } finally {
        if (onAbort !== undefined) {
            scope.signal.removeEventListener("abort", onAbort);
        }

        if (!finishedNormally && typeof iterator.return === "function") {
            // Trigger immediate best-effort teardown without awaiting indefinitely (a paused async
            // generator's `return()` only settles once its awaited promise resolves).
            try {
                const closing = iterator.return();

                void Promise.resolve(closing).catch(() => {});
            } catch {
                // Best-effort teardown only.
            }
        }
    }

    return {
        payload: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes),
        totalBytes,
        sha256: hash.digest("hex"),
    };
}

/** Truncate UTF-8 text to at most `maxBytes` bytes without emitting broken trailing surrogates. */
function truncateUtf8(text: string, maxBytes: number): string {
    if (maxBytes <= 0) {
        return "";
    }

    const encoded = Buffer.from(text, "utf8");

    if (encoded.byteLength <= maxBytes) {
        return text;
    }

    return new TextDecoder("utf-8", { fatal: false }).decode(encoded.subarray(0, maxBytes));
}

class OutputLimitSentinel extends Error {
    constructor() {
        super("output limit reached");
        this.name = "OutputLimitSentinel";
    }
}

class RemoteGitExitError extends Error {
    readonly exitCode: number;
    readonly quiet: boolean;
    /** Internal-only stderr for redacted error classification; never surfaced directly. */
    readonly internalStderr: string;

    constructor(exitCode: number, quiet: boolean, internalStderr = "") {
        super("Remote Git command failed.");
        this.name = "RemoteGitExitError";
        this.exitCode = exitCode;
        this.quiet = quiet;
        this.internalStderr = internalStderr;
    }
}

/** Classify `git switch` failure stderr into a safe, redacted user message without leaking raw stderr. */
function classifyGitSwitchStderr(stderr: string): string {
    const lower = stderr.toLowerCase();

    if (
        lower.includes("would be overwritten") ||
        lower.includes("please commit your changes or stash them") ||
        lower.includes("cannot switch branch while merging") ||
        lower.includes("unresolved conflict")
    ) {
        return "Cannot switch branches because uncommitted changes would be overwritten. Commit, stash, or revert them first.";
    }

    if (lower.includes("already used by worktree") || lower.includes("already checked out at")) {
        return "That branch is already checked out in another worktree.";
    }

    if (lower.includes("index.lock") || lower.includes("unable to create")) {
        return "The remote Git repository is locked by another Git operation. Wait for it to finish and refresh.";
    }

    if (lower.includes("invalid reference")) {
        return "That local branch no longer exists. Refresh and try again.";
    }

    return "Could not switch to that branch cleanly. Refresh and inspect the repository state.";
}

/** Parse one NUL-terminated `git ls-tree -z` output record. */
function parseLsTreeSingle(
    output: string,
    expectedPath: string,
): { readonly mode: string; readonly type: string; readonly sha: string } | undefined {
    const entries = output.split("\0").filter((entry) => entry !== "");

    if (entries.length !== 1) {
        return undefined;
    }

    const tab = entries[0]!.indexOf("\t");

    if (tab < 0) {
        return undefined;
    }

    const meta = entries[0]!.slice(0, tab).split(" ");
    const entryPath = entries[0]!.slice(tab + 1);

    if (meta.length !== 3 || entryPath !== expectedPath) {
        return undefined;
    }

    const [mode = "", type = "", sha = ""] = meta;

    if (!/^[0-7]{6}$/.test(mode) || !/^[0-9a-f]{40,64}$/.test(sha)) {
        return undefined;
    }

    return { mode, type, sha };
}

/** Parse NUL-terminated `git ls-files --stage -z` output for one path. */
function parseLsFilesStage(
    output: string,
    expectedPath: string,
): { readonly mode: string; readonly sha: string; readonly stage: string }[] {
    const records: { readonly mode: string; readonly sha: string; readonly stage: string }[] = [];

    for (const entry of output.split("\0")) {
        if (entry === "") {
            continue;
        }

        const tab = entry.indexOf("\t");

        if (tab < 0) {
            continue;
        }

        const meta = entry.slice(0, tab).split(" ");
        const entryPath = entry.slice(tab + 1);

        if (meta.length !== 3 || entryPath !== expectedPath) {
            continue;
        }

        const [mode = "", sha = "", stage = ""] = meta;

        if (!/^[0-7]{6}$/.test(mode) || !/^[0-9a-f]{40,64}$/.test(sha)) {
            continue;
        }

        records.push({ mode, sha, stage });
    }

    return records;
}

/**
 * Parse exact two-line `dev:ino:hexmode` output from a non-dereferencing (`lstat`) `stat` call on
 * `(canonicalRoot, dotGit)`. Requires both entries to be directories (`S_IFDIR`) with distinct
 * `(dev, ino)` pairs; returns `undefined` on any malformed, truncated, or non-directory output.
 */
export function parsePhysicalDirStatOutput(stdout: string):
    | {
          readonly root: { readonly dev: string; readonly ino: string };
          readonly dotGit: { readonly dev: string; readonly ino: string };
      }
    | undefined {
    if (stdout === "" || stdout.includes("\r") || stdout.includes("\0")) {
        return undefined;
    }

    const trimmed = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
    const lines = trimmed.split("\n");

    if (lines.length !== 2) {
        return undefined;
    }

    const parsed: { readonly dev: string; readonly ino: string }[] = [];

    for (const line of lines) {
        const match = /^(-?[0-9]{1,20}):([0-9]{1,20}):([0-9a-fA-F]{4,8})$/.exec(line);

        if (match === null) {
            return undefined;
        }

        const dev = match[1]!;
        const ino = match[2]!;
        const mode = Number.parseInt(match[3]!, 16);

        if (!Number.isSafeInteger(mode) || (mode & POSIX_S_IFMT) !== POSIX_S_IFDIR) {
            return undefined;
        }

        parsed.push({ dev, ino });
    }

    const [root, dotGit] = parsed as [
        { readonly dev: string; readonly ino: string },
        { readonly dev: string; readonly ino: string },
    ];

    if (root.dev === dotGit.dev && root.ino === dotGit.ino) {
        return undefined;
    }

    return { root, dotGit };
}

function physicalStatArgv(
    platform: string | undefined,
    canonicalRoot: string,
    dotGit: string,
): readonly string[] | undefined {
    const normalized = platform?.trim().toLowerCase();

    if (normalized === "linux" || normalized === "android") {
        // GNU coreutils, BusyBox, and Toybox `stat` use `lstat` by default (no `-L`).
        return ["stat", "-c", "%d:%i:%f", "--", canonicalRoot, dotGit];
    }

    if (normalized === "darwin") {
        // Apple's BSD `/usr/bin/stat` uses `lstat` by default (no `-L`) and avoids Homebrew GNU `stat` shadowing.
        return ["/usr/bin/stat", "-f", "%d:%i:%Xp", "--", canonicalRoot, dotGit];
    }

    return undefined;
}

/** Parsed non-dereferencing (`lstat`) entry metadata from bounded POSIX `stat` output. */
export interface PhysicalEntryStat {
    readonly dev: string;
    readonly ino: string;
    readonly mode: number;
    readonly perm: number;
    readonly uid: number;
    readonly size: number;
    readonly nlink: number;
    readonly isDir: boolean;
    readonly isFile: boolean;
}

/**
 * Parse exact `expectedCount` lines of `<dev>:<ino>:<hexmode>:<uid>:<size>:<nlink>` from a
 * non-dereferencing POSIX `stat` call. Fails closed (`undefined`) on any malformed or mismatched
 * line count.
 */
export function parsePhysicalEntryStatOutput(
    stdout: string,
    expectedCount: number,
): PhysicalEntryStat[] | undefined {
    if (expectedCount <= 0 || stdout === "" || stdout.includes("\r") || stdout.includes("\0")) {
        return undefined;
    }

    const trimmed = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
    const lines = trimmed.split("\n");

    if (lines.length !== expectedCount) {
        return undefined;
    }

    const entries: PhysicalEntryStat[] = [];

    for (const line of lines) {
        const match =
            /^(-?[0-9]{1,20}):([0-9]{1,20}):([0-9a-fA-F]{4,8}):([0-9]{1,12}):([0-9]{1,20}):([0-9]{1,12})$/.exec(
                line,
            );

        if (match === null) {
            return undefined;
        }

        const dev = match[1]!;
        const ino = match[2]!;
        const mode = Number.parseInt(match[3]!, 16);
        const uid = Number.parseInt(match[4]!, 10);
        const size = Number.parseInt(match[5]!, 10);
        const nlink = Number.parseInt(match[6]!, 10);

        if (
            !Number.isSafeInteger(mode) ||
            !Number.isSafeInteger(uid) ||
            uid < 0 ||
            !Number.isSafeInteger(size) ||
            size < 0 ||
            !Number.isSafeInteger(nlink) ||
            nlink < 0
        ) {
            return undefined;
        }

        const kindBits = mode & POSIX_S_IFMT;

        entries.push({
            dev,
            ino,
            mode,
            perm: mode & POSIX_PERM_MASK,
            uid,
            size,
            nlink,
            isDir: kindBits === POSIX_S_IFDIR,
            isFile: kindBits === POSIX_S_IFREG,
        });
    }

    return entries;
}

/** Fixed non-dereferencing `lstat` argv for one or more POSIX paths (zero shell interpolation). */
export function physicalEntryStatArgv(
    platform: string | undefined,
    paths: readonly string[],
): readonly string[] | undefined {
    if (paths.length === 0) {
        return undefined;
    }

    const normalized = platform?.trim().toLowerCase();

    if (normalized === "linux" || normalized === "android") {
        return ["stat", "-c", "%d:%i:%f:%u:%s:%h", "--", ...paths];
    }

    if (normalized === "darwin") {
        return ["/usr/bin/stat", "-f", "%d:%i:%Xp:%u:%z:%l", "--", ...paths];
    }

    return undefined;
}

/** Fixed argv to query the remote effective POSIX UID. */
export function posixUidArgv(platform: string | undefined): readonly string[] | undefined {
    const normalized = platform?.trim().toLowerCase();

    if (normalized === "linux" || normalized === "android") {
        return ["id", "-u"];
    }

    if (normalized === "darwin") {
        return ["/usr/bin/id", "-u"];
    }

    return undefined;
}

/** Fixed argv to exclusively create one private `0700` directory (NO `-p`, never follows final symlink). */
export function posixMkdirPrivateArgv(
    platform: string | undefined,
    dirPath: string,
): readonly string[] | undefined {
    const normalized = platform?.trim().toLowerCase();

    if (normalized === "linux" || normalized === "android") {
        return ["mkdir", "-m", "0700", "--", dirPath];
    }

    if (normalized === "darwin") {
        return ["/bin/mkdir", "-m", "0700", "--", dirPath];
    }

    return undefined;
}

/** Fixed argv to enforce restrictive `0600` mode on a staged regular file. */
export function posixChmodPrivateFileArgv(
    platform: string | undefined,
    filePath: string,
): readonly string[] | undefined {
    const normalized = platform?.trim().toLowerCase();

    if (normalized === "linux" || normalized === "android") {
        return ["chmod", "--", "0600", filePath];
    }

    if (normalized === "darwin") {
        return ["/bin/chmod", "--", "0600", filePath];
    }

    return undefined;
}

/**
 * Fixed argv for atomic POSIX no-clobber hard-link publication:
 * - Linux/Android: `ln -P -T -- <src> <dst>` calls `linkat(..., 0)` and refuses any existing file,
 *   directory, or symlink (including dangling symlinks and symlinks to directories).
 * - macOS: `/bin/link <src> <dst>` invokes `link(2)` directly without directory-target expansion.
 */
export function noClobberLinkArgv(
    platform: string | undefined,
    sourcePath: string,
    destPath: string,
): readonly string[] | undefined {
    const normalized = platform?.trim().toLowerCase();

    if (normalized === "linux" || normalized === "android") {
        return ["ln", "-P", "-T", "--", sourcePath, destPath];
    }

    if (normalized === "darwin") {
        return ["/bin/link", sourcePath, destPath];
    }

    return undefined;
}

/** Fixed argv to remove an empty verified staging directory only (`rmdir` never deletes non-empty trees). */
export function posixRmdirArgv(
    platform: string | undefined,
    dirPath: string,
): readonly string[] | undefined {
    const normalized = platform?.trim().toLowerCase();

    if (normalized === "linux" || normalized === "android") {
        return ["rmdir", "--", dirPath];
    }

    if (normalized === "darwin") {
        return ["/bin/rmdir", "--", dirPath];
    }

    return undefined;
}

/** Fixed session-scoped private relative upload directory beneath canonical remote cwd. */
export function remoteUploadSessionFolder(sessionId: number): string {
    if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
        throw new WorkspaceAccessError("invalid_path", "Session identifier is invalid.");
    }

    return `${REMOTE_UPLOAD_BASE_DIR}/session-${sessionId}`;
}

/**
 * Convert an untrusted client filename into a sanitized single-line display label only.
 * Never used as a path segment, command argument, or rule trigger.
 */
export function sanitizeUploadLabel(rawName: unknown): string {
    if (typeof rawName !== "string") {
        return "upload";
    }

    const base = rawName.split(/[\\/]/).pop() ?? "";
    const cleaned = base.replace(UPLOAD_LABEL_UNSAFE_CHARS, "").replace(/\s+/g, " ").trim();

    if (cleaned === "" || cleaned === "." || cleaned === "..") {
        return "upload";
    }

    return cleaned.slice(0, 80);
}

/**
 * Extract at most one benign ASCII alphanumeric extension (excluding `.env`) from a non-dotfile
 * untrusted filename; returns `""` for dotfiles, multi-segment tricks, or unsafe extensions.
 */
export function safeUploadExtension(rawName: unknown): string {
    if (typeof rawName !== "string") {
        return "";
    }

    const base = (rawName.split(/[\\/]/).pop() ?? "").replace(UPLOAD_LABEL_UNSAFE_CHARS, "").trim();

    if (base === "" || base.startsWith(".")) {
        return "";
    }

    const match = /\.([A-Za-z0-9]{1,8})$/.exec(base);

    if (match === null) {
        return "";
    }

    const ext = match[1]!.toLowerCase();

    if (ext === "env") {
        return "";
    }

    return `.${ext}`;
}

/**
 * Generate a strictly server-controlled unique filename inside the session's private upload
 * folder. Untrusted client filenames never contribute path components, leading dots/dashes, or
 * arbitrary characters.
 */
export function generateRemoteUploadFilename(
    rawName: unknown,
    nowMs = Date.now(),
    randomHex?: string,
): string {
    const ts = Math.max(0, Math.floor(nowMs)).toString(36);
    const token =
        typeof randomHex === "string" && /^[a-f0-9]{8,32}$/.test(randomHex)
            ? randomHex
            : randomBytes(8).toString("hex");
    const ext = safeUploadExtension(rawName);

    return `upload-${ts}-${token}${ext}`;
}

function isConflictStatusCode(code: string): boolean {
    return code.includes("U") || code === "AA" || code === "DD";
}

function isValidLocalBranchInput(name: string): boolean {
    if (
        typeof name !== "string" ||
        name.length === 0 ||
        name.length > MAX_BRANCH_NAME_LENGTH ||
        name.startsWith("-") ||
        name.startsWith("refs/") ||
        name.includes("\0") ||
        ROOT_CONTROL_CHARS.test(name) ||
        name === "HEAD" ||
        name.trim() !== name
    ) {
        return false;
    }

    return true;
}

function changeKindOf(code: string): ChangeKind {
    if (code === "??") {
        return "new";
    }

    if (code.includes("R")) {
        return "renamed";
    }

    if (code.includes("A")) {
        return "added";
    }

    if (code.includes("D")) {
        return "deleted";
    }

    return "modified";
}

function readTrack(track: string): { ahead: number; behind: number; gone: boolean } {
    return {
        ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
        behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
        gone: track === "gone",
    };
}

function viewBytes(file: string, bytes: Uint8Array, size: number, maxBytes: number): FileView {
    if (IMAGE_EXTENSIONS.test(file)) {
        return { kind: "image", size };
    }

    const slice = bytes.byteLength > maxBytes ? bytes.subarray(0, maxBytes) : bytes;
    const probe = slice.subarray(0, 8_000);

    for (let i = 0; i < probe.byteLength; i += 1) {
        if (probe[i] === 0) {
            return { kind: "binary", size };
        }
    }

    const text = new TextDecoder("utf-8", { fatal: false }).decode(slice);

    return {
        kind: "text",
        size,
        text,
        truncated: size > slice.byteLength,
    };
}

/**
 * Core `WorkspaceAccess` implementation backed by any `ExecutionEnv` (such as SSH's
 * `RemoteExecutionEnv` or `NodeExecutionEnv` in tests).
 */
export class EnvWorkspaceAccess implements WorkspaceAccess {
    readonly #env: ExecutionEnv;
    readonly #rootPath: string;
    readonly #platform: string | undefined;
    readonly #checkAvailable: (() => string | undefined) | undefined;
    readonly #generation: (() => number) | undefined;
    readonly #limits: WorkspaceAccessLimits;
    readonly #allowWrites: Readonly<{
        revertChange: boolean;
        switchLocalBranch: boolean;
        uploadFile: boolean;
    }>;
    readonly #onWriteAudit: ((event: WorkspaceWriteAuditEvent) => void) | undefined;
    readonly #acquireWriteGate:
        ((operation: "git-revert" | "git-switch-branch" | "upload-file") => () => void) | undefined;
    readonly #uploadNameGenerator: ((originalName: string) => string) | undefined;

    readonly writeCapabilities: WorkspaceWriteCapabilities;

    constructor(options: EnvWorkspaceAccessOptions) {
        this.#env = options.env;
        this.#rootPath = options.rootPath;
        this.#platform = options.platform;
        this.#checkAvailable = options.checkAvailable;
        this.#generation = options.generation;
        this.#limits = resolveLimits(options.limits);
        this.#allowWrites = {
            revertChange: options.allowWrites?.revertChange === true,
            switchLocalBranch: options.allowWrites?.switchLocalBranch === true,
            uploadFile: options.allowWrites?.uploadFile === true,
        };
        this.#onWriteAudit = options.onWriteAudit;
        this.#acquireWriteGate = options.acquireWriteGate;
        this.#uploadNameGenerator = options.uploadNameGenerator;
        this.writeCapabilities = Object.freeze({ ...this.#allowWrites });
    }

    #captureGeneration(): number | undefined {
        if (this.#generation === undefined) {
            return undefined;
        }

        try {
            return this.#generation();
        } catch {
            throw new WorkspaceAccessError("unavailable", "Remote workspace is unavailable.");
        }
    }

    #assertReady(expectedGeneration?: number): string {
        assertSupportedPlatform(this.#platform);

        const validatedRoot = validatePosixRootPath(this.#rootPath, "Workspace root");
        let unavailableReason: string | undefined;

        try {
            unavailableReason = this.#checkAvailable?.();
        } catch {
            throw new WorkspaceAccessError("unavailable", "Remote workspace is unavailable.");
        }

        if (unavailableReason !== undefined) {
            throw new WorkspaceAccessError("unavailable", "Remote workspace is unavailable.");
        }

        if (expectedGeneration !== undefined && this.#captureGeneration() !== expectedGeneration) {
            throw new WorkspaceAccessError("unavailable", "Remote workspace is unavailable.");
        }

        return validatedRoot;
    }

    async #resolveCanonicalRoot(scope: DeadlineScope): Promise<string> {
        const root = this.#assertReady();

        throwIfStopped(scope);
        const canonicalResult = await runInScope(this.#env.canonicalPath(root, scope.ctx), scope);

        if (!canonicalResult.ok) {
            throw mapFileError(canonicalResult.error, scope.isTimedOut());
        }

        const canonicalRoot = validatePosixRootPath(
            canonicalResult.value,
            "Canonical workspace root",
        );
        const infoResult = await runInScope(this.#env.fileInfo(canonicalRoot, scope.ctx), scope);

        if (!infoResult.ok) {
            throw mapFileError(infoResult.error, scope.isTimedOut());
        }

        if (infoResult.value.kind !== "directory") {
            throw new WorkspaceAccessError("not_directory", "Workspace root is not a directory.");
        }

        return canonicalRoot;
    }

    #resolveLexicalTarget(canonicalRoot: string, input: string): string {
        if (typeof input !== "string" || input.includes("\0")) {
            throw new WorkspaceAccessError("invalid_path", "Path is invalid.");
        }

        if (looksLikeWindowsPath(input)) {
            throw new WorkspaceAccessError(
                "unsupported_platform",
                "Read-only workspace access does not support Windows paths.",
            );
        }

        const lexical =
            input === "" || input === "."
                ? canonicalRoot
                : input.startsWith("/")
                  ? posix.resolve(input)
                  : posix.resolve(canonicalRoot, input);

        if (!isInsidePosixRoot(canonicalRoot, lexical)) {
            throw new WorkspaceAccessError("invalid_path", "Path is outside the workspace.");
        }

        if (isPortableSecretPath(lexical)) {
            throw new WorkspaceAccessError("forbidden", "Secret files cannot be accessed.");
        }

        return lexical;
    }

    async #resolveConfinedTarget(
        canonicalRoot: string,
        input: string,
        scope: DeadlineScope,
    ): Promise<{ readonly canonical: string; readonly display: string }> {
        const lexical = this.#resolveLexicalTarget(canonicalRoot, input);

        if (lexical === canonicalRoot) {
            return { canonical: canonicalRoot, display: "." };
        }

        throwIfStopped(scope);
        const canonicalResult = await runInScope(
            this.#env.canonicalPath(lexical, scope.ctx),
            scope,
        );

        if (!canonicalResult.ok) {
            throw mapFileError(canonicalResult.error, scope.isTimedOut());
        }

        const rawCanonical = canonicalResult.value;

        if (
            typeof rawCanonical !== "string" ||
            rawCanonical.length === 0 ||
            rawCanonical.includes("\0") ||
            !rawCanonical.startsWith("/") ||
            looksLikeWindowsPath(rawCanonical)
        ) {
            throw new WorkspaceAccessError("invalid_path", "Resolved path is invalid.");
        }

        const canonical = posix.normalize(rawCanonical);

        if (!isInsidePosixRoot(canonicalRoot, canonical)) {
            throw new WorkspaceAccessError("invalid_path", "Path resolves outside the workspace.");
        }

        if (isPortableSecretPath(canonical)) {
            throw new WorkspaceAccessError("forbidden", "Secret files cannot be accessed.");
        }

        const display =
            canonical === canonicalRoot ? "." : posix.relative(canonicalRoot, canonical);

        return { canonical, display };
    }

    async #readDirBounded(
        canonicalDir: string,
        maxEntries: number,
        scope: DeadlineScope,
    ): Promise<{ readonly entries: WorkspaceDirEntry[]; readonly truncated: boolean }> {
        throwIfStopped(scope);
        const opened = await runInScope(this.#env.openDirReader(canonicalDir, scope.ctx), scope);

        if (!opened.ok) {
            throw mapFileError(opened.error, scope.isTimedOut());
        }

        const reader = opened.value;
        const kept: WorkspaceDirEntry[] = [];
        const seen = new Set<string>();
        let scanned = 0;
        let pages = 0;
        let truncated = false;

        try {
            while (true) {
                throwIfStopped(scope);

                if (pages >= this.#limits.maxDirPages) {
                    truncated = true;
                    break;
                }

                pages += 1;
                const page = await runInScope(
                    reader.next(this.#limits.dirPageSize, scope.ctx),
                    scope,
                );

                if (!page.ok) {
                    throw mapFileError(page.error, scope.isTimedOut());
                }

                for (const entry of page.value.entries) {
                    scanned += 1;

                    if (scanned > this.#limits.maxDirScanned) {
                        truncated = true;
                        break;
                    }

                    if (!isValidDirEntryName(entry.name) || seen.has(entry.name)) {
                        continue;
                    }

                    const entryPath = posix.join(canonicalDir, entry.name);

                    if (isPortableSecretPath(entryPath)) {
                        continue;
                    }

                    if (kept.length >= maxEntries) {
                        truncated = true;
                        break;
                    }

                    seen.add(entry.name);
                    kept.push({
                        name: entry.name,
                        dir: entry.kind === "directory",
                    });
                }

                if (truncated || page.value.done) {
                    break;
                }
            }
        } finally {
            await reader.close(BACKGROUND_CONTEXT).catch(() => {});
        }

        kept.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));

        return { entries: kept, truncated };
    }

    async listDir(path = ".", options?: WorkspaceListDirOptions): Promise<WorkspaceDirListing> {
        const timeoutMs = clampBound(
            options?.timeoutMs,
            this.#limits.timeoutMs,
            HARD_MAX_TIMEOUT_MS,
        );
        const maxEntries = clampBound(
            options?.maxEntries,
            this.#limits.maxDirEntries,
            HARD_MAX_DIR_ENTRIES,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);

        try {
            const gen = this.#captureGeneration();
            const canonicalRoot = await this.#resolveCanonicalRoot(scope);
            const { canonical, display } = await this.#resolveConfinedTarget(
                canonicalRoot,
                path,
                scope,
            );
            const infoResult = await runInScope(this.#env.fileInfo(canonical, scope.ctx), scope);

            if (!infoResult.ok) {
                throw mapFileError(infoResult.error, scope.isTimedOut());
            }

            if (infoResult.value.kind !== "directory") {
                throw new WorkspaceAccessError("not_directory", "Path is not a directory.");
            }

            const { entries, truncated } = await this.#readDirBounded(canonical, maxEntries, scope);

            this.#assertReady(gen);

            return { path: canonical, display, entries, truncated };
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            throw new WorkspaceAccessError("unavailable", "Remote workspace operation failed.");
        } finally {
            scope.dispose();
        }
    }

    async #walkFilesBounded(
        canonicalRoot: string,
        maxFiles: number,
        scope: DeadlineScope,
    ): Promise<WorkspaceFileListing> {
        const files: string[] = [];
        const queue: string[] = [""];
        let dirsVisited = 0;
        let pages = 0;
        let scanned = 0;
        let truncated = false;

        for (let index = 0; index < queue.length; index += 1) {
            if (scope.isTimedOut() || scope.remainingMs() <= 0) {
                truncated = true;
                break;
            }

            if (scope.signal.aborted) {
                throw new WorkspaceAccessError("aborted", "Remote workspace listing was aborted.");
            }

            if (files.length >= maxFiles || dirsVisited >= this.#limits.maxWalkDirs) {
                truncated = true;
                break;
            }

            dirsVisited += 1;
            const prefix = queue[index]!;
            const dirPath = prefix === "" ? canonicalRoot : posix.join(canonicalRoot, prefix);
            let opened: Awaited<ReturnType<ExecutionEnv["openDirReader"]>>;

            try {
                opened = await awaitWithContext(
                    this.#env.openDirReader(dirPath, scope.ctx),
                    scope.ctx,
                );
            } catch (error) {
                if (scope.isTimedOut()) {
                    truncated = true;
                    break;
                }

                if (scope.signal.aborted) {
                    throw new WorkspaceAccessError(
                        "aborted",
                        "Remote workspace listing was aborted.",
                    );
                }

                if (error instanceof WorkspaceAccessError) {
                    throw error;
                }

                throw new WorkspaceAccessError("unavailable", "Remote workspace listing failed.");
            }

            if (!opened.ok) {
                if (scope.isTimedOut()) {
                    truncated = true;
                    break;
                }

                if (scope.signal.aborted) {
                    throw new WorkspaceAccessError(
                        "aborted",
                        "Remote workspace listing was aborted.",
                    );
                }

                if (
                    opened.error.code === "not_found" ||
                    opened.error.code === "permission_denied" ||
                    opened.error.code === "not_directory"
                ) {
                    continue;
                }

                throw mapFileError(opened.error, scope.isTimedOut());
            }

            const reader = opened.value;
            const dirEntries: FileInfo[] = [];

            try {
                while (true) {
                    if (scope.isTimedOut() || scope.remainingMs() <= 0) {
                        truncated = true;
                        break;
                    }

                    if (scope.signal.aborted) {
                        throw new WorkspaceAccessError(
                            "aborted",
                            "Remote workspace listing was aborted.",
                        );
                    }

                    if (pages >= this.#limits.maxWalkPages) {
                        truncated = true;
                        break;
                    }

                    pages += 1;
                    let page: Awaited<ReturnType<typeof reader.next>>;

                    try {
                        page = await awaitWithContext(
                            reader.next(this.#limits.dirPageSize, scope.ctx),
                            scope.ctx,
                        );
                    } catch (error) {
                        if (scope.isTimedOut()) {
                            truncated = true;
                            break;
                        }

                        if (scope.signal.aborted) {
                            throw new WorkspaceAccessError(
                                "aborted",
                                "Remote workspace listing was aborted.",
                            );
                        }

                        throw error;
                    }

                    if (!page.ok) {
                        if (scope.isTimedOut()) {
                            truncated = true;
                            break;
                        }

                        if (scope.signal.aborted) {
                            throw new WorkspaceAccessError(
                                "aborted",
                                "Remote workspace listing was aborted.",
                            );
                        }

                        throw mapFileError(page.error, scope.isTimedOut());
                    }

                    for (const entry of page.value.entries) {
                        scanned += 1;

                        if (scanned > this.#limits.maxWalkScanned) {
                            truncated = true;
                            break;
                        }

                        dirEntries.push(entry);
                    }

                    if (truncated || page.value.done) {
                        break;
                    }
                }
            } finally {
                await reader.close(BACKGROUND_CONTEXT).catch(() => {});
            }

            dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

            for (const entry of dirEntries) {
                if (!isValidDirEntryName(entry.name) || entry.name === ".git") {
                    continue;
                }

                const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
                const abs = posix.join(canonicalRoot, rel);

                if (isPortableSecretPath(abs)) {
                    continue;
                }

                // Never follow symlinks while walking.
                if (entry.kind === "directory") {
                    if (
                        entry.name.startsWith(".") ||
                        WALK_SKIP.has(entry.name) ||
                        LINUX_ROOT_SKIP.has(abs)
                    ) {
                        continue;
                    }

                    if (queue.length - index < this.#limits.maxWalkDirs) {
                        queue.push(rel);
                    } else {
                        truncated = true;
                    }
                } else if (entry.kind === "file") {
                    if (files.length < maxFiles) {
                        files.push(rel);
                    } else {
                        truncated = true;
                        break;
                    }
                }
            }

            if (truncated && files.length >= maxFiles) {
                break;
            }
        }

        return { files, truncated };
    }

    async listFiles(options?: WorkspaceListFilesOptions): Promise<WorkspaceFileListing> {
        const timeoutMs = clampBound(
            options?.timeoutMs,
            this.#limits.timeoutMs,
            HARD_MAX_TIMEOUT_MS,
        );
        const maxFiles = clampBound(
            options?.maxFiles,
            this.#limits.maxListFiles,
            HARD_MAX_LIST_FILES,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);

        try {
            const gen = this.#captureGeneration();
            const canonicalRoot = await this.#resolveCanonicalRoot(scope);

            if (typeof this.#env.listFiles === "function") {
                const listed = await runInScope(
                    this.#env.listFiles(
                        canonicalRoot,
                        {
                            hidden: true,
                            gitignore: true,
                            exclude: [...WALK_SKIP],
                            maxEntries: maxFiles,
                            maxBytes: this.#limits.maxListBytes,
                            timeoutMs: Math.max(1, scope.remainingMs()),
                        },
                        scope.ctx,
                    ),
                    scope,
                );

                if (listed.ok) {
                    const files: string[] = [];
                    const seen = new Set<string>();
                    let truncated = listed.value.truncated;

                    for (const entry of listed.value.entries) {
                        // Only list regular files; symlinks are never followed.
                        if (entry.kind !== "file") {
                            continue;
                        }

                        if (!isValidRelativeEntryPath(entry.path) || seen.has(entry.path)) {
                            continue;
                        }

                        const abs = posix.join(canonicalRoot, entry.path);

                        if (!isInsidePosixRoot(canonicalRoot, abs) || isPortableSecretPath(abs)) {
                            continue;
                        }

                        if (files.length >= maxFiles) {
                            truncated = true;
                            break;
                        }

                        seen.add(entry.path);
                        files.push(entry.path);
                    }

                    this.#assertReady(gen);

                    return { files, truncated };
                }

                if (listed.error.code !== "not_supported") {
                    throw mapFileError(listed.error, scope.isTimedOut());
                }
            }

            const walked = await this.#walkFilesBounded(canonicalRoot, maxFiles, scope);

            this.#assertReady(gen);

            return walked;
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            throw new WorkspaceAccessError("unavailable", "Remote workspace listing failed.");
        } finally {
            scope.dispose();
        }
    }

    async #readBoundedFile(
        canonicalTarget: string,
        maxBytes: number,
        scope: DeadlineScope,
    ): Promise<{ readonly bytes: Uint8Array; readonly size: number; readonly truncated: boolean }> {
        throwIfStopped(scope);
        const opened = await runInScope(
            this.#env.openBinaryReader(canonicalTarget, { noFollow: true }, scope.ctx),
            scope,
        );

        if (!opened.ok) {
            throw mapFileError(opened.error, scope.isTimedOut());
        }

        const reader = opened.value;

        try {
            const infoResult = await runInScope(reader.info(scope.ctx), scope);

            if (!infoResult.ok) {
                throw mapFileError(infoResult.error, scope.isTimedOut());
            }

            if (infoResult.value.kind !== "file") {
                throw new WorkspaceAccessError("invalid_path", "Target is not a regular file.");
            }

            const readLen = Math.min(infoResult.value.size, maxBytes);
            const chunk =
                readLen === 0
                    ? { ok: true as const, value: new Uint8Array(0) }
                    : await runInScope(reader.read(0, readLen, scope.ctx), scope);

            if (!chunk.ok) {
                throw mapFileError(chunk.error, scope.isTimedOut());
            }

            return {
                bytes: chunk.value,
                size: infoResult.value.size,
                truncated: infoResult.value.size > chunk.value.byteLength,
            };
        } finally {
            await reader.close(BACKGROUND_CONTEXT).catch(() => {});
        }
    }

    async readFile(path: string, options?: WorkspaceReadOptions): Promise<WorkspaceReadResult> {
        const timeoutMs = clampBound(
            options?.timeoutMs,
            this.#limits.timeoutMs,
            HARD_MAX_TIMEOUT_MS,
        );
        const maxBytes = clampBound(
            options?.maxBytes,
            this.#limits.maxReadBytes,
            HARD_MAX_READ_BYTES,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);

        try {
            const gen = this.#captureGeneration();
            const canonicalRoot = await this.#resolveCanonicalRoot(scope);
            const { canonical, display } = await this.#resolveConfinedTarget(
                canonicalRoot,
                path,
                scope,
            );
            const { bytes, size, truncated } = await this.#readBoundedFile(
                canonical,
                maxBytes,
                scope,
            );

            this.#assertReady(gen);

            return { path: canonical, display, bytes, size, truncated };
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            throw new WorkspaceAccessError("unavailable", "Remote workspace read failed.");
        } finally {
            scope.dispose();
        }
    }

    async viewFile(path: string, options?: WorkspaceViewOptions): Promise<WorkspaceFileView> {
        const timeoutMs = clampBound(
            options?.timeoutMs,
            this.#limits.timeoutMs,
            HARD_MAX_TIMEOUT_MS,
        );
        const maxBytes = clampBound(
            options?.maxBytes,
            this.#limits.maxReadBytes,
            HARD_MAX_READ_BYTES,
        );
        const maxEntries = clampBound(
            options?.maxEntries,
            this.#limits.maxDirEntries,
            HARD_MAX_DIR_ENTRIES,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);

        try {
            const gen = this.#captureGeneration();
            const canonicalRoot = await this.#resolveCanonicalRoot(scope);
            const { canonical, display } = await this.#resolveConfinedTarget(
                canonicalRoot,
                path,
                scope,
            );
            const infoResult = await runInScope(this.#env.fileInfo(canonical, scope.ctx), scope);

            if (!infoResult.ok) {
                // `canonicalPath` succeeded, so an `invalid` error from `lstat` marks a FIFO/socket/device.
                if (infoResult.error.code === "invalid") {
                    this.#assertReady(gen);

                    return { path: canonical, display, kind: "other", size: 0 };
                }

                throw mapFileError(infoResult.error, scope.isTimedOut());
            }

            const info = infoResult.value;

            if (info.kind === "directory") {
                const { entries, truncated } = await this.#readDirBounded(
                    canonical,
                    maxEntries,
                    scope,
                );

                this.#assertReady(gen);

                return { path: canonical, display, kind: "folder", entries, truncated };
            }

            if (info.kind !== "file") {
                // A symlink appearing after `canonicalPath` indicates a concurrent swap.
                throw new WorkspaceAccessError("invalid_path", "Target is not a regular file.");
            }

            if (IMAGE_EXTENSIONS.test(canonical)) {
                this.#assertReady(gen);

                return { path: canonical, display, kind: "image", size: info.size };
            }

            const { bytes, size } = await this.#readBoundedFile(canonical, maxBytes, scope);

            this.#assertReady(gen);

            return {
                path: canonical,
                display,
                ...viewBytes(canonical, bytes, size, maxBytes),
            };
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            throw new WorkspaceAccessError("unavailable", "Remote workspace view failed.");
        } finally {
            scope.dispose();
        }
    }

    async #runGit(
        cwd: string,
        subcommandAndArgs: readonly string[],
        options: {
            readonly driverFlags?: readonly string[];
            readonly allowExit?: readonly number[];
            readonly maxStdoutBytes: number;
            readonly truncateStdout?: boolean;
            readonly rejectStderr?: boolean;
            readonly scope: DeadlineScope;
        },
    ): Promise<{
        readonly stdout: string;
        readonly stderr: string;
        readonly exitCode: number;
        readonly truncated: boolean;
    }> {
        const {
            driverFlags = [],
            allowExit = [],
            maxStdoutBytes,
            truncateStdout = false,
            rejectStderr = false,
            scope,
        } = options;

        throwIfStopped(scope);
        const remainingMs = scope.remainingMs();

        if (remainingMs <= 0) {
            throw new WorkspaceAccessError("timeout", "Remote Git command timed out.");
        }

        const execController = new AbortController();
        const onScopeAbort = () => execController.abort();

        if (scope.signal.aborted) {
            execController.abort();
        } else {
            scope.signal.addEventListener("abort", onScopeAbort, { once: true });
        }

        const execCtx = withAbortSignal(execController.signal, BACKGROUND_CONTEXT);
        const stdoutChunks: string[] = [];
        const stderrChunks: string[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let stdoutTruncated = false;
        let outputExceeded: "stdout" | "stderr" | undefined;

        const argv: string[] = [
            "git",
            ...SAFE_REMOTE_GIT_FLAGS,
            ...driverFlags,
            ...subcommandAndArgs,
        ];

        try {
            let result: Awaited<ReturnType<ExecutionEnv["exec"]>>;

            try {
                result = await awaitWithContext(
                    this.#env.exec(
                        argv,
                        {
                            cwd,
                            env: { ...SAFE_REMOTE_GIT_ENV },
                            inheritEnv: true,
                            timeout: Math.max(0.1, remainingMs / 1000),
                            onOutput: (text, _ctx, info) => {
                                if (text === "") {
                                    return;
                                }

                                const chunkBytes = Buffer.byteLength(text, "utf8");

                                if (info.stream === "stderr") {
                                    if (stderrBytes + chunkBytes > this.#limits.maxGitStderrBytes) {
                                        outputExceeded = "stderr";
                                        execController.abort();

                                        throw new OutputLimitSentinel();
                                    }

                                    stderrChunks.push(text);
                                    stderrBytes += chunkBytes;

                                    return;
                                }

                                if (stdoutBytes + chunkBytes > maxStdoutBytes) {
                                    if (truncateStdout) {
                                        const room = maxStdoutBytes - stdoutBytes;

                                        if (room > 0) {
                                            stdoutChunks.push(truncateUtf8(text, room));
                                            stdoutBytes = maxStdoutBytes;
                                        }

                                        stdoutTruncated = true;
                                        execController.abort();

                                        throw new OutputLimitSentinel();
                                    }

                                    outputExceeded = "stdout";
                                    execController.abort();

                                    throw new OutputLimitSentinel();
                                }

                                stdoutChunks.push(text);
                                stdoutBytes += chunkBytes;
                            },
                        },
                        execCtx,
                    ),
                    execCtx,
                );
            } catch (error) {
                if (stdoutTruncated) {
                    return {
                        stdout: stdoutChunks.join(""),
                        stderr: stderrChunks.join(""),
                        exitCode: 0,
                        truncated: true,
                    };
                }

                if (outputExceeded !== undefined) {
                    throw new WorkspaceAccessError(
                        "limit_exceeded",
                        `Remote Git command exceeded ${outputExceeded} byte limit.`,
                    );
                }

                throwIfStopped(scope);

                if (error instanceof WorkspaceAccessError) {
                    throw error;
                }

                throw new WorkspaceAccessError("unavailable", "Remote Git command failed.");
            }

            if (stdoutTruncated) {
                return {
                    stdout: stdoutChunks.join(""),
                    stderr: stderrChunks.join(""),
                    exitCode: 0,
                    truncated: true,
                };
            }

            if (outputExceeded !== undefined) {
                throw new WorkspaceAccessError(
                    "limit_exceeded",
                    `Remote Git command exceeded ${outputExceeded} byte limit.`,
                );
            }

            throwIfStopped(scope);

            if (!result.ok) {
                if (result.error.code === "timeout") {
                    throw new WorkspaceAccessError("timeout", "Remote Git command timed out.");
                }

                if (result.error.code === "aborted") {
                    throw new WorkspaceAccessError("aborted", "Remote Git command was aborted.");
                }

                throw new WorkspaceAccessError("unavailable", "Remote Git command could not run.");
            }

            const stdout = stdoutChunks.join("");
            const stderr = stderrChunks.join("");
            const exitCode = result.value.exitCode;

            if (exitCode === 0 || allowExit.includes(exitCode)) {
                if (rejectStderr && stderr !== "") {
                    throw new WorkspaceAccessError(
                        "git_unsafe",
                        "Remote Git command refused due to unexpected stderr output.",
                    );
                }

                return { stdout, stderr, exitCode, truncated: false };
            }

            throw new RemoteGitExitError(exitCode, stdout === "" && stderr === "", stderr);
        } finally {
            scope.signal.removeEventListener("abort", onScopeAbort);
        }
    }

    async #resolveGitRepo(
        canonicalRoot: string,
        scope: DeadlineScope,
    ): Promise<{ readonly repoRoot: string; readonly prefix: string } | undefined> {
        let toplevel: string;

        try {
            const res = await this.#runGit(canonicalRoot, ["rev-parse", "--show-toplevel"], {
                maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                scope,
            });

            toplevel = res.stdout.trim();
        } catch (error) {
            if (error instanceof RemoteGitExitError) {
                return undefined;
            }

            throw error;
        }

        if (toplevel === "") {
            return undefined;
        }

        const validatedTop = validatePosixRootPath(toplevel, "Git repository root");
        const canonicalTopResult = await runInScope(
            this.#env.canonicalPath(validatedTop, scope.ctx),
            scope,
        );

        if (!canonicalTopResult.ok) {
            throw mapFileError(canonicalTopResult.error, scope.isTimedOut());
        }

        const repoRoot = validatePosixRootPath(
            canonicalTopResult.value,
            "Canonical Git repository root",
        );

        if (!isInsidePosixRoot(repoRoot, canonicalRoot)) {
            throw new WorkspaceAccessError(
                "invalid_path",
                "Git repository root does not enclose the workspace root.",
            );
        }

        const prefix =
            canonicalRoot === repoRoot ? "" : `${posix.relative(repoRoot, canonicalRoot)}/`;

        return { repoRoot, prefix };
    }

    async #neutralizeDriverFlags(repoRoot: string, scope: DeadlineScope): Promise<string[]> {
        const driverBudget = Math.min(DRIVER_CONFIG_TIMEOUT_MS, Math.max(1, scope.remainingMs()));
        const driverScope = createDeadlineScope(driverBudget, scope.signal);

        try {
            let out: string;

            try {
                const res = await this.#runGit(
                    repoRoot,
                    [
                        "config",
                        "--includes",
                        "--name-only",
                        "--null",
                        "--get-regexp",
                        DRIVER_CONFIG_KEY_REGEX,
                    ],
                    {
                        maxStdoutBytes: MAX_DRIVER_CONFIG_BYTES,
                        rejectStderr: true,
                        scope: driverScope,
                    },
                );

                out = res.stdout;
            } catch (error) {
                if (error instanceof RemoteGitExitError && error.exitCode === 1 && error.quiet) {
                    return [];
                }

                if (
                    error instanceof WorkspaceAccessError &&
                    (error.code === "timeout" ||
                        error.code === "aborted" ||
                        error.code === "unavailable")
                ) {
                    throw error;
                }

                throw new WorkspaceAccessError(
                    "git_unsafe",
                    "Remote Git operation refused: effective Git driver configuration could not be verified.",
                );
            }

            return driverNeutralizationFlags(parseRemoteDriverConfigKeys(out));
        } finally {
            driverScope.dispose();
        }
    }

    async #readHeadInRepo(
        repoRoot: string,
        scope: DeadlineScope,
    ): Promise<WorkspaceGitHead | undefined> {
        try {
            const sym = await this.#runGit(repoRoot, ["symbolic-ref", "--quiet", "HEAD"], {
                maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                scope,
            });
            const ref = /^refs\/heads\/(.+)$/.exec(sym.stdout.trim());

            if (ref !== null) {
                return { branch: ref[1]! };
            }
        } catch (error) {
            if (!(error instanceof RemoteGitExitError)) {
                throw error;
            }
        }

        try {
            const rev = await this.#runGit(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"], {
                maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                scope,
            });
            const sha = rev.stdout.trim();

            if (/^[0-9a-f]{40,64}$/.test(sha)) {
                return { detached: sha.slice(0, 7) };
            }
        } catch (error) {
            if (!(error instanceof RemoteGitExitError)) {
                throw error;
            }
        }

        return undefined;
    }

    async #readHeadSha(repoRoot: string, scope: DeadlineScope): Promise<string | undefined> {
        try {
            const rev = await this.#runGit(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"], {
                maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                scope,
            });
            const sha = rev.stdout.trim();

            return /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
        } catch (error) {
            if (error instanceof RemoteGitExitError) {
                return undefined;
            }

            throw error;
        }
    }

    #isConfinedRepoPath(
        repoRoot: string,
        canonicalRoot: string,
        prefix: string,
        relPath: string,
    ): boolean {
        if (!isValidRelativeEntryPath(relPath)) {
            return false;
        }

        if (prefix !== "" && !relPath.startsWith(prefix)) {
            return false;
        }

        const abs = posix.join(repoRoot, relPath);

        return isInsidePosixRoot(canonicalRoot, abs) && !isPortableSecretPath(abs);
    }

    async #inspectConfinedWorkingTreePath(
        repoRoot: string,
        canonicalRoot: string,
        relPath: string,
        scope: DeadlineScope,
    ): Promise<
        | { readonly kind: "missing" }
        | { readonly kind: "ok"; readonly info: FileInfo; readonly canonical: string }
        | { readonly kind: "forbidden" }
        | { readonly kind: "denied" }
    > {
        const abs = posix.join(repoRoot, relPath);

        if (!isInsidePosixRoot(canonicalRoot, abs)) {
            return { kind: "denied" };
        }

        if (isPortableSecretPath(abs)) {
            return { kind: "forbidden" };
        }

        const infoResult = await runInScope(this.#env.fileInfo(abs, scope.ctx), scope);

        if (!infoResult.ok) {
            if (infoResult.error.code === "not_found") {
                return { kind: "missing" };
            }

            return { kind: "denied" };
        }

        const canonicalResult = await runInScope(this.#env.canonicalPath(abs, scope.ctx), scope);

        if (!canonicalResult.ok) {
            return { kind: "denied" };
        }

        const rawCanonical = canonicalResult.value;

        if (
            typeof rawCanonical !== "string" ||
            !rawCanonical.startsWith("/") ||
            rawCanonical.includes("\0") ||
            looksLikeWindowsPath(rawCanonical)
        ) {
            return { kind: "denied" };
        }

        const canonical = posix.normalize(rawCanonical);

        if (!isInsidePosixRoot(canonicalRoot, canonical)) {
            return { kind: "denied" };
        }

        if (isPortableSecretPath(canonical)) {
            return { kind: "forbidden" };
        }

        return { kind: "ok", info: infoResult.value, canonical };
    }

    async gitHead(options?: WorkspaceGitOptions): Promise<WorkspaceGitHead | undefined> {
        const timeoutMs = clampBound(
            options?.timeoutMs,
            this.#limits.gitTimeoutMs,
            HARD_MAX_TIMEOUT_MS,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);

        try {
            const gen = this.#captureGeneration();
            const canonicalRoot = await this.#resolveCanonicalRoot(scope);
            const repo = await this.#resolveGitRepo(canonicalRoot, scope);

            if (repo === undefined) {
                this.#assertReady(gen);

                return undefined;
            }

            const head = await this.#readHeadInRepo(repo.repoRoot, scope);

            this.#assertReady(gen);

            return head;
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            throw new WorkspaceAccessError("unavailable", "Remote Git head inspection failed.");
        } finally {
            scope.dispose();
        }
    }

    async gitChanges(options?: WorkspaceGitOptions): Promise<WorkspaceGitChanges> {
        const timeoutMs = clampBound(
            options?.timeoutMs,
            this.#limits.gitTimeoutMs,
            HARD_MAX_TIMEOUT_MS,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);

        try {
            const gen = this.#captureGeneration();
            const canonicalRoot = await this.#resolveCanonicalRoot(scope);
            const repo = await this.#resolveGitRepo(canonicalRoot, scope);

            if (repo === undefined) {
                this.#assertReady(gen);

                return { root: canonicalRoot, files: [], more: 0 };
            }

            const { repoRoot, prefix } = repo;
            const driverFlags = await this.#neutralizeDriverFlags(repoRoot, scope);
            const [headInfo, headSha] = await Promise.all([
                this.#readHeadInRepo(repoRoot, scope),
                this.#readHeadSha(repoRoot, scope),
            ]);
            const branch =
                headInfo !== undefined && "branch" in headInfo ? headInfo.branch : undefined;

            const statusArgs =
                prefix === ""
                    ? ["status", "--porcelain=v1", "-z", "--untracked-files=all"]
                    : ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", prefix];
            const statusOut = (
                await this.#runGit(repoRoot, statusArgs, {
                    driverFlags,
                    maxStdoutBytes: this.#limits.maxGitStatusBytes,
                    scope,
                })
            ).stdout;

            const changed = parseStatus(statusOut).filter(({ path }) =>
                this.#isConfinedRepoPath(repoRoot, canonicalRoot, prefix, path),
            );
            const shown = changed.slice(0, MAX_CHANGED_FILES);

            const counts =
                headSha === undefined
                    ? new Map<string, { added?: number; removed?: number }>()
                    : parseNumstat(
                          (
                              await this.#runGit(
                                  repoRoot,
                                  prefix === ""
                                      ? [
                                            "diff",
                                            "HEAD",
                                            "--numstat",
                                            "-z",
                                            ...SAFE_REMOTE_GIT_DIFF_FLAGS,
                                        ]
                                      : [
                                            "diff",
                                            "HEAD",
                                            "--numstat",
                                            "-z",
                                            ...SAFE_REMOTE_GIT_DIFF_FLAGS,
                                            "--",
                                            prefix,
                                        ],
                                  {
                                      driverFlags,
                                      maxStdoutBytes: this.#limits.maxGitStatusBytes,
                                      scope,
                                  },
                              )
                          ).stdout,
                      );

            const versions = new Map<string, string>();
            const excludedPaths = new Set<string>();
            const uncounted: string[] = [];

            let inspectIndex = 0;

            await Promise.all(
                Array.from({ length: GIT_CONCURRENCY }, async () => {
                    while (inspectIndex < shown.length) {
                        const item = shown[inspectIndex++]!;

                        if (scope.isTimedOut() || scope.remainingMs() <= 0) {
                            return;
                        }

                        const checked = await this.#inspectConfinedWorkingTreePath(
                            repoRoot,
                            canonicalRoot,
                            item.path,
                            scope,
                        );

                        if (checked.kind === "forbidden" || checked.kind === "denied") {
                            excludedPaths.add(item.path);
                            continue;
                        }

                        if (checked.kind !== "ok") {
                            continue;
                        }

                        versions.set(item.path, `${checked.info.size}:${checked.info.mtimeMs}`);

                        if (
                            (item.code === "??" || headSha === undefined) &&
                            checked.info.kind === "file" &&
                            checked.info.size <= MAX_COUNTED_BYTES &&
                            uncounted.length < MAX_UNTRACKED_COUNTS
                        ) {
                            uncounted.push(item.path);
                        }
                    }
                }),
            );

            let countIndex = 0;

            await Promise.all(
                Array.from({ length: GIT_CONCURRENCY }, async () => {
                    while (countIndex < uncounted.length) {
                        const relPath = uncounted[countIndex++]!;

                        if (scope.isTimedOut() || scope.remainingMs() <= 0) {
                            return;
                        }

                        const argPath = relPath === "-" ? "./-" : relPath;

                        try {
                            const out = (
                                await this.#runGit(
                                    repoRoot,
                                    [
                                        "diff",
                                        "--no-index",
                                        "--numstat",
                                        "-z",
                                        ...SAFE_REMOTE_GIT_DIFF_FLAGS,
                                        "--",
                                        "/dev/null",
                                        argPath,
                                    ],
                                    {
                                        driverFlags,
                                        allowExit: [1],
                                        maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                                        scope,
                                    },
                                )
                            ).stdout;
                            const added = parseNumstat(out).get(argPath);

                            if (added !== undefined) {
                                counts.set(relPath, added);
                            }
                        } catch (error) {
                            if (
                                error instanceof WorkspaceAccessError &&
                                (error.code === "aborted" ||
                                    error.code === "timeout" ||
                                    error.code === "git_unsafe")
                            ) {
                                throw error;
                            }
                        }
                    }
                }),
            );

            const files: WorkspaceGitChangedFile[] = shown
                .filter(({ path }) => !excludedPaths.has(path))
                .map(({ code, path }) => {
                    const count = counts.get(path);
                    const version = versions.get(path);

                    return {
                        path,
                        kind: changeKindOf(code),
                        ...(count?.added === undefined ? {} : { added: count.added }),
                        ...(count?.removed === undefined ? {} : { removed: count.removed }),
                        ...(version === undefined ? {} : { version }),
                    };
                });

            this.#assertReady(gen);

            return {
                root: canonicalRoot,
                repo: {
                    root: repoRoot,
                    ...(branch === undefined ? {} : { branch }),
                    ...(headSha === undefined ? {} : { head: headSha }),
                },
                files,
                more: changed.length - shown.length,
            };
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            if (error instanceof RemoteGitExitError) {
                throw new WorkspaceAccessError("unavailable", "Remote Git status failed.");
            }

            throw new WorkspaceAccessError("unavailable", "Remote Git status failed.");
        } finally {
            scope.dispose();
        }
    }

    async gitDiff(path: string, options?: WorkspaceGitOptions): Promise<string> {
        const timeoutMs = clampBound(
            options?.timeoutMs,
            this.#limits.gitTimeoutMs,
            HARD_MAX_TIMEOUT_MS,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);

        try {
            if (typeof path !== "string" || path === "" || path.includes("\0")) {
                throw new WorkspaceAccessError("invalid_path", "Diff path is invalid.");
            }

            if (looksLikeWindowsPath(path)) {
                throw new WorkspaceAccessError(
                    "unsupported_platform",
                    "Read-only workspace access does not support Windows paths.",
                );
            }

            if (!isValidRelativeEntryPath(path)) {
                throw new WorkspaceAccessError(
                    "invalid_path",
                    "Diff path is outside the workspace.",
                );
            }

            const gen = this.#captureGeneration();
            const canonicalRoot = await this.#resolveCanonicalRoot(scope);
            const repo = await this.#resolveGitRepo(canonicalRoot, scope);

            if (repo === undefined) {
                throw new WorkspaceAccessError(
                    "not_repository",
                    "Workspace is not in a Git repository.",
                );
            }

            const { repoRoot, prefix } = repo;

            if (prefix !== "" && !path.startsWith(prefix)) {
                throw new WorkspaceAccessError(
                    "invalid_path",
                    "Diff path is outside the workspace.",
                );
            }

            const absPath = posix.join(repoRoot, path);

            if (!isInsidePosixRoot(canonicalRoot, absPath)) {
                throw new WorkspaceAccessError(
                    "invalid_path",
                    "Diff path is outside the workspace.",
                );
            }

            if (isPortableSecretPath(absPath)) {
                throw new WorkspaceAccessError("forbidden", "Secret files cannot be diffed.");
            }

            const driverFlags = await this.#neutralizeDriverFlags(repoRoot, scope);
            const statusArgs =
                prefix === ""
                    ? ["status", "--porcelain=v1", "-z", "--untracked-files=all"]
                    : ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", prefix];
            const statusOut = (
                await this.#runGit(repoRoot, statusArgs, {
                    driverFlags,
                    maxStdoutBytes: this.#limits.maxGitStatusBytes,
                    scope,
                })
            ).stdout;
            const change = parseStatus(statusOut).find((each) => each.path === path);

            if (change === undefined) {
                throw new WorkspaceAccessError(
                    "not_found",
                    "That file has no uncommitted changes.",
                );
            }

            const workingCheck = await this.#inspectConfinedWorkingTreePath(
                repoRoot,
                canonicalRoot,
                path,
                scope,
            );

            if (workingCheck.kind === "forbidden") {
                throw new WorkspaceAccessError("forbidden", "Secret files cannot be diffed.");
            }

            if (workingCheck.kind === "denied") {
                throw new WorkspaceAccessError(
                    "invalid_path",
                    "Target file resolves outside the workspace.",
                );
            }

            const headSha = await this.#readHeadSha(repoRoot, scope);

            if (change.code === "??" || headSha === undefined) {
                if (workingCheck.kind !== "ok") {
                    throw new WorkspaceAccessError("not_found", "File not found.");
                }

                const argPath = path === "-" ? "./-" : path;
                const diffRes = await this.#runGit(
                    repoRoot,
                    [
                        "diff",
                        "--no-index",
                        "-U3",
                        ...SAFE_REMOTE_GIT_DIFF_FLAGS,
                        "--",
                        "/dev/null",
                        argPath,
                    ],
                    {
                        driverFlags,
                        allowExit: [1],
                        maxStdoutBytes: this.#limits.maxDiffBytes,
                        truncateStdout: true,
                        scope,
                    },
                );

                this.#assertReady(gen);

                return diffRes.truncated
                    ? `${diffRes.stdout}${DIFF_TRUNCATION_SUFFIX}`
                    : diffRes.stdout;
            }

            const safeFrom =
                change.from !== undefined &&
                this.#isConfinedRepoPath(repoRoot, canonicalRoot, prefix, change.from)
                    ? change.from
                    : undefined;
            const paths = safeFrom === undefined ? [path] : [safeFrom, path];
            const diffArgs =
                safeFrom === undefined
                    ? [
                          "diff",
                          "HEAD",
                          "--no-renames",
                          "-U3",
                          ...SAFE_REMOTE_GIT_DIFF_FLAGS,
                          "--",
                          ...paths,
                      ]
                    : ["diff", "HEAD", "-M", "-U3", ...SAFE_REMOTE_GIT_DIFF_FLAGS, "--", ...paths];
            const diffRes = await this.#runGit(repoRoot, diffArgs, {
                driverFlags,
                maxStdoutBytes: this.#limits.maxDiffBytes,
                truncateStdout: true,
                scope,
            });

            this.#assertReady(gen);

            return diffRes.truncated
                ? `${diffRes.stdout}${DIFF_TRUNCATION_SUFFIX}`
                : diffRes.stdout;
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            if (error instanceof RemoteGitExitError) {
                throw new WorkspaceAccessError("unavailable", "Remote Git diff failed.");
            }

            throw new WorkspaceAccessError("unavailable", "Remote Git diff failed.");
        } finally {
            scope.dispose();
        }
    }

    async gitBranches(options?: WorkspaceGitOptions): Promise<WorkspaceGitBranches> {
        const timeoutMs = clampBound(
            options?.timeoutMs,
            this.#limits.gitTimeoutMs,
            HARD_MAX_TIMEOUT_MS,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);

        try {
            const gen = this.#captureGeneration();
            const canonicalRoot = await this.#resolveCanonicalRoot(scope);
            const repo = await this.#resolveGitRepo(canonicalRoot, scope);

            if (repo === undefined) {
                throw new WorkspaceAccessError(
                    "not_repository",
                    "Workspace is not in a Git repository.",
                );
            }

            const { repoRoot, prefix } = repo;
            const driverFlags = await this.#neutralizeDriverFlags(repoRoot, scope);
            const fields = [
                "%(refname)",
                "%(committerdate:unix)",
                "%(subject)",
                "%(upstream:short)",
                "%(upstream:track,nobracket)",
                "%(worktreepath)",
            ];
            const statusArgs =
                prefix === ""
                    ? ["status", "--porcelain=v1", "-z"]
                    : ["status", "--porcelain=v1", "-z", "--", prefix];
            const [head, refsRes, statusRes] = await Promise.all([
                this.#readHeadInRepo(repoRoot, scope),
                this.#runGit(
                    repoRoot,
                    [
                        "for-each-ref",
                        "--sort=-committerdate",
                        `--format=${fields.join("%00")}%00`,
                        "refs/heads",
                        "refs/remotes",
                    ],
                    {
                        maxStdoutBytes: this.#limits.maxGitRefsBytes,
                        scope,
                    },
                ),
                this.#runGit(repoRoot, statusArgs, {
                    driverFlags,
                    maxStdoutBytes: this.#limits.maxGitStatusBytes,
                    scope,
                }),
            ]);

            const checkedOut = head !== undefined && "branch" in head ? head.branch : undefined;
            const local: LocalBranch[] = [];
            const remote: RemoteBranch[] = [];
            const values = refsRes.stdout.split("\0");

            for (let index = 0; index + fields.length <= values.length; index += fields.length) {
                const [
                    first = "",
                    at = "",
                    subject = "",
                    upstream = "",
                    track = "",
                    worktree = "",
                ] = values.slice(index, index + fields.length);
                const ref = first.replace(/^\n/, "");

                if (ref.startsWith("refs/heads/")) {
                    const name = ref.slice("refs/heads/".length);
                    const current = name === checkedOut;

                    local.push({
                        name,
                        current,
                        at: Number(at) * 1000,
                        subject,
                        ...(upstream === ""
                            ? {}
                            : { upstream: { name: upstream, ...readTrack(track) } }),
                        ...(worktree === "" || current ? {} : { worktree }),
                    });
                } else if (ref.startsWith("refs/remotes/") && !ref.endsWith("/HEAD")) {
                    remote.push({
                        name: ref.slice("refs/remotes/".length),
                        at: Number(at) * 1000,
                        subject,
                    });
                }
            }

            if (checkedOut !== undefined && !local.some((branch) => branch.current)) {
                local.unshift({ name: checkedOut, current: true });
            }

            const known = new Set(local.flatMap((branch) => [branch.name, branch.upstream?.name]));
            const others = remote.filter(
                (branch) => !known.has(branch.name) && !known.has(localName(branch.name)),
            );
            const changedCount = parseStatus(statusRes.stdout).filter(({ path }) =>
                this.#isConfinedRepoPath(repoRoot, canonicalRoot, prefix, path),
            ).length;

            this.#assertReady(gen);

            return {
                head,
                local: local.slice(0, MAX_BRANCHES),
                remote: others.slice(0, MAX_BRANCHES),
                more:
                    Math.max(0, local.length - MAX_BRANCHES) +
                    Math.max(0, others.length - MAX_BRANCHES),
                changed: changedCount,
            };
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            if (error instanceof RemoteGitExitError) {
                throw new WorkspaceAccessError("unavailable", "Remote Git branch listing failed.");
            }

            throw new WorkspaceAccessError("unavailable", "Remote Git branch listing failed.");
        } finally {
            scope.dispose();
        }
    }

    async #readHeadRef(repoRoot: string, scope: DeadlineScope): Promise<string | null> {
        try {
            const sym = await this.#runGit(repoRoot, ["symbolic-ref", "--quiet", "HEAD"], {
                maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                scope,
            });
            const ref = sym.stdout.trim();

            return /^refs\/heads\/.+$/.test(ref) ? ref : null;
        } catch (error) {
            if (error instanceof RemoteGitExitError) {
                return null;
            }

            throw error;
        }
    }

    /**
     * Pin physical remote filesystem identity of the canonical repository root and its real `.git`
     * directory using a fixed bounded `lstat`-based `stat` argv call (no shell interpolation, no
     * commit-history walk). Fails closed whenever the platform lacks a supported `stat` primitive
     * or output is missing, errored, or unparseable.
     */
    async #readPhysicalRepoIdentity(
        canonicalRoot: string,
        dotGit: string,
        scope: DeadlineScope,
    ): Promise<string | undefined> {
        const argv = physicalStatArgv(this.#platform, canonicalRoot, dotGit);

        if (argv === undefined) {
            return undefined;
        }

        throwIfStopped(scope);
        const remainingMs = scope.remainingMs();

        if (remainingMs <= 0) {
            throw new WorkspaceAccessError("timeout", "Remote workspace operation timed out.");
        }

        const execController = new AbortController();
        const onScopeAbort = () => execController.abort();

        if (scope.signal.aborted) {
            execController.abort();
        } else {
            scope.signal.addEventListener("abort", onScopeAbort, { once: true });
        }

        const execCtx = withAbortSignal(execController.signal, BACKGROUND_CONTEXT);
        const stdoutChunks: string[] = [];
        const stderrChunks: string[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let outputExceeded = false;

        try {
            let result: Awaited<ReturnType<ExecutionEnv["exec"]>>;

            try {
                result = await awaitWithContext(
                    this.#env.exec(
                        argv,
                        {
                            cwd: canonicalRoot,
                            env: { LC_ALL: "C" },
                            inheritEnv: true,
                            timeout: Math.max(0.1, remainingMs / 1000),
                            onOutput: (text, _ctx, info) => {
                                if (text === "") {
                                    return;
                                }

                                const chunkBytes = Buffer.byteLength(text, "utf8");

                                if (info.stream === "stderr") {
                                    if (stderrBytes + chunkBytes > MAX_STAT_STDERR_BYTES) {
                                        outputExceeded = true;
                                        execController.abort();

                                        throw new OutputLimitSentinel();
                                    }

                                    stderrChunks.push(text);
                                    stderrBytes += chunkBytes;

                                    return;
                                }

                                if (stdoutBytes + chunkBytes > MAX_STAT_STDOUT_BYTES) {
                                    outputExceeded = true;
                                    execController.abort();

                                    throw new OutputLimitSentinel();
                                }

                                stdoutChunks.push(text);
                                stdoutBytes += chunkBytes;
                            },
                        },
                        execCtx,
                    ),
                    execCtx,
                );
            } catch (error) {
                if (outputExceeded) {
                    return undefined;
                }

                throwIfStopped(scope);

                if (error instanceof WorkspaceAccessError) {
                    throw error;
                }

                return undefined;
            }

            if (outputExceeded) {
                return undefined;
            }

            throwIfStopped(scope);

            if (!result.ok) {
                if (result.error.code === "timeout") {
                    throw new WorkspaceAccessError(
                        "timeout",
                        "Remote workspace operation timed out.",
                    );
                }

                if (result.error.code === "aborted") {
                    throw new WorkspaceAccessError(
                        "aborted",
                        "Remote workspace operation was aborted.",
                    );
                }

                return undefined;
            }

            if (result.value.exitCode !== 0 || stderrChunks.join("") !== "") {
                return undefined;
            }

            const physical = parsePhysicalDirStatOutput(stdoutChunks.join(""));

            if (physical === undefined) {
                return undefined;
            }

            return createHash("sha256")
                .update(
                    `pocket-remote-repo-phys-v2\0${canonicalRoot}\0${physical.root.dev}:${physical.root.ino}\0${dotGit}\0${physical.dotGit.dev}:${physical.dotGit.ino}`,
                )
                .digest("hex");
        } finally {
            scope.signal.removeEventListener("abort", onScopeAbort);
        }
    }

    async #hasActiveGitOperation(dotGit: string, scope: DeadlineScope): Promise<boolean> {
        for (const marker of ACTIVE_GIT_OP_MARKERS) {
            throwIfStopped(scope);
            const info = await runInScope(
                this.#env.fileInfo(posix.join(dotGit, marker), scope.ctx),
                scope,
            );

            if (info.ok) {
                return true;
            }

            if (info.error.code !== "not_found" && info.error.code !== "not_directory") {
                return true;
            }
        }

        return false;
    }

    /**
     * Resolve a strictly mutable Git repository root:
     * - Session canonical root MUST equal canonical Git toplevel (no ancestor/sibling mutation from a subfolder).
     * - Must be inside a non-bare working tree with no superproject (no bare repos or submodules).
     * - `<root>/.git` MUST be a real directory (not a symlink or `.git` file from a linked worktree/submodule),
     *   and both `--absolute-git-dir` and `--git-common-dir` must canonicalize to `<root>/.git`.
     */
    async #resolveStrictMutableGitRepo(
        canonicalRoot: string,
        scope: DeadlineScope,
    ): Promise<
        | {
              readonly ok: true;
              readonly repoRoot: string;
              readonly dotGit: string;
              readonly repoId: string;
              readonly headRef: string | null;
              readonly headSha: string | null;
              readonly head: WorkspaceGitHead | undefined;
              readonly activeOp: boolean;
          }
        | {
              readonly ok: false;
              readonly code: "not_repository" | "unsupported_operation";
              readonly reason: string;
          }
    > {
        let isInsideWorkTree = "";
        let isBare = "";

        try {
            const probe = await this.#runGit(
                canonicalRoot,
                ["rev-parse", "--is-inside-work-tree", "--is-bare-repository"],
                {
                    maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                    scope,
                },
            );
            const lines = probe.stdout.trim().split("\n");

            isInsideWorkTree = lines[0]?.trim() ?? "";
            isBare = lines[1]?.trim() ?? "";
        } catch (error) {
            if (error instanceof RemoteGitExitError) {
                return {
                    ok: false,
                    code: "not_repository",
                    reason: "This session's folder is not in a git repository.",
                };
            }

            throw error;
        }

        if (isBare === "true" || isInsideWorkTree !== "true") {
            return {
                ok: false,
                code: "unsupported_operation",
                reason: "Bare repositories and non-standard working trees cannot be modified remotely.",
            };
        }

        const repo = await this.#resolveGitRepo(canonicalRoot, scope);

        if (repo === undefined) {
            return {
                ok: false,
                code: "not_repository",
                reason: "This session's folder is not in a git repository.",
            };
        }

        if (repo.repoRoot !== canonicalRoot || repo.prefix !== "") {
            return {
                ok: false,
                code: "unsupported_operation",
                reason: "Remote Git changes require a session opened at the repository root, not in a subfolder.",
            };
        }

        // Verify `--show-prefix` and `--show-superproject-working-tree` are both empty.
        try {
            const [prefixRes, superRes] = await Promise.all([
                this.#runGit(canonicalRoot, ["rev-parse", "--show-prefix"], {
                    maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                    scope,
                }),
                this.#runGit(canonicalRoot, ["rev-parse", "--show-superproject-working-tree"], {
                    maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                    scope,
                }),
            ]);

            if (prefixRes.stdout.trim() !== "") {
                return {
                    ok: false,
                    code: "unsupported_operation",
                    reason: "Remote Git changes require a session opened at the repository root, not in a subfolder.",
                };
            }

            if (superRes.stdout.trim() !== "") {
                return {
                    ok: false,
                    code: "unsupported_operation",
                    reason: "Git submodules cannot be modified remotely.",
                };
            }
        } catch (error) {
            if (error instanceof RemoteGitExitError) {
                return {
                    ok: false,
                    code: "unsupported_operation",
                    reason: "This Git repository layout cannot be modified remotely.",
                };
            }

            throw error;
        }

        // Verify `<canonicalRoot>/.git` is a real directory (not a symlink or `.git` pointer file).
        const dotGit = posix.join(canonicalRoot, ".git");
        const dotGitInfo = await runInScope(this.#env.fileInfo(dotGit, scope.ctx), scope);

        if (!dotGitInfo.ok) {
            return {
                ok: false,
                code: "unsupported_operation",
                reason: "This Git repository does not have a standard local .git directory.",
            };
        }

        if (dotGitInfo.value.kind === "symlink") {
            return {
                ok: false,
                code: "unsupported_operation",
                reason: "Repositories with a symbolic-link .git entry cannot be modified remotely.",
            };
        }

        if (dotGitInfo.value.kind !== "directory") {
            return {
                ok: false,
                code: "unsupported_operation",
                reason: "Linked worktrees, submodules, and external .git pointers cannot be modified remotely.",
            };
        }

        const canonicalDotGitRes = await runInScope(
            this.#env.canonicalPath(dotGit, scope.ctx),
            scope,
        );

        if (!canonicalDotGitRes.ok || posix.normalize(canonicalDotGitRes.value) !== dotGit) {
            return {
                ok: false,
                code: "unsupported_operation",
                reason: "Repositories with a redirected .git directory cannot be modified remotely.",
            };
        }

        // Confirm `--absolute-git-dir` and `--git-common-dir` both canonicalize to `<canonicalRoot>/.git`.
        try {
            const dirRes = await this.#runGit(
                canonicalRoot,
                ["rev-parse", "--absolute-git-dir", "--git-common-dir"],
                {
                    maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                    scope,
                },
            );
            const [rawAbsGitDir = "", rawCommonDir = ""] = dirRes.stdout.trim().split("\n");
            const absGitDirInput = rawAbsGitDir.trim();
            const commonDirInput = rawCommonDir.trim();

            if (absGitDirInput === "" || commonDirInput === "") {
                return {
                    ok: false,
                    code: "unsupported_operation",
                    reason: "This Git repository layout cannot be modified remotely.",
                };
            }

            const resolvedCommon = commonDirInput.startsWith("/")
                ? commonDirInput
                : posix.resolve(canonicalRoot, commonDirInput);
            const [canonAbs, canonCommon] = await Promise.all([
                runInScope(this.#env.canonicalPath(absGitDirInput, scope.ctx), scope),
                runInScope(this.#env.canonicalPath(resolvedCommon, scope.ctx), scope),
            ]);

            if (
                !canonAbs.ok ||
                !canonCommon.ok ||
                posix.normalize(canonAbs.value) !== dotGit ||
                posix.normalize(canonCommon.value) !== dotGit
            ) {
                return {
                    ok: false,
                    code: "unsupported_operation",
                    reason: "Linked worktrees, submodules, and external Git directories cannot be modified remotely.",
                };
            }
        } catch (error) {
            if (error instanceof RemoteGitExitError) {
                return {
                    ok: false,
                    code: "unsupported_operation",
                    reason: "This Git repository layout cannot be modified remotely.",
                };
            }

            throw error;
        }

        const [headRef, headShaRaw, activeOp, repoId] = await Promise.all([
            this.#readHeadRef(canonicalRoot, scope),
            this.#readHeadSha(canonicalRoot, scope),
            this.#hasActiveGitOperation(dotGit, scope),
            this.#readPhysicalRepoIdentity(canonicalRoot, dotGit, scope),
        ]);

        if (repoId === undefined) {
            return {
                ok: false,
                code: "unsupported_operation",
                reason: "Remote repository physical identity could not be verified on this host.",
            };
        }

        const headSha = headShaRaw ?? null;
        const head: WorkspaceGitHead | undefined =
            headRef !== null
                ? { branch: headRef.slice("refs/heads/".length) }
                : headSha !== null
                  ? { detached: headSha.slice(0, 7) }
                  : undefined;

        return {
            ok: true,
            repoRoot: canonicalRoot,
            dotGit,
            repoId,
            headRef,
            headSha,
            head,
            activeOp,
        };
    }

    /** Ensure no existing parent component of `relPath` beneath `canonicalRoot` is a symlink or non-directory. */
    async #checkNoSymlinkAncestors(
        canonicalRoot: string,
        relPath: string,
        scope: DeadlineScope,
    ): Promise<string | undefined> {
        const segments = relPath.split("/");

        for (let i = 0; i < segments.length - 1; i += 1) {
            throwIfStopped(scope);
            const ancestor = posix.join(canonicalRoot, ...segments.slice(0, i + 1));

            if (isPortableSecretPath(ancestor)) {
                return "Secret paths cannot be modified remotely.";
            }

            const info = await runInScope(this.#env.fileInfo(ancestor, scope.ctx), scope);

            if (!info.ok) {
                if (info.error.code === "not_found") {
                    // Missing parent directories are valid when restoring a deleted tracked file.
                    return undefined;
                }

                return "Parent folder could not be verified safely.";
            }

            if (info.value.kind === "symlink") {
                return "Paths through symbolic links cannot be modified remotely.";
            }

            if (info.value.kind !== "directory") {
                return "Target path is not inside a regular directory.";
            }
        }

        return undefined;
    }

    /** Compute bounded SHA-256 of a regular file opened with `noFollow: true` (exact identity check). */
    async #hashBoundedRegularFile(
        canonicalTarget: string,
        expectedSize: number,
        scope: DeadlineScope,
    ): Promise<string> {
        if (expectedSize < 0 || expectedSize > MAX_REVERT_HASH_BYTES) {
            throw new WorkspaceAccessError(
                "limit_exceeded",
                "File exceeds the maximum size allowed for exact identity verification.",
            );
        }

        const opened = await runInScope(
            this.#env.openBinaryReader(canonicalTarget, { noFollow: true }, scope.ctx),
            scope,
        );

        if (!opened.ok) {
            throw mapFileError(opened.error, scope.isTimedOut());
        }

        const reader = opened.value;

        try {
            const infoResult = await runInScope(reader.info(scope.ctx), scope);

            if (!infoResult.ok) {
                throw mapFileError(infoResult.error, scope.isTimedOut());
            }

            if (infoResult.value.kind !== "file") {
                throw new WorkspaceAccessError("invalid_path", "Target is not a regular file.");
            }

            if (infoResult.value.size > MAX_REVERT_HASH_BYTES) {
                throw new WorkspaceAccessError(
                    "limit_exceeded",
                    "File exceeds the maximum size allowed for exact identity verification.",
                );
            }

            const hash = createHash("sha256");
            const total = infoResult.value.size;
            let offset = 0;

            while (offset < total) {
                throwIfStopped(scope);
                const toRead = Math.min(REVERT_HASH_CHUNK_BYTES, total - offset);
                const chunk = await runInScope(reader.read(offset, toRead, scope.ctx), scope);

                if (!chunk.ok) {
                    throw mapFileError(chunk.error, scope.isTimedOut());
                }

                if (chunk.value.byteLength === 0) {
                    break;
                }

                hash.update(chunk.value);
                offset += chunk.value.byteLength;
            }

            if (offset !== total) {
                throw new WorkspaceAccessError(
                    "stale",
                    "That file changed while it was being inspected. Refresh and try again.",
                );
            }

            return hash.digest("hex");
        } finally {
            await reader.close(BACKGROUND_CONTEXT).catch(() => {});
        }
    }

    async #inspectRevertTarget(
        canonicalRoot: string,
        path: string,
        scope: DeadlineScope,
    ): Promise<
        | {
              readonly supported: true;
              readonly repoRoot: string;
              readonly driverFlags: readonly string[];
              readonly head: WorkspaceGitHead | undefined;
              readonly canonicalFile: string;
              readonly pin: WorkspaceGitRevertPin;
          }
        | {
              readonly supported: false;
              readonly code?: WorkspaceAccessErrorCode;
              readonly reason: string;
              readonly kind?: ChangeKind;
              readonly head?: WorkspaceGitHead;
          }
    > {
        if (typeof path !== "string" || path === "" || path.includes("\0")) {
            throw new WorkspaceAccessError("invalid_path", "File path is invalid.");
        }

        if (looksLikeWindowsPath(path) || path.includes("\\")) {
            throw new WorkspaceAccessError(
                "unsupported_platform",
                "Remote Git mutations do not support Windows paths.",
            );
        }

        if (!isValidRelativeEntryPath(path)) {
            throw new WorkspaceAccessError("invalid_path", "File path is outside the workspace.");
        }

        const absPath = posix.join(canonicalRoot, path);

        if (!isInsidePosixRoot(canonicalRoot, absPath)) {
            throw new WorkspaceAccessError("invalid_path", "File path is outside the workspace.");
        }

        if (isPortableSecretPath(absPath)) {
            throw new WorkspaceAccessError("forbidden", "Secret files cannot be reverted.");
        }

        const repo = await this.#resolveStrictMutableGitRepo(canonicalRoot, scope);

        if (!repo.ok) {
            if (repo.code === "not_repository") {
                throw new WorkspaceAccessError("not_repository", repo.reason);
            }

            return { supported: false, code: "unsupported_operation", reason: repo.reason };
        }

        const driverFlags = await this.#neutralizeDriverFlags(repo.repoRoot, scope);
        const statusOut = (
            await this.#runGit(
                repo.repoRoot,
                ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
                {
                    driverFlags,
                    maxStdoutBytes: this.#limits.maxGitStatusBytes,
                    scope,
                },
            )
        ).stdout;
        const parsedStatus = parseStatus(statusOut);
        const change = parsedStatus.find((each) => each.path === path || each.from === path);

        if (change === undefined) {
            return {
                supported: false,
                code: "not_found",
                reason: "That file has no uncommitted changes.",
                head: repo.head,
            };
        }

        if (isConflictStatusCode(change.code)) {
            return {
                supported: false,
                code: "conflict",
                reason: "This file has a merge conflict and must be resolved with Git.",
                kind: changeKindOf(change.code),
                head: repo.head,
            };
        }

        if (change.from === path || change.code.includes("R") || change.code.includes("C")) {
            return {
                supported: false,
                code: "unsupported_operation",
                reason: "Renamed or copied files change two paths and cannot be reverted remotely.",
                kind: "renamed",
                head: repo.head,
            };
        }

        if (change.code.includes("T")) {
            return {
                supported: false,
                code: "unsupported_operation",
                reason: "File type changes cannot be reverted remotely.",
                kind: changeKindOf(change.code),
                head: repo.head,
            };
        }

        // Check HEAD tree entry (when HEAD exists) and index stage entries conservatively.
        let headBlob: string | null = null;

        if (repo.headSha !== null) {
            const treeRes = await this.#runGit(
                repo.repoRoot,
                ["ls-tree", "-z", "HEAD", "--", path],
                {
                    maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                    scope,
                },
            );

            if (treeRes.stdout !== "") {
                const entry = parseLsTreeSingle(treeRes.stdout, path);

                if (entry === undefined) {
                    return {
                        supported: false,
                        code: "unsupported_operation",
                        reason: "Only single regular files can be reverted remotely.",
                        kind: changeKindOf(change.code),
                        head: repo.head,
                    };
                }

                if (entry.mode === "160000") {
                    return {
                        supported: false,
                        code: "unsupported_operation",
                        reason: "Submodule entries cannot be reverted remotely.",
                        kind: changeKindOf(change.code),
                        head: repo.head,
                    };
                }

                if (entry.mode === "120000") {
                    return {
                        supported: false,
                        code: "unsupported_operation",
                        reason: "Symbolic links cannot be reverted remotely.",
                        kind: changeKindOf(change.code),
                        head: repo.head,
                    };
                }

                if (entry.mode !== "100644" && entry.mode !== "100755") {
                    return {
                        supported: false,
                        code: "unsupported_operation",
                        reason: "Only regular files can be reverted remotely.",
                        kind: changeKindOf(change.code),
                        head: repo.head,
                    };
                }

                headBlob = entry.sha;
            }
        }

        const stageRes = await this.#runGit(
            repo.repoRoot,
            ["ls-files", "--stage", "-z", "--", path],
            {
                maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                scope,
            },
        );
        const stageEntries = parseLsFilesStage(stageRes.stdout, path);

        if (stageEntries.length > 1 || stageEntries.some((entry) => entry.stage !== "0")) {
            return {
                supported: false,
                code: "conflict",
                reason: "This file has a merge conflict and must be resolved with Git.",
                kind: changeKindOf(change.code),
                head: repo.head,
            };
        }

        let indexBlob: string | null = null;

        if (stageEntries.length === 1) {
            const staged = stageEntries[0]!;

            if (staged.mode === "160000") {
                return {
                    supported: false,
                    code: "unsupported_operation",
                    reason: "Submodule entries cannot be reverted remotely.",
                    kind: changeKindOf(change.code),
                    head: repo.head,
                };
            }

            if (staged.mode === "120000") {
                return {
                    supported: false,
                    code: "unsupported_operation",
                    reason: "Symbolic links cannot be reverted remotely.",
                    kind: changeKindOf(change.code),
                    head: repo.head,
                };
            }

            if (staged.mode !== "100644" && staged.mode !== "100755") {
                return {
                    supported: false,
                    code: "unsupported_operation",
                    reason: "Only regular files can be reverted remotely.",
                    kind: changeKindOf(change.code),
                    head: repo.head,
                };
            }

            indexBlob = staged.sha;
        }

        const ancestorProblem = await this.#checkNoSymlinkAncestors(canonicalRoot, path, scope);

        if (ancestorProblem !== undefined) {
            return {
                supported: false,
                code: "unsupported_operation",
                reason: ancestorProblem,
                kind: changeKindOf(change.code),
                head: repo.head,
            };
        }

        const kind = changeKindOf(change.code);
        const infoResult = await runInScope(this.#env.fileInfo(absPath, scope.ctx), scope);
        let worktreeVersion: string | null = null;
        let worktreeSha256: string | null = null;
        let canonicalFile = absPath;

        if (!infoResult.ok) {
            if (infoResult.error.code === "not_found") {
                // Missing working-tree file is valid when restoring a deleted tracked file.
            } else if (infoResult.error.code === "invalid") {
                return {
                    supported: false,
                    code: "unsupported_operation",
                    reason: "Special files cannot be reverted remotely.",
                    kind,
                    head: repo.head,
                };
            } else {
                throw mapFileError(infoResult.error, scope.isTimedOut());
            }
        } else {
            const info = infoResult.value;

            if (info.kind === "symlink") {
                return {
                    supported: false,
                    code: "unsupported_operation",
                    reason: "Symbolic links cannot be reverted remotely.",
                    kind,
                    head: repo.head,
                };
            }

            if (info.kind === "directory") {
                return {
                    supported: false,
                    code: "unsupported_operation",
                    reason: "Directories and nested repositories cannot be reverted remotely.",
                    kind,
                    head: repo.head,
                };
            }

            if (info.kind !== "file") {
                return {
                    supported: false,
                    code: "unsupported_operation",
                    reason: "Only regular files can be reverted remotely.",
                    kind,
                    head: repo.head,
                };
            }

            const canonRes = await runInScope(this.#env.canonicalPath(absPath, scope.ctx), scope);

            if (!canonRes.ok) {
                throw mapFileError(canonRes.error, scope.isTimedOut());
            }

            const normalizedCanon = posix.normalize(canonRes.value);

            if (normalizedCanon !== absPath || !isInsidePosixRoot(canonicalRoot, normalizedCanon)) {
                return {
                    supported: false,
                    code: "unsupported_operation",
                    reason: "Paths resolving outside the workspace root cannot be reverted remotely.",
                    kind,
                    head: repo.head,
                };
            }

            if (isPortableSecretPath(normalizedCanon)) {
                throw new WorkspaceAccessError("forbidden", "Secret files cannot be reverted.");
            }

            canonicalFile = normalizedCanon;
            worktreeVersion = `${info.size}:${info.mtimeMs}`;
        }

        // Refuse untracked or never-committed newly added files before hashing or mutating:
        // pathname unlinks and two-step `git rm --cached` + unlink are not conditional on a pinned object.
        if (kind === "new" || change.code === "??") {
            return {
                supported: false,
                code: "unsupported_operation",
                reason: "Deleting untracked files is not supported remotely.",
                kind: "new",
                head: repo.head,
            };
        }

        if (
            kind === "added" ||
            change.code.includes("A") ||
            repo.headSha === null ||
            headBlob === null
        ) {
            return {
                supported: false,
                code: "unsupported_operation",
                reason: "Deleting newly added files that are not in HEAD is not supported remotely.",
                kind,
                head: repo.head,
            };
        }

        if (kind !== "modified" && kind !== "deleted") {
            return {
                supported: false,
                code: "unsupported_operation",
                reason: "Only tracked modified or deleted regular files can be reverted remotely.",
                kind,
                head: repo.head,
            };
        }

        if (infoResult.ok && infoResult.value.size <= MAX_REVERT_HASH_BYTES) {
            worktreeSha256 = await this.#hashBoundedRegularFile(
                canonicalFile,
                infoResult.value.size,
                scope,
            );
        }

        return {
            supported: true,
            repoRoot: repo.repoRoot,
            driverFlags,
            head: repo.head,
            canonicalFile,
            pin: {
                repoId: repo.repoId,
                headRef: repo.headRef,
                headSha: repo.headSha,
                path,
                statusCode: change.code,
                kind,
                headBlob,
                indexBlob,
                worktreeVersion,
                worktreeSha256,
            },
        };
    }

    async gitRevertPreflight(
        path: string,
        options?: WorkspaceGitOptions,
    ): Promise<WorkspaceGitRevertPreflight> {
        if (!this.#allowWrites.revertChange) {
            throw new WorkspaceAccessError(
                "unsupported_operation",
                "Remote file revert is not enabled for this workspace.",
            );
        }

        const timeoutMs = clampBound(
            options?.timeoutMs,
            this.#limits.gitTimeoutMs,
            HARD_MAX_TIMEOUT_MS,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);

        try {
            const gen = this.#captureGeneration();
            const canonicalRoot = await this.#resolveCanonicalRoot(scope);
            const inspected = await this.#inspectRevertTarget(canonicalRoot, path, scope);

            this.#assertReady(gen);

            if (!inspected.supported) {
                return {
                    supported: false,
                    reason: inspected.reason,
                    path,
                    ...(inspected.kind === undefined ? {} : { kind: inspected.kind }),
                    ...(inspected.head === undefined ? {} : { head: inspected.head }),
                };
            }

            return {
                supported: true,
                path,
                kind: inspected.pin.kind,
                ...(inspected.head === undefined ? {} : { head: inspected.head }),
                pin: inspected.pin,
            };
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            throw new WorkspaceAccessError("unavailable", "Remote revert preflight failed.");
        } finally {
            scope.dispose();
        }
    }

    async gitRevertChange(
        request: WorkspaceGitRevertRequest,
        options?: WorkspaceGitOptions,
    ): Promise<WorkspaceGitRevertResult> {
        if (!this.#allowWrites.revertChange) {
            throw new WorkspaceAccessError(
                "unsupported_operation",
                "Remote file revert is not enabled for this workspace.",
            );
        }

        const expected = request.pin;
        const rawRequest = request as { readonly deleteUntracked?: unknown };
        const expectedKind = expected.kind as string;

        // Fail closed before any remote I/O on old-style untracked/added pins or deleteUntracked requests.
        if (
            rawRequest.deleteUntracked === true ||
            (expectedKind !== "modified" && expectedKind !== "deleted") ||
            expected.statusCode === "??" ||
            expected.statusCode.includes("A") ||
            !expected.headSha ||
            !expected.headBlob
        ) {
            throw new WorkspaceAccessError(
                "unsupported_operation",
                "Deleting untracked or newly added files is not supported remotely.",
            );
        }

        const timeoutMs = clampBound(
            options?.timeoutMs,
            this.#limits.gitTimeoutMs,
            HARD_MAX_TIMEOUT_MS,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);
        let releaseWriteGate: (() => void) | undefined;

        try {
            const gen = this.#captureGeneration();

            this.#assertReady(gen);
            releaseWriteGate = this.#acquireWriteGate?.("git-revert");
            const canonicalRoot = await this.#resolveCanonicalRoot(scope);
            const inspected = await this.#inspectRevertTarget(canonicalRoot, expected.path, scope);

            if (!inspected.supported) {
                if (inspected.code === "not_found") {
                    throw new WorkspaceAccessError(
                        "stale",
                        "That file is no longer changed. Refresh to see the current state.",
                    );
                }

                throw new WorkspaceAccessError(
                    inspected.code ?? "unsupported_operation",
                    inspected.reason,
                );
            }

            const actual = inspected.pin;

            if (actual.repoId !== expected.repoId) {
                throw new WorkspaceAccessError(
                    "stale",
                    "The remote repository changed after preflight. Refresh and confirm again.",
                );
            }

            if (actual.headRef !== expected.headRef || actual.headSha !== expected.headSha) {
                throw new WorkspaceAccessError(
                    "stale",
                    "The remote branch or commit changed after preflight. Refresh and confirm again.",
                );
            }

            if (
                actual.statusCode !== expected.statusCode ||
                actual.kind !== expected.kind ||
                actual.headBlob !== expected.headBlob ||
                actual.indexBlob !== expected.indexBlob ||
                actual.worktreeVersion !== expected.worktreeVersion ||
                actual.worktreeSha256 !== expected.worktreeSha256
            ) {
                throw new WorkspaceAccessError(
                    "stale",
                    "That file changed after you reviewed it. Refresh and confirm again.",
                );
            }

            this.#assertReady(gen);
            request.beforeDispatch?.();
            this.#assertReady(gen);

            let auditOk = false;
            let auditDetail: string | undefined;

            try {
                await this.#runGit(
                    inspected.repoRoot,
                    ["restore", "--source=HEAD", "--staged", "--worktree", "--", actual.path],
                    {
                        driverFlags: inspected.driverFlags,
                        maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                        scope,
                    },
                );

                auditOk = true;
            } catch (error) {
                auditDetail = error instanceof WorkspaceAccessError ? error.code : "failed";

                throw error;
            } finally {
                this.#onWriteAudit?.({
                    operation: "git-revert",
                    subject: `restore ${actual.path}`,
                    ok: auditOk,
                    ...(auditDetail === undefined ? {} : { detail: auditDetail }),
                });
            }

            return {
                path: actual.path,
                kind: actual.kind,
                deleted: false,
            };
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            if (error instanceof RemoteGitExitError) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "Could not revert that file cleanly. Refresh and inspect the repository state.",
                );
            }

            // Preserve HttpError or custom authority errors thrown by `beforeDispatch`.
            if (
                typeof error === "object" &&
                error !== null &&
                "status" in error &&
                typeof (error as { status: unknown }).status === "number"
            ) {
                throw error;
            }

            throw new WorkspaceAccessError("unavailable", "Remote file revert failed.");
        } finally {
            releaseWriteGate?.();
            scope.dispose();
        }
    }

    async #inspectBranchSwitchTarget(
        canonicalRoot: string,
        name: string,
        scope: DeadlineScope,
    ): Promise<
        | {
              readonly supported: true;
              readonly repoRoot: string;
              readonly driverFlags: readonly string[];
              readonly currentHead: WorkspaceGitHead | undefined;
              readonly targetSubject: string;
              readonly changedCount: number;
              readonly pin: WorkspaceGitSwitchBranchPin;
          }
        | {
              readonly supported: false;
              readonly code?: WorkspaceAccessErrorCode;
              readonly reason: string;
              readonly currentHead?: WorkspaceGitHead;
          }
    > {
        if (!isValidLocalBranchInput(name)) {
            throw new WorkspaceAccessError("invalid_path", "That cannot be a local branch name.");
        }

        const repo = await this.#resolveStrictMutableGitRepo(canonicalRoot, scope);

        if (!repo.ok) {
            if (repo.code === "not_repository") {
                throw new WorkspaceAccessError("not_repository", repo.reason);
            }

            return { supported: false, code: "unsupported_operation", reason: repo.reason };
        }

        if (repo.activeOp) {
            return {
                supported: false,
                code: "conflict",
                reason: "A Git merge, rebase, or other repository operation is in progress.",
                currentHead: repo.head,
            };
        }

        try {
            await this.#runGit(repo.repoRoot, ["check-ref-format", "--branch", name], {
                maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                scope,
            });
        } catch (error) {
            if (error instanceof RemoteGitExitError) {
                throw new WorkspaceAccessError(
                    "invalid_path",
                    "That cannot be a local branch name.",
                );
            }

            throw error;
        }

        const driverFlags = await this.#neutralizeDriverFlags(repo.repoRoot, scope);
        const fullRef = `refs/heads/${name}`;
        const [refRes, statusRes] = await Promise.all([
            this.#runGit(
                repo.repoRoot,
                [
                    "for-each-ref",
                    "--format=%(refname)%00%(objectname)%00%(subject)%00%(worktreepath)%00",
                    fullRef,
                ],
                {
                    maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                    scope,
                },
            ),
            this.#runGit(repo.repoRoot, ["status", "--porcelain=v1", "-z"], {
                driverFlags,
                maxStdoutBytes: this.#limits.maxGitStatusBytes,
                scope,
            }),
        ]);

        const values = refRes.stdout.split("\0");
        const matchedRef = (values[0] ?? "").replace(/^\n/, "");
        const targetCommit = (values[1] ?? "").trim();
        const targetSubject = (values[2] ?? "").replace(/[\r\n]+/g, " ").slice(0, 200);
        const worktreePath = (values[3] ?? "").trim();

        if (matchedRef !== fullRef || !/^[0-9a-f]{40,64}$/.test(targetCommit)) {
            return {
                supported: false,
                code: "not_found",
                reason: "That local branch does not exist in this repository.",
                currentHead: repo.head,
            };
        }

        if (repo.headRef === fullRef) {
            return {
                supported: false,
                code: "conflict",
                reason: "That branch is already checked out.",
                currentHead: repo.head,
            };
        }

        if (worktreePath !== "") {
            return {
                supported: false,
                code: "conflict",
                reason: "That branch is checked out in another worktree.",
                currentHead: repo.head,
            };
        }

        const parsedStatus = parseStatus(statusRes.stdout);

        if (parsedStatus.some((entry) => isConflictStatusCode(entry.code))) {
            return {
                supported: false,
                code: "conflict",
                reason: "Resolve uncommitted merge conflicts before switching branches.",
                currentHead: repo.head,
            };
        }

        const changedCount = parsedStatus.filter(({ path }) =>
            this.#isConfinedRepoPath(repo.repoRoot, canonicalRoot, "", path),
        ).length;

        return {
            supported: true,
            repoRoot: repo.repoRoot,
            driverFlags,
            currentHead: repo.head,
            targetSubject,
            changedCount,
            pin: {
                repoId: repo.repoId,
                headRef: repo.headRef,
                headSha: repo.headSha,
                branch: name,
                targetCommit,
            },
        };
    }

    async gitSwitchBranchPreflight(
        name: string,
        options?: WorkspaceGitOptions,
    ): Promise<WorkspaceGitSwitchBranchPreflight> {
        if (!this.#allowWrites.switchLocalBranch) {
            throw new WorkspaceAccessError(
                "unsupported_operation",
                "Remote branch switching is not enabled for this workspace.",
            );
        }

        const timeoutMs = clampBound(
            options?.timeoutMs,
            this.#limits.gitTimeoutMs,
            HARD_MAX_TIMEOUT_MS,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);

        try {
            const gen = this.#captureGeneration();
            const canonicalRoot = await this.#resolveCanonicalRoot(scope);
            const inspected = await this.#inspectBranchSwitchTarget(canonicalRoot, name, scope);

            this.#assertReady(gen);

            if (!inspected.supported) {
                return {
                    supported: false,
                    reason: inspected.reason,
                    name,
                    ...(inspected.currentHead === undefined
                        ? {}
                        : { currentHead: inspected.currentHead }),
                };
            }

            return {
                supported: true,
                name,
                ...(inspected.currentHead === undefined
                    ? {}
                    : { currentHead: inspected.currentHead }),
                targetCommit: inspected.pin.targetCommit,
                targetSubject: inspected.targetSubject,
                changedCount: inspected.changedCount,
                pin: inspected.pin,
            };
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            throw new WorkspaceAccessError("unavailable", "Remote branch preflight failed.");
        } finally {
            scope.dispose();
        }
    }

    async gitSwitchLocalBranch(
        request: WorkspaceGitSwitchBranchRequest,
        options?: WorkspaceGitOptions,
    ): Promise<WorkspaceGitSwitchBranchResult> {
        if (!this.#allowWrites.switchLocalBranch) {
            throw new WorkspaceAccessError(
                "unsupported_operation",
                "Remote branch switching is not enabled for this workspace.",
            );
        }

        const timeoutMs = clampBound(
            options?.timeoutMs,
            this.#limits.gitTimeoutMs,
            HARD_MAX_TIMEOUT_MS,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);
        let releaseWriteGate: (() => void) | undefined;

        try {
            const gen = this.#captureGeneration();

            this.#assertReady(gen);
            releaseWriteGate = this.#acquireWriteGate?.("git-switch-branch");
            const canonicalRoot = await this.#resolveCanonicalRoot(scope);
            const expected = request.pin;
            const inspected = await this.#inspectBranchSwitchTarget(
                canonicalRoot,
                expected.branch,
                scope,
            );

            if (!inspected.supported) {
                if (inspected.code === "not_found") {
                    throw new WorkspaceAccessError(
                        "stale",
                        "That local branch no longer exists. Refresh and try again.",
                    );
                }

                throw new WorkspaceAccessError(
                    inspected.code ?? "unsupported_operation",
                    inspected.reason,
                );
            }

            const actual = inspected.pin;

            if (actual.repoId !== expected.repoId) {
                throw new WorkspaceAccessError(
                    "stale",
                    "The remote repository changed after preflight. Refresh and confirm again.",
                );
            }

            if (actual.headRef !== expected.headRef || actual.headSha !== expected.headSha) {
                throw new WorkspaceAccessError(
                    "stale",
                    "The current branch or commit changed after preflight. Refresh and confirm again.",
                );
            }

            if (actual.targetCommit !== expected.targetCommit) {
                throw new WorkspaceAccessError(
                    "stale",
                    "The target branch moved to a different commit after preflight. Refresh and confirm again.",
                );
            }

            this.#assertReady(gen);
            request.beforeDispatch?.();
            this.#assertReady(gen);

            const previousBranch =
                inspected.currentHead !== undefined && "branch" in inspected.currentHead
                    ? inspected.currentHead.branch
                    : undefined;
            let auditOk = false;
            let auditDetail: string | undefined;

            try {
                await this.#runGit(
                    inspected.repoRoot,
                    ["switch", "--no-guess", "--no-recurse-submodules", actual.branch],
                    {
                        driverFlags: inspected.driverFlags,
                        maxStdoutBytes: DEFAULT_GIT_SMALL_BYTES,
                        scope,
                    },
                );
                auditOk = true;
            } catch (error) {
                if (error instanceof RemoteGitExitError) {
                    auditDetail = "conflict";

                    throw new WorkspaceAccessError(
                        "conflict",
                        classifyGitSwitchStderr(error.internalStderr),
                    );
                }

                auditDetail = error instanceof WorkspaceAccessError ? error.code : "failed";

                throw error;
            } finally {
                this.#onWriteAudit?.({
                    operation: "git-switch-branch",
                    subject: `switch ${actual.branch}`,
                    ok: auditOk,
                    ...(auditDetail === undefined ? {} : { detail: auditDetail }),
                });
            }

            return {
                branch: actual.branch,
                ...(previousBranch === undefined ? {} : { previousBranch }),
                head: { branch: actual.branch },
            };
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            if (error instanceof RemoteGitExitError) {
                throw new WorkspaceAccessError(
                    "conflict",
                    classifyGitSwitchStderr(error.internalStderr),
                );
            }

            // Preserve HttpError or custom authority errors thrown by `beforeDispatch`.
            if (
                typeof error === "object" &&
                error !== null &&
                "status" in error &&
                typeof (error as { status: unknown }).status === "number"
            ) {
                throw error;
            }

            throw new WorkspaceAccessError("unavailable", "Remote branch switch failed.");
        } finally {
            releaseWriteGate?.();
            scope.dispose();
        }
    }

    async #runFixedPosixArgv(
        cwd: string,
        argv: readonly string[],
        options: {
            readonly maxStdoutBytes: number;
            readonly maxStderrBytes: number;
            readonly scope: DeadlineScope;
        },
    ): Promise<
        | {
              readonly ok: true;
              readonly exitCode: number;
              readonly stdout: string;
              readonly stderr: string;
          }
        | {
              readonly ok: false;
              readonly reason: "aborted" | "timeout" | "limit_exceeded" | "exec_error";
          }
    > {
        const { maxStdoutBytes, maxStderrBytes, scope } = options;

        if (scope.signal.aborted) {
            return { ok: false, reason: scope.isTimedOut() ? "timeout" : "aborted" };
        }

        const remainingMs = scope.remainingMs();

        if (remainingMs <= 0) {
            return { ok: false, reason: "timeout" };
        }

        const execController = new AbortController();
        const onScopeAbort = () => execController.abort();

        scope.signal.addEventListener("abort", onScopeAbort, { once: true });

        const execCtx = withAbortSignal(execController.signal, BACKGROUND_CONTEXT);
        const stdoutChunks: string[] = [];
        const stderrChunks: string[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let outputExceeded = false;

        try {
            let result: Awaited<ReturnType<ExecutionEnv["exec"]>>;

            try {
                result = await awaitWithContext(
                    this.#env.exec(
                        argv,
                        {
                            cwd,
                            env: { LC_ALL: "C" },
                            inheritEnv: true,
                            timeout: Math.max(0.1, remainingMs / 1000),
                            onOutput: (text, _ctx, info) => {
                                if (text === "") {
                                    return;
                                }

                                const chunkBytes = Buffer.byteLength(text, "utf8");

                                if (info.stream === "stderr") {
                                    if (stderrBytes + chunkBytes > maxStderrBytes) {
                                        outputExceeded = true;
                                        execController.abort();

                                        throw new OutputLimitSentinel();
                                    }

                                    stderrChunks.push(text);
                                    stderrBytes += chunkBytes;

                                    return;
                                }

                                if (stdoutBytes + chunkBytes > maxStdoutBytes) {
                                    outputExceeded = true;
                                    execController.abort();

                                    throw new OutputLimitSentinel();
                                }

                                stdoutChunks.push(text);
                                stdoutBytes += chunkBytes;
                            },
                        },
                        execCtx,
                    ),
                    execCtx,
                );
            } catch {
                if (outputExceeded) {
                    return { ok: false, reason: "limit_exceeded" };
                }

                if (scope.signal.aborted) {
                    return { ok: false, reason: scope.isTimedOut() ? "timeout" : "aborted" };
                }

                return { ok: false, reason: "exec_error" };
            }

            if (outputExceeded) {
                return { ok: false, reason: "limit_exceeded" };
            }

            if (!result.ok) {
                if (result.error.code === "timeout" || scope.isTimedOut()) {
                    return { ok: false, reason: "timeout" };
                }

                if (result.error.code === "aborted" || scope.signal.aborted) {
                    return { ok: false, reason: "aborted" };
                }

                return { ok: false, reason: "exec_error" };
            }

            return {
                ok: true,
                exitCode: result.value.exitCode,
                stdout: stdoutChunks.join(""),
                stderr: stderrChunks.join(""),
            };
        } finally {
            scope.signal.removeEventListener("abort", onScopeAbort);
        }
    }

    async #readRemoteUid(cwd: string, scope: DeadlineScope): Promise<number> {
        const argv = posixUidArgv(this.#platform);

        if (argv === undefined) {
            throw new WorkspaceAccessError(
                "unsupported_platform",
                "Remote file upload is only supported on POSIX remotes.",
            );
        }

        const res = await this.#runFixedPosixArgv(cwd, argv, {
            maxStdoutBytes: MAX_ID_STDOUT_BYTES,
            maxStderrBytes: MAX_UPLOAD_HELPER_OUTPUT_BYTES,
            scope,
        });

        if (!res.ok) {
            if (res.reason === "timeout") {
                throw new WorkspaceAccessError("timeout", "Remote upload timed out.");
            }

            if (res.reason === "aborted") {
                throw new WorkspaceAccessError("aborted", "Remote upload was cancelled.");
            }

            throw new WorkspaceAccessError(
                "unsupported_operation",
                "Could not verify remote account identity.",
            );
        }

        if (res.exitCode !== 0 || res.stderr.trim() !== "") {
            throw new WorkspaceAccessError(
                "unsupported_operation",
                "Could not verify remote account identity.",
            );
        }

        const trimmed = res.stdout.trim();

        if (!/^[0-9]{1,12}$/.test(trimmed)) {
            throw new WorkspaceAccessError(
                "unsupported_operation",
                "Could not verify remote account identity.",
            );
        }

        const uid = Number.parseInt(trimmed, 10);

        if (!Number.isSafeInteger(uid) || uid < 0) {
            throw new WorkspaceAccessError(
                "unsupported_operation",
                "Could not verify remote account identity.",
            );
        }

        return uid;
    }

    async #statPhysicalEntries(
        cwd: string,
        paths: readonly string[],
        scope: DeadlineScope,
    ): Promise<PhysicalEntryStat[] | undefined> {
        const argv = physicalEntryStatArgv(this.#platform, paths);

        if (argv === undefined) {
            return undefined;
        }

        const res = await this.#runFixedPosixArgv(cwd, argv, {
            maxStdoutBytes: MAX_UPLOAD_STAT_STDOUT_BYTES,
            maxStderrBytes: MAX_UPLOAD_HELPER_OUTPUT_BYTES,
            scope,
        });

        if (!res.ok) {
            if (res.reason === "timeout") {
                throw new WorkspaceAccessError("timeout", "Remote upload timed out.");
            }

            if (res.reason === "aborted") {
                throw new WorkspaceAccessError("aborted", "Remote upload was cancelled.");
            }

            return undefined;
        }

        if (res.exitCode !== 0 || res.stderr.trim() !== "") {
            return undefined;
        }

        return parsePhysicalEntryStatOutput(res.stdout, paths.length);
    }

    async #ensurePrivateUploadDir(
        canonicalRoot: string,
        parent: { readonly path: string; readonly dev: string; readonly ino: string },
        dirName: string,
        remoteUid: number,
        scope: DeadlineScope,
    ): Promise<{
        readonly path: string;
        readonly dev: string;
        readonly ino: string;
        readonly created: boolean;
    }> {
        const dirPath = posix.join(parent.path, dirName);

        if (!isInsidePosixRoot(canonicalRoot, dirPath)) {
            throw new WorkspaceAccessError(
                "invalid_path",
                "Upload directory escapes the session workspace.",
            );
        }

        const mkdirArgv = posixMkdirPrivateArgv(this.#platform, dirPath);

        if (mkdirArgv === undefined) {
            throw new WorkspaceAccessError(
                "unsupported_platform",
                "Remote file upload is only supported on POSIX remotes.",
            );
        }

        const info = await awaitWithContext(this.#env.fileInfo(dirPath, scope.ctx), scope.ctx);

        throwIfStopped(scope);

        let created = false;

        if (!info.ok) {
            if (info.error.code !== "not_found") {
                throw mapFileError(info.error, scope.isTimedOut());
            }

            const made = await this.#runFixedPosixArgv(canonicalRoot, mkdirArgv, {
                maxStdoutBytes: MAX_UPLOAD_HELPER_OUTPUT_BYTES,
                maxStderrBytes: MAX_UPLOAD_HELPER_OUTPUT_BYTES,
                scope,
            });

            if (!made.ok) {
                if (made.reason === "timeout") {
                    throw new WorkspaceAccessError("timeout", "Remote upload timed out.");
                }

                if (made.reason === "aborted") {
                    throw new WorkspaceAccessError("aborted", "Remote upload was cancelled.");
                }

                throw new WorkspaceAccessError(
                    "unavailable",
                    "Could not create private remote upload folder.",
                );
            }

            // If another process raced to create it, fall through and strictly verify identity/mode.
            created = made.exitCode === 0;
        } else if (info.value.kind !== "directory") {
            throw new WorkspaceAccessError(
                "conflict",
                "Private remote upload folder path is occupied by a non-directory entry.",
            );
        }

        const stats = await this.#statPhysicalEntries(canonicalRoot, [parent.path, dirPath], scope);

        if (stats === undefined) {
            throw new WorkspaceAccessError(
                "conflict",
                "Could not verify private remote upload folder identity.",
            );
        }

        const [parentStat, dirStat] = stats as [PhysicalEntryStat, PhysicalEntryStat];

        if (!parentStat.isDir || parentStat.dev !== parent.dev || parentStat.ino !== parent.ino) {
            throw new WorkspaceAccessError(
                "conflict",
                "Remote parent directory changed during private upload folder verification.",
            );
        }

        if (
            !dirStat.isDir ||
            dirStat.uid !== remoteUid ||
            dirStat.perm !== 0o0700 ||
            (dirStat.dev === parentStat.dev && dirStat.ino === parentStat.ino)
        ) {
            throw new WorkspaceAccessError(
                "conflict",
                "Remote upload folder does not have verified private 0700 ownership and permissions.",
            );
        }

        const canonicalDir = await awaitWithContext(
            this.#env.canonicalPath(dirPath, scope.ctx),
            scope.ctx,
        );

        throwIfStopped(scope);

        if (!canonicalDir.ok || canonicalDir.value !== dirPath) {
            throw new WorkspaceAccessError(
                "conflict",
                "Remote upload folder resolved through an unexpected link.",
            );
        }

        if (created) {
            const flushed = await awaitWithContext(
                this.#env.flushDir(parent.path, scope.ctx),
                scope.ctx,
            );

            throwIfStopped(scope);

            if (!flushed.ok) {
                if (flushed.error.code === "not_supported") {
                    throw new WorkspaceAccessError(
                        "unsupported_operation",
                        "Remote file upload requires a newer remote helper daemon.",
                    );
                }

                throw new WorkspaceAccessError(
                    "unavailable",
                    "Could not flush remote upload folder.",
                );
            }
        }

        return { path: dirPath, dev: dirStat.dev, ino: dirStat.ino, created };
    }

    async #verifyRemoteFileDigest(
        filePath: string,
        expectedSize: number,
        expectedSha256: string,
        scope: DeadlineScope,
    ): Promise<void> {
        const opened = await awaitWithContext(
            this.#env.openBinaryReader(filePath, { noFollow: true }, scope.ctx),
            scope.ctx,
        );

        throwIfStopped(scope);

        if (!opened.ok) {
            throw mapFileError(opened.error, scope.isTimedOut());
        }

        const reader = opened.value;

        try {
            const info = await awaitWithContext(reader.info(scope.ctx), scope.ctx);

            throwIfStopped(scope);

            if (!info.ok || info.value.kind !== "file" || info.value.size !== expectedSize) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "Staged remote upload size did not match received bytes.",
                );
            }

            const hash = createHash("sha256");
            let offset = 0;

            while (offset < expectedSize) {
                throwIfStopped(scope);
                const chunkLen = Math.min(UPLOAD_HASH_CHUNK_BYTES, expectedSize - offset);
                const read = await awaitWithContext(
                    reader.read(offset, chunkLen, scope.ctx),
                    scope.ctx,
                );

                throwIfStopped(scope);

                if (!read.ok) {
                    throw mapFileError(read.error, scope.isTimedOut());
                }

                if (read.value.byteLength === 0) {
                    break;
                }

                hash.update(read.value);
                offset += read.value.byteLength;
            }

            // Confirm EOF (no trailing bytes appended concurrently).
            const trailing = await awaitWithContext(reader.read(offset, 1, scope.ctx), scope.ctx);

            throwIfStopped(scope);

            if (
                !trailing.ok ||
                trailing.value.byteLength !== 0 ||
                offset !== expectedSize ||
                hash.digest("hex") !== expectedSha256
            ) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "Staged remote upload digest verification failed.",
                );
            }
        } finally {
            await reader.close(BACKGROUND_CONTEXT).catch(() => {});
        }
    }

    async #cleanupOwnedStaging(
        canonicalRoot: string,
        remoteUid: number,
        ownedStageDir: { readonly path: string; readonly dev: string; readonly ino: string },
        stageFilePath: string,
        ownedStageFile:
            { readonly path: string; readonly dev: string; readonly ino: string } | undefined,
        stageWriteStarted: boolean,
    ): Promise<void> {
        const cleanupScope = createDeadlineScope(UPLOAD_CLEANUP_TIMEOUT_MS);

        try {
            if (ownedStageFile !== undefined || stageWriteStarted) {
                const stats = await this.#statPhysicalEntries(
                    canonicalRoot,
                    [ownedStageDir.path, stageFilePath],
                    cleanupScope,
                ).catch(() => undefined);

                if (stats !== undefined) {
                    const [dirStat, fileStat] = stats as [PhysicalEntryStat, PhysicalEntryStat];
                    const dirMatches =
                        dirStat.isDir &&
                        dirStat.uid === remoteUid &&
                        dirStat.perm === 0o0700 &&
                        dirStat.dev === ownedStageDir.dev &&
                        dirStat.ino === ownedStageDir.ino;
                    const fileMatches =
                        fileStat.isFile &&
                        fileStat.uid === remoteUid &&
                        (ownedStageFile !== undefined
                            ? fileStat.dev === ownedStageFile.dev &&
                              fileStat.ino === ownedStageFile.ino
                            : fileStat.dev === ownedStageDir.dev && fileStat.nlink === 1);

                    if (dirMatches && fileMatches) {
                        await awaitWithContext(
                            this.#env.remove(
                                stageFilePath,
                                { recursive: false, force: false },
                                cleanupScope.ctx,
                            ),
                            cleanupScope.ctx,
                        ).catch(() => {});
                    }
                }
            }

            const dirOnly = await this.#statPhysicalEntries(
                canonicalRoot,
                [ownedStageDir.path],
                cleanupScope,
            ).catch(() => undefined);

            if (dirOnly !== undefined) {
                const [dirStat] = dirOnly as [PhysicalEntryStat];

                if (
                    dirStat.isDir &&
                    dirStat.uid === remoteUid &&
                    dirStat.perm === 0o0700 &&
                    dirStat.dev === ownedStageDir.dev &&
                    dirStat.ino === ownedStageDir.ino
                ) {
                    const rmdirArgv = posixRmdirArgv(this.#platform, ownedStageDir.path);

                    if (rmdirArgv !== undefined) {
                        await this.#runFixedPosixArgv(canonicalRoot, rmdirArgv, {
                            maxStdoutBytes: MAX_UPLOAD_HELPER_OUTPUT_BYTES,
                            maxStderrBytes: MAX_UPLOAD_HELPER_OUTPUT_BYTES,
                            scope: cleanupScope,
                        }).catch(() => {});
                    }
                }
            }
        } catch {
            // Cleanup is best-effort and strictly bounded to verified owned temporary entries.
        } finally {
            cleanupScope.dispose();
        }
    }

    /**
     * Explicit owner-only file upload into the session's fixed private folder beneath canonical
     * remote cwd (`<canonicalRoot>/.pi-pocket-uploads/session-<id>/<serverGeneratedName>`).
     *
     * Guarantees and true POSIX limits:
     * - Enforces bounded size, chunk count, and wall-clock deadline while computing SHA-256.
     * - Withholds on non-POSIX/unknown platforms and on older `pi-env` daemons lacking `fsyncdir`.
     * - Creates/verifies `0700` private directories owned by the remote account UID, writes inside
     *   an exclusively created `0700` staging directory, enforces `0600`, flushes and verifies
     *   exact byte length + SHA-256 through `openBinaryReader(..., { noFollow: true })`, then
     *   publishes atomically with no-clobber POSIX hard-link (`ln -P -T --` / `/bin/link`).
     * - Cleans up only verified `(st_dev, st_ino)` staging data via single-entry `remove` and
     *   empty-dir `rmdir` (never `rm -rf`, never removes unrelated content).
     * - True POSIX path/account limits: without descriptor-anchored `openat2`/`linkat` across
     *   `ExecutionEnv` calls, concurrent processes under the SAME remote OS account (or root)
     *   could still rename ancestor components or read `0700`/`0600` files owned by that account.
     */
    async uploadSessionFile(
        request: WorkspaceRemoteUploadRequest,
        options?: WorkspaceRemoteUploadOptions,
    ): Promise<WorkspaceRemoteUploadResult> {
        if (!this.#allowWrites.uploadFile) {
            throw new WorkspaceAccessError(
                "unsupported_operation",
                "Remote file upload is not enabled for this workspace.",
            );
        }

        const normalizedPlatform = this.#platform?.trim().toLowerCase();

        if (
            normalizedPlatform === undefined ||
            !SUPPORTED_POSIX_PLATFORMS.has(normalizedPlatform) ||
            looksLikeWindowsPath(this.#rootPath)
        ) {
            throw new WorkspaceAccessError(
                "unsupported_platform",
                "Remote file upload is only supported on POSIX remotes.",
            );
        }

        const folder = remoteUploadSessionFolder(request.sessionId);
        const maxBytes = clampBound(
            request.maxBytes,
            REMOTE_UPLOAD_MAX_BYTES,
            REMOTE_UPLOAD_MAX_BYTES,
        );
        const maxChunks = clampBound(
            request.maxChunks,
            REMOTE_UPLOAD_MAX_CHUNKS,
            REMOTE_UPLOAD_MAX_CHUNKS,
        );
        const timeoutMs = clampBound(
            options?.timeoutMs,
            REMOTE_UPLOAD_TIMEOUT_MS,
            REMOTE_UPLOAD_TIMEOUT_MS,
        );
        const scope = createDeadlineScope(timeoutMs, options?.signal);

        let canonicalRoot: string | undefined;
        let remoteUid: number | undefined;
        let ownedStageDir:
            { readonly path: string; readonly dev: string; readonly ino: string } | undefined;
        let stageFilePath: string | undefined;
        let ownedStageFile:
            { readonly path: string; readonly dev: string; readonly ino: string } | undefined;
        let stageWriteStarted = false;
        let releaseWriteGate: (() => void) | undefined;

        try {
            const gen = this.#captureGeneration();

            request.beforePublish?.();
            this.#assertReady(gen);
            releaseWriteGate = this.#acquireWriteGate?.("upload-file");

            // Step 1: Read and bound the entire incoming byte stream + compute SHA-256 before any
            // remote I/O, enforcing deadline and cancellation while awaiting every chunk.
            const {
                payload: payloadBytes,
                totalBytes,
                sha256: expectedSha256,
            } = await readBoundedUploadBytes(request.bytes, maxBytes, maxChunks, scope);

            throwIfStopped(scope);
            request.beforePublish?.();
            this.#assertReady(gen);

            const originalLabel = sanitizeUploadLabel(request.originalName);

            // Step 2: Verify canonical root, daemon `fsyncdir` capability, remote account UID, and root stat.
            canonicalRoot = await this.#resolveCanonicalRoot(scope);

            const rootFlush = await awaitWithContext(
                this.#env.flushDir(canonicalRoot, scope.ctx),
                scope.ctx,
            );

            throwIfStopped(scope);

            if (!rootFlush.ok) {
                if (rootFlush.error.code === "not_supported") {
                    throw new WorkspaceAccessError(
                        "unsupported_operation",
                        "Remote file upload requires a newer remote helper daemon.",
                    );
                }

                throw mapFileError(rootFlush.error, scope.isTimedOut());
            }

            remoteUid = await this.#readRemoteUid(canonicalRoot, scope);

            const rootStats = await this.#statPhysicalEntries(
                canonicalRoot,
                [canonicalRoot],
                scope,
            );

            if (rootStats === undefined || !rootStats[0]!.isDir) {
                throw new WorkspaceAccessError(
                    "not_directory",
                    "Remote workspace root is not a verified directory.",
                );
            }

            const rootStat = rootStats[0]!;

            // Step 3: Verify or exclusively create private `0700` `.pi-pocket-uploads` and `session-<id>`.
            const baseDir = await this.#ensurePrivateUploadDir(
                canonicalRoot,
                { path: canonicalRoot, dev: rootStat.dev, ino: rootStat.ino },
                REMOTE_UPLOAD_BASE_DIR,
                remoteUid,
                scope,
            );
            const sessionDirName = `session-${request.sessionId}`;
            const sessionDir = await this.#ensurePrivateUploadDir(
                canonicalRoot,
                { path: baseDir.path, dev: baseDir.dev, ino: baseDir.ino },
                sessionDirName,
                remoteUid,
                scope,
            );

            if (sessionDir.dev !== baseDir.dev || sessionDir.ino === baseDir.ino) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "Private remote session upload folder failed filesystem identity checks.",
                );
            }

            // Step 4: Create fresh exclusive `0700` staging dir inside the session upload folder.
            const stageToken = randomBytes(12).toString("hex");
            const stageDirPath = posix.join(sessionDir.path, `.staging-${stageToken}`);
            const stageMkdirArgv = posixMkdirPrivateArgv(this.#platform, stageDirPath);

            if (stageMkdirArgv === undefined) {
                throw new WorkspaceAccessError(
                    "unsupported_platform",
                    "Remote file upload is only supported on POSIX remotes.",
                );
            }

            const stageMade = await this.#runFixedPosixArgv(canonicalRoot, stageMkdirArgv, {
                maxStdoutBytes: MAX_UPLOAD_HELPER_OUTPUT_BYTES,
                maxStderrBytes: MAX_UPLOAD_HELPER_OUTPUT_BYTES,
                scope,
            });

            if (!stageMade.ok) {
                if (stageMade.reason === "timeout") {
                    throw new WorkspaceAccessError("timeout", "Remote upload timed out.");
                }

                if (stageMade.reason === "aborted") {
                    throw new WorkspaceAccessError("aborted", "Remote upload was cancelled.");
                }

                throw new WorkspaceAccessError(
                    "unavailable",
                    "Could not create private remote staging directory.",
                );
            }

            if (stageMade.exitCode !== 0) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "Could not create an exclusive remote staging directory.",
                );
            }

            const stageDirStats = await this.#statPhysicalEntries(
                canonicalRoot,
                [sessionDir.path, stageDirPath],
                scope,
            );

            if (stageDirStats === undefined) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "Could not verify private remote staging directory identity.",
                );
            }

            const [sessionCheck1, stageDirStat] = stageDirStats as [
                PhysicalEntryStat,
                PhysicalEntryStat,
            ];

            if (
                !sessionCheck1.isDir ||
                sessionCheck1.dev !== sessionDir.dev ||
                sessionCheck1.ino !== sessionDir.ino ||
                sessionCheck1.uid !== remoteUid ||
                sessionCheck1.perm !== 0o0700 ||
                !stageDirStat.isDir ||
                stageDirStat.dev !== sessionDir.dev ||
                stageDirStat.ino === sessionDir.ino ||
                stageDirStat.uid !== remoteUid ||
                stageDirStat.perm !== 0o0700
            ) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "Private remote staging directory failed ownership or permission checks.",
                );
            }

            const canonicalStageDir = await awaitWithContext(
                this.#env.canonicalPath(stageDirPath, scope.ctx),
                scope.ctx,
            );

            throwIfStopped(scope);

            if (!canonicalStageDir.ok || canonicalStageDir.value !== stageDirPath) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "Private remote staging directory resolved through an unexpected link.",
                );
            }

            ownedStageDir = {
                path: stageDirPath,
                dev: stageDirStat.dev,
                ino: stageDirStat.ino,
            };

            // Step 5: Write payload into staging dir, enforce `0600`, flush, stat, and verify SHA-256.
            stageFilePath = posix.join(stageDirPath, "payload");
            stageWriteStarted = true;

            const writeRes = await awaitWithContext(
                this.#env.writeFile(stageFilePath, payloadBytes, scope.ctx),
                scope.ctx,
            );

            throwIfStopped(scope);

            if (!writeRes.ok) {
                throw mapFileError(writeRes.error, scope.isTimedOut());
            }

            const chmodArgv = posixChmodPrivateFileArgv(this.#platform, stageFilePath);

            if (chmodArgv === undefined) {
                throw new WorkspaceAccessError(
                    "unsupported_platform",
                    "Remote file upload is only supported on POSIX remotes.",
                );
            }

            const chmodRes = await this.#runFixedPosixArgv(canonicalRoot, chmodArgv, {
                maxStdoutBytes: MAX_UPLOAD_HELPER_OUTPUT_BYTES,
                maxStderrBytes: MAX_UPLOAD_HELPER_OUTPUT_BYTES,
                scope,
            });

            if (!chmodRes.ok) {
                if (chmodRes.reason === "timeout") {
                    throw new WorkspaceAccessError("timeout", "Remote upload timed out.");
                }

                if (chmodRes.reason === "aborted") {
                    throw new WorkspaceAccessError("aborted", "Remote upload was cancelled.");
                }

                throw new WorkspaceAccessError(
                    "unavailable",
                    "Could not apply restrictive permissions to the staged remote file.",
                );
            }

            if (chmodRes.exitCode !== 0) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "Could not apply restrictive 0600 permissions to the staged remote file.",
                );
            }

            const flushStage = await awaitWithContext(
                this.#env.flushFile(stageFilePath, scope.ctx),
                scope.ctx,
            );

            throwIfStopped(scope);

            if (!flushStage.ok) {
                throw mapFileError(flushStage.error, scope.isTimedOut());
            }

            const stageStats = await this.#statPhysicalEntries(
                canonicalRoot,
                [sessionDir.path, stageDirPath, stageFilePath],
                scope,
            );

            if (stageStats === undefined) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "Could not verify staged remote file identity.",
                );
            }

            const [sessionCheck2, stageDirCheck2, stageFileStat] = stageStats as [
                PhysicalEntryStat,
                PhysicalEntryStat,
                PhysicalEntryStat,
            ];

            if (
                !sessionCheck2.isDir ||
                sessionCheck2.dev !== sessionDir.dev ||
                sessionCheck2.ino !== sessionDir.ino ||
                sessionCheck2.uid !== remoteUid ||
                sessionCheck2.perm !== 0o0700 ||
                !stageDirCheck2.isDir ||
                stageDirCheck2.dev !== ownedStageDir.dev ||
                stageDirCheck2.ino !== ownedStageDir.ino ||
                stageDirCheck2.uid !== remoteUid ||
                stageDirCheck2.perm !== 0o0700 ||
                !stageFileStat.isFile ||
                stageFileStat.uid !== remoteUid ||
                stageFileStat.perm !== 0o0600 ||
                stageFileStat.size !== totalBytes ||
                stageFileStat.nlink !== 1 ||
                stageFileStat.dev !== sessionDir.dev
            ) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "Staged remote file failed ownership, permission, or size verification.",
                );
            }

            ownedStageFile = {
                path: stageFilePath,
                dev: stageFileStat.dev,
                ino: stageFileStat.ino,
            };

            await this.#verifyRemoteFileDigest(stageFilePath, totalBytes, expectedSha256, scope);

            // Step 6: Generate server-controlled destination filename and recheck authority/session before publish.
            const fileName =
                this.#uploadNameGenerator !== undefined
                    ? this.#uploadNameGenerator(request.originalName)
                    : generateRemoteUploadFilename(request.originalName);

            if (
                !SAFE_SERVER_UPLOAD_FILENAME.test(fileName) ||
                fileName.includes("..") ||
                fileName.includes("/") ||
                fileName.includes("\\")
            ) {
                throw new WorkspaceAccessError(
                    "invalid_path",
                    "Generated remote upload filename was invalid.",
                );
            }

            const destPath = posix.join(sessionDir.path, fileName);
            const relativePath = `${folder}/${fileName}`;

            if (!isInsidePosixRoot(canonicalRoot, destPath) || isPortableSecretPath(destPath)) {
                throw new WorkspaceAccessError(
                    "invalid_path",
                    "Generated remote upload target was outside the session upload folder.",
                );
            }

            const canonicalSessionBeforePublish = await awaitWithContext(
                this.#env.canonicalPath(sessionDir.path, scope.ctx),
                scope.ctx,
            );

            throwIfStopped(scope);

            if (
                !canonicalSessionBeforePublish.ok ||
                canonicalSessionBeforePublish.value !== sessionDir.path
            ) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "Private remote session upload folder changed before publication.",
                );
            }

            const existingDest = await awaitWithContext(
                this.#env.fileInfo(destPath, scope.ctx),
                scope.ctx,
            );

            throwIfStopped(scope);

            if (existingDest.ok) {
                throw new WorkspaceAccessError(
                    "conflict",
                    "A file already exists at that upload target.",
                );
            }

            if (existingDest.error.code !== "not_found") {
                throw mapFileError(existingDest.error, scope.isTimedOut());
            }

            request.beforePublish?.();
            this.#assertReady(gen);

            // Step 7: Atomic no-clobber hard-link publication.
            const linkArgv = noClobberLinkArgv(this.#platform, stageFilePath, destPath);

            if (linkArgv === undefined) {
                throw new WorkspaceAccessError(
                    "unsupported_platform",
                    "Remote file upload is only supported on POSIX remotes.",
                );
            }

            const linkRes = await this.#runFixedPosixArgv(canonicalRoot, linkArgv, {
                maxStdoutBytes: MAX_UPLOAD_HELPER_OUTPUT_BYTES,
                maxStderrBytes: MAX_UPLOAD_HELPER_OUTPUT_BYTES,
                scope,
            });

            if (!linkRes.ok) {
                this.#onWriteAudit?.({
                    operation: "upload-file",
                    subject: relativePath,
                    ok: false,
                    detail: `bytes=${totalBytes} outcome=unknown_outcome`,
                });

                throw new WorkspaceAccessError(
                    "unknown_outcome",
                    "Connection dropped while publishing the file. Outcome is unknown: do not retry automatically; refresh Files to check the session upload folder first.",
                );
            }

            if (linkRes.exitCode !== 0) {
                const lowerErr = linkRes.stderr.toLowerCase();
                const existsAfter = await awaitWithContext(
                    this.#env.fileInfo(destPath, scope.ctx),
                    scope.ctx,
                ).catch(() => undefined);

                if (existsAfter?.ok) {
                    this.#onWriteAudit?.({
                        operation: "upload-file",
                        subject: relativePath,
                        ok: false,
                        detail: `bytes=${totalBytes} outcome=conflict`,
                    });

                    throw new WorkspaceAccessError(
                        "conflict",
                        "A file already exists at that upload target.",
                    );
                }

                if (
                    lowerErr.includes("not supported") ||
                    lowerErr.includes("operation not permitted") ||
                    lowerErr.includes("cross-device") ||
                    lowerErr.includes("function not implemented")
                ) {
                    this.#onWriteAudit?.({
                        operation: "upload-file",
                        subject: relativePath,
                        ok: false,
                        detail: `bytes=${totalBytes} outcome=unsupported_operation`,
                    });

                    throw new WorkspaceAccessError(
                        "unsupported_operation",
                        "This remote filesystem does not support atomic no-clobber file publication.",
                    );
                }

                this.#onWriteAudit?.({
                    operation: "upload-file",
                    subject: relativePath,
                    ok: false,
                    detail: `bytes=${totalBytes} outcome=refused`,
                });

                throw new WorkspaceAccessError(
                    "conflict",
                    "Could not publish the uploaded file without overwriting an existing entry.",
                );
            }

            // Step 8: Post-link identity verification and directory flush (uncertain failures => unknown_outcome).
            try {
                const publishedStats = await this.#statPhysicalEntries(
                    canonicalRoot,
                    [sessionDir.path, stageDirPath, stageFilePath, destPath],
                    scope,
                );

                if (publishedStats === undefined) {
                    throw new WorkspaceAccessError(
                        "unknown_outcome",
                        "Could not verify published remote file after link. Refresh Files to check the session upload folder first.",
                    );
                }

                const [sessionAfter, , , destStat] = publishedStats as [
                    PhysicalEntryStat,
                    PhysicalEntryStat,
                    PhysicalEntryStat,
                    PhysicalEntryStat,
                ];

                if (
                    !sessionAfter.isDir ||
                    sessionAfter.dev !== sessionDir.dev ||
                    sessionAfter.ino !== sessionDir.ino ||
                    sessionAfter.uid !== remoteUid ||
                    sessionAfter.perm !== 0o0700 ||
                    !destStat.isFile ||
                    destStat.uid !== remoteUid ||
                    destStat.perm !== 0o0600 ||
                    destStat.dev !== ownedStageFile.dev ||
                    destStat.ino !== ownedStageFile.ino ||
                    destStat.size !== totalBytes ||
                    destStat.nlink !== 2
                ) {
                    throw new WorkspaceAccessError(
                        "unknown_outcome",
                        "Published remote file identity could not be confirmed. Refresh Files to check the session upload folder first.",
                    );
                }

                const flushSession = await awaitWithContext(
                    this.#env.flushDir(sessionDir.path, scope.ctx),
                    scope.ctx,
                );

                throwIfStopped(scope);

                if (!flushSession.ok) {
                    throw new WorkspaceAccessError(
                        "unknown_outcome",
                        "Connection dropped while finishing upload durability. Refresh Files to check the session upload folder first.",
                    );
                }
            } catch (error) {
                this.#onWriteAudit?.({
                    operation: "upload-file",
                    subject: relativePath,
                    ok: false,
                    detail: `bytes=${totalBytes} outcome=unknown_outcome`,
                });

                if (error instanceof WorkspaceAccessError && error.code === "unknown_outcome") {
                    throw error;
                }

                throw new WorkspaceAccessError(
                    "unknown_outcome",
                    "Connection dropped while verifying the published file. Outcome is unknown: do not retry automatically; refresh Files to check the session upload folder first.",
                );
            }

            this.#onWriteAudit?.({
                operation: "upload-file",
                subject: relativePath,
                ok: true,
                detail: `bytes=${totalBytes} outcome=published`,
            });

            // Recheck live availability/generation before delivering published metadata.
            this.#assertReady(gen);

            return {
                relativePath,
                folder,
                fileName,
                originalLabel,
                size: totalBytes,
                sha256: expectedSha256,
            };
        } catch (error) {
            if (error instanceof WorkspaceAccessError) {
                throw error;
            }

            if (
                typeof error === "object" &&
                error !== null &&
                "status" in error &&
                typeof (error as { status: unknown }).status === "number"
            ) {
                throw error;
            }

            throwIfStopped(scope);

            throw new WorkspaceAccessError("unavailable", "Remote file upload failed.");
        } finally {
            scope.dispose();

            try {
                if (
                    canonicalRoot !== undefined &&
                    remoteUid !== undefined &&
                    ownedStageDir !== undefined &&
                    stageFilePath !== undefined
                ) {
                    await this.#cleanupOwnedStaging(
                        canonicalRoot,
                        remoteUid,
                        ownedStageDir,
                        stageFilePath,
                        ownedStageFile,
                        stageWriteStarted,
                    );
                }
            } finally {
                releaseWriteGate?.();
            }
        }
    }
}
