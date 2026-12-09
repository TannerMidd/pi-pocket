/**
 * B-side fail-closed session transfer destination admission, isolated worktree creation,
 * hardened patch application, independent post-apply tree verification, and single-commit
 * idle `peerOrigin` context import (`peer.transfer.v1`, M5 P3).
 *
 * Security invariants:
 * - Human-only (`caller.role === "person"`): agents can NEVER transfer sessions (403).
 * - Independently validates the full wire request, patch grammar, bounds, B-side secrets,
 *   live link authority, `allowTransfer`, `sandboxOnly !== true`, `start` scope, allowed model,
 *   pinned local folder, and (for Git payloads) `allowWorktree` + pinned repo root BEFORE
 *   touching Git, worktrees, or Pi Durable.
 * - Singleflight + durable receipt preflight prevents duplicate worktrees or sessions on retries.
 * - Never fetches from remote Git origins; fails closed (`409 TRANSFER_COMMIT_MISSING`) if the
 *   expected commit is not locally present, neutralizes all effective Git filter/diff drivers,
 *   creates a private (`0700`) B-managed worktree tracked in `PeerAdmissionDoc.stagedWorktrees`,
 *   applies patches with `--index` + hardened flags, and runs an independent post-apply Git +
 *   filesystem + secret scan before committing.
 * - Creates an idle `peerOrigin` session and imports bounded transcript entries strictly as
 *   fenced `<peer-transferred-history>` context WITHOUT calling `conversation.admit`, writing
 *   `InboxDoc`/`PeerQueueDoc`, or dispatching any model call (zero spend).
 */
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { clampThinkingLevel, type Api, type Model } from "@earendil-works/pi-ai";
import {
    AgentDoc,
    AssistantEntry,
    type ConversationId,
    UserEntry,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import { parseNumstat, parseStatus } from "../changes.ts";
import { oneLine } from "../commands/sessions.ts";
import {
    ArtifactsDoc,
    AuthorsDoc,
    DeletedDoc,
    PeerAdmissionDoc,
    type PeerAdmissionState,
    type PeerLinkAdmissionState,
    type PeerMutationReceipt,
    type PeerTransferReceiptResult,
    SessionsDoc,
    SpendDoc,
    SubagentsDoc,
} from "../docs.ts";
import { NOTE_ENTRY } from "../entry-format.ts";
import { HttpError } from "../errors.ts";
import { attribute } from "../fence.ts";
import { git, GitError } from "../git.ts";
import { findLikelySecret } from "../secret-scan.ts";
import {
    createWorktree,
    discardWorktree,
    inspectEligibleLocalGitRepoRootSync,
    inWorktree,
    parseDriverConfigKeys,
    type Worktree,
} from "../worktrees.ts";
import {
    derivePeerOperationKey,
    parsePeerOperationKey,
    type ParsedPeerOperationKey,
} from "./admission-codec.ts";
import type { PeerMutationAdmissionOptions, PeerMutationCaller } from "./admission.ts";
import {
    assertPeerIncomingOperationAccess,
    assertPeerModelAllowed,
    assertPeerScope,
    assertPeerSessionAccess,
    createPeerOrigin,
    createPeerPrincipal,
    isPeerPrincipalId,
    isSafePeerWorktreeBranch,
    peerPrincipalId,
    resolveCanonicalPeerLocalDir,
    type PeerPrincipal,
} from "./fence.ts";
import { parsePeerId, type PeerId, peerIdsEqual } from "./identity.ts";
import {
    assertSafeNonNegativeInt,
    type Clock,
    DEFAULT_MAX_RECEIPTS_PER_LINK,
    DEFAULT_OPERATION_KEY_WINDOW_MS,
    isLowerHex32,
    ONE_HOUR_MS,
    OPERATION_KEY_FUTURE_SKEW_MS,
    PeerProtocolError,
    type PeerHttpStatus,
    type PeerProtocolErrorCode,
} from "./limits.ts";
import { defangPeerMessageText, peerDisplayName } from "./mutations.ts";
import type { PeerService } from "./service.ts";
import {
    classifyUnsafeTransferGitPath,
    hashPeerTransferIntent,
    type PeerTransferGitSnapshot,
    type PeerTransferWireRequest,
    validatePeerTransferReceiptLookupWireRequest,
    validatePeerTransferWireRequest,
} from "./transfer-contract.ts";

const context = BACKGROUND_CONTEXT;

const DRIVER_CONFIG_KEY_REGEX =
    "^(filter\\..*\\.(clean|smudge|process|required)|diff\\..*\\.(textconv|command))$";
const MAX_DRIVER_CONFIG_BYTES = 64 * 1024;
const DRIVER_CONFIG_TIMEOUT_MS = 10_000;
const GIT_APPLY_TIMEOUT_MS = 15_000;
const GIT_INSPECT_TIMEOUT_MS = 15_000;
const MAX_GIT_STATUS_BYTES = 2 * 1024 * 1024;
const MAX_GIT_RAW_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_POST_APPLY_FILE_BYTES = 512 * 1024;

const RAW_DIFF_HEADER_RE = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/;
const ALLOWED_RAW_DIFF_MODES: ReadonlySet<string> = new Set(["000000", "100644", "100755"]);
const POST_APPLY_DIFF_FLAGS = [
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
] as const;

export interface PeerTransferDestinationOptions {
    readonly clock?: Clock;
    readonly admissionOptions?: PeerMutationAdmissionOptions;
    /** Optional test-only hook invoked right after B creates a peer worktree and before patch apply. */
    readonly afterWorktreeCreate?: (worktree: Worktree) => Promise<void> | void;
    /** Optional test-only hook invoked right before the atomic Pi Durable commit. */
    readonly beforeCommit?: (stagedWorktree?: Worktree) => Promise<void> | void;
}

export interface PeerTransferAdmissionOutcome {
    readonly status: "executed" | "replayed";
    readonly result: PeerTransferReceiptResult;
    readonly principal: PeerPrincipal;
    readonly effectiveNowMs: number;
}

export type PeerTransferReceiptLookupOutcome =
    | {
          readonly status: "replayed";
          readonly result: PeerTransferReceiptResult;
          readonly principal: PeerPrincipal;
          readonly effectiveNowMs: number;
      }
    | {
          readonly status: "not_found";
          readonly principal: PeerPrincipal;
          readonly effectiveNowMs: number;
      };

interface ValidatedTransferCaller {
    readonly callerPeerId: PeerId;
    readonly linkId: string;
    readonly role: "person";
    readonly service: PeerService;
    readonly expectedServiceGeneration: number;
    readonly expectedPolicyGeneration: number;
}

interface VerifiedTransferAuthority {
    readonly principal: PeerPrincipal;
    readonly canonicalFolder: string;
    readonly model: Model<Api>;
}

function fail(code: PeerProtocolErrorCode, status: PeerHttpStatus, message: string): never {
    throw new PeerProtocolError(code, status, message);
}

function isKeyRetired(
    issuedAtMs: number,
    effectiveNowMs: number,
    minIssuedAtMs: number,
    windowMs: number,
): boolean {
    return issuedAtMs < minIssuedAtMs || effectiveNowMs - issuedAtMs > windowMs;
}

function pruneSlidingHour(timestamps: number[], effectiveNowMs: number): number[] {
    const cutoff = effectiveNowMs - ONE_HOUR_MS;

    return timestamps.filter((ts) => ts > cutoff);
}

function pruneRetiredReceiptsMap(
    map: Record<string, PeerMutationReceipt>,
    effectiveNowMs: number,
    minIssuedAtMs: number,
    windowMs: number,
): void {
    for (const [key, receipt] of Object.entries(map)) {
        if (
            receipt.status !== "pending" &&
            isKeyRetired(receipt.issuedAtMs, effectiveNowMs, minIssuedAtMs, windowMs)
        ) {
            delete map[key];
        }
    }
}

function createEmptyLinkState(linkId: string): PeerLinkAdmissionState {
    const principalId = peerPrincipalId(linkId);

    return {
        principalId,
        receipts: {},
        stopReceipts: {},
        minIssuedAtMs: 0,
        activeSlots: {},
        startTimestampsMs: [],
        messageTimestampsMs: [],
        accounting: {
            principalId,
            startsTotal: 0,
            messagesTotal: 0,
            stopsTotal: 0,
            archivesTotal: 0,
            transfersTotal: 0,
            lastAdmittedAtMs: null,
        },
    };
}

function ensureLinkState(doc: PeerAdmissionState, linkId: string): PeerLinkAdmissionState {
    if (!Object.hasOwn(doc.links, linkId)) {
        doc.links[linkId] = createEmptyLinkState(linkId);
    }

    return doc.links[linkId]!;
}

function cloneTransferResult(result: PeerTransferReceiptResult): PeerTransferReceiptResult {
    return Object.freeze({
        op: "transfer",
        sessionId: result.sessionId,
        importedEntries: result.importedEntries,
        ...(result.worktreeBranch === undefined ? {} : { worktreeBranch: result.worktreeBranch }),
    });
}

function isDeletedInRecord(
    deletedItems: Readonly<Record<string, { conversations: readonly number[] }>>,
    sessionId: number,
): boolean {
    if (Object.hasOwn(deletedItems, String(sessionId))) {
        return true;
    }

    return Object.values(deletedItems).some((record) => record.conversations.includes(sessionId));
}

function resolveAvailablePeerModel(app: PocketApp, modelSpec: string): Model<Api> {
    const slash = modelSpec.indexOf("/");

    if (slash <= 0 || slash === modelSpec.length - 1) {
        fail("MODEL_FORBIDDEN", 403, "Model identifier is invalid.");
    }

    const provider = modelSpec.slice(0, slash);
    const modelId = modelSpec.slice(slash + 1);
    const model = app.models.getModel(provider, modelId);

    if (model === undefined) {
        fail("MODEL_FORBIDDEN", 403, "Model is not currently available on this server.");
    }

    return model;
}

async function disableGitDriverFlags(repoRoot: string): Promise<string[]> {
    let out: string;

    try {
        out = await git(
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
                hardened: true,
                maxBuffer: MAX_DRIVER_CONFIG_BYTES,
                timeoutMs: DRIVER_CONFIG_TIMEOUT_MS,
                rejectStderr: true,
            },
        );
    } catch (error) {
        if (error instanceof GitError && error.exitCode === 1 && error.quiet) {
            return [];
        }

        fail(
            "STORAGE_DAMAGED",
            503,
            "Git transfer refused: effective Git driver configuration could not be verified.",
        );
    }

    let parsed: { readonly filters: readonly string[]; readonly diffs: readonly string[] };

    try {
        parsed = parseDriverConfigKeys(out);
    } catch {
        fail(
            "STORAGE_DAMAGED",
            503,
            "Git transfer refused: effective Git driver configuration exceeds safety limits.",
        );
    }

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

function withinDir(root: string, candidate: string): boolean {
    const prefix = root.endsWith(sep) ? root : root + sep;

    return candidate.startsWith(prefix);
}

/**
 * Verify that no existing parent directory or leaf component of `relPath` inside `worktreeRoot`
 * is a symlink before calling `git apply`, preventing `git apply` from following an existing
 * symlink in `HEAD`.
 */
function assertSafePreApplyPathComponents(worktreeRoot: string, relPath: string): void {
    const segments = relPath.split("/");
    let current = worktreeRoot;

    for (let i = 0; i < segments.length; i += 1) {
        current = join(current, segments[i]!);
        const stat = lstatSync(current, { throwIfNoEntry: false });

        if (stat === undefined) {
            break;
        }

        if (stat.isSymbolicLink()) {
            fail(
                "TRANSFER_PATCH_REJECTED",
                409,
                "Transfer patch targets a path traversing or replacing a symbolic link.",
            );
        }

        const isLast = i === segments.length - 1;

        if (!isLast && !stat.isDirectory()) {
            fail(
                "TRANSFER_PATCH_REJECTED",
                409,
                "Transfer patch parent path is not a regular directory.",
            );
        }

        if (isLast && !stat.isFile()) {
            fail(
                "TRANSFER_PATCH_REJECTED",
                409,
                "Transfer patch target path is not a regular file.",
            );
        }
    }
}

function defangTransferredHistoryText(rawText: string): string {
    return defangPeerMessageText(rawText).replace(/<(?=peer-transferred-history\b)/gi, "‹");
}

/**
 * B-side fail-closed destination handler for `POST /peer/v1/sessions/transfer` (`peer.transfer.v1`).
 */
export class PeerTransferDestination {
    readonly #app: PocketApp;
    readonly #clock: Clock;
    readonly #operationKeyWindowMs: number;
    readonly #futureSkewMs: number;
    readonly #maxReceiptsPerLink: number;
    readonly #afterWorktreeCreate?: (worktree: Worktree) => Promise<void> | void;
    readonly #beforeCommit?: (stagedWorktree?: Worktree) => Promise<void> | void;
    readonly #inFlightTransfers = new Map<
        string,
        {
            readonly intentHash: string;
            readonly promise: Promise<PeerTransferAdmissionOutcome>;
        }
    >();

    constructor(app: PocketApp, options: PeerTransferDestinationOptions = {}) {
        this.#app = app;
        this.#clock = options.clock ?? options.admissionOptions?.clock ?? { now: () => app.now() };
        this.#operationKeyWindowMs = assertSafeNonNegativeInt(
            options.admissionOptions?.operationKeyWindowMs ?? DEFAULT_OPERATION_KEY_WINDOW_MS,
            "operationKeyWindowMs",
        );
        this.#futureSkewMs = assertSafeNonNegativeInt(
            options.admissionOptions?.futureSkewMs ?? OPERATION_KEY_FUTURE_SKEW_MS,
            "futureSkewMs",
        );
        this.#maxReceiptsPerLink = assertSafeNonNegativeInt(
            options.admissionOptions?.maxReceiptsPerLink ?? DEFAULT_MAX_RECEIPTS_PER_LINK,
            "maxReceiptsPerLink",
        );

        if (this.#operationKeyWindowMs < 1) {
            fail("INVALID_INPUT", 400, "Operation key window must be at least 1 ms.");
        }

        if (this.#maxReceiptsPerLink < 1) {
            fail("INVALID_INPUT", 400, "Receipt capacity bound must be at least 1.");
        }

        this.#afterWorktreeCreate = options.afterWorktreeCreate;
        this.#beforeCommit = options.beforeCommit;
    }

    /**
     * Admit an incoming human-confirmed session transfer request onto server B.
     * Enforces independent wire, secret, authority, worktree/patch, and idempotency checks
     * before creating an idle `peerOrigin` session with fenced context history.
     */
    async admitTransfer(
        caller: PeerMutationCaller,
        rawRequest: unknown,
        options?: { readonly signal?: AbortSignal },
    ): Promise<PeerTransferAdmissionOutcome> {
        options?.signal?.throwIfAborted();

        const validatedCaller = this.#validateCallerPreTx(caller);
        const request = validatePeerTransferWireRequest(rawRequest);

        // Sync B-side secrets and independently scan all inbound transfer text BEFORE touching
        // Git, worktrees, or Pi Durable.
        this.#app.secrets.sync();
        this.#assertNoInboundSecrets(request);

        const parsedKey = parsePeerOperationKey(request.operationKey);
        const durableKey = derivePeerOperationKey(
            validatedCaller.callerPeerId,
            validatedCaller.linkId,
            parsedKey.token,
        );
        const intentHash = hashPeerTransferIntent(request, validatedCaller.role);
        const flightKey = `${validatedCaller.linkId}:${durableKey}`;
        const existingFlight = this.#inFlightTransfers.get(flightKey);

        if (existingFlight !== undefined) {
            if (existingFlight.intentHash !== intentHash) {
                fail(
                    "OPERATION_KEY_CONFLICT",
                    409,
                    "Operation key was already used with a different operation, role, target, or payload.",
                );
            }

            await existingFlight.promise.catch(() => undefined);

            return this.#admitTransferInternal(
                validatedCaller,
                request,
                parsedKey,
                durableKey,
                intentHash,
                options?.signal,
            );
        }

        const promise = this.#admitTransferInternal(
            validatedCaller,
            request,
            parsedKey,
            durableKey,
            intentHash,
            options?.signal,
        );

        this.#inFlightTransfers.set(flightKey, { intentHash, promise });

        try {
            return await promise;
        } finally {
            if (this.#inFlightTransfers.get(flightKey)?.promise === promise) {
                this.#inFlightTransfers.delete(flightKey);
            }
        }
    }

    /**
     * Strictly read-only signed receipt reconciliation on server B for `(linkId, operationKey, intentHash)`.
     * Never creates a destination session, never touches Git/worktrees, never mutates durable docs,
     * and never requires resending the transfer payload.
     */
    async lookupTransferReceipt(
        caller: PeerMutationCaller,
        rawRequest: unknown,
        options?: { readonly signal?: AbortSignal },
    ): Promise<PeerTransferReceiptLookupOutcome> {
        options?.signal?.throwIfAborted();

        const validatedCaller = this.#validateCallerPreTx(caller);
        const request = validatePeerTransferReceiptLookupWireRequest(rawRequest);
        const parsedKey = parsePeerOperationKey(request.operationKey);
        const durableKey = derivePeerOperationKey(
            validatedCaller.callerPeerId,
            validatedCaller.linkId,
            parsedKey.token,
        );

        // Verify live transfer authority before reading durable snapshots.
        this.#verifyLiveTransferPrincipalSync(validatedCaller);

        const flightKey = `${validatedCaller.linkId}:${durableKey}`;
        const existingFlight = this.#inFlightTransfers.get(flightKey);

        if (existingFlight !== undefined) {
            if (existingFlight.intentHash !== request.intentHash) {
                fail(
                    "OPERATION_KEY_CONFLICT",
                    409,
                    "Operation key was already used with a different operation, role, target, or payload.",
                );
            }

            fail("OPERATION_PENDING", 409, "Transfer operation is still in progress on this peer.");
        }

        const [admissionSnap, sessionsSnap, deletedSnap] = await Promise.all([
            this.#app.harness.snapshot(PeerAdmissionDoc, context),
            this.#app.harness.snapshot(SessionsDoc, context),
            this.#app.harness.snapshot(DeletedDoc, context),
        ]);

        options?.signal?.throwIfAborted();

        // Re-verify live authority after async reads before releasing any receipt metadata.
        const postPrincipal = this.#verifyLiveTransferPrincipalSync(validatedCaller).principal;
        const effectiveNowMs = Math.max(
            admissionSnap?.monotoneNowMs ?? 0,
            assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
        );

        if (parsedKey.issuedAtMs > effectiveNowMs + this.#futureSkewMs) {
            fail("CLOCK_SKEW", 401, "Operation key timestamp is too far in the future.");
        }

        const existingLinkState =
            admissionSnap !== undefined &&
            Object.hasOwn(admissionSnap.links, validatedCaller.linkId)
                ? admissionSnap.links[validatedCaller.linkId]
                : undefined;
        const minIssuedAtMs = existingLinkState?.minIssuedAtMs ?? 0;
        const existingReceipt =
            existingLinkState === undefined
                ? undefined
                : Object.hasOwn(existingLinkState.receipts, durableKey)
                  ? existingLinkState.receipts[durableKey]
                  : Object.hasOwn(existingLinkState.stopReceipts, durableKey)
                    ? existingLinkState.stopReceipts[durableKey]
                    : undefined;

        if (existingReceipt !== undefined) {
            const replayed = this.#verifyExistingReceiptForReplaySync(
                postPrincipal,
                validatedCaller,
                parsedKey,
                request.intentHash,
                effectiveNowMs,
                minIssuedAtMs,
                existingReceipt,
                sessionsSnap?.items,
                deletedSnap?.items,
            );
            const liveSubject = this.#app.peerSessionSubject(
                replayed.sessionId as unknown as ConversationId,
            );

            assertPeerIncomingOperationAccess({
                principal: postPrincipal,
                role: validatedCaller.role,
                operation: "start",
                subject: liveSubject,
            });

            return {
                status: "replayed",
                result: replayed,
                principal: postPrincipal,
                effectiveNowMs,
            };
        }

        if (
            isKeyRetired(
                parsedKey.issuedAtMs,
                effectiveNowMs,
                minIssuedAtMs,
                this.#operationKeyWindowMs,
            )
        ) {
            fail(
                "OPERATION_KEY_EXPIRED",
                409,
                "Operation key is retired or outside the allowed server time window.",
            );
        }

        return {
            status: "not_found",
            principal: postPrincipal,
            effectiveNowMs,
        };
    }

    #validateCallerPreTx(caller: PeerMutationCaller): ValidatedTransferCaller {
        if (caller.role !== "person") {
            fail("ROLE_FORBIDDEN", 403, "Agents cannot transfer sessions.");
        }

        const callerPeerId = parsePeerId(caller.callerPeerId, "Caller peer id");

        if (!isLowerHex32(caller.linkId)) {
            fail("INVALID_INPUT", 400, "Peer link id must be 32 hex chars.");
        }

        if (
            caller.service === undefined ||
            caller.service === null ||
            typeof caller.service !== "object"
        ) {
            fail(
                "INVALID_INPUT",
                400,
                "Pinned active PeerService is required for transfer admission.",
            );
        }

        return {
            callerPeerId,
            linkId: caller.linkId,
            role: "person",
            service: caller.service,
            expectedServiceGeneration: assertSafeNonNegativeInt(
                caller.expectedServiceGeneration,
                "expectedServiceGeneration",
            ),
            expectedPolicyGeneration: assertSafeNonNegativeInt(
                caller.expectedPolicyGeneration,
                "expectedPolicyGeneration",
            ),
        };
    }

    #assertNoInboundSecrets(request: PeerTransferWireRequest): void {
        if (findLikelySecret(request.payload.title) !== undefined) {
            fail(
                "TRANSFER_SECRET_REJECTED",
                403,
                "Transfer refused: title contains likely secret content.",
            );
        }

        for (const entry of request.payload.entries) {
            if (findLikelySecret(entry.text) !== undefined) {
                fail(
                    "TRANSFER_SECRET_REJECTED",
                    403,
                    "Transfer refused: transcript contains likely secret content.",
                );
            }
        }

        if (request.payload.git !== null) {
            if (findLikelySecret(request.payload.git.branch) !== undefined) {
                fail(
                    "TRANSFER_SECRET_REJECTED",
                    403,
                    "Transfer refused: Git branch name contains likely secret content.",
                );
            }

            if (findLikelySecret(request.payload.git.diffPatch) !== undefined) {
                fail(
                    "TRANSFER_SECRET_REJECTED",
                    403,
                    "Transfer refused: Git diff patch contains likely secret content.",
                );
            }
        }
    }

    #availableModelIds(): readonly string[] {
        return this.#app.models
            .getAvailableSnapshot()
            .map((model) => `${model.provider}/${model.id}`);
    }

    /** Synchronous live authority check for incoming transfer (caller, link, generations, ceiling, grants). */
    #verifyLiveTransferPrincipalSync(caller: ValidatedTransferCaller): {
        readonly principal: PeerPrincipal;
        readonly worktreeRepoRoots: Readonly<Record<string, string>> | undefined;
    } {
        const activeService = this.#app.peerService();

        if (activeService === undefined || activeService !== caller.service) {
            fail("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        if (activeService.storageFaulted) {
            fail("STORAGE_DAMAGED", 503, "Peer storage is unavailable.");
        }

        const currentLink = activeService.getIncomingLink(caller.linkId);

        if (currentLink === undefined) {
            fail("INVALID_SIGNATURE", 401, "Peer link is no longer active.");
        }

        if (!peerIdsEqual(currentLink.peerId, caller.callerPeerId)) {
            fail("PEER_ID_MISMATCH", 401, "Caller peer id does not match the active link.");
        }

        if (
            activeService.generation !== caller.expectedServiceGeneration ||
            activeService.policyGeneration !== caller.expectedPolicyGeneration
        ) {
            fail(
                "GENERATION_MISMATCH",
                403,
                "Peer service or link policy generation changed before transfer admission.",
            );
        }

        const principal = createPeerPrincipal(currentLink);

        if (!isPeerPrincipalId(principal.id)) {
            fail("ROLE_FORBIDDEN", 403, "Effective peer payer could not be resolved.");
        }

        if (principal.ceiling.sandboxOnly === true) {
            fail(
                "WORKSPACE_FORBIDDEN",
                403,
                "Session transfer is not permitted on sandbox-only peer links.",
            );
        }

        if (principal.ceiling.allowTransfer !== true) {
            fail("SCOPE_FORBIDDEN", 403, "Peer link does not allow session transfers.");
        }

        assertPeerScope(principal, "start");
        assertPeerIncomingOperationAccess({
            principal,
            role: caller.role,
            operation: "start",
        });

        return {
            principal,
            worktreeRepoRoots: currentLink.worktreeRepoRoots,
        };
    }

    /** Full live transfer grant verification: principal + model + bound local folder + Git worktree grant. */
    #verifyLiveTransferGrantsSync(
        caller: ValidatedTransferCaller,
        request: PeerTransferWireRequest,
    ): VerifiedTransferAuthority {
        const { principal, worktreeRepoRoots } = this.#verifyLiveTransferPrincipalSync(caller);

        assertPeerModelAllowed(principal.ceiling, request.model, this.#availableModelIds());

        const model = resolveAvailablePeerModel(this.#app, request.model);

        if (!principal.ceiling.folders.includes(request.folder)) {
            fail(
                "FOLDER_FORBIDDEN",
                403,
                "Folder label is outside the peer link's allowed folders.",
            );
        }

        const boundPath = this.#app.peerFolderBindingsFor(principal).get(request.folder);

        if (boundPath === undefined) {
            fail(
                "FOLDER_FORBIDDEN",
                403,
                "Folder label is not bound to an owner-configured local directory.",
            );
        }

        const canonicalFolder = resolveCanonicalPeerLocalDir(boundPath, {
            isWorkspaceUri: (path) => this.#app.workspaceScheme(path) !== undefined,
            checkLocalDirectory: (path) => this.#app.workspace.checkDirectory(path),
            workspaceMessage: "Bound peer folder cannot target a remote or sandbox workspace.",
            folderMessage: "Bound peer folder is not an accessible local directory.",
            status: 403,
        });

        if (canonicalFolder !== boundPath) {
            fail(
                "FOLDER_FORBIDDEN",
                403,
                "Bound peer folder no longer resolves to its pinned real directory.",
            );
        }

        if (request.payload.git !== null) {
            if (principal.ceiling.allowWorktree !== true) {
                fail("FOLDER_FORBIDDEN", 403, "Peer link does not allow Git worktree transfers.");
            }

            if (!this.#app.peerWorktreeDestinationSafety().safe) {
                fail(
                    "STORAGE_DAMAGED",
                    503,
                    "Worktree destination safety cannot be guaranteed on this server.",
                );
            }

            if (
                worktreeRepoRoots === undefined ||
                !Object.hasOwn(worktreeRepoRoots, request.folder) ||
                worktreeRepoRoots[request.folder] !== canonicalFolder
            ) {
                fail(
                    "FOLDER_FORBIDDEN",
                    403,
                    "Folder label is not pinned as an eligible Git repository root for worktree transfers.",
                );
            }

            const inspected = inspectEligibleLocalGitRepoRootSync(canonicalFolder);

            if (!inspected.eligible) {
                fail(
                    "FOLDER_FORBIDDEN",
                    403,
                    "Selected folder is not an eligible Git repository root for worktree transfers.",
                );
            }

            if (!inspected.hasHeadCommit) {
                fail(
                    "TRANSFER_COMMIT_MISSING",
                    409,
                    "Expected Git commit is not locally present on this peer.",
                );
            }

            for (const changedFile of request.payload.git.changedFiles) {
                if (
                    this.#app.secrets.blocked(
                        "read",
                        { path: changedFile.path },
                        canonicalFolder,
                    ) !== undefined ||
                    this.#app.secrets.blocked(
                        "write",
                        { path: changedFile.path },
                        canonicalFolder,
                    ) !== undefined
                ) {
                    fail(
                        "TRANSFER_SECRET_REJECTED",
                        403,
                        "Transfer refused: changed file targets a protected secret path.",
                    );
                }
            }
        }

        return {
            principal,
            canonicalFolder,
            model,
        };
    }

    #verifyExistingReceiptForReplaySync(
        principal: PeerPrincipal,
        caller: ValidatedTransferCaller,
        parsedKey: ParsedPeerOperationKey,
        intentHash: string,
        effectiveNowMs: number,
        minIssuedAtMs: number,
        receipt: PeerMutationReceipt,
        sessionsItems?: Readonly<
            Record<
                string,
                { peerOrigin?: { linkId: string; principalId: string }; pip?: string; cwd?: string }
            >
        >,
        deletedItems?: Readonly<Record<string, { conversations: readonly number[] }>>,
    ): PeerTransferReceiptResult {
        if (
            receipt.intentHash !== intentHash ||
            receipt.op !== "transfer" ||
            (receipt.role ?? "person") !== caller.role
        ) {
            fail(
                "OPERATION_KEY_CONFLICT",
                409,
                "Operation key was already used with a different operation, role, target, or payload.",
            );
        }

        if (
            isKeyRetired(
                parsedKey.issuedAtMs,
                effectiveNowMs,
                minIssuedAtMs,
                this.#operationKeyWindowMs,
            )
        ) {
            fail(
                "OPERATION_KEY_EXPIRED",
                409,
                "Operation key has expired and can no longer be replayed.",
            );
        }

        if (receipt.status === "cancelled") {
            fail(
                "OPERATION_CANCELLED",
                409,
                "Transfer operation was cancelled and cannot be retried with the same key.",
            );
        }

        if (receipt.status !== "completed" || receipt.result?.op !== "transfer") {
            fail(
                "STORAGE_DAMAGED",
                503,
                "Stored transfer operation receipt is incomplete or damaged.",
            );
        }

        const sessionId = receipt.result.sessionId;
        const cid = sessionId as unknown as ConversationId;
        const appSubject = this.#app.peerSessionSubject(cid);
        const sidStr = String(sessionId);

        if (sessionsItems !== undefined && deletedItems !== undefined) {
            const meta = Object.hasOwn(sessionsItems, sidStr) ? sessionsItems[sidStr] : undefined;
            const removed = appSubject.removed || isDeletedInRecord(deletedItems, sessionId);
            const metaCwd = typeof meta?.cwd === "string" ? meta.cwd.trim() : "";
            const isWorkspace =
                appSubject.isWorkspace ||
                (metaCwd !== "" && this.#app.workspaceScheme(metaCwd) !== undefined);
            const subject = Object.freeze({
                sessionId,
                exists: meta !== undefined || removed || appSubject.exists,
                removed,
                isSubagentOrInternal:
                    appSubject.isSubagentOrInternal ||
                    (meta === undefined && appSubject.exists && !removed),
                isPip: appSubject.isPip || meta?.pip !== undefined,
                isWorkspace,
                peerOrigin: meta?.peerOrigin,
            });

            assertPeerSessionAccess(principal, subject);
            assertPeerIncomingOperationAccess({
                principal,
                role: caller.role,
                operation: "start",
                subject,
            });
        } else {
            assertPeerSessionAccess(principal, appSubject);
            assertPeerIncomingOperationAccess({
                principal,
                role: caller.role,
                operation: "start",
                subject: appSubject,
            });
        }

        return cloneTransferResult(receipt.result);
    }

    async #verifyPostApplyWorktree(
        worktreePath: string,
        repoRoot: string,
        driverFlags: readonly string[],
        gitState: PeerTransferGitSnapshot,
        signal: AbortSignal | undefined,
    ): Promise<void> {
        signal?.throwIfAborted();

        const runHardened = (args: readonly string[], maxBuffer = MAX_GIT_RAW_DIFF_BYTES) =>
            git(worktreePath, [...driverFlags, ...args], {
                hardened: true,
                timeoutMs: GIT_INSPECT_TIMEOUT_MS,
                maxBuffer,
            });

        let statusRaw: string;
        let rawHeadDiff: string;
        let numstatHead: string;

        try {
            [statusRaw, rawHeadDiff, numstatHead] = await Promise.all([
                runHardened(
                    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
                    MAX_GIT_STATUS_BYTES,
                ),
                runHardened(["diff", "--raw", "-z", ...POST_APPLY_DIFF_FLAGS, "HEAD"]),
                runHardened(["diff", "--numstat", "-z", ...POST_APPLY_DIFF_FLAGS, "HEAD"]),
            ]);
        } catch {
            fail("TRANSFER_PATCH_REJECTED", 409, "Post-apply Git working tree inspection failed.");
        }

        const statusEntries = parseStatus(statusRaw);
        const declaredByPath = new Map(gitState.changedFiles.map((file) => [file.path, file]));

        for (const entry of statusEntries) {
            if (entry.code === "??") {
                fail(
                    "TRANSFER_PATCH_REJECTED",
                    409,
                    "Post-apply worktree contains untracked files.",
                );
            }

            if (entry.code.includes("U") || entry.code === "AA" || entry.code === "DD") {
                fail(
                    "TRANSFER_PATCH_REJECTED",
                    409,
                    "Post-apply worktree contains unmerged or conflicted files.",
                );
            }

            if (entry.from !== undefined || !declaredByPath.has(entry.path)) {
                fail(
                    "TRANSFER_PATCH_REJECTED",
                    409,
                    "Post-apply worktree status does not match declared changed files.",
                );
            }
        }

        if (statusEntries.length !== gitState.changedFiles.length) {
            fail(
                "TRANSFER_PATCH_REJECTED",
                409,
                "Post-apply worktree changed file count does not match declared changed files.",
            );
        }

        // Parse and strictly verify `git diff --raw -z ... HEAD`.
        const rawRecords: {
            readonly path: string;
            readonly status: "added" | "modified" | "deleted";
        }[] = [];

        if (rawHeadDiff !== "") {
            if (!rawHeadDiff.endsWith("\0")) {
                fail(
                    "TRANSFER_PATCH_REJECTED",
                    409,
                    "Post-apply Git diff metadata output was malformed.",
                );
            }

            const fields = rawHeadDiff.slice(0, -1).split("\0");

            if (fields.length % 2 !== 0) {
                fail(
                    "TRANSFER_PATCH_REJECTED",
                    409,
                    "Post-apply Git diff metadata output was malformed.",
                );
            }

            for (let i = 0; i < fields.length; i += 2) {
                const header = fields[i]!;
                const path = fields[i + 1]!;
                const match = RAW_DIFF_HEADER_RE.exec(header);

                if (match === null) {
                    fail(
                        "TRANSFER_PATCH_REJECTED",
                        409,
                        "Post-apply Git diff metadata contained an unsupported entry.",
                    );
                }

                const oldMode = match[1]!;
                const newMode = match[2]!;
                const code = match[3]!;

                if (!ALLOWED_RAW_DIFF_MODES.has(oldMode) || !ALLOWED_RAW_DIFF_MODES.has(newMode)) {
                    fail(
                        "TRANSFER_PATCH_REJECTED",
                        409,
                        "Post-apply worktree contains a forbidden or unsupported Git file mode.",
                    );
                }

                if (code !== "A" && code !== "M" && code !== "D") {
                    fail(
                        "TRANSFER_PATCH_REJECTED",
                        409,
                        "Post-apply worktree contains an unsupported Git change status.",
                    );
                }

                const status: "added" | "modified" | "deleted" =
                    code === "A" ? "added" : code === "D" ? "deleted" : "modified";

                rawRecords.push({ path, status });
            }
        }

        if (rawRecords.length !== gitState.changedFiles.length) {
            fail(
                "TRANSFER_PATCH_REJECTED",
                409,
                "Post-apply Git diff does not match declared changed files.",
            );
        }

        const seenPaths = new Set<string>();

        for (const rec of rawRecords) {
            const declared = declaredByPath.get(rec.path);

            if (
                declared === undefined ||
                declared.status !== rec.status ||
                seenPaths.has(rec.path)
            ) {
                fail(
                    "TRANSFER_PATCH_REJECTED",
                    409,
                    "Post-apply Git diff entries do not match declared changed files.",
                );
            }

            seenPaths.add(rec.path);
        }

        // Verify `git diff --numstat -z ... HEAD` has ZERO binary files.
        if (numstatHead !== "") {
            for (const field of numstatHead.split("\0")) {
                if (field !== "" && field.startsWith("-\t-\t")) {
                    fail(
                        "TRANSFER_PATCH_REJECTED",
                        409,
                        "Post-apply worktree contains binary file changes.",
                    );
                }
            }

            const parsedNumstat = parseNumstat(numstatHead);

            for (const counts of parsedNumstat.values()) {
                if (counts.added === undefined || counts.removed === undefined) {
                    fail(
                        "TRANSFER_PATCH_REJECTED",
                        409,
                        "Post-apply worktree contains binary file changes.",
                    );
                }
            }
        }

        // Independent filesystem + secret verification of every non-deleted changed file.
        let realWorktreeRoot: string;

        try {
            realWorktreeRoot = realpathSync(worktreePath);
        } catch {
            fail("STORAGE_DAMAGED", 503, "Post-apply worktree root could not be resolved.");
        }

        const decoder = new TextDecoder("utf-8", { fatal: true });

        for (const changedFile of gitState.changedFiles) {
            const unsafe = classifyUnsafeTransferGitPath(changedFile.path);

            if (unsafe !== null) {
                fail(
                    unsafe.reason === "secret"
                        ? "TRANSFER_SECRET_REJECTED"
                        : "TRANSFER_PATCH_REJECTED",
                    unsafe.reason === "secret" ? 403 : 409,
                    unsafe.message,
                );
            }

            if (
                this.#app.secrets.blocked("read", { path: changedFile.path }, realWorktreeRoot) !==
                    undefined ||
                this.#app.secrets.blocked("write", { path: changedFile.path }, realWorktreeRoot) !==
                    undefined ||
                this.#app.secrets.blocked("read", { path: changedFile.path }, repoRoot) !==
                    undefined ||
                this.#app.secrets.blocked("write", { path: changedFile.path }, repoRoot) !==
                    undefined
            ) {
                fail(
                    "TRANSFER_SECRET_REJECTED",
                    403,
                    "Post-apply worktree file targets a protected secret path.",
                );
            }

            if (changedFile.status === "deleted") {
                continue;
            }

            const segments = changedFile.path.split("/");
            let cursor = realWorktreeRoot;

            for (let i = 0; i < segments.length - 1; i += 1) {
                cursor = join(cursor, segments[i]!);
                const parentStat = lstatSync(cursor, { throwIfNoEntry: false });

                if (
                    parentStat === undefined ||
                    parentStat.isSymbolicLink() ||
                    !parentStat.isDirectory()
                ) {
                    fail(
                        "TRANSFER_PATCH_REJECTED",
                        409,
                        "Post-apply worktree parent directory is invalid or a symlink.",
                    );
                }
            }

            const fullPath = join(realWorktreeRoot, ...segments);
            const fileStat = lstatSync(fullPath, { throwIfNoEntry: false });

            if (fileStat === undefined || fileStat.isSymbolicLink() || !fileStat.isFile()) {
                fail(
                    "TRANSFER_PATCH_REJECTED",
                    409,
                    "Post-apply worktree entry is not a regular file.",
                );
            }

            let realFile: string;

            try {
                realFile = realpathSync(fullPath);
            } catch {
                fail(
                    "TRANSFER_PATCH_REJECTED",
                    409,
                    "Post-apply worktree file path could not be resolved.",
                );
            }

            if (!withinDir(realWorktreeRoot, realFile)) {
                fail(
                    "TRANSFER_PATCH_REJECTED",
                    409,
                    "Post-apply worktree file escapes the managed worktree root.",
                );
            }

            if (fileStat.size > MAX_POST_APPLY_FILE_BYTES) {
                fail(
                    "TRANSFER_PATCH_REJECTED",
                    409,
                    `Post-apply worktree file exceeds the ${MAX_POST_APPLY_FILE_BYTES}-byte limit.`,
                );
            }

            const rawBytes = readFileSync(fullPath);

            if (rawBytes.includes(0)) {
                fail(
                    "TRANSFER_PATCH_REJECTED",
                    409,
                    "Post-apply worktree file contains binary NUL bytes.",
                );
            }

            let fileText: string;

            try {
                fileText = decoder.decode(rawBytes);
            } catch {
                fail(
                    "TRANSFER_PATCH_REJECTED",
                    409,
                    "Post-apply worktree file is not valid UTF-8 text.",
                );
            }

            if (findLikelySecret(fileText) !== undefined) {
                fail(
                    "TRANSFER_SECRET_REJECTED",
                    403,
                    "Post-apply worktree file contains likely secret content.",
                );
            }
        }
    }

    async #discardUnattachedWorktree(worktree: Worktree, stagedName: string): Promise<boolean> {
        try {
            const [sessionsSnap, deletedSnap] = await Promise.all([
                this.#app.harness.snapshot(SessionsDoc, context),
                this.#app.harness.snapshot(DeletedDoc, context),
            ]);
            const ownedBySession = Object.values(sessionsSnap?.items ?? {}).some(
                (meta) =>
                    meta.worktree?.path === worktree.path ||
                    meta.worktree?.branch === worktree.branch ||
                    meta.cwd === worktree.path ||
                    inWorktree(worktree, meta.cwd),
            );
            const ownedByDeleted = Object.values(deletedSnap?.items ?? {}).some(
                (meta) =>
                    meta.worktree?.path === worktree.path ||
                    meta.worktree?.branch === worktree.branch,
            );
            const liveBusy = this.#app
                .busyConversations()
                .some((cid) => inWorktree(worktree, this.#app.cwdOf(cid)));

            if (ownedBySession || ownedByDeleted || liveBusy) {
                await this.#app.peerMutations.admission
                    .clearStagedWorktree(stagedName)
                    .catch(() => undefined);

                return false;
            }

            const check = () => {
                const safety = this.#app.peerWorktreeDestinationSafety();

                if (!safety.safe) {
                    fail(
                        "STORAGE_DAMAGED",
                        503,
                        "Worktree destination safety cannot be guaranteed.",
                    );
                }

                if (
                    !isSafePeerWorktreeBranch(worktree.branch) ||
                    !stagedName.startsWith("peer-") ||
                    basename(worktree.path) !== stagedName ||
                    worktree.path !== join(safety.root, stagedName)
                ) {
                    fail(
                        "FOLDER_FORBIDDEN",
                        403,
                        "Worktree path or branch is outside the managed peer worktree namespace.",
                    );
                }

                const existingStat = lstatSync(worktree.path, { throwIfNoEntry: false });

                if (existingStat !== undefined) {
                    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
                        fail(
                            "STORAGE_DAMAGED",
                            503,
                            "Managed worktree destination is not a real directory.",
                        );
                    }

                    const verified = this.#app.managedStorage.folder("worktrees", stagedName);

                    if (verified !== worktree.path) {
                        fail(
                            "STORAGE_DAMAGED",
                            503,
                            "Managed worktree directory could not be verified.",
                        );
                    }
                }
            };

            try {
                await discardWorktree(worktree, check, { hardened: true });
            } catch (error) {
                const stillPresent =
                    lstatSync(worktree.path, { throwIfNoEntry: false }) !== undefined;
                const missingBranchOnly =
                    !stillPresent && error instanceof GitError && /not found/i.test(error.message);

                if (!missingBranchOnly) {
                    throw error;
                }
            }

            await this.#app.peerMutations.admission
                .clearStagedWorktree(stagedName)
                .catch(() => undefined);

            return true;
        } catch {
            // Leave staged record intact and never delete unverified/foreign destinations.
            return false;
        }
    }

    async #admitTransferInternal(
        caller: ValidatedTransferCaller,
        request: PeerTransferWireRequest,
        parsedKey: ParsedPeerOperationKey,
        durableKey: string,
        intentHash: string,
        signal: AbortSignal | undefined,
    ): Promise<PeerTransferAdmissionOutcome> {
        signal?.throwIfAborted();

        // Step 1: Verify live authority before reading durable state or touching Git.
        const preflightPrincipal = this.#verifyLiveTransferPrincipalSync(caller).principal;
        const [admissionSnap, sessionsSnap, deletedSnap] = await Promise.all([
            this.#app.harness.snapshot(PeerAdmissionDoc, context),
            this.#app.harness.snapshot(SessionsDoc, context),
            this.#app.harness.snapshot(DeletedDoc, context),
        ]);
        const preflightNowMs = Math.max(
            admissionSnap?.monotoneNowMs ?? 0,
            assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
        );

        if (parsedKey.issuedAtMs > preflightNowMs + this.#futureSkewMs) {
            fail("CLOCK_SKEW", 401, "Operation key timestamp is too far in the future.");
        }

        const existingLinkState =
            admissionSnap !== undefined && Object.hasOwn(admissionSnap.links, caller.linkId)
                ? admissionSnap.links[caller.linkId]
                : undefined;
        const minIssuedAtMs = existingLinkState?.minIssuedAtMs ?? 0;
        const existingReceipt =
            existingLinkState === undefined
                ? undefined
                : Object.hasOwn(existingLinkState.receipts, durableKey)
                  ? existingLinkState.receipts[durableKey]
                  : Object.hasOwn(existingLinkState.stopReceipts, durableKey)
                    ? existingLinkState.stopReceipts[durableKey]
                    : undefined;

        if (existingReceipt !== undefined) {
            const replayed = this.#verifyExistingReceiptForReplaySync(
                preflightPrincipal,
                caller,
                parsedKey,
                intentHash,
                preflightNowMs,
                minIssuedAtMs,
                existingReceipt,
                sessionsSnap?.items,
                deletedSnap?.items,
            );

            return {
                status: "replayed",
                result: replayed,
                principal: preflightPrincipal,
                effectiveNowMs: preflightNowMs,
            };
        }

        // Step 2: Verify full live grants, key window, spend cap, hourly start limit, and receipt
        // capacity BEFORE touching Git or creating any worktree.
        const verifiedGrants = this.#verifyLiveTransferGrantsSync(caller, request);

        if (
            isKeyRetired(
                parsedKey.issuedAtMs,
                preflightNowMs,
                minIssuedAtMs,
                this.#operationKeyWindowMs,
            )
        ) {
            fail(
                "OPERATION_KEY_EXPIRED",
                409,
                "Operation key is retired or outside the allowed server time window.",
            );
        }

        if (verifiedGrants.principal.ceiling.maxSpendUsd !== null) {
            const spendDoc = await this.#app.harness.snapshot(SpendDoc, context);
            const peerSpentUsd =
                spendDoc === undefined
                    ? 0
                    : this.#app.spend.effectivePersonSpentInTx(
                          spendDoc,
                          verifiedGrants.principal.id,
                      );

            if (!Number.isFinite(peerSpentUsd) || peerSpentUsd < 0) {
                fail("STORAGE_DAMAGED", 503, "Peer spend accounting state is invalid.");
            }

            if (peerSpentUsd >= verifiedGrants.principal.ceiling.maxSpendUsd) {
                fail("SPEND_LIMIT_EXCEEDED", 409, "Peer link has reached its spend limit.");
            }
        }

        if (existingLinkState !== undefined) {
            const recentStarts = pruneSlidingHour(
                existingLinkState.startTimestampsMs,
                preflightNowMs,
            );

            if (
                verifiedGrants.principal.ceiling.maxStartsPerHour !== null &&
                recentStarts.length >= verifiedGrants.principal.ceiling.maxStartsPerHour
            ) {
                fail("RATE_LIMITED", 429, "Peer link exceeded its hourly session start limit.");
            }

            let activeReceiptCount = 0;

            for (const receipt of Object.values(existingLinkState.receipts)) {
                if (
                    receipt.status === "pending" ||
                    !isKeyRetired(
                        receipt.issuedAtMs,
                        preflightNowMs,
                        minIssuedAtMs,
                        this.#operationKeyWindowMs,
                    )
                ) {
                    activeReceiptCount += 1;
                }
            }

            if (activeReceiptCount >= this.#maxReceiptsPerLink) {
                fail("RECEIPT_CAPACITY", 503, "Peer operation receipt store is at capacity.");
            }
        }

        // Step 3: When Git state is included, create a private B-managed worktree at exact
        // `headSha`, apply the patch cleanly with hardened flags, and run independent post-apply
        // tree + secret verification BEFORE committing any session.
        let createdWorktree: Worktree | undefined;
        let stagedName: string | undefined;
        let stagedPath: string | undefined;
        let attached = false;

        try {
            if (request.payload.git !== null) {
                signal?.throwIfAborted();

                const gitState = request.payload.git;
                const repoRoot = verifiedGrants.canonicalFolder;
                const safety = this.#app.peerWorktreeDestinationSafety();

                if (!safety.safe) {
                    fail(
                        "STORAGE_DAMAGED",
                        503,
                        "Worktree destination safety cannot be guaranteed on this server.",
                    );
                }

                const driverFlags = await disableGitDriverFlags(repoRoot);

                signal?.throwIfAborted();

                try {
                    await git(
                        repoRoot,
                        [...driverFlags, "cat-file", "-e", `${gitState.headSha}^{commit}`],
                        {
                            hardened: true,
                            timeoutMs: DRIVER_CONFIG_TIMEOUT_MS,
                        },
                    );
                } catch {
                    fail(
                        "TRANSFER_COMMIT_MISSING",
                        409,
                        "Expected Git commit is not locally present on this peer.",
                    );
                }

                const slug =
                    (request.payload.title || request.folder || "session")
                        .toLowerCase()
                        .replace(/[^a-z0-9]+/g, "-")
                        .replace(/^-+|-+$/g, "")
                        .slice(0, 28) || "session";
                const name = `peer-move-${slug}-${randomUUID().slice(0, 8)}`;
                const branch = `pocket/${name}`;
                const targetPath = join(safety.root, name);

                stagedName = name;
                stagedPath = targetPath;

                await this.#app.peerMutations.admission.recordStagedWorktree({
                    name,
                    branch,
                    path: targetPath,
                    source: repoRoot,
                    linkId: caller.linkId,
                    durableKey,
                    createdAtMs: preflightNowMs,
                });

                let made: { worktree: Worktree; cwd: string; skipped: string[] };

                try {
                    made = await createWorktree(
                        repoRoot,
                        safety.root,
                        slug,
                        {
                            root: () => {
                                const liveSafety = this.#app.peerWorktreeDestinationSafety();

                                if (!liveSafety.safe) {
                                    fail(
                                        "STORAGE_DAMAGED",
                                        503,
                                        "Worktree destination safety cannot be guaranteed on this server.",
                                    );
                                }
                            },
                            created: (wt) => {
                                this.#app.managedStorage.recordWorktree(basename(wt.path));
                                this.#app.verifyPeerWorktreeFolder(wt);
                            },
                            check: (wt) => {
                                this.#app.verifyPeerWorktreeFolder(wt);
                            },
                        },
                        {
                            requireRepoRoot: true,
                            hardened: true,
                            cleanFromHead: true,
                            privateMode: true,
                            name,
                            branch,
                            startPoint: gitState.headSha,
                        },
                    );
                } catch (error) {
                    const preExistingForeign = error instanceof HttpError && error.status === 409;

                    if (
                        preExistingForeign ||
                        lstatSync(targetPath, { throwIfNoEntry: false }) === undefined
                    ) {
                        await this.#app.peerMutations.admission
                            .clearStagedWorktree(name)
                            .catch(() => undefined);
                    }

                    if (error instanceof PeerProtocolError) {
                        throw error;
                    }

                    if (error instanceof HttpError && error.status === 400) {
                        fail(
                            "FOLDER_FORBIDDEN",
                            403,
                            "Selected folder cannot create a Git worktree on this server.",
                        );
                    }

                    fail(
                        "STORAGE_DAMAGED",
                        503,
                        "Git worktree could not be created on this server.",
                    );
                }

                createdWorktree = made.worktree;

                if (this.#afterWorktreeCreate !== undefined) {
                    await this.#afterWorktreeCreate(createdWorktree);
                }

                signal?.throwIfAborted();

                if (gitState.diffPatch !== "") {
                    for (const changedFile of gitState.changedFiles) {
                        assertSafePreApplyPathComponents(createdWorktree.path, changedFile.path);
                    }

                    try {
                        await git(
                            createdWorktree.path,
                            [
                                ...driverFlags,
                                "apply",
                                "--check",
                                "--index",
                                "--whitespace=nowarn",
                                "-",
                            ],
                            {
                                hardened: true,
                                timeoutMs: GIT_APPLY_TIMEOUT_MS,
                                input: gitState.diffPatch,
                            },
                        );
                        await git(
                            createdWorktree.path,
                            [...driverFlags, "apply", "--index", "--whitespace=nowarn", "-"],
                            {
                                hardened: true,
                                timeoutMs: GIT_APPLY_TIMEOUT_MS,
                                input: gitState.diffPatch,
                            },
                        );
                    } catch {
                        fail(
                            "TRANSFER_PATCH_REJECTED",
                            409,
                            "Transfer Git patch could not be applied cleanly onto the expected commit.",
                        );
                    }
                }

                await this.#verifyPostApplyWorktree(
                    createdWorktree.path,
                    repoRoot,
                    driverFlags,
                    gitState,
                    signal,
                );
            }

            signal?.throwIfAborted();

            if (this.#beforeCommit !== undefined) {
                await this.#beforeCommit(createdWorktree);
            }

            signal?.throwIfAborted();

            // Step 4: Single atomic commit creating the idle `peerOrigin` session, importing
            // fenced non-executable history context, clearing `stagedWorktrees`, and recording
            // the compact durable receipt.
            const committed = await this.#app.harness.commit(async (tx) => {
                const { principal: txPrincipal } = this.#verifyLiveTransferPrincipalSync(caller);
                const admissionDoc = await tx.doc(PeerAdmissionDoc);
                const sessionsDoc = await tx.doc(SessionsDoc);
                const deletedDoc = await tx.doc(DeletedDoc);
                const effectiveNowMs = Math.max(
                    admissionDoc.monotoneNowMs,
                    assertSafeNonNegativeInt(this.#clock.now(), "Timestamp"),
                );

                if (parsedKey.issuedAtMs > effectiveNowMs + this.#futureSkewMs) {
                    fail("CLOCK_SKEW", 401, "Operation key timestamp is too far in the future.");
                }

                const existingTxLink = Object.hasOwn(admissionDoc.links, caller.linkId)
                    ? admissionDoc.links[caller.linkId]
                    : undefined;
                const txMinIssuedAtMs = existingTxLink?.minIssuedAtMs ?? 0;
                const existingTxReceipt =
                    existingTxLink === undefined
                        ? undefined
                        : Object.hasOwn(existingTxLink.receipts, durableKey)
                          ? existingTxLink.receipts[durableKey]
                          : Object.hasOwn(existingTxLink.stopReceipts, durableKey)
                            ? existingTxLink.stopReceipts[durableKey]
                            : undefined;

                if (existingTxReceipt !== undefined) {
                    const replayed = this.#verifyExistingReceiptForReplaySync(
                        txPrincipal,
                        caller,
                        parsedKey,
                        intentHash,
                        effectiveNowMs,
                        txMinIssuedAtMs,
                        existingTxReceipt,
                        sessionsDoc.items,
                        deletedDoc.items,
                    );
                    const finalPrincipal = this.#verifyLiveTransferPrincipalSync(caller).principal;

                    return {
                        status: "replayed" as const,
                        result: replayed,
                        principal: finalPrincipal,
                        effectiveNowMs,
                    };
                }

                const liveGrants = this.#verifyLiveTransferGrantsSync(caller, request);

                if (
                    isKeyRetired(
                        parsedKey.issuedAtMs,
                        effectiveNowMs,
                        txMinIssuedAtMs,
                        this.#operationKeyWindowMs,
                    )
                ) {
                    fail(
                        "OPERATION_KEY_EXPIRED",
                        409,
                        "Operation key is retired or outside the allowed server time window.",
                    );
                }

                if (liveGrants.principal.ceiling.maxSpendUsd !== null) {
                    const spendDoc = await tx.doc(SpendDoc);
                    const durableUsd = Object.hasOwn(spendDoc.people, liveGrants.principal.id)
                        ? spendDoc.people[liveGrants.principal.id]!
                        : 0;
                    const peerSpentUsd = this.#app.spend.effectivePersonSpentInTx(
                        spendDoc,
                        liveGrants.principal.id,
                    );

                    if (
                        !Number.isFinite(durableUsd) ||
                        durableUsd < 0 ||
                        !Number.isFinite(peerSpentUsd) ||
                        peerSpentUsd < 0
                    ) {
                        fail("STORAGE_DAMAGED", 503, "Peer spend accounting state is invalid.");
                    }

                    if (peerSpentUsd >= liveGrants.principal.ceiling.maxSpendUsd) {
                        fail("SPEND_LIMIT_EXCEEDED", 409, "Peer link has reached its spend limit.");
                    }
                }

                const linkState = ensureLinkState(admissionDoc, caller.linkId);

                admissionDoc.monotoneNowMs = effectiveNowMs;
                pruneRetiredReceiptsMap(
                    linkState.receipts,
                    effectiveNowMs,
                    linkState.minIssuedAtMs,
                    this.#operationKeyWindowMs,
                );
                pruneRetiredReceiptsMap(
                    linkState.stopReceipts,
                    effectiveNowMs,
                    linkState.minIssuedAtMs,
                    this.#operationKeyWindowMs,
                );

                if (Object.keys(linkState.receipts).length >= this.#maxReceiptsPerLink) {
                    fail("RECEIPT_CAPACITY", 503, "Peer operation receipt store is at capacity.");
                }

                linkState.startTimestampsMs = pruneSlidingHour(
                    linkState.startTimestampsMs,
                    effectiveNowMs,
                );

                if (
                    liveGrants.principal.ceiling.maxStartsPerHour !== null &&
                    linkState.startTimestampsMs.length >=
                        liveGrants.principal.ceiling.maxStartsPerHour
                ) {
                    fail("RATE_LIMITED", 429, "Peer link exceeded its hourly session start limit.");
                }

                let sessionCwd = liveGrants.canonicalFolder;
                let worktreeRecord: Worktree | undefined;

                if (request.payload.git !== null) {
                    if (createdWorktree === undefined || stagedName === undefined) {
                        fail(
                            "STORAGE_DAMAGED",
                            503,
                            "Staged Git worktree is missing for transfer commit.",
                        );
                    }

                    if (
                        createdWorktree.source !== liveGrants.canonicalFolder ||
                        !isSafePeerWorktreeBranch(createdWorktree.branch)
                    ) {
                        fail(
                            "FOLDER_FORBIDDEN",
                            403,
                            "Staged Git worktree does not match the pinned repository root.",
                        );
                    }

                    sessionCwd = this.#app.verifyPeerWorktreeFolder(createdWorktree);
                    worktreeRecord = createdWorktree;
                }

                const model = liveGrants.model;
                const thinkingLevel = clampThinkingLevel(model, request.thinking ?? "off");
                const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
                const agent = await tx.doc(AgentDoc, created.id);

                agent.cwd = sessionCwd;
                agent.model = { provider: model.provider, modelId: model.id };
                agent.thinkingLevel = thinkingLevel;

                const authors = await tx.doc(AuthorsDoc, created.id);

                await tx.doc(ArtifactsDoc, created.id);
                await tx.doc(SubagentsDoc, created.id);

                const redactedTitle = oneLine(
                    this.#app.hidden.replace(request.payload.title, created.id),
                );
                const title = redactedTitle || oneLine(request.payload.title);
                const peerOrigin = createPeerOrigin(liveGrants.principal.linkId);

                sessionsDoc.items[String(created.id)] = {
                    cwd: sessionCwd,
                    createdAt: effectiveNowMs,
                    updatedAt: effectiveNowMs,
                    createdBy: liveGrants.principal.id,
                    peerOrigin: { ...peerOrigin },
                    ...(title === "" ? {} : { title }),
                    ...(worktreeRecord === undefined ? {} : { worktree: worktreeRecord }),
                };

                if (stagedName !== undefined && admissionDoc.stagedWorktrees !== undefined) {
                    if (Object.hasOwn(admissionDoc.stagedWorktrees, stagedName)) {
                        delete admissionDoc.stagedWorktrees[stagedName];

                        if (Object.keys(admissionDoc.stagedWorktrees).length === 0) {
                            delete admissionDoc.stagedWorktrees;
                        }
                    }
                }

                // Import safe history strictly as non-executable context (NEVER call
                // `conversation.admit`, NEVER touch `InboxDoc` or `PeerQueueDoc`).
                const displayName = peerDisplayName(liveGrants.principal);
                const safeMachine = attribute(displayName);
                const entryCount = request.payload.entries.length;
                const entryNoun = entryCount === 1 ? "message" : "messages";
                const noteText =
                    worktreeRecord === undefined
                        ? `Transferred idle session context from ${displayName} (${entryCount} imported ${entryNoun}). History below is read-only imported context; wait for a new message before acting.`
                        : `Transferred idle session context from ${displayName} (${entryCount} imported ${entryNoun}) in isolated worktree branch ${worktreeRecord.branch} based on ${request.payload.git!.headSha.slice(0, 12)} (source branch ${request.payload.git!.branch}). History below is read-only imported context; wait for a new message before acting.`;

                await tx.appendEntry(created.id, {
                    kind: NOTE_ENTRY,
                    data: {
                        name: displayName,
                        by: liveGrants.principal.id,
                        text: noteText,
                    },
                    model: [
                        {
                            role: "user",
                            content: [{ type: "text", text: `[note] ${noteText}` }],
                            timestamp: effectiveNowMs,
                        },
                    ],
                });

                for (const entry of request.payload.entries) {
                    const redacted = this.#app.hidden.replace(entry.text, created.id);
                    const safeText = defangTransferredHistoryText(redacted);
                    const timestamp = entry.at ?? effectiveNowMs;

                    if (entry.role === "user") {
                        const wrapped = `<peer-transferred-history role="user" from="${safeMachine}">\n${safeText}\n</peer-transferred-history>`;
                        const written = await tx.appendEntry(UserEntry, created.id, {
                            model: [
                                {
                                    role: "user",
                                    content: [{ type: "text", text: wrapped }],
                                    timestamp,
                                },
                            ],
                        });

                        authors.entries[String(written.id)] = liveGrants.principal.id;
                    } else {
                        const wrapped = `<peer-transferred-history role="assistant" from="${safeMachine}">\n${safeText}\n</peer-transferred-history>`;

                        await tx.appendEntry(AssistantEntry, created.id, {
                            model: [
                                {
                                    role: "assistant",
                                    content: [{ type: "text", text: wrapped }],
                                    api: model.api,
                                    provider: model.provider,
                                    model: model.id,
                                    usage: {
                                        input: 0,
                                        output: 0,
                                        cacheRead: 0,
                                        cacheWrite: 0,
                                        totalTokens: 0,
                                        cost: {
                                            input: 0,
                                            output: 0,
                                            cacheRead: 0,
                                            cacheWrite: 0,
                                            total: 0,
                                        },
                                    },
                                    stopReason: "stop",
                                    timestamp,
                                },
                            ],
                        });
                    }
                }

                const worktreeBranch = worktreeRecord?.branch;
                const result: PeerTransferReceiptResult = {
                    op: "transfer",
                    sessionId: Number(created.id),
                    importedEntries: request.payload.entries.length,
                    ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
                };

                linkState.receipts[durableKey] = {
                    op: "transfer",
                    role: "person",
                    targetSessionId: Number(created.id),
                    issuedAtMs: parsedKey.issuedAtMs,
                    acceptedAtMs: effectiveNowMs,
                    intentHash,
                    status: "completed",
                    result,
                };
                linkState.startTimestampsMs.push(effectiveNowMs);
                linkState.accounting.startsTotal += 1;
                linkState.accounting.transfersTotal =
                    (linkState.accounting.transfersTotal ?? 0) + 1;
                linkState.accounting.lastAdmittedAtMs = effectiveNowMs;

                // Final synchronous live authority recheck after the last `await` before commit.
                const finalGrants = this.#verifyLiveTransferGrantsSync(caller, request);

                return {
                    status: "executed" as const,
                    result: cloneTransferResult(result),
                    principal: finalGrants.principal,
                    effectiveNowMs,
                };
            }, context);

            if (createdWorktree !== undefined && committed.status === "executed") {
                const postSessions = await this.#app.harness.snapshot(SessionsDoc, context);
                const targetMeta = postSessions?.items[String(committed.result.sessionId)];

                if (targetMeta?.worktree?.path === createdWorktree.path) {
                    attached = true;
                }
            }

            // Post-commit synchronous live authority + session fence check.
            const postPrincipal = this.#verifyLiveTransferPrincipalSync(caller).principal;
            const liveSubject = this.#app.peerSessionSubject(
                committed.result.sessionId as unknown as ConversationId,
            );

            assertPeerIncomingOperationAccess({
                principal: postPrincipal,
                role: caller.role,
                operation: "start",
                subject: liveSubject,
            });

            return {
                status: committed.status,
                result: committed.result,
                principal: postPrincipal,
                effectiveNowMs: committed.effectiveNowMs,
            };
        } finally {
            if (createdWorktree !== undefined && !attached && stagedName !== undefined) {
                await this.#discardUnattachedWorktree(createdWorktree, stagedName);
            } else if (
                createdWorktree === undefined &&
                stagedName !== undefined &&
                stagedPath !== undefined &&
                lstatSync(stagedPath, { throwIfNoEntry: false }) === undefined
            ) {
                await this.#app.peerMutations.admission
                    .clearStagedWorktree(stagedName)
                    .catch(() => undefined);
            }
        }
    }
}
