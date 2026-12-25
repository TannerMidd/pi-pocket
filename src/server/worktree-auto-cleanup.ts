import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
    readdirSync,
    rmdirSync,
    existsSync,
    lstatSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, LiveDoc, type Tx } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { liveBackgroundTaskState } from "./background.ts";
import { ARCHIVED_LINE, RESTORED_LINE } from "./collab.ts";
import {
    isValidWorktreeAutoCleanupDays,
    MAX_WORKTREE_AUTO_CLEANUP_DAYS,
    MIN_WORKTREE_AUTO_CLEANUP_DAYS,
    type WorktreeAutoCleanupConfig,
} from "./config.ts";
import {
    CHAT_LIMIT,
    ChatDoc,
    DeletedDoc,
    HeldDoc,
    LinkedSessionCallsDoc,
    type RemovedSession,
    needsArchive,
    type SessionMeta,
    SessionsDoc,
    type WorktreeReleaseHandoff,
    type WorktreeReleaseTrigger,
    type WorktreeReleaseRecord,
} from "./docs.ts";
import { describe, HttpError } from "./errors.ts";
import { COMMAND_ENTRY, SHELL_ENTRY } from "./entry-format.ts";
import { folders } from "./folders.ts";
import { git } from "./git.ts";
import type { ManagedFolderProof } from "./managed-storage.ts";
import { homePath, workspaceScheme } from "./paths.ts";
import { noteTo } from "./worker-space.ts";
import {
    boundedSizeOf,
    type GitLockInspection,
    type GitStatusInspection,
    hasPendingWorktreeFile,
    inspectGitLocks,
    inspectWorktreeGitStatus,
    INVENTORY_LIMITS,
    readPendingWorktreeRecords,
    type SizeBudget,
} from "./worktree-inventory.ts";
import { filesOf, requireSavable, requireSaved, saveWorktree } from "./worktree-save.ts";
import {
    deleteReleasedBranch,
    inWorktree,
    leadsTo,
    provenRepository,
    requireRepository,
    settleReleasedBranch,
    type Worktree,
} from "./worktrees.ts";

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
/** How soon a released worktree in use is tried again, and one that stays for another reason. */
const BUSY_RETRY_MS = 30 * 1000;
const BLOCKED_RETRY_MS = 10 * 60 * 1000;
/** Notes for a lead wait this long, and until no release runs, so that many become one. */
const NOTES_MS = 3000;
/** The least time a lead has to look at a worker that nobody accepted or archived, whatever the owner chose. */
const REPORT_MIN_MS = 30 * 60 * 1000;
/** Workers and branches from before the update have at least this long after the owner saw the notice of them. */
const NOTICE_MIN_MS = 30 * 60 * 1000;
/** Its presence says that the releases from before 0.37.0 were taken over. */
const ADOPTED_FILE = "worktree-releases-adopted";
/** What the take-over found (`OldReleasesNotice`), until the owner closed the notice of it or its time ended. */
const OLD_RELEASES_NOTICE_FILE = "worktree-releases-notice";
/** When the version that removes finished workers by itself first started: the owner hears first of those from before. */
const FINISHED_SINCE_FILE = "worktree-finished-since";
/** A look at the old releases for their notice counts this long. */
const NOTICE_LOOK_MS = 60_000;
/** Whether the take-over also releases old worktrees that the owner archived by hand, and not only a lead. */
const ADOPT_PERSON_ARCHIVES: boolean = false;
/** Whether a worker that reported goes without an accept or an archive. Tests of those two turn it off. */
let finishedGo = true;

export function setFinishedGoForTest(on: boolean): void {
    finishedGo = on;
}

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
                "-C",
                worktreePath,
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

