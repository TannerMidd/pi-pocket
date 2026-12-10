/**
 * Bounded, sanitized read-only peer DTO projections and P1 state notification feed for server B
 * (M3 slice 3a, §D, §E, rules 34, 40, 41, 43, 49, and 51).
 *
 * Security invariants:
 * - Every session list, entry read, and state event is filtered through `src/server/peers/fence.ts`.
 * - Every peer-visible output string is redacted through current `HiddenValues` for that session
 *   BEFORE sanitization, truncation, or encoding (including previously buffered event text at read
 *   time).
 * - Strict DTOs only: one-line sanitized titles/steps/names, plain transcript text, generic failure
 *   statuses (never raw provider error text), and minimal tool summaries ONLY — projected directly
 *   from raw `EntryRecord` without ever inspecting or serializing raw tool outputs, tool details,
 *   tool arguments, thinking blocks, upload paths, or model-only file/context blocks.
 * - Bounded ascending storage reads (no whole-history scans) with cancellation forwarded into the
 *   storage `Context` and pagination loop, <=64 KiB per event/entry, and <=4 MiB per response.
 * - Opaque event cursors are bound to the requesting link id and per-enable epoch; cross-link
 *   cursors are rejected.
 */
import { randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import type { PeerOrigin, PeerRunStopBy } from "../docs.ts";
import type { PeerCallerRole } from "./wire.ts";
import {
    COMMAND_ENTRY,
    CONTEXT_BLOCK,
    extractUserHeader,
    FILE_BLOCK,
    NOTE_ENTRY,
    readInputStamp,
    SHELL_ENTRY,
    splitAttachments,
    STAMPED_INPUT,
    UPLOAD_INPUT,
} from "../entry-format.ts";
import {
    assertPeerScope,
    assertPeerSessionAccess,
    canPeerSeeSession,
    isForbiddenPeerWorkspace,
    isOwnBoundPeerSandbox,
    isSafePeerWorktreeBranch,
    type PeerFolderDescriptor,
    type PeerPrincipal,
    type PeerSessionSubject,
    resolveCanonicalPeerLocalDir,
    resolvePeerAllowedFolders,
    resolvePeerAllowedModels,
} from "./fence.ts";
import { inspectEligibleLocalGitRepoRootSync } from "../worktrees.ts";
import {
    assertAllowedKeys,
    assertSafeNonNegativeInt,
    decodeBase64Url,
    DEFAULT_PEER_ENTRIES_PAGE,
    DEFAULT_PEER_EVENTS_PAGE,
    encodeBase64Url,
    FORBIDDEN_PEER_TEXT,
    isLowerHex32,
    isPlainRecord,
    MAX_EVENT_BYTES,
    MAX_PEER_CURSOR_LENGTH,
    MAX_PEER_ENTRIES_PAGE,
    MAX_PEER_ENTRIES_SCAN,
    MAX_PEER_ENTRY_TEXT_BYTES,
    MAX_PEER_EVENT_POLL_WAIT_MS,
    MAX_PEER_EVENT_POLLERS_GLOBAL,
    MAX_PEER_EVENT_POLLERS_PER_LINK,
    MAX_PEER_EVENTS_BUFFER,
    MAX_PEER_EVENTS_PAGE,
    MAX_PEER_SESSIONS_LIST,
    MAX_RESPONSE_BYTES,
    parseBoundedJson,
    PeerProtocolError,
} from "./limits.ts";

const context = BACKGROUND_CONTEXT;

/** ANSI/VT escape sequences stripped from all peer-visible text. */
const TERMINAL_ESCAPES =
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*(?:\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

/** Control, invisible/format, and bidi characters forbidden in multiline plain text (keeps `\n` and `\t`). */
const FORBIDDEN_MULTILINE_TEXT =
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\p{Bidi_Control}\u2028\u2029]/gu;

const CURSOR_KEYS = new Set(["e", "l", "s"]);
const MAX_TOOL_SUMMARIES_PER_ENTRY = 32;
const MAX_NOTICE_TEXT_BYTES = 2 * 1024;
const MAX_BUFFERED_RAW_TITLE_CHARS = 512;

/** Generic failure status emitted to peers instead of raw provider or runtime error text (rule 34). */
export const GENERIC_PEER_RUN_FAILURE = "Run failed.";
export const GENERIC_PEER_MODEL_ERROR = "Model request failed.";

export interface PeerSessionSummary {
    readonly id: number;
    readonly title: string;
    readonly ownOrigin: boolean;
    readonly archived: boolean;
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly status: "working" | "waiting" | "failed" | "stopped" | "idle";
    readonly busy: boolean;
    readonly waiting: boolean;
    readonly model: string | null;
    readonly step: string | null;
    readonly failure: string | null;
    readonly endedAt: number | null;
    /** Exact active submission IDs ONLY when `ownOrigin` and active run exclusively matches caller link+role. */
    readonly activeRunSubmissionIds?: readonly string[];
    /** Monotonic B-observed peer-attributed USD spend ONLY when `ownOrigin === true`. */
    readonly spendUsd?: number;
    /** Safe closed stop-actor enum ONLY when `status === "stopped"`. */
    readonly stopBy?: PeerRunStopBy;
    /** Safe B-controlled `pocket/...` branch name ONLY when `ownOrigin === true` and session has a worktree. */
    readonly worktreeBranch?: string;
    /** Redacted boolean flag ONLY when `ownOrigin === true` and bound to a B-issued offline Gondolin sandbox. */
    readonly sandboxed?: true;
}

export interface PeerSessionsListResponse {
    readonly sessions: readonly PeerSessionSummary[];
    readonly truncated: boolean;
}

export interface PeerToolCallSummary {
    readonly id: string;
    readonly name: string;
}

export type PeerTranscriptEntry =
    | {
          readonly id: number;
          readonly kind: "user";
          readonly text: string;
          readonly truncated: boolean;
          readonly hasAttachments: boolean;
          readonly at: number | null;
      }
    | {
          readonly id: number;
          readonly kind: "assistant";
          readonly text: string;
          readonly truncated: boolean;
          readonly tools: readonly PeerToolCallSummary[];
          readonly stopReason: string | null;
          readonly error: string | null;
          readonly model: string | null;
          readonly at: number | null;
      }
    | {
          readonly id: number;
          readonly kind: "tool_summary";
          readonly callId: string;
          readonly name: string;
          readonly isError: boolean;
          readonly summary: string;
          readonly at: number | null;
      }
    | {
          readonly id: number;
          readonly kind: "notice";
          readonly category: "compaction" | "reset" | "note" | "command" | "shell";
          readonly text: string;
          readonly truncated: boolean;
          readonly at: number | null;
      };

export interface PeerEntriesResponse {
    readonly sessionId: number;
    readonly entries: readonly PeerTranscriptEntry[];
    readonly nextAfter: number;
    readonly hasMore: boolean;
}

export type PeerStateEventType =
    | "session.created"
    | "session.updated"
    | "session.archived"
    | "session.removed"
    | "run.started"
    | "run.ended";

export interface PeerSessionSpendPoint {
    readonly sessionId: number;
    readonly spendUsd: number;
}

export interface PeerStateEvent {
    readonly seq: number;
    readonly type: PeerStateEventType;
    readonly sessionId: number;
    readonly at: number;
    readonly title?: string;
    readonly archived?: boolean;
    readonly outcome?: "done" | "failed" | "aborted";
    readonly failure?: string;
    readonly entryId?: number | null;
    readonly submissionIds?: readonly string[];
    readonly stopBy?: PeerRunStopBy;
    readonly finalText?: string;
    readonly finalTextTruncated?: boolean;
    readonly runCostUsd?: number;
    readonly sessionSpendUsd?: number;
}

export interface PeerEventsResponse {
    readonly events: readonly PeerStateEvent[];
    readonly nextCursor: string;
    readonly hasMore: boolean;
    readonly reset: boolean;
    readonly sessionSpend?: readonly PeerSessionSpendPoint[];
}

export interface PeerModelDescriptor {
    readonly id: string;
    readonly provider: string;
    readonly modelId: string;
    readonly name: string;
}

export interface PeerFoldersResponse {
    readonly folders: readonly PeerFolderDescriptor[];
}

export interface PeerModelsResponse {
    readonly models: readonly PeerModelDescriptor[];
}

/**
 * Redact with `redact` (if provided) FIRST, then sanitize to a single clean line with no control,
 * invisible, or direction chars, and cap to `maxChars` code points (rules 34 and 43).
 */
export function sanitizePeerOneLine(
    raw: string,
    maxChars: number,
    redact?: (text: string) => string,
): string {
    let out = redact === undefined ? raw : redact(raw);

    out = out.replace(TERMINAL_ESCAPES, "");
    out = out.replace(/[\r\n\t]+/g, " ");
    out = out.replace(new RegExp(FORBIDDEN_PEER_TEXT.source, "gu"), "");
    out = out.replace(/\s+/g, " ").trim();

    const chars = [...out];

    if (chars.length > maxChars) {
        return chars.slice(0, maxChars).join("");
    }

    return out;
}

/**
 * Redact with `redact` (if provided) FIRST, then sanitize multiline plain transcript text and bound
 * it strictly to `maxBytes` UTF-8 bytes so hidden values cannot split across truncation boundaries.
 */
export function sanitizePeerPlainText(
    raw: string,
    maxBytes: number,
    redact?: (text: string) => string,
): { readonly text: string; readonly truncated: boolean } {
    let out = redact === undefined ? raw : redact(raw);

    out = out.replace(TERMINAL_ESCAPES, "");
    out = out.replace(/\r\n?/g, "\n");
    out = out.replace(FORBIDDEN_MULTILINE_TEXT, "");

    if (Buffer.byteLength(out, "utf8") <= maxBytes) {
        return { text: out, truncated: false };
    }

    let bytes = 0;
    const parts: string[] = [];

    for (const ch of out) {
        const chBytes = Buffer.byteLength(ch, "utf8");

        if (bytes + chBytes > maxBytes) {
            break;
        }

        bytes += chBytes;
        parts.push(ch);
    }

    return { text: parts.join(""), truncated: true };
}

function peerSessionStatus(session: {
    readonly busy: boolean;
    readonly waiting: boolean;
    readonly failed?: boolean;
    readonly stopped?: unknown;
}): PeerSessionSummary["status"] {
    if (session.busy) {
        return "working";
    }

    if (session.waiting) {
        return "waiting";
    }

    if (session.failed === true) {
        return "failed";
    }

    if (session.stopped !== undefined) {
        return "stopped";
    }

    return "idle";
}

function entryTimestamp(message: Record<string, unknown> | undefined): number | null {
    const at = message?.timestamp;

    return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null;
}

function plainTextFromContent(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }

    if (!Array.isArray(content)) {
        return "";
    }

    const parts: string[] = [];

    for (const part of content) {
        if (
            part !== null &&
            typeof part === "object" &&
            (part as { type?: unknown }).type === "text" &&
            typeof (part as { text?: unknown }).text === "string"
        ) {
            parts.push((part as { text: string }).text);
        }
    }

    return parts.join("\n");
}

