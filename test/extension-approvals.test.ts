import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type ConversationId, type TaskId, ToolTask } from "@earendil-works/pi-durable";
import { Approvals } from "../src/server/host.ts";
import { toolApprovalsFor } from "../src/server/extension-approvals.ts";

const parent = 4 as ConversationId;
const child = 7 as ConversationId;
const call = {
    conversationId: child,
    taskId: 10 as TaskId,
    callId: "read",
    id: "10:read",
    tool: "bash",
    subject: "private text",
    reason: "review this action",
    createdAt: 1,
};

function fixture() {
    let by: string | undefined = "owner";
    const approvals = new Approvals(
        () => by,
        (_id, user) => user === by,
    );
    const task = {
        conversationId: child,
        kind: ToolTask.definition.name,
        state: { status: "running" },
        input: { kind: "model", callId: "read" },
    };
    const api = toolApprovalsFor({
        approvals,
        parentOf: (id: ConversationId) => (id === child ? parent : undefined),
        attribution: { requesterOf: () => by },
        steeringUser: (_id: unknown, user: string) =>
            by !== undefined && user === by ? {} : undefined,
        harness: {
            commit: (run: (tx: unknown) => unknown) =>
                run({ task: (id: TaskId) => (id === call.taskId ? task : undefined) }),
        },
    } as never);

    return {
        api,
        task,
        approvals,
        revoke: () => {
            by = undefined;
        },
    };
}

test("a module asks for one live call without deciding, copying forms, taking over a card or leaking its contents", async () => {
    const { api, approvals, task, revoke } = fixture();

    assert.ok(Object.isFrozen(api));
    assert.deepEqual(Object.keys(api).sort(), ["limit", "request", "waits"]);

    for (const invalid of [
        { form: {} },
        { customization: {} },
        { requestedBy: "other" },
        { id: "override" },
        { conversationId: parent },
        { callId: "wrong", id: "10:wrong" },
    ]) {
        await assert.rejects(api.request({ ...call, ...invalid }, context));
    }

    assert.deepEqual(approvals.all(), []);
    const shown = Promise.withResolvers<void>();
    const stop = approvals.subscribe(() => shown.resolve());
    const result = api.request({ ...call, ownerOnly: true }, context);

    await shown.promise;
    stop();
    await assert.rejects(api.request(call, context));
    assert.equal(approvals.all()[0]?.requestedBy, "owner");
    assert.deepEqual(api.waits(child, child), []);
    assert.deepEqual(api.waits(parent, child), [
        { taskId: 10, callId: "read", tool: "tool", ownerOnly: true },
    ]);
    assert.ok(
        approvals.answer(call.id, {
            allow: true,
            by: "Owner",
            values: { example: "do not return" },
        }),
    );
    assert.deepEqual(await result, { allow: true, by: "Owner" });
    assert.deepEqual(api.waits(parent, child), []);
    task.state.status = "terminal";
    await assert.rejects(api.request(call, context));
    task.state.status = "running";
    const revoked = api.request(call, context);

    revoke();
    await assert.rejects(revoked);
    assert.deepEqual(approvals.all(), []);
});

test("an approval choice is a bounded owner-only snapshot, not a form", async () => {
    const { api, approvals } = fixture();
    const item = { value: "a", label: "A", variants: ["low", "high"] };
    const choice = { label: "Option", variantLabel: "Level", options: [item] };

    await assert.rejects(api.request({ ...call, choice }, context));

    for (const options of [
        [],
        [item, item],
        [{ ...item, label: "not\none line" }],
        [{ ...item, variants: [""] }],
    ]) {
        await assert.rejects(
            api.request({ ...call, ownerOnly: true, choice: { ...choice, options } }, context),
        );
    }

    const shown = Promise.withResolvers<void>();
    const stop = approvals.subscribe(() => shown.resolve());
    const pending = api.request({ ...call, ownerOnly: true, choice }, context);

    item.variants.push("after");
    await shown.promise;
    stop();
    assert.deepEqual(approvals.all()[0]?.choice?.options[0]?.variants, ["low", "high"]);
    assert.ok(
        approvals.answer(call.id, {
            allow: false,
            by: "Owner",
            choice: { value: "a", variant: "low" },
        }),
    );
    assert.deepEqual(await pending, { allow: false, by: "Owner" });
});

test("approval limits affect only scoped nested calls until released", async () => {
    const { api, approvals } = fixture();
    const release = api.limit(call, 0, "no more");
    const nested = { ...call, callId: "read/1", id: "10:read/1" };

    await assert.rejects(api.request(nested, context), /no more/);
    const direct = approvals.request(call, context);

    assert.ok(approvals.answer(call.id, { allow: false, by: "Person" }));
    assert.equal((await direct).allow, false);
    release();
    const pending = approvals.request(nested, context);

    assert.ok(approvals.answer(nested.id, { allow: false, by: "Person" }));
    assert.equal((await pending).allow, false);
});
