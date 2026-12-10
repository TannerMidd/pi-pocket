/**
 * Compaction source provenance, pre-storage clipping detection, inline citation validation/normalization,
 * deterministic history-index footer formatting, and bounded anchor retention.
 */
import type { Message } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { CompactionEpochAnchor, CompactionPointAnchor } from "./docs.ts";
import { COMMAND_ENTRY, FROM_PI_ENTRY, SHELL_ENTRY } from "./entry-format.ts";

export type VerifiedSourceInfo = {
    readonly entryId: number;
    readonly role: "user" | "assistant" | "toolResult";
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
    readonly limitReason?: "head_markers" | "edits" | "provider_spans" | "control_metadata";
};

export const MAX_REFS_PER_POINT = 5;
export const MAX_TOTAL_REFS_PER_SUMMARY = 60;
export const MAX_ANCHOR_EPOCHS = 64;
export const MAX_FOOTER_EPOCHS = 6;
const HISTORY_FOOTER_PREFIX = "\n\n---\n_History index:";

export const RECALL_TOOL_NAMES = new Set(["transcript_search", "transcript_read"]);

const EXCLUDED_CITABLE_KINDS: ReadonlySet<string> = new Set([
    "pi.system",
    "pi.reset",
    "pi.compaction",
    COMMAND_ENTRY,
    FROM_PI_ENTRY,
]);
const EXCLUDED_STOP_REASONS: ReadonlySet<string> = new Set(["aborted", "error", "deferred"]);
const CODE_FENCE_LINE = /^[ \t]*(`{3,}|~{3,})/;
const INLINE_CODE_SPAN = /(`+)([^`\n]*?)\1/g;
const RUNTIME_OMITTED_MARKER = /\[\.\.\.\s+\d+\s+characters omitted/i;
const RUNTIME_MIDDLE_OMITTED = /\b\d+\s+middle characters omitted/i;

const WRAPPED_HISTORY_FOOTER =
    /(?:\r?\n){1,2}---\r?\n_History index:[\s\S]*?(?=\r?\n<\/summary>\s*$)/;
const TRAILING_HISTORY_FOOTER = /(?:(?:\r?\n){1,2}|^)---\r?\n_History index:[\s\S]*$/;

const CITATION_BRACKET =
    /\[\s*(?:(?:src|ref)\s*:[^\]\n]*|e#\d+(?:\s*\([^)\n]*\))?(?:\s*[,;]\s*(?:e#\d+(?:\s*\([^)\n]*\))?|[^\]\n]*))?)\](?![(\[])/gi;
const ENTRY_ID_TOKEN = /(?:^|[^a-zA-Z0-9_])e#(\d+)\b/gi;
const HEADING_LINE = /^#{2,3}\s+(.+?)\s*$/;
const MORE_LINES_MARKER = /\b\d+\s+more lines\b/i;

function extractModelText(entry: EntryRecord): string {
    if (entry.model === undefined) {
        return "";
    }

    const parts: string[] = [];

    for (const message of entry.model) {
        if (typeof message.content === "string") {
            if (message.content.length > 0) {
                parts.push(message.content);
            }

            continue;
        }

        for (const block of message.content) {
            if (block.type === "text" && block.text.length > 0) {
                parts.push(block.text);
            }
        }
    }

    return parts.join("\n");
}

/**
 * Whether an entry (and optional model message) is an eligible original source for compaction citations and
 * transcript recall. Excludes system prompts, resets (including `/reset <handoff>`), compaction summaries,
 * local-only `!!` shell entries, non-model entries, excluded assistant stop reasons, and recall tool results.
 */
export function isCitableEntry(entry: EntryRecord | undefined, message?: Message): boolean {
    if (entry === undefined || EXCLUDED_CITABLE_KINDS.has(entry.kind)) {
        return false;
    }

    if (
        entry.kind === SHELL_ENTRY &&
        entry.data !== null &&
        typeof entry.data === "object" &&
        !Array.isArray(entry.data) &&
        (entry.data as { context?: unknown }).context === false
    ) {
        return false;
    }

    if (message !== undefined) {
        if ((message.role as string) === "system") {
            return false;
        }

        if (message.role === "assistant" && EXCLUDED_STOP_REASONS.has(message.stopReason)) {
            return false;
        }

        if (message.role === "toolResult" && RECALL_TOOL_NAMES.has(message.toolName)) {
            return false;
        }
    }

    return true;
}

/** Detect known pre-storage truncation markers on a transcript entry so citations can flag clipped evidence honestly. */
export function detectClippedSource(
    entry: EntryRecord,
    text?: string,
): { clipped: boolean; reason?: string } {
    if (
        entry.kind === SHELL_ENTRY &&
        entry.data !== null &&
        typeof entry.data === "object" &&
        !Array.isArray(entry.data) &&
        (entry.data as { clipped?: unknown }).clipped === true
    ) {
        return { clipped: true, reason: "shell output tail-clipped at 30 KB" };
    }

    const sourceText = text ?? extractModelText(entry);

    if (sourceText.length === 0) {
        return { clipped: false };
    }

    if (entry.kind === "pi.tool-result") {
        if (
            sourceText.includes("Full output:") ||
            sourceText.includes("Showing lines ") ||
            sourceText.includes("more lines") ||
            MORE_LINES_MARKER.test(sourceText) ||
            sourceText.includes("characters omitted")
        ) {
            return { clipped: true, reason: "tool output truncated before storage" };
        }
    }

    if (sourceText.includes("(the rest of the file is left out)")) {
        return { clipped: true, reason: "file mention clipped before storage" };
    }

    if (
        sourceText.includes("middle characters omitted: open the subagent transcript") ||
        RUNTIME_MIDDLE_OMITTED.test(sourceText)
    ) {
        return { clipped: true, reason: "forwarded report clipped before storage" };
    }

    if (RUNTIME_OMITTED_MARKER.test(sourceText)) {
        return { clipped: true, reason: "partially clipped" };
    }

    return { clipped: false };
}

/** Transform only segments of `line` outside inline backtick code spans. */
function mapOutsideInlineCode(line: string, transform: (segment: string) => string): string {
    if (!line.includes("`")) {
        return transform(line);
    }

    INLINE_CODE_SPAN.lastIndex = 0;
    let out = "";
    let cursor = 0;

    for (const match of line.matchAll(INLINE_CODE_SPAN)) {
        const start = match.index ?? 0;

        if (start > cursor) {
            out += transform(line.slice(cursor, start));
        }

        out += match[0];
        cursor = start + match[0].length;
    }

    if (cursor < line.length) {
        out += transform(line.slice(cursor));
    }

    return out;
}

