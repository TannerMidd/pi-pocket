/**
 * Transcript `Row` types, web-only tool registry, tool-call summary extraction, and plain-text clipboard export.
 */
import type { ClientBlock } from "../server/projection.ts";
import { describeToolStep } from "./step-describe.ts";

/** A tool call's state, as one word on its line. */
export type CallState =
    "pending" | "running" | "approval" | "question" | "done" | "failed" | "stopped";

/** A thinking or tool-call step belonging to an activity group. */
export type ActivityStepRow =
    | {
          kind: "thinking";
          key: string;
          groupKey?: string;
          entryId?: number;
          text: string;
          live: boolean;
          redacted?: boolean;
          partial?: boolean;
      }
    | {
          kind: "call";
          key: string;
          groupKey?: string;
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
      };

/** Delivery state badge shown inside a user message band when applicable. */
export type UserMessageStatus = "queued" | "steered" | "failed";

/** One thing the transcript shows. */
export type Row =
    | {
          kind: "user";
          key: string;
          entryId: number;
          text: string;
          from?: string;
          extra?: string;
          status?: UserMessageStatus;
          at?: number;
      }
    | {
          kind: "assistant";
          key: string;
          entryId?: number;
          text: string;
          live: boolean;
          at?: number;
          /** True only on the last prose block of a finished turn (defaults to true when omitted). */
          showTime?: boolean;
      }
    | ActivityStepRow
    | {
          kind: "activity";
          key: string;
          entryId?: number;
          entryIds: readonly number[];
          /** Group wording produced by `summarize` in `web/turns.js`. */
          summary: string;
          steps: readonly ActivityStepRow[];
          failedCount: number;
          durationMs?: number;
          live: boolean;
          /** True when the group contains only one thought (opens straight to its words). */
          loneThought: boolean;
          /** Active step shown under the folded group line while Pi still works in this group. */
          currentStep?: ActivityStepRow;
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
    "artifact_inline",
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

/** The arguments of a call as a short description: what it runs, reads, edits, or browses. */
export function callSummary(name: string, args: Record<string, unknown>): string {
    return describeToolStep(name, args);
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

        case "activity": {
            if (row.loneThought && row.steps[0]?.kind === "thinking") {
                return row.steps[0].text;
            }

            const parts = [row.summary];

            for (const step of row.steps) {
                const text = rowCopyText(step);

                if (text !== "") {
                    parts.push(text);
                }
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
