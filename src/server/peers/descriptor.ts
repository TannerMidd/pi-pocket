/**
 * Untrusted vs locally pinned peer descriptors, capability claims, P1 ceilings, and narrowing
 * checks (§C.2, §D, rules 35, 40, 43, and 44).
 *
 * A descriptor parsed from a remote source is `UntrustedPeerDescriptor`. Only `pinPeerDescriptor`
 * records an unforgeable runtime proof in a module-private `WeakMap` after verifying constant-time
 * equality with an expected 256-bit fingerprint. A forged JSON object with `trust: "pinned"` is
 * rejected at runtime.
 */
import {
    fingerprintsEqual,
    parseFingerprint,
    type PeerFingerprint,
    type PeerId,
    type PeerIdentity,
    verifySelfCertifyingPublicIdentity,
} from "./identity.ts";
import {
    assertAllowedKeys,
    assertOptionalSafeNonNegativeInt,
    assertSafeNonNegativeInt,
    type Clock,
    isPlainRecord,
    MAX_CAPABILITIES,
    MAX_CAPABILITY_LENGTH,
    MAX_DESCRIPTOR_BYTES,
    MAX_FOLDERS,
    MAX_MODELS,
    MAX_SPEND_USD_LIMIT,
    parseBoundedJson,
    PEER_PROTOCOL_VERSION,
    PeerProtocolError,
    SYSTEM_CLOCK,
    validatePeerDisplayName,
    validatePeerModelId,
} from "./limits.ts";
import {
    hasPeerStartMaterials,
    isSandboxOnlyNarrowerOrEqual,
    negotiateSandboxOnlyMode,
    PEER_CAPABILITY_SANDBOX_ONLY_V1,
    type SandboxOnlyNegotiationResult,
    validateSandboxOnlyCeilingFields,
    validateSandboxOnlyFlag,
    validateSandboxOnlyPreset,
} from "./sandbox-policy.ts";

export { PEER_CAPABILITY_SANDBOX_ONLY_V1 };

/** Capability names; each is advertised ONLY once the running server actually implements it. */
export const PEER_CAPABILITY_FENCE_V1 = "peer.fence.v1";
export const PEER_CAPABILITY_OPTIONAL_LIMITS_V1 = "peer.limits.optional.v1";
export const PEER_CAPABILITY_PAIR_V1 = "peer.pair.v1";
export const PEER_CAPABILITY_READ_V1 = "peer.read.v1";
export const PEER_CAPABILITY_SESSIONS_V1 = "peer.sessions.v1";
export const PEER_CAPABILITY_EVENTS_V1 = "peer.events.v1";
export const PEER_CAPABILITY_SPEND_V1 = "peer.spend.v1";

/** Optional P2 capability names (advertised ONLY once implemented end-to-end). */
export const PEER_CAPABILITY_AGENT_DELEGATION_V1 = "peer.agent.delegation.v1";
export const PEER_CAPABILITY_AGENT_READ_V1 = "peer.agent.read.v1";
export const PEER_CAPABILITY_AGENT_SESSIONS_V1 = "peer.agent.sessions.v1";
export const PEER_CAPABILITY_AGENT_ORCHESTRATE_V1 = "peer.agent.orchestrate.v1";
export const PEER_CAPABILITY_WORKTREE_V1 = "peer.worktree.v1";
export const PEER_CAPABILITY_APPROVE_V1 = "peer.approve.v1";
export const PEER_CAPABILITY_TRANSFER_V1 = "peer.transfer.v1";

/** Capabilities implemented and locally supported in the current build. */
export const DEFAULT_LOCAL_PEER_CAPABILITIES: readonly string[] = Object.freeze([
    PEER_CAPABILITY_AGENT_DELEGATION_V1,
    PEER_CAPABILITY_AGENT_ORCHESTRATE_V1,
    PEER_CAPABILITY_AGENT_READ_V1,
    PEER_CAPABILITY_AGENT_SESSIONS_V1,
    PEER_CAPABILITY_APPROVE_V1,
    PEER_CAPABILITY_EVENTS_V1,
    PEER_CAPABILITY_FENCE_V1,
    PEER_CAPABILITY_OPTIONAL_LIMITS_V1,
    PEER_CAPABILITY_PAIR_V1,
    PEER_CAPABILITY_READ_V1,
    PEER_CAPABILITY_SESSIONS_V1,
    PEER_CAPABILITY_SPEND_V1,
    PEER_CAPABILITY_TRANSFER_V1,
    PEER_CAPABILITY_WORKTREE_V1,
]);

