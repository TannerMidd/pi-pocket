import { mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function senderOf(from) {
    if (typeof from === "string" && from.startsWith("the owner")) {
        return "the owner";
    }

    return "Pi";
}

/**
 * Drain queued `.json` steering envelopes from `<inboxRoot>/<conversationId>/` into its `delivered/` subfolder.
 * Skips `.tmp` files and unreadable or malformed envelopes.
 */
export function drainInbox(inboxRoot, conversationId) {
    if (
        typeof inboxRoot !== "string" ||
        inboxRoot.trim() === "" ||
        typeof conversationId !== "string" ||
        !CONVERSATION_ID.test(conversationId.trim())
    ) {
        return [];
    }

    const dir = join(inboxRoot.trim(), conversationId.trim().toLowerCase());

    if (!isDir(dir)) {
        return [];
    }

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
            continue;
        }

        if (envelope === null || typeof envelope !== "object") {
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
            from: senderOf(envelope.from),
            message: body,
            ts: envelope.ts,
        });
    }

    return messages;
}

/** Format one or more steering messages into the injected prompt text. */
export function formatSteeringMessage(messages, arrivedAtStop = false) {
    return messages
        .map((item) => {
            const header = arrivedAtStop
                ? `[Mid-run update from ${item.from} — arrived before exit]:`
                : `[Mid-run update from ${item.from}]:`;

            return `${header}\n${item.message}\n\nAcknowledge and apply this update before continuing.`;
        })
        .join("\n\n---\n\n");
}
