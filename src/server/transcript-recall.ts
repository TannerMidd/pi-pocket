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
import {
    type CompactionEpochMarker,
    detectClippedSource,
    isCitableEntry,
    RECALL_TOOL_NAMES,
    type VerifiedCompactionSources,
    type VerifiedSourceInfo,
} from "./compaction-evidence.ts";
import {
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

const RECALL_SCAN_PAGE_SIZE = 64;

export const RECALL_MAX_SCAN_ENTRIES = 2_000;
const RECALL_MAX_SCAN_CHARS = 4_000_000;

export const RECALL_INDEX_STEP_ENTRIES = 2_000;
const RECALL_INDEX_STEP_CHARS = 4_000_000;

export const RECALL_MAX_QUERY_CHARS = 200;
const RECALL_MAX_KEYWORDS = 8;

export const RECALL_DEFAULT_SEARCH_LIMIT = 8;
export const RECALL_MAX_SEARCH_LIMIT = 12;
const RECALL_MAX_SNIPPET_CHARS = 200;
/** Text kept before a match when a hit says where `transcript_read` should start. */
const RECALL_READ_LEAD_CHARS = 200;
const RECALL_MAX_SEARCH_RESPONSE_CHARS = 4_000;

export const RECALL_DEFAULT_READ_CHARS = 4_000;
/** Target characters a read page shows at least when the entry goes on past it. */
const RECALL_MIN_PAGE_CHARS = 80;

export const RECALL_MAX_READ_CHARS = 8_000;
export const RECALL_MAX_WINDOW = 5;
export const RECALL_MAX_CALLS_PER_TURN = 6;
const RECALL_MAX_CHARS_PER_TURN = 28_000;

type RecallRole = "user" | "assistant" | "toolResult";
type RecallSearchRole = "all" | RecallRole;
type RecallSearchMode = "keywords" | "substring";
type RecallControlLimitReason = NonNullable<VerifiedCompactionSources["limitReason"]>;

type TranscriptSearchRequest = {
    query: string;
    mode?: RecallSearchMode;
    role?: RecallSearchRole;
    beforeEntryId?: number;
    afterEntryId?: number;
    snapshotEntryId?: number;
    limit?: number;
};

type TranscriptSearchHit = {
    entryId: number;
    role: RecallRole;
    toolName?: string;
    authorAtTime?: string;
    at?: number;
    snippet: string;
    offset?: number;
    clipped?: boolean;
    clipReason?: string;
};

type TranscriptSearchResult = {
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
            offset?: number;
            clipped?: boolean;
        }>;
    };
};

type TranscriptReadRequest = {
    entryId: number;
    before?: number;
    after?: number;
    offset?: number;
    maxChars?: number;
};

type TranscriptReadResult = {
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

type RecallCallMeta = {
    readonly turnKey?: string;
    readonly signal?: AbortSignal;
};

type VerifyCompactionSourcesOptions = {
    readonly at?: EntryId;
    readonly signal?: AbortSignal;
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
};

type HeadMarkerScanResult = {
    readonly latestResetId: number;
    readonly epochs: readonly CompactionEpochMarker[];
    readonly complete: boolean;
};

type Control = {
    state: RecallIndexState;
    /** `state` covers every committed entry, and `observeCommit` keeps it current. */
    live: boolean;
    buffered: EntryRecord[] | undefined;
    persisted: number;
    writing: number | undefined;
};

export type HistoryControls =
    | {
          readonly status: "ready";
          readonly liveTail: number;
          readonly effectiveResetId: number;
          readonly resolveEffective: (
              entry: EntryRecord,
          ) => Promise<{ edit: ContextEdit | undefined; messages: readonly Message[] }>;
          readonly resolveProvider: (
              entry: EntryRecord,
              messages: readonly Message[],
              fallbackProvider: string | undefined,
          ) => string | undefined;
      }
    | {
          readonly status: "incomplete";
          readonly liveTail: number;
          readonly indexedThrough: number;
          readonly retryable: boolean;
      }
    | {
          readonly status: "limit_exceeded";
          readonly liveTail: number;
          readonly limitReason: RecallControlLimitReason;
          readonly reason: string;
      }
    | {
          readonly status: "unavailable";
          readonly reason: string;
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

const budgetReached = () =>
    new Error(
        `Per-turn Total Recall character budget (${String(RECALL_MAX_CHARS_PER_TURN)}) reached. Continue with what you already recalled or verify live state directly.`,
    );

/** The characters a response can hold inside its evidence envelope, within `max` and the turn budget. */
function innerCharsFor(budget: TurnBudget, max: number): number {
    const remaining = RECALL_MAX_CHARS_PER_TURN - budget.chars;

    if (remaining < MIN_RESPONSE_BUDGET) {
        throw budgetReached();
    }

    return Math.max(64, Math.min(max, remaining) - EVIDENCE_OVERHEAD);
}

const MAX_HEAD_MARKER_STEPS = 512;
const MAX_INDEXED_EDITS = 2_048;
const MAX_INDEXED_PROVIDERS = 1_024;
const MAX_INDEX_CACHE_CONVERSATIONS = 256;
const MAX_NEIGHBOR_SEEK_ENTRIES = 256;
const PERSIST_WATERMARK_DELTA = 64;
const MAX_TOOL_ARG_VALUE_CHARS = 200;
const MAX_TOOL_CALL_CHARS = 600;
const MAX_META_VALUE_CHARS = 80;

const PROVIDER_WITHHELD_MESSAGE =
    "Entry unavailable: recorded under a different model provider while cross-provider recall is off. The owner can allow cross-provider recall in Menu → Extensions → Total Recall.";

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
        ...(state.overflowed === true ? { overflowed: true } : {}),
    };
}

function writeRecallIndexState(doc: RecallIndexState, state: RecallIndexState): void {
    for (const key of Object.keys(doc)) {
        if (!Object.hasOwn(state, key)) {
            delete (doc as Partial<RecallIndexState>)[key as keyof RecallIndexState];
        }
    }

    Object.assign(doc, state);
}

