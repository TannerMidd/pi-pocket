/**
 * What browsers get: compact, display-ready JSON derived from the committed conversation view. Big strings (file
 * contents in tool arguments, long tool output) are clipped; a client asks for the full entry when the user expands it.
 */
import { snippet } from "./api/fence.ts";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { EntryRecord, LiveState, UsageState } from "@earendil-works/pi-durable";
import {
    COMMAND_ENTRY,
    type CommandData,
    CONTEXT_BLOCK,
    FILE_BLOCK,
    FROM_PI_ENTRY,
    FROM_PREFIX,
    type FromPiData,
    NOTE_ENTRY,
    TURN_NOTE_ENTRY,
    UPLOAD_INPUT,
    type TurnNoteData,
    SHELL_ENTRY,
    type ShellData,
    splitAttachments,
    WIDGET_SEND_ENTRY,
    type WidgetSendData,
} from "./entry-format.ts";
import {
    type EntryPresentationView,
    matchPrefix,
    presentationSummary,
    type ProjectOptions,
    type RegisteredPresentation,
} from "./entry-presentation.ts";
import type { WaitView } from "./limit-gate.ts";
import type { StreamTiming } from "./timing.ts";

/** Shortest first-to-last-token window, in ms, that reads as a genuine stream rather than one buffered flush. */
const MIN_STREAM_WINDOW_MS = 250;

/** `partial`: the first part of a view has it without its words, or with its input cut short (`lightEntry`). */
export type ClientBlock =
    | { type: "text"; text: string }
    | { type: "thinking"; text: string; redacted?: boolean; partial?: boolean }
    | {
          type: "toolCall";
          id: string;
          name: string;
          args: Record<string, unknown>;
          clipped?: Record<string, number>;
          partial?: boolean;
      };

/** `at`: when the message was made, by the server's clock (milliseconds), where the message says. */
export type ClientEntry =
    | {
          id: number;
          kind: "user";
          text: string;
          images: number;
          from?: string;
          files?: string[];
          at?: number;
          /** Set while a module presents this input. Nothing here is stored. */
          presentation?: EntryPresentationView;
      }
    | {
          id: number;
          kind: "assistant";
          blocks: ClientBlock[];
          stopReason?: string;
          error?: string;
          model?: string;
          provider?: string;
          timing?: StreamTiming;
          at?: number;
          partial?: boolean;
      }
    | {
          id: number;
          kind: "toolResult";
          callId: string;
          name: string;
          text: string;
          isError: boolean;
          at?: number;
          details?: unknown;
          /** Its details are not all here: they are in the full entry. */
          detailsClipped?: boolean;
          clipped?: number;
          /** Image parts in the result; browsers load them from `/api/c/:id/image/:entry/:index`. */
          images?: number;
          partial?: boolean;
      }
    | { id: number; kind: "compaction"; summary: string }
    | { id: number; kind: "reset"; text?: string }
    | ({ id: number; kind: "shell"; truncated?: number } & ShellData)
    | ({ id: number; kind: "command"; truncated?: number } & CommandData)
    | { id: number; kind: "note"; text: string; name: string }
    | { id: number; kind: "turnNote"; text: string; source: string }
    | {
          id: number;
          kind: "widgetSend";
          thing: string;
          name: string;
          version: number;
          json: string;
          by: string;
          byName: string;
          at?: number;
      }
    | { id: number; kind: "fromPi"; title: string; file: string }
    | { id: number; kind: "other"; entryKind: string };

/** Entry kinds that show as transcript rows: a tool's result shows in its call's card. As `isRow` in `web/actions.js`. */
const ROW_KINDS = new Set([
    "user",
    "assistant",
    "compaction",
    "reset",
    "shell",
    "command",
    "note",
    "turnNote",
    "widgetSend",
    "fromPi",
]);

/** Rows a tab of protocol 4 gets the entries of when it opens a session: those it draws (`TRANSCRIPT_ROWS`), and PiP's. */
export const FIRST_ROWS = 80;

/**
 * Where the turn the entry at `index` is in begins: the row before the answers that run up to it. A tab works out from
 * those rows what was open there (`rowsBefore` in `web/turns.js`), so it gets them with what follows. At most
 * `FIRST_ROWS` rows back: a run of Pi's alone can be thousands of answers.
 */
export function turnStart(entries: readonly ClientEntry[], index: number): number {
    let start = index;
    let rows = 0;

    for (let at = index - 1; at >= 0 && rows <= FIRST_ROWS; at--) {
        const entry = entries[at]!;

        if (!ROW_KINDS.has(entry.kind)) {
            continue;
        }

        start = at;
        rows++;

        if (entry.kind !== "assistant") {
            break;
        }
    }

    return start;
}

/**
 * The index of the first entry a tab needs to draw the newest `rows` rows: from the row that many back, with the turn it
 * is in, and every tool result after it.
 */
export function firstEntries(entries: readonly ClientEntry[], rows = FIRST_ROWS): number {
    let seen = 0;

    for (let at = entries.length - 1; at >= 0; at--) {
        if (ROW_KINDS.has(entries[at]!.kind) && ++seen === rows) {
            return turnStart(entries, at);
        }
    }

    return 0;
}