/** A linked worker with a worktree of its own that is still there. */
function isReleasable(
    meta: SessionMeta | undefined,
): meta is SessionMeta & { worktree: Worktree; linkedFrom: { id: number } } {
    return (
        meta !== undefined &&
        meta.pip === undefined &&
        meta.linkedFrom !== undefined &&
        meta.worktree !== undefined &&
        meta.worktreeReleased === undefined
    );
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

type CleanupSnapshot = {
    sessions: Record<string, SessionMeta>;
    deleted: Record<string, RemovedSession>;
    pendingPaths: Set<string>;
    legacyPendingNames: Set<string>;
};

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

/**
 * `branches`: of workers that an earlier version released with their branch kept. `bytes`: what those that go hold.
 * `unseen`: the time of some starts once the owner saw this (`sawOldReleases`). `workers`: the token of each that goes, or
 * its old branch, by session: an answer is for these only.
 */
type OldReleasesResult = {
    goes: number;
    stays: number;
    branches: number;
    bytes: number;
    at: number;
    unseen: boolean;
    workers: Record<string, string>;
};

type OldReleasesNotice = {
    /** The token of each release that the take-over made, by session: a later release of it is not of this notice. */
    released: Record<string, string>;
    /** The sessions whose worktree it did not release. */
    kept: string[];
    /** The owner answered it for the old branches. */
    branches?: false;
};

/** `many` says the same of more workers, by `name`, once. */
type Note = { one: string; name: string; many?: (count: string, names: string) => string };

/** What an answer to the notice says of its workers. */
function namedWorkers(workers: unknown): Record<string, string> {
    if (typeof workers !== "object" || workers === null) {
        throw new HttpError(400, "Say which workers the notice names.");
    }

    return workers as Record<string, string>;
}

/** `newestId`: the worker's newest entry at the look, so work since then shows. */
type OldRelease = { release: WorktreeReleaseHandoff | string; newestId: number | undefined };

/** What becomes of a linked worker's worktree: the time when it goes, or why it stays or was not released. */
export type WorktreeReleaseStatus =
    { goesAt: number } | { stays: string } | { notReleased: string };

/** Why a released worktree stays, in words for a person. `soon`: what holds it ends by itself. */
class WorktreeStaysError extends Error {
    readonly soon: boolean;
    /** Nobody has to do anything: only the list says it. */
    readonly quiet: boolean;

    constructor(reason: string, soon = false, quiet = soon) {
        super(reason);
        this.soon = soon;
        this.quiet = quiet;
    }
}

const rethrowUnsaved = (error: unknown): never => {
    throw new WorktreeStaysError(
        `Its uncommitted work could not be saved: ${describe(error).replace(/[.\s]+$/, "")}.`,
    );
};

/** The release was taken back, or another one replaced it. */
class ReleaseEndedError extends Error {}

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
    /** The last look at the old releases: each look goes through all their folders. */
    #oldReleasesLook:
        { at: number; setting: string; result: Promise<OldReleasesResult | undefined> } | undefined;
    #finishedSince = Infinity;
    #sweepTimer: NodeJS.Timeout | undefined;
    #notes: (Note & { lead: ConversationId; key: string })[] = [];
    #notesTimer: NodeJS.Timeout | undefined;
    #oldBranchTimer: NodeJS.Timeout | undefined;
    #tookOver: () => void = () => {};
    /** Ends once the start took over the old releases, or could not. */
    readonly #takenOver = new Promise<void>((resolveTaken) => {
        this.#tookOver = resolveTaken;
    });
    #releases: Promise<void> = Promise.resolve();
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
        this.#finishedSince = this.#readFinishedSince();

        if (this.#app.config.worktreeAutoCleanup.enabled && !this.#extensionOff()) {
            this.#scheduleNext(INITIAL_DELAY_MS);
        }

        this.#sweepTimer = setInterval(() => this.#sweep(), HOUR_MS);
        this.#sweepTimer.unref();
        void this.#recoverCompletionReleases()
            .catch((error: unknown) =>
                this.#app.log(`Worktree releases could not go on: ${describe(error)}`),
            )
            .then(() => this.#sweep());
    }

    #readFinishedSince(): number {
        const file = join(this.#app.dataDir, FINISHED_SINCE_FILE);
        const since = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;

        if (since > 0) {
            return since;
        }

        const now = this.#app.now();

        // A full disk must not stop the start. The next start tries again: until then more workers wait for the notice.
        try {
            writeFileSync(file, String(now), { mode: 0o600 });
        } catch (error) {
            this.#app.log(`The time of the update could not be written: ${describe(error)}`);
        }

        return now;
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

    /**
     * At start and each hour: delete the env files that 0.37.0 betas copied, and the branch of each released worktree
     * whose work is somewhere else by now.
     */
    #sweep(): void {
        this.#releases = this.#releases.then(async () => {
            if (!this.#closed && this.#app.config.worktreeCleanupOnComplete) {
                this.#deleteEnvCopies();
            }

            for (const { id } of this.#app.sessions()) {
                await this.releaseFinished(id as unknown as ConversationId);
            }

            // Repositories that did not answer (a drive that sleeps, files that iCloud moved out): 1 try each hour.
            const stuck = new Set<string>();

            for (const session of this.#app.sessions()) {
                const id = session.id as unknown as ConversationId;
                const released = this.#app.sessionMeta(id)?.worktreeReleased;

                if (this.#closed || !this.#app.config.worktreeCleanupOnComplete) {
                    return;
                }

                const repository = released?.gitDir ?? released?.source ?? "";

                if (
                    released?.state !== "released" ||
                    released.branchWork === "gone" ||
                    released.repoId === undefined ||
                    stuck.has(repository)
                ) {
                    continue;
                }

                const wait = this.#branchDueAt(released) - this.#app.now();

                // An old branch gets its time; the hourly look is for the rest.
                if (released.branchFrom !== undefined && wait > 0) {
                    if (wait < HOUR_MS) {
                        clearTimeout(this.#oldBranchTimer);
                        this.#oldBranchTimer = setTimeout(() => this.#sweep(), wait);
                        this.#oldBranchTimer.unref();
                    }

                    continue;
                }

                try {
                    if (!(await this.#app.workerSpace.answers([released.source, repository]))) {
                        throw new Error(`${repository} does not answer`);
                    }

                    await this.settleBranch(id);
                } catch (error) {
                    if (!(error instanceof HttpError)) {
                        stuck.add(repository);
                    }

                    this.#app.log(
                        `session ${String(id)}: the branch ${released.branch} was not cleaned up: ${describe(error)}`,
                    );
                }
            }
        });
    }

    /** Only what the betas wrote: folders in `saved-env/` with the name of a branch and 8 characters of a token. */
    #deleteEnvCopies(): void {
        const root = join(this.#app.dataDir, "saved-env");

        try {
            if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) {
                return;
            }

            for (const entry of readdirSync(root, { withFileTypes: true })) {
                if (entry.isDirectory() && /-[0-9a-f]{8}$/.test(entry.name)) {
                    rmSync(join(root, entry.name), { recursive: true, force: true });
                }
            }

            if (readdirSync(root).length === 0) {
                rmdirSync(root);
            }
        } catch (error) {
            this.#app.log(`Copies of env files could not be deleted: ${describe(error)}`);
        }
    }

    /**
     * Decide on the branch of a released worktree, and record it. `again`: only put the saved work on it, as the worker
     * goes on.
     */
    async settleBranch(id: ConversationId, again = false): Promise<"gone" | "kept"> {
        const app = this.#app;
        const released = app.sessionMeta(id)?.worktreeReleased;

        if (released?.state !== "released") {
            throw new Error("Its worktree is not released.");
        }

        try {
            await requireRepository(released);
        } catch (error) {
            await this.#recordBranch(id, "kept", { why: describe(error) });

            throw error;
        }

        const { work, beside, tip } = await settleReleasedBranch(
            released,
            released.saved ?? [],
            () => {
                if (this.#closed || (!again && !app.config.worktreeCleanupOnComplete)) {
                    throw new HttpError(409, "The clean-up is off.");
                }
            },
            again,
            (tip) => this.#recordTip(id, tip),
        );

        await this.#recordBranch(id, work, {
            ...(tip === undefined ? {} : { tip }),
            saved: beside.length === 0 ? [] : [released.branch, ...beside],
        });

        return work;
    }

    async #recordTip(id: ConversationId, tip: string): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const released = (await tx.doc(SessionsDoc)).items[String(id)]?.worktreeReleased;

            if (released?.state !== "released") {
                throw new HttpError(409, "Its release changed.");
            }

            released.tip = tip;
        }, context);
    }

    /** `saved`: where all of its work is, when not only on the branch. `why`: no look at the branch was possible. */
    async #recordBranch(
        id: ConversationId,
        work: "gone" | "kept",
        { saved, why, tip }: { saved?: string[]; why?: string; tip?: string } = {},
    ): Promise<void> {
        const write = (released: WorktreeReleaseRecord) => {
            released.branchWork = work;
            delete released.savedEnv;

            if (tip !== undefined) {
                released.tip = tip;
            } else if (work === "kept" && why === undefined) {
                delete released.tip;
            }

            if (why === undefined) {
                delete released.kept;
            } else {
                released.kept = why;
            }

            if (saved !== undefined || work === "gone") {
                delete released.saved;
            }

            if (saved !== undefined && saved.length > 0) {
                released.saved = saved;
            }

            return released;
        };

        const was = this.#app.sessionMeta(id)?.worktreeReleased;

        if (was === undefined || isDeepStrictEqual(write(structuredClone(was)), was)) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            const released = (await tx.doc(SessionsDoc)).items[String(id)]?.worktreeReleased;

            if (released?.state === "released") {
                write(released);
            }
        }, context);
    }

    /** Delete the branch that stayed for its unmerged work, as the owner saw it at `commit`. */
    async deleteKeptBranch(userId: string, sessionId: unknown, commit: unknown): Promise<void> {
        this.#requireOwner(userId);
        const id = sessionId as ConversationId;
        const released =
            typeof sessionId === "number" ? this.#app.sessionMeta(id)?.worktreeReleased : undefined;

        if (released?.state !== "released" || released.branchWork !== "kept") {
            throw new HttpError(404, "There is no branch of a finished worker to delete.");
        }

        if (typeof commit !== "string" || !/^[0-9a-f]{7,64}$/.test(commit)) {
            throw new HttpError(400, "Say which commit the branch is at.");
        }

        await deleteReleasedBranch(released, commit);
        await this.#recordBranch(id, "gone");
    }

    async close(): Promise<void> {
        clearInterval(this.#sweepTimer);
        clearTimeout(this.#oldBranchTimer);
        this.#closed = true;
        this.#tookOver();
        this.#cancelPendingAndRunning();
        this.cancelAllCompletionReleases();
        await Promise.allSettled([
            ...(this.#running === undefined ? [] : [this.#running]),
            ...[...this.#completionInFlight.values()].map((entry) => entry.work),
            this.#releases,
        ]);
        await this.#sendNotes();
    }

    /** The release of `meta`'s worktree that waits for its time, or for its folder to be free. */
    pendingRelease(meta: SessionMeta | undefined): WorktreeReleaseHandoff | undefined {
        return isReleasable(meta) ? this.#handoffOf(meta) : undefined;
    }

    /** What becomes of the scratch folder of a worker with no worktree. Undefined: the worker is not finished. */
    async scratchStatus(id: number): Promise<WorktreeReleaseStatus | undefined> {
        const convId = id as unknown as ConversationId;
        const meta = this.#app.sessionMeta(convId);
        const stays =
            this.#app.workerSpace.staysBecause(id) ??
            ((await this.#app.workerSpace.isOurs(id))
                ? undefined
                : "Pi Pocket did not make this folder, so it does not delete it.");

        if (stays !== undefined) {
            return { stays };
        }

        if (meta === undefined || meta.worktreeReleased !== undefined) {
            return { goesAt: this.#app.now() };
        }

        if (!this.#app.config.worktreeCleanupOnComplete) {
            return { notReleased: "Automatic clean-up of finished workers is off." };
        }

        const goesAt = await this.#scratchGoesAt(convId, meta);

        return goesAt === undefined ? undefined : { goesAt };
    }

    /** When the time of a scratch folder ends whose worker never had a worktree. Undefined: the worker is not finished. */
    async #scratchGoesAt(id: ConversationId, meta: SessionMeta): Promise<number | undefined> {
        if (meta.archived === true) {
            return meta.updatedAt + this.#delayOf({ trigger: "archive" });
        }

        const end = await this.#app.linkedSessions.finished(id);

        return end && Math.max(meta.updatedAt, end.since) + this.#delayOf({ trigger: "report" });
    }

    /** Whether its release waits only for its time, and no notice must name it first. */
    goesByItself(meta: SessionMeta): boolean {
        const handoff = this.pendingRelease(meta);

        return handoff !== undefined && handoff.unsaid !== true && handoff.unseen !== true;
    }

    #handoffOf(meta: SessionMeta | undefined): WorktreeReleaseHandoff | undefined {
        const { worktreeCleanupOnComplete, worktreeCleanupOnCompleteGeneration } = this.#app.config;
        const handoff = meta?.worktreeReleaseHandoff;

        return worktreeCleanupOnComplete &&
            worktreeCleanupOnCompleteGeneration >= 0 &&
            handoff !== undefined &&
            handoff.policyGen === worktreeCleanupOnCompleteGeneration &&
            typeof handoff.token === "string" &&
            handoff.token !== "" &&
            Number.isFinite(handoff.at) &&
            handoff.at > 0 &&
            (!needsArchive(handoff.trigger) || meta?.archived === true)
            ? handoff
            : undefined;
    }

    /**
     * What the Worktrees screen says about a linked worker's worktree: when it goes, why it stays, or who can release
     * it. Before its time it looks for what would keep it, so a person knows that first, but not when `quick`. It changes
     * nothing.
     */
    async releaseStatus(
        id: number,
        meta: SessionMeta,
        signal: AbortSignal = new AbortController().signal,
        quick = false,
    ): Promise<WorktreeReleaseStatus | undefined> {
        if (meta.worktree !== undefined && meta.worktreeReleased !== undefined) {
            const stays = this.staysBecause(id, meta);

            return stays === undefined ? { goesAt: this.#app.now() } : { stays };
        }

        if (!isReleasable(meta)) {
            return undefined;
        }

        if (!this.#app.config.worktreeCleanupOnComplete) {
            return { notReleased: "Automatic clean-up of finished workers is off." };
        }

        const handoff = this.#handoffOf(meta);

        if (handoff === undefined) {
            return {
                notReleased:
                    this.staysBecause(id, meta) ??
                    (meta.archived === true
                        ? "A person archived it, and not its lead, before 0.37.0, or a guest did. Restore it and archive it again to release it."
                        : "The lead of this worker can accept or archive it."),
            };
        }

        const stays =
            handoff.kept ?? (quick ? undefined : await this.#wouldStay(id, meta.worktree, signal));

        if (stays !== undefined) {
            return { stays };
        }

        return {
            goesAt:
                handoff.unsaid === true || handoff.unseen === true
                    ? this.#app.now() + this.#delayOf(handoff)
                    : this.#dueAt(handoff),
        };
    }

    /** Put an old release that nothing holds any more in the notice, and start its time. Gives whether it did. */
    async #say(id: number, meta: SessionMeta | undefined, signal: AbortSignal): Promise<boolean> {
        const app = this.#app;
        const token = this.#handoffOf(meta)?.token;

        if (
            token === undefined ||
            !isReleasable(meta) ||
            (await this.#wouldStay(id, meta.worktree, signal)) !== undefined
        ) {
            return false;
        }

        const before = this.#readOldReleasesNotice();

        this.#writeOldReleasesNotice({
            ...before,
            released: { ...before?.released, [String(id)]: token },
            kept: before?.kept ?? [],
        });

        const said = await app.harness.commit(async (tx) => {
            const handoff = (await tx.doc(SessionsDoc)).items[String(id)]?.worktreeReleaseHandoff;

            if (handoff?.token !== token) {
                return false;
            }

            handoff.at = app.now();
            delete handoff.unsaid;
            delete handoff.kept;
            handoff.unseen = true;

            return true;
        }, context);

        this.#oldReleasesLook = undefined;

        return said;
    }

    /**
     * What becomes of the old worktrees that this version took over at its first start, for a notice to the owner.
     * Undefined once the owner closed it, or their time ended.
     */
    async oldReleasesNotice(userId: string): Promise<OldReleasesResult | undefined> {
        this.#requireOwner(userId);
        await this.#takenOver;
        const now = this.#app.now();
        const { worktreeCleanupOnComplete, worktreeCleanupDelayHours } = this.#app.config;
        const setting = JSON.stringify([worktreeCleanupOnComplete, worktreeCleanupDelayHours]);

        if (
            this.#oldReleasesLook === undefined ||
            this.#oldReleasesLook.setting !== setting ||
            now - this.#oldReleasesLook.at > NOTICE_LOOK_MS
        ) {
            const look = { at: now, setting, result: this.#lookAtOldReleases() };

            this.#oldReleasesLook = look;
            look.result.catch(() => {
                if (this.#oldReleasesLook === look) {
                    this.#oldReleasesLook = undefined;
                }
            });
        }

        const result = await this.#oldReleasesLook.result;

        if (this.#readOldReleasesNotice() === undefined && result?.unseen !== true) {
            return undefined;
        }

        // The first of them had its time since the look: the others still wait.
        if (result !== undefined && result.at <= this.#app.now()) {
            this.#oldReleasesLook = undefined;

            return this.oldReleasesNotice(userId);
        }

        return result;
    }

    #readOldReleasesNotice(): OldReleasesNotice | undefined {
        try {
            const file = join(this.#app.dataDir, OLD_RELEASES_NOTICE_FILE);
            const notice = JSON.parse(readFileSync(file, "utf8")) as Partial<OldReleasesNotice>;

            return { ...notice, released: notice.released ?? {}, kept: notice.kept ?? [] };
        } catch {
            return undefined;
        }
    }

    #writeOldReleasesNotice(notice: OldReleasesNotice): void {
        writeJsonAtomic(join(this.#app.dataDir, OLD_RELEASES_NOTICE_FILE), notice);
    }

    async #lookAtOldReleases(): Promise<OldReleasesResult | undefined> {
        const stored = this.#readOldReleasesNotice();
        const unseen = this.#unseen();
        const oldBranches = this.#oldBranches().filter(
            ({ old }) => old.branchSeen !== true || stored?.branches !== false,
        );

        if (
            this.#closed ||
            (stored === undefined &&
                unseen.length === 0 &&
                !oldBranches.some(({ old }) => old.branchSeen !== true))
        ) {
            return undefined;
        }

        const notice: OldReleasesNotice = {
            released: { ...stored?.released, ...Object.fromEntries(unseen) },
            kept: stored?.kept ?? [],
        };

        for (const key of Object.keys(notice.released)) {
            const meta = this.#app.sessionMeta(Number(key) as unknown as ConversationId);

            if (meta?.worktreeReleaseHandoff?.unsaid === true) {
                await this.#say(Number(key), meta, new AbortController().signal);
            }
        }

        const { sessions } = await this.#snapshotState();
        const now = this.#app.now();
        const waiting = Object.entries(notice.released).flatMap(([key, token]) => {
            const meta = sessions[key];
            const handoff = this.pendingRelease(meta);

            return isReleasable(meta) &&
                handoff?.token === token &&
                (handoff.unsaid === true || this.#dueAt(handoff) > now)
                ? [{ key, meta, handoff }]
                : [];
        });
        const branches = oldBranches
            .map(({ id, old }) => ({ id, old, due: this.#branchDueAt(old) }))
            .filter(({ due }) => due > now);
        const at = Math.min(
            ...waiting.flatMap(({ handoff }) =>
                handoff.unsaid === true
                    ? []
                    : [
                          handoff.unseen === true
                              ? now + this.#delayOf(handoff)
                              : this.#dueAt(handoff),
                      ],
            ),
            ...branches.map(({ old, due }) =>
                old.branchSeen !== true ? now + this.#oldDelayMs() : due,
            ),
        );

        if (waiting.length + branches.length === 0) {
            this.#removeOldReleasesNotice();

            return undefined;
        }

        const going: typeof waiting = [];

        for (const each of waiting) {
            const { key, meta, handoff } = each;

            if (
                handoff.unsaid !== true &&
                handoff.kept === undefined &&
                (await this.#wouldStay(
                    Number(key),
                    meta.worktree,
                    new AbortController().signal,
                )) === undefined
            ) {
                going.push(each);
            }
        }

        const kept = notice.kept.filter(
            (key) =>
                isReleasable(sessions[key]) && this.pendingRelease(sessions[key]) === undefined,
        );

        return going.length + branches.length === 0
            ? undefined
            : {
                  goes: going.length,
                  stays: waiting.length - going.length + kept.length,
                  branches: branches.length,
                  bytes: await this.#app.workerSpace.heldBy(going.map(({ key }) => Number(key))),
                  at,
                  unseen:
                      going.some(({ handoff }) => handoff.unseen === true) ||
                      branches.some(({ old }) => old.branchSeen !== true),
                  workers: Object.fromEntries([
                      ...going.map(({ key, handoff }) => [key, handoff.token]),
                      ...branches.map(({ id, old }) => [id, old.branch]),
                  ]),
              };
    }

    /** The branches that an earlier version left, and that nobody decided on yet. */
    #oldBranches(): { id: string; old: WorktreeReleaseRecord }[] {
        if (!this.#app.config.worktreeCleanupOnComplete) {
            return [];
        }

        return this.#app.sessions().flatMap(({ id }) => {
            const old = this.#app.sessionMeta(id as unknown as ConversationId)?.worktreeReleased;

            return old?.branchFrom !== undefined && old.branchWork === undefined
                ? [{ id: String(id), old }]
                : [];
        });
    }

    #branchDueAt(old: WorktreeReleaseRecord): number {
        return old.branchSeen !== true ? Infinity : (old.branchFrom ?? 0) + this.#oldDelayMs();
    }

    /** The time of what is from before the update. */
    #oldDelayMs(): number {
        return Math.max(this.#completionDelayMs(), NOTICE_MIN_MS);
    }

    closeOldReleasesNotice(userId: string, workers?: unknown): void {
        this.#requireOwner(userId);
        this.#endOldReleasesNotice(workers === undefined ? undefined : namedWorkers(workers));
    }

    /** The releases that wait for the owner to see the notice of them, by session. */
    #unseen(): [id: string, token: string][] {
        return this.#app.sessions().flatMap(({ id }) => {
            const handoff = this.pendingRelease(
                this.#app.sessionMeta(id as unknown as ConversationId),
            );

            return handoff?.unseen === true ? [[String(id), handoff.token]] : [];
        });
    }

    /** The owner sees the notice: the complete time of the workers that it names starts now, once. */
    async sawOldReleases(userId: string, workers: unknown): Promise<OldReleasesResult | undefined> {
        this.#requireOwner(userId);
        const named = namedWorkers(workers);
        const unseen = this.#unseen().filter(([id, token]) => named[id] === token);

        if (unseen.length > 0) {
            const before = this.#readOldReleasesNotice();

            this.#writeOldReleasesNotice({
                ...before,
                released: { ...before?.released, ...Object.fromEntries(unseen) },
                kept: before?.kept ?? [],
            });
            await this.#changeReleases(
                (id, handoff) => handoff.unseen === true && named[id] === handoff.token,
                (_id, meta) => {
                    meta.worktreeReleaseHandoff!.unseen = false;
                    meta.worktreeReleaseHandoff!.at = this.#app.now();
                },
            );
        }

        const branches = this.#oldBranches().filter(
            ({ id, old }) => old.branchSeen !== true && named[id] === old.branch,
        );

        if (branches.length > 0) {
            await this.#app.harness.commit(async (tx) => {
                const { items } = await tx.doc(SessionsDoc);

                for (const { id } of branches) {
                    const old = items[id]?.worktreeReleased;

                    if (old !== undefined) {
                        old.branchSeen = true;
                        old.branchFrom = this.#app.now();
                    }
                }
            }, context);
            this.#oldReleasesLook = undefined;
            this.#sweep();
        }

        return this.oldReleasesNotice(userId);
    }

    /** The owner wants the old workers that the notice names gone now, or wants to keep them. */
    async answerOldReleases(
        userId: string,
        answer: "now" | "keep",
        workers: unknown,
    ): Promise<void> {
        this.#requireOwner(userId);
        const named = namedWorkers(workers);

        await this.#changeReleases(
            (id, handoff) => named[id] === handoff.token,
            (_id, meta) => {
                const handoff = meta.worktreeReleaseHandoff!;

                if (answer === "keep") {
                    delete meta.worktreeReleaseHandoff;
                    meta.worktreeKept = "You chose to keep it. Accept or archive it to release it.";
                } else if (handoff.unsaid !== true) {
                    handoff.unseen = false;
                    handoff.now = true;
                }
            },
        );
        this.#endOldReleasesNotice(named);
    }

    /** Change releases that wait, in one commit, and set their timers again. */
    async #changeReleases(
        which: (id: string, handoff: WorktreeReleaseHandoff) => boolean,
        change: (id: string, meta: SessionMeta) => void,
    ): Promise<void> {
        const changed = await this.#app.harness.commit(async (tx) => {
            const found: { id: ConversationId; token: string; goes: boolean }[] = [];

            for (const [id, meta] of Object.entries((await tx.doc(SessionsDoc)).items)) {
                const handoff = this.pendingRelease(meta);

                if (handoff !== undefined && which(id, handoff)) {
                    const { token } = handoff;

                    change(id, meta);
                    found.push({
                        id: Number(id) as unknown as ConversationId,
                        token,
                        goes: meta.worktreeReleaseHandoff !== undefined,
                    });
                }
            }

            return found;
        }, context);

        this.#oldReleasesLook = undefined;

        for (const { id, token, goes } of changed) {
            if (goes) {
                this.scheduleCompletionRelease(id, token, { reschedule: true });
            } else {
                this.cancelCompletionRelease(id);
            }
        }
    }

    /** Only the workers that the owner's notice did not name stay in it. */
    #endOldReleasesNotice(named?: Record<string, string>): void {
        const released = Object.fromEntries(
            Object.entries(this.#readOldReleasesNotice()?.released ?? {}).filter(
                ([id, token]) => named !== undefined && named[id] !== token,
            ),
        );

        this.#oldReleasesLook = undefined;

        if (Object.keys(released).length === 0) {
            this.#removeOldReleasesNotice();

            return;
        }

        this.#writeOldReleasesNotice({ released, kept: [], branches: false });
    }

    #removeOldReleasesNotice(): void {
        rmSync(join(this.#app.dataDir, OLD_RELEASES_NOTICE_FILE), { force: true });
    }

    /** What would keep the worktree now. What cannot be checked keeps it too. */
    async #wouldStay(
        id: number,
        worktree: Worktree,
        signal: AbortSignal,
    ): Promise<string | undefined> {
        try {
            await this.#requireFree(id as unknown as ConversationId, worktree, false, signal);
            const folder = await this.#requireOwnFolder(worktree);

            await this.#requireGitFolder(folder, worktree);
            await requireSavable(folder, signal).catch(rethrowUnsaved);
        } catch (error) {
            return error instanceof WorktreeStaysError
                ? error.message
                : `It could not be checked: ${describe(error)}`;
        }

        return undefined;
    }

    /** Why a worktree that its lead accepted or archived is still there after its time. */
    staysBecause(id: number, meta: SessionMeta): string | undefined {
        if (meta.worktree !== undefined && meta.worktreeReleased !== undefined) {
            return this.#completionInFlight.has(id)
                ? undefined
                : (meta.worktreeReleased.kept ??
                      `It stopped, and the folder at ${meta.worktreeReleased.isolatedPath ?? meta.worktree.path} could not be checked.`);
        }

        const handoff = this.pendingRelease(meta);

        if (handoff !== undefined) {
            return handoff.kept;
        }

        return meta.worktree !== undefined && meta.worktreeReleaseHandoff !== undefined
            ? "The clean-up was turned off after its release. Accept or archive it again."
            : meta.worktreeKept;
    }

    /** The token of a removal that began and is not finished: nothing cancels it. */
    #unfinished(meta: SessionMeta | undefined): string | undefined {
        const released = meta?.worktreeReleased;

        return meta?.worktree !== undefined &&
            released?.state === "releasing" &&
            released.removing === true
            ? released.handoffToken
            : undefined;
    }

    #dueAt(handoff: WorktreeReleaseHandoff): number {
        if (handoff.unseen === true) {
            return Infinity;
        }

        return handoff.now === true ? handoff.at : handoff.at + this.#delayOf(handoff);
    }

    #delayOf({ trigger, unseen }: Pick<WorktreeReleaseHandoff, "trigger" | "unseen">): number {
        const delay = unseen === undefined ? this.#completionDelayMs() : this.#oldDelayMs();

        return trigger === "report" ? Math.max(delay, REPORT_MIN_MS) : delay;
    }

    #completionDelayMs(): number {
        if (this.#app.worktreeCompletionGraceMs !== undefined) {
            return Math.max(0, this.#app.worktreeCompletionGraceMs);
        }

        return this.#app.config.worktreeCleanupDelayHours * HOUR_MS;
    }

    /** Release the worktree in the commit of an accept or an archive. A release that waits already keeps its time. */
    release(
        meta: SessionMeta,
        trigger: WorktreeReleaseTrigger,
        actorRole: "owner" | "guest" | "viewer",
        lastEntryId?: number,
    ): string | undefined {
        const { worktreeCleanupOnComplete, worktreeCleanupOnCompleteGeneration } = this.#app.config;
        const existing = this.pendingRelease(meta);

        if (
            existing !== undefined &&
            (trigger === "report" ||
                (trigger === "archive" && existing.trigger !== "report") ||
                (existing.trigger === "accept" && existing.lastEntryId === lastEntryId))
        ) {
            return existing.token;
        }

        if (
            actorRole !== "owner" ||
            !worktreeCleanupOnComplete ||
            worktreeCleanupOnCompleteGeneration < 0 ||
            !isReleasable(meta)
        ) {
            delete meta.worktreeReleaseHandoff;

            return undefined;
        }

        const handoff: WorktreeReleaseHandoff = {
            token: randomUUID(),
            policyGen: worktreeCleanupOnCompleteGeneration,
            // What its lead or the owner says counts from then, not from the report.
            at:
                existing === undefined || existing.trigger === "report"
                    ? this.#app.now()
                    : existing.at,
            rule: 3,
            ...(existing?.unsaid === undefined ? {} : { unsaid: existing.unsaid }),
            ...(existing?.unseen === undefined ? {} : { unseen: existing.unseen }),
            trigger,
            ...(lastEntryId === undefined ? {} : { lastEntryId }),
            ...((existing?.saved ?? meta.worktreeSaved) === undefined
                ? {}
                : { saved: [...(existing?.saved ?? meta.worktreeSaved)!] }),
            ...(existing?.envLeft === undefined ? {} : { envLeft: existing.envLeft }),
        };

        meta.worktreeReleaseHandoff = handoff;
        delete meta.worktreeKept;

        return handoff.token;
    }

    /** The release after an archive or a restore, in its commit. A restore takes back an archive's, not an accept's. */
    applyArchive(
        meta: SessionMeta,
        archived: boolean,
        actorRole: "owner" | "guest" | "viewer",
    ): string | undefined {
        if (archived) {
            return this.release(meta, "archive", actorRole);
        }

        const existing = this.pendingRelease(meta);

        if (existing !== undefined && !needsArchive(existing.trigger)) {
            return existing.token;
        }

        delete meta.worktreeReleaseHandoff;

        return undefined;
    }

    /** Remove the worktree when its time ends, or `retryMs` from now when it could not go before. */
    scheduleCompletionRelease(
        id: ConversationId,
        expectedToken: string,
        options: { reschedule?: boolean; retryMs?: number } = {},
    ): void {
        const rootId = this.#app.rootOf(id);
        const numId = Number(rootId);
        const meta = this.#app.sessionMeta(rootId);
        const handoff = this.pendingRelease(meta);

        if (
            this.#closed ||
            (handoff?.token !== expectedToken && this.#unfinished(meta) !== expectedToken)
        ) {
            return;
        }

        const existingTimer = this.#completionTimers.get(numId);

        if (existingTimer !== undefined) {
            if (existingTimer.token === expectedToken && options.reschedule !== true) {
                return;
            }

            clearTimeout(existingTimer.timer);
            this.#completionTimers.delete(numId);
        }

        if (this.#completionInFlight.get(numId)?.token === expectedToken) {
            return;
        }

        const waitMs = Math.max(
            handoff === undefined ? 0 : this.#dueAt(handoff) - this.#app.now(),
            options.retryMs ?? 0,
            0,
        );
        const timer = setTimeout(
            () => {
                this.#completionTimers.delete(numId);
                this.#startRelease(numId, expectedToken);
            },
            Math.min(Math.ceil(waitMs), MAX_TIMEOUT_MS),
        );

        timer.unref();
        this.#completionTimers.set(numId, { token: expectedToken, timer });
    }

    /** One release at a time: many may be due at a start. */
    #startRelease(id: number, token: string): void {
        this.#completionInFlight.get(id)?.abort.abort();
        const abort = new AbortController();
        const work = this.#releases.then(async () => {
            const retryMs = await this.#runCompletionRelease(id, token, abort.signal).catch(
                (error: unknown) => {
                    this.#app.log(`session ${String(id)}: worktree release: ${describe(error)}`);

                    return BLOCKED_RETRY_MS;
                },
            );

            if (this.#completionInFlight.get(id)?.abort !== abort) {
                return;
            }

            this.#completionInFlight.delete(id);

            if (retryMs !== undefined && !abort.signal.aborted) {
                this.scheduleCompletionRelease(id as unknown as ConversationId, token, {
                    reschedule: true,
                    retryMs,
                });
            }
        });

        this.#releases = work;
        this.#completionInFlight.set(id, { token, abort, work });
    }

    /** Re-arm active completion release timers when the owner changes delay hours or the wall clock jumps. */
    /** Start the time of a worker that finished, as its lead has its report and gave it no more work. */
    async releaseFinished(id: ConversationId): Promise<void> {
        const app = this.#app;

        const waits = () => {
            const meta = app.sessionMeta(id);

            return (
                finishedGo &&
                !this.#closed &&
                app.config.worktreeCleanupOnComplete &&
                isReleasable(meta) &&
                meta.archived !== true &&
                // The update said that it stays.
                meta.worktreeKept === undefined &&
                this.#handoffOf(meta) === undefined &&
                app.config.userById(meta.createdBy ?? "")?.role === "owner"
            );
        };

        try {
            const end = waits() ? await app.linkedSessions.finished(id) : undefined;

            if (end === undefined) {
                return;
            }

            // Nothing is left to lose in one that somebody removed by hand.
            const removed = await this.#wentByHand(app.sessionMeta(id)!.worktree!).catch(
                () => false,
            );
            const token = await app.harness.commit(async (tx) => {
                const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                // New work came meanwhile.
                if (
                    meta === undefined ||
                    !waits() ||
                    Number(await tx.latestEntryId(id)) !== end.latest ||
                    (await tx.doc(LiveDoc, id)).run !== undefined
                ) {
                    return undefined;
                }

                const issued = this.release(meta, "report", "owner", end.latest);

                if (issued !== undefined && end.at < this.#finishedSince && !removed) {
                    meta.worktreeReleaseHandoff!.unseen = true;
                }

                return issued;
            }, context);

            if (token !== undefined) {
                this.#oldReleasesLook = undefined;
                this.scheduleCompletionRelease(id, token);
            }
        } catch (error) {
            if (!this.#closed) {
                app.log(`session ${String(id)}: its end was not noted: ${describe(error)}`);
            }
        }
    }

    /**
     * The output of a job wakes a worker, in the commit of `tx`. Its next report starts a time of its own. What its lead or
     * the owner decided holds, and only its time starts again.
     */
    async wokeAgain(tx: Tx, conversationId: ConversationId): Promise<void> {
        const id = this.#app.rootOf(conversationId);
        const meta = (await tx.doc(SessionsDoc)).items[String(id)];
        const handoff = meta?.worktreeReleaseHandoff;

        if (handoff === undefined) {
            return;
        }

        if (handoff.trigger === "report") {
            delete meta!.worktreeReleaseHandoff;
            this.cancelCompletionRelease(id);
        } else {
            handoff.at = this.#app.now();
            delete handoff.now;
        }
    }

    /** The owner wants the space of the finished workers now, but not of old ones that no notice named yet. */
    async releaseNow(): Promise<void> {
        await this.#changeReleases(
            (_id, handoff) => handoff.unsaid !== true && handoff.unseen !== true,
            (_id, meta) => {
                meta.worktreeReleaseHandoff!.now = true;
            },
        );
    }

    /** End a release that runs, or wait until it cannot stop any more and is done. */
    async endRelease(id: ConversationId): Promise<void> {
        this.cancelCompletionRelease(id);
        await this.#completionInFlight.get(Number(id))?.work;
    }

    /** Delete the scratch folder of a session, once its worktree went, or once it is finished and never had one. `all`: `WorkerSpace.remove`. */
    async removeScratch(id: number, now = false, all = false): Promise<void> {
        const app = this.#app;
        const convId = id as unknown as ConversationId;
        const meta = app.sessionMeta(convId);
        const path = app.workerSpace.folder(convId);

        // A subagent has no folder of its own, and a folder that Pi Pocket did not make is not its to delete.
        if (app.rootOf(convId) !== convId || !(await app.workerSpace.isOurs(id))) {
            return;
        }

        // The session was removed from the app.
        if (meta === undefined) {
            return app.workerSpace.remove(id, async () => {}, all);
        }

        const goes = () => {
            const current = app.sessionMeta(convId);

            return (
                !this.#closed &&
                (all || app.config.worktreeCleanupOnComplete) &&
                current !== undefined &&
                current.worktree === undefined &&
                current.updatedAt === meta.updatedAt
            );
        };

        if (!goes()) {
            return;
        }

        if (meta.worktreeReleased === undefined) {
            const goesAt = await this.#scratchGoesAt(convId, meta);

            if (goesAt === undefined || (!now && app.now() < goesAt)) {
                return;
            }
        }

        await app.workerSpace.remove(
            id,
            async () => {
                await this.#requireFree(
                    convId,
                    { path, branch: "", source: path },
                    false,
                    new AbortController().signal,
                );

                if (!goes()) {
                    throw new WorktreeStaysError("The worker works again.", true);
                }
            },
            all,
        );
    }

    rescheduleCompletionReleases(): void {
        for (const [numId, entry] of [...this.#completionTimers.entries()]) {
            this.scheduleCompletionRelease(numId as unknown as ConversationId, entry.token, {
                reschedule: true,
            });
        }
    }

    cancelCompletionRelease(id: ConversationId): void {
        const rootId = this.#app.rootOf(id);
        const numId = Number(rootId);

        if (
            this.#unfinished(this.#app.sessionMeta(rootId)) !== undefined &&
            !this.#completionInFlight.has(numId)
        ) {
            return;
        }

        clearTimeout(this.#completionTimers.get(numId)?.timer);
        this.#completionTimers.delete(numId);
        this.#completionInFlight.get(numId)?.abort.abort();
    }

    cancelAllCompletionReleases(): void {
        for (const pending of this.#completionTimers.values()) {
            clearTimeout(pending.timer);
        }

        this.#completionTimers.clear();

        for (const active of this.#completionInFlight.values()) {
            active.abort.abort();
        }
    }

    /** At start: go on with each release that waited, the oldest first. One whose time ended meanwhile goes now. */
    async #recoverCompletionReleases(): Promise<void> {
        await this.#adoptOldReleases().finally(this.#tookOver);

        const waiting = this.#app.sessions().flatMap((session) => {
            const id = session.id as unknown as ConversationId;
            const meta = this.#app.sessionMeta(id);
            const handoff = this.pendingRelease(meta);
            const token = handoff?.token ?? this.#unfinished(meta);

            return token === undefined ? [] : [{ id, token, at: handoff?.at ?? 0 }];
        });

        waiting.sort((a, b) => a.at - b.at);

        for (const { id, token } of waiting) {
            this.scheduleCompletionRelease(id, token);
        }
    }

    /** Whether anything may have occurred in the session after `at`. Only what surely came before counts as nothing, so not the same time. */
    async #usedAfter(id: ConversationId, at: number): Promise<boolean> {
        const app = this.#app;
        const chat = (await app.harness.snapshot(ChatDoc, id, context))?.messages ?? [];

        if (
            app.inboxCount(id) > 0 ||
            // A restore, then work in the folder that no transcript has, then an archive again.
            chat.some((each) => each.at >= at && each.text === RESTORED_LINE) ||
            // The line of a restore may have dropped off.
            (chat.length >= CHAT_LIMIT && chat[0]!.at >= at)
        ) {
            return true;
        }

        for (const each of app.conversationsOf(id)) {
            const conversation = await app.conversation(each);
            let cursor: Awaited<ReturnType<typeof conversation.entries>>["next"];
            let latest: number | undefined;
            let any = false;

            // The newest first, up to one that says its time. Not each kind of entry does.
            do {
                const page = await conversation.entries({}, 64, cursor, context);

                for (const entry of page.items) {
                    const times = (entry.model ?? []).map((message) => message.timestamp);

                    any = true;

                    if (times.length > 0) {
                        latest = Math.max(...times);
                        break;
                    }

                    // A command that Pi does not see.
                    if (entry.kind === SHELL_ENTRY || entry.kind === COMMAND_ENTRY) {
                        return true;
                    }
                }

                cursor = page.next;
            } while (latest === undefined && cursor !== undefined);

            if (any && !(latest !== undefined && latest < at)) {
                return true;
            }
        }

        return false;
    }

    /**
     * At the first start after an update: each release of an earlier version waits until the owner saw the notice of it, as
     * that version kept more than this one. And once, after the update to 0.37.0: release the worktrees that a lead
     * accepted or archived before, and that an older rule kept. The lead's own call records say which they are, and when.
     * One where anything may have occurred since then stays, and says why.
     */
    async #adoptOldReleases(): Promise<void> {
        const app = this.#app;
        const done = join(app.dataDir, ADOPTED_FILE);
        const policyGen = app.config.worktreeCleanupOnCompleteGeneration;

        if (!app.config.worktreeCleanupOnComplete || policyGen < 0) {
            return;
        }

        const { sessions } = await this.#snapshotState();
        const isEarlier = (meta: SessionMeta | undefined) =>
            isReleasable(meta) &&
            this.#handoffOf(meta) !== undefined &&
            meta.worktreeReleaseHandoff?.rule !== 3;
        const earlier = Object.entries(sessions).filter(([, meta]) => isEarlier(meta));
        const first = !existsSync(done);

        // An earlier version kept each branch. One that is surely of that repository gets its time now.
        const branches = Object.entries(sessions).flatMap(([key, { worktreeReleased: old }]) =>
            old?.state === "released" && old.repoId === undefined && old.branchWork === undefined
                ? [[key, old] as const]
                : [],
        );
        const proven = new Map<string, Awaited<ReturnType<typeof provenRepository>>>();

        for (const [key, old] of branches) {
            proven.set(key, await provenRepository(old));
        }

        if (!first && earlier.length === 0 && branches.length === 0) {
            return;
        }

        // What cannot be read now is looked at again at the next start.
        let allRead = true;
        const found = new Map<string, OldRelease>();

        for (const [key, meta] of Object.entries(sessions)) {
            if (!first || !isReleasable(meta) || meta.worktreeReleaseHandoff !== undefined) {
                continue;
            }

            try {
                const old = await this.#oldRelease(key, meta, policyGen);

                if (old !== undefined) {
                    found.set(key, old);
                }
            } catch (error) {
                allRead = false;
                app.log(`session ${key}: old release could not be read: ${describe(error)}`);
            }
        }

        const released = [
            ...[...found].flatMap(([key, { release }]) =>
                typeof release === "string" ? [] : [[key, release.token] as const],
            ),
            ...earlier.map(([key, meta]) => [key, meta.worktreeReleaseHandoff!.token] as const),
        ];

        if (released.length > 0 || [...proven.values()].some((each) => each !== undefined)) {
            // An earlier start may not have read them all.
            const before = this.#readOldReleasesNotice();
            const notice: OldReleasesNotice = {
                released: { ...before?.released, ...Object.fromEntries(released) },
                kept: Object.entries(sessions)
                    .filter(
                        ([key, meta]) =>
                            isReleasable(meta) &&
                            this.#handoffOf(meta) === undefined &&
                            (typeof found.get(key)?.release === "string" ||
                                meta.worktreeKept !== undefined ||
                                (!found.has(key) && meta.archived === true)),
                    )
                    .map(([key]) => key),
            };

            this.#writeOldReleasesNotice(notice);
        }

        const held = new Set<string>();

        for (const [key] of released) {
            const { signal } = new AbortController();

            if (
                (await this.#wouldStay(Number(key), sessions[key]!.worktree!, signal)) !== undefined
            ) {
                held.add(key);
            }
        }

        // The time starts once the owner saw the notice of it.
        const start = (key: string) => ({
            at: app.now(),
            rule: 3 as const,
            ...(held.has(key) ? { unsaid: true as const } : { unseen: true }),
        });

        if (found.size > 0 || earlier.length > 0 || branches.length > 0) {
            await app.harness.commit(async (tx) => {
                const { items } = await tx.doc(SessionsDoc);

                for (const [key, repository] of proven) {
                    const old = items[key]?.worktreeReleased;

                    if (old !== undefined) {
                        Object.assign(
                            old,
                            repository === undefined
                                ? {
                                      branchWork: "kept",
                                      kept: "An earlier version made it, and Pi Pocket cannot be sure of its repository.",
                                  }
                                : { ...repository, branchFrom: app.now() },
                        );
                    }
                }

                for (const [key] of earlier) {
                    if (isEarlier(items[key])) {
                        const handoff = items[key]!.worktreeReleaseHandoff!;

                        delete handoff.unsaid;
                        delete handoff.kept;
                        Object.assign(handoff, start(key));
                    }
                }

                for (const [key, { release, newestId }] of found) {
                    const meta = items[key];

                    if (!isReleasable(meta) || meta.worktreeReleaseHandoff !== undefined) {
                        continue;
                    }

                    // The server answers people already: work since the look above counts too.
                    const [newest] = (
                        await tx.scanEntries(
                            {
                                conversationId: Number(key) as unknown as ConversationId,
                                order: "descending",
                            },
                            1,
                        )
                    ).items;

                    if (
                        meta.archived !== sessions[key]?.archived ||
                        (newest === undefined ? undefined : Number(newest.id)) !== newestId
                    ) {
                        continue;
                    }

                    if (typeof release === "string") {
                        meta.worktreeKept = release;
                    } else {
                        meta.worktreeReleaseHandoff = { ...release, ...start(key) };
                    }
                }
            }, context);
        }

        if (first && allRead) {
            writeFileSync(done, "", { mode: 0o600 });
        }
    }

    /** What an accept or archive from before 0.37.0 means now: a release, or why the worktree stays. */
    async #oldRelease(
        key: string,
        meta: SessionMeta & { linkedFrom: { id: number } },
        policyGen: number,
    ): Promise<OldRelease | undefined> {
        const app = this.#app;
        const id = Number(key) as unknown as ConversationId;
        const calls = await app.harness.snapshot(
            LinkedSessionCallsDoc,
            meta.linkedFrom.id as unknown as ConversationId,
            context,
        );
        // The last accept, archive, or restore by the lead.
        const call = Object.values(calls?.items ?? {})
            .filter(
                ({ conversationId, result }) =>
                    conversationId === Number(key) &&
                    result !== undefined &&
                    (("accepted" in result && result.accepted) || "archived" in result),
            )
            .sort((a, b) => b.at - a.at)[0];

        const isOwner = (userId: string | undefined) =>
            app.config.userById(userId ?? "")?.role === "owner";
        let last: { at: number; trigger: "accept" | "archive" } | undefined;

        if (call?.result !== undefined && isOwner(call.by)) {
            if (!("archived" in call.result)) {
                last = { at: call.at, trigger: "accept" };
            } else if (call.result.archived && meta.archived === true) {
                last = { at: call.at, trigger: "archive" };
            }
        }

        if (ADOPT_PERSON_ARCHIVES && meta.archived === true) {
            const chat = (await app.harness.snapshot(ChatDoc, id, context))?.messages ?? [];
            const line = chat.findLast(
                (each) =>
                    each.kind === "event" && each.text === ARCHIVED_LINE && isOwner(each.userId),
            );

            if (line !== undefined && line.at > (last?.at ?? 0)) {
                last = { at: line.at, trigger: "archive" };
            }
        }

        if (last === undefined) {
            return undefined;
        }

        const { trigger } = last;
        const conversation = await app.conversation(id);
        const [newest] = (await conversation.entries({}, 1, undefined, context)).items;
        const newestId = newest === undefined ? undefined : Number(newest.id);

        if (await this.#usedAfter(id, last.at)) {
            return {
                newestId,
                release: `The worker was used, or may have been, after its lead ${trigger === "accept" ? "accepted" : "archived"} it. Accept or archive it again.`,
            };
        }

        return {
            newestId,
            release: {
                token: randomUUID(),
                policyGen,
                at: app.now(),
                trigger,
                // Nothing came after the accept, so the newest entry is the last one that the lead accepted.
                ...(trigger === "archive" || newestId === undefined
                    ? {}
                    : { lastEntryId: newestId }),
            },
        };
    }

    async #consumeCompletionHandoff(id: number, expectedToken: string): Promise<void> {
        await this.#app.harness
            .commit(async (tx) => {
                const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                if (meta?.worktreeReleaseHandoff?.token === expectedToken) {
                    delete meta.worktreeReleaseHandoff;
                }
            }, context)
            .catch(() => {});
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
                        check: async () => {
                            await this.#revalidateBeforeGit(
                                id,
                                expectedWorktree,
                                expectedFolder,
                                idleDays,
                                nowOverride ?? this.#budget.clock(),
                                verifiedWtAdmin,
                                verifiedCommonDir,
                                isCancelled,
                                runBudget.isExpired,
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

    async #snapshotState(): Promise<CleanupSnapshot> {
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
        snapshot: CleanupSnapshot,
        signal?: AbortSignal,
        options: {
            ignoreSelfRemoving?: string;
            remainingMs?: () => number;
            isExpired?: () => boolean;
        } = {},
    ): Promise<
        | {
              eligible: true;
              worktree: Worktree;
              folder: string;
              wtAdmin: string;
              commonDir: string;
          }
        | { eligible: false; reason: string }
    > {
        const app = this.#app;
        const convId = id as unknown as ConversationId;
        const worktree = meta.worktree;

        await app.lookAtFolders();
        await app.managedStorage.look(...(worktree === undefined ? [] : [worktree.path]));

        if (meta.pip !== undefined) {
            return { eligible: false, reason: "PiP sessions are excluded." };
        }

        if (meta.archived !== true) {
            return { eligible: false, reason: "Session is not archived." };
        }

        if (worktree === undefined) {
            return { eligible: false, reason: "Session has no worktree." };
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
            };
        }

        const defaultRoot = join(app.managedStorage.canonicalDataDir, "worktrees");

        if (!Number.isFinite(meta.updatedAt) || meta.updatedAt <= 0) {
            return { eligible: false, reason: "Last activity time is unknown." };
        }

        if (now - meta.updatedAt < idleDays * DAY_MS) {
            return {
                eligible: false,
                reason: `Idle for less than ${idleDays} days.`,
            };
        }

        for (const [otherKey, other] of Object.entries(snapshot.sessions)) {
            if (Number(otherKey) === id || other.pip !== undefined) {
                continue;
            }

            if (other.worktree !== undefined && leadsTo(other.worktree.path) === folder) {
                return { eligible: false, reason: "Worktree is claimed by multiple sessions." };
            }
        }

        for (const record of Object.values(snapshot.deleted)) {
            if (record.worktree !== undefined && leadsTo(record.worktree.path) === folder) {
                return { eligible: false, reason: "Held by an incomplete session removal." };
            }
        }

        if (
            snapshot.pendingPaths.has(folder) ||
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

            if (lead !== undefined && (lead.archived !== true || app.isBusy(leadId))) {
                return { eligible: false, reason: "Linked lead session is still active." };
            }
        }

        for (const [otherKey, other] of Object.entries(snapshot.sessions)) {
            const otherId = Number(otherKey);

            if (otherId === id || other.pip !== undefined) {
                continue;
            }

            if (
                other.linkedFrom?.id === id &&
                (other.archived !== true || app.isBusy(otherId as unknown as ConversationId))
            ) {
                return { eligible: false, reason: "Has an active linked session." };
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

        // Re-verify HEAD attachment after status to catch a detached HEAD switch between checks.
        if (!(await this.#wtAdminHeadMatchesBranch(locks.wtAdmin, worktree.branch))) {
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
        };
    }

    async #wtAdminHeadMatchesBranch(wtAdmin: string, branch: string): Promise<boolean> {
        return (
            (await folders.read(wtAdmin, "gitFile", join(wtAdmin, "HEAD"))) ===
            `ref: refs/heads/${branch}`
        );
    }

    /**
     * Final barrier executed inside `withRepoLock` immediately before `git worktree remove`: git's files first, which a
     * repository that does not answer may hold back, then what the app knows, in one turn.
     */
    async #revalidateBeforeGit(
        id: number,
        expectedWorktree: Worktree,
        expectedFolder: string,
        idleDays: number,
        now: number,
        wtAdmin: string | undefined,
        commonDir: string | undefined,
        isCancelled: () => boolean,
        isBudgetExpired: () => boolean,
        checkHeadRef = true,
    ): Promise<void> {
        const git =
            wtAdmin === undefined || commonDir === undefined
                ? "Worktree Git metadata could not be verified."
                : await folders.read(
                      commonDir,
                      "gitBarrier",
                      wtAdmin,
                      commonDir,
                      checkHeadRef ? expectedWorktree.branch : undefined,
                  );

        await this.#app.managedStorage.look(expectedWorktree.path);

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
            !sameWorktree(meta.worktree, expectedWorktree)
        ) {
            throw new AutoCleanupSkipError("Session or worktree state changed before removal.");
        }

        if (meta.createdBy === undefined || app.config.userById(meta.createdBy)?.role !== "owner") {
            throw new AutoCleanupSkipError("Session ownership changed before removal.");
        }

        if (!Number.isFinite(meta.updatedAt) || now - meta.updatedAt < idleDays * DAY_MS) {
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

            if (lead !== undefined && (lead.archived !== true || app.isBusy(leadId))) {
                throw new AutoCleanupSkipError("Linked lead session is still active.");
            }
        }

        for (const session of app.sessions()) {
            if (treeIds.has(session.id)) {
                continue;
            }

            const otherId = session.id as unknown as ConversationId;
            const otherMeta = app.sessionMeta(otherId);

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

        if (app.managedStorage.worktreeFolder(expectedWorktree.path) !== expectedFolder) {
            throw new AutoCleanupSkipError("Worktree folder changed before removal.");
        }

        if (git !== undefined) {
            throw new AutoCleanupSkipError(git);
        }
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

    /** Throws who uses the folder now, as far as that can be told at once. */
    #requireNotUsed(id: ConversationId, worktree: Worktree, ownRemoval: boolean): void {
        const app = this.#app;
        const inside = (cwd: string) =>
            workspaceScheme(cwd) === undefined && inWorktree(worktree, cwd);

        if (
            app.conversationsOf(id).some((each) => app.isBusy(each)) ||
            app.busyConversations().some((busy) => inside(app.cwdOf(busy)))
        ) {
            throw new WorktreeStaysError("Pi still works in it.", true);
        }

        if (app.shell.hasActive(id) || this.#hasActiveShellInWorktree(inside)) {
            throw new WorktreeStaysError("A command still runs in it.", true);
        }

        if (
            app.commands.isWorktreeInFlight(
                worktree,
                ownRemoval ? { ignoreSelfRemoving: worktree.path } : {},
            ) !== undefined
        ) {
            throw new WorktreeStaysError(
                "Another session is being made in it, moved into it, or removed with it.",
                true,
            );
        }

        for (const session of app.sessions()) {
            const otherId = session.id as unknown as ConversationId;
            const other = app.sessionMeta(otherId);

            if (otherId === id || other === undefined) {
                continue;
            }

            const name = `"${other.title ?? "New session"}"`;

            if (other.worktree !== undefined && inside(other.worktree.path)) {
                throw new WorktreeStaysError(`It holds the worktree of the session ${name}.`);
            }

            // Also an idle one, and one that works for the same lead: it may go on there.
            if (
                other.archived !== true &&
                other.worktreeReleased === undefined &&
                this.#handoffOf(other) === undefined &&
                app.conversationsOf(otherId).some((each) => inside(app.cwdOf(each)))
            ) {
                throw new WorktreeStaysError(`The session ${name} uses it.`);
            }
        }

        for (const each of [id, ...this.#openHelpersIn(id, inside)]) {
            if (app.waitingForPerson(each)) {
                throw new WorktreeStaysError(
                    "The worker waits for a person's approval or answer.",
                    true,
                );
            }

            if (app.inboxCount(each) > 0) {
                throw new WorktreeStaysError("Messages still wait for the worker.", true);
            }
        }
    }

    #openHelpersIn(id: ConversationId, inside: (cwd: string) => boolean): ConversationId[] {
        const app = this.#app;

        return app
            .sessions()
            .map((session) => session.id as unknown as ConversationId)
            .filter(
                (other) =>
                    other !== id &&
                    app.sessionMeta(other)?.archived !== true &&
                    app.conversationsOf(other).some((each) => inside(app.cwdOf(each))),
            );
    }

    async #requireFree(
        id: ConversationId,
        worktree: Worktree,
        ownRemoval: boolean,
        signal: AbortSignal,
    ): Promise<void> {
        const app = this.#app;
        const inside = (cwd: string) =>
            workspaceScheme(cwd) === undefined && inWorktree(worktree, cwd);

        // Also its own: a scratch folder is in no record of a session.
        await app.lookAtFolders(worktree.path);
        this.#requireNotUsed(id, worktree, ownRemoval);

        const interrupted = () => signal.aborted;
        const allInside = app
            .sessions()
            .map((session) => session.id as unknown as ConversationId)
            .filter(
                (other) =>
                    other !== id &&
                    app.conversationsOf(other).some((each) => inside(app.cwdOf(each))),
            );

        for (const each of [id, ...allInside]) {
            if ((await liveBackgroundTaskState(app, each, { interrupted })) !== "none") {
                throw new WorktreeStaysError("A background job still runs in it.", true);
            }

            if ((await app.shell.liveState(each, { interrupted })) !== "none") {
                throw new WorktreeStaysError("A command still runs in it.", true);
            }
        }

        for (const each of [id, ...this.#openHelpersIn(id, inside)]) {
            const [live, held, schedules] = await Promise.all([
                app.harness.snapshot(LiveDoc, each, context),
                app.harness.snapshot(HeldDoc, each, context),
                app.schedules.list(each),
            ]);

            if (live?.run !== undefined || (live?.compactions?.length ?? 0) > 0) {
                throw new WorktreeStaysError("Pi still works in it.", true);
            }

            if ((held?.items.length ?? 0) > 0) {
                throw new WorktreeStaysError("Messages still wait for the worker.", true);
            }

            if (schedules.some((item) => item.paused === undefined)) {
                throw new WorktreeStaysError("The worker still has scheduled messages.", true);
            }
        }
    }

    /** The folder of a worktree that Pi Pocket made and that no other record holds, or throws why it stays. */
    async #requireOwnFolder(worktree: Worktree): Promise<string> {
        const app = this.#app;
        const snapshot = await this.#snapshotState();

        await app.managedStorage.look(worktree.path);
        const state = app.managedStorage.worktreeRootState(worktree.path);

        if (
            state === undefined ||
            !worktree.branch.startsWith("pocket/") ||
            workspaceScheme(worktree.source) !== undefined
        ) {
            throw new WorktreeStaysError("It is not a worktree that Pi Pocket made.");
        }

        if (state.state !== "verified") {
            throw new WorktreeStaysError(
                `The folder that holds the worktrees cannot be reached or verified${state.reason === undefined ? "" : ` (${state.reason})`}.`,
            );
        }

        const folder = app.managedStorage.worktreeFolder(worktree.path);

        if (folder === undefined) {
            throw new WorktreeStaysError("Its folder is not there, but Git still lists it.");
        }

        if (
            Object.values(snapshot.deleted).some(
                (record) =>
                    record.worktree !== undefined && leadsTo(record.worktree.path) === folder,
            )
        ) {
            throw new WorktreeStaysError("The removal of another session holds it.", true);
        }

        if (
            snapshot.pendingPaths.has(folder) ||
            (state.kind === "data-dir" && snapshot.legacyPendingNames.has(basename(folder))) ||
            hasPendingWorktreeFile(
                app.dataDir,
                folder,
                join(app.managedStorage.canonicalDataDir, "worktrees"),
            )
        ) {
            throw new WorktreeStaysError("Its creation did not finish.");
        }

        return folder;
    }

    /** Whether somebody removed the worktree with git: its folder is not there, and its repository does not list it. */
    async #wentByHand(worktree: Worktree): Promise<boolean> {
        const isMissing = async (path: string) =>
            (await folders.read(path, "lstat", path)) === undefined;

        if (!(await isMissing(worktree.path))) {
            return false;
        }

        if (await isMissing(dirname(worktree.path))) {
            throw new WorktreeStaysError(
                "The folder that holds the worktrees is not there, maybe on a drive that is not connected.",
                false,
                true,
            );
        }

        if (worktree.gitDir === undefined || worktree.repoId === undefined) {
            return false;
        }

        await requireRepository(worktree);
        const list = await git(worktree.gitDir, ["worktree", "list", "--porcelain", "-z"], {
            safeReadOnly: true,
        });
        const lines = list.split("\0");
        const listed = lines
            .filter((line) => line.startsWith("worktree "))
            .map((line) => line.slice("worktree ".length));
        const [path, ...others] = await folders.read(worktree.path, "leads", [
            worktree.path,
            ...listed,
        ]);

        return !lines.includes(`branch refs/heads/${worktree.branch}`) && !others.includes(path!);
    }

    async #requireGitFolder(
        folder: string,
        worktree: Worktree,
    ): Promise<{ wtAdmin: string; repository: { gitDir: string; repoId: string } }> {
        const locks = await inspectGitLocks(folder, worktree.gitDir);

        if (
            !locks.validPointer ||
            locks.wtAdmin === undefined ||
            locks.commonDir === undefined ||
            !(await folders.read(folder, "worktreePointsAt", folder, folder))
        ) {
            throw new WorktreeStaysError("Its .git file does not match its repository.");
        }

        const locked = gitLockSkipReason(locks);

        if (locked !== undefined) {
            throw new WorktreeStaysError(locked, !locks.locked);
        }

        // Another worktree in an ignored folder, such as `.claude/worktrees/x`, has work of its own.
        const list = await git(folder, ["worktree", "list", "--porcelain", "-z"], {
            safeReadOnly: true,
        });
        const listed = list
            .split("\0")
            .filter((line) => line.startsWith("worktree "))
            .map((line) => line.slice("worktree ".length));
        const there = await Promise.all(listed.map((path) => folders.read(path, "lstat", path)));
        const [top, ...others] = await folders.read(folder, "leads", [
            folder,
            ...listed.filter((_, index) => there[index] !== undefined),
        ]);
        const inner = others
            .map((path) => relative(top!, path))
            .find((path) => path !== "" && !path.startsWith("..") && !isAbsolute(path));

        if (inner !== undefined) {
            throw new WorktreeStaysError(`Another Git worktree is inside it, at ${inner}.`);
        }

        return {
            wtAdmin: locks.wtAdmin,
            repository: await requireRepository(worktree, locks.commonDir),
        };
    }

    /** Delete the output of the jobs that a finished worker ran: none runs now, and none can start again. */
    async #deleteLogs(id: ConversationId): Promise<void> {
        const app = this.#app;

        for (const each of app.conversationsOf(id)) {
            try {
                const folder = app.managedStorage.folder("background", String(each));

                if (
                    folder !== undefined &&
                    (await liveBackgroundTaskState(app, each, { interrupted: () => false })) ===
                        "none"
                ) {
                    rmSync(folder, { recursive: true, force: true });
                }
            } catch (error) {
                app.log(`session ${String(each)}: job logs stay: ${describe(error)}`);
            }
        }
    }

    /** Record and show why a released worktree stays. The lead hears a reason that does not end by itself. */
    async #keep(id: number, token: string, reason: string, quiet: boolean): Promise<void> {
        const app = this.#app;
        const convId = id as unknown as ConversationId;
        const changed = await app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)];
            const place =
                this.#unfinished(meta) === token
                    ? meta?.worktreeReleased
                    : meta?.worktreeReleaseHandoff?.token === token
                      ? meta.worktreeReleaseHandoff
                      : undefined;

            if (place === undefined || place.kept === reason) {
                return false;
            }

            place.kept = reason;

            return true;
        }, context);

        if (changed && !quiet) {
            const branch = app.sessionMeta(convId)?.worktree?.branch ?? "";

            await this.#tell(
                id,
                {
                    one: `kept the released worktree of branch ${branch}: ${reason} Pi Pocket tries again by itself.`,
                    name: branch,
                    many: (count, names) =>
                        `kept ${count} worker folders (${names}): ${reason} Pi Pocket tries again by itself.`,
                },
                `${token}-kept-${createHash("sha256").update(reason).digest("hex").slice(0, 16)}`,
            );
        }
    }

    /** Say what became of a worktree in the worker's chat, and to its lead: in its transcript, without a run. */
    async #tell(id: number, note: Note, key: string, tellLead = true): Promise<void> {
        const app = this.#app;
        const convId = id as unknown as ConversationId;
        const meta = app.sessionMeta(convId);
        const by = app.config.users.find((user) => user.role === "owner");
        const lead = meta?.linkedFrom?.id as unknown as ConversationId | undefined;

        if (by !== undefined) {
            await app.collab.activity(convId, by, note.one, false).catch(() => {});
        }

        if (
            !tellLead ||
            lead === undefined ||
            (app.sessionMeta(lead) ?? { archived: true }).archived === true
        ) {
            return;
        }

        this.#notes.push({ ...note, lead, key });
        this.#sendNotesSoon();
    }

    #sendNotesSoon(): void {
        this.#notesTimer ??= setTimeout(() => {
            this.#notesTimer = undefined;

            if (this.#completionInFlight.size > 0) {
                this.#sendNotesSoon();
            } else {
                void this.#sendNotes();
            }
        }, NOTES_MS);
        this.#notesTimer.unref();
    }

    /** One note for each lead, which says each thing once. */
    async #sendNotes(): Promise<void> {
        clearTimeout(this.#notesTimer);
        this.#notesTimer = undefined;
        const notes = this.#notes.splice(0);

        for (const [lead, all] of Map.groupBy(notes, (note) => note.lead)) {
            const texts = [...Map.groupBy(all, (note) => note.many?.("", "") ?? note.one).values()]
                .map((same) => {
                    const { one, many } = same[0]!;
                    const names = same.slice(0, 20).map((note) => note.name);
                    const more = same.length > 20 ? [`and ${String(same.length - 20)} more`] : [];

                    return same.length === 1 || many === undefined
                        ? one
                        : many(String(same.length), [...names, ...more].join(", "));
                })
                .join("\nPi Pocket ");
            const key = createHash("sha256")
                .update(all.map((note) => note.key).join())
                .digest("hex")
                .slice(0, 32);

            await noteTo(this.#app, lead, texts, `pocket-worktree-${key}`);
        }
    }

    /** One try to remove a released worktree. Gives when to try again, or undefined when there is nothing left to do. */
    async #runCompletionRelease(
        id: number,
        token: string,
        signal: AbortSignal,
    ): Promise<number | undefined> {
        const app = this.#app;
        const convId = id as unknown as ConversationId;
        const worktree = app.sessionMeta(convId)?.worktree;
        const cancelled = () => this.#closed || signal.aborted;

        const unfinished =
            this.#unfinished(app.sessionMeta(convId)) === token
                ? app.sessionMeta(convId)?.worktreeReleased
                : undefined;

        const requireActive = (): { at: number } => {
            const meta = app.sessionMeta(convId);
            const handoff = this.#handoffOf(meta);

            // Files may be gone: it goes on whatever became of the release, but not while anyone uses it.
            if (unfinished !== undefined) {
                if (this.#closed || this.#unfinished(meta) !== token) {
                    throw new ReleaseEndedError();
                }

                if (!app.config.worktreeCleanupOnComplete) {
                    throw new WorktreeStaysError("The clean-up is off.", true);
                }

                return unfinished;
            }

            if (
                cancelled() ||
                handoff?.token !== token ||
                worktree === undefined ||
                !sameWorktree(meta?.worktree, worktree)
            ) {
                throw new ReleaseEndedError();
            }

            if (app.now() < this.#dueAt(handoff)) {
                throw new AutoCleanupNotDueError();
            }

            if (this.#isManualCleanupBusy()) {
                throw new WorktreeStaysError("A manual clean-up runs now.", true);
            }

            return handoff;
        };

        /** Something else than its lead woke it since its report, such as a subagent. */
        const requireNoNewWork = async () => {
            const handoff = this.#handoffOf(app.sessionMeta(convId));

            if (handoff?.trigger !== "report") {
                return;
            }

            const latest = await app.harness.commit((tx) => tx.latestEntryId(convId), context);

            if (Number(latest) !== handoff.lastEntryId) {
                throw new ReleaseEndedError();
            }
        };

        // HEAD and the index as the last save read them, and git's locks.
        let savedFiles: string | undefined;
        let gitState: { wtAdmin: string; read: string } | undefined;
        const readGitState = (wtAdmin: string) => folders.read(wtAdmin, "gitMarks", wtAdmin);
        // Tests shorten it with their short time. The owner's "at once" does not make each retry come at once.
        const soonMs = Math.min(
            BUSY_RETRY_MS,
            Math.max(25, app.worktreeCompletionGraceMs ?? BUSY_RETRY_MS),
        );

        try {
            requireActive();

            if (worktree === undefined) {
                return undefined;
            }

            if (
                !(await app.workerSpace.answers([worktree.path, worktree.source, worktree.gitDir]))
            ) {
                throw new WorktreeStaysError("Its folder or its repository does not answer.");
            }

            // Before anything takes hold of the folder, so a worktree in use is not disturbed at each try.
            await this.#requireFree(convId, worktree, false, signal);
            await requireNoNewWork();

            if (unfinished === undefined && (await this.#wentByHand(worktree))) {
                requireActive();
                await app.commands.closeRemovedWorktree(convId, worktree, token);
                await this.#deleteLogs(convId);
                await this.removeScratch(id).catch((error: unknown) =>
                    app.log(`session ${String(id)}: scratch folder: ${describe(error)}`),
                );
                app.log(`session ${String(id)}: somebody removed the worktree ${worktree.path}`);

                return undefined;
            }

            const meta = app.sessionMeta(convId);

            if (
                meta?.worktreeReleaseHandoff?.unsaid === true &&
                (await this.#say(id, meta, signal))
            ) {
                return 0;
            }

            const folder =
                unfinished === undefined ? await this.#requireOwnFolder(worktree) : undefined;
            const steps: Parameters<typeof app.commands.releaseCompletedWorktree>[2] = {
                handoffToken: token,
                beforeRemove: async () => {
                    await this.#beforeRevalidateForTest?.(id, worktree);
                    requireActive();
                    await requireNoNewWork();
                    await this.#requireFree(convId, worktree, true, signal);

                    if (
                        folder === undefined ||
                        (await this.#requireOwnFolder(worktree)) !== folder
                    ) {
                        throw new WorktreeStaysError("Its folder changed.", true);
                    }

                    await this.#requireGitFolder(folder, worktree);
                    // Before the move, so a folder that stays does not go away and back at each try.
                    await requireSavable(folder, signal).catch(rethrowUnsaved);

                    if (app.sessionMeta(convId)?.worktreeReleaseHandoff?.unsaid === true) {
                        throw new WorktreeStaysError("The owner hears of it first.", true);
                    }

                    return folder;
                },
                saveIsolated: async (isolatedPath, proof) => {
                    await this.#afterIsolateForTest?.(id, isolatedPath);
                    const handoff = requireActive();

                    await app.managedStorage.look(isolatedPath);

                    if (!this.#isVerifiedWorktreeAt(isolatedPath, proof)) {
                        throw new WorktreeStaysError("Its folder changed.", true);
                    }

                    await this.#requireFree(convId, worktree, true, signal);
                    const { wtAdmin, repository } = await this.#requireGitFolder(
                        isolatedPath,
                        worktree,
                    );

                    gitState = { wtAdmin, read: await readGitState(wtAdmin) };

                    const work = await saveWorktree(isolatedPath, {
                        branch: worktree.branch,
                        wtAdmin,
                        at: handoff.at,
                        was: worktree.path,
                        earlier:
                            unfinished === undefined
                                ? []
                                : (unfinished.saved ?? [`refs/heads/${worktree.branch}`]),
                        signal,
                    }).catch(rethrowUnsaved);

                    savedFiles = work.files;

                    return { ...work, repository };
                },
                unchanged: async (isolatedPath) => {
                    await this.#afterIsolateForTest?.(id, isolatedPath);

                    await requireSavable(isolatedPath, signal, worktree.path).catch(rethrowUnsaved);

                    if ((await filesOf(isolatedPath, signal)) !== savedFiles) {
                        throw new WorktreeStaysError("Its files still change.", true);
                    }

                    await requireSaved(
                        isolatedPath,
                        worktree.branch,
                        app.sessionMeta(convId)?.worktreeReleased?.saved ?? [],
                        signal,
                    ).catch(rethrowUnsaved);
                },
                check: async (isolated) => {
                    // The looks first: what the app knows is then checked in the turn that goes on.
                    const changed =
                        isolated !== undefined &&
                        ((folder !== undefined &&
                            (await folders.read(folder, "lstat", folder)) !== undefined) ||
                            gitState === undefined ||
                            (await readGitState(gitState.wtAdmin)) !== gitState.read);

                    if (isolated !== undefined) {
                        await app.managedStorage.look(isolated.path);
                    }

                    requireActive();
                    this.#requireNotUsed(convId, worktree, true);

                    if (
                        changed ||
                        (isolated !== undefined &&
                            !this.#isVerifiedWorktreeAt(isolated.path, isolated.proof))
                    ) {
                        throw new WorktreeStaysError("Its folder changed.", true);
                    }
                },
            };

            if (unfinished === undefined) {
                await app.commands.releaseCompletedWorktree(convId, worktree, steps);
            } else {
                await app.commands.continueWorktreeRelease(convId, worktree, unfinished, steps);
            }

            await this.#deleteLogs(convId);
            await this.removeScratch(id).catch((error: unknown) =>
                app.log(`session ${String(id)}: scratch folder: ${describe(error)}`),
            );
            const work = await this.settleBranch(convId).catch((error: unknown) => {
                app.log(
                    `session ${String(id)}: the branch ${worktree.branch} was not cleaned up: ${describe(error)}`,
                );

                return undefined;
            });
            const { envLeft, saved } = app.sessionMeta(convId)?.worktreeReleased ?? {};
            const branch =
                work === "gone"
                    ? "Its branch went too: no work is only there."
                    : work === "kept"
                      ? `The branch ${worktree.branch} stays, as no local branch of the person has all of its work. Delete it in the worktree list, or take it with git merge.${saved === undefined ? "" : ` All of its work is on ${saved.join(", ")}.`}${envLeft === true ? " Its .env files are not on it." : ""}`
                      : `The branch ${worktree.branch} stays for now: Pi Pocket looks at it again within 1 hour.`;

            await this.#tell(
                id,
                {
                    one: `removed the finished worktree of branch ${worktree.branch}. ${branch}`,
                    name: worktree.branch,
                    ...(work !== "kept" || saved !== undefined || envLeft === true
                        ? {}
                        : {
                              many: (count: string, names: string) =>
                                  `removed ${count} finished worker folders. Their branches stay, as no local branch of the person has all of their work: ${names}. Delete them in the worktree list, or take them with git merge.`,
                          }),
                },
                `${token}-released`,
                work !== "gone",
            );
            app.log(`session ${String(id)}: removed the worktree ${worktree.path}. ${branch}`);

            return undefined;
        } catch (error) {
            if (error instanceof ReleaseEndedError || cancelled()) {
                if (!this.#closed) {
                    await this.#consumeCompletionHandoff(id, token);
                    await this.releaseFinished(convId);
                }

                return undefined;
            }

            if (error instanceof AutoCleanupNotDueError) {
                return 0;
            }

            // The next start goes on with it.
            if (app.commands.stopping) {
                return undefined;
            }

            const soon = error instanceof WorktreeStaysError && error.soon;

            const quiet = error instanceof WorktreeStaysError && error.quiet;

            await this.#keep(id, token, describe(error), quiet);

            return soon ? soonMs : Math.min(BLOCKED_RETRY_MS, soonMs * 20);
        }
    }
}
