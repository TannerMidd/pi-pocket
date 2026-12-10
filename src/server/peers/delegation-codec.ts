/**
 * Closed wire codec and canonical intent-hash encoder for structured remote agent delegation
 * (`peer.agent.delegation.v1`) carried over `POST /peer/v1/sessions` and
 * `POST /peer/v1/sessions/:id/messages`.
 *
 * Security invariants:
 * - Strictly closed key allowlists on every nested object (unknown fields fail closed with 400).
 * - Bounded message counts, attribute lengths, and total UTF-8 text bytes (`<= 64 KiB`).
 * - Carries only validated public provenance fields (never internal user IDs, session IDs,
 *   host paths, URLs, or credentials).
 * - Preserves raw literal human text separately from non-authoritative agent notes so B can
 *   render clean `<human-request>` / `<human-update>` / `<approved-plan>` / `<agent-notes>`
 *   delimiters inside `<peer-agent-message>` without parsing authority out of a flat string.
 */
import type { ApprovedPlanEnvelopeInfo, OmittedInherited, ResolvedMessage } from "../delegation.ts";
import type { CanonicalValue } from "./canonical.ts";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
    FORBIDDEN_PEER_TEXT,
    isPlainRecord,
    MAX_PEER_MUTATION_MESSAGE_BYTES,
    PeerProtocolError,
} from "./limits.ts";

export type PeerDelegationKind = "handoff" | "followUp";
export type PeerDelegationRole = "owner" | "guest";
export type PeerDelegationChannel = "web" | "relay" | "schedule" | "watch" | "webhook";
export type PeerDelegationPlanVia = "web" | "relay";

export interface PeerDelegationMessage {
    readonly ref: string;
    readonly from: string;
    readonly role: PeerDelegationRole;
    readonly channel: PeerDelegationChannel;
    readonly connector?: string;
    readonly at: number;
    readonly text: string;
    readonly attachmentCount: number;
    readonly cut?: true;
    readonly expanded?: true;
    readonly redacted?: true;
    readonly trimmed?: true;
    readonly normalized?: true;
    readonly omittedContext?: true;
}

export interface PeerDelegationApprovedPlan {
    readonly planId: string;
    readonly slot: string;
    readonly index: string;
    readonly approvedBy: string;
    readonly via?: PeerDelegationPlanVia;
    readonly summary: string;
    readonly title: string;
}

export interface PeerDelegationOmittedInherited {
    readonly messages: number;
    readonly chars: number;
}

export interface PeerDelegationPayload {
    readonly kind: PeerDelegationKind;
    readonly messages: readonly PeerDelegationMessage[];
    readonly notes?: string;
    readonly approvedPlan?: PeerDelegationApprovedPlan;
    readonly stageHandoff?: string;
    readonly omittedGuestCount?: number;
    readonly omittedInherited?: PeerDelegationOmittedInherited;
    readonly droppedActiveCount?: number;
}

const MAX_PEER_DELEGATION_MESSAGES = 220;
const MAX_PEER_DELEGATION_REF_LENGTH = 64;
const MAX_PEER_DELEGATION_LABEL_LENGTH = 120;
const MAX_PEER_DELEGATION_CONNECTOR_LENGTH = 64;
const MAX_PEER_DELEGATION_PLAN_ID_LENGTH = 64;
const MAX_PEER_DELEGATION_PLAN_SLOT_LENGTH = 64;
const MAX_PEER_DELEGATION_PLAN_TITLE_BYTES = 512;
const MAX_PEER_DELEGATION_PLAN_SUMMARY_BYTES = 2_000;
const MAX_PEER_DELEGATION_STAGE_HANDOFF_BYTES = 8_192;
const MAX_PEER_DELEGATION_COUNT = 10_000;
const MAX_PEER_DELEGATION_OMITTED_CHARS = 10_000_000;
const MAX_PEER_DELEGATION_TIMESTAMP_MS = 8_640_000_000_000_000;