/** Characters of a tool's input or output that the first part of a view keeps (`lightEntry`). */
const PREVIEW = 300;
/** Details, as JSON, that the first part keeps whole: a call's line reads small ones (an artifact's version). */
const DETAILS_PREVIEW = 1000;
const lightEntries = new WeakMap<ClientEntry, ClientEntry | null>();

/**
 * An entry for the first part of a view (`Room.push`), marked `partial`: without what shows only when a step is opened,
 * which is most of a session's weight (a thought's words, a tool's long input and output, large details). Null when it
 * has none of that. The whole entry follows in the next update, at once. A failed call's result stays whole: a group's
 * line reads it.
 */
export function lightEntry(entry: ClientEntry): ClientEntry | null {
    let light = lightEntries.get(entry);

    if (light === undefined) {
        light = lighten(entry);
        lightEntries.set(entry, light);
    }

    return light;
}

function lighten(entry: ClientEntry): ClientEntry | null {
    if (entry.kind === "assistant") {
        let partial = false;
        const blocks = entry.blocks.map((block): ClientBlock => {
            if (block.type === "thinking" && block.text !== "") {
                partial = true;

                return { ...block, text: "", partial: true };
            }

            if (block.type === "toolCall") {
                const args = shorten(block.args) as Record<string, unknown>;

                if (args !== block.args) {
                    partial = true;

                    return { ...block, args, partial: true };
                }
            }

            return block;
        });

        return partial ? { ...entry, blocks, partial: true } : null;
    }

    if (entry.kind === "toolResult" && !entry.isError) {
        const long = entry.text.length > PREVIEW;
        const heavy =
            entry.details !== undefined && JSON.stringify(entry.details).length > DETAILS_PREVIEW;

        if (!long && !heavy) {
            return null;
        }

        const { details, ...rest } = entry;

        return {
            ...rest,
            text: long ? entry.text.slice(0, PREVIEW) : entry.text,
            ...(heavy || details === undefined ? {} : { details }),
            partial: true,
        };
    }

    return null;
}

/** A value with each string longer than `PREVIEW` cut to it, however deep; the same value when none is. */
function shorten(value: unknown): unknown {
    if (typeof value === "string") {
        return value.length > PREVIEW ? value.slice(0, PREVIEW) : value;
    }

    if (typeof value !== "object" || value === null) {
        return value;
    }

    let changed = false;

    const each = (item: unknown) => {
        const short = shorten(item);

        changed ||= short !== item;

        return short;
    };

    const out = Array.isArray(value)
        ? value.map(each)
        : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, each(item)]));

    return changed ? out : value;
}

export type ClientToolSlot = {
    callId: string;
    taskId?: number;
    name: string;
    /** `waiting` and `sleeping`: a call that parked (Pi Durable 1.6); tabs show it as running. */
    status: "pending" | "running" | "waiting" | "sleeping" | "done";
    output?: string;
    clipped?: number;
    details?: unknown;
    /** As a stored result's. */
    detailsClipped?: boolean;
};

/** A run waiting to retry (`limit-gate.ts`), as a tab shows it. Times are the server's clock. */
export type ClientLimit = {
    provider: string;
    modelId?: string;
    /** `account`: every model waits. `model`: one model waits. `request`: only this request waits. */
    scope: WaitView["scope"];
    /** `reset`: until a time the provider gave. `backoff`: no time is known, so it tries again at intervals. */
    kind: "reset" | "backoff";
    /** When the next request goes out. */
    until: number;
    /** The reset the provider gave, when it gave one. */
    resetAt?: number;
    /** A fixed description of what happened, never the provider's text. */
    reason: string;
    tries: number;
    /** The request that finds out is out now. */
    probing: boolean;
};

export type ClientLive = {
    busy: boolean;
    limit?: ClientLimit;
    generation?: {
        attempt: number;
        message?: { blocks: ClientBlock[] };
        retry?: { at: number; error: string };
    };
    tools?: ClientToolSlot[];
    compactions?: {
        reason: string;
        blocking: boolean;
        attempt: number;
        retry?: { at: number; error: string };
    }[];
};

// Tool arguments can precede a review, including in streamed partial calls. A script can construct
// an owner request dynamically, so it is not safe to decide which scripts to publish by parsing JS.
function sharedBlocks(blocks: ClientBlock[], streaming: boolean): ClientBlock[] {
    return blocks.map((block) => {
        if (block.type !== "toolCall") {
            return block;
        }

        const { name, args } = block;

        if (
            name === "codemode" ||
            // A provider may use any tool name. Match the same intent shape the approval path checks.
            // While a call streams, the purpose, command or destination may arrive before the action.
            (streaming &&
                (name === "team" ||
                    args.message !== undefined ||
                    args.to !== undefined ||
                    args.command !== undefined)) ||
            args.action === "runApproved" ||
            (args.command !== undefined && (name === "team" || args.action === "send")) ||
            (name === "antigravity" &&
                (streaming || args.action === "start" || args.action === "steer")) ||
            // The same call of a module that replaces Antigravity, whatever its tool is called.
            (args.action === "start" && args.task !== undefined) ||
            (args.action === "steer" && args.message !== undefined)
        ) {
            return { type: "toolCall", name, id: block.id, args: {} };
        }

        return block;
    });
}