/** Advance fenced code block state across lines (matches ``` and ~~~ fences). */
function updateCodeFence(
    line: string,
    openFence: { char: string; len: number } | null,
): { char: string; len: number } | null {
    const match = CODE_FENCE_LINE.exec(line);

    if (match === null) {
        return openFence;
    }

    const fence = match[1]!;

    if (openFence === null) {
        return { char: fence[0]!, len: fence.length };
    }

    if (
        fence[0] === openFence.char &&
        fence.length >= openFence.len &&
        line.slice(match[0].length).trim() === ""
    ) {
        return null;
    }

    return openFence;
}

/** Strip any trailing deterministic history-index footer so repeated compactions never duplicate or accumulate footers. */
export function stripHistoryFooter(summary: string): string {
    if (!summary.includes("_History index:")) {
        return summary;
    }

    if (WRAPPED_HISTORY_FOOTER.test(summary)) {
        return summary.replace(WRAPPED_HISTORY_FOOTER, "");
    }

    return summary.replace(TRAILING_HISTORY_FOOTER, "");
}

/** Extract deduplicated positive safe integer entry IDs from inline citation brackets outside code blocks/spans. */
export function extractInlineSourceRefs(summary: string): number[] {
    const cleaned = stripHistoryFooter(summary);
    const seen = new Set<number>();
    const ids: number[] = [];
    let openFence: { char: string; len: number } | null = null;

    for (const line of cleaned.split("\n")) {
        const nextFence = updateCodeFence(line, openFence);

        if (nextFence !== openFence || openFence !== null) {
            openFence = nextFence;
            continue;
        }

        mapOutsideInlineCode(line, (segment) => {
            CITATION_BRACKET.lastIndex = 0;

            for (const bracket of segment.matchAll(CITATION_BRACKET)) {
                ENTRY_ID_TOKEN.lastIndex = 0;

                for (const token of bracket[0].matchAll(ENTRY_ID_TOKEN)) {
                    const id = Number(token[1]);

                    if (Number.isSafeInteger(id) && id > 0 && !seen.has(id)) {
                        seen.add(id);
                        ids.push(id);
                    }
                }
            }

            return segment;
        });
    }

    return ids;
}

