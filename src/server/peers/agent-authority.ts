/**
 * Canonical internal authority evaluators for M4/P2 agent peer access on home server A (linked
 * sessions and PiP) and peer server B (non-owner per-link validation).
 *
 * Security invariants:
 * - Derives source class, requester, visibility audience, workspace/isolation status, plan mode,
 *   turns, spend, and one-hop `peerOrigin` provenance strictly from real `PocketApp` / Durable
 *   state — NEVER from caller-supplied identity or self-declared visibility.
 * - Fails closed for legacy P1 links, unconfirmed/unprobed links, workspace/isolated sources,
 *   `peerOrigin` sessions and their descendants, subagents, depth-1 linked workers, and shared
 *   non-owner sessions on reads of other ordinary sessions.
 * - Re-evaluatable asynchronously right before delivering any read result to a model.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import { DeletedDoc, PlanDoc, type SessionMeta, SessionsDoc, TurnsDoc } from "../docs.ts";
import { negotiatePeerCapabilities, type P1PeerScope, type PeerCeiling } from "./descriptor.ts";
import {
    createPeerPrincipal,
    evaluatePeerIncomingOperationAccess,
    isPeerPrincipalId,
    type PeerIncomingOperationDenialReason,
    type PeerOperationIntent,
    type PeerPrincipal,
    type PeerSessionSubject,
} from "./fence.ts";
import { parsePeerId, type PeerId, peerIdsEqual } from "./identity.ts";
import {
    isLowerHex32,
    type PeerHttpStatus,
    PeerProtocolError,
    type PeerProtocolErrorCode,
} from "./limits.ts";
import type { PeerCallerRole } from "./wire.ts";

const context = BACKGROUND_CONTEXT;
const MAX_ANCESTRY_HOPS = 64;

export type PeerAgentSourceClass = "linked_session" | "pip";

/** Target class on B: sessions started by this A source vs other ordinary B sessions. */
export type PeerAgentTargetScope = "own_worker" | "other_ordinary";

/** Control-state check confirming `sourceConversationId` already controls an active run on B. */
export type PeerAgentControlledRunResolver = (target: {
    readonly sourceConversationId: ConversationId;
    readonly linkId: string;
    readonly remoteSessionId: number;
}) => Promise<boolean> | boolean;

/** Durable source-specific ownership verifier proving `sourceConversationId` owns a remote worker. */
export type PeerAgentOwnWorkerVerifier = (target: {
    readonly sourceConversationId: ConversationId;
    readonly linkId: string;
    readonly remoteSessionId?: number;
    readonly tx?: Tx;
}) => Promise<boolean> | boolean;

export interface EvaluateAgentPeerSourceInput {
    readonly sourceConversationId: ConversationId;
    readonly linkId: string;
    readonly operation: PeerOperationIntent;
    /**
     * Requested target class for `list`/`read`. Never trusted on its own: defaults fail-closed to
     * `"other_ordinary"` unless `verifyOwnWorkerOwnership` proves source-specific durable ownership.
     * Writes always require `"own_worker"`.
     */
    readonly targetScope?: PeerAgentTargetScope;
    /** Target B session id when checking source-specific ownership or the stop exception. */
    readonly remoteSessionId?: number;
    /** Durable source-specific ownership check for `targetScope: "own_worker"` reads; defaults fail-closed to `false`. */
    readonly verifyOwnWorkerOwnership?: PeerAgentOwnWorkerVerifier;
    /** Real A-side control resolver for the stop exception; defaults fail-closed to `false`. */
    readonly isControlledActiveRun?: PeerAgentControlledRunResolver;
    /**
     * Optional pinned B capabilities to intersect (cannot widen; enforces `peer.fence.v1`).
     * When omitted, falls back to the link's pinned capability cache on `app.peerClient()` and
     * fails closed (`capabilities_unverified`) if capabilities have not been pinned.
     */
    readonly remoteCapabilities?: readonly string[] | null;
    /** Optional local capability list for negotiation (defaults to finished capabilities only). */
    readonly localSupportedCapabilities?: readonly string[];
    /** Require a verified probe for the current endpoint generation (default `true`). */
    readonly requireProbed?: boolean;
    /** Optional Pi Durable transaction for on-mutation-line reads. */
    readonly tx?: Tx;
}

