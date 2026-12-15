import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { liveBackgroundTaskState } from "./background.ts";
import {
    isValidWorktreeAutoCleanupDays,
    MAX_WORKTREE_AUTO_CLEANUP_DAYS,
    MIN_WORKTREE_AUTO_CLEANUP_DAYS,
    type WorktreeAutoCleanupConfig,
} from "./config.ts";
import {
    DeletedDoc,
    HeldDoc,
    type RemovedSession,
    type SessionMeta,
    SessionsDoc,
    type WorktreeReleaseHandoff,
    type WorktreeReleaseTrigger,
} from "./docs.ts";
import { describe, HttpError } from "./errors.ts";
import { git } from "./git.ts";
import type { ManagedFolderProof } from "./managed-storage.ts";
import { homePath, workspaceScheme } from "./paths.ts";
import {
    boundedSizeOf,
    canonicalOrResolved,
    type GitLockInspection,
    type GitStatusInspection,
    hasPendingWorktreeFile,
    inspectGitLocks,
    inspectWorktreeGitStatus,
    INVENTORY_LIMITS,
    readPendingWorktreeRecords,
    type SizeBudget,
} from "./worktree-inventory.ts";
import { inWorktree, type Worktree } from "./worktrees.ts";

const context = BACKGROUND_CONTEXT;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_TIMEOUT_MS = 2_147_483_647;
/** Delay after startup before the first scheduled sweep runs, avoiding heavy startup disk/git work. */
const INITIAL_DELAY_MS = 5 * 60 * 1000;
const SWEEP_INTERVAL_MS = 6 * HOUR_MS;

const MAX_AUTO_REMOVALS_PER_SWEEP = 20;
/** Maximum archived worktree candidates evaluated in a single preview or sweep (including protected entries). */
const MAX_AUTO_EVALUATIONS_PER_RUN = INVENTORY_LIMITS.maxEntries;
const MAX_AUTO_RUN_MS = INVENTORY_LIMITS.maxScanMs;
const MAX_STORED_SKIPPED = 50;
const AUTO_CLEANUP_STATE_FILE = "worktree-auto-cleanup.json";
const MAX_STARTUP_COMPLETION_RECOVERY = 16;
const MAX_INDEX_INSPECTION_ENTRIES = 250_000;
const MAX_INDEX_INSPECTION_BYTES = 64 * 1024 * 1024;

/**
 * Stream `git ls-files --cached -v -z` read-only and fail closed unless every index record starts with `H `
 * (normal cached entry). Rejects skip-worktree (`S`/`s`), assume-unchanged (lowercase tags like `h`), non-standard
 * tags, malformed/truncated records, oversized indexes, timeouts, and process errors without modifying the index.
 */
