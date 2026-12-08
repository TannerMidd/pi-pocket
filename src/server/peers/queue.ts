/**
 * Serialized durable peer-only input queue and payer-boundary helpers (M3 slice 3b.2b fix).
 *
 * Security invariants:
 * - Peer inputs NEVER share Pi Durable's `InboxDoc` or a `GenerationTask` run with a local
 *   household payer or a different peer link, even under `followUpMode: "all"` / `steeringMode: "all"`.
 * - Each queued peer input carries a real Pi Durable `SubmissionRecord` (`status: "queued"`) and
 *   lives in conversation-scoped `PeerQueueDoc` (`fork: "initial"`), drained by the durable
 *   background task `pocket.peer-queue` one peer link authority at a time.
 * - Same-link consecutive queued inputs preserve same-payer batching when the conversation's queue
 *   mode is `"all"`, while stopping strictly before any different `linkId`.
 * - Before placing any queued peer input, `pocket.peer-queue` atomically re-verifies live peer
 *   enablement, pinned `callerPeerId`, scope, session fence, non-workspace/non-PiP/non-deleted
 *   status, allowed model, Take Turns, and B-observed effective spend. Ineligible or over-cap items
 *   are settled `unanswered` (`aborted`) under their own identity without touching unrelated local
 *   or other-link work.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type AfterToolsDecision,
    AgentDoc,
    type ConversationId,
    defineTask,
    type EntryDraft,
    type EntryId,
    GenerationTask,
    InboxDoc,
    LiveDoc,
    type LiveState,
    type SubmissionId,
    type SubmissionRecord,
    type Task,
    type TaskId,
    type ToolControl,
    type Tx,
    UserEntry,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import {
    DeletedDoc,
    PeerQueueDoc,
    type PeerQueuedItem,
    type PeerSandboxBinding,
    SessionsDoc,
    SpendDoc,
    TurnsDoc,
} from "../docs.ts";
import { type PeerRequestOp, requestPerson } from "../requests.ts";
import { canRequeue } from "../resend.ts";
import {
    createPeerPrincipal,
    evaluatePeerIncomingOperationAccess,
    resolvePeerAllowedModels,
} from "./fence.ts";
import { type PeerId, peerIdsEqual } from "./identity.ts";
import type { PeerCallerRole } from "./wire.ts";
import {
    DEFAULT_MAX_PEER_QUEUE_BATCH_SCAN,
    DEFAULT_MAX_PEER_QUEUE_BYTES_PER_CONVERSATION,
    DEFAULT_MAX_PEER_QUEUE_BYTES_PER_LINK,
    DEFAULT_MAX_PEER_QUEUE_ITEMS_PER_CONVERSATION,
    DEFAULT_MAX_PEER_QUEUE_ITEMS_PER_LINK,
    PeerProtocolError,
} from "./limits.ts";

const context = BACKGROUND_CONTEXT;

export type PeerQueueTask = Task<null, { phase: "drain" }, null, object>;

export type PeerSteerTaskInput = {
    readonly generationTaskId: number;
};

export type PeerSteerTask = Task<
    PeerSteerTaskInput,
    { phase: "apply" },
    AfterToolsDecision,
    object
>;

/** Verified live single-link peer run proven from durable submission records. */
export interface VerifiedActivePeerRun {
    readonly taskId: number;
    readonly linkId: string;
    readonly principalId: string;
    readonly callerPeerId: PeerId;
    readonly role: PeerCallerRole;
    readonly ops: readonly PeerRequestOp[];
}

/** Bounded durable peer queue caps per conversation, per link, and per courier batch scan. */
export interface PeerQueueLimits {
    readonly maxItemsPerConversation: number;
    readonly maxItemsPerLink: number;
    readonly maxBytesPerConversation: number;
    readonly maxBytesPerLink: number;
    readonly maxBatchScan: number;
}

export const DEFAULT_PEER_QUEUE_LIMITS: PeerQueueLimits = Object.freeze({
    maxItemsPerConversation: DEFAULT_MAX_PEER_QUEUE_ITEMS_PER_CONVERSATION,
    maxItemsPerLink: DEFAULT_MAX_PEER_QUEUE_ITEMS_PER_LINK,
    maxBytesPerConversation: DEFAULT_MAX_PEER_QUEUE_BYTES_PER_CONVERSATION,
    maxBytesPerLink: DEFAULT_MAX_PEER_QUEUE_BYTES_PER_LINK,
    maxBatchScan: DEFAULT_MAX_PEER_QUEUE_BATCH_SCAN,
});

function clampPositiveInt(value: number | undefined, fallback: number, max: number): number {
    if (value === undefined || !Number.isSafeInteger(value) || value < 1) {
        return fallback;
    }

    return Math.min(value, max);
}