function hasUploadRefData(data: unknown): boolean {
    if (!isPlainRecord(data)) {
        return false;
    }

    return Array.isArray(data.uploads) && data.uploads.length > 0;
}

/**
 * Project one raw `EntryRecord` directly to a strict bounded `PeerTranscriptEntry` without calling
 * browser `projectEntry` and without ever reading raw tool outputs, tool details, tool arguments,
 * thinking blocks, shell/command outputs, upload paths, or model-only file/context blocks.
 */
export function projectRawEntryToPeer(
    raw: EntryRecord,
    redact?: (text: string) => string,
): PeerTranscriptEntry | undefined {
    const id = raw.id as unknown as number;
    const message = raw.model?.[0] as Record<string, unknown> | undefined;

    switch (raw.kind) {
        case UPLOAD_INPUT:
        case STAMPED_INPUT:

        case "pi.user": {
            const content = message?.content;
            let hasAttachments = raw.kind === UPLOAD_INPUT && hasUploadRefData(raw.data);
            let rawText = "";

            if (typeof content === "string") {
                rawText = content;
            } else if (Array.isArray(content)) {
                const textParts: string[] = [];

                for (let index = 0; index < content.length; index += 1) {
                    const part = content[index] as { type?: unknown; text?: unknown } | undefined;

                    if (part === undefined || part === null || typeof part !== "object") {
                        continue;
                    }

                    if (part.type === "image") {
                        hasAttachments = true;
                        continue;
                    }

                    if (part.type !== "text" || typeof part.text !== "string") {
                        continue;
                    }

                    // Never inspect or emit model-only `<file name="…">` or `<pocket-context …>` blocks.
                    if (index > 0 && part.text.startsWith(FILE_BLOCK)) {
                        hasAttachments = true;
                        continue;
                    }

                    if (index > 0 && part.text.startsWith(CONTEXT_BLOCK)) {
                        continue;
                    }

                    textParts.push(part.text);
                }

                rawText = textParts.join("\n");
            }

            // Strip sender prefix and server-generated attachment path list (both relative and absolute)
            // while preserving ordinary user-written discussion of paths as plain text.
            const stripped = extractUserHeader(rawText, { stamp: readInputStamp(raw) }).text;
            const [written, attachmentBlock] = splitAttachments(stripped);
            const { text, truncated } = sanitizePeerPlainText(
                written.trim(),
                MAX_PEER_ENTRY_TEXT_BYTES,
                redact,
            );

            return Object.freeze({
                id,
                kind: "user",
                text,
                truncated,
                hasAttachments: hasAttachments || attachmentBlock !== undefined,
                at: entryTimestamp(message),
            });
        }

        case "pi.assistant": {
            const content = message?.content;
            const textParts: string[] = [];
            const tools: PeerToolCallSummary[] = [];

            if (Array.isArray(content)) {
                for (const part of content as {
                    type?: unknown;
                    text?: unknown;
                    id?: unknown;
                    name?: unknown;
                }[]) {
                    if (part === null || typeof part !== "object") {
                        continue;
                    }

                    if (part.type === "text" && typeof part.text === "string" && part.text !== "") {
                        textParts.push(part.text);
                    } else if (
                        part.type === "toolCall" &&
                        tools.length < MAX_TOOL_SUMMARIES_PER_ENTRY
                    ) {
                        // Read ONLY id & name — never inspect or serialize tool arguments or thinking.
                        const callId =
                            sanitizePeerOneLine(
                                typeof part.id === "string" ? part.id : "",
                                64,
                                redact,
                            ) || "call";
                        const name =
                            sanitizePeerOneLine(
                                typeof part.name === "string" ? part.name : "",
                                64,
                                redact,
                            ) || "tool";

                        tools.push(Object.freeze({ id: callId, name }));
                    }
                }
            }

            const { text, truncated } = sanitizePeerPlainText(
                textParts.join("\n"),
                MAX_PEER_ENTRY_TEXT_BYTES,
                redact,
            );
            const stopReason =
                typeof message?.stopReason === "string"
                    ? sanitizePeerOneLine(message.stopReason, 32, redact) || null
                    : null;
            // Generic failure status only — never relay raw provider error messages (rule 34).
            const error =
                typeof message?.errorMessage === "string" && message.errorMessage.trim() !== ""
                    ? GENERIC_PEER_MODEL_ERROR
                    : null;
            const model =
                typeof message?.model === "string"
                    ? sanitizePeerOneLine(message.model, 120, redact) || null
                    : null;

            return Object.freeze({
                id,
                kind: "assistant",
                text,
                truncated,
                tools: Object.freeze(tools),
                stopReason,
                error,
                model,
                at: entryTimestamp(message),
            });
        }

        case "pi.tool-result": {
            // NEVER read or serialize `message.content` or `message.details` just to render a summary.
            const callId =
                sanitizePeerOneLine(
                    typeof message?.toolCallId === "string" ? message.toolCallId : "",
                    64,
                    redact,
                ) || "call";
            const name =
                sanitizePeerOneLine(
                    typeof message?.toolName === "string" ? message.toolName : "",
                    64,
                    redact,
                ) || "tool";
            const isError = message?.isError === true;

            return Object.freeze({
                id,
                kind: "tool_summary",
                callId,
                name,
                isError,
                summary: isError ? "Tool call failed." : "Tool call completed.",
                at: entryTimestamp(message),
            });
        }

        case "pi.compaction": {
            const { text, truncated } = sanitizePeerPlainText(
                plainTextFromContent(message?.content),
                MAX_NOTICE_TEXT_BYTES,
                redact,
            );

            return Object.freeze({
                id,
                kind: "notice",
                category: "compaction",
                text,
                truncated,
                at: null,
            });
        }

        case "pi.reset": {
            const rawReset = plainTextFromContent(message?.content);
            const text =
                sanitizePeerOneLine(rawReset || "Session reset.", 200, redact) || "Session reset.";

            return Object.freeze({
                id,
                kind: "notice",
                category: "reset",
                text,
                truncated: false,
                at: null,
            });
        }

        case NOTE_ENTRY: {
            const data = raw.data as { text?: unknown } | undefined;
            const rawNote = typeof data?.text === "string" ? data.text : "";
            const { text, truncated } = sanitizePeerPlainText(
                rawNote,
                MAX_NOTICE_TEXT_BYTES,
                redact,
            );

            return Object.freeze({
                id,
                kind: "notice",
                category: "note",
                text,
                truncated,
                at: null,
            });
        }

        case SHELL_ENTRY: {
            // Read ONLY exit code — never inspect or serialize shell command text or stdout/stderr.
            const data = raw.data as { code?: unknown } | undefined;
            const text =
                typeof data?.code === "number" && Number.isInteger(data.code)
                    ? `Shell command exited with code ${data.code}.`
                    : "Shell command ran.";

            return Object.freeze({
                id,
                kind: "notice",
                category: "shell",
                text,
                truncated: false,
                at: null,
            });
        }

        case COMMAND_ENTRY: {
            // Read ONLY command name — never inspect or serialize command args or output.
            const data = raw.data as { name?: unknown } | undefined;
            const name =
                sanitizePeerOneLine(typeof data?.name === "string" ? data.name : "", 60, redact) ||
                "command";

            return Object.freeze({
                id,
                kind: "notice",
                category: "command",
                text: `Command ${name} ran.`,
                truncated: false,
                at: null,
            });
        }

        default:
            // Omit `pi.system`, `fromPi` (contains terminal file paths), `turnNote`, and unknown kinds.
            return undefined;
    }
}

