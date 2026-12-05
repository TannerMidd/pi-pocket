/**
 * Activity-group data construction and structural comparison helpers for `transcript-rows.ts`:
 * filters empty non-partial thoughts, builds `activity` rows using `summarize` and `STOPPED` from `web/turns.js`,
 * tracks live current step and failed counts, and compares activity rows for O(1) sparse override updates.
 */
import type { ClientBlock, ClientEntry, ClientToolSlot } from "../server/projection.ts";
import {
    type ActivityStepRow,
    type CallState,
    callSummary,
    type Row,
    WEB_ONLY_TOOLS,
} from "./row-helpers.ts";
import type { Approval } from "./state.ts";
import { STOPPED, summarize, type TurnStep } from "./turns.ts";

export type ToolResultEntry = Extract<ClientEntry, { kind: "toolResult" }>;
export type ActivityRow = Extract<Row, { kind: "activity" }>;

/** Strip empty non-partial thinking blocks from a committed assistant entry so empty thoughts never show. */
export function prepareCommittedAssistant(
    entry: Extract<ClientEntry, { kind: "assistant" }>,
): Extract<ClientEntry, { kind: "assistant" }> {
    const needsErrorStop = entry.error !== undefined && entry.stopReason !== "error";
    let dropEmpty = false;

    for (let i = 0; i < entry.blocks.length; i++) {
        const block = entry.blocks[i]!;

        if (block.type === "thinking" && block.partial !== true && block.text.trim() === "") {
            dropEmpty = true;
            break;
        }
    }

    if (!needsErrorStop && !dropEmpty) {
        return entry;
    }

    return {
        ...entry,
        ...(needsErrorStop ? { stopReason: "error" } : {}),
        ...(dropEmpty
            ? {
                  blocks: entry.blocks.filter(
                      (block) =>
                          !(
                              block.type === "thinking" &&
                              block.partial !== true &&
                              block.text.trim() === ""
                          ),
                  ),
              }
            : {}),
    };
}

/** Drop finished empty thoughts from a live streaming message while keeping an actively streaming trailing thought. */
export function prepareLiveBlocks(blocks: readonly ClientBlock[], busy: boolean): ClientBlock[] {
    return blocks.filter((block, index) => {
        if (block.type !== "thinking") {
            return true;
        }

        const activelyStreaming = busy && index === blocks.length - 1;

        return activelyStreaming || block.partial === true || block.text.trim() !== "";
    });
}

function openCallState(
    callId: string,
    slots: ReadonlyMap<string, ClientToolSlot>,
    waiting: ReadonlyMap<string, Approval>,
    busy: boolean,
    streaming: boolean,
    canRun: boolean,
): CallState {
    const approval = waiting.get(callId);

    if (approval !== undefined) {
        return approval.form === undefined ? "approval" : "question";
    }

    const slot = slots.get(callId);

    if (slot !== undefined) {
        return slot.status === "pending" ? "pending" : slot.status === "done" ? "done" : "running";
    }

    if (streaming) {
        return "running";
    }

    return busy && canRun ? "pending" : "stopped";
}

function isActiveStep(step: ActivityStepRow): boolean {
    if (step.kind === "thinking") {
        return step.live;
    }

    return (
        step.state === "running" ||
        step.state === "approval" ||
        step.state === "question" ||
        step.state === "pending"
    );
}

function buildCallStep(
    stepKey: string,
    groupKey: string,
    step: TurnStep,
    context: {
        results: ReadonlyMap<string, ToolResultEntry>;
        slots: ReadonlyMap<string, ClientToolSlot>;
        waiting: ReadonlyMap<string, Approval>;
        busy: boolean;
        link: string;
    },
): Extract<ActivityStepRow, { kind: "call" }> {
    const block = step.block as Extract<ClientBlock, { type: "toolCall" }>;
    const result = context.results.get(block.id);
    const slot = context.slots.get(block.id);
    const state: CallState =
        result === undefined
            ? openCallState(
                  block.id,
                  context.slots,
                  context.waiting,
                  context.busy,
                  step.streaming,
                  step.canRun,
              )
            : result.isError
              ? STOPPED.test(result.text ?? "")
                  ? "stopped"
                  : "failed"
              : "done";
    const images = (result?.images ?? 0) > 0;
    const entryAt = step.entry?.at;
    const durationMs =
        result?.at !== undefined && entryAt !== undefined && result.at >= entryAt
            ? result.at - entryAt
            : undefined;
    const resultText = result !== undefined ? result.text : slot?.output;

    return {
        kind: "call",
        key: stepKey,
        groupKey,
        callId: block.id,
        ...(step.entry?.id === undefined ? {} : { entryId: step.entry.id }),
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
        ...(entryAt === undefined ? {} : { at: entryAt }),
        ...(WEB_ONLY_TOOLS.has(block.name) || images ? { link: context.link } : {}),
    };
}