async function inspectWorktreeIndexFlags(
    worktreePath: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string | undefined> {
    const { timeoutMs = INVENTORY_LIMITS.gitTimeoutMs, signal } = options;

    if (signal?.aborted === true) {
        return "Evaluation interrupted.";
    }

    return new Promise<string | undefined>((resolveResult) => {
        let settled = false;
        let state: 0 | 1 | 2 | 3 = 0;
        let totalBytes = 0;
        let totalEntries = 0;
        let failureReason: string | undefined;

        const child = spawn(
            "git",
            [
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "protocol.file.allow=never",
                "ls-files",
                "--cached",
                "-v",
                "-z",
            ],
            {
                cwd: worktreePath,
                stdio: ["ignore", "pipe", "ignore"],
                env: {
                    ...process.env,
                    GIT_LITERAL_PATHSPECS: "1",
                    GIT_OPTIONAL_LOCKS: "0",
                    LC_ALL: "C",
                },
            },
        );

        const finish = (reason: string | undefined): void => {
            if (settled) {
                return;
            }

            settled = true;

            if (timer !== undefined) {
                clearTimeout(timer);
            }

            signal?.removeEventListener("abort", onAbort);
            resolveResult(reason);
        };

        const abortChild = (reason: string, force = false): void => {
            if (failureReason === undefined) {
                failureReason = reason;
            }

            child.stdout.destroy();

            if (child.exitCode === null && child.signalCode === null) {
                child.kill(force ? "SIGKILL" : undefined);
            }
        };

        const onAbort = (): void => {
            abortChild("Evaluation interrupted.", true);
        };

        signal?.addEventListener("abort", onAbort, { once: true });

        const timer =
            Number.isFinite(timeoutMs) && timeoutMs > 0
                ? setTimeout(() => {
                      abortChild("Could not verify worktree Git index flags.", true);
                  }, timeoutMs)
                : undefined;

        timer?.unref();

        child.stdout.on("data", (chunk: Buffer) => {
            if (failureReason !== undefined) {
                return;
            }

            totalBytes += chunk.length;

            if (totalBytes > MAX_INDEX_INSPECTION_BYTES) {
                abortChild("Worktree index is too large to verify safely.");

                return;
            }

            let i = 0;

            while (i < chunk.length) {
                if (state === 0) {
                    const byte = chunk[i++]!;

                    if (byte === 0x48) {
                        state = 1;
                    } else if (byte === 0x53 || byte === 0x73) {
                        abortChild("Worktree index has skip-worktree entries.");

                        return;
                    } else if (byte >= 0x61 && byte <= 0x7a) {
                        abortChild("Worktree index has assume-unchanged entries.");

                        return;
                    } else {
                        abortChild("Worktree index has non-standard entries.");

                        return;
                    }
                } else if (state === 1) {
                    if (chunk[i++] !== 0x20) {
                        abortChild("Could not verify worktree Git index flags.");

                        return;
                    }

                    state = 2;
                } else if (state === 2) {
                    if (chunk[i++] === 0x00) {
                        abortChild("Could not verify worktree Git index flags.");

                        return;
                    }

                    state = 3;
                } else {
                    const nul = chunk.indexOf(0, i);

                    if (nul === -1) {
                        i = chunk.length;
                    } else {
                        totalEntries++;

                        if (totalEntries > MAX_INDEX_INSPECTION_ENTRIES) {
                            abortChild("Worktree index is too large to verify safely.");

                            return;
                        }

                        state = 0;
                        i = nul + 1;
                    }
                }
            }
        });

        child.on("error", () => {
            finish(failureReason ?? "Could not verify worktree Git index flags.");
        });

        child.on("close", (code, sig) => {
            if (failureReason !== undefined) {
                finish(failureReason);

                return;
            }

            if (code !== 0 || sig !== null || state !== 0) {
                finish("Could not verify worktree Git index flags.");

                return;
            }

            finish(undefined);
        });
    });
}

const yieldTurn = (): Promise<void> => new Promise((resolveTurn) => setImmediate(resolveTurn));

function sameWorktree(a: Worktree | undefined, b: Worktree): boolean {
    return a !== undefined && a.path === b.path && a.branch === b.branch && a.source === b.source;
}

function isCompletionCandidateMeta(
    meta: SessionMeta | undefined,
): meta is SessionMeta & { worktree: Worktree } {
    return (
        meta !== undefined &&
        meta.pip === undefined &&
        meta.linkedFrom !== undefined &&
        meta.worktreeAutoRelease === true &&
        meta.worktreeAutoReleaseDisqualified !== true &&
        meta.worktree !== undefined &&
        meta.worktreeReleased === undefined
    );
}

function handoffRequiresArchive(handoff: WorktreeReleaseHandoff | undefined): boolean {
    return handoff?.trigger !== "accept";
}

function hasValidHandoffTimestamp(handoff: WorktreeReleaseHandoff | undefined): boolean {
    return handoff !== undefined && Number.isFinite(handoff.at) && handoff.at > 0;
}

function readSmallRegularFileSync(filePath: string): string | undefined {
    try {
        const stat = lstatSync(filePath, { throwIfNoEntry: false });

        if (stat === undefined || stat.isSymbolicLink() || !stat.isFile() || stat.size > 4096) {
            return undefined;
        }

        return readFileSync(filePath, "utf8").trim();
    } catch {
        return undefined;
    }
}

function gitLockSkipReason(locks: GitLockInspection): string | undefined {
    if (locks.locked) {
        return locks.lockReason
            ? `Worktree is locked in Git (${locks.lockReason}).`
            : "Worktree is locked in Git.";
    }

    if (locks.busyLock !== undefined) {
        return `Git lock file present (${locks.busyLock}).`;
    }

    return undefined;
}

function strictCleanStatusReason(
    status: GitStatusInspection,
    fallbackReason: string,
): string | undefined {
    if (status.state === "changes" || status.hasTrackedChanges) {
        return "Worktree has uncommitted changes.";
    }

    if (status.state === "untracked" || status.hasUntracked) {
        return "Worktree has untracked files.";
    }

    if (status.state === "ignored-env" || status.hasIgnoredEnv) {
        return "Worktree has an ignored .env file.";
    }

    if (status.state === "ignored" || status.hasIgnored) {
        return "Worktree has ignored files that removal would delete.";
    }

    return status.state === "clean" ? undefined : fallbackReason;
}

export type AutoCleanupCursor = {
    updatedAt: number;
    sessionId: number;
};

export type AutoCleanupBudgetOptions = {
    maxEvaluations: number;
    maxRunMs: number;
    clock: () => number;
};

export type AutoCleanupPreviewItem = {
    sessionId: number;
    title: string;
    branch: string;
    path: string;
    updatedAt: number;
    bytes: number;
    bytesTruncated?: boolean;
};

export type AutoCleanupSkippedItem = {
    sessionId: number;
    title: string;
    branch?: string;
    reason: string;
};

export type AutoCleanupPreview = {
    idleDays: number;
    eligible: AutoCleanupPreviewItem[];
    skipped: AutoCleanupSkippedItem[];
    skippedTotal: number;
    estimatedBytes: number;
    bytesTruncated: boolean;
    maxRemovalsPerSweep: number;
    evaluatedCount: number;
    totalCandidates: number;
    truncated: boolean;
    timedOut: boolean;
};

export type AutoCleanupRemovedItem = {
    sessionId: number;
    title: string;
    branch: string;
    bytes: number;
};

export type AutoCleanupOutcome = {
    version: 1;
    ranAt: number;
    finishedAt: number;
    trigger: "scheduled" | "manual";
    idleDays: number;
    removed: AutoCleanupRemovedItem[];
    skipped: AutoCleanupSkippedItem[];
    skippedTotal: number;
    bytesFreed: number;
    evaluatedCount?: number;
    totalCandidates?: number;
    truncated?: boolean;
    timedOut?: boolean;
    cancelled?: boolean;
    nextCursor?: AutoCleanupCursor;
    error?: string;
};

export type AutoCleanupStatus = {
    config: WorktreeAutoCleanupConfig;
    running: boolean;
    lastOutcome: AutoCleanupOutcome | null;
    minIdleDays: number;
    maxIdleDays: number;
    maxRemovalsPerSweep: number;
    maxEvaluationsPerRun: number;
};

/** Internal refusal raised during revalidation so `removeWorktree` aborts cleanly with a clear skip reason. */
class AutoCleanupSkipError extends Error {
    readonly skipReason: string;

    constructor(reason: string) {
        super(reason);
        this.skipReason = reason;
    }
}

/** Internal refusal raised when the run time budget expires before `git worktree remove` starts. */
class AutoCleanupBudgetError extends Error {
    constructor() {
        super("Automatic cleanup reached its time budget before removal.");
    }
}

/** Internal signal raised when the configured inactivity delay increased and has not elapsed yet. */
class AutoCleanupNotDueError extends Error {
    constructor() {
        super("Worktree release inactivity delay has not elapsed yet.");
    }
}

function writeJsonAtomic(file: string, value: unknown): void {
    const tmp = `${file}.${process.pid}.tmp`;

    writeFileSync(tmp, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
    renameSync(tmp, file);
}

function readLastOutcome(dataDir: string): AutoCleanupOutcome | null {
    const file = join(dataDir, AUTO_CLEANUP_STATE_FILE);

    if (!existsSync(file)) {
        return null;
    }

    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<AutoCleanupOutcome>;

        if (
            parsed.version !== 1 ||
            typeof parsed.ranAt !== "number" ||
            typeof parsed.finishedAt !== "number" ||
            typeof parsed.idleDays !== "number" ||
            !Array.isArray(parsed.removed) ||
            !Array.isArray(parsed.skipped)
        ) {
            return null;
        }

        const rawCursor = parsed.nextCursor as Partial<AutoCleanupCursor> | undefined;
        const nextCursor =
            rawCursor !== undefined &&
            typeof rawCursor === "object" &&
            rawCursor !== null &&
            typeof rawCursor.updatedAt === "number" &&
            Number.isFinite(rawCursor.updatedAt) &&
            typeof rawCursor.sessionId === "number" &&
            Number.isInteger(rawCursor.sessionId)
                ? { updatedAt: rawCursor.updatedAt, sessionId: rawCursor.sessionId }
                : undefined;

        return {
            version: 1,
            ranAt: parsed.ranAt,
            finishedAt: parsed.finishedAt,
            trigger: parsed.trigger === "manual" ? "manual" : "scheduled",
            idleDays: parsed.idleDays,
            removed: parsed.removed,
            skipped: parsed.skipped.slice(0, MAX_STORED_SKIPPED),
            skippedTotal:
                typeof parsed.skippedTotal === "number"
                    ? parsed.skippedTotal
                    : parsed.skipped.length,
            bytesFreed: typeof parsed.bytesFreed === "number" ? parsed.bytesFreed : 0,
            ...(typeof parsed.evaluatedCount === "number"
                ? { evaluatedCount: parsed.evaluatedCount }
                : {}),
            ...(typeof parsed.totalCandidates === "number"
                ? { totalCandidates: parsed.totalCandidates }
                : {}),
            ...(parsed.truncated === true ? { truncated: true } : {}),
            ...(parsed.timedOut === true ? { timedOut: true } : {}),
            ...(parsed.cancelled === true ? { cancelled: true } : {}),
            ...(nextCursor === undefined ? {} : { nextCursor }),
            ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
        };
    } catch {
        return null;
    }
}

export class WorktreeAutoCleanup {
    readonly #app: PocketApp;
    readonly #isManualCleanupBusy: () => boolean;
    #timer: NodeJS.Timeout | undefined;
    #running: Promise<AutoCleanupOutcome> | undefined;
    #abort: AbortController | undefined;
    #closed = false;
    #started = false;
    #extensionDisabled = false;
    #lastOutcome: AutoCleanupOutcome | null | undefined;
    readonly #completionTimers = new Map<number, { token: string; timer: NodeJS.Timeout }>();
    readonly #completionInFlight = new Map<
        number,
        { token: string; abort: AbortController; work: Promise<void> }
    >();
    readonly #completionSkipNoted = new Set<number>();
    readonly #recoveryPending = new Map<number, { token: string; policyGen: number }>();
    /** Test-only hook invoked inside `withRepoLock` immediately before final async revalidation. */
    #beforeRevalidateForTest:
        ((sessionId: number, worktree: Worktree) => Promise<void> | void) | undefined;
    #afterIsolateForTest:
        ((sessionId: number, isolatedPath: string) => Promise<void> | void) | undefined;
    #budget: AutoCleanupBudgetOptions = {
        maxEvaluations: MAX_AUTO_EVALUATIONS_PER_RUN,
        maxRunMs: MAX_AUTO_RUN_MS,
        clock: () => Date.now(),
    };

    constructor(app: PocketApp, isManualCleanupBusy: () => boolean) {
        this.#app = app;
        this.#isManualCleanupBusy = isManualCleanupBusy;
    }

    setBeforeRevalidateHookForTest(
        hook?: (sessionId: number, worktree: Worktree) => Promise<void> | void,
    ): void {
        this.#beforeRevalidateForTest = hook;
    }

    setAfterIsolateHookForTest(
        hook?: (sessionId: number, isolatedPath: string) => Promise<void> | void,
    ): void {
        this.#afterIsolateForTest = hook;
    }

    setBudgetForTest(overrides?: Partial<AutoCleanupBudgetOptions>): void {
        this.#budget = {
            maxEvaluations: overrides?.maxEvaluations ?? MAX_AUTO_EVALUATIONS_PER_RUN,
            maxRunMs: overrides?.maxRunMs ?? MAX_AUTO_RUN_MS,
            clock: overrides?.clock ?? (() => Date.now()),
        };
    }

    #createRunBudget(outerSignal?: AbortSignal): {
        inspectionSignal: AbortSignal;
        isExpired: () => boolean;
        remainingMs: () => number;
        dispose: () => void;
    } {
        const { maxRunMs, clock } = this.#budget;
        const deadline = clock() + maxRunMs;
        const controller = new AbortController();
        let timerFired = false;

        const onOuterAbort = () => {
            if (!controller.signal.aborted) {
                controller.abort();
            }
        };

        if (outerSignal !== undefined) {
            if (outerSignal.aborted) {
                controller.abort();
            } else {
                outerSignal.addEventListener("abort", onOuterAbort, { once: true });
            }
        }

        let timer: NodeJS.Timeout | undefined;

        if (maxRunMs <= 0) {
            timerFired = true;
            controller.abort();
        } else if (Number.isFinite(maxRunMs)) {
            timer = setTimeout(() => {
                timerFired = true;

                if (!controller.signal.aborted) {
                    controller.abort();
                }
            }, maxRunMs);
            timer.unref();
        }

        const remainingMs = (): number => Math.max(0, deadline - clock());

        const isExpired = (): boolean => {
            if (timerFired || clock() >= deadline) {
                if (!controller.signal.aborted) {
                    controller.abort();
                }

                return true;
            }

            return false;
        };

        return {
            inspectionSignal: controller.signal,
            isExpired,
            remainingMs,
            dispose: () => {
                if (timer !== undefined) {
                    clearTimeout(timer);
                    timer = undefined;
                }

                outerSignal?.removeEventListener("abort", onOuterAbort);
            },
        };
    }

    #requireOwner(userId: string): void {
        if (this.#app.config.userById(userId)?.role !== "owner") {
            throw new HttpError(403, "Only the owner can manage automatic worktree cleanup.");
        }
    }

    #validateIdleDays(value: unknown): number {
        if (!isValidWorktreeAutoCleanupDays(value)) {
            throw new HttpError(
                400,
                `Idle threshold must be a whole number of days from ${MIN_WORKTREE_AUTO_CLEANUP_DAYS} to ${MAX_WORKTREE_AUTO_CLEANUP_DAYS}.`,
            );
        }

        return value;
    }

    #loadOutcome(): AutoCleanupOutcome | null {
        if (this.#lastOutcome === undefined) {
            this.#lastOutcome = readLastOutcome(this.#app.dataDir);
        }

        return this.#lastOutcome;
    }

    #saveOutcome(outcome: AutoCleanupOutcome): void {
        this.#lastOutcome = outcome;

        try {
            writeJsonAtomic(join(this.#app.dataDir, AUTO_CLEANUP_STATE_FILE), outcome);
        } catch (error) {
            this.#app.log(`Could not save automatic worktree cleanup outcome: ${describe(error)}`);
        }
    }

    #extensionOff(): boolean {
        return (
            this.#extensionDisabled ||
            this.#app.config.extensionChoice("session-cleanup.ts") === false
        );
    }

    /** Start periodic scheduling after startup recovery finishes (never scans immediately at startup). */
    start(): void {
        if (this.#closed || this.#started) {
            return;
        }

        this.#started = true;

        if (this.#app.config.worktreeAutoCleanup.enabled && !this.#extensionOff()) {
            this.#scheduleNext(INITIAL_DELAY_MS);
        }

        this.#recoverCompletionReleases();
    }

    onExtensionDisabled(): void {
        this.#extensionDisabled = true;
        this.#cancelPendingAndRunning();
    }

    onExtensionEnabled(): void {
        this.#extensionDisabled = false;

        if (this.#started && !this.#closed && this.#app.config.worktreeAutoCleanup.enabled) {
            this.#scheduleNext(INITIAL_DELAY_MS);
        }
    }

    async close(): Promise<void> {
        this.#closed = true;
        this.#cancelPendingAndRunning();
        this.cancelAllCompletionReleases();
        await Promise.allSettled([
            ...(this.#running === undefined ? [] : [this.#running]),
            ...[...this.#completionInFlight.values()].map((entry) => entry.work),
        ]);
    }

    async latestEntryIdForHandoff(id: ConversationId): Promise<number | undefined> {
        if (this.#closed || !this.#app.config.worktreeCleanupOnComplete) {
            return undefined;
        }

        const rootId = this.#app.rootOf(id);
        const meta = this.#app.sessionMeta(rootId);

        if (!isCompletionCandidateMeta(meta)) {
            return undefined;
        }

        const latest = (
            await (await this.#app.conversation(rootId)).entries({}, 1, undefined, context)
        ).items[0];
        const entryId = latest === undefined ? undefined : Number(latest.id);

        return entryId !== undefined && Number.isSafeInteger(entryId) && entryId > 0
            ? entryId
            : undefined;
    }

    #completionDelayMs(): number {
        if (this.#app.worktreeCompletionGraceMs !== undefined) {
            return Math.max(0, this.#app.worktreeCompletionGraceMs);
        }

        return this.#app.config.worktreeCleanupDelayHours * HOUR_MS;
    }

    /**
     * Update `meta.worktreeReleaseHandoff` inside an archive/unarchive commit.
     * Keeps archival independent of explicit lead acceptance: preserves a still-valid `"accept"` handoff across
     * archive/unarchive toggles; when `options.issueNew !== false` (manual archival by a person), issues an `"archive"`
     * handoff for eligible linked workers without an active acceptance; when `options.issueNew === false`
     * (visibility-only `linkedSessions.archive`), never initiates a new completion handoff while preserving an existing
     * valid person/legacy archive handoff on a no-op (`wasArchived === true`); and revokes archive/legacy handoffs on
     * unarchive.
     */
    applyArchiveHandoff(
        meta: SessionMeta,
        archived: boolean,
        lastEntryId: number | undefined,
        actorRole: "owner" | "guest" | "viewer",
        options: { issueNew?: boolean; wasArchived?: boolean } = {},
    ): string | undefined {
        const policyGen = this.#app.config.worktreeCleanupOnCompleteGeneration;
        const existing = meta.worktreeReleaseHandoff;
        const validExisting =
            existing !== undefined &&
            this.#app.config.worktreeCleanupOnComplete &&
            policyGen >= 0 &&
            existing.policyGen === policyGen &&
            isCompletionCandidateMeta(meta) &&
            hasValidHandoffTimestamp(existing) &&
            Number.isSafeInteger(existing.lastEntryId) &&
            existing.lastEntryId > 0 &&
            (lastEntryId === undefined || existing.lastEntryId === lastEntryId);
        const keepActiveAccept = validExisting && existing.trigger === "accept";

        if (!archived) {
            if (keepActiveAccept) {
                return existing.token;
            }

            delete meta.worktreeReleaseHandoff;

            return undefined;
        }

        if (keepActiveAccept) {
            return existing.token;
        }

        if (options.issueNew === false) {
            if (options.wasArchived === true && validExisting && existing.trigger !== "accept") {
                return existing.token;
            }

            if (
                options.wasArchived !== true &&
                existing !== undefined &&
                existing.trigger !== "accept"
            ) {
                delete meta.worktreeReleaseHandoff;
            }

            return undefined;
        }

        if (
            actorRole !== "owner" ||
            !this.#app.config.worktreeCleanupOnComplete ||
            policyGen < 0 ||
            !isCompletionCandidateMeta(meta) ||
            lastEntryId === undefined
        ) {
            delete meta.worktreeReleaseHandoff;

            return undefined;
        }

        if (validExisting && existing.trigger !== "accept") {
            return existing.token;
        }

        const handoff: WorktreeReleaseHandoff = {
            token: randomUUID(),
            policyGen,
            at: this.#app.now(),
            lastEntryId,
            trigger: "archive",
        };

        meta.worktreeReleaseHandoff = handoff;

        return handoff.token;
    }

    /**
     * Write explicit lead-acceptance provenance (`trigger: "accept"`) onto `meta.worktreeReleaseHandoff` without
     * archiving or hiding the worker. Reuses an already-active acceptance handoff for the same entry and policy gen.
     */
    applyAcceptHandoff(
        meta: SessionMeta,
        lastEntryId: number,
        actorRole: "owner" | "guest" | "viewer",
    ): string | undefined {
        const policyGen = this.#app.config.worktreeCleanupOnCompleteGeneration;

        if (
            actorRole !== "owner" ||
            !this.#app.config.worktreeCleanupOnComplete ||
            policyGen < 0 ||
            !isCompletionCandidateMeta(meta) ||
            !Number.isSafeInteger(lastEntryId) ||
            lastEntryId <= 0
        ) {
            return undefined;
        }

        const existing = meta.worktreeReleaseHandoff;

        if (
            existing !== undefined &&
            existing.trigger === "accept" &&
            existing.policyGen === policyGen &&
            existing.lastEntryId === lastEntryId &&
            hasValidHandoffTimestamp(existing)
        ) {
            return existing.token;
        }

        const handoff: WorktreeReleaseHandoff = {
            token: randomUUID(),
            policyGen,
            at: this.#app.now(),
            lastEntryId,
            trigger: "accept",
        };

        meta.worktreeReleaseHandoff = handoff;

        return handoff.token;
    }

    scheduleCompletionRelease(
        id: ConversationId,
        expectedToken: string,
        options: { reschedule?: boolean } = {},
    ): void {
        const policyGen = this.#app.config.worktreeCleanupOnCompleteGeneration;

        if (this.#closed || !this.#app.config.worktreeCleanupOnComplete || policyGen < 0) {
            return;
        }

        const rootId = this.#app.rootOf(id);
        const numId = Number(rootId);
        const meta = this.#app.sessionMeta(rootId);
        const handoff = meta?.worktreeReleaseHandoff;

        if (
            !isCompletionCandidateMeta(meta) ||
            (handoffRequiresArchive(handoff) && meta.archived !== true) ||
            handoff === undefined ||
            handoff.token !== expectedToken ||
            handoff.policyGen !== policyGen ||
            !hasValidHandoffTimestamp(handoff)
        ) {
            return;
        }

        this.#recoveryPending.delete(numId);

        const existingTimer = this.#completionTimers.get(numId);

        if (existingTimer !== undefined) {
            if (existingTimer.token === expectedToken && options.reschedule !== true) {
                return;
            }

            clearTimeout(existingTimer.timer);
            this.#completionTimers.delete(numId);
        }

        const existingInFlight = this.#completionInFlight.get(numId);

        if (existingInFlight !== undefined && existingInFlight.token === expectedToken) {
            return;
        }

        const remainingMs = Math.max(0, handoff.at + this.#completionDelayMs() - this.#app.now());
        const waitMs = Math.min(Math.ceil(remainingMs), MAX_TIMEOUT_MS);
        const timer = setTimeout(() => {
            const currentTimer = this.#completionTimers.get(numId);

            if (currentTimer?.token === expectedToken) {
                this.#completionTimers.delete(numId);
            }

            if (
                this.#closed ||
                !this.#app.config.worktreeCleanupOnComplete ||
                this.#app.config.worktreeCleanupOnCompleteGeneration !== policyGen
            ) {
                this.#drainCompletionRecovery();

                return;
            }

            const currentMeta = this.#app.sessionMeta(rootId);
            const currentHandoff = currentMeta?.worktreeReleaseHandoff;

            if (
                !isCompletionCandidateMeta(currentMeta) ||
                (handoffRequiresArchive(currentHandoff) && currentMeta.archived !== true) ||
                currentHandoff === undefined ||
                currentHandoff.token !== expectedToken ||
                currentHandoff.policyGen !== policyGen ||
                !hasValidHandoffTimestamp(currentHandoff)
            ) {
                this.#drainCompletionRecovery();

                return;
            }

            if (this.#app.now() < currentHandoff.at + this.#completionDelayMs()) {
                this.scheduleCompletionRelease(rootId, expectedToken, { reschedule: true });

                return;
            }

            const prev = this.#completionInFlight.get(numId);

            if (prev !== undefined && prev.token !== expectedToken && !prev.abort.signal.aborted) {
                prev.abort.abort();
            }

            const abort = new AbortController();
            const entry = {
                token: expectedToken,
                abort,
                work: Promise.resolve(),
            };
            let shouldRearm = false;

            entry.work = (prev === undefined ? Promise.resolve() : prev.work.catch(() => {}))
                .then(async () => {
                    shouldRearm =
                        (await this.#runCompletionRelease(numId, expectedToken, abort.signal)) ===
                        "reschedule";
                })
                .finally(() => {
                    const isCurrent = this.#completionInFlight.get(numId) === entry;

                    if (isCurrent) {
                        this.#completionInFlight.delete(numId);
                    }

                    if (
                        isCurrent &&
                        shouldRearm &&
                        !this.#closed &&
                        !abort.signal.aborted &&
                        this.#app.config.worktreeCleanupOnComplete &&
                        this.#app.config.worktreeCleanupOnCompleteGeneration === policyGen
                    ) {
                        this.scheduleCompletionRelease(rootId, expectedToken, {
                            reschedule: true,
                        });
                    }

                    this.#drainCompletionRecovery();
                });

            this.#completionInFlight.set(numId, entry);
        }, waitMs);

        timer.unref();
        this.#completionTimers.set(numId, { token: expectedToken, timer });
    }

    /** Re-arm active completion release timers when the owner changes delay hours or the wall clock jumps. */
    rescheduleCompletionReleases(): void {
        if (this.#closed || !this.#app.config.worktreeCleanupOnComplete) {
            return;
        }

        for (const [numId, entry] of [...this.#completionTimers.entries()]) {
            this.scheduleCompletionRelease(numId as unknown as ConversationId, entry.token, {
                reschedule: true,
            });
        }
    }

    cancelCompletionRelease(id: ConversationId, options: { unarchived?: boolean } = {}): void {
        const numId = Number(this.#app.rootOf(id));

        this.#recoveryPending.delete(numId);
        const pending = this.#completionTimers.get(numId);

        if (pending !== undefined) {
            clearTimeout(pending.timer);
            this.#completionTimers.delete(numId);
        }

        const active = this.#completionInFlight.get(numId);

        if (active !== undefined && !active.abort.signal.aborted) {
            active.abort.abort();
        }

        if (options.unarchived === true) {
            this.#completionSkipNoted.delete(numId);
        }

        if (pending !== undefined) {
            this.#drainCompletionRecovery();
        }
    }

    cancelAllCompletionReleases(): void {
        this.#recoveryPending.clear();

        for (const pending of this.#completionTimers.values()) {
            clearTimeout(pending.timer);
        }

        this.#completionTimers.clear();

        for (const active of this.#completionInFlight.values()) {
            if (!active.abort.signal.aborted) {
                active.abort.abort();
            }
        }
    }

    #recoverableHandoffToken(meta: SessionMeta | undefined, policyGen: number): string | undefined {
        const handoff = meta?.worktreeReleaseHandoff;

        if (
            isCompletionCandidateMeta(meta) &&
            handoff !== undefined &&
            (!handoffRequiresArchive(handoff) || meta.archived === true) &&
            typeof handoff.token === "string" &&
            handoff.token !== "" &&
            handoff.policyGen === policyGen &&
            hasValidHandoffTimestamp(handoff) &&
            Number.isSafeInteger(handoff.lastEntryId) &&
            handoff.lastEntryId > 0
        ) {
            return handoff.token;
        }

        return undefined;
    }

    #drainCompletionRecovery(): void {
        if (this.#recoveryPending.size === 0) {
            return;
        }

        const policyGen = this.#app.config.worktreeCleanupOnCompleteGeneration;

        if (this.#closed || !this.#app.config.worktreeCleanupOnComplete || policyGen < 0) {
            this.#recoveryPending.clear();

            return;
        }

        for (const [numId, queued] of this.#recoveryPending) {
            if (
                this.#completionTimers.size + this.#completionInFlight.size >=
                MAX_STARTUP_COMPLETION_RECOVERY
            ) {
                break;
            }

            if (queued.policyGen !== policyGen) {
                this.#recoveryPending.clear();

                return;
            }

            this.#recoveryPending.delete(numId);

            if (this.#completionTimers.has(numId) || this.#completionInFlight.has(numId)) {
                continue;
            }

            const id = numId as unknown as ConversationId;

            if (
                this.#recoverableHandoffToken(this.#app.sessionMeta(id), policyGen) === queued.token
            ) {
                this.scheduleCompletionRelease(id, queued.token);
            }
        }
    }

    /**
     * Bounded startup recovery ONLY for explicit, still-current persisted completion release handoffs (`accept`,
     * manual `archive`, or legacy triggerless archived handoffs) whose inactivity delay was interrupted by a restart,
     * prioritized by earliest deadline under `MAX_STARTUP_COMPLETION_RECOVERY` (never replayed from
     * `archived + worktreeAutoRelease` alone).
     */
    #recoverCompletionReleases(): void {
        const policyGen = this.#app.config.worktreeCleanupOnCompleteGeneration;

        if (this.#closed || !this.#app.config.worktreeCleanupOnComplete || policyGen < 0) {
            return;
        }

        this.#recoveryPending.clear();

        const candidates: { numId: number; token: string; at: number; order: number }[] = [];

        for (const session of this.#app.sessions()) {
            const id = session.id as unknown as ConversationId;
            const meta = this.#app.sessionMeta(id);
            const token = this.#recoverableHandoffToken(meta, policyGen);

            if (token !== undefined && meta?.worktreeReleaseHandoff !== undefined) {
                candidates.push({
                    numId: Number(this.#app.rootOf(id)),
                    token,
                    at: meta.worktreeReleaseHandoff.at,
                    order: candidates.length,
                });
            }
        }

        candidates.sort((a, b) => a.at - b.at || a.order - b.order);

        for (const candidate of candidates) {
            this.#recoveryPending.set(candidate.numId, {
                token: candidate.token,
                policyGen,
            });
        }

        this.#drainCompletionRecovery();
    }

    async #consumeCompletionHandoff(id: number, expectedToken: string): Promise<void> {
        try {
            await this.#app.harness.commit(async (tx) => {
                const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                if (meta?.worktreeReleaseHandoff?.token === expectedToken) {
                    delete meta.worktreeReleaseHandoff;
                }
            }, context);
        } catch {}
    }

    #cancelPendingAndRunning(): void {
        if (this.#timer !== undefined) {
            clearTimeout(this.#timer);
            this.#timer = undefined;
        }

        if (this.#abort !== undefined && !this.#abort.signal.aborted) {
            this.#abort.abort();
        }
    }

    #scheduleNext(delayMs: number): void {
        if (this.#timer !== undefined) {
            clearTimeout(this.#timer);
            this.#timer = undefined;
        }

        if (this.#closed || this.#extensionOff() || !this.#app.config.worktreeAutoCleanup.enabled) {
            return;
        }

        this.#timer = setTimeout(() => {
            this.#timer = undefined;
            void this.runSweep("scheduled")
                .catch((error: unknown) =>
                    this.#app.log(`Automatic worktree cleanup failed: ${describe(error)}`),
                )
                .finally(() => {
                    if (
                        !this.#closed &&
                        !this.#extensionOff() &&
                        this.#app.config.worktreeAutoCleanup.enabled
                    ) {
                        this.#scheduleNext(SWEEP_INTERVAL_MS);
                    }
                });
        }, delayMs);
        this.#timer.unref();
    }

    status(userId: string): AutoCleanupStatus {
        this.#requireOwner(userId);

        return {
            config: this.#app.config.worktreeAutoCleanup,
            running: this.#running !== undefined,
            lastOutcome: this.#loadOutcome(),
            minIdleDays: MIN_WORKTREE_AUTO_CLEANUP_DAYS,
            maxIdleDays: MAX_WORKTREE_AUTO_CLEANUP_DAYS,
            maxRemovalsPerSweep: MAX_AUTO_REMOVALS_PER_SWEEP,
            maxEvaluationsPerRun: this.#budget.maxEvaluations,
        };
    }

    configure(userId: string, patch: { enabled?: unknown; idleDays?: unknown }): AutoCleanupStatus {
        this.#requireOwner(userId);
        const current = this.#app.config.worktreeAutoCleanup;
        const enabled =
            patch.enabled === undefined
                ? current.enabled
                : typeof patch.enabled === "boolean"
                  ? patch.enabled
                  : (() => {
                        throw new HttpError(400, "enabled must be true or false.");
                    })();
        const idleDays =
            patch.idleDays === undefined
                ? current.idleDays
                : this.#validateIdleDays(patch.idleDays);

        this.#app.config.worktreeAutoCleanup = { enabled, idleDays };

        if (!enabled) {
            this.#cancelPendingAndRunning();
        } else {
            // Abort any running sweep if the threshold changed so stricter limits take effect immediately.
            if (
                idleDays !== current.idleDays &&
                this.#abort !== undefined &&
                !this.#abort.signal.aborted
            ) {
                this.#abort.abort();
            }

            if (this.#started && !this.#closed && !this.#extensionOff()) {
                this.#scheduleNext(INITIAL_DELAY_MS);
            }
        }

        return this.status(userId);
    }

    async preview(
        userId: string,
        idleDaysInput?: unknown,
        signal?: AbortSignal,
    ): Promise<AutoCleanupPreview> {
        this.#requireOwner(userId);
        const idleDays =
            idleDaysInput === undefined
                ? this.#app.config.worktreeAutoCleanup.idleDays
                : this.#validateIdleDays(idleDaysInput);
        const now = this.#budget.clock();
        const runBudget = this.#createRunBudget(signal);
        const eligible: AutoCleanupPreviewItem[] = [];
        const skipped: AutoCleanupSkippedItem[] = [];
        let estimatedBytes = 0;
        let bytesTruncated = false;
        let evaluated = 0;
        let totalCandidates = 0;
        let truncated = false;
        let timedOut = false;

        try {
            const snapshot = await this.#snapshotState();
            const candidates = this.#archivedWorktreeSessions(snapshot.sessions);

            totalCandidates = candidates.length;
            const sizeBudget: SizeBudget = {
                remainingTotal: INVENTORY_LIMITS.maxTotalFiles,
                deadline: Date.now() + runBudget.remainingMs(),
                signal: runBudget.inspectionSignal,
            };

            for (const { id, meta } of candidates) {
                if (signal?.aborted) {
                    truncated = true;
                    break;
                }

                if (evaluated >= this.#budget.maxEvaluations) {
                    truncated = true;
                    break;
                }

                if (runBudget.isExpired()) {
                    timedOut = true;
                    truncated = true;
                    break;
                }

                const verdict = await this.#evaluateCandidate(
                    id,
                    meta,
                    idleDays,
                    now,
                    snapshot,
                    runBudget.inspectionSignal,
                    {
                        remainingMs: runBudget.remainingMs,
                        isExpired: runBudget.isExpired,
                    },
                );

                if (signal?.aborted) {
                    truncated = true;
                    break;
                }

                if (runBudget.isExpired()) {
                    timedOut = true;
                    truncated = true;
                    break;
                }

                evaluated++;

                if (verdict.eligible) {
                    sizeBudget.deadline = Date.now() + runBudget.remainingMs();
                    const sized = await boundedSizeOf(verdict.folder, sizeBudget);

                    if (signal?.aborted) {
                        truncated = true;
                        break;
                    }

                    estimatedBytes += sized.bytes;

                    if (sized.truncated) {
                        bytesTruncated = true;
                    }

                    eligible.push({
                        sessionId: id,
                        title: meta.title ?? "New session",
                        branch: verdict.worktree.branch,
                        path: verdict.folder,
                        updatedAt: meta.updatedAt,
                        bytes: sized.bytes,
                        ...(sized.truncated ? { bytesTruncated: true } : {}),
                    });
                } else {
                    skipped.push({
                        sessionId: id,
                        title: meta.title ?? "New session",
                        ...(meta.worktree?.branch === undefined
                            ? {}
                            : { branch: meta.worktree.branch }),
                        reason: verdict.reason,
                    });
                }
            }

            return {
                idleDays,
                eligible,
                skipped: skipped.slice(0, MAX_STORED_SKIPPED),
                skippedTotal: skipped.length,
                estimatedBytes,
                bytesTruncated,
                maxRemovalsPerSweep: MAX_AUTO_REMOVALS_PER_SWEEP,
                evaluatedCount: evaluated,
                totalCandidates,
                truncated,
                timedOut,
            };
        } finally {
            runBudget.dispose();
        }
    }

    async runSweep(
        trigger: "scheduled" | "manual" = "scheduled",
        options: { now?: number } = {},
    ): Promise<AutoCleanupOutcome | null> {
        if (this.#running !== undefined) {
            return this.#running;
        }

        const config = this.#app.config.worktreeAutoCleanup;

        if (!config.enabled) {
            return null;
        }

        if (this.#closed || this.#extensionOff() || this.#app.commands.stopping) {
            return null;
        }

        if (this.#isManualCleanupBusy()) {
            return null;
        }

        const controller = new AbortController();

        this.#abort = controller;
        const promise = this.#executeSweep(
            trigger,
            config.idleDays,
            controller.signal,
            options.now,
        ).finally(() => {
            if (this.#running === promise) {
                this.#running = undefined;
            }

            if (this.#abort === controller) {
                this.#abort = undefined;
            }
        });

        this.#running = promise;

        return promise;
    }

    async #executeSweep(
        trigger: "scheduled" | "manual",
        idleDays: number,
        signal: AbortSignal,
        nowOverride?: number,
    ): Promise<AutoCleanupOutcome> {
        const ranAt = nowOverride ?? this.#budget.clock();
        const runBudget = this.#createRunBudget(signal);
        const resumeAfter = this.#loadOutcome()?.nextCursor;
        const removed: AutoCleanupRemovedItem[] = [];
        const skipped: AutoCleanupSkippedItem[] = [];
        let bytesFreed = 0;
        let evaluated = 0;
        let totalCandidates = 0;
        let lastCursor: AutoCleanupCursor | undefined;
        let truncated = false;
        let timedOut = false;
        let cancelled = false;
        let fatalError: string | undefined;

        const isCancelled = (): boolean => {
            const current = this.#app.config.worktreeAutoCleanup;

            return (
                signal.aborted ||
                this.#closed ||
                this.#extensionOff() ||
                this.#app.commands.stopping ||
                !current.enabled ||
                current.idleDays !== idleDays
            );
        };

        try {
            const ownerUser = this.#app.config.users.find((user) => user.role === "owner");

            if (ownerUser === undefined) {
                throw new Error("No owner account is configured.");
            }

            const snapshot = await this.#snapshotState();
            const candidates = this.#archivedWorktreeSessions(snapshot.sessions);

            totalCandidates = candidates.length;
            const ordered = this.#orderCandidates(candidates, resumeAfter);
            const sizeBudget: SizeBudget = {
                remainingTotal: INVENTORY_LIMITS.maxTotalFiles,
                deadline: Date.now() + runBudget.remainingMs(),
                signal: runBudget.inspectionSignal,
            };

            for (const { id, meta } of ordered) {
                if (isCancelled() || this.#isManualCleanupBusy()) {
                    cancelled = true;
                    break;
                }

                if (removed.length >= MAX_AUTO_REMOVALS_PER_SWEEP) {
                    truncated = true;
                    break;
                }

                if (evaluated >= this.#budget.maxEvaluations) {
                    truncated = true;
                    break;
                }

                if (runBudget.isExpired()) {
                    timedOut = true;
                    truncated = true;
                    break;
                }

                const itemCursor: AutoCleanupCursor = {
                    updatedAt: meta.updatedAt,
                    sessionId: id,
                };
                const now = nowOverride ?? this.#budget.clock();
                const verdict = await this.#evaluateCandidate(
                    id,
                    meta,
                    idleDays,
                    now,
                    snapshot,
                    runBudget.inspectionSignal,
                    {
                        remainingMs: runBudget.remainingMs,
                        isExpired: runBudget.isExpired,
                    },
                );

                if (isCancelled()) {
                    cancelled = true;
                    break;
                }

                if (runBudget.isExpired()) {
                    lastCursor = itemCursor;
                    timedOut = true;
                    truncated = true;
                    break;
                }

                evaluated++;

                if (!verdict.eligible) {
                    skipped.push({
                        sessionId: id,
                        title: meta.title ?? "New session",
                        ...(meta.worktree?.branch === undefined
                            ? {}
                            : { branch: meta.worktree.branch }),
                        reason: verdict.reason,
                    });
                    lastCursor = itemCursor;
                    continue;
                }

                sizeBudget.deadline = Date.now() + runBudget.remainingMs();
                const sized = await boundedSizeOf(verdict.folder, sizeBudget);

                if (isCancelled() || this.#isManualCleanupBusy()) {
                    cancelled = true;
                    break;
                }

                if (runBudget.isExpired()) {
                    lastCursor = itemCursor;
                    timedOut = true;
                    truncated = true;
                    break;
                }

                const convId = id as unknown as ConversationId;
                const expectedWorktree = verdict.worktree;
                const expectedFolder = verdict.folder;
                let verifiedWtAdmin: string | undefined = verdict.wtAdmin;
                let verifiedCommonDir: string | undefined = verdict.commonDir;
                let idleRevalidated = false;

                try {
                    await this.#app.commands.removeWorktree(convId, ownerUser, false, {
                        skipBackgroundCheck: true,
                        beforeRemove: async () => {
                            await this.#beforeRevalidateForTest?.(id, expectedWorktree);

                            if (isCancelled()) {
                                cancelled = true;

                                throw new AutoCleanupSkipError(
                                    "Automatic cleanup was disabled, changed, or stopped.",
                                );
                            }

                            if (runBudget.isExpired()) {
                                throw new AutoCleanupBudgetError();
                            }

                            if (this.#isManualCleanupBusy()) {
                                throw new AutoCleanupSkipError(
                                    "Manual session cleanup started concurrently.",
                                );
                            }

                            const freshSnapshot = await this.#snapshotState();
                            const freshMeta = freshSnapshot.sessions[String(id)];

                            if (freshMeta === undefined) {
                                throw new AutoCleanupSkipError("Session no longer exists.");
                            }

                            const recheck = await this.#evaluateCandidate(
                                id,
                                freshMeta,
                                idleDays,
                                nowOverride ?? this.#budget.clock(),
                                freshSnapshot,
                                runBudget.inspectionSignal,
                                {
                                    ignoreSelfRemoving: expectedWorktree.path,
                                    remainingMs: runBudget.remainingMs,
                                    isExpired: runBudget.isExpired,
                                },
                            );

                            if (isCancelled()) {
                                cancelled = true;

                                throw new AutoCleanupSkipError(
                                    "Automatic cleanup was disabled, changed, or stopped.",
                                );
                            }

                            if (runBudget.isExpired()) {
                                throw new AutoCleanupBudgetError();
                            }

                            if (!recheck.eligible) {
                                throw new AutoCleanupSkipError(recheck.reason);
                            }

                            if (
                                recheck.folder !== expectedFolder ||
                                !sameWorktree(recheck.worktree, expectedWorktree)
                            ) {
                                throw new AutoCleanupSkipError(
                                    "Worktree changed during revalidation.",
                                );
                            }

                            verifiedWtAdmin = recheck.wtAdmin;
                            verifiedCommonDir = recheck.commonDir;
                            idleRevalidated = true;
                        },
                        check: () => {
                            this.#syncRevalidateBeforeGit(
                                id,
                                expectedWorktree,
                                expectedFolder,
                                idleDays,
                                nowOverride ?? this.#budget.clock(),
                                verifiedWtAdmin,
                                verifiedCommonDir,
                                isCancelled,
                                runBudget.isExpired,
                                undefined,
                                undefined,
                                undefined,
                                idleRevalidated,
                            );
                        },
                        activityNote: (worktree, cwd) =>
                            `automatically removed the idle worktree; the branch ${worktree.branch} stays, and Pi works in ${homePath(cwd)} again`,
                    });

                    removed.push({
                        sessionId: id,
                        title: meta.title ?? "New session",
                        branch: expectedWorktree.branch,
                        bytes: sized.bytes,
                    });
                    bytesFreed += sized.bytes;
                    lastCursor = itemCursor;
                } catch (error) {
                    if (error instanceof AutoCleanupBudgetError) {
                        lastCursor = itemCursor;
                        timedOut = true;
                        truncated = true;
                        break;
                    }

                    const reason =
                        error instanceof AutoCleanupSkipError ? error.skipReason : describe(error);

                    skipped.push({
                        sessionId: id,
                        title: meta.title ?? "New session",
                        branch: expectedWorktree.branch,
                        reason,
                    });
                    lastCursor = itemCursor;

                    if (isCancelled()) {
                        cancelled = true;
                        break;
                    }
                }

                await yieldTurn();
            }
        } catch (error) {
            fatalError = describe(error);
        } finally {
            runBudget.dispose();
        }

        cancelled ||= isCancelled();
        const incomplete = truncated || timedOut || cancelled || fatalError !== undefined;
        const nextCursor =
            incomplete && totalCandidates > 0 ? (lastCursor ?? resumeAfter) : undefined;

        const outcome: AutoCleanupOutcome = {
            version: 1,
            ranAt,
            finishedAt: this.#budget.clock(),
            trigger,
            idleDays,
            removed,
            skipped: skipped.slice(0, MAX_STORED_SKIPPED),
            skippedTotal: skipped.length,
            bytesFreed,
            evaluatedCount: evaluated,
            totalCandidates,
            ...(truncated ? { truncated: true } : {}),
            ...(timedOut ? { timedOut: true } : {}),
            ...(cancelled ? { cancelled: true } : {}),
            ...(nextCursor === undefined ? {} : { nextCursor }),
            ...(fatalError === undefined ? {} : { error: fatalError }),
        };

        this.#saveOutcome(outcome);

        if (removed.length > 0) {
            this.#app.log(
                `Automatic worktree cleanup removed ${removed.length} idle ${removed.length === 1 ? "worktree" : "worktrees"} (${bytesFreed} bytes).`,
            );
        }

        return outcome;
    }

    async #snapshotState(): Promise<{
        sessions: Record<string, SessionMeta>;
        deleted: Record<string, RemovedSession>;
        pendingPaths: Set<string>;
        legacyPendingNames: Set<string>;
    }> {
        const [sessionsDoc, deletedDoc, pendingRecords] = await Promise.all([
            this.#app.harness.snapshot(SessionsDoc, context),
            this.#app.harness.snapshot(DeletedDoc, context),
            readPendingWorktreeRecords(this.#app.dataDir),
        ]);
        const pendingPaths = new Set<string>();
        const legacyPendingNames = new Set<string>();

        for (const record of pendingRecords) {
            if (record.canonicalPath !== undefined) {
                pendingPaths.add(record.canonicalPath);
            } else {
                legacyPendingNames.add(record.name);
            }
        }

        return {
            sessions: sessionsDoc?.items ?? {},
            deleted: deletedDoc?.items ?? {},
            pendingPaths,
            legacyPendingNames,
        };
    }

    #archivedWorktreeSessions(
        sessions: Record<string, SessionMeta>,
    ): { id: number; meta: SessionMeta }[] {
        return Object.entries(sessions)
            .filter(
                ([, meta]) =>
                    meta.pip === undefined && meta.archived === true && meta.worktree !== undefined,
            )
            .map(([key, meta]) => ({ id: Number(key), meta }))
            .sort((a, b) => a.meta.updatedAt - b.meta.updatedAt || a.id - b.id);
    }

    #orderCandidates(
        candidates: { id: number; meta: SessionMeta }[],
        resumeAfter?: AutoCleanupCursor,
    ): { id: number; meta: SessionMeta }[] {
        if (resumeAfter === undefined || candidates.length <= 1) {
            return candidates;
        }

        const startIndex = candidates.findIndex(
            ({ id, meta }) =>
                meta.updatedAt > resumeAfter.updatedAt ||
                (meta.updatedAt === resumeAfter.updatedAt && id > resumeAfter.sessionId),
        );

        if (startIndex <= 0) {
            return candidates;
        }

        return [...candidates.slice(startIndex), ...candidates.slice(0, startIndex)];
    }

    async #evaluateCandidate(
        id: number,
        meta: SessionMeta,
        idleDays: number,
        now: number,
        snapshot: {
            sessions: Record<string, SessionMeta>;
            deleted: Record<string, RemovedSession>;
            pendingPaths: Set<string>;
            legacyPendingNames: Set<string>;
        },
        signal?: AbortSignal,
        options: {
            ignoreSelfRemoving?: string;
            remainingMs?: () => number;
            isExpired?: () => boolean;
            mode?: "idle" | "completion";
            expectedHandoff?: WorktreeReleaseHandoff;
        } = {},
    ): Promise<
        | {
              eligible: true;
              worktree: Worktree;
              folder: string;
              wtAdmin: string;
              commonDir: string;
              headOid?: string;
          }
        | { eligible: false; reason: string; notify?: boolean; notDueYet?: boolean }
    > {
        const app = this.#app;
        const completion = options.mode === "completion";
        const convId = id as unknown as ConversationId;
        const worktree = meta.worktree;

        if (meta.pip !== undefined) {
            return { eligible: false, reason: "PiP sessions are excluded.", notify: false };
        }

        if (
            (!completion || handoffRequiresArchive(options.expectedHandoff)) &&
            meta.archived !== true
        ) {
            return { eligible: false, reason: "Session is not archived.", notify: false };
        }

        if (worktree === undefined) {
            return { eligible: false, reason: "Session has no worktree.", notify: false };
        }

        if (completion) {
            if (
                !this.#completionHandoffActive(meta, options.expectedHandoff) ||
                meta.worktreeReleased !== undefined
            ) {
                return {
                    eligible: false,
                    reason: "Completion worktree release handoff is no longer active.",
                    notify: false,
                };
            }

            if (
                options.expectedHandoff !== undefined &&
                now < options.expectedHandoff.at + this.#completionDelayMs()
            ) {
                return {
                    eligible: false,
                    reason: "Worktree release inactivity delay has not elapsed yet.",
                    notify: false,
                    notDueYet: true,
                };
            }
        }

        if (
            workspaceScheme(meta.cwd) !== undefined ||
            workspaceScheme(worktree.path) !== undefined ||
            workspaceScheme(worktree.source) !== undefined
        ) {
            return { eligible: false, reason: "Remote workspaces are excluded." };
        }

        if (meta.createdBy === undefined) {
            return { eligible: false, reason: "Session ownership is unknown." };
        }

        const creator = app.config.userById(meta.createdBy);

        if (creator === undefined) {
            return { eligible: false, reason: "Session owner account is unknown." };
        }

        if (creator.role !== "owner") {
            return { eligible: false, reason: "Session belongs to another user." };
        }

        const tree = app.conversationsOf(convId);

        for (const each of tree) {
            const requesterId = app.attribution.requesterOf(each);

            if (requesterId !== undefined && app.config.userById(requesterId)?.role !== "owner") {
                return { eligible: false, reason: "Another user has activity in this session." };
            }
        }

        if (!worktree.branch.startsWith("pocket/")) {
            return { eligible: false, reason: "Branch is not Pocket-managed." };
        }

        const name = basename(worktree.path);
        const rootState = app.managedStorage.worktreeRootState(worktree.path);

        if (rootState === undefined) {
            return { eligible: false, reason: "Worktree path is outside Pocket's managed folder." };
        }

        if (rootState.state === "unavailable") {
            return { eligible: false, reason: "Managed worktree root is currently unavailable." };
        }

        if (rootState.state !== "verified") {
            return { eligible: false, reason: "Managed worktrees root could not be verified." };
        }

        let folder: string | undefined;

        try {
            folder = app.managedStorage.worktreeFolder(worktree.path);
        } catch {
            return { eligible: false, reason: "Worktree folder identity could not be verified." };
        }

        if (folder === undefined) {
            return {
                eligible: false,
                reason: "Worktree folder is already missing on disk.",
                notify: false,
            };
        }

        const canonicalFolder = canonicalOrResolved(folder);
        const defaultRoot = join(app.managedStorage.canonicalDataDir, "worktrees");

        if (!completion) {
            if (!Number.isFinite(meta.updatedAt) || meta.updatedAt <= 0) {
                return { eligible: false, reason: "Last activity time is unknown." };
            }

            if (now - meta.updatedAt < idleDays * DAY_MS) {
                return {
                    eligible: false,
                    reason: `Idle for less than ${idleDays} days.`,
                };
            }
        }

        for (const [otherKey, other] of Object.entries(snapshot.sessions)) {
            if (Number(otherKey) === id || other.pip !== undefined) {
                continue;
            }

            if (
                other.worktree !== undefined &&
                canonicalOrResolved(other.worktree.path) === canonicalFolder
            ) {
                return { eligible: false, reason: "Worktree is claimed by multiple sessions." };
            }
        }

        for (const record of Object.values(snapshot.deleted)) {
            if (
                record.worktree !== undefined &&
                canonicalOrResolved(record.worktree.path) === canonicalFolder
            ) {
                return { eligible: false, reason: "Held by an incomplete session removal." };
            }
        }

        if (
            snapshot.pendingPaths.has(canonicalFolder) ||
            (rootState.kind === "data-dir" && snapshot.legacyPendingNames.has(name)) ||
            hasPendingWorktreeFile(app.dataDir, folder, defaultRoot)
        ) {
            return { eligible: false, reason: "Worktree creation record is still pending." };
        }

        const treeIds = new Set(tree.map(Number));
        const inside = (cwd: string) => inWorktree(worktree, cwd);

        if (tree.some((each) => app.isBusy(each))) {
            return { eligible: false, reason: "Pi is working in this session." };
        }

        if (
            app.busyConversations().some((busy) => {
                const cwd = app.cwdOf(busy);

                return workspaceScheme(cwd) === undefined && inside(cwd);
            })
        ) {
            return { eligible: false, reason: "Pi is working in this worktree." };
        }

        const interrupted = (): boolean =>
            signal?.aborted === true || options.isExpired?.() === true;
        const gitTimeoutMs = (): number =>
            Math.max(
                1,
                Math.min(
                    INVENTORY_LIMITS.gitTimeoutMs,
                    options.remainingMs?.() ?? INVENTORY_LIMITS.gitTimeoutMs,
                ),
            );

        const bgState = await liveBackgroundTaskState(app, convId, { interrupted });

        if (bgState === "interrupted") {
            return { eligible: false, reason: "Evaluation interrupted." };
        }

        if (bgState !== "none") {
            return { eligible: false, reason: "Session has active background tasks." };
        }

        if (this.#hasActiveShellInWorktree(inside)) {
            return { eligible: false, reason: "Pocket shell command is running in this worktree." };
        }

        const shellState = await app.shell.liveState(convId, { interrupted });

        if (shellState === "interrupted") {
            return { eligible: false, reason: "Evaluation interrupted." };
        }

        if (shellState !== "none") {
            return { eligible: false, reason: "Session has active Pocket shell commands." };
        }

        // In-flight operations (skipping at most our own `whileRemoving` entry during revalidation).
        const inFlight = app.commands.isWorktreeInFlight(worktree, options);

        if (inFlight !== undefined) {
            return {
                eligible: false,
                reason:
                    inFlight === "removing"
                        ? "Worktree is already being removed."
                        : inFlight === "moving"
                          ? "A session is moving into this worktree."
                          : "A session is being created in this worktree.",
            };
        }

        for (const [otherKey, other] of Object.entries(snapshot.sessions)) {
            const otherId = Number(otherKey);

            if (treeIds.has(otherId) || other.pip !== undefined) {
                continue;
            }

            if (workspaceScheme(other.cwd) === undefined && inside(other.cwd)) {
                return { eligible: false, reason: "Another session works in this worktree." };
            }

            for (const otherConv of app.conversationsOf(otherId as unknown as ConversationId)) {
                const otherLiveCwd = app.cwdOf(otherConv);

                if (workspaceScheme(otherLiveCwd) === undefined && inside(otherLiveCwd)) {
                    return { eligible: false, reason: "Another session works in this worktree." };
                }
            }

            if (
                other.worktree !== undefined &&
                workspaceScheme(other.worktree.source) === undefined &&
                inside(other.worktree.source)
            ) {
                return {
                    eligible: false,
                    reason: "Another session's worktree was created from this worktree.",
                };
            }
        }

        if (meta.linkedFrom !== undefined) {
            const leadKey = String(meta.linkedFrom.id);
            const lead = snapshot.sessions[leadKey];
            const leadId = meta.linkedFrom.id as unknown as ConversationId;

            if (completion) {
                if (lead !== undefined) {
                    if (workspaceScheme(lead.cwd) === undefined && inside(lead.cwd)) {
                        return {
                            eligible: false,
                            reason: "Worktree overlaps its lead session's folder.",
                        };
                    }

                    if (
                        lead.worktree !== undefined &&
                        workspaceScheme(lead.worktree.path) === undefined &&
                        (inside(lead.worktree.path) || inWorktree(lead.worktree, worktree.path))
                    ) {
                        return {
                            eligible: false,
                            reason: "Worktree overlaps its lead session's worktree.",
                        };
                    }
                }
            } else if (lead !== undefined && (lead.archived !== true || app.isBusy(leadId))) {
                return { eligible: false, reason: "Linked lead session is still active." };
            }
        }

        for (const [otherKey, other] of Object.entries(snapshot.sessions)) {
            const otherId = Number(otherKey);

            if (otherId === id || other.pip !== undefined) {
                continue;
            }

            if (completion && other.linkedFrom?.id === id) {
                return {
                    eligible: false,
                    reason: "Session has a linked child and acts as a parent.",
                };
            }

            if (
                other.linkedFrom?.id === id &&
                (other.archived !== true || app.isBusy(otherId as unknown as ConversationId))
            ) {
                return { eligible: false, reason: "Has an active linked session." };
            }
        }

        if (completion) {
            if (app.runFailure(convId) !== undefined || app.runStop(convId) !== undefined) {
                return {
                    eligible: false,
                    reason: "Last run failed or was stopped instead of completing cleanly.",
                };
            }

            if (app.inboxCount(convId) > 0) {
                return { eligible: false, reason: "Session has queued follow-up messages." };
            }

            if (app.linkedSessions.hasPendingReport(convId)) {
                return {
                    eligible: false,
                    reason: "Worker still has a pending report for its lead.",
                };
            }

            if (app.waitingForPerson(convId)) {
                return {
                    eligible: false,
                    reason: "Session is waiting for a person's approval or answer.",
                };
            }

            const [live, inbox, held, schedules] = await Promise.all([
                app.harness.snapshot(LiveDoc, convId, context),
                app.harness.snapshot(InboxDoc, convId, context),
                app.harness.snapshot(HeldDoc, convId, context),
                app.schedules.list(convId),
            ]);

            if (
                live?.run !== undefined ||
                live?.runFailure !== undefined ||
                (live?.compactions?.length ?? 0) > 0
            ) {
                return {
                    eligible: false,
                    reason: "Last run did not complete cleanly or is still active.",
                };
            }

            if ((inbox?.items.filter((item) => item.mode !== "write").length ?? 0) > 0) {
                return { eligible: false, reason: "Session has queued follow-up messages." };
            }

            if ((held?.items.length ?? 0) > 0) {
                return { eligible: false, reason: "Session has held messages waiting to be sent." };
            }

            if (schedules.some((item) => item.paused === undefined)) {
                return { eligible: false, reason: "Session has active scheduled messages." };
            }

            // Verify durable evidence of at least one finished assistant reply (not mid-tool-use)
            // and confirm no newer transcript entries appeared since the archive handoff was issued.
            const recent = await (
                await app.conversation(convId)
            ).entries({}, 32, undefined, context);
            const latestEntryId =
                recent.items[0] === undefined ? undefined : Number(recent.items[0].id);

            if (
                options.expectedHandoff !== undefined &&
                latestEntryId !== options.expectedHandoff.lastEntryId
            ) {
                return {
                    eligible: false,
                    reason: "Worker received new activity after the archive handoff.",
                    notify: false,
                };
            }

            const hasCompletedReply = recent.items.some((entry) => {
                const reply = entry.model?.[0];

                return (
                    entry.kind === "pi.assistant" &&
                    !(reply?.role === "assistant" && reply.stopReason === "toolUse")
                );
            });

            if (!hasCompletedReply) {
                return { eligible: false, reason: "Worker has no completed reply yet." };
            }
        }

        if (interrupted()) {
            return { eligible: false, reason: "Evaluation interrupted." };
        }

        const locks = await inspectGitLocks(folder, worktree.gitDir);

        if (!locks.validPointer || locks.wtAdmin === undefined || locks.commonDir === undefined) {
            return {
                eligible: false,
                reason: "Worktree .git metadata could not be verified safely.",
            };
        }

        const lockReason = gitLockSkipReason(locks);

        if (lockReason !== undefined) {
            return { eligible: false, reason: lockReason };
        }

        if (interrupted()) {
            return { eligible: false, reason: "Evaluation interrupted." };
        }

        const symbolic = await git(folder, ["symbolic-ref", "-q", "HEAD"], {
            safeReadOnly: true,
            allowExit: [1],
            timeoutMs: gitTimeoutMs(),
            signal,
        }).catch(() => undefined);

        if (symbolic?.trim() !== `refs/heads/${worktree.branch}`) {
            return { eligible: false, reason: "Worktree is not checked out on its Pocket branch." };
        }

        if (interrupted()) {
            return { eligible: false, reason: "Evaluation interrupted." };
        }

        let headOid: string | undefined;

        if (completion) {
            const [headRaw, branchRaw] = await Promise.all([
                git(folder, ["rev-parse", "--verify", "HEAD"], {
                    safeReadOnly: true,
                    timeoutMs: gitTimeoutMs(),
                    signal,
                }).catch(() => undefined),
                git(folder, ["rev-parse", "--verify", `refs/heads/${worktree.branch}`], {
                    safeReadOnly: true,
                    timeoutMs: gitTimeoutMs(),
                    signal,
                }).catch(() => undefined),
            ]);
            const resolvedHead = headRaw?.trim();
            const resolvedBranch = branchRaw?.trim();

            if (
                resolvedHead === undefined ||
                resolvedBranch === undefined ||
                !/^[0-9a-f]{40,64}$/i.test(resolvedHead) ||
                resolvedHead !== resolvedBranch
            ) {
                return {
                    eligible: false,
                    reason: "Worktree HEAD does not match its Pocket branch tip.",
                };
            }

            headOid = resolvedHead;
        } else {
            // Verify HEAD commit timestamp: for legacy worktrees (`base === undefined`) or branches with new commits,
            // ensure HEAD is also older than the idle window, failing closed if unreadable.
            const headInfo = await git(folder, ["show", "-s", "--format=%H%n%ct", "HEAD"], {
                safeReadOnly: true,
                timeoutMs: gitTimeoutMs(),
                signal,
            }).catch(() => undefined);

            if (headInfo === undefined) {
                return { eligible: false, reason: "Could not verify worktree commit history." };
            }

            const [headSha = "", commitUnix = ""] = headInfo.replace(/\r\n/g, "\n").split("\n");
            const commitMs = Number(commitUnix.trim()) * 1000;

            if (!Number.isFinite(commitMs) || commitMs <= 0) {
                return { eligible: false, reason: "Could not verify worktree commit timestamp." };
            }

            if (
                (worktree.base === undefined || headSha.trim() !== worktree.base) &&
                now - commitMs < idleDays * DAY_MS
            ) {
                return {
                    eligible: false,
                    reason: `Worktree branch has commits newer than ${idleDays} days.`,
                };
            }
        }

        if (interrupted()) {
            return { eligible: false, reason: "Evaluation interrupted." };
        }

        const status = await inspectWorktreeGitStatus(folder, {
            signal,
            timeoutMs: gitTimeoutMs(),
        });
        const statusReason = strictCleanStatusReason(
            status,
            "Could not verify worktree Git status.",
        );

        if (statusReason !== undefined) {
            return { eligible: false, reason: statusReason };
        }

        const indexFlagReason = await inspectWorktreeIndexFlags(folder, {
            signal,
            timeoutMs: gitTimeoutMs(),
        });

        if (indexFlagReason !== undefined) {
            return { eligible: false, reason: indexFlagReason };
        }

        // Re-verify HEAD attachment synchronously after status to catch a detached HEAD switch between checks.
        if (!this.#wtAdminHeadMatchesBranch(locks.wtAdmin, worktree.branch)) {
            return {
                eligible: false,
                reason: "Worktree HEAD changed or became detached during verification.",
            };
        }

        return {
            eligible: true,
            worktree,
            folder,
            wtAdmin: locks.wtAdmin,
            commonDir: locks.commonDir,
            ...(headOid === undefined ? {} : { headOid }),
        };
    }

    #completionHandoffActive(
        meta: SessionMeta,
        expectedHandoff: WorktreeReleaseHandoff | undefined,
    ): boolean {
        return (
            expectedHandoff !== undefined &&
            hasValidHandoffTimestamp(expectedHandoff) &&
            this.#app.config.worktreeCleanupOnComplete &&
            this.#app.config.worktreeCleanupOnCompleteGeneration === expectedHandoff.policyGen &&
            meta.linkedFrom !== undefined &&
            meta.worktreeAutoRelease === true &&
            meta.worktreeAutoReleaseDisqualified !== true &&
            meta.worktreeReleaseHandoff?.token === expectedHandoff.token &&
            meta.worktreeReleaseHandoff.policyGen === expectedHandoff.policyGen &&
            meta.worktreeReleaseHandoff.at === expectedHandoff.at &&
            meta.worktreeReleaseHandoff.trigger === expectedHandoff.trigger
        );
    }

    #hasActiveShellInWorktree(inside: (cwd: string) => boolean): boolean {
        return this.#app.shell
            .activeCwds()
            .some((cwd) => workspaceScheme(cwd) === undefined && inside(cwd));
    }

    #isVerifiedWorktreeAt(targetPath: string, proof: ManagedFolderProof): boolean {
        try {
            return this.#app.managedStorage.verifyWorktreeAt(targetPath, proof) === targetPath;
        } catch {
            return false;
        }
    }

    #wtAdminHeadMatchesBranch(wtAdmin: string, branch: string): boolean {
        return readSmallRegularFileSync(join(wtAdmin, "HEAD")) === `ref: refs/heads/${branch}`;
    }

    #wtAdminGitdirMatchesFolder(wtAdmin: string, folder: string): boolean {
        const raw = readSmallRegularFileSync(join(wtAdmin, "gitdir"));

        return (
            raw !== undefined &&
            raw !== "" &&
            canonicalOrResolved(resolve(wtAdmin, raw)) === canonicalOrResolved(join(folder, ".git"))
        );
    }

    /** Synchronous final barrier executed inside `withRepoLock` immediately before `git worktree remove`. */
    #syncRevalidateBeforeGit(
        id: number,
        expectedWorktree: Worktree,
        expectedFolder: string,
        idleDays: number,
        now: number,
        wtAdmin: string | undefined,
        commonDir: string | undefined,
        isCancelled: () => boolean,
        isBudgetExpired: () => boolean,
        completionPhase?: "pre" | "post-mark",
        expectedHandoff?: WorktreeReleaseHandoff,
        isolatedState?: {
            isolatedPath: string;
            proof: ManagedFolderProof;
            wtAdmin: string;
            commonDir: string;
        },
        checkHeadRef = true,
    ): void {
        const completion = completionPhase !== undefined;

        if (isCancelled()) {
            throw new AutoCleanupSkipError("Automatic cleanup was disabled, changed, or stopped.");
        }

        if (isBudgetExpired()) {
            throw new AutoCleanupBudgetError();
        }

        if (this.#isManualCleanupBusy()) {
            throw new AutoCleanupSkipError("Manual session cleanup started concurrently.");
        }

        const app = this.#app;
        const convId = id as unknown as ConversationId;
        const meta = app.sessionMeta(convId);

        if (
            meta === undefined ||
            meta.pip !== undefined ||
            ((!completion || handoffRequiresArchive(expectedHandoff)) && meta.archived !== true) ||
            !sameWorktree(meta.worktree, expectedWorktree)
        ) {
            throw new AutoCleanupSkipError("Session or worktree state changed before removal.");
        }

        if (completion) {
            if (!this.#completionHandoffActive(meta, expectedHandoff)) {
                throw new AutoCleanupSkipError("Session eligibility changed before release.");
            }

            if (
                expectedHandoff !== undefined &&
                now < expectedHandoff.at + this.#completionDelayMs()
            ) {
                throw new AutoCleanupNotDueError();
            }

            if (
                completionPhase === "pre"
                    ? meta.worktreeReleased !== undefined
                    : meta.worktreeReleased?.state !== "releasing"
            ) {
                throw new AutoCleanupSkipError("Worktree release state changed before removal.");
            }
        }

        if (meta.createdBy === undefined || app.config.userById(meta.createdBy)?.role !== "owner") {
            throw new AutoCleanupSkipError("Session ownership changed before removal.");
        }

        if (
            !completion &&
            (!Number.isFinite(meta.updatedAt) || now - meta.updatedAt < idleDays * DAY_MS)
        ) {
            throw new AutoCleanupSkipError("Session became active before removal.");
        }

        const defaultRoot = join(app.managedStorage.canonicalDataDir, "worktrees");

        if (hasPendingWorktreeFile(app.dataDir, expectedFolder, defaultRoot)) {
            throw new AutoCleanupSkipError("Worktree creation record appeared before removal.");
        }

        const inside = (cwd: string) => inWorktree(expectedWorktree, cwd);
        const tree = app.conversationsOf(convId);

        for (const each of tree) {
            const requesterId = app.attribution.requesterOf(each);

            if (requesterId !== undefined && app.config.userById(requesterId)?.role !== "owner") {
                throw new AutoCleanupSkipError("Another user has activity in this session.");
            }
        }

        if (
            tree.some((each) => app.isBusy(each)) ||
            app.busyConversations().some((busy) => {
                const cwd = app.cwdOf(busy);

                return workspaceScheme(cwd) === undefined && inside(cwd);
            })
        ) {
            throw new AutoCleanupSkipError("Pi started working in the worktree.");
        }

        if (app.shell.hasActive(convId) || this.#hasActiveShellInWorktree(inside)) {
            throw new AutoCleanupSkipError("Session has active Pocket shell commands.");
        }

        if (
            completion &&
            (app.inboxCount(convId) > 0 ||
                app.linkedSessions.hasPendingReport(convId) ||
                app.waitingForPerson(convId) ||
                app.runFailure(convId) !== undefined ||
                app.runStop(convId) !== undefined)
        ) {
            throw new AutoCleanupSkipError("Session became active or gained dependencies.");
        }

        const inFlight = app.commands.isWorktreeInFlight(expectedWorktree, {
            ignoreSelfRemoving: expectedWorktree.path,
        });

        if (inFlight !== undefined) {
            throw new AutoCleanupSkipError("Another worktree operation is in flight.");
        }

        const treeIds = new Set(tree.map(Number));

        if (meta.linkedFrom !== undefined) {
            const leadId = meta.linkedFrom.id as unknown as ConversationId;
            const lead = app.sessionMeta(leadId);

            if (completion) {
                if (lead !== undefined) {
                    if (workspaceScheme(lead.cwd) === undefined && inside(lead.cwd)) {
                        throw new AutoCleanupSkipError(
                            "Worktree overlaps its lead session's folder.",
                        );
                    }

                    if (
                        lead.worktree !== undefined &&
                        workspaceScheme(lead.worktree.path) === undefined &&
                        (inside(lead.worktree.path) ||
                            inWorktree(lead.worktree, expectedWorktree.path))
                    ) {
                        throw new AutoCleanupSkipError(
                            "Worktree overlaps its lead session's worktree.",
                        );
                    }
                }
            } else if (lead !== undefined && (lead.archived !== true || app.isBusy(leadId))) {
                throw new AutoCleanupSkipError("Linked lead session is still active.");
            }
        }

        for (const session of app.sessions()) {
            if (treeIds.has(session.id)) {
                continue;
            }

            const otherId = session.id as unknown as ConversationId;
            const otherMeta = app.sessionMeta(otherId);

            if (completion && otherMeta?.linkedFrom?.id === id) {
                throw new AutoCleanupSkipError("Session has a linked child and acts as a parent.");
            }

            if (
                otherMeta?.linkedFrom?.id === id &&
                (otherMeta.archived !== true || app.isBusy(otherId))
            ) {
                throw new AutoCleanupSkipError("Has an active linked session.");
            }

            if (
                otherMeta?.worktree !== undefined &&
                workspaceScheme(otherMeta.worktree.source) === undefined &&
                inside(otherMeta.worktree.source)
            ) {
                throw new AutoCleanupSkipError(
                    "Another session's worktree was created from this worktree.",
                );
            }

            for (const otherConv of app.conversationsOf(otherId)) {
                const cwd = app.cwdOf(otherConv);

                if (workspaceScheme(cwd) === undefined && inside(cwd)) {
                    throw new AutoCleanupSkipError(
                        "Another session started working in the worktree.",
                    );
                }
            }
        }

        const activeWtAdmin = isolatedState?.wtAdmin ?? wtAdmin;
        const activeCommonDir = isolatedState?.commonDir ?? commonDir;

        if (isolatedState !== undefined) {
            if (!this.#isVerifiedWorktreeAt(isolatedState.isolatedPath, isolatedState.proof)) {
                throw new AutoCleanupSkipError(
                    "Isolated worktree identity could not be verified before removal.",
                );
            }

            if (lstatSync(expectedFolder, { throwIfNoEntry: false }) !== undefined) {
                throw new AutoCleanupSkipError(
                    "Original worktree path became occupied during release.",
                );
            }
        } else {
            const folder = app.managedStorage.worktreeFolder(expectedWorktree.path);

            if (folder !== expectedFolder) {
                throw new AutoCleanupSkipError("Worktree folder changed before removal.");
            }
        }

        if (activeWtAdmin === undefined || activeCommonDir === undefined) {
            throw new AutoCleanupSkipError("Worktree Git metadata could not be verified.");
        }

        const wtStat = lstatSync(activeWtAdmin, { throwIfNoEntry: false });
        const commonStat = lstatSync(activeCommonDir, { throwIfNoEntry: false });

        if (
            wtStat === undefined ||
            wtStat.isSymbolicLink() ||
            !wtStat.isDirectory() ||
            commonStat === undefined ||
            commonStat.isSymbolicLink() ||
            !commonStat.isDirectory()
        ) {
            throw new AutoCleanupSkipError("Worktree Git metadata changed before removal.");
        }

        for (const lockName of ["locked", "index.lock", "HEAD.lock"]) {
            if (lstatSync(join(activeWtAdmin, lockName), { throwIfNoEntry: false }) !== undefined) {
                throw new AutoCleanupSkipError(`Git lock appeared (${lockName}).`);
            }
        }

        for (const lockName of ["index.lock", "packed-refs.lock", "config.lock"]) {
            if (
                lstatSync(join(activeCommonDir, lockName), { throwIfNoEntry: false }) !== undefined
            ) {
                throw new AutoCleanupSkipError(`Git lock appeared (${lockName}).`);
            }
        }

        if (
            checkHeadRef &&
            !this.#wtAdminHeadMatchesBranch(activeWtAdmin, expectedWorktree.branch)
        ) {
            throw new AutoCleanupSkipError(
                "Worktree HEAD is no longer attached to its Pocket branch.",
            );
        }
    }

    async #verifyIsolatedCompletionWorktree(
        id: number,
        expectedWorktree: Worktree,
        expectedFolder: string,
        isolatedPath: string,
        proof: ManagedFolderProof,
        expectedHead: string,
        expectedHandoff: WorktreeReleaseHandoff,
        signal: AbortSignal,
        isCancelled: () => boolean,
    ): Promise<{ wtAdmin: string; commonDir: string }> {
        const app = this.#app;
        const convId = id as unknown as ConversationId;

        if (this.#afterIsolateForTest !== undefined) {
            await this.#afterIsolateForTest(id, isolatedPath);
        }

        if (isCancelled()) {
            throw new AutoCleanupSkipError(
                "Completed worker worktree cleanup was disabled, cancelled, or stopped.",
            );
        }

        if (!this.#isVerifiedWorktreeAt(isolatedPath, proof)) {
            throw new AutoCleanupSkipError(
                "Isolated worktree folder identity could not be verified.",
            );
        }

        if (lstatSync(expectedFolder, { throwIfNoEntry: false }) !== undefined) {
            throw new AutoCleanupSkipError(
                "Original worktree path became occupied during isolation.",
            );
        }

        const fresh = await this.#snapshotState();
        const freshMeta = fresh.sessions[String(id)];

        if (
            isCancelled() ||
            freshMeta === undefined ||
            freshMeta.pip !== undefined ||
            (handoffRequiresArchive(expectedHandoff) && freshMeta.archived !== true) ||
            !this.#completionHandoffActive(freshMeta, expectedHandoff) ||
            freshMeta.worktreeReleased?.state !== "releasing" ||
            freshMeta.worktreeReleased.handoffToken !== expectedHandoff.token ||
            !sameWorktree(freshMeta.worktree, expectedWorktree)
        ) {
            throw new AutoCleanupSkipError(
                "Completion worktree release authorization changed during isolation.",
            );
        }

        if (app.now() < expectedHandoff.at + this.#completionDelayMs()) {
            throw new AutoCleanupNotDueError();
        }

        const bgState = await liveBackgroundTaskState(app, convId, {
            interrupted: () => isCancelled(),
        });

        if (bgState !== "none") {
            throw new AutoCleanupSkipError(
                bgState === "interrupted"
                    ? "Verification interrupted."
                    : "Session has active background tasks.",
            );
        }

        const shellState = await app.shell.liveState(convId, {
            interrupted: () => isCancelled(),
        });

        if (shellState !== "none") {
            throw new AutoCleanupSkipError(
                shellState === "interrupted"
                    ? "Verification interrupted."
                    : "Session has active Pocket shell commands.",
            );
        }

        const [live, inbox, held, schedules, recent] = await Promise.all([
            app.harness.snapshot(LiveDoc, convId, context),
            app.harness.snapshot(InboxDoc, convId, context),
            app.harness.snapshot(HeldDoc, convId, context),
            app.schedules.list(convId),
            (await app.conversation(convId)).entries({}, 1, undefined, context),
        ]);

        if (
            isCancelled() ||
            live?.run !== undefined ||
            live?.runFailure !== undefined ||
            (live?.compactions?.length ?? 0) > 0 ||
            (inbox?.items.filter((item) => item.mode !== "write").length ?? 0) > 0 ||
            (held?.items.length ?? 0) > 0 ||
            schedules.some((item) => item.paused === undefined)
        ) {
            throw new AutoCleanupSkipError("Session became active or gained pending work.");
        }

        const latestEntryId =
            recent.items[0] === undefined ? undefined : Number(recent.items[0].id);

        if (latestEntryId !== expectedHandoff.lastEntryId) {
            throw new AutoCleanupSkipError(
                "Worker received new activity after the archive handoff.",
            );
        }

        const isoLocks = await inspectGitLocks(isolatedPath, expectedWorktree.gitDir);

        if (
            !isoLocks.validPointer ||
            isoLocks.wtAdmin === undefined ||
            isoLocks.commonDir === undefined ||
            !this.#wtAdminGitdirMatchesFolder(isoLocks.wtAdmin, isolatedPath)
        ) {
            throw new AutoCleanupSkipError(
                "Isolated worktree .git metadata could not be verified safely.",
            );
        }

        const isoLockReason = gitLockSkipReason(isoLocks);

        if (isoLockReason !== undefined) {
            throw new AutoCleanupSkipError(isoLockReason);
        }

        if (isCancelled()) {
            throw new AutoCleanupSkipError(
                "Completed worker worktree cleanup was disabled, cancelled, or stopped.",
            );
        }

        const timeoutMs = INVENTORY_LIMITS.gitTimeoutMs;
        const [symbolic, isoHeadRaw, branchTipRaw] = await Promise.all([
            git(isolatedPath, ["symbolic-ref", "-q", "HEAD"], {
                safeReadOnly: true,
                allowExit: [1],
                timeoutMs,
                signal,
            }).catch(() => undefined),
            git(isolatedPath, ["rev-parse", "--verify", "HEAD"], {
                safeReadOnly: true,
                timeoutMs,
                signal,
            }).catch(() => undefined),
            git(isolatedPath, ["rev-parse", "--verify", `refs/heads/${expectedWorktree.branch}`], {
                safeReadOnly: true,
                timeoutMs,
                signal,
            }).catch(() => undefined),
        ]);

        if (isCancelled()) {
            throw new AutoCleanupSkipError(
                "Completed worker worktree cleanup was disabled, cancelled, or stopped.",
            );
        }

        if (symbolic?.trim() !== `refs/heads/${expectedWorktree.branch}`) {
            throw new AutoCleanupSkipError(
                "Worktree is not checked out on its Pocket branch after isolation.",
            );
        }

        const isoHead = isoHeadRaw?.trim();
        const branchTip = branchTipRaw?.trim();

        if (isoHead !== expectedHead || branchTip !== expectedHead) {
            throw new AutoCleanupSkipError("Worktree HEAD commit changed before removal.");
        }

        const status = await inspectWorktreeGitStatus(isolatedPath, { signal, timeoutMs });

        if (isCancelled()) {
            throw new AutoCleanupSkipError(
                "Completed worker worktree cleanup was disabled, cancelled, or stopped.",
            );
        }

        const isoStatusReason = strictCleanStatusReason(
            status,
            "Could not verify isolated worktree Git status.",
        );

        if (isoStatusReason !== undefined) {
            throw new AutoCleanupSkipError(isoStatusReason);
        }

        const isoIndexFlagReason = await inspectWorktreeIndexFlags(isolatedPath, {
            signal,
            timeoutMs,
        });

        if (isCancelled()) {
            throw new AutoCleanupSkipError(
                "Completed worker worktree cleanup was disabled, cancelled, or stopped.",
            );
        }

        if (isoIndexFlagReason !== undefined) {
            throw new AutoCleanupSkipError(isoIndexFlagReason);
        }

        if (!this.#wtAdminHeadMatchesBranch(isoLocks.wtAdmin, expectedWorktree.branch)) {
            throw new AutoCleanupSkipError(
                "Worktree HEAD changed or became detached after isolation.",
            );
        }

        return { wtAdmin: isoLocks.wtAdmin, commonDir: isoLocks.commonDir };
    }

    async #noteCompletionSkip(
        id: number,
        reason: string,
        trigger?: WorktreeReleaseTrigger,
    ): Promise<void> {
        if (this.#completionSkipNoted.has(id)) {
            return;
        }

        const app = this.#app;
        const convId = id as unknown as ConversationId;
        const meta = app.sessionMeta(convId);
        const ownerUser =
            meta?.createdBy === undefined ? undefined : app.config.userById(meta.createdBy);

        if (ownerUser === undefined || ownerUser.role !== "owner") {
            return;
        }

        this.#completionSkipNoted.add(id);
        const contextText =
            trigger === "accept"
                ? `kept the worker worktree after acceptance: ${reason}`
                : `kept the worker worktree after archiving: ${reason}`;

        await app.collab.activity(convId, ownerUser, contextText, false).catch(() => {});
    }

    async #runCompletionRelease(
        id: number,
        expectedToken: string,
        signal: AbortSignal,
    ): Promise<"done" | "reschedule"> {
        const app = this.#app;
        const convId = id as unknown as ConversationId;
        const initialMeta = app.sessionMeta(convId);
        const expectedHandoff = initialMeta?.worktreeReleaseHandoff;

        if (
            this.#closed ||
            signal.aborted ||
            !app.config.worktreeCleanupOnComplete ||
            this.#isManualCleanupBusy() ||
            expectedHandoff === undefined ||
            expectedHandoff.token !== expectedToken ||
            expectedHandoff.policyGen !== app.config.worktreeCleanupOnCompleteGeneration
        ) {
            return "done";
        }

        const isCancelled = (): boolean =>
            this.#closed ||
            signal.aborted ||
            !app.config.worktreeCleanupOnComplete ||
            app.config.worktreeCleanupOnCompleteGeneration !== expectedHandoff.policyGen;

        const snapshot = await this.#snapshotState();
        const meta = snapshot.sessions[String(id)];

        if (meta === undefined || isCancelled()) {
            return "done";
        }

        const now = app.now();
        const evaluation = await this.#evaluateCandidate(id, meta, 0, now, snapshot, signal, {
            mode: "completion",
            expectedHandoff,
        });

        if (isCancelled()) {
            if (!this.#closed) {
                await this.#consumeCompletionHandoff(id, expectedToken);
            }

            return "done";
        }

        if (!evaluation.eligible) {
            if (evaluation.notDueYet === true) {
                return "reschedule";
            }

            await this.#consumeCompletionHandoff(id, expectedToken);

            if (evaluation.notify !== false) {
                await this.#noteCompletionSkip(id, evaluation.reason, expectedHandoff.trigger);
            }

            return "done";
        }

        if (evaluation.headOid === undefined) {
            await this.#consumeCompletionHandoff(id, expectedToken);

            return "done";
        }

        let currentWtAdmin = evaluation.wtAdmin;
        let currentCommonDir = evaluation.commonDir;
        const ownerId = meta.createdBy;

        try {
            await app.commands.releaseCompletedWorktree(convId, evaluation.worktree, {
                handoffToken: expectedHandoff.token,
                policyGen: expectedHandoff.policyGen,
                beforeRemove: async () => {
                    if (this.#beforeRevalidateForTest !== undefined) {
                        await this.#beforeRevalidateForTest(id, evaluation.worktree);
                    }

                    if (isCancelled()) {
                        throw new AutoCleanupSkipError(
                            "Completed worker worktree cleanup was disabled or stopped.",
                        );
                    }

                    const fresh = await this.#snapshotState();
                    const freshMeta = fresh.sessions[String(id)];

                    if (freshMeta === undefined) {
                        throw new AutoCleanupSkipError("Session disappeared before release.");
                    }

                    const recheck = await this.#evaluateCandidate(
                        id,
                        freshMeta,
                        0,
                        app.now(),
                        fresh,
                        signal,
                        {
                            mode: "completion",
                            expectedHandoff,
                            ignoreSelfRemoving: evaluation.worktree.path,
                        },
                    );

                    if (isCancelled()) {
                        throw new AutoCleanupSkipError(
                            "Completed worker worktree cleanup was disabled or stopped.",
                        );
                    }

                    if (!recheck.eligible) {
                        if (recheck.notDueYet === true) {
                            throw new AutoCleanupNotDueError();
                        }

                        throw new AutoCleanupSkipError(recheck.reason);
                    }

                    if (
                        !sameWorktree(recheck.worktree, evaluation.worktree) ||
                        recheck.folder !== evaluation.folder ||
                        recheck.headOid === undefined
                    ) {
                        throw new AutoCleanupSkipError(
                            "Worktree identity changed during final verification.",
                        );
                    }

                    currentWtAdmin = recheck.wtAdmin;
                    currentCommonDir = recheck.commonDir;

                    return {
                        folder: recheck.folder,
                        expectedHead: recheck.headOid,
                        wtAdmin: recheck.wtAdmin,
                        commonDir: recheck.commonDir,
                    };
                },
                verifyIsolated: (isolatedPath, proof, expectedHead) =>
                    this.#verifyIsolatedCompletionWorktree(
                        id,
                        evaluation.worktree,
                        evaluation.folder,
                        isolatedPath,
                        proof,
                        expectedHead,
                        expectedHandoff,
                        signal,
                        isCancelled,
                    ),
                check: (phase, isolatedState) =>
                    this.#syncRevalidateBeforeGit(
                        id,
                        evaluation.worktree,
                        evaluation.folder,
                        0,
                        app.now(),
                        currentWtAdmin,
                        currentCommonDir,
                        isCancelled,
                        () => false,
                        phase,
                        expectedHandoff,
                        isolatedState,
                    ),
            });
        } catch (error) {
            if (error instanceof AutoCleanupNotDueError) {
                if (isCancelled()) {
                    if (!this.#closed) {
                        await this.#consumeCompletionHandoff(id, expectedToken);
                    }

                    return "done";
                }

                return "reschedule";
            }

            if (!this.#closed) {
                await this.#consumeCompletionHandoff(id, expectedToken);
            }

            if (error instanceof AutoCleanupSkipError) {
                if (
                    !isCancelled() &&
                    (!handoffRequiresArchive(expectedHandoff) ||
                        app.sessionMeta(convId)?.archived === true) &&
                    !this.#closed
                ) {
                    await this.#noteCompletionSkip(id, error.message, expectedHandoff.trigger);
                }

                return "done";
            }

            app.log(
                `Completed linked-worker worktree release skipped for session ${String(id)}: ${describe(error)}`,
            );

            return "done";
        }

        this.#completionSkipNoted.delete(id);
        const ownerUser = ownerId === undefined ? undefined : app.config.userById(ownerId);

        if (ownerUser !== undefined) {
            await app.collab
                .activity(
                    convId,
                    ownerUser,
                    `released the completed worker worktree; the branch ${evaluation.worktree.branch} stays in the repository`,
                    false,
                )
                .catch(() => {});
        }

        app.log(
            `Released completed linked-worker worktree ${evaluation.worktree.path} for session ${String(id)} (branch ${evaluation.worktree.branch} retained).`,
        );

        return "done";
    }
}