function pruneRecallIndexAt(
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
    const providers = state.providers
        .filter((span) => span.startId <= at)
        .map((span) => ({ ...span, endId: Math.min(span.endId, at) }));

    return {
        conversationId,
        watermark: Math.min(state.watermark, at),
        latestResetId: state.latestResetId,
        edits,
        providers,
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

/** Any assistant message counts, also an aborted or failed one, so every turn marks its provider. */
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

function applyEntryToIndex(state: RecallIndexState, entry: EntryRecord): void {
    const entryId = Number(entry.id);

    if (entryId <= state.watermark) {
        return;
    }

    if (entry.kind === "pi.reset") {
        state.latestResetId = entryId;
        state.edits = [];
        state.providers = [];
        delete state.overflowed;
        state.watermark = entryId;

        return;
    }

    if (state.overflowed === true) {
        state.watermark = entryId;

        return;
    }

    // Durable's `pi.system` entries only omit earlier `pi.system` entries, which recall never shows.
    if (entry.kind !== "pi.system" && entry.edits !== undefined && entry.edits.length > 0) {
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
                ...(edit.action === "replace"
                    ? { assistant: edit.messages.some((message) => message.role === "assistant") }
                    : {}),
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
        }
    }

    state.watermark = entryId;
}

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

const EDITED_PROVIDER = "unknown (edited history)";

/**
 * The provider an entry was recorded under: its own assistant provider, else the nearest assistant run's. A tool
 * result follows its call, so it takes the run before it; a user turn takes the run that answered it. A neighbor
 * replaced with an assistant message can change that, so such an entry gets `EDITED_PROVIDER` (withheld).
 */
function resolveEntryProvider(
    entry: EntryRecord,
    effectiveMessages: readonly Message[],
    spans: readonly RecallProviderSpan[],
    editMap: ReadonlyMap<number, RecallEditRef>,
    snapshotTail: number,
    currentProvider: string | undefined,
): string | undefined {
    const own =
        entry.kind === "pi.system" || entry.kind === "pi.compaction"
            ? undefined
            : assistantProviderOf(effectiveMessages);

    if (own !== undefined) {
        return own;
    }

    const entryId = Number(entry.id);
    let prev: RecallProviderSpan | undefined;
    let next: RecallProviderSpan | undefined;
    let barrier = snapshotTail;

    for (const span of spans) {
        if (span.startId > snapshotTail) {
            break;
        }

        if (span.provider === "") {
            if (span.startId > entryId && editMap.get(span.startId)?.action !== "omit") {
                barrier = span.startId;
                break;
            }

            continue;
        }

        if (span.startId < entryId) {
            prev = span;
        }

        if (Math.min(span.endId, snapshotTail) > entryId) {
            next = span;
            break;
        }
    }

    const low = prev?.startId ?? 0;
    const high = next === undefined ? barrier : Math.min(next.endId, snapshotTail);

    for (const ref of editMap.values()) {
        if (
            ref.action === "replace" &&
            ref.assistant !== false &&
            ref.target !== entryId &&
            ref.target >= low &&
            ref.target <= high
        ) {
            return EDITED_PROVIDER;
        }
    }

    return effectiveMessages.some((message) => message.role === "toolResult")
        ? (prev?.provider ?? next?.provider ?? currentProvider)
        : (next?.provider ?? prev?.provider ?? currentProvider);
}

export function rawEntryChars(messages: readonly Message[]): number {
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
            if (RECALL_TOOL_NAMES.has(block.name)) {
                continue;
            }

            parts.push(
                `[toolCall: ${redactText(block.name)}(${formatCompactArgs(block.arguments, redactText)})]`,
            );
        }
    }

    return parts.join("\n");
}

/** `lowerPos` in `text.toLowerCase()` as a position in `text`: lowercasing can change the length (`İ`). */
function originalIndex(text: string, lower: string, lowerPos: number): number {
    if (lowerPos <= 0 || lower.length === text.length) {
        return lowerPos;
    }

    let at = 0;
    let lowered = 0;

    for (const char of text) {
        if (lowered >= lowerPos) {
            break;
        }

        lowered += char.toLowerCase().length;
        at += char.length;
    }

    return at;
}

/** JSON a model can copy out of the evidence fence: `defang` changes `<`, and `\\u003c` is the same string. */
function jsonArgs(value: unknown): string {
    return JSON.stringify(value).replaceAll("<", "\\u003c");
}

function buildSnippet(text: string, matchPos: number, maxChars: number): string {
    const flat = text.replace(/\s+/g, " ").trim();

    if (flat.length <= maxChars) {
        return flat;
    }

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

    if (hit.offset !== undefined) {
        meta.push(`read offset=${String(hit.offset)}`);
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

function clampedArg(
    value: unknown,
    name: string,
    fallback: number,
    min: number,
    max: number,
): number {
    if (value === undefined) {
        return fallback;
    }

    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`${name} must be a finite number.`);
    }

    return Math.max(min, Math.min(max, Math.trunc(value)));
}

function entryIdArg(value: number | undefined, name: string, min: 0 | 1): number | undefined {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) {
        throw new Error(`${name} must be a ${min === 0 ? "non-negative" : "positive"} integer.`);
    }

    return value;
}

function isWithheld(
    entry: NormalizedEntry,
    currentProvider: string | undefined,
    crossProvider: boolean,
): boolean {
    return (
        !crossProvider &&
        currentProvider !== undefined &&
        entry.providerAtTime !== undefined &&
        entry.providerAtTime !== currentProvider
    );
}

