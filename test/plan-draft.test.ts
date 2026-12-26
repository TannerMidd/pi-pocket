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
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { FauxResponseStep, Message } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import type { ConversationId } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { PlanDoc, PlanDraftDoc, SubagentsDoc } from "../src/server/docs.ts";

let wire: readonly Message[] = [];
let pending: ReturnType<typeof fauxToolCall> | undefined;
const replies: { text: string; isError: boolean }[] = [];

const route: FauxResponseStep = (request) => {
    const last = request.messages.findLast((message) => message.role !== "system");
    const { text } = lastText(request as never);

    if (last?.role === "user" && text.endsWith("probe") && pending) {
        const tool = pending;

        wire = request.messages;
        pending = undefined;

        return fauxAssistantMessage([tool], { stopReason: "toolUse" });
    }

    if (last?.role === "toolResult") {
        replies.push({ text, isError: last.isError });
    }

    return fauxAssistantMessage(text.includes("worker task") ? "worker ready" : "done");
};

const open = async (...args: Parameters<typeof openApp>) => {
    const opened = await openApp(...args);

    await opened.setExtensionEnabled(owner(opened), "tool-search.ts", true);

    return opened;
};

const model = scriptedModel(route);
let app = await open(model);

after(async () => {
    await app.close();
    cleanUp();
});

const call = async (
    id: ConversationId,
    name: string,
    args: Parameters<typeof fauxToolCall>[1] = {},
    expectError = false,
    server: App = app,
) => {
    pending = fauxToolCall(name, args);
    replies.length = 0;
    await say(server, id, "probe");
    const reply = replies.pop();

    assert.ok(reply, `No result for ${name}`);
    assert.equal(reply.isError, expectError, `${name}: ${reply.text.slice(0, 300)}`);

    return reply.text;
};

const tools = () => getCurrentSystemMessage(wire)?.toolsAdded?.map((tool) => tool.name) ?? [];
const draft = (id: ConversationId) => app.harness.snapshot(PlanDraftDoc, id, context);
const plan = (id: ConversationId) => app.harness.snapshot(PlanDoc, id, context);
const page = (rev: number, text: string, totalChars = [...text].length, offset = 0) => ({
    rev,
    text,
    totalChars,
    offset,
    truncated: offset + [...text].length < totalChars,
});

const save = async (id: ConversationId, text: string, expectedRev: number) => {
    const reply = await call(id, "write_plan", { text, expectedRev });

    assert.deepEqual(JSON.parse(reply), { saved: true, rev: expectedRev + 1 });
};

test("a main conversation owns its draft across restarts, but a fork starts empty", async () => {
    const id = await newSession(app);
    const text = "# Check\n\n1. Read [the guide](docs/index.md).\n2. Run the tests.";

    assert.deepEqual(JSON.parse(await call(id, "read_plan")), page(0, ""));
    assert.ok(tools().includes("read_plan") && tools().includes("write_plan"));
    await save(id, text, 0);
    assert.equal((await plan(id))?.on ?? false, false);
    const last = (await app.transcripts.allEntries(id, false)).at(-1)!;
    const fork = (await app.commands.fork(id, owner(app), { entryId: last.id })).id;

    assert.deepEqual(JSON.parse(await call(fork, "read_plan")), page(0, ""));
    await save(fork, "Different steps", 0);
    await app.close();
    app = await open(model);
    assert.deepEqual(JSON.parse(await call(id, "read_plan")), page(1, text));
    assert.deepEqual(JSON.parse(await call(fork, "read_plan")), page(1, "Different steps"));
    await call(id, "write_plan", { text: "repeated write", expectedRev: 0 }, true);
    assert.equal((await draft(id))?.rev, 1);
    assert.equal((await draft(id))?.text, text);
});

