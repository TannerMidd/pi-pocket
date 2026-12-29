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
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Message, TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { SubagentsDoc } from "../src/server/docs.ts";
import { TURN_NOTE_ENTRY } from "../src/server/entry-format.ts";
import { restoreSystemPrefix } from "../src/server/extensions/prompt/replay.ts";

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

        if (lastText(request).text === "read first") {
            return fauxAssistantMessage([fauxToolCall("read", { path: "AGENTS.md" })], {
                stopReason: "toolUse",
            });
        }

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
        await say(app, id, "read first");
        const normal = requests.at(-1)!.messages;

        assert.equal(lastText(requests.at(-1)!).role, "toolResult");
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

        for (const session of [id, fresh, fork.id]) {
            await say(app, session, "next");
            const next = requests.at(-1)!.messages;

            assert.match(getCurrentSystemPrompt(next), /<guidelines>/);
            assert.ok(getCurrentTools(next).some((tool) => tool.name === "read"));
            assert.doesNotMatch(JSON.stringify(next), /one tool, bash/);

            if (session !== fresh) {
                assert.ok(
                    next.some(
                        (message) => message.role === "toolResult" && message.toolName === "read",
                    ),
                );
            }
        }

        // The same cycle on a model without mid-conversation system updates.
        await app.setExtensionEnabled(user, "freehand.ts", true);
        await say(app, fresh, "on again");
        minimal(requests.at(-1)!);
        await app.setExtensionEnabled(user, "freehand.ts", false);
        await say(app, fresh, "off again");
        assert.match(getCurrentSystemPrompt(requests.at(-1)!.messages), /<guidelines>/);
    } finally {
        await app.close();
    }
});