export type PeerAgentSourceDenialReason =
    | "agent_approve_forbidden"
    | "agent_manage_forbidden"
    | "invalid_link_id"
    | "agent_write_requires_own_target"
    | "source_subagent_forbidden"
    | "source_missing_or_removed"
    | "source_peer_origin"
    | "source_peer_origin_ancestor"
    | "source_ancestry_invalid"
    | "source_linked_worker_forbidden"
    | "source_workspace_or_isolated"
    | "requester_missing"
    | "requester_is_peer_principal"
    | "requester_mismatch"
    | "requester_revoked"
    | "requester_not_owner"
    | "requester_cannot_steer_source"
    | "pip_unavailable"
    | "source_shared_with_non_owner"
    | "peers_disabled"
    | "peer_storage_faulted"
    | "link_not_found_or_expired"
    | "link_unconfirmed"
    | "link_probe_required"
    | "ceiling_disallows_agents"
    | "link_agents_switch_off"
    | "scope_forbidden"
    | "no_allowed_folders"
    | "no_allowed_models"
    | "reach_own_only"
    | "capabilities_unverified"
    | "missing_fence_capability"
    | "missing_agent_capability"
    | "source_in_plan_mode"
    | "source_not_driver"
    | "source_spend_limit_exceeded";

export interface PeerAgentSourceAuthorityGrant {
    readonly allowed: true;
    readonly sourceConversationId: ConversationId;
    readonly sourceClass: PeerAgentSourceClass;
    readonly requesterId: string;
    readonly requesterRole: "owner";
    readonly ownerOnlyVisible: boolean;
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly operation: Exclude<PeerOperationIntent, "approve" | "manage">;
    readonly targetScope: PeerAgentTargetScope;
    readonly stopExceptionApplied: boolean;
    readonly ceiling: PeerCeiling;
    readonly serviceGeneration: number;
    readonly policyGeneration: number;
    readonly linkPolicyGeneration: number;
    readonly endpointGeneration: number;
}

export interface PeerAgentSourceAuthorityDenial {
    readonly allowed: false;
    readonly status: PeerHttpStatus;
    readonly code: PeerProtocolErrorCode;
    readonly reason: PeerAgentSourceDenialReason;
    readonly message: string;
}

export type PeerAgentSourceAuthorityDecision =
    PeerAgentSourceAuthorityGrant | PeerAgentSourceAuthorityDenial;

function denySource(
    status: PeerHttpStatus,
    code: PeerProtocolErrorCode,
    reason: PeerAgentSourceDenialReason,
    message: string,
): PeerAgentSourceAuthorityDenial {
    return Object.freeze({ allowed: false, status, code, reason, message });
}

function isDeletedInRecords(
    deletedItems: Readonly<Record<string, { conversations: readonly number[] }>>,
    sessionId: number,
): boolean {
    if (Object.hasOwn(deletedItems, String(sessionId))) {
        return true;
    }

    return Object.values(deletedItems).some((record) => record.conversations.includes(sessionId));
}

function requiredScopeOf(op: Exclude<PeerOperationIntent, "approve" | "manage">): P1PeerScope {
    return op === "archive" ? "stop" : op;
}

/**
 * Walk `linkedFrom` and `forkedFrom` ancestry to protect one-hop provenance even across deep
 * chains. Fails closed on missing/unresolved ancestors, invalid ids, cycles, or excessive depth.
 */
