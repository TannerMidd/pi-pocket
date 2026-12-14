import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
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
import { DeletedDoc, HeldDoc, type RemovedSession, type SessionMeta, SessionsDoc } from "./docs.ts";
import { describe, HttpError } from "./errors.ts";
import { git } from "./git.ts";
import { homePath, workspaceScheme } from "./paths.ts";
import {
    boundedSizeOf,
    canonicalOrResolved,
    hasPendingWorktreeFile,
    inspectGitLocks,
    inspectWorktreeGitStatus,
    INVENTORY_LIMITS,
    readPendingWorktreeRecords,
    type SizeBudget,
} from "./worktree-inventory.ts";
import { inWorktree, type Worktree } from "./worktrees.ts";

const context = BACKGROUND_CONTEXT;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Delay after startup before the first scheduled sweep runs, avoiding heavy startup disk/git work. */
const INITIAL_DELAY_MS = 5 * 60 * 1000;
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

const MAX_AUTO_REMOVALS_PER_SWEEP = 20;
/** Maximum archived worktree candidates evaluated in a single preview or sweep (including protected entries). */
const MAX_AUTO_EVALUATIONS_PER_RUN = INVENTORY_LIMITS.maxEntries;
const MAX_AUTO_RUN_MS = INVENTORY_LIMITS.maxScanMs;
const MAX_STORED_SKIPPED = 50;
const AUTO_CLEANUP_STATE_FILE = "worktree-auto-cleanup.json";
/** Short grace window after explicit worker archival before releasing a stamped completed linked worker's worktree. */
const COMPLETION_GRACE_MS = 30_000;
/** Upper bound on stamped archived linked workers queued for bounded startup recovery (never a mass sweep). */
const MAX_STARTUP_COMPLETION_RECOVERY = 16;

