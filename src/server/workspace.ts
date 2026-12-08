/**
 * A conversation's folder on this machine, as people reach it through the app: which files a person may load or read,
 * the file viewer, the files for `@` mentions, Changes, its git branch, uploads, and new folders from the folder picker. The
 * operations people call directly check who may do them; `conversationPath` and `uploadDirectory` leave seeing the
 * conversation to their callers.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, statSync } from "node:fs";
import { isAbsolute, posix, resolve } from "node:path";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import {
    type Branches,
    branchesIn,
    gitDirOf,
    type Head,
    headOf,
    isRemoteBranch,
    localName,
    switchBranch,
    validBranchName,
} from "./branches.ts";
import {
    type ChangedFile,
    type Changes,
    changesIn,
    diffOf,
    editFacts,
    revertFile,
} from "./changes.ts";
import type { User } from "./config.ts";
import { describe, HttpError } from "./errors.ts";
import type { ReadableFile, UploadContent } from "./upload-content.ts";
import { uploadDirectory } from "./upload-references.ts";
import { filePolicy } from "./file-policy.ts";
import { FileLists, type FileList, type FileListing, type FileView, viewFile } from "./files.ts";
import { displayPath, expandHome, workspaceBoundary, workspaceScheme } from "./paths.ts";
import type { ClientEntry } from "./projection.ts";
import {
    isInsidePosixRoot,
    isPortableSecretPath,
    REMOTE_UPLOAD_MAX_BYTES,
    REMOTE_UPLOAD_MAX_CHUNKS,
    type WorkspaceAccess,
    WorkspaceAccessError,
    type WorkspaceGitRevertPin,
    type WorkspaceGitRevertPreflight,
    type WorkspaceGitSwitchBranchPin,
    type WorkspaceGitSwitchBranchPreflight,
    type WorkspaceRemoteUploadResult,
    type WorkspaceWriteCapabilities,
} from "./workspace-access.ts";

const gzip = promisify(gzipCallback);

/** How many sessions' Pi edits are kept between looks at Changes (`#edits`). */
const EDITS_KEPT = 64;
/** Maximum cached remote file lists (`#remoteFiles`) and remote heads (`#remoteHeads`). */
const REMOTE_FILES_KEPT = 16;
const REMOTE_FILES_FRESH_MIN_MS = 2_000;
const REMOTE_FILES_FRESH_MAX_MS = 30_000;
const REMOTE_HEADS_KEPT = 64;
const REMOTE_HEAD_TTL_MS = 15_000;
const REMOTE_HEAD_TIMEOUT_MS = 5_000;

/** Remote platforms supported by POSIX `EnvWorkspaceAccess` in this slice. */
const SUPPORTED_REMOTE_PLATFORMS = new Set(["linux", "darwin", "android"]);
/** Windows-shaped path prefix (`C:/`, `C:\`, `C:`, or UNC `\\`). */
const WINDOWS_PATH_PREFIX = /^(?:[A-Za-z]:(?:[\\/]|$)|\\\\)/;
/** URI carrying a Windows drive path (`ssh://win/C:/repo`). */
const WINDOWS_URI_PATH = /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/[A-Za-z]:(?:\/|$)/i;
/** Control characters disallowed in remote edit paths. */
const REMOTE_PATH_CONTROLS = /[\p{Cc}\u2028\u2029]/u;
const REMOTE_EDITORS = new Set(["write", "edit"]);
const CODEMODE_TOOL = "codemode";

/** Per-client read-only capability summary advertised to the live account owner on eligible remote rooms. */
export type RemoteWorkspaceReadCapabilities = {
    readonly files: true;
    readonly changes: true;
    readonly branches: true;
    readonly write: false;
};

/** Per-client operation-scoped remote write capabilities advertised ONLY to an eligible live owner. */
export type RemoteWorkspaceWriteCapabilities = {
    readonly revertChange: boolean;
    readonly switchLocalBranch: boolean;
    readonly uploadFile: boolean;
    readonly generation: string;
};

export type RemoteRevertConfirmPin = WorkspaceGitRevertPin & {
    readonly cwd: string;
    readonly generation: string;
};

export type RemoteRevertPreflight = Omit<WorkspaceGitRevertPreflight, "pin"> & {
    readonly pin?: RemoteRevertConfirmPin;
};

export type RemoteSwitchBranchConfirmPin = WorkspaceGitSwitchBranchPin & {
    readonly cwd: string;
    readonly generation: string;
};

export type RemoteSwitchBranchPreflight = Omit<WorkspaceGitSwitchBranchPreflight, "pin"> & {
    readonly pin?: RemoteSwitchBranchConfirmPin;
};

const VALID_REVERT_KINDS = new Set(["modified", "deleted"]);
const REMOTE_MUTATION_IN_FLIGHT_MESSAGE =
    "A remote workspace change is already in progress here: wait for it to finish first.";
/** Maximum concurrent explicit remote file uploads allowed across all sessions at once. */
const MAX_CONCURRENT_REMOTE_UPLOADS = 2;

function isShortString(value: unknown, maxLength: number): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isNullableShortString(value: unknown, maxLength: number): value is string | null {
    return value === null || isShortString(value, maxLength);
}

function parseRemoteRevertConfirm(raw: unknown, expectedPath: string): RemoteRevertConfirmPin {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new HttpError(400, "Remote revert requires a fresh preflight confirmation.");
    }

    const body = raw as Record<string, unknown>;

    if (
        body.deleteUntracked === true ||
        body.kind === "new" ||
        body.kind === "added" ||
        body.statusCode === "??" ||
        (typeof body.statusCode === "string" && body.statusCode.includes("A")) ||
        body.headSha === null ||
        body.headBlob === null
    ) {
        throw new HttpError(
            409,
            "Deleting untracked or newly added files is not supported remotely.",
        );
    }

    if (
        !isShortString(body.cwd, 2048) ||
        !isShortString(body.generation, 256) ||
        !isShortString(body.repoId, 128) ||
        !isNullableShortString(body.headRef, 512) ||
        !isShortString(body.headSha, 128) ||
        !isShortString(body.path, 4096) ||
        !isShortString(body.statusCode, 8) ||
        typeof body.kind !== "string" ||
        !VALID_REVERT_KINDS.has(body.kind) ||
        !isShortString(body.headBlob, 128) ||
        !isNullableShortString(body.indexBlob, 128) ||
        !isNullableShortString(body.worktreeVersion, 128) ||
        !isNullableShortString(body.worktreeSha256, 128)
    ) {
        throw new HttpError(400, "Remote revert confirmation is incomplete or invalid.");
    }

    if (body.path !== expectedPath) {
        throw new HttpError(400, "Confirmation path does not match the requested file.");
    }

    return {
        cwd: body.cwd,
        generation: body.generation,
        repoId: body.repoId,
        headRef: body.headRef,
        headSha: body.headSha,
        path: body.path,
        statusCode: body.statusCode,
        kind: body.kind as "modified" | "deleted",
        headBlob: body.headBlob,
        indexBlob: body.indexBlob,
        worktreeVersion: body.worktreeVersion,
        worktreeSha256: body.worktreeSha256,
    };
}

function parseRemoteSwitchBranchConfirm(
    raw: unknown,
    expectedBranch: string,
): RemoteSwitchBranchConfirmPin {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new HttpError(
            400,
            "Remote branch switching requires a fresh preflight confirmation.",
        );
    }

    const body = raw as Record<string, unknown>;

    if (
        !isShortString(body.cwd, 2048) ||
        !isShortString(body.generation, 256) ||
        !isShortString(body.repoId, 128) ||
        !isNullableShortString(body.headRef, 512) ||
        !isNullableShortString(body.headSha, 128) ||
        !isShortString(body.branch, 256) ||
        !isShortString(body.targetCommit, 128)
    ) {
        throw new HttpError(400, "Remote branch switch confirmation is incomplete or invalid.");
    }

    if (body.branch !== expectedBranch) {
        throw new HttpError(400, "Confirmation branch does not match the requested branch.");
    }

    return {
        cwd: body.cwd,
        generation: body.generation,
        repoId: body.repoId,
        headRef: body.headRef,
        headSha: body.headSha,
        branch: body.branch,
        targetCommit: body.targetCommit,
    };
}

const REMOTE_READ_CAPABILITIES: RemoteWorkspaceReadCapabilities = {
    files: true,
    changes: true,
    branches: true,
    write: false,
};

const REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE = "The remote workspace is currently unavailable.";
const REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE =
    "Read-only workspace access is not supported for this remote platform.";

/**
 * Reusable async delivery fence binding a remote read to the live owner, session location,
 * active provider registration token, and availability/trust state. Revalidation is purely
 * synchronous and performs zero provider acquisition or network I/O.
 */
export interface RemoteReadFence {
    readonly id: ConversationId;
    readonly cwd: string;
    readonly liveUser: User;
    readonly providerToken: symbol;
    readonly generation: string;
    readonly access: WorkspaceAccess;
    /** Throw a redacted HttpError (403/404/409/400) and invalidate caches if no longer valid. */
    assertCurrent(): void;
    /** Non-throwing validity check for background refreshes and `@` mention expansion. */
    isCurrent(): boolean;
}

