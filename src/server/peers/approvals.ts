/**
 * Server-B human-owner-only Lancet Guard approval relay bridge and shared exact-safe-display /
 * canonical challenge helpers (M4 slice 4a, §D, §E, §G, rule 48).
 *
 * Security invariants:
 * - Only real Lancet Guard pending requests (`bash`, `background`, `write`, `edit`) registered via
 *   `host.peerGuard.request` inside THIS link's own `peerOrigin` ordinary session and still-live
 *   authorized peer turn are eligible — never unrelated local sessions, other links, PiP,
 *   workspaces, schedules, subagents, `host.ask` forms, or `ownerOnly` prompts.
 * - Requires signed human role (`role === "person"`) and B's explicit `"approve"` scope grant.
 * - Exact safe display is all-or-nothing: if `subject` or `reason` contains hidden values, likely
 *   secrets, control/invisible/bidi/non-ASCII-space characters, or exceeds exact bounds, ZERO
 *   command/reason text leaves B and NO challenge is minted (item is returned `displayable: false`
 *   so A directs the person to B).
 * - Every remote decision is bound to a server-instance-scoped canonical challenge covering link,
 *   pinned identity, session, pending request id, task/call id, exact payload hash, turn context,
 *   and live policy generation; consumed synchronously and atomically ONCE via `answerExact`.
 * - Audits decisions as the peer principal (`peer:<linkId>` / `peer: <name> (<shortId>)`), never
 *   as B's owner, and NEVER logs commands, guard reasons, or sensitive values in audit or results.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import { addActivity } from "../collab.ts";
import { ChatDoc, DecisionsDoc } from "../docs.ts";
import { describe } from "../errors.ts";
import { INVISIBLE_CLASS } from "../fence.ts";
import type { HiddenValues } from "../hidden.ts";
import type { ApprovalRequest, PeerGuardContext } from "../host.ts";
import { findLikelySecret } from "../secret-scan.ts";
import {
    DOMAIN_APPROVAL_CHALLENGE,
    DOMAIN_APPROVAL_PAYLOAD,
    encodeCanonicalFrame,
} from "./canonical.ts";
import {
    assertPeerIncomingOperationAccess,
    createPeerPrincipal,
    evaluatePeerIncomingOperationAccess,
    type PeerPrincipal,
} from "./fence.ts";
import { type PeerId, peerIdsEqual } from "./identity.ts";
import {
    isLowerHex64,
    MAX_PEER_APPROVAL_REASON_BYTES,
    MAX_PEER_APPROVAL_SUBJECT_BYTES,
    MAX_PEER_APPROVAL_SUBJECT_LINES,
    MAX_PEER_APPROVALS_LIST,
    PEER_PROTOCOL_VERSION,
    PeerProtocolError,
} from "./limits.ts";
import { peerDisplayName } from "./mutations.ts";
import type { PeerService } from "./service.ts";
import type { PeerCallerRole } from "./wire.ts";

const context = BACKGROUND_CONTEXT;

/** Real Lancet Guard tool names eligible for peer approval relay (never forms or arbitrary tools). */
export const PEER_APPROVAL_TOOLS = ["bash", "background", "write", "edit"] as const;
export type PeerApprovalTool = (typeof PEER_APPROVAL_TOOLS)[number];

const GUARD_TOOL_SET = new Set<string>(PEER_APPROVAL_TOOLS);

/** Closed reason enum when an approval cannot be displayed safely in full on A (direct to B). */
export const PEER_APPROVAL_LOCAL_ONLY_REASONS = [
    "hidden_value",
    "likely_secret",
    "ambiguous_text",
    "oversize",
] as const;
export type PeerApprovalLocalOnlyReason = (typeof PEER_APPROVAL_LOCAL_ONLY_REASONS)[number];

export type PeerApprovalDecision = "allow" | "deny";

/** Wire DTO for one pending Lancet Guard request on B (displayable OR safe local-only notice). */
export type PeerApprovalItem =
    | {
          readonly displayable: true;
          readonly challenge: string;
          readonly payloadHash: string;
          readonly sessionId: number;
          readonly tool: PeerApprovalTool;
          readonly subject: string;
          readonly reason: string;
          readonly score: number | null;
          readonly createdAt: number;
      }
    | {
          readonly displayable: false;
          readonly sessionId: number;
          readonly tool: PeerApprovalTool;
          readonly createdAt: number;
          readonly localOnlyReason: PeerApprovalLocalOnlyReason;
      };

export interface PeerApprovalsListResponse {
    readonly approvals: readonly PeerApprovalItem[];
    readonly truncated: boolean;
}

export interface PeerApprovalDecideRequest {
    readonly challenge: string;
    readonly sessionId: number;
    readonly decision: PeerApprovalDecision;
    readonly payloadHash: string;
}