export function inspectAncestryPeerOrigin(
    startId: number,
    sessions: Readonly<Record<string, SessionMeta>>,
): "none" | "peer_origin" | "invalid" {
    if (!Number.isSafeInteger(startId) || startId < 1) {
        return "invalid";
    }

    const visited = new Set<number>([startId]);
    const queue: number[] = [];
    const startMeta = Object.hasOwn(sessions, String(startId))
        ? sessions[String(startId)]
        : undefined;

    if (startMeta?.linkedFrom !== undefined) {
        queue.push(startMeta.linkedFrom.id);
    }

    if (startMeta?.forkedFrom !== undefined) {
        queue.push(startMeta.forkedFrom.id);
    }

    let hops = 0;

    while (queue.length > 0) {
        const nextId = queue.shift()!;

        hops += 1;

        if (
            !Number.isSafeInteger(nextId) ||
            nextId < 1 ||
            hops > MAX_ANCESTRY_HOPS ||
            visited.has(nextId)
        ) {
            return "invalid";
        }

        visited.add(nextId);

        const ancestor = Object.hasOwn(sessions, String(nextId))
            ? sessions[String(nextId)]
            : undefined;

        if (ancestor === undefined) {
            // Never assume an unresolved/missing ancestor is safe from peerOrigin provenance.
            return "invalid";
        }

        if (ancestor.peerOrigin !== undefined) {
            return "peer_origin";
        }

        if (ancestor.linkedFrom !== undefined) {
            queue.push(ancestor.linkedFrom.id);
        }

        if (ancestor.forkedFrom !== undefined) {
            queue.push(ancestor.forkedFrom.id);
        }
    }

    return "none";
}

function hasWorkspaceOrIsolatedCwd(app: PocketApp, cwds: readonly (string | undefined)[]): boolean {
    for (const raw of cwds) {
        const trimmed = typeof raw === "string" ? raw.trim() : "";

        if (trimmed === "") {
            continue;
        }

        if (app.workspaceScheme(trimmed) !== undefined || app.isIsolatedWorkspace(trimmed)) {
            return true;
        }
    }

    return false;
}

function isPositiveSafeSessionId(value: number | undefined): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/**
 * Canonical internal A-side source authority evaluator for linked-session and PiP agent peer
 * operations (§D, §F, rules 39, 41, 42, 44, 48).
 */
