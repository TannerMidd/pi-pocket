/**
 * Server-B human peer principal, immutable `peerOrigin` provenance helpers, and single narrow
 * authorization fence (M3 slice 3a, §D, §E, rules 39–41, 47, 51).
 *
 * Security invariants:
 * - Every incoming peer link maps to one non-owner per-link principal (`peer:<linkId>`) with
 *   `role: "peer"`, no login token, no People account, and no shortcut borrowing B's owner role.
 * - `peerOrigin` holds ONLY `{ linkId, principalId }` (never host paths, URLs, or credentials)
 *   and is immutable across forks, linked sessions, and subagent descendants.
 * - Fence excludes PiP, workspace-URI sessions, foreign-link `peerOrigin` sessions (404 even when
 *   reach is `"all"`), removed sessions, and non-ordinary/internal/subagent conversations.
 * - Folder labels are strictly intersected with explicit owner-configured local bindings on B
 *   (default-deny when none are bound); host paths are never exposed to peer callers.
 */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { PeerOrigin } from "../docs.ts";
import type { PeerCeiling, PeerScope } from "./descriptor.ts";
import type { PeerId } from "./identity.ts";
import type { PeerCallerRole } from "./wire.ts";
import {
    assertAllowedKeys,
    FORBIDDEN_PEER_TEXT,
    isLowerHex32,
    isPlainRecord,
    MAX_FOLDERS,
    MAX_PEER_FOLDER_PATH_LENGTH,
    PeerProtocolError,
    type PeerProtocolErrorCode,
    validatePeerDisplayName,
    validatePeerModelId,
} from "./limits.ts";
import type { StoredIncomingLink } from "./links.ts";

export const PEER_PRINCIPAL_PREFIX = "peer:";
const PEER_ORIGIN_KEYS = new Set(["linkId", "principalId"]);

/** Non-owner per-link human principal on server B; never has a login token or People record. */
export interface PeerPrincipal {
    readonly kind: "peer";
    readonly id: string;
    readonly role: "peer";
    readonly linkId: string;
    readonly peerId: PeerId;
    /** Untrusted display label only — never authorization authority. */
    readonly peerName: string;
    readonly ceiling: PeerCeiling;
    /** B-only pinned canonical local directory bindings for this link (never sent on wire). */
    readonly folderBindings?: Readonly<Record<string, string>>;
    /** B-only pinned canonical local git repository roots eligible for worktree starts (never sent on wire). */
    readonly worktreeRepoRoots?: Readonly<Record<string, string>>;
}

/** Facts about a conversation evaluated by the peer fence. */
export interface PeerSessionSubject {
    readonly sessionId: number;
    readonly exists: boolean;
    readonly removed: boolean;
    readonly isSubagentOrInternal: boolean;
    readonly isPip: boolean;
    readonly isWorkspace: boolean;
    readonly peerOrigin: PeerOrigin | undefined;
    /**
     * Populated ONLY by server B when a `gondolin://` session matches an active B-server-issued
     * offline `PeerSandboxBinding` for this exact `linkId`, `sessionId`, and `peerOrigin.linkId`.
     */
    readonly peerSandboxLinkId?: string;
}

/**
 * True ONLY when `subject` is a B-server-issued own-link Gondolin sandbox bound to `linkId`.
 * This is the sole narrow exception to the generalized workspace/`peerOrigin` prohibition.
 */
export function isOwnBoundPeerSandbox(
    linkId: string,
    subject: Pick<PeerSessionSubject, "isWorkspace" | "peerOrigin" | "peerSandboxLinkId">,
): boolean {
    return (
        subject.isWorkspace &&
        isLowerHex32(linkId) &&
        subject.peerOrigin !== undefined &&
        subject.peerOrigin.linkId === linkId &&
        subject.peerOrigin.principalId === `${PEER_PRINCIPAL_PREFIX}${linkId}` &&
        subject.peerSandboxLinkId === linkId
    );
}

/**
 * True iff `subject` is a workspace session forbidden to peer operations.
 * When `linkId` is provided, permits ONLY `subject` bound to that exact `linkId`.
 * When `linkId` is omitted, permits ONLY a session whose `peerSandboxLinkId` matches its own `peerOrigin.linkId`.
 */
export function isForbiddenPeerWorkspace(
    subject: Pick<PeerSessionSubject, "isWorkspace" | "peerOrigin" | "peerSandboxLinkId">,
    linkId?: string,
): boolean {
    if (!subject.isWorkspace) {
        return false;
    }

    if (linkId !== undefined) {
        return !isOwnBoundPeerSandbox(linkId, subject);
    }

    return !(
        subject.peerOrigin !== undefined &&
        isLowerHex32(subject.peerOrigin.linkId) &&
        subject.peerSandboxLinkId === subject.peerOrigin.linkId
    );
}