/** Resolve bounded peer queue limits (overrides can only narrow below the protocol defaults). */
export function resolvePeerQueueLimits(overrides?: Partial<PeerQueueLimits>): PeerQueueLimits {
    if (overrides === undefined) {
        return DEFAULT_PEER_QUEUE_LIMITS;
    }

    const maxItemsPerConversation = clampPositiveInt(
        overrides.maxItemsPerConversation,
        DEFAULT_MAX_PEER_QUEUE_ITEMS_PER_CONVERSATION,
        DEFAULT_MAX_PEER_QUEUE_ITEMS_PER_CONVERSATION,
    );
    const maxItemsPerLink = Math.min(
        clampPositiveInt(
            overrides.maxItemsPerLink,
            DEFAULT_MAX_PEER_QUEUE_ITEMS_PER_LINK,
            DEFAULT_MAX_PEER_QUEUE_ITEMS_PER_LINK,
        ),
        maxItemsPerConversation,
    );
    const maxBytesPerConversation = clampPositiveInt(
        overrides.maxBytesPerConversation,
        DEFAULT_MAX_PEER_QUEUE_BYTES_PER_CONVERSATION,
        DEFAULT_MAX_PEER_QUEUE_BYTES_PER_CONVERSATION,
    );
    const maxBytesPerLink = Math.min(
        clampPositiveInt(
            overrides.maxBytesPerLink,
            DEFAULT_MAX_PEER_QUEUE_BYTES_PER_LINK,
            DEFAULT_MAX_PEER_QUEUE_BYTES_PER_LINK,
        ),
        maxBytesPerConversation,
    );
    const maxBatchScan = clampPositiveInt(
        overrides.maxBatchScan,
        DEFAULT_MAX_PEER_QUEUE_BATCH_SCAN,
        DEFAULT_MAX_PEER_QUEUE_BATCH_SCAN,
    );

    return Object.freeze({
        maxItemsPerConversation,
        maxItemsPerLink,
        maxBytesPerConversation,
        maxBytesPerLink,
        maxBatchScan,
    });
}

/** Whether `run` belongs to any peer principal (`peer:<linkId>`), verified from durable submissions. */
export async function isPeerRunInTx(tx: Tx, run: LiveState["run"]): Promise<boolean> {
    if (run === undefined) {
        return false;
    }

    for (const submissionId of run.inputs) {
        const record = await tx.submission(submissionId);

        if (requestPerson(record?.requestId)?.peer === true) {
            return true;
        }
    }

    return false;
}

function safePeerIdsEqual(a: string, b: PeerId): boolean {
    try {
        return peerIdsEqual(a as PeerId, b);
    } catch {
        return false;
    }
}

/**
 * Strictly verify inside `tx` that `run` is a live `GenerationTask` whose EVERY active input is a
 * placed `input` submission in `cid` attributable to ONE single live pinned incoming peer link.
 * Fails closed on empty inputs, missing/legacy/local/non-input/settled submissions, mixed links,
 * `afterRun`/`yield` states, stale/terminal/replaced tasks, disabled peers, faulted storage, or
 * peer identity mismatch. Must be called BEFORE the transaction's first table write.
 */
export async function verifyExclusivePeerRunInTx(
    tx: Tx,
    app: PocketApp,
    cid: ConversationId,
    run: LiveState["run"],
    options: {
        readonly expected?: {
            readonly linkId: string;
            readonly principalId: string;
            readonly callerPeerId: string;
            readonly role?: PeerCallerRole;
        };
        readonly requireAfterToolsPhase?: boolean;
    } = {},
): Promise<VerifiedActivePeerRun | undefined> {
    if (
        run === undefined ||
        run.inputs.length === 0 ||
        run.afterRun !== undefined ||
        run.yield !== undefined
    ) {
        return undefined;
    }

    if (!app.peersEnabled) {
        return undefined;
    }

    const service = app.peerService();

    if (service === undefined || service.storageFaulted) {
        return undefined;
    }

    const activeTask = await tx.task(run.taskId);

    if (activeTask === undefined || activeTask.kind !== GenerationTask.definition.name) {
        return undefined;
    }

    if (options.requireAfterToolsPhase === true) {
        const checkpoint = activeTask.state.checkpoint as { phase?: unknown } | undefined;

        if (activeTask.state.status !== "waiting" || checkpoint?.phase !== "afterTools") {
            return undefined;
        }
    } else if (activeTask.state.status === "terminal") {
        return undefined;
    }

    let activeLinkId: string | undefined;
    let activePrincipalId: string | undefined;
    let activeRole: PeerCallerRole | undefined;
    const ops = new Set<PeerRequestOp>();

    for (const submissionId of run.inputs) {
        const record = await tx.submission(submissionId);

        if (
            record === undefined ||
            record.conversationId !== cid ||
            record.type !== "input" ||
            record.status !== "placed"
        ) {
            return undefined;
        }

        const person = requestPerson(record.requestId);

        if (person === undefined || person.peer !== true) {
            return undefined;
        }

        if (activeLinkId === undefined) {
            activeLinkId = person.linkId;
            activePrincipalId = person.userId;
            activeRole = person.peerRole;
        } else if (
            person.linkId !== activeLinkId ||
            person.userId !== activePrincipalId ||
            person.peerRole !== activeRole
        ) {
            return undefined;
        }

        ops.add(person.peerOp);
    }

    if (activeLinkId === undefined || activePrincipalId === undefined || activeRole === undefined) {
        return undefined;
    }

    if (
        options.expected !== undefined &&
        (activeLinkId !== options.expected.linkId ||
            activePrincipalId !== options.expected.principalId ||
            (options.expected.role !== undefined && activeRole !== options.expected.role))
    ) {
        return undefined;
    }

    const link = service.getIncomingLink(activeLinkId);

    if (link === undefined) {
        return undefined;
    }

    if (
        options.expected !== undefined &&
        !safePeerIdsEqual(options.expected.callerPeerId, link.peerId)
    ) {
        return undefined;
    }

    return {
        taskId: Number(run.taskId),
        linkId: activeLinkId,
        principalId: activePrincipalId,
        callerPeerId: link.peerId,
        role: activeRole,
        ops: [...ops],
    };
}