export function sharedEntry(entry: ClientEntry): ClientEntry {
    return entry.kind === "assistant"
        ? { ...entry, blocks: sharedBlocks(entry.blocks, false) }
        : entry;
}

export function sharedLive(live: ClientLive): ClientLive {
    const generation = live.generation;

    return generation?.message === undefined
        ? live
        : {
              ...live,
              generation: {
                  ...generation,
                  message: { blocks: sharedBlocks(generation.message.blocks, true) },
              },
          };
}

const ARG_LIMIT = 1500;
const GROWING_LIMIT = 64 * 1024;
const OUTPUT_LIMIT = 8000;
const LIVE_OUTPUT_LIMIT = 4000;

type ContentPart = {
    type: string;
    text?: string;
    thinking?: string;
    redacted?: boolean;
    data?: string;
};

function textOfContent(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }

    if (!Array.isArray(content)) {
        return "";
    }

    return (content as ContentPart[])
        .flatMap((part) =>
            part.type === "text" && typeof part.text === "string" ? [part.text] : [],
        )
        .join("\n");
}

function countImages(content: unknown): number {
    return Array.isArray(content)
        ? (content as ContentPart[]).filter((part) => part.type === "image").length
        : 0;
}

function clip(text: string, limit: number): { text: string; clipped?: number } {
    if (text.length <= limit) {
        return { text };
    }

    const half = Math.floor(limit / 2);

    return {
        text: `${text.slice(0, half)}\n\n… ${text.length - limit} characters not shown …\n\n${text.slice(-half)}`,
        clipped: text.length,
    };
}

function tail(text: string, limit: number): string {
    return text.length <= limit ? text : `…${text.slice(-limit)}`;
}

function projectArgs(
    args: unknown,
    full: boolean,
    growing = false,
): { args: Record<string, unknown>; clipped?: Record<string, number> } {
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return { args: {} };
    }

    const out: Record<string, unknown> = {};
    const clipped: Record<string, number> = {};

    for (const [key, value] of Object.entries(args)) {
        const limit = growing && key === "html" ? GROWING_LIMIT : ARG_LIMIT;

        if (!full && typeof value === "string" && value.length > limit) {
            out[key] = value.slice(0, limit);
            clipped[key] = value.length;
        } else if (!full && Array.isArray(value) && JSON.stringify(value).length > ARG_LIMIT * 2) {
            // edits: keep the shape but clip each string
            out[key] = value.map((item) =>
                typeof item === "object" && item !== null
                    ? Object.fromEntries(
                          Object.entries(item).map(([k, v]) => [
                              k,
                              typeof v === "string" && v.length > 300 ? `${v.slice(0, 300)}…` : v,
                          ]),
                      )
                    : item,
            );
            clipped[key] = JSON.stringify(value).length;
        } else {
            out[key] = value;
        }
    }

    return Object.keys(clipped).length === 0 ? { args: out } : { args: out, clipped };
}

/** `live`: the answer being written, where a widget that Pi makes grows beside the chat. */
function projectBlocks(content: unknown, full = false, live = false): ClientBlock[] {
    if (!Array.isArray(content)) {
        return [];
    }

    const blocks: ClientBlock[] = [];

    for (const part of content as (ContentPart & {
        id?: string;
        name?: string;
        arguments?: unknown;
    })[]) {
        if (part.type === "text" && typeof part.text === "string") {
            if (part.text !== "") {
                blocks.push({ type: "text", text: part.text });
            }
        } else if (part.type === "thinking") {
            const text = part.thinking ?? "";

            if (text.trim() !== "" || part.redacted) {
                blocks.push({
                    type: "thinking",
                    text,
                    ...(part.redacted ? { redacted: true } : {}),
                });
            }
        } else if (part.type === "toolCall") {
            blocks.push({
                type: "toolCall",
                id: part.id ?? "",
                name: part.name ?? "?",
                ...projectArgs(part.arguments, full, part.name === "widget" && live),
            });
        }
    }

    return blocks;
}

/** A tool's details for the browser, and whether some of them are only in the full entry. */
function projectDetails(
    details: unknown,
    full: boolean,
): { details?: unknown; detailsClipped?: true } {
    if (details === undefined || details === null) {
        return {};
    }

    if (typeof details !== "object") {
        return { details };
    }

    const record = details as Record<string, unknown>;

    if (typeof record.diff === "string") {
        const { patch: _patch, ...rest } = record;

        if (full) {
            return { details: rest };
        }

        const { text, clipped } = clip(record.diff, 20000);

        return {
            details: { ...rest, diff: text },
            ...(clipped === undefined ? {} : { detailsClipped: true }),
        };
    }

    const json = JSON.stringify(details);

    if (full || json.length < 4000) {
        return { details };
    }

    const kept = compactDetails(record);

    return { ...(kept === undefined ? {} : { details: kept }), detailsClipped: true };
}

