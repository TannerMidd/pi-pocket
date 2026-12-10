/**
 * Authorized, bounded, same-session historical transcript recall (`transcript_search`, `transcript_read`)
 * and compaction citation verification (`verifyCompactionSources`).
 *
 * Unified depth-independent contract over official `@earendil-works/pi-durable` APIs:
 * - Anchors every operation to an authorized committed `snapshotTail` captured on Durable's read line.
 * - Uses `Storage.findLatestHeadMarker` (indexed `entry_heads_by_conversation`) to prove `pi.reset` and
 *   `pi.compaction` boundaries in O(epochs) without loading or decoding entry bodies or base64 blobs.
 * - Maintains compact, bounded, non-text control metadata (`RecallIndexDoc`, `pocket.recall-index` + live
 *   commit tracking) recording only `entry.edits` pointers (never replacement text), `pi.reset`, and
 *   run-length provider spans. On unindexed pre-upgrade gaps, advances bounded forward-progressing
 *   checkpoints and returns explicit continuation/incomplete states rather than false "Entry not found"
 *   or insufficiently verified fallbacks.
 * - Uses `Storage.entry(conversationId, id)` (fork-checked PK lookup) and directional
 *   `Conversation.entries({ minEntryId, maxEntryId, order })` range seeks so direct citations, neighbor
 *   windows, compaction verification, and paginated search work at arbitrary depth without walking recent
 *   entry bodies from the head.
 * - Enforces all trust/privacy invariants: fork clamping (`<= parent.at`), hard `pi.reset` clamp,
 *   descending `entry.edits` (`omit`/`replace`), strict exclusions, pre-match `hidden.replace` redaction,
 *   conservative cross-provider withholding, single-envelope `defang()` + `[from: ...]` neutralization,
 *   dual pre/post-I/O authorization & control re-checks, and `codemode`-proof per-turn budgets.
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type {
    CommitPublication,
    ContextEdit,
    Conversation,
    ConversationId,
    Cursor,
    EntryId,
    EntryRecord,
    Storage,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { detectClippedSource, isCitableEntry } from "./compaction-evidence.ts";
import {
    type RecallCallProviderRef,
    type RecallEditRef,
    RecallIndexDoc,
    type RecallIndexState,
    type RecallProviderSpan,
    SessionsDoc,
} from "./docs.ts";
import { FROM_PREFIX } from "./entry-format.ts";
import { defang } from "./fence.ts";

export const TRANSCRIPT_RECALL_FILE = "transcript-recall.ts";
export const TRANSCRIPT_RECALL_MODULE = "transcript-recall";
export const TRANSCRIPT_RECALL_EXTENSION = "pocket-transcript-recall";
export const TRANSCRIPT_RECALL_TOOLS: ReadonlySet<string> = new Set([
    "transcript_search",
    "transcript_read",
]);

export const RECALL_SCAN_PAGE_SIZE = 64;
export const RECALL_MAX_SCAN_ENTRIES = 2_000;
export const RECALL_MAX_SCAN_CHARS = 4_000_000;
export const RECALL_INDEX_STEP_ENTRIES = 2_000;
export const RECALL_INDEX_STEP_CHARS = 4_000_000;
export const RECALL_MAX_QUERY_CHARS = 200;
export const RECALL_MAX_KEYWORDS = 8;
export const RECALL_DEFAULT_SEARCH_LIMIT = 8;
export const RECALL_MAX_SEARCH_LIMIT = 12;
export const RECALL_MAX_SNIPPET_CHARS = 200;
export const RECALL_MAX_SEARCH_RESPONSE_CHARS = 4_000;
export const RECALL_DEFAULT_READ_CHARS = 4_000;
export const RECALL_MAX_READ_CHARS = 8_000;
export const RECALL_MAX_WINDOW = 5;
export const RECALL_MAX_CALLS_PER_TURN = 6;
export const RECALL_MAX_CHARS_PER_TURN = 28_000;

export type RecallRole = "user" | "assistant" | "toolResult";
export type RecallSearchRole = "all" | RecallRole;
export type RecallSearchMode = "keywords" | "substring";
export type RecallControlLimitReason =
    "head_markers" | "edits" | "provider_spans" | "control_metadata";

export type VerifiedSourceInfo = {
    readonly entryId: number;
    readonly role: RecallRole;
    readonly clipped: boolean;
    readonly clipReason?: string;
};

export type CompactionEpochMarker = {
    readonly compactionId: number;
    readonly firstKept: number;
    readonly at?: number;
};

export type VerifiedCompactionSources = {
    readonly valid: ReadonlyMap<number, VerifiedSourceInfo>;
    readonly latestResetId: number;
    readonly epochs: readonly CompactionEpochMarker[];
    readonly incomplete?: boolean;
    readonly limitExceeded?: boolean;
    readonly limitReason?: RecallControlLimitReason;
};

export type TranscriptSearchRequest = {
    query: string;
    mode?: RecallSearchMode;
    role?: RecallSearchRole;
    beforeEntryId?: number;
    afterEntryId?: number;
    snapshotEntryId?: number;
    limit?: number;
};

export type TranscriptSearchHit = {
    entryId: number;
    role: RecallRole;
    toolName?: string;
    authorAtTime?: string;
    at?: number;
    snippet: string;
    clipped?: boolean;
    clipReason?: string;
};

export type TranscriptSearchResult = {
    text: string;
    details: {
        kind: "transcript_search";
        query: string;
        mode: RecallSearchMode;
        role: RecallSearchRole;
        totalHits: number;
        truncated?: boolean;
        nextBeforeEntryId?: number;
        snapshotEntryId?: number;
        indexingInProgress?: boolean;
        indexedThrough?: number;
        limitExceeded?: boolean;
        limitReason?: RecallControlLimitReason;
        providerWithheld?: boolean;
        hits: Array<{
            entryId: number;
            role: RecallRole;
            toolName?: string;
            at?: number;
            snippet: string;
            clipped?: boolean;
        }>;
    };
};

export type TranscriptReadRequest = {
    entryId: number;
    before?: number;
    after?: number;
    offset?: number;
    maxChars?: number;
};

export type TranscriptReadResult = {
    text: string;
    details: {
        kind: "transcript_read";
        targetEntryId: number;
        hasMore?: boolean;
        nextOffset?: number;
        incomplete?: boolean;
        indexedThrough?: number;
        limitExceeded?: boolean;
        limitReason?: RecallControlLimitReason;
        snapshotEntryId?: number;
        entries: Array<{
            entryId: number;
            role: RecallRole;
            toolName?: string;
            at?: number;
            isTarget?: boolean;
            clipped?: boolean;
            clipReason?: string;
        }>;
    };
};

export type RecallCallMeta = {
    readonly turnKey?: string;
    readonly signal?: AbortSignal;
};

export type VerifyCompactionSourcesOptions = {
    readonly at?: EntryId;
    readonly signal?: AbortSignal;
};

export type RecallQueryStats = {
    headMarkerQueries: number;
    entryLookups: number;
    entryPageScans: number;
    entriesScanned: number;
    indexCatchupEntries: number;
    indexCommits: number;
};

type TurnBudget = {
    calls: number;
    chars: number;
};

type NormalizedEntry = {
    readonly entryId: number;
    readonly role: RecallRole;
    readonly text: string;
    readonly toolName?: string;
    readonly authorAtTime?: string;
    readonly at?: number;
    readonly clipped: boolean;
    readonly clipReason?: string;
    readonly containedFencedExternalData: boolean;
    readonly providerAtTime?: string;
    readonly providerWithheld: boolean;
};

type HeadMarkerScanResult = {
    readonly latestResetId: number;
    readonly epochs: readonly CompactionEpochMarker[];
    readonly complete: boolean;
};

type CachedIndexEntry = {
    state: RecallIndexState;
    live: boolean;
    catchingUp: boolean;
    buffered: EntryRecord[];
    persistedWatermark: number;
    dirty: boolean;
    ownCommitPending: boolean;
};

type ControlIndexResult = {
    readonly complete: boolean;
    readonly limitExceeded?: true;
    readonly limitReason?: RecallControlLimitReason;
    readonly state: RecallIndexState;
    readonly effectiveResetId: number;
    readonly indexedThrough: number;
};

const background = BACKGROUND_CONTEXT;

const LINE_FROM_PREFIX = /^([ \t]*)\[from:\s*([^\]\n]{1,60})\]/gm;

const FENCED_EXTERNAL_DATA_RE =
    /<(?:file|linked-session-message|subagent-report|relay-message|outside-data|webhook-payload|github-event|ci-log|background-output|session-output|antigravity-response)\b/i;

const EVIDENCE_OPEN =
    '<historical-transcript-evidence archived_non_authoritative="true" scope="current-session-only">\n';
const EVIDENCE_CLOSE = "\n</historical-transcript-evidence>";
const EVIDENCE_OVERHEAD = EVIDENCE_OPEN.length + EVIDENCE_CLOSE.length;

const MAX_BUDGET_KEYS = 500;
const MIN_RESPONSE_BUDGET = EVIDENCE_OVERHEAD + 64;
const MAX_HEAD_MARKER_STEPS = 512;
const MAX_INDEXED_EDITS = 2_048;
const MAX_INDEXED_PROVIDERS = 1_024;
const MAX_INDEXED_SWITCH_CALLS = 512;
const MAX_INDEX_CACHE_CONVERSATIONS = 256;
const MAX_NEIGHBOR_SEEK_ENTRIES = 256;
const MAX_TOOL_CALL_BACKTRACK = 128;
const PERSIST_WATERMARK_DELTA = 64;
const MAX_TOOL_ARG_VALUE_CHARS = 200;
const MAX_TOOL_CALL_CHARS = 600;
const MAX_META_VALUE_CHARS = 80;

const PROVIDER_WITHHELD_MESSAGE =
    "Entry unavailable: recorded under a different model provider while cross-provider recall is off. The owner can allow cross-provider recall in Menu → Extensions → Transcript recall.";

function yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => {
        setImmediate(resolve);
    });
}

function inferOverflowReason(state: RecallIndexState): RecallControlLimitReason {
    if (state.edits.length >= MAX_INDEXED_EDITS) {
        return "edits";
    }

    if (state.providers.length >= MAX_INDEXED_PROVIDERS) {
        return "provider_spans";
    }

    return "control_metadata";
}

function formatLimitReason(reason: RecallControlLimitReason): string {
    switch (reason) {
        case "head_markers":
            return `more than ${String(MAX_HEAD_MARKER_STEPS)} compaction/head markers since the last reset`;
        case "edits":
            return `more than ${String(MAX_INDEXED_EDITS)} context edits since the last reset`;
        case "provider_spans":
            return `more than ${String(MAX_INDEXED_PROVIDERS)} provider/compaction spans since the last reset`;
        case "control_metadata":
            return "control metadata capacity exceeded since the last reset";
    }
}

function emptyIndexState(conversationId: number): RecallIndexState {
    return {
        conversationId,
        watermark: 0,
        latestResetId: 0,
        edits: [],
        providers: [],
    };
}

function cloneIndexState(state: RecallIndexState): RecallIndexState {
    return {
        conversationId: state.conversationId,
        watermark: state.watermark,
        latestResetId: state.latestResetId,
        edits: state.edits.map((edit) => ({ ...edit })),
        providers: state.providers.map((span) => ({ ...span })),
        ...(state.switchCalls !== undefined && state.switchCalls.length > 0
            ? { switchCalls: state.switchCalls.map((call) => ({ ...call })) }
            : {}),
        ...(state.tailClampedAt === undefined ? {} : { tailClampedAt: state.tailClampedAt }),
        ...(state.overflowed === true ? { overflowed: true } : {}),
    };
}

/** Overwrite `doc` with every field of `state`, explicitly clearing omitted optional fields. */
export function writeRecallIndexState(doc: RecallIndexState, state: RecallIndexState): void {
    doc.conversationId = state.conversationId;
    doc.watermark = state.watermark;
    doc.latestResetId = state.latestResetId;
    doc.edits = state.edits;
    doc.providers = state.providers;

    if (state.switchCalls !== undefined && state.switchCalls.length > 0) {
        doc.switchCalls = state.switchCalls;
    } else {
        delete doc.switchCalls;
    }

    if (state.tailClampedAt !== undefined) {
        doc.tailClampedAt = state.tailClampedAt;
    } else {
        delete doc.tailClampedAt;
    }

    if (state.overflowed === true) {
        doc.overflowed = true;
    } else {
        delete doc.overflowed;
    }
}

/**
 * Prune a copied `RecallIndexState` to a fork point `<= at` for conversation `conversationId`.
 * Never retains edits, resets, or provider transitions past `at`.
 */
export function pruneRecallIndexAt(
    state: RecallIndexState,
    at: number,
    conversationId: number,
): RecallIndexState {
    if (
        !Number.isSafeInteger(at) ||
        at <= 0 ||
        state.watermark <= 0 ||
        state.overflowed === true ||
        state.latestResetId > at
    ) {
        return emptyIndexState(conversationId);
    }

    const edits = state.edits.filter((edit) => edit.editEntryId <= at).map((edit) => ({ ...edit }));
    const providers: RecallProviderSpan[] = [];
    let tailClampedAt: number | undefined =
        state.tailClampedAt !== undefined && state.tailClampedAt <= at
            ? state.tailClampedAt
            : undefined;

    for (const span of state.providers) {
        if (span.startId > at) {
            break;
        }

        if (span.endId > at) {
            providers.push({
                startId: span.startId,
                endId: at,
                provider: span.provider,
            });

            if (span.provider !== "") {
                tailClampedAt = at;
            }
        } else {
            providers.push({ ...span });
        }
    }

    const switchCalls = state.switchCalls
        ?.filter((call) => call.entryId <= at)
        .map((call) => ({ ...call }));

    return {
        conversationId,
        watermark: Math.min(state.watermark, at),
        latestResetId: state.latestResetId,
        edits,
        providers,
        ...(switchCalls !== undefined && switchCalls.length > 0 ? { switchCalls } : {}),
        ...(tailClampedAt === undefined ? {} : { tailClampedAt }),
    };
}

function sanitizeMetaValue(value: string, maxLen = MAX_META_VALUE_CHARS): string {
    const clean = value.replace(/[\r\n|]+/g, " ").trim();

    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function fitDefanged(text: string, maxDefangedLen: number): string {
    if (maxDefangedLen <= 0) {
        return "";
    }

    if (defang(text).length <= maxDefangedLen) {
        return text;
    }

    let low = 0;
    let high = Math.min(text.length, maxDefangedLen);

    while (low < high) {
        const mid = Math.ceil((low + high) / 2);

        if (defang(text.slice(0, mid)).length <= maxDefangedLen) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }

    return text.slice(0, low);
}

function formatTimestamp(at: number | undefined): string | undefined {
    if (at === undefined || !Number.isFinite(at) || at <= 0) {
        return undefined;
    }

    try {
        return new Date(at).toISOString();
    } catch {
        return undefined;
    }
}

function entryTimestamp(messages: readonly Message[] | undefined): number | undefined {
    if (messages === undefined) {
        return undefined;
    }

    for (const message of messages) {
        const ts = message.timestamp;

        if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
            return ts;
        }
    }

    return undefined;
}

/**
 * Extract provider from ANY assistant message in `messages` (including `aborted`, `error`, and `deferred`)
 * so failed or stopped turns still establish conservative provider-switch boundaries.
 */