/**
 * Validate and normalize inline citations in a compaction summary against the server-verified `allowed` set.
 * Strips invalid/unknown/over-cap IDs cleanly, marks clipped sources honestly, leaves unreferenced lines untouched,
 * and emits structured per-point provenance anchors.
 */
export function validateAndNormalizeSummary(
    summary: string,
    allowed: ReadonlyMap<number, VerifiedSourceInfo>,
    options?: { maxPerPoint?: number; maxTotal?: number },
): {
    summary: string;
    points: CompactionPointAnchor[];
    validRefCount: number;
    droppedRefCount: number;
    clippedRefCount: number;
} {
    const maxPerPoint = Math.max(0, options?.maxPerPoint ?? MAX_REFS_PER_POINT);
    const maxTotal = Math.max(0, options?.maxTotal ?? MAX_TOTAL_REFS_PER_SUMMARY);
    const stripped = stripHistoryFooter(summary);
    const lines = stripped.split("\n");
    const outLines: string[] = [];
    const points: CompactionPointAnchor[] = [];
    const sectionCounts = new Map<string, number>();

    let currentSection = "Summary";
    let validRefCount = 0;
    let droppedRefCount = 0;
    let clippedRefCount = 0;
    let openFence: { char: string; len: number } | null = null;

    for (const line of lines) {
        const nextFence = updateCodeFence(line, openFence);

        if (nextFence !== openFence || openFence !== null) {
            openFence = nextFence;
            outLines.push(line);
            continue;
        }

        const heading = HEADING_LINE.exec(line);

        if (heading !== null) {
            const headingName = mapOutsideInlineCode(heading[1]!, (seg) =>
                seg.replace(CITATION_BRACKET, ""),
            ).trim();

            if (headingName.length > 0) {
                currentSection = headingName;
            }
        }

        const lineSeen = new Set<number>();
        const lineSources: number[] = [];
        const lineClipped: number[] = [];
        let matchedAny = false;
        let removedAny = false;

        let normalizedLine = mapOutsideInlineCode(line, (segment) => {
            CITATION_BRACKET.lastIndex = 0;

            if (!CITATION_BRACKET.test(segment)) {
                return segment;
            }

            matchedAny = true;
            CITATION_BRACKET.lastIndex = 0;

            return segment.replace(CITATION_BRACKET, (bracket) => {
                const keptIds: number[] = [];
                let tokenCount = 0;

                ENTRY_ID_TOKEN.lastIndex = 0;

                for (const token of bracket.matchAll(ENTRY_ID_TOKEN)) {
                    tokenCount++;

                    const id = Number(token[1]);
                    const info = Number.isSafeInteger(id) && id > 0 ? allowed.get(id) : undefined;

                    if (info === undefined) {
                        droppedRefCount++;
                        continue;
                    }

                    if (lineSeen.has(id)) {
                        continue;
                    }

                    if (lineSources.length >= maxPerPoint || validRefCount >= maxTotal) {
                        droppedRefCount++;
                        continue;
                    }

                    lineSeen.add(id);
                    lineSources.push(id);
                    keptIds.push(id);
                    validRefCount++;

                    if (info.clipped) {
                        lineClipped.push(id);
                        clippedRefCount++;
                    }
                }

                if (tokenCount === 0) {
                    const inner = bracket
                        .slice(1, -1)
                        .replace(/^\s*(?:src|ref)\s*:/i, "")
                        .trim();

                    if (inner.length > 0) {
                        droppedRefCount++;
                    }
                }

                if (keptIds.length === 0) {
                    removedAny = true;

                    return "";
                }

                const formatted = keptIds
                    .map((id) =>
                        allowed.get(id)!.clipped ? `e#${String(id)} (clipped)` : `e#${String(id)}`,
                    )
                    .join(", ");

                return `[src: ${formatted}]`;
            });
        });

        if (!matchedAny) {
            outLines.push(line);
            continue;
        }

        if (removedAny) {
            const indentMatch = /^([ \t]*)(.*)$/.exec(normalizedLine);
            const indent = indentMatch?.[1] ?? "";
            const body = (indentMatch?.[2] ?? normalizedLine)
                .replace(/[ \t]{2,}/g, " ")
                .replace(/ ([.,;:!?)\]])/g, "$1")
                .trimEnd();

            normalizedLine = body.length === 0 ? "" : `${indent}${body}`;
        }

        if (lineSources.length > 0) {
            const index = sectionCounts.get(currentSection) ?? 0;

            sectionCounts.set(currentSection, index + 1);
            points.push({
                section: currentSection,
                index,
                sources: lineSources,
                ...(lineClipped.length > 0 ? { clipped: lineClipped } : {}),
            });
        }

        outLines.push(normalizedLine);
    }

    return {
        summary: outLines.join("\n"),
        points,
        validRefCount,
        droppedRefCount,
        clippedRefCount,
    };
}