/** What the app's own cards need of details that are too large to send whole. */
function compactDetails(record: Record<string, unknown>): unknown {
    // A long codemode script keeps its list of calls, without their errors: the transcript shows it, and the Changes
    // sheet finds the script's writes in it.
    if (Array.isArray(record.calls)) {
        return {
            calls: (record.calls as Record<string, unknown>[]).map(({ name, status, path }) => ({
                name,
                status,
                ...(typeof path === "string" ? { path } : {}),
            })),
        };
    }

    // Keep compact recall source pills when a large search/read details payload exceeds 4 KB.
    if (record.kind === "transcript_search" && Array.isArray(record.hits)) {
        return {
            kind: "transcript_search",
            query: record.query,
            mode: record.mode,
            role: record.role,
            totalHits: record.totalHits,
            ...(record.truncated === true ? { truncated: true } : {}),
            ...(typeof record.nextBeforeEntryId === "number"
                ? { nextBeforeEntryId: record.nextBeforeEntryId }
                : {}),
            ...(typeof record.snapshotEntryId === "number"
                ? { snapshotEntryId: record.snapshotEntryId }
                : {}),
            ...(record.indexingInProgress === true ? { indexingInProgress: true } : {}),
            ...(record.limitExceeded === true ? { limitExceeded: true } : {}),
            ...(typeof record.limitReason === "string" ? { limitReason: record.limitReason } : {}),
            ...(record.providerWithheld === true ? { providerWithheld: true } : {}),
            hits: (record.hits as Record<string, unknown>[]).map((hit) => ({
                entryId: hit.entryId,
                role: hit.role,
                ...(typeof hit.toolName === "string" ? { toolName: hit.toolName } : {}),
                ...(typeof hit.at === "number" ? { at: hit.at } : {}),
                snippet: typeof hit.snippet === "string" ? clip(hit.snippet, 80).text : "",
                ...(hit.clipped === true ? { clipped: true } : {}),
            })),
        };
    }

    if (record.kind === "transcript_read" && Array.isArray(record.entries)) {
        return {
            kind: "transcript_read",
            targetEntryId: record.targetEntryId,
            ...(record.hasMore === true ? { hasMore: true } : {}),
            ...(typeof record.nextOffset === "number" ? { nextOffset: record.nextOffset } : {}),
            ...(record.incomplete === true ? { incomplete: true } : {}),
            ...(record.limitExceeded === true ? { limitExceeded: true } : {}),
            ...(typeof record.limitReason === "string" ? { limitReason: record.limitReason } : {}),
            entries: (record.entries as Record<string, unknown>[]).map((entry) => ({
                entryId: entry.entryId,
                role: entry.role,
                ...(typeof entry.toolName === "string" ? { toolName: entry.toolName } : {}),
                ...(typeof entry.at === "number" ? { at: entry.at } : {}),
                ...(entry.isTarget === true ? { isTarget: true } : {}),
                ...(entry.clipped === true ? { clipped: true } : {}),
            })),
        };
    }

    return undefined;
}

/** When a message was made, as `{ at }`, or nothing when it does not say. */
function madeAt(message: Record<string, unknown> | undefined): { at?: number } {
    const at = message?.timestamp;

    return typeof at === "number" && Number.isFinite(at) && at > 0 ? { at } : {};
}

/** The text, images, and file names of a user message. File contents stay out of the view. */
function userPieces(message: Record<string, unknown> | undefined): {
    raw: string;
    images: number;
    files?: string[];
} {
    const content = message?.content;
    const images = countImages(content);
    const parts = Array.isArray(content) ? (content as ContentPart[]) : undefined;
    const isFile = (part: ContentPart, index: number) =>
        index > 0 &&
        part.type === "text" &&
        typeof part.text === "string" &&
        part.text.startsWith(FILE_BLOCK);
    // What Pi Pocket added for the model alone, as where a passage came from: never shown.
    const isContext = (part: ContentPart, index: number) =>
        index > 0 &&
        part.type === "text" &&
        typeof part.text === "string" &&
        part.text.startsWith(CONTEXT_BLOCK);
    const files = (parts ?? [])
        .filter(isFile)
        .map((part) => String(part.text).slice(FILE_BLOCK.length).split('"', 1)[0]!);
    const raw = textOfContent(
        parts === undefined
            ? content
            : parts.filter((part, index) => !isFile(part, index) && !isContext(part, index)),
    );

    return files.length === 0 ? { raw, images } : { raw, images, files };
}

/**
 * A user row. With `spec`, the live view clips the text and the row carries `presentation`. `prefixed` is a `pi.user`
 * row a registered prefix matched: it keeps that prefix in its text, and can be sent again. Without `spec`, a
 * `[from: …]` prefix becomes `from`, as a person's message does.
 */