/** Full capability set recognized by this client during capability negotiation (includes opt-in B capabilities). */
export const CLIENT_SUPPORTED_PEER_CAPABILITIES: readonly string[] = Object.freeze(
    [...DEFAULT_LOCAL_PEER_CAPABILITIES, PEER_CAPABILITY_SANDBOX_ONLY_V1].sort(),
);

/** Unfinished P2 capability names that MUST NOT be advertised until implemented end-to-end. */
export const PEER_UNFINISHED_CAPABILITIES: ReadonlySet<string> = new Set([]);

const CAPABILITY_RE = new RegExp(`^[a-z][a-z0-9._-]{0,${MAX_CAPABILITY_LENGTH - 1}}$`);
const DESCRIPTOR_KEYS = new Set(["protocolVersion", "peerId", "publicKey", "capabilities"]);

/** Module-private brand proving a descriptor was pinned locally against the stored fingerprint. */
const PINNED_DESCRIPTORS = new WeakMap<PinnedPeerDescriptor, PeerFingerprint>();

/** Wire shape of `GET /peer/v1/descriptor` (§C.2, OPEN-2: capability names only, no app version). */
export interface PeerDescriptorWire {
    readonly protocolVersion: typeof PEER_PROTOCOL_VERSION;
    readonly peerId: PeerId;
    readonly publicKey: string;
    readonly capabilities: readonly string[];
}

/** Descriptor parsed from an unauthenticated source; must NOT be trusted until pinned. */
export interface UntrustedPeerDescriptor extends PeerDescriptorWire {
    readonly trust: "untrusted";
    readonly fingerprint: PeerFingerprint;
}

/** Descriptor locally verified against an explicit 256-bit fingerprint pin (rule 35). */
export interface PinnedPeerDescriptor extends PeerDescriptorWire {
    readonly trust: "pinned";
    readonly fingerprint: PeerFingerprint;
    readonly pinnedAt: number;
}

/** P1 peer scopes (presets only ever select from these; `approve` is strictly explicit opt-in). */
export const P1_PEER_SCOPES = ["list", "read", "start", "message", "stop"] as const;
export type P1PeerScope = (typeof P1_PEER_SCOPES)[number];

/** Full §D peer scopes (`approve` is explicit human-owner opt-in at new pairing only, off in all presets). */
export const PEER_SCOPES = ["list", "read", "start", "message", "stop", "approve"] as const;
export type PeerScope = (typeof PEER_SCOPES)[number];

const PEER_SCOPE_SET = new Set<string>(PEER_SCOPES);

/** Session reach setting (§D, OPEN-6). */
export type PeerReach = "own" | "all";

/** Owner-facing ceiling presets (§D). */
export type PeerPreset = "watch" | "orchestrate" | "drive";

/** Permission ceiling set by B's owner at pairing; narrows only, never widens (§D, rule 40). */
export interface PeerCeiling {
    readonly scopes: readonly PeerScope[];
    readonly reach: PeerReach;
    readonly folders: readonly string[];
    readonly models: readonly string[];
    readonly maxSpendUsd: number | null;
    readonly maxRunningSessions: number | null;
    readonly maxStartsPerHour: number | null;
    readonly maxMessagesPerHour: number | null;
    readonly allowAgents: boolean;
    /** Explicit B-owner opt-in for B-local git worktree starts in pinned repo roots (off by default). */
    readonly allowWorktree?: boolean;
    /** Explicit B-owner opt-in for human-confirmed idle session transfers (off by default; never on sandboxOnly). */
    readonly allowTransfer?: boolean;
    /** Explicit B-owner-selected sandbox-only execution mode (Gondolin micro-VM only, no host fallback). */
    readonly sandboxOnly?: boolean;
}