export type PeerSessionDenialReason =
    | "missing"
    | "removed"
    | "internal"
    | "pip"
    | "workspace"
    | "sandbox_required"
    | "foreign_peer_origin"
    | "outside_own_reach";

export type PeerSessionAccessDecision =
    | { readonly allowed: true }
    | {
          readonly allowed: false;
          readonly status: 403 | 404;
          readonly code: PeerProtocolErrorCode;
          readonly reason: PeerSessionDenialReason;
      };

/** Canonical peer operation intents evaluated on A and B. */
export type PeerOperationIntent =
    "list" | "read" | "start" | "message" | "stop" | "archive" | "approve" | "manage";

export type PeerIncomingOperationDenialReason =
    | PeerSessionDenialReason
    | "invalid_principal"
    | "ceiling_disallows_agents"
    | "approve_forbidden"
    | "manage_forbidden"
    | "scope_forbidden"
    | "agent_write_requires_own_origin"
    | "start_target_not_own_origin"
    | "approve_requires_own_origin";

export type PeerIncomingOperationDecision =
    | {
          readonly allowed: true;
          readonly effectiveRole: PeerCallerRole;
          readonly operation: Exclude<PeerOperationIntent, "manage">;
      }
    | {
          readonly allowed: false;
          readonly effectiveRole: PeerCallerRole;
          readonly status: 403 | 404;
          readonly code: PeerProtocolErrorCode;
          readonly reason: PeerIncomingOperationDenialReason;
          readonly message: string;
      };

export interface EvaluatePeerIncomingOperationInput {
    readonly principal: PeerPrincipal;
    /** Missing role fails safe to `"agent"` (§C, rule 41). */
    readonly role?: PeerCallerRole;
    readonly operation: PeerOperationIntent;
    /** Required for session-targeted operations (`read`, `message`, `stop`, `archive`); optional post-create check for `start`. */
    readonly subject?: PeerSessionSubject;
}

/** Strict regex for safe B-controlled worktree branch names (`pocket/<slug>-<id>`), never paths or `.git`. */
export const PEER_WORKTREE_BRANCH_RE = /^pocket\/[a-z0-9][a-z0-9-]{0,79}$/;

/** True iff `value` is a strictly safe B-controlled peer worktree branch name. */
export function isSafePeerWorktreeBranch(value: unknown): value is string {
    return typeof value === "string" && PEER_WORKTREE_BRANCH_RE.test(value);
}

/** Label-only folder descriptor returned by `GET /peer/v1/folders` (never exposes host paths). */
export interface PeerFolderDescriptor {
    readonly label: string;
    /** True ONLY when this link explicitly grants worktrees and B verified this label as an eligible git repo root. */
    readonly worktree?: boolean;
}

/** Deterministic non-owner principal id for an incoming peer link (`peer:<linkId>`). */
export function peerPrincipalId(linkId: string): string {
    if (!isLowerHex32(linkId)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Peer link id must be 32 hex chars.");
    }

    return `${PEER_PRINCIPAL_PREFIX}${linkId}`;
}

/** True iff `id` is a valid peer principal identifier (`peer:<32-hex>`). */
export function isPeerPrincipalId(id: string | undefined): boolean {
    return (
        typeof id === "string" &&
        id.startsWith(PEER_PRINCIPAL_PREFIX) &&
        isLowerHex32(id.slice(PEER_PRINCIPAL_PREFIX.length))
    );
}

/** Construct a validated immutable `PeerOrigin` stamp for a link (no paths, URLs, or tokens). */
export function createPeerOrigin(linkId: string): PeerOrigin {
    const principalId = peerPrincipalId(linkId);

    return Object.freeze({ linkId, principalId });
}

/** Strictly validate an existing or supplied `PeerOrigin` record. */
export function validatePeerOrigin(value: unknown): PeerOrigin {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Peer origin must be an object.");
    }

    assertAllowedKeys(value, PEER_ORIGIN_KEYS, "Peer origin");

    if (!isLowerHex32(value.linkId)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Peer origin linkId is invalid.");
    }

    const expectedPrincipal = peerPrincipalId(value.linkId);

    if (value.principalId !== expectedPrincipal) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Peer origin principalId does not match linkId.",
        );
    }

    return Object.freeze({ linkId: value.linkId, principalId: expectedPrincipal });
}