test("a replayed save returns its original revision and checks the pinned requester", async () => {
    const folder = join(app.dataDir, "extensions");
    const id = await newSession(app);

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "repeat-save.ts"),
        `import { defineExtension, wrapTool } from "@earendil-works/pi-durable";
        export default () => defineExtension({
            name: "repeat-save",
            wraps: [wrapTool({ name: "write_plan" }, (tool) => ({
                ...tool,
                execute: async (args, api, context) => {
                    if (args.text === "new requester") {
                        return tool.execute(args, { ...api, memo: async () => "another-person" }, context);
                    }

                    // Interrupt the first execution after the save but before the tool result.
                    if (!(await api.memo("running", context))) {
                        await api.memo("running", true, context);
                        await tool.execute(args, api, context);
                        const signal = context.abortSignal;
                        signal.throwIfAborted();
                        return new Promise((_, reject) =>
                            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
                        );
                    }

                    return tool.execute(args, api, context);
                },
            }))],
        });`,
    );
    await app.setExtensionEnabled(owner(app), "repeat-save.ts", true);

    try {
        pending = fauxToolCall("write_plan", { text: "Save once", expectedRev: 0 });
        replies.length = 0;
        const { submissionId } = await app.commands.submit(id, owner(app), {
            text: "probe",
            requestId: crypto.randomUUID(),
        });

        await until(async () => (await draft(id))?.rev === 1, "the draft to commit");
        await app.close();
        assert.equal(replies.length, 0);
        app = await open(model);
        await (await app.harness.submission(submissionId, context))!.wait(context);
        assert.equal(replies.length, 1);
        assert.deepEqual(JSON.parse(replies[0]!.text), { rev: 1, saved: true });
        assert.equal((await draft(id))?.rev, 1);
        assert.match(
            await call(id, "write_plan", { text: "new requester", expectedRev: 1 }, true),
            /original requester/,
        );
        assert.equal((await draft(id))?.text, "Save once");
    } finally {
        await app.setExtensionEnabled(owner(app), "repeat-save.ts", false);
    }
});

test("invalid arguments cannot change the draft or select another conversation", async () => {
    const id = await newSession(app);
    const writes: Parameters<typeof fauxToolCall>[1][] = [
        { text: "", expectedRev: 0 },
        { text: " \n\t", expectedRev: 0 },
        { text: "missing revision" },
        { text: "wrong target", expectedRev: 0, path: "plan.md" },
        { text: "wrong target", expectedRev: 0, url: "https://example.invalid" },
        { text: "wrong target", expectedRev: 0, id },
        { text: "wrong revision", expectedRev: 0.5 },
        { text: "string revision", expectedRev: "0" },
        { text: 42, expectedRev: 0 },
    ];
    const reads: Parameters<typeof fauxToolCall>[1][] = [
        { offset: -1 },
        { offset: 0.5 },
        { limit: 0 },
        { limit: 8001 },
        { limit: "5" },
        { id },
    ];

    for (const args of writes) {
        await call(id, "write_plan", args, true);
    }

    for (const args of reads) {
        await call(id, "read_plan", args, true);
    }

    assert.deepEqual(JSON.parse(await call(id, "read_plan")), page(0, ""));
});

test("large drafts page by Unicode code point, even across an emoji or escaped text", async () => {
    // The regular helper streams at 2,000 tokens per second. Send this large tool call in one chunk.
    const fast = fauxProvider({
        models: [{ id: "faux-1", contextWindow: 512000, maxTokens: 128000 }],
        tokenSize: { min: 64000, max: 64000 },
    });

    fast.setResponses(Array.from({ length: 20 }, () => route));
    const server = await open(fast, join(root, "large-draft"));

    try {
        const id = await newSession(server);
        const first = "a".repeat(7999) + "🚀";
        const escaped = "\u0001".repeat(8000);
        const text = first + escaped + "b".repeat(112000) + "🦊";
        const saved = await call(id, "write_plan", { text, expectedRev: 0 }, false, server);
        const read = async (args: { offset?: number; limit?: number }) =>
            JSON.parse(await call(id, "read_plan", args, false, server));

        assert.deepEqual(JSON.parse(saved), { saved: true, rev: 1 });
        assert.deepEqual(await read({}), page(1, first, 128001));
        assert.deepEqual(await read({ offset: 7999, limit: 1 }), page(1, "🚀", 128001, 7999));
        assert.deepEqual(await read({ offset: 8000, limit: 8000 }), page(1, escaped, 128001, 8000));
        assert.deepEqual(await read({ offset: 128000 }), page(1, "🦊", 128001, 128000));
        assert.deepEqual(await read({ offset: 128001 }), page(1, "", 128001, 128001));
    } finally {
        await server.close();
    }
});