const CEILING_KEYS = new Set([
    "scopes",
    "reach",
    "folders",
    "models",
    "maxSpendUsd",
    "maxRunningSessions",
    "maxStartsPerHour",
    "maxMessagesPerHour",
    "allowAgents",
    "allowWorktree",
    "allowTransfer",
    "sandboxOnly",
]);

function validateCapabilities(value: unknown): readonly string[] {
    if (!Array.isArray(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Descriptor capabilities must be a list.",
        );
    }

    if (value.length > MAX_CAPABILITIES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            400,
            `Descriptor may advertise at most ${MAX_CAPABILITIES} capabilities.`,
        );
    }

    const seen = new Set<string>();

    for (const item of value) {
        if (typeof item !== "string" || !CAPABILITY_RE.test(item)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Invalid capability name.");
        }

        seen.add(item);
    }

    return Object.freeze([...seen].sort());
}

/**
 * Build this server's public descriptor payload (no app version string, no secrets).
 * Defaults to advertising NO capabilities until the caller explicitly opts in implemented ones.
 */
export function buildPeerDescriptor(
    identity: Pick<PeerIdentity, "id" | "publicKey">,
    capabilities: readonly string[] = [],
): PeerDescriptorWire {
    const publicIdentity = verifySelfCertifyingPublicIdentity({
        id: identity.id,
        publicKey: identity.publicKey,
    });

    return Object.freeze({
        protocolVersion: PEER_PROTOCOL_VERSION,
        peerId: publicIdentity.id,
        publicKey: publicIdentity.publicKey,
        capabilities: validateCapabilities(capabilities),
    });
}

/**
 * Parse and validate an untrusted descriptor from raw bytes or parsed JSON.
 * Strictly rejects unknown fields (including version strings) and non-self-certifying peer IDs.
 */
export function parseUntrustedDescriptor(
    rawOrObject: Uint8Array | unknown,
): UntrustedPeerDescriptor {
    const parsed =
        rawOrObject instanceof Uint8Array
            ? parseBoundedJson(rawOrObject, MAX_DESCRIPTOR_BYTES, "Peer descriptor")
            : rawOrObject;

    if (!isPlainRecord(parsed)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Peer descriptor must be a JSON object.");
    }

    assertAllowedKeys(parsed, DESCRIPTOR_KEYS, "Peer descriptor");

    if (parsed.protocolVersion !== PEER_PROTOCOL_VERSION) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Unsupported peer descriptor protocol version.",
        );
    }

    const publicIdentity = verifySelfCertifyingPublicIdentity({
        id: parsed.peerId,
        publicKey: parsed.publicKey,
    });

    return Object.freeze({
        trust: "untrusted",
        protocolVersion: PEER_PROTOCOL_VERSION,
        peerId: publicIdentity.id,
        publicKey: publicIdentity.publicKey,
        fingerprint: publicIdentity.fingerprint,
        capabilities: validateCapabilities(parsed.capabilities),
    });
}

/**
 * Verify an untrusted descriptor against an expected 256-bit fingerprint pin (rule 35).
 * This is the sole constructor that mints the unforgeable runtime pin proof.
 */
export function pinPeerDescriptor(
    untrusted: UntrustedPeerDescriptor,
    expectedFingerprint: unknown,
    clock: Clock = SYSTEM_CLOCK,
): PinnedPeerDescriptor {
    if (untrusted === null || typeof untrusted !== "object" || untrusted.trust !== "untrusted") {
        throw new PeerProtocolError(
            "UNPINNED_DESCRIPTOR",
            400,
            "Expected an untrusted peer descriptor to pin.",
        );
    }

    const verifiedIdentity = verifySelfCertifyingPublicIdentity({
        id: untrusted.peerId,
        publicKey: untrusted.publicKey,
        fingerprint: untrusted.fingerprint,
    });
    const expected = parseFingerprint(expectedFingerprint, "Expected peer fingerprint");

    if (!fingerprintsEqual(verifiedIdentity.fingerprint, expected)) {
        throw new PeerProtocolError(
            "FINGERPRINT_MISMATCH",
            401,
            "Peer descriptor key does not match the pinned fingerprint.",
        );
    }

    const pinned: PinnedPeerDescriptor = Object.freeze({
        trust: "pinned",
        protocolVersion: PEER_PROTOCOL_VERSION,
        peerId: verifiedIdentity.id,
        publicKey: verifiedIdentity.publicKey,
        fingerprint: verifiedIdentity.fingerprint,
        capabilities: validateCapabilities(untrusted.capabilities),
        pinnedAt: assertSafeNonNegativeInt(clock.now(), "Timestamp"),
    });

    PINNED_DESCRIPTORS.set(pinned, verifiedIdentity.fingerprint);

    return pinned;
}