const PLAN_INDEX_RE = /^[1-9]\d{0,5}\/[1-9]\d{0,5}$/;
const VALID_ROLES = new Set<string>(["owner", "guest"]);
const VALID_CHANNELS = new Set<string>(["web", "relay", "schedule", "watch", "webhook"]);
const VALID_PLAN_VIAS = new Set<string>(["web", "relay"]);

const DELEGATION_KEYS = new Set([
    "kind",
    "messages",
    "notes",
    "approvedPlan",
    "stageHandoff",
    "omittedGuestCount",
    "omittedInherited",
    "droppedActiveCount",
]);
const MESSAGE_KEYS = new Set([
    "ref",
    "from",
    "role",
    "channel",
    "connector",
    "at",
    "text",
    "attachmentCount",
    "cut",
    "expanded",
    "redacted",
    "trimmed",
    "normalized",
    "omittedContext",
]);
const APPROVED_PLAN_KEYS = new Set([
    "planId",
    "slot",
    "index",
    "approvedBy",
    "via",
    "summary",
    "title",
]);
const OMITTED_INHERITED_KEYS = new Set(["messages", "chars"]);

function validateSingleLineToken(value: unknown, maxLength: number, label: string): string {
    if (typeof value !== "string") {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must be text.`);
    }

    if (!value.isWellFormed() || FORBIDDEN_PEER_TEXT.test(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be single-line text without control, invisible, or direction characters.`,
        );
    }

    const trimmed = value.trim();
    const length = [...trimmed].length;

    if (length === 0 || length > maxLength) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${label} must be 1 to ${maxLength} characters.`,
        );
    }

    return trimmed;
}

function validateUtf8String(value: unknown, maxBytes: number, label: string): string {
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

    if (Buffer.byteLength(value, "utf8") > maxBytes) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `${label} exceeds the ${maxBytes}-byte limit.`,
        );
    }

    return value;
}

function validateOptionalTrueFlag(value: unknown, label: string): true | undefined {
    if (value === undefined) {
        return undefined;
    }

    if (value !== true) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must be true when present.`);
    }

    return true;
}

function validateBoundedPositiveInt(value: unknown, max: number, label: string): number {
    const safe = assertSafeNonNegativeInt(value, label);

    if (safe < 1 || safe > max) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${label} must be between 1 and ${max}.`);
    }

    return safe;
}

function validateDelegationMessage(value: unknown, index: number): PeerDelegationMessage {
    const prefix = `Delegation message[${index}]`;

    if (!isPlainRecord(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${prefix} must be an object.`);
    }

    assertAllowedKeys(value, MESSAGE_KEYS, prefix);

    const ref = validateSingleLineToken(value.ref, MAX_PEER_DELEGATION_REF_LENGTH, `${prefix}.ref`);
    const from = validateSingleLineToken(
        value.from,
        MAX_PEER_DELEGATION_LABEL_LENGTH,
        `${prefix}.from`,
    );

    if (typeof value.role !== "string" || !VALID_ROLES.has(value.role)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${prefix}.role is invalid.`);
    }

    if (typeof value.channel !== "string" || !VALID_CHANNELS.has(value.channel)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, `${prefix}.channel is invalid.`);
    }

    const connector =
        value.connector === undefined
            ? undefined
            : validateSingleLineToken(
                  value.connector,
                  MAX_PEER_DELEGATION_CONNECTOR_LENGTH,
                  `${prefix}.connector`,
              );
    const at = assertSafeNonNegativeInt(value.at, `${prefix}.at`);

    if (at > MAX_PEER_DELEGATION_TIMESTAMP_MS) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${prefix}.at timestamp is out of range.`,
        );
    }

    const text = validateUtf8String(value.text, MAX_PEER_MUTATION_MESSAGE_BYTES, `${prefix}.text`);
    const attachmentCount = assertSafeNonNegativeInt(
        value.attachmentCount,
        `${prefix}.attachmentCount`,
    );

    if (attachmentCount > MAX_PEER_DELEGATION_COUNT) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `${prefix}.attachmentCount exceeds limit.`,
        );
    }

    const cut = validateOptionalTrueFlag(value.cut, `${prefix}.cut`);
    const expanded = validateOptionalTrueFlag(value.expanded, `${prefix}.expanded`);
    const redacted = validateOptionalTrueFlag(value.redacted, `${prefix}.redacted`);
    const trimmed = validateOptionalTrueFlag(value.trimmed, `${prefix}.trimmed`);
    const normalized = validateOptionalTrueFlag(value.normalized, `${prefix}.normalized`);
    const omittedContext = validateOptionalTrueFlag(
        value.omittedContext,
        `${prefix}.omittedContext`,
    );

    return Object.freeze({
        ref,
        from,
        role: value.role as PeerDelegationRole,
        channel: value.channel as PeerDelegationChannel,
        ...(connector === undefined ? {} : { connector }),
        at,
        text,
        attachmentCount,
        ...(cut === undefined ? {} : { cut }),
        ...(expanded === undefined ? {} : { expanded }),
        ...(redacted === undefined ? {} : { redacted }),
        ...(trimmed === undefined ? {} : { trimmed }),
        ...(normalized === undefined ? {} : { normalized }),
        ...(omittedContext === undefined ? {} : { omittedContext }),
    });
}

