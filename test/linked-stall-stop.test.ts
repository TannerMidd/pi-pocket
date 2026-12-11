// A stall warning that reaches a lead while a Stop of the lead is under way goes in after the Stop, not withdrawn by
// it while the watch marks the stall told (`extensions/agent-teams.ts`, `RunQueue.gate`).
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { STALL_LOOK } from "../src/server/stall-facts.ts";

let app: App;
let offset = 0;

before(async () => {
    STALL_LOOK.ms = 100;
    const model = scriptedModel((request) => {
        const { text, role } = lastText(request as never);

        if (role === "user" && text.includes("START_A_TEAM")) {
            return fauxAssistantMessage(
                [fauxToolCall("team", { action: "start", message: "HANG_HERE please." })],
                { stopReason: "toolUse" },
            );
        }

        // A call that never ends: in the linked session at its start, and in the lead when a person asks.
        if (
            (role === "user" && text.includes("HANG_LEAD")) ||
            (role === "user" && text.includes("HANG_HERE"))
        ) {
            return fauxAssistantMessage(
                [fauxToolCall("bash", { command: "exec tail -f /dev/null" })],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText("Done.")]);
    });

    app = await openApp(model, join(root, "linked-stall-stop"), () => Date.now() + offset);
    app.background.limits.commandQuietMs = 0;
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
});

after(async () => {
    await app?.close();
    cleanUp();
});

const running = async (id: ConversationId) =>
    (await app.harness.snapshot(LiveDoc, id, context))?.tools?.find(
        (tool) => tool.status === "running",
    )?.callId;

async function told(id: ConversationId): Promise<string> {
    const messages = (await (await app.harness.conversation(id, context))!.context(context))
        .messages;

    return JSON.stringify(messages.filter((message) => message.role === "user"));
}

test("a stall warning that comes while the lead's Stop is under way reaches the lead after the Stop", async () => {
    const id = await newSession(app);

    await say(app, id, "START_A_TEAM");
    const target = app.sessions().find((session) => session.linkedFrom?.id === Number(id))!
        .id as unknown as ConversationId;

    await until(async () => (await running(target)) !== undefined, "the worker's stuck call");
    // The lead works too, on a call of its own.
    await app.commands.submit(id, owner(app), { text: "HANG_LEAD", requestId: "lead-hang" });
    await until(async () => (await running(id)) !== undefined, "the lead's call");
    await new Promise((resolve) => setTimeout(resolve, 300));

    const warningWaits = async () =>
        JSON.stringify((await app.harness.snapshot(InboxDoc, id, context))?.items ?? []).includes(
            "[linked sessions]",
        );

    // The Stop's abort reaches the harness a moment after its start. The worker's stall is found in that moment, and
    // the abort waits until the warning went in, or for a second, as a slow abort would.
    const conversation = app.conversation.bind(app);

    app.conversation = async (which) => {
        const handle = await conversation(which);

        if (which !== id) {
            return handle;
        }

        const abort = handle.abort.bind(handle);

        handle.abort = async (...args: Parameters<typeof abort>) => {
            offset += 61 * 60_000;
            await until(warningWaits, "the warning to go in", 1_000).catch(() => undefined);

            return abort(...args);
        };

        return handle;
    };

    await app.commands.abort(id, owner(app));
    app.conversation = conversation;
    await until(
        async () => (await told(id)).includes("[linked sessions]"),
        "the warning in the lead's context",
        5_000,
    );
});
