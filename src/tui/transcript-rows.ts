/**
 * Pure projection of a `SessionView` into transcript rows (`Row[]`), plus helpers for tool-call summaries and
 * plain-text clipboard export.
 */
import type { ClientBlock, ClientEntry, ClientToolSlot } from "../server/projection.ts";
import { type Approval, loadedFrom, type SessionView } from "./state.ts";

/** A tool call's state, as one word on its line. */
export type CallState =
    "pending" | "running" | "approval" | "question" | "done" | "failed" | "stopped";

/** One thing the transcript shows. */
export type Row =
    | {
          kind: "user";
          key: string;
          entryId: number;
          text: string;
          from?: string;
          extra?: string;
          at?: number;
      }
    | { kind: "assistant"; key: string; entryId?: number; text: string; live: boolean; at?: number }
    | {
          kind: "thinking";
          key: string;
          entryId?: number;
          text: string;
          live: boolean;
          redacted?: boolean;
          partial?: boolean;
      }
    | {
          kind: "call";
          key: string;
          callId: string;
          entryId?: number;
          resultEntryId?: number;
          name: string;
          summary: string;
          state: CallState;
          args: Record<string, unknown>;
          argsClipped?: Record<string, number>;
          result?: string;
          resultClipped?: number;
          partial?: boolean;
          durationMs?: number;
          at?: number;
          link?: string;
      }
    | {
          kind: "note";
          key: string;
          entryId?: number;
          text: string;
          output?: string;
          truncated?: number;
          at?: number;
      }
    | { kind: "error"; key: string; entryId?: number; text: string; at?: number };

/**
 * Tools whose result is something to look at that a terminal cannot show: their line links to the session in the web
 * app.
 */
export const WEB_ONLY_TOOLS = new Set([
    "artifact",
    "design_preview",
    "design_export",
    "design_system",
    "browser",
    "ui",
    "change_atlas_publish",
]);

/** The address of a session in the web app. */
export function sessionLink(base: string, id: number): string {
    return `${base.replace(/\/+$/, "")}/s/${id}`;
}

/** The arguments of a call as a few words: what it runs, reads, or writes. */
export function callSummary(name: string, args: Record<string, unknown>): string {
    const pick = (...keys: string[]) => {
        for (const key of keys) {
            const value = args[key];

            if (typeof value === "string" && value.trim() !== "") {
                return value;
            }
        }

        return undefined;
    };

    // The ask tool's first question.
    const questions = args.questions;

    if (Array.isArray(questions) && typeof questions[0]?.question === "string") {
        return String(questions[0].question).replace(/\s+/g, " ").trim();
    }

    const text =
        pick("command", "path", "file", "url", "title", "action", "query", "pattern", "name") ??
        Object.values(args).find((value): value is string => typeof value === "string") ??
        "";

    return text.replace(/\s+/g, " ").trim() || (name === "ui" ? "a card" : "");
}

/** Plain text representation of a row for copying to the clipboard. */
export function rowCopyText(row: Row): string {
    switch (row.kind) {
        case "user":
        case "assistant":
        case "error":
            return row.text;

        case "thinking":
            return row.text;

        case "note":
            return row.output === undefined || row.output === ""
                ? row.text
                : `${row.text}\n${row.output}`;

        case "call": {
            const parts = [`${row.name} ${row.summary}`.trim()];

            if (Object.keys(row.args).length > 0) {
                parts.push(JSON.stringify(row.args, null, 2));
            }

            if (row.result !== undefined && row.result !== "") {
                parts.push(row.result);
            }

            return parts.join("\n\n");
        }
    }
}

/** Join the plain text blocks of an assistant message. */
export function blocksText(blocks: readonly ClientBlock[]): string {
    return blocks
        .filter((block): block is Extract<ClientBlock, { type: "text" }> => block.type === "text")
        .map((block) => block.text)
        .join("");
}

/** The state of a call that has no result yet, from the live run and the calls waiting for a person. */
function openCallState(
    callId: string,
    slots: Map<string, ClientToolSlot>,
    waiting: Map<string, Approval>,
    busy: boolean,
): CallState {
    const approval = waiting.get(callId);

    if (approval !== undefined) {
        return approval.form === undefined ? "approval" : "question";
    }

    const slot = slots.get(callId);

    if (slot !== undefined) {
        return slot.status === "pending" ? "pending" : slot.status === "done" ? "done" : "running";
    }

    return busy ? "pending" : "stopped";
}