export async function evaluateAgentPeerSourceAuthority(
    app: PocketApp,
    input: EvaluateAgentPeerSourceInput,
): Promise<PeerAgentSourceAuthorityDecision> {
    const { sourceConversationId: sourceId, linkId, operation, tx } = input;

    if (operation === "approve") {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "agent_approve_forbidden",
            "Agents cannot approve peer Lancet Guard requests.",
        );
    }

    if (operation === "manage") {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "agent_manage_forbidden",
            "Agents cannot manage peer links or settings.",
        );
    }

    if (!isLowerHex32(linkId)) {
        return denySource(400, "INVALID_INPUT", "invalid_link_id", "Invalid peer link id.");
    }

    const isReadOp = operation === "list" || operation === "read";

    if (!isReadOp && input.targetScope === "other_ordinary") {
        return denySource(
            403,
            "SESSION_FORBIDDEN",
            "agent_write_requires_own_target",
            "Agent mutations are fenced to the link's own worker sessions.",
        );
    }

    let targetScope: PeerAgentTargetScope = isReadOp ? "other_ordinary" : "own_worker";

    if (
        isReadOp &&
        input.targetScope === "own_worker" &&
        input.verifyOwnWorkerOwnership !== undefined &&
        (operation !== "read" || isPositiveSafeSessionId(input.remoteSessionId))
    ) {
        const verifiedOwn =
            (await input.verifyOwnWorkerOwnership({
                sourceConversationId: sourceId,
                linkId,
                ...(input.remoteSessionId === undefined
                    ? {}
                    : { remoteSessionId: input.remoteSessionId }),
                ...(tx === undefined ? {} : { tx }),
            })) === true;

        if (verifiedOwn) {
            targetScope = "own_worker";
        }
    }

    // Derive real conversation class: subagents can never use peer links.
    if (app.rootOf(sourceId) !== sourceId || app.parentOf(sourceId) !== undefined) {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "source_subagent_forbidden",
            "Subagent conversations cannot use peer links.",
        );
    }

    const sessionsItems =
        tx === undefined ? app.sessionCatalogue() : (await tx.doc(SessionsDoc)).items;
    const deletedItems = tx === undefined ? undefined : (await tx.doc(DeletedDoc)).items;
    const sourceNum = Number(sourceId);
    const meta = Object.hasOwn(sessionsItems, String(sourceNum))
        ? sessionsItems[String(sourceNum)]
        : undefined;
    const removed =
        app.peerSessionSubject(sourceId).removed ||
        (deletedItems !== undefined && isDeletedInRecords(deletedItems, sourceNum));

    if (meta === undefined || removed) {
        return denySource(
            404,
            "SESSION_NOT_FOUND",
            "source_missing_or_removed",
            "Source session does not exist or was removed.",
        );
    }

    const sourceClass: PeerAgentSourceClass = meta.pip !== undefined ? "pip" : "linked_session";

    // One-hop provenance & depth-1 ancestry checks (rule 39).
    if (meta.peerOrigin !== undefined || app.peerOriginOf(sourceId) !== undefined) {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "source_peer_origin",
            "Peer-origin sessions cannot use peer links.",
        );
    }

    const ancestryOrigin = inspectAncestryPeerOrigin(sourceNum, sessionsItems);

    if (ancestryOrigin === "peer_origin") {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "source_peer_origin_ancestor",
            "Descendants of peer-origin sessions cannot use peer links.",
        );
    }

    if (ancestryOrigin === "invalid") {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "source_ancestry_invalid",
            "Source session ancestry could not be verified safely.",
        );
    }

    if (meta.linkedFrom !== undefined) {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "source_linked_worker_forbidden",
            "Linked worker sessions cannot use peer links.",
        );
    }

    // No workspace URI or isolated source (rule 42).
    const agent =
        tx === undefined ? await app.agentState(sourceId) : await tx.doc(AgentDoc, sourceId);

    if (
        app.isIsolatedConversation(sourceId) ||
        hasWorkspaceOrIsolatedCwd(app, [meta.cwd, agent?.cwd, app.cwdOf(sourceId)])
    ) {
        return denySource(
            403,
            "WORKSPACE_FORBIDDEN",
            "source_workspace_or_isolated",
            "Workspace and isolated sessions cannot use peer links.",
        );
    }

    // Derive actual session requester from real attribution / PiP ownership.
    const attributed = app.attribution.requesterOf(sourceId);
    let requesterId: string;

    if (sourceClass === "pip") {
        if (isPeerPrincipalId(attributed)) {
            return denySource(
                403,
                "ROLE_FORBIDDEN",
                "requester_is_peer_principal",
                "Peer principals cannot act through PiP.",
            );
        }

        if (attributed !== undefined && attributed !== meta.pip) {
            return denySource(
                403,
                "ROLE_FORBIDDEN",
                "requester_mismatch",
                "PiP attribution does not match its owner.",
            );
        }

        requesterId = meta.pip!;
    } else {
        if (attributed === undefined) {
            return denySource(
                403,
                "ROLE_FORBIDDEN",
                "requester_missing",
                "Source session has no recorded requester.",
            );
        }

        if (isPeerPrincipalId(attributed)) {
            return denySource(
                403,
                "ROLE_FORBIDDEN",
                "requester_is_peer_principal",
                "Peer-requested turns cannot chain across peer links.",
            );
        }

        requesterId = attributed;
    }

    const user = app.config.userById(requesterId);

    if (user === undefined) {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "requester_revoked",
            "Source session requester no longer exists.",
        );
    }

    if (user.role !== "owner" || user.sessions !== undefined) {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "requester_not_owner",
            "Only the owner's agent sessions may use peer links.",
        );
    }

    const liveSteerer = app.steeringUser(sourceId, requesterId);

    if (liveSteerer === undefined || liveSteerer.id !== user.id || liveSteerer.role !== "owner") {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "requester_cannot_steer_source",
            "Source requester can no longer steer this session.",
        );
    }

    if (sourceClass === "pip" && !app.pip.available(user)) {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "pip_unavailable",
            "PiP is turned off or unavailable for this owner.",
        );
    }

    // Derive real live visibility audience on A (never self-declared visibility).
    const audience = app.config.users.filter((candidate) => app.canSee(candidate, sourceId));
    const ownerOnlyVisible =
        audience.length > 0 &&
        audience.every(
            (candidate) => candidate.role === "owner" && candidate.sessions === undefined,
        );

    if (isReadOp && targetScope === "other_ordinary" && !ownerOnlyVisible) {
        return denySource(
            403,
            "SESSION_FORBIDDEN",
            "source_shared_with_non_owner",
            "Reading other peer sessions requires an owner-only source session.",
        );
    }

    // Link state, B-owner ceiling, A-owner per-link switch, scope, reach, and capabilities.
    const service = app.peerService();

    if (service === undefined) {
        return denySource(404, "PEERS_DISABLED", "peers_disabled", "Peers are disabled.");
    }

    if (service.storageFaulted) {
        return denySource(
            503,
            "STORAGE_DAMAGED",
            "peer_storage_faulted",
            "Peer storage is unavailable.",
        );
    }

    const link = service.getOutgoingLink(linkId);

    if (link === undefined) {
        return denySource(
            404,
            "LINK_NOT_FOUND",
            "link_not_found_or_expired",
            "Outgoing peer link was not found or has expired.",
        );
    }

    if (link.confirmation !== "confirmed") {
        return denySource(
            409,
            "AWAITING_PEER_CONFIRMATION",
            "link_unconfirmed",
            "Peer link is awaiting owner confirmation on the peer server.",
        );
    }

    if (input.requireProbed !== false && !service.isOutgoingEndpointProbed(link.linkId)) {
        return denySource(
            409,
            "PROBE_REQUIRED",
            "link_probe_required",
            "Peer endpoint must be probed before agent calls.",
        );
    }

    if (link.ceiling.allowAgents !== true) {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "ceiling_disallows_agents",
            "Peer ceiling does not allow agent access on this link.",
        );
    }

    if (link.agentsEnabled !== true) {
        return denySource(
            403,
            "ROLE_FORBIDDEN",
            "link_agents_switch_off",
            "Agent access is switched off for this peer link.",
        );
    }

    const requiredScope = requiredScopeOf(operation);

    if (!link.ceiling.scopes.includes(requiredScope)) {
        return denySource(
            403,
            "SCOPE_FORBIDDEN",
            "scope_forbidden",
            `Peer link does not grant the required '${requiredScope}' scope.`,
        );
    }

    if (operation === "start") {
        if (link.ceiling.folders.length === 0) {
            return denySource(
                403,
                "FOLDER_FORBIDDEN",
                "no_allowed_folders",
                "Peer link grants no allowed folders for starting sessions.",
            );
        }

        if (link.ceiling.models.length === 0) {
            return denySource(
                403,
                "MODEL_FORBIDDEN",
                "no_allowed_models",
                "Peer link grants no allowed models for starting sessions.",
            );
        }
    }

    if (isReadOp && targetScope === "other_ordinary" && link.ceiling.reach !== "all") {
        return denySource(
            403,
            "SESSION_FORBIDDEN",
            "reach_own_only",
            "Peer link reach is restricted to its own sessions.",
        );
    }

    // Always verify pinned remote capabilities — never skip when caller omits a capability hint.
    let effectiveRemoteCapabilities: readonly string[] | null;

    if (input.remoteCapabilities !== undefined) {
        effectiveRemoteCapabilities = input.remoteCapabilities;
    } else {
        try {
            effectiveRemoteCapabilities = app.peerClient().linkStatus(link.linkId).capabilities;
        } catch {
            effectiveRemoteCapabilities = null;
        }
    }

    const negotiated = negotiatePeerCapabilities({
        remoteAdvertised: effectiveRemoteCapabilities,
        localSupported: input.localSupportedCapabilities,
        ceiling: link.ceiling,
        agentsEnabled: link.agentsEnabled,
    });

    if (!negotiated.capabilitiesKnown) {
        return denySource(
            400,
            "CAPABILITY_REQUIRED",
            "capabilities_unverified",
            "Remote peer capabilities have not been pinned and verified yet.",
        );
    }

    if (!negotiated.hasFence) {
        return denySource(
            400,
            "CAPABILITY_REQUIRED",
            "missing_fence_capability",
            "Peer does not advertise the required peer.fence.v1 capability.",
        );
    }

    const capAllowed =
        operation === "list"
            ? negotiated.agent.canList
            : operation === "read"
              ? negotiated.agent.canRead
              : operation === "start"
                ? negotiated.agent.canStart
                : operation === "message"
                  ? negotiated.agent.canMessage
                  : operation === "stop"
                    ? negotiated.agent.canStop
                    : negotiated.agent.canArchive;

    if (!capAllowed) {
        return denySource(
            400,
            "CAPABILITY_REQUIRED",
            "missing_agent_capability",
            `Peer does not support agent '${operation}' on this link.`,
        );
    }

    // Plan mode, take-turns, spend limit, and stop exception ONLY for an already-controlled run.
    let stopExceptionApplied = false;

    if (!isReadOp) {
        const plan =
            tx === undefined
                ? await app.harness.snapshot(PlanDoc, sourceId, context)
                : await tx.doc(PlanDoc, sourceId);
        const turns =
            tx === undefined
                ? await app.harness.snapshot(TurnsDoc, sourceId, context)
                : await tx.doc(TurnsDoc, sourceId);
        const spendHeld = app.spend.heldBack(sourceId, user.id) !== undefined;
        const blockedByPlan = plan?.on === true;
        const blockedByTurns = turns?.on === true && turns.driver !== user.id;

        if (blockedByPlan || blockedByTurns || spendHeld) {
            if (
                operation === "stop" &&
                isPositiveSafeSessionId(input.remoteSessionId) &&
                input.isControlledActiveRun !== undefined
            ) {
                stopExceptionApplied =
                    (await input.isControlledActiveRun({
                        sourceConversationId: sourceId,
                        linkId: link.linkId,
                        remoteSessionId: input.remoteSessionId,
                    })) === true;
            }

            if (!stopExceptionApplied) {
                if (blockedByPlan) {
                    return denySource(
                        409,
                        "OPERATION_CANCELLED",
                        "source_in_plan_mode",
                        "Source session is in plan mode.",
                    );
                }

                if (blockedByTurns) {
                    return denySource(
                        409,
                        "OPERATION_CANCELLED",
                        "source_not_driver",
                        "Take turns is on and the source requester is not driving.",
                    );
                }

                return denySource(
                    403,
                    "SPEND_LIMIT_EXCEEDED",
                    "source_spend_limit_exceeded",
                    "Source session has reached its spend limit.",
                );
            }
        }
    }

    return Object.freeze({
        allowed: true,
        sourceConversationId: sourceId,
        sourceClass,
        requesterId: user.id,
        requesterRole: "owner",
        ownerOnlyVisible,
        linkId: link.linkId,
        peerId: link.peerId,
        operation,
        targetScope,
        stopExceptionApplied,
        ceiling: link.ceiling,
        serviceGeneration: service.generation,
        policyGeneration: service.policyGeneration,
        linkPolicyGeneration: service.linkPolicyGeneration(link.linkId),
        endpointGeneration: link.endpointGeneration,
    });
}

