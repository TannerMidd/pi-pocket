/**
 * Typed bridge to the web app's pure transcript helpers (`web/turns.js` and `web/calls.js`), so `pocket-tui` and the
 * web app group turns, summarize activity, format errors, and describe tool calls with the exact same code and wording.
 */
import type { ClientBlock, ClientEntry } from "../server/projection.ts";

export interface TurnStep {
    block: Extract<ClientBlock, { type: "thinking" | "toolCall" }>;
    entry?: Extract<ClientEntry, { kind: "assistant" }>;
    streaming: boolean;
    canRun: boolean;
}

export interface TurnItemsState {
    anchor: string | number;
    groups: number;
    replies: number;
    open: string | null;
    before: TurnStep[];
}

export type TurnItem =
    | { type: "row"; key: number; entry: ClientEntry }
    | {
          type: "activity";
          key: string;
          steps: TurnStep[];
          anchors: number[];
          before: TurnStep[];
      }
    | {
          type: "reply";
          key: string;
          entry:
              | Extract<ClientEntry, { kind: "assistant" }>
              | {
                    kind: "assistant";
                    blocks: ClientBlock[];
                    id?: number;
                    at?: number;
                    stopReason?: string;
                    error?: string;
                };
          blocks: { block: Extract<ClientBlock, { type: "text" }>; growing: boolean }[];
          anchor: boolean;
          end: boolean;
      }
    | { type: "mark"; key: string; entry: Extract<ClientEntry, { kind: "assistant" }> }
    | {
          type: "inline";
          key: string;
          anchors: number[];
          step: TurnStep;
      };

export type TurnItems = TurnItem[] & { state: TurnItemsState };

export interface PartialAssistantEntry {
    kind: "assistant";
    blocks: readonly ClientBlock[];
}

interface WebTurnsModule {
    short(text: unknown, max?: number): string;
    lineCount(text: string): number;
    withoutNotes(text: string): string;
    matchCount(text: string): number;
    plural(count: number, word: string): string;
    diffCounts(diff: unknown): { added: number; removed: number } | null;
    testOutcome(text: string, command?: string): string | null;
    shortError(text: string): string;
    STOPPED: RegExp;
    summarize(steps: readonly { block: ClientBlock }[], thinking?: boolean): string;
    isInlineCall(block: ClientBlock): boolean;
    says(block: ClientBlock): boolean;
    itemsOf(
        rows: readonly ClientEntry[],
        partial: PartialAssistantEntry | null,
        options?: { prefix?: string; from?: TurnItemsState | null; talk?: boolean },
    ): TurnItems;
}

export interface DescribedCall {
    icon: string;
    label: string;
    subject: string;
    mono: boolean;
    own?: boolean;
}

interface WebCallsModule {
    describeCall(call: { name: string; args?: Record<string, unknown> }): DescribedCall;
}

// Plain ES modules shipped in `web/` (no imports of their own; loaded by URL so tsc --noEmit keeps strict typing).
const turns = (await import(new URL("../../web/turns.js", import.meta.url).href)) as WebTurnsModule;
const calls = (await import(new URL("../../web/calls.js", import.meta.url).href)) as WebCallsModule;

export const {
    short,
    lineCount,
    withoutNotes,
    matchCount,
    plural,
    diffCounts,
    testOutcome,
    shortError,
    STOPPED,
    summarize,
    isInlineCall,
    says,
    itemsOf,
} = turns;

export const { describeCall } = calls;

/** Entry kinds that appear in the transcript timeline (matches `isRow` in `web/actions.js` & `ROW_KINDS` in `projection.ts`). */
const TRANSCRIPT_ROW_KINDS = new Set<ClientEntry["kind"]>([
    "user",
    "assistant",
    "compaction",
    "reset",
    "shell",
    "command",
    "note",
    "turnNote",
    "fromPi",
]);

export function isTranscriptEntry(entry: ClientEntry): boolean {
    return TRANSCRIPT_ROW_KINDS.has(entry.kind);
}