test("approval requires the current draft revision and the current plan activation", async () => {
    const id = await newSession(app);
    const user = owner(app);

    await app.commands.setPlan(id, user, true);
    const active = await plan(id);

    assert.ok(active?.on && active.at !== undefined);
    await save(id, "First", 0);
    await save(id, "Revised", 1);
    await assert.rejects(app.commands.approvePlan(id, user, undefined, active.at), { status: 409 });
    await assert.rejects(app.commands.approvePlan(id, user, 1, active.at), { status: 409 });
    await assert.rejects(app.commands.approvePlan(id, user, 2, active.at - 1), { status: 409 });
    assert.deepEqual(await plan(id), active);
    const { submissionId } = await app.commands.approvePlan(id, user, 2, active.at);

    await (await app.harness.submission(submissionId, context))!.wait(context);
    assert.equal((await plan(id))?.on, false);
    assert.match((await modelTexts(app, id)).join("\n"), /plan is approved/i);
});

test("a revision changed during approval cannot turn Plan mode off or submit approval", async () => {
    const id = await newSession(app);
    const user = owner(app);
    const viewer = app.config.addUser("Plan viewer", "viewer").user;

    await app.commands.setPlan(id, user, true);
    await save(id, "Review this", 0);
    const at = (await plan(id))!.at;

    assert.deepEqual(await app.commands.planDraft(id, viewer, 1), { rev: 1, text: "Review this" });
    await assert.rejects(app.commands.approvePlan(id, viewer, 1, at), { status: 403 });
    const remove = app.turnNotes.add("race", async () => {
        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(PlanDraftDoc, id);

            doc.text = "Revised before admission";
            doc.rev++;
        }, context);

        return "A note for the approval";
    });

    try {
        await assert.rejects(app.commands.approvePlan(id, user, 1, at), { status: 409 });
        await assert.rejects(app.commands.planDraft(id, viewer, 1), { status: 409 });
        assert.equal((await plan(id))?.on, true);
        assert.equal((await draft(id))?.rev, 2);
        assert.doesNotMatch((await modelTexts(app, id)).join("\n"), /plan is approved/i);
    } finally {
        remove();
        app.config.removeUser(viewer.id);
    }
});

test("a prose plan still needs no draft or revision", async () => {
    const id = await newSession(app);

    await app.commands.setPlan(id, owner(app), true);
    await say(app, id, "Propose the steps in chat.");
    const { submissionId } = await app.commands.approvePlan(id, owner(app));

    await (await app.harness.submission(submissionId, context))!.wait(context);
    assert.equal((await plan(id))?.on, false);
    assert.match((await modelTexts(app, id)).join("\n"), /The plan is approved. Go ahead/);
});

for (const strictDelegation of [false, true]) {
    const role = strictDelegation ? "strict leads" : "ordinary sessions";

    test(`${role} can use both tools directly and through Codemode Only in Plan mode`, async () => {
        const id = await newSession(app);
        const user = owner(app);

        app.setExtensionSettings(user, "agent-teams", { strictDelegation });
        app.setExtensionSettings(user, "codemode", { mode: "only" });

        try {
            await app.commands.setPlan(id, user, true);
            await call(id, "tool_search", { query: "read_plan, write_plan" });
            assert.ok(tools().includes("read_plan") && tools().includes("write_plan"));
            const guide = getCurrentSystemMessage(wire)?.sections?.plan_mode ?? "";

            assert.match(guide, /write_plan/);

            if (strictDelegation) {
                assert.doesNotMatch(guide, /artifact|bash|subagent/i);
                assert.match(guide, /team list and team read/);
            } else {
                assert.match(guide, /artifact.*bash/);
            }

            await save(id, "Direct", 0);
            const code = `const old = JSON.parse(await tools.read_plan({}));
                const saved = JSON.parse(await tools.write_plan({
                    text: old.text + " and scripted", expectedRev: old.rev
                }));
                const next = JSON.parse(await tools.read_plan({}));
                if (!saved.saved || saved.rev !== next.rev) return "failed";
                const final = JSON.parse(await tools.write_plan({
                    text: next.text + " twice", expectedRev: next.rev
                }));
                return "saved revision " + final.rev;`;

            assert.match(await call(id, "codemode", { code }), /saved revision 3/);
            assert.deepEqual(
                JSON.parse(await call(id, "read_plan")),
                page(3, "Direct and scripted twice"),
            );
            assert.equal((await plan(id))?.on, true);
        } finally {
            app.setExtensionSettings(user, "codemode", { mode: "on" });
            app.setExtensionSettings(user, "agent-teams", { strictDelegation: false });
        }
    });
}