/** Project the fenced, sanitized, bounded list of sessions visible to `principal` (`list` scope). */
export function projectPeerSessionsList(
    app: PocketApp,
    principal: PeerPrincipal,
    options: {
        readonly maxResponseBytes?: number;
        readonly maxSessions?: number;
        readonly callerRole?: PeerCallerRole;
    } = {},
): PeerSessionsListResponse {
    assertPeerScope(principal, "list");

    const maxBytes = Math.min(options.maxResponseBytes ?? MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES);
    const maxSessions = Math.min(
        Math.max(1, options.maxSessions ?? MAX_PEER_SESSIONS_LIST),
        MAX_PEER_SESSIONS_LIST,
    );
    const sessions: PeerSessionSummary[] = [];
    let truncated = false;
    let approxBytes = 40;

    for (const row of app.sessions()) {
        const convId = row.id as unknown as ConversationId;
        const subject = app.peerSessionSubject(convId);

        if (!canPeerSeeSession(principal, subject)) {
            continue;
        }

        if (sessions.length >= maxSessions) {
            truncated = true;
            break;
        }

        const redact = (text: string) => app.hidden.replace(text, row.id);
        const title = sanitizePeerOneLine(row.title ?? "New session", 120, redact) || "New session";
        const model =
            typeof row.model === "string"
                ? sanitizePeerOneLine(row.model, 120, redact) || null
                : null;
        const step =
            typeof row.step?.text === "string"
                ? sanitizePeerOneLine(row.step.text, 160, redact) || null
                : null;
        // Prefer a generic failure status over emitting raw provider error text (rule 34).
        const failure =
            row.failed === true || (typeof row.failure === "string" && row.failure.trim() !== "")
                ? GENERIC_PEER_RUN_FAILURE
                : null;
        const ownOrigin = subject.peerOrigin?.linkId === principal.linkId;
        const status = peerSessionStatus(row);
        const exclusiveRun = ownOrigin ? app.attribution.activeExclusivePeerRun(convId) : undefined;
        const expectedRole = options.callerRole ?? "person";
        const activeRunSubmissionIds =
            ownOrigin &&
            (row.busy === true || row.waiting === true) &&
            exclusiveRun !== undefined &&
            exclusiveRun.linkId === principal.linkId &&
            exclusiveRun.role === expectedRole
                ? exclusiveRun.submissionIds
                : undefined;
        const rawSpend = ownOrigin
            ? app.peerRunOutcomes()?.livePeerSessionSpend(principal.linkId, row.id)
            : undefined;
        const spendUsd =
            rawSpend !== undefined && Number.isFinite(rawSpend) && rawSpend >= 0
                ? Math.round(rawSpend * 1_000_000) / 1_000_000
                : undefined;
        const stopBy =
            status === "stopped"
                ? ((row.stopped as { by?: PeerRunStopBy } | undefined)?.by ?? "unknown")
                : undefined;
        const sandboxed = isOwnBoundPeerSandbox(principal.linkId, subject) ? true : undefined;
        const rawWorktreeBranch =
            ownOrigin && sandboxed !== true ? app.sessionMeta(convId)?.worktree?.branch : undefined;
        const worktreeBranch = isSafePeerWorktreeBranch(rawWorktreeBranch)
            ? rawWorktreeBranch
            : undefined;
        const item: PeerSessionSummary = Object.freeze({
            id: row.id,
            title,
            ownOrigin,
            archived: row.archived === true,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            status,
            busy: row.busy === true,
            waiting: row.waiting === true,
            model,
            step,
            failure,
            endedAt: typeof row.endedAt === "number" ? row.endedAt : null,
            ...(activeRunSubmissionIds === undefined ? {} : { activeRunSubmissionIds }),
            ...(spendUsd === undefined ? {} : { spendUsd }),
            ...(stopBy === undefined ? {} : { stopBy }),
            ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
            ...(sandboxed === true ? { sandboxed: true } : {}),
        });
        const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8") + 1;

        if (itemBytes > MAX_EVENT_BYTES) {
            continue;
        }

        if (approxBytes + itemBytes > maxBytes) {
            truncated = true;
            break;
        }

        approxBytes += itemBytes;
        sessions.push(item);
    }

    return Object.freeze({
        sessions: Object.freeze(sessions),
        truncated,
    });
}