interface OpenCallRef {
    rowIndex: number;
    entryId: number;
    key: string;
    at?: number;
    block: Extract<ClientBlock, { type: "toolCall" }>;
}

interface CommittedProjection {
    order: number[];
    base: string;
    link: string;
    rows: Row[];
    results: Map<string, Extract<ClientEntry, { kind: "toolResult" }>>;
    openCalls: OpenCallRef[];
}

const committedCache = new WeakMap<Map<number, ClientEntry>, CommittedProjection>();

function buildCallRow(
    key: string,
    block: Extract<ClientBlock, { type: "toolCall" }>,
    context: {
        entryId?: number;
        at?: number;
        results: Map<string, Extract<ClientEntry, { kind: "toolResult" }>>;
        slots: Map<string, ClientToolSlot>;
        waiting: Map<string, Approval>;
        busy: boolean;
        link: string;
    },
): Extract<Row, { kind: "call" }> {
    const result = context.results.get(block.id);
    const slot = context.slots.get(block.id);
    const state: CallState =
        result === undefined
            ? openCallState(block.id, context.slots, context.waiting, context.busy)
            : result.isError
              ? "failed"
              : "done";
    const images = (result?.images ?? 0) > 0;
    const durationMs =
        result?.at !== undefined && context.at !== undefined && result.at >= context.at
            ? result.at - context.at
            : undefined;
    const resultText = result !== undefined ? result.text : slot?.output;

    return {
        kind: "call",
        key: `${key}:c:${block.id}`,
        callId: block.id,
        ...(context.entryId === undefined ? {} : { entryId: context.entryId }),
        ...(result === undefined ? {} : { resultEntryId: result.id }),
        name: block.name,
        summary: callSummary(block.name, block.args),
        state,
        args: block.args,
        ...(block.clipped === undefined ? {} : { argsClipped: block.clipped }),
        ...(resultText === undefined ? {} : { result: resultText }),
        ...(result?.clipped === undefined ? {} : { resultClipped: result.clipped }),
        ...(block.partial === true || result?.partial === true ? { partial: true } : {}),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(context.at === undefined ? {} : { at: context.at }),
        ...(WEB_ONLY_TOOLS.has(block.name) || images ? { link: context.link } : {}),
    };
}

/** The rows of `blocks`, an answer of Pi's, given the results that came for its calls. */
function blockRows(
    key: string,
    blocks: readonly ClientBlock[],
    live: boolean,
    context: {
        entryId?: number;
        at?: number;
        results: Map<string, Extract<ClientEntry, { kind: "toolResult" }>>;
        slots: Map<string, ClientToolSlot>;
        waiting: Map<string, Approval>;
        busy: boolean;
        link: string;
    },
    openCalls?: OpenCallRef[],
    baseRowOffset = 0,
): Row[] {
    const rows: Row[] = [];
    let text = "";
    let part = 0;

    const flush = () => {
        if (text.trim() !== "") {
            rows.push({
                kind: "assistant",
                key: `${key}:${part++}`,
                ...(context.entryId === undefined ? {} : { entryId: context.entryId }),
                text,
                live,
                ...(context.at === undefined || part > 1 ? {} : { at: context.at }),
            });
        }

        text = "";
    };

    for (const [atIndex, block] of blocks.entries()) {
        if (block.type === "text") {
            text += block.text;
            continue;
        }

        flush();

        if (block.type === "thinking") {
            const isLiveThinking = live && atIndex === blocks.length - 1;

            if (
                isLiveThinking ||
                block.text.trim() !== "" ||
                block.redacted === true ||
                block.partial === true
            ) {
                rows.push({
                    kind: "thinking",
                    key: `${key}:t${atIndex}`,
                    ...(context.entryId === undefined ? {} : { entryId: context.entryId }),
                    text: block.text,
                    live: isLiveThinking,
                    ...(block.redacted === true ? { redacted: true } : {}),
                    ...(block.partial === true ? { partial: true } : {}),
                });
            }

            continue;
        }

        if (
            openCalls !== undefined &&
            context.entryId !== undefined &&
            !context.results.has(block.id)
        ) {
            openCalls.push({
                rowIndex: baseRowOffset + rows.length,
                entryId: context.entryId,
                key,
                ...(context.at === undefined ? {} : { at: context.at }),
                block,
            });
        }

        rows.push(buildCallRow(key, block, context));
    }

    flush();

    return rows;
}