/** Enforce canonical A-side agent source authority and throw `PeerProtocolError` on denial. */
export async function assertAgentPeerSourceAuthority(
    app: PocketApp,
    input: EvaluateAgentPeerSourceInput,
): Promise<PeerAgentSourceAuthorityGrant> {
    const decision = await evaluateAgentPeerSourceAuthority(app, input);

    if (!decision.allowed) {
        throw new PeerProtocolError(decision.code, decision.status, decision.message);
    }

    return decision;
}

export interface EvaluateIncomingPeerAuthorityInput {
    readonly linkId: string;
    readonly expectedCallerPeerId?: PeerId;
    /** Missing role fails safe to `"agent"` (§C, rule 41). */
    readonly role?: PeerCallerRole;
    readonly operation: PeerOperationIntent;
    /** Target session id on B for session-targeted operations (`read`, `message`, `stop`, `archive`, or post-create `start`). */
    readonly sessionId?: number;
    /** Optional Pi Durable transaction for on-mutation-line subject inspection. */
    readonly tx?: Tx;
}

export type IncomingPeerAuthorityDenialReason =
    | PeerIncomingOperationDenialReason
    | "invalid_link_id"
    | "peers_disabled"
    | "peer_storage_faulted"
    | "link_not_found_or_expired"
    | "peer_id_mismatch"
    | "invalid_session_id";

