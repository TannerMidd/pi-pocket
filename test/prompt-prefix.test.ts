// Deterministic regression check for reusable provider-input prefix stability on a model without
// mid-conversation system messages (`resolveTranscript(context, false)`). This verifies local prefix
// invariance across differing runtime facts and restarts; it is not a measurement of provider-side
// cache reads/writes.
import {
    cleanUp,
    home,
    lastText,
    loadTools,
    newSession,
    oldProfile,
    root,
    say,
    scriptedModel,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt, resolveTranscript } from "@earendil-works/pi-ai/utils/transcript";
import { PocketApp } from "../src/server/app.ts";
import { blockedInPlanMode } from "../src/server/extensions/plan.ts";

const HEAD_A = "1111111111111111111111111111111111111111";
const HEAD_B = "2222222222222222222222222222222222222222";

function makeFakeAppRoot(name: string, sha: string): string {
    const dir = join(root, name);

    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, ".git", "HEAD"), `${sha}\n`);

    return dir;
}

async function openWithRoot(
    model: ReturnType<typeof scriptedModel>,
    dataDir: string,
    appRoot: string,
) {
    await oldProfile(dataDir);

    return PocketApp.open({
        dataDir,
        defaultCwd: work,
        appRoot,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
    });
}

after(() => {
    cleanUp();
});

test("on-demand runtime changes across turns and restart without rewriting the provider prefix", async () => {
    const appRoot = makeFakeAppRoot("app-root-prefix", HEAD_A);
    const dataDir = join(root, "prefix-data");
    const captured: TranscriptContext[] = [];
    let supportsMidConvo: boolean | undefined;
    const toolResults: string[] = [];
    const model = scriptedModel((request, _options, _state, requestModel) => {
        captured.push(structuredClone(request));
        supportsMidConvo = (
            requestModel.compat as { supportsMidConvoSystemMessages?: boolean } | undefined
        )?.supportsMidConvoSystemMessages;

        const { role, text } = lastText(request as never);

        if (role === "toolResult") {
            toolResults.push(text);

            return fauxAssistantMessage([fauxText("noted")]);
        }

        if (role === "user" && text === "CHECK_RUNTIME") {
            return fauxAssistantMessage([fauxToolCall("background", { action: "runtime" })], {
                stopReason: "toolUse",
            });
        }

        return fauxAssistantMessage([fauxText("noted")]);
    });
    const app = await openWithRoot(model, dataDir, appRoot);

    try {
        assert.equal(blockedInPlanMode("background", { action: "runtime" }, false), undefined);

        const id = await newSession(app);

        await loadTools(app, id, "background");
        app.background.activeHeavyTurns = () => 0;

        await say(app, id, "CHECK_RUNTIME");
        assert.equal(toolResults.length, 1);
        assert.notEqual(supportsMidConvo, true);
        assert.match(toolResults[0]!, /1111111.*restart needed: no/);
        // Immediately change HEAD and active heavy jobs; the next on-demand call must see fresh values.
        writeFileSync(join(appRoot, ".git", "HEAD"), `${HEAD_B}\n`);
        app.background.activeHeavyTurns = () => 1;

        await say(app, id, "CHECK_RUNTIME");
        assert.equal(toolResults.length, 2);
        assert.match(toolResults[1]!, /1111111.*restart needed: yes.*heavy jobs active/);
        await app.close();

        const restarted = await openWithRoot(model, dataDir, appRoot);

        try {
            await say(restarted, id, "CHECK_RUNTIME");
            assert.equal(toolResults.length, 3);
            assert.match(toolResults[2]!, /2222222.*restart needed: no/);
        } finally {
            await restarted.close();
        }

        assert.equal(captured.length, 6);
        const resolved = captured.map((request) => resolveTranscript(request, false));

        for (const request of captured) {
            const systemMessages = request.messages.filter((message) => message.role === "system");

            assert.equal(systemMessages.length, 1);
            assert.doesNotMatch(getCurrentSystemPrompt(request.messages), /Runtime: up since/);
        }

        for (let index = 1; index < resolved.length; index++) {
            const previous = resolved[index - 1]!;
            const current = resolved[index]!;

            assert.deepEqual(
                current.messages.slice(0, previous.messages.length),
                previous.messages,
            );
        }
    } finally {
        await app.close();
    }
});