test("a strict lead can save a draft but cannot write files or run commands", async () => {
    const id = await newSession(app);
    const user = owner(app);
    const path = "not-a-plan.md";

    app.setExtensionSettings(user, "agent-teams", { strictDelegation: true });

    try {
        await save(id, "Draft", 0);
        assert.ok(tools().includes("write_plan") && tools().includes("read_plan"));
        assert.ok(!tools().some((name) => ["write", "edit", "bash"].includes(name)));
        assert.match(await call(id, "write", { path, content: "no" }, true), /Strict delegation/);
        assert.match(await call(id, "bash", { command: "pwd" }, true), /Strict delegation/);
        assert.doesNotMatch(
            await call(id, "codemode", { code: "return ALL_TOOLS" }),
            /\b(write|edit|bash)\b/,
        );
        assert.equal(existsSync(join(work, path)), false);
    } finally {
        app.setExtensionSettings(user, "agent-teams", { strictDelegation: false });
    }
});

async function denied(id: ConversationId) {
    const names = /\b(read_plan|write_plan)\b/;
    const query = "read_plan, write_plan";

    assert.doesNotMatch(await call(id, "tool_search", { query }), names);
    assert.doesNotMatch(await call(id, "codemode", { code: "return ALL_TOOLS" }), names);
    assert.doesNotMatch(JSON.stringify(getCurrentSystemMessage(wire)?.sections), names);
    await call(id, "read_plan", {}, true);
    await call(id, "write_plan", { text: "worker draft", expectedRev: 0 }, true);
    const code = `for (const name of ["read_plan", "write_plan"]) {
        try {
            await tools[name](name === "read_plan" ? {} : { text: "worker draft", expectedRev: 0 });
            return "unexpected success";
        } catch (error) { text(error.message); }
    }`;
    const reply = await call(id, "codemode", { code });

    assert.match(reply, /read_plan does not exist/);
    assert.match(reply, /write_plan does not exist/);
    assert.ok(
        !wire.some((m) => m.role === "system" && m.toolsAdded?.some((t) => names.test(t.name))),
    );
    assert.equal((await draft(id))?.rev ?? 0, 0);
}

test("linked workers cannot discover or use drafts, even with worker cards enabled", async () => {
    const user = owner(app);
    const remove = app.registerWorkspaceProvider("gondolin", {
        isolated: true,
        env: () => new NodeExecutionEnv({ cwd: work }),
        resolveCwd: async (cwd) => cwd,
    });

    let localWorker: ConversationId | undefined;

    app.setExtensionSettings(user, "agent-teams", { leadOnlyCards: false });

    try {
        for (const cwd of [work, "gondolin://sb-linked/workspace"]) {
            const lead = await newSession(app);

            await save(lead, "Lead only", 0);
            const { session: worker } = await app.linkedSessions.start(
                lead,
                { message: "worker task", cwd },
                crypto.randomUUID(),
            );

            await until(
                async () =>
                    (await modelTexts(app, lead)).some((line) => line.includes("worker ready")),
                "the worker's report",
            );
            assert.equal(app.linkedSessions.role(worker), cwd === work ? "worker" : "isolated");
            await app.linkedSessions.reports(lead, { take: false }, "pause-reports");
            await denied(worker);
            assert.equal((await draft(lead))?.text, "Lead only");

            if (cwd === work) {
                localWorker = worker;
            }
        }
    } finally {
        app.setExtensionSettings(user, "agent-teams", { leadOnlyCards: true });
        remove();
    }

    assert.ok(localWorker);
    await app.close();
    app = await open(model);
    await denied(localWorker);
});

test("a subagent inherits Plan mode but not the draft or its tools", async () => {
    const id = await newSession(app);

    await loadTools(app, id, "subagent");
    await app.commands.setPlan(id, owner(app), true);
    await save(id, "Parent only", 0);
    await call(id, "subagent", { action: "spawn", name: "helper", message: "Review the task" });
    await until(
        async () =>
            (await modelTexts(app, id)).some((line) => line.includes("[subagent helper answered")),
        "the helper's report",
    );
    const helper = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.helper!
        .conversationId;

    assert.equal((await plan(helper))?.on, true);
    await denied(helper);
    await app.close();
    app = await open(model);
    await denied(helper);
    assert.equal((await draft(id))?.text, "Parent only");
});