/** Build a compact, O(1)-bounded deterministic Markdown footer describing compaction epochs and citation semantics. */
export function formatHistoryFooter(info: {
    epochs: readonly CompactionEpochMarker[];
    currentSpanMin?: number;
    currentSpanMax?: number;
    citedCount: number;
    clippedCount: number;
}): string {
    const totalCompactions = info.epochs.length + 1;
    const sorted = [...info.epochs].sort((a, b) => a.compactionId - b.compactionId);
    const segments: string[] = [
        `${String(totalCompactions)} ${totalCompactions === 1 ? "compaction" : "compactions"}`,
    ];

    if (sorted.length > 0) {
        const earlier = Math.max(0, sorted.length - MAX_FOOTER_EPOCHS);
        const recent = sorted.slice(-MAX_FOOTER_EPOCHS);
        const epochLabels = recent.map(
            (epoch) => `c#${String(epoch.compactionId)} (kept e#${String(epoch.firstKept)})`,
        );

        if (earlier > 0) {
            epochLabels.unshift(`(+${String(earlier)} earlier)`);
        }

        segments.push(`prior epochs: ${epochLabels.join(", ")}`);
    }

    if (info.currentSpanMin !== undefined && info.currentSpanMax !== undefined) {
        const span =
            info.currentSpanMin === info.currentSpanMax
                ? `e#${String(info.currentSpanMin)}`
                : `e#${String(info.currentSpanMin)}–e#${String(info.currentSpanMax)}`;

        segments.push(`current span ${span}`);
    }

    const citeLabel = `${String(info.citedCount)} verified ${info.citedCount === 1 ? "citation" : "citations"}`;
    const clipLabel = info.clippedCount > 0 ? ` (${String(info.clippedCount)} clipped)` : "";

    segments.push(`${citeLabel}${clipLabel}`);

    return `${HISTORY_FOOTER_PREFIX} ${segments.join(" | ")}. Citations [src: e#id] are historical evidence only: use transcript_read to reopen exact wording/code, transcript_search for omitted details, and verify live workspace/git/CI directly._`;
}

/**
 * Upsert one compaction epoch anchor into bounded history, dropping pre-reset epochs (`tail <= minEntryId` when
 * `minEntryId > 0`), replacing any existing epoch for the same `taskId` (idempotent on retries/restarts), and keeping
 * at most `MAX_ANCHOR_EPOCHS` newest entries.
 */
export function upsertCompactionAnchor(
    epochs: readonly CompactionEpochAnchor[],
    next: CompactionEpochAnchor,
    minEntryId: number,
): CompactionEpochAnchor[] {
    const afterReset = (tail: number) => (minEntryId > 0 ? tail > minEntryId : tail >= 0);
    const kept = epochs.filter((epoch) => afterReset(epoch.tail) && epoch.taskId !== next.taskId);

    if (afterReset(next.tail)) {
        kept.push(next);
    }

    return kept.length > MAX_ANCHOR_EPOCHS ? kept.slice(-MAX_ANCHOR_EPOCHS) : kept;
}
