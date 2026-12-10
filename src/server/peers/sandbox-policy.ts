/**
 * P3 sandbox-only peer grant policy, capability negotiation, start payload/intent normalization,
 * redacted wire summaries, and B-internal sandbox binding validation.
 *
 * Security invariants:
 * - Zero side effects; pure fail-closed policy and codec helpers.
 * - `sandboxOnly: true` is a B-owner-selected ceiling mode (NEVER an A-side optional suggestion):
 *   - Requires `reach: "own"`, `folders: []`, and `allowWorktree !== true`.
 *   - Monotonic narrowing only: `sandboxOnly: true -> false/undefined` is `CEILING_WIDENING`.
 *   - Never falls back to host filesystem execution if either peer lacks `peer.sandbox.only.v1`
 *     or Gondolin sandboxes are unavailable on B.
 * - Normal links (`sandboxOnly !== true`) stay byte-identical and reject `sandbox: true` on start.
 * - A never sees or chooses B's internal `sandboxId`, `cwd`, `repoUrl`, `seed`, `networkMode`,
 *   `allowedHosts`, or `mounts`; wire receipts carry only `sandboxed: true`.
 * - `isPeerOwnedSandboxCwd` encodes the ONLY narrow exception to the workspace/`peerOrigin` fence:
 *   an exact B-server-issued `PeerSandboxBinding` matching `peerOrigin.linkId`, `networkMode: "off"`,
 *   and exact `gondolin://<sandboxId>/workspace` cwd.
 */
import { createHash } from "node:crypto";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { PeerOrigin } from "../docs.ts";
import { isThinkingLevel } from "../models.ts";
import {
    canonicalPeerDelegationValues,
    type PeerDelegationPayload,
    validatePeerDelegationPayload,
} from "./delegation-codec.ts";
import { DOMAIN_OPERATION_INTENT, encodeCanonicalFrame } from "./canonical.ts";
import type { PeerCeiling, PeerPreset, PeerReach, PeerScope } from "./descriptor.ts";
import {
    assertAllowedKeys,
    FORBIDDEN_PEER_TEXT,
    isLowerHex32,
    isPlainRecord,
    MAX_OPERATION_KEY_LENGTH,
    MAX_PEER_MUTATION_MESSAGE_BYTES,
    MAX_PEER_START_TITLE_LENGTH,
    MIN_OPERATION_KEY_LENGTH,
    PeerProtocolError,
    validatePeerDisplayName,
    validatePeerModelId,
} from "./limits.ts";
import type { PeerCallerRole } from "./wire.ts";

/** Versioned optional capability signaling B-selected sandbox-only peer execution. */
export const PEER_CAPABILITY_SANDBOX_ONLY_V1 = "peer.sandbox.only.v1";

/** Fixed kind, scheme, workspace mount, and offline network mode for peer-owned sandboxes. */
export const PEER_SANDBOX_KIND = "gondolin" as const;
export const PEER_SANDBOX_SCHEME = "gondolin";
export const PEER_SANDBOX_WORKSPACE_PATH = "/workspace";
export const PEER_SANDBOX_NETWORK_MODE = "off" as const;

/** Strict Gondolin sandbox id pattern (`^[a-z0-9][a-z0-9-]{3,47}$`). */
export const PEER_SANDBOX_ID_PATTERN = /^[a-z0-9][a-z0-9-]{3,47}$/;

const MAX_OPERATION_KEY_ID_LENGTH = 96;
const CANONICAL_OPERATION_KEY_RE = new RegExp(
    `^(0|[1-9][0-9]{0,14})\\.([A-Za-z0-9_-]{${MIN_OPERATION_KEY_LENGTH},${MAX_OPERATION_KEY_ID_LENGTH}})$`,
);
const SAFE_BINDING_OPERATION_KEY_RE = /^[A-Za-z0-9._-]+$/;

