/**
 * Closed request/result codecs, canonical timestamp-bound operation keys, and intent digests for
 * B-side human peer mutation admission (M3 slice 3b.1, §E, rules 45 and 47).
 *
 * Security invariants:
 * - Only the 4 fixed human operations (`start`, `message`, `stop`, `archive`) are accepted.
 * - Operation key identity and issue time are inseparable in one canonical string token
 *   `<issuedAtMs>.<id>`; refreshing a timestamp produces a distinct full key (a new operation),
 *   never reviving an expired or evicted key.
 * - Rejects unknown keys, paths, attachments, files, URLs, arbitrary models, and client-supplied
 *   cost fields fail-closed.
 * - Compact receipts store only IDs, booleans, counts, and SHA-256 hashes — never prompts or paths.
 */
import { createHash } from "node:crypto";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
    PeerArchiveReceiptResult,
    PeerMessageReceiptResult,
    PeerMutationOp,
    PeerMutationReceiptResult,
    PeerPendingRecovery,
    PeerStartReceiptResult,
    PeerStopReceiptResult,
} from "../docs.ts";
import { isThinkingLevel } from "../models.ts";
import {
    canonicalPeerDelegationValues,
    type PeerDelegationPayload,
    validatePeerDelegationPayload,
} from "./delegation-codec.ts";
import { isSafePeerWorktreeBranch } from "./fence.ts";
import { hashPeerStartIntent, validatePeerStartSandboxedFlag } from "./sandbox-policy.ts";
import {
    DOMAIN_OPERATION_INTENT,
    DOMAIN_OPERATION_KEY,
    encodeCanonicalFrame,
} from "./canonical.ts";
import { parsePeerId, type PeerId } from "./identity.ts";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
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

export const PEER_MUTATION_OPS = ["start", "message", "stop", "archive"] as const;

const MAX_OPERATION_KEY_ID_LENGTH = 96;
const MAX_RECEIPT_ID_LENGTH = 128;

const OPERATION_KEY_ID_RE = new RegExp(
    `^[A-Za-z0-9_-]{${MIN_OPERATION_KEY_LENGTH},${MAX_OPERATION_KEY_ID_LENGTH}}$`,
);
const CANONICAL_OPERATION_KEY_RE = new RegExp(
    `^(0|[1-9][0-9]{0,14})\\.([A-Za-z0-9_-]{${MIN_OPERATION_KEY_LENGTH},${MAX_OPERATION_KEY_ID_LENGTH}})$`,
);

const START_PAYLOAD_KEYS = new Set([
    "folder",
    "sandbox",
    "model",
    "message",
    "delegation",
    "title",
    "thinking",
    "worktree",
]);
const MESSAGE_PAYLOAD_KEYS = new Set(["text", "mode", "delegation"]);
const STOP_PAYLOAD_KEYS = new Set(["expectedSubmissionIds", "requireControlledRun"]);
const ARCHIVE_PAYLOAD_KEYS = new Set(["archived"]);

const MAX_EXPECTED_SUBMISSION_IDS = 16;
const POSITIVE_INT_STRING_RE = /^[1-9][0-9]{0,14}$/;

const START_REQUEST_KEYS = new Set(["op", "operationKey", "payload"]);
const TARGETED_REQUEST_KEYS = new Set(["op", "sessionId", "operationKey", "payload"]);

const START_RESULT_KEYS = new Set([
    "op",
    "sessionId",
    "submissionId",
    "worktreeBranch",
    "sandboxed",
]);
const MESSAGE_RESULT_KEYS = new Set(["op", "sessionId", "submissionId"]);
const STOP_RESULT_KEYS = new Set(["op", "sessionId", "stopped", "withdrawn"]);
const ARCHIVE_RESULT_KEYS = new Set(["op", "sessionId", "archived", "repeating"]);
const START_STAGE_KEYS = new Set(["sessionId", "initialRequestId"]);

/** Parsed canonical operation key `<issuedAtMs>.<id>` whose identity and timestamp are inseparable. */
export interface ParsedPeerOperationKey {
    readonly token: string;
    readonly issuedAtMs: number;
    readonly id: string;
}