/** Build the non-owner per-link principal for a verified incoming link on server B. */
export function createPeerPrincipal(link: StoredIncomingLink): PeerPrincipal {
    const id = peerPrincipalId(link.linkId);

    return Object.freeze({
        kind: "peer",
        id,
        role: "peer",
        linkId: link.linkId,
        peerId: link.peerId,
        peerName: link.peerName,
        ceiling: link.ceiling,
        ...(link.folderBindings === undefined ? {} : { folderBindings: link.folderBindings }),
        ...(link.worktreeRepoRoots === undefined
            ? {}
            : { worktreeRepoRoots: link.worktreeRepoRoots }),
    });
}

/** True iff the link's ceiling grants `scope`. */
export function hasPeerScope(principal: PeerPrincipal, scope: PeerScope): boolean {
    return principal.ceiling.scopes.includes(scope);
}

/** Enforce that the link's ceiling grants `scope`, else throw `403 SCOPE_FORBIDDEN`. */
export function assertPeerScope(principal: PeerPrincipal, scope: PeerScope): void {
    if (!hasPeerScope(principal, scope)) {
        throw new PeerProtocolError(
            "SCOPE_FORBIDDEN",
            403,
            `Peer link does not grant the required '${scope}' scope.`,
        );
    }
}

/**
 * Single narrow session fence policy (§D, rules 39–41):
 * - Missing, removed, and non-ordinary/subagent/internal conversations -> 404.
 * - PiP conversations -> 403 (excluded from lists).
 * - Workspace-URI sessions (`ssh://`, `gondolin://`, `remote://`, etc.) -> 403 (excluded from lists).
 * - Another link's `peerOrigin` session -> 404 even when reach is `"all"` (rule 41).
 * - This link's own `peerOrigin` session (and its forks/linked descendants) -> allowed.
 * - Ordinary local session -> allowed iff reach is `"all"`, else 404.
 */
export function evaluatePeerSessionAccess(
    principal: PeerPrincipal,
    subject: PeerSessionSubject,
): PeerSessionAccessDecision {
    if (!subject.exists) {
        return Object.freeze({
            allowed: false,
            status: 404,
            code: "SESSION_NOT_FOUND",
            reason: "missing",
        });
    }

    if (subject.removed) {
        return Object.freeze({
            allowed: false,
            status: 404,
            code: "SESSION_NOT_FOUND",
            reason: "removed",
        });
    }

    if (subject.isSubagentOrInternal) {
        return Object.freeze({
            allowed: false,
            status: 404,
            code: "SESSION_NOT_FOUND",
            reason: "internal",
        });
    }

    if (subject.isPip) {
        return Object.freeze({
            allowed: false,
            status: 403,
            code: "SESSION_FORBIDDEN",
            reason: "pip",
        });
    }

    if (
        subject.isWorkspace &&
        !(
            principal.ceiling.sandboxOnly === true &&
            isOwnBoundPeerSandbox(principal.linkId, subject)
        )
    ) {
        if (subject.peerOrigin !== undefined && subject.peerOrigin.linkId !== principal.linkId) {
            return Object.freeze({
                allowed: false,
                status: 404,
                code: "SESSION_NOT_FOUND",
                reason: "foreign_peer_origin",
            });
        }

        return Object.freeze({
            allowed: false,
            status: 403,
            code: "WORKSPACE_FORBIDDEN",
            reason: "workspace",
        });
    }

    if (subject.peerOrigin !== undefined) {
        if (subject.peerOrigin.linkId !== principal.linkId) {
            return Object.freeze({
                allowed: false,
                status: 404,
                code: "SESSION_NOT_FOUND",
                reason: "foreign_peer_origin",
            });
        }

        if (
            principal.ceiling.sandboxOnly === true &&
            !isOwnBoundPeerSandbox(principal.linkId, subject)
        ) {
            return Object.freeze({
                allowed: false,
                status: 403,
                code: "WORKSPACE_FORBIDDEN",
                reason: "sandbox_required",
            });
        }

        return Object.freeze({ allowed: true });
    }

    if (principal.ceiling.sandboxOnly === true) {
        return Object.freeze({
            allowed: false,
            status: 404,
            code: "SESSION_NOT_FOUND",
            reason: "outside_own_reach",
        });
    }

    if (principal.ceiling.reach === "all") {
        return Object.freeze({ allowed: true });
    }

    return Object.freeze({
        allowed: false,
        status: 404,
        code: "SESSION_NOT_FOUND",
        reason: "outside_own_reach",
    });
}