/** Whether a background `pocket.peer-queue` courier task is still live and able to drain items. */
export async function isPeerQueueCourierWorking(
    tx: Tx,
    courierTaskId: number | undefined,
): Promise<boolean> {
    if (courierTaskId === undefined) {
        return false;
    }

    const status = (await tx.task(courierTaskId as unknown as TaskId))?.state.status;

    return (
        status === "pending" ||
        status === "running" ||
        status === "waiting" ||
        status === "sleeping"
    );
}

/**
 * Append a peer input onto the conversation's serialized `PeerQueueDoc` line with a real durable
 * Pi Durable `SubmissionRecord` (`status: "queued"`) and ensure the background courier is live.
 * Enforces per-conversation and per-link item and byte caps BEFORE creating a submission or
 * mutating the queue so refused enqueues roll back cleanly without consuming receipts or dropping
 * accepted work. Callers must complete all table reads (including `isPeerQueueCourierWorking`)
 * before calling this.
 */
export async function enqueuePeerInputInTx(
    tx: Tx,
    cid: ConversationId,
    peerQueueTask: PeerQueueTask,
    item: Omit<PeerQueuedItem, "submissionId">,
    courierAlive: boolean,
    limits: PeerQueueLimits = DEFAULT_PEER_QUEUE_LIMITS,
): Promise<SubmissionId> {
    const queue = await tx.doc(PeerQueueDoc, cid);
    const incomingBytes = Buffer.byteLength(item.content, "utf8");
    let totalBytes = 0;
    let linkItems = 0;
    let linkBytes = 0;

    for (const existing of queue.items) {
        const bytes = Buffer.byteLength(existing.content, "utf8");

        totalBytes += bytes;

        if (existing.linkId === item.linkId) {
            linkItems += 1;
            linkBytes += bytes;
        }
    }

    if (queue.items.length >= limits.maxItemsPerConversation) {
        throw new PeerProtocolError(
            "QUEUE_CAPACITY",
            429,
            "Session peer message queue is at item capacity.",
        );
    }

    if (linkItems >= limits.maxItemsPerLink) {
        throw new PeerProtocolError(
            "QUEUE_CAPACITY",
            429,
            "Peer link message queue is at item capacity for this session.",
        );
    }

    if (totalBytes + incomingBytes > limits.maxBytesPerConversation) {
        throw new PeerProtocolError(
            "QUEUE_CAPACITY",
            429,
            "Session peer message queue is at byte capacity.",
        );
    }

    if (linkBytes + incomingBytes > limits.maxBytesPerLink) {
        throw new PeerProtocolError(
            "QUEUE_CAPACITY",
            429,
            "Peer link message queue is at byte capacity for this session.",
        );
    }

    const created = await tx.createSubmission({
        conversationId: cid,
        requestId: item.requestId,
        type: "input",
        status: "queued",
    });

    queue.items.push({
        ...item,
        submissionId: Number(created.id),
    });

    if (!courierAlive) {
        const courierId = await tx.createTask(peerQueueTask, null, {
            ownership: { kind: "conversation" },
            background: true,
            conversationId: cid,
        });

        queue.courier = Number(courierId);
    }

    return created.id;
}

function isDeletedSession(
    deletedItems: Readonly<Record<string, { conversations: readonly number[] }>>,
    sessionId: number,
): boolean {
    if (Object.hasOwn(deletedItems, String(sessionId))) {
        return true;
    }

    return Object.values(deletedItems).some((record) => record.conversations.includes(sessionId));
}

function readQueueModes(app: PocketApp): {
    steeringMode: "all" | "one-at-a-time";
    followUpMode: "all" | "one-at-a-time";
} {
    let steeringMode: "all" | "one-at-a-time" = "all";
    let followUpMode: "all" | "one-at-a-time" = "all";

    try {
        const current = app.settings.getSettings();

        if (current.steeringMode === "one-at-a-time" || current.steeringMode === "all") {
            steeringMode = current.steeringMode;
        }

        if (current.followUpMode === "one-at-a-time" || current.followUpMode === "all") {
            followUpMode = current.followUpMode;
        }
    } catch {
        // Default to Pi Pocket's standard `"all"` queue modes when settings are unavailable.
    }

    return { steeringMode, followUpMode };
}

export interface PeerQueueAuthState {
    readonly sessions: Readonly<
        Record<
            string,
            {
                cwd?: string;
                pip?: string;
                peerOrigin?: { linkId: string; principalId: string };
                peerSandbox?: PeerSandboxBinding;
            }
        >
    >;
    readonly deleted: Readonly<Record<string, { conversations: readonly number[] }>>;
    readonly agent: { cwd?: string; model?: { provider: string; modelId: string } };
    readonly turns: { on?: boolean; driver?: string };
    readonly spendDoc: { people: Record<string, number> };
    readonly availableModels: readonly string[];
}