/** Strict bounded payload for `start`: either validated host folder label OR `sandbox: true` (never both). */
export interface PeerStartPayload {
    readonly folder?: string;
    readonly sandbox?: true;
    readonly model: string;
    readonly message: string;
    readonly delegation?: PeerDelegationPayload;
    readonly title?: string;
    readonly thinking?: ModelThinkingLevel;
    readonly worktree: boolean;
}

/** Strict bounded payload for `message`: text and queue mode only (no files/attachments/URLs/context). */
export interface PeerMessagePayload {
    readonly text: string;
    readonly mode: "steer" | "followUp";
    readonly delegation?: PeerDelegationPayload;
}

/**
 * Strict bounded payload for `stop`: empty for ordinary human stop, or bound to exact controlled
 * submission IDs (`expectedSubmissionIds`) with optional `requireControlledRun` for exact-run Stop.
 */
export interface PeerStopPayload {
    readonly expectedSubmissionIds?: readonly string[];
    readonly requireControlledRun?: boolean;
}

/** Strict bounded payload for `archive`: boolean archive toggle only. */
export interface PeerArchivePayload {
    readonly archived: boolean;
}

export type PeerStartRequest = {
    readonly op: "start";
    readonly operationKey: string;
    readonly payload: PeerStartPayload;
};

export type PeerMessageRequest = {
    readonly op: "message";
    readonly sessionId: number;
    readonly operationKey: string;
    readonly payload: PeerMessagePayload;
};

export type PeerStopRequest = {
    readonly op: "stop";
    readonly sessionId: number;
    readonly operationKey: string;
    readonly payload: PeerStopPayload;
};

export type PeerArchiveRequest = {
    readonly op: "archive";
    readonly sessionId: number;
    readonly operationKey: string;
    readonly payload: PeerArchivePayload;
};

export type PeerMutationRequest =
    PeerStartRequest | PeerMessageRequest | PeerStopRequest | PeerArchiveRequest;

export type PeerMutationResultFor<R extends PeerMutationRequest> = R extends PeerStartRequest
    ? PeerStartReceiptResult
    : R extends PeerMessageRequest
      ? PeerMessageReceiptResult
      : R extends PeerStopRequest
        ? PeerStopReceiptResult
        : R extends PeerArchiveRequest
          ? PeerArchiveReceiptResult
          : PeerMutationReceiptResult;

export type PeerStartPending = Extract<PeerPendingRecovery, { op: "start" }>;
export type PeerStopPending = Extract<PeerPendingRecovery, { op: "stop" }>;

function sha256Hex(bytes: Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
}

export function validatePositiveSessionId(value: unknown): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Target sessionId must be a positive safe integer.",
        );
    }

    return value;
}

function validateMutationMessage(value: unknown, label: string): string {
    if (typeof value !== "string") {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must be text.`);
    }

    if (!value.isWellFormed() || value.includes("\u0000")) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be valid UTF-8 text without NUL bytes.`,
        );
    }

    if (Buffer.byteLength(value, "utf8") > MAX_PEER_MUTATION_MESSAGE_BYTES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `${label} exceeds the ${MAX_PEER_MUTATION_MESSAGE_BYTES}-byte limit.`,
        );
    }

    if (value.trim().length === 0) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must not be empty.`);
    }

    return value;
}

function validateStartTitle(value: unknown): string {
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

function validateBoundedReceiptId(value: unknown, label: string): string {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > MAX_RECEIPT_ID_LENGTH ||
        FORBIDDEN_PEER_TEXT.test(value)
    ) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} is invalid.`);
    }

    return value;
}

/** Format a canonical timestamp-bound operation key `<issuedAtMs>.<id>`. */
export function formatPeerOperationKey(issuedAtMs: number, id: string): string {
    const validTs = assertSafeNonNegativeInt(issuedAtMs, "Operation key issuedAtMs");

    if (typeof id !== "string" || !OPERATION_KEY_ID_RE.test(id)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `Operation key id must be ${MIN_OPERATION_KEY_LENGTH} to ${MAX_OPERATION_KEY_ID_LENGTH} URL-safe ASCII characters.`,
        );
    }

    return parsePeerOperationKey(`${validTs}.${id}`).token;
}