function denialMessageForSessionReason(reason: PeerSessionDenialReason): string {
    if (reason === "pip") {
        return "PiP conversations cannot be accessed through a peer link.";
    }

    if (reason === "workspace") {
        return "Remote or sandbox workspace sessions cannot be accessed through a peer link.";
    }

    if (reason === "sandbox_required") {
        return "This peer link only allows access to its own sandboxed sessions.";
    }

    return "Session not found.";
}

/** True iff `principal` may see/read `subject` under the peer fence. */
export function canPeerSeeSession(principal: PeerPrincipal, subject: PeerSessionSubject): boolean {
    return evaluatePeerSessionAccess(principal, subject).allowed;
}

/** Enforce the peer session fence and throw a typed `PeerProtocolError` (403/404) when denied. */
export function assertPeerSessionAccess(
    principal: PeerPrincipal,
    subject: PeerSessionSubject,
): void {
    const decision = evaluatePeerSessionAccess(principal, subject);

    if (decision.allowed) {
        return;
    }

    throw new PeerProtocolError(
        decision.code,
        decision.status,
        denialMessageForSessionReason(decision.reason),
    );
}

function requiredScopeForIntent(operation: Exclude<PeerOperationIntent, "manage">): PeerScope {
    if (operation === "archive") {
        return "stop";
    }

    return operation;
}

function isOwnOriginSubject(principal: PeerPrincipal, subject: PeerSessionSubject): boolean {
    return (
        subject.peerOrigin !== undefined &&
        subject.peerOrigin.linkId === principal.linkId &&
        subject.peerOrigin.principalId === principal.id
    );
}

/**
 * Evaluate B-side non-owner peer authority for an incoming operation (§D, §E, rules 39–41, 48).
 *
 * - Missing `role` fails safe to `"agent"`.
 * - Agents require `principal.ceiling.allowAgents === true`.
 * - Agents can NEVER approve or manage links (403 `ROLE_FORBIDDEN`).
 * - Agent reads (`list`, `read`) follow `evaluatePeerSessionAccess` (reach + no PiP/workspace/foreign origin).
 * - Agent writes (`message`, `stop`, `archive`, and post-create `start` targets) are ALWAYS fenced to
 *   THIS link's own `peerOrigin` sessions, even when `reach === "all"` (Drive).
 */