export function isPeerQueuedItemAuthorizedInTx(
    app: PocketApp,
    cid: ConversationId,
    item: PeerQueuedItem,
    state: PeerQueueAuthState,
): boolean {
    if (!app.peersEnabled) {
        return false;
    }

    const service = app.peerService();

    if (service === undefined || service.storageFaulted) {
        return false;
    }

    const link = service.getIncomingLink(item.linkId);

    if (link === undefined) {
        return false;
    }

    try {
        if (!peerIdsEqual(link.peerId, item.callerPeerId as PeerId)) {
            return false;
        }
    } catch {
        return false;
    }

    const principal = createPeerPrincipal(link);
    const itemRole: PeerCallerRole = item.role ?? "person";

    if (principal.id !== item.principalId) {
        return false;
    }

    const sessionId = Number(cid);
    const sidStr = String(sessionId);
    const meta = Object.hasOwn(state.sessions, sidStr) ? state.sessions[sidStr] : undefined;
    const appSubject = app.peerSessionSubject(cid);
    const removed = appSubject.removed || isDeletedSession(state.deleted, sessionId);

    if (
        meta === undefined ||
        removed ||
        appSubject.isSubagentOrInternal ||
        appSubject.isPip ||
        meta.pip !== undefined
    ) {
        return false;
    }

    const metaCwd = typeof meta.cwd === "string" ? meta.cwd.trim() : "";
    const agentCwd = typeof state.agent.cwd === "string" ? state.agent.cwd.trim() : "";
    const isWorkspace =
        appSubject.isWorkspace ||
        (metaCwd !== "" && app.workspaceScheme(metaCwd) !== undefined) ||
        (agentCwd !== "" && app.workspaceScheme(agentCwd) !== undefined);
    const peerSandboxLinkId = isWorkspace
        ? app.verifyPeerSandboxSessionBinding(
              sessionId,
              {
                  cwd: metaCwd,
                  peerOrigin: meta.peerOrigin,
                  peerSandbox: meta.peerSandbox,
              },
              { metaCwd, agentCwd },
          )
        : undefined;

    if (
        isWorkspace &&
        (principal.ceiling.sandboxOnly !== true || peerSandboxLinkId !== principal.linkId)
    ) {
        return false;
    }

    if (
        principal.ceiling.sandboxOnly === true &&
        (!isWorkspace || peerSandboxLinkId !== principal.linkId)
    ) {
        return false;
    }

    const subject = {
        sessionId,
        exists: true,
        removed: false,
        isSubagentOrInternal: false,
        isPip: false,
        isWorkspace,
        peerOrigin: meta.peerOrigin,
        ...(peerSandboxLinkId === undefined ? {} : { peerSandboxLinkId }),
    };

    if (
        !evaluatePeerIncomingOperationAccess({
            principal,
            role: itemRole,
            operation: item.op,
            subject,
        }).allowed
    ) {
        return false;
    }

    const agentModel = state.agent.model;

    if (agentModel === undefined) {
        return false;
    }

    if (app.models.getModel(agentModel.provider, agentModel.modelId) === undefined) {
        return false;
    }

    const modelSpec = `${agentModel.provider}/${agentModel.modelId}`;

    if (!resolvePeerAllowedModels(principal.ceiling, state.availableModels).includes(modelSpec)) {
        return false;
    }

    if (state.turns.on === true && state.turns.driver !== item.principalId) {
        return false;
    }

    if (app.spend.heldBack(cid, item.principalId) !== undefined) {
        return false;
    }

    if (principal.ceiling.maxSpendUsd !== null) {
        const effective = app.spend.effectivePersonSpentInTx(state.spendDoc, item.principalId);

        if (effective >= principal.ceiling.maxSpendUsd) {
            return false;
        }
    }

    return true;
}

function extractToolControl(result: unknown): ToolControl | undefined {
    if (result === null || typeof result !== "object" || Array.isArray(result)) {
        return undefined;
    }

    const record = result as { kind?: unknown; control?: unknown };

    if (record.kind === "nested") {
        return undefined;
    }

    if (
        record.control === null ||
        typeof record.control !== "object" ||
        Array.isArray(record.control)
    ) {
        return undefined;
    }

    return record.control as ToolControl;
}

/**
 * Durable child task invoked by `pocket-core`'s `GenerationTask` `afterTools` hook to deliver
 * exact-task-scoped same-link peer steers at a verified safe post-tool boundary without ever
 * touching Pi Durable's shared `InboxDoc`.
 *
 * Security & safety invariants:
 * - Never injects if the tool round is terminating, performing a handoff reset, at `maxTurns`,
 *   racing a queued `InboxDoc` reset or foreign steer, or accompanied by another extension's
 *   `afterTools` hook (fails closed; steers remain safely in `PeerQueueDoc` for the courier).
 * - Atomically re-verifies inside `tx` that `live.run.taskId` matches the exact captured
 *   `generationTaskId` in `afterTools` phase, that EVERY active input in `live.run.inputs` belongs
 *   to that same live pinned incoming peer link, and that both the active run and each selected
 *   steer remain authorized under live scope, fence, model, workspace, Take Turns, and spend caps.
 * - Unauthorized/revoked steers targeting the task are pruned and settled `unanswered (aborted)`;
 *   eligible steers append `UserEntry`, call `tx.placeSubmission`, and join `live.run.inputs` so
 *   the next generation task receives them before the active run ends while preserving single-payer
 *   purity, Stop, revocation, restart recovery, and submission lifecycle.
 */