const ALL_START_PAYLOAD_KEYS = new Set([
    "folder",
    "sandbox",
    "model",
    "message",
    "delegation",
    "title",
    "thinking",
    "worktree",
]);
const START_WIRE_BODY_KEYS = new Set([
    "operationKey",
    "folder",
    "sandbox",
    "model",
    "message",
    "delegation",
    "title",
    "thinking",
    "worktree",
]);
const SANDBOX_BINDING_KEYS = new Set([
    "kind",
    "sandboxId",
    "linkId",
    "operationKey",
    "networkMode",
]);
const PEER_ORIGIN_KEYS = new Set(["linkId", "principalId"]);
const PEER_PRINCIPAL_PREFIX = "peer:";

/** Ceiling shape extended with optional P3 `sandboxOnly` (serialized ONLY when `true`). */
export type PeerCeilingWithSandbox = PeerCeiling & {
    readonly sandboxOnly?: boolean;
};

/** Subset of ceiling fields checked for sandbox-only policy invariants. */
export interface PeerSandboxCeilingFields {
    readonly scopes?: readonly PeerScope[];
    readonly reach: PeerReach;
    readonly folders: readonly string[];
    readonly models?: readonly string[];
    readonly allowWorktree?: boolean;
    readonly allowTransfer?: boolean;
    readonly sandboxOnly?: unknown;
}

export type PeerSandboxExecutionMode = "normal" | "sandbox-only";

export type PeerSandboxNegotiationDenialCode = "CAPABILITY_REQUIRED" | "SANDBOX_UNAVAILABLE";

export interface NegotiateSandboxOnlyModeInput {
    readonly ceiling: PeerSandboxCeilingFields;
    /** Pre-computed mutual capabilities intersection when available (e.g. inside `descriptor.ts`). */
    readonly commonCapabilities?: readonly string[];
    /** Pinned remote descriptor capabilities, or `null` when unknown. */
    readonly remoteAdvertised?: readonly string[] | null;
    /** Locally supported peer capabilities. */
    readonly localSupported?: readonly string[];
    /**
     * B-side verified Gondolin availability. Omit on A-side capability negotiation; pass an
     * explicit boolean on B (or use `evaluateServerBSandboxReadiness`).
     */
    readonly localSandboxAvailable?: boolean;
}

export interface EvaluateServerBSandboxReadinessInput {
    readonly ceiling: PeerSandboxCeilingFields;
    readonly commonCapabilities?: readonly string[];
    readonly remoteAdvertised?: readonly string[] | null;
    readonly localSupported?: readonly string[];
    /** Mandatory B-side Gondolin runtime availability check. */
    readonly localSandboxAvailable: boolean;
}

export interface SandboxOnlyNegotiationResult {
    readonly mode: PeerSandboxExecutionMode;
    readonly sandboxOnlyRequired: boolean;
    readonly sandboxOnlyReady: boolean;
    readonly startAllowedBySandboxPolicy: boolean;
    readonly denialCode: PeerSandboxNegotiationDenialCode | null;
    readonly denialReason: string | null;
}

/** Normalized start payload for a normal host-folder link (byte-identical to legacy P1/P2). */
export interface PeerNormalStartPayload {
    readonly folder: string;
    readonly model: string;
    readonly message: string;
    readonly delegation?: PeerDelegationPayload;
    readonly title?: string;
    readonly thinking?: ModelThinkingLevel;
    readonly worktree: boolean;
}

/** Normalized start payload for a B-selected sandbox-only link (no host folder or worktree). */
export interface PeerSandboxStartPayload {
    readonly sandbox: true;
    readonly model: string;
    readonly message: string;
    readonly delegation?: PeerDelegationPayload;
    readonly title?: string;
    readonly thinking?: ModelThinkingLevel;
    readonly worktree: false;
}

export type PeerStartModePayload = PeerNormalStartPayload | PeerSandboxStartPayload;

export interface PeerStartModeRequest {
    readonly op: "start";
    readonly operationKey: string;
    readonly payload: PeerStartModePayload;
}

/**
 * Redacted wire-safe start summary flag for sandbox-only peer starts.
 * Never exposes B-internal `sandboxId`, host paths, backend, image, or mount details.
 */
export interface PeerSandboxStartSummary {
    readonly sandboxed: true;
}

