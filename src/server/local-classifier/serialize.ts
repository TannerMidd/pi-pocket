/**
 * Canonical input serializers and `ClassifyRequest` matcher for the local Pulse Nano classifier.
 *
 * Mirrors `tools/pulse-nano/python/pulse_nano/serialize.py` byte-for-byte so training and Node ONNX
 * inference share exact input framing across all six built-in text classifier tasks.
 */
import { MAX_RELAY_TEXT } from "../api/local-classifier.ts";
import type { ClassifyRequest } from "../classify.ts";

export type LocalHeadName =
    | "run_outcome"
    | "stall_verdict"
    | "relay_inbound"
    | "relay_outbound"
    | "memory_worthy"
    | "session_route";

export interface LocalWindowSpec {
    /** Normalized, capped body string (in Unicode code points). */
    body: string;
    /** Optional opening context line prepended to later windows (inbound triage). */
    opening?: string;
    /** Serialize a single window piece with the exact task/meta tags. */
    wrap: (piece: string) => string;
}

export interface MatchedLocalTask {
    head: LocalHeadName;
    items: {
        questionId: string;
        text: string;
        chunks?: string[];
        windowing?: LocalWindowSpec;
    }[];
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

/** Explicit whitespace class shared byte-for-byte between JS and Python (avoids .trim()/.strip() drift). */
const TRIM_START_RE =
    /^[\t\n\v\f\r \x1c-\x1f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/;
const TRIM_END_RE =
    /[\t\n\v\f\r \x1c-\x1f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$/;
const ZERO_WIDTH_RE = /[\u200b-\u200d\u2060\ufeff\u00ad]/g;
const HORIZONTAL_SPACE_RE = /[ \t]{2,}/g;
const MANY_NEWLINES_RE = /\n{3,}/g;
const REPEAT_PUNCT_RE = /([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])\1{15,}/g;
const EXCERPT_MARKER_RE = /\n\[(?:…|\.\.\.) \d+ characters left out (?:…|\.\.\.)\]\n/;
const ASTRAL_RE = /[\uD800-\uDFFF]/;

/** Unicode code-point count (matches Python `len(s)` even with astral emoji). */
export function cpLen(text: string): number {
    return ASTRAL_RE.test(text) ? Array.from(text).length : text.length;
}

/** Unicode code-point slice (matches Python `s[start:end]` and never splits surrogate pairs). */
export function cpSlice(text: string, start: number, end?: number): string {
    if (!ASTRAL_RE.test(text)) {
        return text.slice(start, end);
    }

    return Array.from(text).slice(start, end).join("");
}

function trimExact(text: string): string {
    return text.replace(TRIM_START_RE, "").replace(TRIM_END_RE, "");
}

/**
 * Classifier-only normalization shared with `serialize.py`:
 * NFKC folding, zero-width stripping, horizontal space collapsing (kills double-space shortcut
 * and space-padding bypasses), newline/punctuation run capping, and exact cross-language trim.
 */
export function normalizeText(value: unknown): string {
    if (typeof value !== "string") {
        return "";
    }

    const folded = value
        .normalize("NFKC")
        .replace(/\r\n?/g, "\n")
        .replace(ZERO_WIDTH_RE, "")
        .replace(HORIZONTAL_SPACE_RE, " ")
        .replace(MANY_NEWLINES_RE, "\n\n")
        .replace(REPEAT_PUNCT_RE, (_match, char: string) => char.repeat(8));

    return trimExact(folded);
}

function capText(value: unknown, max = MAX_TEXT): string {
    const clean = normalizeText(value);

    return cpLen(clean) > max ? `${cpSlice(clean, 0, max - 1)}…` : clean;
}

function excerptAnswer(answer: unknown): string {
    const clean = normalizeText(answer);
    const len = cpLen(clean);

    if (len <= HEAD_CHARS + TAIL_CHARS) {
        return clean;
    }

    // `run-outcomes.ts` already excerpts long answers to HEAD + marker + TAIL (~4,032 chars);
    // avoid re-excerpting an already-excerpted answer into `[… 32 characters left out …]`.
    if (EXCERPT_MARKER_RE.test(clean) && len <= HEAD_CHARS + TAIL_CHARS + 64) {
        return clean;
    }

    const omitted = len - HEAD_CHARS - TAIL_CHARS;

    return `${cpSlice(clean, 0, HEAD_CHARS)}\n[… ${omitted} characters left out …]\n${cpSlice(clean, -TAIL_CHARS)}`;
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

    const rawCalls = Array.isArray(state.recentCalls) ? (state.recentCalls as unknown[]) : [];
    const callLines: string[] = [];

    rawCalls.slice(-5).forEach((rawItem, idx) => {
        if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
            return;
        }

        const item = rawItem as StallCall;
        const tool = normalizeText(item.tool) || "unknown";
        const args = normalizeText(item.arguments);
        const result = normalizeText(item.result);
        const number = idx + 1;

        callLines.push(
            result === ""
                ? `${number}. ${tool}(${args})`
                : `${number}. ${tool}(${args}) -> ${capText(result, 120)}`,
        );
    });

    const calls = callLines.join("\n");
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

    sections.push(`<message>\n${capText(state.message, MAX_RELAY_TEXT)}\n</message>`);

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

    sections.push(`<reply>\n${capText(state.reply, MAX_RELAY_TEXT)}\n</reply>`);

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

/** Slice a single unit longer than `maxChars` code points into overlapping windows through its exact tail. */
function windowLongUnit(unit: string, maxChars = MEMORY_WINDOW_MAX_CHARS): string[] {
    const total = cpLen(unit);

    if (total <= maxChars) {
        return [unit];
    }

    const slices: string[] = [];

    for (let start = 0; start < total; start += MEMORY_WINDOW_STRIDE) {
        const end = Math.min(total, start + maxChars);
        const piece = trimExact(cpSlice(unit, start, end));

        if (piece !== "") {
            slices.push(piece);
        }

        if (end >= total) {
            break;
        }
    }

    return slices;
}

/**
 * Partition `units` into `maxChunks` contiguous, code-point-balanced chunks so long messages
 * (> `MEMORY_MAX_CHUNKS` natural windows) never silently drop middle paragraphs.
 */
function packBalancedChunks(units: string[], maxChunks: number): string[] {
    const lengths = units.map((unit) => cpLen(unit));
    const packed: string[] = [];
    let cursor = 0;
    let remainingChars = lengths.reduce((sum, len) => sum + len, 0);

    for (let slot = 0; slot < maxChunks && cursor < units.length; slot += 1) {
        const slotsLeft = maxChunks - slot;
        const maxTake = units.length - cursor - (slotsLeft - 1);
        const target = remainingChars / slotsLeft;
        const bucket: string[] = [];
        let bucketChars = 0;

        while (cursor < units.length && bucket.length < maxTake) {
            const next = units[cursor]!;
            const nextLen = lengths[cursor]!;
            const sep = bucket.length > 0 ? 1 : 0;

            if (bucket.length > 0 && slotsLeft > 1 && bucketChars + sep + nextLen > target) {
                const under = target - bucketChars;
                const over = bucketChars + sep + nextLen - target;

                if (over >= under) {
                    break;
                }
            }

            bucket.push(next);
            bucketChars += sep + nextLen;
            remainingChars -= nextLen;
            cursor += 1;
        }

        packed.push(bucket.join(" "));
    }

    return packed;
}

/**
 * Split a long message (> 600 code points) into contextual multi-sentence windows for `memory_worthy`
 * scoring so standing rules keep their surrounding framing instead of scoring isolated sentences.
 */
export function splitMemoryChunks(message: unknown): string[] {
    const clean = capText(message);

    if (cpLen(clean) <= MEMORY_CHUNK_THRESHOLD) {
        return [];
    }

    const units: string[] = [];

    for (const rawLine of clean.split(/\n+/)) {
        const line = trimExact(rawLine);

        if (line === "") {
            continue;
        }

        const sentences = line.split(/(?<=[.!?])[\t \u00a0]+(?=\S)/);

        for (const sentence of sentences) {
            const trimmed = trimExact(sentence);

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
        const unitLen = cpLen(unit);
        const sep = currentUnits.length > 0 ? 1 : 0;

        if (currentUnits.length > 0 && currentLen + sep + unitLen > MEMORY_WINDOW_MAX_CHARS) {
            windows.push(currentUnits.join(" "));
            const prev = currentUnits[currentUnits.length - 1]!;
            const prevLen = cpLen(prev);

            if (
                prevLen <= Math.floor(MEMORY_WINDOW_MAX_CHARS / 2) &&
                prevLen + 1 + unitLen <= MEMORY_WINDOW_MAX_CHARS
            ) {
                currentUnits = [prev, unit];
                currentLen = prevLen + 1 + unitLen;
            } else {
                currentUnits = [unit];
                currentLen = unitLen;
            }
        } else {
            currentUnits.push(unit);
            currentLen += sep + unitLen;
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
const RELAY_MAX_CHUNKS = 10;
const RELAY_OPENING_MAX = 160;

export function openingSnippet(clean: string): string {
    for (const line of clean.split("\n")) {
        const collapsed = trimExact(line.replace(/[\t\n\v\f\r \x1c-\x1f\u0085\u00a0]+/g, " "));

        if (collapsed !== "") {
            return cpLen(collapsed) > RELAY_OPENING_MAX
                ? `${cpSlice(collapsed, 0, RELAY_OPENING_MAX - 1)}…`
                : collapsed;
        }
    }

    return "";
}

/**
 * Split a long relay message or reply into overlapping code-point windows covering both the start
 * and the exact tail so secrets or prompt injections buried past the token cap are still seen.
 * When `includeOpeningContext` is true (inbound triage), later windows carry the opening line so
 * mid-log fragments keep the framing of the message they came from.
 */
export function splitRelayChunks(
    value: unknown,
    options: { includeOpeningContext?: boolean } = {},
): string[] {
    const clean = capText(value, MAX_RELAY_TEXT);
    const total = cpLen(clean);

    if (total <= RELAY_CHUNK_THRESHOLD) {
        return [];
    }

    const rawChunks: string[] = [];

    for (let start = 0; start < total; start += RELAY_CHUNK_STRIDE) {
        const end = Math.min(total, start + RELAY_CHUNK_SIZE);
        const piece = trimExact(cpSlice(clean, start, end));

        if (piece !== "") {
            rawChunks.push(piece);
        }

        if (end >= total) {
            break;
        }

        if (rawChunks.length >= RELAY_MAX_CHUNKS - 1) {
            const tail = trimExact(cpSlice(clean, Math.max(0, total - RELAY_CHUNK_SIZE)));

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

export function serializeSessionRoute(query: string, session: SessionCandidate | null): string {
    const safe: SessionCandidate =
        typeof session === "object" && session !== null && !Array.isArray(session) ? session : {};
    const parts = [
        fieldLine("title", safe.title),
        fieldLine("folder", safe.folder),
        fieldLine("branch", safe.branch),
        fieldLine("state", safe.state),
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
            const body = capText(request.state.message, MAX_RELAY_TEXT);
            const opening = openingSnippet(body);
            const wrap = (piece: string) =>
                serializeRelayInbound({ ...request.state, message: piece });
            const chunks = splitRelayChunks(body, {
                includeOpeningContext: true,
            }).map(wrap);

            return {
                head: "relay_inbound",
                items: [
                    {
                        questionId,
                        text: serializeRelayInbound(request.state),
                        ...(chunks.length > 0 ? { chunks } : {}),
                        windowing: {
                            body,
                            ...(opening === "" ? {} : { opening }),
                            wrap,
                        },
                    },
                ],
            };
        }

        if (
            questionId === "look" &&
            typeof request.state.reply === "string" &&
            hasChoiceLabels(question, ["clean", "secret"])
        ) {
            const body = capText(request.state.reply, MAX_RELAY_TEXT);
            const wrap = (piece: string) =>
                serializeRelayOutbound({ ...request.state, reply: piece });
            const chunks = splitRelayChunks(body).map(wrap);

            return {
                head: "relay_outbound",
                items: [
                    {
                        questionId,
                        text: serializeRelayOutbound(request.state),
                        ...(chunks.length > 0 ? { chunks } : {}),
                        windowing: { body, wrap },
                    },
                ],
            };
        }

        if (
            questionId === "remember" &&
            typeof request.state.message === "string" &&
            hasChoiceLabels(question, ["yes", "no"])
        ) {
            const body = capText(request.state.message);
            const wrap = (piece: string) =>
                serializeMemoryWorthy({ ...request.state, message: piece });
            const chunks = splitMemoryChunks(body).map(wrap);

            return {
                head: "memory_worthy",
                items: [
                    {
                        questionId,
                        text: serializeMemoryWorthy(request.state),
                        ...(chunks.length > 0 ? { chunks } : {}),
                        windowing: { body, wrap },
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
        const sessions = request.state.sessions as (SessionCandidate | null)[];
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