function validateApprovedPlan(value: unknown): PeerDelegationApprovedPlan {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Delegation approvedPlan must be an object.",
        );
    }

    assertAllowedKeys(value, APPROVED_PLAN_KEYS, "Delegation approvedPlan");

    const planId = validateSingleLineToken(
        value.planId,
        MAX_PEER_DELEGATION_PLAN_ID_LENGTH,
        "Delegation approvedPlan.planId",
    );
    const slot = validateSingleLineToken(
        value.slot,
        MAX_PEER_DELEGATION_PLAN_SLOT_LENGTH,
        "Delegation approvedPlan.slot",
    );

    if (typeof value.index !== "string" || !PLAN_INDEX_RE.test(value.index)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Delegation approvedPlan.index must have the form '<n>/<total>'.",
        );
    }

    const [slotNumStr, totalStr] = value.index.split("/");
    const slotNum = Number(slotNumStr);
    const total = Number(totalStr);

    if (
        !Number.isSafeInteger(slotNum) ||
        !Number.isSafeInteger(total) ||
        slotNum < 1 ||
        slotNum > total
    ) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Delegation approvedPlan.index must satisfy 1 <= n <= total.",
        );
    }

    const approvedBy = validateSingleLineToken(
        value.approvedBy,
        MAX_PEER_DELEGATION_LABEL_LENGTH,
        "Delegation approvedPlan.approvedBy",
    );

    if (
        value.via !== undefined &&
        (typeof value.via !== "string" || !VALID_PLAN_VIAS.has(value.via))
    ) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Delegation approvedPlan.via must be 'web' or 'relay'.",
        );
    }

    const summary = validateUtf8String(
        value.summary,
        MAX_PEER_DELEGATION_PLAN_SUMMARY_BYTES,
        "Delegation approvedPlan.summary",
    );
    const title = validateUtf8String(
        value.title,
        MAX_PEER_DELEGATION_PLAN_TITLE_BYTES,
        "Delegation approvedPlan.title",
    );

    if (summary.trim() === "" || title.trim() === "") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Delegation approvedPlan summary and title must not be empty.",
        );
    }

    return Object.freeze({
        planId,
        slot,
        index: value.index,
        approvedBy,
        ...(value.via === undefined ? {} : { via: value.via as PeerDelegationPlanVia }),
        summary,
        title,
    });
}

function validateOmittedInherited(value: unknown): PeerDelegationOmittedInherited {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Delegation omittedInherited must be an object.",
        );
    }

    assertAllowedKeys(value, OMITTED_INHERITED_KEYS, "Delegation omittedInherited");

    const messages = assertSafeNonNegativeInt(
        value.messages,
        "Delegation omittedInherited.messages",
    );
    const chars = assertSafeNonNegativeInt(value.chars, "Delegation omittedInherited.chars");

    if (messages > MAX_PEER_DELEGATION_COUNT || chars > MAX_PEER_DELEGATION_OMITTED_CHARS) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Delegation omittedInherited counts exceed limits.",
        );
    }

    if (messages === 0 && chars === 0) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Delegation omittedInherited must record at least one omitted message or character.",
        );
    }

    return Object.freeze({ messages, chars });
}