function mapWorkspaceAccessError(
    error: unknown,
    operation: "list" | "view" | "changes" | "diff" | "branches" | "revert" | "switch" | "upload",
): HttpError {
    if (error instanceof HttpError) {
        return error;
    }

    if (error instanceof WorkspaceAccessError) {
        switch (error.code) {
            case "unsupported_platform":
                return new HttpError(
                    400,
                    operation === "upload"
                        ? "Remote file upload is not supported for this remote platform."
                        : operation === "revert" || operation === "switch"
                          ? "Remote workspace mutations are not supported for this remote platform."
                          : "Read-only workspace access is not supported for this remote platform.",
                );
            case "unsupported_operation":
                return new HttpError(
                    409,
                    operation === "upload"
                        ? "Remote file upload is not supported on this remote workspace."
                        : error.message || "That remote workspace operation is not supported here.",
                );
            case "stale":
                return new HttpError(
                    409,
                    operation === "upload"
                        ? "The remote workspace changed. Refresh and confirm again."
                        : error.message ||
                              "The remote workspace changed. Refresh and confirm again.",
                );
            case "conflict":
                return new HttpError(
                    409,
                    operation === "upload"
                        ? "That remote file upload was refused due to a destination or directory conflict."
                        : error.message || "That remote Git change was refused due to a conflict.",
                );
            case "invalid_path":
                return new HttpError(
                    400,
                    operation === "switch"
                        ? "That cannot be a local branch name."
                        : "That path cannot be accessed in this remote workspace.",
                );
            case "not_directory":
                return new HttpError(400, "That path is not a folder.");
            case "is_directory":
                return new HttpError(400, "That path is a folder, not a file.");
            case "forbidden":
                return new HttpError(
                    403,
                    operation === "revert" && error.message
                        ? error.message
                        : "Access to that file is not permitted.",
                );
            case "not_found":
                return new HttpError(
                    404,
                    operation === "diff" || operation === "revert"
                        ? "That file has no uncommitted changes."
                        : operation === "switch"
                          ? "That local branch does not exist in this repository."
                          : "That file or folder is not there.",
                );
            case "not_repository":
                return new HttpError(404, "This session's folder is not in a git repository.");
            case "limit_exceeded":
                return new HttpError(
                    operation === "upload" ? 413 : 409,
                    operation === "upload"
                        ? "File exceeds the 10 MB remote upload limit."
                        : "The remote workspace response exceeded safety limits.",
                );
            case "git_unsafe":
                return new HttpError(409, "Remote Git inspection was refused for safety.");
            case "timeout":
                return new HttpError(504, "The remote workspace operation timed out.");
            case "aborted":
                return new HttpError(409, "The remote workspace operation was cancelled.");
            case "unknown_outcome":
                return new HttpError(
                    503,
                    "Connection dropped while publishing the file. Outcome is unknown: do not retry automatically; refresh Files to check the session upload folder first.",
                );
            case "unavailable":
                return new HttpError(503, "The remote workspace is currently unavailable.");
        }
    }

    return new HttpError(503, "The remote workspace is currently unavailable.");
}

function resolveRemoteEditPath(remoteRoot: string, rawPath: string): string | undefined {
    if (
        rawPath === "" ||
        rawPath.includes("\0") ||
        rawPath.includes("\\") ||
        REMOTE_PATH_CONTROLS.test(rawPath) ||
        WINDOWS_PATH_PREFIX.test(rawPath)
    ) {
        return undefined;
    }

    const resolved = rawPath.startsWith("/")
        ? posix.normalize(rawPath)
        : posix.resolve(remoteRoot, rawPath);

    if (!isInsidePosixRoot(remoteRoot, resolved) || isPortableSecretPath(resolved)) {
        return undefined;
    }

    return resolved;
}

function remotePiEdits(entries: readonly ClientEntry[], remoteRoot: string): Map<string, number> {
    const edits = new Map<string, number>();
    const callers = new Map<string, number>();
    const failed = new Set(
        entries.flatMap((entry) =>
            entry.kind === "toolResult" && entry.isError ? [entry.callId] : [],
        ),
    );

    for (const entry of entries) {
        if (entry.kind === "assistant") {
            for (const block of entry.blocks) {
                if (block.type !== "toolCall") {
                    continue;
                }

                callers.set(block.id, entry.id);
                const path = block.args.path;

                if (
                    REMOTE_EDITORS.has(block.name) &&
                    !failed.has(block.id) &&
                    typeof path === "string" &&
                    path !== ""
                ) {
                    const resolved = resolveRemoteEditPath(remoteRoot, path);

                    if (resolved !== undefined) {
                        edits.set(resolved, entry.id);
                    }
                }
            }
        } else if (entry.kind === "toolResult" && entry.name === CODEMODE_TOOL) {
            const calls = (entry.details as { calls?: unknown } | undefined)?.calls;

            if (!Array.isArray(calls)) {
                continue;
            }

            for (const call of calls as { name?: unknown; status?: unknown; path?: unknown }[]) {
                if (
                    typeof call.name !== "string" ||
                    !REMOTE_EDITORS.has(call.name) ||
                    call.status !== "ok" ||
                    typeof call.path !== "string" ||
                    call.path === ""
                ) {
                    continue;
                }

                const resolved = resolveRemoteEditPath(remoteRoot, call.path);

                if (resolved !== undefined) {
                    edits.set(resolved, callers.get(entry.callId) ?? entry.id);
                }
            }
        }
    }

    return edits;
}

function buildRemoteFileListing(files: string[], truncated: boolean): FileListing {
    const version = createHash("sha1")
        .update(files.join("\0"))
        .update(truncated ? "+" : "")
        .digest("base64url")
        .slice(0, 16);
    const list: FileList = { files, truncated, version };
    const json = JSON.stringify(list);
    let compressed: Promise<Buffer> | undefined;

    return {
        ...list,
        json,
        gzipped: () => (compressed ??= gzip(json, { level: 6 })),
    };
}

/**
 * Canonical remote workspace folder identity for in-process mutation locking and shared-folder
 * idle checks: lower-cased scheme, verbatim machine/authority boundary, and normalized POSIX path
 * without trailing slash (preserving `//` for `/`). Returns `undefined` for local folders.
 */
function canonicalRemoteFolderKey(cwd: string): string | undefined {
    const scheme = workspaceScheme(cwd);

    if (scheme === undefined) {
        return undefined;
    }

    const boundary = workspaceBoundary(cwd);

    if (boundary === undefined) {
        return `${scheme}://${cwd.slice(scheme.length + 3)}`;
    }

    const rawPath = cwd.slice(boundary.length);

    if (cwd.includes("\\") || WINDOWS_URI_PATH.test(cwd)) {
        return `${boundary}${rawPath}`;
    }

    const normalized = posix.normalize(rawPath === "" ? "/" : rawPath);
    const cleanPath = normalized === "/" ? "//" : normalized.replace(/\/+$/, "");

    return `${boundary}${cleanPath}`;
}

export class Workspace {
    readonly #app: PocketApp;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** The files in each folder, for `@` mentions. */
    readonly #files = new FileLists();
    /** Short-TTL remote file listings, strictly gated behind live owner auth + availability + generation. */
    readonly #remoteFiles = new Map<
        string,
        {
            at: number;
            freshFor: number;
            providerToken: symbol;
            generation: string;
            listing: Promise<FileListing>;
        }
    >();
    /** Short-TTL remote Git HEAD cache, strictly gated behind live owner auth + availability + generation. */
    readonly #remoteHeads = new Map<
        string,
        { head: Head | null; at: number; providerToken: symbol; generation: string }
    >();
    readonly #remoteHeadUnderWay = new Map<
        string,
        {
            providerToken: symbol;
            generation: string;
            pending: Promise<{
                readonly changed: boolean;
                readonly head: Head | null;
                readonly invalidated?: boolean;
            }>;
        }
    >();
    readonly #remoteChangesUnderWay = new Map<
        string,
        { providerToken: symbol; generation: string; pending: Promise<Changes> }
    >();
    /**
     * Active remote Git mutations keyed by conversation and by canonical remote `cwd` to serialize
     * Pi Pocket's own turns, `!` shell commands, folder changes, and Git writes. This is an
     * in-process Pi Pocket gate and does not lock unrelated OS processes on the remote host.
     */
    readonly #remoteMutationsBySession = new Set<ConversationId>();
    readonly #remoteMutationsByCwd = new Set<string>();
    #remoteUploadsInFlight = 0;

    /** Whether a remote Git mutation is currently running on `id` or its remote workspace `cwd`. */
    hasRemoteMutationInFlight(id: ConversationId): boolean {
        if (this.#remoteMutationsBySession.has(id)) {
            return true;
        }

        const key = canonicalRemoteFolderKey(this.#app.cwdOf(id));

        return key !== undefined && this.#remoteMutationsByCwd.has(key);
    }

    async #withRemoteMutationLock<T>(
        id: ConversationId,
        cwd: string,
        work: () => Promise<T>,
    ): Promise<T> {
        const key = canonicalRemoteFolderKey(cwd) ?? cwd;

        if (this.#remoteMutationsBySession.has(id) || this.#remoteMutationsByCwd.has(key)) {
            throw new HttpError(409, REMOTE_MUTATION_IN_FLIGHT_MESSAGE);
        }

        this.#remoteMutationsBySession.add(id);
        this.#remoteMutationsByCwd.add(key);

        try {
            return await work();
        } finally {
            this.#remoteMutationsBySession.delete(id);
            this.#remoteMutationsByCwd.delete(key);
        }
    }

    /** Refuse a local file or Git action for a session on a workspace URI. */
    requireLocal(id: ConversationId): void {
        if (this.#app.workspaceScheme(this.#app.cwdOf(id)) !== undefined) {
            throw new HttpError(
                400,
                "Local file and Git operations are not available for remote workspaces.",
            );
        }
    }

    #invalidateRemoteCaches(cwd: string): void {
        this.#remoteFiles.delete(cwd);

        const suffix = `:${cwd}`;

        for (const key of this.#remoteHeads.keys()) {
            if (key.endsWith(suffix)) {
                this.#remoteHeads.delete(key);
            }
        }

        for (const key of this.#remoteHeadUnderWay.keys()) {
            if (key.endsWith(suffix)) {
                this.#remoteHeadUnderWay.delete(key);
            }
        }

        const changesFragment = `:${cwd}:`;