export function evaluatePeerIncomingOperationAccess(
    input: EvaluatePeerIncomingOperationInput,
): PeerIncomingOperationDecision {
    const effectiveRole: PeerCallerRole = input.role === "person" ? "person" : "agent";
    const { principal, operation, subject } = input;

    if (
        principal.kind !== "peer" ||
        principal.role !== "peer" ||
        !isPeerPrincipalId(principal.id) ||
        !isLowerHex32(principal.linkId) ||
        principal.id !== peerPrincipalId(principal.linkId)
    ) {
        return Object.freeze({
            allowed: false,
            effectiveRole,
            status: 403,
            code: "ROLE_FORBIDDEN",
            reason: "invalid_principal",
            message: "Peer requests require a valid non-owner per-link principal.",
        });
    }

    if (operation === "manage") {
        return Object.freeze({
            allowed: false,
            effectiveRole,
            status: 403,
            code: "ROLE_FORBIDDEN",
            reason: "manage_forbidden",
            message: "Peer links cannot manage settings, people, or peer links.",
        });
    }

    if (operation === "approve") {
        if (effectiveRole !== "person") {
            return Object.freeze({
                allowed: false,
                effectiveRole,
                status: 403,
                code: "ROLE_FORBIDDEN",
                reason: "approve_forbidden",
                message: "Agents cannot approve Lancet Guard requests.",
            });
        }

        if (!hasPeerScope(principal, "approve")) {
            return Object.freeze({
                allowed: false,
                effectiveRole,
                status: 403,
                code: "SCOPE_FORBIDDEN",
                reason: "scope_forbidden",
                message: "Peer link does not grant the required 'approve' scope.",
            });
        }

        if (subject !== undefined) {
            const base = evaluatePeerSessionAccess(principal, subject);

            if (!base.allowed) {
                return Object.freeze({
                    allowed: false,
                    effectiveRole,
                    status: base.status,
                    code: base.code,
                    reason: base.reason,
                    message: denialMessageForSessionReason(base.reason),
                });
            }

            if (!isOwnOriginSubject(principal, subject)) {
                return Object.freeze({
                    allowed: false,
                    effectiveRole,
                    status: 403,
                    code: "SESSION_FORBIDDEN",
                    reason: "approve_requires_own_origin",
                    message: "Remote approvals are limited to sessions started by this peer link.",
                });
            }
        }

        return Object.freeze({ allowed: true, effectiveRole, operation });
    }

    if (effectiveRole === "agent" && principal.ceiling.allowAgents !== true) {
        return Object.freeze({
            allowed: false,
            effectiveRole,
            status: 403,
            code: "ROLE_FORBIDDEN",
            reason: "ceiling_disallows_agents",
            message: "Agent access is not allowed by this peer link's ceiling.",
        });
    }

    const requiredScope = requiredScopeForIntent(operation);

    if (!hasPeerScope(principal, requiredScope)) {
        return Object.freeze({
            allowed: false,
            effectiveRole,
            status: 403,
            code: "SCOPE_FORBIDDEN",
            reason: "scope_forbidden",
            message: `Peer link does not grant the required '${requiredScope}' scope.`,
        });
    }

    if (operation === "list") {
        return Object.freeze({ allowed: true, effectiveRole, operation });
    }

    if (operation === "start") {
        if (subject !== undefined) {
            const base = evaluatePeerSessionAccess(principal, subject);

            if (!base.allowed) {
                return Object.freeze({
                    allowed: false,
                    effectiveRole,
                    status: base.status,
                    code: base.code,
                    reason: base.reason,
                    message: denialMessageForSessionReason(base.reason),
                });
            }

            if (!isOwnOriginSubject(principal, subject)) {
                return Object.freeze({
                    allowed: false,
                    effectiveRole,
                    status: 403,
                    code: "SESSION_FORBIDDEN",
                    reason: "start_target_not_own_origin",
                    message: "Start session target is not owned by this peer link.",
                });
            }
        }

        return Object.freeze({ allowed: true, effectiveRole, operation });
    }

    // Session-targeted operations: `read`, `message`, `stop`, `archive`.
    if (subject === undefined) {
        return Object.freeze({
            allowed: false,
            effectiveRole,
            status: 404,
            code: "SESSION_NOT_FOUND",
            reason: "missing",
            message: "Session not found.",
        });
    }

    const base = evaluatePeerSessionAccess(principal, subject);

    if (!base.allowed) {
        return Object.freeze({
            allowed: false,
            effectiveRole,
            status: base.status,
            code: base.code,
            reason: base.reason,
            message: denialMessageForSessionReason(base.reason),
        });
    }

    if (
        effectiveRole === "agent" &&
        operation !== "read" &&
        !isOwnOriginSubject(principal, subject)
    ) {
        return Object.freeze({
            allowed: false,
            effectiveRole,
            status: 403,
            code: "SESSION_FORBIDDEN",
            reason: "agent_write_requires_own_origin",
            message:
                "Agent mutations are fenced to sessions started by this peer link, even with Drive.",
        });
    }

    return Object.freeze({ allowed: true, effectiveRole, operation });
}

/** Enforce B-side non-owner peer operation access and throw `PeerProtocolError` on denial. */
export function assertPeerIncomingOperationAccess(input: EvaluatePeerIncomingOperationInput): void {
    const decision = evaluatePeerIncomingOperationAccess(input);

    if (!decision.allowed) {
        throw new PeerProtocolError(decision.code, decision.status, decision.message);
    }
}

/** Refuse workspace provider addresses for any `peerOrigin` session or descendant (rule 39). */
export function assertPeerOriginNoWorkspace(
    peerOrigin: PeerOrigin | undefined,
    isWorkspace: boolean,
): void {
    if (peerOrigin !== undefined && isWorkspace) {
        throw new PeerProtocolError(
            "WORKSPACE_FORBIDDEN",
            403,
            "Peer-origin sessions cannot use remote or sandbox workspaces.",
        );
    }
}

/** Refuse peer-to-peer chaining from any `peerOrigin` session or descendant (rule 39). */
export function assertPeerOriginNoChaining(peerOrigin: PeerOrigin | undefined): void {
    if (peerOrigin !== undefined) {
        throw new PeerProtocolError(
            "ROLE_FORBIDDEN",
            403,
            "Peer-origin sessions cannot use other peer links.",
        );
    }
}

/**
 * Snapshot and canonically normalize an owner's default model list (for example `subagentModels`)
 * at offer-creation time so later local setting changes never retroactively widen an existing link.
 */
export function snapshotDefaultPeerModels(models: readonly string[]): readonly string[] {
    const seen = new Set<string>();

    for (const raw of models) {
        try {
            seen.add(validatePeerModelId(raw));
        } catch {
            // Skip invalid legacy entries rather than blocking offer creation.
        }
    }

    return Object.freeze([...seen].sort());
}

