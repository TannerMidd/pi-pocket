// A drop-in with no privileged name can ask for a persisted child. The task, lifetime and permissions belong to Durable.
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
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    type ConversationId,
    defineTask,
    type ToolExecutionApi,
    type ToolTaskInput,
} from "@earendil-works/pi-durable";
import type { RelaySession } from "../src/server/api/relay.ts";
import { agentRunsFor } from "../src/server/app/agents-api.ts";

const dir = join(root, "data", "extensions");
const module = "persist-example";
let app: App;
let seen: {
    before: string[];
    after: string[];
    calls: Map<string, ToolExecutionApi>;
    routes: RelaySession["forTool"];
    cancelled: boolean;
    release: () => void;
};

before(async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, `${module}.ts`),
        `import { defineTool, defineExtension, ToolTask, hook } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
export default (host, web) => {
    const box = { before: [], after: [], calls: new Map(), cancelled: false };
    const gate = Promise.withResolvers();
    const holding = Promise.withResolvers();
    box.release = gate.resolve;
    // No connectors. Only a live call can get even this empty list of routes.
    const policy = { run: async () => {}, instructions: () => "" };
    box.routes = host.relay.open(web, policy, () => {}).forTool;
    web.provide(box);
    let stop;
    const probe = defineTool({
        name: "persist_example", description: "Check nested calls", parameters: obj({ name: str() }),
        async execute({ name }, api, context) {
            box.calls.set(name, api);
            if (name === "wait") await gate.promise;
            if (name === "review") {
                const { callId, taskId, conversationId } = api;
                await host.approvals.request({
                    id: taskId + ":" + callId, callId, taskId, conversationId, tool: "persist_example",
                    subject: "test", reason: "check the limit", createdAt: Date.now(),
                }, context);
            }
            if (name === "hold") {
                holding.resolve();
                await new Promise(resolve => context.abortSignal.addEventListener("abort", resolve, { once: true }));
                box.cancelled = true;
            }
            if (name === "barrier") await holding.promise;
            return { output: [{ type: "text", text: "done:" + name }] };
        },
    });
    return defineExtension({
        name: "persist-example", tools: [Object.assign(probe, { codemode: "durable" })],
        hooks: [hook(ToolTask, {
            beforeTool(call, api) {
                if (call.name === "codemode") {
                    stop = host.approvals.limit({ ...api, callId: call.id }, 0, "script limit");
                }
                if (call.name === probe.name) {
                    box.before.push(call.arguments.name);
                    if (call.arguments.name === "deny") return { block: "denied at the hook" };
                }
            },
            afterTool(call) {
                if (call.name === "codemode") stop?.();
                if (call.name === probe.name) box.after.push(call.arguments.name);
            },
        })],
    });
};`,
    );
    app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request);

            return role === "user"
                ? fauxAssistantMessage([fauxToolCall("codemode", { code: text })], {
                      stopReason: "toolUse",
                  })
                : fauxAssistantMessage([fauxText("done")]);
        }),
    );
    await app.setExtensionEnabled(owner(app), `${module}.ts`, true);
    seen = app.webs.serviceOf(module) as typeof seen;
});

after(async () => {
    seen?.release();
    await app?.close();
    cleanUp();
});

async function run(id: ConversationId, code: string) {
    await say(app, id, code);
    const result = (await app.transcripts.allEntries(id, false)).findLast(
        (entry) => entry.kind === "toolResult" && entry.name === "codemode",
    );

    assert.ok(result?.kind === "toolResult");

    return result;
}

const probe = (name: string) => `tools.persist_example({ name: "${name}" })`;

test("persisted script calls get distinct tasks, one hook pass and no stale, unrelated or invented child authority", async () => {
    const id = await newSession(app);
    const other = await newSession(app);
    const pending = run(id, `return await Promise.all([${probe("wait")}, ${probe("next")}])`);

    await until(() => seen.calls.has("wait") && seen.calls.has("next"), "both children");
    const api = seen.calls.get("wait")!;
    const next = seen.calls.get("next")!;
    const forbidden = (): never => assert.fail("a rejected call must never create a child");
    const anchor = defineTask<null, { phase: "forbidden" }, null>({
        name: "never-start",
        version: 1,
        initial: forbidden,
        phases: { forbidden },
        abort: forbidden,
    });

    const reject = async (call: ToolExecutionApi) => {
        await assert.rejects(seen.routes(call, context), /no longer active/);
        await assert.rejects(
            app.harness.commit(
                (tx) => agentRunsFor(app).createChild(call, tx, anchor, owner(app).id, undefined),
                context,
            ),
            { status: 403 },
        );
    };

    try {
        assert.deepEqual(await seen.routes(api, context), []);
        assert.notEqual(api.taskId, next.taskId);
        assert.notEqual(api.callId, next.callId);
        const task = await app.harness.getTask(api.taskId, context);
        const input = task!.input as ToolTaskInput;

        assert.equal(input.kind, "nested");
        assert.equal(input.call.id, api.callId);
        assert.notEqual(input.parent, api.taskId);
        await reject({ ...api, callId: next.callId });
        await reject({ ...api, callId: `${api.callId}/forged` });
        await reject({ ...api, conversationId: other });
    } finally {
        seen.release();
    }

    const result = await pending;

    assert.ok(!result.isError, result.text);
    assert.match(result.text, /done:wait.*done:next/);
    assert.deepEqual(seen.before.toSorted(), ["next", "wait"]);
    assert.deepEqual(seen.after.toSorted(), ["next", "wait"]);
    await reject(api);
});

test("a Durable opt-in does not bypass hooks, script approval limits or strict role filters", async () => {
    const id = await newSession(app);
    const denied = await run(id, `return await ${probe("deny")}`);

    assert.ok(denied.isError);
    assert.match(denied.text, /denied at the hook/);
    assert.ok(!seen.calls.has("deny"));
    // If a card escaped the parent limit, decline it rather than hanging the test.
    const stop = app.approvals.subscribe(() => {
        for (const card of app.approvals.all()) {
            app.approvals.answer(card.id, { allow: false, by: "unexpected review" });
        }
    });
    const review = await run(id, `return await ${probe("review")}`).finally(stop);

    assert.ok(review.isError);
    assert.match(review.text, /script limit/);
    assert.deepEqual(app.approvals.all(), []);
    app.setExtensionSettings(owner(app), "agent-teams", { strictDelegation: true });

    try {
        const strict = await run(id, `return await ${probe("strict")}`);

        assert.ok(strict.isError);
        assert.match(strict.text, /does not exist/);
        assert.ok(!seen.calls.has("strict"));
    } finally {
        app.setExtensionSettings(owner(app), "agent-teams", { strictDelegation: false });
    }
});

test("a script that returns without awaiting its Durable child cancels the invocation", async () => {
    const id = await newSession(app);
    const result = await run(id, `${probe("hold")}; return await ${probe("barrier")}`);

    assert.ok(!result.isError, result.text);
    assert.match(result.text, /done:barrier/);
    await until(() => seen.cancelled, "the unfinished child to be cancelled");
    const task = await app.harness.getTask(seen.calls.get("hold")!.taskId, context);

    assert.equal(task?.state.status, "terminal");
});
