/**
 * Sessions as people start and change them (`Commands` hands these on): a new session in a folder or a git worktree of
 * its own, one of Pi's terminal sessions continued here, a rename or an archive, and a session's worktree removed. Also
 * the model a new session starts with.
 */
import { randomBytes } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
    AgentDoc,
    configure,
    type ConversationId,
    type ModelRef,
    type Tx,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import { liveBackgroundTaskState } from "../background.ts";
import { ARCHIVED_LINE, RESTORED_LINE } from "../collab.ts";
import type { User } from "../config.ts";
import { DeletedDoc, needsArchive, SessionsDoc, type WorktreeReleaseRecord } from "../docs.ts";
import { describe, HttpError, optionalText } from "../errors.ts";
import { isPrivateManagedWorktreePath } from "../file-policy.ts";
import { folders } from "../folders.ts";
import type { ManagedFolderProof } from "../managed-storage.ts";
import { expandHome, homePath } from "../paths.ts";
import { writePiSession } from "../pi-sessions.ts";
import { globalModelSettings, projectModelDefault, rememberedLevel } from "../project-model.ts";
import {
    estimateWorktreeBytes,
    formatWorktreePreviewForClient,
    pendingWorktreeStem,
    type PlacementBlockCode,
    previewWorktreePlacement,
    findVolumeInfo,
    requiredHeadroomBytes,
    resolveWorktreeProject,
    safeWorktreeReason,
    findWorktreeRoot,
    WORKTREES_DISABLED_MESSAGE,
    WorktreeEstimateTimeoutError,
    worktreeErrorStatus,
    type WorktreePlacementPreview,
    type WorktreePreviewView,
    type WorktreeRootMode,
} from "../worktree-storage.ts";
import { noteTo } from "../worker-space.ts";
import type { SavedWork } from "../worktree-save.ts";
import {
    continueIsolatedRemoval,
    createWorktree,
    discardHalfMade,
    discardWorktree,
    halfUndone,
    inWorktree,
    isRestored,
    leadsTo,
    lookAtPaths,
    isolateAndRemoveWorktree,
    LeftoverError,
    removeWorktree,
    restoreIsolatedWorktree,
    restoreReleasedWorktree,
    sourceFolders,
    type Worktree,
    worktreeLeftovers,
} from "../worktrees.ts";

const context = BACKGROUND_CONTEXT;

export const MAX_TITLE = 120;
/** A title as stored: one line, so it cannot pass for more lines where it is quoted (PiP's lists, reports). */
export const oneLine = (title: string): string =>
    title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);

/** Where a new session works: a folder, and the worktree it is in when the session has one of its own. */
export type Place = { cwd: string; worktree?: Worktree; skipped: string[] };

/** The status of a start that its person cancelled, with nothing left of it: the app shows no error. */
const START_CANCELLED = 499;

/** The repository that has the branch, as the worktree itself showed it. */
type Repository = { gitDir: string; repoId: string };

const savedFields = (from: { saved?: string[]; envLeft?: true } | undefined) => ({
    ...(from?.saved === undefined ? {} : { saved: [...from.saved] }),
    ...(from?.envLeft === undefined ? {} : { envLeft: from.envLeft }),
});

export class SessionCommands {
    readonly #app: PocketApp;
    /** Worktrees that Remove worktree takes away now. */
    readonly #removing: Worktree[] = [];
    /** Who waits for a removal in `#removing` to end (`whileRemoving` with `again`). */
    readonly #removalEnded: (() => void)[] = [];
    /** The removals in `#removing`, as they run: a stop waits for them (`removalsSettled`). */
    readonly #inFlight = new Set<Promise<unknown>>();
    /** Workers whose folder is made again now (`regainWorktree`). */
    readonly #regaining = new Map<ConversationId, Promise<void>>();
    #stopping = false;
    /** Folders that a session without a worktree of its own is being made in now (`inPlace`). */
    readonly #placing: string[] = [];
    /** Folders that a session moves to now (`whileMoving`), until its move is committed. */
    readonly #moving: string[] = [];
    /** Who waits for a move in `#moving` to end (`whileRemoving`). */
    readonly #moveEnded: (() => void)[] = [];

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** Worktree starts that their person can cancel, by the person and the key the app gave the start. */
    readonly #starts = new Map<string, AbortController>();

    /**
     * Start a worktree session that `cancelStart` with the same `key` stops. A lost connection does not: the start
     * goes on, as the person may only have closed the page.
     */
    async createCancellable(
        user: User,
        request: Parameters<SessionCommands["createSession"]>[1],
        key: string,
    ): Promise<{ id: ConversationId }> {
        const start = `${user.id}:${key}`;

        if (this.#starts.has(start)) {
            throw new HttpError(409, "This session is being started already.");
        }

        const stop = new AbortController();

        this.#starts.set(start, stop);

        try {
            return await this.createSession(user, request, { signal: stop.signal });
        } finally {
            this.#starts.delete(start);
        }
    }

    /** Stop one's own start. False when there is none: it ended, or its request did not get here yet. */
    cancelStart(user: User, key: string): boolean {
        const stop = this.#starts.get(`${user.id}:${key}`);

        stop?.abort(new HttpError(START_CANCELLED, "The start was cancelled."));

        return stop !== undefined;
    }

    /** Start a session in a folder; with `worktree`, in a git worktree of its own made from that folder. */
    async createSession(
        user: User,
        request: { cwd?: string; title?: string; worktree?: unknown },
        {
            projectDefaults = true,
            model,
            thinkingLevel,
            init,
            signal,
        }: {
            projectDefaults?: boolean;
            /** Stops the making of the worktree. */
            signal?: AbortSignal;
            /** A model the caller already checked: it replaces the default, in the commit that makes the session. */
            model?: ModelRef;
            thinkingLevel?: ModelThinkingLevel;
            /** Runs in the commit that makes the session, after its entry is written. */
            init?: (tx: Tx, id: ConversationId) => Promise<void>;
        } = {},
    ): Promise<{ id: ConversationId }> {
        const app = this.#app;

        app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session and cannot start new ones.");
        }

        const given = optionalText(request.title, "title");
        const title = (given === undefined ? undefined : oneLine(given)) || undefined;
        const requested = optionalText(request.cwd, "cwd") ?? app.defaultCwd;

        app.requireWorkspaceOwner(user, requested);
        const remote = app.workspaceScheme(requested) !== undefined;

        if (request.worktree === true) {
            this.#requireWorktreeCreationAllowed();
        }

        if (remote && request.worktree === true) {
            throw new HttpError(400, "Remote workspaces do not support worktrees.");
        }

        if (
            request.worktree === true &&
            !remote &&
            user.role !== "owner" &&
            (await isPrivateManagedWorktreePath(resolve(expandHome(requested.trim() || "~")), {
                canonicalDataDir: app.canonicalDataDir,
                managedStorage: app.managedStorage,
                worktreesDir: app.worktreesDir,
            }))
        ) {
            throw new HttpError(403, "That folder is private to the owner.");
        }

        const folder = await app.resolveCwd(requested);
        const now = Date.now();

        return this.inPlace(
            folder,
            request.worktree === true,
            title ?? basename(folder),
            async ({ cwd, worktree }) => {
                // An internal caller about to apply a person's explicit model keeps its previous starting pair.
                const own = projectDefaults && model === undefined && !remote ? cwd : undefined;
                const initial = this.defaultModel(undefined, own, await this.#projectModel(own));
                const conversation = await app.harness.createConversation(
                    {
                        ownership: { kind: "ownerless" },
                        agent: {
                            cwd,
                            ...(model !== undefined
                                ? { model }
                                : initial.model === undefined
                                  ? {}
                                  : { model: initial.model }),
                            ...(thinkingLevel !== undefined
                                ? { thinkingLevel }
                                : initial.thinkingLevel === undefined
                                  ? {}
                                  : { thinkingLevel: initial.thinkingLevel }),
                        },
                        init: async (tx, id) => {
                            const sessions = await tx.doc(SessionsDoc);

                            sessions.items[String(id)] = {
                                cwd,
                                createdAt: now,
                                updatedAt: now,
                                createdBy: user.id,
                                ...(title === undefined ? {} : { title }),
                                ...(worktree === undefined ? {} : { worktree }),
                            };
                            await init?.(tx, id);
                        },
                    },
                    context,
                );

                return { id: conversation.id };
            },
            { isOwner: user.role === "owner", signal },
        );
    }

