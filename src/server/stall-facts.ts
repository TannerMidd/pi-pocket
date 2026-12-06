/**
 * Pure helpers of the stall watches (`extensions/subagents.ts`, `extensions/agent-teams.ts`, `linked-sessions.ts`): what
 * changes while a conversation at work makes progress, what it waits on, and times in words. No model calls, no I/O.
 */
import type { LiveState } from "@earendil-works/pi-durable";
import type { ClassifyRequest } from "./classify.ts";

/** How often the stall watches look at what is at work; tests make it quick. Here, as extension modules reload. */
export const STALL_LOOK = { ms: 60_000 };

/** Active loop detection tuning: check busy workers every 5 minutes once they have >= 4 recent calls. */
export const LOOP_CHECK = { ms: 5 * 60_000, minCalls: 4, confidence: 0.85, streak: 2 };

export type StallVerdict = "progressing" | "looping" | "stuck";

export interface StallVerdictResult {
    verdict: StallVerdict;
    confidence: number;
}

export interface LoopWatchState {
    /** Timestamp of the last active-loop check for this worker. */
    checkedAt: number;
    /** Consecutive high-confidence `looping` verdicts. */
    streak: number;
    /** Reset key (`askedAt` or `sentAt`): a new message from the parent resets the watch. */
    epoch: number;
    /** True once the parent/lead has been warned about looping during this epoch. */
    warned?: true;
}

/** Shared `host.classify` question schema for soft-stall verdicts (when the idle stall rule fired). */
export const STALL_VERDICT_QUESTIONS: ClassifyRequest["questions"] = {
    verdict: {
        type: "choice",
        instructions:
            "A helper session of a team has made no progress for the quiet time in state, so the stall rule fired once. Judge from its recent activity in state whether it is still progressing, looping, or stuck.",
        criteria: {
            progressing:
                "Its work looks healthy: a long call that can still run or is still writing, and the quiet time is within what that work can take. Likely slow, not stuck.",
            looping:
                "It repeats the same work: turns or calls that cycle back to the same state, with nothing new. Likely looping.",
            stuck: "It waits on one call or its model with no change, and nothing suggests the work will move again. Likely stuck.",
        },
    },
};

/** Question schema for periodic active-loop checks while a helper session is actively executing tool calls. */
export const ACTIVE_LOOP_QUESTIONS: ClassifyRequest["questions"] = {
    verdict: {
        type: "choice",
        instructions:
            "A helper session of a team is still active and has run several recent tool calls; this is a periodic active-loop check (the idle stall rule has not fired). Judge from its recent activity in state whether it is making genuine progress, looping on repeated work, or stuck.",
        criteria: {
            progressing:
                "Its recent calls advance the task: inspecting different files, applying new changes, or running distinct checks.",
            looping:
                "It repeats the same work: turns or calls that cycle back to the same state or retry the same failing action with nothing new. Likely looping.",
            stuck: "It is blocked on a call or repeated error with no clear path forward. Likely stuck.",
        },
    },
};

/**
 * Advance one worker's active-loop hysteresis state after a classifier verdict.
 * Requires `LOOP_CHECK.streak` consecutive `looping` verdicts at `>= LOOP_CHECK.confidence` before
 * warning once per epoch; any non-looping, low-confidence, or failed check resets the streak.
 */
export function advanceLoopWatch(
    prev: LoopWatchState | undefined,
    result: StallVerdictResult | undefined,
    at: number,
    epoch: number,
): { next: LoopWatchState; warn: boolean } {
    const base = prev !== undefined && prev.epoch === epoch ? prev : undefined;
    const isLoop =
        result !== undefined &&
        result.verdict === "looping" &&
        Number.isFinite(result.confidence) &&
        result.confidence >= LOOP_CHECK.confidence;

    if (!isLoop) {
        return {
            next: {
                checkedAt: at,
                streak: 0,
                epoch,
                ...(base?.warned === true ? { warned: true } : {}),
            },
            warn: false,
        };
    }

    const streak = (base?.streak ?? 0) + 1;
    const shouldWarn = streak >= LOOP_CHECK.streak && base?.warned !== true;

    return {
        next: {
            checkedAt: at,
            streak,
            epoch,
            ...(shouldWarn || base?.warned === true ? { warned: true } : {}),
        },
        warn: shouldWarn,
    };
}

/** What changes while a conversation makes progress: its run, its answer as it streams, its calls and their output. */
export function progressOf(live: LiveState): string {
    const calls = (
        slots: readonly {
            callId: string;
            status: string;
            output?: string;
            droppedBytes?: number;
        }[],
    ) =>
        slots.map((slot) => [
            slot.callId,
            slot.status,
            (slot.output?.length ?? 0) + (slot.droppedBytes ?? 0),
        ]);

    return JSON.stringify([
        live.run?.taskId,
        live.run?.turns,
        live.generation?.attempt,
        JSON.stringify(live.generation?.message ?? null).length,
        calls(live.tools ?? []),
        calls(live.nestedTools ?? []),
        (live.compactions ?? []).length,
    ]);
}

/** The most tool calls, and characters of each one's arguments, short result, and of the last output, a stall verdict reads. */
const RECENT_CALLS = 5;
const RECENT_ARGUMENTS = 300;
const RECENT_RESULT = 120;
const RECENT_OUTPUT = 800;

/** What a classifier reads of a session's recent work: its last calls with trimmed arguments and short results, and the output's tail. */
export type RecentWork = {
    calls: { tool: string; arguments: string; result?: string }[];
    /** The tail of the running call's output so far, else of the last call's result. */
    output?: string;
};

