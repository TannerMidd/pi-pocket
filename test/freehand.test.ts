import {
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

after(cleanUp);

function minimal({ messages }: TranscriptContext): void {
    const system = messages.filter((message) => message.role === "system");
    const prompt = getCurrentSystemPrompt(messages);

    // Even a provider that replays each system delta must see no earlier declarations.
    assert.equal(system.length, 1);
    assert.deepEqual(
        getCurrentTools(messages).map((tool) => tool.name),
        ["bash"],
    );
    assert.equal(system[0]!.content, prompt);
    assert.ok(prompt.includes(`Working directory: ${work}`));
    assert.match(prompt, /\[from: Name\]/);
    assert.match(prompt, /one tool, bash/);
    assert.ok(prompt.split(/\s+/).length < 225);
    assert.doesNotMatch(
        prompt,
        /<|Pi Pocket|AGENTS\.md|custom instruction|project rule|tool_search|subagent|memory|browser|artifact|skill/i,
    );
}

test("Freehand (experimental) switches existing sessions, new sessions and forks, but not PiP", async () => {
    const requests: TranscriptContext[] = [];
    const model = scriptedModel((request) => {
        requests.push(request);

        return fauxAssistantMessage([fauxText("ok")]);
    });

    writeFileSync(join(work, "AGENTS.md"), "project rule");
    const app = await openApp(model);

    try {
        const user = owner(app);
        const info = (await app.extensions(user)).modules.find(
            (item) => item.file === "freehand.ts",
        );

        assert.equal(info?.title, "Freehand (experimental)");
        assert.equal(info.source, "built-in");
        assert.equal(info.enabled, false);
        assert.equal(info.required, false);
        const id = await newSession(app);

        await app.commands.configure(id, user, {
            model: { provider: "faux", modelId: "faux-native" },
        });
        await app.commands.setInstructions(id, user, "custom instruction");
        await loadTools(app, id, "browser", "subagent");
        await say(app, id, "before");
        const normal = requests.at(-1)!.messages;
        const tools = getCurrentTools(normal).map((tool) => tool.name);
        const normalPrompt = getCurrentSystemPrompt(normal);

        assert.ok(
            tools.includes("browser") && tools.includes("subagent") && tools.includes("read"),
        );
        assert.match(normalPrompt, /custom instruction/);
        assert.match(normalPrompt, /project rule/);
        const pip = await app.pip.ensure(user);

        await app.commands.configure(pip, user, { model: { provider: "faux", modelId: "faux-1" } });
        await say(app, pip, "before");
        const assistant = requests.at(-1)!.messages;

        assert.match(getCurrentSystemPrompt(assistant), /You are PiP/);
        await app.setExtensionEnabled(user, "freehand.ts", true);
        app.turnNotes.add("example", () => "extension note");
        await say(app, id, "during");
        minimal(requests.at(-1)!);
        assert.doesNotMatch(JSON.stringify(requests.at(-1)), /extension note/);
        const agent = await (await app.conversation(id)).agent(context);

        assert.deepEqual(
            agent.tools.map((tool) => tool.name),
            ["bash"],
        );
        assert.deepEqual(
            agent.callable.map((tool) => tool.name),
            ["bash"],
        );
        assert.deepEqual(agent.deferred, []);
        assert.ok(agent.extensions.some((extension) => extension.name === "pocket-core"));
        assert.equal(app.transcriptRecall.compactionCitationsEnabled(), false);
        const fresh = await newSession(app);
        const fork = await app.commands.fork(id, user, {});

        for (const session of [fresh, fork.id]) {
            await say(app, session, "during");
            minimal(requests.at(-1)!);
        }

        await say(app, pip, "during");
        const during = requests.at(-1)!.messages;

        assert.deepEqual(getCurrentTools(during), getCurrentTools(assistant));
        assert.equal(getCurrentSystemPrompt(during), getCurrentSystemPrompt(assistant));
        await app.setExtensionEnabled(user, "freehand.ts", false);
        await say(app, id, "after");
        const restored = requests.at(-1)!.messages;

        assert.equal(getCurrentSystemPrompt(restored), normalPrompt);
        assert.deepEqual(
            getCurrentTools(restored)
                .map((tool) => tool.name)
                .sort(),
            tools.sort(),
        );
        assert.doesNotMatch(JSON.stringify(restored), /one tool, bash/);
        assert.match(JSON.stringify(restored), /extension note/);
        assert.equal(app.transcriptRecall.compactionCitationsEnabled(), true);
    } finally {
        await app.close();
    }
});

test("Freehand (experimental) dispatches bash, refuses undeclared calls and retains plan mode checks", async () => {
    const results: string[] = [];
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        if (role === "toolResult") {
            results.push(text);

            return fauxAssistantMessage([fauxText("ok")]);
        }

        const call =
            text === "write"
                ? fauxToolCall("write", { path: "not-written", content: "x" })
                : text === "extension"
                  ? fauxToolCall("tool_search", { query: "browser" })
                  : fauxToolCall("bash", { command: text });

        return fauxAssistantMessage([call], { stopReason: "toolUse" });
    });
    const app = await openApp(model, join(root, "dispatch"));

    try {
        const id = await newSession(app);
        const user = owner(app);

        await app.setExtensionEnabled(user, "freehand.ts", true);
        await say(app, id, "echo ran");
        assert.match(results.at(-1)!, /ran/);
        await say(app, id, "write");
        assert.match(results.at(-1)!, /Tool write is not available/);
        await say(app, id, "extension");
        assert.match(results.at(-1)!, /Tool tool_search is not available/);
        await app.commands.setPlan(id, user, true);
        await say(app, id, "echo x > not-written");
        assert.match(results.at(-1)!, /Plan mode is on/);
        assert.equal(existsSync(join(work, "not-written")), false);
    } finally {
        await app.close();
    }
});