/**
 * Compute the allowed `provider/modelId` list for a link (§D, rules 40 and 47):
 * - Uses ONLY the intersection of B's currently available models and the link's stored explicit
 *   `ceiling.models` grant.
 * - An empty `ceiling.models` authorizes ZERO models (never falls back to current server-wide
 *   settings, so narrowing to empty or enlarging local defaults cannot widen a link).
 */
export function resolvePeerAllowedModels(
    ceiling: PeerCeiling,
    availableModelIds: readonly string[],
): readonly string[] {
    if (ceiling.models.length === 0) {
        return Object.freeze([]);
    }

    const available = new Set(availableModelIds);
    const allowed: string[] = [];
    const seen = new Set<string>();

    for (const raw of ceiling.models) {
        let modelId: string;

        try {
            modelId = validatePeerModelId(raw);
        } catch {
            continue;
        }

        if (available.has(modelId) && !seen.has(modelId)) {
            seen.add(modelId);
            allowed.push(modelId);
        }
    }

    return Object.freeze(allowed.sort());
}

/** Enforce that `modelId` falls within the link's stored allowed model scope (rules 40 and 47). */
export function assertPeerModelAllowed(
    ceiling: PeerCeiling,
    modelId: string,
    availableModelIds: readonly string[],
): void {
    const allowed = resolvePeerAllowedModels(ceiling, availableModelIds);

    if (!allowed.includes(modelId)) {
        throw new PeerProtocolError(
            "MODEL_FORBIDDEN",
            403,
            "Model is outside the peer link's allowed model scope.",
        );
    }
}

export interface ResolveCanonicalPeerLocalDirOptions {
    readonly isWorkspaceUri: (path: string) => boolean;
    readonly checkLocalDirectory: (path: string) => string;
    readonly workspaceMessage?: string;
    readonly folderMessage?: string;
    readonly status?: 400 | 403;
}

/**
 * Resolve a local directory path for peer folder bindings and start cwd validation:
 * - Rejects empty paths and workspace URIs before and after symlink resolution.
 * - Runs `checkLocalDirectory` (lexical/existence check) then `realpathSync` + `statSync().isDirectory()`
 *   so peer folder grants pin an actual filesystem directory rather than a lexical symlink string.
 * - Peer-only helper: leaves ordinary browser `Workspace.checkDirectory()` untouched.
 */
export function resolveCanonicalPeerLocalDir(
    rawPath: string | undefined,
    options: ResolveCanonicalPeerLocalDirOptions,
): string {
    const status = options.status ?? 403;
    const workspaceMessage =
        options.workspaceMessage ?? "Peer sessions cannot use remote or sandbox workspaces.";
    const folderMessage =
        options.folderMessage ?? "Bound peer folder is not an accessible local directory.";
    const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";

    if (trimmed === "") {
        throw new PeerProtocolError("FOLDER_FORBIDDEN", status, folderMessage);
    }

    if (options.isWorkspaceUri(trimmed)) {
        throw new PeerProtocolError("WORKSPACE_FORBIDDEN", status, workspaceMessage);
    }

    let checked: string;

    try {
        checked = options.checkLocalDirectory(trimmed);
    } catch {
        throw new PeerProtocolError("FOLDER_FORBIDDEN", status, folderMessage);
    }

    if (options.isWorkspaceUri(checked)) {
        throw new PeerProtocolError("WORKSPACE_FORBIDDEN", status, workspaceMessage);
    }

    let real: string;

    try {
        real = realpathSync(checked);

        if (!statSync(real).isDirectory()) {
            throw new Error("not a directory");
        }
    } catch {
        throw new PeerProtocolError("FOLDER_FORBIDDEN", status, folderMessage);
    }

    if (options.isWorkspaceUri(real)) {
        throw new PeerProtocolError("WORKSPACE_FORBIDDEN", status, workspaceMessage);
    }

    return real;
}

/**
 * Validate explicit owner-configured local folder bindings (`label -> local non-workspace path`).
 * Resolves symlinks to the actual filesystem directory before pinning each label.
 * Default-deny: an empty or undefined map yields zero bound folders; never invents paths from labels.
 */