export function createPeerSteerTask(app: PocketApp): PeerSteerTask {
    return defineTask<PeerSteerTaskInput, { phase: "apply" }, AfterToolsDecision>({
        name: "pocket.peer-steer",
        version: 1,
        initial: () => ({ phase: "apply" }),
        phases: {
            apply: async (task, runtime, taskContext) => {
                const cid = runtime.conversationId;
                const targetTaskId = task.input.generationTaskId;
                const noop = () =>
                    runtime.commit(
                        () => ({
                            status: "terminal",
                            outcome: { status: "completed", result: {} },
                        }),
                        taskContext,
                    );

                if (!Number.isSafeInteger(targetTaskId) || targetTaskId < 1) {
                    await noop();

                    return;
                }

                // Off-line boundary checks: fail closed whenever endToolRound will NOT cleanly
                // hand over this same run to a successor GenerationTask in the current context.
                const liveSnapshot = await runtime.snapshot(LiveDoc, cid, taskContext);

                if (
                    liveSnapshot?.run === undefined ||
                    Number(liveSnapshot.run.taskId) !== targetTaskId ||
                    liveSnapshot.run.afterRun !== undefined ||
                    liveSnapshot.run.yield !== undefined
                ) {
                    await noop();

                    return;
                }

                const slots = liveSnapshot.tools ?? [];
                const toolTaskIds = slots.flatMap((slot) =>
                    slot.taskId === undefined ? [] : [slot.taskId],
                );
                const outcomes =
                    toolTaskIds.length === 0
                        ? []
                        : await runtime.outcomes(toolTaskIds, taskContext);
                const controls = new Map<TaskId, ToolControl | undefined>();

                toolTaskIds.forEach((id, index) => {
                    const outcome = outcomes[index];

                    controls.set(
                        id,
                        outcome?.status === "completed"
                            ? extractToolControl(outcome.result)
                            : undefined,
                    );
                });

                const ordered = slots.map((slot) =>
                    slot.taskId === undefined ? undefined : controls.get(slot.taskId),
                );
                const roundTerminates =
                    slots.length > 0 && ordered.every((control) => control?.terminate === true);
                const hasHandoff = ordered.some((control) => control?.handoff !== undefined);

                if (roundTerminates || hasHandoff) {
                    await noop();

                    return;
                }

                const agent = await runtime.agent(taskContext);

                if (agent.maxTurns !== undefined && liveSnapshot.run.turns >= agent.maxTurns) {
                    await noop();

                    return;
                }

                const hasOtherAfterToolsHook = agent.extensions.some(
                    (extension) =>
                        extension.name !== "pocket-core" &&
                        (extension.hooks ?? []).some(
                            (entry) =>
                                entry.task === GenerationTask.definition.name &&
                                typeof (entry.handlers as { afterTools?: unknown }).afterTools ===
                                    "function",
                        ),
                );

                if (hasOtherAfterToolsHook) {
                    await noop();

                    return;
                }

                await runtime.commit(async (tx) => {
                    const live = await tx.doc(LiveDoc, cid);
                    const queue = await tx.doc(PeerQueueDoc, cid);
                    const inbox = await tx.doc(InboxDoc, cid);
                    const agentDoc = await tx.doc(AgentDoc, cid);
                    const turns = await tx.doc(TurnsDoc, cid);
                    const sessions = await tx.doc(SessionsDoc);
                    const deleted = await tx.doc(DeletedDoc);
                    const spendDoc = await tx.doc(SpendDoc);

                    if (
                        live.run === undefined ||
                        Number(live.run.taskId) !== targetTaskId ||
                        live.run.afterRun !== undefined ||
                        live.run.yield !== undefined
                    ) {
                        return { status: "terminal", outcome: { status: "completed", result: {} } };
                    }

                    if (agentDoc.maxTurns !== undefined && live.run.turns >= agentDoc.maxTurns) {
                        return { status: "terminal", outcome: { status: "completed", result: {} } };
                    }

                    const hasInboxHazard = inbox.items.some(
                        (item) =>
                            item.mode === "steer" ||
                            (item.mode === "write" && item.entry.head === "self"),
                    );

                    if (hasInboxHazard) {
                        return { status: "terminal", outcome: { status: "completed", result: {} } };
                    }

                    const candidateIndexes: number[] = [];

                    for (let index = 0; index < queue.items.length; index += 1) {
                        const item = queue.items[index]!;

                        if (item.mode === "steer" && item.targetRunTaskId === targetTaskId) {
                            candidateIndexes.push(index);
                        }
                    }

                    if (candidateIndexes.length === 0) {
                        return { status: "terminal", outcome: { status: "completed", result: {} } };
                    }

                    // All table reads must precede the commit's first table write.
                    const verifiedRun = await verifyExclusivePeerRunInTx(tx, app, cid, live.run, {
                        requireAfterToolsPhase: true,
                    });
                    const records = new Map<number, SubmissionRecord | undefined>();

                    for (const index of candidateIndexes) {
                        const item = queue.items[index]!;

                        records.set(
                            item.submissionId,
                            await tx.submission(item.submissionId as unknown as SubmissionId),
                        );
                    }

                    const availableModels = app.models
                        .getAvailableSnapshot()
                        .map((model) => `${model.provider}/${model.id}`);
                    const state: PeerQueueAuthState = {
                        sessions: sessions.items,
                        deleted: deleted.items,
                        agent: agentDoc,
                        turns,
                        spendDoc,
                        availableModels,
                    };
                    const activeRunAuthorized =
                        verifiedRun !== undefined &&
                        verifiedRun.ops.every((op) =>
                            app.canPeerRunConversation(
                                cid,
                                verifiedRun.principalId,
                                op,
                                verifiedRun.role,
                            ),
                        ) &&
                        app.spend.heldBack(cid, verifiedRun.principalId) === undefined;
                    const modes = readQueueModes(app);
                    const removedIndexes: number[] = [];
                    const dropped: SubmissionId[] = [];
                    const selected: PeerQueuedItem[] = [];

                    for (const index of candidateIndexes) {
                        const item = queue.items[index]!;
                        const record = records.get(item.submissionId);

                        if (record === undefined || record.status !== "queued") {
                            removedIndexes.push(index);
                            continue;
                        }

                        if (!isPeerQueuedItemAuthorizedInTx(app, cid, item, state)) {
                            removedIndexes.push(index);
                            dropped.push(item.submissionId as unknown as SubmissionId);
                            continue;
                        }

                        const matchesActiveRun =
                            activeRunAuthorized &&
                            item.op === "message" &&
                            (item.role ?? "person") === verifiedRun.role &&
                            item.linkId === verifiedRun.linkId &&
                            item.principalId === verifiedRun.principalId &&
                            safePeerIdsEqual(item.callerPeerId, verifiedRun.callerPeerId);

                        if (!matchesActiveRun) {
                            // Fail closed: never inject into a non-matching/ineligible run; leave
                            // valid items in the ordinary peer queue without stale task targeting.
                            delete item.targetRunTaskId;
                            continue;
                        }

                        if (modes.steeringMode === "all" || selected.length === 0) {
                            selected.push(item);
                            removedIndexes.push(index);
                        } else {
                            // Under one-at-a-time steering, remaining steers fall back safely to
                            // the normal peer queue once this task hands over.
                            delete item.targetRunTaskId;
                        }
                    }

                    for (const subId of dropped) {
                        tx.settleSubmission(subId, { status: "unanswered", reason: "aborted" });
                    }

                    if (selected.length > 0) {
                        const now = app.now();

                        for (const item of selected) {
                            const entry = await tx.appendEntry(UserEntry, cid, {
                                model: [{ role: "user", content: item.content, timestamp: now }],
                            });
                            const subId = item.submissionId as unknown as SubmissionId;

                            tx.placeSubmission(subId, entry.id);
                            live.run.inputs.push(subId);
                        }

                        const meta = sessions.items[String(cid)];

                        if (meta !== undefined) {
                            meta.updatedAt = now;
                        }
                    }

                    removedIndexes.sort((a, b) => b - a);

                    for (const index of removedIndexes) {
                        queue.items.splice(index, 1);
                    }

                    return { status: "terminal", outcome: { status: "completed", result: {} } };
                }, taskContext);
            },
        },
        abort: (_task, runtime, taskContext) =>
            runtime.commit(
                () => ({ status: "terminal", outcome: { status: "aborted" } }),
                taskContext,
            ),
    });
}

