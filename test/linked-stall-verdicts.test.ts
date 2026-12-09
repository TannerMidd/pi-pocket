// The stall watch of linked sessions classifies a first stall (`extensions/agent-teams.ts`): a `looping` or `stuck`
// verdict reports at once with the line, `progressing` says nothing while the time rules stay the backstop, and a
// classifier that fails reports as today. One verdict per quiet spell. No network: the classifier is scripted.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createProvider, type ClassifierResult } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import { type Held, verdictsFor } from "../src/server/extensions/agent-teams.ts";
import { STALL_LOOK } from "../src/server/stall-facts.ts";
import {
    cleanUp,
    context,
    lastText,
    type App,
    newSession,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";

const dataDir = join(root, "linked-verdicts");
let offset = 0;
let verdict: "progressing" | "looping" | "stuck" = "looping";
let failClassify = false;
let classifyCalls = 0;
/** What the classifier read last: the state of the stall question. */
let lastState: Record<string, unknown> = {};
let app: App;

before(async () => {
    STALL_LOOK.ms = 100;
    const model = scriptedModel((request) => {
        const { text, role } = lastText(request as never);

        if (role === "user" && text.includes("START_A_TEAM") && !text.includes("<human-request")) {
            const refs = [...JSON.stringify(request).matchAll(/\[ref: (m\d+)\]/g)];
            const ref = refs.at(-1)?.[1] ?? "m1";

            return fauxAssistantMessage(
                [
                    fauxToolCall("team", {
                        action: "start",
                        request: [ref],
                        notes: "HANG_HERE please.",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        // The linked session: one call that never ends, then, once it is stopped, an answer.
        if (JSON.stringify(request).includes("HANG_HERE") && !text.includes("[linked sessions]")) {
            if (role !== "toolResult") {
                return fauxAssistantMessage(
                    [fauxToolCall("bash", { command: "exec tail -f /dev/null" })],
                    { stopReason: "toolUse" },
                );
            }
        }

        return fauxAssistantMessage([fauxText("Done.")]);
    });

    // A classifier provider, signed in by its own fake key: the verdict call reaches it through `host.classify`.
    const classify = createProvider({
        id: "faux-jev",
        auth: { apiKey: { name: "Faux Jev", resolve: async () => ({ auth: {} }) } },
        models: [
            {
                type: "classifier",
                id: "jev-test",
                name: "Faux Jev",
                api: "typesafe-system-one",
                provider: "faux-jev",
                baseUrl: "https://faux.example/v1",
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 64000,
            },
        ],
        classifiers: {
            "typesafe-system-one": {
                classify: async (_model, context): Promise<ClassifierResult> => {
                    classifyCalls += 1;
                    lastState = context.state as Record<string, unknown>;

                    if (failClassify) {
                        return {
                            api: "typesafe-system-one",
                            provider: "faux-jev",
                            model: "jev-test",
                            answers: {},
                            stopReason: "error",
                            errorMessage: "the classifier is off",
                            timestamp: Date.now(),
                        };
                    }

                    return {
                        api: "typesafe-system-one",
                        provider: "faux-jev",
                        model: "jev-test",
                        answers: {
                            verdict: {
                                type: "choice",
                                choice: verdict,
                                probabilities: {},
                                confidence: 1,
                            },
                        },
                        stopReason: "stop",
                        timestamp: Date.now(),
                    };
                },
            },
        },
    });

    app = await PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        home: join(root, "home"),
        now: () => Date.now() + offset,
        configureModels: (models) => {
            models.registerNativeProvider(model.provider);
            models.registerNativeProvider(classify);
        },
    });
    app.background.limits.commandQuietMs = 0;
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    // A stall after one minute; the verdict model, the scripted one.
    await app.setExtensionSettings(owner(app), "agent-teams", {
        stalledMinutes: 1,
        classifyModel: "faux-jev/jev-test",
    });
});

after(async () => {
    await app?.close();
    cleanUp();
});

/** The call a session waits on now, if any. */
const running = async (id: ConversationId) =>
    (await app.harness.snapshot(LiveDoc, id, context))?.tools?.find(
        (tool) => tool.status === "running",
    )?.callId;

/** What a lead was told: its messages from people and from Pi Pocket. */
async function told(id: ConversationId): Promise<string> {
    const messages = (await (await app.harness.conversation(id, context))!.context(context))
        .messages;

    return JSON.stringify(messages.filter((message) => message.role === "user"));
}

/** A new lead and the linked session it started, with its stuck call running. */
async function team(): Promise<[ConversationId, ConversationId]> {
    const id = await newSession(app);

    await say(app, id, "START_A_TEAM");
    const started = app.sessions().find((session) => session.linkedFrom?.id === Number(id))!;

    await until(async () => (await running(started.id as never)) !== undefined, "the stuck call");
    await new Promise((resolve) => setTimeout(resolve, 300));

    return [id, started.id as unknown as ConversationId];
}

test("a looping verdict reports at once, with the verdict on the stall line", async () => {
    verdict = "looping";
    failClassify = false;
    const [id, target] = await team();
    const before = classifyCalls;

    offset += 61_000;
    await until(
        async () => (await told(id)).includes("stalled: no progress for 1 min"),
        "the stall with its verdict",
    );
    const heard = await told(id);

    assert.match(
        heard,
        /Linked session \S+ stalled: no progress for 1 min, waiting on its bash call/,
    );
    assert.match(heard, /A classifier model reads its recent activity as looping\./);
    assert.equal(
        (heard.match(/\[linked sessions\]/g) ?? []).length,
        1,
        "one message, once for this spell",
    );
    assert.equal(classifyCalls - before, 1, "one classification for the stall");

    // The classifier reads real activity (the last calls and the output), not a fingerprint of counts.
    assert.equal("activity" in lastState, false);
    assert.deepEqual(lastState.recentCalls, [
        { tool: "bash", arguments: "command: exec tail -f /dev/null" },
    ]);

    // Several looks later, the spell is still classified: no second call and no second line.
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(classifyCalls - before, 1, "no second classification");
    assert.equal(((await told(id)).match(/\[linked sessions\]/g) ?? []).length, 1);

    assert.notEqual(await running(target), undefined, "the call still runs: nothing was stopped");
    await app.commands.abort(target, owner(app));
});

test("a progressing verdict says nothing yet; the stall line still comes at twice the soft limit", async () => {
    verdict = "progressing";
    failClassify = false;
    const [id, target] = await team();
    const before = classifyCalls;

    offset += 61_000;
    // Past the soft limit with a progressing verdict: no message, and one classification only.
    await until(async () => classifyCalls - before === 1, "the one classification");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal((await told(id)).includes("stalled"), false, "nothing was said yet");
    assert.equal(classifyCalls - before, 1, "no second classification");

    // At twice the soft limit the line comes, with no second classification and no verdict on it.
    offset += 61_000;
    await until(
        async () => (await told(id)).includes("stalled: no progress for 2 min"),
        "the line",
    );
    assert.equal(classifyCalls - before, 1, "the backstop does not classify again");
    assert.doesNotMatch(await told(id), /classifier model reads/);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(((await told(id)).match(/\[linked sessions\]/g) ?? []).length, 1, "said once");

    // The hard limit still stops the stuck call, and the lead still hears, as today.
    offset += 60 * 60_000;
    await until(async () => (await running(target)) === undefined, "the call stopped");
    await until(async () => (await told(id)).includes("stop 1 of 2"), "the stop, as today");
    assert.match(await told(id), /Pi Pocket stopped its bash call/);
});

test("with stopping off, a progressing verdict still ends in the stall line", async () => {
    verdict = "progressing";
    failClassify = false;
    await app.setExtensionSettings(owner(app), "agent-teams", {
        stalledMinutes: 1,
        stopMinutes: 0,
        classifyModel: "faux-jev/jev-test",
    });

    try {
        const [id, target] = await team();

        offset += 61_000;
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal((await told(id)).includes("stalled"), false);
        offset += 61_000;
        await until(async () => (await told(id)).includes("stalled: no progress for"), "the line");
        await app.commands.abort(target, owner(app));
    } finally {
        await app.setExtensionSettings(owner(app), "agent-teams", {
            stalledMinutes: 1,
            classifyModel: "faux-jev/jev-test",
        });
    }
});

test("verdicts are asked together, and a checkpoint from before them is no crash", async () => {
    const held = (address: string): Held => ({
        address,
        since: 1,
        line: `line ${address}`,
        state: {},
    });
    let running = 0;
    let most = 0;

    const slow = async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 30));
        running -= 1;

        return "stuck" as const;
    };

    // A checkpoint saved before the classifier feature has no `classify`: nothing to say.
    assert.deepEqual(await verdictsFor(undefined, slow), { said: [], sent: [] });

    const both = await verdictsFor([held("a"), held("b")], slow);

    assert.equal(most, 2, "both verdicts ran at once");
    assert.equal(both.said.length, 2);
    assert.match(both.said[0]!, /line a .*as stuck/);

    // Progressing says nothing and sends nothing; a failure says the plain line.
    const mixed = await verdictsFor([held("a"), held("b")], async () => undefined);

    assert.equal(mixed.said.length, 2);
    assert.deepEqual((await verdictsFor([held("a")], async () => "progressing")).said, []);
});

test("a classifier that fails reports the stall as today, without a verdict", async () => {
    verdict = "looping";
    failClassify = true;
    const [id, target] = await team();

    offset += 61_000;
    await until(
        async () => (await told(id)).includes("stalled: no progress for 1 min"),
        "the stall, as today",
    );
    const heard = await told(id);

    assert.doesNotMatch(heard, /classifier model reads/);
    assert.equal((heard.match(/\[linked sessions\]/g) ?? []).length, 1, "one message");
    await app.commands.abort(target, owner(app));
});
