/**
 * Canonical input serializers and `ClassifyRequest` matcher for the local Pulse Nano classifier.
 *
 * Mirrors `tools/pulse-nano/python/pulse_nano/serialize.py` byte-for-byte so training and Node ONNX
 * inference share exact input framing across all six built-in text classifier tasks.
 */
import type { ClassifyRequest } from "../classify.ts";

export type LocalHeadName =
    | "run_outcome"
    | "stall_verdict"
    | "relay_inbound"
    | "relay_outbound"
    | "memory_worthy"
    | "session_route";

export interface MatchedLocalTask {
    head: LocalHeadName;
    items: { questionId: string; text: string; chunks?: string[] }[];
}

interface StallCall {
    tool?: unknown;
    arguments?: unknown;
    result?: unknown;
}

interface SessionCandidate {
    id?: unknown;
    title?: unknown;
    state?: unknown;
    folder?: unknown;
    branch?: unknown;
}

const HEAD_CHARS = 1_000;
const TAIL_CHARS = 3_000;
const MAX_TEXT = 6_000;

function normalizeText(value: unknown): string {
    if (typeof value !== "string") {
        return "";
    }

    return value.replace(/\r\n?/g, "\n").trim();
}

function capText(value: unknown, max = MAX_TEXT): string {
    const clean = normalizeText(value);

    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function excerptAnswer(answer: unknown): string {
    const clean = normalizeText(answer);

    if (clean.length <= HEAD_CHARS + TAIL_CHARS) {
        return clean;
    }

    const omitted = clean.length - HEAD_CHARS - TAIL_CHARS;

    return `${clean.slice(0, HEAD_CHARS)}\n[… ${omitted} characters left out …]\n${clean.slice(-TAIL_CHARS)}`;
}

function fieldLine(name: string, value: unknown): string | undefined {
    const text = normalizeText(value);

    return text === "" ? undefined : `${name}: ${text}`;
}

export function serializeRunOutcome(state: Record<string, unknown>): string {
    return `<task=run_outcome>\n<answer>\n${excerptAnswer(state.answer)}\n</answer>`;
}

export function serializeStallVerdict(state: Record<string, unknown>): string {
    const call =
        typeof state.call === "object" && state.call !== null
            ? (state.call as Record<string, unknown>)
            : undefined;
    const meta = [
        fieldLine("waiting_on", state.waitingOn),
        fieldLine("quiet_for", state.quietFor),
        fieldLine("own_timeout", call?.ownTimeout),
    ].filter((line): line is string => line !== undefined);

    const rawCalls = Array.isArray(state.recentCalls) ? (state.recentCalls as StallCall[]) : [];
    const calls = rawCalls
        .slice(-5)
        .map((item, index) => {
            const tool = normalizeText(item?.tool) || "unknown";
            const args = normalizeText(item?.arguments);
            const result = normalizeText(item?.result);

            return result === ""
                ? `${index + 1}. ${tool}(${args})`
                : `${index + 1}. ${tool}(${args}) -> ${capText(result, 120)}`;
        })
        .join("\n");

    const sections = ["<task=stall_verdict>"];

    if (meta.length > 0) {
        sections.push(`<meta>\n${meta.join("\n")}\n</meta>`);
    }

    sections.push(`<calls>\n${calls || "(none)"}\n</calls>`);

    const outputTail = normalizeText(state.outputTail);

    if (outputTail !== "") {
        sections.push(`<output>\n${capText(outputTail, 1_200)}\n</output>`);
    }

    return sections.join("\n");
}

export function serializeRelayInbound(state: Record<string, unknown>): string {
    const attachments = Array.isArray(state.attachments)
        ? state.attachments
              .map((item) => normalizeText(item))
              .filter((item) => item !== "")
              .join(", ")
        : "";
    const meta = [
        fieldLine("connector", state.connector),
        fieldLine("kind", state.kind),
        fieldLine("channel", state.channel),
        fieldLine("from", state.from),
        fieldLine("attachments", attachments),
    ].filter((line): line is string => line !== undefined);

    const sections = ["<task=relay_inbound>"];

    if (meta.length > 0) {
        sections.push(`<meta>\n${meta.join("\n")}\n</meta>`);
    }

    sections.push(`<message>\n${capText(state.message)}\n</message>`);

    return sections.join("\n");
}

export function serializeRelayOutbound(state: Record<string, unknown>): string {
    const attachments = Array.isArray(state.attachments)
        ? state.attachments
              .map((item) => normalizeText(item))
              .filter((item) => item !== "")
              .join(", ")
        : "";
    const meta = [
        fieldLine("connector", state.connector),
        fieldLine("kind", state.kind),
        fieldLine("channel", state.channel),
        fieldLine("attachments", attachments),
    ].filter((line): line is string => line !== undefined);

    const sections = ["<task=relay_outbound>"];

    if (meta.length > 0) {
        sections.push(`<meta>\n${meta.join("\n")}\n</meta>`);
    }

    sections.push(`<reply>\n${capText(state.reply)}\n</reply>`);

    return sections.join("\n");
}

export function serializeMemoryWorthy(state: Record<string, unknown>): string {
    const meta = [fieldLine("from", state.from), fieldLine("via", state.via)].filter(
        (line): line is string => line !== undefined,
    );

    const sections = ["<task=memory_worthy>"];

    if (meta.length > 0) {
        sections.push(`<meta>\n${meta.join("\n")}\n</meta>`);
    }

    sections.push(`<message>\n${capText(state.message)}\n</message>`);

    return sections.join("\n");
}

const MEMORY_CHUNK_THRESHOLD = 600;
const MEMORY_WINDOW_MAX_CHARS = 650;
const MEMORY_WINDOW_STRIDE = 500;
const MEMORY_MAX_CHUNKS = 10;

/** Slice a single unit longer than `maxChars` into overlapping windows through its exact tail. */
function windowLongUnit(unit: string, maxChars = MEMORY_WINDOW_MAX_CHARS): string[] {
    if (unit.length <= maxChars) {
        return [unit];
    }

    const slices: string[] = [];

    for (let start = 0; start < unit.length; start += MEMORY_WINDOW_STRIDE) {
        const end = Math.min(unit.length, start + maxChars);
        const piece = unit.slice(start, end).trim();

        if (piece !== "") {
            slices.push(piece);
        }

        if (end >= unit.length) {
            break;
        }
    }

    return slices;
}

/**
 * Partition `units` into `maxChunks` contiguous, character-balanced chunks so long messages
 * (> `MEMORY_MAX_CHUNKS` natural windows) never silently drop middle paragraphs.
 */
function packBalancedChunks(units: string[], maxChunks: number): string[] {
    const packed: string[] = [];
    let cursor = 0;
    let remainingChars = units.reduce((sum, unit) => sum + unit.length, 0);

    for (let slot = 0; slot < maxChunks && cursor < units.length; slot += 1) {
        const slotsLeft = maxChunks - slot;
        const maxTake = units.length - cursor - (slotsLeft - 1);
        const target = remainingChars / slotsLeft;
        const bucket: string[] = [];
        let bucketChars = 0;

        while (cursor < units.length && bucket.length < maxTake) {
            const next = units[cursor]!;
            const sep = bucket.length > 0 ? 1 : 0;

            if (bucket.length > 0 && slotsLeft > 1 && bucketChars + sep + next.length > target) {
                const under = target - bucketChars;
                const over = bucketChars + sep + next.length - target;

                if (over >= under) {
                    break;
                }
            }

            bucket.push(next);
            bucketChars += sep + next.length;
            remainingChars -= next.length;
            cursor += 1;
        }

        packed.push(bucket.join(" "));
    }

    return packed;
}

/**
 * Split a long message (> 600 chars) into contextual multi-sentence windows for `memory_worthy`
 * scoring so standing rules keep their surrounding framing instead of scoring isolated sentences.
 */
export function splitMemoryChunks(message: unknown): string[] {
    const clean = capText(message);

    if (clean.length <= MEMORY_CHUNK_THRESHOLD) {
        return [];
    }

    const units: string[] = [];

    for (const rawLine of clean.split(/\n+/)) {
        const line = rawLine.trim();

        if (line === "") {
            continue;
        }

        const sentences = line.split(/(?<=[.!?])\s+(?=\S)/);

        for (const sentence of sentences) {
            const trimmed = sentence.trim();

            if (trimmed !== "") {
                units.push(...windowLongUnit(trimmed));
            }
        }
    }

    if (units.length <= 1) {
        return [];
    }

    const windows: string[] = [];
    let currentUnits: string[] = [];
    let currentLen = 0;

    for (const unit of units) {
        const sep = currentUnits.length > 0 ? 1 : 0;

        if (currentUnits.length > 0 && currentLen + sep + unit.length > MEMORY_WINDOW_MAX_CHARS) {
            windows.push(currentUnits.join(" "));
            const prev = currentUnits[currentUnits.length - 1]!;

            if (
                prev.length <= Math.floor(MEMORY_WINDOW_MAX_CHARS / 2) &&
                prev.length + 1 + unit.length <= MEMORY_WINDOW_MAX_CHARS
            ) {
                currentUnits = [prev, unit];
                currentLen = prev.length + 1 + unit.length;
            } else {
                currentUnits = [unit];
                currentLen = unit.length;
            }
        } else {
            currentUnits.push(unit);
            currentLen += sep + unit.length;
        }
    }

    if (currentUnits.length > 0) {
        const tailWin = currentUnits.join(" ");

        if (windows.length === 0 || tailWin !== windows[windows.length - 1]) {
            windows.push(tailWin);
        }
    }

    if (windows.length <= 1) {
        return [];
    }

    if (windows.length > MEMORY_MAX_CHUNKS) {
        return packBalancedChunks(units, MEMORY_MAX_CHUNKS);
    }

    return windows;
}

const RELAY_CHUNK_THRESHOLD = 1_600;
const RELAY_CHUNK_SIZE = 1_200;
const RELAY_CHUNK_STRIDE = 960;
const RELAY_MAX_CHUNKS = 6;
const RELAY_OPENING_MAX = 160;

function openingSnippet(clean: string): string {
    for (const line of clean.split("\n")) {
        const collapsed = line.replace(/\s+/g, " ").trim();

        if (collapsed !== "") {
            return collapsed.length > RELAY_OPENING_MAX
                ? `${collapsed.slice(0, RELAY_OPENING_MAX - 1)}…`
                : collapsed;
        }
    }

    return "";
}

/**
 * Split a long relay message or reply into overlapping character windows covering both the start
 * and the exact tail so secrets or prompt injections buried past the token cap are still seen.
 * When `includeOpeningContext` is true (inbound triage), later windows carry the opening line so
 * mid-log fragments keep the framing of the message they came from.
 */
export function splitRelayChunks(
    value: unknown,
    options: { includeOpeningContext?: boolean } = {},
): string[] {
    const clean = capText(value);

    if (clean.length <= RELAY_CHUNK_THRESHOLD) {
        return [];
    }

    const rawChunks: string[] = [];

    for (let start = 0; start < clean.length; start += RELAY_CHUNK_STRIDE) {
        const end = Math.min(clean.length, start + RELAY_CHUNK_SIZE);
        const piece = clean.slice(start, end).trim();

        if (piece !== "") {
            rawChunks.push(piece);
        }

        if (end >= clean.length) {
            break;
        }

        if (rawChunks.length >= RELAY_MAX_CHUNKS - 1) {
            const tail = clean.slice(Math.max(0, clean.length - RELAY_CHUNK_SIZE)).trim();

            if (tail !== "" && tail !== rawChunks[rawChunks.length - 1]) {
                rawChunks.push(tail);
            }

            break;
        }
    }

    if (options.includeOpeningContext !== true) {
        return rawChunks;
    }

    const opening = openingSnippet(clean);

    if (opening === "") {
        return rawChunks;
    }

    return rawChunks.map((piece, index) =>
        index === 0 || piece.startsWith(opening) ? piece : `[opening: ${opening}]\n…\n${piece}`,
    );
}

export function serializeSessionRoute(query: string, session: SessionCandidate): string {
    const parts = [
        fieldLine("title", session.title),
        fieldLine("folder", session.folder),
        fieldLine("branch", session.branch),
        fieldLine("state", session.state),
    ].filter((line): line is string => line !== undefined);

    return [
        "<task=session_route>",
        `<query>\n${capText(query, 512)}\n</query>`,
        `<session>\n${parts.join("\n") || "(empty)"}\n</session>`,
    ].join("\n");
}

function hasChoiceLabels(question: unknown, expected: readonly string[]): boolean {
    if (typeof question !== "object" || question === null) {
        return false;
    }

    const typed = question as { type?: unknown; criteria?: unknown };

    if (typed.type !== "choice" || typeof typed.criteria !== "object" || typed.criteria === null) {
        return false;
    }

    const keys = Object.keys(typed.criteria);

    return keys.length === expected.length && expected.every((label) => keys.includes(label));
}

/**
 * Match a `host.classify` request onto one of Pulse Nano's six specialist heads, or `undefined`
 * for image requests or arbitrary custom questions that this local bundle does not cover.
 */
export function matchLocalClassifyRequest(
    request: Pick<ClassifyRequest, "state" | "images" | "questions">,
): MatchedLocalTask | undefined {
    if (Array.isArray(request.images) && request.images.length > 0) {
        return undefined;
    }

    const entries = Object.entries(request.questions);

    if (entries.length === 0) {
        return undefined;
    }

    if (entries.length === 1) {
        const [questionId, question] = entries[0]!;

        if (
            questionId === "outcome" &&
            typeof request.state.answer === "string" &&
            hasChoiceLabels(question, ["completed", "needs_input", "blocked", "unclear"])
        ) {
            return {
                head: "run_outcome",
                items: [{ questionId, text: serializeRunOutcome(request.state) }],
            };
        }

        if (
            questionId === "verdict" &&
            hasChoiceLabels(question, ["progressing", "looping", "stuck"])
        ) {
            return {
                head: "stall_verdict",
                items: [{ questionId, text: serializeStallVerdict(request.state) }],
            };
        }

        if (
            questionId === "triage" &&
            typeof request.state.message === "string" &&
            hasChoiceLabels(question, ["question", "bug", "feature", "chat", "spam", "injection"])
        ) {
            const chunks = splitRelayChunks(request.state.message, {
                includeOpeningContext: true,
            }).map((chunk) => serializeRelayInbound({ ...request.state, message: chunk }));

            return {
                head: "relay_inbound",
                items: [
                    {
                        questionId,
                        text: serializeRelayInbound(request.state),
                        ...(chunks.length > 0 ? { chunks } : {}),
                    },
                ],
            };
        }

        if (
            questionId === "look" &&
            typeof request.state.reply === "string" &&
            hasChoiceLabels(question, ["clean", "secret"])
        ) {
            const chunks = splitRelayChunks(request.state.reply).map((chunk) =>
                serializeRelayOutbound({ ...request.state, reply: chunk }),
            );

            return {
                head: "relay_outbound",
                items: [
                    {
                        questionId,
                        text: serializeRelayOutbound(request.state),
                        ...(chunks.length > 0 ? { chunks } : {}),
                    },
                ],
            };
        }

        if (
            questionId === "remember" &&
            typeof request.state.message === "string" &&
            hasChoiceLabels(question, ["yes", "no"])
        ) {
            const chunks = splitMemoryChunks(request.state.message).map((chunk) =>
                serializeMemoryWorthy({ ...request.state, message: chunk }),
            );

            return {
                head: "memory_worthy",
                items: [
                    {
                        questionId,
                        text: serializeMemoryWorthy(request.state),
                        ...(chunks.length > 0 ? { chunks } : {}),
                    },
                ],
            };
        }
    }

    if (
        typeof request.state.query === "string" &&
        Array.isArray(request.state.sessions) &&
        entries.every(
            ([id, q]) =>
                /^s\d+$/.test(id) &&
                typeof q === "object" &&
                q !== null &&
                (q as { type?: unknown }).type === "score",
        )
    ) {
        const query = request.state.query;
        const sessions = request.state.sessions as SessionCandidate[];
        const items: { questionId: string; text: string }[] = [];

        for (const [questionId] of entries) {
            const index = Number(questionId.slice(1));
            const session = sessions[index];

            if (session === undefined) {
                return undefined;
            }

            items.push({ questionId, text: serializeSessionRoute(query, session) });
        }

        return { head: "session_route", items };
    }

    return undefined;
}
