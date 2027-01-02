// The card tool is replaceable, not a source of authority: Durable's executing task pins the conversation and call.
import {
    cleanUp,
    context,
    lastText,
    loadTools,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SurfacesDoc } from "../src/server/docs.ts";

const provider = `/** A one-button poll, with no ui tool dependency. */
import { obj, num } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { cleanString } from "pi-pocket/api/cards";
export const pocketApi = 2;
export default (host) => defineExtension({ name: "one-button", tools: [defineTool({
    name: "poll_once",
    description: "A one-button poll",
    parameters: obj({ other: num() }),
    replay: "safe",
    async execute({ other }, api, context) {
        const input = { title: cleanString("One button"), components: [
            { type: "Button", label: "Vote", action: {event: {name: "vote"}} },
        ]};
        for (const forged of [{conversationId: other}, {callId: "a different call"}]) {
            await host.cards.forTool({...api, ...forged}, context).show(input).then(
                () => { throw Error("accepted a forged call"); },
                (error) => { if (!error.message.includes("no longer active")) throw error; },
            );
        }
        const cards = host.cards.forTool(api, context);
        const made = await cards.show(input);
        globalThis.finishedPoll = () => cards.close(made.details.surface);
        return {output: [{ type: "text", text: "Poll shown" }], details: made.details};
    },
})]});`;

test("an independent drop-in shows a card without ui, but cannot forge or retain a tool call", async () => {
    const dir = join(root, "poll");
    const folder = join(dir, "extensions");
    const probe = globalThis as { finishedPoll?: () => Promise<unknown> };

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "one-button.ts"), provider);
    let other = 0;
    const app = await openApp(
        scriptedModel((request) =>
            lastText(request as never).role === "toolResult"
                ? fauxAssistantMessage([fauxText("done")])
                : fauxAssistantMessage([fauxToolCall("poll_once", { other })], {
                      stopReason: "toolUse",
                  }),
        ),
        dir,
    );

    try {
        const id = await newSession(app);
        const second = await newSession(app);

        other = Number(second);
        await app.setExtensionEnabled(owner(app), "surfaces.ts", false);
        await app.setExtensionEnabled(owner(app), "one-button.ts", true);
        await loadTools(app, id, "poll_once");
        await say(app, id, "vote");
        assert.match((await modelTexts(app, id)).join(" "), /Poll shown/);
        assert.equal(
            (await app.harness.snapshot(SurfacesDoc, id, context))?.items.s1?.title,
            "One button",
        );
        assert.deepEqual(
            (await app.harness.snapshot(SurfacesDoc, second, context))?.items ?? {},
            {},
        );
        await assert.rejects(probe.finishedPoll!(), /invocation has ended|no longer active/);
        await app.setExtensionEnabled(owner(app), "one-button.ts", false);
        await app.setExtensionEnabled(owner(app), "surfaces.ts", true);
        assert.equal(
            (await app.harness.snapshot(SurfacesDoc, id, context))?.items.s1?.status,
            "open",
        );
    } finally {
        delete probe.finishedPoll;
        await app.close();
        cleanUp();
    }
});