export function validatePeerFolderBindings(
    bindings: Readonly<Record<string, string>> | undefined,
    options: {
        readonly isWorkspaceUri: (path: string) => boolean;
        readonly checkLocalDirectory: (path: string) => string;
    },
): ReadonlyMap<string, string> {
    const resolved = new Map<string, string>();

    if (bindings === undefined) {
        return resolved;
    }

    if (!isPlainRecord(bindings)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Peer folder bindings must be a plain object.",
        );
    }

    const entries = Object.entries(bindings);

    if (entries.length > MAX_FOLDERS) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            400,
            `At most ${MAX_FOLDERS} peer folder bindings may be configured.`,
        );
    }

    for (const [rawLabel, rawPath] of entries) {
        const label = validatePeerDisplayName(rawLabel, "Folder label");

        if (resolved.has(label)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                `Duplicate peer folder binding label '${label}'.`,
            );
        }

        if (typeof rawPath !== "string" || rawPath.trim() === "") {
            throw new PeerProtocolError(
                "FOLDER_FORBIDDEN",
                400,
                `Bound folder '${label}' must specify a local directory path.`,
            );
        }

        if (rawPath.length > MAX_PEER_FOLDER_PATH_LENGTH || FORBIDDEN_PEER_TEXT.test(rawPath)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                `Bound folder '${label}' path is invalid.`,
            );
        }

        const canonical = resolveCanonicalPeerLocalDir(rawPath, {
            isWorkspaceUri: options.isWorkspaceUri,
            checkLocalDirectory: options.checkLocalDirectory,
            status: 400,
            workspaceMessage: `Bound folder '${label}' cannot point to a workspace URI.`,
            folderMessage: `Bound folder '${label}' is not an accessible local directory.`,
        });

        resolved.set(label, canonical);
    }

    return resolved;
}

const URI_SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/**
 * Structurally validate persisted B-only canonical folder bindings (`label -> absolute local path`)
 * against an allowed label list (`ceiling.folders`). Does not touch the filesystem so loading
 * `links.json` stays resilient if a previously pinned folder is temporarily unmounted; live
 * realpath/directory checks still fail closed at discovery and `start` time.
 */
export function validateStoredFolderBindings(
    raw: unknown,
    allowedLabels: readonly string[],
): Readonly<Record<string, string>> {
    if (!isPlainRecord(raw)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Peer folder bindings must be a plain object.",
        );
    }

    const entries = Object.entries(raw);

    if (entries.length > MAX_FOLDERS) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            400,
            `At most ${MAX_FOLDERS} peer folder bindings may be stored.`,
        );
    }

    const allowedSet = new Set(allowedLabels);
    const sorted = new Map<string, string>();

    for (const [rawLabel, rawPath] of entries) {
        const label = validatePeerDisplayName(rawLabel, "Folder label");

        if (label !== rawLabel || sorted.has(label)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Stored peer folder binding label is invalid or duplicated.",
            );
        }

        if (!allowedSet.has(label)) {
            throw new PeerProtocolError(
                "FOLDER_FORBIDDEN",
                400,
                `Folder binding '${label}' is outside the link's allowed folder labels.`,
            );
        }

        if (
            typeof rawPath !== "string" ||
            rawPath.length === 0 ||
            rawPath.length > MAX_PEER_FOLDER_PATH_LENGTH ||
            rawPath !== rawPath.trim() ||
            FORBIDDEN_PEER_TEXT.test(rawPath) ||
            URI_SCHEME_PREFIX_RE.test(rawPath) ||
            !isAbsolute(rawPath)
        ) {
            throw new PeerProtocolError(
                "FOLDER_FORBIDDEN",
                400,
                "Stored peer folder binding must be an absolute local directory path.",
            );
        }

        sorted.set(label, rawPath);
    }

    const out: Record<string, string> = {};

    for (const key of [...sorted.keys()].sort()) {
        out[key] = sorted.get(key)!;
    }

    return Object.freeze(out);
}

/**
 * Convert validated canonical bindings into a frozen sorted record, rejecting any label outside
 * `allowedLabels`.
 */
export function normalizeFolderBindingSubset(
    bindings: ReadonlyMap<string, string>,
    allowedLabels: readonly string[],
): Readonly<Record<string, string>> {
    const allowedSet = new Set(allowedLabels);
    const out: Record<string, string> = {};

    for (const key of [...bindings.keys()].sort()) {
        if (!allowedSet.has(key)) {
            throw new PeerProtocolError(
                "FOLDER_FORBIDDEN",
                400,
                `Folder binding '${key}' is not listed in the ceiling's allowed folders.`,
            );
        }

        out[key] = bindings.get(key)!;
    }

    return Object.freeze(out);
}

/**
 * Enforce monotone narrowing of already-pinned folder bindings: labels may be removed, never added
 * and never silently remapped to a different canonical path.
 */
