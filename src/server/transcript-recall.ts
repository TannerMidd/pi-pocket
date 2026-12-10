/**
 * Authorized, bounded, same-session historical transcript recall (`transcript_search`, `transcript_read`)
 * and compaction citation verification (`verifyCompactionSources`).
 *
 * Enforces every Pi Pocket trust and privacy boundary:
 * - Same-session only (fork-aware through Pi Durable's `conversation.entries`, clamped to `<= parent.at`).
 * - Hard-clamped at the newest visible `pi.reset` (no override flag).
 * - Excludes `pi.system`, `pi.compaction`, `pi.reset`, `pocket.extension-command`, `pocket.from-pi`,
 *   non-context `!!` shell entries, omitted entries, aborted/error/deferred assistant messages,
 *   thinking/redacted_thinking blocks, raw image base64 data, and recursive recall tool calls/results.
 * - Redacts hidden values (`secrets.sync()` + `hidden.replace`) BEFORE search matching or snippet creation.
 * - Neutralizes `[from: Name] ` into `author_at_time` metadata and defangs the entire payload inside one
 *   `<historical-transcript-evidence>` envelope.
 * - Withholds earlier-provider turns by default until `crossProviderRecall` is explicitly enabled.
 * - Enforces authorization both before scanning and synchronously right before returning, plus a
 *   `codemode`-proof per-turn cumulative call and character budget.
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type {
    ContextEdit,
    ConversationId,
    Cursor,
    EntryId,
    EntryRecord,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { detectClippedSource, isCitableEntry } from "./compaction-evidence.ts";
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
};

export type TranscriptSearchRequest = {
    query: string;
    mode?: RecallSearchMode;
    role?: RecallSearchRole;
    beforeEntryId?: number;
    afterEntryId?: number;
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
const MAX_HEADER_WALK_ENTRIES = 20_000;
const MAX_VERIFY_SCAN_ENTRIES = RECALL_MAX_SCAN_ENTRIES * 5;
const MAX_READ_SCAN_ENTRIES = RECALL_MAX_SCAN_ENTRIES * 2;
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

/** Collect `entry.edits` in descending scan order (first-seen-wins; reverse within one entry's array). */
function collectEdits(edits: Map<number, ContextEdit>, entry: EntryRecord): void {
    if (entry.edits === undefined || entry.edits.length === 0) {
        return;
    }

    for (let i = entry.edits.length - 1; i >= 0; i--) {
        const edit = entry.edits[i]!;
        const targetId = Number(edit.target);

        if (!edits.has(targetId)) {
            edits.set(targetId, edit);
        }
    }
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

type ProviderTraceRecord = {
    readonly entryId: number;
    readonly isCompaction: boolean;
    readonly assistantProvider?: string;
    readonly callIds: readonly string[];
    readonly resultCallId?: string;
};

/**
 * Resolve conservative per-entry provider attribution from a descending trace of visited entries.
 * - Assistant entries carry their own provider (including aborted/error/deferred turns).
 * - Tool results inherit their calling assistant's provider via `toolCallId` (falling back to preceding/next assistant).
 * - User/note/shell turns inherit the assistant provider in their compaction epoch (next assistant in the same epoch,
 *   else preceding assistant so unreplied pre-switch turns stay conservatively attributed to the prior provider).
 */
function resolveProviderMap(
    descendingTrace: readonly ProviderTraceRecord[],
    currentProvider: string | undefined,
): Map<number, string | undefined> {
    const chrono = [...descendingTrace].reverse();
    const n = chrono.length;
    const prevAssistant: (string | undefined)[] = new Array<string | undefined>(n);
    const nextAssistant: (string | undefined)[] = new Array<string | undefined>(n);
    const callProvider = new Map<string, string>();

    let prev: string | undefined;

    for (let i = 0; i < n; i++) {
        const rec = chrono[i]!;

        prevAssistant[i] = prev;

        if (rec.assistantProvider !== undefined) {
            prev = rec.assistantProvider;

            for (const callId of rec.callIds) {
                callProvider.set(callId, rec.assistantProvider);
            }
        }
    }

    let next: string | undefined;

    for (let i = n - 1; i >= 0; i--) {
        const rec = chrono[i]!;

        if (rec.isCompaction) {
            next = undefined;
            nextAssistant[i] = undefined;
            continue;
        }

        if (rec.assistantProvider !== undefined) {
            next = rec.assistantProvider;
        }

        nextAssistant[i] = next;
    }

    const providers = new Map<number, string | undefined>();

    for (let i = 0; i < n; i++) {
        const rec = chrono[i]!;

        if (rec.assistantProvider !== undefined) {
            providers.set(rec.entryId, rec.assistantProvider);
        } else if (rec.resultCallId !== undefined) {
            providers.set(
                rec.entryId,
                callProvider.get(rec.resultCallId) ??
                    prevAssistant[i] ??
                    nextAssistant[i] ??
                    currentProvider,
            );
        } else {
            providers.set(rec.entryId, nextAssistant[i] ?? prevAssistant[i] ?? currentProvider);
        }
    }

    return providers;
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

    constructor(app: PocketApp) {
        this.#app = app;
    }

    enabled(): boolean {
        return this.#app.loader.enabled(TRANSCRIPT_RECALL_FILE);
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

        if (by === undefined || this.#app.steeringUser(id, by) === undefined) {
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
        const currentProvider = (await this.#app.agentState(id))?.model?.provider;
        const crossProvider = this.crossProviderEnabled();

        const edits = new Map<number, ContextEdit>();
        const providerTrace: ProviderTraceRecord[] = [];
        const scannedCandidates: NormalizedEntry[] = [];
        let sawProviderWithheld = false;
        let scannedEntries = 0;
        let scannedChars = 0;
        let walkedTotal = 0;
        let truncatedByScan = false;
        let lastScannedEntryId: number | undefined;
        let totalHits = 0;
        const userHits: TranscriptSearchHit[] = [];
        const otherHits: TranscriptSearchHit[] = [];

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

        let cursor: Cursor | undefined;
        let stop = false;
        let pendingCallIds = new Set<string>();

        do {
            signal?.throwIfAborted();

            const page = await conversation.entries({}, RECALL_SCAN_PAGE_SIZE, cursor, callContext);

            for (const entry of page.items) {
                walkedTotal++;

                if (walkedTotal > MAX_HEADER_WALK_ENTRIES) {
                    truncatedByScan = true;
                    stop = true;
                    break;
                }

                const entryId = Number(entry.id);

                if (entry.kind === "pi.reset") {
                    stop = true;
                    break;
                }

                collectEdits(edits, entry);

                const edit = edits.get(entryId);
                const effectiveMessages =
                    edit?.action === "omit"
                        ? []
                        : edit?.action === "replace"
                          ? edit.messages
                          : (entry.model ?? []);

                if (edit?.action !== "omit") {
                    const assistantProvider =
                        entry.kind === "pi.system" || entry.kind === "pi.compaction"
                            ? undefined
                            : assistantProviderOf(effectiveMessages);
                    const callIds =
                        assistantProvider === undefined
                            ? []
                            : assistantToolCallIds(effectiveMessages);
                    const resultCallId =
                        entry.kind === "pi.system" || entry.kind === "pi.compaction"
                            ? undefined
                            : toolResultCallIdOf(effectiveMessages);

                    providerTrace.push({
                        entryId,
                        isCompaction: entry.kind === "pi.compaction",
                        ...(assistantProvider === undefined ? {} : { assistantProvider }),
                        callIds,
                        ...(resultCallId === undefined ? {} : { resultCallId }),
                    });

                    for (const callId of callIds) {
                        pendingCallIds.delete(callId);
                    }
                }

                const outsideRange =
                    (afterEntryId !== undefined && entryId <= afterEntryId) ||
                    (beforeEntryId !== undefined && entryId >= beforeEntryId);

                if (afterEntryId !== undefined && entryId <= afterEntryId) {
                    // Keep walking only while needed to resolve calling assistant provider of already-scanned tool results.
                    if (crossProvider || pendingCallIds.size === 0) {
                        stop = true;
                        break;
                    }

                    continue;
                }

                if (outsideRange) {
                    continue;
                }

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
                    undefined,
                    currentProvider,
                    true,
                    true,
                );

                if (normalized === undefined) {
                    continue;
                }

                if (!crossProvider) {
                    const resultCallId = toolResultCallIdOf(effectiveMessages);

                    if (resultCallId !== undefined) {
                        pendingCallIds.add(resultCallId);
                    }
                }

                scannedCandidates.push(normalized);
            }

            cursor = stop ? undefined : page.next;

            if (cursor !== undefined) {
                await yieldToEventLoop();
            }
        } while (cursor !== undefined);

        const providerMap = resolveProviderMap(providerTrace, currentProvider);

        for (const normalized of scannedCandidates) {
            const entryProvider = providerMap.get(normalized.entryId);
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

            const matchPos = matchText(normalized.text);

            if (matchPos === -1) {
                continue;
            }

            totalHits++;
            const hit: TranscriptSearchHit = {
                entryId: normalized.entryId,
                role: normalized.role,
                ...(normalized.toolName === undefined ? {} : { toolName: normalized.toolName }),
                ...(normalized.authorAtTime === undefined
                    ? {}
                    : { authorAtTime: normalized.authorAtTime }),
                ...(normalized.at === undefined ? {} : { at: normalized.at }),
                snippet: buildSnippet(normalized.text, matchPos, RECALL_MAX_SNIPPET_CHARS),
                ...(normalized.clipped ? { clipped: true } : {}),
                ...(normalized.clipReason === undefined
                    ? {}
                    : { clipReason: normalized.clipReason }),
            };

            if (normalized.role === "user") {
                if (userHits.length < limit) {
                    userHits.push(hit);
                }
            } else if (otherHits.length < limit) {
                otherHits.push(hit);
            }
        }

        // Select up to `limit` hits with human-hit priority when `role === "all"`.
        let selected: TranscriptSearchHit[];

        if (role !== "all") {
            selected = (role === "user" ? userHits : otherHits).slice(0, limit);
        } else if (userHits.length === 0) {
            selected = otherHits.slice(0, limit);
        } else if (otherHits.length === 0) {
            selected = userHits.slice(0, limit);
        } else {
            const reservedUser = Math.min(userHits.length, Math.ceil(limit / 2));
            const pickedUsers = userHits.slice(0, reservedUser);
            const restPool = [...userHits.slice(reservedUser), ...otherHits].sort(
                (a, b) => b.entryId - a.entryId,
            );

            selected = [...pickedUsers, ...restPool.slice(0, limit - reservedUser)].sort(
                (a, b) => b.entryId - a.entryId,
            );
        }

        // Re-check authorization synchronously right before formatting/returning.
        this.#assertAuthorized(id, signal);

        const remainingBudget = RECALL_MAX_CHARS_PER_TURN - budget.chars;

        if (remainingBudget < MIN_RESPONSE_BUDGET) {
            throw new Error(
                `Per-turn transcript recall character budget (${String(RECALL_MAX_CHARS_PER_TURN)}) reached. Continue with what you already recalled or verify live state directly.`,
            );
        }

        const maxResponseChars = Math.min(RECALL_MAX_SEARCH_RESPONSE_CHARS, remainingBudget);
        const maxInnerChars = Math.max(64, maxResponseChars - EVIDENCE_OVERHEAD);

        let truncated = truncatedByScan || totalHits > selected.length;
        let nextBeforeEntryId = truncatedByScan ? lastScannedEntryId : undefined;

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
            const candidateHeader = buildHeader(
                included.length + 1,
                truncated || included.length + 1 < selected.length,
                nextBeforeEntryId,
            );
            const candidateInner =
                hitLines.length === 0
                    ? `${candidateHeader}\n\n${line}`
                    : `${candidateHeader}\n\n${hitLines.join("\n")}\n${line}`;

            if (defang(candidateInner).length > maxInnerChars) {
                truncated = true;
                break;
            }

            included.push(hit);
            hitLines.push(line);
        }

        if (truncated && nextBeforeEntryId === undefined && included.length > 0) {
            nextBeforeEntryId = included.at(-1)!.entryId;
        }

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
        const currentProvider = (await this.#app.agentState(id))?.model?.provider;
        const crossProvider = this.crossProviderEnabled();

        const edits = new Map<number, ContextEdit>();
        const providerTrace: ProviderTraceRecord[] = [];
        const rawAfterBuffer: NormalizedEntry[] = [];
        const rawBeforeBuffer: NormalizedEntry[] = [];
        let rawTarget: NormalizedEntry | undefined;
        let unresolvedCallIds = new Set<string>();
        let needsPrecedingAssistant = false;
        let scanned = 0;
        let cursor: Cursor | undefined;
        let stop = false;

        do {
            signal?.throwIfAborted();

            const page = await conversation.entries({}, RECALL_SCAN_PAGE_SIZE, cursor, callContext);

            for (const entry of page.items) {
                scanned++;

                if (scanned > MAX_READ_SCAN_ENTRIES) {
                    stop = true;
                    break;
                }

                const entryId = Number(entry.id);

                if (entry.kind === "pi.reset") {
                    stop = true;
                    break;
                }

                collectEdits(edits, entry);

                const edit = edits.get(entryId);
                const effectiveMessages =
                    edit?.action === "omit"
                        ? []
                        : edit?.action === "replace"
                          ? edit.messages
                          : (entry.model ?? []);

                if (edit?.action !== "omit") {
                    const assistantProvider =
                        entry.kind === "pi.system" || entry.kind === "pi.compaction"
                            ? undefined
                            : assistantProviderOf(effectiveMessages);
                    const callIds =
                        assistantProvider === undefined
                            ? []
                            : assistantToolCallIds(effectiveMessages);
                    const resultCallId =
                        entry.kind === "pi.system" || entry.kind === "pi.compaction"
                            ? undefined
                            : toolResultCallIdOf(effectiveMessages);

                    providerTrace.push({
                        entryId,
                        isCompaction: entry.kind === "pi.compaction",
                        ...(assistantProvider === undefined ? {} : { assistantProvider }),
                        callIds,
                        ...(resultCallId === undefined ? {} : { resultCallId }),
                    });

                    if (assistantProvider !== undefined) {
                        needsPrecedingAssistant = false;

                        for (const callId of callIds) {
                            unresolvedCallIds.delete(callId);
                        }
                    }
                }

                if (entryId > targetEntryId) {
                    if (after > 0 && offset === 0) {
                        const normalized = this.#normalizeEntry(
                            id,
                            entry,
                            edit,
                            undefined,
                            currentProvider,
                            true,
                            true,
                        );

                        if (normalized !== undefined) {
                            rawAfterBuffer.push(normalized);

                            if (rawAfterBuffer.length > after * 4) {
                                rawAfterBuffer.shift();
                            }
                        }
                    }

                    continue;
                }

                if (entryId === targetEntryId) {
                    rawTarget = this.#normalizeEntry(
                        id,
                        entry,
                        edit,
                        undefined,
                        currentProvider,
                        true,
                        true,
                    );

                    if (rawTarget === undefined) {
                        stop = true;
                        break;
                    }

                    if (!crossProvider) {
                        const resultCallId = toolResultCallIdOf(effectiveMessages);

                        if (resultCallId !== undefined) {
                            unresolvedCallIds.add(resultCallId);
                        }

                        if (rawTarget.role !== "assistant") {
                            needsPrecedingAssistant = true;
                        }
                    }

                    if (
                        (before === 0 || offset > 0) &&
                        unresolvedCallIds.size === 0 &&
                        !needsPrecedingAssistant
                    ) {
                        stop = true;
                        break;
                    }

                    continue;
                }

                // entryId < targetEntryId
                if (rawTarget === undefined) {
                    stop = true;
                    break;
                }

                if (offset === 0 && rawBeforeBuffer.length < before) {
                    const normalized = this.#normalizeEntry(
                        id,
                        entry,
                        edit,
                        undefined,
                        currentProvider,
                        true,
                        true,
                    );

                    if (normalized !== undefined) {
                        if (!crossProvider) {
                            const resultCallId = toolResultCallIdOf(effectiveMessages);

                            if (resultCallId !== undefined) {
                                unresolvedCallIds.add(resultCallId);
                            }
                        }

                        rawBeforeBuffer.push(normalized);
                    }
                }

                if (
                    (offset > 0 || rawBeforeBuffer.length >= before) &&
                    unresolvedCallIds.size === 0 &&
                    !needsPrecedingAssistant
                ) {
                    stop = true;
                    break;
                }
            }

            cursor = stop ? undefined : page.next;

            if (cursor !== undefined) {
                await yieldToEventLoop();
            }
        } while (cursor !== undefined);

        // Re-check authorization synchronously right before returning.
        this.#assertAuthorized(id, signal);

        if (rawTarget === undefined) {
            throw new Error("Entry not found.");
        }

        const providerMap = resolveProviderMap(providerTrace, currentProvider);

        const attachProvider = (entry: NormalizedEntry): NormalizedEntry => {
            const entryProvider = providerMap.get(entry.entryId);
            const providerWithheld =
                !crossProvider &&
                currentProvider !== undefined &&
                entryProvider !== undefined &&
                entryProvider !== currentProvider;

            return {
                ...entry,
                ...(entryProvider === undefined ? {} : { providerAtTime: entryProvider }),
                providerWithheld,
            };
        };

        const target = attachProvider(rawTarget);
        const afterBuffer = rawAfterBuffer
            .map(attachProvider)
            .filter((entry) => !entry.providerWithheld)
            .slice(-after);
        const beforeBuffer = rawBeforeBuffer
            .map(attachProvider)
            .filter((entry) => !entry.providerWithheld)
            .slice(0, before);

        if (target.providerWithheld) {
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

        const remainingBudget = RECALL_MAX_CHARS_PER_TURN - budget.chars;

        if (remainingBudget < MIN_RESPONSE_BUDGET) {
            throw new Error(
                `Per-turn transcript recall character budget (${String(RECALL_MAX_CHARS_PER_TURN)}) reached. Continue with what you already recalled or verify live state directly.`,
            );
        }

        const effectiveMaxChars = Math.min(maxChars, remainingBudget);
        const maxInnerChars = Math.max(64, effectiveMaxChars - EVIDENCE_OVERHEAD);
        const showCrossProviderFor = (entry: NormalizedEntry): boolean =>
            crossProvider &&
            currentProvider !== undefined &&
            entry.providerAtTime !== undefined &&
            entry.providerAtTime !== currentProvider;

        const beforeEntries = offset === 0 ? beforeBuffer.reverse() : [];
        const afterEntries = offset === 0 ? afterBuffer.reverse() : [];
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

        const targetHeader = formatReadHeader(target, true, showCrossProviderFor(target));
        const footerEstimate = `\n--- more: call transcript_read({ entryId: ${String(target.entryId)}, offset: ${String(target.text.length)} }) ---`;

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

        if (offset >= target.text.length) {
            targetBody =
                target.text.length === 0
                    ? "(empty)"
                    : `(end of entry reached at offset ${String(offset)}; total length ${String(target.text.length)} chars)`;
        } else {
            const remainingTextLen = target.text.length - offset;

            if (remainingTextLen <= availableForTargetFull) {
                targetBody = target.text.slice(offset);
            } else {
                const sliceLen = Math.max(
                    1,
                    Math.min(remainingTextLen, availableForTargetWithFooter),
                );

                targetBody = target.text.slice(offset, offset + sliceLen);
                hasMore = offset + sliceLen < target.text.length;

                if (hasMore) {
                    nextOffset = offset + sliceLen;
                }
            }
        }

        const footer =
            hasMore && nextOffset !== undefined
                ? `\n--- more: call transcript_read({ entryId: ${String(target.entryId)}, offset: ${String(nextOffset)} }) ---`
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

            if (offset >= target.text.length) {
                targetBody = fitDefanged(targetBody, soloFull);
                hasMore = false;
                nextOffset = undefined;
                inner = `${targetHeader}${targetBody}`;
            } else if (defang(target.text.slice(offset)).length <= soloFull) {
                targetBody = target.text.slice(offset);
                hasMore = false;
                nextOffset = undefined;
                inner = `${targetHeader}${targetBody}`;
            } else {
                const fitted = fitDefanged(target.text.slice(offset), Math.max(1, soloWithFooter));
                const sliceLen = Math.max(1, fitted.length);

                targetBody = target.text.slice(offset, offset + sliceLen);
                hasMore = offset + sliceLen < target.text.length;
                nextOffset = hasMore ? offset + sliceLen : undefined;
                const soloFooter =
                    hasMore && nextOffset !== undefined
                        ? `\n--- more: call transcript_read({ entryId: ${String(target.entryId)}, offset: ${String(nextOffset)} }) ---`
                        : "";

                inner = `${targetHeader}${targetBody}${soloFooter}`;
            }

            if (defang(inner).length > maxInnerChars) {
                inner = fitDefanged(inner, maxInnerChars);
            }
        }

        const text = wrapEvidence(inner);

        budget.chars += text.length;

        const windowEntries = [...includedBefore, target, ...includedAfter];

        return {
            text,
            details: {
                kind: "transcript_read",
                targetEntryId: target.entryId,
                ...(hasMore ? { hasMore: true, nextOffset } : {}),
                entries: windowEntries.map((entry) => ({
                    entryId: entry.entryId,
                    role: entry.role,
                    ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
                    ...(entry.at === undefined ? {} : { at: entry.at }),
                    ...(entry.entryId === target.entryId ? { isTarget: true } : {}),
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
        const epochs: CompactionEpochMarker[] = [];

        if (
            this.#app.pip.ownerOf(id) !== undefined ||
            this.#app.parentOf(id) !== undefined ||
            this.#app.sessionMeta(this.#app.rootOf(id)) === undefined
        ) {
            return { valid, latestResetId: 0, epochs };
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
            return { valid, latestResetId: 0, epochs };
        }

        const edits = new Map<number, ContextEdit>();
        let latestResetId = 0;
        let scanned = 0;
        let cursor: Cursor | undefined;
        let stop = false;
        const query = options?.at === undefined ? {} : { maxEntryId: options.at };

        do {
            signal?.throwIfAborted();

            const page = await conversation.entries(
                query,
                RECALL_SCAN_PAGE_SIZE,
                cursor,
                callContext,
            );

            for (const entry of page.items) {
                scanned++;

                if (scanned > MAX_VERIFY_SCAN_ENTRIES) {
                    stop = true;
                    break;
                }

                const entryId = Number(entry.id);

                if (entry.kind === "pi.reset") {
                    latestResetId = entryId;
                    stop = true;
                    break;
                }

                collectEdits(edits, entry);

                if (entry.kind === "pi.compaction") {
                    if (edits.get(entryId)?.action === "omit") {
                        continue;
                    }

                    const at = entryTimestamp(entry.model);

                    epochs.push({
                        compactionId: entryId,
                        firstKept: Number(entry.head ?? 0),
                        ...(at === undefined ? {} : { at }),
                    });
                    continue;
                }

                if (!wanted.has(entryId)) {
                    continue;
                }

                const normalized = this.#normalizeEntry(
                    id,
                    entry,
                    edits.get(entryId),
                    undefined,
                    undefined,
                    true,
                    false,
                );

                if (normalized === undefined) {
                    continue;
                }

                valid.set(entryId, {
                    entryId,
                    role: normalized.role,
                    clipped: normalized.clipped,
                    ...(normalized.clipReason === undefined
                        ? {}
                        : { clipReason: normalized.clipReason }),
                });
            }

            cursor = stop ? undefined : page.next;

            if (cursor !== undefined) {
                await yieldToEventLoop();
            }
        } while (cursor !== undefined);

        // If the linear scan hit its cap before reaching older carried IDs, verify remaining candidates directly
        // through fork-aware `visibleEntry` (still honoring `latestResetId`, `options.at`, and collected `edits`).
        if (scanned > MAX_VERIFY_SCAN_ENTRIES && valid.size < wanted.size) {
            const upperBound =
                options?.at === undefined ? Number.POSITIVE_INFINITY : Number(options.at);

            for (const candidateId of wanted) {
                signal?.throwIfAborted();

                if (
                    valid.has(candidateId) ||
                    candidateId <= latestResetId ||
                    candidateId > upperBound
                ) {
                    continue;
                }

                const entry = await this.#app.transcripts.visibleEntry(id, candidateId);

                if (entry === undefined) {
                    continue;
                }

                const normalized = this.#normalizeEntry(
                    id,
                    entry,
                    edits.get(candidateId),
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
        }

        epochs.reverse();

        return { valid, latestResetId, epochs };
    }
}
