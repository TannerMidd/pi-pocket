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
import { displayPath, expandHome } from "./paths.ts";
import type { ClientEntry } from "./projection.ts";
import {
    isInsidePosixRoot,
    isPortableSecretPath,
    type WorkspaceAccess,
    WorkspaceAccessError,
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
    readonly access: WorkspaceAccess;
    /** Throw a redacted HttpError (403/404/409/400) and invalidate caches if no longer valid. */
    assertCurrent(): void;
    /** Non-throwing validity check for background refreshes and `@` mention expansion. */
    isCurrent(): boolean;
}

function mapWorkspaceAccessError(
    error: unknown,
    operation: "list" | "view" | "changes" | "diff" | "branches",
): HttpError {
    if (error instanceof HttpError) {
        return error;
    }

    if (error instanceof WorkspaceAccessError) {
        switch (error.code) {
            case "unsupported_platform":
                return new HttpError(
                    400,
                    "Read-only workspace access is not supported for this remote platform.",
                );
            case "invalid_path":
                return new HttpError(400, "That path cannot be accessed in this remote workspace.");
            case "not_directory":
                return new HttpError(400, "That path is not a folder.");
            case "is_directory":
                return new HttpError(400, "That path is a folder, not a file.");
            case "forbidden":
                return new HttpError(403, "Access to that file is not permitted.");
            case "not_found":
                return new HttpError(
                    404,
                    operation === "diff"
                        ? "That file has no uncommitted changes."
                        : "That file or folder is not there.",
                );
            case "not_repository":
                return new HttpError(404, "This session's folder is not in a git repository.");
            case "limit_exceeded":
                return new HttpError(409, "The remote workspace response exceeded safety limits.");
            case "git_unsafe":
                return new HttpError(409, "Remote Git inspection was refused for safety.");
            case "timeout":
                return new HttpError(504, "The remote workspace operation timed out.");
            case "aborted":
                return new HttpError(409, "The remote workspace operation was cancelled.");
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

export class Workspace {
    readonly #app: PocketApp;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** The files in each folder, for `@` mentions. */
    readonly #files = new FileLists();
    /** Short-TTL remote file listings, strictly gated behind live owner auth + availability. */
    readonly #remoteFiles = new Map<
        string,
        { at: number; freshFor: number; providerToken: symbol; listing: Promise<FileListing> }
    >();
    /** Short-TTL remote Git HEAD cache, strictly gated behind live owner auth + availability. */
    readonly #remoteHeads = new Map<
        string,
        { head: Head | null; at: number; providerToken: symbol }
    >();
    readonly #remoteHeadUnderWay = new Map<
        string,
        {
            providerToken: symbol;
            pending: Promise<{
                readonly changed: boolean;
                readonly head: Head | null;
                readonly invalidated?: boolean;
            }>;
        }
    >();
    readonly #remoteChangesUnderWay = new Map<
        string,
        { providerToken: symbol; pending: Promise<Changes> }
    >();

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
                this.#app.workspaceProviderToken(cwd) !== providerToken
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

        if (providerToken === undefined) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
        }

        const access = this.#app.workspaceAccess(cwd);

        if (access === undefined) {
            this.#invalidateRemoteCaches(cwd);

            throw new HttpError(409, REMOTE_WORKSPACE_UNAVAILABLE_MESSAGE);
        }

        return this.#buildRemoteReadFence(id, user, cwd, liveUser, providerToken, access);
    }

    /** Non-throwing fence acquisition for background head refresh and `@` mention expansion. */
    #tryRemoteReadFence(id: ConversationId, user: User): RemoteReadFence | undefined {
        if (this.remoteReadCapabilities(id, user) === undefined) {
            return undefined;
        }

        const cwd = this.#app.cwdOf(id);
        const liveUser = this.#app.config.userById(user.id);
        const providerToken = this.#app.workspaceProviderToken(cwd);

        if (liveUser === undefined || providerToken === undefined) {
            return undefined;
        }

        const access = this.#app.workspaceAccess(cwd);

        if (access === undefined) {
            this.#invalidateRemoteCaches(cwd);

            return undefined;
        }

        return this.#buildRemoteReadFence(id, user, cwd, liveUser, providerToken, access);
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
        const key = `${id}:${cwd}`;
        const entry = this.#remoteHeads.get(key);

        if (entry === undefined) {
            return undefined;
        }

        if (providerToken === undefined || entry.providerToken !== providerToken) {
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

        if (providerToken === undefined) {
            return undefined;
        }

        const key = `${id}:${cwd}`;
        const existing = this.#remoteHeads.get(key);

        if (
            options?.force !== true &&
            existing !== undefined &&
            existing.providerToken === providerToken &&
            Date.now() - existing.at < REMOTE_HEAD_TTL_MS
        ) {
            return { changed: false, head: existing.head };
        }

        const underWay = this.#remoteHeadUnderWay.get(key);

        if (underWay !== undefined && underWay.providerToken === providerToken) {
            const shared = await underWay.pending;

            if (
                this.remoteReadCapabilities(id, user) === undefined ||
                this.#app.cwdOf(id) !== cwd ||
                this.#app.workspaceProviderToken(cwd) !== providerToken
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

        this.#remoteHeadUnderWay.set(key, { providerToken: fence.providerToken, pending });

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
        const { cwd, providerToken, access } = fence;
        const kept = this.#remoteFiles.get(cwd);
        const now = Date.now();

        if (
            kept !== undefined &&
            kept.providerToken === providerToken &&
            now - kept.at < kept.freshFor
        ) {
            return kept.listing;
        }

        const entry: {
            at: number;
            freshFor: number;
            providerToken: symbol;
            listing: Promise<FileListing>;
        } = {
            at: now,
            freshFor: Number.POSITIVE_INFINITY,
            providerToken,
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
     * Switch a session's folder to another branch: one there already, a new one from what is checked out (`create`),
     * or a new one following a remote branch (`track`). It changes the files under Pi, so as with moving the session to
     * another folder it takes the right to drive, someone not invited to one session only, and Pi not working; Pi is
     * told with its next message.
     */
    async switchBranch(
        id: ConversationId,
        user: User,
        request: { name?: unknown; create?: unknown; track?: unknown },
    ): Promise<{ branch: string }> {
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
        const cwd = this.#app.cwdOf(id);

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
     * Undo the uncommitted changes to one file of a session's repository. It changes files under Pi, so it takes the
     * right to drive and waits until Pi is not working; Pi is told, with its next message.
     */
    async revertChange(id: ConversationId, user: User, path: string): Promise<void> {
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

            if (underWay !== undefined && underWay.providerToken === fence.providerToken) {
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