/**
 * Durable background courier task draining `PeerQueueDoc` for one conversation, one peer link
 * authority at a time, while preserving same-payer batching and never mixing with local or
 * different-link inputs.
 */
export function createPeerQueueTask(app: PocketApp): PeerQueueTask {
    return defineTask<null, { phase: "drain" }, null>({
        name: "pocket.peer-queue",
        version: 1,
        initial: () => ({ phase: "drain" }),
        phases: {
            drain: async (_task, runtime, taskContext) => {
                const cid = runtime.conversationId;

                await runtime.commit(async (tx) => {
                    const live = await tx.doc(LiveDoc, cid);
                    const queue = await tx.doc(PeerQueueDoc, cid);

                    if (queue.items.length === 0) {
                        delete queue.courier;

                        return {
                            status: "terminal",
                            outcome: { status: "completed", result: null },
                        };
                    }

                    // All table reads must precede the commit's first table write.
                    if (live.run !== undefined) {
                        const activeTask = await tx.task(live.run.taskId);

                        if (activeTask !== undefined && activeTask.state.status !== "terminal") {
                            return {
                                status: "waiting",
                                checkpoint: { phase: "drain" },
                                on: [live.run.taskId],
                                policy: "allSettled",
                            };
                        }
                    }

                    const limits = app.peerQueueLimits();
                    const scanLimit = Math.min(queue.items.length, limits.maxBatchScan);
                    const records = new Map<number, SubmissionRecord | undefined>();

                    for (let index = 0; index < scanLimit; index += 1) {
                        const item = queue.items[index]!;

                        records.set(
                            item.submissionId,
                            await tx.submission(item.submissionId as unknown as SubmissionId),
                        );
                    }

                    const inbox = await tx.doc(InboxDoc, cid);
                    const turns = await tx.doc(TurnsDoc, cid);
                    const sessions = await tx.doc(SessionsDoc);
                    const deleted = await tx.doc(DeletedDoc);
                    const agent = await tx.doc(AgentDoc, cid);
                    const spendDoc = await tx.doc(SpendDoc);
                    const availableModels = app.models
                        .getAvailableSnapshot()
                        .map((model) => `${model.provider}/${model.id}`);
                    const state = {
                        sessions: sessions.items,
                        deleted: deleted.items,
                        agent,
                        turns,
                        spendDoc,
                        availableModels,
                    };
                    const modes = readQueueModes(app);
                    const itemAllowsBatch = (item: PeerQueuedItem) =>
                        (item.mode === "steer" ? modes.steeringMode : modes.followUpMode) === "all";

                    const dropped: SubmissionId[] = [];
                    const batch: PeerQueuedItem[] = [];
                    let consumed = 0;

                    while (consumed < scanLimit) {
                        const item = queue.items[consumed]!;
                        const record = records.get(item.submissionId);

                        if (record === undefined || record.status !== "queued") {
                            consumed += 1;
                            continue;
                        }

                        if (!isPeerQueuedItemAuthorizedInTx(app, cid, item, state)) {
                            dropped.push(item.submissionId as unknown as SubmissionId);
                            consumed += 1;
                            continue;
                        }

                        batch.push(item);
                        consumed += 1;

                        if (itemAllowsBatch(item)) {
                            while (consumed < scanLimit) {
                                const next = queue.items[consumed]!;

                                if (
                                    next.linkId !== item.linkId ||
                                    next.callerPeerId !== item.callerPeerId ||
                                    (next.role ?? "person") !== (item.role ?? "person")
                                ) {
                                    break;
                                }

                                const nextRecord = records.get(next.submissionId);

                                if (nextRecord === undefined || nextRecord.status !== "queued") {
                                    consumed += 1;
                                    continue;
                                }

                                if (
                                    !itemAllowsBatch(next) ||
                                    !isPeerQueuedItemAuthorizedInTx(app, cid, next, state)
                                ) {
                                    break;
                                }

                                batch.push(next);
                                consumed += 1;
                            }
                        }

                        break;
                    }

                    for (const subId of dropped) {
                        tx.settleSubmission(subId, { status: "unanswered", reason: "aborted" });
                    }

                    queue.items.splice(0, consumed);

                    if (batch.length === 0) {
                        if (queue.items.length === 0) {
                            delete queue.courier;

                            return {
                                status: "terminal",
                                outcome: { status: "completed", result: null },
                            };
                        }

                        return { status: "running", checkpoint: { phase: "drain" } };
                    }

                    // Stale local steers left behind by an earlier failed run must never inject into
                    // this peer run at a postTools boundary; keep them as followUps for the next turn.
                    for (const queuedLocal of inbox.items) {
                        if (queuedLocal.mode === "steer") {
                            queuedLocal.mode = "followUp";
                        }
                    }

                    const now = app.now();
                    const inputs: SubmissionId[] = [];
                    let first: EntryId | undefined;

                    for (const item of batch) {
                        const entry = await tx.appendEntry(UserEntry, cid, {
                            model: [{ role: "user", content: item.content, timestamp: now }],
                        });
                        const subId = item.submissionId as unknown as SubmissionId;

                        tx.placeSubmission(subId, entry.id);
                        inputs.push(subId);
                        first ??= entry.id;
                    }

                    const taskId = await tx.createTask(
                        GenerationTask,
                        {},
                        { ownership: { kind: "conversation" }, conversationId: cid },
                    );

                    live.run = {
                        taskId,
                        inputs,
                        turns: 0,
                        ...(first === undefined ? {} : { first }),
                    };
                    delete live.runFailure;

                    const meta = sessions.items[String(cid)];

                    if (meta !== undefined) {
                        meta.updatedAt = now;
                    }

                    if (queue.items.length > 0) {
                        return {
                            status: "waiting",
                            checkpoint: { phase: "drain" },
                            on: [taskId],
                            policy: "allSettled",
                        };
                    }

                    delete queue.courier;

                    return {
                        status: "terminal",
                        outcome: { status: "completed", result: null },
                    };
                }, taskContext);
            },
        },
        abort: (_task, runtime, taskContext) =>
            runtime.commit(
                () => ({ status: "terminal", outcome: { status: "aborted" } }),
                taskContext,
            ),
    });
}