const yieldTurn = (): Promise<void> => new Promise((resolveTurn) => setImmediate(resolveTurn));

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
    readonly #completionTimers = new Map<number, NodeJS.Timeout>();
    readonly #completionInFlight = new Map<number, Promise<void>>();
    readonly #completionSkipNoted = new Set<number>();
    /** Test-only hook invoked inside `withRepoLock` immediately before final async revalidation. */
    #beforeRevalidateForTest:
        ((sessionId: number, worktree: Worktree) => Promise<void> | void) | undefined;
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
            ...this.#completionInFlight.values(),
        ]);
    }

    /** Schedule a short-grace completion release for a stamped, archived, owner-controlled linked worker. */
    scheduleCompletionRelease(id: ConversationId): void {
        if (this.#closed || !this.#app.config.worktreeCleanupOnComplete) {
            return;
        }

        const numId = Number(id);
        const meta = this.#app.sessionMeta(id);

        if (
            meta === undefined ||
            meta.archived !== true ||
            meta.linkedFrom === undefined ||
            meta.worktreeAutoRelease !== true ||
            meta.worktreeAutoReleaseDisqualified === true ||
            meta.worktree === undefined ||
            meta.worktreeReleased !== undefined
        ) {
            return;
        }

        if (this.#completionTimers.has(numId) || this.#completionInFlight.has(numId)) {
            return;
        }

        const delayMs = Math.max(0, this.#app.worktreeCompletionGraceMs ?? COMPLETION_GRACE_MS);
        const timer = setTimeout(() => {
            this.#completionTimers.delete(numId);

            if (this.#closed || !this.#app.config.worktreeCleanupOnComplete) {
                return;
            }

            const work = this.#runCompletionRelease(numId).finally(() => {
                if (this.#completionInFlight.get(numId) === work) {
                    this.#completionInFlight.delete(numId);
                }
            });

            this.#completionInFlight.set(numId, work);
        }, delayMs);

        timer.unref();
        this.#completionTimers.set(numId, timer);
    }

    /** Cancel a pending completion release (on unarchive, new message/activity, or owner disable). */
    cancelCompletionRelease(id: ConversationId, options: { unarchived?: boolean } = {}): void {
        const numId = Number(id);
        const timer = this.#completionTimers.get(numId);

        if (timer !== undefined) {
            clearTimeout(timer);
            this.#completionTimers.delete(numId);
        }

        if (options.unarchived === true) {
            this.#completionSkipNoted.delete(numId);
        }
    }

    /** Cancel all pending completion-release grace timers (when the owner turns the setting off or on shutdown). */
    cancelAllCompletionReleases(): void {
        for (const timer of this.#completionTimers.values()) {
            clearTimeout(timer);
        }

        this.#completionTimers.clear();
    }

    /** Bounded startup recovery for stamped eligible linked workers whose grace window was cut off by a restart. */
    #recoverCompletionReleases(): void {
        if (this.#closed || !this.#app.config.worktreeCleanupOnComplete) {
            return;
        }

        let scheduled = 0;

        for (const session of this.#app.sessions()) {
            if (scheduled >= MAX_STARTUP_COMPLETION_RECOVERY) {
                break;
            }

            const id = session.id as unknown as ConversationId;
            const meta = this.#app.sessionMeta(id);

            if (
                meta?.archived === true &&
                meta.linkedFrom !== undefined &&
                meta.worktreeAutoRelease === true &&
                meta.worktreeAutoReleaseDisqualified !== true &&
                meta.worktree !== undefined &&
                meta.worktreeReleased === undefined
            ) {
                this.scheduleCompletionRelease(id);
                scheduled++;
            }
        }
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
                                recheck.worktree.path !== expectedWorktree.path ||
                                recheck.worktree.branch !== expectedWorktree.branch ||
                                recheck.worktree.source !== expectedWorktree.source
                            ) {
                                throw new AutoCleanupSkipError(
                                    "Worktree changed during revalidation.",
                                );
                            }

                            verifiedWtAdmin = recheck.wtAdmin;
                            verifiedCommonDir = recheck.commonDir;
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
        } = {},
    ): Promise<
        | { eligible: true; worktree: Worktree; folder: string; wtAdmin: string; commonDir: string }
        | { eligible: false; reason: string; notify?: boolean }
    > {
        const app = this.#app;
        const completion = options.mode === "completion";
        const convId = id as unknown as ConversationId;
        const worktree = meta.worktree;

        if (meta.pip !== undefined) {
            return { eligible: false, reason: "PiP sessions are excluded.", notify: false };
        }

        if (meta.archived !== true) {
            return { eligible: false, reason: "Session is not archived.", notify: false };
        }

        if (worktree === undefined) {
            return { eligible: false, reason: "Session has no worktree.", notify: false };
        }

        if (
            completion &&
            (meta.linkedFrom === undefined ||
                meta.worktreeAutoRelease !== true ||
                meta.worktreeAutoReleaseDisqualified === true ||
                meta.worktreeReleased !== undefined)
        ) {
            return {
                eligible: false,
                reason: "Session is not eligible for completion worktree release.",
                notify: false,
            };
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

            // Verify durable evidence of at least one finished assistant reply (not mid-tool-use).
            const recent = await (
                await app.conversation(convId)
            ).entries({}, 32, undefined, context);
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

        if (locks.locked) {
            return {
                eligible: false,
                reason: locks.lockReason
                    ? `Worktree is locked in Git (${locks.lockReason}).`
                    : "Worktree is locked in Git.",
            };
        }

        if (locks.busyLock !== undefined) {
            return { eligible: false, reason: `Git lock file present (${locks.busyLock}).` };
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

        if (!completion) {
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

        if (status.state === "changes" || status.hasTrackedChanges) {
            return { eligible: false, reason: "Worktree has uncommitted changes." };
        }

        if (status.state === "untracked" || status.hasUntracked) {
            return { eligible: false, reason: "Worktree has untracked files." };
        }

        if (status.state === "ignored-env" || status.hasIgnoredEnv) {
            return { eligible: false, reason: "Worktree has an ignored .env file." };
        }

        if (status.state === "ignored" || status.hasIgnored) {
            return {
                eligible: false,
                reason: "Worktree has ignored files that removal would delete.",
            };
        }

        if (status.state !== "clean") {
            return { eligible: false, reason: "Could not verify worktree Git status." };
        }

        return {
            eligible: true,
            worktree,
            folder,
            wtAdmin: locks.wtAdmin,
            commonDir: locks.commonDir,
        };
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
            meta.archived !== true ||
            meta.worktree === undefined ||
            meta.worktree.path !== expectedWorktree.path ||
            meta.worktree.branch !== expectedWorktree.branch ||
            meta.worktree.source !== expectedWorktree.source
        ) {
            throw new AutoCleanupSkipError("Session or worktree state changed before removal.");
        }

        if (completion) {
            if (
                meta.linkedFrom === undefined ||
                meta.worktreeAutoRelease !== true ||
                meta.worktreeAutoReleaseDisqualified === true
            ) {
                throw new AutoCleanupSkipError("Session eligibility changed before release.");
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

        const folder = app.managedStorage.worktreeFolder(expectedWorktree.path);

        if (folder !== expectedFolder) {
            throw new AutoCleanupSkipError("Worktree folder changed before removal.");
        }

        if (wtAdmin === undefined || commonDir === undefined) {
            throw new AutoCleanupSkipError("Worktree Git metadata could not be verified.");
        }

        const wtStat = lstatSync(wtAdmin, { throwIfNoEntry: false });
        const commonStat = lstatSync(commonDir, { throwIfNoEntry: false });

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
            if (lstatSync(join(wtAdmin, lockName), { throwIfNoEntry: false }) !== undefined) {
                throw new AutoCleanupSkipError(`Git lock appeared (${lockName}).`);
            }
        }

        for (const lockName of ["index.lock", "packed-refs.lock", "config.lock"]) {
            if (lstatSync(join(commonDir, lockName), { throwIfNoEntry: false }) !== undefined) {
                throw new AutoCleanupSkipError(`Git lock appeared (${lockName}).`);
            }
        }
    }

    async #noteCompletionSkip(id: number, reason: string): Promise<void> {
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
        await app.collab
            .activity(
                convId,
                ownerUser,
                `kept the worker worktree after archiving: ${reason}`,
                false,
            )
            .catch(() => {});
    }

    async #runCompletionRelease(id: number): Promise<void> {
        const app = this.#app;

        if (this.#closed || !app.config.worktreeCleanupOnComplete || this.#isManualCleanupBusy()) {
            return;
        }

        const convId = id as unknown as ConversationId;
        const snapshot = await this.#snapshotState();
        const meta = snapshot.sessions[String(id)];

        if (meta === undefined) {
            return;
        }

        const now = app.now();
        const evaluation = await this.#evaluateCandidate(id, meta, 0, now, snapshot, undefined, {
            mode: "completion",
        });

        if (!evaluation.eligible) {
            if (evaluation.notify !== false) {
                await this.#noteCompletionSkip(id, evaluation.reason);
            }

            return;
        }

        let currentWtAdmin = evaluation.wtAdmin;
        let currentCommonDir = evaluation.commonDir;
        const ownerId = meta.createdBy;
        const isCancelled = () => this.#closed || !app.config.worktreeCleanupOnComplete;

        try {
            await app.commands.releaseCompletedWorktree(convId, evaluation.worktree, {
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
                        undefined,
                        {
                            mode: "completion",
                            ignoreSelfRemoving: evaluation.worktree.path,
                        },
                    );

                    if (!recheck.eligible) {
                        throw new AutoCleanupSkipError(recheck.reason);
                    }

                    if (
                        recheck.worktree.path !== evaluation.worktree.path ||
                        recheck.worktree.branch !== evaluation.worktree.branch ||
                        recheck.worktree.source !== evaluation.worktree.source ||
                        recheck.folder !== evaluation.folder
                    ) {
                        throw new AutoCleanupSkipError(
                            "Worktree identity changed during final verification.",
                        );
                    }

                    currentWtAdmin = recheck.wtAdmin;
                    currentCommonDir = recheck.commonDir;
                },
                check: (phase) =>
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
                    ),
            });
        } catch (error) {
            if (error instanceof AutoCleanupSkipError) {
                if (
                    app.config.worktreeCleanupOnComplete &&
                    app.sessionMeta(convId)?.archived === true &&
                    !this.#closed
                ) {
                    await this.#noteCompletionSkip(id, error.message);
                }

                return;
            }

            app.log(
                `Completed linked-worker worktree release skipped for session ${String(id)}: ${describe(error)}`,
            );

            return;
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
    }
}