/**
 * Verify that `descriptor` carries a genuine local pin proof from `pinPeerDescriptor` AND matches
 * `expectedFingerprint` in constant time. Rejects forged plain objects even with `trust: "pinned"`.
 */
export function assertPinnedDescriptor(
    descriptor: unknown,
    expectedFingerprint: unknown,
): PinnedPeerDescriptor {
    const pinnedFp =
        descriptor !== null && typeof descriptor === "object"
            ? PINNED_DESCRIPTORS.get(descriptor as PinnedPeerDescriptor)
            : undefined;

    if (pinnedFp === undefined) {
        throw new PeerProtocolError(
            "UNPINNED_DESCRIPTOR",
            400,
            "Peer descriptor must be locally pinned to a fingerprint before use.",
        );
    }

    const expected = parseFingerprint(expectedFingerprint, "Expected peer fingerprint");

    if (!fingerprintsEqual(pinnedFp, expected)) {
        throw new PeerProtocolError(
            "FINGERPRINT_MISMATCH",
            401,
            "Pinned descriptor does not match the expected fingerprint.",
        );
    }

    return descriptor as PinnedPeerDescriptor;
}

/** True when the peer advertises the required `peerOrigin` fence capability (rule 44). */
export function hasFenceCapability(descriptor: Pick<PeerDescriptorWire, "capabilities">): boolean {
    return descriptor.capabilities.includes(PEER_CAPABILITY_FENCE_V1);
}

/** Refuse orchestration or driving against a peer that lacks the fence capability (rule 44). */
export function assertFenceCapability(descriptor: Pick<PeerDescriptorWire, "capabilities">): void {
    if (!hasFenceCapability(descriptor)) {
        throw new PeerProtocolError(
            "CAPABILITY_REQUIRED",
            400,
            `Peer does not advertise the required ${PEER_CAPABILITY_FENCE_V1} capability.`,
        );
    }
}