    /**
     * Continue one of Pi's sessions from the terminal here: a new session with its history, in its folder, with its model
     * when that one is signed in here (`pi-sessions.ts`). The owner's, as Pi's own files are.
     */
    async continuePiSession(user: User, path: string): Promise<{ id: ConversationId }> {
        const app = this.#app;
        const session = await app.piSessions.read(user, path);
        let cwd: string;

        try {
            cwd = await app.workspace.checkDirectory(session.cwd);
        } catch {
            throw new HttpError(
                400,
                `The folder this Pi session worked in is not there anymore: ${session.cwd}`,
            );
        }

        const start = this.defaultModel(session);
        const title = session.title.slice(0, MAX_TITLE);
        const now = Date.now();
        const conversation = await app.harness.createConversation(
            {
                ownership: { kind: "ownerless" },
                agent: {
                    cwd,
                    ...(start.model === undefined ? {} : { model: start.model }),
                    ...(start.thinkingLevel === undefined
                        ? {}
                        : { thinkingLevel: start.thinkingLevel }),
                },
                init: async (tx, id) => {
                    (await tx.doc(SessionsDoc)).items[String(id)] = {
                        cwd,
                        title,
                        createdAt: now,
                        updatedAt: now,
                        createdBy: user.id,
                        fromPi: { session: session.id, count: session.count },
                    };
                    await writePiSession(tx, id, session, {
                        session: session.id,
                        title: session.title,
                        file: path,
                    });
                },
            },
            context,
        );

        return { id: conversation.id };
    }