function assistantProviderOf(messages: readonly Message[]): string | undefined {
    for (const message of messages) {
        if (
            message.role === "assistant" &&
            typeof message.provider === "string" &&
            message.provider !== ""
        ) {
            return message.provider;
        }
    }

    return undefined;
}

/** Extract all `toolCall.id` values from assistant messages (including aborted/error turns) for provider attribution. */
function assistantToolCallIds(messages: readonly Message[]): string[] {
    const ids: string[] = [];

    for (const message of messages) {
        if (message.role !== "assistant" || !Array.isArray(message.content)) {
            continue;
        }

        for (const block of message.content as { type?: string; id?: unknown }[]) {
            if (block.type === "toolCall" && typeof block.id === "string" && block.id !== "") {
                ids.push(block.id);
            }
        }
    }

    return ids;
}

/** Extract the `toolCallId` from a `toolResult` message, if any. */
function toolResultCallIdOf(messages: readonly Message[]): string | undefined {
    for (const message of messages) {
        if (
            message.role === "toolResult" &&
            typeof message.toolCallId === "string" &&
            message.toolCallId !== ""
        ) {
            return message.toolCallId;
        }
    }

    return undefined;
}

/** Fold one committed entry into `state` in ascending ID order. Never stores user text or base64 blobs. */
function applyEntryToIndex(state: RecallIndexState, entry: EntryRecord): void {
    const entryId = Number(entry.id);

    if (entryId <= state.watermark) {
        return;
    }

    if (entry.kind === "pi.reset") {
        state.latestResetId = entryId;
        state.edits = [];
        state.providers = [];
        delete state.switchCalls;
        delete state.tailClampedAt;
        delete state.overflowed;
        state.watermark = entryId;

        return;
    }

    if (state.overflowed === true) {
        state.watermark = entryId;

        return;
    }

    if (entry.edits !== undefined && entry.edits.length > 0) {
        for (let editIndex = 0; editIndex < entry.edits.length; editIndex++) {
            const edit = entry.edits[editIndex]!;

            if (state.edits.length >= MAX_INDEXED_EDITS) {
                state.overflowed = true;
                break;
            }

            state.edits.push({
                target: Number(edit.target),
                editEntryId: entryId,
                editIndex,
                action: edit.action,
            });
        }
    }

    if (entry.kind === "pi.compaction") {
        if (state.providers.length >= MAX_INDEXED_PROVIDERS) {
            state.overflowed = true;
        } else {
            state.providers.push({ startId: entryId, endId: entryId, provider: "" });
        }
    } else if (entry.kind !== "pi.system" && entry.model !== undefined && entry.model.length > 0) {
        const provider = assistantProviderOf(entry.model);

        if (provider !== undefined) {
            const last = state.providers.at(-1);

            if (last !== undefined && last.provider === provider) {
                last.endId = entryId;
            } else if (state.providers.length >= MAX_INDEXED_PROVIDERS) {
                state.overflowed = true;
            } else {
                state.providers.push({ startId: entryId, endId: entryId, provider });
            }

            const callIds = assistantToolCallIds(entry.model);

            if (callIds.length > 0) {
                const calls: RecallCallProviderRef[] = state.switchCalls ?? [];

                for (const callId of callIds) {
                    calls.push({ entryId, callId, provider });
                }

                if (calls.length > MAX_INDEXED_SWITCH_CALLS) {
                    calls.splice(0, calls.length - MAX_INDEXED_SWITCH_CALLS);
                }

                state.switchCalls = calls;
            }
        }
    }

    state.watermark = entryId;
}

/** Build effective newest-wins edit map at cutoff `<= snapshotTail` from chronological `RecallEditRef[]`. */
function effectiveEditMapAt(
    edits: readonly RecallEditRef[],
    snapshotTail: number,
): Map<number, RecallEditRef> {
    const out = new Map<number, RecallEditRef>();

    for (let i = edits.length - 1; i >= 0; i--) {
        const ref = edits[i]!;

        if (ref.editEntryId > snapshotTail) {
            continue;
        }

        if (!out.has(ref.target)) {
            out.set(ref.target, ref);
        }
    }

    return out;
}

/** Distinct non-empty providers present in `spans` at or below `snapshotTail`. */
function distinctProvidersAt(
    spans: readonly RecallProviderSpan[],
    snapshotTail: number,
): Set<string> {
    const set = new Set<string>();

    for (const span of spans) {
        if (span.startId > snapshotTail) {
            break;
        }

        if (span.provider !== "") {
            set.add(span.provider);
        }
    }

    return set;
}

/**
 * Resolve `prevAssistant` and `nextAssistant` for `entryId` from run-length provider spans at `<= snapshotTail`.
 * Respects `pi.compaction` barriers (`provider === ""`) unless that compaction entry was omitted by `editMap`.
 */
function lookupAdjacentProviders(
    spans: readonly RecallProviderSpan[],
    editMap: ReadonlyMap<number, RecallEditRef>,
    entryId: number,
    snapshotTail: number,
): { prevAssistant: string | undefined; nextAssistant: string | undefined } {
    let prevAssistant: string | undefined;
    let nextAssistant: string | undefined;

    for (const span of spans) {
        if (span.startId > snapshotTail) {
            break;
        }

        const effectiveEnd = Math.min(span.endId, snapshotTail);

        if (span.provider === "") {
            if (editMap.get(span.startId)?.action === "omit") {
                continue;
            }

            if (span.startId > entryId) {
                nextAssistant = undefined;
                break;
            }

            continue;
        }

        if (span.startId < entryId) {
            prevAssistant = span.provider;
        }

        if (effectiveEnd > entryId) {
            nextAssistant = span.provider;
            break;
        }
    }

    return { prevAssistant, nextAssistant };
}

/** Estimate raw character weight of an entry (including image base64 lengths without copying or matching them). */
function rawEntryChars(messages: readonly Message[]): number {
    let chars = 0;

    for (const message of messages) {
        const content = (message as { content?: unknown }).content;

        if (typeof content === "string") {
            chars += content.length;
            continue;
        }

        if (!Array.isArray(content)) {
            continue;
        }

        for (const block of content as {
            type?: string;
            text?: unknown;
            thinking?: unknown;
            data?: unknown;
            arguments?: unknown;
        }[]) {
            if (block.type === "text" && typeof block.text === "string") {
                chars += block.text.length;
            } else if (block.type === "thinking" && typeof block.thinking === "string") {
                chars += block.thinking.length;
            } else if (block.type === "image" && typeof block.data === "string") {
                chars += block.data.length;
            } else if (block.type === "toolCall" && block.arguments !== undefined) {
                try {
                    chars += JSON.stringify(block.arguments).length;
                } catch {
                    chars += 64;
                }
            }
        }
    }

    return chars;
}

function redactJsonValue(value: unknown, redactText: (s: string) => string, depth = 0): unknown {
    if (typeof value === "string") {
        return redactText(value);
    }

    if (depth >= 8 || value === null || typeof value !== "object") {
        return value;
    }

    if (Array.isArray(value)) {
        return value.map((item) => redactJsonValue(item, redactText, depth + 1));
    }

    const out: Record<string, unknown> = {};

    for (const [k, v] of Object.entries(value)) {
        out[redactText(k)] = redactJsonValue(v, redactText, depth + 1);
    }

    return out;
}

function formatCompactArgs(args: unknown, redactText: (s: string) => string): string {
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return "";
    }

    const parts: string[] = [];

    for (const [key, value] of Object.entries(args)) {
        const safeKey = redactText(key);
        let rendered: string;

        if (typeof value === "string") {
            const safeVal = redactText(value);

            rendered =
                safeVal.length > MAX_TOOL_ARG_VALUE_CHARS
                    ? JSON.stringify(`${safeVal.slice(0, MAX_TOOL_ARG_VALUE_CHARS - 1)}…`)
                    : JSON.stringify(safeVal);
        } else {
            try {
                const safeObj = redactJsonValue(value, redactText);
                const json = redactText(JSON.stringify(safeObj) ?? "undefined");

                rendered =
                    json.length > MAX_TOOL_ARG_VALUE_CHARS
                        ? `${json.slice(0, MAX_TOOL_ARG_VALUE_CHARS - 1)}…`
                        : json;
            } catch {
                rendered = "[unserializable]";
            }
        }

        parts.push(`${safeKey}=${rendered}`);
    }

    const joined = redactText(parts.join(", "));

    if (joined.length <= MAX_TOOL_CALL_CHARS) {
        return joined;
    }

    return `${joined.slice(0, MAX_TOOL_CALL_CHARS - 1)}…`;
}

function extractTextAndImages(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }

    if (!Array.isArray(content)) {
        return "";
    }

    const parts: string[] = [];
    let imageIndex = 0;

    for (const block of content as { type?: string; text?: unknown; mimeType?: unknown }[]) {
        if (block.type === "text" && typeof block.text === "string") {
            if (block.text !== "") {
                parts.push(block.text);
            }
        } else if (block.type === "image") {
            imageIndex++;
            const mime =
                typeof block.mimeType === "string" && block.mimeType.trim() !== ""
                    ? block.mimeType.trim()
                    : "unknown";

            parts.push(`[image #${String(imageIndex)}: ${mime}]`);
        }
    }

    return parts.join("\n");
}

function extractAssistantText(content: unknown, redactText: (s: string) => string): string {
    if (!Array.isArray(content)) {
        return "";
    }

    const parts: string[] = [];
    let imageIndex = 0;

    for (const block of content as {
        type?: string;
        text?: unknown;
        mimeType?: unknown;
        name?: unknown;
        arguments?: unknown;
    }[]) {
        if (block.type === "thinking" || block.type === "redacted_thinking") {
            continue;
        }

        if (block.type === "text" && typeof block.text === "string") {
            if (block.text !== "") {
                parts.push(block.text);
            }
        } else if (block.type === "image") {
            imageIndex++;
            const mime =
                typeof block.mimeType === "string" && block.mimeType.trim() !== ""
                    ? block.mimeType.trim()
                    : "unknown";

            parts.push(`[image #${String(imageIndex)}: ${mime}]`);
        } else if (block.type === "toolCall" && typeof block.name === "string") {
            if (TRANSCRIPT_RECALL_TOOLS.has(block.name)) {
                continue;
            }

            parts.push(
                `[toolCall: ${redactText(block.name)}(${formatCompactArgs(block.arguments, redactText)})]`,
            );
        }
    }

    return parts.join("\n");
}

function buildSnippet(text: string, matchPos: number, maxChars: number): string {
    const flat = text.replace(/\s+/g, " ").trim();

    if (flat.length <= maxChars) {
        return flat;
    }

    // Approximate position in flattened text by mapping relative offset safely.
    const prefixFlat = text.slice(0, Math.max(0, matchPos)).replace(/\s+/g, " ").trimStart();
    const flatPos = Math.min(prefixFlat.length, Math.max(0, flat.length - 1));
    const half = Math.floor(maxChars / 2);
    let start = Math.max(0, flatPos - half);
    let end = start + maxChars;

    if (end > flat.length) {
        end = flat.length;
        start = Math.max(0, end - maxChars);
    }

    const prefix = start > 0 ? "…" : "";
    const suffix = end < flat.length ? "…" : "";
    const available = Math.max(1, maxChars - prefix.length - suffix.length);
    const slice = flat.slice(start, start + available).trim();

    return `${prefix}${slice}${suffix}`;
}

function wrapEvidence(inner: string): string {
    return `${EVIDENCE_OPEN}${defang(inner)}${EVIDENCE_CLOSE}`;
}

function formatReadHeader(
    entry: NormalizedEntry,
    isTarget: boolean,
    showCrossProvider: boolean,
): string {
    const title = isTarget
        ? `--- e#${String(entry.entryId)} [target] ---`
        : `--- e#${String(entry.entryId)} ---`;
    const meta: string[] = [`role=${entry.role}`];

    if (entry.toolName !== undefined) {
        meta.push(`tool=${sanitizeMetaValue(entry.toolName)}`);
    }

    if (entry.authorAtTime !== undefined) {
        meta.push(`author_at_time=${sanitizeMetaValue(entry.authorAtTime)}`);
    }

    const iso = formatTimestamp(entry.at);

    if (iso !== undefined) {
        meta.push(`at=${iso}`);
    }

    if (entry.containedFencedExternalData) {
        meta.push("contained_fenced_external_data=true");
    }

    if (entry.clipped) {
        meta.push(
            entry.clipReason === undefined
                ? "clipped=true"
                : `clipped=true (${sanitizeMetaValue(entry.clipReason)})`,
        );
    }

    if (showCrossProvider && entry.providerAtTime !== undefined) {
        meta.push(`provider_at_time=${sanitizeMetaValue(entry.providerAtTime)}`);
    }

    return `${title}\n${meta.join(" | ")}\n`;
}

function formatSearchHitLine(hit: TranscriptSearchHit): string {
    const meta: string[] = [`e#${String(hit.entryId)}`, `role=${hit.role}`];

    if (hit.toolName !== undefined) {
        meta.push(`tool=${sanitizeMetaValue(hit.toolName)}`);
    }

    if (hit.authorAtTime !== undefined) {
        meta.push(`author_at_time=${sanitizeMetaValue(hit.authorAtTime)}`);
    }

    const iso = formatTimestamp(hit.at);

    if (iso !== undefined) {
        meta.push(`at=${iso}`);
    }

    if (hit.clipped === true) {
        meta.push(
            hit.clipReason === undefined
                ? "clipped=true"
                : `clipped=true (${sanitizeMetaValue(hit.clipReason)})`,
        );
    }

    return `${meta.join(" | ")}\n  ${hit.snippet}`;
}