/**
 * Bounded, paged, sanitized transcript read for one fenced session (`read` scope).
 * Supports both forward pagination (`after`, ascending — human UI default) and bounded reverse
 * tail reads (`tail: true`, optional `before`, descending scan returned in chronological ascending
 * order) with strict raw-entry and byte caps (never a whole-history scan), forwarding
 * `options.signal` cancellation into both storage `Context` and the page iterator.
 */
export async function projectPeerSessionEntries(
    app: PocketApp,
    principal: PeerPrincipal,
    sessionId: number,
    options: {
        readonly after?: number;
        readonly before?: number;
        readonly tail?: boolean;
        readonly limit?: number;
        readonly maxResponseBytes?: number;
        readonly maxScan?: number;
        readonly signal?: AbortSignal;
        /** Optional test-only hook invoked after each storage page is fetched and processed. */
        readonly onPage?: (pageIndex: number) => Promise<void> | void;
    } = {},
): Promise<PeerEntriesResponse> {
    assertPeerScope(principal, "read");

    const convId = sessionId as unknown as ConversationId;

    assertPeerSessionAccess(principal, app.peerSessionSubject(convId));

    const tail = options.tail === true;

    if (tail && options.after !== undefined && options.after > 0) {
        throw new PeerProtocolError(
            "INVALID_INPUT",
            400,
            "after cannot be combined with tail reads.",
        );
    }

    if (!tail && options.before !== undefined) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "before requires tail=1.");
    }

    const after = assertSafeNonNegativeInt(options.after ?? 0, "after");
    const before =
        options.before === undefined
            ? undefined
            : assertSafeNonNegativeInt(options.before, "before");

    if (before !== undefined && before < 1) {
        throw new PeerProtocolError("INVALID_INPUT", 400, "before must be a positive integer.");
    }

    const limit = Math.min(
        Math.max(1, assertSafeNonNegativeInt(options.limit ?? DEFAULT_PEER_ENTRIES_PAGE, "limit")),
        MAX_PEER_ENTRIES_PAGE,
    );
    const maxBytes = Math.min(options.maxResponseBytes ?? MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES);
    const maxScan = Math.min(
        Math.max(limit, options.maxScan ?? MAX_PEER_ENTRIES_SCAN),
        MAX_PEER_ENTRIES_SCAN,
    );
    const signal = options.signal;

    signal?.throwIfAborted();

    if (tail && before === 1) {
        return Object.freeze({
            sessionId,
            entries: Object.freeze([]),
            nextAfter: 0,
            hasMore: false,
        });
    }

    const readContext = signal === undefined ? context : withAbortSignal(signal, context);
    const conversation = await app.conversation(convId, readContext);

    signal?.throwIfAborted();

    const query = tail
        ? before !== undefined
            ? { maxEntryId: (before - 1) as unknown as EntryId, order: "descending" as const }
            : { order: "descending" as const }
        : after > 0
          ? { minEntryId: (after + 1) as unknown as EntryId, order: "ascending" as const }
          : { order: "ascending" as const };
    const redact = (text: string) => app.hidden.replace(text, sessionId);
    const entries: PeerTranscriptEntry[] = [];
    let nextAfter = tail ? 0 : after;
    let lowestScannedId = 0;
    let scanned = 0;
    let hasMore = false;
    let approxBytes = 96;
    let cursor: Cursor | undefined;
    let pageIndex = 0;

    const noteScannedId = (rawId: number) => {
        if (tail) {
            lowestScannedId = lowestScannedId === 0 ? rawId : Math.min(lowestScannedId, rawId);
        } else {
            nextAfter = Math.max(nextAfter, rawId);
        }
    };

    scan: while (scanned < maxScan && entries.length < limit) {
        signal?.throwIfAborted();

        const batchSize = Math.min(64, maxScan - scanned);
        const page = await conversation.entries(query, batchSize, cursor, readContext);

        signal?.throwIfAborted();
        pageIndex += 1;

        if (page.items.length === 0) {
            break;
        }

        for (let index = 0; index < page.items.length; index += 1) {
            signal?.throwIfAborted();

            const raw = page.items[index]!;
            const rawId = raw.id as unknown as number;

            scanned += 1;

            const peerEntry = projectRawEntryToPeer(raw, redact);

            if (peerEntry === undefined) {
                noteScannedId(rawId);
                continue;
            }

            const entryBytes = Buffer.byteLength(JSON.stringify(peerEntry), "utf8") + 1;

            if (entryBytes > MAX_EVENT_BYTES) {
                // Hard cap invariant (rule 43): replace oversized entry with a bounded notice.
                const fallback: PeerTranscriptEntry = Object.freeze({
                    id: rawId,
                    kind: "notice",
                    category: "note",
                    text: "Entry omitted because it exceeded the peer size limit.",
                    truncated: true,
                    at: null,
                });
                const fallbackBytes = Buffer.byteLength(JSON.stringify(fallback), "utf8") + 1;

                if (approxBytes + fallbackBytes > maxBytes) {
                    hasMore = true;
                    break scan;
                }

                approxBytes += fallbackBytes;
                entries.push(fallback);
                noteScannedId(rawId);
            } else {
                if (approxBytes + entryBytes > maxBytes) {
                    if (entries.length === 0) {
                        throw new PeerProtocolError(
                            "SIZE_LIMIT",
                            413,
                            "Single peer entry exceeds response byte limit.",
                        );
                    }

                    hasMore = true;
                    break scan;
                }

                approxBytes += entryBytes;
                entries.push(peerEntry);
                noteScannedId(rawId);
            }

            if (entries.length >= limit) {
                if (index < page.items.length - 1 || page.next !== undefined) {
                    hasMore = true;
                }

                break scan;
            }
        }

        cursor = page.next;

        if (options.onPage !== undefined) {
            await options.onPage(pageIndex);
            signal?.throwIfAborted();
        }

        if (cursor === undefined) {
            break;
        }

        if (scanned >= maxScan) {
            hasMore = true;
        }
    }

    if (tail) {
        entries.reverse();
        nextAfter = lowestScannedId;
    }

    return Object.freeze({
        sessionId,
        entries: Object.freeze(entries),
        nextAfter,
        hasMore,
    });
}

