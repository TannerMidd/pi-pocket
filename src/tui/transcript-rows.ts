/**
 * Pure projection of a `SessionView` into transcript rows (`Row[]`), reusing `web/turns.js` (`itemsOf`, `summarize`,
 * `STOPPED`) so thinking and tool calls between pieces of Pi's prose fold into activity groups with identical wording
 * to the web app while keeping O(1) committed-prefix caching and sparse live overrides.
 */
import type { ClientEntry, ClientToolSlot } from "../server/projection.ts";
import {
    type ActivityRow,
    buildActivityRow,
    foldThoughtOnlyItems,
    markTurnProseTimestamps,
    prepareCommittedAssistant,
    prepareLiveBlocks,
    sameActivityRow,
    type ToolResultEntry,
} from "./activity-model.ts";
import {
    type ActivityStepRow,
    blocksText,
    type CallState,
    callSummary,
    type Row,
    rowCopyText,
    sessionLink,
    WEB_ONLY_TOOLS,
} from "./row-helpers.ts";
import { type Approval, loadedFrom, type SessionView } from "./state.ts";
import {
    isTranscriptEntry,
    itemsOf,
    type TurnItem,
    type TurnItemsState,
    type TurnStep,
} from "./turns.ts";

export {
    type ActivityStepRow,
    blocksText,
    type CallState,
    callSummary,
    type Row,
    rowCopyText,
    sessionLink,
    WEB_ONLY_TOOLS,
};

const EMPTY_SLOTS = new Map<string, ClientToolSlot>();
const EMPTY_WAITING = new Map<string, Approval>();

function projectEntryRow(entry: ClientEntry, link: string): Row | undefined {
    const key = String(entry.id);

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

            return {
                kind: "user",
                key,
                entryId: entry.id,
                text: entry.text,
                ...(entry.from === undefined ? {} : { from: entry.from }),
                ...(extra === "" ? {} : { extra }),
                ...(entry.at === undefined ? {} : { at: entry.at }),
            };
        }

        case "compaction": {
            const hasSummary = entry.summary.trim() !== "";

            return {
                kind: "note",
                key,
                entryId: entry.id,
                text: hasSummary
                    ? "The context was compacted (Enter/v for summary)."
                    : "The context was compacted.",
                ...(hasSummary ? { output: entry.summary } : {}),
            };
        }

        case "reset": {
            const hasNote = entry.text !== undefined && entry.text.trim() !== "";

            return {
                kind: "note",
                key,
                entryId: entry.id,
                text: hasNote
                    ? "A new context started (Enter/v for note)."
                    : "A new context started.",
                ...(hasNote ? { output: entry.text! } : {}),
            };
        }

        case "shell":
            return {
                kind: "note",
                key,
                entryId: entry.id,
                text: `$ ${entry.command}${entry.code === undefined ? ` (${entry.status})` : entry.code === 0 ? "" : ` (exit ${entry.code})`}`,
                ...(entry.output === "" ? {} : { output: entry.output }),
                ...(entry.truncated === undefined ? {} : { truncated: entry.truncated }),
            };

        case "command":
            return {
                kind: "note",
                key,
                entryId: entry.id,
                text: `/${entry.command}`,
                ...(entry.output === "" ? {} : { output: entry.output }),
                ...(entry.truncated === undefined ? {} : { truncated: entry.truncated }),
            };

        case "note":
            return {
                kind: "note",
                key,
                entryId: entry.id,
                text: `${entry.name}: ${entry.text}`,
            };

        case "turnNote":
            return { kind: "note", key, entryId: entry.id, text: entry.text };

        case "fromPi":
            return { kind: "note", key, entryId: entry.id, text: `From Pi: ${entry.title}` };

        default:
            return undefined;
    }
}

interface MutableGroupRef {
    rowIndex: number;
    key: string;
    anchors: readonly number[];
    rawSteps: readonly TurnStep[];
    isTrailingOpen: boolean;
}

