import { drainInbox, formatSteeringMessage, readStdinJson } from "./lib/inbox.mjs";

function main() {
    const inboxRoot = process.env.PI_POCKET_AGY_INBOX;

    if (typeof inboxRoot !== "string" || inboxRoot.trim() === "") {
        process.stdout.write("{}\n");

        return;
    }

    const payload = readStdinJson();

    if (payload.continuationActive === true) {
        process.stdout.write("{}\n");

        return;
    }

    const conversationId =
        typeof payload.conversationId === "string" ? payload.conversationId : undefined;
    const messages = drainInbox(inboxRoot, conversationId);

    if (messages.length === 0) {
        process.stdout.write("{}\n");

        return;
    }

    const response = {
        decision: "continue",
        reason: formatSteeringMessage(messages, true),
    };

    process.stdout.write(`${JSON.stringify(response)}\n`);
}

try {
    main();
} catch {
    process.stdout.write("{}\n");
}