function projectUserMessage(
    id: number,
    message: Record<string, unknown> | undefined,
    pieces: { raw: string; images: number; files?: string[] },
    data: unknown,
    full: boolean,
    spec: RegisteredPresentation | undefined,
    prefixed: boolean,
): ClientEntry {
    const from = spec === undefined ? FROM_PREFIX.exec(pieces.raw) : null;
    const text = from === null ? pieces.raw : pieces.raw.slice(from[0].length);
    const shown = spec === undefined || full ? { text } : clip(text, OUTPUT_LIMIT);
    const summary = spec === undefined ? undefined : presentationSummary(data);
    const named = pieces.files === undefined ? {} : { files: pieces.files };

    return {
        id,
        kind: "user",
        text: shown.text,
        images: pieces.images,
        ...(from === null ? {} : { from: from[1]! }),
        ...named,
        ...madeAt(message),
        ...(spec === undefined
            ? {}
            : {
                  presentation: {
                      entryKind: spec.kind,
                      label: spec.label,
                      ...(summary === undefined ? {} : { summary }),
                      ...(shown.clipped === undefined ? {} : { clipped: shown.clipped }),
                      ...(prefixed ? { prefixed: true as const } : {}),
                  },
              }),
    };
}

/**
 * One entry for the browser, or undefined for bookkeeping entries the UI does not show. `options` is the registry of
 * modules that are on, and whether a person wrote this entry. Without it, a custom kind stays `{ kind: "other" }`.
 */
export function projectEntry(
    entry: EntryRecord,
    full = false,
    options?: ProjectOptions,
): ClientEntry | undefined {
    const message = entry.model?.[0] as Record<string, unknown> | undefined;
    const id = entry.id as unknown as number;
    const presentations = options?.presentations;

    switch (entry.kind) {
        case UPLOAD_INPUT:

        case "pi.user": {
            const pieces = userPieces(message);
            const spec =
                options?.authored === true ? undefined : matchPrefix(pieces.raw, presentations);

            return projectUserMessage(
                id,
                message,
                pieces,
                entry.data,
                full,
                spec,
                spec !== undefined,
            );
        }

        case "pi.assistant": {
            const blocks = projectBlocks(message?.content, full);
            const timing = message?.pocketTiming as StreamTiming | undefined;
            const stopReason =
                typeof message?.stopReason === "string" ? message.stopReason : undefined;
            const error =
                typeof message?.errorMessage === "string" ? message.errorMessage : undefined;

            return {
                id,
                kind: "assistant",
                blocks,
                ...(stopReason === undefined ? {} : { stopReason }),
                ...(error === undefined ? {} : { error }),
                ...(typeof message?.model === "string" ? { model: message.model } : {}),
                ...(typeof message?.provider === "string" ? { provider: message.provider } : {}),
                ...(timing && Number.isFinite(timing.startedAt) && Number.isFinite(timing.endedAt)
                    ? {
                          timing: {
                              startedAt: timing.startedAt,
                              endedAt: timing.endedAt,
                              ...(Number.isFinite(timing.firstTokenAt)
                                  ? { firstTokenAt: timing.firstTokenAt }
                                  : {}),
                          },
                      }
                    : {}),
                ...madeAt(message),
            };
        }

        case "pi.tool-result": {
            const { text, clipped } = full
                ? { text: textOfContent(message?.content), clipped: undefined }
                : clip(textOfContent(message?.content), OUTPUT_LIMIT);
            const images = countImages(message?.content);

            return {
                id,
                kind: "toolResult",
                callId: String(message?.toolCallId ?? ""),
                name: String(message?.toolName ?? "?"),
                text,
                isError: message?.isError === true,
                ...projectDetails(message?.details, full),
                ...(clipped === undefined ? {} : { clipped }),
                ...(images === 0 ? {} : { images }),
                ...madeAt(message),
            };
        }

        case "pi.compaction":
            return { id, kind: "compaction", summary: textOfContent(message?.content) };

        case "pi.reset": {
            const text = textOfContent(message?.content);

            return text === "" ? { id, kind: "reset" } : { id, kind: "reset", text };
        }

        case "pi.system":
            return undefined;

        case FROM_PI_ENTRY: {
            const data = entry.data as Partial<FromPiData> | undefined;

            // The file's name only: its folder is in the owner's home, which others need not see.
            return {
                id,
                kind: "fromPi",
                title: String(data?.title ?? ""),
                file: String(data?.file ?? "")
                    .split("/")
                    .pop()!,
            };
        }

        case NOTE_ENTRY: {
            const data = entry.data as { text?: unknown; name?: unknown } | undefined;

            return {
                id,
                kind: "note",
                text: String(data?.text ?? ""),
                name: String(data?.name ?? "Someone"),
            };
        }

        case TURN_NOTE_ENTRY: {
            const data = entry.data as Partial<TurnNoteData> | undefined;

            return {
                id,
                kind: "turnNote",
                text: String(data?.text ?? ""),
                source: String(data?.source ?? ""),
            };
        }

        case WIDGET_SEND_ENTRY: {
            const data = entry.data as Partial<WidgetSendData> | undefined;

            return {
                id,
                kind: "widgetSend",
                thing: String(data?.thing ?? ""),
                name: String(data?.name ?? "Widget"),
                version: Number(data?.version ?? 1),
                json: String(data?.json ?? "null"),
                by: String(data?.by ?? ""),
                byName: String(data?.byName ?? "Someone"),
                ...madeAt(message),
            };
        }

        case COMMAND_ENTRY: {
            const data = entry.data as CommandData;
            const { text, clipped } = full
                ? { text: data.output, clipped: undefined }
                : clip(data.output, OUTPUT_LIMIT);

            return {
                id,
                kind: "command",
                ...data,
                output: text,
                ...(clipped === undefined ? {} : { truncated: clipped }),
            };
        }

        case SHELL_ENTRY: {
            const data = entry.data as ShellData;
            const { text, clipped } = full
                ? { text: data.output, clipped: undefined }
                : clip(data.output, OUTPUT_LIMIT);

            return {
                id,
                kind: "shell",
                ...data,
                output: text,
                ...(clipped === undefined ? {} : { truncated: clipped }),
            };
        }

        default: {
            const spec = presentations?.byKind.get(entry.kind);

            // A registered kind whose model message is a user message is that input, clipped until a full read.
            if (spec !== undefined && message?.role === "user") {
                return projectUserMessage(
                    id,
                    message,
                    userPieces(message),
                    entry.data,
                    full,
                    spec,
                    false,
                );
            }

            return { id, kind: "other", entryKind: entry.kind };
        }
    }
}

