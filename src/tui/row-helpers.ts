/**
 * Transcript `Row` types, web-only tool registry, tool-call summary extraction, and plain-text clipboard export.
 */
import type { ClientBlock } from "../server/projection.ts";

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