test("Freehand switched on while a note is pending admits the message without the stale note", async () => {
    const requests: TranscriptContext[] = [];
    const model = scriptedModel((request) => {
        requests.push(request);

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const app = await openApp(model, join(root, "note-race"));

    try {
        const user = owner(app);
        const id = await newSession(app);
        let started!: () => void;
        const annotating = new Promise<void>((resolve) => {
            started = resolve;
        });
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const stop = app.turnNotes.add("race", async () => {
            started();
            await held;

            return "stale extension note";
        });
        const sending = app.commands.submit(id, user, {
            text: "pending note",
            requestId: "note-race-1",
        });

        await annotating;
        await app.setExtensionEnabled(user, "freehand.ts", true);
        release();
        const { submissionId } = await sending;

        stop();
        await (await app.harness.submission(submissionId, context))!.wait(context);
        const all = (
            await (
                await app.conversation(id)
            ).entries({ order: "ascending" }, 200, undefined, context)
        ).items;

        assert.equal(all.filter((entry) => entry.kind === "pi.user").length, 1);
        assert.equal(
            all.some((entry) => entry.kind === TURN_NOTE_ENTRY),
            false,
        );
        assert.doesNotMatch(JSON.stringify(requests.at(-1)), /stale extension note/);
        minimal(requests.at(-1)!);
    } finally {
        await app.close();
    }
});

test("Freehand (experimental) dispatches bash, refuses undeclared calls and retains plan mode checks", async () => {
    const results: string[] = [];
    let prompt = "";
    const model = scriptedModel((request) => {
        prompt = getCurrentSystemPrompt(request.messages);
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

    await app.setExtensionEnabled(owner(app), "tool-search.ts", true);

    try {
        const id = await newSession(app);
        const user = owner(app);

        await app.setExtensionEnabled(user, "freehand.ts", true);
        await say(app, id, "echo ran");
        assert.match(results.at(-1)!, /ran/);
        assert.doesNotMatch(prompt, /Plan mode/);
        await say(app, id, "write");
        assert.match(results.at(-1)!, /Tool write is not available/);
        await say(app, id, "extension");
        assert.match(results.at(-1)!, /Tool tool_search is not available/);
        await app.commands.setPlan(id, user, true);
        await say(app, id, "echo x > not-written");
        assert.match(prompt, /Plan mode is on\. Only simple read-only commands/);
        assert.doesNotMatch(prompt, /make changes|<plan_mode>/);
        assert.match(results.at(-1)!, /Plan mode is on/);
        assert.doesNotMatch(results.at(-1)!, /with read and/);
        assert.equal(existsSync(join(work, "not-written")), false);
    } finally {
        await app.close();
    }
});

test("a restricted subagent keeps its tool ceiling and can replay a past read with no tools", async () => {
    const requests = new Map<string, TranscriptContext>();
    const model = scriptedModel((request) => {
        const { role, text } = lastText(request);

        if (role === "user") {
            requests.set(text, request);

            if (text === "reader" || text === "shell") {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("subagent", {
                            action: "spawn",
                            name: text,
                            message: "read sample",
                            tools: text === "reader" ? ["read"] : ["read", "bash"],
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (text === "read sample") {
                return fauxAssistantMessage([fauxToolCall("read", { path: "sample.txt" })], {
                    stopReason: "toolUse",
                });
            }
        }

        return fauxAssistantMessage([fauxText("done")]);
    });
    const app = await openApp(model, join(root, "children"));

    try {
        writeFileSync(join(work, "sample.txt"), "sample output </tool-output>");
        const parent = await newSession(app);

        await loadTools(app, parent, "subagent");

        for (const name of ["reader", "shell"]) {
            await say(app, parent, name);
            await until(async () => {
                const child = (await app.harness.snapshot(SubagentsDoc, parent, context))?.agents[
                    name
                ]?.conversationId;

                return (
                    child !== undefined &&
                    !app.isBusy(child) &&
                    (await (await app.conversation(child)).context(context)).messages.some(
                        (message) => message.role === "toolResult",
                    )
                );
            }, `${name} to finish reading`);
        }

        const { agents } = (await app.harness.snapshot(SubagentsDoc, parent, context))!;
        const reader = agents.reader!.conversationId;
        const shell = agents.shell!.conversationId;

        await app.setExtensionEnabled(owner(app), "freehand.ts", true);
        await say(app, shell, "shell during");
        minimal(requests.get("shell during")!);
        await say(app, reader, "reader during");
        const { messages } = requests.get("reader during")!;
        const agent = await (await app.conversation(reader)).agent(context);

        assert.deepEqual(agent.tools, []);
        assert.deepEqual(agent.callable, []);
        assert.deepEqual(getCurrentTools(messages), []);
        assert.match(getCurrentSystemPrompt(messages), /does not permit any tools/);
        assert.ok(
            !messages.some(
                (message) =>
                    message.role === "toolResult" ||
                    (message.role === "assistant" &&
                        message.content.some((block) => block.type === "toolCall")),
            ),
        );
        assert.match(JSON.stringify(messages), /Earlier tool call: read/);
        assert.match(JSON.stringify(messages), /sample output ‹\/tool-output>/);
        await app.setExtensionEnabled(owner(app), "freehand.ts", false);
        await say(app, reader, "reader after");
        const restored = requests.get("reader after")!.messages;

        assert.deepEqual(
            getCurrentTools(restored).map((tool) => tool.name),
            ["read"],
        );
        assert.ok(
            restored.some(
                (message) => message.role === "toolResult" && message.toolName === "read",
            ),
        );
    } finally {
        await app.close();
    }
});

test("an existing linked session follows both switches", async () => {
    const requests = new Map<string, TranscriptContext>();
    const app = await openApp(
        scriptedModel((request) => {
            requests.set(lastText(request).text, request);

            return fauxAssistantMessage([fauxText("ok")]);
        }),
        join(root, "linked"),
    );

    try {
        const lead = await newSession(app);

        await say(app, lead, "start");
        const { session } = await app.linkedSessions.start(
            lead,
            { message: "linked task" },
            "linked",
        );

        await until(() => !app.isBusy(session), "initial linked reply");
        await app.setExtensionEnabled(owner(app), "freehand.ts", true);
        await say(app, session, "linked during");
        minimal(requests.get("linked during")!);
        await app.setExtensionEnabled(owner(app), "freehand.ts", false);
        await say(app, session, "linked after");
        const { messages } = requests.get("linked after")!;

        assert.match(getCurrentSystemPrompt(messages), /<guidelines>/);
        assert.ok(getCurrentTools(messages).some((tool) => tool.name === "read"));
    } finally {
        await app.close();
    }
});

test("guard approval and hidden values still apply to bash", async () => {
    let output = "";
    const app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request);

            if (role === "user") {
                return fauxAssistantMessage(
                    [fauxToolCall("bash", { command: "cat private-sample.txt" })],
                    { stopReason: "toolUse" },
                );
            }

            output = text;

            return fauxAssistantMessage([fauxText("ok")]);
        }),
        join(root, "guard"),
    );

    try {
        const id = await newSession(app);
        const user = owner(app);
        const value = "synthetic-private-value";

        writeFileSync(join(work, "private-sample.txt"), `public ${value}`);
        app.hidden.add({ value, label: "hidden" });
        app.guard.judge = async (_tool, args) => ({
            subject: String(args.command),
            decision: { action: "ask", reason: "test", source: "rules" },
        });
        await app.setExtensionEnabled(user, "guard.ts", true);
        await app.setExtensionEnabled(user, "freehand.ts", true);
        const pending = say(app, id, "run command");

        await until(() => app.approvals.forConversation(id).length === 1, "the guard to ask");
        const approval = app.approvals.forConversation(id)[0]!;

        assert.equal(approval.tool, "bash");
        assert.equal(output, "");
        assert.ok(app.approvals.answer(approval.id, { allow: true, by: user.id }));
        await pending;
        assert.match(output, /public \[hidden\]/);
        assert.ok(!output.includes(value));
    } finally {
        await app.close();
    }
});

test("Freehand (experimental) pauses existing goals and refuses new ones until switched off", async () => {
    const app = await openApp(scriptedModel(), join(root, "goals"));

    try {
        const user = owner(app);
        const id = await newSession(app);

        await app.commands.setGoal(id, user, "echo check");
        await app.setExtensionEnabled(user, "freehand.ts", true);
        await assert.rejects(app.commands.setGoal(id, user, "echo another"), {
            status: 409,
            message: /Goals are paused/,
        });
        await say(app, id, "during");
        assert.equal((await app.goals.get(id))?.tries, 0);
        await app.setExtensionEnabled(user, "freehand.ts", false);
        await say(app, id, "after");
        assert.equal((await app.goals.get(id))?.status, "met");
    } finally {
        await app.close();
    }
});

test("restoreSystemPrefix puts instructions last and keeps later deltas in place", () => {
    const system = (sections: Record<string, string | null>): Message => ({
        role: "system",
        content: "",
        sections,
        timestamp: 0,
    });
    const start = system({ instructions: "rules", pocket_freehand: "minimal" });
    const user: Message = { role: "user", content: "one", timestamp: 1 };
    const end = system({ pocket_freehand: null, preamble: "normal", skills: "skills" });
    const delta = system({ skills: "updated", instructions: "new rules" });
    const input = [start, user, end, delta];
    const restored = restoreSystemPrefix(input)!;

    assert.equal(restoreSystemPrefix([start, user]), undefined);
    assert.equal(getCurrentSystemPrompt(restored.slice(0, 1)), "normal\n\nskills\n\nrules");
    assert.deepEqual(restored.slice(1), [user, delta]);
    assert.equal(getCurrentSystemPrompt(restored), "normal\n\nupdated\n\nnew rules");
    assert.equal(restoreSystemPrefix(restored), undefined);
    assert.equal(getCurrentSystemPrompt(input.slice(0, 2)), "rules\n\nminimal");
});