/** Strictly parse a canonical operation key token `<issuedAtMs>.<id>`. */
export function parsePeerOperationKey(value: unknown): ParsedPeerOperationKey {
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

    return Object.freeze({ token: value, issuedAtMs, id: match[2]! });
}

/** Strictly validate a `start` payload: exact keys, host folder OR `sandbox: true`, explicit model, no paths/files/URLs. */
export function validatePeerStartPayload(value: unknown): PeerStartPayload {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Start payload must be an object.");
    }

    assertAllowedKeys(value, START_PAYLOAD_KEYS, "Start payload");

    if (value.sandbox !== undefined && value.sandbox !== true) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Start sandbox flag must be true when present.",
        );
    }

    const sandbox = value.sandbox === true;

    if (value.worktree !== undefined && typeof value.worktree !== "boolean") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Start worktree must be a boolean.");
    }

    if (sandbox) {
        if (value.folder !== undefined) {
            throw new PeerProtocolError(
                "FOLDER_FORBIDDEN",
                403,
                "Sandbox-only start requests cannot specify a host folder.",
            );
        }

        if (value.worktree === true) {
            throw new PeerProtocolError(
                "FOLDER_FORBIDDEN",
                403,
                "Sandbox-only start requests cannot enable host git worktrees.",
            );
        }
    }

    const folder = sandbox ? undefined : validatePeerDisplayName(value.folder, "Folder label");
    const model = validatePeerModelId(value.model);
    const message = validateMutationMessage(value.message, "Start message");
    const delegation =
        value.delegation === undefined
            ? undefined
            : validatePeerDelegationPayload(value.delegation, "handoff");
    const title = value.title === undefined ? undefined : validateStartTitle(value.title);
    let thinking: ModelThinkingLevel | undefined;

    if (value.thinking !== undefined) {
        if (!isThinkingLevel(value.thinking)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Start thinking level is invalid.");
        }

        thinking = value.thinking;
    }

    if (sandbox) {
        return Object.freeze({
            sandbox: true as const,
            model,
            message,
            ...(delegation === undefined ? {} : { delegation }),
            ...(title === undefined ? {} : { title }),
            ...(thinking === undefined ? {} : { thinking }),
            worktree: false,
        });
    }

    return Object.freeze({
        folder: folder!,
        model,
        message,
        ...(delegation === undefined ? {} : { delegation }),
        ...(title === undefined ? {} : { title }),
        ...(thinking === undefined ? {} : { thinking }),
        worktree: value.worktree ?? false,
    });
}

/** Strictly validate a `message` payload: exact keys, bounded text, optional queue mode only. */
export function validatePeerMessagePayload(value: unknown): PeerMessagePayload {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Message payload must be an object.");
    }

    assertAllowedKeys(value, MESSAGE_PAYLOAD_KEYS, "Message payload");

    const text = validateMutationMessage(value.text, "Message text");
    const mode = value.mode ?? "followUp";

    if (mode !== "steer" && mode !== "followUp") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Message mode must be 'steer' or 'followUp'.",
        );
    }

    const delegation =
        value.delegation === undefined
            ? undefined
            : validatePeerDelegationPayload(value.delegation, "followUp");

    return Object.freeze({
        text,
        mode,
        ...(delegation === undefined ? {} : { delegation }),
    });
}