/** Validate and canonically normalize an untrusted P1 peer ceiling (§D, rule 40). */
export function validatePeerCeiling(input: unknown): PeerCeiling {
    if (!isPlainRecord(input)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Peer ceiling must be an object.");
    }

    assertAllowedKeys(input, CEILING_KEYS, "Peer ceiling");

    if (!Array.isArray(input.scopes)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Ceiling scopes must be a list.");
    }

    const scopeSet = new Set<PeerScope>();

    for (const item of input.scopes) {
        if (typeof item !== "string" || !PEER_SCOPE_SET.has(item)) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Ceiling contains an unsupported peer scope.",
            );
        }

        scopeSet.add(item as PeerScope);
    }

    if (scopeSet.size === 0) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Ceiling must grant at least one scope.");
    }

    if (input.reach !== "own" && input.reach !== "all") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Ceiling reach must be 'own' or 'all'.");
    }

    if (!Array.isArray(input.folders) || input.folders.length > MAX_FOLDERS) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `Ceiling folders must be a list of at most ${MAX_FOLDERS} labels.`,
        );
    }

    const folders = Object.freeze(
        [
            ...new Set(
                input.folders.map((folder) => validatePeerDisplayName(folder, "Folder label")),
            ),
        ].sort(),
    );

    if (!Array.isArray(input.models) || input.models.length > MAX_MODELS) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `Ceiling models must be a list of at most ${MAX_MODELS} model ids.`,
        );
    }

    const models = Object.freeze(
        [...new Set(input.models.map((model) => validatePeerModelId(model)))].sort(),
    );
    let maxSpendUsd: number | null;

    if (input.maxSpendUsd === null) {
        maxSpendUsd = null;
    } else if (
        typeof input.maxSpendUsd === "number" &&
        Number.isFinite(input.maxSpendUsd) &&
        input.maxSpendUsd >= 0 &&
        input.maxSpendUsd <= MAX_SPEND_USD_LIMIT
    ) {
        maxSpendUsd = Math.round(input.maxSpendUsd * 1_000_000) / 1_000_000;
    } else {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `Ceiling maxSpendUsd must be null or between 0 and ${MAX_SPEND_USD_LIMIT}.`,
        );
    }

    const maxRunningSessions = assertOptionalSafeNonNegativeInt(
        input.maxRunningSessions,
        "maxRunningSessions",
        MAX_SPEND_USD_LIMIT,
    );
    const maxStartsPerHour = assertOptionalSafeNonNegativeInt(
        input.maxStartsPerHour,
        "maxStartsPerHour",
        MAX_SPEND_USD_LIMIT,
    );
    const maxMessagesPerHour = assertOptionalSafeNonNegativeInt(
        input.maxMessagesPerHour,
        "maxMessagesPerHour",
        MAX_SPEND_USD_LIMIT,
    );

    if (typeof input.allowAgents !== "boolean") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Ceiling allowAgents must be a boolean.");
    }

    if (input.allowWorktree !== undefined && typeof input.allowWorktree !== "boolean") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Ceiling allowWorktree must be a boolean.",
        );
    }

    if (input.allowTransfer !== undefined && typeof input.allowTransfer !== "boolean") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Ceiling allowTransfer must be a boolean.",
        );
    }

    if (input.allowTransfer === true && !scopeSet.has("start")) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Ceiling allowTransfer requires the 'start' scope.",
        );
    }

    const sandboxOnly = validateSandboxOnlyFlag(input.sandboxOnly);

    validateSandboxOnlyCeilingFields({
        reach: input.reach,
        folders,
        allowWorktree: input.allowWorktree === true,
        allowTransfer: input.allowTransfer === true,
        sandboxOnly,
    });

    return Object.freeze({
        scopes: Object.freeze(PEER_SCOPES.filter((scope) => scopeSet.has(scope))),
        reach: input.reach,
        folders,
        models,
        maxSpendUsd,
        maxRunningSessions,
        maxStartsPerHour,
        maxMessagesPerHour,
        allowAgents: input.allowAgents,
        ...(input.allowWorktree === true ? { allowWorktree: true } : {}),
        ...(input.allowTransfer === true ? { allowTransfer: true } : {}),
        ...(sandboxOnly === true ? { sandboxOnly: true } : {}),
    });
}

export interface PresetCeilingOverrides {
    readonly folders?: readonly string[];
    readonly models?: readonly string[];
    readonly maxSpendUsd?: number | null;
    readonly maxRunningSessions?: number | null;
    readonly maxStartsPerHour?: number | null;
    readonly maxMessagesPerHour?: number | null;
    readonly allowAgents?: boolean;
    /** Explicit opt-in for remote human owner Lancet Guard approval; ALWAYS false by default in every preset. */
    readonly allowApprove?: boolean;
    /** Explicit opt-in for B-local git worktree starts in pinned repo roots; ALWAYS false by default in every preset. */
    readonly allowWorktree?: boolean;
    /** Explicit opt-in for human-confirmed idle session transfers; ALWAYS false by default in every preset. */
    readonly allowTransfer?: boolean;
    /** Explicit B-owner opt-in for sandbox-only execution (`orchestrate` preset only, no host folders/worktrees). */
    readonly sandboxOnly?: boolean;
}

/**
 * Construct a validated ceiling from one of the three §D presets (`watch`, `orchestrate`, `drive`).
 *
 * Defaults `allowAgents` to `false` for `watch` and `true` for `orchestrate` and `drive` unless
 * explicitly overridden by B's owner. `approve` and `allowWorktree` are ALWAYS off by default in
 * every preset and are granted ONLY when B's owner explicitly opts in at new pairing. When
 * `overrides.models` is omitted, non-watch presets snapshot `defaultModels`; an explicit `[]`
 * authorizes zero models.
 */
