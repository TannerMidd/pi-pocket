/**
 * Removing a session takes it out of the app and deletes Pocket's own files (worktree, uploads, background logs, and
 * artifacts) through normal Pi Durable commits — never mutating SQLite behind a live `Harness`. `pocket.deleted`
 * records each removed session; when the owner explicitly schedules a database purge (`pending-purge.json`), the next
 * startup runs `runStartupPurgeIfScheduled()` BEFORE Pi Durable opens `SqliteStorage`/`Harness` so purged rows can
 * never desynchronize Pi Durable's in-memory caches.
 */
import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, opendir, rmdir, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { retireArtifacts, startAssetSweep } from "./artifacts.ts";
import { isLiveBackgroundTask } from "./background.ts";
import {
    ArtifactSharesDoc,
    DeletedDoc,
    HooksDoc,
    MemoryDoc,
    PublicLinksDoc,
    type RemovedSession,
    RepoWatchesDoc,
    type SessionMeta,
    SessionsDoc,
} from "./docs.ts";
import { describe, HttpError } from "./errors.ts";
import { SharingDoc } from "./sharing-docs.ts";
import { folders } from "./folders.ts";
import { git } from "./git.ts";
import type { ManagedFolderProof } from "./managed-storage.ts";
import { sessionKey } from "./memory.ts";
import { isEnvFile } from "./secrets.ts";
import {
    checkCompactSpace,
    clearPendingPurge,
    databaseStats,
    durableNextSeq,
    estimateConversationBytesMap,
    readLastPurge,
    readPendingPurge,
    writeLastPurge,
    writePendingPurge,
} from "./sqlite-purge.ts";
import {
    type AutoCleanupOutcome,
    type AutoCleanupPreview,
    type AutoCleanupStatus,
    WorktreeAutoCleanup,
} from "./worktree-auto-cleanup.ts";
import { scanWorktreeInventory, type WorktreeInventory } from "./worktree-inventory.ts";
import { inWorktree, removeWorktree, type Worktree } from "./worktrees.ts";

const context = BACKGROUND_CONTEXT;

const ENV_STAYS = "Its worktree has an env file that git ignores. Move or delete it first.";
const NO_ELIGIBLE_HEIR =
    "Another session still points to this worktree and cannot take ownership of it. Remove or move that session first.";

function canInheritWorktree(meta: SessionMeta): boolean {
    return meta.worktree === undefined && meta.worktreeReleased === undefined;
}

function hasPendingWorktreeRelease(meta: SessionMeta): boolean {
    return (
        meta.worktreeReleased?.state === "releasing" ||
        (meta.worktree !== undefined && meta.worktreeReleased !== undefined)
    );
}

/** The most files a size counts in one folder tree: a huge one shows as at least that much. */
const MAX_COUNTED = 200_000;

export const MAX_SESSIONS = 500;

/** `env`: an env file that git ignores, which `git worktree remove` would delete. Only `clean` goes. */
export type WorktreeState = "clean" | "changes" | "shared" | "busy" | "background" | "env";

export type SessionPlan = {
    id: number;
    title: string;
    updatedAt: number;
    archived: boolean;
    blocked?: string;
    worktree?: { path: string; branch: string; bytes: number; state: WorktreeState };
    uploads: UploadEstimate;
    logs: number;
    /** Approximate bytes used by this session's transcript and documents in `pocket.sqlite`. */
    dbBytes: number;
    ends: {
        schedules: number;
        background: number;
        prWatch: boolean;
        hooks: number;
        repoWatches: number;
        shares: number;
        links: number;
        lessons: number;
    };
};

type UploadEstimate = {
    bytes: number;
    removableBytes: number;
    retainedBytes: number;
    kept: boolean;
};

function noUploads(): UploadEstimate {
    return { bytes: 0, removableBytes: 0, retainedBytes: 0, kept: false };
}

export type CleanupOutcome = { id: number; done: boolean; why?: string; bytes?: number };

export type ScheduledPurgeSummary = {
    sessions: number;
    compact: boolean;
    requestedAt: number;
};

export type LastPurgeSummary = {
    completedAt: number;
    purgedSessions: number;
    keptForForks: number;
    compacted: boolean;
    freedBytes: number;
    afterBytes: number;
    error?: string;
};

export type StorageStatus = {
    fileBytes: number;
    freeBytes: number;
    availableBytes: number;
    estimatedCompactBytes: number;
    largeDatabase: boolean;
    pendingPurge: number;
    retainedByForks: number;
    scheduledPurge: ScheduledPurgeSummary | null;
    lastPurge: LastPurgeSummary | null;
};

export type RemoveResult = {
    outcomes: CleanupOutcome[];
};

export type CleanupJobPhase = "removing" | "releasing" | "done" | "failed";

export type CleanupJob = {
    id: string;
    kind: "remove";
    phase: CleanupJobPhase;
    detail: string;
    completed: number;
    total: number;
    removedCount: number;
    failedCount: number;
    firstError?: string;
    fileBytesFreed: number;
    startedAt: number;
    finishedAt?: number;
    error?: string;
};

const yieldTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Whether anything is at `path`: a folder, a file, or a link, even a broken one. */
async function present(path: string): Promise<boolean> {
    // Only a path that is not there is gone; one that cannot be read may still hold something.
    return folders.read(path, "lstat", path).then(
        (found) => found !== undefined,
        () => true,
    );
}

/** Links not followed; 0 when it is not there. */
async function sizeOf(path: string): Promise<number> {
    let bytes = 0;
    let counted = 0;

    const walk = async (folder: string): Promise<void> => {
        let dir;

        try {
            dir = await opendir(folder);
        } catch {
            return;
        }

        for await (const entry of dir) {
            if (++counted > MAX_COUNTED) {
                return;
            }

            const full = join(folder, entry.name);

            if (entry.isDirectory()) {
                await walk(full);
            } else {
                bytes += (await lstat(full).catch(() => undefined))?.size ?? 0;
            }
        }
    };

    const top = await lstat(path).catch(() => undefined);

    if (top === undefined) {
        return 0;
    }

    if (!top.isDirectory()) {
        return top.size;
    }

    await walk(path);

    return bytes;
}

/**
 * Whether a worktree holds an env file (`.env`, `prod.env`) that git ignores, also inside an ignored folder:
 * `git worktree remove` deletes such files with no word. Other ignored files (`dist`) do not count, and `node_modules`
 * folders are not read. A worktree with more ignored files than `MAX_COUNTED` counts as having one.
 */