/** Return allowed owner-bound folder labels (no host paths, default-deny; requires `start` scope). */
export function projectPeerFolders(app: PocketApp, principal: PeerPrincipal): PeerFoldersResponse {
    assertPeerScope(principal, "start");

    const bindings = app.peerFolderBindingsFor(principal);
    const verified = new Map<string, string>();
    const canWorktreeGlobally =
        principal.ceiling.allowWorktree === true && app.peerWorktreeDestinationSafety().safe;
    const eligibleWorktreeLabels = new Set<string>();

    for (const [label, pinnedPath] of bindings) {
        try {
            const liveCanonical = resolveCanonicalPeerLocalDir(pinnedPath, {
                isWorkspaceUri: (path) => app.workspaceScheme(path) !== undefined,
                checkLocalDirectory: (path) => app.workspace.checkDirectory(path),
                status: 403,
            });

            if (liveCanonical === pinnedPath) {
                verified.set(label, pinnedPath);

                // Pure-FS check only (zero git subprocesses): verify label was pinned as a repo root
                // and still resolves directly to an eligible non-bare local git root with HEAD commit.
                if (
                    canWorktreeGlobally &&
                    principal.worktreeRepoRoots !== undefined &&
                    Object.hasOwn(principal.worktreeRepoRoots, label) &&
                    principal.worktreeRepoRoots[label] === pinnedPath
                ) {
                    const inspected = inspectEligibleLocalGitRepoRootSync(pinnedPath);

                    if (inspected.eligible && inspected.hasHeadCommit) {
                        eligibleWorktreeLabels.add(label);
                    }
                }
            }
        } catch {
            // Omit inaccessible or redirected bound folders without leaking paths or OS errors.
        }
    }

    return Object.freeze({
        folders: resolvePeerAllowedFolders(principal.ceiling, verified, eligibleWorktreeLabels),
    });
}

