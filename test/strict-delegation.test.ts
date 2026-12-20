import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    modelTexts,
    newSession,
    openApp,
    owner,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import type { ConversationId } from "@earendil-works/pi-durable";
import { SubagentsDoc } from "../src/server/docs.ts";

let app: App;
let system: ReturnType<typeof getCurrentSystemMessage>;
let result = "";
let next: ReturnType<typeof fauxToolCall> | undefined;
const tools = () => system?.toolsAdded?.map((tool) => tool.name) ?? [];
const strict = (strictDelegation: boolean) =>
    app.setExtensionSettings(owner(app), "agent-teams", { strictDelegation });

const call = async (id: ConversationId, name: string, args: Parameters<typeof fauxToolCall>[1]) => {
    next = fauxToolCall(name, args);
    result = "";
    await say(app, id, "try the tool");

    return result;
};

before(async () => {
    app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request as never);

            system = getCurrentSystemMessage(request.messages);

            if (role === "user" && text === "Read and report.") {
                return fauxAssistantMessage(
                    [fauxToolCall("bash", { command: "echo subagent-check" })],
                    { stopReason: "toolUse" },
                );
            }

            if (role === "toolResult") {
                result = text;
            }

            if (role === "user" && next && text.includes("try the tool")) {
                const tool = next;

                next = undefined;

                return fauxAssistantMessage([tool], { stopReason: "toolUse" });
            }

            return fauxAssistantMessage([fauxText("done")]);
        }),
    );
    writeFileSync(join(work, "notes.txt"), "readable notes");
});
after(async () => {
    await app?.close();
    cleanUp();
});

test("strict delegation is opt-in and reversible for existing sessions and forks", async () => {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-native" },
    });
    await loadTools(app, id, "background", "subagent", "watch_pr", "ui");
    await say(app, id, "before");
    assert.ok(tools().includes("bash") && tools().includes("background"));
    strict(true);
    assert.match(await call(id, "read", { path: "notes.txt" }), /readable notes/);
    assert.match(system?.sections?.["agent-teams"] ?? "", /Strict delegation/);
    assert.deepEqual(tools().sort(), [
        "ask",
        "codemode",
        "read",
        "team",
        "tool_search",
        "transcript_read",
        "transcript_search",
        "ui",
        "watch_pr",
    ]);
    assert.equal(system?.sections?.subagents, undefined);
    const last = (await app.transcripts.allEntries(id, false)).at(-1)!;
    const fork = (await app.commands.fork(id, owner(app), { entryId: last.id })).id;

    assert.match(await call(fork, "bash", { command: "pwd" }), /Strict delegation/);
    strict(false);
    assert.match(await call(id, "bash", { command: "echo restored" }), /restored/);
    assert.ok(tools().includes("background"));
    assert.doesNotMatch(system?.sections?.["agent-teams"] ?? "", /Strict delegation/);
    strict(true);
    assert.match(await call(id, "background", { action: "list" }), /Strict delegation/);
});

test("direct calls, tool search and scripts cannot reach denied tools, even in Only mode", async () => {
    strict(true);
    const id = await newSession(app);
    const script = (code: string) => call(id, "codemode", { code });

    assert.match(await call(id, "write", { path: "blocked", content: "no" }), /Strict delegation/);
    assert.match(
        await call(id, "edit", {
            path: "notes.txt",
            edits: [{ oldText: "notes", newText: "nothing" }],
        }),
        /Strict delegation/,
    );
    assert.match(
        await call(id, "artifact", { id: "blocked", title: "No", content: "no" }),
        /Strict delegation/,
    );
    assert.doesNotMatch(system?.sections?.deferred_tools ?? "", /browser|background|subagent/);
    assert.match(
        await call(id, "tool_search", { query: "browser, background" }),
        /No matching tools found/,
    );
    assert.match(await call(id, "tool_search", { query: "watch_pr" }), /watch_pr/);
    assert.doesNotMatch(
        await script("return ALL_TOOLS"),
        /\b(bash|write|edit|artifact|background)\b/,
    );
    assert.match(
        await script('return await tools.write({path:"blocked",content:"no"})'),
        /tools[.]write does not exist/,
    );
    assert.equal(existsSync(join(work, "blocked")), false);
    app.setExtensionSettings(owner(app), "codemode", { mode: "only" });

    try {
        assert.match(await script('return await tools.read({path:"notes.txt"})'), /readable notes/);
        assert.match(system?.sections?.codemode ?? "", /## team/);
        assert.doesNotMatch(system?.sections?.codemode ?? "", /## (bash|edit|write|artifact)/);
        assert.match(
            await script('return await tools.bash({command:"pwd"})'),
            /tools[.]bash does not exist/,
        );
    } finally {
        app.setExtensionSettings(owner(app), "codemode", { mode: "on" });
    }
});

test("the lead still needs plan approval to delegate, and workers keep their tools and guard", async () => {
    strict(true);
    const id = await newSession(app);

    await app.commands.setPlan(id, owner(app), true);
    assert.match(await call(id, "team", { action: "start", message: "check" }), /Plan mode is on/);
    await app.commands.setPlan(id, owner(app), false);
    await call(id, "team", { action: "start", message: "check" });
    const worker = app.sessions().find((session) => session.linkedFrom?.id === Number(id))!;
    const child = worker.id as unknown as ConversationId;

    assert.ok(!worker.strictDelegation);
    await until(() => !app.isBusy(child) && !app.isBusy(id), "the worker to report");
    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    const judge = app.guard.judge;

    app.guard.judge = async (name) =>
        name === "bash"
            ? ({
                  subject: "echo worker",
                  decision: { action: "ask", reason: "test", source: "rules", terminate: false },
              } as never)
            : undefined;

    try {
        assert.match(await call(id, "bash", { command: "echo worker" }), /Strict delegation/);
        assert.equal(app.approvals.all().length, 0);
        const run = call(child, "bash", { command: "echo worker" });

        await until(() => app.approvals.all().length === 1, "the worker's approval");
        const [approval] = app.approvals.all();

        assert.equal(approval!.conversationId, child);
        app.approvals.answer(approval!.id, { allow: true, by: "test" });
        assert.match(await run, /worker/);
    } finally {
        app.guard.judge = judge;
    }

    await loadTools(app, child, "subagent");
    await call(child, "subagent", { action: "spawn", name: "helper", message: "Read and report." });
    await until(async () => {
        const helper = (await app.harness.snapshot(SubagentsDoc, child, context))?.agents.helper
            ?.conversationId;

        return (
            helper !== undefined &&
            (await modelTexts(app, helper)).some(
                (line) => line.includes("subagent-check") && !line.includes("echo"),
            )
        );
    }, "the subagent’s bash result");
});