export type IncomingPeerAuthorityDecision =
    | {
          readonly allowed: true;
          readonly principal: PeerPrincipal;
          readonly effectiveRole: PeerCallerRole;
          readonly operation: Exclude<PeerOperationIntent, "manage">;
          readonly serviceGeneration: number;
          readonly policyGeneration: number;
          readonly linkPolicyGeneration: number;
      }
    | {
          readonly allowed: false;
          readonly effectiveRole: PeerCallerRole;
          readonly status: PeerHttpStatus;
          readonly code: PeerProtocolErrorCode;
          readonly reason: IncomingPeerAuthorityDenialReason;
          readonly message: string;
      };

async function resolveIncomingSubject(
    app: PocketApp,
    sessionId: number,
    tx?: Tx,
): Promise<PeerSessionSubject> {
    const cid = sessionId as unknown as ConversationId;
    const base = app.peerSessionSubject(cid);

    if (tx === undefined) {
        return base;
    }

    const sessionsItems = (await tx.doc(SessionsDoc)).items;
    const deletedItems = (await tx.doc(DeletedDoc)).items;
    const sidStr = String(sessionId);
    const meta = Object.hasOwn(sessionsItems, sidStr) ? sessionsItems[sidStr] : undefined;
    const removed = base.removed || isDeletedInRecords(deletedItems, sessionId);
    const isSubagentOrInternal =
        base.isSubagentOrInternal || (meta === undefined && base.exists && !removed);
    const isPip = base.isPip || meta?.pip !== undefined;
    let agentCwd = "";

    if (meta !== undefined && !removed && !isSubagentOrInternal && !isPip) {
        const agent = await tx.doc(AgentDoc, cid);

        agentCwd = typeof agent.cwd === "string" ? agent.cwd.trim() : "";
    }

    const metaCwd = typeof meta?.cwd === "string" ? meta.cwd.trim() : "";
    const isWorkspace =
        base.isWorkspace ||
        (metaCwd !== "" && app.workspaceScheme(metaCwd) !== undefined) ||
        (agentCwd !== "" && app.workspaceScheme(agentCwd) !== undefined);
    const peerSandboxLinkId =
        isWorkspace && !removed && !isSubagentOrInternal && !isPip
            ? app.verifyPeerSandboxSessionBinding(sessionId, meta, { metaCwd, agentCwd })
            : undefined;

    return Object.freeze({
        sessionId,
        exists: meta !== undefined || removed || isSubagentOrInternal || base.exists,
        removed,
        isSubagentOrInternal,
        isPip,
        isWorkspace,
        peerOrigin: meta?.peerOrigin,
        ...(peerSandboxLinkId === undefined ? {} : { peerSandboxLinkId }),
    });
}

