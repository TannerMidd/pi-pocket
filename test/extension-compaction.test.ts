// Compaction an extension asks for (`extension-compaction.ts`): the compaction Compact starts, as the person Pi works
// for, with that person's checks, one at a time in a session, and once for a key.
import {
    type App,
    cleanUp,
    context,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    recordCost,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep, Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import { ChatDoc, TurnsDoc } from "../src/server/docs.ts";

const dataDir = join(root, "data");

/** A drop-in's tool that compacts the session it runs in through the host, and waits for the compaction. */
const COMPACT_NOW = `/** Compact now: a tool that compacts its own session. */
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";

export const pocketApi = 2;

export default (host) =>
	defineExtension({
		name: "compact-now",
		tools: [
			defineTool({
				name: "compact_now",
				description: "Compact this session now.",
				parameters: obj({ keep: opt(str()) }),
				execute: async (args, api, context) => {
					const { status, taskId } = await host.compaction.start(
						api.conversationId,
						{ instructions: args.keep },
						\`\${api.taskId}:\${api.callId}\`,
					);
					const settled = await api.waitForTask(taskId, context);

					return { output: [{ type: "text", text: \`\${status} \${settled.state.outcome.status}\` }] };
				},
			}),
		],
	});
`;

const summaries: string[] = [];
const holding = { on: false, release: () => {}, gate: Promise.resolve() };

/** Summaries wait until `release`: a compaction runs meanwhile. */
function hold(): void {
    holding.on = true;
    holding.gate = new Promise((resolve) => {
        holding.release = () => {
            holding.on = false;
            resolve();
        };
    });
}

const route: FauxResponseStep = async (request) => {
    const messages = (request as { messages: Message[] }).messages;
    const system = JSON.stringify(messages.filter((message) => message.role === "system"));
    const { role, text } = lastText(request as never);

    if (system.includes("context summarization assistant")) {
        summaries.push(text);

        if (holding.on) {
            await holding.gate;
        }

        return fauxAssistantMessage([fauxText("SUMMARY of the old work")]);
    }

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text}`)]);
    }

    if (text.endsWith("compact yourself")) {
        return fauxAssistantMessage([fauxToolCall("compact_now", { keep: "the tool's notes" })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text.slice(0, 200)}`)]);
};

let app: App;

before(async () => {
    mkdirSync(join(dataDir, "extensions"), { recursive: true });
    writeFileSync(join(dataDir, "extensions", "compact-now.ts"), COMPACT_NOW);
    app = await openApp(scriptedModel(route), dataDir);
    // A small recent window: two messages are enough to compact.
    app.settings.getCompactionSettings = () =>
        ({ enabled: true, reserveTokens: 16384, keepRecentTokens: 50 }) as never;
});

after(async () => {
    await app?.close();
    cleanUp();
});

/** A session with old work in it, where Pi works for the owner. */
async function worked(): Promise<ConversationId> {
    const id = await newSession(app);

    await say(app, id, `old work: ${"x".repeat(4000)}`);
    await say(app, id, "more old work");

    return id;
}

const running = async (id: ConversationId) =>
    (await app.harness.snapshot(LiveDoc, id, context))?.compactions ?? [];

const kinds = async (id: ConversationId) =>
    (await (await app.harness.conversation(id, context))!.context(context)).entries.map(
        (entry) => entry.kind,
    );

test("start compacts as Compact does, with the instructions, and says so in the chat", async () => {
    const id = await worked();
    const before = summaries.length;
    const { status, taskId } = await app.extensionCompaction.start(
        id,
        { instructions: "  keep the deploy plan  " },
        "first",
    );

    assert.equal(status, "started");
    const settled = await app.harness.waitForTask(taskId, context);

    assert.equal(settled.state.outcome.status, "completed");
    assert.equal(summaries.length, before + 1);
    assert.match(summaries.at(-1)!, /keep the deploy plan/);
    assert.equal((await kinds(id))[0], "pi.compaction");
    assert.deepEqual(await running(id), []);

    const chat = await app.harness.snapshot(ChatDoc, id, context);
    const line = chat?.messages.find(
        (message) => message.kind === "event" && message.text.includes("for an extension"),
    );

    assert.equal(line?.userId, owner(app).id);
    assert.equal(line?.text, "started compacting the context for an extension");
});

test("one at a time: a call while one runs starts nothing, and names the task that runs", async () => {
    const id = await worked();
    const before = summaries.length;

    hold();

    try {
        const first = await app.extensionCompaction.start(id, {}, "a");

        assert.equal(first.status, "started");
        assert.deepEqual(
            (await running(id)).map((status) => Number(status.taskId)),
            [Number(first.taskId)],
        );

        const second = await app.extensionCompaction.start(id, { instructions: "other" }, "b");

        assert.deepEqual(second, { status: "running", taskId: first.taskId });
        assert.equal((await running(id)).length, 1, "no second compaction");
        holding.release();
        await app.harness.waitForTask(first.taskId, context);
        assert.equal(summaries.length, before + 1, "one summary");
    } finally {
        holding.release();
    }
});

