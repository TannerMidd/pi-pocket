import { mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Read stdin completely as UTF-8. */
export function readStdinJson() {
    const raw = readFileSync(0, "utf8").trim();

    if (raw === "") {
        return {};
    }

    return JSON.parse(raw);
}

function isDir(path) {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

/**
 * Drain queued `.json` steering envelopes from a single directory into `<dir>/delivered/`.
 * Skips `.tmp` files and non-matching `conversationId` envelopes when both are present.
 */
function drainDir(dir, conversationId) {
    let names;

    try {
        names = readdirSync(dir);
    } catch {
        return [];
    }

    const candidates = names
        .filter((name) => name.endsWith(".json") && !name.endsWith(".tmp"))
        .sort();

    if (candidates.length === 0) {
        return [];
    }

    const deliveredDir = join(dir, "delivered");
    const messages = [];

    for (const name of candidates) {
        const src = join(dir, name);
        let text;

        try {
            if (!statSync(src).isFile()) {
                continue;
            }

            text = readFileSync(src, "utf8");
        } catch {
            continue;
        }

        let envelope;

        try {
            envelope = JSON.parse(text);
        } catch {
            // Skip malformed JSON without crashing the hook; leave untouched or skip cleanly.
            continue;
        }

        if (envelope === null || typeof envelope !== "object") {
            continue;
        }

        if (
            typeof envelope.conversationId === "string" &&
            envelope.conversationId.trim() !== "" &&
            typeof conversationId === "string" &&
            conversationId.trim() !== "" &&
            envelope.conversationId.trim().toLowerCase() !== conversationId.trim().toLowerCase()
        ) {
            continue;
        }

        const body = typeof envelope.message === "string" ? envelope.message.trim() : "";

        if (body === "") {
            continue;
        }

        try {
            mkdirSync(deliveredDir, { recursive: true, mode: 0o700 });
            renameSync(src, join(deliveredDir, name));
        } catch {
            // Another invocation already moved it, or path is read-only: avoid duplicate delivery.
            continue;
        }

        messages.push({
            mode: envelope.mode === "wrap_up" ? "wrap_up" : "steer",
            message: body,
            seq: envelope.seq,
            ts: envelope.ts,
        });
    }

    return messages;
}

/**
 * Drain steering messages from `PI_POCKET_AGY_INBOX`.
 * Supports both layouts:
 * - per-conversation subdir: `<PI_POCKET_AGY_INBOX>/<conversationId>/*.json`
 * - per-run flat dir: `<PI_POCKET_AGY_INBOX>/*.json`
 */
export function drainInbox(inboxRoot, conversationId) {
    if (typeof inboxRoot !== "string" || inboxRoot.trim() === "") {
        return [];
    }

    const root = inboxRoot.trim();
    const collected = [];

    if (typeof conversationId === "string" && CONVERSATION_ID.test(conversationId.trim())) {
        const convDir = join(root, conversationId.trim().toLowerCase());

        if (isDir(convDir)) {
            collected.push(...drainDir(convDir, conversationId));
        }
    }

    if (isDir(root)) {
        collected.push(...drainDir(root, conversationId));
    }

    return collected;
}

/** Format one or more steering messages into the standard injected prompt text. */
export function formatSteeringMessage(messages, arrivedAtStop = false) {
    const blocks = messages.map((item) => {
        if (item.mode === "wrap_up") {
            return (
                "[Mid-run update from Pi (owner-approved) — WRAP UP]:\n" +
                `${item.message}\n\n` +
                "Stop starting new work, leave modified files in a clean state, and emit your final agy-report summarizing current progress and next steps."
            );
        }

        const header = arrivedAtStop
            ? "[Mid-run update from Pi (owner-approved) — arrived before exit]:"
            : "[Mid-run update from Pi (owner-approved)]:";

        return `${header}\n${item.message}\n\nAcknowledge and apply this update before continuing.`;
    });

    return blocks.join("\n\n---\n\n");
}
