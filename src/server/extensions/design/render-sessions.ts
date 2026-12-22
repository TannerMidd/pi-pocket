/**
 * Isolated interactive Design render sessions (`docs/design/desktop-parity-contract.md`, Section 2):
 * - `POST   c/:conversation/render/sessions`
 * - `GET    c/:conversation/render/sessions/:sessionId/frame`
 * - `GET    c/:conversation/render/sessions/:sessionId/events`
 * - `POST   c/:conversation/render/sessions/:sessionId/commands`
 * - `POST   c/:conversation/render/sessions/:sessionId/bridge`
 * - `DELETE c/:conversation/render/sessions/:sessionId`
 *
 * Platform router note: `src/server/http/extension-routes.ts` treats every non-GET conversation route as a
 * mutation requiring `steer` access and Take-Turns ownership. Therefore all session routes register with
 * `access: "steer"` (hidden from `viewer` users, who use stateless `GET /render/snapshot` for read-only Present),
 * and enforce per-session ownership server-side.
 *
 * Each session runs in its own incognito Chromium context + per-session random-token loopback bundle server
 * (`openDesignBrowser`), completely separate from the stateless `withRender` pool, with Fetch SSRF guard
 * (`host.fetchPublic`), opaque origin, WebRTC/WebTransport disabled, and zero app cookies/credentials.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { randomBytes } from "node:crypto";
import type { ConversationId } from "@earendil-works/pi-durable";
import { artifactStateSaveBudget, recordArtifactStateSave } from "../../artifact-state.ts";
import { renderedMode } from "../../design/lint.ts";
import {
    type DesignTarget,
    type DesignTextBlock,
    probeHitTest,
    probeSnapshot,
} from "../../design/probe.ts";
import {
    type DesignAuxiliaryPageHandle,
    type DesignBrowserHandle,
    type DesignPage,
    type DesignViewport,
    openDesignBrowser,
    type TweakValues,
    tweakValues,
} from "../../design/render.ts";
import {
    applyTextEditInPage,
    deliverBridgeReply,
    gotoInPage,
    installSessionBridge,
    type OverlayPinSpec,
    type OverlayRef,
    revertTextEditInPage,
    SESSION_BRIDGE_BINDING,
    syncSessionOverlay,
} from "../../design/session-dom.ts";
import { ArtifactsDoc, ArtifactStateDoc } from "../../docs.ts";
import type { ConversationWebRequest, ExtensionWeb, PocketHost } from "../../host.ts";
import {
    artifactRevision,
    computeRenderKey,
    isPlainObject,
    parseColorScheme,
    parseMode,
    parsePoint,
    parseRenderInput,
    parseScale,
    parseViewport,
    pngMetadata,
    type RenderErrors,
    renderFailure,
    type ResolvedArtifactTarget,
    resolveTarget,
    sanitizeLogs,
} from "./render-routes.ts";

export type SessionCapabilities = "present" | "edit";
export type SessionCloseReason = "stopped" | "idle" | "expired" | "crashed" | "disposed";

export interface RenderSessionOptions {
    maxSessions?: number;
    maxPerUserConversation?: number;
    idleTimeoutMs?: number;
    maxLifetimeMs?: number;
    maxCommandQueue?: number;
    minFrameIntervalMs?: number;
    tombstoneTtlMs?: number;
    sseHeartbeatMs?: number;
    maxSseControlQueue?: number;
    maxSubscribers?: number;
    maxReplayEvents?: number;
    followUpCooldownMs?: number;
    followUpGestureWindowMs?: number;
    bridgeDrainMaxRounds?: number;
    bridgeDrainTimeoutMs?: number;
    openBrowser?: typeof openDesignBrowser;
}

type ResolvedSessionOptions = Required<Omit<RenderSessionOptions, "openBrowser">> & {
    openBrowser: typeof openDesignBrowser;
};

export interface SessionFramePayload {
    mime: "image/png";
    encoding: "base64";
    data: string;
    width: number;
    height: number;
    cssWidth: number;
    cssHeight: number;
    scale: number;
    bytes: number;
}

export interface SessionDeckSummary {
    slide: number;
    count: number;
    slideSize: DesignViewport;
}

export interface SessionArtifactSummary {
    id: string;
    version: number;
    kind: "page" | "deck";
    title: string;
    page: string | null;
}

export interface SessionEvent {
    type:
        | "frame"
        | "picked"
        | "text-edited"
        | "inspect"
        | "slide"
        | "highlight"
        | "follow-up"
        | "state"
        | "closed"
        | "error";
    sessionId: string;
    seq: number;
    revision: string;
    renderKey: string;
    at: number;
    [key: string]: unknown;
}

interface SessionTombstone {
    conversationId: ConversationId;
    createdBy: string;
    reason: SessionCloseReason;
    closedAt: number;
}

interface InputModifiers {
    alt?: boolean;
    ctrl?: boolean;
    meta?: boolean;
    shift?: boolean;
}

type InputEventSpec =
    | { kind: "move"; x: number; y: number; modifiers: number }
    | {
          kind: "down" | "up" | "click";
          x: number;
          y: number;
          button: "left" | "middle" | "right";
          clickCount: number;
          modifiers: number;
      }
    | { kind: "wheel"; x: number; y: number; deltaX: number; deltaY: number; modifiers: number }
    | {
          kind: "keyDown" | "keyUp" | "keyPress";
          key: string;
          code?: string;
          windowsVirtualKeyCode?: number;
          text?: string;
          modifiers: number;
      }
    | { kind: "insertText"; text: string };

interface QueuedCommand {
    run: () => Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
}

interface SseSubscriber {
    controlQueue: SessionEvent[];
    pendingFrame: SessionEvent | null;
    lastSentSeq: number;
    closed: boolean;
    wake: (() => void) | null;
    cleanup: () => void;
    finish: (event: SessionEvent) => void;
}

interface ActiveRequestPersistence {
    snapshot: ConversationWebRequest["snapshot"];
    commit: ConversationWebRequest["commit"];
    context: ConversationWebRequest["context"];
    allowStateWrite: boolean;
}

interface PendingStart {
    conversationId: ConversationId;
    userId: string;
    controller: AbortController;
    done: Promise<void>;
}

const SESSION_ID = /^[0-9a-f]{16,64}$/;
const NON_NEG_INT = /^\d+$/;
const REQUEST_ID = /^[\w.:-]{1,64}$/;
const STATE_SCHEMA = /^[A-Za-z0-9._:-]{1,64}$/;
const STATE_BYTES = 16 * 1024;
const MAX_STATE_VALUES = 300;
const MAX_FOLLOW_UP_TEXT = 2000;
const MAX_FOLLOW_UP_SELECTION = 2000;
const MAX_EDIT_TEXT = 2000;
const MAX_HIGHLIGHTS = 100;
const MAX_INPUT_EVENTS = 16;
const MAX_INSERT_TEXT = 1000;
const MAX_WHEEL_DELTA = 5000;
const MAX_TOMBSTONES = 500;
const MAX_BRIDGE_PER_SECOND = 60;
const MAX_BRIDGE_PAYLOAD_CHARS = 32_768;

const DEFAULT_OPTIONS: ResolvedSessionOptions = {
    maxSessions: 2,
    maxPerUserConversation: 1,
    idleTimeoutMs: 120_000,
    maxLifetimeMs: 900_000,
    maxCommandQueue: 16,
    minFrameIntervalMs: 66,
    tombstoneTtlMs: 600_000,
    sseHeartbeatMs: 15_000,
    maxSseControlQueue: 256,
    maxSubscribers: 4,
    maxReplayEvents: 128,
    followUpCooldownMs: 2_000,
    followUpGestureWindowMs: 5_000,
    bridgeDrainMaxRounds: 64,
    bridgeDrainTimeoutMs: 2_000,
    openBrowser: openDesignBrowser,
};

const EDIT_ONLY_COMMANDS = new Set(["inspect", "pick", "edit-text", "tweak-set"]);

const SPECIAL_KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
    Enter: { code: "Enter", keyCode: 13, text: "\r" },
    Tab: { code: "Tab", keyCode: 9 },
    Backspace: { code: "Backspace", keyCode: 8 },
    Delete: { code: "Delete", keyCode: 46 },
    Escape: { code: "Escape", keyCode: 27 },
    ArrowUp: { code: "ArrowUp", keyCode: 38 },
    ArrowDown: { code: "ArrowDown", keyCode: 40 },
    ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
    ArrowRight: { code: "ArrowRight", keyCode: 39 },
    Home: { code: "Home", keyCode: 36 },
    End: { code: "End", keyCode: 35 },
    PageUp: { code: "PageUp", keyCode: 33 },
    PageDown: { code: "PageDown", keyCode: 34 },
    " ": { code: "Space", keyCode: 32, text: " " },
};

function parseOptionalSchema(web: RenderErrors, schema: unknown): string | undefined {
    if (schema === undefined || schema === null || schema === "") {
        return undefined;
    }

    if (typeof schema !== "string" || !STATE_SCHEMA.test(schema)) {
        throw web.error(400, "schema must be up to 64 letters, digits, and . _ : -.");
    }

    return schema;
}

function parseOptionalRequestId(web: RenderErrors, requestId: unknown): string | undefined {
    if (requestId === undefined) {
        return undefined;
    }

    if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) {
        throw web.error(400, "requestId must be 1 to 64 letters, digits, and _ . : -.");
    }

    return requestId;
}

function parseSinceQuery(web: RenderErrors, query: URLSearchParams): number | undefined {
    if (!query.has("since")) {
        return undefined;
    }

    const raw = query.get("since") ?? "";

    if (!NON_NEG_INT.test(raw)) {
        throw web.error(400, "since must be a non-negative integer.");
    }

    const parsed = Number(raw);

    if (!Number.isSafeInteger(parsed)) {
        throw web.error(400, "since must be a non-negative integer.");
    }

    return parsed;
}

function parseCapabilities(web: RenderErrors, value: unknown): SessionCapabilities {
    if (value === undefined) {
        return "edit";
    }

    if (value !== "present" && value !== "edit") {
        throw web.error(400, 'capabilities must be "present" or "edit".');
    }

    return value;
}

function parseModifiers(web: RenderErrors, value: unknown): number {
    if (value === undefined) {
        return 0;
    }

    if (!isPlainObject(value)) {
        throw web.error(400, "modifiers must be an object with boolean alt/ctrl/meta/shift flags.");
    }

    const mod = value as InputModifiers;
    let mask = 0;

    for (const [flag, bit] of [
        ["alt", 1],
        ["ctrl", 2],
        ["meta", 4],
        ["shift", 8],
    ] as const) {
        const current = mod[flag];

        if (current !== undefined && typeof current !== "boolean") {
            throw web.error(400, `modifiers.${flag} must be a boolean.`);
        }

        if (current === true) {
            mask |= bit;
        }
    }

    return mask;
}

function parseInputEvents(
    web: RenderErrors,
    body: Readonly<Record<string, unknown>>,
    viewport: DesignViewport,
): InputEventSpec[] {
    const rawList =
        body.events !== undefined
            ? body.events
            : body.event !== undefined
              ? [body.event]
              : undefined;

    if (!Array.isArray(rawList) || rawList.length === 0 || rawList.length > MAX_INPUT_EVENTS) {
        throw web.error(400, `input requires events (1 to ${MAX_INPUT_EVENTS} items).`);
    }

    return rawList.map((entry, index) => {
        if (!isPlainObject(entry) || typeof entry.kind !== "string") {
            throw web.error(400, `input event ${index + 1} must be an object with a kind.`);
        }

        const kind = entry.kind;

        if (kind === "move" || kind === "down" || kind === "up" || kind === "click") {
            const point = parsePoint(web, { x: entry.x, y: entry.y }, viewport);
            const modifiers = parseModifiers(web, entry.modifiers);

            if (kind === "move") {
                return { kind, x: point.x, y: point.y, modifiers };
            }

            const button = entry.button ?? "left";

            if (button !== "left" && button !== "middle" && button !== "right") {
                throw web.error(
                    400,
                    `input event ${index + 1} button must be left, middle, or right.`,
                );
            }

            const clickCount = entry.clickCount ?? 1;

            if (
                typeof clickCount !== "number" ||
                !Number.isInteger(clickCount) ||
                clickCount < 1 ||
                clickCount > 3
            ) {
                throw web.error(400, `input event ${index + 1} clickCount must be 1, 2, or 3.`);
            }

            return { kind, x: point.x, y: point.y, button, clickCount, modifiers };
        }

        if (kind === "wheel") {
            const point = parsePoint(web, { x: entry.x, y: entry.y }, viewport);
            const modifiers = parseModifiers(web, entry.modifiers);
            const deltaX = entry.deltaX ?? 0;
            const deltaY = entry.deltaY ?? 0;

            if (
                typeof deltaX !== "number" ||
                !Number.isFinite(deltaX) ||
                Math.abs(deltaX) > MAX_WHEEL_DELTA ||
                typeof deltaY !== "number" ||
                !Number.isFinite(deltaY) ||
                Math.abs(deltaY) > MAX_WHEEL_DELTA
            ) {
                throw web.error(
                    400,
                    `input event ${index + 1} wheel deltas must be finite numbers in [-${MAX_WHEEL_DELTA}, ${MAX_WHEEL_DELTA}].`,
                );
            }

            return { kind, x: point.x, y: point.y, deltaX, deltaY, modifiers };
        }

        if (kind === "keyDown" || kind === "keyUp" || kind === "keyPress") {
            const key = entry.key;

            if (typeof key !== "string" || key.length === 0 || key.length > 32) {
                throw web.error(
                    400,
                    `input event ${index + 1} key must be a non-empty string (<= 32 chars).`,
                );
            }

            const code = entry.code;

            if (
                code !== undefined &&
                (typeof code !== "string" || code.length > 32 || !/^[A-Za-z0-9]+$/.test(code))
            ) {
                throw web.error(
                    400,
                    `input event ${index + 1} code must be alphanumeric (<= 32 chars).`,
                );
            }

            const modifiers = parseModifiers(web, entry.modifiers);
            const special = SPECIAL_KEYS[key];
            const printable =
                key.length === 1 && !/[\p{Cc}]/u.test(key) && (modifiers & (2 | 4)) === 0
                    ? key
                    : undefined;
            const text = special?.text ?? printable;

            return {
                kind,
                key,
                ...(code !== undefined
                    ? { code }
                    : special !== undefined
                      ? { code: special.code }
                      : {}),
                ...(special !== undefined ? { windowsVirtualKeyCode: special.keyCode } : {}),
                ...(text !== undefined ? { text } : {}),
                modifiers,
            };
        }

        if (kind === "insertText") {
            const text = entry.text;

            if (
                typeof text !== "string" ||
                text.length === 0 ||
                text.length > MAX_INSERT_TEXT ||
                text.includes("\0")
            ) {
                throw web.error(
                    400,
                    `input event ${index + 1} insertText.text must be 1 to ${MAX_INSERT_TEXT} chars without NUL bytes.`,
                );
            }

            return { kind, text };
        }

        throw web.error(400, `Unsupported input event kind "${kind}".`);
    });
}

function parseTweakDelta(
    web: RenderErrors,
    raw: unknown,
    current: TweakValues,
): { delta: Record<string, string | number | boolean | null>; next: TweakValues } {
    if (!isPlainObject(raw)) {
        throw web.error(400, "tweak-set requires a values object.");
    }

    const entries = Object.entries(raw);

    if (entries.length === 0 || entries.length > 40) {
        throw web.error(400, "tweak-set values must contain 1 to 40 keys.");
    }

    const delta: Record<string, string | number | boolean | null> = {};
    const next: TweakValues = { ...current };

    for (const [name, value] of entries) {
        if (name.length === 0 || name.length > 80) {
            throw web.error(400, "A tweak name is 1 to 80 characters.");
        }

        if (value === null) {
            delta[name] = null;
            delete next[name];
            continue;
        }

        if (
            !(
                typeof value === "boolean" ||
                (typeof value === "number" && Number.isFinite(value))
            ) &&
            !(typeof value === "string" && value.length <= 200)
        ) {
            throw web.error(
                400,
                `Tweak ${name} needs a string (up to 200 characters), number, boolean, or null.`,
            );
        }

        delta[name] = value;
        next[name] = value;
    }

    if (Object.keys(next).length > 40) {
        throw web.error(400, "Tweaks can keep at most 40 active values.");
    }

    // Re-validate merged map with shared `tweakValues`.
    try {
        return { delta, next: tweakValues(next) };
    } catch (error) {
        throw web.error(400, error instanceof Error ? error.message : "Tweaks are not valid.");
    }
}

function parseHighlights(web: RenderErrors, raw: unknown): OverlayPinSpec[] {
    if (!Array.isArray(raw)) {
        throw web.error(400, "highlight.targets must be an array.");
    }

    if (raw.length > MAX_HIGHLIGHTS) {
        throw web.error(400, `highlight accepts at most ${MAX_HIGHLIGHTS} targets.`);
    }

    return raw.map((entry, index) => {
        if (!isPlainObject(entry)) {
            throw web.error(400, `highlight target ${index + 1} must be an object.`);
        }

        const selector = typeof entry.selector === "string" ? entry.selector.trim() : undefined;
        const pid = typeof entry.pid === "string" ? entry.pid.trim() : undefined;

        if ((selector === undefined || selector === "") && (pid === undefined || pid === "")) {
            throw web.error(
                400,
                `highlight target ${index + 1} needs a non-empty selector or pid.`,
            );
        }

        if (selector !== undefined && selector.length > 500) {
            throw web.error(400, `highlight target ${index + 1} selector exceeds 500 chars.`);
        }

        if (pid !== undefined && pid.length > 100) {
            throw web.error(400, `highlight target ${index + 1} pid exceeds 100 chars.`);
        }

        if (entry.reveal !== undefined && typeof entry.reveal !== "boolean") {
            throw web.error(400, `highlight target ${index + 1} reveal must be a boolean.`);
        }

        let label = String(index + 1);

        if (typeof entry.label === "string") {
            label =
                entry.label
                    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
                    .trim()
                    .slice(0, 8) || label;
        } else if (typeof entry.label === "number" && Number.isFinite(entry.label)) {
            label = String(entry.label).slice(0, 8);
        } else if (entry.label !== undefined) {
            throw web.error(400, `highlight target ${index + 1} label must be a string or number.`);
        }

        return {
            ...(selector ? { selector } : {}),
            ...(pid ? { pid } : {}),
            label,
            ...(entry.reveal === true ? { reveal: true } : {}),
        };
    });
}

function validateFollowUp(
    web: RenderErrors,
    textValue: unknown,
    selectionValue: unknown,
): { text: string; selection?: JsonValue } {
    if (typeof textValue !== "string" || textValue.trim() === "") {
        throw web.error(400, "A follow-up needs non-empty text.");
    }

    if (textValue.length > MAX_FOLLOW_UP_TEXT) {
        throw web.error(400, `A follow-up's text is up to ${MAX_FOLLOW_UP_TEXT} characters.`);
    }

    let selection: JsonValue | undefined;

    if (selectionValue !== undefined) {
        let serialized: string | undefined;

        try {
            serialized = JSON.stringify(selectionValue);
        } catch {
            throw web.error(400, "selection must be JSON.");
        }

        if (serialized === undefined || serialized.length > MAX_FOLLOW_UP_SELECTION) {
            throw web.error(
                400,
                `selection must be JSON up to ${MAX_FOLLOW_UP_SELECTION} characters.`,
            );
        }

        selection = JSON.parse(serialized) as JsonValue;
    }

    return {
        text: textValue.replace(/[\p{Bidi_Control}\u2028\u2029]|[^\P{Cc}\n\t]/gu, "").trim(),
        ...(selection === undefined ? {} : { selection }),
    };
}

function serializeArtifactState(web: RenderErrors, rawState: unknown): { value: JsonValue } {
    let serialized: string | undefined;

    try {
        serialized = JSON.stringify(rawState ?? null);
    } catch {
        throw web.error(400, "state must be JSON.");
    }

    if (serialized === undefined) {
        serialized = "null";
    }

    if (Buffer.byteLength(serialized, "utf8") > STATE_BYTES) {
        throw web.error(413, `A page may save up to ${STATE_BYTES / 1024} KB.`);
    }

    return { value: JSON.parse(serialized) as JsonValue };
}

function formatSseEvent(event: SessionEvent): string {
    return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

async function raceTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
    if (ms <= 0) {
        return;
    }

    let timer: NodeJS.Timeout | undefined;

    try {
        await Promise.race([
            promise,
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, ms);
                timer.unref();
            }),
        ]);
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
}

async function drainPageBridge(
    page: DesignPage,
    inFlight: ReadonlySet<Promise<void>>,
    maxRounds: number,
    timeoutMs: number,
    isClosed: () => boolean,
): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let quietChecks = 0;

    for (let round = 0; round < maxRounds; round += 1) {
        if (isClosed()) {
            return;
        }

        if (inFlight.size > 0) {
            quietChecks = 0;
            const remaining = deadline - Date.now();

            if (remaining <= 0) {
                return;
            }

            await raceTimeout(Promise.allSettled([...inFlight]), remaining);
            continue;
        }

        const remaining = deadline - Date.now();

        if (remaining <= 0) {
            return;
        }

        quietChecks += 1;

        if (quietChecks === 1 && typeof page.evaluateIsolated === "function") {
            // Round-trip through the browser macrotask queue so chained Promise/setTimeout(0)
            // bridge replies have a chance to enqueue the next Runtime.bindingCalled event.
            await raceTimeout(
                page
                    .evaluateIsolated("new Promise((resolve) => setTimeout(resolve, 0))")
                    .catch(() => {}),
                remaining,
            );
        } else {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 0);

                timer.unref();
            });
        }

        if (inFlight.size === 0 && quietChecks >= 2) {
            return;
        }
    }
}

interface PreparedGoto {
    aux: DesignAuxiliaryPageHandle;
    replyEvent: string;
    events: Array<Record<string, unknown>>;
    isDeck: boolean;
    deck: SessionDeckSummary | null;
    target: DesignTarget | null;
    stateCommit: {
        value: JsonValue | null;
        schema?: string;
        saveCount: number;
    } | null;
}

export class RenderSession {
    readonly sessionId: string;
    readonly conversationId: ConversationId;
    readonly createdBy: string;
    readonly capabilities: SessionCapabilities;
    readonly createdAt: number;
    readonly expiresAt: number;
    readonly idleTimeoutMs: number;
    readonly maxLifetimeMs: number;
    readonly viewport: DesignViewport;
    readonly scale: number;
    readonly colorScheme: "light" | "dark";

    readonly #web: RenderErrors;
    readonly #options: ResolvedSessionOptions;
    readonly #target: ResolvedArtifactTarget;
    readonly #handle: DesignBrowserHandle;
    readonly #controller: AbortController;
    readonly #onClosed: (
        session: RenderSession,
        reason: SessionCloseReason,
        closePromise: Promise<void>,
    ) => void;

    #pageName: string | null;
    #mode: string | null;
    #tweaks: TweakValues;
    #isDeck = false;
    #deck: SessionDeckSummary | null = null;
    #baseRevision: string;
    #mutationVersion = 0;
    #revision: string;
    #renderKey: string;
    #seq = 0;
    #lastFrameSeq = 0;
    #scroll: { x: number; y: number } = { x: 0, y: 0 };
    #contentSize: { width: number; height: number } = { width: 0, height: 0 };
    #frame!: SessionFramePayload;
    #geometry: DesignTarget[] = [];
    #geometryTruncated = false;
    #textBlocks: DesignTextBlock[] = [];
    #textBlocksTruncated = false;

    // Overlay & interactive modes
    #inspectEnabled = false;
    #editTextEnabled = false;
    #pins: OverlayPinSpec[] = [];
    #hoverRef: OverlayRef | null = null;
    #pickedRef: OverlayRef | null = null;
    #textOverrides = new Map<
        string,
        { selector: string; pid?: string; originalText: string; currentText: string }
    >();

    // Bridge state & rate limits
    #bridgeReplyEvent = "";
    #booting = true;
    #suppressBridgeEvents = false;
    #documentEpoch = 0;
    #trustedGesture: {
        at: number;
        epoch: number;
        executionContextId: number | null;
    } | null = null;
    #activeRequest: ActiveRequestPersistence | null = null;
    #stateSavePending = false;
    #cachedArtifactState: { value: JsonValue; schema?: string; at: number } | null = null;
    #lastFollowUpAt = 0;
    #bridgeWindowStart = 0;
    #bridgeWindowCount = 0;
    #bridgeInFlight = new Set<Promise<void>>();

    // Serialized command queue
    #queue: QueuedCommand[] = [];
    #runningCommand = false;

    // SSE subscribers, replay ring, frame coalescing, lifecycle timers
    #subscribers = new Set<SseSubscriber>();
    #replayControl: SessionEvent[] = [];
    #latestFrameEvent: SessionEvent | null = null;
    #lastFrameBroadcastAt = 0;
    #coalesceTimer: NodeJS.Timeout | null = null;
    #coalescedFrameEvent: SessionEvent | null = null;
    readonly #canDrive: () => Promise<boolean>;
    #accessTimer: NodeJS.Timeout | null = null;
    #idleTimer: NodeJS.Timeout | null = null;
    #lifetimeTimer: NodeJS.Timeout | null = null;
    #closed = false;
    #closeReason: SessionCloseReason | null = null;
    #closePromise: Promise<void> | null = null;

    constructor(params: {
        sessionId: string;
        conversationId: ConversationId;
        createdBy: string;
        capabilities: SessionCapabilities;
        web: RenderErrors;
        options: ResolvedSessionOptions;
        target: ResolvedArtifactTarget;
        handle: DesignBrowserHandle;
        canDrive: PocketHost["canDriveDesign"];
        controller: AbortController;
        onClosed: (
            session: RenderSession,
            reason: SessionCloseReason,
            closePromise: Promise<void>,
        ) => void;
    }) {
        this.sessionId = params.sessionId;
        this.conversationId = params.conversationId;
        this.createdBy = params.createdBy;
        this.capabilities = params.capabilities;
        this.createdAt = Date.now();
        this.idleTimeoutMs = params.options.idleTimeoutMs;
        this.maxLifetimeMs = params.options.maxLifetimeMs;
        this.expiresAt = this.createdAt + this.maxLifetimeMs;
        this.viewport = params.target.viewport;
        this.scale = params.target.scale;
        this.colorScheme = params.target.colorScheme;

        this.#web = params.web;
        this.#options = params.options;
        this.#target = params.target;
        this.#handle = params.handle;
        this.#canDrive = params.canDrive.bind(null, this.conversationId, this.createdBy);
        this.#controller = params.controller;
        this.#onClosed = params.onClosed;

        this.#pageName = params.target.page;
        this.#mode = null;
        this.#tweaks = { ...params.target.tweaks };
        this.#baseRevision = this.#computeBaseRevision();
        this.#revision = this.#baseRevision;
        this.#renderKey = this.#computeCurrentRenderKey();

        this.#handle.page.setBindingHandler((name, payload, executionContextId) => {
            if (name === SESSION_BRIDGE_BINDING) {
                this.#handlePageBridgeMessage(payload, executionContextId);
            }
        });
        this.#handle.page.setNavigationHandler?.(() => {
            this.#advanceDocumentEpoch();
        });
    }

    get seq(): number {
        return this.#seq;
    }

    get revision(): string {
        return this.#revision;
    }

    get renderKey(): string {
        return this.#renderKey;
    }

    get closed(): boolean {
        return this.#closed;
    }

    get closeReason(): SessionCloseReason | null {
        return this.#closeReason;
    }

    get artifactSummary(): SessionArtifactSummary {
        return {
            id: this.#target.id,
            version: this.#target.bundle.version,
            kind:
                this.#isDeck || (this.#target.bundle.meta as { kind?: string }).kind === "deck"
                    ? "deck"
                    : "page",
            title: this.#target.bundle.meta.title,
            page: this.#pageName,
        };
    }

    get #sourceLabel(): string {
        return `the artifact "${this.#target.bundle.meta.title}"`;
    }

    #computeBaseRevision(): string {
        return artifactRevision({
            id: this.#target.id,
            version: this.#target.bundle.version,
            page: this.#pageName,
            content: this.#target.bundle.content,
            assets: this.#target.bundle.assets,
            systemRevision: this.#target.systemRevision,
            acceptedIds: [],
        });
    }

    #computeCurrentRenderKey(): string {
        return computeRenderKey({
            revision: this.#revision,
            kind: "artifact",
            target: {
                id: this.#target.id,
                version: this.#target.bundle.version,
                page: this.#pageName,
                slide: this.#deck?.slide ?? null,
                fullPage: false,
            },
            viewport: this.viewport,
            scale: this.scale,
            mode: this.#mode,
            colorScheme: this.colorScheme,
            tweaks: this.#tweaks,
            check: false,
            acceptedIds: [],
        });
    }

    #advanceRevision(): void {
        this.#mutationVersion += 1;
        this.#revision = `${this.#baseRevision}:r${this.#mutationVersion}`;
        this.#renderKey = this.#computeCurrentRenderKey();
    }

    async #verifyAccess(): Promise<boolean> {
        if (this.#closed) {
            return false;
        }

        if (!(await this.#canDrive().catch(() => false))) {
            // Do not flush pending frames, replay, or terminal events to a former driver.
            for (const sub of this.#subscribers) {
                sub.cleanup();
            }

            void this.close("stopped").catch(() => {});

            return false;
        }

        return !this.#closed;
    }

    #startTimers(): void {
        const checkAccess = async () => {
            if (await this.#verifyAccess()) {
                this.#accessTimer = setTimeout(checkAccess, 1000);
                this.#accessTimer.unref();
            }
        };

        this.#accessTimer = setTimeout(checkAccess, 1000);
        this.#accessTimer.unref();
        this.#lifetimeTimer = setTimeout(() => {
            void this.close("expired").catch(() => {});
        }, this.maxLifetimeMs);
        this.#lifetimeTimer.unref();
        this.touch();
    }

    touch(): void {
        if (this.#closed) {
            return;
        }

        if (this.#idleTimer !== null) {
            clearTimeout(this.#idleTimer);
        }

        this.#idleTimer = setTimeout(() => {
            void this.close("idle").catch(() => {});
        }, this.idleTimeoutMs);
        this.#idleTimer.unref();
    }

    async #withActiveRequest<T>(
        request: ConversationWebRequest,
        allowStateWrite: boolean,
        fn: () => Promise<T>,
    ): Promise<T> {
        this.#activeRequest = {
            snapshot: request.snapshot,
            commit: request.commit,
            context: request.context,
            allowStateWrite,
        };

        try {
            return await fn();
        } finally {
            await this.#drainBridge();
            this.#activeRequest = null;
        }
    }

    #advanceDocumentEpoch(): void {
        this.#documentEpoch += 1;
        this.#trustedGesture = null;
    }

    #armTrustedGesture(): void {
        const currentContextId =
            typeof this.#handle.page.mainExecutionContextId === "number"
                ? this.#handle.page.mainExecutionContextId
                : null;

        this.#trustedGesture = {
            at: Date.now(),
            epoch: this.#documentEpoch,
            executionContextId: currentContextId,
        };
    }

    #isCurrentDocument(messageEpoch: number, messageContextId?: number): boolean {
        if (messageEpoch !== this.#documentEpoch) {
            return false;
        }

        const currentContextId =
            typeof this.#handle.page.mainExecutionContextId === "number"
                ? this.#handle.page.mainExecutionContextId
                : null;

        if (
            messageContextId !== undefined &&
            currentContextId !== null &&
            messageContextId !== currentContextId
        ) {
            return false;
        }

        return true;
    }

    async #drainBridge(): Promise<void> {
        await drainPageBridge(
            this.#handle.page,
            this.#bridgeInFlight,
            this.#options.bridgeDrainMaxRounds,
            this.#options.bridgeDrainTimeoutMs,
            () => this.#closed,
        );
    }

    async #captureFrameAndProbe(refreshProbe = true): Promise<void> {
        if (refreshProbe) {
            const probed = await probeSnapshot(this.#handle.page);

            this.#scroll = probed.scroll;
            this.#contentSize = probed.contentSize;
            this.#geometry = probed.geometry;
            this.#geometryTruncated = probed.geometryTruncated;
            this.#textBlocks = probed.textBlocks;
            this.#textBlocksTruncated = probed.textBlocksTruncated;
        }

        const pngBase64 = await this.#handle.page.viewportScreenshot();
        const info = pngMetadata(this.#web, pngBase64);

        if (!(await this.#verifyAccess())) {
            throw this.#web.error(410, "Render session has closed.");
        }

        this.#frame = {
            mime: "image/png",
            encoding: "base64",
            data: pngBase64,
            width: info.width,
            height: info.height,
            cssWidth: this.viewport.width,
            cssHeight: this.viewport.height,
            scale: this.scale,
            bytes: info.bytes,
        };
    }

    async initialize(request: ConversationWebRequest): Promise<Record<string, unknown>> {
        // Preload this person's saved artifact state so initial page bridge reads have immediate access.
        const stateDoc = await request.snapshot(
            ArtifactStateDoc,
            this.conversationId,
            request.context,
        );
        const existing =
            stateDoc !== undefined && Object.hasOwn(stateDoc.items, this.#target.id)
                ? stateDoc.items[this.#target.id]![this.createdBy]
                : undefined;

        if (existing !== undefined) {
            this.#cachedArtifactState = {
                value: existing.value,
                ...(existing.schema === undefined ? {} : { schema: existing.schema }),
                at: existing.at,
            };
        }

        this.#booting = true;

        try {
            await this.#withActiveRequest(request, true, async () => {
                this.#bridgeReplyEvent = await installSessionBridge(this.#handle.page);
                this.#advanceDocumentEpoch();
                await this.#handle.page.load(this.viewport, {
                    scale: this.scale,
                    page: this.#pageName ?? undefined,
                });
                await this.#handle.page.applyView({
                    colorScheme: this.colorScheme,
                    theme: this.#target.picked?.theme,
                    forceTheme: this.#target.picked?.named,
                    tweaks: this.#tweaks,
                });
                await this.#drainBridge();
                await this.#handle.page.settle();

                if (this.#activeRequest !== null) {
                    this.#activeRequest.allowStateWrite = false;
                }

                this.#isDeck = await this.#handle.page.isDeck();

                if (this.#isDeck) {
                    const slides = await this.#handle.page.slides();
                    const slideSize = await this.#handle.page.slideSize();
                    const slide = this.#target.slide ?? 1;

                    if (slide < 1 || slide > slides.length) {
                        throw this.#web.error(400, `Slide must be between 1 and ${slides.length}.`);
                    }

                    await this.#handle.page.showSlide(slide, this.viewport);
                    await this.#handle.page.settle();
                    this.#deck = { slide, count: slides.length, slideSize };
                } else if (this.#target.slide !== undefined) {
                    throw this.#web.error(400, "Slide is only valid for a deck.");
                }

                this.#mode =
                    this.#target.system === undefined
                        ? null
                        : ((await renderedMode(
                              this.#handle.page,
                              this.#target.system,
                              this.#target.requestedMode,
                              this.#target.picked?.mode,
                          )) ?? null);
                // Drain any chained initial bridge work and settle DOM before frame 0 and probe.
                await this.#drainBridge();
                await this.#handle.page.settle();
                this.#baseRevision = this.#computeBaseRevision();
                this.#revision = this.#baseRevision;
                this.#renderKey = this.#computeCurrentRenderKey();
                await this.#captureFrameAndProbe(true);
            });
        } finally {
            this.#booting = false;
        }

        this.#latestFrameEvent = this.#buildFrameEvent(0);
        this.#lastFrameSeq = 0;
        this.#startTimers();

        return {
            sessionId: this.sessionId,
            seq: this.#seq,
            revision: this.#revision,
            renderKey: this.#renderKey,
            capabilities: this.capabilities,
            ttlMs: this.idleTimeoutMs,
            idleTimeoutMs: this.idleTimeoutMs,
            maxLifetimeMs: this.maxLifetimeMs,
            createdAt: this.createdAt,
            expiresAt: this.expiresAt,
            coordinateSpace: "page" as const,
            artifact: this.artifactSummary,
            viewport: this.viewport,
            scale: this.scale,
            colorScheme: this.colorScheme,
            mode: this.#mode,
            tweaks: { ...this.#tweaks },
            scroll: this.#scroll,
            contentSize: this.#contentSize,
            deck: this.#deck,
            frame: this.#frame,
            geometry: this.#geometry,
            geometryTruncated: this.#geometryTruncated,
            textBlocks: this.#textBlocks,
            textBlocksTruncated: this.#textBlocksTruncated,
            errors: sanitizeLogs(this.#handle.page.errors),
            failedRequests: sanitizeLogs(this.#handle.page.failedRequests),
        };
    }

    #buildFrameEvent(seq: number): SessionEvent {
        return {
            type: "frame",
            sessionId: this.sessionId,
            seq,
            revision: this.#revision,
            renderKey: this.#renderKey,
            at: Date.now(),
            frame: this.#frame,
            scroll: this.#scroll,
            contentSize: this.#contentSize,
            deck: this.#deck,
            tweaks: { ...this.#tweaks },
        };
    }

    #emitControl(
        type: Exclude<SessionEvent["type"], "frame">,
        fields: Record<string, unknown>,
    ): SessionEvent {
        const seq = ++this.#seq;
        const event: SessionEvent = {
            type,
            sessionId: this.sessionId,
            seq,
            revision: this.#revision,
            renderKey: this.#renderKey,
            at: Date.now(),
            ...fields,
        };

        this.#replayControl.push(event);

        if (this.#replayControl.length > this.#options.maxReplayEvents) {
            this.#replayControl.shift();
        }

        for (const sub of this.#subscribers) {
            if (sub.closed) {
                continue;
            }

            if (type === "closed") {
                sub.finish(event);
                continue;
            }

            if (sub.controlQueue.length >= this.#options.maxSseControlQueue) {
                sub.cleanup();
                continue;
            }

            sub.controlQueue.push(event);
            sub.wake?.();
        }

        return event;
    }

    #publishFrameEvent(): SessionEvent {
        const seq = ++this.#seq;
        const event = this.#buildFrameEvent(seq);

        this.#latestFrameEvent = event;
        this.#lastFrameSeq = seq;

        const now = Date.now();
        const elapsed = now - this.#lastFrameBroadcastAt;

        if (this.#options.minFrameIntervalMs <= 0 || elapsed >= this.#options.minFrameIntervalMs) {
            this.#broadcastFrameNow(event);
        } else {
            this.#coalescedFrameEvent = event;

            if (this.#coalesceTimer === null) {
                const waitMs = Math.max(1, this.#options.minFrameIntervalMs - elapsed);

                this.#coalesceTimer = setTimeout(() => {
                    this.#coalesceTimer = null;
                    const pending = this.#coalescedFrameEvent;

                    this.#coalescedFrameEvent = null;

                    if (pending !== null && !this.#closed) {
                        this.#broadcastFrameNow(pending);
                    }
                }, waitMs);
                this.#coalesceTimer.unref();
            }
        }

        return event;
    }

    #broadcastFrameNow(event: SessionEvent): void {
        this.#lastFrameBroadcastAt = Date.now();

        for (const sub of this.#subscribers) {
            if (sub.closed) {
                continue;
            }

            // Never emit a frame whose seq is not strictly greater than what this subscriber already received.
            if (event.seq <= sub.lastSentSeq) {
                continue;
            }

            if (sub.pendingFrame !== null && event.seq <= sub.pendingFrame.seq) {
                continue;
            }

            // Slot depth 1: supersede any unsent older frame for slow readers instead of buffering PNGs.
            sub.pendingFrame = event;
            sub.wake?.();
        }
    }

    pollFrame(since?: number): Response | Record<string, unknown> {
        this.touch();

        if (since !== undefined && since >= this.#seq) {
            return new Response(null, { status: 204 });
        }

        return {
            sessionId: this.sessionId,
            seq: this.#seq,
            revision: this.#revision,
            renderKey: this.#renderKey,
            capabilities: this.capabilities,
            coordinateSpace: "page" as const,
            artifact: this.artifactSummary,
            viewport: this.viewport,
            scale: this.scale,
            colorScheme: this.colorScheme,
            mode: this.#mode,
            tweaks: { ...this.#tweaks },
            scroll: this.#scroll,
            contentSize: this.#contentSize,
            deck: this.#deck,
            frame: this.#frame,
            geometry: this.#geometry,
            geometryTruncated: this.#geometryTruncated,
            textBlocks: this.#textBlocks,
            textBlocksTruncated: this.#textBlocksTruncated,
            state: {
                inspectEnabled: this.#inspectEnabled,
                editTextEnabled: this.#editTextEnabled,
                highlightCount: this.#pins.length,
                textOverrideCount: this.#textOverrides.size,
                artifactStateAt: this.#cachedArtifactState?.at ?? null,
            },
            errors: sanitizeLogs(this.#handle.page.errors),
            failedRequests: sanitizeLogs(this.#handle.page.failedRequests),
        };
    }

    createEventStream(signal: AbortSignal, since?: number): Response {
        if (this.#subscribers.size >= this.#options.maxSubscribers) {
            throw this.#web.error(429, "Too many render event streams.");
        }

        const encoder = new TextEncoder();
        let waiting = false;
        let checking = false;
        let heartbeat: NodeJS.Timeout | null = null;
        let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

        const subscriber: SseSubscriber = {
            controlQueue: [],
            pendingFrame: null,
            lastSentSeq: since ?? this.#seq,
            closed: false,
            wake: null,
            finish: (event) => {
                if (event.seq > subscriber.lastSentSeq) {
                    streamController?.enqueue(encoder.encode(formatSseEvent(event)));
                }

                subscriber.cleanup();
            },
            cleanup: () => {
                if (subscriber.closed) {
                    return;
                }

                subscriber.closed = true;
                this.#subscribers.delete(subscriber);
                subscriber.pendingFrame = null;
                subscriber.controlQueue.length = 0;

                if (heartbeat !== null) {
                    clearInterval(heartbeat);
                    heartbeat = null;
                }

                signal.removeEventListener("abort", subscriber.cleanup);

                try {
                    streamController?.close();
                } catch {
                    // Already closed/errored.
                }
            },
        };

        if (since !== undefined) {
            for (const event of this.#replayControl) {
                if (event.seq > since) {
                    subscriber.controlQueue.push(event);
                }
            }

            if (this.#latestFrameEvent !== null && this.#lastFrameSeq > since) {
                subscriber.pendingFrame = this.#latestFrameEvent;
            }
        }

        const drain = async () => {
            if (
                !waiting ||
                checking ||
                subscriber.closed ||
                streamController === null ||
                (!subscriber.pendingFrame && !subscriber.controlQueue.length)
            ) {
                return;
            }

            checking = true;
            const allowed = await this.#verifyAccess();

            checking = false;

            if (!allowed || subscriber.closed) {
                return;
            }

            if (
                subscriber.pendingFrame !== null &&
                subscriber.pendingFrame.seq <= subscriber.lastSentSeq
            ) {
                subscriber.pendingFrame = null;
            }

            while (
                subscriber.controlQueue.length > 0 &&
                subscriber.controlQueue[0]!.seq <= subscriber.lastSentSeq
            ) {
                subscriber.controlQueue.shift();
            }

            const headControl = subscriber.controlQueue[0] ?? null;
            const frame = subscriber.pendingFrame;
            let next: SessionEvent | null = null;

            if (headControl !== null && frame !== null) {
                if (frame.seq < headControl.seq) {
                    next = frame;
                    subscriber.pendingFrame = null;
                } else {
                    next = subscriber.controlQueue.shift()!;
                }
            } else if (headControl !== null) {
                next = subscriber.controlQueue.shift()!;
            } else if (frame !== null) {
                next = frame;
                subscriber.pendingFrame = null;
            }

            if (next === null) {
                return;
            }

            waiting = false;
            subscriber.lastSentSeq = next.seq;

            try {
                streamController.enqueue(encoder.encode(formatSseEvent(next)));
            } catch {
                subscriber.cleanup();

                return;
            }
        };

        subscriber.wake = drain;

        const stream = new ReadableStream<Uint8Array>(
            {
                start: (controller) => {
                    streamController = controller;
                    this.#subscribers.add(subscriber);
                    signal.addEventListener("abort", subscriber.cleanup, { once: true });

                    if (signal.aborted) {
                        subscriber.cleanup();

                        return;
                    }

                    controller.enqueue(encoder.encode(`: connected seq=${this.#seq}\n\n`));
                    heartbeat = setInterval(() => {
                        if (subscriber.closed || streamController === null) {
                            return;
                        }

                        if (waiting && !checking) {
                            waiting = false;

                            try {
                                streamController.enqueue(encoder.encode(": ping\n\n"));
                            } catch {
                                subscriber.cleanup();
                            }
                        }
                    }, this.#options.sseHeartbeatMs);
                    heartbeat.unref();
                },
                pull: () => {
                    waiting = true;

                    return drain();
                },
                cancel: () => {
                    subscriber.cleanup();
                },
            },
            new CountQueuingStrategy({ highWaterMark: 0 }),
        );

        return new Response(stream, {
            status: 200,
            headers: {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-store",
            },
        });
    }

    async enqueueCommand(
        request: ConversationWebRequest,
        rawBody: Readonly<Record<string, unknown>>,
    ): Promise<unknown> {
        if (this.#closed) {
            throw this.#web.error(410, "Render session has closed.");
        }

        const envelope =
            rawBody.type === undefined && isPlainObject(rawBody.command)
                ? {
                      ...rawBody.command,
                      ...(rawBody.expectedRevision !== undefined &&
                      rawBody.command.expectedRevision === undefined
                          ? { expectedRevision: rawBody.expectedRevision }
                          : {}),
                  }
                : rawBody;
        const type = envelope.type;

        if (typeof type !== "string" || type.trim() === "") {
            throw this.#web.error(400, "Command requires a type.");
        }

        const expectedRevision = envelope.expectedRevision;

        if (
            expectedRevision !== undefined &&
            (typeof expectedRevision !== "string" ||
                expectedRevision.trim() === "" ||
                expectedRevision.length > 128)
        ) {
            throw this.#web.error(400, "expectedRevision must be a non-empty string.");
        }

        if (this.capabilities === "present" && EDIT_ONLY_COMMANDS.has(type)) {
            throw this.#web.error(
                403,
                `Command "${type}" is not permitted in a present-only session.`,
            );
        }

        this.touch();

        if (this.#queue.length >= this.#options.maxCommandQueue) {
            throw this.#web.error(429, "Session command queue is full.");
        }

        return new Promise((resolve, reject) => {
            const item: QueuedCommand = {
                run: () => this.#executeCommand(request, type, envelope, expectedRevision),
                resolve,
                reject,
                signal: request.signal,
            };

            if (request.signal.aborted) {
                reject(request.signal.reason ?? this.#web.error(409, "Request aborted."));

                return;
            }

            item.onAbort = () => {
                const index = this.#queue.indexOf(item);

                if (index !== -1) {
                    this.#queue.splice(index, 1);
                    reject(request.signal.reason ?? this.#web.error(409, "Request aborted."));
                }
            };

            request.signal.addEventListener("abort", item.onAbort, { once: true });
            this.#queue.push(item);
            void this.#pumpQueue();
        });
    }

    async #pumpQueue(): Promise<void> {
        if (this.#runningCommand) {
            return;
        }

        this.#runningCommand = true;

        try {
            while (this.#queue.length > 0) {
                const item = this.#queue.shift()!;

                if (item.onAbort !== undefined) {
                    item.signal?.removeEventListener("abort", item.onAbort);
                }

                if (this.#closed) {
                    item.reject(this.#web.error(410, "Render session has closed."));
                    continue;
                }

                if (item.signal?.aborted) {
                    item.reject(item.signal.reason ?? this.#web.error(409, "Request aborted."));
                    continue;
                }

                try {
                    const result = await item.run();

                    item.resolve(result);
                } catch (error) {
                    if (this.#closed) {
                        item.reject(this.#web.error(410, "Render session has closed."));
                    } else {
                        item.reject(error);
                    }
                }
            }
        } finally {
            this.#runningCommand = false;
        }
    }

    #overlayState() {
        return {
            pins: this.#pins,
            hover: this.#inspectEnabled ? this.#hoverRef : null,
            picked: this.#pickedRef,
            editHints: this.#editTextEnabled,
        };
    }

    async #executeCommand(
        request: ConversationWebRequest,
        type: string,
        body: Readonly<Record<string, unknown>>,
        expectedRevision?: string,
    ): Promise<Record<string, unknown>> {
        if (this.#closed) {
            throw this.#web.error(410, "Render session has closed.");
        }

        if (!(await this.#verifyAccess())) {
            throw this.#web.error(410, "Render session has closed.");
        }

        request.signal.throwIfAborted();

        if (expectedRevision !== undefined && expectedRevision !== this.#revision) {
            throw this.#web.error(
                409,
                `Stale revision: expected ${expectedRevision}, current is ${this.#revision}.`,
            );
        }

        this.touch();

        if (type === "stop") {
            const seq = this.#seq + 1;
            const revision = this.#revision;
            const renderKey = this.#renderKey;

            await this.close("stopped");

            return {
                ok: true,
                seq,
                revision,
                renderKey,
                result: { stopped: true },
            };
        }

        switch (type) {
            case "slide":
                return this.#cmdSlide(body);
            case "goto":
                return this.#cmdGoto(request, body);
            case "highlight":
                return this.#cmdHighlight(body);
            case "inspect":
                return this.#cmdInspect(body);
            case "pick":
                return this.#cmdPick(body);
            case "edit-text":
                return this.#cmdEditText(body);
            case "tweak-set":
                return this.#cmdTweakSet(body);
            case "input":
                return this.#withActiveRequest(request, true, () => this.#cmdInput(body));
            default:
                throw this.#web.error(400, `Unknown command type "${type}".`);
        }
    }

    async #cmdSlide(body: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
        if (!this.#isDeck || this.#deck === null) {
            throw this.#web.error(400, "slide is only valid for a deck.");
        }

        const hasIndex = body.index !== undefined;
        const hasDelta = body.delta !== undefined;

        if (hasIndex === hasDelta) {
            throw this.#web.error(400, "slide requires either index or delta (-1 or 1).");
        }

        let targetSlide: number;

        if (hasIndex) {
            if (typeof body.index !== "number" || !Number.isInteger(body.index)) {
                throw this.#web.error(400, "slide.index must be an integer.");
            }

            targetSlide = body.index;
        } else {
            if (body.delta !== -1 && body.delta !== 1) {
                throw this.#web.error(400, "slide.delta must be -1 or 1.");
            }

            targetSlide = this.#deck.slide + body.delta;
        }

        if (targetSlide < 1 || targetSlide > this.#deck.count) {
            throw this.#web.error(400, `Slide must be between 1 and ${this.#deck.count}.`);
        }

        await this.#handle.page.showSlide(targetSlide, this.viewport);
        await this.#handle.page.settle();
        this.#deck = { ...this.#deck, slide: targetSlide };
        await syncSessionOverlay(this.#handle.page, this.#overlayState());
        this.#advanceRevision();
        await this.#captureFrameAndProbe(true);
        this.#emitControl("slide", { deck: this.#deck });
        const frameEvent = this.#publishFrameEvent();

        return {
            ok: true,
            seq: frameEvent.seq,
            revision: this.#revision,
            renderKey: this.#renderKey,
            result: { deck: this.#deck },
            frame: this.#frame,
            scroll: this.#scroll,
            contentSize: this.#contentSize,
            deck: this.#deck,
            tweaks: { ...this.#tweaks },
        };
    }

    async #restorePageAfterFailedGoto(saved: {
        pageName: string | null;
        isDeck: boolean;
        deck: SessionDeckSummary | null;
        scroll: { x: number; y: number };
        textOverrides: Array<{
            selector: string;
            pid?: string;
            originalText: string;
            currentText: string;
        }>;
    }): Promise<void> {
        if (this.#closed) {
            return;
        }

        const prevSuppress = this.#suppressBridgeEvents;

        this.#suppressBridgeEvents = true;

        try {
            this.#advanceDocumentEpoch();
            await this.#handle.page.load(this.viewport, {
                scale: this.scale,
                page: saved.pageName ?? undefined,
            });
            await this.#handle.page.applyView({
                colorScheme: this.colorScheme,
                theme: this.#target.picked?.theme,
                forceTheme: this.#target.picked?.named,
                tweaks: this.#tweaks,
            });
            await this.#drainBridge();
            await this.#handle.page.settle();

            if (saved.isDeck && saved.deck !== null) {
                await this.#handle.page.showSlide(saved.deck.slide, this.viewport);
                await this.#handle.page.settle();
            }

            for (const entry of saved.textOverrides) {
                await applyTextEditInPage(this.#handle.page, {
                    selector: entry.selector,
                    ...(entry.pid === undefined ? {} : { pid: entry.pid }),
                    text: entry.currentText,
                    alreadyEdited: true,
                });
            }

            if (saved.scroll.x !== 0 || saved.scroll.y !== 0) {
                await gotoInPage(this.#handle.page, { scroll: saved.scroll });
            }

            await syncSessionOverlay(this.#handle.page, this.#overlayState());
            await this.#handle.page.settle();
        } finally {
            this.#suppressBridgeEvents = prevSuppress;
        }
    }

    async #preflightGotoDestination(
        request: ConversationWebRequest,
        nextPage: string | null,
        selector: string | undefined,
        pid: string | undefined,
        scroll: { x: number; y: number } | undefined,
    ): Promise<PreparedGoto> {
        const openAuxiliaryPage = this.#handle.openAuxiliaryPage!;
        const aux = await openAuxiliaryPage(this.#controller.signal);
        const auxBridgeInFlight = new Set<Promise<void>>();
        let auxClosed = false;
        let handedOff = false;

        try {
            const auxReplyEvent = await installSessionBridge(aux.page);
            const persistence: Pick<ActiveRequestPersistence, "snapshot" | "commit" | "context"> = {
                snapshot: request.snapshot,
                commit: request.commit,
                context: request.context,
            };
            let staged: { value: JsonValue | null; schema?: string; at: number | null } | undefined;
            let stagedSaveCount = 0;
            let frozen = false;
            let stagingSaveInFlight = false;
            const stagedEvents: Array<Record<string, unknown>> = [];

            // The scratch target uses the real read/write bridge semantics, but durable state writes are
            // staged and committed only after the destination target passes validation and this exact
            // document is kept as the live page. Failed goto leaves the old page and stored state intact.
            aux.page.setBindingHandler((name, rawPayload) => {
                if (
                    name !== SESSION_BRIDGE_BINDING ||
                    auxClosed ||
                    this.#closed ||
                    !this.#acceptBridgeMessage(rawPayload)
                ) {
                    return;
                }

                let parsed: unknown;

                try {
                    parsed = JSON.parse(rawPayload);
                } catch {
                    return;
                }

                if (!isPlainObject(parsed) || typeof parsed.type !== "string") {
                    return;
                }

                const task = (async () => {
                    if (auxClosed || this.#closed) {
                        return;
                    }

                    if (parsed.type === "pocket-follow-up") {
                        await deliverBridgeReply(
                            aux.page,
                            {
                                type: "pocket-follow-up",
                                ok: false,
                                error: "Only after the person taps the page",
                            },
                            auxReplyEvent,
                        );

                        return;
                    }

                    if (parsed.type !== "pocket-state-get" && parsed.type !== "pocket-state-set") {
                        return;
                    }

                    const requestId = parsed.requestId;

                    if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) {
                        return;
                    }

                    const reply = (fields: Record<string, unknown>) => {
                        if (auxClosed || this.#closed) {
                            return Promise.resolve();
                        }

                        return deliverBridgeReply(
                            aux.page,
                            {
                                type: "pocket-state",
                                requestId,
                                ...fields,
                            },
                            auxReplyEvent,
                        );
                    };

                    let schema: string | undefined;

                    try {
                        schema = parseOptionalSchema(this.#web, parsed.schema);
                    } catch (error) {
                        await reply({
                            ok: false,
                            error: error instanceof Error ? error.message : "Invalid schema",
                        });

                        return;
                    }

                    if (frozen) {
                        await reply({ ok: false, error: "A state save is in progress." });

                        return;
                    }

                    if (parsed.type === "pocket-state-set") {
                        if (this.capabilities === "present") {
                            await reply({ ok: false, error: "View only" });

                            return;
                        }

                        if (stagingSaveInFlight) {
                            await reply({ ok: false, error: "A state save is in progress." });

                            return;
                        }

                        stagingSaveInFlight = true;

                        try {
                            const { value } = serializeArtifactState(this.#web, parsed.state);
                            const now = Date.now();

                            if (
                                artifactStateSaveBudget(
                                    this.conversationId,
                                    this.createdBy,
                                    this.#target.id,
                                    now,
                                ) <= stagedSaveCount
                            ) {
                                throw this.#web.error(
                                    429,
                                    "The page saves too often: wait a moment.",
                                );
                            }

                            stagedSaveCount += 1;
                            staged =
                                value === null
                                    ? { value: null, schema, at: null }
                                    : { value, schema, at: now };

                            if (!this.#booting && !this.#suppressBridgeEvents) {
                                stagedEvents.push({
                                    op: "set",
                                    schema: schema ?? null,
                                    savedAt: value === null ? null : now,
                                    cleared: value === null,
                                });
                            }

                            await reply({ ok: true, at: value === null ? null : now });
                        } catch (error) {
                            await reply({
                                ok: false,
                                error:
                                    error instanceof Error ? error.message : "Failed to save state",
                            });
                        } finally {
                            stagingSaveInFlight = false;
                        }

                        return;
                    }

                    try {
                        let saved: { state: JsonValue | null; at: number | null };

                        if (staged !== undefined) {
                            saved =
                                staged.value === null || staged.schema !== schema
                                    ? { state: null, at: null }
                                    : { state: staged.value, at: staged.at };
                        } else {
                            saved = await this.#readArtifactState(persistence, schema, false);
                        }

                        if (!this.#booting && !this.#suppressBridgeEvents) {
                            stagedEvents.push({
                                op: "get",
                                schema: schema ?? null,
                                savedAt: saved.at,
                            });
                        }

                        await reply({ ok: true, state: saved.state, at: saved.at });
                    } catch (error) {
                        await reply({
                            ok: false,
                            error: error instanceof Error ? error.message : "Failed to read state",
                        });
                    }
                })().catch(() => {});

                auxBridgeInFlight.add(task);
                void task.then(
                    () => auxBridgeInFlight.delete(task),
                    () => auxBridgeInFlight.delete(task),
                );
            });

            await aux.page.load(this.viewport, {
                scale: this.scale,
                page: nextPage ?? undefined,
            });
            await aux.page.applyView({
                colorScheme: this.colorScheme,
                theme: this.#target.picked?.theme,
                forceTheme: this.#target.picked?.named,
                tweaks: this.#tweaks,
            });
            await drainPageBridge(
                aux.page,
                auxBridgeInFlight,
                this.#options.bridgeDrainMaxRounds,
                this.#options.bridgeDrainTimeoutMs,
                () => auxClosed || this.#closed,
            );
            await aux.page.settle();

            const isDeck = await aux.page.isDeck();
            let deck: SessionDeckSummary | null = null;

            if (isDeck) {
                const slides = await aux.page.slides();
                const slideSize = await aux.page.slideSize();

                await aux.page.showSlide(1, this.viewport);
                await aux.page.settle();
                await drainPageBridge(
                    aux.page,
                    auxBridgeInFlight,
                    this.#options.bridgeDrainMaxRounds,
                    this.#options.bridgeDrainTimeoutMs,
                    () => auxClosed || this.#closed,
                );
                await aux.page.settle();
                deck = { slide: 1, count: slides.length, slideSize };
            }

            let target: DesignTarget | null = null;

            if (selector !== undefined || pid !== undefined || scroll !== undefined) {
                const checked = await gotoInPage(aux.page, {
                    ...(selector === undefined ? {} : { selector }),
                    ...(pid === undefined ? {} : { pid }),
                    ...(scroll === undefined ? {} : { scroll }),
                });

                if (!checked.found) {
                    throw this.#web.error(404, "No element matches goto target.");
                }

                target = checked.target;
            }

            frozen = true;
            handedOff = true;

            return {
                aux,
                replyEvent: auxReplyEvent,
                events: stagedEvents,
                isDeck,
                deck,
                target,
                stateCommit:
                    staged !== undefined && stagedSaveCount > 0
                        ? { value: staged.value, schema: staged.schema, saveCount: stagedSaveCount }
                        : null,
            };
        } finally {
            if (!handedOff) {
                auxClosed = true;
                aux.page.setBindingHandler(undefined);
                await aux.close();
            }
        }
    }

    async #cmdGoto(
        request: ConversationWebRequest,
        body: Readonly<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> {
        const hasSelector = body.selector !== undefined;
        const hasPid = body.pid !== undefined;
        const hasScroll = body.scroll !== undefined;
        const hasPage = body.page !== undefined;

        if (hasPage) {
            // Invalidate any armed gesture on every goto carrying page, before any validation.
            this.#advanceDocumentEpoch();
        }

        if (!hasSelector && !hasPid && !hasScroll && !hasPage) {
            throw this.#web.error(
                400,
                "goto requires at least one of selector, pid, scroll, or page.",
            );
        }

        let selector: string | undefined;
        let pid: string | undefined;
        let scroll: { x: number; y: number } | undefined;
        let nextPage: string | null | undefined;

        if (hasSelector) {
            if (
                typeof body.selector !== "string" ||
                body.selector.trim() === "" ||
                body.selector.length > 500
            ) {
                throw this.#web.error(400, "goto.selector must be 1 to 500 characters.");
            }

            selector = body.selector.trim();
        }

        if (hasPid) {
            if (typeof body.pid !== "string" || body.pid.trim() === "" || body.pid.length > 100) {
                throw this.#web.error(400, "goto.pid must be 1 to 100 characters.");
            }

            pid = body.pid.trim();
        }

        if (hasScroll) {
            if (
                !isPlainObject(body.scroll) ||
                typeof body.scroll.x !== "number" ||
                !Number.isFinite(body.scroll.x) ||
                body.scroll.x < 0 ||
                body.scroll.x > 1e6 ||
                typeof body.scroll.y !== "number" ||
                !Number.isFinite(body.scroll.y) ||
                body.scroll.y < 0 ||
                body.scroll.y > 1e6
            ) {
                throw this.#web.error(
                    400,
                    "goto.scroll must be { x, y } with finite non-negative numbers.",
                );
            }

            scroll = { x: body.scroll.x, y: body.scroll.y };
        }

        if (hasPage) {
            if (body.page === null || body.page === "") {
                nextPage = null;
            } else if (typeof body.page === "string" && body.page.length <= 200) {
                const asset = this.#target.bundle.assets.find((item) => item.name === body.page);

                if (asset === undefined || !/^text\/html\b/.test(asset.type)) {
                    throw this.#web.error(404, `The bundle has no HTML page "${body.page}".`);
                }

                nextPage = body.page;
            } else {
                throw this.#web.error(400, "goto.page must be an HTML asset name or null.");
            }
        }

        // Validate cross-page selector/pid destinations in a scratch target, then promote that exact
        // loaded target instead of loading a second document whose DOM could differ.
        const canPreflight =
            nextPage !== undefined &&
            (selector !== undefined || pid !== undefined) &&
            this.#handle.openAuxiliaryPage !== undefined &&
            this.#handle.adoptAuxiliaryPage !== undefined;
        let prepared: PreparedGoto | null = null;
        let stateWriteGuard = false;

        if (canPreflight) {
            // Freeze all state writes (live page, preview target, and explicit bridge route) for
            // the whole preflight/adoption/commit window.
            this.#stateSavePending = true;
            stateWriteGuard = true;

            try {
                prepared = await this.#preflightGotoDestination(
                    request,
                    nextPage!,
                    selector,
                    pid,
                    scroll,
                );
            } catch (error) {
                this.#stateSavePending = false;

                throw error;
            }
        }

        try {
            if (prepared !== null && (this.#closed || this.#controller.signal.aborted)) {
                await prepared.aux.close().catch(() => {});

                throw this.#web.error(410, "Render session has closed.");
            }

            const tentativeNavigation =
                nextPage !== undefined &&
                (selector !== undefined || pid !== undefined) &&
                !canPreflight;

            return await this.#withActiveRequest(request, !tentativeNavigation, async () => {
                const savedPrior =
                    nextPage !== undefined && prepared === null
                        ? {
                              pageName: this.#pageName,
                              isDeck: this.#isDeck,
                              deck: this.#deck === null ? null : { ...this.#deck },
                              scroll: { ...this.#scroll },
                              textOverrides: [...this.#textOverrides.values()].map((entry) => ({
                                  ...entry,
                              })),
                          }
                        : null;
                let loadedDestination = false;
                let preparedAdopted = false;
                let nextIsDeck = this.#isDeck;
                let nextDeck = this.#deck;
                let target: DesignTarget | null = null;
                const prevSuppress = this.#suppressBridgeEvents;

                if (tentativeNavigation) {
                    this.#suppressBridgeEvents = true;
                }

                try {
                    if (prepared !== null) {
                        if (this.#closed || this.#controller.signal.aborted) {
                            throw this.#web.error(410, "Render session has closed.");
                        }

                        const previousPage = this.#handle.page;
                        const adopt = this.#handle.adoptAuxiliaryPage!;

                        // Confirm target promotion first: a previous-target close failure leaves no durable
                        // state write, no SSE event, and no live-page swap.
                        await adopt.call(this.#handle, prepared.aux);

                        if (this.#closed || this.#controller.signal.aborted) {
                            throw this.#web.error(410, "Render session has closed.");
                        }

                        const activePage = this.#handle.page;

                        if (activePage !== prepared.aux.page) {
                            throw new Error("The auxiliary design page was not adopted.");
                        }

                        preparedAdopted = true;

                        if (previousPage !== activePage) {
                            previousPage.setBindingHandler(undefined);
                            previousPage.setNavigationHandler?.(undefined);
                        }

                        this.#bridgeReplyEvent = prepared.replyEvent;
                        activePage.setBindingHandler((name, payload, executionContextId) => {
                            if (name === SESSION_BRIDGE_BINDING) {
                                this.#handlePageBridgeMessage(payload, executionContextId);
                            }
                        });
                        activePage.setNavigationHandler?.(() => {
                            this.#advanceDocumentEpoch();
                        });
                        this.#advanceDocumentEpoch();

                        if (prepared.stateCommit !== null) {
                            if (this.#closed || this.#controller.signal.aborted) {
                                throw this.#web.error(410, "Render session has closed.");
                            }

                            try {
                                await this.#writeArtifactState(
                                    {
                                        snapshot: request.snapshot,
                                        commit: request.commit,
                                        context: request.context,
                                    },
                                    prepared.stateCommit.value,
                                    prepared.stateCommit.schema,
                                    prepared.stateCommit.saveCount,
                                );
                            } catch (error) {
                                // The promoted DOM already showed provisional save success; fail closed so
                                // no live page claims unpersisted state.
                                await this.close("crashed").catch(() => {});

                                throw error;
                            }

                            if (this.#closed || this.#controller.signal.aborted) {
                                throw this.#web.error(410, "Render session has closed.");
                            }
                        }

                        nextIsDeck = prepared.isDeck;
                        nextDeck = prepared.deck;
                        target = prepared.target;

                        for (const event of prepared.events) {
                            this.#emitControl("state", event);
                        }
                    } else {
                        if (nextPage !== undefined) {
                            loadedDestination = true;
                            this.#advanceDocumentEpoch();
                            await this.#handle.page.load(this.viewport, {
                                scale: this.scale,
                                page: nextPage ?? undefined,
                            });
                            await this.#handle.page.applyView({
                                colorScheme: this.colorScheme,
                                theme: this.#target.picked?.theme,
                                forceTheme: this.#target.picked?.named,
                                tweaks: this.#tweaks,
                            });
                            await this.#drainBridge();
                            await this.#handle.page.settle();
                            nextIsDeck = await this.#handle.page.isDeck();

                            if (nextIsDeck) {
                                const slides = await this.#handle.page.slides();
                                const slideSize = await this.#handle.page.slideSize();

                                await this.#handle.page.showSlide(1, this.viewport);
                                await this.#handle.page.settle();
                                nextDeck = { slide: 1, count: slides.length, slideSize };
                            } else {
                                nextDeck = null;
                            }
                        }

                        if (selector !== undefined || pid !== undefined || scroll !== undefined) {
                            const moved = await gotoInPage(this.#handle.page, {
                                ...(selector === undefined ? {} : { selector }),
                                ...(pid === undefined ? {} : { pid }),
                                ...(scroll === undefined ? {} : { scroll }),
                            });

                            if (!moved.found) {
                                throw this.#web.error(404, "No element matches goto target.");
                            }

                            target = moved.target;
                        }
                    }
                } catch (error) {
                    if (prepared !== null && !preparedAdopted) {
                        prepared.aux.page.setBindingHandler(undefined);
                        await prepared.aux.close().catch(() => {});
                    }

                    if (loadedDestination && savedPrior !== null) {
                        if (this.#activeRequest !== null) {
                            this.#activeRequest.allowStateWrite = false;
                        }

                        await this.#restorePageAfterFailedGoto(savedPrior).catch(() => {});
                    }

                    throw error;
                } finally {
                    this.#suppressBridgeEvents = prevSuppress;
                }

                if (nextPage !== undefined) {
                    this.#pageName = nextPage;
                    this.#baseRevision = this.#computeBaseRevision();
                    this.#pins = [];
                    this.#hoverRef = null;
                    this.#pickedRef = null;
                    this.#textOverrides.clear();
                    this.#isDeck = nextIsDeck;
                    this.#deck = nextDeck;
                }

                if (this.#activeRequest !== null) {
                    this.#activeRequest.allowStateWrite = true;
                }

                await this.#drainBridge();
                await this.#handle.page.settle();
                await syncSessionOverlay(this.#handle.page, this.#overlayState());
                this.#advanceRevision();
                await this.#captureFrameAndProbe(true);
                const frameEvent = this.#publishFrameEvent();

                return {
                    ok: true,
                    seq: frameEvent.seq,
                    revision: this.#revision,
                    renderKey: this.#renderKey,
                    result: {
                        page: this.#pageName,
                        scroll: this.#scroll,
                        ...(target === null ? {} : { target }),
                    },
                    frame: this.#frame,
                    scroll: this.#scroll,
                    contentSize: this.#contentSize,
                    deck: this.#deck,
                    tweaks: { ...this.#tweaks },
                };
            });
        } finally {
            if (stateWriteGuard) {
                this.#stateSavePending = false;
            }
        }
    }

    async #cmdHighlight(body: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
        const pins = parseHighlights(this.#web, body.targets);

        this.#pins = pins;
        const overlay = await syncSessionOverlay(this.#handle.page, this.#overlayState());

        await this.#handle.page.settle();
        this.#scroll = overlay.scroll;
        this.#advanceRevision();
        await this.#captureFrameAndProbe(overlay.revealed.length > 0);
        this.#emitControl("highlight", {
            count: overlay.pinCount,
            matched: overlay.matchedPins,
            revealed: overlay.revealed,
        });
        const frameEvent = this.#publishFrameEvent();

        return {
            ok: true,
            seq: frameEvent.seq,
            revision: this.#revision,
            renderKey: this.#renderKey,
            result: {
                count: overlay.pinCount,
                matched: overlay.matchedPins,
                revealed: overlay.revealed,
            },
            frame: this.#frame,
            scroll: this.#scroll,
            contentSize: this.#contentSize,
            deck: this.#deck,
            tweaks: { ...this.#tweaks },
        };
    }

    async #cmdInspect(body: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
        if (typeof body.enabled !== "boolean") {
            throw this.#web.error(400, "inspect.enabled must be a boolean.");
        }

        const enabled = body.enabled;
        const hoverPoint =
            body.hoverPoint === undefined
                ? undefined
                : parsePoint(this.#web, body.hoverPoint, this.viewport);

        this.#inspectEnabled = enabled;
        let hovered: DesignTarget | null = null;
        let textBlock: DesignTextBlock | null = null;

        if (!enabled) {
            this.#hoverRef = null;
            this.#pickedRef = null;
        } else if (hoverPoint !== undefined) {
            const hit = await probeHitTest(this.#handle.page, hoverPoint);

            this.#scroll = hit.scroll;
            hovered = hit.target;
            textBlock = hit.textBlock;
            this.#hoverRef =
                hovered === null
                    ? null
                    : { selector: hovered.selector, ...(hovered.pid ? { pid: hovered.pid } : {}) };
        }

        await syncSessionOverlay(this.#handle.page, this.#overlayState());
        await this.#handle.page.settle();
        this.#advanceRevision();
        await this.#captureFrameAndProbe(false);
        this.#emitControl("inspect", {
            enabled,
            hoverPoint: hoverPoint ?? null,
            hovered,
            textBlock,
        });
        const frameEvent = this.#publishFrameEvent();

        return {
            ok: true,
            seq: frameEvent.seq,
            revision: this.#revision,
            renderKey: this.#renderKey,
            result: {
                enabled,
                hoverPoint: hoverPoint ?? null,
                hovered,
                textBlock,
            },
            frame: this.#frame,
            scroll: this.#scroll,
            contentSize: this.#contentSize,
            deck: this.#deck,
            tweaks: { ...this.#tweaks },
        };
    }

    async #cmdPick(body: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
        const point = parsePoint(this.#web, body.point, this.viewport);
        const hit = await probeHitTest(this.#handle.page, point);

        this.#scroll = hit.scroll;
        this.#pickedRef =
            hit.target === null
                ? null
                : {
                      selector: hit.target.selector,
                      ...(hit.target.pid ? { pid: hit.target.pid } : {}),
                  };
        await syncSessionOverlay(this.#handle.page, this.#overlayState());
        await this.#handle.page.settle();
        this.#advanceRevision();
        await this.#captureFrameAndProbe(false);
        this.#emitControl("picked", {
            point,
            target: hit.target,
            textBlock: hit.textBlock,
            scroll: this.#scroll,
        });
        const frameEvent = this.#publishFrameEvent();

        return {
            ok: true,
            seq: frameEvent.seq,
            revision: this.#revision,
            renderKey: this.#renderKey,
            result: {
                point,
                target: hit.target,
                textBlock: hit.textBlock,
            },
            frame: this.#frame,
            scroll: this.#scroll,
            contentSize: this.#contentSize,
            deck: this.#deck,
            tweaks: { ...this.#tweaks },
        };
    }

    async #cmdEditText(body: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
        // Mode A: toggle editable text-block hints.
        if (body.enabled !== undefined && body.text === undefined && body.revert !== true) {
            if (typeof body.enabled !== "boolean") {
                throw this.#web.error(400, "edit-text.enabled must be a boolean.");
            }

            this.#editTextEnabled = body.enabled;
            const overlay = await syncSessionOverlay(this.#handle.page, this.#overlayState());

            await this.#handle.page.settle();
            this.#advanceRevision();
            await this.#captureFrameAndProbe(false);
            const frameEvent = this.#publishFrameEvent();

            return {
                ok: true,
                seq: frameEvent.seq,
                revision: this.#revision,
                renderKey: this.#renderKey,
                result: {
                    enabled: this.#editTextEnabled,
                    count: overlay.editHintCount,
                },
                frame: this.#frame,
                scroll: this.#scroll,
                contentSize: this.#contentSize,
                deck: this.#deck,
                tweaks: { ...this.#tweaks },
            };
        }

        // Mode B: revert one or all plain-text preview overrides.
        if (body.revert === true) {
            const selector =
                typeof body.selector === "string" && body.selector.trim() !== ""
                    ? body.selector.trim()
                    : undefined;
            const pid =
                typeof body.pid === "string" && body.pid.trim() !== ""
                    ? body.pid.trim()
                    : undefined;
            const keysToRevert: string[] = [];

            if (selector !== undefined || pid !== undefined) {
                for (const [key, entry] of this.#textOverrides) {
                    if (
                        (selector !== undefined && entry.selector === selector) ||
                        (pid !== undefined && entry.pid === pid)
                    ) {
                        keysToRevert.push(key);
                    }
                }
            } else {
                keysToRevert.push(...this.#textOverrides.keys());
            }

            const reverted: Array<{ target: DesignTarget; before: string; after: string }> = [];

            for (const key of keysToRevert) {
                const entry = this.#textOverrides.get(key);

                if (entry === undefined) {
                    continue;
                }

                const outcome = await revertTextEditInPage(this.#handle.page, entry);

                this.#textOverrides.delete(key);

                if (outcome.reverted && outcome.target !== null) {
                    reverted.push({
                        target: outcome.target,
                        before: outcome.before,
                        after: outcome.after,
                    });
                }
            }

            await syncSessionOverlay(this.#handle.page, this.#overlayState());
            await this.#handle.page.settle();
            this.#advanceRevision();
            await this.#captureFrameAndProbe(true);

            for (const item of reverted) {
                this.#emitControl("text-edited", {
                    target: item.target,
                    before: item.before,
                    after: item.after,
                    reverted: true,
                });
            }

            const frameEvent = this.#publishFrameEvent();

            return {
                ok: true,
                seq: frameEvent.seq,
                revision: this.#revision,
                renderKey: this.#renderKey,
                result: { reverted: reverted.length, items: reverted },
                frame: this.#frame,
                scroll: this.#scroll,
                contentSize: this.#contentSize,
                deck: this.#deck,
                tweaks: { ...this.#tweaks },
            };
        }

        // Mode C: apply plain-text override preview (`{ selector?, pid?, text }`).
        const selector =
            typeof body.selector === "string" && body.selector.trim() !== ""
                ? body.selector.trim()
                : undefined;
        const pid =
            typeof body.pid === "string" && body.pid.trim() !== "" ? body.pid.trim() : undefined;

        if (selector === undefined && pid === undefined) {
            throw this.#web.error(400, "edit-text requires selector or pid.");
        }

        if (selector !== undefined && selector.length > 500) {
            throw this.#web.error(400, "edit-text.selector exceeds 500 characters.");
        }

        if (pid !== undefined && pid.length > 100) {
            throw this.#web.error(400, "edit-text.pid exceeds 100 characters.");
        }

        if (typeof body.text !== "string") {
            throw this.#web.error(400, "edit-text.text must be a string.");
        }

        const cleanPlainText = body.text
            .replace(/\r\n?/g, "\n")
            .replace(/[\p{Bidi_Control}\u2028\u2029]|[^\P{Cc}\n\t]/gu, "");

        if (cleanPlainText.length > MAX_EDIT_TEXT) {
            throw this.#web.error(
                400,
                `edit-text.text must be at most ${MAX_EDIT_TEXT} characters.`,
            );
        }

        const alreadyEdited =
            (selector !== undefined && this.#textOverrides.has(selector)) ||
            (pid !== undefined &&
                [...this.#textOverrides.values()].some((entry) => entry.pid === pid));
        const edited = await applyTextEditInPage(this.#handle.page, {
            ...(selector === undefined ? {} : { selector }),
            ...(pid === undefined ? {} : { pid }),
            text: cleanPlainText,
            alreadyEdited,
        });

        if (edited.status === "not_found") {
            throw this.#web.error(404, "No element matches edit-text target.");
        }

        if (edited.status === "not_editable" || edited.target === null) {
            throw this.#web.error(400, "Target element is not an editable text block.");
        }

        const key = edited.target.selector;
        const existingOverride = this.#textOverrides.get(key);

        if (existingOverride === undefined) {
            this.#textOverrides.set(key, {
                selector: edited.target.selector,
                ...(edited.target.pid ? { pid: edited.target.pid } : {}),
                originalText: edited.originalText,
                currentText: cleanPlainText,
            });
        } else {
            existingOverride.currentText = cleanPlainText;
        }

        await syncSessionOverlay(this.#handle.page, this.#overlayState());
        await this.#handle.page.settle();
        this.#advanceRevision();
        await this.#captureFrameAndProbe(true);
        this.#emitControl("text-edited", {
            target: edited.target,
            textBlock: edited.textBlock,
            before: edited.before,
            after: edited.after,
        });
        const frameEvent = this.#publishFrameEvent();

        return {
            ok: true,
            seq: frameEvent.seq,
            revision: this.#revision,
            renderKey: this.#renderKey,
            result: {
                target: edited.target,
                textBlock: edited.textBlock,
                before: edited.before,
                after: edited.after,
            },
            frame: this.#frame,
            scroll: this.#scroll,
            contentSize: this.#contentSize,
            deck: this.#deck,
            tweaks: { ...this.#tweaks },
        };
    }

    async #cmdTweakSet(body: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
        const { delta, next } = parseTweakDelta(this.#web, body.values, this.#tweaks);

        this.#tweaks = next;
        await this.#handle.page.applyTweakDelta(delta);
        await syncSessionOverlay(this.#handle.page, this.#overlayState());
        this.#advanceRevision();
        await this.#captureFrameAndProbe(true);
        const frameEvent = this.#publishFrameEvent();

        return {
            ok: true,
            seq: frameEvent.seq,
            revision: this.#revision,
            renderKey: this.#renderKey,
            result: { tweaks: { ...this.#tweaks } },
            frame: this.#frame,
            scroll: this.#scroll,
            contentSize: this.#contentSize,
            deck: this.#deck,
            tweaks: { ...this.#tweaks },
        };
    }

    async #cmdInput(body: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
        const events = parseInputEvents(this.#web, body, this.viewport);
        const notes: string[] = [];
        let sawPointerDown = false;

        for (const event of events) {
            if (event.kind === "move") {
                await this.#handle.page.send("Input.dispatchMouseEvent", {
                    type: "mouseMoved",
                    x: event.x,
                    y: event.y,
                    button: "none",
                    pointerType: "mouse",
                    modifiers: event.modifiers,
                });
            } else if (event.kind === "down" || event.kind === "up") {
                if (event.kind === "down") {
                    sawPointerDown = true;
                    this.#armTrustedGesture();
                } else if (!sawPointerDown) {
                    this.#armTrustedGesture();
                }

                await this.#handle.page.send("Input.dispatchMouseEvent", {
                    type: event.kind === "down" ? "mousePressed" : "mouseReleased",
                    x: event.x,
                    y: event.y,
                    button: event.button,
                    clickCount: event.clickCount,
                    pointerType: "mouse",
                    modifiers: event.modifiers,
                });
            } else if (event.kind === "click") {
                await this.#handle.page.send("Input.dispatchMouseEvent", {
                    type: "mouseMoved",
                    x: event.x,
                    y: event.y,
                    button: "none",
                    pointerType: "mouse",
                    modifiers: event.modifiers,
                });
                // Flush any binding calls triggered by mouseMoved before arming the trusted press gesture.
                await this.#handle.page.evaluateIsolated("0");
                await this.#drainBridge();
                this.#armTrustedGesture();
                await this.#handle.page.send("Input.dispatchMouseEvent", {
                    type: "mousePressed",
                    x: event.x,
                    y: event.y,
                    button: event.button,
                    clickCount: event.clickCount,
                    pointerType: "mouse",
                    modifiers: event.modifiers,
                });
                await this.#handle.page.send("Input.dispatchMouseEvent", {
                    type: "mouseReleased",
                    x: event.x,
                    y: event.y,
                    button: event.button,
                    clickCount: event.clickCount,
                    pointerType: "mouse",
                    modifiers: event.modifiers,
                });
            } else if (event.kind === "wheel") {
                await this.#handle.page.send("Input.dispatchMouseEvent", {
                    type: "mouseWheel",
                    x: event.x,
                    y: event.y,
                    deltaX: event.deltaX,
                    deltaY: event.deltaY,
                    pointerType: "mouse",
                    modifiers: event.modifiers,
                });
            } else if (event.kind === "keyDown" || event.kind === "keyUp") {
                if (event.kind === "keyDown" && event.key !== "Escape") {
                    this.#armTrustedGesture();
                }

                await this.#handle.page.send("Input.dispatchKeyEvent", {
                    type:
                        event.kind === "keyUp"
                            ? "keyUp"
                            : event.text !== undefined
                              ? "keyDown"
                              : "rawKeyDown",
                    key: event.key,
                    ...(event.code === undefined ? {} : { code: event.code }),
                    ...(event.windowsVirtualKeyCode === undefined
                        ? {}
                        : {
                              windowsVirtualKeyCode: event.windowsVirtualKeyCode,
                              nativeVirtualKeyCode: event.windowsVirtualKeyCode,
                          }),
                    ...(event.kind === "keyDown" && event.text !== undefined
                        ? { text: event.text, unmodifiedText: event.text }
                        : {}),
                    modifiers: event.modifiers,
                });
            } else if (event.kind === "keyPress") {
                if (event.key !== "Escape") {
                    this.#armTrustedGesture();
                }

                await this.#handle.page.send("Input.dispatchKeyEvent", {
                    type: event.text !== undefined ? "keyDown" : "rawKeyDown",
                    key: event.key,
                    ...(event.code === undefined ? {} : { code: event.code }),
                    ...(event.windowsVirtualKeyCode === undefined
                        ? {}
                        : {
                              windowsVirtualKeyCode: event.windowsVirtualKeyCode,
                              nativeVirtualKeyCode: event.windowsVirtualKeyCode,
                          }),
                    ...(event.text !== undefined
                        ? { text: event.text, unmodifiedText: event.text }
                        : {}),
                    modifiers: event.modifiers,
                });
                await this.#handle.page.send("Input.dispatchKeyEvent", {
                    type: "keyUp",
                    key: event.key,
                    ...(event.code === undefined ? {} : { code: event.code }),
                    ...(event.windowsVirtualKeyCode === undefined
                        ? {}
                        : {
                              windowsVirtualKeyCode: event.windowsVirtualKeyCode,
                              nativeVirtualKeyCode: event.windowsVirtualKeyCode,
                          }),
                    modifiers: event.modifiers,
                });
            } else if (event.kind === "insertText") {
                await this.#handle.page.send("Input.insertText", { text: event.text });
            }
        }

        // Allow event handlers, layout updates, and in-page bridge callbacks to complete while request is open.
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 40);

            timer.unref();
        });
        await this.#drainBridge();
        await this.#handle.page.settle();
        await this.#drainBridge();
        await syncSessionOverlay(this.#handle.page, this.#overlayState());
        this.#advanceRevision();
        await this.#captureFrameAndProbe(true);
        const frameEvent = this.#publishFrameEvent();

        return {
            ok: true,
            seq: frameEvent.seq,
            revision: this.#revision,
            renderKey: this.#renderKey,
            result: { dispatched: events.length, notes },
            frame: this.#frame,
            scroll: this.#scroll,
            contentSize: this.#contentSize,
            deck: this.#deck,
            tweaks: { ...this.#tweaks },
        };
    }

    async handleBridgeRequest(
        request: ConversationWebRequest,
        body: Readonly<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> {
        if (this.#closed) {
            throw this.#web.error(410, "Render session has closed.");
        }

        const op = body.op;

        if (op !== "state-get" && op !== "state-set" && op !== "follow-up") {
            throw this.#web.error(
                400,
                'bridge.op must be "state-get", "state-set", or "follow-up".',
            );
        }

        if (this.capabilities === "present" && (op === "state-set" || op === "follow-up")) {
            throw this.#web.error(
                403,
                `Bridge operation "${op}" is not permitted in a present-only session.`,
            );
        }

        this.touch();

        if (op === "state-get") {
            const requestId = parseOptionalRequestId(this.#web, body.requestId);
            const schema = parseOptionalSchema(this.#web, body.schema);
            const saved = await this.#readArtifactState(
                { snapshot: request.snapshot, commit: request.commit, context: request.context },
                schema,
            );

            this.#emitControl("state", {
                op: "get",
                schema: schema ?? null,
                savedAt: saved.at,
            });

            return {
                ok: true,
                op: "state-get",
                ...(requestId === undefined ? {} : { requestId }),
                state: saved.state,
                at: saved.at,
            };
        }

        if (op === "state-set") {
            if (this.#stateSavePending) {
                throw this.#web.error(409, "A state save is in progress.");
            }

            const requestId = parseOptionalRequestId(this.#web, body.requestId);
            const schema = parseOptionalSchema(this.#web, body.schema);
            const written = await this.#writeArtifactState(
                { snapshot: request.snapshot, commit: request.commit, context: request.context },
                body.state,
                schema,
            );

            this.#emitControl("state", {
                op: "set",
                schema: schema ?? null,
                savedAt: written.at,
                cleared: written.at === null,
            });

            return {
                ok: true,
                op: "state-set",
                ...(requestId === undefined ? {} : { requestId }),
                at: written.at,
            };
        }

        // op === "follow-up"
        const validated = validateFollowUp(this.#web, body.text, body.selection);
        const now = Date.now();

        if (now - this.#lastFollowUpAt < this.#options.followUpCooldownMs) {
            throw this.#web.error(429, "Follow-up sent too soon: wait a moment.");
        }

        this.#lastFollowUpAt = now;
        const payload = {
            text: validated.text,
            ...(validated.selection === undefined ? {} : { selection: validated.selection }),
            source: this.#sourceLabel,
        };
        const event = this.#emitControl("follow-up", payload);

        return {
            ok: true,
            op: "follow-up",
            seq: event.seq,
            revision: this.#revision,
            renderKey: this.#renderKey,
            followUp: payload,
        };
    }

    async #readArtifactState(
        persistence: Pick<ActiveRequestPersistence, "snapshot" | "commit" | "context">,
        schema: string | undefined,
        updateCache = true,
    ): Promise<{ state: JsonValue | null; at: number | null }> {
        const index = await persistence.snapshot(
            ArtifactsDoc,
            this.conversationId,
            persistence.context,
        );

        if (index === undefined || !Object.hasOwn(index.items, this.#target.id)) {
            throw this.#web.error(404, "No such artifact.");
        }

        const doc = await persistence.snapshot(
            ArtifactStateDoc,
            this.conversationId,
            persistence.context,
        );
        const mine =
            doc !== undefined && Object.hasOwn(doc.items, this.#target.id)
                ? doc.items[this.#target.id]![this.createdBy]
                : undefined;

        if (mine === undefined) {
            if (updateCache) {
                this.#cachedArtifactState = null;
            }

            return { state: null, at: null };
        }

        if (updateCache) {
            this.#cachedArtifactState = {
                value: mine.value,
                ...(mine.schema === undefined ? {} : { schema: mine.schema }),
                at: mine.at,
            };
        }

        if (mine.schema !== schema) {
            return { state: null, at: null };
        }

        return { state: mine.value, at: mine.at };
    }

    async #writeArtifactState(
        persistence: Pick<ActiveRequestPersistence, "snapshot" | "commit" | "context">,
        rawState: unknown,
        schema: string | undefined,
        saveCount = 1,
    ): Promise<{ at: number | null }> {
        const { value } = serializeArtifactState(this.#web, rawState);
        const now = Date.now();

        for (let save = 0; save < saveCount; save += 1) {
            if (
                !recordArtifactStateSave(this.conversationId, this.createdBy, this.#target.id, now)
            ) {
                throw this.#web.error(429, "The page saves too often: wait a moment.");
            }
        }

        const result = await persistence.commit(async (tx) => {
            if (this.#closed) {
                throw this.#web.error(410, "Render session has closed.");
            }

            const artifacts = await tx.doc(ArtifactsDoc, this.conversationId);

            if (!Object.hasOwn(artifacts.items, this.#target.id)) {
                throw this.#web.error(404, "No such artifact.");
            }

            const doc = await tx.doc(ArtifactStateDoc, this.conversationId);

            if (this.#closed) {
                throw this.#web.error(410, "Render session has closed.");
            }

            const hasEntry = Object.hasOwn(doc.items, this.#target.id);

            if (value === null) {
                if (hasEntry) {
                    delete doc.items[this.#target.id]![this.createdBy];
                }

                return { at: null as number | null };
            }

            const count = Object.values(doc.items).reduce(
                (sum, people) => sum + Object.keys(people).length,
                0,
            );
            const fresh = !hasEntry || doc.items[this.#target.id]![this.createdBy] === undefined;

            if (fresh && count >= MAX_STATE_VALUES) {
                throw this.#web.error(409, "This session keeps no more saved pages.");
            }

            if (!hasEntry) {
                doc.items[this.#target.id] = {};
            }

            doc.items[this.#target.id]![this.createdBy] = {
                value,
                ...(schema === undefined ? {} : { schema }),
                at: now,
            };

            return { at: now as number | null };
        });

        this.#cachedArtifactState =
            result.at === null
                ? null
                : {
                      value,
                      ...(schema === undefined ? {} : { schema }),
                      at: result.at,
                  };

        return result;
    }

    #acceptBridgeMessage(rawPayload: string): boolean {
        if (this.#closed || rawPayload.length > MAX_BRIDGE_PAYLOAD_CHARS) {
            return false;
        }

        const now = Date.now();

        if (now - this.#bridgeWindowStart > 1000) {
            this.#bridgeWindowStart = now;
            this.#bridgeWindowCount = 0;
        }

        this.#bridgeWindowCount += 1;

        return this.#bridgeWindowCount <= MAX_BRIDGE_PER_SECOND;
    }

    #handlePageBridgeMessage(rawPayload: string, executionContextId?: number): void {
        if (!this.#acceptBridgeMessage(rawPayload)) {
            return;
        }

        let parsed: unknown;

        try {
            parsed = JSON.parse(rawPayload);
        } catch {
            return;
        }

        if (!isPlainObject(parsed) || typeof parsed.type !== "string") {
            return;
        }

        const messageEpoch = this.#documentEpoch;
        const task = this.#processPageBridgeMessage(parsed, messageEpoch, executionContextId).catch(
            () => {},
        );

        this.#bridgeInFlight.add(task);
        void task.finally(() => this.#bridgeInFlight.delete(task));
    }

    async #processPageBridgeMessage(
        data: Record<string, unknown>,
        messageEpoch: number,
        messageContextId?: number,
    ): Promise<void> {
        const type = data.type;

        if (type === "pocket-follow-up") {
            const reply = (fields: Record<string, unknown>) => {
                if (!this.#isCurrentDocument(messageEpoch, messageContextId)) {
                    return Promise.resolve();
                }

                return deliverBridgeReply(
                    this.#handle.page,
                    { type: "pocket-follow-up", ...fields },
                    this.#bridgeReplyEvent,
                );
            };

            const now = Date.now();
            const gesture = this.#trustedGesture;
            const gestureFresh =
                gesture !== null && now - gesture.at <= this.#options.followUpGestureWindowMs;

            if (gesture !== null && !gestureFresh) {
                this.#trustedGesture = null;
            }

            const gestureMatchesDocument =
                gesture !== null &&
                gestureFresh &&
                this.#isCurrentDocument(messageEpoch, messageContextId) &&
                gesture.epoch === this.#documentEpoch &&
                (messageContextId === undefined ||
                    gesture.executionContextId === null ||
                    messageContextId === gesture.executionContextId);

            // Never trust any page-supplied `trusted` flag: authorize strictly from server-dispatched
            // CDP input bound to the current document epoch and execution context.
            if (!gestureMatchesDocument) {
                await reply({ ok: false, error: "Only after the person taps the page" });

                return;
            }

            // Consume the server-tracked gesture so one tap/key serves at most one follow-up attempt.
            this.#trustedGesture = null;

            if (this.capabilities === "present") {
                await reply({ ok: false, error: "View only" });

                return;
            }

            if (now - this.#lastFollowUpAt < this.#options.followUpCooldownMs) {
                await reply({ ok: false, error: "Too soon" });

                return;
            }

            try {
                const validated = validateFollowUp(this.#web, data.text, data.selection);

                this.#lastFollowUpAt = now;
                this.#emitControl("follow-up", {
                    text: validated.text,
                    ...(validated.selection === undefined
                        ? {}
                        : { selection: validated.selection }),
                    source: this.#sourceLabel,
                });
                await reply({ ok: true });
            } catch (error) {
                await reply({
                    ok: false,
                    error: error instanceof Error ? error.message : "Invalid follow-up",
                });
            }

            return;
        }

        if (type === "pocket-state-get" || type === "pocket-state-set") {
            if (!this.#isCurrentDocument(messageEpoch, messageContextId)) {
                return;
            }

            const requestId = data.requestId;

            if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) {
                return;
            }

            const reply = (fields: Record<string, unknown>) => {
                if (!this.#isCurrentDocument(messageEpoch, messageContextId)) {
                    return Promise.resolve();
                }

                return deliverBridgeReply(
                    this.#handle.page,
                    {
                        type: "pocket-state",
                        requestId,
                        ...fields,
                    },
                    this.#bridgeReplyEvent,
                );
            };

            let schema: string | undefined;

            try {
                schema = parseOptionalSchema(this.#web, data.schema);
            } catch (error) {
                await reply({
                    ok: false,
                    error: error instanceof Error ? error.message : "Invalid schema",
                });

                return;
            }

            if (type === "pocket-state-get") {
                try {
                    const saved =
                        this.#activeRequest !== null
                            ? await this.#readArtifactState(this.#activeRequest, schema)
                            : this.#cachedArtifactState !== null &&
                                this.#cachedArtifactState.schema === schema
                              ? {
                                    state: this.#cachedArtifactState.value,
                                    at: this.#cachedArtifactState.at,
                                }
                              : { state: null, at: null };

                    if (!this.#booting && !this.#suppressBridgeEvents) {
                        this.#emitControl("state", {
                            op: "get",
                            schema: schema ?? null,
                            savedAt: saved.at,
                        });
                    }

                    await reply({ ok: true, state: saved.state, at: saved.at });
                } catch (error) {
                    await reply({
                        ok: false,
                        error: error instanceof Error ? error.message : "Failed to read state",
                    });
                }

                return;
            }

            if (this.capabilities === "present") {
                await reply({ ok: false, error: "View only" });

                return;
            }

            if (this.#activeRequest === null || !this.#activeRequest.allowStateWrite) {
                await reply({ ok: false, error: "State saves require an active interaction" });

                return;
            }

            if (this.#stateSavePending) {
                await reply({ ok: false, error: "A state save is in progress." });

                return;
            }

            try {
                const written = await this.#writeArtifactState(
                    this.#activeRequest,
                    data.state,
                    schema,
                );

                if (!this.#booting && !this.#suppressBridgeEvents) {
                    this.#emitControl("state", {
                        op: "set",
                        schema: schema ?? null,
                        savedAt: written.at,
                        cleared: written.at === null,
                    });
                }

                await reply({ ok: true, at: written.at });
            } catch (error) {
                await reply({
                    ok: false,
                    error: error instanceof Error ? error.message : "Failed to save state",
                });
            }
        }
    }

    close(reason: SessionCloseReason): Promise<void> {
        if (this.#closePromise !== null) {
            return this.#closePromise;
        }

        this.#closed = true;
        this.#closeReason = reason;

        if (this.#accessTimer !== null) {
            clearTimeout(this.#accessTimer);
            this.#accessTimer = null;
        }

        if (this.#idleTimer !== null) {
            clearTimeout(this.#idleTimer);
            this.#idleTimer = null;
        }

        if (this.#lifetimeTimer !== null) {
            clearTimeout(this.#lifetimeTimer);
            this.#lifetimeTimer = null;
        }

        if (this.#coalesceTimer !== null) {
            clearTimeout(this.#coalesceTimer);
            this.#coalesceTimer = null;
            this.#coalescedFrameEvent = null;
        }

        // Reject all queued commands immediately.
        const queued = this.#queue.splice(0);

        for (const item of queued) {
            if (item.onAbort !== undefined) {
                item.signal?.removeEventListener("abort", item.onAbort);
            }

            item.reject(this.#web.error(410, `Render session closed (${reason}).`));
        }

        // Notify live SSE subscribers and close their streams.
        this.#emitControl("closed", { reason });

        for (const sub of [...this.#subscribers]) {
            sub.wake?.();
        }

        this.#controller.abort(new Error(`Render session closed (${reason}).`));

        const closePromise = (async () => {
            try {
                await this.#handle.close();
            } finally {
                for (const sub of [...this.#subscribers]) {
                    sub.cleanup();
                }
            }
        })();

        this.#closePromise = closePromise;
        this.#onClosed(this, reason, closePromise);

        return closePromise;
    }
}

export class RenderSessionManager {
    readonly #web: RenderErrors;
    readonly #host: PocketHost;
    readonly #options: ResolvedSessionOptions;
    readonly #sessions = new Map<string, RenderSession>();
    readonly #starting = new Map<string, PendingStart>();
    readonly #closing = new Set<Promise<void>>();
    readonly #tombstones = new Map<string, SessionTombstone>();
    #disposed = false;
    #disposePromise: Promise<void> | null = null;

    constructor(web: RenderErrors, host: PocketHost, options: RenderSessionOptions = {}) {
        this.#web = web;
        this.#host = host;
        this.#options = { ...DEFAULT_OPTIONS, ...options };
    }

    get disposed(): boolean {
        return this.#disposed;
    }

    get activeCount(): number {
        return this.#sessions.size;
    }

    get startingCount(): number {
        return this.#starting.size;
    }

    #countForUserConversation(conversationId: ConversationId, userId: string): number {
        let count = 0;

        for (const session of this.#sessions.values()) {
            if (session.conversationId === conversationId && session.createdBy === userId) {
                count += 1;
            }
        }

        for (const pending of this.#starting.values()) {
            if (pending.conversationId === conversationId && pending.userId === userId) {
                count += 1;
            }
        }

        return count;
    }

    #recordTombstone(session: RenderSession, reason: SessionCloseReason): void {
        const now = Date.now();

        this.#tombstones.set(session.sessionId, {
            conversationId: session.conversationId,
            createdBy: session.createdBy,
            reason,
            closedAt: now,
        });

        // Evict expired or excess tombstones.
        for (const [id, entry] of this.#tombstones) {
            if (
                now - entry.closedAt > this.#options.tombstoneTtlMs ||
                this.#tombstones.size > MAX_TOMBSTONES
            ) {
                this.#tombstones.delete(id);
            } else {
                break;
            }
        }
    }

    #lookupSession(
        request: ConversationWebRequest,
        sessionId: string,
        allowOwnerRole: boolean,
    ): RenderSession {
        if (!SESSION_ID.test(sessionId)) {
            throw this.#web.error(404, "No such render session.");
        }

        const session = this.#sessions.get(sessionId);

        if (session !== undefined) {
            if (session.conversationId !== request.conversation.id) {
                throw this.#web.error(404, "No such render session.");
            }

            const isCreator = session.createdBy === request.user.id;
            const isOwner = allowOwnerRole && request.user.role === "owner";

            if (!isCreator && !isOwner) {
                throw this.#web.error(404, "No such render session.");
            }

            if (session.closed) {
                throw this.#web.error(
                    410,
                    `Render session closed (${session.closeReason ?? "stopped"}).`,
                );
            }

            return session;
        }

        const tombstone = this.#tombstones.get(sessionId);

        if (tombstone !== undefined) {
            if (Date.now() - tombstone.closedAt > this.#options.tombstoneTtlMs) {
                this.#tombstones.delete(sessionId);

                throw this.#web.error(404, "No such render session.");
            }

            if (
                tombstone.conversationId === request.conversation.id &&
                (tombstone.createdBy === request.user.id ||
                    (allowOwnerRole && request.user.role === "owner"))
            ) {
                throw this.#web.error(410, `Render session closed (${tombstone.reason}).`);
            }
        }

        throw this.#web.error(404, "No such render session.");
    }

    async createSession(request: ConversationWebRequest): Promise<Record<string, unknown>> {
        if (this.#disposed) {
            throw this.#web.error(503, "Render session manager has been disposed.");
        }

        const body = request.body;

        if (body.component !== undefined) {
            throw this.#web.error(
                400,
                "Interactive render sessions currently support artifact targets only.",
            );
        }

        const capabilities = parseCapabilities(this.#web, body.capabilities);
        // Validate artifact target using the shared render-routes parser (disallowing snapshot-only flags).
        const normalized: Record<string, unknown> = {
            id: body.id,
            ...(body.version === undefined ? {} : { version: body.version }),
            ...(body.page === undefined ? {} : { page: body.page }),
            ...(body.slide === undefined ? {} : { slide: body.slide }),
            ...(body.tweaks === undefined ? {} : { tweaks: body.tweaks }),
            ...(body.viewport === undefined
                ? {}
                : { viewport: parseViewport(this.#web, body.viewport) }),
            ...(body.scale === undefined ? {} : { scale: parseScale(this.#web, body.scale) }),
            ...(body.colorScheme === undefined
                ? {}
                : { colorScheme: parseColorScheme(this.#web, body.colorScheme) }),
            ...(body.mode === undefined ? {} : { mode: parseMode(this.#web, body.mode) }),
        };
        const input = parseRenderInput(this.#web, normalized, false);

        if (input.kind !== "artifact") {
            throw this.#web.error(
                400,
                "Interactive render sessions currently support artifact targets only.",
            );
        }

        const resolved = await resolveTarget(this.#web, this.#host, request, input);

        if (this.#disposed) {
            throw this.#web.error(503, "Render session manager has been disposed.");
        }

        if (resolved.kind !== "artifact") {
            throw this.#web.error(
                400,
                "Interactive render sessions currently support artifact targets only.",
            );
        }

        if (
            this.#countForUserConversation(request.conversation.id, request.user.id) >=
            this.#options.maxPerUserConversation
        ) {
            throw this.#web.error(
                409,
                "You already have an active render session in this conversation. Stop it first.",
            );
        }

        if (this.#sessions.size + this.#starting.size >= this.#options.maxSessions) {
            throw this.#web.error(
                503,
                "Interactive render session pool is full. Try again after another session closes.",
            );
        }

        if (typeof this.#host.canDriveDesign !== "function") {
            throw this.#web.error(503, "Restart the server to enable interactive Design sessions.");
        }

        const sessionId = randomBytes(24).toString("hex");
        const controller = new AbortController();
        const onCreateAbort = () => controller.abort(new Error("The render session stopped."));
        let markDone!: () => void;
        const done = new Promise<void>((resolve) => {
            markDone = resolve;
        });

        this.#starting.set(sessionId, {
            conversationId: request.conversation.id,
            userId: request.user.id,
            controller,
            done,
        });
        request.signal.addEventListener("abort", onCreateAbort, { once: true });

        let session: RenderSession | undefined;
        let handle: DesignBrowserHandle | undefined;

        try {
            handle = await this.#options.openBrowser(
                resolved.bundle,
                this.#host,
                controller.signal,
                {
                    onClose: () => {
                        if (session !== undefined && !session.closed) {
                            void session.close("crashed").catch(() => {});
                        }
                    },
                },
            );

            if (this.#disposed || controller.signal.aborted || request.signal.aborted) {
                throw new Error("Render session start cancelled.");
            }

            session = new RenderSession({
                sessionId,
                conversationId: request.conversation.id,
                createdBy: request.user.id,
                capabilities,
                web: this.#web,
                options: this.#options,
                target: resolved,
                handle,
                canDrive: this.#host.canDriveDesign,
                controller,
                onClosed: (closedSession, reason, closePromise) => {
                    this.#sessions.delete(closedSession.sessionId);
                    this.#recordTombstone(closedSession, reason);
                    this.#closing.add(closePromise);

                    const finishClosing = () => {
                        this.#closing.delete(closePromise);
                    };

                    void closePromise.then(finishClosing, finishClosing);
                },
            });

            const initial = await session.initialize(request);

            // Only register in the live map once initialization succeeded and neither caller nor manager disposed/aborted.
            if (this.#disposed || controller.signal.aborted) {
                throw new Error("Render session start cancelled.");
            }

            request.signal.throwIfAborted();
            this.#sessions.set(sessionId, session);
            this.#starting.delete(sessionId);

            return initial;
        } catch (error) {
            // Keep the `#starting` entry registered until cleanup finishes in `finally` so a
            // concurrent `disposeAll()` always awaits `handle.close()` / `session.close()`.
            if (session !== undefined) {
                await session.close(this.#disposed ? "disposed" : "stopped").catch(() => {});
                // Failed startup should not leave a tombstone for an uncreated session.
                this.#tombstones.delete(sessionId);
            } else {
                await handle?.close().catch(() => {});
            }

            if (this.#disposed) {
                throw this.#web.error(503, "Render session manager has been disposed.");
            }

            if (request.signal.aborted) {
                throw error;
            }

            throw renderFailure(this.#web, error, "The render session could not start.");
        } finally {
            this.#starting.delete(sessionId);
            request.signal.removeEventListener("abort", onCreateAbort);
            markDone();
        }
    }

    pollFrame(
        request: ConversationWebRequest,
        sessionId: string,
    ): Response | Record<string, unknown> {
        const since = parseSinceQuery(this.#web, request.query);
        const session = this.#lookupSession(request, sessionId, false);

        return session.pollFrame(since);
    }

    streamEvents(request: ConversationWebRequest, sessionId: string): Response {
        const since = parseSinceQuery(this.#web, request.query);
        const session = this.#lookupSession(request, sessionId, false);

        return session.createEventStream(request.signal, since);
    }

    async sendCommand(request: ConversationWebRequest, sessionId: string): Promise<unknown> {
        const session = this.#lookupSession(request, sessionId, false);

        try {
            return await session.enqueueCommand(request, request.body);
        } catch (error) {
            if (request.signal.aborted) {
                throw error;
            }

            throw renderFailure(this.#web, error, "The render session command failed.");
        }
    }

    async sendBridge(
        request: ConversationWebRequest,
        sessionId: string,
    ): Promise<Record<string, unknown>> {
        const session = this.#lookupSession(request, sessionId, false);

        return session.handleBridgeRequest(request, request.body);
    }

    async stopSession(
        request: ConversationWebRequest,
        sessionId: string,
    ): Promise<Record<string, unknown>> {
        const session = this.#lookupSession(request, sessionId, true);

        await session.close("stopped");

        return {
            ok: true,
            sessionId,
            closed: true,
            reason: "stopped",
        };
    }

    async disposeAll(): Promise<void> {
        this.#disposed = true;

        if (this.#disposePromise !== null) {
            return this.#disposePromise;
        }

        this.#disposePromise = (async () => {
            const live = [...this.#sessions.values()];
            const pending = [...this.#starting.values()];
            const closing = [...this.#closing];

            this.#sessions.clear();

            for (const entry of pending) {
                entry.controller.abort(new Error("Render session manager disposed."));
            }

            await Promise.allSettled([
                ...live.map((session) => session.close("disposed")),
                ...pending.map((entry) => entry.done),
                ...closing,
            ]);
        })();

        return this.#disposePromise;
    }
}

export function renderSessionRoutes(
    web: ExtensionWeb,
    host: PocketHost,
    options?: RenderSessionOptions,
): RenderSessionManager {
    const manager = new RenderSessionManager(web, host, options);
    const steerAccess = { conversation: "conversation", access: "steer" } as const;

    web.onDispose(() => manager.disposeAll());

    web.conversationRoute(
        "POST",
        "c/:conversation/render/sessions",
        (request) => manager.createSession(request),
        steerAccess,
    );

    web.conversationRoute(
        "GET",
        "c/:conversation/render/sessions/:sessionId/frame",
        (request) => manager.pollFrame(request, request.params.sessionId!),
        steerAccess,
    );

    web.conversationRoute(
        "GET",
        "c/:conversation/render/sessions/:sessionId/events",
        (request) => manager.streamEvents(request, request.params.sessionId!),
        steerAccess,
    );

    web.conversationRoute(
        "POST",
        "c/:conversation/render/sessions/:sessionId/commands",
        (request) => manager.sendCommand(request, request.params.sessionId!),
        steerAccess,
    );

    web.conversationRoute(
        "POST",
        "c/:conversation/render/sessions/:sessionId/bridge",
        (request) => manager.sendBridge(request, request.params.sessionId!),
        steerAccess,
    );

    web.conversationRoute(
        "DELETE",
        "c/:conversation/render/sessions/:sessionId",
        (request) => manager.stopSession(request, request.params.sessionId!),
        steerAccess,
    );

    return manager;
}