/**
 * After a peer or over-limit run is aborted via `abortTask` (which does not run `applyBoundary`),
 * promote any surviving eligible local `InboxDoc` items so an unrelated local follow-up runs
 * normally without being stranded behind an aborted peer run.
 */
export async function promoteSurvivingInbox(app: PocketApp, cid: ConversationId): Promise<boolean> {
    const canSteer = (
        target: ConversationId,
        by: string | undefined,
        peerScope?: "start" | "message",
    ) => app.canRunAsRequester(target, by, peerScope);

    return app.harness.commit(async (tx) => {
        const live = await tx.doc(LiveDoc, cid);
        const inbox = await tx.doc(InboxDoc, cid);

        if (live.run !== undefined || !inbox.items.some((item) => item.mode !== "write")) {
            return false;
        }

        // All table reads must precede the commit's first table write.
        let head = (await tx.latestHeadMarker(cid))?.head;
        const records = new Map<SubmissionId, SubmissionRecord | undefined>();

        for (const item of inbox.items) {
            if (item.mode !== "write") {
                records.set(item.id, await tx.submission(item.id));
            }
        }

        const dropped = new Set<SubmissionId>();

        for (const item of inbox.items) {
            if (item.mode === "write") {
                continue;
            }

            const record = records.get(item.id);
            const person = requestPerson(record?.requestId);

            // Never promote peer inputs through the local inbox path, and drop unauthorized/over-limit items.
            if (
                person?.peer === true ||
                (record?.requestId !== undefined && !canRequeue(cid, record.requestId, canSteer)) ||
                (person !== undefined && app.spend.heldBack(cid, person.userId) !== undefined)
            ) {
                dropped.add(item.id);
            }
        }

        if (dropped.size > 0) {
            inbox.items = inbox.items.filter((item) => !dropped.has(item.id));

            for (const subId of dropped) {
                tx.settleSubmission(subId, { status: "unanswered", reason: "aborted" });
            }
        }

        if (!inbox.items.some((item) => item.mode !== "write")) {
            return false;
        }

        const { steeringMode, followUpMode } = readQueueModes(app);
        const items = inbox.items;

        const pick = (mode: "steer" | "followUp", queueMode: "all" | "one-at-a-time") => {
            const indexes = items.flatMap((item, index) => (item.mode === mode ? [index] : []));

            return queueMode === "all" ? indexes : indexes.slice(0, 1);
        };

        const writes = items.flatMap((item, index) => (item.mode === "write" ? [index] : []));
        const users = [...pick("steer", steeringMode), ...pick("followUp", followUpMode)].sort(
            (a, b) => a - b,
        );

        if (users.length === 0) {
            return false;
        }

        const now = app.now();
        let first: EntryId | undefined;

        for (const index of writes) {
            const item = items[index]!;

            if (item.mode !== "write") {
                continue;
            }

            const draft = item.entry as unknown as EntryDraft;

            if (typeof draft.head === "number" && head !== undefined && draft.head < head) {
                tx.settleSubmission(item.id, { status: "unanswered", reason: "stale" });
                continue;
            }

            const entry = await tx.appendEntry(cid, draft);

            if (draft.head !== undefined) {
                head = draft.head === "self" ? entry.id : draft.head;
            }

            tx.placeSubmission(item.id, entry.id);
            first ??= entry.id;
        }

        const placed: SubmissionId[] = [];

        for (const index of users) {
            const item = items[index]!;

            if (item.mode === "write") {
                continue;
            }

            const message = { role: "user" as const, content: item.content, timestamp: now };
            const entry =
                item.entry === undefined
                    ? await tx.appendEntry(UserEntry, cid, { model: [message] })
                    : await tx.appendEntry(cid, {
                          kind: item.entry.kind,
                          ...(item.entry.data === undefined ? {} : { data: item.entry.data }),
                          model: [message],
                      });

            tx.placeSubmission(item.id, entry.id);
            placed.push(item.id);
            first ??= entry.id;
        }

        const removed = [...writes, ...users].sort((a, b) => b - a);

        for (const index of removed) {
            items.splice(index, 1);
        }

        const taskId = await tx.createTask(
            GenerationTask,
            {},
            { ownership: { kind: "conversation" }, conversationId: cid },
        );

        live.run = {
            taskId,
            inputs: placed,
            turns: 0,
            ...(first === undefined ? {} : { first }),
        };
        delete live.runFailure;

        return true;
    }, context);
}