test("calls at the same time start one compaction: one key gives one answer, two keys one task", async () => {
    const id = await worked();

    hold();

    try {
        const same = await Promise.all([
            app.extensionCompaction.start(id, {}, "same"),
            app.extensionCompaction.start(id, {}, "same"),
        ]);

        // Read after both settled: a plain answer, not a commit's draft.
        assert.deepEqual(same[1], same[0]);
        assert.equal(same[0].status, "started");

        const other = await Promise.all([
            app.extensionCompaction.start(id, {}, "one"),
            app.extensionCompaction.start(id, {}, "two"),
        ]);

        assert.deepEqual(
            other.map((each) => each.status),
            ["running", "running"],
        );
        assert.ok(other.every((each) => each.taskId === same[0].taskId));
        assert.equal((await running(id)).length, 1);
        holding.release();
        await app.harness.waitForTask(same[0].taskId, context);
    } finally {
        holding.release();
    }

    const apart = await worked();
    const both = await Promise.all([
        app.extensionCompaction.start(apart, {}, "left"),
        app.extensionCompaction.start(apart, {}, "right"),
    ]);

    assert.deepEqual(both.map((each) => each.status).sort(), ["running", "started"]);
    assert.equal(both[0].taskId, both[1].taskId);
    await app.harness.waitForTask(both[0].taskId, context);
});

test("PiP's own context: compacted while PiP is on, refused while it is off", async () => {
    const me = owner(app);
    const pip = await app.pip.ensure(me);

    await say(app, pip, `old notes: ${"z".repeat(4000)}`);
    await say(app, pip, "more notes");
    const { status, taskId } = await app.extensionCompaction.start(pip, {}, "pip-on");

    assert.equal(status, "started");
    await app.harness.waitForTask(taskId, context);
    assert.equal(app.pipCompaction.failure(Number(taskId)), undefined);
    assert.equal((await kinds(pip))[0], "pi.compaction");

    await app.setExtensionEnabled(me, "pip.ts", false);

    try {
        await assert.rejects(app.extensionCompaction.start(pip, {}, "pip-off"), {
            status: 409,
            message: /PiP is turned off/,
        });
        assert.deepEqual(await running(pip), []);
    } finally {
        await app.setExtensionEnabled(me, "pip.ts", true);
    }
});

test("a repeat with the same key returns the first result, and starts nothing, though a check now refuses", async () => {
    const id = await worked();
    const first = await app.extensionCompaction.start(id, {}, "once");

    await app.harness.waitForTask(first.taskId, context);
    const before = summaries.length;

    await say(app, id, `new work: ${"y".repeat(4000)}`);
    await recordCost(app, id, 2);
    await app.spend.setSessionBudget(owner(app), id, 1);

    assert.deepEqual(await app.extensionCompaction.start(id, {}, "once"), first);
    assert.deepEqual(await running(id), []);
    assert.equal(summaries.length, before);

    // Another key is another call, with the checks again.
    await assert.rejects(app.extensionCompaction.start(id, {}, "twice"), {
        status: 409,
        message: /spend limit/,
    });
    await app.spend.setSessionBudget(owner(app), id, null);
});

/** The reason the session's `pi.compaction` entry records. */
const recordedReason = async (id: ConversationId) =>
    (
        (await (await app.harness.conversation(id, context))!.context(context)).entries[0] as {
            data?: { reason?: string };
        }
    ).data?.reason;

test("the reason the caller gives is the one the entry and the status record: manual unless it says threshold", async () => {
    const manual = await worked();

    hold();

    try {
        const { taskId } = await app.extensionCompaction.start(manual, {}, "default");

        assert.deepEqual(
            (await running(manual)).map((status) => status.trigger),
            ["manual"],
        );
        holding.release();
        await app.harness.waitForTask(taskId, context);
    } finally {
        holding.release();
    }

    assert.equal(await recordedReason(manual), "manual");

    const policy = await worked();

    hold();

    try {
        const { taskId } = await app.extensionCompaction.start(
            policy,
            { reason: "threshold" },
            "policy",
        );

        assert.deepEqual(
            (await running(policy)).map((status) => status.trigger),
            ["threshold"],
        );
        holding.release();
        await app.harness.waitForTask(taskId, context);
    } finally {
        holding.release();
    }

    assert.equal(await recordedReason(policy), "threshold");

    const id = await worked();

    for (const reason of ["overflow", "typo", 1, null]) {
        await assert.rejects(
            app.extensionCompaction.start(id, { reason: reason as never }, `bad-${reason}`),
            { status: 400, message: /reason/ },
        );
    }

    assert.deepEqual(await running(id), []);
});

test("the person's checks refuse, and nothing starts", async () => {
    // Nobody wrote here: Pi works for nobody.
    const empty = await newSession(app);

    await assert.rejects(app.extensionCompaction.start(empty, {}, "k"), { status: 403 });

    const id = await worked();

    await app.harness.commit(async (tx) => {
        const turns = await tx.doc(TurnsDoc, id);

        turns.on = true;
        turns.driver = "someone-else";
    }, context);
    await assert.rejects(app.extensionCompaction.start(id, {}, "turn"), { status: 409 });
    await app.harness.commit(async (tx) => {
        (await tx.doc(TurnsDoc, id)).on = false;
    }, context);

    await assert.rejects(app.extensionCompaction.start(id, {}, ""), { status: 400 });
    await assert.rejects(app.extensionCompaction.start(id, {}, "  "), { status: 400 });
    await assert.rejects(app.extensionCompaction.start(id, { instructions: 5 as never }, "typed"), {
        status: 400,
    });
    assert.deepEqual(await running(id), []);
    assert.notEqual((await kinds(id))[0], "pi.compaction");
});

test("a module's tool compacts the session it runs in, through the host, and waits for it", async () => {
    await app.setExtensionEnabled(owner(app), "compact-now.ts", true);
    const id = await worked();
    const before = summaries.length;

    await say(app, id, "compact yourself");
    assert.ok(
        (await modelTexts(app, id)).some((text) => text.includes("tool said: started completed")),
    );
    assert.equal(summaries.length, before + 1);
    assert.match(summaries.at(-1)!, /the tool's notes/);
    // Placed once the run that called the tool reached a boundary.
    await until(async () => (await kinds(id))[0] === "pi.compaction", "the summary in place");
});