/**
 * Live `PocketApp`-backed B-side non-owner incoming peer authority evaluator (rules 39–41, 48).
 * Reads real `PeerService` link state and real B session metadata/classes without exposing any
 * network route or widening P1 human links.
 */
export async function evaluateIncomingPeerAuthority(
    app: PocketApp,
    input: EvaluateIncomingPeerAuthorityInput,
): Promise<IncomingPeerAuthorityDecision> {
    const effectiveRole: PeerCallerRole = input.role === "person" ? "person" : "agent";

    if (!isLowerHex32(input.linkId)) {
        return Object.freeze({
            allowed: false,
            effectiveRole,
            status: 400,
            code: "INVALID_INPUT",
            reason: "invalid_link_id",
            message: "Invalid peer link id.",
        });
    }

    const service = app.peerService();

    if (service === undefined) {
        return Object.freeze({
            allowed: false,
            effectiveRole,
            status: 404,
            code: "PEERS_DISABLED",
            reason: "peers_disabled",
            message: "Peers are disabled.",
        });
    }

    if (service.storageFaulted) {
        return Object.freeze({
            allowed: false,
            effectiveRole,
            status: 503,
            code: "STORAGE_DAMAGED",
            reason: "peer_storage_faulted",
            message: "Peer storage is unavailable.",
        });
    }

    const link = service.getIncomingLink(input.linkId);

    if (link === undefined) {
        return Object.freeze({
            allowed: false,
            effectiveRole,
            status: 401,
            code: "INVALID_SIGNATURE",
            reason: "link_not_found_or_expired",
            message: "Peer link is unknown, revoked, or expired.",
        });
    }

    if (input.expectedCallerPeerId !== undefined) {
        let expected: PeerId;

        try {
            expected = parsePeerId(input.expectedCallerPeerId, "Expected caller peer id");
        } catch {
            return Object.freeze({
                allowed: false,
                effectiveRole,
                status: 401,
                code: "PEER_ID_MISMATCH",
                reason: "peer_id_mismatch",
                message: "Caller peer id is invalid.",
            });
        }

        if (!peerIdsEqual(link.peerId, expected)) {
            return Object.freeze({
                allowed: false,
                effectiveRole,
                status: 401,
                code: "PEER_ID_MISMATCH",
                reason: "peer_id_mismatch",
                message: "Caller peer id does not match the active link.",
            });
        }
    }

    let subject: PeerSessionSubject | undefined;

    if (input.sessionId !== undefined) {
        if (!isPositiveSafeSessionId(input.sessionId)) {
            return Object.freeze({
                allowed: false,
                effectiveRole,
                status: 400,
                code: "INVALID_INPUT",
                reason: "invalid_session_id",
                message: "Session id must be a positive integer.",
            });
        }

        subject = await resolveIncomingSubject(app, input.sessionId, input.tx);
    }

    const principal = createPeerPrincipal(link);
    const decision = evaluatePeerIncomingOperationAccess({
        principal,
        role: input.role,
        operation: input.operation,
        ...(subject === undefined ? {} : { subject }),
    });

    if (!decision.allowed) {
        return Object.freeze({
            allowed: false,
            effectiveRole: decision.effectiveRole,
            status: decision.status,
            code: decision.code,
            reason: decision.reason,
            message: decision.message,
        });
    }

    return Object.freeze({
        allowed: true,
        principal,
        effectiveRole: decision.effectiveRole,
        operation: decision.operation,
        serviceGeneration: service.generation,
        policyGeneration: service.policyGeneration,
        linkPolicyGeneration: service.linkPolicyGeneration(link.linkId),
    });
}

/** Enforce live B-side non-owner incoming peer authority and throw `PeerProtocolError` on denial. */
export async function assertIncomingPeerAuthority(
    app: PocketApp,
    input: EvaluateIncomingPeerAuthorityInput,
): Promise<Extract<IncomingPeerAuthorityDecision, { readonly allowed: true }>> {
    const decision = await evaluateIncomingPeerAuthority(app, input);

    if (!decision.allowed) {
        throw new PeerProtocolError(decision.code, decision.status, decision.message);
    }

    return decision;
}