function appendTurnItem(
    out: Row[],
    item: TurnItem,
    options: {
        results: ReadonlyMap<string, ToolResultEntry>;
        slots: ReadonlyMap<string, ClientToolSlot>;
        waiting: ReadonlyMap<string, Approval>;
        busy: boolean;
        link: string;
        isLastItem: boolean;
        streamingReply: boolean;
        mutableGroups?: MutableGroupRef[];
        openGroupKey?: string | null;
    },
): void {
    if (item.type === "mark") {
        return;
    }

    if (item.type === "row") {
        const row = projectEntryRow(item.entry, options.link);

        if (row !== undefined) {
            out.push(row);
        }

        return;
    }

    if (item.type === "reply") {
        const text = item.blocks.map((each) => each.block.text).join("");
        const entryId = item.entry.id;
        const entryAt = item.entry.at;

        if (text.trim() !== "") {
            out.push({
                kind: "assistant",
                key: item.key,
                ...(entryId === undefined ? {} : { entryId }),
                text,
                live: options.streamingReply || item.blocks.some((each) => each.growing),
                ...(entryAt === undefined ? {} : { at: entryAt }),
            });
        }

        if (item.end && entryId !== undefined) {
            if (item.entry.stopReason === "error" || item.entry.error !== undefined) {
                out.push({
                    kind: "error",
                    key: `${entryId}:e`,
                    entryId,
                    text: item.entry.error ?? "The model request failed.",
                    ...(entryAt === undefined ? {} : { at: entryAt }),
                });
            } else if (item.entry.stopReason === "aborted") {
                out.push({
                    kind: "note",
                    key: `${entryId}:a`,
                    entryId,
                    text: "Stopped.",
                });
            }
        }

        return;
    }

    const rawSteps = item.type === "inline" ? [item.step] : item.steps;
    const isTrailingOpen =
        item.type === "activity" &&
        options.openGroupKey !== null &&
        item.key === options.openGroupKey;
    const hasOpenCalls = rawSteps.some(
        (step) => step.block.type === "toolCall" && !options.results.has(step.block.id),
    );
    const rowIndex = out.length;
    const row = buildActivityRow({
        key: item.key,
        anchors: item.anchors,
        rawSteps,
        results: options.results,
        slots: options.slots,
        waiting: options.waiting,
        busy: options.busy,
        isTrailing: options.isLastItem,
        link: options.link,
    });

    out.push(row);

    if (options.mutableGroups !== undefined && (hasOpenCalls || isTrailingOpen)) {
        options.mutableGroups.push({
            rowIndex,
            key: item.key,
            anchors: item.anchors,
            rawSteps,
            isTrailingOpen,
        });
    }
}

interface CommittedProjection {
    order: number[];
    base: string;
    link: string;
    rows: Row[];
    results: Map<string, ToolResultEntry>;
    itemsState: TurnItemsState;
    mutableGroups: MutableGroupRef[];
    trailingAssistantIndex: number | undefined;
    overrides: Map<number, Row>;
    overrideVersion: number;
}

const committedCache = new WeakMap<Map<number, ClientEntry>, CommittedProjection>();

function getCommittedProjection(view: SessionView, base: string): CommittedProjection {
    const cached = committedCache.get(view.entries);

    if (cached !== undefined && cached.order === view.order && cached.base === base) {
        return cached;
    }

    const results = new Map<string, ToolResultEntry>();

    for (const entry of view.entries.values()) {
        if (entry.kind === "toolResult") {
            results.set(entry.callId, entry);
        }
    }

    const link = sessionLink(base, view.id);
    const rows: Row[] = [];
    const mutableGroups: MutableGroupRef[] = [];
    const startIndex = loadedFrom(view);

    if (startIndex > 0) {
        rows.push({
            kind: "note",
            key: "earlier:banner",
            text: `${startIndex} earlier entr${startIndex === 1 ? "y" : "ies"} not loaded (scroll up / PgUp to load)`,
        });
    }

    const timelineEntries: ClientEntry[] = [];

    for (let idx = startIndex; idx < view.order.length; idx++) {
        const entry = view.entries.get(view.order[idx]!);

        if (entry === undefined || !isTranscriptEntry(entry)) {
            continue;
        }

        timelineEntries.push(entry.kind === "assistant" ? prepareCommittedAssistant(entry) : entry);
    }

    const rawItems = itemsOf(timelineEntries, null);
    const items = foldThoughtOnlyItems(rawItems);

    for (let i = 0; i < items.length; i++) {
        appendTurnItem(rows, items[i]!, {
            results,
            slots: EMPTY_SLOTS,
            waiting: EMPTY_WAITING,
            busy: false,
            link,
            isLastItem: i === items.length - 1,
            streamingReply: false,
            mutableGroups,
            openGroupKey: rawItems.state.open,
        });
    }

    const trailingAssistantIndex = markTurnProseTimestamps(rows);

    const projection: CommittedProjection = {
        order: view.order,
        base,
        link,
        rows,
        results,
        itemsState: rawItems.state,
        mutableGroups,
        trailingAssistantIndex,
        overrides: new Map(),
        overrideVersion: 0,
    };

    committedCache.set(view.entries, projection);

    return projection;
}

/**
 * Project `view` into its stable committed prefix (`committed`), sparse live-group overrides (`committedOverrides`),
 * and live streaming tail (`live`).
 * Keeps `committed` array identity stable even while an open group's live step or tool output changes,
 * so lookup maps and the height index never rebuild on live deltas.
 */