    async #checkWorktree(worktree: Worktree): Promise<void> {
        await this.#app.managedStorage.look(worktree.path);
        this.#requireManaged(worktree);
    }

    /** At once, after a look: what the app knows was checked in the same turn. */
    #requireManaged(worktree: Worktree): void {
        try {
            this.#app.managedStorage.worktreeFolder(worktree.path);
        } catch {
            throw new HttpError(409, "That worktree is outside the managed folder.");
        }
    }

    #requireWorktreeCreationAllowed(): void {
        this.#app.requireWorktreesEnabled();
    }

    #placementError(
        code: PlacementBlockCode,
        isOwner: boolean,
        detail?: string,
        inFlightReservedBytes?: number,
    ): HttpError {
        if (detail !== undefined && code !== "not-git-repo" && code !== "no-commits") {
            this.#app.log(`worktree placement refused (${code}): ${detail}`);
        }

        return new HttpError(
            worktreeErrorStatus(code),
            safeWorktreeReason(code, { isOwner, inFlightReservedBytes }),
        );
    }

    async #isSelectedRootPinnedOk(
        mode: WorktreeRootMode,
        rootPath: string,
        exists: boolean,
    ): Promise<boolean> {
        const storage = this.#app.managedStorage;
        const defaultRoot = join(storage.canonicalDataDir, "worktrees");

        if (mode === "data-dir" || rootPath === defaultRoot) {
            try {
                return storage.root("worktrees") === defaultRoot;
            } catch {
                return false;
            }
        }

        if (!exists) {
            return true;
        }

        await storage.look(rootPath);

        return (
            storage.worktreeRoots().find((entry) => entry.path === rootPath)?.state === "verified"
        );
    }

    async previewWorktree(
        user: User,
        cwd?: string,
        signal?: AbortSignal,
    ): Promise<WorktreePreviewView> {
        const app = this.#app;

        app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session and cannot start new ones.");
        }

        const given = optionalText(cwd, "cwd")?.trim();
        const requested = given === undefined || given === "" ? app.defaultCwd : given;

        if (requested.includes("\0")) {
            throw new HttpError(400, "cwd must be a valid folder path.");
        }

        app.requireWorkspaceOwner(user, requested);
        const isOwner = user.role === "owner";
        const early = this.#staticPreview(isOwner, app.workspaceScheme(requested) !== undefined);

        if (early !== undefined) {
            return early;
        }

        const privateCheck = isOwner
            ? undefined
            : {
                  canonicalDataDir: app.canonicalDataDir,
                  managedStorage: app.managedStorage,
                  worktreesDir: app.worktreesDir,
              };

        if (
            privateCheck !== undefined &&
            (await isPrivateManagedWorktreePath(resolve(expandHome(requested)), privateCheck))
        ) {
            throw new HttpError(403, "That folder is private to the owner.");
        }

        const folder = await app.workspace.checkDirectory(requested);

        if (
            privateCheck !== undefined &&
            (await isPrivateManagedWorktreePath(folder, privateCheck))
        ) {
            throw new HttpError(403, "That folder is private to the owner.");
        }

        return this.#previewFolder(folder, isOwner, signal);
    }

    async previewConversationWorktree(
        id: ConversationId,
        user: User,
        signal?: AbortSignal,
    ): Promise<WorktreePreviewView> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);

        if (user.sessions !== undefined) {
            throw new HttpError(403, "You were invited to one session and cannot start new ones.");
        }

        const meta = app.sessionMeta(id);

        if (meta === undefined) {
            throw new HttpError(400, "Only sessions can be forked");
        }

        const source = await app.agentState(id);
        const sourceCwd = source?.cwd ?? meta.cwd;

        app.requireWorkspaceOwner(user, sourceCwd);

        if (meta.pip !== undefined) {
            throw new HttpError(400, "PiP's conversation cannot be forked. Start fresh instead.");
        }

        const isOwner = user.role === "owner";
        const early = this.#staticPreview(
            isOwner,
            app.workspaceScheme(sourceCwd) !== undefined || app.isIsolatedConversation(id),
        );

        if (early !== undefined) {
            return early;
        }

        return this.#previewFolder(sourceCwd, isOwner, signal);
    }

    #formatPreview(preview: WorktreePlacementPreview, isOwner: boolean): WorktreePreviewView {
        return formatWorktreePreviewForClient(preview, { isOwner, formatOwnerPath: homePath });
    }

    #staticPreview(isOwner: boolean, remote: boolean): WorktreePreviewView | undefined {
        if (!this.#app.config.worktreesEnabled) {
            return this.#formatPreview(
                {
                    ok: false,
                    status: "disabled",
                    code: "worktrees-disabled",
                    reason: WORKTREES_DISABLED_MESSAGE,
                },
                isOwner,
            );
        }

        if (remote) {
            return this.#formatPreview(
                {
                    ok: false,
                    status: "remote",
                    code: "remote-workspace",
                },
                isOwner,
            );
        }

        return undefined;
    }

    async #previewFolder(
        folder: string,
        isOwner: boolean,
        signal?: AbortSignal,
    ): Promise<WorktreePreviewView> {
        const app = this.#app;
        const raw = await previewWorktreePlacement({
            cwd: folder,
            dataDir: app.canonicalDataDir,
            worktreesEnabled: app.config.worktreesEnabled,
            overrideDir: app.worktreesDir,
            registry: app.managedStorage.worktreeRootRegistry(),
            allowCreateExternalRoot: isOwner,
            ledger: app.worktreeSpaceLedger,
            fsOps: app.worktreeFsOps,
            ...(signal === undefined ? {} : { estimateOptions: { signal } }),
        });

        if (
            raw.placement !== undefined &&
            !(await this.#isSelectedRootPinnedOk(
                raw.placement.mode,
                raw.placement.rootPath,
                raw.placement.exists,
            ))
        ) {
            return this.#formatPreview(
                {
                    ok: false,
                    status: "blocked",
                    code: "untrusted-existing-root",
                },
                isOwner,
            );
        }

        return this.#formatPreview(raw, isOwner);
    }

    async #selectRootForProject(
        project: Parameters<typeof findWorktreeRoot>[0]["project"],
        isOwner: boolean,
    ) {
        const app = this.#app;
        const selection = await findWorktreeRoot({
            dataDir: app.canonicalDataDir,
            project,
            overrideDir: app.worktreesDir,
            registry: app.managedStorage.worktreeRootRegistry(),
            allowCreateExternalRoot: isOwner,
            fsOps: app.worktreeFsOps,
        });

        if (!selection.ok) {
            throw this.#placementError(selection.code, isOwner, selection.reason);
        }

        return selection;
    }

    async #estimateBytesOrThrow(
        project: Parameters<typeof estimateWorktreeBytes>[0],
        allocUnit: number,
        isOwner: boolean,
        signal?: AbortSignal,
    ) {
        try {
            return await estimateWorktreeBytes(project, { allocUnit, signal });
        } catch (error) {
            signal?.throwIfAborted();

            if (error instanceof WorktreeEstimateTimeoutError) {
                return undefined;
            }

            throw this.#placementError("estimate-failed", isOwner, describe(error));
        }
    }

    /** Somebody removed the worktree with git already: only its record is left to close. The branch stays. */
    closeRemovedWorktree(id: ConversationId, worktree: Worktree, token: string): Promise<void> {
        return this.#commitWorktreeReleased(id, worktree, this.#app.now(), token);
    }

    async #commitWorktreeReleased(
        id: ConversationId,
        worktree: Worktree,
        at: number,
        removedByHand?: string,
    ): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)];
            const handoff = meta?.worktreeReleaseHandoff;

            if (removedByHand !== undefined && handoff?.token !== removedByHand) {
                throw new HttpError(409, "Its release changed.");
            }

            if (meta !== undefined) {
                if (removedByHand !== undefined && handoff !== undefined) {
                    const { trigger, lastEntryId } = handoff;

                    meta.worktreeReleased = {
                        branch: worktree.branch,
                        source: worktree.source,
                        at,
                        state: "released",
                        ...(trigger === undefined ? {} : { trigger }),
                        ...(lastEntryId === undefined ? {} : { lastEntryId }),
                        ...savedFields(handoff),
                    };
                }

                const trigger = meta.worktreeReleased?.trigger;
                const lastEntryId =
                    meta.worktreeReleased?.lastEntryId !== undefined &&
                    Number.isSafeInteger(meta.worktreeReleased.lastEntryId) &&
                    meta.worktreeReleased.lastEntryId > 0
                        ? meta.worktreeReleased.lastEntryId
                        : undefined;

                const saved = savedFields(meta.worktreeReleased);
                const { gitDir, repoId } =
                    meta.worktreeReleased?.repoId === undefined ? worktree : meta.worktreeReleased;
                const repository = {
                    ...(gitDir === undefined ? {} : { gitDir }),
                    ...(repoId === undefined ? {} : { repoId }),
                };

                delete meta.worktree;
                delete meta.worktreeReleaseHandoff;
                meta.worktreeReleased = {
                    branch: meta.worktreeReleased?.branch ?? worktree.branch,
                    source: meta.worktreeReleased?.source ?? worktree.source,
                    at: meta.worktreeReleased?.at ?? at,
                    state: "released",
                    ...(trigger === undefined ? {} : { trigger }),
                    ...(lastEntryId === undefined ? {} : { lastEntryId }),
                    ...saved,
                    ...repository,
                    path: worktree.path,
                    ...(trigger !== "report" || worktree.base === undefined
                        ? {}
                        : { base: worktree.base }),
                    ...(removedByHand === undefined ? {} : { branchWork: "kept" as const }),
                };
            }
        }, context);
    }

    /**
     * Run `create` with the folder a new session works in: `cwd` itself, or, when `isolated`, the matching folder in a
     * new git worktree made from it, named after `label`. A worktree whose session `create` did not make is discarded.
     * `signal` stops the making of the worktree.
     */
    async inPlace<T>(
        cwd: string,
        isolated: boolean,
        label: string,
        create: (place: Place) => Promise<T>,
        options: { isOwner?: boolean; signal?: AbortSignal } = {},
    ): Promise<T> {
        await lookAtPaths([cwd]);

        // A session made in a worktree while it is removed would work in a folder that is gone, and a worktree made from
        // one would run git there.
        if (this.#removing.some((tree) => inWorktree(tree, cwd))) {
            throw new HttpError(
                409,
                "This worktree is being removed. Try again in another folder.",
            );
        }

        // A folder taken before a wait (a linked start, a fork) may have gone since: a worktree removed meanwhile.
        if (
            this.#app.workspaceScheme(cwd) === undefined &&
            !(await folders.read(cwd, "exists", cwd))
        ) {
            throw new HttpError(409, `${cwd} is not there anymore. Try again in another folder.`);
        }

        if (!isolated) {
            this.#placing.push(cwd);

            try {
                return await create({ cwd, skipped: [] });
            } finally {
                this.#placing.splice(this.#placing.indexOf(cwd), 1);
            }
        }

        this.#requireWorktreeCreationAllowed();

        const app = this.#app;
        const isOwner = options.isOwner === true;
        const { signal } = options;

        if (app.workspaceScheme(cwd) !== undefined) {
            throw new HttpError(400, "Remote workspaces do not support worktrees.");
        }

        const storage = app.managedStorage;
        const defaultRoot = join(app.canonicalDataDir, "worktrees");

        let pending: { file: string; tree: Worktree } | undefined;
        let made: Place & { worktree: Worktree };

        // A worktree made from a folder runs git there: exclude concurrent removal from the start of
        // preflight (before any await) through creation, and release on all errors/retries.
        this.#placing.push(cwd);

        try {
            // Pre-flight check before `snapshotSource` (`git stash create`) so blocked/low-space requests
            // never create Git objects, directories, pending records, or branches.
            const preResolved = await resolveWorktreeProject(cwd, {
                timeoutMs: 60_000,
                signal,
            });

            signal?.throwIfAborted();

            if (!preResolved.ok) {
                throw this.#placementError(preResolved.code, isOwner, preResolved.reason);
            }

            const preSelection = await this.#selectRootForProject(preResolved.project, isOwner);

            if (
                !(await this.#isSelectedRootPinnedOk(
                    preSelection.mode,
                    preSelection.rootPath,
                    preSelection.exists,
                ))
            ) {
                throw this.#placementError(
                    "untrusted-existing-root",
                    isOwner,
                    "Managed worktree root pin verification failed.",
                );
            }

            const preEstimate = await this.#estimateBytesOrThrow(
                preResolved.project,
                preSelection.volume.allocUnit,
                isOwner,
                signal,
            );
            let estimateTimedOut = preEstimate === undefined;
            const preEstimatedBytes = preEstimate?.estimatedBytes ?? 0;

            const preReserved = app.worktreeSpaceLedger.reservedBytes(
                preSelection.volume.volumeKey,
            );
            const preRequired = preEstimatedBytes + requiredHeadroomBytes(preEstimatedBytes);
            const preEffective = Math.max(0, preSelection.volume.availableBytes - preReserved);

            if (preEffective < preRequired) {
                throw this.#placementError("insufficient-space", isOwner, undefined, preReserved);
            }

            try {
                made = await createWorktree(
                    cwd,
                    preSelection.rootPath,
                    label,
                    {
                        prepareAdd: async (gate) => {
                            this.#requireWorktreeCreationAllowed();

                            const liveResolved = await resolveWorktreeProject(cwd, {
                                timeoutMs: 60_000,
                                signal,
                            });

                            signal?.throwIfAborted();

                            if (!liveResolved.ok) {
                                throw this.#placementError(
                                    liveResolved.code,
                                    isOwner,
                                    liveResolved.reason,
                                );
                            }

                            const canonicalSnapshotRoot = await folders.read(
                                cwd,
                                "realStrict",
                                gate.root,
                            );

                            if (
                                canonicalSnapshotRoot !== liveResolved.project.sourceTop ||
                                gate.gitDir !== liveResolved.project.commonDir ||
                                gate.head !== liveResolved.project.head
                            ) {
                                throw new HttpError(
                                    409,
                                    "The repository changed while preparing the worktree. Try again.",
                                );
                            }

                            const gatePreSelect = await this.#selectRootForProject(
                                liveResolved.project,
                                isOwner,
                            );
                            const gateEstimate = estimateTimedOut
                                ? undefined
                                : await this.#estimateBytesOrThrow(
                                      liveResolved.project,
                                      gatePreSelect.volume.allocUnit,
                                      isOwner,
                                      signal,
                                  );

                            if (gateEstimate === undefined) {
                                estimateTimedOut = true;
                            }

                            // Strictly synchronous atomic gate: recheck policy, live registry/ownership,
                            // destination volume identity, available space, ledger reservation, and root setup.
                            this.#requireWorktreeCreationAllowed();

                            const finalSelection = await this.#selectRootForProject(
                                liveResolved.project,
                                isOwner,
                            );

                            if (
                                finalSelection.volume.allocUnit !== gatePreSelect.volume.allocUnit
                            ) {
                                throw new HttpError(
                                    409,
                                    "The destination volume changed while preparing the worktree. Try again.",
                                );
                            }

                            const isBuiltInDefault =
                                finalSelection.mode === "data-dir" ||
                                finalSelection.rootPath === defaultRoot;
                            const targetFolder = isBuiltInDefault
                                ? join(app.dataDir, "worktrees")
                                : finalSelection.rootPath;

                            if (gate.prepared && dirname(gate.worktree.path) !== targetFolder) {
                                throw new HttpError(
                                    409,
                                    "The worktree destination changed while retrying creation. Try again.",
                                );
                            }

                            const probePath = finalSelection.exists
                                ? finalSelection.rootPath
                                : finalSelection.parentPath;
                            const liveVolume = await findVolumeInfo(probePath, app.worktreeFsOps);

                            if (
                                liveVolume === undefined ||
                                liveVolume.volumeKey !== finalSelection.volume.volumeKey ||
                                liveVolume.dev !== finalSelection.volume.dev
                            ) {
                                throw this.#placementError("unverified-volume", isOwner);
                            }

                            const estimatedBytes =
                                gateEstimate?.estimatedBytes ??
                                (preEstimate !== undefined &&
                                preResolved.project.sourceTop === liveResolved.project.sourceTop &&
                                preResolved.project.head === liveResolved.project.head &&
                                preSelection.volume.allocUnit === finalSelection.volume.allocUnit
                                    ? preEstimate.estimatedBytes
                                    : 0);
                            const reserved = app.worktreeSpaceLedger.tryReserve({
                                volumeKey: liveVolume.volumeKey,
                                availableBytes: liveVolume.availableBytes,
                                estimatedBytes,
                            });

                            if (!reserved.ok) {
                                throw this.#placementError(
                                    "insufficient-space",
                                    isOwner,
                                    undefined,
                                    reserved.reservedBytes,
                                );
                            }

                            try {
                                if (
                                    finalSelection.mode === "data-dir" ||
                                    finalSelection.rootPath === defaultRoot
                                ) {
                                    storage.root("worktrees");
                                } else {
                                    await storage.ensureExternalWorktreeRoot({
                                        rootPath: finalSelection.rootPath,
                                        kind: finalSelection.mode,
                                        expectedDev: liveVolume.dev,
                                        allowCreate: finalSelection.mode === "override" || isOwner,
                                    });
                                }
                            } catch (error) {
                                reserved.release();

                                throw this.#placementError(
                                    "untrusted-existing-root",
                                    isOwner,
                                    describe(error),
                                );
                            }

                            return { folder: targetFolder, release: reserved.release };
                        },
                        adding: (worktree) => {
                            pending = { file: this.#pending(worktree), tree: worktree };
                        },
                        undone: () => {
                            this.#settled(pending?.file);
                            pending = undefined;
                        },
                        created: async (worktree) => {
                            await storage.look(worktree.path);
                            storage.recordWorktree(worktree.path);
                        },
                        check: (worktree) => this.#checkWorktree(worktree),
                        unused: (worktree) => this.#checkUnused(worktree),
                    },
                    signal,
                );
            } catch (error) {
                // createWorktree undid its work, or tried: the record stays while anything of it is left.
                const left = pending;

                if (left !== undefined && !(await worktreeLeftovers(left.tree).catch(() => true))) {
                    this.#settled(left.file);
                }

                throw this.#leftover(error, isOwner);
            }
        } finally {
            const index = this.#placing.lastIndexOf(cwd);

            if (index !== -1) {
                this.#placing.splice(index, 1);
            }
        }

        let result: T;

        try {
            result = await create(made);
        } catch (error) {
            try {
                await discardWorktree(made.worktree, async () => {
                    await this.#checkUnused(made.worktree);
                    await this.#checkWorktree(made.worktree);
                });
            } catch (cleanup) {
                throw this.#leftover(halfUndone(made.worktree, error, cleanup), isOwner);
            }

            this.#settled(pending?.file);

            throw error;
        }

        // The session has it: its record goes, and a record that cannot go only costs a look at the next start.
        this.#settled(pending?.file);

        return result;
    }

    /** Where a worktree being made is recorded until its session has it, or it is undone. */
    get #pendingFolder(): string {
        return join(this.#app.dataDir, "worktree-pending");
    }

    /** Record a worktree about to be made, whole or not at all (written aside, then renamed). */
    #pending(worktree: Worktree): string {
        const resolved = this.#app.managedStorage.resolveWorktreePath(worktree.path);

        if (resolved === undefined) {
            throw new HttpError(409, "That worktree is outside the managed folder.");
        }

        const defaultRoot = join(this.#app.managedStorage.canonicalDataDir, "worktrees");
        const stem = resolved.external
            ? pendingWorktreeStem(join(resolved.rootPath, resolved.name), defaultRoot)
            : resolved.name;
        const file = join(this.#pendingFolder, `${stem}.json`);
        const aside = join(this.#pendingFolder, `.${stem}.tmp`);

        mkdirSync(this.#pendingFolder, { recursive: true, mode: 0o700 });

        if (existsSync(file)) {
            throw new HttpError(409, "A worktree with that name is already being created.");
        }

        writeFileSync(aside, JSON.stringify(worktree), { mode: 0o600, flag: "wx", flush: true });
        renameSync(aside, file);

        return file;
    }

    #settled(file: string | undefined): void {
        if (file === undefined) {
            return;
        }

        try {
            rmSync(file, { force: true });
        } catch (error) {
            this.#app.log(`worktree record ${file} stays for the next start: ${describe(error)}`);
        }
    }

    /** The error of a failed start, as its person may read it. What it left in place is in the log too. */
    #leftover(error: unknown, isOwner: boolean): unknown {
        if (!(error instanceof LeftoverError)) {
            return error;
        }

        this.#app.log(`worktree start: ${error.message}`);

        return isOwner ? error : error.forOthers();
    }

    /** Refuse to clean up a new worktree that a session already has, works in, or goes to. */
    async #checkUnused(worktree: Worktree): Promise<void> {
        await this.#app.lookAtFolders(worktree.path, worktree.source);
        const owner = await this.#ownerOf(worktree);

        if (owner !== undefined) {
            throw new HttpError(409, `They stay, as ${owner}.`);
        }

        if ([...this.#placing, ...this.#moving].some((cwd) => inWorktree(worktree, cwd))) {
            throw new HttpError(409, "They stay, as a session goes there now.");
        }
    }

    /** Why a recorded worktree is someone's: a session has it, a removal holds it, or a session works in it. */
    async #ownerOf(worktree: Worktree): Promise<string | undefined> {
        const app = this.#app;

        await app.lookAtFolders(worktree.path, worktree.source);
        const canonicalTarget = leadsTo(worktree.path);
        const same = (other: Worktree | undefined) =>
            other !== undefined &&
            (leadsTo(other.path) === canonicalTarget ||
                inWorktree(other, worktree.path) ||
                inWorktree(worktree, other.path));

        for (const session of app.sessions()) {
            const id = session.id as unknown as ConversationId;

            if (same(app.sessionMeta(id)?.worktree)) {
                return `session ${String(id)} has it`;
            }

            for (const each of app.conversationsOf(id)) {
                const cwd = app.cwdOf(each);

                if (app.workspaceScheme(cwd) === undefined && inWorktree(worktree, cwd)) {
                    return `session ${String(each)} works in it`;
                }
            }
        }

        const removed = (await app.harness.snapshot(DeletedDoc, context))?.items ?? {};

        for (const [id, record] of Object.entries(removed)) {
            if (same(record.worktree)) {
                return `the removal of session ${id} holds it`;
            }
        }

        return undefined;
    }

    /**
     * At start, before any work: a worktree that a stop left half made, which no session got, goes with its branch, as a
     * failed start's does. Only one with nothing that can be work goes: its branch is `pocket/<its name>` and still at
     * the commit it was made from, its folder is clean, no session has it or works in it, and no removal holds it.
     * Anything else stays as it is, and only its record goes. Each is checked as Remove worktree checks it.
     */
    async recoverWorktrees(): Promise<void> {
        const app = this.#app;
        let files: string[];

        try {
            files = readdirSync(this.#pendingFolder).filter(
                (name) => name.endsWith(".json") && !name.startsWith("."),
            );
        } catch {
            return;
        }

        const defaultRoot = join(app.managedStorage.canonicalDataDir, "worktrees");

        for (const name of files) {
            const file = join(this.#pendingFolder, name);

            try {
                const tree = JSON.parse(readFileSync(file, "utf8")) as Partial<Worktree>;

                if (
                    typeof tree.path !== "string" ||
                    typeof tree.branch !== "string" ||
                    typeof tree.source !== "string" ||
                    typeof tree.base !== "string" ||
                    !/^[0-9a-f]{40,64}$/i.test(tree.base) ||
                    tree.branch !== `pocket/${basename(tree.path)}`
                ) {
                    throw new Error("The record is not one Pocket wrote.");
                }

                const resolved = app.managedStorage.resolveWorktreePath(tree.path);
                const expectedFile =
                    resolved === undefined
                        ? undefined
                        : resolved.external
                          ? `${pendingWorktreeStem(join(resolved.rootPath, resolved.name), defaultRoot)}.json`
                          : `${resolved.name}.json`;

                if (expectedFile === undefined || expectedFile !== name) {
                    throw new Error("The record is not one Pocket wrote.");
                }

                const worktree = tree as Worktree;

                await app.lookAtFolders(worktree.path, worktree.source);
                await this.#checkWorktree(worktree);
                const owner = await this.#ownerOf(worktree);
                const stays =
                    owner ?? (await discardHalfMade(worktree, () => this.#checkWorktree(worktree)));

                if (stays === undefined) {
                    app.log(`removed worktree ${worktree.path}, left half made by a stop`);
                } else if (owner === undefined) {
                    app.log(`worktree ${worktree.path} was left half made, and stays: ${stays}`);
                }

                rmSync(file, { force: true });
            } catch (error) {
                app.log(`worktree record ${name} could not be recovered: ${describe(error)}`);
            }
        }
    }

    isWorktreeInFlight(
        worktree: Worktree,
        options: { ignoreSelfRemoving?: string } = {},
    ): "removing" | "moving" | "placing" | undefined {
        const inside = (cwd: string) => inWorktree(worktree, cwd);
        let ignoredSelf = false;

        for (const tree of this.#removing) {
            if (
                !ignoredSelf &&
                options.ignoreSelfRemoving !== undefined &&
                tree.path === options.ignoreSelfRemoving
            ) {
                ignoredSelf = true;
                continue;
            }

            if (
                tree.path === worktree.path ||
                inWorktree(tree, worktree.path) ||
                inWorktree(tree, worktree.source) ||
                inside(tree.source)
            ) {
                return "removing";
            }
        }

        if (this.#moving.some(inside)) {
            return "moving";
        }

        if (this.#placing.some(inside)) {
            return "placing";
        }

        return undefined;
    }

    /** Remove a session's worktree folder; its branch stays. One with uncommitted changes stays too, unless `force`. */
    async removeWorktree(
        id: ConversationId,
        user: User,
        force: unknown,
        options?: {
            /** Async revalidation run inside `removeWorktree`'s per-repo lock right before the final sync check and git removal. */
            beforeRemove?: () => Promise<void>;
            /** Sync revalidation run before and inside `removeWorktree`'s per-repo lock right before `git worktree remove`. */
            check?: () => void | Promise<void>;
            activityNote?: (worktree: Worktree, cwd: string) => string;
            /** Auto-cleanup already checks live background tasks under its own caps and budget. */
            skipBackgroundCheck?: boolean;
        },
    ): Promise<void> {
        const app = this.#app;

        app.requireSee(user, id);
        await app.requireDriver(id, user);
        await app.lookAtFolders();
        const meta = app.sessionMeta(id);
        const worktree = meta?.worktree;

        if (
            meta?.worktreeReleased?.state === "releasing" ||
            (worktree !== undefined && meta?.worktreeReleased !== undefined)
        ) {
            throw new HttpError(
                409,
                "This worktree is awaiting automatic release recovery. Restart the server or wait for recovery before removing it.",
            );
        }

        if (app.workspaceScheme(app.cwdOf(id)) !== undefined) {
            throw new HttpError(400, "Remote workspaces do not support worktrees.");
        }

        if (worktree === undefined) {
            throw new HttpError(404, "This session has no worktree");
        }

        const inside = (cwd: string) => inWorktree(worktree, cwd);

        // Anything at work there would lose its folder: this session's runs, its subagents', or another session's.
        if (app.busyConversations().some((busy) => inside(app.cwdOf(busy)))) {
            throw new HttpError(409, "Pi is working in the worktree: stop it first.");
        }

        // A fork made without a worktree of its own works in this one.
        const sharing = app
            .sessions()
            .find(
                (session) =>
                    session.id !== Number(id) &&
                    inside(app.cwdOf(session.id as unknown as ConversationId)),
            );

        if (sharing !== undefined) {
            throw new HttpError(
                409,
                `“${sharing.title ?? "New session"}” works in this worktree too. Move it to another folder first.`,
            );
        }

        // A session made there now (a fork, a linked session) is not listed yet: its folder would go.
        if (this.#placing.some(inside)) {
            throw new HttpError(409, "A session is being made in this worktree. Try again.");
        }

        // A session that moves there now is not listed there yet either.
        if (this.#moving.some(inside)) {
            throw new HttpError(409, "A session is moving into this worktree. Try again.");
        }

        const assertNoLiveBackground = async (): Promise<void> => {
            const state = await liveBackgroundTaskState(app, id);

            if (state === "live") {
                throw new HttpError(
                    409,
                    "Background tasks are still running in this session: stop them first.",
                );
            }

            if (state !== "none") {
                throw new HttpError(
                    409,
                    "Background tasks for this session could not be verified.",
                );
            }
        };

        const cwd = await this.whileRemoving(worktree, async () => {
            if (app.sessionMeta(id)?.worktreeReleased !== undefined) {
                throw new HttpError(
                    409,
                    "This worktree is awaiting automatic release recovery. Restart the server or wait for recovery before removing it.",
                );
            }

            app.sessionCleanup.autoWorktreeCleanup.cancelCompletionRelease(id);

            if (options?.skipBackgroundCheck !== true) {
                await assertNoLiveBackground();
            }

            const back = await sourceFolders(worktree);
            const moves = await Promise.all(
                app
                    .conversationsOf(id)
                    .map((each) => ({ id: each, from: app.cwdOf(each) }))
                    .filter(({ from }) => inside(from))
                    .map(async (each) => ({ ...each, cwd: await back(each.from) })),
            );

            const beforeRemove =
                options?.skipBackgroundCheck === true
                    ? options.beforeRemove
                    : async () => {
                          await options?.beforeRemove?.();
                          await assertNoLiveBackground();
                      };

            await removeWorktree(
                worktree,
                force === true,
                async () => {
                    await this.#app.managedStorage.look(worktree.path);
                    await options?.check?.();
                    this.#requireManaged(worktree);
                },
                beforeRemove,
            );

            return this.#forget(id, moves);
        });

        await app.collab.activity(
            id,
            user,
            options?.activityNote?.(worktree, cwd) ??
                `removed the worktree; the branch ${worktree.branch} stays, and Pi works in ${homePath(cwd)} again`,
        );
    }

    /**
     * Run `remove` as the one removal of `worktree` (Remove worktree, or a removed session's `#finish`): no session is
     * made in it meanwhile, and no other removal of it, of the worktree it was made from, or of one made from it runs at
     * the same time. A worktree made from another goes back to it: the two removals at once would leave a session in a
     * folder that is gone.
     */
    async whileRemoving<T>(
        worktree: Worktree,
        remove: () => Promise<T>,
        options: { again?: boolean } = {},
    ): Promise<T> {
        await this.#app.lookAtFolders(worktree.path, worktree.source);

        const inside = (cwd: string) => inWorktree(worktree, cwd);

        // `again`: a removed session's worktree goes even while Remove worktree takes it; git's gate puts them in turn.
        if (options.again !== true && this.#removing.some((tree) => tree.path === worktree.path)) {
            throw new HttpError(409, "This worktree is being removed already.");
        }

        const chained = () =>
            this.#removing.some((tree) => inWorktree(tree, worktree.source) || inside(tree.source));

        if (chained() && options.again !== true) {
            throw new HttpError(
                409,
                "A worktree made from this one, or the one it was made from, is being removed. Try again.",
            );
        }

        const stopped = () => {
            if (this.#stopping) {
                throw new HttpError(503, "The server is stopping. Try again once it is back.");
            }
        };

        stopped();

        // A removed session's worktree has no one to try again: it waits for that removal to end.
        while (chained()) {
            await new Promise<void>((resolve) => this.#removalEnded.push(resolve));
        }

        stopped();

        this.#removing.push(worktree);
        const work = (async () => {
            try {
                // No move there starts from now on (`whileMoving`); one that started lands first, and `remove` sees it.
                while (this.#moving.some(inside)) {
                    await new Promise<void>((resolve) => this.#moveEnded.push(resolve));
                }

                return await remove();
            } finally {
                this.#removing.splice(this.#removing.lastIndexOf(worktree), 1);

                for (const wake of this.#removalEnded.splice(0)) {
                    wake();
                }
            }
        })();

        this.#inFlight.add(work);

        try {
            return await work;
        } finally {
            this.#inFlight.delete(work);
        }
    }

    /**
     * For a stop: no removal starts from now on, and this ends when the ones in git or their commit end. A git child
     * outlives its server, and the next start would look for a removed folder before it went.
     */
    /** A stop began (`removalsSettled`): nothing that it cuts off is done. */
    get stopping(): boolean {
        return this.#stopping;
    }

    async removalsSettled(): Promise<void> {
        this.#stopping = true;
        await Promise.allSettled([...this.#inFlight]);
    }

    /**
     * Run `move`, which moves a session to `cwd` and commits it, as no removal of a worktree that holds `cwd` runs: one
     * that runs refuses the move, and one that starts meanwhile is refused or waits for it (`whileRemoving`).
     */
    async whileMoving<T>(cwd: string, move: () => Promise<T>): Promise<T> {
        await lookAtPaths([cwd]);

        if (this.#removing.some((tree) => inWorktree(tree, cwd))) {
            throw new HttpError(
                409,
                "This worktree is being removed. Move the session to another folder.",
            );
        }

        this.#moving.push(cwd);

        try {
            return await move();
        } finally {
            this.#moving.splice(this.#moving.indexOf(cwd), 1);

            for (const wake of this.#moveEnded.splice(0)) {
                wake();
            }
        }
    }

    /**
     * After the worktree's folder went: the session and its subagents go back to the folders the worktree came from, and
     * the session no longer has it. One moved elsewhere since the removal began (`from`) stays there. Returns the
     * session's folder.
     */
    async #forget(
        id: ConversationId,
        moves: { id: ConversationId; from: string; cwd: string }[],
    ): Promise<string> {
        const app = this.#app;

        return app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);
            const meta = sessions.items[String(id)];

            if (meta?.worktreeReleased !== undefined) {
                throw new HttpError(409, "This worktree is awaiting automatic release recovery.");
            }

            const currentCwd = async (each: ConversationId): Promise<string> =>
                (await tx.doc(AgentDoc, each)).cwd ??
                sessions.items[String(each)]?.cwd ??
                app.defaultCwd;

            for (const move of moves) {
                if ((await currentCwd(move.id)) === move.from) {
                    await configure(tx, move.id, { cwd: move.cwd });
                }
            }

            const cwd = await currentCwd(id);

            if (meta !== undefined) {
                delete meta.worktree;
                delete meta.worktreeReleaseHandoff;
                meta.cwd = cwd;
            }

            return cwd;
        }, context);
    }

    /**
     * Remove a released linked worker's verified worktree without switching `cwd` back to `worktree.source`.
     * Records durable two-phase intent + folder identity proof BEFORE moving the worktree to a private unused sibling
     * on the same verified volume (`git worktree move`), saves what no branch has, and removes it with all that is left
     * in it. On any change, cancellation, or uncertainty before the removal, restores the exact directory and Git
     * registration back to its original path (never overwriting a reoccupied path).
     */
    async releaseCompletedWorktree(
        id: ConversationId,
        worktree: Worktree,
        options: {
            handoffToken: string;
            /** The last checks at the original place; gives the folder. */
            beforeRemove: () => Promise<string>;
            /** Saves what the isolated folder holds and no branch has. */
            saveIsolated: (
                isolatedPath: string,
                proof: ManagedFolderProof,
            ) => Promise<SavedWork & { repository: Repository }>;
            /** Throws when a file changed since the save read it. */
            unchanged: (isolatedPath: string) => Promise<void>;
            check: (isolated?: { path: string; proof: ManagedFolderProof }) => Promise<void>;
        },
    ): Promise<void> {
        const app = this.#app;

        return this.whileRemoving(worktree, async () => {
            let markedReleasing = false;
            let restored = false;
            let recordedOriginal: string | undefined;
            let recordedIsolated: string | undefined;
            let recordedProof: ManagedFolderProof | undefined;
            const releasedAt = app.now();

            const finalizeReleased = () => this.#commitWorktreeReleased(id, worktree, releasedAt);

            const clearReleasing = async (): Promise<void> => {
                await app.harness.commit(async (tx) => {
                    const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                    if (
                        meta?.worktreeReleased?.state === "releasing" &&
                        meta.worktreeReleased.handoffToken === options.handoffToken
                    ) {
                        // The next try keeps what this one saved.
                        if (meta.worktreeReleaseHandoff?.token === options.handoffToken) {
                            Object.assign(
                                meta.worktreeReleaseHandoff,
                                savedFields(meta.worktreeReleased),
                            );
                        }

                        delete meta.worktreeReleased;
                    }
                }, context);
            };

            try {
                await isolateAndRemoveWorktree(worktree, {
                    prepare: async () => {
                        const folder = await options.beforeRemove();

                        await options.check();
                        await app.managedStorage.look(worktree.path);
                        const proof = app.managedStorage.captureWorktree(worktree.path);

                        if (proof.state !== "verified") {
                            throw new HttpError(
                                409,
                                "Worktree folder identity could not be verified safely.",
                            );
                        }

                        if (app.managedStorage.verifyWorktreeAt(folder, proof) !== folder) {
                            throw new HttpError(
                                409,
                                "Worktree folder identity changed before isolation.",
                            );
                        }

                        const resolved = app.managedStorage.resolveWorktreePath(worktree.path);

                        if (resolved === undefined) {
                            throw new HttpError(
                                409,
                                "That worktree is outside the managed folder.",
                            );
                        }

                        let isolatedPath: string | undefined;

                        for (let attempt = 0; attempt < 4; attempt++) {
                            const candidate = join(
                                resolved.rootPath,
                                `.releasing-${resolved.name}-${randomBytes(6).toString("hex")}`,
                            );

                            if ((await folders.read(candidate, "lstat", candidate)) === undefined) {
                                isolatedPath = candidate;
                                break;
                            }
                        }

                        if (isolatedPath === undefined) {
                            throw new HttpError(
                                409,
                                "Could not allocate an unused isolation path for worktree release.",
                            );
                        }

                        // Persist intent + identity proof before moving so crashes recover fail-closed.
                        await app.harness.commit(async (tx) => {
                            const sessions = await tx.doc(SessionsDoc);
                            const meta = sessions.items[String(id)];

                            if (
                                meta === undefined ||
                                (needsArchive(meta.worktreeReleaseHandoff?.trigger) &&
                                    meta.archived !== true) ||
                                meta.linkedFrom === undefined ||
                                meta.worktreeReleased !== undefined ||
                                meta.worktree === undefined ||
                                meta.worktree.path !== worktree.path ||
                                meta.worktree.branch !== worktree.branch ||
                                meta.worktree.source !== worktree.source ||
                                meta.worktreeReleaseHandoff?.token !== options.handoffToken
                            ) {
                                throw new HttpError(409, "Worktree state changed before release.");
                            }

                            if (await app.shell.hasLiveTaskInTx(tx, id)) {
                                throw new HttpError(
                                    409,
                                    "Session has active Pocket shell commands.",
                                );
                            }

                            const { trigger, lastEntryId } = meta.worktreeReleaseHandoff;

                            meta.worktreeReleased = {
                                branch: worktree.branch,
                                source: worktree.source,
                                at: releasedAt,
                                state: "releasing",
                                ...(trigger === undefined ? {} : { trigger }),
                                ...(lastEntryId === undefined ? {} : { lastEntryId }),
                                ...savedFields(meta.worktreeReleaseHandoff),
                                isolatedPath,
                                proof,
                                handoffToken: options.handoffToken,
                            };
                        }, context);

                        markedReleasing = true;
                        recordedOriginal = folder;
                        recordedIsolated = isolatedPath;
                        recordedProof = proof;

                        return { originalPath: folder, isolatedPath };
                    },
                    checkBeforeMove: async (originalPath, isolatedPath) => {
                        await this.#checkWorktree(worktree);

                        if (
                            app.managedStorage.verifyWorktreeAt(originalPath, recordedProof) !==
                            originalPath
                        ) {
                            throw new HttpError(
                                409,
                                "Worktree folder identity changed before isolation.",
                            );
                        }

                        if (
                            (await folders.read(isolatedPath, "lstat", isolatedPath)) !== undefined
                        ) {
                            throw new HttpError(409, "Isolation path became occupied before move.");
                        }

                        await options.check();
                    },
                    verifyIsolated: async (isolatedPath) => {
                        await this.#saveAndBegin(id, options.handoffToken, true, {
                            save: () => options.saveIsolated(isolatedPath, recordedProof!),
                            check: () =>
                                options.check({ path: isolatedPath, proof: recordedProof! }),
                            unchanged: () => options.unchanged(isolatedPath),
                        });
                    },
                    checkBeforeRemove: async (isolatedPath) => {
                        await this.#checkWorktree(worktree);
                        await options.check({ path: isolatedPath, proof: recordedProof! });
                    },
                    canRestore: async (originalPath, isolatedPath) => {
                        await app.managedStorage.look(isolatedPath);

                        try {
                            return (
                                app.managedStorage.verifyWorktreeAt(isolatedPath, recordedProof) ===
                                    isolatedPath &&
                                (await folders.read(originalPath, "lstat", originalPath)) ===
                                    undefined
                            );
                        } catch {
                            return false;
                        }
                    },
                    onRestored: async (originalPath) => {
                        await app.managedStorage.look(originalPath);

                        try {
                            if (
                                app.managedStorage.verifyWorktreeAt(originalPath, recordedProof) ===
                                originalPath
                            ) {
                                restored = true;
                            }
                        } catch {
                            restored = false;
                        }
                    },
                });
            } catch (error) {
                if (
                    markedReleasing &&
                    recordedOriginal !== undefined &&
                    recordedIsolated !== undefined &&
                    recordedProof !== undefined
                ) {
                    const probeState = (target: string): "present" | "absent" | "error" => {
                        try {
                            return app.managedStorage.verifyWorktreeAt(target, recordedProof) ===
                                target
                                ? "present"
                                : "absent";
                        } catch {
                            return "error";
                        }
                    };

                    await app.managedStorage.look(recordedOriginal, recordedIsolated);
                    const origState = probeState(recordedOriginal);
                    const isoState = probeState(recordedIsolated);

                    if ((restored || origState === "present") && isoState === "absent") {
                        await clearReleasing().catch(() => {});
                    } else if (origState === "absent" && isoState === "absent") {
                        await finalizeReleased();

                        return;
                    } else {
                        app.log(
                            `session ${String(id)}: kept completion release in releasing state after rollback (orig=${origState}, iso=${isoState})`,
                        );
                    }
                }

                throw error;
            }

            // Confirm BOTH original and isolated paths are genuinely absent on the STILL-VERIFIED managed root
            // before recording `state: "released"` (never treat an offline drive as successful release).
            await app.managedStorage.look(
                ...[recordedOriginal, recordedIsolated].filter((path) => path !== undefined),
            );

            if (
                recordedOriginal === undefined ||
                recordedIsolated === undefined ||
                recordedProof === undefined ||
                app.managedStorage.verifyWorktreeAt(recordedOriginal, recordedProof) !==
                    undefined ||
                app.managedStorage.verifyWorktreeAt(recordedIsolated, recordedProof) !== undefined
            ) {
                throw new HttpError(
                    500,
                    "Could not confirm worktree removal on a verified managed root.",
                );
            }

            // Keep `cwd` off `worktree.source` so resumed execution fails closed.
            await finalizeReleased();
        });
    }

    /**
     * New work for a worker whose worktree went by itself (`report`): make the folder again before the work starts. A
     * release that runs now ends first. For any other session this does nothing.
     */
    regainWorktree(id: ConversationId): Promise<void> {
        const root = this.#app.rootOf(id);

        if (this.#app.sessionMeta(root)?.worktreeReleased?.trigger !== "report") {
            return Promise.resolve();
        }

        let work = this.#regaining.get(root);

        if (work === undefined) {
            work = this.#regain(root).finally(() => this.#regaining.delete(root));
            this.#regaining.set(root, work);
        }

        return work;
    }

    async #regain(id: ConversationId): Promise<void> {
        const app = this.#app;

        await app.sessionCleanup.autoWorktreeCleanup.endRelease(id);
        const released = app.sessionMeta(id)?.worktreeReleased;

        if (released?.state !== "released" || released.path === undefined) {
            return;
        }

        const { path, branch, source, base, gitDir, repoId, tip } = released;

        await app.managedStorage.look(path);

        if (
            app.managedStorage.worktreeRootState(path)?.state !== "verified" ||
            !(await app.workerSpace.answers([source, gitDir]))
        ) {
            throw new HttpError(409, `The folder of this worker cannot be made again at ${path}.`);
        }

        let beside: string[] | undefined;
        let notCopied: string | undefined;

        try {
            // Work that was saved but is not on the branch yet, or could not go there.
            if (released.branchWork !== "gone") {
                // An earlier try did that before it made the folder.
                if (!(await isRestored({ ...released, path }))) {
                    await app.sessionCleanup.autoWorktreeCleanup.settleBranch(id, true);
                }

                beside = app.sessionMeta(id)?.worktreeReleased?.saved;
            }

            notCopied = await restoreReleasedWorktree({
                path,
                branch,
                source,
                ...(gitDir === undefined ? {} : { gitDir }),
                ...(repoId === undefined ? {} : { repoId }),
                ...(tip === undefined ? {} : { tip }),
            });
        } catch (error) {
            throw new HttpError(
                409,
                `The folder of this worker could not be made again from its branch ${branch}: ${describe(error)}`,
            );
        }

        await app.managedStorage.look(path);
        app.managedStorage.recordWorktree(path, true);
        await app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)];

            if (meta?.worktreeReleased?.state === "released") {
                delete meta.worktreeReleased;
                delete meta.worktreeSaved;

                if (beside !== undefined) {
                    meta.worktreeSaved = beside;
                }

                meta.worktree = {
                    path,
                    branch,
                    source,
                    ...(base === undefined ? {} : { base }),
                    ...(gitDir === undefined ? {} : { gitDir }),
                    ...(repoId === undefined ? {} : { repoId }),
                };
            }
        }, context);
        await noteTo(
            app,
            id,
            `made your worktree again from its branch ${branch}. ${
                beside === undefined
                    ? "Uncommitted work from before is a commit on it now."
                    : `Not all of the work from before is on it: look at ${beside.join(", ")} too.`
            } Ignored files (such as node_modules), .env files, and your scratch folder were deleted.${
                notCopied === undefined
                    ? ""
                    : ` The files of .worktreeinclude could not be copied: ${notCopied}`
            }`,
            `pocket-regained-${String(id)}-${String(released.at)}`,
        );
    }

    /**
     * Save the isolated folder, look once more whether a file changed since, then record that the removal begins.
     * Each commit is only for a release that still holds (`fresh`): one that was cancelled goes no further.
     */
    async #saveAndBegin(
        id: ConversationId,
        token: string,
        fresh: boolean,
        steps: {
            save: () => Promise<SavedWork & { repository: Repository }>;
            check: () => Promise<void>;
            unchanged: () => Promise<void>;
        },
    ): Promise<void> {
        const { config, harness } = this.#app;
        const record = (write: (released: WorktreeReleaseRecord) => void) =>
            harness.commit(async (tx) => {
                const meta = (await tx.doc(SessionsDoc)).items[String(id)];
                const released = meta?.worktreeReleased;
                const handoff = meta?.worktreeReleaseHandoff;

                if (
                    released?.state !== "releasing" ||
                    released.handoffToken !== token ||
                    (fresh &&
                        (handoff?.token !== token ||
                            handoff.policyGen !== config.worktreeCleanupOnCompleteGeneration ||
                            !config.worktreeCleanupOnComplete ||
                            (needsArchive(handoff.trigger) && meta?.archived !== true)))
                ) {
                    throw new HttpError(409, "Worktree state changed before release.");
                }

                write(released);
            }, context);
        const work = await steps.save();

        await record((released) => {
            Object.assign(released, work.repository);

            if (work.refs.length > 0) {
                released.saved = [...new Set([...(released.saved ?? []), ...work.refs])];
            }

            if (work.envLeft !== undefined) {
                released.envLeft = work.envLeft;
            }
        });
        await steps.unchanged();
        await steps.check();
        // Last: from here on a restart goes on with the removal, and does not put the folder back.
        await record((released) => {
            released.removing = true;
        });
    }

    /** Go on with a removal that began and did not finish. Gives what was saved. */
    async continueWorktreeRelease(
        id: ConversationId,
        worktree: Worktree,
        record: WorktreeReleaseRecord,
        options: {
            saveIsolated: (
                isolatedPath: string,
                proof: ManagedFolderProof,
            ) => Promise<SavedWork & { repository: Repository }>;
            unchanged: (isolatedPath: string) => Promise<void>;
            check: (isolated: { path: string; proof: ManagedFolderProof }) => Promise<void>;
        },
    ): Promise<void> {
        const { managedStorage } = this.#app;
        const { isolatedPath, proof, handoffToken } = record;

        if (isolatedPath === undefined || proof === undefined || handoffToken === undefined) {
            throw new HttpError(409, "The record of the removal is not complete.");
        }

        return this.whileRemoving(worktree, async () => {
            await managedStorage.look(isolatedPath);

            if (managedStorage.verifyWorktreeAt(isolatedPath, proof) !== undefined) {
                await continueIsolatedRemoval(worktree, isolatedPath, {
                    verifyIsolated: () =>
                        this.#saveAndBegin(id, handoffToken, false, {
                            save: () => options.saveIsolated(isolatedPath, proof),
                            check: () => options.check({ path: isolatedPath, proof }),
                            unchanged: () => options.unchanged(isolatedPath),
                        }),
                    checkBeforeRemove: () => options.check({ path: isolatedPath, proof }),
                });
            }

            await managedStorage.look(isolatedPath);

            if (managedStorage.verifyWorktreeAt(isolatedPath, proof) !== undefined) {
                throw new HttpError(500, "Its folder could not be deleted.");
            }

            await this.#commitWorktreeReleased(id, worktree, record.at);
        });
    }

    async #recoverCompletedWorktreeRelease(
        id: ConversationId,
        worktree: Worktree,
        record: WorktreeReleaseRecord,
    ): Promise<void> {
        const app = this.#app;

        await app.managedStorage.look(
            worktree.path,
            ...(record.isolatedPath === undefined ? [] : [record.isolatedPath]),
        );
        const rootState = app.managedStorage.worktreeRootState(worktree.path);

        if (rootState?.state !== "verified") {
            app.log(
                `session ${String(id)}: skipping completed worker worktree release recovery while root is ${rootState?.state ?? "unknown"} (${rootState?.reason ?? "unverified"})`,
            );

            return;
        }

        const finalizeReleased = async (): Promise<void> => {
            await this.#commitWorktreeReleased(id, worktree, app.now());
            app.log(
                `session ${String(id)}: finalized completed worker worktree release for ${worktree.path} without falling back to source`,
            );
        };

        const clearReleasing = async (): Promise<void> => {
            await app.harness.commit(async (tx) => {
                const current = (await tx.doc(SessionsDoc)).items[String(id)];

                // The release itself stays: it is tried again, with each check and a new save.
                if (current?.worktreeReleased?.state === "releasing") {
                    if (current.worktreeReleaseHandoff !== undefined) {
                        Object.assign(
                            current.worktreeReleaseHandoff,
                            savedFields(current.worktreeReleased),
                        );
                    }

                    delete current.worktreeReleased;
                }
            }, context);
        };

        if (record.state === "released") {
            const existing = app.managedStorage.worktreeFolder(worktree.path);

            if (existing === undefined) {
                await finalizeReleased();
            }

            return;
        }

        const resolved = app.managedStorage.resolveWorktreePath(worktree.path);

        if (resolved === undefined) {
            return;
        }

        const canonicalOriginal = join(resolved.rootPath, resolved.name);

        if (record.proof !== undefined) {
            if (record.isolatedPath !== undefined) {
                const isolatedVerified = app.managedStorage.verifyWorktreeAt(
                    record.isolatedPath,
                    record.proof,
                );

                // `WorktreeAutoCleanup` goes on with it, once it can see who uses it.
                if (isolatedVerified !== undefined && record.removing === true) {
                    return;
                }

                if (isolatedVerified !== undefined) {
                    if (
                        (await folders.read(canonicalOriginal, "lstat", canonicalOriginal)) !==
                            undefined ||
                        (await folders.read(worktree.path, "lstat", worktree.path)) !== undefined
                    ) {
                        app.log(
                            `session ${String(id)}: cannot restore isolated worktree ${isolatedVerified} because original path ${canonicalOriginal} is occupied; keeping both safely`,
                        );

                        return;
                    }

                    await restoreIsolatedWorktree(
                        worktree,
                        isolatedVerified,
                        canonicalOriginal,
                        async () => {
                            await app.managedStorage.look(isolatedVerified);

                            if (
                                app.managedStorage.verifyWorktreeAt(
                                    isolatedVerified,
                                    record.proof,
                                ) !== isolatedVerified
                            ) {
                                throw new HttpError(
                                    409,
                                    "Isolated worktree identity changed during recovery.",
                                );
                            }

                            if (
                                (
                                    await folders.read(canonicalOriginal, "present", [
                                        canonicalOriginal,
                                        worktree.path,
                                    ])
                                ).includes(true)
                            ) {
                                throw new HttpError(
                                    409,
                                    "Original worktree path became occupied during recovery.",
                                );
                            }
                        },
                    );

                    await app.managedStorage.look(canonicalOriginal);

                    if (
                        app.managedStorage.verifyWorktreeAt(canonicalOriginal, record.proof) !==
                        canonicalOriginal
                    ) {
                        throw new HttpError(
                            500,
                            "Restored worktree folder identity could not be verified.",
                        );
                    }

                    app.managedStorage.recordWorktree(canonicalOriginal);
                    await clearReleasing();
                    app.log(
                        `session ${String(id)}: restored interrupted completion-release worktree back to ${canonicalOriginal}`,
                    );

                    return;
                }
            }

            const originalVerified = app.managedStorage.verifyWorktreeAt(
                canonicalOriginal,
                record.proof,
            );

            if (originalVerified !== undefined) {
                await clearReleasing();
                app.log(
                    `session ${String(id)}: cleared interrupted completion-release intent; original worktree ${canonicalOriginal} stays intact`,
                );

                return;
            }

            await finalizeReleased();

            return;
        }

        // Legacy `state: "releasing"` without proof/isolatedPath: still requires a verified root & child pin.
        const existing = app.managedStorage.worktreeFolder(worktree.path);

        if (existing === undefined) {
            await finalizeReleased();
        } else {
            await clearReleasing();
        }
    }

    /**
     * At start: a Remove worktree that a stop cut off after git removed the folder goes on, so no session keeps a
     * worktree that is gone or works in its folder. A completed linked-worker release cut off mid-flight never falls
     * back to `worktree.source` and never treats absence on an offline or untrusted root as removed.
     */
    async finishWorktreeRemovals(): Promise<void> {
        const app = this.#app;

        for (const session of app.sessions()) {
            const id = session.id as unknown as ConversationId;
            const meta = app.sessionMeta(id);
            const worktree = meta?.worktree;

            if (worktree === undefined) {
                continue;
            }

            if (meta?.worktreeReleased !== undefined) {
                try {
                    await this.#recoverCompletedWorktreeRelease(
                        id,
                        worktree,
                        meta.worktreeReleased,
                    );
                } catch (error) {
                    app.log(
                        `session ${String(id)}: completed worker worktree release recovery failed: ${describe(error)}`,
                    );
                }

                continue;
            }

            try {
                if (await folders.read(worktree.path, "exists", worktree.path)) {
                    continue;
                }

                await app.lookAtFolders();
                await this.#checkWorktree(worktree);
                const inside = (cwd: string) => inWorktree(worktree, cwd);
                const back = await sourceFolders(worktree);
                // A folder that is gone counts as in it, too: one spelled through another link never stays behind.
                const moves: { id: ConversationId; from: string; cwd: string }[] = [];

                for (const each of app.conversationsOf(id)) {
                    const from = app.cwdOf(each);

                    if (
                        inside(from) ||
                        (app.workspaceScheme(from) === undefined &&
                            !(await folders.read(from, "exists", from)))
                    ) {
                        moves.push({ id: each, from, cwd: await back(from) });
                    }
                }

                await this.#forget(id, moves);
                app.log(
                    `session ${String(id)}: its worktree ${worktree.path} was gone, so it works in ${app.cwdOf(id)} again`,
                );
            } catch (error) {
                app.log(
                    `session ${String(id)}: its worktree removal could not go on: ${describe(error)}`,
                );
            }
        }
    }

    /**
     * The model a new session starts with. First `prefer` (with its thinking level) when it is signed in here, or
     * else the owner's default, even when it is not signed in now: the session then shows that, and
     * its first message fails in sight, where another model would spend on what nobody chose for it. Without an owner's
     * default, ordinary sessions consult trusted project defaults in their final cwd, then the last picked model (at
     * its level in Pi's `modelThinkingLevels`, when it has one), then Pi's global default. A no-cwd caller (imports and
     * PiP itself) keeps the legacy default selection. With no owner's default and none of those, the only model
     * signed in is used. Never the first of several: the session then starts without a model, and someone picks one.
     */
    defaultModel(
        prefer?: {
            model: { provider: string; modelId: string } | null;
            thinkingLevel: string;
        },
        cwd?: string,
        /** What `projectModel` read for `cwd`. */
        project?: Awaited<ReturnType<typeof projectModelDefault>>,
    ): {
        model?: ModelRef;
        thinkingLevel?: ModelThinkingLevel;
    } {
        const { models, config, settings } = this.#app;
        const available = models.getAvailableSnapshot();
        const pick = (provider: string | undefined, id: string | undefined) =>
            provider === undefined || id === undefined
                ? undefined
                : available.find((model) => model.provider === provider && model.id === id);
        const last = config.lastModel;
        const preferred = pick(prefer?.model?.provider, prefer?.model?.modelId);
        const chosen = config.defaultModel;
        const owners =
            chosen === undefined ? undefined : models.getModel(chosen.provider, chosen.modelId);
        const defaults =
            chosen === undefined && cwd !== undefined ? globalModelSettings(cwd) : settings;
        const lastPicked =
            chosen === undefined && project === undefined
                ? pick(last?.provider, last?.modelId)
                : undefined;
        // Ordinary sessions must not inherit a different project's settings from the server's starting folder.
        // Imported sessions and PiP's own conversation keep their existing selection behavior.
        const global = cwd === undefined ? undefined : defaults.getGlobalSettings();
        const pis =
            chosen === undefined && project === undefined && lastPicked === undefined
                ? pick(
                      cwd === undefined ? settings.getDefaultProvider() : global?.defaultProvider,
                      cwd === undefined ? settings.getDefaultModel() : global?.defaultModel,
                  )
                : undefined;
        const only = chosen === undefined && available.length === 1 ? available[0] : undefined;
        const model = preferred ?? owners ?? project?.model ?? lastPicked ?? pis ?? only;

        if (model === undefined) {
            return {};
        }

        const level = ((preferred !== undefined
            ? prefer?.thinkingLevel
            : owners !== undefined
              ? chosen?.thinkingLevel
              : project !== undefined
                ? project.thinkingLevel
                : lastPicked !== undefined
                  ? ((cwd === undefined
                        ? undefined
                        : rememberedLevel(defaults, lastPicked.provider, lastPicked.id)) ??
                    last?.thinkingLevel)
                  : cwd === undefined
                    ? settings.getDefaultThinkingLevel()
                    : global?.defaultThinkingLevel) ?? "off") as ModelThinkingLevel;

        return {
            model: { provider: model.provider, modelId: model.id },
            thinkingLevel: clampThinkingLevel(model, level),
        };
    }

    /** The model a trusted project's own settings name, where they count: with no owner's default. */
    async #projectModel(cwd: string | undefined) {
        const { models, config } = this.#app;

        return config.defaultModel !== undefined || cwd === undefined
            ? undefined
            : projectModelDefault(cwd, globalModelSettings(cwd), models);
    }

    async updateSession(
        id: ConversationId,
        user: User,
        patch: { title?: string; archived?: boolean },
    ): Promise<{ repeating: number }> {
        const app = this.#app;

        app.requireSee(user, id);
        app.requireSteer(user);
        optionalText(patch.title, "title");

        if (patch.archived !== undefined && typeof patch.archived !== "boolean") {
            throw new HttpError(400, "archived must be true or false");
        }

        const before = app.sessionMeta(id);
        const autoCleanup = app.sessionCleanup.autoWorktreeCleanup;

        const handoffToken = await app.harness.commit(async (tx) => {
            const sessions = await tx.doc(SessionsDoc);
            const meta = sessions.items[String(id)];

            if (meta === undefined) {
                throw new HttpError(404, "Not a session");
            }

            // A rename moves the session up the list. Archiving does not: brought back, or undone, it returns to where it was.
            if (patch.title !== undefined) {
                meta.title = oneLine(patch.title) || undefined;
                meta.updatedAt = Date.now();
            }

            if (patch.archived !== undefined) {
                meta.archived = patch.archived;

                return autoCleanup.applyArchive(meta, patch.archived, user.role);
            }

            return undefined;
        }, context);
        const title = patch.title === undefined ? undefined : oneLine(patch.title);

        if (title !== undefined && title !== "" && title !== before?.title) {
            await app.collab.activity(id, user, `renamed the session to “${title}”`);
        }

        if (patch.archived !== undefined && patch.archived !== (before?.archived === true)) {
            await app.collab.activity(id, user, patch.archived ? ARCHIVED_LINE : RESTORED_LINE);
        }

        if (handoffToken !== undefined) {
            autoCleanup.scheduleCompletionRelease(id, handoffToken);
        } else if (patch.archived !== undefined) {
            autoCleanup.cancelCompletionRelease(id);
        }

        // Archiving leaves its repeating schedules running: the person is told how many.
        const repeating =
            patch.archived === true
                ? (await app.schedules.list(id)).filter(
                      (item) => item.every !== undefined && item.paused === undefined,
                  ).length
                : 0;

        return { repeating };
    }
}