/** A wait for a limit as a tab gets it: no gate key, which names the sign-in. */
export function projectLimit(wait: WaitView): ClientLimit {
    return {
        provider: wait.provider,
        ...(wait.modelId === undefined ? {} : { modelId: wait.modelId }),
        scope: wait.scope,
        kind: wait.kind,
        until: wait.until,
        ...(wait.resetAt === undefined ? {} : { resetAt: wait.resetAt }),
        reason: wait.reason,
        tries: wait.tries,
        probing: wait.probing,
    };
}

export function projectLive(live: LiveState | undefined): ClientLive {
    if (live === undefined) {
        return { busy: false };
    }

    const out: ClientLive = { busy: live.run !== undefined };

    if (live.generation !== undefined) {
        const message = live.generation.message as { content?: unknown } | undefined;

        out.generation = {
            attempt: live.generation.attempt,
            ...(message === undefined
                ? {}
                : { message: { blocks: projectBlocks(message.content, false, true) } }),
            ...(live.generation.retry === undefined ? {} : { retry: live.generation.retry }),
        };
    }

    if (live.tools !== undefined) {
        out.tools = live.tools.map((slot) => ({
            callId: slot.callId,
            name: slot.name,
            status: slot.status,
            ...(slot.taskId === undefined ? {} : { taskId: slot.taskId as unknown as number }),
            ...(slot.output === undefined
                ? {}
                : {
                      output: tail(slot.output, LIVE_OUTPUT_LIMIT),
                      ...(slot.output.length > LIVE_OUTPUT_LIMIT && {
                          clipped: slot.output.length,
                      }),
                  }),
            ...projectDetails(slot.details, false),
        }));
    }

    if (live.compactions !== undefined) {
        out.compactions = live.compactions.map((compaction) => ({
            reason: compaction.trigger,
            blocking: compaction.blocking,
            attempt: compaction.attempt,
            ...(compaction.retry === undefined ? {} : { retry: compaction.retry }),
        }));
    }

    return out;
}

/**
 * The live message for a tab of protocol 3 as what changed: the tab keeps its first `keep` blocks and puts `blocks`
 * after them. A first block with `from` is not a whole block: it adds its text to the tab's block `keep`, which has
 * `from` characters. A stream grows its newest block, so each update carries only the new characters, where the whole
 * message every 90 ms made a long answer cost its length squared. `web/live.js` puts it together.
 */
export type LiveMessageDelta = {
    keep: number;
    blocks: (ClientBlock | { type: "text" | "thinking"; from: number; text: string })[];
};

/** The live run as a tab that takes protocol 3 gets it: the message whole, or what changed. */
export type ClientLiveUpdate = Omit<ClientLive, "generation"> & {
    generation?: Omit<NonNullable<ClientLive["generation"]>, "message"> & {
        message?: { blocks: ClientBlock[] } | LiveMessageDelta;
    };
};

/** What changed from the blocks a tab has, `sent`, to `blocks`. */
export function liveMessageDelta(sent: ClientBlock[], blocks: ClientBlock[]): LiveMessageDelta {
    let keep = 0;

    while (keep < sent.length && keep < blocks.length && sameBlock(sent[keep]!, blocks[keep]!)) {
        keep++;
    }

    const before = sent[keep];
    const now = blocks[keep];

    if (
        before !== undefined &&
        now !== undefined &&
        now.type !== "toolCall" &&
        before.type === now.type &&
        (before.type !== "thinking" || before.redacted === (now as typeof before).redacted) &&
        now.text.startsWith(before.text)
    ) {
        return {
            keep,
            blocks: [
                {
                    type: now.type,
                    from: before.text.length,
                    text: now.text.slice(before.text.length),
                },
                ...blocks.slice(keep + 1),
            ],
        };
    }

    return { keep, blocks: blocks.slice(keep) };
}

function sameBlock(a: ClientBlock, b: ClientBlock): boolean {
    if (a.type === "toolCall" || b.type === "toolCall") {
        return JSON.stringify(a) === JSON.stringify(b);
    }

    return (
        a.type === b.type &&
        a.text === b.text &&
        (a.type !== "thinking" || a.redacted === (b as typeof a).redacted)
    );
}