/** Build one `activity` row from `web/turns.js` steps using `summarize` for wording. */
export function buildActivityRow(options: {
    key: string;
    anchors: readonly number[];
    rawSteps: readonly TurnStep[];
    results: ReadonlyMap<string, ToolResultEntry>;
    slots: ReadonlyMap<string, ClientToolSlot>;
    waiting: ReadonlyMap<string, Approval>;
    busy: boolean;
    isTrailing: boolean;
    link: string;
}): ActivityRow {
    const steps: ActivityStepRow[] = [];
    const seenCalls = new Set<string>();
    const entryIdSet = new Set<number>(options.anchors);
    let lastCallTag = "start";
    let thoughtIdx = 0;
    let failedCount = 0;
    let minStart: number | undefined;
    let maxEnd: number | undefined;

    const noteTime = (at: number | undefined) => {
        if (at === undefined) {
            return;
        }

        if (minStart === undefined || at < minStart) {
            minStart = at;
        }

        if (maxEnd === undefined || at > maxEnd) {
            maxEnd = at;
        }
    };

    for (let index = 0; index < options.rawSteps.length; index++) {
        const raw = options.rawSteps[index]!;

        if (raw.entry?.id !== undefined) {
            entryIdSet.add(raw.entry.id);
        }

        noteTime(raw.entry?.at);

        if (raw.block.type === "thinking") {
            const stepKey = `${options.key}:t:${lastCallTag}:${thoughtIdx++}`;
            const isLiveThought = raw.streaming && options.busy;

            steps.push({
                kind: "thinking",
                key: stepKey,
                groupKey: options.key,
                ...(raw.entry?.id === undefined ? {} : { entryId: raw.entry.id }),
                text: raw.block.text,
                live: isLiveThought,
                ...(raw.block.redacted === true ? { redacted: true } : {}),
                ...(raw.block.partial === true ? { partial: true } : {}),
            });
            continue;
        }

        let callTag = `c:${raw.block.id || `#${index}`}`;

        if (seenCalls.has(callTag)) {
            callTag = `${callTag}#${index}`;
        }

        seenCalls.add(callTag);
        lastCallTag = callTag;
        thoughtIdx = 0;

        const callRow = buildCallStep(`${options.key}:${callTag}`, options.key, raw, options);

        noteTime(options.results.get(raw.block.id)?.at);

        if (callRow.state === "failed") {
            failedCount++;
        }

        steps.push(callRow);
    }

    let currentStep: ActivityStepRow | undefined;

    for (let i = steps.length - 1; i >= 0; i--) {
        if (isActiveStep(steps[i]!)) {
            currentStep = steps[i]!;
            break;
        }
    }

    const live = currentStep !== undefined || (options.busy && options.isTrailing);
    const lastRaw = options.rawSteps.at(-1);
    const thinking = live && lastRaw?.streaming === true && lastRaw.block.type === "thinking";
    const summary = summarize(options.rawSteps, thinking);
    const durationMs =
        minStart !== undefined && maxEnd !== undefined && maxEnd > minStart
            ? maxEnd - minStart
            : undefined;
    const loneThought = steps.length === 1 && steps[0]!.kind === "thinking";
    const entryIds = [...entryIdSet];

    return {
        kind: "activity",
        key: options.key,
        ...(entryIds[0] === undefined ? {} : { entryId: entryIds[0] }),
        entryIds,
        summary,
        steps,
        failedCount,
        ...(durationMs === undefined ? {} : { durationMs }),
        live,
        loneThought,
        ...(currentStep === undefined ? {} : { currentStep }),
    };
}

function sameStep(a: ActivityStepRow, b: ActivityStepRow): boolean {
    if (a === b) {
        return true;
    }

    if (a.kind !== b.kind || a.key !== b.key) {
        return false;
    }

    if (a.kind === "thinking") {
        const o = b as Extract<ActivityStepRow, { kind: "thinking" }>;

        return (
            a.text === o.text &&
            a.live === o.live &&
            a.redacted === o.redacted &&
            a.partial === o.partial
        );
    }

    const o = b as Extract<ActivityStepRow, { kind: "call" }>;

    return (
        a.name === o.name &&
        a.summary === o.summary &&
        a.state === o.state &&
        a.result === o.result &&
        a.resultClipped === o.resultClipped &&
        a.partial === o.partial &&
        a.durationMs === o.durationMs &&
        a.link === o.link &&
        a.args === o.args
    );
}

/** Structural comparison between two `activity` rows (including child steps) for sparse override diffing. */
export function sameActivityRow(a: ActivityRow, b: ActivityRow): boolean {
    if (a === b) {
        return true;
    }

    if (
        a.summary !== b.summary ||
        a.failedCount !== b.failedCount ||
        a.durationMs !== b.durationMs ||
        a.live !== b.live ||
        a.loneThought !== b.loneThought ||
        a.steps.length !== b.steps.length
    ) {
        return false;
    }

    if ((a.currentStep === undefined) !== (b.currentStep === undefined)) {
        return false;
    }

    if (
        a.currentStep !== undefined &&
        b.currentStep !== undefined &&
        !sameStep(a.currentStep, b.currentStep)
    ) {
        return false;
    }

    for (let i = 0; i < a.steps.length; i++) {
        if (!sameStep(a.steps[i]!, b.steps[i]!)) {
            return false;
        }
    }

    return true;
}