const tail = (text: string, max: number) => (text.length > max ? `…${text.slice(-max)}` : text);
const head = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** Collapse a tool result into one compact line keeping both its start and its final status/summary. */
function trimmedResult(
    text: string,
    isError: boolean,
    hide: (value: string) => string,
): string | undefined {
    const clean = hide(text).replace(/\s+/g, " ").trim();

    if (clean === "") {
        return isError ? "[error]" : undefined;
    }

    const prefixed = isError && !/^\[?error\b/i.test(clean) ? `[error] ${clean}` : clean;

    if (prefixed.length <= RECENT_RESULT) {
        return prefixed;
    }

    const headLen = 46;
    const tailLen = RECENT_RESULT - headLen - 3;

    return `${prefixed.slice(0, headLen).trimEnd()} … ${prefixed.slice(-tailLen).trimStart()}`;
}

/** A call's arguments in one trimmed line: each value cut, the whole capped. */
function trimmedArguments(args: unknown, hide: (text: string) => string): string {
    if (typeof args !== "object" || args === null) {
        return "";
    }

    const parts = Object.entries(args).map(([key, value]) => {
        const text = hide(typeof value === "string" ? value : (JSON.stringify(value) ?? ""));

        return `${key}: ${head(text.replace(/\s+/g, " "), 120)}`;
    });

    return head(parts.join("; "), RECENT_ARGUMENTS);
}

/**
 * What a stall verdict reads: from the newest `messages` (newest first), the last few tool calls with their arguments
 * and short result summaries trimmed, and a trimmed tail of the output so far, which is the running call's, or else
 * the last result's. Capped in size; `live` is the session's live state, `hide` takes out values the owner hid.
 */
export function recentWork(
    messages: readonly unknown[],
    live: LiveState,
    hide: (text: string) => string = (text) => text,
): RecentWork {
    const calls: RecentWork["calls"] = [];
    const resultsByCallId = new Map<string, string>();
    let output: string | undefined;

    for (const message of messages as {
        role?: string;
        toolCallId?: unknown;
        isError?: unknown;
        content?: unknown;
    }[]) {
        const parts = Array.isArray(message.content)
            ? (message.content as {
                  type?: string;
                  id?: unknown;
                  name?: string;
                  arguments?: unknown;
                  text?: string;
              }[])
            : [];

        if (message.role === "toolResult") {
            const text = parts
                .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
                .join("\n");

            if (output === undefined) {
                output = text;
            }

            if (typeof message.toolCallId === "string" && message.toolCallId !== "") {
                const summary = trimmedResult(text, message.isError === true, hide);

                if (summary !== undefined && !resultsByCallId.has(message.toolCallId)) {
                    resultsByCallId.set(message.toolCallId, summary);
                }
            }
        }

        if (message.role === "assistant") {
            for (const part of [...parts].reverse()) {
                if (part.type === "toolCall" && calls.length < RECENT_CALLS) {
                    const callId = typeof part.id === "string" ? part.id : undefined;
                    const result = callId === undefined ? undefined : resultsByCallId.get(callId);

                    calls.unshift({
                        tool: String(part.name ?? ""),
                        arguments: trimmedArguments(part.arguments, hide),
                        ...(result === undefined ? {} : { result }),
                    });
                }
            }
        }
    }

    const running = (live.tools ?? []).find((tool) => tool.status === "running");
    const latest = running?.output ?? output;

    return {
        calls,
        ...(latest === undefined || latest.trim() === ""
            ? {}
            : { output: tail(hide(latest).trim(), RECENT_OUTPUT) }),
    };
}

/** What a conversation at work waits on: its running call, a retry of its model request, or its model. */
export function waitingOn(live: LiveState): { what: string; callId?: string } {
    const call = (live.tools ?? []).find((tool) => tool.status === "running");

    if (call !== undefined) {
        return { what: `its ${call.name} call`, callId: call.callId };
    }

    return {
        what: live.generation?.retry === undefined ? "its model" : "a retry of its model request",
    };
}

/**
 * The `timeout` (in ms) that a call gave itself, from the messages of its transcript: a call with its own limit runs
 * until that limit, also past the hard limit of a stall watch. Undefined when it gave none.
 */
export function callTimeoutMs(messages: readonly unknown[], callId: string): number | undefined {
    for (const message of messages) {
        const content = (message as { role?: string; content?: unknown }).content;

        if ((message as { role?: string }).role !== "assistant" || !Array.isArray(content)) {
            continue;
        }

        for (const part of content as { type?: string; id?: string; arguments?: unknown }[]) {
            const timeout = (part.arguments as { timeout?: unknown } | undefined)?.timeout;

            if (part.type === "toolCall" && part.id === callId) {
                return typeof timeout === "number" && timeout > 0 ? timeout * 1000 : undefined;
            }
        }
    }

    return undefined;
}

/** The hard limit of a call: the watch's, or past the call's own `timeout` with a minute to spare. */
export const hardLimitOf = (hard: number, timeoutMs: number | undefined) =>
    timeoutMs === undefined ? hard : Math.max(hard, timeoutMs + 60_000);

/** A time of day, for messages to Pi: in UTC, as servers and people's zones differ. */
export const clock = (at: number) => `${new Date(at).toISOString().slice(11, 16)} UTC`;

/** A length of time in words: 45 s, 12 min, 3 h, 2 d. */
export function span(ms: number): string {
    const seconds = Math.max(0, Math.round(ms / 1000));

    if (seconds < 60) {
        return `${seconds} s`;
    }

    const minutes = Math.round(seconds / 60);

    if (minutes < 60) {
        return `${minutes} min`;
    }

    const hours = Math.round(minutes / 60);

    return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}