/** Return allowed models intersected ONLY with B's available models and stored grant (`start` scope). */
export function projectPeerModels(app: PocketApp, principal: PeerPrincipal): PeerModelsResponse {
    assertPeerScope(principal, "start");

    const available = app.models.getAvailableSnapshot();
    const byId = new Map<string, { provider: string; id: string; name: string }>();

    for (const model of available) {
        byId.set(`${model.provider}/${model.id}`, {
            provider: model.provider,
            id: model.id,
            name: model.name,
        });
    }

    const allowedIds = resolvePeerAllowedModels(principal.ceiling, [...byId.keys()]);
    const redact = (text: string) => app.hidden.replace(text, 0);
    const models: PeerModelDescriptor[] = [];

    for (const spec of allowedIds) {
        const info = byId.get(spec);

        if (info === undefined) {
            continue;
        }

        models.push(
            Object.freeze({
                id: spec,
                provider: sanitizePeerOneLine(info.provider, 40, redact),
                modelId: sanitizePeerOneLine(info.id, 80, redact),
                name:
                    sanitizePeerOneLine(info.name, 120, redact) ||
                    sanitizePeerOneLine(info.id, 80, redact),
            }),
        );
    }

    return Object.freeze({ models: Object.freeze(models) });
}

interface StoredClassification {
    readonly isPip: boolean;
    readonly isWorkspace: boolean;
    readonly peerOrigin: PeerOrigin | undefined;
    readonly peerSandboxLinkId?: string;
}

interface BufferedPeerEvent {
    readonly seq: number;
    readonly type: PeerStateEventType;
    readonly sessionId: number;
    readonly at: number;
    readonly rawTitle?: string;
    readonly archived?: boolean;
    readonly outcome?: "done" | "failed" | "aborted";
    readonly hasFailure?: boolean;
    readonly classification: StoredClassification;
}

interface ActiveEventPoller {
    readonly linkId: string;
    readonly principal: PeerPrincipal;
    wake(reason: "event" | "timeout" | "abort"): void;
}

/**
 * Bounded, in-memory P1 state notification feed scoped to one enabled Peers lifetime on B.
 * Subscribes to `PocketApp.events` only while Peers is enabled and clears completely on disable.
 * Redacts buffered text against current `HiddenValues` at read time and never buffers raw provider
 * failure strings. Supports bounded live long-polling (`waitForEvents`) whose open polls abort
 * immediately on narrow, revoke, idle-expiry, disable, storage fault, or shutdown (rule 50).
 */
export class PeerEventFeed {
    readonly #app: PocketApp;
    readonly #epoch: string;
    readonly #maxEntries: number;
    readonly #events: BufferedPeerEvent[] = [];
    readonly #unsubs: (() => void)[] = [];
    readonly #pollers = new Set<ActiveEventPoller>();
    readonly #pollersByLink = new Map<string, number>();
    #seq = 0;
    #disposed = false;

    constructor(app: PocketApp, options: { readonly maxEntries?: number } = {}) {
        this.#app = app;
        this.#epoch = randomBytes(12).toString("hex");
        this.#maxEntries = Math.min(
            Math.max(1, options.maxEntries ?? MAX_PEER_EVENTS_BUFFER),
            MAX_PEER_EVENTS_BUFFER,
        );