/**
 * Strictly validate a structured peer delegation payload (`handoff` for `start`, `followUp` for `message`).
 */
export function validatePeerDelegationPayload(
    value: unknown,
    expectedKind?: PeerDelegationKind,
): PeerDelegationPayload {
    if (!isPlainRecord(value)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Delegation payload must be an object.");
    }

    assertAllowedKeys(value, DELEGATION_KEYS, "Delegation payload");

    if (value.kind !== "handoff" && value.kind !== "followUp") {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "Delegation kind must be 'handoff' or 'followUp'.",
        );
    }

    if (expectedKind !== undefined && value.kind !== expectedKind) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            `Delegation kind must be '${expectedKind}' for this operation.`,
        );
    }

    if (!Array.isArray(value.messages)) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "Delegation messages must be an array.");
    }

    if (value.messages.length > MAX_PEER_DELEGATION_MESSAGES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Delegation messages exceeds the ${MAX_PEER_DELEGATION_MESSAGES}-item limit.`,
        );
    }

    const messages: PeerDelegationMessage[] = [];
    let totalBytes = 0;

    for (let i = 0; i < value.messages.length; i++) {
        const msg = validateDelegationMessage(value.messages[i], i);

        totalBytes += Buffer.byteLength(msg.text, "utf8");

        if (totalBytes > MAX_PEER_MUTATION_MESSAGE_BYTES) {
            throw new PeerProtocolError(
                "SIZE_LIMIT",
                413,
                `Delegation payload text exceeds the ${MAX_PEER_MUTATION_MESSAGE_BYTES}-byte limit.`,
            );
        }

        messages.push(msg);
    }

    const notes =
        value.notes === undefined
            ? undefined
            : validateUtf8String(value.notes, MAX_PEER_MUTATION_MESSAGE_BYTES, "Delegation notes");

    if (notes !== undefined) {
        totalBytes += Buffer.byteLength(notes, "utf8");
    }

    const approvedPlan =
        value.approvedPlan === undefined ? undefined : validateApprovedPlan(value.approvedPlan);

    if (approvedPlan !== undefined) {
        totalBytes +=
            Buffer.byteLength(approvedPlan.summary, "utf8") +
            Buffer.byteLength(approvedPlan.title, "utf8");
    }

    const stageHandoff =
        value.stageHandoff === undefined
            ? undefined
            : validateUtf8String(
                  value.stageHandoff,
                  MAX_PEER_DELEGATION_STAGE_HANDOFF_BYTES,
                  "Delegation stageHandoff",
              );

    if (stageHandoff !== undefined) {
        totalBytes += Buffer.byteLength(stageHandoff, "utf8");
    }

    if (totalBytes > MAX_PEER_MUTATION_MESSAGE_BYTES) {
        throw new PeerProtocolError(
            "SIZE_LIMIT",
            413,
            `Delegation payload text exceeds the ${MAX_PEER_MUTATION_MESSAGE_BYTES}-byte limit.`,
        );
    }

    const omittedGuestCount =
        value.omittedGuestCount === undefined
            ? undefined
            : validateBoundedPositiveInt(
                  value.omittedGuestCount,
                  MAX_PEER_DELEGATION_COUNT,
                  "Delegation omittedGuestCount",
              );
    const omittedInherited =
        value.omittedInherited === undefined
            ? undefined
            : validateOmittedInherited(value.omittedInherited);
    const droppedActiveCount =
        value.droppedActiveCount === undefined
            ? undefined
            : validateBoundedPositiveInt(
                  value.droppedActiveCount,
                  MAX_PEER_DELEGATION_COUNT,
                  "Delegation droppedActiveCount",
              );

    if (value.kind === "handoff") {
        if (
            messages.length === 0 &&
            approvedPlan === undefined &&
            (notes === undefined || notes.trim() === "") &&
            (stageHandoff === undefined || stageHandoff.trim() === "") &&
            omittedGuestCount === undefined &&
            omittedInherited === undefined &&
            droppedActiveCount === undefined
        ) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Handoff delegation must include at least one request, plan, note, stage handoff, or disclosure.",
            );
        }
    }

    if (value.kind === "followUp") {
        if (
            approvedPlan !== undefined ||
            stageHandoff !== undefined ||
            omittedInherited !== undefined
        ) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Follow-up delegation cannot include approvedPlan, stageHandoff, or omittedInherited.",
            );
        }

        if (
            messages.length === 0 &&
            (notes === undefined || notes.trim() === "") &&
            omittedGuestCount === undefined &&
            droppedActiveCount === undefined
        ) {
            throw new PeerProtocolError(
                "INVALID_INPUT",
                400,
                "Follow-up delegation must include at least one update, note, or disclosure.",
            );
        }
    }

    return Object.freeze({
        kind: value.kind,
        messages: Object.freeze(messages),
        ...(notes === undefined ? {} : { notes }),
        ...(approvedPlan === undefined ? {} : { approvedPlan }),
        ...(stageHandoff === undefined ? {} : { stageHandoff }),
        ...(omittedGuestCount === undefined ? {} : { omittedGuestCount }),
        ...(omittedInherited === undefined ? {} : { omittedInherited }),
        ...(droppedActiveCount === undefined ? {} : { droppedActiveCount }),
    });
}

/**
 * Canonical length-unambiguous values appended to `encodeCanonicalFrame` ONLY when a request
 * includes structured delegation (keeping legacy non-delegation intent hashes byte-identical).
 */
export function canonicalPeerDelegationValues(
    delegation: PeerDelegationPayload,
): readonly CanonicalValue[] {
    const out: CanonicalValue[] = ["delegation-v1", delegation.kind, delegation.messages.length];

    for (const msg of delegation.messages) {
        out.push(
            msg.ref,
            msg.from,
            msg.role,
            msg.channel,
            msg.connector ?? null,
            msg.at,
            msg.text,
            msg.attachmentCount,
            msg.cut === true,
            msg.expanded === true,
            msg.redacted === true,
            msg.trimmed === true,
            msg.normalized === true,
            msg.omittedContext === true,
        );
    }

    out.push(delegation.notes ?? null);

    if (delegation.approvedPlan === undefined) {
        out.push(false);
    } else {
        out.push(
            true,
            delegation.approvedPlan.planId,
            delegation.approvedPlan.slot,
            delegation.approvedPlan.index,
            delegation.approvedPlan.approvedBy,
            delegation.approvedPlan.via ?? null,
            delegation.approvedPlan.summary,
            delegation.approvedPlan.title,
        );
    }

    out.push(
        delegation.stageHandoff ?? null,
        delegation.omittedGuestCount ?? null,
        delegation.omittedInherited?.messages ?? null,
        delegation.omittedInherited?.chars ?? null,
        delegation.droppedActiveCount ?? null,
    );

    return out;
}

const FORBIDDEN_PEER_TEXT_GLOBAL = new RegExp(FORBIDDEN_PEER_TEXT.source, "gu");

function cleanWireToken(raw: string, fallback: string, maxLength: number): string {
    const cleaned = raw
        .toWellFormed()
        .replace(FORBIDDEN_PEER_TEXT_GLOBAL, " ")
        .replace(/\s+/g, " ")
        .trim();

    if (cleaned === "") {
        return fallback;
    }

    return [...cleaned].slice(0, maxLength).join("").trim() || fallback;
}

function toWireDelegationMessage(msg: ResolvedMessage): PeerDelegationMessage {
    const connector =
        msg.connector === undefined
            ? undefined
            : cleanWireToken(msg.connector, "relay", MAX_PEER_DELEGATION_CONNECTOR_LENGTH);

    return {
        ref: cleanWireToken(msg.ref, "m0", MAX_PEER_DELEGATION_REF_LENGTH),
        from: cleanWireToken(msg.from, "Person", MAX_PEER_DELEGATION_LABEL_LENGTH),
        role: msg.role,
        channel: msg.channel,
        ...(connector === undefined ? {} : { connector }),
        at: Math.max(0, Math.trunc(msg.at)),
        text: msg.text,
        attachmentCount: Math.max(0, Math.trunc(msg.attachmentCount)),
        ...(msg.cut === true ? { cut: true as const } : {}),
        ...(msg.expanded === true ? { expanded: true as const } : {}),
        ...(msg.redacted === true ? { redacted: true as const } : {}),
        ...(msg.trimmed === true ? { trimmed: true as const } : {}),
        ...(msg.normalized === true ? { normalized: true as const } : {}),
        ...(msg.omittedContext === true ? { omittedContext: true as const } : {}),
    };
}

/** Build a validated structured `handoff` wire payload from A's destination-checked handoff result. */
export function toPeerDelegationHandoffPayload(params: {
    readonly messages: readonly ResolvedMessage[];
    readonly notes?: string;
    readonly approvedPlan?: ApprovedPlanEnvelopeInfo;
    readonly stageHandoff?: string;
    readonly omittedGuestCount?: number;
    readonly omittedInherited?: OmittedInherited;
    readonly droppedActiveCount?: number;
}): PeerDelegationPayload {
    const hasOmittedInherited =
        params.omittedInherited !== undefined &&
        (params.omittedInherited.messages > 0 || params.omittedInherited.chars > 0);

    return validatePeerDelegationPayload(
        {
            kind: "handoff",
            messages: params.messages.map(toWireDelegationMessage),
            ...(params.notes === undefined ? {} : { notes: params.notes }),
            ...(params.approvedPlan === undefined
                ? {}
                : {
                      approvedPlan: {
                          planId: cleanWireToken(
                              params.approvedPlan.planId,
                              "plan",
                              MAX_PEER_DELEGATION_PLAN_ID_LENGTH,
                          ),
                          slot: cleanWireToken(
                              params.approvedPlan.slot,
                              "slot",
                              MAX_PEER_DELEGATION_PLAN_SLOT_LENGTH,
                          ),
                          index: params.approvedPlan.index,
                          approvedBy: cleanWireToken(
                              params.approvedPlan.approvedBy,
                              "Owner",
                              MAX_PEER_DELEGATION_LABEL_LENGTH,
                          ),
                          ...(params.approvedPlan.via === undefined
                              ? {}
                              : { via: params.approvedPlan.via }),
                          summary: params.approvedPlan.summary,
                          title: params.approvedPlan.title,
                      },
                  }),
            ...(params.stageHandoff === undefined ? {} : { stageHandoff: params.stageHandoff }),
            ...(params.omittedGuestCount !== undefined && params.omittedGuestCount > 0
                ? { omittedGuestCount: params.omittedGuestCount }
                : {}),
            ...(hasOmittedInherited ? { omittedInherited: params.omittedInherited } : {}),
            ...(params.droppedActiveCount !== undefined && params.droppedActiveCount > 0
                ? { droppedActiveCount: params.droppedActiveCount }
                : {}),
        },
        "handoff",
    );
}

/** Build a validated structured `followUp` wire payload from A's destination-checked follow-up result. */
export function toPeerDelegationFollowUpPayload(params: {
    readonly updates: readonly ResolvedMessage[];
    readonly notes?: string;
    readonly omittedGuestCount?: number;
    readonly droppedActiveCount?: number;
}): PeerDelegationPayload {
    return validatePeerDelegationPayload(
        {
            kind: "followUp",
            messages: params.updates.map(toWireDelegationMessage),
            ...(params.notes === undefined ? {} : { notes: params.notes }),
            ...(params.omittedGuestCount !== undefined && params.omittedGuestCount > 0
                ? { omittedGuestCount: params.omittedGuestCount }
                : {}),
            ...(params.droppedActiveCount !== undefined && params.droppedActiveCount > 0
                ? { droppedActiveCount: params.droppedActiveCount }
                : {}),
        },
        "followUp",
    );
}