/** B-internal own-link Gondolin sandbox binding stored in server B state (never sent on wire). */
export interface PeerSandboxBinding {
    readonly kind: typeof PEER_SANDBOX_KIND;
    readonly sandboxId: string;
    readonly linkId: string;
    readonly operationKey: string;
    readonly networkMode: typeof PEER_SANDBOX_NETWORK_MODE;
}

export interface PeerSandboxBindingMatchExpectation {
    readonly linkId: string;
    readonly sandboxId?: string;
    readonly operationKey?: string;
    readonly cwd?: string;
}

function sha256Hex(bytes: Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
}

function parseCanonicalOperationKey(value: unknown): string {
    if (typeof value !== "string" || value.length > MAX_OPERATION_KEY_LENGTH) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Operation key must be a canonical '<issuedAtMs>.<id>' string token.",
        );
    }

    const match = CANONICAL_OPERATION_KEY_RE.exec(value);

    if (match === null) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Operation key must match canonical '<issuedAtMs>.<id>' format.",
        );
    }

    const issuedAtMs = Number(match[1]);

    if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Operation key timestamp is invalid.");
    }

    return value;
}

function validateStartMessage(value: unknown): string {
    if (typeof value !== "string") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Start message must be text.");
    }

    if (!value.isWellFormed() || value.includes("\u0000")) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Start message must be valid UTF-8 text without NUL bytes.",
        );
    }

    if (Buffer.byteLength(value, "utf8") > MAX_PEER_MUTATION_MESSAGE_BYTES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Start message exceeds the ${MAX_PEER_MUTATION_MESSAGE_BYTES}-byte limit.`,
        );
    }

    if (value.trim().length === 0) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Start message must not be empty.");
    }

    return value;
}

export function validateStartTitle(value: unknown): string {
    if (typeof value !== "string") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Start title must be text.");
    }

    if (FORBIDDEN_PEER_TEXT.test(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Start title must be on one line without control, invisible, or direction characters.",
        );
    }

    const trimmed = value.trim();
    const length = [...trimmed].length;

    if (length === 0 || length > MAX_PEER_START_TITLE_LENGTH) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `Start title must be 1 to ${MAX_PEER_START_TITLE_LENGTH} characters.`,
        );
    }

    return trimmed;
}

function isValidPeerOriginRecord(value: unknown): value is PeerOrigin {
    if (!isPlainRecord(value)) {
        return false;
    }

    const keys = Object.keys(value);

    if (keys.length !== PEER_ORIGIN_KEYS.size) {
        return false;
    }

    for (const key of keys) {
        if (!PEER_ORIGIN_KEYS.has(key)) {
            return false;
        }
    }

    if (!isLowerHex32(value.linkId)) {
        return false;
    }

    return value.principalId === `${PEER_PRINCIPAL_PREFIX}${value.linkId}`;
}

function hasMutuallySupportedSandboxCapability(input: NegotiateSandboxOnlyModeInput): boolean {
    if (input.remoteAdvertised === null) {
        return false;
    }

    if (input.commonCapabilities !== undefined) {
        if (!input.commonCapabilities.includes(PEER_CAPABILITY_SANDBOX_ONLY_V1)) {
            return false;
        }

        if (
            input.remoteAdvertised !== undefined &&
            !input.remoteAdvertised.includes(PEER_CAPABILITY_SANDBOX_ONLY_V1)
        ) {
            return false;
        }

        if (
            input.localSupported !== undefined &&
            !input.localSupported.includes(PEER_CAPABILITY_SANDBOX_ONLY_V1)
        ) {
            return false;
        }

        return true;
    }

    if (input.remoteAdvertised === undefined || input.localSupported === undefined) {
        return false;
    }

    return (
        input.remoteAdvertised.includes(PEER_CAPABILITY_SANDBOX_ONLY_V1) &&
        input.localSupported.includes(PEER_CAPABILITY_SANDBOX_ONLY_V1)
    );
}

/** True iff `ceiling` requires B-selected sandbox-only execution. */
export function isSandboxOnlyCeiling(ceiling: {
    readonly reach?: PeerReach;
    readonly folders?: readonly string[];
    readonly sandboxOnly?: boolean;
}): boolean {
    return ceiling.sandboxOnly === true;
}

/**
 * Validate optional `sandboxOnly` ceiling field.
 * Returns `true` when enabled, or `undefined` when omitted/false so legacy ceilings remain
 * byte-identical (matching `allowWorktree?: boolean`).
 */
export function validateSandboxOnlyFlag(value: unknown): true | undefined {
    if (value === undefined) {
        return undefined;
    }

    if (typeof value !== "boolean") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Ceiling sandboxOnly must be a boolean.");
    }

    return value ? true : undefined;
}

/**
 * Enforce sandbox-only ceiling invariants.
 * Returns `true` when `sandboxOnly === true`, else `false`.
 *
 * When `sandboxOnly === true`:
 * - `reach` MUST be `"own"` (refuses `"all"` so Drive cannot leak unrelated host sessions).
 * - `allowWorktree` MUST NOT be `true` (no host git worktree mixing/fallback).
 * - `folders` MUST be empty `[]` (no host folders exposed or selectable).
 */
export function validateSandboxOnlyCeilingFields(fields: PeerSandboxCeilingFields): boolean {
    const normalized = validateSandboxOnlyFlag(fields.sandboxOnly);

    if (normalized !== true) {
        return false;
    }

    if (fields.reach !== "own") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Sandbox-only peer ceilings require reach 'own'.",
        );
    }

    if (fields.allowWorktree === true) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Sandbox-only peer ceilings cannot enable host git worktrees.",
        );
    }

    if (fields.allowTransfer === true) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Sandbox-only peer ceilings cannot enable session transfers.",
        );
    }

    if (!Array.isArray(fields.folders) || fields.folders.length > 0) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Sandbox-only peer ceilings cannot expose host folders.",
        );
    }

    return true;
}

/**
 * Validate `sandboxOnly` against a §D ceiling preset (`watch`, `orchestrate`, `drive`).
 * Only `orchestrate` (`reach: "own"`, includes `start`) may enable `sandboxOnly: true`.
 */
export function validateSandboxOnlyPreset(preset: PeerPreset, sandboxOnly: unknown): boolean {
    const normalized = validateSandboxOnlyFlag(sandboxOnly);

    if (normalized !== true) {
        return false;
    }

    if (preset === "watch") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Watch preset does not allow starting sessions or sandbox-only execution.",
        );
    }

    if (preset === "drive") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Drive preset has reach 'all' and cannot be combined with sandbox-only execution.",
        );
    }

    return true;
}

/**
 * Narrowing lattice check for `sandboxOnly`.
 * Turning `sandboxOnly` from `true` -> `false`/`undefined` widens sandbox execution to host
 * execution and MUST be refused (`false`). Turning `false`/`undefined` -> `true` narrows.
 */
export function isSandboxOnlyNarrowerOrEqual(
    currentSandboxOnly: boolean | undefined,
    nextSandboxOnly: boolean | undefined,
): boolean {
    if (currentSandboxOnly === true && nextSandboxOnly !== true) {
        return false;
    }

    return true;
}

/**
 * Validate both ceilings' sandbox-only invariants and enforce monotonic narrowing (`CEILING_WIDENING`
 * if attempting to relax `sandboxOnly: true` back to host execution).
 */
export function assertSandboxOnlyNarrowing(
    current: PeerSandboxCeilingFields,
    next: PeerSandboxCeilingFields,
): void {
    const currentSandboxOnly = validateSandboxOnlyCeilingFields(current);
    const nextSandboxOnly = validateSandboxOnlyCeilingFields(next);

    if (!isSandboxOnlyNarrowerOrEqual(currentSandboxOnly, nextSandboxOnly)) {
        throw new PeerProtocolError(
            "CEILING_WIDENING",
            400,
            "A sandbox-only peer link ceiling cannot be widened to host execution without a new pairing.",
        );
    }
}

/**
 * Negotiate sandbox-only execution mode fail-closed against ceiling, mutual capability support,
 * and (on B) Gondolin availability. Never widens a normal ceiling and never falls back to host
 * execution for a sandbox-only ceiling.
 */
export function negotiateSandboxOnlyMode(
    input: NegotiateSandboxOnlyModeInput,
): SandboxOnlyNegotiationResult {
    const sandboxOnlyRequired = validateSandboxOnlyCeilingFields(input.ceiling);

    if (!sandboxOnlyRequired) {
        return Object.freeze({
            mode: "normal",
            sandboxOnlyRequired: false,
            sandboxOnlyReady: false,
            startAllowedBySandboxPolicy: true,
            denialCode: null,
            denialReason: null,
        });
    }

    if (!hasMutuallySupportedSandboxCapability(input)) {
        return Object.freeze({
            mode: "sandbox-only",
            sandboxOnlyRequired: true,
            sandboxOnlyReady: false,
            startAllowedBySandboxPolicy: false,
            denialCode: "CAPABILITY_REQUIRED",
            denialReason: `Sandbox-only peer links require both peers to support ${PEER_CAPABILITY_SANDBOX_ONLY_V1}.`,
        });
    }

    if (input.localSandboxAvailable === false) {
        return Object.freeze({
            mode: "sandbox-only",
            sandboxOnlyRequired: true,
            sandboxOnlyReady: false,
            startAllowedBySandboxPolicy: false,
            denialCode: "SANDBOX_UNAVAILABLE",
            denialReason:
                "Sandbox-only execution is unavailable because Gondolin sandboxes are not ready on this server.",
        });
    }

    return Object.freeze({
        mode: "sandbox-only",
        sandboxOnlyRequired: true,
        sandboxOnlyReady: true,
        startAllowedBySandboxPolicy: true,
        denialCode: null,
        denialReason: null,
    });
}

/**
 * Server-B wrapper over `negotiateSandboxOnlyMode` that requires an explicit boolean
 * `localSandboxAvailable` check so B can never accidentally omit Gondolin availability verification.
 */
export function evaluateServerBSandboxReadiness(
    input: EvaluateServerBSandboxReadinessInput,
): SandboxOnlyNegotiationResult {
    return negotiateSandboxOnlyMode(input);
}

/**
 * Canonical start-materials check shared by `descriptor.ts` and callers:
 * - Normal link (`sandboxOnly !== true`): requires `folders.length > 0 && models.length > 0`.
 * - Sandbox-only link (`sandboxOnly === true`): requires `negotiatedSandboxOnly === true`,
 *   `models.length > 0`, and `folders.length === 0`.
 */
export function hasPeerStartMaterials(
    ceiling: Pick<PeerCeilingWithSandbox, "folders" | "models" | "sandboxOnly">,
    negotiatedSandboxOnly: boolean,
): boolean {
    if (ceiling.sandboxOnly === true) {
        return (
            negotiatedSandboxOnly === true &&
            ceiling.folders.length === 0 &&
            ceiling.models.length > 0
        );
    }

    return ceiling.folders.length > 0 && ceiling.models.length > 0;
}

/** Throw a typed `PeerProtocolError` when sandbox-only negotiation denies starting a session. */
export function assertSandboxOnlyStartAllowed(negotiation: SandboxOnlyNegotiationResult): void {
    if (negotiation.startAllowedBySandboxPolicy) {
        return;
    }

    const code =
        negotiation.denialCode === "SANDBOX_UNAVAILABLE"
            ? "SANDBOX_UNAVAILABLE"
            : "CAPABILITY_REQUIRED";
    const status = code === "SANDBOX_UNAVAILABLE" ? 503 : 400;
    const message =
        negotiation.denialReason ?? "Sandbox-only peer session start is not allowed by policy.";

    throw new PeerProtocolError(code, status, message);
}

/** Type guard distinguishing a normalized sandbox start payload from a normal host-folder payload. */
export function isPeerSandboxStartPayload(
    payload: PeerStartModePayload,
): payload is PeerSandboxStartPayload {
    return "sandbox" in payload && payload.sandbox === true;
}

/**
 * Strictly validate and normalize a start payload against the link's B-selected `sandboxOnly` mode:
 * - Rejects unknown/forbidden fields (`sandboxId`, `cwd`, `repoUrl`, `seed`, `networkMode`,
 *   `allowedHosts`, `mounts`, etc.) fail-closed.
 * - Rejects `sandbox: false` or non-boolean `sandbox`.
 * - When `ceilingSandboxOnly === true`: requires `sandbox: true`, forbids `folder` and
 *   `worktree: true` (never falls back to host execution for old/unaware clients).
 * - When `ceilingSandboxOnly !== true`: forbids `sandbox: true` (sandbox mode is B-selected,
 *   never A's optional suggestion) and requires valid `folder`.
 */
export function validatePeerStartSandboxRequest(
    raw: unknown,
    ceilingSandboxOnly: boolean | undefined,
): PeerStartModePayload {
    if (!isPlainRecord(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Start payload must be an object.");
    }

    assertAllowedKeys(raw, ALL_START_PAYLOAD_KEYS, "Start payload");

    if (raw.sandbox !== undefined && raw.sandbox !== true) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Start sandbox flag must be true when present.",
        );
    }

    if (raw.worktree !== undefined && typeof raw.worktree !== "boolean") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Start worktree must be a boolean.");
    }

    const sandboxMode = ceilingSandboxOnly === true;

    if (sandboxMode) {
        if (raw.sandbox !== true) {
            throw new PeerProtocolError(
                "CAPABILITY_REQUIRED",
                403,
                "Sandbox-only peer links require sandbox: true on start requests.",
            );
        }

        if (raw.folder !== undefined) {
            throw new PeerProtocolError(
                "FOLDER_FORBIDDEN",
                403,
                "Sandbox-only peer links do not allow host folder selections.",
            );
        }

        if (raw.worktree === true) {
            throw new PeerProtocolError(
                "FOLDER_FORBIDDEN",
                403,
                "Sandbox-only peer links do not allow host git worktrees.",
            );
        }
    } else if (raw.sandbox === true) {
        throw new PeerProtocolError(
            "WORKSPACE_FORBIDDEN",
            403,
            "Sandbox execution is only permitted on sandbox-only peer links.",
        );
    }

    const model = validatePeerModelId(raw.model);
    const message = validateStartMessage(raw.message);
    const delegation =
        raw.delegation === undefined
            ? undefined
            : validatePeerDelegationPayload(raw.delegation, "handoff");
    const title = raw.title === undefined ? undefined : validateStartTitle(raw.title);
    let thinking: ModelThinkingLevel | undefined;

    if (raw.thinking !== undefined) {
        if (!isThinkingLevel(raw.thinking)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Start thinking level is invalid.");
        }

        thinking = raw.thinking;
    }

    if (sandboxMode) {
        return Object.freeze({
            sandbox: true as const,
            model,
            message,
            ...(delegation === undefined ? {} : { delegation }),
            ...(title === undefined ? {} : { title }),
            ...(thinking === undefined ? {} : { thinking }),
            worktree: false as const,
        });
    }

    const folder = validatePeerDisplayName(raw.folder, "Folder label");

    return Object.freeze({
        folder,
        model,
        message,
        ...(delegation === undefined ? {} : { delegation }),
        ...(title === undefined ? {} : { title }),
        ...(thinking === undefined ? {} : { thinking }),
        worktree: raw.worktree ?? false,
    });
}

/**
 * Strictly validate an HTTP `POST /peer/v1/sessions` wire body (`operationKey` + start payload)
 * against the link's B-selected `sandboxOnly` mode.
 */
export function validatePeerStartWireBody(
    raw: unknown,
    ceilingSandboxOnly: boolean | undefined,
): PeerStartModeRequest {
    if (!isPlainRecord(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Start request must be a JSON object.");
    }

    assertAllowedKeys(raw, START_WIRE_BODY_KEYS, "Start request");

    const operationKey = parseCanonicalOperationKey(raw.operationKey);
    const payloadInput: Record<string, unknown> = {
        model: raw.model,
        message: raw.message,
    };

    if (raw.delegation !== undefined) {
        payloadInput.delegation = raw.delegation;
    }

    if (raw.folder !== undefined) {
        payloadInput.folder = raw.folder;
    }

    if (raw.sandbox !== undefined) {
        payloadInput.sandbox = raw.sandbox;
    }

    if (raw.title !== undefined) {
        payloadInput.title = raw.title;
    }

    if (raw.thinking !== undefined) {
        payloadInput.thinking = raw.thinking;
    }

    if (raw.worktree !== undefined) {
        payloadInput.worktree = raw.worktree;
    }

    const payload = validatePeerStartSandboxRequest(payloadInput, ceilingSandboxOnly);

    return Object.freeze({
        op: "start",
        operationKey,
        payload,
    });
}

/**
 * Compute the canonical SHA-256 intent digest for a start request, preserving exact M3/P2 digests
 * for normal host-folder starts while bijectively separating sandbox-only starts.
 */
export function hashPeerStartIntent(
    operationKey: string,
    payload: PeerStartModePayload,
    role: PeerCallerRole = "person",
): string {
    const validKey = parseCanonicalOperationKey(operationKey);
    const validPayload = validatePeerStartSandboxRequest(
        payload,
        isPeerSandboxStartPayload(payload),
    );
    const roleSuffix: readonly string[] = role === "agent" ? ["agent"] : [];
    const delegationSuffix =
        validPayload.delegation === undefined
            ? []
            : canonicalPeerDelegationValues(validPayload.delegation);

    if (isPeerSandboxStartPayload(validPayload)) {
        return sha256Hex(
            encodeCanonicalFrame(DOMAIN_OPERATION_INTENT, [
                "start",
                null,
                validKey,
                null,
                validPayload.model,
                validPayload.message,
                validPayload.title ?? null,
                validPayload.thinking ?? null,
                false,
                "sandbox",
                ...roleSuffix,
                ...delegationSuffix,
            ]),
        );
    }

    return sha256Hex(
        encodeCanonicalFrame(DOMAIN_OPERATION_INTENT, [
            "start",
            null,
            validKey,
            validPayload.folder,
            validPayload.model,
            validPayload.message,
            validPayload.title ?? null,
            validPayload.thinking ?? null,
            validPayload.worktree,
            ...roleSuffix,
            ...delegationSuffix,
        ]),
    );
}

/**
 * Build the redacted wire start summary spread (`{ sandboxed: true }` iff bound, else `{}`).
 * Keeps B's internal `sandboxId`, workspace URI, and runtime details strictly off the wire.
 */
export function buildPeerSandboxStartSummary(
    binding: PeerSandboxBinding | undefined,
): PeerSandboxStartSummary | Readonly<Record<string, never>> {
    if (binding === undefined) {
        return Object.freeze({});
    }

    validatePeerSandboxBinding(binding);

    return Object.freeze({ sandboxed: true as const });
}

/** Strictly validate the optional wire `sandboxed` flag in start receipts/replies (`true` only). */
export function validatePeerStartSandboxedFlag(value: unknown): true | undefined {
    if (value === undefined) {
        return undefined;
    }

    if (value !== true) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Start receipt sandboxed flag must be true when present.",
        );
    }

    return true;
}

/** Construct the exact canonical Gondolin workspace URI (`gondolin://<sandboxId>/workspace`). */
export function peerSandboxWorkspaceCwd(sandboxId: string): string {
    if (typeof sandboxId !== "string" || !PEER_SANDBOX_ID_PATTERN.test(sandboxId)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Peer sandbox id is invalid.");
    }

    return `${PEER_SANDBOX_SCHEME}://${sandboxId}${PEER_SANDBOX_WORKSPACE_PATH}`;
}

/** Construct a validated, frozen B-internal `PeerSandboxBinding` locked to Gondolin offline mode. */
export function createPeerSandboxBinding(input: {
    readonly sandboxId: string;
    readonly linkId: string;
    readonly operationKey: string;
}): PeerSandboxBinding {
    return validatePeerSandboxBinding({
        kind: PEER_SANDBOX_KIND,
        sandboxId: input.sandboxId,
        linkId: input.linkId,
        operationKey: input.operationKey,
        networkMode: PEER_SANDBOX_NETWORK_MODE,
    });
}

/** Strictly validate a B-internal `PeerSandboxBinding` record fail-closed. */
export function validatePeerSandboxBinding(value: unknown): PeerSandboxBinding {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Peer sandbox binding must be an object.",
        );
    }

    assertAllowedKeys(value, SANDBOX_BINDING_KEYS, "Peer sandbox binding");

    if (value.kind !== PEER_SANDBOX_KIND) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Peer sandbox binding kind must be 'gondolin'.",
        );
    }

    if (typeof value.sandboxId !== "string" || !PEER_SANDBOX_ID_PATTERN.test(value.sandboxId)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Peer sandbox binding sandboxId is invalid.",
        );
    }

    if (!isLowerHex32(value.linkId)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Peer sandbox binding linkId must be 32 hex chars.",
        );
    }

    if (
        typeof value.operationKey !== "string" ||
        value.operationKey.length === 0 ||
        value.operationKey.length > MAX_OPERATION_KEY_LENGTH ||
        FORBIDDEN_PEER_TEXT.test(value.operationKey) ||
        !SAFE_BINDING_OPERATION_KEY_RE.test(value.operationKey) ||
        value.operationKey.includes("..")
    ) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Peer sandbox binding operationKey is invalid.",
        );
    }

    if (value.networkMode !== PEER_SANDBOX_NETWORK_MODE) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Peer sandbox binding networkMode must be 'off'.",
        );
    }

    return Object.freeze({
        kind: PEER_SANDBOX_KIND,
        sandboxId: value.sandboxId,
        linkId: value.linkId,
        operationKey: value.operationKey,
        networkMode: PEER_SANDBOX_NETWORK_MODE,
    });
}