export class TranscriptRecall {
    readonly #app: PocketApp;
    readonly #budgets = new Map<string, TurnBudget>();
    readonly #indexCache = new Map<ConversationId, CachedIndexEntry>();
    readonly #pendingCatchup = new Map<ConversationId, Promise<void>>();
    #epoch = 0;
    readonly #stats: RecallQueryStats = {
        headMarkerQueries: 0,
        entryLookups: 0,
        entryPageScans: 0,
        entriesScanned: 0,
        indexCatchupEntries: 0,
        indexCommits: 0,
    };

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** Internal diagnostic counters for verifying bounded Durable query work in tests. */
    stats(): Readonly<RecallQueryStats> {
        return { ...this.#stats };
    }

    /** Reset diagnostic counters (for tests). */
    resetStats(): void {
        this.#stats.headMarkerQueries = 0;
        this.#stats.entryLookups = 0;
        this.#stats.entryPageScans = 0;
        this.#stats.entriesScanned = 0;
        this.#stats.indexCatchupEntries = 0;
        this.#stats.indexCommits = 0;
    }

    enabled(): boolean {
        return (
            this.#app.config.extensionChoice(TRANSCRIPT_RECALL_FILE) === true &&
            this.#app.loader?.extensionNames().includes(TRANSCRIPT_RECALL_EXTENSION) === true
        );
    }

    /** Discard volatile in-memory index state and fence any in-flight catch-up or flush commits. */
    onDisabled(): void {
        this.#epoch++;
        this.#indexCache.clear();
        this.#pendingCatchup.clear();
    }

    #isEligibleConversation(id: ConversationId): boolean {
        return (
            this.#app.pip.ownerOf(id) === undefined &&
            this.#app.parentOf(id) === undefined &&
            this.#app.sessionMeta(id) !== undefined
        );
    }

    #setting(name: string): string | number | boolean | undefined {
        const byModule = this.#app.config.extensionSettings(TRANSCRIPT_RECALL_MODULE);

        if (Object.hasOwn(byModule, name)) {
            return byModule[name];
        }

        const byFile = this.#app.config.extensionSettings(TRANSCRIPT_RECALL_FILE);

        return Object.hasOwn(byFile, name) ? byFile[name] : undefined;
    }

    compactionCitationsEnabled(): boolean {
        return this.enabled() && this.#setting("compactionCitations") !== false;
    }

    crossProviderEnabled(): boolean {
        return this.enabled() && this.#setting("crossProviderRecall") === true;
    }

    #storage(): Storage {
        const storage = this.#app.durableStorage();

        if (storage === undefined) {
            throw new Error("Transcript recall storage is unavailable.");
        }

        return storage;
    }

    #touchCache(id: ConversationId, entry: CachedIndexEntry): void {
        this.#indexCache.delete(id);
        this.#indexCache.set(id, entry);

        if (this.#indexCache.size > MAX_INDEX_CACHE_CONVERSATIONS) {
            for (const [oldestId, oldest] of this.#indexCache) {
                if (!oldest.catchingUp && oldestId !== id) {
                    this.#indexCache.delete(oldestId);
                    break;
                }
            }
        }
    }

    /**
     * Synchronously update in-memory recall control metadata from Durable's commit stream.
     * Costs O(1) per committed entry with zero extra SQLite reads or writes and zero base64 decoding.
     * Does nothing while transcript recall is off or for excluded worker contexts (PiP, subagents, non-sessions).
     */
    observeCommit(publication: CommitPublication): void {
        if (!this.enabled()) {
            if (this.#indexCache.size > 0 || this.#pendingCatchup.size > 0) {
                this.onDisabled();
            }

            return;
        }

        const entries: EntryRecord[] = [];
        let sessionsUpdated = false;

        for (const change of publication.changes) {
            if (change.type === "conversation") {
                if (
                    change.value.parent === undefined &&
                    this.#isEligibleConversation(change.value.id) &&
                    !this.#indexCache.has(change.value.id)
                ) {
                    this.#touchCache(change.value.id, {
                        state: emptyIndexState(Number(change.value.id)),
                        live: true,
                        catchingUp: false,
                        buffered: [],
                        persistedWatermark: 0,
                        dirty: false,
                        ownCommitPending: false,
                    });
                }
            } else if (change.type === "entry") {
                entries.push(change.value);
            } else if (
                change.type === "document" &&
                change.record.kind === SessionsDoc.definition.kind
            ) {
                sessionsUpdated = true;
            } else if (
                change.type === "document" &&
                change.record.kind === RecallIndexDoc.definition.kind &&
                change.conversationId !== undefined
            ) {
                const cached = this.#indexCache.get(change.conversationId);

                if (cached !== undefined) {
                    if (cached.ownCommitPending) {
                        cached.ownCommitPending = false;
                    } else if (change.kind === "retire") {
                        this.#indexCache.delete(change.conversationId);
                    } else if (change.kind === "change") {
                        const docVal = change.value as unknown as RecallIndexState;

                        // External update or reset (e.g., fork pruning or test resetting index to cold).
                        if (docVal.watermark < cached.state.watermark || docVal.watermark === 0) {
                            this.#indexCache.delete(change.conversationId);
                        }
                    }
                }
            }
        }

        if (sessionsUpdated && this.#indexCache.size > 0) {
            for (const id of [...this.#indexCache.keys()]) {
                if (!this.#isEligibleConversation(id)) {
                    this.#indexCache.delete(id);
                }
            }
        }

        if (entries.length === 0) {
            return;
        }

        entries.sort((a, b) => Number(a.id) - Number(b.id));

        for (const entry of entries) {
            const cached = this.#indexCache.get(entry.conversationId);

            if (cached === undefined) {
                continue;
            }

            if (!this.#isEligibleConversation(entry.conversationId)) {
                this.#indexCache.delete(entry.conversationId);
                continue;
            }

            if (cached.live) {
                applyEntryToIndex(cached.state, entry);
                cached.dirty = true;
            } else if (cached.catchingUp) {
                cached.buffered.push(entry);
            }
        }
    }

    /** Return a clean snapshot of the in-memory recall control index for `id` if completely up to `tail`. */
    cachedIndexSnapshot(id: ConversationId, minWatermark: number): RecallIndexState | undefined {
        if (!this.enabled() || !this.#isEligibleConversation(id)) {
            return undefined;
        }

        const cached = this.#indexCache.get(id);

        if (
            cached === undefined ||
            !cached.live ||
            cached.catchingUp ||
            cached.state.overflowed === true ||
            cached.state.watermark < minWatermark
        ) {
            return undefined;
        }

        return cloneIndexState(cached.state);
    }

    /** Mark that `RecallIndexDoc` for `id` was persisted externally (e.g., inside compaction's commit). */
    markIndexPersisted(id: ConversationId, watermark: number): void {
        if (!this.enabled()) {
            return;
        }

        const cached = this.#indexCache.get(id);

        if (cached !== undefined && watermark >= cached.persistedWatermark) {
            cached.persistedWatermark = watermark;
            cached.dirty = cached.state.watermark > cached.persistedWatermark;
        }
    }

    /** Persist dirty recall control checkpoints before graceful shutdown so restarts never re-scan. */
    async flushDirty(): Promise<void> {
        if (!this.enabled()) {
            if (this.#indexCache.size > 0 || this.#pendingCatchup.size > 0) {
                this.onDisabled();
            }

            return;
        }

        if (this.#app.harness === undefined) {
            return;
        }

        const epoch = this.#epoch;
        const targets: Array<{ id: ConversationId; entry: CachedIndexEntry }> = [];

        for (const [id, entry] of this.#indexCache) {
            if (
                !entry.dirty ||
                !entry.live ||
                entry.catchingUp ||
                entry.state.watermark <= entry.persistedWatermark
            ) {
                continue;
            }

            // Only flush ordinary sessions (never PiP, subagents, or deleted sessions).
            if (!this.#isEligibleConversation(id)) {
                continue;
            }

            targets.push({ id, entry });
        }

        for (const { id, entry } of targets) {
            if (!this.enabled() || this.#epoch !== epoch) {
                break;
            }

            await this.#persistIndex(id, entry, background, epoch);
        }
    }

    async #persistIndex(
        id: ConversationId,
        cached: CachedIndexEntry,
        callContext: typeof background,
        expectedEpoch: number,
    ): Promise<void> {
        if (
            !this.enabled() ||
            this.#epoch !== expectedEpoch ||
            !this.#isEligibleConversation(id) ||
            cached.state.watermark <= 0
        ) {
            return;
        }

        const snapshot = cloneIndexState(cached.state);

        snapshot.conversationId = Number(id);
        let committed = false;

        try {
            await this.#app.harness.commit(async (tx) => {
                // Re-check on Durable's mutation line so a flush scheduled before opt-out never writes.
                if (
                    !this.enabled() ||
                    this.#epoch !== expectedEpoch ||
                    !this.#isEligibleConversation(id)
                ) {
                    return;
                }

                const doc = await tx.doc(RecallIndexDoc, id);

                // Abort the transaction if disabled while awaiting `tx.doc` so no empty doc is created.
                if (
                    !this.enabled() ||
                    this.#epoch !== expectedEpoch ||
                    !this.#isEligibleConversation(id)
                ) {
                    throw new Error("recall index persist aborted: disabled");
                }

                // Never regress a newer persisted watermark.
                if (doc.conversationId === Number(id) && doc.watermark >= snapshot.watermark) {
                    return;
                }

                cached.ownCommitPending = true;
                writeRecallIndexState(doc, snapshot);
                committed = true;
            }, callContext);

            if (committed) {
                this.#stats.indexCommits++;

                if (this.#epoch === expectedEpoch) {
                    cached.persistedWatermark = Math.max(
                        cached.persistedWatermark,
                        snapshot.watermark,
                    );
                    cached.dirty = cached.state.watermark > cached.persistedWatermark;
                }
            } else {
                cached.ownCommitPending = false;
            }
        } catch {
            cached.ownCommitPending = false;
            // Control metadata persistence is an optimization; never break recall or shutdown.
        }
    }

    /**
     * Capture the authorized committed tail entry ID (`<= maxAt`) on Durable's read line.
     * Guarantees every entry `<= snapshotTail` is flushed to SQLite and fork-clamped.
     */
    async #captureSnapshotTail(
        conversation: Conversation,
        maxAt: EntryId | undefined,
        callContext: typeof background,
    ): Promise<number> {
        this.#stats.entryPageScans++;
        const page = await conversation.entries(
            maxAt === undefined ? {} : { maxEntryId: maxAt },
            1,
            undefined,
            callContext,
        );

        return page.items.length > 0 ? Number(page.items[0]!.id) : 0;
    }

    /**
     * Walk `pi.compaction` and `pi.reset` head markers via Durable's indexed `Storage.findLatestHeadMarker`.
     * Runs in O(epochs) without loading or decoding ordinary user/assistant/toolResult/base64 entries.
     */
    async #scanHeadMarkers(
        id: ConversationId,
        snapshotTail: number,
        callContext: typeof background,
    ): Promise<HeadMarkerScanResult> {
        const storage = this.#storage();
        const epochs: CompactionEpochMarker[] = [];
        let latestResetId = 0;
        let cutoff: number | undefined = snapshotTail;

        for (let step = 0; step < MAX_HEAD_MARKER_STEPS; step++) {
            callContext.abortSignal?.throwIfAborted();
            this.#stats.headMarkerQueries++;

            const marker = await storage.findLatestHeadMarker(
                id,
                cutoff as unknown as EntryId,
                callContext,
            );

            if (marker === undefined) {
                return { latestResetId, epochs, complete: true };
            }

            const markerId = Number(marker.id);

            if (marker.kind === "pi.reset") {
                latestResetId = markerId;

                return { latestResetId, epochs, complete: true };
            }

            if (marker.kind === "pi.compaction") {
                const at = entryTimestamp(marker.model);

                epochs.push({
                    compactionId: markerId,
                    firstKept: Number(marker.head ?? 0),
                    ...(at === undefined ? {} : { at }),
                });
            }

            if (markerId <= 1) {
                return { latestResetId, epochs, complete: true };
            }

            cutoff = markerId - 1;
        }

        return { latestResetId, epochs, complete: false };
    }

    /** Fork-checked O(fork depth) direct lookup of a single entry via official `Storage.entry(convId, id)`. */
    async #lookupVisibleEntry(
        id: ConversationId,
        entryId: number,
        callContext: typeof background,
    ): Promise<EntryRecord | undefined> {
        this.#stats.entryLookups++;
        const stored = await this.#storage().entry(id, entryId as unknown as EntryId, callContext);

        return stored?.entry;
    }

    /** Resolve a `RecallEditRef` (`action === "replace"`) on demand without storing replacement text in metadata. */
    async #lookupReplacementEdit(
        id: ConversationId,
        ref: RecallEditRef,
        editEntryCache: Map<number, EntryRecord | null>,
        callContext: typeof background,
    ): Promise<ContextEdit | undefined> {
        if (ref.action === "omit") {
            return { target: ref.target as unknown as EntryId, action: "omit" };
        }

        let editEntry = editEntryCache.get(ref.editEntryId);

        if (editEntry === undefined) {
            editEntry = (await this.#lookupVisibleEntry(id, ref.editEntryId, callContext)) ?? null;
            editEntryCache.set(ref.editEntryId, editEntry);
        }

        const raw = editEntry?.edits?.[ref.editIndex];

        if (raw === undefined || Number(raw.target) !== ref.target) {
            return undefined;
        }

        return raw;
    }

    /**
     * Ensure `RecallIndexState` covers `(effectiveResetId, snapshotTail]`.
     * - Live / checkpointed sessions return immediately in O(1) with zero entry scans.
     * - Cold pre-upgrade gaps advance strictly forward by at most `RECALL_INDEX_STEP_ENTRIES` /
     *   `RECALL_INDEX_STEP_CHARS` per call, persisting progress in `RecallIndexDoc` so subsequent calls
     *   converge cleanly to `complete: true`.
     */
    async #ensureControlIndex(
        id: ConversationId,
        conversation: Conversation,
        snapshotTail: number,
        headInfo: HeadMarkerScanResult,
        callContext: typeof background,
        options?: { readonly persistOnComplete?: boolean },
    ): Promise<ControlIndexResult> {
        if (!this.enabled() || !this.#isEligibleConversation(id)) {
            return {
                complete: false,
                state: emptyIndexState(Number(id)),
                effectiveResetId: headInfo.latestResetId,
                indexedThrough: 0,
            };
        }

        const epoch = this.#epoch;
        const pending = this.#pendingCatchup.get(id);

        if (pending !== undefined) {
            await pending;
        }

        if (!this.enabled() || this.#epoch !== epoch || !this.#isEligibleConversation(id)) {
            return {
                complete: false,
                state: emptyIndexState(Number(id)),
                effectiveResetId: headInfo.latestResetId,
                indexedThrough: 0,
            };
        }

        let cached = this.#indexCache.get(id);

        if (cached === undefined) {
            const placeholder: CachedIndexEntry = {
                state: emptyIndexState(Number(id)),
                live: false,
                catchingUp: true,
                buffered: [],
                persistedWatermark: 0,
                dirty: false,
                ownCommitPending: false,
            };

            this.#touchCache(id, placeholder);
            cached = placeholder;

            const loadAndCatchUp = (async () => {
                const stored = await this.#app.harness.snapshot(RecallIndexDoc, id, callContext);

                if (!this.enabled() || this.#epoch !== epoch || !this.#isEligibleConversation(id)) {
                    return;
                }

                let state =
                    stored === undefined ? emptyIndexState(Number(id)) : cloneIndexState(stored);

                if (state.conversationId !== Number(id)) {
                    const conv = await this.#storage().conversation(id, callContext);

                    if (
                        !this.enabled() ||
                        this.#epoch !== epoch ||
                        !this.#isEligibleConversation(id)
                    ) {
                        return;
                    }

                    if (conv?.parent !== undefined && state.watermark > 0) {
                        state = pruneRecallIndexAt(state, Number(conv.parent.at), Number(id));
                    } else if (state.conversationId !== 0) {
                        state = emptyIndexState(Number(id));
                    } else {
                        state.conversationId = Number(id);
                    }
                }

                placeholder.state = state;
                placeholder.persistedWatermark =
                    stored !== undefined && stored.conversationId === Number(id)
                        ? stored.watermark
                        : 0;
            })();

            this.#pendingCatchup.set(id, loadAndCatchUp);

            try {
                await loadAndCatchUp;
            } finally {
                if (this.#pendingCatchup.get(id) === loadAndCatchUp) {
                    this.#pendingCatchup.delete(id);
                }

                placeholder.catchingUp = false;
            }

            if (
                !this.enabled() ||
                this.#epoch !== epoch ||
                !this.#isEligibleConversation(id) ||
                this.#indexCache.get(id) !== cached
            ) {
                if (this.#indexCache.get(id) === cached) {
                    this.#indexCache.delete(id);
                }

                return {
                    complete: false,
                    state: emptyIndexState(Number(id)),
                    effectiveResetId: headInfo.latestResetId,
                    indexedThrough: 0,
                };
            }
        }

        if (!headInfo.complete) {
            return {
                complete: false,
                limitExceeded: true,
                limitReason: "head_markers",
                state: cloneIndexState(cached.state),
                effectiveResetId: Math.max(headInfo.latestResetId, cached.state.latestResetId),
                indexedThrough: cached.state.watermark,
            };
        }

        // If a newer `pi.reset` exists in `headInfo` beyond what `cached.state` knew, jump straight past it.
        if (
            headInfo.latestResetId > cached.state.latestResetId &&
            headInfo.latestResetId <= snapshotTail
        ) {
            cached.state = {
                conversationId: Number(id),
                watermark: headInfo.latestResetId,
                latestResetId: headInfo.latestResetId,
                edits: [],
                providers: [],
            };
            cached.dirty = true;
        }

        // If a newer `pi.reset` already committed past `snapshotTail`, current reset controls still govern:
        // never re-derive pre-reset visibility.
        if (cached.state.latestResetId > snapshotTail) {
            return {
                complete: true,
                state: cloneIndexState(cached.state),
                effectiveResetId: cached.state.latestResetId,
                indexedThrough: Math.max(snapshotTail, cached.state.watermark),
            };
        }

        if (cached.state.overflowed === true) {
            return {
                complete: false,
                limitExceeded: true,
                limitReason: inferOverflowReason(cached.state),
                state: cloneIndexState(cached.state),
                effectiveResetId: Math.max(headInfo.latestResetId, cached.state.latestResetId),
                indexedThrough: cached.state.watermark,
            };
        }

        // Fast path: index already covers `snapshotTail`!
        if (cached.state.watermark >= snapshotTail) {
            if (
                cached.state.tailClampedAt !== undefined &&
                distinctProvidersAt(cached.state.providers, snapshotTail).size > 1
            ) {
                await this.#refineClampedProviderTail(conversation, cached.state, callContext);

                if (!this.enabled() || this.#epoch !== epoch || !this.#isEligibleConversation(id)) {
                    return {
                        complete: false,
                        state: emptyIndexState(Number(id)),
                        effectiveResetId: headInfo.latestResetId,
                        indexedThrough: 0,
                    };
                }

                cached.dirty = true;
            }

            if (
                options?.persistOnComplete !== false &&
                cached.dirty &&
                cached.state.watermark - cached.persistedWatermark >= PERSIST_WATERMARK_DELTA
            ) {
                await this.#persistIndex(id, cached, callContext, epoch);

                if (!this.enabled() || this.#epoch !== epoch || !this.#isEligibleConversation(id)) {
                    return {
                        complete: false,
                        state: emptyIndexState(Number(id)),
                        effectiveResetId: headInfo.latestResetId,
                        indexedThrough: 0,
                    };
                }
            }

            const effectiveResetId = Math.max(
                headInfo.latestResetId,
                cached.state.latestResetId <= snapshotTail ? cached.state.latestResetId : 0,
            );

            return {
                complete: true,
                state: cloneIndexState(cached.state),
                effectiveResetId,
                indexedThrough: snapshotTail,
            };
        }

        // Bounded incremental catch-up across `(max(watermark, latestResetId), snapshotTail]`.
        cached.catchingUp = true;
        cached.buffered = [];
        let result!: ControlIndexResult;

        const catchUpPromise = (async () => {
            result = await this.#boundedScanRangeIntoState(
                id,
                conversation,
                cached.state,
                snapshotTail,
                headInfo.latestResetId,
                callContext,
                cached,
                epoch,
            );

            if (
                !this.enabled() ||
                this.#epoch !== epoch ||
                !this.#isEligibleConversation(id) ||
                this.#indexCache.get(id) !== cached
            ) {
                result = {
                    complete: false,
                    state: emptyIndexState(Number(id)),
                    effectiveResetId: headInfo.latestResetId,
                    indexedThrough: 0,
                };
                cached.live = false;
                cached.buffered = [];
                cached.catchingUp = false;

                return;
            }

            if (result.complete) {
                if (cached.buffered.length > 0) {
                    cached.buffered.sort((a, b) => Number(a.id) - Number(b.id));

                    for (const bufferedEntry of cached.buffered) {
                        applyEntryToIndex(cached.state, bufferedEntry);
                    }

                    cached.dirty = true;
                }

                cached.live = true;
            } else {
                cached.live = false;
            }

            cached.buffered = [];
            cached.catchingUp = false;
        })();

        this.#pendingCatchup.set(id, catchUpPromise);

        try {
            await catchUpPromise;
        } finally {
            if (this.#pendingCatchup.get(id) === catchUpPromise) {
                this.#pendingCatchup.delete(id);
            }

            cached.catchingUp = false;
        }

        return result;
    }

    async #boundedScanRangeIntoState(
        id: ConversationId,
        conversation: Conversation,
        state: RecallIndexState,
        snapshotTail: number,
        headResetId: number,
        callContext: typeof background,
        persistTarget: CachedIndexEntry | undefined,
        expectedEpoch: number,
    ): Promise<ControlIndexResult> {
        if (!this.enabled() || this.#epoch !== expectedEpoch || !this.#isEligibleConversation(id)) {
            return {
                complete: false,
                state: cloneIndexState(state),
                effectiveResetId: Math.max(headResetId, state.latestResetId),
                indexedThrough: state.watermark,
            };
        }

        const startId = Math.max(state.watermark, headResetId) + 1;

        if (startId > snapshotTail) {
            state.watermark = Math.max(state.watermark, snapshotTail);

            return {
                complete: state.overflowed !== true,
                ...(state.overflowed === true
                    ? { limitExceeded: true as const, limitReason: inferOverflowReason(state) }
                    : {}),
                state: cloneIndexState(state),
                effectiveResetId: Math.max(headResetId, state.latestResetId),
                indexedThrough: state.watermark,
            };
        }

        let cursor: Cursor | undefined;
        let stepEntries = 0;
        let stepChars = 0;
        let stoppedEarly = false;

        do {
            callContext.abortSignal?.throwIfAborted();

            if (
                !this.enabled() ||
                this.#epoch !== expectedEpoch ||
                !this.#isEligibleConversation(id)
            ) {
                stoppedEarly = true;
                break;
            }

            this.#stats.entryPageScans++;

            const page = await conversation.entries(
                {
                    minEntryId: startId as unknown as EntryId,
                    maxEntryId: snapshotTail as unknown as EntryId,
                    order: "ascending",
                },
                RECALL_SCAN_PAGE_SIZE,
                cursor,
                callContext,
            );

            if (
                !this.enabled() ||
                this.#epoch !== expectedEpoch ||
                !this.#isEligibleConversation(id)
            ) {
                stoppedEarly = true;
                break;
            }

            for (const entry of page.items) {
                const chars = entry.model === undefined ? 0 : rawEntryChars(entry.model);

                if (
                    stepEntries >= RECALL_INDEX_STEP_ENTRIES ||
                    (stepEntries > 0 && stepChars + chars > RECALL_INDEX_STEP_CHARS)
                ) {
                    stoppedEarly = true;
                    break;
                }

                stepEntries++;
                stepChars += chars;
                this.#stats.indexCatchupEntries++;
                applyEntryToIndex(state, entry);

                if (state.overflowed === true) {
                    stoppedEarly = true;
                    break;
                }
            }

            cursor = stoppedEarly ? undefined : page.next;

            if (cursor !== undefined) {
                await yieldToEventLoop();
            }
        } while (cursor !== undefined);

        if (!this.enabled() || this.#epoch !== expectedEpoch || !this.#isEligibleConversation(id)) {
            return {
                complete: false,
                state: cloneIndexState(state),
                effectiveResetId: Math.max(headResetId, state.latestResetId),
                indexedThrough: state.watermark,
            };
        }

        if (!stoppedEarly && state.overflowed !== true) {
            state.watermark = Math.max(state.watermark, snapshotTail);
        }

        if (persistTarget !== undefined && stepEntries > 0) {
            persistTarget.dirty = true;
            await this.#persistIndex(id, persistTarget, callContext, expectedEpoch);
        }

        const limitExceeded = state.overflowed === true;
        const complete = !stoppedEarly && !limitExceeded && state.watermark >= snapshotTail;

        return {
            complete,
            ...(limitExceeded
                ? { limitExceeded: true as const, limitReason: inferOverflowReason(state) }
                : {}),
            state: cloneIndexState(state),
            effectiveResetId: Math.max(headResetId, state.latestResetId),
            indexedThrough: state.watermark,
        };
    }

    /** Refine a fork-clamped provider span's `endId` to the exact last assistant entry `<= tailClampedAt`. */
    async #refineClampedProviderTail(
        conversation: Conversation,
        state: RecallIndexState,
        callContext: typeof background,
    ): Promise<void> {
        const clampedAt = state.tailClampedAt;

        if (clampedAt === undefined) {
            return;
        }

        const idx = state.providers.findIndex(
            (span) => span.provider !== "" && span.endId === clampedAt,
        );

        if (idx === -1) {
            delete state.tailClampedAt;

            return;
        }

        const span = state.providers[idx]!;
        let cursor: Cursor | undefined;
        let checked = 0;
        let foundEnd: number | undefined;

        do {
            callContext.abortSignal?.throwIfAborted();
            this.#stats.entryPageScans++;

            const page = await conversation.entries(
                {
                    minEntryId: span.startId as unknown as EntryId,
                    maxEntryId: clampedAt as unknown as EntryId,
                    order: "descending",
                },
                16,
                cursor,
                callContext,
            );

            for (const entry of page.items) {
                checked++;

                if (
                    entry.kind !== "pi.system" &&
                    entry.kind !== "pi.compaction" &&
                    entry.model !== undefined &&
                    assistantProviderOf(entry.model) === span.provider
                ) {
                    foundEnd = Number(entry.id);
                    break;
                }

                if (checked >= MAX_TOOL_CALL_BACKTRACK) {
                    break;
                }
            }

            cursor =
                foundEnd !== undefined || checked >= MAX_TOOL_CALL_BACKTRACK
                    ? undefined
                    : page.next;
        } while (cursor !== undefined);

        if (foundEnd !== undefined) {
            span.endId = foundEnd;
            delete state.tailClampedAt;
        }
    }

    /**
     * Resolve exact conservative provider attribution for one entry at `<= snapshotTail`.
     * - Assistant entries carry their own effective provider.
     * - Tool results inherit their calling assistant's provider (checking `switchCalls`, else bounded
     *   backward seek in multi-provider histories, else failing conservatively if another provider existed).
     * - User/shell turns inherit `nextAssistant` in their compaction epoch, else `prevAssistant`, else `currentProvider`.
     */
    async #resolveEntryProvider(
        id: ConversationId,
        conversation: Conversation,
        entry: EntryRecord,
        effectiveMessages: readonly Message[],
        state: RecallIndexState,
        editMap: ReadonlyMap<number, RecallEditRef>,
        editEntryCache: Map<number, EntryRecord | null>,
        effectiveResetId: number,
        snapshotTail: number,
        currentProvider: string | undefined,
        callContext: typeof background,
    ): Promise<string | undefined> {
        const ownAssistantProvider =
            entry.kind === "pi.system" || entry.kind === "pi.compaction"
                ? undefined
                : assistantProviderOf(effectiveMessages);

        if (ownAssistantProvider !== undefined) {
            return ownAssistantProvider;
        }

        const entryId = Number(entry.id);
        const distinct = distinctProvidersAt(state.providers, snapshotTail);

        // Fast O(1) path when at most one provider ever answered in `(effectiveResetId, snapshotTail]`,
        // unless a `replace` edit introduced another provider.
        const hasReplaceEdit = [...editMap.values()].some((ref) => ref.action === "replace");
        const { prevAssistant, nextAssistant } = lookupAdjacentProviders(
            state.providers,
            editMap,
            entryId,
            snapshotTail,
        );

        const resultCallId =
            entry.kind === "pi.system" || entry.kind === "pi.compaction"
                ? undefined
                : toolResultCallIdOf(effectiveMessages);

        if (resultCallId !== undefined) {
            if (distinct.size <= 1 && !hasReplaceEdit) {
                return prevAssistant ?? nextAssistant ?? currentProvider;
            }

            // Check indexed call providers first (newest matching call <= entryId, skipping omitted assistants).
            if (state.switchCalls !== undefined) {
                for (let i = state.switchCalls.length - 1; i >= 0; i--) {
                    const call = state.switchCalls[i]!;

                    if (
                        call.callId === resultCallId &&
                        call.entryId < entryId &&
                        call.entryId > effectiveResetId &&
                        editMap.get(call.entryId)?.action !== "omit"
                    ) {
                        const editRef = editMap.get(call.entryId);

                        if (editRef?.action === "replace") {
                            const rep = await this.#lookupReplacementEdit(
                                id,
                                editRef,
                                editEntryCache,
                                callContext,
                            );

                            if (rep?.action === "replace") {
                                const repProv = assistantProviderOf(rep.messages);

                                if (repProv !== undefined) {
                                    return repProv;
                                }
                            }
                        } else {
                            return call.provider;
                        }
                    }
                }
            }

            // Bounded backward seek to locate the calling assistant in multi-provider histories.
            let cursor: Cursor | undefined;
            let backtracked = 0;

            do {
                callContext.abortSignal?.throwIfAborted();
                this.#stats.entryPageScans++;

                const page = await conversation.entries(
                    {
                        minEntryId: (effectiveResetId + 1) as unknown as EntryId,
                        maxEntryId: (entryId - 1) as unknown as EntryId,
                        order: "descending",
                    },
                    32,
                    cursor,
                    callContext,
                );

                for (const candidate of page.items) {
                    backtracked++;
                    const cid = Number(candidate.id);
                    const cEditRef = editMap.get(cid);

                    if (cEditRef?.action === "omit") {
                        continue;
                    }

                    const cEdit =
                        cEditRef?.action === "replace"
                            ? await this.#lookupReplacementEdit(
                                  id,
                                  cEditRef,
                                  editEntryCache,
                                  callContext,
                              )
                            : undefined;
                    const msgs =
                        cEdit?.action === "replace" ? cEdit.messages : (candidate.model ?? []);
                    const prov =
                        candidate.kind === "pi.system" || candidate.kind === "pi.compaction"
                            ? undefined
                            : assistantProviderOf(msgs);

                    if (prov !== undefined && assistantToolCallIds(msgs).includes(resultCallId)) {
                        return prov;
                    }

                    if (backtracked >= MAX_TOOL_CALL_BACKTRACK) {
                        break;
                    }
                }

                cursor = backtracked >= MAX_TOOL_CALL_BACKTRACK ? undefined : page.next;
            } while (cursor !== undefined);

            // Conservative fallback: if another provider existed before this toolResult and the calling
            // assistant was beyond backtrack distance, report the foreign provider rather than leaking.
            if (currentProvider !== undefined) {
                for (const p of distinct) {
                    if (p !== currentProvider) {
                        return prevAssistant ?? p;
                    }
                }
            }

            return prevAssistant ?? nextAssistant ?? currentProvider;
        }

        // User/shell turn: check if an edit omitted or replaced an adjacent assistant boundary.
        if (hasReplaceEdit || this.#hasAssistantOmitNear(state.providers, editMap, entryId)) {
            const local = await this.#resolveLocalBoundaryProviders(
                id,
                conversation,
                entryId,
                effectiveResetId,
                snapshotTail,
                editMap,
                editEntryCache,
                callContext,
            );

            if (local.nextFound || local.prevFound) {
                return (
                    (local.nextFound ? local.nextProvider : nextAssistant) ??
                    (local.prevFound ? local.prevProvider : prevAssistant) ??
                    currentProvider
                );
            }
        }

        return nextAssistant ?? prevAssistant ?? currentProvider;
    }

    #hasAssistantOmitNear(
        spans: readonly RecallProviderSpan[],
        editMap: ReadonlyMap<number, RecallEditRef>,
        entryId: number,
    ): boolean {
        for (const span of spans) {
            if (span.provider === "") {
                continue;
            }

            if (
                (editMap.get(span.startId)?.action === "omit" ||
                    editMap.get(span.endId)?.action === "omit") &&
                Math.abs(span.startId - entryId) <= MAX_TOOL_CALL_BACKTRACK
            ) {
                return true;
            }
        }

        return false;
    }

    async #resolveLocalBoundaryProviders(
        id: ConversationId,
        conversation: Conversation,
        entryId: number,
        effectiveResetId: number,
        snapshotTail: number,
        editMap: ReadonlyMap<number, RecallEditRef>,
        editEntryCache: Map<number, EntryRecord | null>,
        callContext: typeof background,
    ): Promise<{
        prevFound: boolean;
        prevProvider: string | undefined;
        nextFound: boolean;
        nextProvider: string | undefined;
    }> {
        let nextFound = false;
        let nextProvider: string | undefined;
        let prevFound = false;
        let prevProvider: string | undefined;

        if (entryId < snapshotTail) {
            this.#stats.entryPageScans++;
            const fwd = await conversation.entries(
                {
                    minEntryId: (entryId + 1) as unknown as EntryId,
                    maxEntryId: snapshotTail as unknown as EntryId,
                    order: "ascending",
                },
                32,
                undefined,
                callContext,
            );

            for (const candidate of fwd.items) {
                const cid = Number(candidate.id);
                const cEditRef = editMap.get(cid);

                if (cEditRef?.action === "omit") {
                    continue;
                }

                if (candidate.kind === "pi.compaction") {
                    nextFound = true;
                    nextProvider = undefined;
                    break;
                }

                const cEdit =
                    cEditRef?.action === "replace"
                        ? await this.#lookupReplacementEdit(
                              id,
                              cEditRef,
                              editEntryCache,
                              callContext,
                          )
                        : undefined;
                const msgs = cEdit?.action === "replace" ? cEdit.messages : (candidate.model ?? []);
                const prov = candidate.kind === "pi.system" ? undefined : assistantProviderOf(msgs);

                if (prov !== undefined) {
                    nextFound = true;
                    nextProvider = prov;
                    break;
                }
            }
        }

        if (entryId > effectiveResetId + 1) {
            this.#stats.entryPageScans++;
            const back = await conversation.entries(
                {
                    minEntryId: (effectiveResetId + 1) as unknown as EntryId,
                    maxEntryId: (entryId - 1) as unknown as EntryId,
                    order: "descending",
                },
                32,
                undefined,
                callContext,
            );

            for (const candidate of back.items) {
                const cid = Number(candidate.id);
                const cEditRef = editMap.get(cid);

                if (cEditRef?.action === "omit") {
                    continue;
                }

                const cEdit =
                    cEditRef?.action === "replace"
                        ? await this.#lookupReplacementEdit(
                              id,
                              cEditRef,
                              editEntryCache,
                              callContext,
                          )
                        : undefined;
                const msgs = cEdit?.action === "replace" ? cEdit.messages : (candidate.model ?? []);
                const prov =
                    candidate.kind === "pi.system" || candidate.kind === "pi.compaction"
                        ? undefined
                        : assistantProviderOf(msgs);

                if (prov !== undefined) {
                    prevFound = true;
                    prevProvider = prov;
                    break;
                }
            }
        }

        return { prevFound, prevProvider, nextFound, nextProvider };
    }

    #assertAuthorized(id: ConversationId, signal?: AbortSignal): void {
        signal?.throwIfAborted();

        if (!this.enabled()) {
            throw new Error("Transcript recall is turned off.");
        }

        if (this.#app.pip.ownerOf(id) !== undefined) {
            throw new Error("Transcript recall is not available in PiP.");
        }

        if (this.#app.parentOf(id) !== undefined) {
            throw new Error("Transcript recall is only available in ordinary parent sessions.");
        }

        const by = this.#app.attribution.requesterOf(id);

        if (
            this.#app.sessionMeta(this.#app.rootOf(id)) === undefined ||
            by === undefined ||
            this.#app.steeringUser(id, by) === undefined
        ) {
            throw new Error(
                "Transcript recall requires an authorized steering user in this session.",
            );
        }
    }

    #budgetFor(id: ConversationId, turnKey: string | undefined): TurnBudget {
        const key = `${String(id)}:${turnKey ?? "default"}`;
        const existing = this.#budgets.get(key);

        if (existing !== undefined) {
            this.#budgets.delete(key);
            this.#budgets.set(key, existing);

            return existing;
        }

        if (this.#budgets.size >= MAX_BUDGET_KEYS) {
            const oldest = this.#budgets.keys().next().value;

            if (oldest !== undefined) {
                this.#budgets.delete(oldest);
            }
        }

        const created: TurnBudget = { calls: 0, chars: 0 };

        this.#budgets.set(key, created);

        return created;
    }

    #reserveCall(id: ConversationId, turnKey: string | undefined): TurnBudget {
        const budget = this.#budgetFor(id, turnKey);

        if (budget.calls >= RECALL_MAX_CALLS_PER_TURN) {
            throw new Error(
                `Per-turn transcript recall call limit (${String(RECALL_MAX_CALLS_PER_TURN)}) reached. Continue with what you already recalled or verify live state directly.`,
            );
        }

        if (RECALL_MAX_CHARS_PER_TURN - budget.chars < MIN_RESPONSE_BUDGET) {
            throw new Error(
                `Per-turn transcript recall character budget (${String(RECALL_MAX_CHARS_PER_TURN)}) reached. Continue with what you already recalled or verify live state directly.`,
            );
        }

        budget.calls += 1;

        return budget;
    }

    #normalizeEntry(
        id: ConversationId,
        entry: EntryRecord,
        edit: ContextEdit | undefined,
        entryProvider: string | undefined,
        currentProvider: string | undefined,
        crossProvider: boolean,
        redact: boolean,
    ): NormalizedEntry | undefined {
        if (edit?.action === "omit") {
            return undefined;
        }

        if (!isCitableEntry(entry)) {
            return undefined;
        }

        const effectiveMessages = edit?.action === "replace" ? edit.messages : (entry.model ?? []);

        if (effectiveMessages.length === 0) {
            return undefined;
        }

        const redactText = redact
            ? (value: string) => this.#app.hidden.replace(value, id)
            : (value: string) => value;

        let role: RecallRole | undefined;
        let toolName: string | undefined;
        let authorAtTime: string | undefined;
        let at: number | undefined;
        const segments: string[] = [];

        for (const message of effectiveMessages) {
            if (!isCitableEntry(entry, message)) {
                continue;
            }

            if (message.role === "user") {
                const raw = extractTextAndImages(message.content);

                if (raw.trim() === "") {
                    continue;
                }

                let body = raw;
                const from = FROM_PREFIX.exec(body);

                if (from !== null) {
                    if (authorAtTime === undefined) {
                        authorAtTime = from[1]!;
                    }

                    body = body.slice(from[0].length);
                }

                body = body.replace(LINE_FROM_PREFIX, "$1[quoted-from: $2]");

                if (role === undefined) {
                    role = "user";
                }

                if (at === undefined && typeof message.timestamp === "number") {
                    at = message.timestamp;
                }

                segments.push(body);
            } else if (message.role === "assistant") {
                const body = extractAssistantText(message.content, redactText).replace(
                    LINE_FROM_PREFIX,
                    "$1[quoted-from: $2]",
                );

                if (body.trim() === "") {
                    continue;
                }

                if (role === undefined) {
                    role = "assistant";
                }

                if (at === undefined && typeof message.timestamp === "number") {
                    at = message.timestamp;
                }

                segments.push(body);
            } else if (message.role === "toolResult") {
                const body = extractTextAndImages(message.content).replace(
                    LINE_FROM_PREFIX,
                    "$1[quoted-from: $2]",
                );

                if (role === undefined) {
                    role = "toolResult";
                }

                if (toolName === undefined) {
                    toolName = message.toolName || "tool";
                }

                if (at === undefined && typeof message.timestamp === "number") {
                    at = message.timestamp;
                }

                segments.push(body);
            }
        }

        if (role === undefined || segments.length === 0) {
            return undefined;
        }

        const joined = segments.join("\n\n");
        const text = redactText(joined);
        const safeAuthor = authorAtTime === undefined ? undefined : redactText(authorAtTime);
        const safeTool = toolName === undefined ? undefined : redactText(toolName);
        const { clipped, reason: clipReason } = detectClippedSource(entry, text);
        const providerWithheld =
            !crossProvider &&
            currentProvider !== undefined &&
            entryProvider !== undefined &&
            entryProvider !== currentProvider;

        return {
            entryId: Number(entry.id),
            role,
            text,
            ...(safeTool === undefined ? {} : { toolName: safeTool }),
            ...(safeAuthor === undefined ? {} : { authorAtTime: safeAuthor }),
            ...(at !== undefined && Number.isFinite(at) && at > 0 ? { at } : {}),
            clipped,
            ...(clipReason === undefined ? {} : { clipReason }),
            containedFencedExternalData: FENCED_EXTERNAL_DATA_RE.test(text),
            ...(entryProvider === undefined ? {} : { providerAtTime: entryProvider }),
            providerWithheld,
        };
    }

    #incompleteSearchResult(
        id: ConversationId,
        signal: AbortSignal | undefined,
        budget: TurnBudget,
        params: {
            readonly query: string;
            readonly mode: RecallSearchMode;
            readonly role: RecallSearchRole;
            readonly beforeEntryId: number | undefined;
            readonly pageCeiling: number;
            readonly controlTail: number;
            readonly indexResult: ControlIndexResult;
        },
    ): TranscriptSearchResult {
        this.#assertAuthorized(id, signal);
        const { query, mode, role, beforeEntryId, pageCeiling, controlTail, indexResult } = params;

        if (indexResult.limitExceeded === true) {
            const limitReason = indexResult.limitReason ?? "control_metadata";
            const headerParts = [
                `Search query=${JSON.stringify(query)}`,
                `mode=${mode}`,
                `role=${role}`,
                "shown=0/0",
                "limitExceeded=true",
                `limitReason=${limitReason}`,
                `snapshotEntryId=${String(pageCeiling)}`,
            ];
            const inner = `${headerParts.join(" | ")}\n\nTranscript recall is unavailable for this session epoch because its control metadata reached the supported safety ceiling (${formatLimitReason(limitReason)}). Retrying will not advance indexing; do not loop. Recall resumes automatically after a session reset, or verify live state directly.`;
            const text = wrapEvidence(inner);

            budget.chars += text.length;

            return {
                text,
                details: {
                    kind: "transcript_search",
                    query,
                    mode,
                    role,
                    totalHits: 0,
                    limitExceeded: true,
                    limitReason,
                    snapshotEntryId: pageCeiling,
                    hits: [],
                },
            };
        }

        const headerParts = [
            `Search query=${JSON.stringify(query)}`,
            `mode=${mode}`,
            `role=${role}`,
            "shown=0/0",
            "truncated=true",
            "indexingInProgress=true",
            `indexedThrough=e#${String(indexResult.indexedThrough)}`,
            `snapshotEntryId=${String(pageCeiling)}`,
        ];

        if (beforeEntryId !== undefined) {
            headerParts.push(`nextBeforeEntryId=${String(beforeEntryId)}`);
        }

        const inner = `${headerParts.join(" | ")}\n\nHistorical control metadata is still being indexed across a large unindexed gap (through e#${String(indexResult.indexedThrough)} of e#${String(controlTail)}). Call transcript_search again with the same parameters and snapshotEntryId=${String(pageCeiling)} to continue.`;
        const text = wrapEvidence(inner);

        budget.chars += text.length;

        return {
            text,
            details: {
                kind: "transcript_search",
                query,
                mode,
                role,
                totalHits: 0,
                truncated: true,
                indexingInProgress: true,
                indexedThrough: indexResult.indexedThrough,
                snapshotEntryId: pageCeiling,
                ...(beforeEntryId === undefined ? {} : { nextBeforeEntryId: beforeEntryId }),
                hits: [],
            },
        };
    }

    #incompleteReadResult(
        id: ConversationId,
        signal: AbortSignal | undefined,
        budget: TurnBudget,
        params: {
            readonly targetEntryId: number;
            readonly controlTail: number;
            readonly indexResult: ControlIndexResult;
        },
    ): TranscriptReadResult {
        this.#assertAuthorized(id, signal);
        const { targetEntryId, controlTail, indexResult } = params;

        if (indexResult.limitExceeded === true) {
            const limitReason = indexResult.limitReason ?? "control_metadata";
            const message = wrapEvidence(
                `--- e#${String(targetEntryId)} [unsupported control limit] ---\nstatus=limit_exceeded | limitReason=${limitReason} | snapshotEntryId=${String(controlTail)}\nTranscript recall is unavailable for this session epoch because its control metadata reached the supported safety ceiling (${formatLimitReason(limitReason)}). Retrying will not advance verification; do not loop. Recall resumes automatically after a session reset, or verify live state directly.`,
            );

            budget.chars += message.length;

            return {
                text: message,
                details: {
                    kind: "transcript_read",
                    targetEntryId,
                    limitExceeded: true,
                    limitReason,
                    snapshotEntryId: controlTail,
                    entries: [],
                },
            };
        }

        const message = wrapEvidence(
            `--- e#${String(targetEntryId)} [indexing in progress] ---\nstatus=incomplete | indexedThrough=e#${String(indexResult.indexedThrough)} | snapshotEntryId=${String(controlTail)}\nHistorical control metadata (resets, edits, provider boundaries) is still being indexed across a large unindexed gap. Call transcript_read({ entryId: ${String(targetEntryId)} }) again to continue verification.`,
        );

        budget.chars += message.length;

        return {
            text: message,
            details: {
                kind: "transcript_read",
                targetEntryId,
                incomplete: true,
                indexedThrough: indexResult.indexedThrough,
                snapshotEntryId: controlTail,
                entries: [],
            },
        };
    }

    async search(
        id: ConversationId,
        request: TranscriptSearchRequest,
        meta?: RecallCallMeta,
    ): Promise<TranscriptSearchResult> {
        const signal = meta?.signal;

        this.#assertAuthorized(id, signal);

        if (typeof request?.query !== "string") {
            throw new Error("query must be a non-empty string.");
        }

        const query = request.query.trim();

        if (query.length === 0) {
            throw new Error("query must not be empty.");
        }

        if (query.length > RECALL_MAX_QUERY_CHARS) {
            throw new Error(`query must be at most ${String(RECALL_MAX_QUERY_CHARS)} characters.`);
        }

        const mode: RecallSearchMode = request.mode ?? "keywords";

        if (mode !== "keywords" && mode !== "substring") {
            throw new Error('mode must be "keywords" or "substring".');
        }

        const role: RecallSearchRole = request.role ?? "all";

        if (role !== "all" && role !== "user" && role !== "assistant" && role !== "toolResult") {
            throw new Error('role must be "all", "user", "assistant", or "toolResult".');
        }

        let beforeEntryId: number | undefined;

        if (request.beforeEntryId !== undefined) {
            if (!Number.isSafeInteger(request.beforeEntryId) || request.beforeEntryId < 1) {
                throw new Error("beforeEntryId must be a positive integer.");
            }

            beforeEntryId = request.beforeEntryId;
        }

        let afterEntryId: number | undefined;

        if (request.afterEntryId !== undefined) {
            if (!Number.isSafeInteger(request.afterEntryId) || request.afterEntryId < 0) {
                throw new Error("afterEntryId must be a non-negative integer.");
            }

            afterEntryId = request.afterEntryId;
        }

        let requestedSnapshot: number | undefined;

        if (request.snapshotEntryId !== undefined) {
            if (!Number.isSafeInteger(request.snapshotEntryId) || request.snapshotEntryId < 1) {
                throw new Error("snapshotEntryId must be a positive integer.");
            }

            requestedSnapshot = request.snapshotEntryId;
        }

        let limit = RECALL_DEFAULT_SEARCH_LIMIT;

        if (request.limit !== undefined) {
            if (typeof request.limit !== "number" || !Number.isFinite(request.limit)) {
                throw new Error("limit must be a finite number.");
            }

            limit = Math.max(1, Math.min(RECALL_MAX_SEARCH_LIMIT, Math.trunc(request.limit)));
        }

        const needle = query.toLowerCase();
        const keywords =
            mode === "keywords"
                ? [...new Set(needle.split(/\s+/).filter(Boolean))].slice(0, RECALL_MAX_KEYWORDS)
                : [];

        const budget = this.#reserveCall(id, meta?.turnKey);

        this.#app.secrets.sync();

        const callContext = signal === undefined ? background : withAbortSignal(signal, background);
        const conversation = await this.#app.conversation(id);
        const liveTail = await this.#captureSnapshotTail(conversation, undefined, callContext);

        if (liveTail === 0) {
            this.#assertAuthorized(id, signal);
            const inner = `Search query=${JSON.stringify(query)} | mode=${mode} | role=${role} | shown=0/0\n\nNo matching entries found.`;
            const text = wrapEvidence(inner);

            budget.chars += text.length;

            return {
                text,
                details: {
                    kind: "transcript_search",
                    query,
                    mode,
                    role,
                    totalHits: 0,
                    hits: [],
                },
            };
        }

        // Keep the caller's historical paging ceiling (`pageCeiling`), while ALWAYS building
        // reset, edit, and provider controls against the current committed tail (`liveTail`).
        const pageCeiling =
            requestedSnapshot === undefined ? liveTail : Math.min(requestedSnapshot, liveTail);
        let controlTail = liveTail;
        const headInfo = await this.#scanHeadMarkers(id, controlTail, callContext);
        let indexResult = await this.#ensureControlIndex(
            id,
            conversation,
            controlTail,
            headInfo,
            callContext,
        );

        // If a cold unindexed legacy gap could not finish indexing in one bounded step, or if this
        // epoch hit a permanent control-metadata ceiling, fail closed honestly instead of claiming
        // "No matching entries found."
        if (!indexResult.complete) {
            return this.#incompleteSearchResult(id, signal, budget, {
                query,
                mode,
                role,
                beforeEntryId,
                pageCeiling,
                controlTail,
                indexResult,
            });
        }

        let editMap = effectiveEditMapAt(indexResult.state.edits, controlTail);
        const editEntryCache = new Map<number, EntryRecord | null>();
        const minId = Math.max(
            indexResult.effectiveResetId + 1,
            afterEntryId === undefined ? 1 : afterEntryId + 1,
        );
        const maxId =
            beforeEntryId === undefined ? pageCeiling : Math.min(pageCeiling, beforeEntryId - 1);

        const initialProvider = (await this.#app.agentState(id))?.model?.provider;
        let scannedCandidates: NormalizedEntry[] = [];
        let scannedEntries = 0;
        let scannedChars = 0;
        let truncatedByScan = false;
        let lastScannedEntryId: number | undefined;

        if (maxId >= minId) {
            let cursor: Cursor | undefined;
            let stop = false;

            do {
                signal?.throwIfAborted();
                this.#stats.entryPageScans++;

                const page = await conversation.entries(
                    {
                        minEntryId: minId as unknown as EntryId,
                        maxEntryId: maxId as unknown as EntryId,
                        order: "descending",
                    },
                    RECALL_SCAN_PAGE_SIZE,
                    cursor,
                    callContext,
                );

                for (const entry of page.items) {
                    const entryId = Number(entry.id);

                    if (entry.kind === "pi.reset") {
                        stop = true;
                        break;
                    }

                    const editRef = editMap.get(entryId);
                    const edit =
                        editRef === undefined
                            ? undefined
                            : await this.#lookupReplacementEdit(
                                  id,
                                  editRef,
                                  editEntryCache,
                                  callContext,
                              );
                    const effectiveMessages =
                        edit?.action === "omit"
                            ? []
                            : edit?.action === "replace"
                              ? edit.messages
                              : (entry.model ?? []);
                    const entryChars = rawEntryChars(effectiveMessages);

                    if (
                        scannedEntries >= RECALL_MAX_SCAN_ENTRIES ||
                        (scannedEntries > 0 && scannedChars + entryChars > RECALL_MAX_SCAN_CHARS)
                    ) {
                        truncatedByScan = true;
                        stop = true;
                        break;
                    }

                    scannedEntries++;
                    scannedChars += entryChars;
                    this.#stats.entriesScanned++;
                    lastScannedEntryId = entryId;

                    const normalized = this.#normalizeEntry(
                        id,
                        entry,
                        edit,
                        undefined,
                        initialProvider,
                        true,
                        true,
                    );

                    if (normalized === undefined) {
                        continue;
                    }

                    const entryProvider = await this.#resolveEntryProvider(
                        id,
                        conversation,
                        entry,
                        effectiveMessages,
                        indexResult.state,
                        editMap,
                        editEntryCache,
                        indexResult.effectiveResetId,
                        controlTail,
                        initialProvider,
                        callContext,
                    );

                    scannedCandidates.push({
                        ...normalized,
                        ...(entryProvider === undefined ? {} : { providerAtTime: entryProvider }),
                    });
                }

                cursor = stop ? undefined : page.next;

                if (cursor !== undefined) {
                    await yieldToEventLoop();
                }
            } while (cursor !== undefined);
        }

        // Re-check current committed controls (reset, omit/replace, provider spans) in case a commit
        // landed while awaiting scan I/O.
        const postLiveTail = await this.#captureSnapshotTail(conversation, undefined, callContext);

        if (postLiveTail > controlTail) {
            const postHead = await this.#scanHeadMarkers(id, postLiveTail, callContext);
            const postIndex = await this.#ensureControlIndex(
                id,
                conversation,
                postLiveTail,
                postHead,
                callContext,
            );

            if (!postIndex.complete) {
                return this.#incompleteSearchResult(id, signal, budget, {
                    query,
                    mode,
                    role,
                    beforeEntryId,
                    pageCeiling,
                    controlTail: postLiveTail,
                    indexResult: postIndex,
                });
            }

            const prevEditMap = editMap;
            const prevProvidersLen = indexResult.state.providers.length;

            controlTail = postLiveTail;
            indexResult = postIndex;
            editMap = effectiveEditMapAt(postIndex.state.edits, controlTail);
            const providersChanged = postIndex.state.providers.length !== prevProvidersLen;
            const editsChanged =
                editMap.size !== prevEditMap.size ||
                [...editMap.values()].some((ref) => ref.editEntryId > liveTail);
            const refreshed: NormalizedEntry[] = [];

            for (const candidate of scannedCandidates) {
                if (candidate.entryId <= indexResult.effectiveResetId) {
                    continue;
                }

                const prevRef = prevEditMap.get(candidate.entryId);
                const postRef = editMap.get(candidate.entryId);

                if (postRef?.action === "omit") {
                    continue;
                }

                const candidateEditChanged =
                    postRef?.editEntryId !== prevRef?.editEntryId ||
                    postRef?.editIndex !== prevRef?.editIndex;

                if (candidateEditChanged || providersChanged || editsChanged) {
                    const freshEntry = await this.#lookupVisibleEntry(
                        id,
                        candidate.entryId,
                        callContext,
                    );

                    if (freshEntry === undefined) {
                        continue;
                    }

                    const freshEdit =
                        postRef === undefined
                            ? undefined
                            : await this.#lookupReplacementEdit(
                                  id,
                                  postRef,
                                  editEntryCache,
                                  callContext,
                              );
                    const freshMessages =
                        freshEdit?.action === "replace"
                            ? freshEdit.messages
                            : (freshEntry.model ?? []);
                    const freshNormalized = this.#normalizeEntry(
                        id,
                        freshEntry,
                        freshEdit,
                        undefined,
                        initialProvider,
                        true,
                        true,
                    );

                    if (freshNormalized === undefined) {
                        continue;
                    }

                    const freshProvider = await this.#resolveEntryProvider(
                        id,
                        conversation,
                        freshEntry,
                        freshMessages,
                        indexResult.state,
                        editMap,
                        editEntryCache,
                        indexResult.effectiveResetId,
                        controlTail,
                        initialProvider,
                        callContext,
                    );

                    refreshed.push({
                        ...freshNormalized,
                        ...(freshProvider === undefined ? {} : { providerAtTime: freshProvider }),
                    });
                } else {
                    refreshed.push(candidate);
                }
            }

            scannedCandidates = refreshed;
        }

        // Re-check current controls (auth, provider, cross-provider setting, secrets) after awaiting I/O.
        const currentProvider = (await this.#app.agentState(id))?.model?.provider;

        this.#app.secrets.sync();
        this.#assertAuthorized(id, signal);
        const crossProvider = this.crossProviderEnabled();

        const matchText = (text: string): number => {
            const lower = text.toLowerCase();

            if (mode === "substring") {
                return lower.indexOf(needle);
            }

            let earliest = -1;

            for (const term of keywords) {
                const pos = lower.indexOf(term);

                if (pos === -1) {
                    return -1;
                }

                if (earliest === -1 || pos < earliest) {
                    earliest = pos;
                }
            }

            return earliest;
        };

        let sawProviderWithheld = false;
        let totalHits = 0;
        // Collect eligible hits in strict descending entryId order so forward `beforeEntryId`
        // pagination reaches every eligible hit exactly once with zero skips.
        const selected: TranscriptSearchHit[] = [];

        for (const normalized of scannedCandidates) {
            const entryProvider = normalized.providerAtTime;
            const providerWithheld =
                !crossProvider &&
                currentProvider !== undefined &&
                entryProvider !== undefined &&
                entryProvider !== currentProvider;

            if (providerWithheld) {
                sawProviderWithheld = true;
                continue;
            }

            if (role !== "all" && normalized.role !== role) {
                continue;
            }

            // Re-apply latest hidden values in case a secret was registered while awaiting I/O.
            const freshText = this.#app.hidden.replace(normalized.text, id);
            const matchPos = matchText(freshText);

            if (matchPos === -1) {
                continue;
            }

            totalHits++;

            if (selected.length < limit) {
                selected.push({
                    entryId: normalized.entryId,
                    role: normalized.role,
                    ...(normalized.toolName === undefined
                        ? {}
                        : { toolName: this.#app.hidden.replace(normalized.toolName, id) }),
                    ...(normalized.authorAtTime === undefined
                        ? {}
                        : { authorAtTime: this.#app.hidden.replace(normalized.authorAtTime, id) }),
                    ...(normalized.at === undefined ? {} : { at: normalized.at }),
                    snippet: buildSnippet(freshText, matchPos, RECALL_MAX_SNIPPET_CHARS),
                    ...(normalized.clipped ? { clipped: true } : {}),
                    ...(normalized.clipReason === undefined
                        ? {}
                        : { clipReason: normalized.clipReason }),
                });
            }
        }

        const remainingBudget = RECALL_MAX_CHARS_PER_TURN - budget.chars;

        if (remainingBudget < MIN_RESPONSE_BUDGET) {
            throw new Error(
                `Per-turn transcript recall character budget (${String(RECALL_MAX_CHARS_PER_TURN)}) reached. Continue with what you already recalled or verify live state directly.`,
            );
        }

        const maxResponseChars = Math.min(RECALL_MAX_SEARCH_RESPONSE_CHARS, remainingBudget);
        const maxInnerChars = Math.max(64, maxResponseChars - EVIDENCE_OVERHEAD);
        const effectiveMinId = Math.max(minId, indexResult.effectiveResetId + 1);
        const scanContinuation =
            truncatedByScan &&
            lastScannedEntryId !== undefined &&
            lastScannedEntryId > effectiveMinId
                ? lastScannedEntryId
                : undefined;

        const buildHeader = (shownCount: number, isTruncated: boolean, nextBefore?: number) => {
            const headerParts = [
                `Search query=${JSON.stringify(query)}`,
                `mode=${mode}`,
                `role=${role}`,
                `shown=${String(shownCount)}/${String(totalHits)}`,
            ];

            if (isTruncated) {
                headerParts.push("truncated=true");
            }

            if (nextBefore !== undefined) {
                headerParts.push(`nextBeforeEntryId=${String(nextBefore)}`);
                headerParts.push(`snapshotEntryId=${String(pageCeiling)}`);
            }

            if (sawProviderWithheld) {
                headerParts.push(
                    "providerWithheld=true (earlier-provider turns withheld while cross-provider recall is off)",
                );
            }

            return headerParts.join(" | ");
        };

        const included: TranscriptSearchHit[] = [];
        const hitLines: string[] = [];

        for (const hit of selected) {
            const line = formatSearchHitLine(hit);
            const shown = included.length + 1;
            const hasMoreInScan = shown < totalHits;
            const candidateTruncated = hasMoreInScan || scanContinuation !== undefined;
            const candidateNextBefore = hasMoreInScan ? hit.entryId : scanContinuation;
            const candidateHeader = buildHeader(shown, candidateTruncated, candidateNextBefore);
            const candidateInner =
                hitLines.length === 0
                    ? `${candidateHeader}\n\n${line}`
                    : `${candidateHeader}\n\n${hitLines.join("\n")}\n${line}`;

            if (defang(candidateInner).length > maxInnerChars) {
                break;
            }

            included.push(hit);
            hitLines.push(line);
        }

        if (totalHits > 0 && included.length === 0) {
            throw new Error(
                `Per-turn transcript recall character budget (${String(RECALL_MAX_CHARS_PER_TURN)}) reached. Continue with what you already recalled or verify live state directly.`,
            );
        }

        const hasMoreInScan = included.length < totalHits;
        const nextBeforeEntryId = hasMoreInScan ? included.at(-1)!.entryId : scanContinuation;
        const truncated = hasMoreInScan || scanContinuation !== undefined;

        const finalHeader = buildHeader(included.length, truncated, nextBeforeEntryId);
        let inner =
            hitLines.length === 0
                ? `${finalHeader}\n\nNo matching entries found.`
                : `${finalHeader}\n\n${hitLines.join("\n")}`;

        if (defang(inner).length > maxInnerChars) {
            inner = fitDefanged(inner, maxInnerChars);
        }

        const text = wrapEvidence(inner);

        budget.chars += text.length;

        return {
            text,
            details: {
                kind: "transcript_search",
                query,
                mode,
                role,
                totalHits,
                ...(truncated ? { truncated: true } : {}),
                ...(nextBeforeEntryId === undefined ? {} : { nextBeforeEntryId }),
                snapshotEntryId: pageCeiling,
                ...(sawProviderWithheld ? { providerWithheld: true } : {}),
                hits: included.map((hit) => ({
                    entryId: hit.entryId,
                    role: hit.role,
                    ...(hit.toolName === undefined ? {} : { toolName: hit.toolName }),
                    ...(hit.at === undefined ? {} : { at: hit.at }),
                    snippet: hit.snippet,
                    ...(hit.clipped === true ? { clipped: true } : {}),
                })),
            },
        };
    }

    async read(
        id: ConversationId,
        request: TranscriptReadRequest,
        meta?: RecallCallMeta,
    ): Promise<TranscriptReadResult> {
        const signal = meta?.signal;

        this.#assertAuthorized(id, signal);

        if (
            typeof request?.entryId !== "number" ||
            !Number.isSafeInteger(request.entryId) ||
            request.entryId < 1
        ) {
            throw new Error("Entry not found.");
        }

        const targetEntryId = request.entryId;

        let before = 1;

        if (request.before !== undefined) {
            if (typeof request.before !== "number" || !Number.isFinite(request.before)) {
                throw new Error("before must be a finite number.");
            }

            before = Math.max(0, Math.min(RECALL_MAX_WINDOW, Math.trunc(request.before)));
        }

        let after = 1;

        if (request.after !== undefined) {
            if (typeof request.after !== "number" || !Number.isFinite(request.after)) {
                throw new Error("after must be a finite number.");
            }

            after = Math.max(0, Math.min(RECALL_MAX_WINDOW, Math.trunc(request.after)));
        }

        let offset = 0;

        if (request.offset !== undefined) {
            if (
                typeof request.offset !== "number" ||
                !Number.isFinite(request.offset) ||
                request.offset < 0
            ) {
                throw new Error("offset must be a non-negative integer.");
            }

            offset = Math.trunc(request.offset);
        }

        let maxChars = RECALL_DEFAULT_READ_CHARS;

        if (request.maxChars !== undefined) {
            if (typeof request.maxChars !== "number" || !Number.isFinite(request.maxChars)) {
                throw new Error("maxChars must be a finite number.");
            }

            maxChars = Math.max(200, Math.min(RECALL_MAX_READ_CHARS, Math.trunc(request.maxChars)));
        }

        const budget = this.#reserveCall(id, meta?.turnKey);

        this.#app.secrets.sync();

        const callContext = signal === undefined ? background : withAbortSignal(signal, background);
        const conversation = await this.#app.conversation(id);
        const snapshotTail = await this.#captureSnapshotTail(conversation, undefined, callContext);

        if (snapshotTail === 0 || targetEntryId > snapshotTail) {
            this.#assertAuthorized(id, signal);

            throw new Error("Entry not found.");
        }

        // O(epochs) head-marker lookup proves `pi.reset` boundary without reading entry bodies/blobs.
        const headInfo = await this.#scanHeadMarkers(id, snapshotTail, callContext);

        if (headInfo.complete && targetEntryId <= headInfo.latestResetId) {
            this.#assertAuthorized(id, signal);

            throw new Error("Entry not found.");
        }

        // O(fork depth) direct lookup checks existence & fork lineage before any control catch-up.
        const targetEntry = await this.#lookupVisibleEntry(id, targetEntryId, callContext);

        if (targetEntry === undefined || !isCitableEntry(targetEntry)) {
            this.#assertAuthorized(id, signal);

            throw new Error("Entry not found.");
        }

        // Prove complete post-reset edit & provider boundaries through `snapshotTail`.
        const indexResult = await this.#ensureControlIndex(
            id,
            conversation,
            snapshotTail,
            headInfo,
            callContext,
        );

        if (!indexResult.complete) {
            return this.#incompleteReadResult(id, signal, budget, {
                targetEntryId,
                controlTail: snapshotTail,
                indexResult,
            });
        }

        if (targetEntryId <= indexResult.effectiveResetId) {
            this.#assertAuthorized(id, signal);

            throw new Error("Entry not found.");
        }

        const editMap = effectiveEditMapAt(indexResult.state.edits, snapshotTail);
        const editEntryCache = new Map<number, EntryRecord | null>();
        const targetEditRef = editMap.get(targetEntryId);

        if (targetEditRef?.action === "omit") {
            this.#assertAuthorized(id, signal);

            throw new Error("Entry not found.");
        }

        const targetEdit =
            targetEditRef === undefined
                ? undefined
                : await this.#lookupReplacementEdit(id, targetEditRef, editEntryCache, callContext);
        const targetEffectiveMessages =
            targetEdit?.action === "replace" ? targetEdit.messages : (targetEntry.model ?? []);
        const currentProvider = (await this.#app.agentState(id))?.model?.provider;

        this.#app.secrets.sync();
        this.#assertAuthorized(id, signal);
        const crossProvider = this.crossProviderEnabled();

        const targetProvider = await this.#resolveEntryProvider(
            id,
            conversation,
            targetEntry,
            targetEffectiveMessages,
            indexResult.state,
            editMap,
            editEntryCache,
            indexResult.effectiveResetId,
            snapshotTail,
            currentProvider,
            callContext,
        );

        let resolvedTarget = this.#normalizeEntry(
            id,
            targetEntry,
            targetEdit,
            targetProvider,
            currentProvider,
            crossProvider,
            true,
        );

        if (resolvedTarget === undefined) {
            this.#assertAuthorized(id, signal);

            throw new Error("Entry not found.");
        }

        if (resolvedTarget.providerWithheld) {
            this.#assertAuthorized(id, signal);
            budget.chars += PROVIDER_WITHHELD_MESSAGE.length;

            return {
                text: PROVIDER_WITHHELD_MESSAGE,
                details: {
                    kind: "transcript_read",
                    targetEntryId,
                    entries: [],
                },
            };
        }

        // Seek visible nearby `before` and `after` entries directly around `targetEntryId` (O(window)).
        let beforeBuffer: NormalizedEntry[] = [];
        let afterBuffer: NormalizedEntry[] = [];

        if (offset === 0 && before > 0 && targetEntryId > indexResult.effectiveResetId + 1) {
            let cursor: Cursor | undefined;
            let checked = 0;

            do {
                signal?.throwIfAborted();
                this.#stats.entryPageScans++;

                const page = await conversation.entries(
                    {
                        minEntryId: (indexResult.effectiveResetId + 1) as unknown as EntryId,
                        maxEntryId: (targetEntryId - 1) as unknown as EntryId,
                        order: "descending",
                    },
                    Math.max(16, before * 4),
                    cursor,
                    callContext,
                );

                for (const entry of page.items) {
                    checked++;
                    this.#stats.entriesScanned++;

                    if (entry.kind === "pi.reset" || checked > MAX_NEIGHBOR_SEEK_ENTRIES) {
                        cursor = undefined;
                        break;
                    }

                    const entryId = Number(entry.id);
                    const editRef = editMap.get(entryId);

                    if (editRef?.action === "omit") {
                        continue;
                    }

                    const edit =
                        editRef === undefined
                            ? undefined
                            : await this.#lookupReplacementEdit(
                                  id,
                                  editRef,
                                  editEntryCache,
                                  callContext,
                              );
                    const effectiveMessages =
                        edit?.action === "replace" ? edit.messages : (entry.model ?? []);
                    const prov = await this.#resolveEntryProvider(
                        id,
                        conversation,
                        entry,
                        effectiveMessages,
                        indexResult.state,
                        editMap,
                        editEntryCache,
                        indexResult.effectiveResetId,
                        snapshotTail,
                        currentProvider,
                        callContext,
                    );
                    const normalized = this.#normalizeEntry(
                        id,
                        entry,
                        edit,
                        prov,
                        currentProvider,
                        crossProvider,
                        true,
                    );

                    if (normalized !== undefined && !normalized.providerWithheld) {
                        beforeBuffer.push(normalized);

                        if (beforeBuffer.length >= before) {
                            break;
                        }
                    }
                }

                cursor =
                    beforeBuffer.length >= before || checked >= MAX_NEIGHBOR_SEEK_ENTRIES
                        ? undefined
                        : page.next;
            } while (cursor !== undefined);
        }

        if (offset === 0 && after > 0 && targetEntryId < snapshotTail) {
            let cursor: Cursor | undefined;
            let checked = 0;

            do {
                signal?.throwIfAborted();
                this.#stats.entryPageScans++;

                const page = await conversation.entries(
                    {
                        minEntryId: (targetEntryId + 1) as unknown as EntryId,
                        maxEntryId: snapshotTail as unknown as EntryId,
                        order: "ascending",
                    },
                    Math.max(16, after * 4),
                    cursor,
                    callContext,
                );

                for (const entry of page.items) {
                    checked++;
                    this.#stats.entriesScanned++;

                    if (entry.kind === "pi.reset" || checked > MAX_NEIGHBOR_SEEK_ENTRIES) {
                        cursor = undefined;
                        break;
                    }

                    const entryId = Number(entry.id);
                    const editRef = editMap.get(entryId);

                    if (editRef?.action === "omit") {
                        continue;
                    }

                    const edit =
                        editRef === undefined
                            ? undefined
                            : await this.#lookupReplacementEdit(
                                  id,
                                  editRef,
                                  editEntryCache,
                                  callContext,
                              );
                    const effectiveMessages =
                        edit?.action === "replace" ? edit.messages : (entry.model ?? []);
                    const prov = await this.#resolveEntryProvider(
                        id,
                        conversation,
                        entry,
                        effectiveMessages,
                        indexResult.state,
                        editMap,
                        editEntryCache,
                        indexResult.effectiveResetId,
                        snapshotTail,
                        currentProvider,
                        callContext,
                    );
                    const normalized = this.#normalizeEntry(
                        id,
                        entry,
                        edit,
                        prov,
                        currentProvider,
                        crossProvider,
                        true,
                    );

                    if (normalized !== undefined && !normalized.providerWithheld) {
                        afterBuffer.push(normalized);

                        if (afterBuffer.length >= after) {
                            break;
                        }
                    }
                }

                cursor =
                    afterBuffer.length >= after || checked >= MAX_NEIGHBOR_SEEK_ENTRIES
                        ? undefined
                        : page.next;
            } while (cursor !== undefined);
        }

        // Re-check current committed controls (reset, omit/replace, provider spans) in case a commit
        // landed while awaiting neighbor I/O.
        const postLiveTail = await this.#captureSnapshotTail(conversation, undefined, callContext);
        let postControlTail = snapshotTail;
        let postIndexResult = indexResult;
        let postEditMap = editMap;

        if (postLiveTail > snapshotTail) {
            const postHead = await this.#scanHeadMarkers(id, postLiveTail, callContext);
            const refreshedIndex = await this.#ensureControlIndex(
                id,
                conversation,
                postLiveTail,
                postHead,
                callContext,
            );

            if (!refreshedIndex.complete) {
                return this.#incompleteReadResult(id, signal, budget, {
                    targetEntryId,
                    controlTail: postLiveTail,
                    indexResult: refreshedIndex,
                });
            }

            postControlTail = postLiveTail;
            postIndexResult = refreshedIndex;
            postEditMap = effectiveEditMapAt(refreshedIndex.state.edits, postControlTail);

            if (targetEntryId <= postIndexResult.effectiveResetId) {
                this.#assertAuthorized(id, signal);

                throw new Error("Entry not found.");
            }

            const postTargetEditRef = postEditMap.get(targetEntryId);

            if (postTargetEditRef?.action === "omit") {
                this.#assertAuthorized(id, signal);

                throw new Error("Entry not found.");
            }

            const providersChanged =
                postIndexResult.state.providers.length !== indexResult.state.providers.length;
            const editsChanged =
                postEditMap.size !== editMap.size ||
                [...postEditMap.values()].some((ref) => ref.editEntryId > snapshotTail);
            const targetEditChanged =
                postTargetEditRef?.editEntryId !== targetEditRef?.editEntryId ||
                postTargetEditRef?.editIndex !== targetEditRef?.editIndex;

            if (targetEditChanged || providersChanged || editsChanged) {
                const postTargetEdit =
                    postTargetEditRef === undefined
                        ? undefined
                        : await this.#lookupReplacementEdit(
                              id,
                              postTargetEditRef,
                              editEntryCache,
                              callContext,
                          );
                const postTargetMessages =
                    postTargetEdit?.action === "replace"
                        ? postTargetEdit.messages
                        : (targetEntry.model ?? []);
                const postTargetProvider = await this.#resolveEntryProvider(
                    id,
                    conversation,
                    targetEntry,
                    postTargetMessages,
                    postIndexResult.state,
                    postEditMap,
                    editEntryCache,
                    postIndexResult.effectiveResetId,
                    postControlTail,
                    currentProvider,
                    callContext,
                );
                const refreshedTarget = this.#normalizeEntry(
                    id,
                    targetEntry,
                    postTargetEdit,
                    postTargetProvider,
                    currentProvider,
                    crossProvider,
                    true,
                );

                if (refreshedTarget === undefined) {
                    this.#assertAuthorized(id, signal);

                    throw new Error("Entry not found.");
                }

                resolvedTarget = refreshedTarget;
            }

            const refreshNeighbors = async (
                items: readonly NormalizedEntry[],
            ): Promise<NormalizedEntry[]> => {
                const out: NormalizedEntry[] = [];

                for (const item of items) {
                    if (item.entryId <= postIndexResult.effectiveResetId) {
                        continue;
                    }

                    const prevRef = editMap.get(item.entryId);
                    const nextRef = postEditMap.get(item.entryId);

                    if (nextRef?.action === "omit") {
                        continue;
                    }

                    const itemEditChanged =
                        nextRef?.editEntryId !== prevRef?.editEntryId ||
                        nextRef?.editIndex !== prevRef?.editIndex;

                    if (itemEditChanged || providersChanged || editsChanged) {
                        const rawEntry = await this.#lookupVisibleEntry(
                            id,
                            item.entryId,
                            callContext,
                        );

                        if (rawEntry === undefined) {
                            continue;
                        }

                        const rawEdit =
                            nextRef === undefined
                                ? undefined
                                : await this.#lookupReplacementEdit(
                                      id,
                                      nextRef,
                                      editEntryCache,
                                      callContext,
                                  );
                        const rawMessages =
                            rawEdit?.action === "replace"
                                ? rawEdit.messages
                                : (rawEntry.model ?? []);
                        const rawProvider = await this.#resolveEntryProvider(
                            id,
                            conversation,
                            rawEntry,
                            rawMessages,
                            postIndexResult.state,
                            postEditMap,
                            editEntryCache,
                            postIndexResult.effectiveResetId,
                            postControlTail,
                            currentProvider,
                            callContext,
                        );
                        const rawNormalized = this.#normalizeEntry(
                            id,
                            rawEntry,
                            rawEdit,
                            rawProvider,
                            currentProvider,
                            crossProvider,
                            true,
                        );

                        if (rawNormalized !== undefined) {
                            out.push(rawNormalized);
                        }
                    } else {
                        out.push(item);
                    }
                }

                return out;
            };

            beforeBuffer = await refreshNeighbors(beforeBuffer);
            afterBuffer = await refreshNeighbors(afterBuffer);
        }

        // Re-check current controls synchronously right before formatting/returning.
        const postProvider = (await this.#app.agentState(id))?.model?.provider;

        this.#app.secrets.sync();
        this.#assertAuthorized(id, signal);
        const postCrossProvider = this.crossProviderEnabled();

        const isWithheldNow = (entry: NormalizedEntry): boolean =>
            !postCrossProvider &&
            postProvider !== undefined &&
            entry.providerAtTime !== undefined &&
            entry.providerAtTime !== postProvider;

        if (isWithheldNow(resolvedTarget)) {
            budget.chars += PROVIDER_WITHHELD_MESSAGE.length;

            return {
                text: PROVIDER_WITHHELD_MESSAGE,
                details: {
                    kind: "transcript_read",
                    targetEntryId,
                    entries: [],
                },
            };
        }

        const freshRedactEntry = (entry: NormalizedEntry): NormalizedEntry => ({
            ...entry,
            text: this.#app.hidden.replace(entry.text, id),
            ...(entry.toolName === undefined
                ? {}
                : { toolName: this.#app.hidden.replace(entry.toolName, id) }),
            ...(entry.authorAtTime === undefined
                ? {}
                : { authorAtTime: this.#app.hidden.replace(entry.authorAtTime, id) }),
        });

        const finalTarget = freshRedactEntry(resolvedTarget);
        const beforeEntries =
            offset === 0
                ? beforeBuffer
                      .filter((entry) => !isWithheldNow(entry))
                      .map(freshRedactEntry)
                      .reverse()
                : [];
        const afterEntries =
            offset === 0
                ? afterBuffer.filter((entry) => !isWithheldNow(entry)).map(freshRedactEntry)
                : [];

        const remainingBudget = RECALL_MAX_CHARS_PER_TURN - budget.chars;

        if (remainingBudget < MIN_RESPONSE_BUDGET) {
            throw new Error(
                `Per-turn transcript recall character budget (${String(RECALL_MAX_CHARS_PER_TURN)}) reached. Continue with what you already recalled or verify live state directly.`,
            );
        }

        const effectiveMaxChars = Math.min(maxChars, remainingBudget);
        const maxInnerChars = Math.max(64, effectiveMaxChars - EVIDENCE_OVERHEAD);
        const showCrossProviderFor = (entry: NormalizedEntry): boolean =>
            postCrossProvider &&
            postProvider !== undefined &&
            entry.providerAtTime !== undefined &&
            entry.providerAtTime !== postProvider;

        const allNeighbors = [...beforeEntries, ...afterEntries];

        const formatNeighbor = (entry: NormalizedEntry, bodyCap: number): string => {
            const header = formatReadHeader(entry, false, showCrossProviderFor(entry));

            if (entry.text.length <= bodyCap) {
                return `${header}${entry.text}`;
            }

            const notice = `\n… [neighbor truncated; call transcript_read({ entryId: ${String(entry.entryId)} }) for full text]`;
            const keep = Math.max(1, bodyCap - notice.length);

            return `${header}${entry.text.slice(0, keep)}${notice}`;
        };

        const targetHeader = formatReadHeader(finalTarget, true, showCrossProviderFor(finalTarget));
        const footerEstimate = `\n--- more: call transcript_read({ entryId: ${String(finalTarget.entryId)}, offset: ${String(finalTarget.text.length)} }) ---`;

        const neighborBudgetTotal = allNeighbors.length > 0 ? Math.floor(maxInnerChars * 0.4) : 0;
        const perNeighborCap =
            allNeighbors.length > 0
                ? Math.max(160, Math.floor(neighborBudgetTotal / allNeighbors.length))
                : 0;

        let formattedBefore = beforeEntries.map((entry) => formatNeighbor(entry, perNeighborCap));
        let formattedAfter = afterEntries.map((entry) => formatNeighbor(entry, perNeighborCap));
        let includedBefore = beforeEntries;
        let includedAfter = afterEntries;

        const separatorChars = (count: number) => Math.max(0, count - 1) * 2;
        const neighborsChars = () =>
            formattedBefore.reduce((sum, s) => sum + s.length, 0) +
            formattedAfter.reduce((sum, s) => sum + s.length, 0) +
            separatorChars(formattedBefore.length + 1 + formattedAfter.length);

        // If headers + neighbors leave too little room for target, drop neighbors so target always fits cleanly.
        if (targetHeader.length + neighborsChars() + footerEstimate.length + 80 > maxInnerChars) {
            formattedBefore = [];
            formattedAfter = [];
            includedBefore = [];
            includedAfter = [];
        }

        const fixedOverhead = targetHeader.length + neighborsChars();
        const availableForTargetWithFooter = Math.max(
            1,
            maxInnerChars - fixedOverhead - footerEstimate.length,
        );
        const availableForTargetFull = Math.max(1, maxInnerChars - fixedOverhead);

        let targetBody: string;
        let hasMore = false;
        let nextOffset: number | undefined;

        if (offset >= finalTarget.text.length) {
            targetBody =
                finalTarget.text.length === 0
                    ? "(empty)"
                    : `(end of entry reached at offset ${String(offset)}; total length ${String(finalTarget.text.length)} chars)`;
        } else {
            const remainingTextLen = finalTarget.text.length - offset;

            if (remainingTextLen <= availableForTargetFull) {
                targetBody = finalTarget.text.slice(offset);
            } else {
                const sliceLen = Math.max(
                    1,
                    Math.min(remainingTextLen, availableForTargetWithFooter),
                );

                targetBody = finalTarget.text.slice(offset, offset + sliceLen);
                hasMore = offset + sliceLen < finalTarget.text.length;

                if (hasMore) {
                    nextOffset = offset + sliceLen;
                }
            }
        }

        const footer =
            hasMore && nextOffset !== undefined
                ? `\n--- more: call transcript_read({ entryId: ${String(finalTarget.entryId)}, offset: ${String(nextOffset)} }) ---`
                : "";
        const targetBlock = `${targetHeader}${targetBody}${footer}`;
        const blocks = [...formattedBefore, targetBlock, ...formattedAfter];
        let inner = blocks.join("\n\n");

        if (defang(inner).length > maxInnerChars) {
            // Re-slice target alone if needed so defanged length and nextOffset stay exact.
            includedBefore = [];
            includedAfter = [];
            const headerDefangedLen = defang(targetHeader).length;
            const footerDefangedLen = defang(footerEstimate).length;
            const soloFull = Math.max(0, maxInnerChars - headerDefangedLen);
            const soloWithFooter = Math.max(
                0,
                maxInnerChars - headerDefangedLen - footerDefangedLen,
            );

            if (offset >= finalTarget.text.length) {
                targetBody = fitDefanged(targetBody, soloFull);
                hasMore = false;
                nextOffset = undefined;
                inner = `${targetHeader}${targetBody}`;
            } else if (defang(finalTarget.text.slice(offset)).length <= soloFull) {
                targetBody = finalTarget.text.slice(offset);
                hasMore = false;
                nextOffset = undefined;
                inner = `${targetHeader}${targetBody}`;
            } else {
                const fitted = fitDefanged(
                    finalTarget.text.slice(offset),
                    Math.max(1, soloWithFooter),
                );
                const sliceLen = Math.max(1, fitted.length);

                targetBody = finalTarget.text.slice(offset, offset + sliceLen);
                hasMore = offset + sliceLen < finalTarget.text.length;
                nextOffset = hasMore ? offset + sliceLen : undefined;
                const soloFooter =
                    hasMore && nextOffset !== undefined
                        ? `\n--- more: call transcript_read({ entryId: ${String(finalTarget.entryId)}, offset: ${String(nextOffset)} }) ---`
                        : "";

                inner = `${targetHeader}${targetBody}${soloFooter}`;
            }

            if (defang(inner).length > maxInnerChars) {
                inner = fitDefanged(inner, maxInnerChars);
            }
        }

        const text = wrapEvidence(inner);

        budget.chars += text.length;

        const windowEntries = [...includedBefore, finalTarget, ...includedAfter];

        return {
            text,
            details: {
                kind: "transcript_read",
                targetEntryId: finalTarget.entryId,
                ...(hasMore ? { hasMore: true, nextOffset } : {}),
                entries: windowEntries.map((entry) => ({
                    entryId: entry.entryId,
                    role: entry.role,
                    ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
                    ...(entry.at === undefined ? {} : { at: entry.at }),
                    ...(entry.entryId === finalTarget.entryId ? { isTarget: true } : {}),
                    ...(entry.clipped ? { clipped: true } : {}),
                    ...(entry.clipReason === undefined ? {} : { clipReason: entry.clipReason }),
                })),
            },
        };
    }

    async verifyCompactionSources(
        id: ConversationId,
        candidateIds: Iterable<number>,
        options?: VerifyCompactionSourcesOptions,
    ): Promise<VerifiedCompactionSources> {
        const signal = options?.signal;

        signal?.throwIfAborted();

        const valid = new Map<number, VerifiedSourceInfo>();

        if (!this.enabled() || !this.#isEligibleConversation(id)) {
            return { valid, latestResetId: 0, epochs: [] };
        }

        const wanted = new Set<number>();

        for (const candidate of candidateIds) {
            if (Number.isSafeInteger(candidate) && candidate >= 1) {
                wanted.add(candidate);
            }
        }

        const callContext = signal === undefined ? background : withAbortSignal(signal, background);
        const conversation = await this.#app.harness.conversation(id, callContext);

        if (conversation === undefined) {
            return { valid, latestResetId: 0, epochs: [] };
        }

        // Keep any caller-supplied historical candidate ceiling (`options.at`), while ALWAYS
        // building reset and edit controls against the current committed tail (`liveTail`).
        const liveTail = await this.#captureSnapshotTail(conversation, undefined, callContext);

        if (liveTail === 0) {
            return { valid, latestResetId: 0, epochs: [] };
        }

        const candidateCeiling =
            options?.at === undefined ? liveTail : Math.min(Number(options.at), liveTail);

        if (!Number.isSafeInteger(candidateCeiling) || candidateCeiling <= 0) {
            return { valid, latestResetId: 0, epochs: [] };
        }

        const headInfo = await this.#scanHeadMarkers(id, liveTail, callContext);
        const indexResult = await this.#ensureControlIndex(
            id,
            conversation,
            liveTail,
            headInfo,
            callContext,
            { persistOnComplete: false },
        );

        // Fail closed: never certify carried candidates from incomplete or cap-exceeded reset/edit
        // metadata (no fallback to bare fork-only `visibleEntry`).
        if (!indexResult.complete) {
            return {
                valid,
                latestResetId: indexResult.effectiveResetId,
                epochs: [...headInfo.epochs]
                    .filter((epoch) => epoch.compactionId <= candidateCeiling)
                    .reverse(),
                incomplete: true,
                ...(indexResult.limitExceeded === true
                    ? {
                          limitExceeded: true,
                          ...(indexResult.limitReason === undefined
                              ? {}
                              : { limitReason: indexResult.limitReason }),
                      }
                    : {}),
            };
        }

        const editMap = effectiveEditMapAt(indexResult.state.edits, liveTail);
        const editEntryCache = new Map<number, EntryRecord | null>();
        let epochs = headInfo.epochs
            .filter(
                (epoch) =>
                    epoch.compactionId <= candidateCeiling &&
                    editMap.get(epoch.compactionId)?.action !== "omit",
            )
            .reverse();
        let effectiveResetId = indexResult.effectiveResetId;

        for (const candidateId of wanted) {
            signal?.throwIfAborted();

            if (candidateId <= effectiveResetId || candidateId > candidateCeiling) {
                continue;
            }

            const editRef = editMap.get(candidateId);

            if (editRef?.action === "omit") {
                continue;
            }

            const entry = await this.#lookupVisibleEntry(id, candidateId, callContext);

            if (entry === undefined) {
                continue;
            }

            const edit =
                editRef === undefined
                    ? undefined
                    : await this.#lookupReplacementEdit(id, editRef, editEntryCache, callContext);
            const normalized = this.#normalizeEntry(
                id,
                entry,
                edit,
                undefined,
                undefined,
                true,
                false,
            );

            if (normalized === undefined) {
                continue;
            }

            valid.set(candidateId, {
                entryId: candidateId,
                role: normalized.role,
                clipped: normalized.clipped,
                ...(normalized.clipReason === undefined
                    ? {}
                    : { clipReason: normalized.clipReason }),
            });
        }

        // Re-check current committed controls after awaiting I/O in case a reset or edit landed.
        const postLiveTail = await this.#captureSnapshotTail(conversation, undefined, callContext);

        if (postLiveTail > liveTail) {
            const postHead = await this.#scanHeadMarkers(id, postLiveTail, callContext);
            const postIndex = await this.#ensureControlIndex(
                id,
                conversation,
                postLiveTail,
                postHead,
                callContext,
                { persistOnComplete: false },
            );

            if (!postIndex.complete) {
                return {
                    valid: new Map(),
                    latestResetId: postIndex.effectiveResetId,
                    epochs: [...postHead.epochs]
                        .filter((epoch) => epoch.compactionId <= candidateCeiling)
                        .reverse(),
                    incomplete: true,
                    ...(postIndex.limitExceeded === true
                        ? {
                              limitExceeded: true,
                              ...(postIndex.limitReason === undefined
                                  ? {}
                                  : { limitReason: postIndex.limitReason }),
                          }
                        : {}),
                };
            }

            effectiveResetId = postIndex.effectiveResetId;
            const postEditMap = effectiveEditMapAt(postIndex.state.edits, postLiveTail);

            epochs = postHead.epochs
                .filter(
                    (epoch) =>
                        epoch.compactionId <= candidateCeiling &&
                        postEditMap.get(epoch.compactionId)?.action !== "omit",
                )
                .reverse();

            for (const candidateId of [...valid.keys()]) {
                if (candidateId <= effectiveResetId) {
                    valid.delete(candidateId);
                    continue;
                }

                const prevRef = editMap.get(candidateId);
                const postRef = postEditMap.get(candidateId);

                if (postRef?.action === "omit") {
                    valid.delete(candidateId);
                    continue;
                }

                if (
                    postRef?.editEntryId !== prevRef?.editEntryId ||
                    postRef?.editIndex !== prevRef?.editIndex
                ) {
                    const entry = await this.#lookupVisibleEntry(id, candidateId, callContext);

                    if (entry === undefined) {
                        valid.delete(candidateId);
                        continue;
                    }

                    const edit =
                        postRef === undefined
                            ? undefined
                            : await this.#lookupReplacementEdit(
                                  id,
                                  postRef,
                                  editEntryCache,
                                  callContext,
                              );
                    const normalized = this.#normalizeEntry(
                        id,
                        entry,
                        edit,
                        undefined,
                        undefined,
                        true,
                        false,
                    );

                    if (normalized === undefined) {
                        valid.delete(candidateId);
                    } else {
                        valid.set(candidateId, {
                            entryId: candidateId,
                            role: normalized.role,
                            clipped: normalized.clipped,
                            ...(normalized.clipReason === undefined
                                ? {}
                                : { clipReason: normalized.clipReason }),
                        });
                    }
                }
            }
        }

        // Re-check feature enablement and session eligibility after awaiting I/O.
        if (!this.enabled() || !this.#isEligibleConversation(id)) {
            return { valid: new Map(), latestResetId: 0, epochs: [] };
        }

        return { valid, latestResetId: effectiveResetId, epochs };
    }
}