export class TranscriptRecall {
    readonly #app: PocketApp;
    readonly #budgets = new Map<string, TurnBudget>();
    readonly #controls = new Map<ConversationId, Control>();
    readonly #busy = new Map<ConversationId, Promise<void>>();
    #epoch = 0;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    enabled(): boolean {
        return (
            this.#app.config.extensionChoice(TRANSCRIPT_RECALL_FILE) !== false &&
            this.#app.loader?.extensionNames().includes(TRANSCRIPT_RECALL_EXTENSION) === true
        );
    }

    onDisabled(): void {
        this.#epoch++;
        this.#controls.clear();
        this.#busy.clear();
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
        return this.enabled() && this.#setting("crossProviderRecall") !== false;
    }

    /** Whether cross-provider historical excerpts are allowed by owner setting, independent of Recall's toggle. */
    crossProviderSettingEnabled(): boolean {
        return this.#setting("crossProviderRecall") !== false;
    }

    #storage(): Storage {
        const storage = this.#app.durableStorage();

        if (storage === undefined) {
            throw new Error("Total Recall storage is unavailable.");
        }

        return storage;
    }

    #track(id: ConversationId, control: Control): void {
        this.#controls.delete(id);
        this.#controls.set(id, control);

        if (this.#controls.size > MAX_INDEX_CACHE_CONVERSATIONS) {
            for (const oldestId of this.#controls.keys()) {
                if (!this.#busy.has(oldestId) && oldestId !== id) {
                    this.#controls.delete(oldestId);
                    break;
                }
            }
        }
    }

    observeCommit(publication: CommitPublication): void {
        if (!this.enabled()) {
            if (this.#controls.size > 0) {
                this.onDisabled();
            }

            return;
        }

        const entries: EntryRecord[] = [];
        let sessionsUpdated = false;

        for (const change of publication.changes) {
            if (change.type === "conversation") {
                const { id, parent } = change.value;
                const source =
                    parent === undefined ? undefined : this.#controls.get(parent.conversationId);
                const state =
                    parent === undefined
                        ? emptyIndexState(Number(id))
                        : source?.live === true
                          ? pruneRecallIndexAt(source.state, Number(parent.at), Number(id))
                          : undefined;

                // A fork is tracked from its start only when its parent's index covers the fork point.
                if (
                    state !== undefined &&
                    state.watermark === (parent === undefined ? 0 : Number(parent.at)) &&
                    this.#isEligibleConversation(id) &&
                    !this.#controls.has(id)
                ) {
                    this.#track(id, {
                        state,
                        live: true,
                        buffered: undefined,
                        persisted: 0,
                        writing: undefined,
                    });
                }
            } else if (change.type === "entry") {
                entries.push(change.value);
            } else if (change.type === "document") {
                if (change.record.kind === SessionsDoc.definition.kind) {
                    sessionsUpdated = true;
                } else if (
                    change.record.kind === RecallIndexDoc.definition.kind &&
                    change.conversationId !== undefined
                ) {
                    const control = this.#controls.get(change.conversationId);

                    if (control === undefined || change.kind !== "change") {
                        continue;
                    }

                    const { watermark } = change.value as unknown as RecallIndexState;

                    // Our own write comes back once; any other writer's makes the index load again.
                    if (watermark === control.writing) {
                        control.writing = undefined;
                    } else {
                        this.#controls.delete(change.conversationId);
                    }
                }
            }
        }

        if (sessionsUpdated) {
            for (const id of [...this.#controls.keys()]) {
                if (!this.#isEligibleConversation(id)) {
                    this.#controls.delete(id);
                }
            }
        }

        entries.sort((a, b) => Number(a.id) - Number(b.id));

        for (const entry of entries) {
            const control = this.#controls.get(entry.conversationId);

            if (control?.live === true) {
                applyEntryToIndex(control.state, entry);
            } else {
                control?.buffered?.push(entry);
            }
        }
    }

    /** Persist the control metadata that changed since its last write, before a graceful shutdown. */
    async flushDirty(): Promise<void> {
        if (!this.enabled()) {
            this.onDisabled();

            return;
        }

        const epoch = this.#epoch;

        for (const [id, control] of [...this.#controls]) {
            if (control.live && control.state.watermark > control.persisted) {
                await this.#persist(id, control, background, epoch);
            }
        }
    }

    async #persist(
        id: ConversationId,
        control: Control,
        callContext: typeof background,
        epoch: number,
    ): Promise<void> {
        const active = () =>
            this.enabled() && this.#epoch === epoch && this.#isEligibleConversation(id);

        if (!active() || control.state.watermark <= control.persisted) {
            return;
        }

        const snapshot = cloneIndexState(control.state);

        let wrote = false;

        control.writing = snapshot.watermark;

        try {
            await this.#app.harness.commit(async (tx) => {
                // Checked again on Durable's mutation line: a write must never land after an opt-out.
                if (!active()) {
                    return;
                }

                const doc = await tx.doc(RecallIndexDoc, id);

                if (!active()) {
                    throw new Error("recall index persist aborted: disabled");
                }

                if (doc.conversationId !== Number(id) || doc.watermark < snapshot.watermark) {
                    writeRecallIndexState(doc, snapshot);
                    wrote = true;
                }
            }, callContext);
            control.persisted = Math.max(control.persisted, snapshot.watermark);
        } catch {
            // The stored index only saves work after a restart; recall works without it.
            wrote = false;
        }

        if (!wrote && control.writing === snapshot.watermark) {
            control.writing = undefined;
        }
    }

    async #captureSnapshotTail(
        conversation: Conversation,
        maxAt: EntryId | undefined,
        callContext: typeof background,
    ): Promise<number> {
        const page = await conversation.entries(
            maxAt === undefined ? {} : { maxEntryId: maxAt },
            1,
            undefined,
            callContext,
        );

        return page.items.length > 0 ? Number(page.items[0]!.id) : 0;
    }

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

    async #lookupVisibleEntry(
        id: ConversationId,
        entryId: number,
        callContext: typeof background,
    ): Promise<EntryRecord | undefined> {
        const stored = await this.#storage().entry(id, entryId as unknown as EntryId, callContext);

        return stored?.entry;
    }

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

    /** The stored index of `id`; a fork without its own starts from its parent's, cut at the fork point. */
    async #loadControlState(
        id: ConversationId,
        callContext: typeof background,
    ): Promise<RecallIndexState> {
        const own = await this.#app.harness.snapshot(RecallIndexDoc, id, callContext);

        if (own !== undefined && own.conversationId === Number(id)) {
            return cloneIndexState(own);
        }

        const parent = (await this.#storage().conversation(id, callContext))?.parent;

        if (parent === undefined) {
            return emptyIndexState(Number(id));
        }

        const live = this.#controls.get(parent.conversationId);
        const stored = await this.#app.harness.snapshot(
            RecallIndexDoc,
            parent.conversationId,
            callContext,
        );
        const base =
            live?.live === true &&
            (stored === undefined || live.state.watermark >= stored.watermark)
                ? live.state
                : stored?.conversationId === Number(parent.conversationId)
                  ? stored
                  : undefined;

        return base === undefined
            ? emptyIndexState(Number(id))
            : pruneRecallIndexAt(base, Number(parent.at), Number(id));
    }

    async #effective(
        id: ConversationId,
        entry: EntryRecord,
        editMap: ReadonlyMap<number, RecallEditRef>,
        editEntryCache: Map<number, EntryRecord | null>,
        callContext: typeof background,
    ): Promise<{ edit: ContextEdit | undefined; messages: readonly Message[] }> {
        const ref = editMap.get(Number(entry.id));
        const edit =
            ref === undefined
                ? undefined
                : await this.#lookupReplacementEdit(id, ref, editEntryCache, callContext);

        return {
            edit,
            messages:
                edit?.action === "omit"
                    ? []
                    : edit?.action === "replace"
                      ? edit.messages
                      : (entry.model ?? []),
        };
    }

    async #ensureControlIndex(
        id: ConversationId,
        conversation: Conversation,
        snapshotTail: number,
        headInfo: HeadMarkerScanResult,
        callContext: typeof background,
        options?: { readonly persistOnComplete?: boolean },
    ): Promise<ControlIndexResult> {
        const epoch = this.#epoch;
        const active = () =>
            this.enabled() && this.#epoch === epoch && this.#isEligibleConversation(id);
        const unavailable: ControlIndexResult = {
            complete: false,
            state: emptyIndexState(Number(id)),
            effectiveResetId: headInfo.latestResetId,
            indexedThrough: 0,
        };

        while (this.#busy.has(id)) {
            await this.#busy.get(id);
        }

        if (!active()) {
            return unavailable;
        }

        let control = this.#controls.get(id);
        const persist = options?.persistOnComplete !== false;
        let scanned = 0;

        // A live index can trail the tail by commits not yet published to `observeCommit`.
        if (control === undefined || !control.live || control.state.watermark < snapshotTail) {
            const current: Control = control ?? {
                state: emptyIndexState(Number(id)),
                live: false,
                buffered: [],
                persisted: 0,
                writing: undefined,
            };

            current.live = false;
            current.buffered = [];
            this.#track(id, current);
            control = current;

            const work = (async () => {
                if (current.state.watermark === 0) {
                    current.state = await this.#loadControlState(id, callContext);
                    current.persisted = current.state.watermark;
                }

                if (headInfo.latestResetId > current.state.latestResetId) {
                    current.state = {
                        ...emptyIndexState(Number(id)),
                        watermark: headInfo.latestResetId,
                        latestResetId: headInfo.latestResetId,
                    };
                }

                // Commits from now on are buffered; every earlier one is at or below `tail`, so none is missed.
                const tail = Math.max(
                    snapshotTail,
                    await this.#captureSnapshotTail(conversation, undefined, callContext),
                );

                if (headInfo.complete && current.state.overflowed !== true) {
                    scanned = await this.#scanIntoState(
                        conversation,
                        current.state,
                        tail,
                        callContext,
                        active,
                    );
                }

                if (current.state.watermark >= tail && current.state.overflowed !== true) {
                    for (const entry of current.buffered ?? []) {
                        applyEntryToIndex(current.state, entry);
                    }

                    current.live = true;
                }

                current.buffered = undefined;

                if (scanned > 0) {
                    await this.#persist(id, current, callContext, epoch);
                }
            })();

            this.#busy.set(id, work);

            try {
                await work;
            } finally {
                this.#busy.delete(id);
                current.buffered = undefined;
            }

            if (!active() || this.#controls.get(id) !== current) {
                return unavailable;
            }
        }

        const { state } = control;
        const effectiveResetId = Math.max(headInfo.latestResetId, state.latestResetId);

        if (!headInfo.complete || state.overflowed === true) {
            return {
                complete: false,
                limitExceeded: true,
                limitReason: headInfo.complete ? inferOverflowReason(state) : "head_markers",
                state: cloneIndexState(state),
                effectiveResetId,
                indexedThrough: state.watermark,
            };
        }

        if (state.watermark < snapshotTail) {
            return {
                complete: false,
                state: cloneIndexState(state),
                effectiveResetId,
                indexedThrough: state.watermark,
            };
        }

        // Copied with its reset boundary before the await: a reset observed during it clears `state` in place.
        const result: ControlIndexResult = {
            complete: true,
            state: cloneIndexState(state),
            effectiveResetId,
            indexedThrough: Math.max(snapshotTail, state.watermark),
        };

        if (persist && state.watermark - control.persisted >= PERSIST_WATERMARK_DELTA) {
            await this.#persist(id, control, callContext, epoch);
        }

        return active() ? result : unavailable;
    }

    async #scanIntoState(
        conversation: Conversation,
        state: RecallIndexState,
        snapshotTail: number,
        callContext: typeof background,
        active: () => boolean,
    ): Promise<number> {
        const startId = state.watermark + 1;
        let cursor: Cursor | undefined;
        let entries = 0;
        let chars = 0;

        if (startId > snapshotTail) {
            return 0;
        }

        do {
            callContext.abortSignal?.throwIfAborted();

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

            if (!active()) {
                return entries;
            }

            for (const entry of page.items) {
                const size = entry.model === undefined ? 0 : rawEntryChars(entry.model);

                if (
                    entries >= RECALL_INDEX_STEP_ENTRIES ||
                    (entries > 0 && chars + size > RECALL_INDEX_STEP_CHARS)
                ) {
                    return entries;
                }

                entries++;
                chars += size;
                applyEntryToIndex(state, entry);

                if (state.overflowed === true) {
                    return entries;
                }
            }

            cursor = page.next;

            if (cursor !== undefined) {
                await yieldToEventLoop();
            }
        } while (cursor !== undefined);

        state.watermark = Math.max(state.watermark, snapshotTail);

        return entries;
    }

    #assertAuthorized(id: ConversationId, signal?: AbortSignal): void {
        signal?.throwIfAborted();

        if (!this.enabled()) {
            throw new Error("Total Recall is turned off.");
        }

        if (this.#app.pip.ownerOf(id) !== undefined) {
            throw new Error("Total Recall is not available in PiP.");
        }

        if (this.#app.parentOf(id) !== undefined) {
            throw new Error("Total Recall is only available in ordinary parent sessions.");
        }

        const by = this.#app.attribution.requesterOf(id);

        if (
            this.#app.sessionMeta(this.#app.rootOf(id)) === undefined ||
            by === undefined ||
            this.#app.steeringUser(id, by) === undefined
        ) {
            throw new Error("Total Recall requires an authorized steering user in this session.");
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
                `Per-turn Total Recall call limit (${String(RECALL_MAX_CALLS_PER_TURN)}) reached. Continue with what you already recalled or verify live state directly.`,
            );
        }

        if (RECALL_MAX_CHARS_PER_TURN - budget.chars < MIN_RESPONSE_BUDGET) {
            throw budgetReached();
        }

        budget.calls += 1;

        return budget;
    }

    #normalizeEntry(
        id: ConversationId,
        entry: EntryRecord,
        edit: ContextEdit | undefined,
        entryProvider: string | undefined,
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
            if (!isCitableEntry(entry, message) || message.role === "system") {
                continue;
            }

            let body =
                message.role === "assistant"
                    ? extractAssistantText(message.content, redactText)
                    : extractTextAndImages(message.content);

            if (message.role !== "toolResult" && body.trim() === "") {
                continue;
            }

            if (message.role === "user") {
                const from = FROM_PREFIX.exec(body);

                if (from !== null) {
                    authorAtTime ??= from[1]!;
                    body = body.slice(from[0].length);
                }
            } else if (message.role === "toolResult") {
                toolName ??= message.toolName || "tool";
            }

            role ??= message.role;

            if (at === undefined && typeof message.timestamp === "number") {
                at = message.timestamp;
            }

            segments.push(body.replace(LINE_FROM_PREFIX, "$1[quoted-from: $2]"));
        }

        if (role === undefined || segments.length === 0) {
            return undefined;
        }

        const joined = segments.join("\n\n");
        const text = redactText(joined);
        const safeAuthor = authorAtTime === undefined ? undefined : redactText(authorAtTime);
        const safeTool = toolName === undefined ? undefined : redactText(toolName);
        const { clipped, reason: clipReason } = detectClippedSource(entry, text);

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
        const limitReason = indexResult.limitReason ?? "control_metadata";
        const limited = indexResult.limitExceeded === true;
        const continuation = !limited && beforeEntryId !== undefined;
        const header = [
            `Search query=${JSON.stringify(query)}`,
            `mode=${mode}`,
            `role=${role}`,
            "shown=0/0",
            ...(limited
                ? ["limitExceeded=true", `limitReason=${limitReason}`]
                : [
                      "truncated=true",
                      "indexingInProgress=true",
                      `indexedThrough=e#${String(indexResult.indexedThrough)}`,
                  ]),
            `snapshotEntryId=${String(pageCeiling)}`,
            ...(continuation ? [`nextBeforeEntryId=${String(beforeEntryId)}`] : []),
        ].join(" | ");
        const body = limited
            ? `Total Recall is unavailable for this session epoch because its control metadata reached the supported safety ceiling (${formatLimitReason(limitReason)}). Retrying will not advance indexing; do not loop. Recall resumes automatically after a session reset, or verify live state directly.`
            : `Historical control metadata is still being indexed across a large unindexed gap (through e#${String(indexResult.indexedThrough)} of e#${String(controlTail)}). Call transcript_search again with the same parameters and snapshotEntryId=${String(pageCeiling)} to continue.`;
        const text = wrapEvidence(`${header}\n\n${body}`);

        budget.chars += text.length;

        return {
            text,
            details: {
                kind: "transcript_search",
                query,
                mode,
                role,
                totalHits: 0,
                ...(limited
                    ? { limitExceeded: true, limitReason }
                    : {
                          truncated: true,
                          indexingInProgress: true,
                          indexedThrough: indexResult.indexedThrough,
                      }),
                snapshotEntryId: pageCeiling,
                ...(continuation ? { nextBeforeEntryId: beforeEntryId } : {}),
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
        const limitReason = indexResult.limitReason ?? "control_metadata";
        const limited = indexResult.limitExceeded === true;
        const text = wrapEvidence(
            limited
                ? `--- e#${String(targetEntryId)} [unsupported control limit] ---\nstatus=limit_exceeded | limitReason=${limitReason} | snapshotEntryId=${String(controlTail)}\nTotal Recall is unavailable for this session epoch because its control metadata reached the supported safety ceiling (${formatLimitReason(limitReason)}). Retrying will not advance verification; do not loop. Recall resumes automatically after a session reset, or verify live state directly.`
                : `--- e#${String(targetEntryId)} [indexing in progress] ---\nstatus=incomplete | indexedThrough=e#${String(indexResult.indexedThrough)} | snapshotEntryId=${String(controlTail)}\nHistorical control metadata (resets, edits, provider boundaries) is still being indexed across a large unindexed gap. Call transcript_read({ entryId: ${String(targetEntryId)} }) again to continue verification.`,
        );

        budget.chars += text.length;

        return {
            text,
            details: {
                kind: "transcript_read",
                targetEntryId,
                ...(limited
                    ? { limitExceeded: true, limitReason }
                    : { incomplete: true, indexedThrough: indexResult.indexedThrough }),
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

        const beforeEntryId = entryIdArg(request.beforeEntryId, "beforeEntryId", 1);
        const afterEntryId = entryIdArg(request.afterEntryId, "afterEntryId", 0);
        const requestedSnapshot = entryIdArg(request.snapshotEntryId, "snapshotEntryId", 1);
        const limit = clampedArg(
            request.limit,
            "limit",
            RECALL_DEFAULT_SEARCH_LIMIT,
            1,
            RECALL_MAX_SEARCH_LIMIT,
        );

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

        // An older snapshot only bounds the page; the controls come from the live tail.
        const pageCeiling =
            requestedSnapshot === undefined ? liveTail : Math.min(requestedSnapshot, liveTail);
        const controlTail = liveTail;
        const headInfo = await this.#scanHeadMarkers(id, controlTail, callContext);
        const indexResult = await this.#ensureControlIndex(
            id,
            conversation,
            controlTail,
            headInfo,
            callContext,
        );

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

        const editMap = effectiveEditMapAt(indexResult.state.edits, controlTail);
        const editEntryCache = new Map<number, EntryRecord | null>();
        const minId = Math.max(
            indexResult.effectiveResetId + 1,
            afterEntryId === undefined ? 1 : afterEntryId + 1,
        );
        const maxId =
            beforeEntryId === undefined ? pageCeiling : Math.min(pageCeiling, beforeEntryId - 1);

        const initialProvider = (await this.#app.agentState(id))?.model?.provider;
        const scannedCandidates: NormalizedEntry[] = [];
        let scannedEntries = 0;
        let scannedChars = 0;
        let truncatedByScan = false;
        let lastScannedEntryId: number | undefined;

        if (maxId >= minId) {
            let cursor: Cursor | undefined;
            let stop = false;

            do {
                signal?.throwIfAborted();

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

                    const { edit, messages: effectiveMessages } = await this.#effective(
                        id,
                        entry,
                        editMap,
                        editEntryCache,
                        callContext,
                    );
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
                    lastScannedEntryId = entryId;

                    const normalized = this.#normalizeEntry(
                        id,
                        entry,
                        edit,
                        resolveEntryProvider(
                            entry,
                            effectiveMessages,
                            indexResult.state.providers,
                            editMap,
                            controlTail,
                            initialProvider,
                        ),
                        true,
                    );

                    if (normalized !== undefined) {
                        scannedCandidates.push(normalized);
                    }
                }

                cursor = stop ? undefined : page.next;

                if (cursor !== undefined) {
                    await yieldToEventLoop();
                }
            } while (cursor !== undefined);
        }

        // Settings, permissions, and secrets can change while the scan awaits I/O.
        const currentProvider = (await this.#app.agentState(id))?.model?.provider;

        this.#app.secrets.sync();
        this.#assertAuthorized(id, signal);
        const crossProvider = this.crossProviderEnabled();

        const lowerMatch = (lower: string): number => {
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

        const matchText = (text: string): number => {
            const lower = text.toLowerCase();

            return originalIndex(text, lower, lowerMatch(lower));
        };

        let sawProviderWithheld = false;
        let totalHits = 0;
        // Newest first, so `beforeEntryId` paging reaches every eligible hit exactly once.
        const selected: TranscriptSearchHit[] = [];

        for (const normalized of scannedCandidates) {
            if (isWithheld(normalized, currentProvider, crossProvider)) {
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
                    ...(matchPos > RECALL_READ_LEAD_CHARS
                        ? { offset: matchPos - RECALL_READ_LEAD_CHARS }
                        : {}),
                    ...(normalized.clipped ? { clipped: true } : {}),
                    ...(normalized.clipReason === undefined
                        ? {}
                        : { clipReason: normalized.clipReason }),
                });
            }
        }

        const maxInnerChars = innerCharsFor(budget, RECALL_MAX_SEARCH_RESPONSE_CHARS);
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
            throw budgetReached();
        }

        const hasMoreInScan = included.length < totalHits;
        const nextBeforeEntryId = hasMoreInScan ? included.at(-1)!.entryId : scanContinuation;
        const truncated = hasMoreInScan || scanContinuation !== undefined;

        const finalHeader = buildHeader(included.length, truncated, nextBeforeEntryId);
        const nextCall = () =>
            `transcript_search(${jsonArgs({
                query,
                ...(mode === "keywords" ? {} : { mode }),
                ...(role === "all" ? {} : { role }),
                ...(afterEntryId === undefined ? {} : { afterEntryId }),
                ...(request.limit === undefined ? {} : { limit }),
                beforeEntryId: nextBeforeEntryId,
                snapshotEntryId: pageCeiling,
            })})`;
        const empty =
            nextBeforeEntryId === undefined
                ? "No matching entries found."
                : `No matches in e#${String(nextBeforeEntryId)}–e#${String(maxId)}. Entries before e#${String(nextBeforeEntryId)} were not searched yet, so this is not evidence that they do not match. Continue with ${nextCall()}.`;
        let inner =
            hitLines.length === 0
                ? `${finalHeader}\n\n${empty}`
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
                    ...(hit.offset === undefined ? {} : { offset: hit.offset }),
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

        const before = clampedArg(request.before, "before", 1, 0, RECALL_MAX_WINDOW);
        const after = clampedArg(request.after, "after", 1, 0, RECALL_MAX_WINDOW);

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

        const maxChars = clampedArg(
            request.maxChars,
            "maxChars",
            RECALL_DEFAULT_READ_CHARS,
            200,
            RECALL_MAX_READ_CHARS,
        );

        const budget = this.#reserveCall(id, meta?.turnKey);

        const notFound = (): never => {
            this.#assertAuthorized(id, signal);

            throw new Error("Entry not found.");
        };

        this.#app.secrets.sync();

        const callContext = signal === undefined ? background : withAbortSignal(signal, background);
        const conversation = await this.#app.conversation(id);
        const snapshotTail = await this.#captureSnapshotTail(conversation, undefined, callContext);

        if (snapshotTail === 0 || targetEntryId > snapshotTail) {
            notFound();
        }

        const headInfo = await this.#scanHeadMarkers(id, snapshotTail, callContext);

        if (headInfo.complete && targetEntryId <= headInfo.latestResetId) {
            notFound();
        }

        const targetEntry = await this.#lookupVisibleEntry(id, targetEntryId, callContext);

        if (targetEntry === undefined || !isCitableEntry(targetEntry)) {
            notFound();
        }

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
            notFound();
        }

        const editMap = effectiveEditMapAt(indexResult.state.edits, snapshotTail);
        const editEntryCache = new Map<number, EntryRecord | null>();
        const currentProvider = (await this.#app.agentState(id))?.model?.provider;

        this.#app.secrets.sync();
        this.#assertAuthorized(id, signal);
        const crossProvider = this.crossProviderEnabled();

        const normalize = async (entry: EntryRecord): Promise<NormalizedEntry | undefined> => {
            const { edit, messages } = await this.#effective(
                id,
                entry,
                editMap,
                editEntryCache,
                callContext,
            );
            const provider = resolveEntryProvider(
                entry,
                messages,
                indexResult.state.providers,
                editMap,
                snapshotTail,
                currentProvider,
            );

            return this.#normalizeEntry(id, entry, edit, provider, true);
        };

        const resolvedTarget = (await normalize(targetEntry!)) ?? notFound();

        const withheldResult = (): TranscriptReadResult => {
            budget.chars += PROVIDER_WITHHELD_MESSAGE.length;

            return {
                text: PROVIDER_WITHHELD_MESSAGE,
                details: { kind: "transcript_read", targetEntryId, entries: [] },
            };
        };

        if (isWithheld(resolvedTarget, currentProvider, crossProvider)) {
            this.#assertAuthorized(id, signal);

            return withheldResult();
        }

        const seek = async (
            count: number,
            order: "ascending" | "descending",
        ): Promise<NormalizedEntry[]> => {
            const found: NormalizedEntry[] = [];
            const [minId, maxId] =
                order === "descending"
                    ? [indexResult.effectiveResetId + 1, targetEntryId - 1]
                    : [targetEntryId + 1, snapshotTail];
            let cursor: Cursor | undefined;
            let checked = 0;

            if (offset !== 0 || count === 0 || minId > maxId) {
                return found;
            }

            do {
                signal?.throwIfAborted();

                const page = await conversation.entries(
                    {
                        minEntryId: minId as unknown as EntryId,
                        maxEntryId: maxId as unknown as EntryId,
                        order,
                    },
                    Math.max(16, count * 4),
                    cursor,
                    callContext,
                );

                for (const entry of page.items) {
                    checked++;

                    if (entry.kind === "pi.reset" || checked > MAX_NEIGHBOR_SEEK_ENTRIES) {
                        return found;
                    }

                    const normalized = await normalize(entry);

                    if (
                        normalized !== undefined &&
                        !isWithheld(normalized, currentProvider, crossProvider)
                    ) {
                        found.push(normalized);

                        if (found.length >= count) {
                            return found;
                        }
                    }
                }

                cursor = page.next;
            } while (cursor !== undefined);

            return found;
        };

        const beforeBuffer = await seek(before, "descending");
        const afterBuffer = await seek(after, "ascending");

        const postProvider = (await this.#app.agentState(id))?.model?.provider;

        this.#app.secrets.sync();
        this.#assertAuthorized(id, signal);
        const postCrossProvider = this.crossProviderEnabled();
        const isWithheldNow = (entry: NormalizedEntry): boolean =>
            isWithheld(entry, postProvider, postCrossProvider);

        if (isWithheldNow(resolvedTarget)) {
            return withheldResult();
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

        const maxInnerChars = innerCharsFor(budget, maxChars);
        const showCrossProviderFor = (entry: NormalizedEntry): boolean =>
            postCrossProvider &&
            postProvider !== undefined &&
            entry.providerAtTime !== undefined &&
            entry.providerAtTime !== postProvider;
        const neighborCount = beforeEntries.length + afterEntries.length;
        const perNeighborCap =
            neighborCount > 0
                ? Math.max(160, Math.floor(Math.floor(maxInnerChars * 0.4) / neighborCount))
                : 0;

        const formatNeighbor = (entry: NormalizedEntry): string => {
            const header = formatReadHeader(entry, false, showCrossProviderFor(entry));

            if (entry.text.length <= perNeighborCap) {
                return `${header}${entry.text}`;
            }

            const notice = `\n… [neighbor truncated; call transcript_read({ entryId: ${String(entry.entryId)} }) for full text]`;

            return `${header}${entry.text.slice(0, Math.max(1, perNeighborCap - notice.length))}${notice}`;
        };

        const targetText = finalTarget.text;
        const targetHeader = formatReadHeader(finalTarget, true, showCrossProviderFor(finalTarget));
        const moreFooter = (next: number) =>
            `\n--- more: call transcript_read({ entryId: ${String(finalTarget.entryId)}, offset: ${String(next)} }) ---`;
        let includedBefore = beforeEntries;
        let includedAfter = afterEntries;
        let nextOffset: number | undefined;
        let tooSmall = false;

        const render = (): string => {
            const shownBefore = includedBefore.map(formatNeighbor);
            const shownAfter = includedAfter.map(formatNeighbor);
            const room =
                maxInnerChars -
                defang([...shownBefore, targetHeader, ...shownAfter].join("\n\n")).length;
            const rest = targetText.slice(offset);
            let body = rest;

            nextOffset = undefined;
            tooSmall = false;

            if (offset >= targetText.length) {
                body =
                    targetText.length === 0
                        ? "(empty)"
                        : `(end of entry reached at offset ${String(offset)}; total length ${String(targetText.length)} chars)`;
            } else if (defang(rest).length > room) {
                const fitted = fitDefanged(rest, room - moreFooter(targetText.length).length);
                const end = offset + Math.max(1, fitted.length);

                tooSmall = fitted.length < Math.min(RECALL_MIN_PAGE_CHARS, rest.length);

                body = targetText.slice(offset, end);
                nextOffset = end < targetText.length ? end : undefined;
            }

            const footer = nextOffset === undefined ? "" : moreFooter(nextOffset);

            return [...shownBefore, `${targetHeader}${body}${footer}`, ...shownAfter].join("\n\n");
        };

        let inner = render();

        const starved = () =>
            nextOffset !== undefined && nextOffset - offset < RECALL_MIN_PAGE_CHARS;

        if (
            neighborCount > 0 &&
            (defang(inner).length > maxInnerChars || nextOffset !== undefined)
        ) {
            const withNeighbors = { inner, nextOffset, starved: starved() };

            includedBefore = [];
            includedAfter = [];
            inner = render();

            // Neighbors give way only when the target then fits whole, or would be starved with them.
            if (
                nextOffset !== undefined &&
                !withNeighbors.starved &&
                defang(withNeighbors.inner).length <= maxInnerChars
            ) {
                includedBefore = beforeEntries;
                includedAfter = afterEntries;
                inner = withNeighbors.inner;
                nextOffset = withNeighbors.nextOffset;
            }
        }

        // A page must hold its footer and some text, so that nextOffset never skips text.
        if (tooSmall) {
            if (maxInnerChars + EVIDENCE_OVERHEAD < maxChars) {
                throw budgetReached();
            }

            const needed =
                EVIDENCE_OVERHEAD +
                defang(`${targetHeader}${moreFooter(targetText.length)}`).length +
                RECALL_MIN_PAGE_CHARS;

            throw new Error(
                `maxChars=${String(maxChars)} cannot hold e#${String(finalTarget.entryId)}'s header, ${String(RECALL_MIN_PAGE_CHARS)} characters, and the page footer. Call again with a maxChars of at least ${String(needed)}.`,
            );
        }

        if (defang(inner).length > maxInnerChars) {
            inner = fitDefanged(inner, maxInnerChars);
        }

        const hasMore = nextOffset !== undefined;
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

        // `options.at` only bounds the candidates; reset and edit controls come from the live tail.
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

        // Fail closed: incomplete or capped controls never certify a carried citation.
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
        const epochs = headInfo.epochs
            .filter(
                (epoch) =>
                    epoch.compactionId <= candidateCeiling &&
                    editMap.get(epoch.compactionId)?.action !== "omit",
            )
            .reverse();
        const { effectiveResetId } = indexResult;

        for (const candidateId of wanted) {
            signal?.throwIfAborted();

            if (candidateId <= effectiveResetId || candidateId > candidateCeiling) {
                continue;
            }

            if (editMap.get(candidateId)?.action === "omit") {
                continue;
            }

            const entry = await this.#lookupVisibleEntry(id, candidateId, callContext);
            const normalized =
                entry === undefined
                    ? undefined
                    : this.#normalizeEntry(
                          id,
                          entry,
                          (await this.#effective(id, entry, editMap, editEntryCache, callContext))
                              .edit,
                          undefined,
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

        if (!this.enabled() || !this.#isEligibleConversation(id)) {
            return { valid: new Map(), latestResetId: 0, epochs: [] };
        }

        return { valid, latestResetId: effectiveResetId, epochs };
    }

    /**
     * Build verified reset, edit (omit/replace), and provider-span controls for `id` against its committed live tail.
     * Reuses the live Recall index when Recall is enabled; when Recall is disabled, performs a bounded read-only scan
     * without mutating caches or persisting `RecallIndexDoc`. Always fails closed on unavailable, incomplete, or
     * capped controls rather than falling back to unverified raw history.
     */
    async inspectHistoryControls(
        id: ConversationId,
        options?: { readonly signal?: AbortSignal },
    ): Promise<HistoryControls> {
        const signal = options?.signal;

        signal?.throwIfAborted();

        if (!this.#isEligibleConversation(id) || this.#app.durableStorage() === undefined) {
            return { status: "unavailable", reason: "Conversation or storage is unavailable." };
        }

        const callContext = signal === undefined ? background : withAbortSignal(signal, background);
        const conversation = await this.#app.harness.conversation(id, callContext);

        if (conversation === undefined) {
            return { status: "unavailable", reason: "Conversation history is unavailable." };
        }

        const liveTail = await this.#captureSnapshotTail(conversation, undefined, callContext);

        if (!this.#isEligibleConversation(id)) {
            return { status: "unavailable", reason: "Conversation is no longer eligible." };
        }

        if (liveTail === 0) {
            return {
                status: "ready",
                liveTail: 0,
                effectiveResetId: 0,
                resolveEffective: async (entry) => ({
                    edit: undefined,
                    messages: entry.model ?? [],
                }),
                resolveProvider: (_entry, _messages, fallbackProvider) => fallbackProvider,
            };
        }

        const headInfo = await this.#scanHeadMarkers(id, liveTail, callContext);

        if (!headInfo.complete) {
            return {
                status: "limit_exceeded",
                liveTail,
                limitReason: "head_markers",
                reason: formatLimitReason("head_markers"),
            };
        }

        let state: RecallIndexState;
        let effectiveResetId: number;

        if (this.enabled()) {
            const indexResult = await this.#ensureControlIndex(
                id,
                conversation,
                liveTail,
                headInfo,
                callContext,
                { persistOnComplete: false },
            );

            if (!indexResult.complete) {
                if (indexResult.limitExceeded === true) {
                    const limitReason = indexResult.limitReason ?? "control_metadata";

                    return {
                        status: "limit_exceeded",
                        liveTail,
                        limitReason,
                        reason: formatLimitReason(limitReason),
                    };
                }

                if (!this.enabled() || !this.#isEligibleConversation(id)) {
                    return {
                        status: "unavailable",
                        reason: "History controls became unavailable while indexing.",
                    };
                }

                return {
                    status: "incomplete",
                    liveTail,
                    indexedThrough: indexResult.indexedThrough,
                    retryable: true,
                };
            }

            state = indexResult.state;
            effectiveResetId = indexResult.effectiveResetId;
        } else {
            const ephemeral: RecallIndexState = {
                ...emptyIndexState(Number(id)),
                latestResetId: headInfo.latestResetId,
                watermark: headInfo.latestResetId,
            };

            await this.#scanIntoState(conversation, ephemeral, liveTail, callContext, () =>
                this.#isEligibleConversation(id),
            );

            if (!this.#isEligibleConversation(id)) {
                return { status: "unavailable", reason: "Conversation is no longer eligible." };
            }

            if (ephemeral.overflowed === true) {
                const limitReason = inferOverflowReason(ephemeral);

                return {
                    status: "limit_exceeded",
                    liveTail,
                    limitReason,
                    reason: formatLimitReason(limitReason),
                };
            }

            if (ephemeral.watermark < liveTail) {
                return {
                    status: "incomplete",
                    liveTail,
                    indexedThrough: ephemeral.watermark,
                    retryable: false,
                };
            }

            state = ephemeral;
            effectiveResetId = Math.max(headInfo.latestResetId, ephemeral.latestResetId);
        }

        const editMap = effectiveEditMapAt(state.edits, liveTail);
        const editEntryCache = new Map<number, EntryRecord | null>();
        const providers = state.providers;

        return {
            status: "ready",
            liveTail,
            effectiveResetId,
            resolveEffective: (entry) =>
                this.#effective(id, entry, editMap, editEntryCache, callContext),
            resolveProvider: (entry, messages, fallbackProvider) =>
                resolveEntryProvider(
                    entry,
                    messages,
                    providers,
                    editMap,
                    liveTail,
                    fallbackProvider,
                ),
        };
    }
}