function getCommittedProjection(
    view: SessionView,
    base: string,
    slots: Map<string, ClientToolSlot>,
    waiting: Map<string, Approval>,
): CommittedProjection {
    const cached = committedCache.get(view.entries);

    if (cached !== undefined && cached.order === view.order && cached.base === base) {
        return cached;
    }

    const results = new Map<string, Extract<ClientEntry, { kind: "toolResult" }>>();

    for (const entry of view.entries.values()) {
        if (entry.kind === "toolResult") {
            results.set(entry.callId, entry);
        }
    }

    const link = sessionLink(base, view.id);
    const baseContext = {
        results,
        slots,
        waiting,
        busy: view.live.busy,
        link,
    };
    const rows: Row[] = [];
    const openCalls: OpenCallRef[] = [];
    const startIndex = loadedFrom(view);

    if (startIndex > 0) {
        rows.push({
            kind: "note",
            key: "earlier:banner",
            text: `${startIndex} earlier entr${startIndex === 1 ? "y" : "ies"} not loaded (scroll up / PgUp to load)`,
        });
    }

    for (let idx = startIndex; idx < view.order.length; idx++) {
        const id = view.order[idx]!;
        const entry = view.entries.get(id);

        if (entry === undefined) {
            continue;
        }

        const key = String(id);

        switch (entry.kind) {
            case "user": {
                const extra = [
                    entry.images > 0
                        ? `${entry.images} image${entry.images === 1 ? "" : "s"} (open in the web app: ${link})`
                        : "",
                    (entry.files ?? []).length > 0 ? `files: ${entry.files!.join(", ")}` : "",
                ]
                    .filter(Boolean)
                    .join(" · ");

                rows.push({
                    kind: "user",
                    key,
                    entryId: entry.id,
                    text: entry.text,
                    ...(entry.from === undefined ? {} : { from: entry.from }),
                    ...(extra === "" ? {} : { extra }),
                    ...(entry.at === undefined ? {} : { at: entry.at }),
                });
                break;
            }

            case "assistant":
                rows.push(
                    ...blockRows(
                        key,
                        entry.blocks,
                        false,
                        {
                            ...baseContext,
                            entryId: entry.id,
                            ...(entry.at === undefined ? {} : { at: entry.at }),
                        },
                        openCalls,
                        rows.length,
                    ),
                );

                if (entry.stopReason === "error" || entry.error !== undefined) {
                    rows.push({
                        kind: "error",
                        key: `${key}:e`,
                        entryId: entry.id,
                        text: entry.error ?? "The model request failed.",
                        ...(entry.at === undefined ? {} : { at: entry.at }),
                    });
                } else if (entry.stopReason === "aborted") {
                    rows.push({
                        kind: "note",
                        key: `${key}:a`,
                        entryId: entry.id,
                        text: "Stopped.",
                    });
                }

                break;

            case "compaction": {
                const hasSummary = entry.summary.trim() !== "";

                rows.push({
                    kind: "note",
                    key,
                    entryId: entry.id,
                    text: hasSummary
                        ? "The context was compacted (Enter/v for summary)."
                        : "The context was compacted.",
                    ...(hasSummary ? { output: entry.summary } : {}),
                });
                break;
            }

            case "reset": {
                const hasNote = entry.text !== undefined && entry.text.trim() !== "";

                rows.push({
                    kind: "note",
                    key,
                    entryId: entry.id,
                    text: hasNote
                        ? "A new context started (Enter/v for note)."
                        : "A new context started.",
                    ...(hasNote ? { output: entry.text! } : {}),
                });
                break;
            }

            case "shell":
                rows.push({
                    kind: "note",
                    key,
                    entryId: entry.id,
                    text: `$ ${entry.command}${entry.code === undefined ? ` (${entry.status})` : entry.code === 0 ? "" : ` (exit ${entry.code})`}`,
                    ...(entry.output === "" ? {} : { output: entry.output }),
                    ...(entry.truncated === undefined ? {} : { truncated: entry.truncated }),
                });
                break;

            case "command":
                rows.push({
                    kind: "note",
                    key,
                    entryId: entry.id,
                    text: `/${entry.command}`,
                    ...(entry.output === "" ? {} : { output: entry.output }),
                    ...(entry.truncated === undefined ? {} : { truncated: entry.truncated }),
                });
                break;

            case "note":
                rows.push({
                    kind: "note",
                    key,
                    entryId: entry.id,
                    text: `${entry.name}: ${entry.text}`,
                });
                break;

            case "turnNote":
                rows.push({ kind: "note", key, entryId: entry.id, text: entry.text });
                break;

            case "fromPi":
                rows.push({
                    kind: "note",
                    key,
                    entryId: entry.id,
                    text: `From Pi: ${entry.title}`,
                });
                break;

            default:
                break;
        }
    }

    const projection: CommittedProjection = {
        order: view.order,
        base,
        link,
        rows,
        results,
        openCalls,
    };

    committedCache.set(view.entries, projection);

    return projection;
}