async function hasIgnoredEnv(path: string): Promise<boolean> {
    const listed = await git(path, ["status", "--porcelain", "-z", "--ignored"]);
    let counted = 0;

    const walk = async (folder: string): Promise<boolean> => {
        let dir;

        try {
            dir = await opendir(folder);
        } catch {
            return false;
        }

        for await (const entry of dir) {
            // Too many to read them all: one may still be there, so the worktree stays, as for a git error.
            if (++counted > MAX_COUNTED) {
                return true;
            }

            if (isEnvFile(entry.name)) {
                return true;
            }

            if (
                entry.isDirectory() &&
                entry.name !== "node_modules" &&
                (await walk(join(folder, entry.name)))
            ) {
                return true;
            }
        }

        return false;
    };

    for (const entry of listed.split("\0")) {
        if (!entry.startsWith("!! ")) {
            continue;
        }

        const name = entry.slice(3);

        // A package's own files: an install puts them back, and they are most of the files.
        if (name.endsWith("/") && basename(name) === "node_modules") {
            continue;
        }

        if (name.endsWith("/") ? await walk(join(path, name)) : isEnvFile(basename(name))) {
            return true;
        }
    }

    return false;
}

type UploadHold = "all" | Set<string> | undefined;
type UploadRetention = (owner: number) => UploadHold;