        for (const key of this.#remoteChangesUnderWay.keys()) {
            if (key.includes(changesFragment)) {
                this.#remoteChangesUnderWay.delete(key);
            }
        }
    }

    /** Invalidate all cached remote workspace listings, heads, and in-flight entries for `scheme`. */
    invalidateRemoteScheme(scheme: string): void {
        const prefix = `${scheme.toLowerCase()}://`;

        for (const cwd of [...this.#remoteFiles.keys()]) {
            if (cwd.toLowerCase().startsWith(prefix)) {
                this.#remoteFiles.delete(cwd);
            }
        }

        for (const key of [...this.#remoteHeads.keys()]) {
            const at = key.indexOf(":");

            if (
                at >= 0 &&
                key
                    .slice(at + 1)
                    .toLowerCase()
                    .startsWith(prefix)
            ) {
                this.#remoteHeads.delete(key);
            }
        }

        for (const key of [...this.#remoteHeadUnderWay.keys()]) {
            const at = key.indexOf(":");

            if (
                at >= 0 &&
                key
                    .slice(at + 1)
                    .toLowerCase()
                    .startsWith(prefix)
            ) {
                this.#remoteHeadUnderWay.delete(key);
            }
        }

        for (const key of [...this.#remoteChangesUnderWay.keys()]) {
            if (key.toLowerCase().includes(`:${prefix}`)) {
                this.#remoteChangesUnderWay.delete(key);
            }
        }
    }

    /** Invalidate cached remote state for a session when it moves or is removed. */
    invalidateRemoteForConversation(id: ConversationId, oldCwd?: string): void {
        const headPrefix = `${id}:`;

        for (const key of [...this.#remoteHeads.keys()]) {
            if (key.startsWith(headPrefix)) {
                this.#remoteHeads.delete(key);
            }
        }

        for (const key of [...this.#remoteHeadUnderWay.keys()]) {
            if (key.startsWith(headPrefix)) {
                this.#remoteHeadUnderWay.delete(key);
            }
        }

        const changesPrefix = `remote:${id}:`;

        for (const key of [...this.#remoteChangesUnderWay.keys()]) {
            if (key.startsWith(changesPrefix)) {
                this.#remoteChangesUnderWay.delete(key);
            }
        }

        if (oldCwd !== undefined && this.#app.workspaceScheme(oldCwd) !== undefined) {
            this.#remoteFiles.delete(oldCwd);
        }
    }

    /**
     * Authorize remote read-only `WorkspaceAccess` strictly BEFORE provider acquisition or network
     * I/O. Fails closed to the live, unscoped account owner on an eligible non-peer current session
     * because `EnvWorkspaceAccess` provides best-effort pathname filtering rather than a
     * descriptor-anchored security sandbox.
     */
    #assertRemoteReadAuthorized(id: ConversationId, user: User): { cwd: string; liveUser: User } {
        this.#app.requireSee(user, id);

        const root = this.#app.rootOf(id);
        const meta = this.#app.sessionMeta(root);

        if (meta === undefined) {
            throw new HttpError(404, "No such session");
        }

        if (meta.peerOrigin !== undefined || this.#app.peerOriginOf(id) !== undefined) {
            throw new HttpError(403, "Remote workspace access is not available for peer sessions.");
        }

        this.#app.requireSteer(user);

        const liveUser = this.#app.config.userById(user.id);

        if (
            liveUser === undefined ||
            user.role !== "owner" ||
            user.sessions !== undefined ||
            liveUser.role !== "owner" ||
            liveUser.sessions !== undefined
        ) {
            throw new HttpError(
                403,
                "Only the owner can inspect files, changes, or branches in a remote workspace.",
            );
        }

        this.#app.requireSee(liveUser, id);
        this.#app.requireSteerIn(id, liveUser);

        return { cwd: this.#app.cwdOf(id), liveUser };
    }

    #buildRemoteReadFence(
        id: ConversationId,
        user: User,
        cwd: string,
        liveUser: User,
        providerToken: symbol,
        generation: string,
        access: WorkspaceAccess,
    ): RemoteReadFence {
        const assertCurrent = (): void => {
            const current = this.#assertRemoteReadAuthorized(id, user);

            if (current.cwd !== cwd) {
                this.#invalidateRemoteCaches(cwd);

                throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
            }

            if (
                !this.#app.hasWorkspaceAccessProvider(cwd) ||
                this.#app.workspaceProviderToken(cwd) !== providerToken ||
                this.#app.workspaceGeneration(cwd) !== generation
            ) {
                this.#invalidateRemoteCaches(cwd);

                throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
            }

            if (this.#app.workspaceUnavailable(cwd) !== undefined) {
                this.#invalidateRemoteCaches(cwd);

                throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
            }

            if (this.#isKnownUnsupportedRemotePlatform(cwd)) {
                this.#invalidateRemoteCaches(cwd);

                throw new HttpError(400, REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE);
            }
        };

        return {
            id,
            cwd,
            liveUser,
            providerToken,
            generation,
            access,
            assertCurrent,
            isCurrent: () => {
                try {
                    assertCurrent();

                    return true;
                } catch {
                    return false;
                }
            },
        };
    }

    /**
     * Acquire read-only `WorkspaceAccess` and a synchronous post-await delivery fence for a remote
     * session after live owner authorization. Absent providers and providers without
     * `workspaceAccess` remain on the old `requireLocal` 400 path; disabled/untrusted/unavailable
     * machines fail closed with a redacted 409 before network I/O.
     */
    #requireRemoteRead(id: ConversationId, user: User): RemoteReadFence {
        const { cwd, liveUser } = this.#assertRemoteReadAuthorized(id, user);

        if (!this.#app.hasWorkspaceAccessProvider(cwd)) {
            this.requireLocal(id);

            throw new HttpError(
                400,
                "Local file and Git operations are not available for remote workspaces.",
            );
        }

        if (this.#app.workspaceUnavailable(cwd) !== undefined) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
        }

        if (this.#isKnownUnsupportedRemotePlatform(cwd)) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(400, REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE);
        }

        const providerToken = this.#app.workspaceProviderToken(cwd);
        const generation = this.#app.workspaceGeneration(cwd);

        if (providerToken === undefined || generation === undefined) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
        }

        const access = this.#app.workspaceAccess(cwd);

        if (access === undefined) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
        }

        return this.#buildRemoteReadFence(
            id,
            user,
            cwd,
            liveUser,
            providerToken,
            generation,
            access,
        );
    }

    /** Non-throwing fence acquisition for background head refresh and `@` mention expansion. */
    #tryRemoteReadFence(id: ConversationId, user: User): RemoteReadFence | undefined {
        if (this.remoteReadCapabilities(id, user) === undefined) {
            return undefined;
        }

        const cwd = this.#app.cwdOf(id);
        const liveUser = this.#app.config.userById(user.id);
        const providerToken = this.#app.workspaceProviderToken(cwd);
        const generation = this.#app.workspaceGeneration(cwd);

        if (liveUser === undefined || providerToken === undefined || generation === undefined) {
            return undefined;
        }

        const access = this.#app.workspaceAccess(cwd);

        if (access === undefined) {
            this.#invalidateRemoteCaches(cwd);

            return undefined;
        }

        return this.#buildRemoteReadFence(
            id,
            user,
            cwd,
            liveUser,
            providerToken,
            generation,
            access,
        );
    }

    /** Other sessions/conversations currently sharing the same canonical remote folder as `id`. */
    #otherConversationsInRemoteFolder(id: ConversationId, targetKey: string): ConversationId[] {
        const matched = new Set<ConversationId>();

        const addIfMatching = (cid: ConversationId): void => {
            if (cid === id || matched.has(cid)) {
                return;
            }

            if (canonicalRemoteFolderKey(this.#app.cwdOf(cid)) === targetKey) {
                matched.add(cid);
            }
        };

        // Every active Pi run (sessions, subagents, PiP, archived).
        for (const cid of this.#app.busyConversations()) {
            addIfMatching(cid);
        }

        // Every active `!` shell run (even if rooted outside the session catalogue).
        for (const cid of this.#app.shell.runningConversations()) {
            addIfMatching(cid);
        }

        // Every session in the catalogue sharing this folder, plus any subagents rooted under it.
        const checkedRoots = new Set<ConversationId>();

        const checkRoot = (rootId: ConversationId): void => {
            if (checkedRoots.has(rootId)) {
                return;
            }

            checkedRoots.add(rootId);

            for (const cid of this.#app.conversationsOf(rootId)) {
                addIfMatching(cid);
            }
        };

        for (const rawId of Object.keys(this.#app.sessionCatalogue())) {
            const numeric = Number(rawId);

            if (!Number.isSafeInteger(numeric)) {
                continue;
            }

            const sessionId = numeric as unknown as ConversationId;

            if (canonicalRemoteFolderKey(this.#app.cwdOf(sessionId)) === targetKey) {
                addIfMatching(sessionId);
                checkRoot(sessionId);
            }
        }

        checkRoot(this.#app.rootOf(id));

        return [...matched];
    }

    /**
     * Refuse remote workspace mutations while Pi, compaction, or a `!` shell command is running
     * in this session or any other session sharing the same canonical remote folder.
     */
    #assertRemoteIdle(id: ConversationId, action: "revert" | "switch" | "upload"): void {
        if (this.#app.isBusy(id)) {
            throw new HttpError(
                409,
                action === "revert"
                    ? "Pi is working here: wait for it, or stop it, before undoing a file."
                    : action === "switch"
                      ? "Pi is working here: wait for it, or stop it, before switching branches."
                      : "Pi is working here: wait for it, or stop it, before uploading a file to the remote machine.",
            );
        }

        if (this.#app.isCompacting(id)) {
            throw new HttpError(
                409,
                action === "upload"
                    ? "This session is compacting: wait for it to finish before uploading a file to the remote machine."
                    : "This session is compacting: wait for it to finish before making remote Git changes.",
            );
        }

        if (this.#app.shell.hasRunning(id)) {
            throw new HttpError(
                409,
                action === "revert"
                    ? "A shell command is running here: wait for it, or stop it, before undoing a file."
                    : action === "switch"
                      ? "A shell command is running here: wait for it, or stop it, before switching branches."
                      : "A shell command is running here: wait for it, or stop it, before uploading a file to the remote machine.",
            );
        }

        const targetKey = canonicalRemoteFolderKey(this.#app.cwdOf(id));

        if (targetKey === undefined) {
            return;
        }

        for (const otherId of this.#otherConversationsInRemoteFolder(id, targetKey)) {
            if (this.#app.isBusy(otherId)) {
                throw new HttpError(
                    409,
                    action === "revert"
                        ? "Another session is working in this remote folder: wait for it, or stop it, before undoing a file."
                        : action === "switch"
                          ? "Another session is working in this remote folder: wait for it, or stop it, before switching branches."
                          : "Another session is working in this remote folder: wait for it, or stop it, before uploading a file to the remote machine.",
                );
            }

            if (this.#app.isCompacting(otherId)) {
                throw new HttpError(
                    409,
                    action === "upload"
                        ? "Another session in this remote folder is compacting: wait for it to finish before uploading a file to the remote machine."
                        : "Another session in this remote folder is compacting: wait for it to finish before making remote Git changes.",
                );
            }

            if (this.#app.shell.hasRunning(otherId)) {
                throw new HttpError(
                    409,
                    action === "revert"
                        ? "A shell command is running in another session in this remote folder: wait for it, or stop it, before undoing a file."
                        : action === "switch"
                          ? "A shell command is running in another session in this remote folder: wait for it, or stop it, before switching branches."
                          : "A shell command is running in another session in this remote folder: wait for it, or stop it, before uploading a file to the remote machine.",
                );
            }
        }
    }

    /**
     * Gate a scoped remote write (`revertChange`, `switchLocalBranch`, or `uploadFile`) fail-closed
     * to: live unscoped owner, non-peer session, trusted opted-in provider/machine, supported POSIX
     * workspace, current driver, and idle session.
     */
    async #requireRemoteWrite(
        id: ConversationId,
        user: User,
        operation: keyof WorkspaceWriteCapabilities,
        action: "revert" | "switch" | "upload",
    ): Promise<RemoteReadFence> {
        const { cwd, liveUser } = this.#assertRemoteReadAuthorized(id, user);

        if (!this.#app.hasWorkspaceAccessProvider(cwd)) {
            throw new HttpError(
                400,
                "Local file and Git operations are not available for remote workspaces.",
            );
        }

        if (this.#app.workspaceUnavailable(cwd) !== undefined) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
        }

        if (this.#isKnownUnsupportedRemotePlatform(cwd)) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(
                400,
                action === "upload"
                    ? "Remote file upload is not supported for this remote platform."
                    : "Remote workspace mutations are not supported for this remote platform.",
            );
        }

        const providerCaps = this.#app.workspaceWriteCapabilities(cwd);

        if (providerCaps?.[operation] !== true) {
            throw new HttpError(
                400,
                operation === "revertChange"
                    ? "Remote file revert is not enabled for this workspace provider."
                    : operation === "switchLocalBranch"
                      ? "Remote branch switching is not enabled for this workspace provider."
                      : "Remote file upload is not enabled for this workspace provider.",
            );
        }

        await this.#app.requireDriver(id, liveUser);
        this.#assertRemoteIdle(id, action);

        const fence = this.#requireRemoteRead(id, user);

        if (this.#app.workspaceWriteCapabilities(fence.cwd)?.[operation] !== true) {
            this.#invalidateRemoteCaches(fence.cwd);

            throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
        }

        if (
            fence.access.writeCapabilities?.[operation] !== true ||
            (operation === "revertChange" &&
                (typeof fence.access.gitRevertPreflight !== "function" ||
                    typeof fence.access.gitRevertChange !== "function")) ||
            (operation === "switchLocalBranch" &&
                (typeof fence.access.gitSwitchBranchPreflight !== "function" ||
                    typeof fence.access.gitSwitchLocalBranch !== "function")) ||
            (operation === "uploadFile" && typeof fence.access.uploadSessionFile !== "function")
        ) {
            throw new HttpError(
                400,
                operation === "revertChange"
                    ? "Remote file revert is not enabled for this workspace provider."
                    : operation === "switchLocalBranch"
                      ? "Remote branch switching is not enabled for this workspace provider."
                      : "Remote file upload is not enabled for this workspace provider.",
            );
        }

        return fence;
    }

    /**
     * Non-throwing check for operation-scoped remote write capabilities for `user` on `id`.
     * Performs ZERO provider acquisition or network I/O.
     */
    remoteWriteCapabilities(
        id: ConversationId,
        user: User,
    ): RemoteWorkspaceWriteCapabilities | undefined {
        if (this.remoteReadCapabilities(id, user) === undefined) {
            return undefined;
        }

        const cwd = this.#app.cwdOf(id);
        const caps = this.#app.workspaceWriteCapabilities(cwd);
        const generation = this.#app.workspaceGeneration(cwd);

        if (caps === undefined || generation === undefined) {
            return undefined;
        }

        const revertChange = caps.revertChange === true;
        const switchLocalBranch = caps.switchLocalBranch === true;
        const uploadFile = caps.uploadFile === true;

        if (!revertChange && !switchLocalBranch && !uploadFile) {
            return undefined;
        }

        return { revertChange, switchLocalBranch, uploadFile, generation };
    }

    /**
     * Explicit owner-only file upload into this session's private remote upload folder beneath the
     * canonical remote cwd (`.pi-pocket-uploads/session-<id>/<serverGeneratedName>`).
     *
     * Enforces live unscoped owner, non-peer session, trusted POSIX SSH identity/generation,
     * current driver, idle session, content-length ceiling, and concurrency/mutation locks BEFORE
     * reading a single byte from `bytes`, and rechecks live authority/idle/generation again before
     * publishing on the remote. Never touches `IssuedUploadsDoc`, local upload storage, or model
     * inputs.
     */
    async uploadRemoteFile(
        id: ConversationId,
        user: User,
        request: {
            readonly confirm: boolean;
            readonly expectedCwd: string;
            readonly expectedGeneration: string;
            readonly originalName: string;
            readonly contentLength?: number;
            readonly bytes: AsyncIterable<Uint8Array> | Uint8Array;
            readonly signal?: AbortSignal;
            readonly timeoutMs?: number;
        },
    ): Promise<WorkspaceRemoteUploadResult> {
        const cwd = this.#app.cwdOf(id);

        if (this.#app.workspaceScheme(cwd) === undefined) {
            throw new HttpError(400, "Remote file upload is only available for remote workspaces.");
        }

        if (request.confirm !== true) {
            throw new HttpError(400, "Remote file upload requires explicit confirmation.");
        }

        // Synchronous fail-closed prechecks BEFORE acquiring per-session or global slots, awaiting
        // driver checks, reading request body bytes, or touching the remote provider.
        const { cwd: authorizedCwd, liveUser } = this.#assertRemoteReadAuthorized(id, user);

        if (authorizedCwd !== cwd) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
        }

        if (!this.#app.hasWorkspaceAccessProvider(cwd)) {
            throw new HttpError(
                400,
                "Local file and Git operations are not available for remote workspaces.",
            );
        }

        if (this.#app.workspaceUnavailable(cwd) !== undefined) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
        }

        if (this.#isKnownUnsupportedRemotePlatform(cwd)) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(
                400,
                "Remote file upload is not supported for this remote platform.",
            );
        }

        if (this.#app.workspaceWriteCapabilities(cwd)?.uploadFile !== true) {
            throw new HttpError(
                400,
                "Remote file upload is not enabled for this workspace provider.",
            );
        }

        if (!isShortString(request.expectedCwd, 2048) || request.expectedCwd !== cwd) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(
                409,
                "This session moved to a different folder. Refresh and confirm again.",
            );
        }

        const initialGeneration = this.#app.workspaceGeneration(cwd);

        if (
            initialGeneration === undefined ||
            !isShortString(request.expectedGeneration, 256) ||
            request.expectedGeneration !== initialGeneration
        ) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(
                409,
                "The remote machine configuration or trust state changed. Refresh and confirm again.",
            );
        }

        if (
            request.contentLength !== undefined &&
            Number.isFinite(request.contentLength) &&
            request.contentLength > REMOTE_UPLOAD_MAX_BYTES
        ) {
            throw new HttpError(413, "Files uploaded to a remote session can be up to 10 MB.");
        }

        this.#assertRemoteIdle(id, "upload");

        // Acquire per-session/cwd exclusion AND global upload concurrency slot synchronously with
        // ZERO awaits between check and increment, releasing both in `finally` on every exit path.
        return this.#withRemoteMutationLock(id, cwd, async () => {
            if (this.#remoteUploadsInFlight >= MAX_CONCURRENT_REMOTE_UPLOADS) {
                throw new HttpError(
                    503,
                    "Too many remote file uploads are in progress. Try again in a moment.",
                );
            }

            this.#remoteUploadsInFlight += 1;

            let fence: RemoteReadFence | undefined;

            try {
                await this.#app.requireDriver(id, liveUser);
                this.#assertRemoteIdle(id, "upload");

                fence = this.#requireRemoteRead(id, user);

                if (fence.cwd !== request.expectedCwd) {
                    this.#invalidateRemoteCaches(fence.cwd);

                    throw new HttpError(
                        409,
                        "This session moved to a different folder. Refresh and confirm again.",
                    );
                }

                if (fence.generation !== request.expectedGeneration) {
                    this.#invalidateRemoteCaches(fence.cwd);

                    throw new HttpError(
                        409,
                        "The remote machine configuration or trust state changed. Refresh and confirm again.",
                    );
                }

                if (
                    this.#app.workspaceWriteCapabilities(fence.cwd)?.uploadFile !== true ||
                    fence.access.writeCapabilities?.uploadFile !== true ||
                    typeof fence.access.uploadSessionFile !== "function"
                ) {
                    throw new HttpError(
                        400,
                        "Remote file upload is not enabled for this workspace provider.",
                    );
                }

                const assertUploadCurrent = (): void => {
                    fence!.assertCurrent();

                    if (this.#app.workspaceWriteCapabilities(fence!.cwd)?.uploadFile !== true) {
                        this.#invalidateRemoteCaches(fence!.cwd);

                        throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
                    }
                };

                const uploadOptions =
                    request.signal === undefined && request.timeoutMs === undefined
                        ? undefined
                        : {
                              ...(request.signal === undefined ? {} : { signal: request.signal }),
                              ...(request.timeoutMs === undefined
                                  ? {}
                                  : { timeoutMs: request.timeoutMs }),
                          };

                const result = await fence.access.uploadSessionFile(
                    {
                        sessionId: Number(id),
                        originalName: request.originalName,
                        bytes: request.bytes,
                        maxBytes: REMOTE_UPLOAD_MAX_BYTES,
                        maxChunks: REMOTE_UPLOAD_MAX_CHUNKS,
                        beforePublish: () => {
                            assertUploadCurrent();
                            this.#assertRemoteIdle(id, "upload");
                        },
                    },
                    uploadOptions,
                );

                // Delivery-time gate: recheck live owner authority, session location, capability,
                // availability, and generation before returning completed upload metadata.
                assertUploadCurrent();

                return result;
            } catch (error) {
                if (error instanceof HttpError) {
                    throw error;
                }

                if (fence !== undefined) {
                    fence.assertCurrent();

                    if (this.#app.workspaceWriteCapabilities(fence.cwd)?.uploadFile !== true) {
                        this.#invalidateRemoteCaches(fence.cwd);

                        throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
                    }
                }

                throw mapWorkspaceAccessError(error, "upload");
            } finally {
                this.#remoteUploadsInFlight -= 1;

                if (fence !== undefined) {
                    this.#invalidateRemoteCaches(fence.cwd);
                    this.#forgetChanges(id);
                }
            }
        });
    }

    #isKnownUnsupportedRemotePlatform(cwd: string): boolean {
        if (cwd.includes("\\") || WINDOWS_URI_PATH.test(cwd)) {
            return true;
        }

        const described = this.#app.describeWorkspace(cwd);

        if (described === undefined) {
            return false;
        }

        if (
            described.platform !== undefined &&
            !SUPPORTED_REMOTE_PLATFORMS.has(described.platform.trim().toLowerCase())
        ) {
            return true;
        }

        return (
            described.displayPath.includes("\\") || WINDOWS_PATH_PREFIX.test(described.displayPath)
        );
    }

    /**
     * Non-throwing check for whether `user` may use read-only remote workspace features in `id`.
     * Performs ZERO provider acquisition or network I/O and returns `undefined` for all non-owners,
     * stale grants, local sessions, absent/unavailable providers, and known-unsupported platforms.
     */
    remoteReadCapabilities(
        id: ConversationId,
        user: User,
    ): RemoteWorkspaceReadCapabilities | undefined {
        const cwd = this.#app.cwdOf(id);

        if (this.#app.workspaceScheme(cwd) === undefined) {
            return undefined;
        }

        if (user.role !== "owner" || user.sessions !== undefined) {
            return undefined;
        }

        const liveUser = this.#app.config.userById(user.id);

        if (
            liveUser === undefined ||
            liveUser.role !== "owner" ||
            liveUser.sessions !== undefined
        ) {
            return undefined;
        }

        if (!this.#app.canSee(liveUser, id)) {
            return undefined;
        }

        const root = this.#app.rootOf(id);
        const meta = this.#app.sessionMeta(root);

        if (
            meta === undefined ||
            meta.peerOrigin !== undefined ||
            this.#app.peerOriginOf(id) !== undefined
        ) {
            return undefined;
        }

        if (!this.#app.maySteerConversation(id, liveUser)) {
            return undefined;
        }

        if (!this.#app.hasWorkspaceAccessProvider(cwd)) {
            return undefined;
        }

        if (this.#app.workspaceUnavailable(cwd) !== undefined) {
            this.#invalidateRemoteCaches(cwd);

            return undefined;
        }

        if (this.#isKnownUnsupportedRemotePlatform(cwd)) {
            return undefined;
        }

        return REMOTE_READ_CAPABILITIES;
    }

    /**
     * Cached remote Git HEAD for `id`, visible ONLY to an eligible live account owner.
     * Performs zero network I/O.
     */
    cachedRemoteHead(
        id: ConversationId,
        user: User,
    ): { readonly head: Head | null; readonly fresh: boolean } | undefined {
        if (this.remoteReadCapabilities(id, user) === undefined) {
            return undefined;
        }

        const cwd = this.#app.cwdOf(id);
        const providerToken = this.#app.workspaceProviderToken(cwd);
        const generation = this.#app.workspaceGeneration(cwd);
        const key = `${id}:${cwd}`;
        const entry = this.#remoteHeads.get(key);

        if (entry === undefined) {
            return undefined;
        }

        if (
            providerToken === undefined ||
            generation === undefined ||
            entry.providerToken !== providerToken ||
            entry.generation !== generation
        ) {
            this.#remoteHeads.delete(key);

            return undefined;
        }

        return {
            head: entry.head,
            fresh: Date.now() - entry.at < REMOTE_HEAD_TTL_MS,
        };
    }

    /**
     * Bounded, coalesced, TTL-cached async refresh of a remote session's Git HEAD.
     * Restricted to an eligible live account owner BEFORE provider acquisition or network I/O,
     * and revalidated via `RemoteReadFence` AFTER awaiting before updating cache or returning.
     * Failures are swallowed without room notices.
     */
    async refreshRemoteHead(
        id: ConversationId,
        user: User,
        options?: { readonly force?: boolean },
    ): Promise<
        | { readonly changed: boolean; readonly head: Head | null; readonly invalidated?: boolean }
        | undefined
    > {
        if (this.remoteReadCapabilities(id, user) === undefined) {
            return undefined;
        }

        const cwd = this.#app.cwdOf(id);
        const providerToken = this.#app.workspaceProviderToken(cwd);
        const generation = this.#app.workspaceGeneration(cwd);

        if (providerToken === undefined || generation === undefined) {
            return undefined;
        }

        const key = `${id}:${cwd}`;
        const existing = this.#remoteHeads.get(key);

        if (
            options?.force !== true &&
            existing !== undefined &&
            existing.providerToken === providerToken &&
            existing.generation === generation &&
            Date.now() - existing.at < REMOTE_HEAD_TTL_MS
        ) {
            return { changed: false, head: existing.head };
        }

        const underWay = this.#remoteHeadUnderWay.get(key);

        if (
            underWay !== undefined &&
            underWay.providerToken === providerToken &&
            underWay.generation === generation
        ) {
            const shared = await underWay.pending;

            if (
                this.remoteReadCapabilities(id, user) === undefined ||
                this.#app.cwdOf(id) !== cwd ||
                this.#app.workspaceProviderToken(cwd) !== providerToken ||
                this.#app.workspaceGeneration(cwd) !== generation
            ) {
                return { changed: true, head: null, invalidated: true };
            }

            return shared;
        }

        const fence = this.#tryRemoteReadFence(id, user);

        if (fence === undefined) {
            return undefined;
        }

        const pending = (async () => {
            const before = this.#remoteHeads.get(key)?.head ?? null;
            let next: Head | null = null;

            try {
                next = (await fence.access.gitHead({ timeoutMs: REMOTE_HEAD_TIMEOUT_MS })) ?? null;
            } catch {
                next = null;
            }

            // Revalidate live owner, cwd, provider generation, and availability before caching or delivering.
            if (!fence.isCurrent()) {
                this.#invalidateRemoteCaches(fence.cwd);

                return { changed: before !== null, head: null, invalidated: true };
            }

            this.#remoteHeads.delete(key);
            this.#remoteHeads.set(key, {
                head: next,
                at: Date.now(),
                providerToken: fence.providerToken,
                generation: fence.generation,
            });

            while (this.#remoteHeads.size > REMOTE_HEADS_KEPT) {
                this.#remoteHeads.delete(this.#remoteHeads.keys().next().value!);
            }

            return {
                changed: JSON.stringify(before) !== JSON.stringify(next),
                head: next,
            };
        })().finally(() => {
            if (this.#remoteHeadUnderWay.get(key)?.pending === pending) {
                this.#remoteHeadUnderWay.delete(key);
            }
        });

        this.#remoteHeadUnderWay.set(key, {
            providerToken: fence.providerToken,
            generation: fence.generation,
            pending,
        });

        return pending;
    }

    /**
     * Acquire `WorkspaceAccess` and its post-await delivery fence for explicit owner `@` mention
     * expansion, or `undefined` when not eligible (returns `undefined` BEFORE provider acquisition
     * or network I/O for non-owners, stale grants, unavailable machines, or unsupported platforms).
     */
    remoteReadFenceForMention(id: ConversationId, user: User): RemoteReadFence | undefined {
        return this.#tryRemoteReadFence(id, user);
    }

    /** Acquire `WorkspaceAccess` for explicit owner `@` mention expansion, or `undefined`. */
    remoteAccessForMention(id: ConversationId, user: User): WorkspaceAccess | undefined {
        return this.#tryRemoteReadFence(id, user)?.access;
    }

    #remoteFileList(fence: RemoteReadFence): Promise<FileListing> {
        const { cwd, providerToken, generation, access } = fence;
        const kept = this.#remoteFiles.get(cwd);
        const now = Date.now();

        if (
            kept !== undefined &&
            kept.providerToken === providerToken &&
            kept.generation === generation &&
            now - kept.at < kept.freshFor
        ) {
            return kept.listing;
        }

        const entry: {
            at: number;
            freshFor: number;
            providerToken: symbol;
            generation: string;
            listing: Promise<FileListing>;
        } = {
            at: now,
            freshFor: Number.POSITIVE_INFINITY,
            providerToken,
            generation,
            listing: access
                .listFiles()
                .then(({ files, truncated }) => buildRemoteFileListing(files, truncated))
                .catch((error: unknown) => {
                    throw mapWorkspaceAccessError(error, "list");
                }),
        };

        this.#remoteFiles.delete(cwd);
        this.#remoteFiles.set(cwd, entry);

        while (this.#remoteFiles.size > REMOTE_FILES_KEPT) {
            this.#remoteFiles.delete(this.#remoteFiles.keys().next().value!);
        }

        entry.listing.then(
            () => {
                if (!fence.isCurrent()) {
                    if (this.#remoteFiles.get(cwd) === entry) {
                        this.#remoteFiles.delete(cwd);
                    }

                    return;
                }

                entry.freshFor = Math.min(
                    REMOTE_FILES_FRESH_MAX_MS,
                    Math.max(REMOTE_FILES_FRESH_MIN_MS, (Date.now() - now) * 10),
                );
                entry.at = Date.now();
            },
            () => {
                if (this.#remoteFiles.get(cwd) === entry) {
                    this.#remoteFiles.delete(cwd);
                }
            },
        );

        return entry.listing;
    }

    /**
     * The looks at what a conversation's folder changed that are under way, per reach (its folder only, or its
     * repository). Every tab that shows a session asks (the top bar's count), often together as Pi moves on; those that
     * ask while a look is under way share it, as each reads the new history for Pi's edits and runs git. One asked after
     * it ends looks again, so what it says is never older than the question.
     */
    readonly #changesUnderWay = new Map<string, Promise<Changes>>();

    /**
     * What Changes needs of each session's history (`editFacts`) and the newest entry it read, for the sessions looked
     * at last: entries never change, so a look reads only those added since, not the whole history each time.
     */
    readonly #edits = new Map<ConversationId, { last: number; entries: ClientEntry[] }>();

    /**
     * Where each folder's repository keeps its files, for a minute: views ask on every update. A folder in none is
     * asked about again after a few seconds, so one Pi has just run `git init` in shows its branch soon.
     */
    readonly #gitDirs = new Map<string, { gitDir: string | undefined; at: number }>();

    #gitDir(cwd: string): string | undefined {
        if (this.#app.workspaceScheme(cwd) !== undefined) {
            // View metadata has no local repository; explicit local Git actions stay guarded.
            return undefined;
        }

        const known = this.#gitDirs.get(cwd);

        if (
            known !== undefined &&
            Date.now() - known.at < (known.gitDir === undefined ? 5000 : 60_000)
        ) {
            return known.gitDir;
        }

        const gitDir = gitDirOf(cwd);

        this.#gitDirs.set(cwd, { gitDir, at: Date.now() });

        return gitDir;
    }

    /** Whether a folder is in a git repository. */
    inRepository(cwd: string): boolean {
        return this.#gitDir(cwd) !== undefined;
    }

    /** What a conversation's folder has checked out, for its view: its repository's HEAD file, read as it is now. */
    head(id: ConversationId): Head | undefined {
        const gitDir = this.#gitDir(this.#app.cwdOf(id));

        return gitDir === undefined ? undefined : headOf(gitDir);
    }

    /** The branches of a session's repository, for the branch sheet: for people who can steer, as Changes is. */
    async branches(id: ConversationId, user: User): Promise<Branches> {
        const cwd = this.#app.cwdOf(id);

        if (this.#app.workspaceScheme(cwd) !== undefined) {
            const fence = this.#requireRemoteRead(id, user);
            let result: Branches;

            try {
                result = await fence.access.gitBranches();
            } catch (error) {
                fence.assertCurrent();

                throw mapWorkspaceAccessError(error, "branches");
            }

            fence.assertCurrent();

            return result;
        }

        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteerIn(id, user);

        if (this.#gitDir(cwd) === undefined) {
            throw new HttpError(404, "This session's folder is not in a git repository.");
        }

        return branchesIn(cwd).catch((error: unknown) => {
            throw new HttpError(409, describe(error));
        });
    }

    /**
     * Bounded preflight for switching an eligible idle remote session to an existing local branch.
     * Pins `cwd`, `generation`, `repoId`, current `HEAD`, and the target branch commit.
     */
    async preflightRemoteSwitchBranch(
        id: ConversationId,
        user: User,
        nameInput: unknown,
    ): Promise<RemoteSwitchBranchPreflight> {
        const cwd = this.#app.cwdOf(id);

        if (this.#app.workspaceScheme(cwd) === undefined) {
            throw new HttpError(400, "Branch preflight is only used for remote workspaces.");
        }

        const name = typeof nameInput === "string" ? nameInput.trim() : "";

        if (name === "") {
            throw new HttpError(400, "Choose a local branch to switch to.");
        }

        const fence = await this.#requireRemoteWrite(id, user, "switchLocalBranch", "switch");
        let preflight: WorkspaceGitSwitchBranchPreflight;

        try {
            preflight = await fence.access.gitSwitchBranchPreflight!(name);
        } catch (error) {
            fence.assertCurrent();

            throw mapWorkspaceAccessError(error, "switch");
        }

        fence.assertCurrent();
        this.#assertRemoteIdle(id, "switch");

        if (!preflight.supported || preflight.pin === undefined) {
            return {
                supported: false,
                ...(preflight.reason === undefined ? {} : { reason: preflight.reason }),
                name: preflight.name,
                ...(preflight.currentHead === undefined
                    ? {}
                    : { currentHead: preflight.currentHead }),
            };
        }

        return {
            supported: true,
            name: preflight.name,
            ...(preflight.currentHead === undefined ? {} : { currentHead: preflight.currentHead }),
            ...(preflight.targetCommit === undefined
                ? {}
                : { targetCommit: preflight.targetCommit }),
            ...(preflight.targetSubject === undefined
                ? {}
                : { targetSubject: preflight.targetSubject }),
            ...(preflight.changedCount === undefined
                ? {}
                : { changedCount: preflight.changedCount }),
            pin: {
                ...preflight.pin,
                cwd: fence.cwd,
                generation: fence.generation,
            },
        };
    }

    /**
     * Switch a session's folder to another branch: one there already, a new one from what is checked out (`create`),
     * or a new one following a remote branch (`track`). For remote workspaces, only switching to an existing local
     * branch with a fresh pinned preflight confirmation is permitted, and only for the idle live owner/driver.
     */
    async switchBranch(
        id: ConversationId,
        user: User,
        request: { name?: unknown; create?: unknown; track?: unknown; confirm?: unknown },
    ): Promise<{ branch: string }> {
        const cwd = this.#app.cwdOf(id);

        if (this.#app.workspaceScheme(cwd) !== undefined) {
            if (request.create === true) {
                throw new HttpError(
                    400,
                    "Creating a new branch is not supported in remote workspaces.",
                );
            }

            if (request.track !== undefined) {
                throw new HttpError(
                    400,
                    "Tracking a remote branch is not supported in remote workspaces.",
                );
            }

            const name = typeof request.name === "string" ? request.name.trim() : "";

            if (name === "") {
                throw new HttpError(400, "Choose an existing local branch to switch to.");
            }

            const fence = await this.#requireRemoteWrite(id, user, "switchLocalBranch", "switch");
            const confirm = parseRemoteSwitchBranchConfirm(request.confirm, name);

            if (confirm.cwd !== fence.cwd) {
                this.#invalidateRemoteCaches(fence.cwd);

                throw new HttpError(
                    409,
                    "This session moved to a different folder. Refresh and confirm again.",
                );
            }

            if (confirm.generation !== fence.generation) {
                this.#invalidateRemoteCaches(fence.cwd);

                throw new HttpError(
                    409,
                    "The remote machine configuration or trust state changed. Refresh and confirm again.",
                );
            }

            const result = await this.#withRemoteMutationLock(id, fence.cwd, async () => {
                const assertSwitchCurrent = (): void => {
                    fence.assertCurrent();

                    if (
                        this.#app.workspaceWriteCapabilities(fence.cwd)?.switchLocalBranch !== true
                    ) {
                        this.#invalidateRemoteCaches(fence.cwd);

                        throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
                    }
                };

                // Recheck driver and idle right after acquiring lock.
                await this.#app.requireDriver(id, fence.liveUser);
                assertSwitchCurrent();
                this.#assertRemoteIdle(id, "switch");

                try {
                    return await fence.access.gitSwitchLocalBranch!({
                        pin: {
                            repoId: confirm.repoId,
                            headRef: confirm.headRef,
                            headSha: confirm.headSha,
                            branch: confirm.branch,
                            targetCommit: confirm.targetCommit,
                        },
                        beforeDispatch: () => {
                            assertSwitchCurrent();
                            this.#assertRemoteIdle(id, "switch");
                        },
                    });
                } catch (error) {
                    if (error instanceof HttpError) {
                        throw error;
                    }

                    throw mapWorkspaceAccessError(error, "switch");
                } finally {
                    this.#invalidateRemoteCaches(fence.cwd);
                    this.#forgetChanges(id);
                }
            });

            if (fence.isCurrent()) {
                this.#remoteHeads.set(`${id}:${fence.cwd}`, {
                    head: result.head,
                    at: Date.now(),
                    providerToken: fence.providerToken,
                    generation: fence.generation,
                });
            }

            this.#app.refreshViews();

            const from =
                result.previousBranch !== undefined ? ` from ${result.previousBranch}` : "";
            const what = `switched the branch${from} to ${result.branch}`;

            await this.#app.commands.note(id, fence.liveUser, what);
            await this.#app.collab.activity(id, fence.liveUser, what);

            return { branch: result.branch };
        }

        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteerIn(id, user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session.");
        }

        await this.#app.requireDriver(id, user);

        const track = typeof request.track === "string" ? request.track : undefined;
        const name =
            typeof request.name === "string" ? request.name.trim() : track && localName(track);

        if (track !== undefined && !(await isRemoteBranch(cwd, track))) {
            throw new HttpError(400, `${track} is not a remote branch here.`);
        }

        if (!name || !(await validBranchName(cwd, name))) {
            throw new HttpError(400, `${name ? `“${name}”` : "That"} cannot be a branch name.`);
        }

        if (this.#app.isBusy(id)) {
            throw new HttpError(
                409,
                "Pi is working here: wait for it, or stop it, before switching branches.",
            );
        }

        const before = this.head(id);

        await switchBranch(cwd, {
            name,
            create: request.create === true,
            ...(track ? { track } : {}),
        }).catch((error: unknown) => {
            throw new HttpError(409, describe(error));
        });
        const from = before !== undefined && "branch" in before ? ` from ${before.branch}` : "";
        const what =
            request.create === true || track !== undefined
                ? `made the branch ${name}${track ? `, following ${track},` : ""} and switched to it${from}`
                : `switched the branch${from} to ${name}`;

        await this.#app.commands.note(id, user, what);
        await this.#app.collab.activity(id, user, what);

        return { branch: name };
    }

    /** A folder to work in, as its whole path: a 404 when it is not there, so the folder picker can offer to make it. */
    checkDirectory(path: string): string {
        if (this.#app.workspaceScheme(path.trim()) !== undefined) {
            throw new HttpError(
                400,
                "Use the registered workspace resolver for remote workspace URIs.",
            );
        }

        const trimmed = path.trim();
        // On Windows, bare `D:` resolves to that drive's current folder rather than its root.
        const target =
            trimmed === ""
                ? "~"
                : process.platform === "win32" && /^[A-Za-z]:$/.test(trimmed)
                  ? `${trimmed}\\`
                  : trimmed;
        const absolute = resolve(expandHome(target));
        let found;

        try {
            found = statSync(absolute);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            if (code === "ENOTDIR") {
                throw new HttpError(400, `${absolute} is inside a file, not a folder.`);
            }

            if (code === "ELOOP") {
                throw new HttpError(400, `${absolute} is a link to nothing.`);
            }

            if (code !== "ENOENT") {
                throw new HttpError(400, `Could not open ${absolute}: ${describe(error)}`);
            }

            // Not there, unless it is a link to nowhere: that cannot be made a folder either.
            throw lstatSync(absolute, { throwIfNoEntry: false }) === undefined
                ? new HttpError(404, `${absolute} isn't there.`)
                : new HttpError(400, `${absolute} is a link to nothing.`);
        }

        if (!found.isDirectory()) {
            throw new HttpError(400, `${absolute} is a file, not a folder.`);
        }

        return absolute;
    }

    /**
     * Make a folder to start a session in or move one to, with any folders missing above it, for someone who may browse
     * folders (`/api/fs`): who can steer, and was not invited to one session. A folder already there is fine: it is the
     * one asked for. Returns its path.
     */
    makeFolder(user: User, path: string): string {
        this.#app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session.");
        }

        const written = path.trim();

        if (written === "" || written.includes("\0")) {
            throw new HttpError(400, "Name the folder to make.");
        }

        const expanded = expandHome(written);

        if (!isAbsolute(expanded)) {
            throw new HttpError(400, "Give the folder's whole path, from / or ~.");
        }

        const absolute = resolve(expanded);

        try {
            mkdirSync(absolute, { recursive: true });
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            // A file in the way, or a link that leads nowhere (or in a loop): the path cannot be a folder.
            throw new HttpError(
                409,
                code === "EEXIST" || code === "ENOTDIR"
                    ? `${absolute} is a file, or inside one.`
                    : code === "ENOENT" || code === "ELOOP"
                      ? `${absolute} is a broken link, or inside one.`
                      : `Could not make ${absolute}: ${describe(error)}`,
            );
        }

        // Made, or a folder already: either way it must be a folder now.
        return this.checkDirectory(absolute);
    }

    /** A path as a conversation means it: absolute, `~/…`, or relative to the conversation's working directory. */
    conversationPath(id: ConversationId, path: string): string {
        this.requireLocal(id);

        return resolve(this.#app.cwdOf(id), expandHome(path.trim()));
    }

    #policy(id: ConversationId, unrestrictedWorkspace: boolean) {
        const inherited = this.#app.sessionMeta(id)?.inheritedUploads;

        return filePolicy({
            dataDir: this.#app.dataDir,
            canonicalDataDir: this.#app.canonicalDataDir,
            managedStorage: this.#app.managedStorage,
            agentDir: getAgentDir(),
            cwd: this.#app.cwdOf(id),
            unrestrictedWorkspace,
            session: String(id),
            inherited,
            content: this.#app.sessionMeta(id)?.inheritedUploadContent,
            ancestors: new Set(
                (Array.isArray(inherited) && inherited.length > 0 ? this.#lineage(id) : []).map(
                    String,
                ),
            ),
        });
    }

    /** Can this source pass on a particular upload? No owner or workspace exception. The caller verifies issuance. */
    uploadGrant(
        id: ConversationId,
    ): (ref: string, issued?: UploadContent) => Promise<UploadContent | undefined> {
        if (
            this.#app.sessionMeta(id) === undefined ||
            this.#app.workspaceScheme(this.#app.cwdOf(id)) !== undefined
        ) {
            return async () => undefined;
        }

        return this.#policy(id, false).grant;
    }

    #requestPolicy(user: User, id: ConversationId) {
        this.#app.requireSee(user, id);
        this.requireLocal(id);

        if (this.#app.sessionMeta(this.#app.rootOf(id)) === undefined) {
            throw new HttpError(404, "No such session");
        }

        return user.role === "owner" && user.sessions === undefined
            ? undefined
            : this.#policy(id, user.role === "guest" && user.sessions === undefined);
    }

    /** The same path boundary applies to previews, downloads, the viewer and file mentions. Routes check their roles. */
    conversationFile(user: User, id: ConversationId, path: string): ReadableFile {
        return this.#file(id, path, this.#requestPolicy(user, id));
    }

    #file(
        id: ConversationId,
        path: string,
        policy: ReturnType<typeof filePolicy> | undefined,
    ): ReadableFile {
        // A listing returns literal names, including spaces. Read the same name that was authorized and displayed.
        const file = resolve(this.#app.cwdOf(id), expandHome(path));
        const result = policy === undefined ? file : policy.file(file);

        if (result === undefined) {
            throw new HttpError(404, "Image not found");
        }

        return result;
    }

    readableFile(user: User, id: ConversationId, path: string): ReadableFile {
        return this.conversationFile(user, id, path);
    }

    /** This session and the sessions it was forked from, nearest first. */
    #lineage(id: ConversationId): ConversationId[] {
        const lineage = new Set([id]);

        // A removed session in between still links its fork to the sessions before it (`session-cleanup.ts`).
        for (let from = this.#app.forkedFrom(id); from !== undefined;) {
            const parent = from.id as unknown as ConversationId;

            if (
                !Number.isSafeInteger(parent) ||
                Number(parent) <= 0 ||
                lineage.has(parent) ||
                !this.#app.knownForkParent(parent)
            ) {
                return [id];
            }

            lineage.add(parent);
            from = this.#app.forkedFrom(parent);
        }

        return [...lineage];
    }

    /** File mentions prune inaccessible directories and count only visible files. */
    async fileList(id: ConversationId, user: User): Promise<FileListing> {
        if (this.#app.workspaceScheme(this.#app.cwdOf(id)) !== undefined) {
            this.#assertRemoteReadAuthorized(id, user);
            await this.#app.conversation(id);
            const fence = this.#requireRemoteRead(id, user);
            let listing: FileListing;

            try {
                listing = await this.#remoteFileList(fence);
            } catch (error) {
                fence.assertCurrent();

                throw error;
            }

            fence.assertCurrent();

            return listing;
        }

        this.#app.requireSee(user, id);
        this.#app.requireSteerIn(id, user);
        await this.#app.conversation(id);

        return this.#files.get(this.#app.cwdOf(id), this.#requestPolicy(user, id));
    }

    /**
     * A file or folder for the viewer, as a person who can steer may load it through the session (`conversationFile`):
     * its text, or that it is an image, a folder's entries, or binary.
     */
    async viewFile(
        id: ConversationId,
        user: User,
        path: string,
    ): Promise<{ path: string; display: string } & FileView> {
        if (this.#app.workspaceScheme(this.#app.cwdOf(id)) !== undefined) {
            this.#assertRemoteReadAuthorized(id, user);
            await this.#app.conversation(id);
            const fence = this.#requireRemoteRead(id, user);
            let result: { path: string; display: string } & FileView;

            try {
                result = await fence.access.viewFile(path);
            } catch (error) {
                fence.assertCurrent();

                throw mapWorkspaceAccessError(error, "view");
            }

            fence.assertCurrent();

            return result;
        }

        this.#app.requireSee(user, id);
        this.#app.requireSteerIn(id, user);
        await this.#app.conversation(id);

        try {
            const policy = this.#requestPolicy(user, id);
            const file = this.#file(id, path, policy);
            const name = typeof file === "string" ? file : file.path;

            return {
                path: name,
                display: displayPath(name, this.#app.cwdOf(id)),
                ...(await viewFile(file, policy?.allow)),
            };
        } catch (error) {
            if (error instanceof HttpError && error.status !== 404) {
                throw error;
            }

            if (error instanceof HttpError || (error as NodeJS.ErrnoException).code === "ENOENT") {
                throw new HttpError(404, `${path} is not there.`);
            }

            throw new HttpError(409, describe(error));
        }
    }

    /**
     * Bounded preflight for reverting one changed file in an eligible idle remote session.
     * Pins `cwd`, `generation`, `repoId`, `HEAD`, and exact file identity before owner confirmation.
     */
    async preflightRemoteRevert(
        id: ConversationId,
        user: User,
        path: string,
    ): Promise<RemoteRevertPreflight> {
        const cwd = this.#app.cwdOf(id);

        if (this.#app.workspaceScheme(cwd) === undefined) {
            throw new HttpError(400, "Revert preflight is only used for remote workspaces.");
        }

        const fence = await this.#requireRemoteWrite(id, user, "revertChange", "revert");
        let preflight: WorkspaceGitRevertPreflight;

        try {
            preflight = await fence.access.gitRevertPreflight!(path);
        } catch (error) {
            fence.assertCurrent();

            throw mapWorkspaceAccessError(error, "revert");
        }

        fence.assertCurrent();
        this.#assertRemoteIdle(id, "revert");

        if (!preflight.supported || preflight.pin === undefined) {
            return {
                supported: false,
                ...(preflight.reason === undefined ? {} : { reason: preflight.reason }),
                path: preflight.path,
                ...(preflight.kind === undefined ? {} : { kind: preflight.kind }),
                ...(preflight.head === undefined ? {} : { head: preflight.head }),
            };
        }

        return {
            supported: true,
            path: preflight.path,
            ...(preflight.kind === undefined ? {} : { kind: preflight.kind }),
            ...(preflight.head === undefined ? {} : { head: preflight.head }),
            pin: {
                ...preflight.pin,
                cwd: fence.cwd,
                generation: fence.generation,
            },
        };
    }

    /**
     * Undo the uncommitted changes to one file of a session's repository. It changes files under Pi, so it takes the
     * right to drive and waits until Pi is not working; Pi is told, with its next message.
     * For remote workspaces, strictly requires live owner/driver, idle session, opted-in provider, and a fresh
     * pinned preflight confirmation for a tracked regular file in HEAD (deleting untracked/new files is refused).
     */
    async revertChange(
        id: ConversationId,
        user: User,
        path: string,
        confirm?: unknown,
    ): Promise<void> {
        const cwd = this.#app.cwdOf(id);

        if (this.#app.workspaceScheme(cwd) !== undefined) {
            const fence = await this.#requireRemoteWrite(id, user, "revertChange", "revert");
            const pin = parseRemoteRevertConfirm(confirm, path);

            if (pin.cwd !== fence.cwd) {
                this.#invalidateRemoteCaches(fence.cwd);

                throw new HttpError(
                    409,
                    "This session moved to a different folder. Refresh and confirm again.",
                );
            }

            if (pin.generation !== fence.generation) {
                this.#invalidateRemoteCaches(fence.cwd);

                throw new HttpError(
                    409,
                    "The remote machine configuration or trust state changed. Refresh and confirm again.",
                );
            }

            const result = await this.#withRemoteMutationLock(id, fence.cwd, async () => {
                const assertRevertCurrent = (): void => {
                    fence.assertCurrent();

                    if (this.#app.workspaceWriteCapabilities(fence.cwd)?.revertChange !== true) {
                        this.#invalidateRemoteCaches(fence.cwd);

                        throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
                    }
                };

                await this.#app.requireDriver(id, fence.liveUser);
                assertRevertCurrent();
                this.#assertRemoteIdle(id, "revert");

                try {
                    return await fence.access.gitRevertChange!({
                        pin: {
                            repoId: pin.repoId,
                            headRef: pin.headRef,
                            headSha: pin.headSha,
                            path: pin.path,
                            statusCode: pin.statusCode,
                            kind: pin.kind,
                            headBlob: pin.headBlob,
                            indexBlob: pin.indexBlob,
                            worktreeVersion: pin.worktreeVersion,
                            worktreeSha256: pin.worktreeSha256,
                        },
                        beforeDispatch: () => {
                            assertRevertCurrent();
                            this.#assertRemoteIdle(id, "revert");
                        },
                    });
                } catch (error) {
                    if (error instanceof HttpError) {
                        throw error;
                    }

                    throw mapWorkspaceAccessError(error, "revert");
                } finally {
                    this.#invalidateRemoteCaches(fence.cwd);
                    this.#forgetChanges(id);
                }
            });

            const what = `undid the uncommitted changes to ${result.path}`;

            await this.#app.commands.note(id, fence.liveUser, what);
            await this.#app.collab.activity(id, fence.liveUser, what);

            return;
        }

        this.#app.requireSee(user, id);
        this.requireLocal(id);
        await this.#app.requireDriver(id, user);

        if (this.#app.isBusy(id)) {
            throw new HttpError(
                409,
                "Pi is working here: wait for it, or stop it, before undoing a file.",
            );
        }

        const kind = await revertFile(this.#app.cwdOf(id), path, user.sessions !== undefined).catch(
            (error: unknown) => {
                throw new HttpError(409, describe(error));
            },
        );
        const what =
            kind === "new" || kind === "added"
                ? `deleted ${path}, which was new since the last commit`
                : `undid the uncommitted changes to ${path}`;

        this.#forgetChanges(id);
        await this.#app.commands.note(id, user, what);
        await this.#app.collab.activity(id, user, what);
    }

    /** What changed in a session's folder: Pi's edits, and the uncommitted changes of its git repository. */
    async changes(id: ConversationId, user: User): Promise<Changes> {
        if (this.#app.workspaceScheme(this.#app.cwdOf(id)) !== undefined) {
            const fence = this.#requireRemoteRead(id, user);
            const key = `remote:${id}:${fence.cwd}:${fence.liveUser.id}`;
            const underWay = this.#remoteChangesUnderWay.get(key);
            let pending: Promise<Changes>;

            if (
                underWay !== undefined &&
                underWay.providerToken === fence.providerToken &&
                underWay.generation === fence.generation
            ) {
                pending = underWay.pending;
            } else {
                const created = (async (): Promise<Changes> => {
                    try {
                        const [gitChanges, entries] = await Promise.all([
                            fence.access.gitChanges(),
                            this.#editEntries(id),
                        ]);
                        const repoRoot = gitChanges.repo?.root;
                        const remoteRoot = gitChanges.root ?? repoRoot;
                        const edits =
                            remoteRoot === undefined
                                ? new Map<string, number>()
                                : remotePiEdits(entries, remoteRoot);

                        if (repoRoot === undefined) {
                            const piOnly =
                                remoteRoot === undefined
                                    ? []
                                    : [...edits]
                                          .filter(([abs]) => abs !== remoteRoot)
                                          .map(([abs, entryId]) => ({
                                              path: posix.relative(remoteRoot, abs),
                                              entryId,
                                          }));

                            return {
                                files: [],
                                more: 0,
                                piOnly,
                            };
                        }

                        const files: ChangedFile[] = gitChanges.files.map((file) => {
                            const abs = posix.join(repoRoot, file.path);

                            return {
                                path: file.path,
                                kind: file.kind,
                                ...(file.added === undefined ? {} : { added: file.added }),
                                ...(file.removed === undefined ? {} : { removed: file.removed }),
                                byPi: edits.has(abs),
                                ...(file.version === undefined ? {} : { version: file.version }),
                            };
                        });
                        const shown = new Set(files.map((file) => posix.join(repoRoot, file.path)));
                        const piOnly = [...edits]
                            .filter(([abs]) => !shown.has(abs) && abs !== repoRoot)
                            .map(([abs, entryId]) => ({
                                path: posix.relative(repoRoot, abs),
                                entryId,
                            }));

                        return {
                            repo: {
                                root: repoRoot,
                                ...(gitChanges.repo?.branch === undefined
                                    ? {}
                                    : { branch: gitChanges.repo.branch }),
                                ...(gitChanges.repo?.head === undefined
                                    ? {}
                                    : { head: gitChanges.repo.head }),
                            },
                            files,
                            more: gitChanges.more,
                            piOnly,
                        };
                    } catch (error) {
                        throw mapWorkspaceAccessError(error, "changes");
                    }
                })().finally(() => {
                    if (this.#remoteChangesUnderWay.get(key)?.pending === created) {
                        this.#remoteChangesUnderWay.delete(key);
                    }
                });

                this.#remoteChangesUnderWay.set(key, {
                    providerToken: fence.providerToken,
                    generation: fence.generation,
                    pending: created,
                });
                pending = created;
            }

            let result: Changes;

            try {
                result = await pending;
            } catch (error) {
                fence.assertCurrent();

                throw error;
            }

            fence.assertCurrent();

            return result;
        }

        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteerIn(id, user);

        // Someone invited to this session only sees the files in its folder, here as in `conversationFile`.
        const onlyHere = user.sessions !== undefined;
        const key = `${id}:${onlyHere}`;
        const underWay = this.#changesUnderWay.get(key);

        if (underWay !== undefined) {
            return underWay;
        }

        const pending = (async () =>
            changesIn(this.#app.cwdOf(id), await this.#editEntries(id), onlyHere))().finally(() => {
            if (this.#changesUnderWay.get(key) === pending) {
                this.#changesUnderWay.delete(key);
            }
        });

        this.#changesUnderWay.set(key, pending);

        return pending;
    }

    /** A session's history as far as Changes reads it, oldest first, read from storage since the last look. */
    async #editEntries(id: ConversationId): Promise<ClientEntry[]> {
        const read = await this.#app.transcripts.entriesAfter(
            id,
            this.#edits.get(id)?.last ?? 0,
            false,
        );
        // Another look may have read some of them meanwhile: keep each entry once, in order.
        const known = this.#edits.get(id) ?? { last: 0, entries: [] };
        const added = read.entries.flatMap((entry) => {
            const facts = entry.id > known.last ? editFacts(entry) : undefined;

            return facts === undefined ? [] : [facts];
        });
        const next = {
            last: Math.max(known.last, read.last),
            entries: added.length === 0 ? known.entries : [...known.entries, ...added],
        };

        this.#edits.delete(id);
        this.#edits.set(id, next);

        if (this.#edits.size > EDITS_KEPT) {
            this.#edits.delete(this.#edits.keys().next().value!);
        }

        return next.entries;
    }

    /** Looks under way began before a file was undone: one asked from now on looks again. */
    #forgetChanges(id: ConversationId): void {
        this.#changesUnderWay.delete(`${id}:true`);
        this.#changesUnderWay.delete(`${id}:false`);
    }

    /** The diff of one changed file in a session's repository. */
    async changeDiff(id: ConversationId, user: User, path: string): Promise<string> {
        if (this.#app.workspaceScheme(this.#app.cwdOf(id)) !== undefined) {
            const fence = this.#requireRemoteRead(id, user);
            let diff: string;

            try {
                diff = await fence.access.gitDiff(path);
            } catch (error) {
                fence.assertCurrent();

                throw mapWorkspaceAccessError(error, "diff");
            }

            fence.assertCurrent();

            return diff;
        }

        this.#app.requireSee(user, id);
        this.requireLocal(id);
        this.#app.requireSteerIn(id, user);

        try {
            return await diffOf(this.#app.cwdOf(id), path, user.sessions !== undefined);
        } catch (error) {
            throw new HttpError(404, describe(error));
        }
    }

    uploadDirectory(id: ConversationId): string {
        return uploadDirectory(this.#app, id);
    }
}