/**
 * Selectively prune ONLY invalid or stale items from `PeerQueueDoc` across tracked queued
 * conversations (bounded — never scans empty sessions). When `linkId` is provided, other links'
 * items are untouched; still-valid items of the narrowed link and all local `InboxDoc` / `HeldDoc`
 * items always survive.
 */
export async function pruneInvalidPeerQueues(
    app: PocketApp,
    options: {
        readonly linkId?: string;
        readonly conversationIds?: Iterable<ConversationId>;
    } = {},
): Promise<{ readonly pruned: number; readonly conversationsTouched: number }> {
    const targets =
        options.conversationIds !== undefined
            ? [...options.conversationIds]
            : app.peerQueuedConversations();

    if (targets.length === 0) {
        return { pruned: 0, conversationsTouched: 0 };
    }

    const availableModels = app.models
        .getAvailableSnapshot()
        .map((model) => `${model.provider}/${model.id}`);
    let pruned = 0;
    let conversationsTouched = 0;

    for (const cid of targets) {
        const count = await app.harness.commit(async (tx) => {
            const queue = await tx.doc(PeerQueueDoc, cid);

            if (queue.items.length === 0) {
                return 0;
            }

            const candidates =
                options.linkId === undefined
                    ? queue.items
                    : queue.items.filter((item) => item.linkId === options.linkId);

            if (candidates.length === 0) {
                return 0;
            }

            // All table reads must precede the commit's first table write.
            const records = new Map<number, SubmissionRecord | undefined>();

            for (const item of candidates) {
                records.set(
                    item.submissionId,
                    await tx.submission(item.submissionId as unknown as SubmissionId),
                );
            }

            const sessions = await tx.doc(SessionsDoc);
            const deleted = await tx.doc(DeletedDoc);
            const agent = await tx.doc(AgentDoc, cid);
            const turns = await tx.doc(TurnsDoc, cid);
            const spendDoc = await tx.doc(SpendDoc);
            const state: PeerQueueAuthState = {
                sessions: sessions.items,
                deleted: deleted.items,
                agent,
                turns,
                spendDoc,
                availableModels,
            };
            const removeIds = new Set<number>();
            const settleIds: SubmissionId[] = [];

            for (const item of candidates) {
                const record = records.get(item.submissionId);

                if (record === undefined || record.status !== "queued") {
                    removeIds.add(item.submissionId);
                    continue;
                }

                if (!isPeerQueuedItemAuthorizedInTx(app, cid, item, state)) {
                    removeIds.add(item.submissionId);
                    settleIds.push(item.submissionId as unknown as SubmissionId);
                }
            }

            if (removeIds.size === 0) {
                return 0;
            }

            queue.items = queue.items.filter((item) => !removeIds.has(item.submissionId));

            for (const subId of settleIds) {
                tx.settleSubmission(subId, { status: "unanswered", reason: "aborted" });
            }

            return settleIds.length;
        }, context);

        if (count > 0) {
            pruned += count;
            conversationsTouched += 1;
        }
    }

    return { pruned, conversationsTouched };
}