function validId(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Retention is not authorization. A damaged catalogue must not grant reads or lose files. */
function uploadRetention(
    sessions: Record<string, SessionMeta> | undefined,
    deleted: Record<string, RemovedSession>,
    leaving: ReadonlySet<number>,
): UploadRetention {
    const holds = new Map<number, Exclude<UploadHold, undefined>>();
    let unknownOwner = sessions === undefined;

    for (const [key, meta] of Object.entries(sessions ?? {})) {
        if (leaving.has(Number(key))) {
            continue;
        }

        holds.set(Number(key), "all");

        if (meta.forkedFrom === undefined && meta.inheritedUploads === undefined) {
            continue;
        }

        const ancestors = new Set<number>();
        let uncertain = !Array.isArray(meta.inheritedUploads);
        let link = meta.forkedFrom;

        while (link !== undefined) {
            if (!validId(link?.id) || ancestors.has(link.id)) {
                unknownOwner = true;
                uncertain = true;
                break;
            }

            ancestors.add(link.id);
            const source = sessions?.[String(link.id)] ?? deleted[String(link.id)];

            if (source === undefined) {
                // A missing record can hide an earlier source whose ID we cannot recover.
                unknownOwner = true;
                uncertain = true;
                break;
            }

            link = source.forkedFrom;
        }

        for (const ref of Array.isArray(meta.inheritedUploads) ? meta.inheritedUploads : []) {
            const match = typeof ref === "string" && /^([1-9]\d*)\/([^/\\\x00-\x1f]+)$/u.exec(ref);
            const owner = match ? Number(match[1]) : NaN;

            if (!match || !validId(owner) || match[2] === "." || match[2] === "..") {
                uncertain = true;
                // A damaged name can still identify a source outside the surviving lineage.
                const source = typeof ref === "string" ? Number(ref.split("/", 1)[0]) : NaN;

                if (validId(source)) {
                    ancestors.add(source);
                }

                continue;
            }

            if (!ancestors.has(owner)) {
                uncertain = true;
                ancestors.add(owner);
            }

            const names = holds.get(owner) ?? new Set<string>();

            if (names !== "all") {
                names.add(match[2]!);
                holds.set(owner, names);
            }
        }

        if (uncertain) {
            unknownOwner ||= ancestors.size === 0;

            for (const owner of ancestors) {
                holds.set(owner, "all");
            }
        }
    }

    return (owner) => (unknownOwner ? "all" : holds.get(owner));
}

export class SessionCleanup {
    readonly #app: PocketApp;
    #resuming: Promise<void> | undefined;
    #job: CleanupJob | undefined;
    #manualOps = 0;
    readonly autoWorktreeCleanup: WorktreeAutoCleanup;

    constructor(app: PocketApp) {
        this.#app = app;
        this.autoWorktreeCleanup = new WorktreeAutoCleanup(
            app,
            () => this.#isJobRunning() || this.#manualOps > 0,
        );
    }

    async worktreeInventory(userId: string, signal?: AbortSignal): Promise<WorktreeInventory> {
        this.#requireOwner(userId);
        await this.#resuming?.catch(() => undefined);

        await this.#app.lookAtFolders();

        return scanWorktreeInventory(this.#app, { signal });
    }

    oldReleasesNotice(
        ...args: Parameters<WorktreeAutoCleanup["oldReleasesNotice"]>
    ): ReturnType<WorktreeAutoCleanup["oldReleasesNotice"]> {
        return this.autoWorktreeCleanup.oldReleasesNotice(...args);
    }

    startOldReleases(userId: string): Promise<void> {
        return this.autoWorktreeCleanup.startOldReleases(userId);
    }

    closeOldReleasesNotice(userId: string): void {
        this.autoWorktreeCleanup.closeOldReleasesNotice(userId);
    }

    deleteKeptBranch(userId: string, sessionId: unknown, commit: unknown): Promise<void> {
        return this.autoWorktreeCleanup.deleteKeptBranch(userId, sessionId, commit);
    }

    autoWorktreeCleanupStatus(userId: string): AutoCleanupStatus {
        return this.autoWorktreeCleanup.status(userId);
    }

    setAutoWorktreeCleanup(
        userId: string,
        patch: { enabled?: unknown; idleDays?: unknown },
    ): AutoCleanupStatus {
        return this.autoWorktreeCleanup.configure(userId, patch);
    }

    async previewAutoWorktreeCleanup(
        userId: string,
        idleDays?: unknown,
        signal?: AbortSignal,
    ): Promise<AutoCleanupPreview> {
        await this.#resuming?.catch(() => undefined);

        await this.#app.lookAtFolders();

        return this.autoWorktreeCleanup.preview(userId, idleDays, signal);
    }

    runAutoWorktreeCleanup(
        trigger: "scheduled" | "manual" = "scheduled",
        options?: { now?: number },
    ): Promise<AutoCleanupOutcome | null> {
        return this.autoWorktreeCleanup.runSweep(trigger, options);
    }

    close(): Promise<void> {
        return this.autoWorktreeCleanup.close();
    }

    /** Current or most recent background cleanup/compaction job, for live progress polling. */
    jobStatus(userId: string): CleanupJob | null {
        this.#requireOwner(userId);

        return this.#job === undefined ? null : { ...this.#job };
    }

    #isJobRunning(): boolean {
        return (
            this.#job !== undefined && this.#job.phase !== "done" && this.#job.phase !== "failed"
        );
    }

    #requireOwner(userId: string): void {
        if (this.#app.config.userById(userId)?.role !== "owner") {
            throw new HttpError(403, "Only the owner can clean up sessions.");
        }
    }

    #ids(ids: readonly unknown[]): ConversationId[] {
        if (!Array.isArray(ids) || ids.length > MAX_SESSIONS) {
            throw new HttpError(400, `Name 1 to ${MAX_SESSIONS} sessions.`);
        }

        return [...new Set(ids)].map((id) => {
            if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
                throw new HttpError(400, "A session id is a number.");
            }

            return id as unknown as ConversationId;
        });
    }

    async #retention(leaving: ReadonlySet<number>): Promise<UploadRetention> {
        const sessions = await this.#app.harness.snapshot(SessionsDoc, context);
        const deleted = await this.#app.harness.snapshot(DeletedDoc, context);

        return uploadRetention(sessions?.items, deleted?.items ?? {}, leaving);
    }

    /** The plan and sweep use the same classification. An unknown layout stays, even without known readers. */
    async #flatFiles(
        store: "uploads" | "background",
        id: number,
        hold: UploadHold,
        sweep?: { proof: ManagedFolderProof | undefined; removed(bytes: number): void },
    ): Promise<UploadEstimate> {
        const result = noUploads();
        const storage = this.#app.managedStorage;
        const checkedFolder = () =>
            sweep === undefined
                ? storage.folder(store, String(id))
                : storage.verifiedFolder(store, String(id), sweep.proof);
        const folder = checkedFolder();

        if (folder === undefined) {
            return result;
        }

        const keepAll = async () => {
            if (checkedFolder() !== folder) {
                throw new Error("The managed folder changed.");
            }

            result.kept = true;

            if (sweep === undefined) {
                result.bytes = result.retainedBytes = await sizeOf(folder);
            }

            return result;
        };

        if (hold === "all") {
            return keepAll();
        }

        const entries = new Map<string, Pick<BigIntStats, "size" | "dev" | "ino" | "ctimeNs">>();
        const dir = await opendir(folder);

        for await (const entry of dir) {
            if (!entry.isFile() || entries.size >= MAX_COUNTED) {
                return keepAll();
            }

            const stat = await lstat(join(folder, entry.name), { bigint: true });

            if (!stat.isFile() || !stat.ino || stat.nlink !== 1n) {
                return keepAll();
            }

            const { size, dev, ino, ctimeNs } = stat;

            entries.set(entry.name, { size, dev, ino, ctimeNs });
        }

        if (hold !== undefined && [...hold].some((name) => !entries.has(name))) {
            return keepAll();
        }

        result.kept = hold !== undefined;

        for (const [name, stat] of entries) {
            const size = Number(stat.size);

            result.bytes += size;

            if (hold?.has(name)) {
                result.retainedBytes += size;
            } else {
                result.removableBytes += size;

                if (sweep !== undefined) {
                    const path = join(folder, name);
                    const current = await lstat(path, { bigint: true });

                    if (
                        checkedFolder() !== folder ||
                        current.dev !== stat.dev ||
                        current.ino !== stat.ino ||
                        current.ctimeNs !== stat.ctimeNs
                    ) {
                        throw new Error("The file changed during cleanup.");
                    }

                    await unlink(path);
                    sweep.removed(size);
                }
            }
        }

        if (sweep !== undefined && !result.kept) {
            if (checkedFolder() !== folder) {
                throw new Error("The managed folder changed.");
            }

            await rmdir(folder);
        }

        return result;
    }

    /** Sessions outside `leaving` that work in `worktree` (a fork without one of its own), oldest first. */
    #sharers(
        items: Record<string, SessionMeta>,
        worktree: Worktree,
        leaving: ReadonlySet<number>,
    ): [string, SessionMeta][] {
        return Object.entries(items)
            .filter(
                ([key, other]) =>
                    !leaving.has(Number(key)) &&
                    other.pip === undefined &&
                    [other.cwd, this.#app.cwdOf(Number(key) as unknown as ConversationId)].some(
                        (cwd) => cwd !== undefined && inWorktree(worktree, cwd),
                    ),
            )
            .sort(([a, x], [b, y]) => x.createdAt - y.createdAt || Number(a) - Number(b));
    }

    async #worktreeFolder(worktree: Worktree): Promise<string | undefined> {
        await this.#app.managedStorage.look(worktree.path);

        return this.#app.managedStorage.worktreeFolder(worktree.path);
    }

    async #worktree(
        id: ConversationId,
        worktree: Worktree,
        backgroundBlocked = false,
    ): Promise<SessionPlan["worktree"]> {
        if ((await this.#worktreeFolder(worktree)) === undefined) {
            return undefined;
        }

        const app = this.#app;
        const inside = (cwd: string) => inWorktree(worktree, cwd);
        const mine = new Set(app.conversationsOf(id).map(Number));
        let state: WorktreeState = "clean";

        if (app.busyConversations().some((busy) => inside(app.cwdOf(busy)))) {
            state = "busy";
        } else if (
            app
                .sessions()
                .some(
                    (session) =>
                        !mine.has(session.id) &&
                        inside(app.cwdOf(session.id as unknown as ConversationId)),
                )
        ) {
            state = "shared";
        } else {
            const status = await git(worktree.path, ["status", "--porcelain"]);

            if (status.trim() !== "") {
                state = "changes";
            } else if (await hasIgnoredEnv(worktree.path).catch(() => true)) {
                state = "env";
            } else if (backgroundBlocked) {
                state = "background";
            }
        }

        return {
            path: worktree.path,
            branch: worktree.branch,
            bytes: await sizeOf(worktree.path),
            state,
        };
    }

    async #plan(
        id: ConversationId,
        docs: {
            hooks: { target: number }[];
            watches: { target: number }[];
            shares: { conversation: string }[];
            links: { conversation?: number }[];
            lessons: { project?: string }[];
        },
        options: { fast?: boolean; dbBytesByConversation?: ReadonlyMap<number, number> } = {},
    ): Promise<SessionPlan | undefined> {
        const app = this.#app;
        const meta = app.sessionMeta(id);

        if (meta === undefined || meta.pip !== undefined) {
            return undefined;
        }

        const tree = app.conversationsOf(id);
        const numbers = new Set(tree.map(Number));
        let schedules = 0;
        let background = 0;
        let backgroundUncertain = false;
        let logs = 0;

        if (options.fast !== true) {
            for (const each of tree) {
                schedules += (await app.schedules.list(each)).length;
                const tasks = await app.background.list(each).catch(() => undefined);

                if (tasks === undefined) {
                    backgroundUncertain = true;
                } else {
                    background += tasks.filter(isLiveBackgroundTask).length;
                }

                try {
                    logs += (await this.#flatFiles("background", Number(each), undefined))
                        .removableBytes;
                } catch {
                    // An unverified folder contributes no removable bytes.
                }
            }
        }

        const watch = await app.watches.get(id);
        const pendingRelease = hasPendingWorktreeRelease(meta);
        let worktree;
        let unverified: string | undefined;

        if (meta.worktree !== undefined && !pendingRelease) {
            try {
                worktree = await this.#worktree(
                    id,
                    meta.worktree,
                    options.fast !== true && (background > 0 || backgroundUncertain),
                );
            } catch {
                unverified = "Its worktree could not be verified.";
            }
        }

        const noEligibleHeir =
            worktree?.state === "shared" &&
            meta.worktree !== undefined &&
            !app.sessions().some((session) => {
                if (numbers.has(session.id)) {
                    return false;
                }

                const otherId = session.id as unknown as ConversationId;
                const other = app.sessionMeta(otherId);

                return (
                    other !== undefined &&
                    other.pip === undefined &&
                    canInheritWorktree(other) &&
                    [other.cwd, app.cwdOf(otherId)].some(
                        (cwd) => cwd !== undefined && inWorktree(meta.worktree!, cwd),
                    )
                );
            });
        const busy = tree.some((each) => app.isBusy(each));
        const blocked =
            meta.archived !== true
                ? "Archive it first."
                : pendingRelease
                  ? "Its worktree is awaiting automatic release recovery. Restart the server or wait for recovery first."
                  : busy
                    ? "Pi is working in it. Stop it first."
                    : worktree?.state === "busy"
                      ? "Pi is working in its worktree. Stop it first."
                      : worktree?.state === "changes"
                        ? "Its worktree has uncommitted changes. Commit or discard them first."
                        : worktree?.state === "env"
                          ? ENV_STAYS
                          : noEligibleHeir
                            ? NO_ELIGIBLE_HEIR
                            : unverified;

        let dbBytes = 0;

        if (options.dbBytesByConversation !== undefined) {
            for (const convId of numbers) {
                dbBytes += options.dbBytesByConversation.get(convId) ?? 0;
            }
        }

        return {
            id: Number(id),
            title: meta.title ?? "New session",
            updatedAt: meta.updatedAt,
            archived: meta.archived === true,
            ...(blocked === undefined ? {} : { blocked }),
            ...(worktree === undefined ? {} : { worktree }),
            uploads: noUploads(),
            logs,
            dbBytes,
            ends: {
                schedules,
                background,
                prWatch: watch?.status === "watching",
                hooks:
                    options.fast === true
                        ? 0
                        : docs.hooks.filter((hook) => numbers.has(hook.target)).length,
                repoWatches:
                    options.fast === true
                        ? 0
                        : docs.watches.filter((watch) => numbers.has(watch.target)).length,
                shares:
                    options.fast === true
                        ? 0
                        : docs.shares.filter((share) => numbers.has(Number(share.conversation)))
                              .length,
                links:
                    options.fast === true
                        ? 0
                        : docs.links.filter(
                              (link) =>
                                  link.conversation !== undefined && numbers.has(link.conversation),
                          ).length,
                lessons:
                    options.fast === true
                        ? 0
                        : docs.lessons.filter((lesson) => lesson.project === sessionKey(id)).length,
            },
        };
    }

    async #docs() {
        const snapshot = this.#app.harness.snapshot.bind(this.#app.harness);

        return {
            hooks: Object.values((await snapshot(HooksDoc, context))?.items ?? {}),
            watches: Object.values((await snapshot(RepoWatchesDoc, context))?.items ?? {}),
            shares: Object.values((await snapshot(ArtifactSharesDoc, context))?.items ?? {}),
            links: Object.values((await snapshot(PublicLinksDoc, context))?.items ?? {}),
            lessons: Object.values((await snapshot(MemoryDoc, context))?.items ?? {}),
        };
    }

    /** Sessions that are not there, and PiP, are left out. */
    async plan(userId: string, ids: readonly unknown[]): Promise<SessionPlan[]> {
        this.#requireOwner(userId);
        const chosen = this.#ids(ids);
        const docs = await this.#docs();
        const sqlite = this.#app.sqliteDatabase();
        const allConvIds: number[] = [];

        for (const id of chosen) {
            const meta = this.#app.sessionMeta(id);

            if (meta !== undefined && meta.pip === undefined) {
                for (const each of this.#app.conversationsOf(id)) {
                    allConvIds.push(Number(each));
                }
            }
        }

        const dbBytesByConversation =
            sqlite === undefined
                ? undefined
                : await estimateConversationBytesMap(sqlite.db, allConvIds).catch(() => undefined);
        const plans: SessionPlan[] = [];

        for (const id of chosen) {
            const plan = await this.#plan(id, docs, { dbBytesByConversation });

            if (plan !== undefined) {
                plans.push(plan);
            }
        }

        const retention = await this.#retention(
            new Set(plans.filter((plan) => !plan.blocked).map((plan) => plan.id)),
        );

        for (const plan of plans) {
            for (const each of this.#app.conversationsOf(plan.id as unknown as ConversationId)) {
                const uploads = await this.#flatFiles(
                    "uploads",
                    Number(each),
                    plan.blocked ? "all" : retention(Number(each)),
                ).catch(() => ({ ...noUploads(), kept: true }));

                plan.uploads.bytes += uploads.bytes;
                plan.uploads.removableBytes += uploads.removableBytes;
                plan.uploads.retainedBytes += uploads.retainedBytes;
                plan.uploads.kept ||= uploads.kept;
            }
        }

        return plans;
    }

    /** Removes only the worktrees: the sessions and their transcripts stay. */
    async cleanUp(userId: string, ids: readonly unknown[]): Promise<CleanupOutcome[]> {
        this.#requireOwner(userId);
        const user = this.#app.config.userById(userId)!;
        const outcomes: CleanupOutcome[] = [];

        this.#manualOps++;

        try {
            for (const id of this.#ids(ids)) {
                const meta = this.#app.sessionMeta(id);

                if (meta?.archived !== true || meta.pip !== undefined) {
                    outcomes.push({ id: Number(id), done: false, why: "It is not archived." });
                    continue;
                }

                if (hasPendingWorktreeRelease(meta)) {
                    outcomes.push({
                        id: Number(id),
                        done: false,
                        why: "Its worktree is awaiting automatic release recovery.",
                    });
                    continue;
                }

                if (meta.worktree === undefined) {
                    outcomes.push({ id: Number(id), done: false, why: "It has no worktree." });
                    continue;
                }

                let folder;

                try {
                    folder = await this.#worktreeFolder(meta.worktree);
                } catch (error) {
                    outcomes.push({ id: Number(id), done: false, why: describe(error) });
                    continue;
                }

                if (folder !== undefined && (await hasIgnoredEnv(folder).catch(() => true))) {
                    outcomes.push({ id: Number(id), done: false, why: ENV_STAYS });
                    continue;
                }

                const bytes = folder === undefined ? 0 : await sizeOf(folder);

                try {
                    if ((await this.#worktreeFolder(meta.worktree)) !== folder) {
                        throw new Error("The worktree changed during cleanup.");
                    }

                    await this.#app.commands.removeWorktree(id, user, false);
                    outcomes.push({ id: Number(id), done: true, bytes });
                } catch (error) {
                    outcomes.push({ id: Number(id), done: false, why: describe(error) });
                }
            }
        } finally {
            this.#manualOps--;
        }

        return outcomes;
    }

    /** Each is checked again first: one that cannot go now stays, with why. */
    async remove(userId: string, ids: readonly unknown[]): Promise<CleanupOutcome[]> {
        return (await this.removeWithStats(userId, ids)).outcomes;
    }

    /** Starts a background session-removal job so large batches never hit proxy timeouts. */
    startRemove(userId: string, ids: readonly unknown[]): CleanupJob {
        this.#requireOwner(userId);

        if (this.#isJobRunning()) {
            throw new HttpError(409, "A session cleanup job is already running.");
        }

        const validated = this.#ids(ids);
        const job: CleanupJob = {
            id: randomUUID(),
            kind: "remove",
            phase: "removing",
            detail: `Removing 0 of ${validated.length} ${validated.length === 1 ? "session" : "sessions"}…`,
            completed: 0,
            total: validated.length,
            removedCount: 0,
            failedCount: 0,
            fileBytesFreed: 0,
            startedAt: Date.now(),
        };

        this.#job = job;
        void this.#runRemoveWithProgress(userId, validated, job)
            .then(() => {
                job.phase = "done";
                job.detail =
                    job.failedCount === 0
                        ? `Removed ${job.removedCount} ${job.removedCount === 1 ? "session" : "sessions"}.`
                        : `Removed ${job.removedCount} ${job.removedCount === 1 ? "session" : "sessions"}; ${job.failedCount} stayed.`;
                job.finishedAt = Date.now();
            })
            .catch((error: unknown) => {
                job.phase = "failed";
                job.error = describe(error);
                job.detail = job.error;
                job.finishedAt = Date.now();
            });

        return { ...job };
    }

    /** Removes the chosen sessions and deletes Pocket's own files (SQLite purge runs only before Harness opens on restart). */
    async removeWithStats(userId: string, ids: readonly unknown[]): Promise<RemoveResult> {
        this.#requireOwner(userId);

        return this.#runRemoveWithProgress(userId, this.#ids(ids));
    }

    async #runRemoveWithProgress(
        userId: string,
        named: readonly ConversationId[],
        job?: CleanupJob,
    ): Promise<RemoveResult> {
        this.#manualOps++;

        try {
            await this.#resuming?.catch(() => undefined);

            const depth = (id: ConversationId) => {
                let count = 0;

                for (let at = this.#app.forkedFrom(id); at !== undefined && count < 64; count++) {
                    at = this.#app.forkedFrom(at.id as unknown as ConversationId);
                }

                return count;
            };

            // Forks before the sessions they came from: a parent's uploads go only once no fork that stays reads them.
            const chosen = [...named].sort((a, b) => depth(b) - depth(a));
            const removed = new Set<number>();
            const outcomes = new Map<number, CleanupOutcome>();
            const emptyDocs = { hooks: [], watches: [], shares: [], links: [], lessons: [] };

            for (let index = 0; index < chosen.length; index++) {
                const id = chosen[index]!;
                let outcome: CleanupOutcome;

                try {
                    outcome = await this.#removeOne(
                        userId,
                        id,
                        new Set([...removed, Number(id)]),
                        emptyDocs,
                    );
                } catch (error) {
                    outcome = { id: Number(id), done: false, why: describe(error) };
                }

                if (outcome.done) {
                    removed.add(Number(id));
                }

                outcomes.set(Number(id), outcome);

                if (job !== undefined) {
                    job.completed = index + 1;

                    if (outcome.done) {
                        job.removedCount++;
                        job.fileBytesFreed += outcome.bytes ?? 0;
                    } else {
                        job.failedCount++;
                        job.firstError ??= outcome.why;
                    }

                    job.detail = `Removing ${job.completed} of ${job.total} ${job.total === 1 ? "session" : "sessions"}…`;

                    // Yield periodically so job-status polls and WebSocket heartbeats stay responsive on big batches.
                    if ((index + 1) % 5 === 0) {
                        await yieldTurn();
                    }
                }
            }

            if (removed.size > 0) {
                if (job !== undefined) {
                    job.phase = "releasing";
                    job.detail = "Cleaning up retained uploads and artifact assets…";
                    await yieldTurn();
                }

                startAssetSweep(this.#app);
                await this.#releaseUploads().catch((error: unknown) =>
                    this.#app.log(`Kept uploads could not be checked: ${describe(error)}`),
                );
            }

            return {
                outcomes: named.map((id) => outcomes.get(Number(id))!),
            };
        } finally {
            this.#manualOps--;
        }
    }

    async #eligibleForPurge(): Promise<{
        eligible: Record<string, number[]>;
        retainedByForks: number;
    }> {
        const sessions = (await this.#app.harness.snapshot(SessionsDoc, context))?.items ?? {};
        const items = (await this.#app.harness.snapshot(DeletedDoc, context))?.items ?? {};
        const unpurged = Object.entries(items).filter(
            ([, record]) => record.done !== undefined && record.purged === undefined,
        );

        // Identify removed sessions still in the fork ancestry of any surviving session.
        const retained = new Set<string>();

        for (const meta of Object.values(sessions)) {
            let link = meta.forkedFrom;
            const seen = new Set<number>();

            while (link !== undefined && !seen.has(link.id)) {
                seen.add(link.id);
                const key = String(link.id);

                if (items[key] !== undefined && items[key]!.purged === undefined) {
                    retained.add(key);
                }

                link = (sessions[key] ?? items[key])?.forkedFrom;
            }
        }

        const eligible: Record<string, number[]> = {};
        let retainedByForks = 0;

        for (const [key, record] of unpurged) {
            if (retained.has(key)) {
                retainedByForks++;
            } else if (record.conversations.length > 0) {
                eligible[key] = [...record.conversations];
            }
        }

        return { eligible, retainedByForks };
    }

    /** Current database disk usage, removed sessions awaiting purge, and any scheduled startup maintenance. */
    async storageStatus(userId: string): Promise<StorageStatus> {
        this.#requireOwner(userId);
        const sqlite = this.#app.sqliteDatabase();
        const stats =
            sqlite === undefined
                ? {
                      fileBytes: 0,
                      freeBytes: 0,
                      availableBytes: 0,
                      estimatedCompactBytes: 0,
                      largeDatabase: false,
                  }
                : await databaseStats(sqlite.db, sqlite.path);
        const { eligible, retainedByForks } = await this.#eligibleForPurge();
        const pending = readPendingPurge(this.#app.dataDir);
        const last = readLastPurge(this.#app.dataDir);

        return {
            fileBytes: stats.fileBytes,
            freeBytes: stats.freeBytes,
            availableBytes: stats.availableBytes,
            estimatedCompactBytes: stats.estimatedCompactBytes,
            largeDatabase: stats.largeDatabase,
            pendingPurge: Object.keys(eligible).length,
            retainedByForks,
            scheduledPurge:
                pending === undefined
                    ? null
                    : {
                          sessions: Object.keys(pending.groups).length,
                          compact: pending.compact,
                          requestedAt: pending.requestedAt,
                      },
            lastPurge:
                last === undefined
                    ? null
                    : {
                          completedAt: last.completedAt,
                          purgedSessions: last.purgedKeys.length,
                          keptForForks: last.keptKeys.length,
                          compacted: last.compacted,
                          freedBytes: last.freedBytes,
                          afterBytes: last.afterBytes,
                          ...(last.error === undefined ? {} : { error: last.error }),
                      },
        };
    }

    /**
     * Schedules a pre-open SQLite purge (and optional `VACUUM`) for the next server restart.
     * Nothing is deleted from SQLite while Pi Durable's `Harness` is open.
     */
    async schedulePurge(
        userId: string,
        options: { compact?: boolean } = {},
    ): Promise<ScheduledPurgeSummary> {
        this.#requireOwner(userId);
        await this.#resuming?.catch(() => undefined);

        const compact = options.compact === true;
        const { eligible } = await this.#eligibleForPurge();
        const sessions = Object.keys(eligible).length;

        if (sessions === 0 && !compact) {
            throw new HttpError(400, "There are no removed sessions waiting to be purged.");
        }

        const sqlite = this.#app.sqliteDatabase();

        if (sqlite === undefined) {
            throw new HttpError(409, "The database is not open.");
        }

        if (compact) {
            try {
                await checkCompactSpace(sqlite.db, sqlite.path);
            } catch (error) {
                throw new HttpError(409, describe(error));
            }
        }

        const requestedAt = Date.now();
        const nextSeq = await durableNextSeq(sqlite.db);

        writePendingPurge(this.#app.dataDir, {
            version: 1,
            requestedAt,
            requestedBy: userId,
            compact,
            groups: eligible,
            nextSeq,
        });

        return { sessions, compact, requestedAt };
    }

    /** Cancels a scheduled startup database purge before the server restarts. */
    cancelPurge(userId: string): { cancelled: boolean } {
        this.#requireOwner(userId);

        return { cancelled: clearPendingPurge(this.#app.dataDir) };
    }

    async #removeOne(
        userId: string,
        id: ConversationId,
        leaving: ReadonlySet<number>,
        emptyDocs: {
            hooks: { target: number }[];
            watches: { target: number }[];
            shares: { conversation: string }[];
            links: { conversation?: number }[];
            lessons: { project?: string }[];
        },
    ): Promise<CleanupOutcome> {
        const app = this.#app;
        // The worktree the plan sees: one handed to this session (a removal of the session it shares with) while the
        // plan ran would go unseen.
        const seen = app.sessionMeta(id)?.worktree?.path;
        const plan = await this.#plan(id, emptyDocs, { fast: true });

        if (plan === undefined) {
            return { id: Number(id), done: false, why: "There is no such session." };
        }

        if (plan.blocked !== undefined) {
            return { id: Number(id), done: false, why: plan.blocked };
        }

        // For its proof, which the commit takes at once.
        await app.managedStorage.look(...(seen === undefined ? [] : [seen]));

        const conversations = app.conversationsOf(id);
        const tree = conversations.map(Number);
        const numbers = new Set(tree);
        const watchTasks: TaskId[] = [];
        const heirs: { id: number; worktree: Worktree }[] = [];

        // The plan took a while (sizes): a run that started meanwhile keeps the session.
        if (tree.some((each) => app.isBusy(each as unknown as ConversationId))) {
            return { id: Number(id), done: false, why: "Pi is working in it. Stop it first." };
        }

        await app.harness.commit(async (tx) => {
            heirs.length = 0;
            const sessions = await tx.doc(SessionsDoc);
            const meta = sessions.items[String(id)];

            if (meta?.archived !== true || meta.pip !== undefined) {
                throw new HttpError(409, "It is not archived.");
            }

            if (hasPendingWorktreeRelease(meta)) {
                throw new HttpError(409, "Its worktree is awaiting automatic release recovery.");
            }

            const deleted = await tx.doc(DeletedDoc);
            // A fork can finish while the plan runs. Include it before queuing any removal.
            const retention = uploadRetention(sessions.items, deleted.items, leaving);

            const keepUploads = tree.filter((each) => retention(each) !== undefined);

            if (meta.worktree?.path !== seen) {
                throw new HttpError(409, "The session worktree changed during cleanup.");
            }

            const clean = plan.worktree?.state === "clean" ? meta.worktree : undefined;

            if (
                clean !== undefined &&
                (clean.path !== plan.worktree?.path || clean.branch !== plan.worktree.branch)
            ) {
                throw new HttpError(409, "The session worktree changed during cleanup.");
            }

            // Sessions that work in its worktree (a fork without one of its own), made before the plan or while it ran:
            // the worktree stays, and the oldest of them owns it from now on, in this same commit, so a stop never
            // leaves it with no owner or with two. The last of them to go removes it.
            const own = meta.worktree;
            const sharers =
                own === undefined || (clean === undefined && plan.worktree?.state !== "shared")
                    ? []
                    : this.#sharers(sessions.items, own, numbers);
            const heir = sharers.find(([, other]) => canInheritWorktree(other));

            if (sharers.length > 0 && own !== undefined) {
                if (heir === undefined) {
                    throw new HttpError(409, NO_ELIGIBLE_HEIR);
                }

                heir[1].worktree = { ...own };
                delete heir[1].worktreeReleaseHandoff;
                heirs.push({ id: Number(heir[0]), worktree: { ...own } });
            }

            // The plan kept the worktree for sessions that work in it, and none is left now (removed meanwhile): the plan
            // skipped the checks a removal of the worktree needs. It is planned again.
            if (plan.worktree?.state === "shared" && sharers.length === 0) {
                throw new HttpError(409, "The session worktree changed during cleanup.");
            }

            const worktree = sharers.length > 0 ? undefined : clean;

            const folders: NonNullable<RemovedSession["folders"]> = { uploads: {}, background: {} };

            for (const each of tree) {
                const name = String(each);

                folders.uploads[name] = app.managedStorage.capture("uploads", name);
                folders.background[name] = app.managedStorage.capture("background", name);
            }

            if (worktree !== undefined) {
                folders.worktree = app.managedStorage.captureWorktree(worktree.path);
            }

            delete sessions.items[String(id)];
            delete (await tx.doc(SharingDoc)).sessions[String(id)];
            const record: RemovedSession = {
                ...(meta.title === undefined ? {} : { title: meta.title }),
                cwd: meta.cwd,
                ...(meta.forkedFrom === undefined ? {} : { forkedFrom: meta.forkedFrom }),
                conversations: tree,
                folders,
                by: userId,
                at: Date.now(),
                ...(worktree === undefined ? {} : { worktree }),
                ...(keepUploads.length === 0 ? {} : { keepUploads }),
            };

            deleted.items[String(id)] = record;
            const hooks = await tx.doc(HooksDoc);

            for (const [key, hook] of Object.entries(hooks.items)) {
                if (numbers.has(hook.target)) {
                    delete hooks.items[key];
                }
            }

            const watches = await tx.doc(RepoWatchesDoc);

            for (const [key, watch] of Object.entries(watches.items)) {
                if (numbers.has(watch.target)) {
                    watchTasks.push(watch.taskId);
                    delete watches.items[key];
                }
            }

            for (const conversation of conversations) {
                await retireArtifacts(tx, conversation, null);
            }

            const links = await tx.doc(PublicLinksDoc);

            for (const [key, link] of Object.entries(links.items)) {
                if (link.conversation !== undefined && numbers.has(link.conversation)) {
                    delete links.items[key];
                }
            }

            const memory = await tx.doc(MemoryDoc);

            for (const [key, lesson] of Object.entries(memory.items)) {
                if (lesson.project === sessionKey(id)) {
                    delete memory.items[key];
                }
            }
        }, context);

        for (const task of watchTasks) {
            await app.harness.abortTask(task, context).catch(() => undefined);
        }

        const by = app.config.userById(userId);

        for (const heir of heirs) {
            this.autoWorktreeCleanup.cancelCompletionRelease(heir.id as unknown as ConversationId);

            if (by !== undefined) {
                await app.collab
                    .activity(
                        heir.id as unknown as ConversationId,
                        by,
                        `now has the worktree on ${heir.worktree.branch}: the session it came from was removed, and this one works in it`,
                        false,
                    )
                    .catch(() => undefined);
            }
        }

        const record = (await app.harness.snapshot(DeletedDoc, context))?.items[String(id)];

        const bytes = record === undefined ? 0 : await this.#finish(id, record);

        return { id: Number(id), done: true, bytes };
    }

    /** Each step can run again: a restart runs what is left. */
    async #finish(id: ConversationId, record: RemovedSession): Promise<number> {
        let bytes = 0;
        const app = this.#app;
        const left: string[] = [];

        const step = async (what: string, run: () => Promise<unknown>) => {
            try {
                await run();
            } catch (error) {
                // A stop cut it off: the removal stays open, and the next start goes on (`resume`).
                if (app.commands.stopping) {
                    throw error;
                }

                left.push(`${what}: ${describe(error)}`);
            }
        };

        for (const each of record.conversations) {
            const conversation = each as unknown as ConversationId;

            if (app.isBusy(conversation)) {
                await step("its run", async () =>
                    (await app.conversation(conversation)).abort(context),
                );
            }

            await step("its schedules", async () => {
                for (const schedule of await app.schedules.list(conversation)) {
                    await app.schedules.cancel(conversation, schedule.id);
                }
            });
            await step("its background tasks", async () => {
                for (const task of await app.background.list(conversation)) {
                    await app.background.stop(conversation, task.id);
                }
            });
            await step("its browser page", () => app.browsers.close(each));
        }

        await step("its PR watch", () => app.watches.stop(id));

        const tree = record.worktree;

        if (tree !== undefined) {
            await step(`its worktree ${tree.path}`, async () => {
                const checkedFolder = async () => {
                    await app.managedStorage.look(tree.path);

                    return app.managedStorage.verifiedWorktreeFolder(
                        tree.path,
                        record.folders?.worktree,
                    );
                };

                const folder = await checkedFolder();

                if (folder === undefined) {
                    return;
                }

                if (await hasIgnoredEnv(folder).catch(() => true)) {
                    throw new Error(ENV_STAYS);
                }

                const size = await sizeOf(folder);
                let gone = false;
                let handed = false;

                // As Remove worktree does: never at the same time as a removal of a worktree made from this one. It waits
                // for one, and then a session may work in the worktree (a fork whose own worktree went sends it back
                // here): that session gets it, as at the removal's commit, and the folder stays.
                await app.commands.whileRemoving(
                    tree,
                    async () => {
                        handed = await this.#handOver(id, tree);

                        if (handed) {
                            return;
                        }

                        await removeWorktree(tree, false, async () => {
                            if ((await checkedFolder()) === folder) {
                                return;
                            }

                            // Gone, with nothing in its place: another removal (Remove worktree) took it first.
                            if (!(await present(tree.path))) {
                                gone = true;

                                return;
                            }

                            throw new Error("The worktree changed during cleanup.");
                        });
                    },
                    { again: true },
                );

                if (!gone && !handed) {
                    bytes += size;
                }
            });
        }

        await step("its scratch folder", () => app.workerSpace.remove(id));

        const retention = await this.#retention(new Set());
        const kept: number[] = [];

        const removed = (size: number) => {
            bytes += size;
        };

        for (const each of record.conversations) {
            // Leave the root queued if its guard or a filesystem operation fails.
            kept.push(each);
            await step("its uploads", async () => {
                const uploads = await this.#flatFiles("uploads", each, retention(each), {
                    proof: record.folders?.uploads?.[String(each)],
                    removed,
                });

                if (!uploads.kept) {
                    kept.pop();
                }
            });
            await step("its background logs", async () => {
                const logs = await this.#flatFiles("background", each, undefined, {
                    proof: record.folders?.background?.[String(each)],
                    removed,
                });

                if (logs.kept) {
                    throw new Error("Its background logs have an unexpected layout.");
                }
            });
        }

        if (left.length > 0) {
            app.log(`Session ${String(id)} was removed, but some of it stays: ${left.join("; ")}`);
        }

        await app.harness.commit(async (tx) => {
            const item = (await tx.doc(DeletedDoc)).items[String(id)];

            if (item !== undefined) {
                item.done = Date.now();

                if (kept.length > 0) {
                    item.keepUploads = kept;
                } else {
                    delete item.keepUploads;
                }

                if (left.length > 0) {
                    item.left = left;
                }
            }
        }, context);

        return bytes;
    }

    /**
     * Give a removed session's worktree to the oldest session that works in it now and has none of its own, in one commit
     * with the removal record, which then no longer holds it. True when it was handed over; a worktree that sessions work
     * in but none can take stays with a note.
     */
    async #handOver(id: ConversationId, tree: Worktree): Promise<boolean> {
        const app = this.#app;
        let heir: number | undefined;

        await app.harness.commit(async (tx) => {
            heir = undefined;
            const sessions = await tx.doc(SessionsDoc);
            const sharers = this.#sharers(sessions.items, tree, new Set());

            if (sharers.length === 0) {
                return;
            }

            const next = sharers.find(([, other]) => canInheritWorktree(other));

            if (next === undefined) {
                throw new Error(
                    "Sessions that cannot take ownership of this worktree still work in it.",
                );
            }

            next[1].worktree = { ...tree };
            delete next[1].worktreeReleaseHandoff;
            heir = Number(next[0]);
            const item = (await tx.doc(DeletedDoc)).items[String(id)];

            if (item !== undefined) {
                delete item.worktree;
                delete item.folders?.worktree;
            }
        }, context);

        if (heir === undefined) {
            return false;
        }

        this.autoWorktreeCleanup.cancelCompletionRelease(heir as unknown as ConversationId);
        app.log(
            `Session ${String(id)} was removed; session ${String(heir)} works in its worktree and has it now`,
        );

        return true;
    }

    /** Once no session that stays reads them. */
    async #releaseUploads(): Promise<void> {
        const items = (await this.#app.harness.snapshot(DeletedDoc, context))?.items ?? {};
        const retention = await this.#retention(new Set());

        for (const [key, record] of Object.entries(items)) {
            const gone: number[] = [];

            for (const each of record.keepUploads ?? []) {
                const proof = record.folders?.uploads?.[String(each)];

                if (
                    record.done === undefined ||
                    !record.conversations.includes(each) ||
                    proof === undefined
                ) {
                    continue;
                }

                try {
                    const uploads = await this.#flatFiles("uploads", each, retention(each), {
                        proof,
                        removed: () => {},
                    });

                    if (!uploads.kept) {
                        gone.push(each);
                    }
                } catch (error) {
                    this.#app.log(`Uploads ${each} could not go: ${describe(error)}`);
                }
            }

            if (gone.length > 0) {
                await this.#app.harness.commit(async (tx) => {
                    const item = (await tx.doc(DeletedDoc)).items[key];
                    const kept = (item?.keepUploads ?? []).filter((each) => !gone.includes(each));

                    if (item !== undefined && kept.length > 0) {
                        item.keepUploads = kept;
                    } else if (item !== undefined) {
                        delete item.keepUploads;
                    }
                }, context);
            }
        }
    }

    /** Records `purged` timestamps in `DeletedDoc` for any rows purged before Pi Durable opened on this startup. */
    async #syncLastStartupPurge(): Promise<void> {
        const last = readLastPurge(this.#app.dataDir);

        if (last === undefined || last.synced || last.purgedKeys.length === 0) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(DeletedDoc);

            for (const key of last.purgedKeys) {
                const item = doc.items[key];

                if (item !== undefined && item.purged === undefined) {
                    item.purged = last.completedAt;
                }
            }
        }, context);
        writeLastPurge(this.#app.dataDir, { ...last, synced: true });
    }

    /** Finishes crash-interrupted removals, releases uploads no fork reads, and records any pre-open startup purge. */
    resume(): Promise<void> {
        const work = this.#runResume();

        this.#resuming = work;

        return work.finally(() => {
            if (this.#resuming === work) {
                this.#resuming = undefined;
            }
        });
    }

    async #runResume(): Promise<void> {
        await this.#syncLastStartupPurge().catch((error: unknown) =>
            this.#app.log(`Could not record startup database purge: ${describe(error)}`),
        );
        const items = (await this.#app.harness.snapshot(DeletedDoc, context))?.items ?? {};

        for (const [key, record] of Object.entries(items)) {
            if (record.done === undefined) {
                await this.#finish(Number(key) as unknown as ConversationId, record).catch(
                    (error: unknown) =>
                        this.#app.log(`A session's removal could not go on: ${describe(error)}`),
                );
            }
        }

        await this.#releaseUploads().catch((error: unknown) =>
            this.#app.log(`Kept uploads could not be checked: ${describe(error)}`),
        );
    }
}