export function transcriptParts(
    view: SessionView,
    base: string,
): {
    committed: readonly Row[];
    committedOverrides: ReadonlyMap<number, Row>;
    overrideVersion: number;
    live: readonly Row[];
} {
    const slots = new Map((view.live.tools ?? []).map((slot) => [slot.callId, slot]));
    const waiting = new Map(
        view.approvals.flatMap((each) =>
            each.callId === undefined ? [] : [[each.callId, each] as const],
        ),
    );
    const cached = getCommittedProjection(view, base);
    const liveMessage = view.live.generation?.message;
    const liveBlocks =
        liveMessage === undefined ? [] : prepareLiveBlocks(liveMessage.blocks, view.live.busy);
    const liveItems =
        liveBlocks.length > 0
            ? foldThoughtOnlyItems(
                  itemsOf(
                      [],
                      { kind: "assistant", blocks: liveBlocks },
                      { from: cached.itemsState },
                  ),
              )
            : [];

    let trailingContinuation: readonly TurnStep[] | undefined;
    let remainingLiveItems: readonly TurnItem[] = liveItems;

    if (
        cached.itemsState.open !== null &&
        liveItems[0]?.type === "activity" &&
        liveItems[0].key === cached.itemsState.open
    ) {
        trailingContinuation = liveItems[0].steps;
        remainingLiveItems = liveItems.slice(1);
    }

    const live: Row[] = [];

    for (let i = 0; i < remainingLiveItems.length; i++) {
        appendTurnItem(live, remainingLiveItems[i]!, {
            results: cached.results,
            slots,
            waiting,
            busy: view.live.busy,
            link: cached.link,
            isLastItem: i === remainingLiveItems.length - 1,
            streamingReply: true,
        });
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

    const hasLiveAfterCommitted = live.length > 0;
    const hasPartialMessage = liveBlocks.length > 0;
    let overridesChanged = false;

    // Only inspect the 0–1 committed activity groups that are open or trailing (O(1) regardless of history size).
    if (cached.mutableGroups.length > 0) {
        for (const ref of cached.mutableGroups) {
            const baseSteps = hasPartialMessage
                ? ref.rawSteps.map((step) => (step.canRun ? { ...step, canRun: false } : step))
                : ref.rawSteps;
            const rawSteps =
                ref.isTrailingOpen && trailingContinuation !== undefined
                    ? [...baseSteps, ...trailingContinuation]
                    : baseSteps;
            const nextRow = buildActivityRow({
                key: ref.key,
                anchors: ref.anchors,
                rawSteps,
                results: cached.results,
                slots,
                waiting,
                busy: view.live.busy,
                isTrailing: ref.isTrailingOpen && !hasLiveAfterCommitted,
                link: cached.link,
            });
            const baseRow = cached.rows[ref.rowIndex] as ActivityRow;
            const prevRow = (cached.overrides.get(ref.rowIndex) ?? baseRow) as ActivityRow;

            if (!sameActivityRow(prevRow, nextRow)) {
                if (sameActivityRow(baseRow, nextRow)) {
                    cached.overrides.delete(ref.rowIndex);
                } else {
                    cached.overrides.set(ref.rowIndex, nextRow);
                }

                overridesChanged = true;
            }
        }
    }

    // Suppress the timestamp on the final turn's last prose block while that turn is still active.
    if (cached.trailingAssistantIndex !== undefined) {
        const idx = cached.trailingAssistantIndex;
        const baseRow = cached.rows[idx] as Extract<Row, { kind: "assistant" }>;
        const turnInProgress =
            view.live.busy || hasLiveAfterCommitted || trailingContinuation !== undefined;
        const desiredShowTime = turnInProgress ? false : undefined;
        const prevRow = (cached.overrides.get(idx) ?? baseRow) as Extract<
            Row,
            { kind: "assistant" }
        >;

        if (prevRow.showTime !== desiredShowTime) {
            if (desiredShowTime === baseRow.showTime) {
                cached.overrides.delete(idx);
            } else {
                cached.overrides.set(idx, { ...baseRow, showTime: false });
            }

            overridesChanged = true;
        }
    }

    if (overridesChanged) {
        cached.overrideVersion++;
    }

    return {
        committed: cached.rows,
        committedOverrides: cached.overrides,
        overrideVersion: cached.overrideVersion,
        live,
    };
}

/** The transcript of `view` as rows, oldest first, with the message Pi is writing now last. `base`: the web app's address. */
export function transcript(view: SessionView, base: string): Row[] {
    const { committed, committedOverrides, live } = transcriptParts(view, base);
    const out = [...committed];

    for (const [idx, row] of committedOverrides) {
        out[idx] = row;
    }

    for (let i = 0; i < live.length; i++) {
        out.push(live[i]!);
    }

    return out;
}