export function ceilingFromPreset(
    preset: PeerPreset,
    overrides: PresetCeilingOverrides = {},
    defaultModels: readonly string[] = [],
): PeerCeiling {
    const isWatch = preset === "watch";
    const models = overrides.models !== undefined ? overrides.models : isWatch ? [] : defaultModels;
    const allowAgents = overrides.allowAgents !== undefined ? overrides.allowAgents : !isWatch;
    const baseScopes: PeerScope[] = isWatch
        ? ["list", "read"]
        : ["list", "read", "start", "message", "stop"];

    if (overrides.allowApprove === true) {
        baseScopes.push("approve");
    }

    if (isWatch && overrides.allowWorktree === true) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Watch preset does not allow starting sessions or git worktrees.",
        );
    }

    if (isWatch && overrides.allowTransfer === true) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Watch preset does not allow session transfers.",
        );
    }

    const sandboxOnly = validateSandboxOnlyPreset(preset, overrides.sandboxOnly);

    return validatePeerCeiling({
        scopes: baseScopes,
        reach: preset === "orchestrate" ? "own" : "all",
        folders: overrides.folders ?? [],
        models,
        maxSpendUsd: overrides.maxSpendUsd !== undefined ? overrides.maxSpendUsd : null,
        maxRunningSessions:
            overrides.maxRunningSessions !== undefined
                ? overrides.maxRunningSessions
                : isWatch
                  ? 0
                  : null,
        maxStartsPerHour:
            overrides.maxStartsPerHour !== undefined
                ? overrides.maxStartsPerHour
                : isWatch
                  ? 0
                  : null,
        maxMessagesPerHour:
            overrides.maxMessagesPerHour !== undefined
                ? overrides.maxMessagesPerHour
                : isWatch
                  ? 0
                  : null,
        allowAgents,
        ...(overrides.allowWorktree === true ? { allowWorktree: true } : {}),
        ...(overrides.allowTransfer === true ? { allowTransfer: true } : {}),
        ...(sandboxOnly ? { sandboxOnly: true } : {}),
    });
}

function isSubset(items: readonly string[], allowed: readonly string[]): boolean {
    const allowedSet = new Set(allowed);

    return items.every((item) => allowedSet.has(item));
}

function isNarrowerLimit(current: number | null, next: number | null): boolean {
    if (current === null) {
        return true;
    }

    return next !== null && next <= current;
}

function narrowerOrEqualValidated(current: PeerCeiling, next: PeerCeiling): boolean {
    if (
        !isSubset(next.scopes, current.scopes) ||
        (current.reach === "own" && next.reach === "all") ||
        (!current.allowAgents && next.allowAgents) ||
        (current.allowWorktree !== true && next.allowWorktree === true) ||
        (current.allowTransfer !== true && next.allowTransfer === true) ||
        !isSandboxOnlyNarrowerOrEqual(current.sandboxOnly, next.sandboxOnly) ||
        !isSubset(next.folders, current.folders) ||
        !isSubset(next.models, current.models)
    ) {
        return false;
    }

    return (
        isNarrowerLimit(current.maxSpendUsd, next.maxSpendUsd) &&
        isNarrowerLimit(current.maxRunningSessions, next.maxRunningSessions) &&
        isNarrowerLimit(current.maxStartsPerHour, next.maxStartsPerHour) &&
        isNarrowerLimit(current.maxMessagesPerHour, next.maxMessagesPerHour)
    );
}

/** True iff `next` is strictly narrower than or equal to `current` on every dimension (§D, rule 40). */
export function isNarrowerOrEqualCeiling(current: PeerCeiling, next: PeerCeiling): boolean {
    return narrowerOrEqualValidated(validatePeerCeiling(current), validatePeerCeiling(next));
}

/** Enforce that a ceiling update only narrows an existing link (rule 40). */
export function assertNarrowedCeiling(current: PeerCeiling, next: unknown): PeerCeiling {
    const validCurrent = validatePeerCeiling(current);
    const validNext = validatePeerCeiling(next);

    if (!narrowerOrEqualValidated(validCurrent, validNext)) {
        throw new PeerProtocolError(
            "CEILING_WIDENING",
            400,
            "A peer link ceiling may only narrow without a new pairing.",
        );
    }

    return validNext;
}

