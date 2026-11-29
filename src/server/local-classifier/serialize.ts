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
    items: { questionId: string; text: string }[];
}

interface StallCall {
    tool?: unknown;
    arguments?: unknown;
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

            return `${index + 1}. ${tool}(${args})`;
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
            return {
                head: "relay_inbound",
                items: [{ questionId, text: serializeRelayInbound(request.state) }],
            };
        }

        if (
            questionId === "look" &&
            typeof request.state.reply === "string" &&
            hasChoiceLabels(question, ["clean", "secret"])
        ) {
            return {
                head: "relay_outbound",
                items: [{ questionId, text: serializeRelayOutbound(request.state) }],
            };
        }

        if (
            questionId === "remember" &&
            typeof request.state.message === "string" &&
            hasChoiceLabels(question, ["yes", "no"])
        ) {
            return {
                head: "memory_worthy",
                items: [{ questionId, text: serializeMemoryWorthy(request.state) }],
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