export type ClientStats = {
    cost: number;
    /** Share of prompt tokens served from the provider's cache, 0..1; undefined before the first response. */
    cacheRate?: number;
    /** Tokens of the newest response's prompt plus answer: roughly what the context holds. */
    contextTokens?: number;
    /** Output tokens per second of the newest response's stream, after its first token. */
    tokensPerSec?: number;
    /** Time to first token of the newest response, in milliseconds. */
    ttftMs?: number;
    /**
     * `contextTokens` is an estimate: no response came since the context was compacted or started fresh, so it is what
     * the summary and the messages kept come to, without the prompt.
     */
    contextEstimated?: boolean;
};

type UsageNumbers = {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: { total?: number };
};

/** What a conversation's model responses and tools cost, in dollars, from its `pi.usage`. */
export function usageCost(usage: UsageState | undefined): number {
    let cost = 0;

    for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) {
        for (const value of Object.values(bucket) as UsageNumbers[]) {
            cost += value.cost?.total ?? 0;
        }
    }

    return cost;
}

export function projectStats(
    usage: UsageState | undefined,
    entries: readonly EntryRecord[],
): ClientStats {
    const cost = usageCost(usage);
    let input = 0;
    let cacheRead = 0;
    let cacheWrite = 0;

    for (const value of Object.values(usage?.models ?? {}) as UsageNumbers[]) {
        input += value.input ?? 0;
        cacheRead += value.cacheRead ?? 0;
        cacheWrite += value.cacheWrite ?? 0;
    }

    const prompt = input + cacheRead + cacheWrite;
    let contextTokens: number | undefined;
    let tokensPerSec: number | undefined;
    let ttftMs: number | undefined;
    let contextEstimated = false;
    // The newest compaction or fresh start: a response before it measured a context that is gone. By id, not place: a
    // conversation's view puts its head marker first, before the messages it keeps.
    let boundary: EntryRecord | undefined;

    for (const entry of entries) {
        if (
            (entry.kind === "pi.compaction" || entry.kind === "pi.reset") &&
            entry.id > (boundary?.id ?? Number.NEGATIVE_INFINITY)
        ) {
            boundary = entry;
        }
    }

    for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index]!;

        if (
            entry.kind !== "pi.assistant" ||
            entry.id < (boundary?.id ?? Number.NEGATIVE_INFINITY)
        ) {
            continue;
        }

        const message = entry.model?.[0] as
            { usage?: UsageNumbers; stopReason?: string; pocketTiming?: StreamTiming } | undefined;
        const used = message?.usage;

        if (
            used === undefined ||
            message?.stopReason === "error" ||
            message?.stopReason === "aborted"
        ) {
            continue;
        }

        const total =
            (used.input ?? 0) + (used.output ?? 0) + (used.cacheRead ?? 0) + (used.cacheWrite ?? 0);

        if (total > 0) {
            contextTokens = total;

            // The speed and the time to first token are this response's alone, the one the context reads: a response
            // without a stamp, or delivered in one buffered flush, shows no speed rather than an older one's.
            const timing = message?.pocketTiming;

            if (timing?.firstTokenAt !== undefined) {
                ttftMs = Math.max(0, timing.firstTokenAt - timing.startedAt);

                const windowMs = timing.endedAt - timing.firstTokenAt;

                if (windowMs >= MIN_STREAM_WINDOW_MS && (used.output ?? 0) > 0) {
                    tokensPerSec = (used.output ?? 0) / (windowMs / 1000);
                }
            }

            break;
        }
    }

    // Nothing measured since: what the summary and the messages kept after it come to, until an answer measures it.
    if (contextTokens === undefined && boundary !== undefined) {
        const head = boundary.head ?? boundary.id;

        let estimate = 0;

        try {
            for (const kept of entries) {
                if (kept.id >= head) {
                    for (const message of kept.model ?? []) {
                        estimate += estimateMessageTokens(message);
                    }
                }
            }

            contextTokens = estimate;
            contextEstimated = true;
        } catch {
            // A message the estimate cannot read: no figure, rather than no view.
        }
    }

    return {
        cost,
        ...(prompt > 0 ? { cacheRate: cacheRead / prompt } : {}),
        ...(contextTokens === undefined ? {} : { contextTokens }),
        ...(tokensPerSec === undefined ? {} : { tokensPerSec }),
        ...(ttftMs === undefined ? {} : { ttftMs }),
        ...(contextEstimated ? { contextEstimated } : {}),
    };
}

