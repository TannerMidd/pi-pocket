// What a working subagent does this moment, from its peek: the call it waits on, the call it runs, or its words. The
// subagents bar and the peek tiles both say it, for a row each.
import { describeCall } from "./calls.js";
import { store } from "./store.js";
import { shortModelName } from "./ui.js";

/** What a working subagent does this moment: its peek's waiting call, running call, or words. */
export function nowDoing(agent, peek = store.state.peeks?.[agent.conversationId]) {
    // Its request waits to retry, whatever its peek last showed.
    if (agent.limited !== undefined) {
        return "Waiting to retry";
    }

    const waiting = peek?.approvals?.[0];

    if (waiting) {
        return `Waiting for approval: ${waiting.tool} ${waiting.subject}`.trim();
    }

    const last = (peek?.lines ?? []).at(-1);

    if (last?.kind === "tool" && last.status === "running") {
        const call = describeCall({ name: last.name, args: last.args });

        return [call.icon, call.label, call.subject].filter(Boolean).join(" ");
    }

    if (last?.kind === "shell") {
        return `$ ${last.command}`;
    }

    if (last?.kind === "text") {
        return last.text;
    }

    // Before its peek arrives, nothing is known but that it works.
    return peek === undefined ? "Working…" : "Thinking…";
}

/** The model a subagent runs on, and its thinking level but "off", in words: "↗ gpt-6.1-sol · max". */
export function modelText(agent, { thinking = true } = {}) {
    const model = agent.runsOn;

    if (!model) {
        return "";
    }

    const level = thinking && model.thinking !== "off" ? model.thinking : undefined;

    return `${model.other ? "↗ " : ""}${shortModelName(model.name)}${level ? ` · ${level}` : ""}`;
}

/** The longest step the server keeps (`MAX_STEP` in `linked-sessions.ts`): one that long was cut there. */
const MAX_STEP = 80;

/**
 * A worker's step (`team step`) as a person reads it: one the server cut ends in "…". A step of just that length that
 * ends a sentence was whole.
 */
export const stepText = (text) =>
    Array.from(text).length >= MAX_STEP && !/[.!?…]$/.test(text) ? `${text}…` : text;