/** Strictly validate a `stop` payload: empty or bound to exact controlled submission IDs. */
export function validatePeerStopPayload(value: unknown): PeerStopPayload {
    if (value === undefined) {
        return Object.freeze({});
    }

    if (!isPlainRecord(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Stop payload must be an object.");
    }

    assertAllowedKeys(value, STOP_PAYLOAD_KEYS, "Stop payload");

    let expectedSubmissionIds: readonly string[] | undefined;

    if (value.expectedSubmissionIds !== undefined) {
        if (
            !Array.isArray(value.expectedSubmissionIds) ||
            value.expectedSubmissionIds.length > MAX_EXPECTED_SUBMISSION_IDS
        ) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                `Stop expectedSubmissionIds must be an array of at most ${MAX_EXPECTED_SUBMISSION_IDS} ids.`,
            );
        }

        const deduped = new Set<string>();

        for (const item of value.expectedSubmissionIds) {
            if (typeof item !== "string" || !POSITIVE_INT_STRING_RE.test(item)) {
                throw new PeerProtocolError(
                    "INVALID_INPUT",
                    400,
                    "Stop expectedSubmissionIds entries must be positive integer strings.",
                );
            }

            deduped.add(item);
        }

        expectedSubmissionIds = Object.freeze([...deduped].sort());
    }

    let requireControlledRun: boolean | undefined;

    if (value.requireControlledRun !== undefined) {
        if (typeof value.requireControlledRun !== "boolean") {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Stop requireControlledRun must be a boolean.",
            );
        }

        if (value.requireControlledRun && expectedSubmissionIds === undefined) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Stop requireControlledRun requires expectedSubmissionIds.",
            );
        }

        requireControlledRun = value.requireControlledRun;
    }

    return Object.freeze({
        ...(expectedSubmissionIds === undefined ? {} : { expectedSubmissionIds }),
        ...(requireControlledRun === undefined ? {} : { requireControlledRun }),
    });
}

/** Strictly validate an `archive` payload: exact optional `archived` boolean only. */
export function validatePeerArchivePayload(value: unknown): PeerArchivePayload {
    if (value === undefined) {
        return Object.freeze({ archived: true });
    }

    if (!isPlainRecord(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Archive payload must be an object.");
    }

    assertAllowedKeys(value, ARCHIVE_PAYLOAD_KEYS, "Archive payload");

    if (value.archived !== undefined && typeof value.archived !== "boolean") {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Archive flag must be a boolean.");
    }

    return Object.freeze({ archived: value.archived ?? true });
}

/** Strictly validate a fixed B-side human peer mutation request (`start`, `message`, `stop`, `archive`). */
export function validatePeerMutationRequest(value: unknown): PeerMutationRequest {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Mutation request must be an object.");
    }

    const op = value.op;

    if (op === "start") {
        assertAllowedKeys(value, START_REQUEST_KEYS, "Start request");

        return Object.freeze({
            op: "start",
            operationKey: parsePeerOperationKey(value.operationKey).token,
            payload: validatePeerStartPayload(value.payload),
        });
    }

    if (op === "message") {
        assertAllowedKeys(value, TARGETED_REQUEST_KEYS, "Message request");

        return Object.freeze({
            op: "message",
            sessionId: validatePositiveSessionId(value.sessionId),
            operationKey: parsePeerOperationKey(value.operationKey).token,
            payload: validatePeerMessagePayload(value.payload),
        });
    }

    if (op === "stop") {
        assertAllowedKeys(value, TARGETED_REQUEST_KEYS, "Stop request");

        return Object.freeze({
            op: "stop",
            sessionId: validatePositiveSessionId(value.sessionId),
            operationKey: parsePeerOperationKey(value.operationKey).token,
            payload: validatePeerStopPayload(value.payload),
        });
    }

    if (op === "archive") {
        assertAllowedKeys(value, TARGETED_REQUEST_KEYS, "Archive request");

        return Object.freeze({
            op: "archive",
            sessionId: validatePositiveSessionId(value.sessionId),
            operationKey: parsePeerOperationKey(value.operationKey).token,
            payload: validatePeerArchivePayload(value.payload),
        });
    }

    throw new PeerProtocolError("INVALID_ROUTE", 404, "Unsupported peer mutation operation.");
}

/**
 * Derive an unambiguous, collision-free 64-hex durable receipt key namespaced by
 * `(callerPeerId, linkId, canonicalOperationKey)` — binding the key's issue time inseparably.
 */
export function derivePeerOperationKey(
    callerPeerId: PeerId,
    linkId: string,
    operationKey: string,
): string {
    const parsedPeer = parsePeerId(callerPeerId, "Caller peer id");

    if (!isLowerHex32(linkId)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Peer link id must be 32 hex chars.");
    }

    const parsedKey = parsePeerOperationKey(operationKey);

    return sha256Hex(
        encodeCanonicalFrame(DOMAIN_OPERATION_KEY, [parsedPeer, linkId, parsedKey.token]),
    );
}

/**
 * Compute the canonical SHA-256 intent digest binding the operation, target session, canonical
 * operation key token, caller role (`"person"` vs `"agent"`), and every validated payload field
 * (never stored in plaintext).
 */