/**
 * Return `true` iff `binding` is a valid `PeerSandboxBinding` matching every expected constraint
 * (exact `linkId`, optional `sandboxId`, optional `operationKey`, and exact canonical `cwd`).
 * Never throws on malformed input.
 */
export function matchesPeerSandboxBinding(
    binding: unknown,
    expected: PeerSandboxBindingMatchExpectation,
): boolean {
    if (!isLowerHex32(expected.linkId)) {
        return false;
    }

    let valid: PeerSandboxBinding;

    try {
        valid = validatePeerSandboxBinding(binding);
    } catch {
        return false;
    }

    if (valid.linkId !== expected.linkId) {
        return false;
    }

    if (expected.sandboxId !== undefined && valid.sandboxId !== expected.sandboxId) {
        return false;
    }

    if (expected.operationKey !== undefined && valid.operationKey !== expected.operationKey) {
        return false;
    }

    if (expected.cwd !== undefined && expected.cwd !== peerSandboxWorkspaceCwd(valid.sandboxId)) {
        return false;
    }

    return true;
}

/**
 * Narrow fence exception predicate: returns `true` ONLY when:
 * 1. `peerOrigin` is present and valid (`linkId` + matching `peer:<linkId>`),
 * 2. `binding` is a valid B-server-issued offline Gondolin `PeerSandboxBinding`,
 * 3. `binding.linkId === peerOrigin.linkId`, and
 * 4. `cwd === "gondolin://" + binding.sandboxId + "/workspace"` (exact string equality).
 *
 * All other workspace URIs (`ssh://`, other `gondolin://` ids, subpath traversals, missing
 * `peerOrigin`, mismatched linkId, non-offline network modes) return `false`.
 */
export function isPeerOwnedSandboxCwd(
    cwd: unknown,
    peerOrigin: PeerOrigin | undefined,
    binding: unknown,
): boolean {
    if (typeof cwd !== "string" || !isValidPeerOriginRecord(peerOrigin)) {
        return false;
    }

    return matchesPeerSandboxBinding(binding, {
        linkId: peerOrigin.linkId,
        cwd,
    });
}