/** Strict redacted decision result: never contains command, reason, or sensitive text. */
export interface PeerApprovalDecideResponse {
    readonly ok: true;
    readonly sessionId: number;
    readonly decision: PeerApprovalDecision;
    readonly status: "decided";
}

/** Control, invisible, bidi, surrogate, private-use, unassigned, and blank-letter code points. */
const INVISIBLE_OR_CONTROL_RE = new RegExp(
    `[${INVISIBLE_CLASS}\\p{Bidi_Control}\\u2028\\u2029]`,
    "u",
);
/** Non-ASCII Unicode space separators (e.g. NBSP, thin space) that spoof ASCII space in commands. */
const NON_ASCII_SPACE_RE = /(?![ ])\p{Zs}/u;
/** Explicit ANSI/VT escape starters. */
const ESCAPE_CHAR_RE = /[\x1b\x9b]/;
/** Defense-in-depth credential patterns blocked from remote approval display. */
const PAIRING_STRING_RE = /pocket-pair-v1:[A-Za-z0-9_-]+/;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/i;
const COOKIE_TOKEN_RE = /\bpocket_(?:auth|push)=[^;\s]+/i;

const MAX_ACTIVE_CHALLENGES_PER_LINK = 128;
const MAX_ACTIVE_CHALLENGES_GLOBAL = 512;
const MAX_STORED_PEER_INTENTS = 32;

export type ExactSafeDisplayVerdict =
    { readonly ok: true } | { readonly ok: false; readonly reason: PeerApprovalLocalOnlyReason };

function hasCredentialPattern(text: string): boolean {
    return PAIRING_STRING_RE.test(text) || BEARER_RE.test(text) || COOKIE_TOKEN_RE.test(text);
}

/**
 * Verify that `subject` and `reason` can be displayed verbatim as inert plain text with zero
 * truncation, zero hidden/secret leakage, and zero visually ambiguous or control characters.
 *
 * All-or-nothing: NEVER mutates, strips, or truncates. If any check fails, the caller must NOT
 * offer remote approval and must direct the human to server B.
 */
export function evaluateExactSafeApprovalDisplay(input: {
    readonly subject: unknown;
    readonly reason: unknown;
    readonly sessionId?: number;
    readonly hidden?: Pick<HiddenValues, "replace">;
}): ExactSafeDisplayVerdict {
    const { subject, reason, sessionId, hidden } = input;

    if (
        typeof subject !== "string" ||
        typeof reason !== "string" ||
        !subject.isWellFormed() ||
        !reason.isWellFormed() ||
        subject.trim().length === 0 ||
        reason.trim().length === 0
    ) {
        return { ok: false, reason: "ambiguous_text" };
    }

    if (
        Buffer.byteLength(subject, "utf8") > MAX_PEER_APPROVAL_SUBJECT_BYTES ||
        subject.split("\n").length > MAX_PEER_APPROVAL_SUBJECT_LINES ||
        Buffer.byteLength(reason, "utf8") > MAX_PEER_APPROVAL_REASON_BYTES
    ) {
        return { ok: false, reason: "oversize" };
    }

    if (hidden !== undefined) {
        const scopeId = sessionId ?? 0;

        if (
            hidden.replace(subject, scopeId) !== subject ||
            hidden.replace(reason, scopeId) !== reason
        ) {
            return { ok: false, reason: "hidden_value" };
        }
    }

    if (
        findLikelySecret(subject) !== undefined ||
        findLikelySecret(reason) !== undefined ||
        hasCredentialPattern(subject) ||
        hasCredentialPattern(reason)
    ) {
        return { ok: false, reason: "likely_secret" };
    }

    // Reason must be strictly single-line with no control/invisible/bidi/non-ASCII spaces.
    if (
        ESCAPE_CHAR_RE.test(reason) ||
        INVISIBLE_OR_CONTROL_RE.test(reason) ||
        NON_ASCII_SPACE_RE.test(reason)
    ) {
        return { ok: false, reason: "ambiguous_text" };
    }

    // Subject allows LF (`\n`) for multiline shell commands; CR, tabs, controls, invisibles, bidi,
    // and non-ASCII spaces are all rejected so the displayed text matches what runs verbatim.
    const subjectWithoutLf = subject.replace(/\n/g, "");

    if (
        ESCAPE_CHAR_RE.test(subject) ||
        INVISIBLE_OR_CONTROL_RE.test(subjectWithoutLf) ||
        NON_ASCII_SPACE_RE.test(subjectWithoutLf)
    ) {
        return { ok: false, reason: "ambiguous_text" };
    }

    return { ok: true };
}

/** Normalize an optional numeric guard score cleanly (`null` when absent). */
export function normalizeApprovalScore(score: number | undefined): number | null {
    if (score === undefined || !Number.isFinite(score)) {
        return null;
    }

    return Math.round(score * 1_000_000) / 1_000_000;
}

