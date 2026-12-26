// The cache keeper on a real run: Pi Durable makes the request, and its callbacks end with the task that made it.
import { cleanUp, newSession, openApp, owner, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

after(cleanUp);

test("a warm goes out while a tool of a real run works", async () => {
    const sent: { max_tokens?: number; messages: number }[] = [];
    const faux = scriptedModel(async (request, options, _state, model) => {
        const body = {
            model: model.id,
            max_tokens: options?.maxTokens,
            messages: request.messages.length,
        };

        // As a provider adapter does, just before it sends the body.
        await options?.onPayload?.(body, model);
        sent.push(body);

        return options?.maxTokens === 1
            ? fauxAssistantMessage([fauxText("o")])
            : fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" })], {
                  stopReason: "toolUse",
              });
    });

    // An 11-second TTL refreshes 10 seconds early, so this test waits only 1 second.
    Object.assign(faux.getModel("faux-1")!, {
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        promptCache: { short: 11 },
    });

    const app = await openApp(faux);

    try {
        const id = await newSession(app);

        await app.commands.submit(id, owner(app), {
            text: "work",
            requestId: crypto.randomUUID(),
        });
        await until(() => sent.length === 2, "a warm request", 8000);
        assert.deepEqual(sent[1], { ...sent[0], max_tokens: 1 });
        // The keeper goes on after it, so the provider answered it.
        await until(() => app.cacheKeeper.status().warms === 1, "the warm's answer");
        assert.equal(app.cacheKeeper.status().warming, 1);
    } finally {
        await app.close();
    }
});