export function hashPeerMutationIntent(
    request: PeerMutationRequest,
    role: PeerCallerRole = "person",
): string {
    const valid = validatePeerMutationRequest(request);
    const roleSuffix: readonly string[] = role === "agent" ? ["agent"] : [];

    if (valid.op === "start") {
        return hashPeerStartIntent(
            valid.operationKey,
            valid.payload.sandbox === true
                ? {
                      sandbox: true,
                      model: valid.payload.model,
                      message: valid.payload.message,
                      ...(valid.payload.delegation === undefined
                          ? {}
                          : { delegation: valid.payload.delegation }),
                      ...(valid.payload.title === undefined ? {} : { title: valid.payload.title }),
                      ...(valid.payload.thinking === undefined
                          ? {}
                          : { thinking: valid.payload.thinking }),
                      worktree: false,
                  }
                : {
                      folder: valid.payload.folder!,
                      model: valid.payload.model,
                      message: valid.payload.message,
                      ...(valid.payload.delegation === undefined
                          ? {}
                          : { delegation: valid.payload.delegation }),
                      ...(valid.payload.title === undefined ? {} : { title: valid.payload.title }),
                      ...(valid.payload.thinking === undefined
                          ? {}
                          : { thinking: valid.payload.thinking }),
                      worktree: valid.payload.worktree,
                  },
            role,
        );
    }

    if (valid.op === "message") {
        const delegationSuffix =
            valid.payload.delegation === undefined
                ? []
                : canonicalPeerDelegationValues(valid.payload.delegation);

        return sha256Hex(
            encodeCanonicalFrame(DOMAIN_OPERATION_INTENT, [
                "message",
                valid.sessionId,
                valid.operationKey,
                valid.payload.text,
                valid.payload.mode,
                ...roleSuffix,
                ...delegationSuffix,
            ]),
        );
    }

    if (valid.op === "stop") {
        // Preserve exact M3 human stop hash when no controlled-run binding fields are present.
        const boundFields: readonly (string | boolean)[] =
            valid.payload.expectedSubmissionIds === undefined &&
            valid.payload.requireControlledRun === undefined
                ? []
                : [
                      "bound",
                      valid.payload.requireControlledRun === true,
                      ...(valid.payload.expectedSubmissionIds ?? []),
                  ];

        return sha256Hex(
            encodeCanonicalFrame(DOMAIN_OPERATION_INTENT, [
                "stop",
                valid.sessionId,
                valid.operationKey,
                ...boundFields,
                ...roleSuffix,
            ]),
        );
    }

    return sha256Hex(
        encodeCanonicalFrame(DOMAIN_OPERATION_INTENT, [
            "archive",
            valid.sessionId,
            valid.operationKey,
            valid.payload.archived,
            ...roleSuffix,
        ]),
    );
}

export function targetSessionIdOf(request: PeerMutationRequest): number | null {
    return request.op === "start" ? null : request.sessionId;
}

