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
    | { kind: "note"; key: string; text: string; output?: string; at?: number }
    | { kind: "error"; key: string; text: string; at?: number };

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

        rows.push({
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
        });
    }

    flush();

    return rows;
}

/** The transcript of `view` as rows, oldest first, with the message Pi is writing now last. `base`: the web app's address. */
export function transcript(view: SessionView, base: string): Row[] {
    const results = new Map<string, Extract<ClientEntry, { kind: "toolResult" }>>();

    for (const entry of view.entries.values()) {
        if (entry.kind === "toolResult") {
            results.set(entry.callId, entry);
        }
    }

    const baseContext = {
        results,
        slots: new Map((view.live.tools ?? []).map((slot) => [slot.callId, slot])),
        waiting: new Map(
            view.approvals.flatMap((each) =>
                each.callId === undefined ? [] : [[each.callId, each] as const],
            ),
        ),
        busy: view.live.busy,
        link: sessionLink(base, view.id),
    };
    const rows: Row[] = [];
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
                        ? `${entry.images} image${entry.images === 1 ? "" : "s"} (open in the web app: ${baseContext.link})`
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
                    ...blockRows(key, entry.blocks, false, {
                        ...baseContext,
                        entryId: entry.id,
                        ...(entry.at === undefined ? {} : { at: entry.at }),
                    }),
                );

                if (entry.stopReason === "error" || entry.error !== undefined) {
                    rows.push({
                        kind: "error",
                        key: `${key}:e`,
                        text: entry.error ?? "The model request failed.",
                        ...(entry.at === undefined ? {} : { at: entry.at }),
                    });
                } else if (entry.stopReason === "aborted") {
                    rows.push({ kind: "note", key: `${key}:a`, text: "Stopped." });
                }

                break;

            case "compaction":
                rows.push({ kind: "note", key, text: "The context was compacted." });
                break;

            case "reset":
                rows.push({ kind: "note", key, text: "A new context started." });
                break;

            case "shell":
                rows.push({
                    kind: "note",
                    key,
                    text: `$ ${entry.command}${entry.code === undefined ? ` (${entry.status})` : entry.code === 0 ? "" : ` (exit ${entry.code})`}`,
                    ...(entry.output === "" ? {} : { output: entry.output }),
                });
                break;

            case "command":
                rows.push({
                    kind: "note",
                    key,
                    text: `/${entry.command}`,
                    ...(entry.output === "" ? {} : { output: entry.output }),
                });
                break;

            case "note":
                rows.push({ kind: "note", key, text: `${entry.name}: ${entry.text}` });
                break;

            case "turnNote":
                rows.push({ kind: "note", key, text: entry.text });
                break;

            case "fromPi":
                rows.push({ kind: "note", key, text: `From Pi: ${entry.title}` });
                break;

            default:
                break;
        }
    }

    const message = view.live.generation?.message;

    if (message !== undefined) {
        rows.push(...blockRows("live", message.blocks, true, baseContext));
    }

    const retry = view.live.generation?.retry;

    if (retry !== undefined) {
        rows.push({ kind: "error", key: "live:retry", text: `Retrying: ${retry.error}` });
    }

    if (view.live.limit !== undefined) {
        rows.push({
            kind: "note",
            key: "live:limit",
            text: `Waiting for ${view.live.limit.provider}'s limit: ${view.live.limit.reason}`,
        });
    }

    return rows;
}