/** Markdown as plain text, for snippets in quotes, pins, and notifications: no emphasis, code ticks, or markers. */
export function plainText(markdown: string): string {
    return markdown
        .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
        .replace(/`([^`]*)`/g, "$1")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/(\*\*|__)(.+?)\1/g, "$2")
        .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,!?:;]|$)/gm, "$1$2")
        .replace(/^[ \t]{0,3}(#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+\.[ \t]+)/gm, "");
}

export { snippet } from "./api/fence.ts";

/** The visible text of a projected entry, as plain text: what a person or Pi wrote. */
export function entryText(entry: ClientEntry): string {
    if (entry.kind === "user") {
        const [written, files] = splitAttachments(entry.text);

        // A message of files alone says so: a quote or a pin of it is not empty.
        return written.trim() === "" && files !== undefined ? "(attachments)" : written;
    }

    if (entry.kind === "assistant") {
        return plainText(
            entry.blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"),
        );
    }

    return "";
}

// ─── Peek tiles ─────────────────────────────────────────────────────────────────

/** One line of a peek tile: a session's recent work, small enough to send for many sessions at once. */
export type PeekLine =
    | { kind: "user"; text: string; from?: string }
    | { kind: "text"; text: string }
    | {
          kind: "tool";
          name: string;
          args: Record<string, string | number | boolean>;
          status: "running" | "done" | "error";
      }
    | { kind: "shell"; command: string; status: "done" | "error" }
    | { kind: "note"; text: string; name: string }
    | { kind: "error"; text: string }
    | { kind: "presented"; label: string; summary?: string }
    | { kind: "event"; text: string };

/** How many lines a peek tile gets, and how long each text may run. */
export const PEEK_LINES = 8;
const PEEK_TEXT = 200;
const PEEK_ARG = 300;
// Room for the app's wrapper, which the tile takes off (`messageGist`) before it cuts to `PEEK_TEXT`.
const PEEK_MESSAGE = 2000;

/** A tool call's arguments for a peek line: short scalars only, which is all a one-line description needs. */
function peekArgs(args: Record<string, unknown>): Record<string, string | number | boolean> {
    const out: Record<string, string | number | boolean> = {};

    for (const [key, value] of Object.entries(args)) {
        if (typeof value === "string") {
            out[key] = value.slice(0, PEEK_ARG);
        } else if (typeof value === "number" || typeof value === "boolean") {
            out[key] = value;
        }
    }

    return out;
}

/**
 * A session's last few steps as peek lines: what was asked, what Pi said, and its tool calls with how they went, ending
 * with what it is doing now. `entries` are the newest projected entries, oldest first; a call's result may follow it.
 */
export function peekLines(
    entries: readonly ClientEntry[],
    live: ClientLive,
    count = PEEK_LINES,
): PeekLine[] {
    const results = new Map<string, boolean>();
    const lines: PeekLine[] = [];

    for (const entry of entries) {
        if (entry.kind === "toolResult") {
            results.set(entry.callId, entry.isError);
        }
    }

    const blocks = (list: readonly ClientBlock[], streaming: boolean) => {
        for (const block of list) {
            if (block.type === "text" && block.text.trim() !== "") {
                lines.push({ kind: "text", text: snippet(plainText(block.text), PEEK_TEXT) });
            } else if (block.type === "toolCall") {
                const failed = results.get(block.id);

                // A call without a result yet runs while Pi does; once Pi stopped, it was cut off.
                lines.push({
                    kind: "tool",
                    name: block.name,
                    args: peekArgs(block.args),
                    status:
                        failed === undefined
                            ? streaming || live.busy
                                ? "running"
                                : "done"
                            : failed
                              ? "error"
                              : "done",
                });
            }
        }
    };

    for (const entry of entries) {
        switch (entry.kind) {
            case "user": {
                // An input an extension presents: its label and summary, never its message.
                if (entry.presentation !== undefined) {
                    const { label, summary } = entry.presentation;

                    lines.push({
                        kind: "presented",
                        label,
                        ...(summary === undefined ? {} : { summary: snippet(summary, PEEK_TEXT) }),
                    });
                    break;
                }

                const text = entryText(entry).trim().slice(0, PEEK_MESSAGE);

                if (text !== "" || entry.images > 0 || (entry.files?.length ?? 0) > 0) {
                    lines.push({
                        kind: "user",
                        text: text === "" ? "(attachments)" : text,
                        ...(entry.from === undefined ? {} : { from: entry.from }),
                    });
                }

                break;
            }

            case "assistant":
                blocks(entry.blocks, false);

                if (entry.stopReason === "aborted") {
                    lines.push({ kind: "event", text: "Stopped" });
                } else if (entry.error !== undefined) {
                    lines.push({ kind: "error", text: snippet(entry.error, PEEK_TEXT) });
                }

                break;
            case "shell":
                lines.push({
                    kind: "shell",
                    command: entry.command.slice(0, PEEK_ARG),
                    status: entry.status === "done" && (entry.code ?? 0) === 0 ? "done" : "error",
                });
                break;
            case "note":
                lines.push({
                    kind: "note",
                    text: snippet(entry.text, PEEK_TEXT),
                    name: entry.name,
                });
                break;
            case "compaction":
                lines.push({ kind: "event", text: "Context compacted" });
                break;
            case "reset":
                lines.push({ kind: "event", text: "Context cleared" });
                break;
            case "fromPi":
                lines.push({ kind: "event", text: "Continued from Pi in the terminal" });
                break;
            default:
                break;
        }
    }

    if (live.generation?.message !== undefined) {
        blocks(live.generation.message.blocks, true);
    }

    if (live.limit !== undefined) {
        lines.push({ kind: "event", text: `Waiting to retry: ${live.limit.reason}` });
    }

    return lines.slice(-count);
}