export function validateCompactReceiptResult(
    request: PeerMutationRequest,
    raw: unknown,
    expectedStartSessionId?: number,
): PeerMutationReceiptResult {
    if (!isPlainRecord(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Receipt result must be an object.");
    }

    if (request.op === "start") {
        assertAllowedKeys(raw, START_RESULT_KEYS, "Start receipt result");

        if (raw.op !== "start") {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Receipt result op mismatch.");
        }

        const sessionId = validatePositiveSessionId(raw.sessionId);

        if (expectedStartSessionId !== undefined && sessionId !== expectedStartSessionId) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Start completion result sessionId does not match the recorded session.",
            );
        }

        const submissionId =
            raw.submissionId === undefined
                ? undefined
                : validateBoundedReceiptId(raw.submissionId, "Start submissionId");
        let worktreeBranch: string | undefined;

        if (raw.worktreeBranch !== undefined) {
            if (!isSafePeerWorktreeBranch(raw.worktreeBranch)) {
                throw new PeerProtocolError(
                    "INVALID_INPUT",
                    400,
                    "Start receipt worktreeBranch is invalid.",
                );
            }

            worktreeBranch = raw.worktreeBranch;
        }

        const sandboxed = validatePeerStartSandboxedFlag(raw.sandboxed);

        if (sandboxed === true && worktreeBranch !== undefined) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Start receipt cannot combine sandboxed and worktreeBranch.",
            );
        }

        return {
            op: "start",
            sessionId,
            ...(submissionId === undefined ? {} : { submissionId }),
            ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
            ...(sandboxed === true ? { sandboxed: true } : {}),
        };
    }

    if (request.op === "message") {
        assertAllowedKeys(raw, MESSAGE_RESULT_KEYS, "Message receipt result");

        if (raw.op !== "message" || raw.sessionId !== request.sessionId) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Message receipt target mismatch.");
        }

        const submissionId = validateBoundedReceiptId(raw.submissionId, "Message submissionId");

        return {
            op: "message",
            sessionId: request.sessionId,
            submissionId,
        };
    }

    if (request.op === "stop") {
        assertAllowedKeys(raw, STOP_RESULT_KEYS, "Stop receipt result");

        if (
            raw.op !== "stop" ||
            raw.sessionId !== request.sessionId ||
            typeof raw.stopped !== "boolean"
        ) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Stop receipt result is invalid.");
        }

        const withdrawn = assertSafeNonNegativeInt(raw.withdrawn, "Stop withdrawn count");

        return {
            op: "stop",
            sessionId: request.sessionId,
            stopped: raw.stopped,
            withdrawn,
        };
    }

    assertAllowedKeys(raw, ARCHIVE_RESULT_KEYS, "Archive receipt result");

    if (
        raw.op !== "archive" ||
        raw.sessionId !== request.sessionId ||
        typeof raw.archived !== "boolean"
    ) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Archive receipt result is invalid.");
    }

    const repeating = assertSafeNonNegativeInt(raw.repeating, "Archive repeating count");

    return {
        op: "archive",
        sessionId: request.sessionId,
        archived: raw.archived,
        repeating,
    };
}

export function validateStartStage(raw: unknown): PeerStartPending {
    if (!isPlainRecord(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Start stage result must be an object.");
    }

    assertAllowedKeys(raw, START_STAGE_KEYS, "Start stage result");

    return {
        op: "start",
        sessionId: validatePositiveSessionId(raw.sessionId),
        initialRequestId: validateBoundedReceiptId(raw.initialRequestId, "Start initialRequestId"),
    };
}

export function validateStopStage(
    sessionId: number,
    callerPeerId: PeerId,
    raw: unknown,
    role: PeerCallerRole = "person",
    expectedSubmissionIds?: readonly string[],
): {
    readonly targetRunTaskId: number | null;
    readonly targetQueuedIds: number[];
    readonly withdrawn: number;
    readonly pending: PeerStopPending;
} {
    if (!isPlainRecord(raw)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Stop stage result must be an object.");
    }

    assertAllowedKeys(
        raw,
        new Set(["targetRunTaskId", "targetQueuedIds", "withdrawn"]),
        "Stop stage result",
    );

    const targetRunTaskId =
        raw.targetRunTaskId === null ? null : validatePositiveSessionId(raw.targetRunTaskId);

    if (!Array.isArray(raw.targetQueuedIds)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Stop targetQueuedIds must be an array.");
    }

    const targetQueuedIds = raw.targetQueuedIds.map((entry) => validatePositiveSessionId(entry));
    const withdrawn = assertSafeNonNegativeInt(raw.withdrawn, "Stop withdrawn count");

    return {
        targetRunTaskId,
        targetQueuedIds,
        withdrawn,
        pending: {
            op: "stop",
            sessionId: validatePositiveSessionId(sessionId),
            targetRunTaskId,
            targetQueuedIds,
            withdrawn,
            callerPeerId,
            role,
            ...(expectedSubmissionIds === undefined
                ? {}
                : { expectedSubmissionIds: [...expectedSubmissionIds] }),
        },
    };
}

export function cloneReceiptResult<T extends PeerMutationReceiptResult>(result: T): T {
    return Object.freeze({ ...result });
}

export function requiredScopeForOp(op: PeerMutationOp): "start" | "message" | "stop" {
    if (op === "start") {
        return "start";
    }

    if (op === "message") {
        return "message";
    }

    return "stop";
}