export interface NegotiatePeerCapabilitiesInput {
    readonly remoteAdvertised: readonly string[] | null;
    readonly ceiling: PeerCeiling;
    /** A-owner per-link agent switch (defaults fail-closed to `false`). */
    readonly agentsEnabled?: boolean;
    /** Locally implemented capabilities (defaults to finished capabilities only). */
    readonly localSupported?: readonly string[];
}

export interface NegotiatedPeerHumanCapabilities {
    readonly canList: boolean;
    readonly canRead: boolean;
    readonly canEvents: boolean;
    readonly canSpend: boolean;
    readonly canStart: boolean;
    readonly canMessage: boolean;
    readonly canStop: boolean;
    readonly canArchive: boolean;
    readonly canWorktree: boolean;
    readonly canApprove: boolean;
    readonly canTransfer: boolean;
    readonly canTransferGit: boolean;
}

export interface NegotiatedPeerAgentCapabilities {
    readonly enabled: boolean;
    readonly readReach: PeerReach | null;
    /** Agent writes are ALWAYS fenced to the link's own `peerOrigin` sessions (rule 41). */
    readonly writeReach: "own";
    readonly canList: boolean;
    readonly canRead: boolean;
    readonly canStart: boolean;
    readonly canMessage: boolean;
    readonly canStop: boolean;
    readonly canArchive: boolean;
    readonly canOrchestrate: boolean;
    readonly canWorktree: boolean;
    /** Agents may NEVER approve guard requests (rule 48). */
    readonly canApprove: false;
    /** Agents may NEVER transfer sessions. */
    readonly canTransfer: false;
    /** Agents may NEVER manage peer links (rule 42). */
    readonly canManage: false;
}

export interface NegotiatedPeerCapabilities {
    readonly capabilitiesKnown: boolean;
    readonly hasFence: boolean;
    readonly commonCapabilities: readonly string[];
    readonly ignoredRemoteCapabilities: readonly string[];
    readonly agentPolicyApproved: boolean;
    readonly sandbox: SandboxOnlyNegotiationResult;
    readonly human: NegotiatedPeerHumanCapabilities;
    readonly agent: NegotiatedPeerAgentCapabilities;
}

/**
 * Intersect local support, pinned remote capabilities, B-owner ceiling, and A-owner agent switch
 * (rule 44). Capability claims NEVER widen scopes, reach, models, folders, or agent authority.
 */