/**
 * Project `view` into its stable committed prefix (`committed`) and live streaming tail (`live`).
 * Finding 20: when `view.entries` and `view.order` keep their identity on live-only SSE events, `committed` keeps
 * its exact array and row object identities in O(1) unless an open tool call's live state/output changed.
 */
export function transcriptParts(
    view: SessionView,
    base: string,
): { committed: readonly Row[]; live: readonly Row[] } {
    const slots = new Map((view.live.tools ?? []).map((slot) => [slot.callId, slot]));
    const waiting = new Map(
        view.approvals.flatMap((each) =>
            each.callId === undefined ? [] : [[each.callId, each] as const],
        ),
    );
    const cached = getCommittedProjection(view, base, slots, waiting);
    let committed: readonly Row[] = cached.rows;

    // Only inspect committed tool calls that don't yet have a toolResult (typically 0–3 calls).
    if (cached.openCalls.length > 0) {
        let updated: Row[] | undefined;

        for (const open of cached.openCalls) {
            const prev = cached.rows[open.rowIndex] as Extract<Row, { kind: "call" }>;
            const nextState = openCallState(open.block.id, slots, waiting, view.live.busy);
            const nextResult = slots.get(open.block.id)?.output;

            if (prev.state !== nextState || prev.result !== nextResult) {
                if (updated === undefined) {
                    updated = [...cached.rows];
                }

                updated[open.rowIndex] = buildCallRow(open.key, open.block, {
                    entryId: open.entryId,
                    ...(open.at === undefined ? {} : { at: open.at }),
                    results: cached.results,
                    slots,
                    waiting,
                    busy: view.live.busy,
                    link: cached.link,
                });
            }
        }

        if (updated !== undefined) {
            committed = updated;
        }
    }

    const live: Row[] = [];
    const baseContext = {
        results: cached.results,
        slots,
        waiting,
        busy: view.live.busy,
        link: cached.link,
    };
    const message = view.live.generation?.message;

    if (message !== undefined) {
        live.push(...blockRows("live", message.blocks, true, baseContext));
    }

    const retry = view.live.generation?.retry;

    if (retry !== undefined) {
        live.push({ kind: "error", key: "live:retry", text: `Retrying: ${retry.error}` });
    }

    if (view.live.limit !== undefined) {
        live.push({
            kind: "note",
            key: "live:limit",
            text: `Waiting for ${view.live.limit.provider}'s limit: ${view.live.limit.reason}`,
        });
    }

    return { committed, live };
}

/** The transcript of `view` as rows, oldest first, with the message Pi is writing now last. `base`: the web app's address. */
export function transcript(view: SessionView, base: string): Row[] {
    const { committed, live } = transcriptParts(view, base);

    return live.length === 0 ? [...committed] : [...committed, ...live];
}