export function assertNarrowedFolderBindings(
    current: Readonly<Record<string, string>>,
    next: ReadonlyMap<string, string>,
): Readonly<Record<string, string>> {
    const out: Record<string, string> = {};

    for (const key of [...next.keys()].sort()) {
        if (!Object.hasOwn(current, key)) {
            throw new PeerProtocolError(
                "CEILING_WIDENING",
                400,
                "Cannot add new folder bindings to an existing peer offer or link.",
            );
        }

        const nextPath = next.get(key)!;

        if (current[key] !== nextPath) {
            throw new PeerProtocolError(
                "CEILING_WIDENING",
                400,
                "Cannot remap an existing peer folder binding without a new pairing.",
            );
        }

        out[key] = nextPath;
    }

    return Object.freeze(out);
}

/**
 * Prune pinned folder bindings to match a narrowed ceiling's folder labels; preserves `undefined`
 * on older links that predate per-link pinned folder bindings.
 */
export function pruneFolderBindingsToCeiling(
    current: Readonly<Record<string, string>> | undefined,
    ceiling: PeerCeiling,
): Readonly<Record<string, string>> | undefined {
    if (ceiling.sandboxOnly === true) {
        return Object.freeze({});
    }

    if (current === undefined) {
        return undefined;
    }

    const allowed = new Set(ceiling.folders);
    const out: Record<string, string> = {};

    for (const key of Object.keys(current).sort()) {
        if (allowed.has(key)) {
            out[key] = current[key]!;
        }
    }

    return Object.freeze(out);
}

/**
 * Structurally validate persisted B-only pinned git repo roots (`label -> absolute local path`)
 * for worktree starts. Requires `ceiling.allowWorktree === true`, restricts keys to `ceiling.folders`,
 * and requires exact equality with `folderBindings[label]` whenever `folderBindings` is present.
 */
export function validateStoredWorktreeRepoRoots(
    raw: unknown,
    ceiling: PeerCeiling,
    folderBindings?: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
    if (ceiling.allowWorktree !== true) {
        throw new PeerProtocolError(
            "FOLDER_FORBIDDEN",
            400,
            "Worktree repository roots cannot be stored when allowWorktree is off.",
        );
    }

    const validated = validateStoredFolderBindings(raw, ceiling.folders);

    if (folderBindings !== undefined) {
        for (const [label, rootPath] of Object.entries(validated)) {
            if (!Object.hasOwn(folderBindings, label) || folderBindings[label] !== rootPath) {
                throw new PeerProtocolError(
                    "FOLDER_FORBIDDEN",
                    400,
                    `Worktree repository root '${label}' must match the pinned folder binding.`,
                );
            }
        }
    }

    return validated;
}

/**
 * Prune pinned worktree repo roots to match a narrowed ceiling (and optional narrowed folder bindings).
 * Clears to `undefined` whenever `ceiling.allowWorktree !== true`.
 */
export function pruneWorktreeRepoRootsToCeiling(
    current: Readonly<Record<string, string>> | undefined,
    ceiling: PeerCeiling,
    folderBindings?: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> | undefined {
    if (current === undefined || ceiling.allowWorktree !== true || ceiling.sandboxOnly === true) {
        return undefined;
    }

    const allowed = new Set(ceiling.folders);
    const out: Record<string, string> = {};

    for (const key of Object.keys(current).sort()) {
        if (!allowed.has(key)) {
            continue;
        }

        if (
            folderBindings !== undefined &&
            (!Object.hasOwn(folderBindings, key) || folderBindings[key] !== current[key])
        ) {
            continue;
        }

        out[key] = current[key]!;
    }

    return Object.freeze(out);
}

/**
 * Intersect `ceiling.folders` with B's explicit owner-configured local folder bindings.
 * Returns ONLY sanitized `{ label, worktree? }` entries — NEVER raw filesystem paths and NEVER unbound labels.
 */
export function resolvePeerAllowedFolders(
    ceiling: PeerCeiling,
    ownerBindings: ReadonlyMap<string, string>,
    eligibleWorktreeLabels?: ReadonlySet<string>,
): readonly PeerFolderDescriptor[] {
    if (ceiling.sandboxOnly === true || ownerBindings.size === 0 || ceiling.folders.length === 0) {
        return Object.freeze([]);
    }

    const out: PeerFolderDescriptor[] = [];

    for (const label of ceiling.folders) {
        if (ownerBindings.has(label)) {
            const worktree =
                ceiling.allowWorktree === true && eligibleWorktreeLabels?.has(label) === true;

            out.push(Object.freeze(worktree ? { label, worktree: true } : { label }));
        }
    }

    return Object.freeze(out);
}
