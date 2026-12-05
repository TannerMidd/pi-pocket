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

function openWithRoot(model: ReturnType<typeof scriptedModel>, dataDir: string, appRoot: string) {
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

test("reusable provider prefix stays identical across differing runtime facts and server restarts", async () => {
    const appRoot = makeFakeAppRoot("app-root-prefix", HEAD_A);
    const dataDir = join(root, "prefix-data");
    const captured: TranscriptContext[] = [];
    let supportsMidConvo: boolean | undefined;
    const model = scriptedModel((request, _options, _state, requestModel) => {
        captured.push(structuredClone(request));
        supportsMidConvo = (
            requestModel.compat as { supportsMidConvoSystemMessages?: boolean } | undefined
        )?.supportsMidConvoSystemMessages;

        return fauxAssistantMessage([fauxText(`ok: ${lastText(request as never).text}`)]);
    });
    const app = await openWithRoot(model, dataDir, appRoot);

    try {
        const id = await newSession(app);

        app.background.activeHeavyTurns = () => 0;
        const initialFacts = app.runtimeFacts();

        assert.match(
            initialFacts,
            /^Runtime: up since .+, build 1111111 \(restart needed: no\); host load (normal|high)\.$/,
        );

        // Turn 1: baseline runtime facts.
        await say(app, id, "turn 1");
        assert.notEqual(supportsMidConvo, true);

        // Flip checkout HEAD and heavy-job activity immediately (no 30s cache delay).
        writeFileSync(join(appRoot, ".git", "HEAD"), `${HEAD_B}\n`);
        app.background.activeHeavyTurns = () => 1;
        const changedFacts = app.runtimeFacts();

        assert.match(
            changedFacts,
            /^Runtime: up since .+, build 1111111 \(restart needed: yes\); host load (normal|high), heavy jobs active\.$/,
        );
        assert.notEqual(changedFacts, initialFacts);

        // Turn 2: differing checkout HEAD and active heavy jobs.
        await say(app, id, "turn 2");

        // Turn 3: differing boot time, build, restart flag, host load, and heavy-job state.
        app.runtimeFacts = () =>
            "Runtime: up since 2099-01-01 00:05Z, build 3333333 (restart needed: yes); host load high, heavy jobs active.";
        await say(app, id, "turn 3");
        await app.close();

        // Turn 4: server restart / resume with a new boot time and new boot HEAD (2222222).
        const restarted = await openWithRoot(model, dataDir, appRoot);

        try {
            assert.match(
                restarted.runtimeFacts(),
                /^Runtime: up since .+, build 2222222 \(restart needed: no\); host load (normal|high)\.$/,
            );
            await say(restarted, id, "turn 4");
        } finally {
            await restarted.close();
        }

        assert.equal(captured.length, 4);

        const resolved = captured.map((request) => resolveTranscript(request, false));

        for (const request of captured) {
            const systemMessages = request.messages.filter((message) => message.role === "system");

            assert.equal(systemMessages.length, 1);
            assert.doesNotMatch(getCurrentSystemPrompt(request.messages), /Runtime: up since/);
        }

        for (let index = 1; index < resolved.length; index++) {
            const previous = resolved[index - 1]!;
            const current = resolved[index]!;

            assert.deepEqual(current.messages[0], previous.messages[0]);
            assert.deepEqual(
                current.messages.slice(0, previous.messages.length),
                previous.messages,
            );
        }
    } finally {
        await app.close();
    }
});

test("background action runtime returns fresh live runtime facts on demand without rewriting the prompt prefix", async () => {
    const appRoot = makeFakeAppRoot("app-root-runtime", HEAD_A);
    const dataDir = join(root, "runtime-data");
    const captured: TranscriptContext[] = [];
    const toolResults: string[] = [];
    const model = scriptedModel((request) => {
        captured.push(structuredClone(request));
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
        assert.match(
            toolResults[0]!,
            /^Runtime: up since .+, build 1111111 \(restart needed: no\); host load (normal|high)\.$/,
        );

        // Immediately change HEAD and active heavy jobs; the next on-demand call must see fresh values.
        writeFileSync(join(appRoot, ".git", "HEAD"), `${HEAD_B}\n`);
        app.background.activeHeavyTurns = () => 1;

        await say(app, id, "CHECK_RUNTIME");
        assert.equal(toolResults.length, 2);
        assert.match(
            toolResults[1]!,
            /^Runtime: up since .+, build 1111111 \(restart needed: yes\); host load (normal|high), heavy jobs active\.$/,
        );
        assert.notEqual(toolResults[1], toolResults[0]);

        assert.equal(captured.length, 4);

        const resolved = captured.map((request) => resolveTranscript(request, false));

        for (let index = 1; index < resolved.length; index++) {
            assert.deepEqual(resolved[index]!.messages[0], resolved[0]!.messages[0]);
            assert.deepEqual(
                resolved[index]!.messages.slice(0, resolved[index - 1]!.messages.length),
                resolved[index - 1]!.messages,
            );
        }
    } finally {
        await app.close();
    }
});