/**
 * Deterministic SHA-256 hex digest over the exact displayed Lancet Guard approval payload.
 * Computed identically by B when issuing and by A when validating & answering a challenge.
 */
export function computePeerApprovalPayloadHash(input: {
    readonly sessionId: number;
    readonly tool: PeerApprovalTool;
    readonly subject: string;
    readonly reason: string;
    readonly score: number | null;
    readonly createdAt: number;
}): string {
    const frame = encodeCanonicalFrame(DOMAIN_APPROVAL_PAYLOAD, [
        PEER_PROTOCOL_VERSION,
        input.sessionId,
        input.tool,
        input.subject,
        input.reason,
        input.score === null ? null : String(input.score),
        input.createdAt,
    ]);

    return createHash("sha256").update(frame).digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
    if (!isLowerHex64(a) || !isLowerHex64(b)) {
        return false;
    }

    return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function peerGuardMatches(a: PeerGuardContext, b: PeerGuardContext): boolean {
    return (
        a.principalId === b.principalId &&
        a.peerId === b.peerId &&
        a.scope === b.scope &&
        (a.role ?? "person") === (b.role ?? "person") &&
        a.turnEntry === b.turnEntry
    );
}

interface IssuedApprovalChallenge {
    readonly challenge: string;
    readonly payloadHash: string;
    readonly linkId: string;
    readonly peerId: PeerId;
    readonly principalId: string;
    readonly sessionId: number;
    readonly approvalId: string;
    readonly taskId: number;
    readonly callId: string;
    readonly tool: PeerApprovalTool;
    readonly createdAt: number;
    readonly peerGuard: PeerGuardContext;
    readonly request: ApprovalRequest;
    readonly serviceGeneration: number;
    readonly linkPolicyGeneration: number;
    readonly grantSnapshot: string;
    consumed: boolean;
    inFlight: boolean;
}

interface ValidatedLiveChallenge {
    readonly currentPrincipal: PeerPrincipal;
    readonly entry: IssuedApprovalChallenge;
    readonly convId: ConversationId;
    readonly livePending: ApprovalRequest;
}

function grantSnapshotOf(principal: PeerPrincipal): string {
    return `${principal.ceiling.scopes.join(",")}|${principal.ceiling.reach}|${principal.ceiling.sandboxOnly === true ? "sandbox" : "normal"}`;
}

/**
 * Server-B volatile approval relay bridge scoped to one enabled Peers lifetime.
 * Mints restart-invalidated, policy-generation-bound canonical challenges for eligible pending
 * Lancet Guard requests and consumes each at most once via `Approvals.answerExact`.
 */
export class PeerApprovalsBridge {
    readonly #app: PocketApp;
    readonly #serverInstanceId = randomBytes(16).toString("hex");
    readonly #byChallenge = new Map<string, IssuedApprovalChallenge>();
    readonly #challengesByLink = new Map<string, Set<string>>();
    readonly #challengesByRequest = new WeakMap<ApprovalRequest, Set<string>>();
    readonly #inFlightRequests = new WeakSet<ApprovalRequest>();
    readonly #unsub: () => void;
    #disposed = false;

    constructor(app: PocketApp) {
        this.#app = app;
        this.#unsub = app.approvals.observe((change) => {
            if (change.event === "resolved") {
                this.#dropRequest(change.request);
            }
        });
    }

    /** Dispose subscriptions and immediately invalidate every outstanding challenge. */
    dispose(): void {
        if (this.#disposed) {
            return;
        }

        this.#disposed = true;
        this.#unsub();
        this.#byChallenge.clear();
        this.#challengesByLink.clear();
    }

    /** Immediately invalidate all challenges minted for `linkId` (on narrow, revoke, or expiry). */
    invalidateLink(linkId: string): void {
        const set = this.#challengesByLink.get(linkId);

        if (set === undefined) {
            return;
        }

        for (const challenge of [...set]) {
            const entry = this.#byChallenge.get(challenge);

            if (entry !== undefined) {
                this.#dropEntry(entry);
            }
        }

        this.#challengesByLink.delete(linkId);
    }

    /** Active challenge count (diagnostic/test helper). */
    activeChallengeCount(linkId?: string): number {
        if (linkId === undefined) {
            return this.#byChallenge.size;
        }

        return this.#challengesByLink.get(linkId)?.size ?? 0;
    }

    /**
     * List current eligible Lancet Guard approvals for `principal` (human role + `approve` scope).
     * Strictly filters to this link's own `peerOrigin` ordinary sessions and live authorized peer
     * turns; returns `displayable: false` without payload whenever exact safe display is impossible.
     */
    listForPrincipal(input: {
        readonly principal: PeerPrincipal;
        readonly role: PeerCallerRole;
        readonly service: PeerService;
        readonly serviceGeneration: number;
        readonly linkPolicyGeneration: number;
        readonly sessionId?: number;
    }): PeerApprovalsListResponse {
        if (this.#disposed) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        const { principal, role, service, serviceGeneration, linkPolicyGeneration, sessionId } =
            input;

        if (role !== "person") {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Agents cannot access Lancet Guard approvals.",
            );
        }

        if (sessionId !== undefined) {
            assertPeerIncomingOperationAccess({
                principal,
                role: "person",
                operation: "approve",
                subject: this.#app.peerSessionSubject(sessionId as unknown as ConversationId),
            });
        } else {
            assertPeerIncomingOperationAccess({
                principal,
                role: "person",
                operation: "approve",
            });
        }

        const pending = this.#app.approvals
            .all()
            .slice()
            .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
        const items: PeerApprovalItem[] = [];
        let truncated = false;

        for (const request of pending) {
            const eligible = this.#checkEligibleRequest(principal, request, sessionId);

            if (eligible === undefined) {
                continue;
            }

            if (items.length >= MAX_PEER_APPROVALS_LIST) {
                truncated = true;
                break;
            }

            const { convId, targetSessionId, tool, taskId, callId, peerGuard } = eligible;
            const verdict = evaluateExactSafeApprovalDisplay({
                subject: request.subject,
                reason: request.reason,
                sessionId: targetSessionId,
                hidden: this.#app.hidden,
            });

            if (!verdict.ok) {
                items.push(
                    Object.freeze({
                        displayable: false,
                        sessionId: targetSessionId,
                        tool,
                        createdAt: request.createdAt,
                        localOnlyReason: verdict.reason,
                    }),
                );
                continue;
            }

            const score = normalizeApprovalScore(request.score);
            const payloadHash = computePeerApprovalPayloadHash({
                sessionId: targetSessionId,
                tool,
                subject: request.subject,
                reason: request.reason,
                score,
                createdAt: request.createdAt,
            });
            const grantSnapshot = grantSnapshotOf(principal);
            const challenge = this.#computeChallenge({
                principal,
                sessionId: targetSessionId,
                approvalId: request.id,
                taskId,
                callId,
                createdAt: request.createdAt,
                peerGuard,
                payloadHash,
                serviceGeneration,
                linkPolicyGeneration,
                grantSnapshot,
            });

            if (this.#app.approvals.getPending(request.id) !== request) {
                continue;
            }

            // Double-check live turn authorization right before registering the challenge.
            if (!this.#app.isPeerGuardAuthorized(convId, peerGuard)) {
                continue;
            }

            this.#registerChallenge({
                challenge,
                payloadHash,
                linkId: principal.linkId,
                peerId: principal.peerId,
                principalId: principal.id,
                sessionId: targetSessionId,
                approvalId: request.id,
                taskId,
                callId,
                tool,
                createdAt: request.createdAt,
                peerGuard: Object.freeze({ ...peerGuard }),
                request,
                serviceGeneration,
                linkPolicyGeneration,
                grantSnapshot,
                consumed: false,
                inFlight: false,
            });

            items.push(
                Object.freeze({
                    displayable: true,
                    challenge,
                    payloadHash,
                    sessionId: targetSessionId,
                    tool,
                    subject: request.subject,
                    reason: request.reason,
                    score,
                    createdAt: request.createdAt,
                }),
            );
        }

        // Guard against service disable or policy change during synchronous enumeration.
        if (this.#app.peerService() !== service || service.generation !== serviceGeneration) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        return Object.freeze({
            approvals: Object.freeze(items),
            truncated,
        });
    }

    /**
     * Fail-closed durable-intent + atomic-consume approval decision.
     *
     * Lifecycle:
     * 1. Synchronously validate authority, identity, policy generation, live guard object identity,
     *    task/call binding, exact safe display, and payloadHash.
     * 2. Persist a durable attributed `PeerApprovalIntent` in `DecisionsDoc.peerIntents` BEFORE
     *    releasing the guard (fails closed with 503 `STORAGE_DAMAGED` on storage fault, leaving the
     *    live guard pending for B-local recovery). A pending intent is NEVER an effective grant on
     *    replay, restart, replacement, or revocation.
     * 3. Synchronously (zero intervening awaits) re-validate every live invariant, record the
     *    redacted incoming `approval.decided` audit entry strictly (failing closed on audit fault),
     *    and atomically consume the exact live `ApprovalRequest` once via `Approvals.answerExact`.
     *    If a racing local decision, revoke, narrow, task change, or restart won while Phase 2 was
     *    awaited, abort without calling `answerExact`, clean up only the stale intent (never
     *    touching `DecisionsDoc.calls`), and return the exact failure.
     * 4. Promote the intent into `DecisionsDoc.calls` and `ChatDoc` activity under the peer
     *    principal, surfacing any persistence failure truthfully rather than claiming success.
     */
    async decide(input: {
        readonly principal: PeerPrincipal;
        readonly role: PeerCallerRole;
        readonly service: PeerService;
        readonly serviceGeneration: number;
        readonly linkPolicyGeneration: number;
        readonly request: PeerApprovalDecideRequest;
        /** Optional test-only hook invoked right after Phase 1 durable intent commit and before Phase 2 recheck. */
        readonly afterIntentPersisted?: () => Promise<void> | void;
    }): Promise<PeerApprovalDecideResponse> {
        const pre = this.#validateLiveChallenge(input);
        const { entry, convId } = pre;

        if (entry.inFlight || this.#inFlightRequests.has(entry.request)) {
            throw new PeerProtocolError(
                "APPROVAL_STALE",
                409,
                "Approval request is already being decided.",
            );
        }

        entry.inFlight = true;
        this.#inFlightRequests.add(entry.request);

        const allow = input.request.decision === "allow";
        const actorName = peerDisplayName(pre.currentPrincipal);
        const decidedAt = Date.now();
        let intentPersisted = false;

        const clearStaleIntentBestEffort = async (): Promise<void> => {
            if (!intentPersisted) {
                return;
            }

            intentPersisted = false;

            await this.#app.harness
                .commit(async (tx) => {
                    const decisions = await tx.doc(DecisionsDoc, convId);

                    if (decisions.peerIntents?.[entry.challenge] !== undefined) {
                        delete decisions.peerIntents[entry.challenge];

                        if (Object.keys(decisions.peerIntents).length === 0) {
                            delete decisions.peerIntents;
                        }
                    }
                }, context)
                .catch((error: unknown) => {
                    this.#app.log(`stale peer approval intent not cleared: ${describe(error)}`);
                });
        };

        try {
            // Phase 1: Establish a durable attributed intent bound to the exact challenge, origin,
            // session, task, call, and peer principal BEFORE releasing the live guard.
            let intentStatus: "persisted" | "stale";

            try {
                intentStatus = await this.#app.harness.commit(async (tx) => {
                    if (this.#app.approvals.getPending(entry.approvalId) !== entry.request) {
                        return "stale" as const;
                    }

                    const decisions = await tx.doc(DecisionsDoc, convId);

                    if (decisions.calls[entry.callId] !== undefined) {
                        return "stale" as const;
                    }

                    // A Pi Durable draft copies what is assigned to it: read `peerIntents` back
                    // from the draft before mutating it.
                    decisions.peerIntents ??= {};
                    const intents = decisions.peerIntents;

                    intents[entry.challenge] = {
                        challenge: entry.challenge,
                        linkId: pre.currentPrincipal.linkId,
                        peerId: pre.currentPrincipal.peerId,
                        principalId: pre.currentPrincipal.id,
                        by: actorName,
                        sessionId: entry.sessionId,
                        approvalId: entry.approvalId,
                        taskId: entry.taskId,
                        callId: entry.callId,
                        tool: entry.tool,
                        allow,
                        payloadHash: entry.payloadHash,
                        at: decidedAt,
                    };

                    const keys = Object.keys(intents);

                    if (keys.length > MAX_STORED_PEER_INTENTS) {
                        keys.sort((a, b) => (intents[a]?.at ?? 0) - (intents[b]?.at ?? 0));

                        for (const oldKey of keys.slice(0, keys.length - MAX_STORED_PEER_INTENTS)) {
                            delete intents[oldKey];
                        }
                    }

                    return "persisted" as const;
                }, context);
            } catch (error) {
                this.#app.log(`peer approval intent not recorded: ${describe(error)}`);

                throw new PeerProtocolError(
                    "STORAGE_DAMAGED",
                    503,
                    "Approval decision could not be recorded.",
                );
            }

            if (intentStatus === "stale") {
                this.#dropEntry(entry);

                throw new PeerProtocolError(
                    "APPROVAL_STALE",
                    409,
                    "Approval request is no longer pending or valid.",
                );
            }

            intentPersisted = true;

            if (input.afterIntentPersisted !== undefined) {
                await input.afterIntentPersisted();
            }

            // Phase 2 (strictly synchronous, zero awaits): re-verify every authority, generation,
            // live guard object identity, task/call binding, and exact safe display right before
            // auditing and consuming the pending guard.
            let live: ValidatedLiveChallenge;

            try {
                live = this.#validateLiveChallenge(input);
            } catch (error) {
                await clearStaleIntentBestEffort();

                throw error;
            }

            if (live.entry !== entry || live.livePending !== entry.request) {
                this.#dropEntry(entry);
                await clearStaleIntentBestEffort();

                throw new PeerProtocolError(
                    "APPROVAL_STALE",
                    409,
                    "Approval request is no longer pending or valid.",
                );
            }

            const finalActorName = peerDisplayName(live.currentPrincipal);

            // Fail closed if the redacted peer audit log cannot be written before releasing guard.
            try {
                input.service.recordIncomingAuditStrict({
                    event: "approval.decided",
                    op: "peer.approvals.decide",
                    method: "POST",
                    role: "person",
                    linkId: live.currentPrincipal.linkId,
                    peerId: live.currentPrincipal.peerId,
                    peerName: live.currentPrincipal.peerName,
                    reason: `${allow ? "allowed" : "denied"}:${entry.tool}:session=${entry.sessionId}`,
                });
            } catch (error) {
                await clearStaleIntentBestEffort();

                throw error;
            }

            // Atomic synchronous consume: exact object match inside Approvals.answerExact prevents
            // any concurrent local or remote decision, superseding, or restart from double-consuming.
            entry.consumed = true;
            this.#dropEntry(entry);

            const answered = this.#app.approvals.answerExact(live.livePending, {
                allow,
                by: finalActorName,
            });

            if (!answered) {
                await clearStaleIntentBestEffort();

                throw new PeerProtocolError(
                    "APPROVAL_STALE",
                    409,
                    "Approval request is no longer pending or valid.",
                );
            }

            // Phase 3: Promote the durable intent into `DecisionsDoc.calls` and `ChatDoc` activity
            // strictly under the peer principal (NOT B's owner), with ZERO command text or guard
            // reason. Never swallows persistence failures as success.
            const actor = { id: live.currentPrincipal.id, name: finalActorName };

            try {
                await this.#app.harness.commit(async (tx) => {
                    const decisions = await tx.doc(DecisionsDoc, convId);

                    if (decisions.calls[entry.callId] === undefined) {
                        decisions.calls[entry.callId] = {
                            allow,
                            by: finalActorName,
                            userId: live.currentPrincipal.id,
                            at: decidedAt,
                        };
                    }

                    if (decisions.peerIntents?.[entry.challenge] !== undefined) {
                        delete decisions.peerIntents[entry.challenge];

                        if (Object.keys(decisions.peerIntents).length === 0) {
                            delete decisions.peerIntents;
                        }
                    }

                    addActivity(
                        await tx.doc(ChatDoc, convId),
                        actor,
                        `${allow ? "allowed" : "denied"} a ${entry.tool} call via peer approval`,
                    );
                }, context);
                intentPersisted = false;
            } catch (error) {
                this.#app.log(`peer approval decision finalization failed: ${describe(error)}`);

                throw new PeerProtocolError(
                    "STORAGE_DAMAGED",
                    503,
                    "Approval decision could not be finalized.",
                );
            }

            return Object.freeze({
                ok: true,
                sessionId: entry.sessionId,
                decision: input.request.decision,
                status: "decided",
            });
        } finally {
            entry.inFlight = false;
            this.#inFlightRequests.delete(entry.request);
        }
    }

    #validateLiveChallenge(input: {
        readonly principal: PeerPrincipal;
        readonly role: PeerCallerRole;
        readonly service: PeerService;
        readonly serviceGeneration: number;
        readonly linkPolicyGeneration: number;
        readonly request: PeerApprovalDecideRequest;
    }): ValidatedLiveChallenge {
        if (this.#disposed) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        const { principal, role, service, serviceGeneration, linkPolicyGeneration, request } =
            input;

        if (role !== "person") {
            throw new PeerProtocolError(
                "ROLE_FORBIDDEN",
                403,
                "Agents cannot approve Lancet Guard requests.",
            );
        }

        if (this.#app.peerService() !== service) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        if (service.storageFaulted) {
            throw new PeerProtocolError("STORAGE_DAMAGED", 503, "Peer storage is unavailable.");
        }

        const currentLink = service.getIncomingLink(principal.linkId);

        if (currentLink === undefined || !peerIdsEqual(currentLink.peerId, principal.peerId)) {
            throw new PeerProtocolError("INVALID_SIGNATURE", 401, "Peer link is no longer active.");
        }

        const currentPrincipal = createPeerPrincipal(currentLink);

        assertPeerIncomingOperationAccess({
            principal: currentPrincipal,
            role: "person",
            operation: "approve",
        });

        if (
            service.generation !== serviceGeneration ||
            service.linkPolicyGeneration(currentPrincipal.linkId) !== linkPolicyGeneration
        ) {
            const staleEntry = this.#byChallenge.get(request.challenge);

            if (staleEntry !== undefined && staleEntry.linkId === currentPrincipal.linkId) {
                this.#dropEntry(staleEntry);
            }

            throw new PeerProtocolError(
                "GENERATION_MISMATCH",
                403,
                "Peer link permissions changed.",
            );
        }

        const entry = this.#byChallenge.get(request.challenge);

        if (entry === undefined || entry.consumed) {
            throw new PeerProtocolError(
                "APPROVAL_STALE",
                409,
                "Approval request is no longer pending or valid.",
            );
        }

        // Bind caller identity & link strictly without consuming another link's challenge on mismatch.
        if (
            entry.linkId !== currentPrincipal.linkId ||
            !peerIdsEqual(entry.peerId, currentPrincipal.peerId) ||
            entry.principalId !== currentPrincipal.id
        ) {
            throw new PeerProtocolError(
                "APPROVAL_STALE",
                409,
                "Approval request is no longer pending or valid.",
            );
        }

        if (
            entry.sessionId !== request.sessionId ||
            !constantTimeHexEqual(entry.payloadHash, request.payloadHash)
        ) {
            throw new PeerProtocolError(
                "APPROVAL_STALE",
                409,
                "Approval request no longer matches the displayed challenge.",
            );
        }

        // Verify live policy generation and grant snapshot have not changed since challenge issue.
        if (
            service.generation !== entry.serviceGeneration ||
            service.linkPolicyGeneration(currentPrincipal.linkId) !== entry.linkPolicyGeneration ||
            grantSnapshotOf(currentPrincipal) !== entry.grantSnapshot
        ) {
            this.#dropEntry(entry);

            throw new PeerProtocolError(
                "GENERATION_MISMATCH",
                403,
                "Peer link permissions changed.",
            );
        }

        const convId = entry.sessionId as unknown as ConversationId;

        assertPeerIncomingOperationAccess({
            principal: currentPrincipal,
            role: "person",
            operation: "approve",
            subject: this.#app.peerSessionSubject(convId),
        });

        // Verify the exact same live pending ApprovalRequest object is still waiting on the same task/call.
        const livePending = this.#app.approvals.getPending(entry.approvalId);

        if (
            livePending === undefined ||
            livePending !== entry.request ||
            livePending.conversationId !== convId ||
            livePending.taskId !== entry.taskId ||
            livePending.callId !== entry.callId ||
            livePending.form !== undefined ||
            livePending.ownerOnly === true ||
            livePending.requestedBy !== currentPrincipal.id ||
            livePending.tool !== entry.tool ||
            livePending.createdAt !== entry.createdAt
        ) {
            this.#dropEntry(entry);

            throw new PeerProtocolError(
                "APPROVAL_STALE",
                409,
                "Approval request is no longer pending or valid.",
            );
        }

        const livePeerGuard = this.#app.approvals.peerGuardFor(livePending);

        if (
            livePeerGuard === undefined ||
            !peerGuardMatches(livePeerGuard, entry.peerGuard) ||
            !this.#app.isPeerGuardAuthorized(convId, livePeerGuard)
        ) {
            this.#dropEntry(entry);

            throw new PeerProtocolError(
                "APPROVAL_STALE",
                409,
                "The peer turn for this approval is no longer authorized.",
            );
        }

        // Re-verify exact payload hash and exact safe display right before consuming (e.g. if a new
        // HiddenValue was registered after the card was fetched).
        const liveDisplay = evaluateExactSafeApprovalDisplay({
            subject: livePending.subject,
            reason: livePending.reason,
            sessionId: entry.sessionId,
            hidden: this.#app.hidden,
        });

        if (!liveDisplay.ok) {
            this.#dropEntry(entry);

            throw new PeerProtocolError(
                "APPROVAL_LOCAL_ONLY",
                409,
                "Approval request must be answered locally on the peer.",
            );
        }

        const livePayloadHash = computePeerApprovalPayloadHash({
            sessionId: entry.sessionId,
            tool: entry.tool,
            subject: livePending.subject,
            reason: livePending.reason,
            score: normalizeApprovalScore(livePending.score),
            createdAt: livePending.createdAt,
        });

        if (!constantTimeHexEqual(livePayloadHash, entry.payloadHash)) {
            this.#dropEntry(entry);

            throw new PeerProtocolError("APPROVAL_STALE", 409, "Approval request payload changed.");
        }

        return { currentPrincipal, entry, convId, livePending };
    }

    #checkEligibleRequest(
        principal: PeerPrincipal,
        request: ApprovalRequest,
        filterSessionId?: number,
    ):
        | {
              readonly convId: ConversationId;
              readonly targetSessionId: number;
              readonly tool: PeerApprovalTool;
              readonly taskId: number;
              readonly callId: string;
              readonly peerGuard: PeerGuardContext;
          }
        | undefined {
        const convId = request.conversationId;

        if (this.#app.rootOf(convId) !== convId) {
            return undefined;
        }

        const targetSessionId = Number(convId);

        if (!Number.isSafeInteger(targetSessionId) || targetSessionId < 1) {
            return undefined;
        }

        if (filterSessionId !== undefined && targetSessionId !== filterSessionId) {
            return undefined;
        }

        if (
            request.form !== undefined ||
            request.ownerOnly === true ||
            !GUARD_TOOL_SET.has(request.tool) ||
            typeof request.taskId !== "number" ||
            !Number.isSafeInteger(request.taskId) ||
            request.taskId < 0 ||
            typeof request.callId !== "string" ||
            request.callId.length === 0
        ) {
            return undefined;
        }

        const access = evaluatePeerIncomingOperationAccess({
            principal,
            role: "person",
            operation: "approve",
            subject: this.#app.peerSessionSubject(convId),
        });

        if (!access.allowed) {
            return undefined;
        }

        const peerGuard = this.#app.approvals.peerGuardFor(request);

        if (
            peerGuard === undefined ||
            request.requestedBy !== principal.id ||
            peerGuard.principalId !== principal.id
        ) {
            return undefined;
        }

        try {
            if (!peerIdsEqual(peerGuard.peerId as PeerId, principal.peerId)) {
                return undefined;
            }
        } catch {
            return undefined;
        }

        if (!this.#app.isPeerGuardAuthorized(convId, peerGuard)) {
            return undefined;
        }

        return {
            convId,
            targetSessionId,
            tool: request.tool as PeerApprovalTool,
            taskId: request.taskId,
            callId: request.callId,
            peerGuard,
        };
    }

    #computeChallenge(input: {
        readonly principal: PeerPrincipal;
        readonly sessionId: number;
        readonly approvalId: string;
        readonly taskId: number;
        readonly callId: string;
        readonly createdAt: number;
        readonly peerGuard: PeerGuardContext;
        readonly payloadHash: string;
        readonly serviceGeneration: number;
        readonly linkPolicyGeneration: number;
        readonly grantSnapshot: string;
    }): string {
        const frame = encodeCanonicalFrame(DOMAIN_APPROVAL_CHALLENGE, [
            PEER_PROTOCOL_VERSION,
            this.#serverInstanceId,
            input.principal.linkId,
            input.principal.peerId,
            input.principal.id,
            input.sessionId,
            input.approvalId,
            input.taskId,
            input.callId,
            input.createdAt,
            input.peerGuard.scope,
            input.peerGuard.role ?? "person",
            input.peerGuard.turnEntry,
            input.payloadHash,
            input.serviceGeneration,
            input.linkPolicyGeneration,
            input.grantSnapshot,
        ]);

        return createHash("sha256").update(frame).digest("hex");
    }

    #registerChallenge(entry: IssuedApprovalChallenge): void {
        const existing = this.#byChallenge.get(entry.challenge);

        if (existing !== undefined && existing.request === entry.request && !existing.consumed) {
            return;
        }

        let linkSet = this.#challengesByLink.get(entry.linkId);

        if (linkSet === undefined) {
            linkSet = new Set();
            this.#challengesByLink.set(entry.linkId, linkSet);
        }

        while (linkSet.size >= MAX_ACTIVE_CHALLENGES_PER_LINK) {
            const oldest = linkSet.values().next().value;

            if (oldest === undefined) {
                break;
            }

            const oldEntry = this.#byChallenge.get(oldest);

            if (oldEntry !== undefined) {
                this.#dropEntry(oldEntry);
            } else {
                linkSet.delete(oldest);
            }
        }

        while (this.#byChallenge.size >= MAX_ACTIVE_CHALLENGES_GLOBAL) {
            const oldest = this.#byChallenge.keys().next().value;

            if (oldest === undefined) {
                break;
            }

            const oldEntry = this.#byChallenge.get(oldest);

            if (oldEntry !== undefined) {
                this.#dropEntry(oldEntry);
            } else {
                this.#byChallenge.delete(oldest);
            }
        }

        this.#byChallenge.set(entry.challenge, entry);
        linkSet.add(entry.challenge);

        let reqSet = this.#challengesByRequest.get(entry.request);

        if (reqSet === undefined) {
            reqSet = new Set();
            this.#challengesByRequest.set(entry.request, reqSet);
        }

        reqSet.add(entry.challenge);
    }

    #dropEntry(entry: IssuedApprovalChallenge): void {
        this.#byChallenge.delete(entry.challenge);
        const linkSet = this.#challengesByLink.get(entry.linkId);

        if (linkSet !== undefined) {
            linkSet.delete(entry.challenge);

            if (linkSet.size === 0) {
                this.#challengesByLink.delete(entry.linkId);
            }
        }

        const reqSet = this.#challengesByRequest.get(entry.request);

        if (reqSet !== undefined) {
            reqSet.delete(entry.challenge);
        }
    }

    #dropRequest(request: ApprovalRequest): void {
        const reqSet = this.#challengesByRequest.get(request);

        if (reqSet === undefined) {
            return;
        }

        for (const challenge of [...reqSet]) {
            const entry = this.#byChallenge.get(challenge);

            if (entry !== undefined) {
                entry.consumed = true;
                this.#dropEntry(entry);
            }
        }

        this.#challengesByRequest.delete(request);
    }
}