        this.#unsubs.push(
            app.events.on("session.created", (data) => {
                this.#push(data.conversationId, "session.created", {});
            }),
            app.events.on("session.renamed", (data) => {
                // Omit oversize titles rather than pre-truncating before HiddenValues sees the full text.
                const rawTitle =
                    typeof data.title === "string" &&
                    data.title.length <= MAX_BUFFERED_RAW_TITLE_CHARS
                        ? data.title
                        : undefined;

                this.#push(
                    data.conversationId,
                    "session.updated",
                    rawTitle === undefined ? {} : { rawTitle },
                );
            }),
            app.events.on("session.archived", (data) => {
                this.#push(data.conversationId, "session.archived", {
                    archived: data.archived === true,
                });
            }),
            app.events.on("run.started", (data) => {
                if (data.conversationId !== data.session) {
                    return;
                }

                this.#push(data.session, "run.started", {});
            }),
            app.events.on("run.ended", (data) => {
                if (data.conversationId !== data.session) {
                    return;
                }

                const hasFailure =
                    data.outcome === "failed" ||
                    (typeof data.failure === "string" && data.failure.trim() !== "");

                this.#push(data.session, "run.ended", {
                    outcome: data.outcome,
                    ...(hasFailure ? { hasFailure: true } : {}),
                });
            }),
            // Wake human relay pollers with a payload-free `session.updated` event when a top-level
            // session gains or clears a pending approval (still strictly filtered by `#visibleTo`).
            app.approvals.observe((change) => {
                const cid = change.request.conversationId;

                if (app.rootOf(cid) !== cid) {
                    return;
                }

                this.#push(cid, "session.updated", {});
            }),
        );
    }

    /** Unsubscribe from app events, abort all open polls, and wipe buffered notifications immediately. */
    dispose(): void {
        if (this.#disposed) {
            return;
        }

        this.#disposed = true;
        this.abortAllPollers();

        for (const unsub of this.#unsubs) {
            unsub();
        }

        this.#unsubs.length = 0;
        this.#events.length = 0;
    }

    /** Current number of open event long-polls (diagnostic/test helper). */
    openPollerCount(linkId?: string): number {
        if (linkId === undefined) {
            return this.#pollers.size;
        }

        return this.#pollersByLink.get(linkId) ?? 0;
    }

    /** Immediately abort all open event polls bound to `linkId`. */
    abortLinkPollers(linkId: string): void {
        for (const poller of [...this.#pollers]) {
            if (poller.linkId === linkId) {
                poller.wake("abort");
            }
        }
    }

    /** Immediately abort every open event poll across all links (disable, fault, shutdown). */
    abortAllPollers(): void {
        for (const poller of [...this.#pollers]) {
            poller.wake("abort");
        }
    }

    /**
     * Bounded P1 event long-poll: returns immediately when matching events or a cursor reset are
     * already available, otherwise waits up to `waitMs` (<= `MAX_PEER_EVENT_POLL_WAIT_MS`) until a
     * visible event arrives or the poll is aborted by narrow/revoke/expiry/disable/fault/disconnect.
     */
    async waitForEvents(
        principal: PeerPrincipal,
        options: {
            readonly cursor?: string;
            readonly limit?: number;
            readonly maxResponseBytes?: number;
            readonly waitMs: number;
            readonly signal?: AbortSignal;
        },
    ): Promise<PeerEventsResponse> {
        const initial = this.read(principal, options);
        const waitMs = Math.min(
            assertSafeNonNegativeInt(options.waitMs, "waitMs", MAX_PEER_EVENT_POLL_WAIT_MS),
            MAX_PEER_EVENT_POLL_WAIT_MS,
        );

        if (initial.events.length > 0 || initial.reset || waitMs === 0) {
            return initial;
        }

        if (this.#disposed || options.signal?.aborted) {
            throw new PeerProtocolError("TRANSPORT_ABORTED", 409, "Peer event poll was aborted.");
        }

        const perLink = this.#pollersByLink.get(principal.linkId) ?? 0;

        if (
            this.#pollers.size >= MAX_PEER_EVENT_POLLERS_GLOBAL ||
            perLink >= MAX_PEER_EVENT_POLLERS_PER_LINK
        ) {
            throw new PeerProtocolError("RATE_LIMITED", 503, "Too many open peer event polls.");
        }

        const outcome = await new Promise<"event" | "timeout" | "abort">((resolve) => {
            let settled = false;
            let timer: NodeJS.Timeout | undefined;

            const cleanup = () => {
                if (timer !== undefined) {
                    clearTimeout(timer);
                    timer = undefined;
                }

                options.signal?.removeEventListener("abort", onAbort);
                this.#pollers.delete(poller);
                const count = (this.#pollersByLink.get(principal.linkId) ?? 1) - 1;

                if (count > 0) {
                    this.#pollersByLink.set(principal.linkId, count);
                } else {
                    this.#pollersByLink.delete(principal.linkId);
                }
            };

            const finish = (reason: "event" | "timeout" | "abort") => {
                if (settled) {
                    return;
                }

                settled = true;
                cleanup();
                resolve(reason);
            };

            const onAbort = () => finish("abort");
            const poller: ActiveEventPoller = {
                linkId: principal.linkId,
                principal,
                wake: finish,
            };

            this.#pollers.add(poller);
            this.#pollersByLink.set(principal.linkId, perLink + 1);
            options.signal?.addEventListener("abort", onAbort, { once: true });

            if (options.signal?.aborted || this.#disposed) {
                finish("abort");

                return;
            }

            timer = setTimeout(() => finish("timeout"), waitMs);
            timer.unref?.();
        });

        if (outcome === "abort" || this.#disposed || options.signal?.aborted) {
            throw new PeerProtocolError("TRANSPORT_ABORTED", 409, "Peer event poll was aborted.");
        }

        return this.read(principal, options);
    }

    /** Encode a link-scoped opaque cursor pointing to `seq`. */
    encodeCursor(linkId: string, seq: number): string {
        const raw = Buffer.from(JSON.stringify({ e: this.#epoch, l: linkId, s: seq }), "utf8");

        return encodeBase64Url(raw);
    }

    /** Read bounded P1 state events visible to `principal` after an optional link-scoped opaque cursor. */
    read(
        principal: PeerPrincipal,
        options: {
            readonly cursor?: string;
            readonly limit?: number;
            readonly maxResponseBytes?: number;
        } = {},
    ): PeerEventsResponse {
        assertPeerScope(principal, "list");

        const limit = Math.min(
            Math.max(
                1,
                assertSafeNonNegativeInt(options.limit ?? DEFAULT_PEER_EVENTS_PAGE, "limit"),
            ),
            MAX_PEER_EVENTS_PAGE,
        );
        const maxBytes = Math.min(
            options.maxResponseBytes ?? MAX_RESPONSE_BYTES,
            MAX_RESPONSE_BYTES,
        );
        let afterSeq = 0;
        let reset = false;

        if (options.cursor !== undefined && options.cursor !== "") {
            const parsed = this.#parseCursor(options.cursor, principal.linkId);

            if (parsed.epoch !== this.#epoch) {
                reset = true;
                afterSeq = this.#seq;
            } else {
                const oldestSeq = this.#events[0]?.seq;

                if (oldestSeq !== undefined && parsed.seq < oldestSeq - 1) {
                    reset = true;
                    afterSeq = oldestSeq - 1;
                } else {
                    afterSeq = parsed.seq;
                }
            }
        }

        const out: PeerStateEvent[] = [];
        let lastSeq = afterSeq;
        let hasMore = false;
        let approxBytes = 160;

        for (let index = 0; index < this.#events.length; index += 1) {
            const entry = this.#events[index]!;

            if (entry.seq <= afterSeq) {
                continue;
            }

            if (!this.#visibleTo(principal, entry)) {
                lastSeq = entry.seq;
                continue;
            }

            // Redact buffered text against CURRENT HiddenValues at read time before truncating/encoding.
            const event = this.#projectBufferedEvent(entry);
            const eventBytes = Buffer.byteLength(JSON.stringify(event), "utf8") + 1;

            if (eventBytes > MAX_EVENT_BYTES) {
                lastSeq = entry.seq;
                continue;
            }

            if (out.length >= limit || approxBytes + eventBytes > maxBytes) {
                hasMore = true;
                break;
            }

            approxBytes += eventBytes;
            out.push(event);
            lastSeq = entry.seq;
        }

        if (!hasMore) {
            lastSeq = Math.max(lastSeq, this.#seq);
        }

        return Object.freeze({
            events: Object.freeze(out),
            nextCursor: this.encodeCursor(principal.linkId, lastSeq),
            hasMore,
            reset,
        });
    }

    #projectBufferedEvent(entry: BufferedPeerEvent): PeerStateEvent {
        const title =
            entry.rawTitle === undefined
                ? undefined
                : sanitizePeerOneLine(entry.rawTitle, 120, (text) =>
                      this.#app.hidden.replace(text, entry.sessionId),
                  ) || undefined;

        return Object.freeze({
            seq: entry.seq,
            type: entry.type,
            sessionId: entry.sessionId,
            at: entry.at,
            ...(title === undefined ? {} : { title }),
            ...(entry.archived === undefined ? {} : { archived: entry.archived }),
            ...(entry.outcome === undefined ? {} : { outcome: entry.outcome }),
            ...(entry.hasFailure === true ? { failure: GENERIC_PEER_RUN_FAILURE } : {}),
        });
    }

    #parseCursor(
        raw: string,
        expectedLinkId: string,
    ): { readonly epoch: string; readonly seq: number } {
        if (raw.length > MAX_PEER_CURSOR_LENGTH) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Event cursor is too long.");
        }

        const bytes = decodeBase64Url(raw, "Event cursor", {
            minBytes: 8,
            maxBytes: MAX_PEER_CURSOR_LENGTH,
        });
        const parsed = parseBoundedJson(bytes, MAX_PEER_CURSOR_LENGTH, "Event cursor");

        if (!isPlainRecord(parsed)) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Event cursor is invalid.");
        }

        assertAllowedKeys(parsed, CURSOR_KEYS, "Event cursor");

        if (
            typeof parsed.e !== "string" ||
            !/^[a-f0-9]{24}$/.test(parsed.e) ||
            !isLowerHex32(parsed.l) ||
            parsed.l !== expectedLinkId
        ) {
            throw new PeerProtocolError("INVALID_INPUT", 400, "Event cursor does not match link.");
        }

        const seq = assertSafeNonNegativeInt(parsed.s, "Event cursor sequence");

        return { epoch: parsed.e, seq };
    }

    #visibleTo(principal: PeerPrincipal, entry: BufferedPeerEvent): boolean {
        const snapshotSubject: PeerSessionSubject = {
            sessionId: entry.sessionId,
            exists: true,
            removed: false,
            isSubagentOrInternal: false,
            isPip: entry.classification.isPip,
            isWorkspace: entry.classification.isWorkspace,
            peerOrigin: entry.classification.peerOrigin,
            ...(entry.classification.peerSandboxLinkId === undefined
                ? {}
                : { peerSandboxLinkId: entry.classification.peerSandboxLinkId }),
        };

        if (!canPeerSeeSession(principal, snapshotSubject)) {
            return false;
        }

        if (entry.type === "session.removed") {
            const liveRemoved = this.#app.peerSessionSubject(
                entry.sessionId as unknown as ConversationId,
            );

            return !isForbiddenPeerWorkspace(liveRemoved, principal.linkId);
        }

        // Re-check current live state so narrowed/removed/changed sessions never leak via buffered events.
        const liveSubject = this.#app.peerSessionSubject(
            entry.sessionId as unknown as ConversationId,
        );

        return canPeerSeeSession(principal, liveSubject);
    }

    /**
     * Record a `session.removed` notice from B's last authoritative pre-removal classification
     * (pre-removal metadata and real `AgentDoc` cwd, never a stale event cache). Omits the notice
     * whenever no authoritative classification remains or when the session was PiP, a workspace
     * session, or internal/subagent.
     */
    recordSessionRemoved(subject: PeerSessionSubject | undefined): void {
        if (this.#disposed || subject === undefined) {
            return;
        }

        if (
            !subject.exists ||
            subject.removed ||
            subject.isSubagentOrInternal ||
            subject.isPip ||
            isForbiddenPeerWorkspace(subject)
        ) {
            return;
        }

        this.#append(
            subject.sessionId,
            "session.removed",
            {},
            {
                isPip: subject.isPip,
                isWorkspace: subject.isWorkspace,
                peerOrigin: subject.peerOrigin,
                ...(subject.peerSandboxLinkId === undefined
                    ? {}
                    : { peerSandboxLinkId: subject.peerSandboxLinkId }),
            },
        );
    }

    #push(
        sessionId: number,
        type: Exclude<PeerStateEventType, "session.removed">,
        extra: {
            readonly rawTitle?: string;
            readonly archived?: boolean;
            readonly outcome?: "done" | "failed" | "aborted";
            readonly hasFailure?: boolean;
        },
    ): void {
        if (this.#disposed) {
            return;
        }

        const subject = this.#app.peerSessionSubject(sessionId as unknown as ConversationId);

        if (!subject.exists || subject.removed || subject.isSubagentOrInternal) {
            return;
        }

        const classification: StoredClassification = {
            isPip: subject.isPip,
            isWorkspace: subject.isWorkspace,
            peerOrigin: subject.peerOrigin,
            ...(subject.peerSandboxLinkId === undefined
                ? {}
                : { peerSandboxLinkId: subject.peerSandboxLinkId }),
        };

        // Never buffer PiP or unauthorized workspace events in the peer feed at all.
        if (classification.isPip || isForbiddenPeerWorkspace(classification)) {
            return;
        }

        this.#append(sessionId, type, extra, classification);
    }

    #append(
        sessionId: number,
        type: PeerStateEventType,
        extra: {
            readonly rawTitle?: string;
            readonly archived?: boolean;
            readonly outcome?: "done" | "failed" | "aborted";
            readonly hasFailure?: boolean;
        },
        classification: StoredClassification,
    ): void {
        this.#seq += 1;
        const buffered: BufferedPeerEvent = {
            seq: this.#seq,
            type,
            sessionId,
            at: this.#app.now(),
            ...extra,
            classification,
        };

        this.#events.push(buffered);

        if (this.#events.length > this.#maxEntries) {
            this.#events.splice(0, this.#events.length - this.#maxEntries);
        }

        if (this.#pollers.size > 0) {
            for (const poller of [...this.#pollers]) {
                if (this.#visibleTo(poller.principal, buffered)) {
                    poller.wake("event");
                }
            }
        }
    }
}