export function negotiatePeerCapabilities(
    input: NegotiatePeerCapabilitiesInput,
): NegotiatedPeerCapabilities {
    const ceiling = validatePeerCeiling(input.ceiling);
    const agentPolicyApproved = ceiling.allowAgents === true && input.agentsEnabled === true;

    if (input.remoteAdvertised === null) {
        const sandbox = negotiateSandboxOnlyMode({
            ceiling,
            remoteAdvertised: null,
        });

        return Object.freeze({
            capabilitiesKnown: false,
            hasFence: false,
            commonCapabilities: Object.freeze([]),
            ignoredRemoteCapabilities: Object.freeze([]),
            agentPolicyApproved,
            sandbox,
            human: Object.freeze({
                canList: false,
                canRead: false,
                canEvents: false,
                canSpend: false,
                canStart: false,
                canMessage: false,
                canStop: false,
                canArchive: false,
                canWorktree: false,
                canApprove: false,
                canTransfer: false,
                canTransferGit: false,
            }),
            agent: Object.freeze({
                enabled: false,
                readReach: null,
                writeReach: "own" as const,
                canList: false,
                canRead: false,
                canStart: false,
                canMessage: false,
                canStop: false,
                canArchive: false,
                canOrchestrate: false,
                canWorktree: false,
                canApprove: false as const,
                canTransfer: false as const,
                canManage: false as const,
            }),
        });
    }

    const local = new Set(
        validateCapabilities(input.localSupported ?? CLIENT_SUPPORTED_PEER_CAPABILITIES),
    );
    const remote = validateCapabilities(input.remoteAdvertised);
    const common: string[] = [];
    const ignored: string[] = [];

    for (const cap of remote) {
        if (local.has(cap)) {
            common.push(cap);
        } else {
            ignored.push(cap);
        }
    }

    const commonSet = new Set(common);
    const hasFence = commonSet.has(PEER_CAPABILITY_FENCE_V1);
    const scopes = new Set(ceiling.scopes);
    const hasRead = hasFence && commonSet.has(PEER_CAPABILITY_READ_V1);
    const hasEvents = hasFence && commonSet.has(PEER_CAPABILITY_EVENTS_V1);
    const hasSpend = hasFence && commonSet.has(PEER_CAPABILITY_SPEND_V1);
    const hasSessions = hasFence && commonSet.has(PEER_CAPABILITY_SESSIONS_V1);
    const sandboxNegotiation = negotiateSandboxOnlyMode({
        ceiling,
        commonCapabilities: common,
    });
    const hasStartMaterials = hasPeerStartMaterials(ceiling, sandboxNegotiation.sandboxOnlyReady);
    const hasWorktree =
        hasSessions &&
        ceiling.sandboxOnly !== true &&
        ceiling.allowWorktree === true &&
        commonSet.has(PEER_CAPABILITY_WORKTREE_V1);
    const hasApprove = hasFence && commonSet.has(PEER_CAPABILITY_APPROVE_V1);
    const canHumanStart = hasSessions && scopes.has("start") && hasStartMaterials;
    const canHumanTransfer =
        hasFence &&
        commonSet.has(PEER_CAPABILITY_TRANSFER_V1) &&
        ceiling.allowTransfer === true &&
        ceiling.sandboxOnly !== true &&
        scopes.has("start") &&
        hasStartMaterials;
    const canHumanTransferGit = canHumanTransfer && hasWorktree;

    const agentReadCap =
        agentPolicyApproved && hasRead && commonSet.has(PEER_CAPABILITY_AGENT_READ_V1);
    const agentSessionsCap =
        agentPolicyApproved && hasSessions && commonSet.has(PEER_CAPABILITY_AGENT_SESSIONS_V1);
    const agentOrchCap =
        agentSessionsCap && hasEvents && commonSet.has(PEER_CAPABILITY_AGENT_ORCHESTRATE_V1);
    const canAgentMutate = agentSessionsCap || agentOrchCap;
    const canAgentList = agentReadCap && scopes.has("list");
    const canAgentRead = agentReadCap && scopes.has("read");
    const canAgentStart = canAgentMutate && scopes.has("start") && hasStartMaterials;
    const canAgentMessage = canAgentMutate && scopes.has("message");
    const canAgentStop = canAgentMutate && scopes.has("stop");
    const canAgentArchive = canAgentMutate && scopes.has("stop");
    const canAgentOrchestrate = agentOrchCap && scopes.has("list");
    const agentEnabled =
        canAgentList ||
        canAgentRead ||
        canAgentStart ||
        canAgentMessage ||
        canAgentStop ||
        canAgentArchive ||
        canAgentOrchestrate;

    return Object.freeze({
        capabilitiesKnown: true,
        hasFence,
        commonCapabilities: Object.freeze(common),
        ignoredRemoteCapabilities: Object.freeze(ignored),
        agentPolicyApproved,
        sandbox: sandboxNegotiation,
        human: Object.freeze({
            canList: hasRead && scopes.has("list"),
            canRead: hasRead && scopes.has("read"),
            canEvents: hasEvents && scopes.has("list"),
            canSpend: hasSpend && scopes.has("list"),
            canStart: canHumanStart,
            canMessage: hasSessions && scopes.has("message"),
            canStop: hasSessions && scopes.has("stop"),
            canArchive: hasSessions && scopes.has("stop"),
            canWorktree: canHumanStart && hasWorktree,
            canApprove: hasApprove && scopes.has("approve"),
            canTransfer: canHumanTransfer,
            canTransferGit: canHumanTransferGit,
        }),
        agent: Object.freeze({
            enabled: agentEnabled,
            readReach: canAgentList || canAgentRead ? ceiling.reach : null,
            writeReach: "own" as const,
            canList: canAgentList,
            canRead: canAgentRead,
            canStart: canAgentStart,
            canMessage: canAgentMessage,
            canStop: canAgentStop,
            canArchive: canAgentArchive,
            canOrchestrate: canAgentOrchestrate,
            canWorktree: canAgentStart && hasWorktree,
            canApprove: false as const,
            canTransfer: false as const,
            canManage: false as const,
        }),
    });
}
